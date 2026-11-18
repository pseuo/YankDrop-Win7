package desktop

// 大文件卡片（四期增量）在 GUI 服务层的落点。
//
// 口径：超过聊天附件上限（20 MB）的文件不再随消息传字节，聊天里只投一张
// 引用卡片（Kind=bigfile，只带文件名 / 大小 / 备注）。接收方点「下载」时，
// 用 fget 帧按消息 ID 向卡片作者拉取文件本体（fdata + 字节流），落盘到
// 聊天附件目录后把卡片消息原地补上路径——「点开再拉」不受单条消息上限约束。
//
// 安全口径是 capability：消息 ID 是 16 位随机 hex，只有真实收到这条消息的
// 对端才知道 ID，拿到 ID 即视为获授权拉取（与聊天整体的局域网信任模型一致）。
// 服务端只服务「本机发出」的卡片（FindSentFile 只认 dir=out），
// 文件已被移动 / 删除时报错拒绝，不静默降级。

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"os"
	"strings"
	"time"

	"github.com/yankdrop/client/internal/chat"
)

// pullTimeoutForBigFile 按文件大小估算拉取超时：
// 局域网实际吞吐通常在几十 MB/s 量级，这里按 1 MB/s 的保守底线给时间，
// 下限 2 分钟（握手 + 小文件），上限 30 分钟（2 GB 文件的绝对兜底）。
func pullTimeoutForBigFile(size int64) time.Duration {
	est := time.Duration(size/(1<<20)) * time.Second
	if est < 2*time.Minute {
		est = 2 * time.Minute
	}
	if est > 30*time.Minute {
		est = 30 * time.Minute
	}
	return est
}

// onChatFileGet 处理 fget（拉取请求，服务端侧）：
// 按消息 ID 找到本机发出的卡片，把文件流式发给对方。
// 文件不存在 / 已丢失时返回 error——外层把它折进 ack err，
// 请求方收到明确的失败原因（不会有半个 fdata 帧）。
func (s *Service) onChatFileGet(fp string, msg chat.Frame, reply chat.Reply) error {
	_ = fp // 拉取凭消息 ID（capability）；fp 已由 TLS 指纹确认，记日志用
	m, ok := chat.FindSentFile(msg.ID)
	if !ok {
		return fmt.Errorf("文件不存在或不是本机发出的大文件卡片")
	}
	if m.Path == "" {
		return fmt.Errorf("文件本体已不在本机")
	}
	info, err := os.Stat(m.Path)
	if err != nil {
		return fmt.Errorf("文件已丢失（可能被移动或删除）")
	}
	if info.Size() > chat.MaxBigFileBytes {
		return fmt.Errorf("文件超过大小上限")
	}
	slog.Info("响应大文件拉取", "to", shortKey(fp), "name", m.Name, "size", info.Size())
	// fdata 帧：元数据在前，文件字节紧随其后（Reply.SendFile 流式写出）。
	// Kind 带上原始类型（image / file），接收方下载完可按类型渲染。
	return reply.SendFile(chat.Frame{
		Type: "fdata", ID: msg.ID, Kind: m.Kind,
		Name: m.Name, Mime: m.Mime, Size: info.Size(),
	}, m.Path, nil)
}

// ChatPullFile 拉取一张收到的大文件卡片指向的文件（接收方点「下载」时调用）。
// conv 是会话键（1 对 1 指纹或群房间 ID），msgID 是卡片消息的 ID。
//
// 流程：定位卡片 → 找到来源（1 对 1 = 对端；群 = 卡片作者 ActorFP）→
// fget 拉取流式落盘（进度推 chat:progress 事件）→ 原地补写消息路径并推事件。
// 已经有文件（重复点击 / 发送方本人）时直接返回现有路径，幂等。
func (s *Service) ChatPullFile(conv, msgID string) (string, error) {
	conv = strings.TrimSpace(conv)
	msgID = strings.TrimSpace(msgID)
	if conv == "" || msgID == "" {
		return "", errCodeDetail(ErrCodeChatInvalid, "拉取参数不完整")
	}
	key := fpKey(conv)

	// 在本机历史里定位这张卡片。同 ID 可能有多条（发送方的 out 原件记录
	// 与接收方的 in 卡片记录——测试回环 / 共享目录场景会真的同时出现）：
	// 拉取方要的是**自己这条**，优先取 in 记录；只有 out 记录时说明
	// 文件本就在本机，走下面的「已有路径」分支直接返回。
	var m chat.Message
	found := false
	for _, x := range chat.ThreadConv(key, 0) {
		if x.ID != msgID {
			continue
		}
		found = true
		if m.ID == "" || (x.Dir == "in" && m.Dir != "in") {
			m = x
		}
	}
	if !found {
		return "", errCodeDetail(ErrCodeChatInvalid, "消息不存在或已过期")
	}
	if m.Kind != chat.KindBigFile {
		return "", errCodeDetail(ErrCodeChatInvalid, "这条消息不是大文件卡片")
	}
	if m.Path != "" {
		return m.Path, nil // 已落盘（重复点击 / 本人查看），幂等返回
	}

	// 来源：1 对 1 = 对端；群聊 = 卡片作者（文件在作者手里，主机只是转发元数据）。
	src := strings.ToLower(m.PeerFP)
	if m.Room != "" {
		src = strings.ToLower(m.ActorFP)
	}
	if src == "" {
		return "", errCodeDetail(ErrCodeChatInvalid, "无法确定文件来源")
	}
	if src == s.selfFingerprint() {
		return "", errCodeDetail(ErrCodeChatInvalid, "文件就在本机")
	}
	peer, ok := s.peerByFingerprint(src)
	if !ok || peer.ChatPort <= 0 {
		return "", errCodeDetail(ErrCodeChatInvalid, "对方不在线，无法拉取")
	}

	total := m.Size
	if total <= 0 {
		return "", errCodeDetail(ErrCodeChatInvalid, "卡片没有登记文件大小")
	}
	progress := func(sent, t int64) {
		s.emit(EventChatProgress, ChatProgressDTO{ID: msgID, Conv: conv, Sent: sent, Total: t})
	}

	ctx, cancel := context.WithTimeout(s.ensureCtx(), pullTimeoutForBigFile(total))
	defer cancel()
	// 落盘复用 SaveAttachment（重名避让 + 白名单目录）；写一半失败时
	// SaveAttachment 会清掉残留文件，不留半截垃圾。
	path, err := chat.SaveAttachment(key, m.Name, func(w *os.File) error {
		return chat.PullFile(ctx, s.chatDialAddr(src, peer.Addr), src, s.deviceDisplayName(), msgID,
			func(r io.Reader, t int64) error {
				return chat.CopyWithProgress(w, r, t, progress)
			})
	})
	if err != nil {
		return "", errCodeDetail(ErrCodeChatInvalid, "拉取失败："+err.Error())
	}

	// 卡片消息原地补上路径（读全量重写，与压缩同一套落盘语义），
	// 再推一次定稿消息让前端把「下载」按钮换成「打开」。
	chat.UpdateMessagePath(key, msgID, path)
	m.Path = path
	s.emit(EventChatMessage, m)
	slog.Info("大文件拉取完成", "conv", shortKey(key), "name", m.Name, "size", m.Size, "from", shortKey(src))
	return path, nil
}
