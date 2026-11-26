package webui

// 聊天在 ui 模式的落点。
//
// 聊天逻辑由 internal/chat 提供协议、拨号、监听、ack 与落盘能力；本包负责
// 接入本机页面，包括监听生命周期、mDNS 聊天端口、SSE 事件与联系人管理。
//
// 编排逻辑在 internal/chatroom（本 Service 通过 chatroom.Env 接入，端点见
// room.go）。1 对 1 的全部帧型（msg/react/recall/edit/typing/read/fget）
// 在本文件处理；typing / read 保持只服务 1 对 1 的既有口径。
//
// 身份模型与文件直传一致：好友 = 对端证书指纹 + 本机备注名，永不上报
// 服务器。首次收到消息自动加为联系人（TOFU）。

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"mime"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/yankdrop/client/internal/chat"
	"github.com/yankdrop/client/internal/crash"
)

/* ── 生命周期 ── */

// startChat 启动聊天监听（进程生命周期）。失败只记日志：
// 聊天挂了不影响传输主功能（与 desktop.startChatServer 同口径）。
func (s *Service) startChat() error {
	s.mu.Lock()
	if s.chatSrv != nil {
		s.mu.Unlock()
		return nil
	}
	s.mu.Unlock()

	srv, err := chat.Listen(":0", s.onChatFrame)
	if err != nil {
		return fmt.Errorf("聊天服务启动失败：%w", err)
	}
	port := srv.Port()
	addresses := localChatAddresses(port)
	s.mu.Lock()
	s.chatSrv = srv
	s.chatPort = port
	s.chatAddresses = addresses
	s.mu.Unlock()
	logf("聊天服务就绪 port=%d", port)
	return nil
}

// stopChat 在应用退出时关闭监听。
func (s *Service) stopChat() {
	s.mu.Lock()
	srv := s.chatSrv
	s.chatSrv = nil
	s.chatPort = 0
	s.chatAddresses = nil
	s.mu.Unlock()
	if srv != nil {
		_ = srv.Close()
	}
}

// chatDialAddr 返回聊天拨号地址：设备表广播了聊天端口就拨 Host:ChatPort
// （传输端口与聊天端口是两个 QUIC 监听，ALPN 也不同——拨传输端口必然
// 握手失败）；设备表没有时回退到联系人保存的手动地址。
func (s *Service) chatDialAddr(fp, fallback string) string {
	if peer, ok := s.peerByFingerprint(fp); ok && peer.ChatPort > 0 {
		if host, _, err := net.SplitHostPort(peer.Addr); err == nil {
			return net.JoinHostPort(host, strconv.Itoa(peer.ChatPort))
		}
	}
	if fallback == "" {
		if c, ok := chat.FindContact(fp); ok {
			return c.ChatAddr
		}
	}
	return fallback
}

// deviceName 是「我」在聊天里的名字（对方 hello 里看到的）。
func (s *Service) deviceName() string {
	return s.Cfg().DeviceName
}

/* ── 联系人 ── */

func (s *Service) chatContactsLocked() []ChatContactDTO {
	list := chat.ListContacts()
	out := make([]ChatContactDTO, 0, len(list))
	for _, c := range list {
		dto := ChatContactDTO{
			FP:         c.FP,
			Name:       c.Name,
			AddedAt:    c.AddedAt,
			LastMsgAt:  c.LastMsgAt,
			Pinned:     c.Pinned,
			Online:     false,
			ManualAddr: c.ChatAddr,
			ChatAddr:   c.ChatAddr,
		}
		if peer, ok := s.peerByFingerprintLocked(c.FP); ok {
			dto.Online = true
			dto.Addr = peer.Addr
			dto.ChatPort = peer.ChatPort
			dto.Compatible = peer.Compatible
			if host, _, err := net.SplitHostPort(peer.Addr); err == nil && peer.ChatPort > 0 {
				dto.ChatAddr = net.JoinHostPort(host, strconv.Itoa(peer.ChatPort))
			}
		}
		dto.Unread = s.unread[fpKeyOf(c.FP)]
		out = append(out, dto)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].LastMsgAt != out[j].LastMsgAt {
			return out[i].LastMsgAt > out[j].LastMsgAt
		}
		return out[i].Name < out[j].Name
	})
	return out
}

func validChatFingerprint(fp string) bool {
	if len(fp) != sha256.Size*2 {
		return false
	}
	_, err := hex.DecodeString(fp)
	return err == nil
}

func validateChatAddr(addr string) error {
	_, err := canonicalChatAddr(addr)
	return err
}

func (s *Service) emitChatContacts() {
	s.mu.Lock()
	list := s.chatContactsLocked()
	s.mu.Unlock()
	s.hub.broadcast("chat-contacts", map[string]any{"contacts": list})
}

// handleChatContacts 返回好友列表（POST；header 门槛在 guard 里）。
func (s *Service) handleChatContacts(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	list := s.chatContactsLocked()
	s.mu.Unlock()
	okJSON(w, map[string]any{"contacts": list})
}

// handleChatContact 增 / 改 / 删一位好友。手动添加只需地址，指纹从
// 同一次 TLS 握手取得并保存；显式指纹和已保存地址继续执行身份校验。
func (s *Service) handleChatContact(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Action string `json:"action"` // add / rename / remove
		FP     string `json:"fp"`
		Name   string `json:"name"`
		Addr   string `json:"addr"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&in); err != nil {
		fail(w, http.StatusBadRequest, "请求格式无效")
		return
	}
	fp := strings.ToLower(strings.TrimSpace(in.FP))
	if fp == "" && !(in.Action == "add" && strings.TrimSpace(in.Addr) != "") {
		fail(w, http.StatusBadRequest, "缺少设备指纹或聊天地址")
		return
	}
	switch in.Action {
	case "add":
		display := strings.TrimSpace(in.Name)
		addr := strings.TrimSpace(in.Addr)
		if addr != "" {
			if fp != "" && !validChatFingerprint(fp) {
				fail(w, http.StatusBadRequest, "设备指纹必须是完整的 64 位十六进制字符串")
				return
			}
			canonical, err := canonicalChatAddr(addr)
			if err != nil {
				fail(w, http.StatusBadRequest, err.Error())
				return
			}
			addr = canonical
			if fp == "" {
				for _, saved := range chat.ListContacts() {
					known, err := canonicalChatAddr(saved.ChatAddr)
					if err == nil && known == addr {
						fp = saved.FP
						break
					}
				}
			}
			fp, err = chat.ProbeAddress(s.ctx, addr, fp)
			if err != nil {
				fail(w, http.StatusBadRequest, "聊天地址验证失败："+err.Error())
				return
			}
		}
		if display == "" {
			if saved, ok := chat.FindContact(fp); ok {
				display = saved.Name
			}
			if display == "" {
				if peer, ok := s.peerByFingerprint(fp); ok {
					display = peer.Name
				}
			}
		}
		c := chat.UpsertContact(fp, display, false)
		if c.FP == "" {
			fail(w, http.StatusBadRequest, "设备指纹无效")
			return
		}
		if addr != "" {
			c = chat.SetContactChatAddr(fp, addr)
		}
	case "rename":
		name := strings.TrimSpace(in.Name)
		if name == "" {
			fail(w, http.StatusBadRequest, "备注名不能为空")
			return
		}
		c := chat.UpsertContact(fp, name, false)
		if c.FP == "" {
			fail(w, http.StatusBadRequest, "设备指纹无效")
			return
		}
		chat.MarkContactRenamed(fp)
	case "remove":
		chat.RemoveContact(fp)
	default:
		fail(w, http.StatusBadRequest, "未知操作："+in.Action)
		return
	}
	s.emitChatContacts()
	okJSON(w, map[string]any{"ok": true, "fp": fp})
}

/* ── 历史 ── */

// handleChatHistory 返回某个 1 对 1 会话的记录（时间正序）。
// 已读时刻与表情回应在这里合入——chat.Thread 只管消息本体，
// reads.json / reactions.json 是独立 side-file，由读取层合成。
func (s *Service) handleChatHistory(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Conv  string `json:"conv"`
		Limit int    `json:"limit"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&in); err != nil {
		fail(w, http.StatusBadRequest, "请求格式无效")
		return
	}
	conv := strings.ToLower(strings.TrimSpace(in.Conv))
	if conv == "" {
		fail(w, http.StatusBadRequest, "缺少会话标识（对端指纹）")
		return
	}
	key := fpKeyOf(conv)
	limit := in.Limit
	if limit <= 0 || limit > chat.MaxHistoryLimit {
		limit = chat.MaxHistoryLimit
	}
	all := chat.ThreadConv(key, limit)
	reactions := chat.ReactionsOf(key)
	marks := chat.ReadMarksOf(key)
	for i := range all {
		if rs, ok := reactions[all[i].ID]; ok {
			all[i].Reactions = rs
		}
		if all[i].Dir == "out" && all[i].State != "recalled" {
			if ts, ok := marks[all[i].ID]; ok && ts > all[i].ReadAt {
				all[i].ReadAt = ts
			}
		}
	}
	okJSON(w, map[string]any{"messages": all})
}

// findThreadMsg 在会话里按 ID 找消息（撤回 / 编辑 / 拉取共用）。
func findThreadMsg(convKey, msgID string) (chat.Message, bool) {
	for _, m := range chat.ThreadConv(convKey, 0) {
		if m.ID == msgID {
			return m, true
		}
	}
	return chat.Message{}, false
}

/* ── 收消息 ── */

// onChatFrame 是 chat.Server 的回调：收到一条完整帧，按帧型分发。
// 群帧（Room 非空）交给 chatroom 编排层（与 GUI 同一份实现）；
// 返回的 seq 只对「主机收到成员 gmsg」有意义（随 ack 回给发送方对齐时间线）；
// 返回 error 会作为 ack 的 Err 回给发送方。
func (s *Service) onChatFrame(fp, fromName string, msg chat.Frame, payload []byte, reply chat.Reply) (int64, error) {
	fp = strings.ToLower(fp)
	switch msg.Type {
	case "msg":
		return 0, s.onChatIncoming(fp, fromName, msg, payload)
	case "gmsg":
		return s.rooms.HandleGroupMessage(fp, fromName, msg, payload)
	case "invite":
		return 0, s.rooms.HandleInvite(fp, msg)
	case "gpull":
		return 0, s.rooms.HandlePull(fp, msg, reply)
	case "gleave":
		return 0, s.rooms.HandleLeave(fp, msg)
	case "gbye":
		return 0, s.rooms.HandleBye(fp, msg)
	case "gkick":
		return 0, s.rooms.HandleKick(fp, msg)
	case "gowner":
		return 0, s.rooms.HandleOwner(fp, msg)
	case "react":
		if msg.Room != "" {
			return 0, s.rooms.HandleReact(fp, fromName, msg)
		}
		return 0, s.onChatReact(fp, fromName, msg)
	case "recall":
		if msg.Room != "" {
			return 0, s.rooms.HandleRecall(fp, msg)
		}
		return 0, s.onChatRecall(fp, msg)
	case "edit":
		if msg.Room != "" {
			return 0, s.rooms.HandleEdit(fp, msg)
		}
		return 0, s.onChatEdit(fp, msg)
	case "typing":
		if msg.Room != "" {
			return 0, s.rooms.HandleTyping(fp, fromName, msg)
		}
		return 0, s.onChatTyping(fp)
	case "read":
		if msg.Room != "" {
			return 0, s.rooms.HandleRead(fp, msg)
		}
		return 0, s.onChatRead(fp, msg)
	case "fget":
		return 0, s.onChatFileGet(fp, msg, reply)
	default:
		return 0, fmt.Errorf("不支持的帧型 %q", msg.Type)
	}
}

// onChatIncoming 处理 1 对 1 消息（与 desktop.onChatIncoming 同语义）：
// 校验 → 附件落盘 → 落库 → TOFU 加好友 → 推事件 / 未读。
func (s *Service) onChatIncoming(fp, fromName string, msg chat.Frame, payload []byte) error {
	fp = strings.ToLower(fp)
	kind := chat.Kind(msg.Kind)
	if kind != chat.KindText && kind != chat.KindImage && chat.KindFile != kind && kind != chat.KindBigFile && kind != chat.KindVoice {
		return fmt.Errorf("不支持的消息类型 %q", msg.Kind)
	}

	m := chat.Message{
		ID: msg.ID, Dir: "in", Kind: kind,
		Name: msg.Name, Mime: msg.Mime, Text: msg.Text,
		PeerFP: fp, PeerName: fromName,
		TS: time.Now().UnixMilli(), State: "ok",
	}
	m.ReplyTo, m.ReplyPreview, m.ReplyActor = msg.ReplyTo, msg.ReplyPreview, msg.ReplyActor

	if kind != chat.KindText {
		if msg.Name == "" {
			return fmt.Errorf("附件缺少文件名")
		}
		if kind == chat.KindBigFile {
			// 大文件卡片：只登记元数据，文件本体不落盘（按需拉取）。
			if msg.RefSize < 0 || msg.RefSize > chat.MaxBigFileBytes {
				return fmt.Errorf("文件大小异常")
			}
			m.Size = msg.RefSize
		} else {
			path, err := chat.SaveAttachment(fp, msg.Name, func(w *os.File) error {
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

	// 落库 + TOFU：首次收到消息就把对方记进联系人。
	chat.AppendMessage(m)
	chat.UpsertContact(fp, fromName, true)

	key := fpKeyOf(fp)
	s.mu.Lock()
	s.unread[key]++
	n := s.unread[key]
	s.mu.Unlock()
	peerName := fromName
	if c, ok := chat.FindContact(fp); ok {
		peerName = c.Name
	}
	s.hub.broadcast("chat-msg", m)
	s.hub.broadcast("chat-unread", map[string]any{"unread": s.unreadSnapshot()})
	s.hub.broadcast("toast", map[string]string{
		"text": fmt.Sprintf("「%s」发来一条消息（未读 %d）", peerName, n),
	})
	s.emitChatContacts()
	return nil
}

// unreadSnapshot 返回未读计数的拷贝（调用方不持锁也可用）。
func (s *Service) unreadSnapshot() map[string]int {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make(map[string]int, len(s.unread))
	for k, v := range s.unread {
		out[k] = v
	}
	return out
}

/* ── 控制帧的收端 ── */

// onChatReact 收到表情回应（1 对 1：回应人就是连接对端）。
func (s *Service) onChatReact(fp, fromName string, msg chat.Frame) error {
	fp = strings.ToLower(fp)
	if msg.React == "" || msg.ID == "" {
		return fmt.Errorf("回应帧不完整")
	}
	rr := chat.Reaction{Emoji: msg.React, ActorFP: fp, Actor: fromName, TS: time.Now().UnixMilli()}
	conv := fpKeyOf(fp)
	var list []chat.Reaction
	if msg.ReactOn {
		list = chat.AddReaction(conv, msg.ID, rr)
	} else {
		list = chat.RemoveReaction(conv, msg.ID, fp, msg.React)
	}
	s.hub.broadcast("chat-react", map[string]any{"conv": conv, "msgID": msg.ID, "reactions": list})
	return nil
}

// applyRecall 把一条消息标成已撤回：清字段 + 删附件（只删聊天附件树里的）。
func (s *Service) applyRecall(convKey, msgID string) (chat.Message, bool) {
	orig, ok := chat.RecallMessage(convKey, msgID)
	if !ok {
		return chat.Message{}, false
	}
	if orig.Path != "" {
		removeAttachmentQuiet(orig.Path)
	}
	updated := orig
	updated.State = "recalled"
	updated.Text, updated.Name, updated.Path, updated.Mime = "", "", "", ""
	s.hub.broadcast("chat-msg", updated)
	return orig, true
}

// removeAttachmentQuiet 静默删附件：白名单外的路径一律不动——
// 出站消息指向的用户原件绝不能被撤回逻辑误删（与 desktop 同一条红线）。
func removeAttachmentQuiet(path string) {
	dir, err := chat.DataDir()
	if err != nil {
		return
	}
	clean, err := filepath.Abs(filepath.Clean(path))
	if err != nil || !strings.HasPrefix(clean, dir+string(os.PathSeparator)) {
		return
	}
	_ = os.Remove(clean)
}

// onChatRecall 处理收到的撤回帧（1 对 1：只能撤「对方发来的」消息）。
func (s *Service) onChatRecall(fp string, msg chat.Frame) error {
	fp = strings.ToLower(fp)
	orig, found := findThreadMsg(fpKeyOf(fp), msg.ID)
	if !found {
		return fmt.Errorf("消息不存在")
	}
	if orig.Dir != "in" {
		return fmt.Errorf("只能撤回对方的消息")
	}
	s.applyRecall(fpKeyOf(fp), msg.ID)
	return nil
}

// onChatEdit 处理编辑帧：只能编辑「对方发出的」文本消息（dir=in）。
func (s *Service) onChatEdit(fp string, msg chat.Frame) error {
	fp = strings.ToLower(fp)
	m, found := findThreadMsg(fpKeyOf(fp), msg.ID)
	if !found {
		return fmt.Errorf("消息不存在")
	}
	if m.Dir != "in" {
		return fmt.Errorf("只能编辑对方的消息")
	}
	updated, ok := chat.EditMessageText(fpKeyOf(fp), msg.ID, msg.Text)
	if !ok {
		return fmt.Errorf("消息不能编辑")
	}
	s.hub.broadcast("chat-msg", updated)
	return nil
}

// onChatTyping 收到「正在输入」：转推页面，展示与消失都是页面的事。
func (s *Service) onChatTyping(fp string) error {
	s.hub.broadcast("chat-typing", map[string]any{"peerFp": strings.ToLower(fp), "ts": time.Now().UnixMilli()})
	return nil
}

// onChatRead 处理对端的已读回执：只认「我发出的」消息，落盘后推页面。
func (s *Service) onChatRead(fp string, msg chat.Frame) error {
	if len(msg.IDs) == 0 {
		return nil
	}
	key := fpKeyOf(fp)
	valid := map[string]bool{}
	for _, m := range chat.ThreadConv(key, 0) {
		if m.Dir == "out" {
			valid[m.ID] = true
		}
	}
	ts := time.Now().UnixMilli()
	confirmed := make([]string, 0, len(msg.IDs))
	for _, id := range msg.IDs {
		if valid[strings.TrimSpace(id)] {
			confirmed = append(confirmed, strings.TrimSpace(id))
		}
	}
	if len(confirmed) == 0 {
		return nil
	}
	chat.MarkRead(key, confirmed, ts)
	s.hub.broadcast("chat-read", map[string]any{"conv": key, "ids": confirmed, "ts": ts})
	return nil
}

// onChatFileGet 处理 fget（大文件拉取请求，服务端侧）：
// 按消息 ID 找到本机发出的卡片，把文件流式发给对方。
// 安全口径是 capability：消息 ID 是随机 hex，只有真实收到这条消息的
// 对端才知道 ID；服务端只服务「本机发出」的卡片（FindSentFile 只认 dir=out），
// 文件丢失时回 ack err，请求方拿到明确的失败原因（不会有半个 fdata 帧）。
func (s *Service) onChatFileGet(fp string, msg chat.Frame, reply chat.Reply) error {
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
	logf("响应大文件拉取 size=%d", info.Size())
	// fdata 帧：元数据在前，文件字节紧随其后（Reply.SendFile 流式写出）。
	return reply.SendFile(chat.Frame{
		Type: "fdata", ID: msg.ID, Kind: m.Kind,
		Name: m.Name, Mime: m.Mime, Size: info.Size(),
	}, m.Path, nil)
}

/* ── 发消息 ── */

// handleChatSend 发一条消息（text / image / file / voice）。multipart 字段：
//   - conv：对端指纹（1 对 1 会话键）；
//   - kind：消息类型；
//   - text：正文（kind=text）；
//   - replyTo：引用的消息 ID（可选）；
//   - file：附件（kind != text 时必填）。
//
// 同步语义与 desktop.ChatSend 一致：等待对端 ack 才定稿；同一时刻只放行
// 一条（chatMu 串行化）——并发发送会让发出顺序与对端到达顺序错位，
// 聊天里乱序比慢半秒刺眼得多。
//
// 附件的落盘口径：先落临时文件 → 发送 → 成功后 CopyAttachmentForSend
// 复制进聊天存档（历史路径必须指向本机读得到的地方）。大文件卡片相反：
// 必须先把文件**搬进聊天存档再发**——卡片只带元数据，fget 是发送之后
// 才可能到来的，临时文件不能在 ack 后就删。
func (s *Service) handleChatSend(w http.ResponseWriter, r *http.Request) {
	if err := r.ParseMultipartForm(8 << 20); err != nil {
		fail(w, http.StatusBadRequest, "请求不是有效的 multipart："+err.Error())
		return
	}
	conv := strings.ToLower(strings.TrimSpace(r.FormValue("conv")))
	kind := chat.Kind(strings.ToLower(strings.TrimSpace(r.FormValue("kind"))))
	text := r.FormValue("text")
	replyTo := strings.TrimSpace(r.FormValue("replyTo"))

	if conv == "" {
		fail(w, http.StatusBadRequest, "缺少会话标识（对端指纹）")
		return
	}
	peer, online := s.peerByFingerprint(conv)
	contact, hasContact := chat.FindContact(conv)
	if !online || peer.ChatPort <= 0 {
		if !hasContact || contact.ChatAddr == "" {
			fail(w, http.StatusBadRequest, "对方不在线，无法发送")
			return
		}
	}
	addr := s.chatDialAddr(conv, "")
	if addr == "" {
		fail(w, http.StatusBadRequest, "对方没有可用的聊天地址")
		return
	}

	peerName := conv
	if online && peer.Name != "" {
		peerName = peer.Name
	}
	if hasContact {
		peerName = contact.Name
	}

	out := chat.Outgoing{
		ID:   chat.NewMessageID(),
		Kind: kind,
		Text: text,
	}
	out.ReplyTo, out.ReplyPreview, out.ReplyActor = s.replyMeta(fpKeyOf(conv), replyTo)

	// 附件：multipart 的 file 落到临时文件，发送后按 kind 决定去留。
	var tmpPath string
	if kind != chat.KindText {
		file, header, err := r.FormFile("file")
		if err != nil {
			fail(w, http.StatusBadRequest, "缺少附件或读取失败："+err.Error())
			return
		}
		name := sanitizeUploadName(header.Filename)
		if name == "" {
			_ = file.Close()
			fail(w, http.StatusBadRequest, "附件文件名无效")
			return
		}
		tmp, err := os.CreateTemp("", "yankdrop-chat-*-"+name)
		if err != nil {
			_ = file.Close()
			fail(w, http.StatusInternalServerError, "附件暂存失败："+err.Error())
			return
		}
		size, copyErr := io.Copy(tmp, file)
		closeErr := tmp.Close()
		_ = file.Close()
		if copyErr != nil || closeErr != nil {
			_ = os.Remove(tmp.Name())
			fail(w, http.StatusInternalServerError, "附件暂存失败："+errText(copyErr, closeErr))
			return
		}
		tmpPath = tmp.Name()

		if kind == chat.KindVoice && size > chat.MaxAttachmentBytes {
			_ = os.Remove(tmpPath)
			fail(w, http.StatusBadRequest, "语音超过大小上限")
			return
		}
		out.Name = name
		out.Mime = mimeByName(name)
		out.PayloadPath = tmpPath
		if (kind == chat.KindImage || kind == chat.KindFile) && size > chat.MaxAttachmentBytes {
			// 超限自动转大文件卡片：文件本体先搬进聊天存档（持久），
			// 消息只发引用，对方点「下载」时按需拉取。
			copied := chat.CopyAttachmentForSend(fpKeyOf(conv), tmpPath, name)
			if copied == "" {
				_ = os.Remove(tmpPath)
				fail(w, http.StatusInternalServerError, "附件归档失败")
				return
			}
			_ = os.Remove(tmpPath)
			out.Kind = chat.KindBigFile
			out.PayloadPath = copied
		}
	}
	if err := out.Validate(); err != nil {
		if tmpPath != "" && out.PayloadPath == tmpPath {
			_ = os.Remove(tmpPath)
		}
		fail(w, http.StatusBadRequest, err.Error())
		return
	}

	// 附件发送进度：推给页面，气泡里画进度条。
	if out.Kind != chat.KindText {
		out.Progress = func(sent, total int64) {
			s.hub.broadcast("chat-progress", map[string]any{
				"id": out.ID, "conv": fpKeyOf(conv), "sent": sent, "total": total,
			})
		}
	}

	// 立刻把「待发」消息推给页面（State 空 = 发送中），界面不用等网络。
	pending := chat.Message{
		ID: out.ID, Dir: "out", Kind: out.Kind, Name: out.Name, Mime: out.Mime,
		Text: out.Text, Path: out.PayloadPath, PeerFP: conv, PeerName: peerName,
		TS: time.Now().UnixMilli(),
	}
	pending.ReplyTo, pending.ReplyPreview, pending.ReplyActor = out.ReplyTo, out.ReplyPreview, out.ReplyActor
	s.hub.broadcast("chat-msg", pending)

	// 注意：本机监听挂了**不影响发送**——那是收消息的事，别把两件事捆死。
	s.chatMu.Lock()
	m, err := chat.Send(s.ctx, addr, conv, s.deviceName(), peerName, out)
	s.chatMu.Unlock()

	// 临时文件完成了使命（成功已归档 / 失败不保留）。
	if tmpPath != "" && out.PayloadPath == tmpPath {
		_ = os.Remove(tmpPath)
	}
	if err != nil {
		fail(w, http.StatusBadRequest, err.Error())
		return
	}
	m.PeerFP = conv
	m.ReplyTo, m.ReplyPreview, m.ReplyActor = out.ReplyTo, out.ReplyPreview, out.ReplyActor
	if m.State == "ok" {
		// 附件复制进聊天存档：历史里的路径必须指向本机也读得到的地方，
		// 否则发送方这边图片消息全是指向已删除临时文件的裂图。
		if out.Kind != chat.KindText && out.Kind != chat.KindBigFile {
			m.Path = chat.CopyAttachmentForSend(fpKeyOf(conv), out.PayloadPath, out.Name)
		}
		chat.UpsertContact(conv, "", true)
		_ = chat.AppendMessage(m)
	} else {
		// 失败也落库：历史里能看到那条红色「未送达」，而不是凭空消失。
		_ = chat.AppendMessage(m)
	}
	s.hub.broadcast("chat-msg", m)
	s.emitChatContacts()
	okJSON(w, map[string]any{"ok": true, "message": m})
}

// replyMeta 从本机会话历史里取出被引用消息的展示元数据。
// 历史里找不到就只透传 ID，页面显示退化引用条。
func (s *Service) replyMeta(convKey, replyTo string) (to, preview, actor string) {
	if strings.TrimSpace(replyTo) == "" {
		return "", "", ""
	}
	for _, m := range chat.ThreadConv(convKey, 0) {
		if m.ID == replyTo {
			if m.Dir == "out" || fpKeyOf(m.ActorFP) == fpKeyOf(s.fp) {
				actor = s.deviceName()
			} else if m.Actor != "" {
				actor = m.Actor
			} else {
				actor = m.PeerName
			}
			return m.ID, messagePreview(m), actor
		}
	}
	return replyTo, "", ""
}

// messagePreview 是引用条 / 提示里的一句话摘要。
func messagePreview(m chat.Message) string {
	if m.State == "recalled" {
		return "消息已撤回"
	}
	if m.Kind == chat.KindText {
		r := []rune(strings.TrimSpace(m.Text))
		if len(r) > 120 {
			return string(r[:120]) + "…"
		}
		return string(r)
	}
	label := "文件"
	switch m.Kind {
	case chat.KindImage:
		label = "图片"
	case chat.KindBigFile:
		label = "大文件"
	case chat.KindVoice:
		label = "语音"
	}
	return "[" + label + "] " + m.Name
}

/* ── 控制帧的发端（回应 / 撤回 / 编辑 / 已读 / 正在输入）── */

// sendConvControl 尽力把一个控制帧发给对端（fire-and-forget）。
// 路由实现在 chatroom.SendConvControl（两端共用）：群内主机扇出给其他
// 成员、成员发主机；1 对 1 直发。对端不在线就静默放弃——
// typing / read / react 丢了不值得知道。
func (s *Service) sendConvControl(convKey string, f chat.Frame) {
	s.rooms.SendConvControl(convKey, f)
}

// handleChatReact 本机加 / 撤表情回应：先落本地（立刻可见），再尽力发帧。
func (s *Service) handleChatReact(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Conv  string `json:"conv"`
		MsgID string `json:"msgId"`
		Emoji string `json:"emoji"`
		On    bool   `json:"on"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10)).Decode(&in); err != nil {
		fail(w, http.StatusBadRequest, "请求格式无效")
		return
	}
	conv := strings.ToLower(strings.TrimSpace(in.Conv))
	if conv == "" || in.MsgID == "" || in.Emoji == "" {
		fail(w, http.StatusBadRequest, "回应参数不完整")
		return
	}
	key := fpKeyOf(conv)
	self := chat.Reaction{Emoji: in.Emoji, ActorFP: s.fp, Actor: s.deviceName(), TS: time.Now().UnixMilli()}
	var list []chat.Reaction
	if in.On {
		list = chat.AddReaction(key, in.MsgID, self)
	} else {
		list = chat.RemoveReaction(key, in.MsgID, s.fp, in.Emoji)
	}
	s.sendConvControl(conv, chat.Frame{
		Type: "react", ID: in.MsgID, React: in.Emoji, ReactOn: in.On,
		Actor: s.deviceName(), ActorFP: s.fp,
	})
	s.hub.broadcast("chat-react", map[string]any{"conv": key, "msgID": in.MsgID, "reactions": list})
	okJSON(w, nil)
}

// handleChatRecall 撤回一条自己发出的消息（不限时）。
func (s *Service) handleChatRecall(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Conv  string `json:"conv"`
		MsgID string `json:"msgId"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10)).Decode(&in); err != nil {
		fail(w, http.StatusBadRequest, "请求格式无效")
		return
	}
	conv := strings.ToLower(strings.TrimSpace(in.Conv))
	key := fpKeyOf(conv)
	m, found := findThreadMsg(key, in.MsgID)
	if !found {
		fail(w, http.StatusNotFound, "消息不存在")
		return
	}
	if m.Dir != "out" && fpKeyOf(m.ActorFP) != fpKeyOf(s.fp) {
		fail(w, http.StatusForbidden, "只能撤回自己的消息")
		return
	}
	if _, applied := s.applyRecall(key, in.MsgID); !applied {
		fail(w, http.StatusBadRequest, "消息已撤回")
		return
	}
	s.sendConvControl(conv, chat.Frame{
		Type: "recall", ID: in.MsgID, Actor: s.deviceName(), ActorFP: s.fp,
	})
	okJSON(w, nil)
}

// handleChatEdit 修改自己发出的一条文本消息。
func (s *Service) handleChatEdit(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Conv  string `json:"conv"`
		MsgID string `json:"msgId"`
		Text  string `json:"text"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 32<<10)).Decode(&in); err != nil {
		fail(w, http.StatusBadRequest, "请求格式无效")
		return
	}
	conv := strings.ToLower(strings.TrimSpace(in.Conv))
	key := fpKeyOf(conv)
	m, found := findThreadMsg(key, in.MsgID)
	if !found {
		fail(w, http.StatusNotFound, "消息不存在")
		return
	}
	if m.Dir != "out" {
		fail(w, http.StatusForbidden, "只能编辑自己的消息")
		return
	}
	text := strings.TrimSpace(in.Text)
	if text == "" || len(text) > chat.MaxTextBytes {
		fail(w, http.StatusBadRequest, "文本为空或超长")
		return
	}
	updated, ok := chat.EditMessageText(key, in.MsgID, text)
	if !ok {
		fail(w, http.StatusBadRequest, "消息不能编辑")
		return
	}
	s.sendConvControl(conv, chat.Frame{Type: "edit", ID: in.MsgID, Text: text})
	s.hub.broadcast("chat-msg", updated)
	okJSON(w, nil)
}

// handleChatResend 重发一条失败的自己发出的消息。
//
// 为什么不复用 handleChatSend：那条路吃 multipart 原始文件，而失败消息
// 的附件原件早就不在了（发送失败不保留临时文件），历史里只有
// Path（普通附件发送成功后才会归档，失败的没有）。所以重发只对
// **文本**和大文件卡片（Path 指向聊天存档里的持久件）有意义；
// 普通附件失败后原件已删，只能提示用户重新选文件。
//
// 语义上「重发」= 新建一条同内容的消息，不是改旧消息的状态：
// 旧气泡保持红色（它确实没送到），新气泡独立经历 pending → ok/failed。
// 这样时间线是诚实的，对方也不会因为两次投递收到两条一模一样的消息
// 而困惑——旧的那条从未到达。
func (s *Service) handleChatResend(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Conv  string `json:"conv"`
		MsgID string `json:"msgId"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10)).Decode(&in); err != nil {
		fail(w, http.StatusBadRequest, "请求格式无效")
		return
	}
	conv := strings.ToLower(strings.TrimSpace(in.Conv))
	key := fpKeyOf(conv)
	m, found := findThreadMsg(key, in.MsgID)
	if !found {
		fail(w, http.StatusNotFound, "消息不存在")
		return
	}
	if m.Dir != "out" {
		fail(w, http.StatusForbidden, "只能重发自己发出的消息")
		return
	}
	if m.State != "failed" {
		fail(w, http.StatusBadRequest, "只有未送达的消息才能重发")
		return
	}
	if m.Kind != chat.KindText && m.Kind != chat.KindBigFile {
		fail(w, http.StatusBadRequest, "附件原件已不在，请重新选择文件发送")
		return
	}
	if m.Kind == chat.KindBigFile {
		// 大文件卡片的 Path 指向聊天存档，重发时文件必须还在。
		if m.Path == "" {
			fail(w, http.StatusBadRequest, "大文件存档已丢失，请重新发送")
			return
		}
		if _, err := os.Stat(m.Path); err != nil {
			fail(w, http.StatusBadRequest, "大文件存档已丢失，请重新发送")
			return
		}
	}

	// 群消息的重发走编排层（编序 / 扇出 / 主机分支都在那里），
	// 只有 1 对 1 才在这里直接拨号。
	if room, isRoom := chat.FindRoom(conv); isRoom {
		sent, err := s.rooms.SendRoom(room.ID, string(m.Kind), m.Text, m.Path, m.ReplyTo)
		if err != nil {
			fail(w, http.StatusBadRequest, err.Error())
			return
		}
		okJSON(w, map[string]any{"ok": true, "message": *sent})
		return
	}

	out := chat.Outgoing{
		ID:           chat.NewMessageID(),
		Kind:         m.Kind,
		Text:         m.Text,
		Name:         m.Name,
		Mime:         m.Mime,
		PayloadPath:  m.Path,
		ReplyTo:      m.ReplyTo,
		ReplyPreview: m.ReplyPreview,
		ReplyActor:   m.ReplyActor,
	}
	if err := out.Validate(); err != nil {
		fail(w, http.StatusBadRequest, err.Error())
		return
	}

	peer, online := s.peerByFingerprint(conv)
	contact, hasContact := chat.FindContact(conv)
	if !online || peer.ChatPort <= 0 {
		if !hasContact || contact.ChatAddr == "" {
			fail(w, http.StatusBadRequest, "对方不在线，无法重发")
			return
		}
	}
	addr := s.chatDialAddr(conv, "")
	if addr == "" {
		fail(w, http.StatusBadRequest, "对方没有可用的聊天地址")
		return
	}
	peerName := conv
	if online && peer.Name != "" {
		peerName = peer.Name
	}
	if hasContact {
		peerName = contact.Name
	}

	if out.Kind != chat.KindText {
		out.Progress = func(sent, total int64) {
			s.hub.broadcast("chat-progress", map[string]any{
				"id": out.ID, "conv": key, "sent": sent, "total": total,
			})
		}
	}
	pending := chat.Message{
		ID: out.ID, Dir: "out", Kind: out.Kind, Name: out.Name, Mime: out.Mime,
		Text: out.Text, Path: out.PayloadPath, PeerFP: conv, PeerName: peerName,
		TS: time.Now().UnixMilli(),
	}
	pending.ReplyTo, pending.ReplyPreview, pending.ReplyActor = out.ReplyTo, out.ReplyPreview, out.ReplyActor
	s.hub.broadcast("chat-msg", pending)

	s.chatMu.Lock()
	sent, err := chat.Send(s.ctx, addr, conv, s.deviceName(), peerName, out)
	s.chatMu.Unlock()
	if err != nil {
		fail(w, http.StatusBadRequest, err.Error())
		return
	}
	sent.PeerFP = conv
	sent.ReplyTo, sent.ReplyPreview, sent.ReplyActor = out.ReplyTo, out.ReplyPreview, out.ReplyActor
	if sent.State == "ok" {
		// 普通附件重发成功后同样要把原件归档（Path 才有意义）。
		if out.Kind != chat.KindText && out.Kind != chat.KindBigFile {
			sent.Path = chat.CopyAttachmentForSend(key, out.PayloadPath, out.Name)
		}
		chat.UpsertContact(conv, "", true)
	}
	_ = chat.AppendMessage(sent)
	s.hub.broadcast("chat-msg", sent)
	s.emitChatContacts()
	okJSON(w, map[string]any{"ok": true, "message": sent})
}

// handleChatRead 把一批「我已读的来信」落盘并尽力回执。
// reads.json 去重，重复调用只回执增量；同时清掉这个会话的未读计数。
func (s *Service) handleChatRead(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Conv string   `json:"conv"`
		IDs  []string `json:"ids"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&in); err != nil {
		fail(w, http.StatusBadRequest, "请求格式无效")
		return
	}
	conv := strings.ToLower(strings.TrimSpace(in.Conv))
	if conv == "" || len(in.IDs) == 0 {
		okJSON(w, nil)
		return
	}
	key := fpKeyOf(conv)
	// 群会话：回执「别人发的」消息（per-actor 记录 + 经主机转交 /
	// 主机扇出，chatroom.SendRoomReads 内部增量去重），同时清本机角标。
	if _, isRoom := chat.FindRoom(conv); isRoom {
		valid := map[string]bool{}
		for _, m := range chat.ThreadConv(key, 0) {
			if m.Dir == "in" {
				valid[m.ID] = true
			}
		}
		pending := make([]string, 0, len(in.IDs))
		for _, id := range in.IDs {
			if valid[strings.TrimSpace(id)] {
				pending = append(pending, strings.TrimSpace(id))
			}
		}
		if len(pending) > 0 {
			_ = s.rooms.SendRoomReads(conv, pending)
		}
		s.mu.Lock()
		delete(s.unread, key)
		s.mu.Unlock()
		s.hub.broadcast("chat-unread", map[string]any{"unread": s.unreadSnapshot()})
		okJSON(w, nil)
		return
	}
	valid := map[string]bool{}
	for _, m := range chat.ThreadConv(key, 0) {
		if m.Dir == "in" {
			valid[m.ID] = true
		}
	}
	pending := make([]string, 0, len(in.IDs))
	for _, id := range in.IDs {
		if valid[strings.TrimSpace(id)] {
			pending = append(pending, strings.TrimSpace(id))
		}
	}
	if len(pending) == 0 {
		okJSON(w, nil)
		return
	}
	added := chat.MarkRead(key, pending, time.Now().UnixMilli())
	if len(added) > 0 {
		s.sendConvControl(conv, chat.Frame{Type: "read", IDs: added})
	}
	s.mu.Lock()
	delete(s.unread, key)
	s.mu.Unlock()
	s.hub.broadcast("chat-unread", map[string]any{"unread": s.unreadSnapshot()})
	s.emitChatContacts()
	okJSON(w, nil)
}

// typingThrottleMin 是「正在输入」的节流窗口（与 GUI 前端同款：3 秒至多一帧）。
const typingThrottleMin = 3 * time.Second

// handleChatTyping 发「正在输入」提示（节流；失败静默）。
func (s *Service) handleChatTyping(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Conv string `json:"conv"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&in); err != nil {
		fail(w, http.StatusBadRequest, "请求格式无效")
		return
	}
	conv := strings.ToLower(strings.TrimSpace(in.Conv))
	if conv == "" {
		okJSON(w, nil)
		return
	}
	s.mu.Lock()
	if s.lastTyping == nil {
		s.lastTyping = make(map[string]time.Time)
	}
	if now := time.Now(); now.Sub(s.lastTyping[conv]) < typingThrottleMin {
		s.mu.Unlock()
		okJSON(w, nil)
		return
	}
	s.lastTyping[conv] = time.Now()
	s.mu.Unlock()

	crash.Guard("webui-chat-typing", func() {
		// 群会话：typing 带房间经主机转交（帧 Actor 由编排层回填）；
		// 1 对 1 直发对端。
		if _, isRoom := chat.FindRoom(conv); isRoom {
			_ = s.rooms.SendRoomTyping(conv)
			return
		}
		s.sendConvControl(conv, chat.Frame{Type: "typing"})
	})
	okJSON(w, nil)
}

/* ── 大文件卡片 ── */

// pullTimeoutForBigFile 按文件大小估算拉取超时（与 desktop 同口径）：
// 按 1 MB/s 的保守底线给时间，下限 2 分钟，上限 30 分钟。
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

// handleChatPull 拉取一张收到的大文件卡片指向的文件（点「下载」时调用）。
// 已经有文件（重复点击）时直接返回现有路径，幂等。
func (s *Service) handleChatPull(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Conv  string `json:"conv"`
		MsgID string `json:"msgId"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10)).Decode(&in); err != nil {
		fail(w, http.StatusBadRequest, "请求格式无效")
		return
	}
	conv := strings.ToLower(strings.TrimSpace(in.Conv))
	msgID := strings.TrimSpace(in.MsgID)
	if conv == "" || msgID == "" {
		fail(w, http.StatusBadRequest, "拉取参数不完整")
		return
	}
	key := fpKeyOf(conv)

	// 同 ID 可能有多条（发送方的 out 原件与接收方的 in 卡片）：
	// 拉取方要的是自己这条，优先取 in 记录。
	var m chat.Message
	for _, x := range chat.ThreadConv(key, 0) {
		if x.ID != msgID {
			continue
		}
		if m.ID == "" || (x.Dir == "in" && m.Dir != "in") {
			m = x
		}
	}
	if m.ID == "" {
		fail(w, http.StatusNotFound, "消息不存在或已过期")
		return
	}
	if m.Kind != chat.KindBigFile {
		fail(w, http.StatusBadRequest, "这条消息不是大文件卡片")
		return
	}
	if m.Path != "" {
		okJSON(w, map[string]any{"ok": true, "path": m.Path})
		return
	}
	// 群消息的来源是卡片作者（ActorFP），1 对 1 是对端（PeerFP）。
	src := strings.ToLower(m.PeerFP)
	if m.Room != "" {
		src = strings.ToLower(m.ActorFP)
	}
	if src == "" || fpKeyOf(src) == fpKeyOf(s.fp) {
		fail(w, http.StatusBadRequest, "无法确定文件来源")
		return
	}
	peer, ok := s.peerByFingerprint(src)
	if !ok || peer.ChatPort <= 0 {
		fail(w, http.StatusBadRequest, "对方不在线，无法拉取")
		return
	}
	total := m.Size
	if total <= 0 {
		fail(w, http.StatusBadRequest, "卡片没有登记文件大小")
		return
	}

	ctx, cancel := context.WithTimeout(s.ctx, pullTimeoutForBigFile(total))
	defer cancel()
	progress := func(sent, t int64) {
		s.hub.broadcast("chat-progress", map[string]any{"id": msgID, "conv": key, "sent": sent, "total": t})
	}
	// 落盘复用 SaveAttachment（重名避让 + 白名单目录）；写一半失败时
	// SaveAttachment 会清掉残留文件，不留半截垃圾。
	path, err := chat.SaveAttachment(key, m.Name, func(w *os.File) error {
		return chat.PullFile(ctx, s.chatDialAddr(src, peer.Addr), src, s.deviceName(), msgID,
			func(rd io.Reader, t int64) error {
				return chat.CopyWithProgress(w, rd, t, progress)
			})
	})
	if err != nil {
		fail(w, http.StatusBadRequest, "拉取失败："+err.Error())
		return
	}
	// 卡片消息原地补上路径，再推一次定稿消息让页面把「下载」换成「打开」。
	chat.UpdateMessagePath(key, msgID, path)
	m.Path = path
	s.hub.broadcast("chat-msg", m)
	okJSON(w, map[string]any{"ok": true, "path": path})
}

/* ── 附件读取 ── */

// handleChatFile 把一个聊天附件读给页面（图片 / 语音的内联展示、文件的下载）。
// 白名单口径与 desktop.ChatReadAttachment 一致：只放行聊天数据目录下的
// 路径，其余一律 403——这个端点能读到文件内容，绝不能变成任意文件读取。
func (s *Service) handleChatFile(w http.ResponseWriter, r *http.Request) {
	path := strings.TrimSpace(r.URL.Query().Get("path"))
	if path == "" {
		http.Error(w, "missing path", http.StatusBadRequest)
		return
	}
	dir, err := chat.DataDir()
	if err != nil {
		http.Error(w, "chat dir unavailable", http.StatusInternalServerError)
		return
	}
	clean, err := filepath.Abs(filepath.Clean(path))
	if err != nil || !strings.HasPrefix(clean, dir+string(os.PathSeparator)) {
		http.Error(w, "path not allowed", http.StatusForbidden)
		return
	}
	info, err := os.Stat(clean)
	if err != nil || info.IsDir() {
		http.Error(w, "not found", http.StatusNotFound)
		return
	}
	name := filepath.Base(clean)
	isImage := strings.HasPrefix(mimeByName(name), "image/")
	isAudio := strings.HasPrefix(mimeByName(name), "audio/")
	if isImage || isAudio {
		// 图片 / 语音内联展示（img / audio 标签直接吃）。
		w.Header().Set("Content-Type", mimeByName(name))
		w.Header().Set("Cache-Control", "private, max-age=3600")
		http.ServeFile(w, r, clean)
		return
	}
	// 其余按附件下载：FormatMediaType 会按 RFC 5987 把中文名编成 filename*。
	w.Header().Set("Content-Disposition",
		mime.FormatMediaType("attachment", map[string]string{"filename": name}))
	http.ServeFile(w, r, clean)
}

/* ── 辅助 ── */

// fpKeyOf 把指纹 / 会话键归一（chat 包内 fpKey 的包外口径）。
func fpKeyOf(s string) string { return chat.NormalizeKey(s) }

// mimeByName 按扩展名猜 MIME；猜不出按二进制流处理，浏览器照样能下载。
func mimeByName(name string) string {
	switch strings.ToLower(filepath.Ext(name)) {
	case ".png":
		return "image/png"
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".webp":
		return "image/webp"
	case ".gif":
		return "image/gif"
	case ".pdf":
		return "application/pdf"
	case ".txt", ".md":
		return "text/plain"
	case ".webm":
		return "audio/webm"
	case ".m4a", ".mp4a":
		return "audio/mp4"
	case ".ogg", ".oga", ".opus":
		return "audio/ogg"
	case ".mp3":
		return "audio/mpeg"
	case ".wav":
		return "audio/wav"
	default:
		if t := mime.TypeByExtension(strings.ToLower(filepath.Ext(name))); t != "" {
			return t
		}
		return "application/octet-stream"
	}
}
