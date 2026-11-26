package chatroom

// 群聊（二期 · 仅局域网 · 星型房间）的房间生命周期与消息收发。
//
// 拓扑：发起方是主机（HostFP = 自己），所有成员的消息先到主机，
// 主机统一分配 Seq 后扇出给其他成员 —— 顺序全房一致，没有分布式共识。
// 成员掉线不影响别人；它错过的消息靠主机留存的房间历史 + gpull 按序补齐。
//
// 职责边界（与 chat 包的分工同一期）：
//   - internal/chat 管协议帧、拨号、监听、存储原语；
//   - 这里管房间生命周期（建/邀/退/散）、编序与扇出的编排、事件推送。
//
// 本文件原样自 internal/desktop/chat_room.go 搬移（2026-11-21，两端共用），
// 仅做三处机械替换：Service 粘合点 → Env；errCode → 普通 error；
// 群成员发送的附件在落库前归档（与 1 对 1 发送同口径，desktop 侧原本
// 只在主机分支归档，成员分支借这次搬移补齐）。

import (
	"context"
	"fmt"
	"github.com/yankdrop/client/internal/logging"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/yankdrop/client/internal/chat"
)

/* ── 房间生命周期 ── */

// CreateRoom 发起群聊：本机当主机，拉在线的好友进群。
// 每个成员单独投递 invite（一发一连）；失败的成员进 Errors，
// 不阻塞其他人入群 —— 之后可以再用 InviteMembers 补拉。
func (h *Hub) CreateRoom(name string, memberFPs []string) (*RoomInviteResult, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		name = "群聊"
	}
	if len(name) > 60 {
		return nil, fmt.Errorf("群名太长（上限 60 字）")
	}
	self := h.env.SelfFP()
	roster := []chat.RoomMember{{FP: self, Name: h.env.SelfName()}}
	seen := map[string]bool{self: true}
	for _, fp := range memberFPs {
		fp = strings.ToLower(strings.TrimSpace(fp))
		if fp == "" || seen[fp] || fp == self {
			continue
		}
		seen[fp] = true
		if len(roster) >= chat.MaxRoomMembers {
			return nil, fmt.Errorf("群人数上限 %d 人", chat.MaxRoomMembers)
		}
		display := shortKey(fp)
		if peer, ok := h.env.PeerChat(fp); ok {
			display = peer.Name
		} else if c, ok := chat.FindContact(fp); ok {
			display = c.Name
		}
		roster = append(roster, chat.RoomMember{FP: fp, Name: display})
	}
	r := chat.Room{
		ID:        chat.NewMessageID(),
		Name:      name,
		HostFP:    self,
		Members:   roster,
		CreatedAt: time.Now().UnixMilli(),
	}
	chat.UpsertRoom(r, false, false)

	res := &RoomInviteResult{Room: h.roomDTO(r), Errors: map[string]string{}}
	inv := chat.Frame{Type: "invite", Room: r.ID, RName: r.Name, Members: r.Members, Notice: r.Notice, ID: chat.NewMessageID()}
	var pending []chat.RoomMember
	for _, m := range roster[1:] {
		if err := h.sendRoomControl(m.FP, inv); err != nil {
			// 不在线 / 投递失败 → 记入「待邀请」：主机在它上线后自动补发
			// invite（见 RetryPendingInvites），建群不再因离线半途而废。
			pending = append(pending, m)
			res.Errors[m.Name] = err.Error() + "（已记为待邀请，上线后自动补发）"
		}
	}
	if len(pending) > 0 {
		chat.SetRoomPending(r.ID, pending)
	}
	if len(res.Errors) == 0 {
		res.Errors = nil
	}
	h.EmitRooms()
	logging.Info("群聊已创建", "room", shortKey(r.ID), "members", len(r.Members), "pending", len(pending))
	return res, nil
}

// InviteMembers 向已有群加人（主机操作）：更新名册后，
// 给**所有**成员重发 invite —— invite 兼名册同步，老人也能看到新人。
func (h *Hub) InviteMembers(roomID string, memberFPs []string) (*RoomInviteResult, error) {
	r, ok := chat.FindRoom(roomID)
	if !ok {
		return nil, fmt.Errorf("群聊不存在")
	}
	if !r.IsHost(h.env.SelfFP()) {
		return nil, fmt.Errorf("只有群主能加人")
	}
	roster := r.Members
	seen := map[string]bool{}
	for _, m := range roster {
		seen[strings.ToLower(m.FP)] = true
	}
	for _, fp := range memberFPs {
		fp = strings.ToLower(strings.TrimSpace(fp))
		if fp == "" || seen[fp] {
			continue
		}
		seen[fp] = true
		if len(roster) >= chat.MaxRoomMembers {
			return nil, fmt.Errorf("群人数上限 %d 人", chat.MaxRoomMembers)
		}
		display := shortKey(fp)
		if peer, ok := h.env.PeerChat(fp); ok {
			display = peer.Name
		} else if c, ok := chat.FindContact(fp); ok {
			display = c.Name
		}
		roster = append(roster, chat.RoomMember{FP: fp, Name: display})
	}
	r, _ = chat.ReplaceRoomMembers(r.ID, roster)

	res := &RoomInviteResult{Room: h.roomDTO(r), Errors: map[string]string{}}
	inv := chat.Frame{Type: "invite", Room: r.ID, RName: r.Name, Members: r.Members, Notice: r.Notice, ID: chat.NewMessageID()}
	var pending []chat.RoomMember
	for _, m := range r.Members {
		if r.IsHost(m.FP) {
			continue // 自己不用发
		}
		if err := h.sendRoomControl(m.FP, inv); err != nil {
			// 只有**新加的**离线成员才进待邀请：老成员此前已同步过名册，
			// 一次投递失败不该把它们重新拉进补发队列。
			isNew := false
			for _, fp := range memberFPs {
				if strings.EqualFold(fp, m.FP) {
					isNew = true
					break
				}
			}
			if isNew {
				pending = append(pending, m)
			}
			res.Errors[m.Name] = err.Error()
		}
	}
	if len(pending) > 0 {
		merged := append(chat.PendingOf(r.ID), pending...)
		chat.SetRoomPending(r.ID, merged)
	}
	if len(res.Errors) == 0 {
		res.Errors = nil
	}
	h.EmitRooms()
	return res, nil
}

// LeaveRoom 退出 / 解散群聊：
//   - 成员退出：先给主机发 gleave（主机同步名册），再删本机房间记录；
//   - 主机解散：给所有在线成员发 gbye，再删本机房间记录。
//
// 会话历史与附件都保留（聊天记录是留档，退群不抹历史）。
func (h *Hub) LeaveRoom(roomID string) (bool, error) {
	r, ok := chat.FindRoom(roomID)
	if !ok {
		return false, fmt.Errorf("群聊不存在")
	}
	self := h.env.SelfFP()
	if r.IsHost(self) {
		// 解散：通知所有在线成员。
		bye := chat.Frame{Type: "gbye", Room: r.ID, ID: chat.NewMessageID()}
		for _, m := range r.Members {
			if r.IsHost(m.FP) {
				continue
			}
			if err := h.sendRoomControl(m.FP, bye); err != nil {
				logging.Warn("解散通知失败", "room", shortKey(r.ID), "member", shortKey(m.FP), "err", err)
			}
		}
	} else {
		// 退出：让主机把名册更新掉（失败不阻断本地退群）。
		leave := chat.Frame{Type: "gleave", Room: r.ID, ID: chat.NewMessageID()}
		if err := h.sendRoomControl(r.HostFP, leave); err != nil {
			logging.Warn("退出通知失败", "room", shortKey(r.ID), "err", err)
		}
	}
	removed := chat.RemoveRoom(r.ID)
	h.EmitRooms()
	return removed, nil
}

// sendRoomControl 把一帧群控制帧投给指定成员（在线才发，离线静默跳过——
// 解散 / 名册同步对离线成员没有实时意义，它上线后也带不回一个已解散的群）。
// 返回 error 表示「在线但投递失败」，调用方决定要不要上报。
func (h *Hub) sendRoomControl(fp string, f chat.Frame) error {
	peer, ok := h.env.PeerChat(fp)
	if !ok || peer.ChatPort <= 0 {
		return fmt.Errorf("对方不在线")
	}
	ctx, cancel := context.WithTimeout(h.env.Ctx(), chat.AckTimeoutForControl())
	defer cancel()
	return chat.SendControl(ctx, h.dialAddr(fp, peer), fp, h.env.SelfName(), f)
}

/* ── 群消息收发 ── */

// RoomHistory 返回房间会话（房间元数据 + 消息，时间正序）。
// 已读明细在这里合入：每条消息的 Readers = 该消息的全部读者（剔除
// 消息作者自己——作者的「已读 x/y」不把自己算进去），与 1 对 1 的
// ReadAt 合成同一口径（side-file 在读取层叠加，不进会话 JSONL）。
func (h *Hub) RoomHistory(roomID string, limit int) (*RoomThreadDTO, error) {
	r, ok := chat.FindRoom(roomID)
	if !ok {
		return nil, fmt.Errorf("群聊不存在")
	}
	if limit <= 0 || limit > chat.MaxHistoryLimit {
		limit = chat.MaxHistoryLimit
	}
	msgs := chat.ThreadRoom(r.ID, limit)
	marks := chat.RoomReadMarksOf(r.ID)
	for i := range msgs {
		if readers, ok := marks[msgs[i].ID]; ok && len(readers) > 0 {
			mine := make(map[string]int64, len(readers))
			for actor, ts := range readers {
				if fpKey(actor) == fpKey(msgs[i].ActorFP) {
					continue // 作者不算自己的已读
				}
				mine[actor] = ts
			}
			if len(mine) > 0 {
				msgs[i].Readers = mine
			}
		}
	}
	return &RoomThreadDTO{Room: h.roomDTO(r), Messages: msgs}, nil
}

// SendRoom 在群里发一条消息（文本 / 图片 / 文件），replyTo 非空时为引用回复。
//   - 主机：直接编序、落库、扇出，返回已定稿消息；
//   - 成员：发 gmsg 给主机，ack 带回主机分配的 Seq，落库后返回。
//
// 同步语义与 1 对 1 一致：等 ack 才定稿；发送中的占位先推给前端。
func (h *Hub) SendRoom(roomID, kind, text, filePath, replyTo string) (*chat.Message, error) {
	r, ok := chat.FindRoom(roomID)
	if !ok {
		return nil, fmt.Errorf("群聊不存在")
	}
	kind = strings.ToLower(strings.TrimSpace(kind))
	out := chat.Outgoing{
		ID:   chat.NewMessageID(),
		Kind: chat.Kind(kind),
		Text: text,
		Room: r.ID,
	}
	out.ReplyTo, out.ReplyPreview, out.ReplyActor = h.replyMeta(fpKey(r.ID), replyTo)
	// @提及：从正文 @名字 解析成成员指纹，随帧透传，接收端判断「有人 @ 我」。
	out.Mentions = h.ResolveMentions(r, text)
	if out.Kind != chat.KindText {
		out.Name = displayNameFromPath(filePath)
		out.Mime = mimeFromName(out.Name)
		out.PayloadPath = filePath
		// 语音不升级大文件卡片（与 1 对 1 同口径，见 chat.go ChatSend）。
		if out.Kind == chat.KindVoice {
			if info, statErr := os.Stat(filePath); statErr != nil {
				return nil, fmt.Errorf("录音文件不存在")
			} else if info.Size() > chat.MaxAttachmentBytes {
				return nil, fmt.Errorf("语音超过大小上限")
			}
		}
		// 与 1 对 1 相同的大文件自动转卡片（见 chat.go ChatSend 注释）。
		if out.Kind == chat.KindImage || out.Kind == chat.KindFile {
			if info, statErr := os.Stat(filePath); statErr == nil && info.Size() > chat.MaxAttachmentBytes {
				out.Kind = chat.KindBigFile
			}
		}
		out.Progress = func(sent, total int64) {
			h.env.Emit(EventChatProgress, ProgressDTO{ID: out.ID, Conv: r.ID, Sent: sent, Total: total})
		}
	}
	if err := out.Validate(); err != nil {
		return nil, fmt.Errorf("%s", err.Error())
	}

	self := h.env.SelfFP()
	pending := chat.Message{
		ID: out.ID, Dir: "out", Kind: out.Kind, Name: out.Name, Mime: out.Mime,
		Text: out.Text, Path: out.PayloadPath, Room: r.ID,
		Actor: h.env.SelfName(), ActorFP: self,
		TS: time.Now().UnixMilli(),
	}
	pending.ReplyTo, pending.ReplyPreview, pending.ReplyActor = out.ReplyTo, out.ReplyPreview, out.ReplyActor
	h.env.Emit(EventChatMessage, pending)

	if r.IsHost(self) {
		m := h.hostSendRoomMessage(r, out)
		h.env.Emit(EventChatMessage, m)
		return &m, nil
	}

	// 成员：必须主机在线才能发（星型拓扑没有绕过主机的路径）。
	if !r.HasMember(self) {
		return nil, fmt.Errorf("你已不在群成员名单里")
	}
	hostPeer, ok := h.env.PeerChat(r.HostFP)
	if !ok || hostPeer.ChatPort <= 0 {
		m := pending
		m.State = "failed"
		m.Err = "群主不在线，消息未发出"
		_ = chat.AppendMessage(m)
		h.env.Emit(EventChatMessage, m)
		return &m, nil
	}

	h.sendMu.Lock()
	m, err := chat.Send(h.env.Ctx(), h.dialAddr(r.HostFP, hostPeer), r.HostFP, h.env.SelfName(), "群主", out)
	h.sendMu.Unlock()
	if err != nil {
		return nil, fmt.Errorf("%s", err.Error())
	}
	m.Room = r.ID
	m.Actor, m.ActorFP = h.env.SelfName(), self
	m.ReplyTo, m.ReplyPreview, m.ReplyActor = out.ReplyTo, out.ReplyPreview, out.ReplyActor
	if m.State == "ok" {
		// 附件复制进房间存档：历史里的路径必须指向本机也读得到的地方
		//（与 1 对 1 发送同口径；主机分支在 hostSendRoomMessage 里做）。
		if out.Kind != chat.KindText && out.Kind != chat.KindBigFile {
			m.Path = chat.CopyAttachmentForSend(fpKey(r.ID), out.PayloadPath, out.Name)
		}
		_ = chat.AppendMessage(m)
		chat.SetRoomSeq(r.ID, m.Seq)
		chat.UpsertRoom(chat.Room{ID: r.ID}, false, true)
	} else {
		// 同 1 对 1：失败原因写日志，图片发不出去时能直接查到。
		logging.Warn("群聊消息发送失败", "room", shortKey(r.ID), "kind", out.Kind, "err", m.Err)
		_ = chat.AppendMessage(m)
	}
	h.env.Emit(EventChatMessage, m)
	return &m, nil
}

// hostSendRoomMessage 主机发自己的群消息：编序 → 落库 → 异步扇出。
func (h *Hub) hostSendRoomMessage(r chat.Room, out chat.Outgoing) chat.Message {
	self := h.env.SelfFP()
	seq, err := chat.NextRoomSeq(r.ID)
	if err != nil {
		return chat.Message{ID: out.ID, Dir: "out", Kind: out.Kind, Name: out.Name, Text: out.Text,
			Room: r.ID, Actor: h.env.SelfName(), ActorFP: self,
			TS: time.Now().UnixMilli(), State: "failed", Err: err.Error()}
	}
	m := chat.Message{
		ID: out.ID, Dir: "out", Kind: out.Kind, Name: out.Name, Mime: out.Mime,
		Text: out.Text, Path: out.PayloadPath, Room: r.ID, Seq: seq,
		Actor: h.env.SelfName(), ActorFP: self,
		Mentions: out.Mentions,
		TS:       time.Now().UnixMilli(), State: "ok",
	}
	m.ReplyTo, m.ReplyPreview, m.ReplyActor = out.ReplyTo, out.ReplyPreview, out.ReplyActor
	// 主机发的附件复制进房间存档（扇出与补拉都从这里读）。
	// 大文件卡片例外：2 GB 级的文件复制一份纯属浪费磁盘——
	// 卡片只登记原件路径，成员直接从原件拉取；原件被移走则拉取报错。
	if out.Kind != chat.KindText && out.Kind != chat.KindBigFile {
		m.Path = chat.CopyAttachmentForSend(r.ID, out.PayloadPath, out.Name)
	}
	_ = chat.AppendMessage(m)
	chat.UpsertRoom(chat.Room{ID: r.ID}, false, true)
	h.fanoutRoomMessage(r, m)
	return m
}

// fanoutRoomMessage 把一条已定稿的群消息推给其他成员（异步，不阻塞发送方 ack）。
// 单个成员失败只影响它自己：它回来后用 gpull 补齐。
func (h *Hub) fanoutRoomMessage(r chat.Room, m chat.Message) {
	frame := chat.Frame{
		Type: "gmsg", Room: m.Room, Seq: m.Seq, ID: m.ID,
		Kind: m.Kind, Name: m.Name, Mime: m.Mime, Text: m.Text,
		Actor: m.Actor, ActorFP: m.ActorFP,
		Size: m.Size,
		Mentions: m.Mentions,
	}
	frame.ReplyTo, frame.ReplyPreview, frame.ReplyActor = m.ReplyTo, m.ReplyPreview, m.ReplyActor
	payloadPath := m.Path
	if m.Kind == chat.KindBigFile {
		// 卡片扇出不带文件本体：Size 必须归零（那是「紧随字节数」），
		// 真实大小放 RefSize；成员点「下载」时从卡片作者（ActorFP）拉取。
		frame.Size = 0
		frame.RefSize = m.Size
		payloadPath = ""
	}
	from := m.Actor
	self := h.env.SelfFP()
	go func() {
		h.fanoutMu.Lock()
		defer h.fanoutMu.Unlock()
		for _, mem := range r.Members {
			fp := strings.ToLower(mem.FP)
			if fp == self || fp == strings.ToLower(m.ActorFP) {
				continue // 自己与原始发送人不用推
			}
			peer, ok := h.env.PeerChat(fp)
			if !ok || peer.ChatPort <= 0 {
				continue // 离线成员靠 gpull 补齐
			}
			ctx, cancel := context.WithTimeout(h.env.Ctx(), 15*time.Second)
			err := chat.Forward(ctx, h.dialAddr(fp, peer), fp, from, frame, payloadPath)
			cancel()
			if err != nil {
				logging.Warn("群消息扇出失败", "room", shortKey(m.Room), "seq", m.Seq, "to", shortKey(mem.FP), "err", err)
			}
		}
	}()
}

/* ── 补拉 ── */

// PullRoom 成员向主机补拉缺失消息（Seq > 本机最大 Seq 的部分）。
// 返回补到的条数。主机不在线时报错，前端保持按钮可重试。
func (h *Hub) PullRoom(roomID string) (int, error) {
	r, ok := chat.FindRoom(roomID)
	if !ok {
		return 0, fmt.Errorf("群聊不存在")
	}
	if r.IsHost(h.env.SelfFP()) {
		return 0, fmt.Errorf("群主不需要补拉")
	}
	hostPeer, ok := h.env.PeerChat(r.HostFP)
	if !ok || hostPeer.ChatPort <= 0 {
		return 0, fmt.Errorf("群主不在线，无法补拉")
	}
	maxSeq := int64(0)
	for _, m := range chat.ThreadRoom(r.ID, 0) {
		if m.Seq > maxSeq {
			maxSeq = m.Seq
		}
	}
	ctx, cancel := context.WithTimeout(h.env.Ctx(), 120*time.Second)
	defer cancel()
	count := 0
	err := chat.Pull(ctx, h.dialAddr(r.HostFP, hostPeer), r.HostFP, h.env.SelfName(), r.ID, maxSeq, func(f chat.Frame, payload []byte) error {
		if f.Type != "gmsg" {
			return nil
		}
		m := chat.Message{
			ID: f.ID, Dir: "in", Room: r.ID, Seq: f.Seq,
			Actor: f.Actor, ActorFP: f.ActorFP,
			Mentions: f.Mentions,
			TS:       time.Now().UnixMilli(),
		}
		m.ReplyTo, m.ReplyPreview, m.ReplyActor = f.ReplyTo, f.ReplyPreview, f.ReplyActor
		if err := h.ingestGroupMessage(m, chat.Kind(f.Kind), f.Name, f.Mime, f.Text, payload, f.RefSize); err != nil {
			logging.Warn("补拉消息落库失败", "room", shortKey(r.ID), "id", f.ID, "err", err)
			return nil // 单条失败不中断整体补拉
		}
		chat.SetRoomSeq(r.ID, f.Seq)
		count++
		return nil
	})
	if err != nil {
		return count, fmt.Errorf("补拉失败：%s", err.Error())
	}
	h.EmitRooms()
	return count, nil
}

/* ── 引用条与附件名的小助手（desktop / webui 各有同款，此处供编排层内部使用）── */

// replyMeta 从本机会话历史里取出被引用消息的展示元数据。
// convKey 是归一后的会话键（指纹或房间 ID）。
// 历史里找不到（比如引用的是很老的消息）就只透传 ID，前端显示退化引用条。
func (h *Hub) replyMeta(convKey, replyTo string) (to, preview, actor string) {
	if strings.TrimSpace(replyTo) == "" {
		return "", "", ""
	}
	for _, m := range chat.ThreadConv(convKey, 0) {
		if m.ID == replyTo {
			self := h.env.SelfFP()
			if m.Dir == "out" || fpKey(m.ActorFP) == self {
				actor = h.env.SelfName()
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

// messagePreview 是引用条 / 通知里的一句话摘要。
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
	if m.Kind == chat.KindImage {
		label = "图片"
	}
	if m.Kind == chat.KindBigFile {
		label = "大文件"
	}
	if m.Kind == chat.KindVoice {
		label = "语音"
	}
	return "[" + label + "] " + m.Name
}

// displayNameFromPath 取路径的文件名部分（附件展示名）。
func displayNameFromPath(path string) string {
	return filepath.Base(strings.ReplaceAll(path, "\\", "/"))
}

// mimeFromName 按扩展名猜 MIME；猜不出按二进制流处理，浏览器照样能下载。
func mimeFromName(name string) string {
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
		return "application/octet-stream"
	}
}
