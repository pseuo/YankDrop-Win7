package chatroom

// 群帧的接收分支（chat.Server 回调的分发目标）与群消息落库。
// 原样自 internal/desktop/chat_room.go / chat.go 搬移（2026-11-21，两端共用）。

import (
	"context"
	"fmt"
	"github.com/yankdrop/client/internal/logging"
	"os"
	"strings"
	"time"

	"github.com/yankdrop/client/internal/chat"
)

// HandleGroupMessage 处理 gmsg：
//   - 成员发来（Seq==0）且我是主机：验成员身份 → 编序 → 落库 → 扇出，ack 带回 Seq；
//   - 主机发来（Seq>0）且我是成员：验主机身份 → 落库 → 推进本机 Seq。
func (h *Hub) HandleGroupMessage(fp, fromName string, msg chat.Frame, payload []byte) (int64, error) {
	r, ok := chat.FindRoom(msg.Room)
	if !ok {
		return 0, fmt.Errorf("群聊不存在或已退出")
	}
	self := h.env.SelfFP()
	now := time.Now().UnixMilli()

	if r.IsHost(self) {
		// 成员 → 主机的原始消息：发送人必须在名册里。
		if !r.HasMember(fp) {
			return 0, fmt.Errorf("你不是该群成员")
		}
		seq, err := chat.NextRoomSeq(r.ID)
		if err != nil {
			return 0, err
		}
		m := chat.Message{
			ID: msg.ID, Dir: "in", Room: r.ID, Seq: seq,
			Actor: fromName, ActorFP: fp,
			Mentions: msg.Mentions,
			TS:       now,
		}
		m.ReplyTo, m.ReplyPreview, m.ReplyActor = msg.ReplyTo, msg.ReplyPreview, msg.ReplyActor
		if err := h.ingestGroupMessage(m, chat.Kind(msg.Kind), msg.Name, msg.Mime, msg.Text, payload, msg.RefSize); err != nil {
			// 落库失败（附件写不进等）：序号已经消耗掉，回错误让发送方标红重发。
			return 0, err
		}
		h.EmitRooms()
		h.NotifyMention(m)
		logging.Info("群消息已收", "room", shortKey(r.ID), "seq", seq, "kind", msg.Kind)
		// 扇出在 ingest 成功后异步进行；ack 先回发送方（它只关心主机收到了）。
		go func() {
			h.fanoutMu.Lock()
			defer h.fanoutMu.Unlock()
			frame := chat.Frame{
				Type: "gmsg", Room: r.ID, Seq: seq, ID: msg.ID,
				Kind: msg.Kind, Name: msg.Name, Mime: msg.Mime, Text: msg.Text,
				Actor: fromName, ActorFP: fp,
				Mentions: msg.Mentions,
			}
			frame.ReplyTo, frame.ReplyPreview, frame.ReplyActor = msg.ReplyTo, msg.ReplyPreview, msg.ReplyActor
			var payloadPath string
			if msg.Kind == chat.KindBigFile {
				// 卡片扇出不带文件本体（同 fanoutRoomMessage 的口径）。
				frame.RefSize = msg.RefSize
			} else if msg.Size > 0 {
				frame.Size = msg.Size
				// 附件在 ingestGroupMessage 里已落房间目录，从这里读。
				hist := chat.ThreadRoom(r.ID, 0)
				for i := len(hist) - 1; i >= 0; i-- {
					if hist[i].ID == msg.ID && hist[i].Path != "" {
						payloadPath = hist[i].Path
						break
					}
				}
			}
			for _, mem := range r.Members {
				memFP := strings.ToLower(mem.FP)
				if memFP == self || memFP == fp {
					continue
				}
				peer, ok := h.env.PeerChat(memFP)
				if !ok || peer.ChatPort <= 0 {
					continue
				}
				fctx, cancel := context.WithTimeout(h.env.Ctx(), 15*time.Second)
				if err := chat.Forward(fctx, h.dialAddr(memFP, peer), memFP, fromName, frame, payloadPath); err != nil {
					logging.Warn("群消息扇出失败", "room", shortKey(r.ID), "seq", seq, "to", shortKey(mem.FP), "err", err)
				}
				cancel()
			}
		}()
		return seq, nil
	}

	// 主机 → 成员的扇出副本：只认主机的连接。
	if strings.ToLower(r.HostFP) != fp {
		return 0, fmt.Errorf("群消息只能来自群主")
	}
	if msg.Seq <= 0 {
		return 0, fmt.Errorf("扇出消息缺少序号")
	}
	m := chat.Message{
		ID: msg.ID, Dir: "in", Room: r.ID, Seq: msg.Seq,
		Actor: msg.Actor, ActorFP: msg.ActorFP,
		Mentions: msg.Mentions,
		TS:       now,
	}
	m.ReplyTo, m.ReplyPreview, m.ReplyActor = msg.ReplyTo, msg.ReplyPreview, msg.ReplyActor
	if err := h.ingestGroupMessage(m, chat.Kind(msg.Kind), msg.Name, msg.Mime, msg.Text, payload, msg.RefSize); err != nil {
		return 0, err
	}
	// 推进本机序号（只前进），供 gap 检测。
	chat.SetRoomSeq(r.ID, msg.Seq)
	h.EmitRooms()
	h.NotifyMention(m)
	return 0, nil
}

// HandleInvite 处理 invite（成员侧）：入群或名册同步。
// 只有主机有权重发 invite（改名册）；新群按 TOFU 信任首发邀请的人。
func (h *Hub) HandleInvite(fp string, msg chat.Frame) error {
	fp = strings.ToLower(fp)
	if len(msg.Members) == 0 || len(msg.Members) > chat.MaxRoomMembers {
		return fmt.Errorf("邀请名册无效")
	}
	old, existed := chat.FindRoom(msg.Room)
	if existed && strings.ToLower(old.HostFP) != fp {
		return fmt.Errorf("只有群主能同步名册")
	}
	r := chat.Room{
		ID:      msg.Room,
		Name:    msg.RName,
		HostFP:  fp,
		Members: msg.Members,
	}
	if existed {
		// 已有群：保留本机的消息时间线状态（Seq 不回退）与建群时间。
		r.CreatedAt = old.CreatedAt
		r.LastMsgAt = old.LastMsgAt
		r.Seq = old.Seq
	}
	chat.UpsertRoom(r, true, false)
	// 公告以主机为准无条件覆盖（主机清空公告也要能传到成员侧）。
	if msg.Notice != "" || existed {
		chat.SetRoomNotice(msg.Room, msg.Notice, time.Now().UnixMilli())
	}
	// TOFU：把主机记进联系人，群里能直接找到 TA。
	hostname := ""
	for _, m := range msg.Members {
		if strings.EqualFold(m.FP, fp) {
			hostname = m.Name
			break
		}
	}
	chat.UpsertContact(fp, hostname, false)
	h.contactsChanged()
	h.EmitRooms()
	logging.Info("群聊邀请", "room", shortKey(msg.Room), "members", len(msg.Members))
	return nil
}

// HandlePull 处理 gpull（主机侧）：把 Seq > After 的房间消息按序重放给成员。
// 上限：MaxReplayMessages 条 / MaxReplayBytes 字节，防断线一周的老成员灌爆链路。
func (h *Hub) HandlePull(fp string, msg chat.Frame, reply chat.Reply) error {
	r, ok := chat.FindRoom(msg.Room)
	if !ok {
		return fmt.Errorf("群聊不存在")
	}
	if !r.IsHost(h.env.SelfFP()) {
		return fmt.Errorf("只有群主能提供补拉")
	}
	if !r.HasMember(fp) {
		return fmt.Errorf("你不是该群成员")
	}
	hist := chat.ThreadRoom(r.ID, 0)
	sent, bytes := 0, int64(0)
	for _, m := range hist {
		if m.Seq <= msg.After {
			continue
		}
		if sent >= chat.MaxReplayMessages || bytes >= chat.MaxReplayBytes {
			logging.Warn("补拉达到上限，剩余消息等下次", "room", shortKey(r.ID), "sent", sent)
			break
		}
		frame := chat.Frame{
			Type: "gmsg", Room: m.Room, Seq: m.Seq, ID: m.ID,
			Kind: m.Kind, Name: m.Name, Mime: m.Mime, Text: m.Text,
			Actor: m.Actor, ActorFP: m.ActorFP,
			Mentions: m.Mentions,
		}
		frame.ReplyTo, frame.ReplyPreview, frame.ReplyActor = m.ReplyTo, m.ReplyPreview, m.ReplyActor
		var payload []byte
		if m.Kind == chat.KindBigFile {
			// 卡片重放不带文件本体：真实大小放 RefSize，
			// 成员点「下载」时从卡片作者处按需拉取。
			frame.RefSize = m.Size
		} else if m.Kind != chat.KindText && m.Path != "" {
			data, err := os.ReadFile(m.Path)
			if err == nil && int64(len(data)) <= chat.MaxAttachmentBytes {
				payload = data
				frame.Size = int64(len(data))
				bytes += int64(len(data))
			}
			// 文件丢了就发元数据不带 payload：成员端显示裂图，比整段卡死好。
		}
		if err := reply.SendFrame(frame, payload); err != nil {
			return fmt.Errorf("重放中断：%w", err)
		}
		sent++
	}
	logging.Info("群消息补拉完成", "room", shortKey(r.ID), "to", shortKey(fp), "count", sent)
	return nil
}

// HandleLeave 处理 gleave（主机侧）：把成员移出名册并同步给其他人。
func (h *Hub) HandleLeave(fp string, msg chat.Frame) error {
	r, ok := chat.FindRoom(msg.Room)
	if !ok {
		return fmt.Errorf("群聊不存在")
	}
	if !r.IsHost(h.env.SelfFP()) {
		return fmt.Errorf("退出请求应发给群主")
	}
	if !r.HasMember(fp) {
		return nil // 幂等：已经不在名册里
	}
	roster := make([]chat.RoomMember, 0, len(r.Members)-1)
	for _, m := range r.Members {
		if !strings.EqualFold(m.FP, fp) {
			roster = append(roster, m)
		}
	}
	r, _ = chat.ReplaceRoomMembers(r.ID, roster)
	h.EmitRooms()
	// 名册同步给剩余成员（离线的跳过，上线后成员列表以下次同步为准）。
	h.SyncRoster(r)
	return nil
}

// HandleBye 处理 gbye（成员侧）：群解散 / 被移出，删除本机房间记录。
func (h *Hub) HandleBye(fp string, msg chat.Frame) error {
	r, ok := chat.FindRoom(msg.Room)
	if !ok {
		return nil // 幂等
	}
	if strings.ToLower(r.HostFP) != strings.ToLower(fp) {
		return fmt.Errorf("解散通知只能来自群主")
	}
	chat.RemoveRoom(r.ID)
	h.EmitRooms()
	logging.Info("群聊已解散/退出", "room", shortKey(r.ID))
	return nil
}

// ingestGroupMessage 把一条群消息（收到的或主机扇出的）落库并推事件。
// kind / payload 的处理与 1 对 1 相同，附件落在房间目录下；
// bigfile 卡片不落附件，refSize 是卡片声明的文件大小。
func (h *Hub) ingestGroupMessage(m chat.Message, kind chat.Kind, name, mime, text string, payload []byte, refSize int64) error {
	if kind != chat.KindText && kind != chat.KindImage && kind != chat.KindFile && kind != chat.KindBigFile && kind != chat.KindVoice {
		return fmt.Errorf("不支持的消息类型 %q", kind)
	}
	m.Kind, m.Name, m.Mime, m.Text = kind, name, mime, text
	if kind != chat.KindText {
		if name == "" {
			return fmt.Errorf("附件缺少文件名")
		}
		if kind == chat.KindBigFile {
			// 大文件卡片：登记大小即可，文件本体从卡片作者处按需拉取。
			if refSize < 0 || refSize > chat.MaxBigFileBytes {
				return fmt.Errorf("文件大小异常")
			}
			m.Size = refSize
		} else {
			path, err := chat.SaveAttachment(m.Room, name, func(w *os.File) error {
				_, werr := w.Write(payload)
				return werr
			})
			if err != nil {
				return fmt.Errorf("保存附件失败：%w", err)
			}
			m.Path = path
			m.Size = int64(len(payload))
		}
	}
	m.State = "ok"
	chat.AppendMessage(m)
	if _, ok := chat.FindRoom(m.Room); ok {
		chat.UpsertRoom(chat.Room{ID: m.Room}, false, true)
	}
	learned := false
	if m.ActorFP != "" {
		// TOFU：没见过说话的人就把 TA 记进联系人（主机替成员转发的也认脸）。
		_, existed := chat.FindContact(m.ActorFP)
		chat.UpsertContact(m.ActorFP, m.Actor, false)
		learned = !existed
	}
	h.env.Emit(EventChatMessage, m)
	h.messageIngested(m, learned)
	return nil
}
