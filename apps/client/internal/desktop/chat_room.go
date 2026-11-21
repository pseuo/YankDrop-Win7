package desktop

// 群聊（二期 · 仅局域网 · 星型房间）在 GUI 服务层的落点。
//
// 拓扑：发起方是主机（HostFP = 自己），所有成员的消息先到主机，
// 主机统一分配 Seq 后扇出给其他成员 —— 顺序全房一致，没有分布式共识。
// 成员掉线不影响别人；它错过的消息靠主机留存的房间历史 + gpull 按序补齐。
//
// 职责边界（与 chat 包的分工同一期）：
//   - internal/chat 管协议帧、拨号、监听、存储原语；
//   - 这里管房间生命周期（建/邀/退/散）、编序与扇出的编排、事件推送。

import (
	"context"
	"fmt"
	"log/slog"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/yankdrop/client/internal/chat"
	"github.com/yankdrop/client/internal/transfer"
)

// EventChatRooms 在房间列表变化（建房 / 被拉群 / 名册同步 / 解散）时推送，
// 载荷是 []RoomDTO 快照。前端直接整表替换。
const EventChatRooms = "chat:rooms"

// RoomMemberDTO 是群成员的一行展示数据（在线状态已回填）。
type RoomMemberDTO struct {
	FP     string `json:"fp"`
	Name   string `json:"name"`
	Online bool   `json:"online"`
	Self   bool   `json:"self"` // 是本机
	Host   bool   `json:"host"` // 是主机
}

// RoomDTO 是房间列表 / 会话头的数据。
type RoomDTO struct {
	ID        string          `json:"id"`
	Name      string          `json:"name"`
	HostFP    string          `json:"hostFp"`
	IsHost    bool            `json:"isHost"`
	Members   []RoomMemberDTO `json:"members"`
	CreatedAt int64           `json:"createdAt"`
	LastMsgAt int64           `json:"lastMsgAt,omitempty"`
	// LastSeq：主机侧 = 已分配的最大序号；成员侧 = 最近收到的序号。
	LastSeq int64 `json:"lastSeq"`
	// MaxSeq 是本机历史里的最大 Seq；Gap = LastSeq - MaxSeq，
	// >0 表示断线期间错过了消息（前端显示「补拉缺失消息」按钮）。
	MaxSeq int64 `json:"maxSeq"`
	Gap    int64 `json:"gap"`
	// Pinned 是本机是否置顶了这个会话（纯本地偏好，列表排序用）。
	Pinned bool `json:"pinned"`
	// HostOnline 是成员侧视角：主机在不在线（决定能不能发消息 / 补拉）。
	HostOnline bool   `json:"hostOnline"`
	HostAddr   string `json:"hostAddr,omitempty"`
}

// RoomThreadDTO 是 ChatRoomHistory 的返回：房间元数据 + 消息。
type RoomThreadDTO struct {
	Room     RoomDTO        `json:"room"`
	Messages []chat.Message `json:"messages"`
}

// RoomInviteResult 是建房 / 加人的结果：逐成员的投递结论。
type RoomInviteResult struct {
	Room   RoomDTO           `json:"room"`
	Errors map[string]string `json:"errors,omitempty"` // 成员名 → 失败原因（空 = 全部成功）
}

// roomFanoutMu 串行化所有房间的扇出：同一房间两条消息并发扇出时，
// 不锁的话成员可能先收到 Seq=5 再收到 Seq=4（各走各的连接）。
// 全局一把锁足够：局域网消息小，扇出是毫秒级操作。
var roomFanoutMu sync.Mutex

// selfFingerprint 是本机的证书指纹（聊天身份）。
func (s *Service) selfFingerprint() string {
	if s.selfFPOverride != "" {
		return s.selfFPOverride
	}
	return strings.ToLower(transfer.CertificateFingerprint())
}

// shortKey 是日志用的短标识（指纹 / 房间 ID 的前 8 位），
// 对来自网络的字符串做长度防护，避免越界切片。
func shortKey(id string) string {
	if len(id) > 8 {
		return id[:8]
	}
	return id
}

// roomDTO 把 chat.Room 组装成给前端的形状（在线状态、gap 计算都在这）。
func (s *Service) roomDTO(r chat.Room) RoomDTO {
	self := s.selfFingerprint()
	dto := RoomDTO{
		ID:        r.ID,
		Name:      r.Name,
		HostFP:    r.HostFP,
		IsHost:    r.IsHost(self),
		CreatedAt: r.CreatedAt,
		LastMsgAt: r.LastMsgAt,
		LastSeq:   r.Seq,
		Pinned:    r.Pinned,
	}
	for _, m := range r.Members {
		mdto := RoomMemberDTO{FP: m.FP, Name: m.Name}
		if strings.ToLower(m.FP) == self {
			mdto.Self = true
			mdto.Online = true
		} else if peer, ok := s.peerByFingerprint(m.FP); ok {
			mdto.Online = true
			if mdto.Name == "" {
				mdto.Name = peer.DisplayName
			}
		}
		if strings.ToLower(m.FP) == strings.ToLower(r.HostFP) {
			mdto.Host = true
		}
		dto.Members = append(dto.Members, mdto)
	}
	// 本机历史里的最大 Seq → 缺失条数。
	maxSeq := int64(0)
	for _, m := range chat.ThreadRoom(r.ID, 0) {
		if m.Seq > maxSeq {
			maxSeq = m.Seq
		}
	}
	dto.MaxSeq = maxSeq
	if r.Seq > maxSeq && !r.IsHost(self) {
		dto.Gap = r.Seq - maxSeq
	}
	// 成员视角：主机在不在线（能不能发消息 / 补拉）。
	if !dto.IsHost {
		if peer, ok := s.peerByFingerprint(r.HostFP); ok {
			dto.HostOnline = peer.ChatPort > 0
			dto.HostAddr = peer.Addr
		}
	}
	return dto
}

// emitChatRooms 推送房间列表快照。
func (s *Service) emitChatRooms() {
	rooms := chat.ListRooms()
	out := make([]RoomDTO, 0, len(rooms))
	for _, r := range rooms {
		out = append(out, s.roomDTO(r))
	}
	s.emit(EventChatRooms, out)
}

/* ── 房间生命周期 ── */

// ChatSelfFP 返回本机的聊天身份（证书指纹，小写 hex）。
// 前端用它判断「这个回应是不是我点的」（回应条上本机的那份可点击撤回）。
func (s *Service) ChatSelfFP() string { return s.selfFingerprint() }

// ChatRooms 返回房间列表。
func (s *Service) ChatRooms() []RoomDTO {
	rooms := chat.ListRooms()
	out := make([]RoomDTO, 0, len(rooms))
	for _, r := range rooms {
		out = append(out, s.roomDTO(r))
	}
	return out
}

// ChatCreateRoom 发起群聊：本机当主机，拉在线的好友进群。
// 每个成员单独投递 invite（一发一连）；失败的成员进 Errors，
// 不阻塞其他人入群 —— 之后可以再用 ChatInviteMembers 补拉。
func (s *Service) ChatCreateRoom(name string, memberFPs []string) (*RoomInviteResult, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		name = "群聊"
	}
	if len(name) > 60 {
		return nil, errCodeDetail(ErrCodeChatInvalid, "群名太长（上限 60 字）")
	}
	self := s.selfFingerprint()
	roster := []chat.RoomMember{{FP: self, Name: s.deviceDisplayName()}}
	seen := map[string]bool{self: true}
	for _, fp := range memberFPs {
		fp = strings.ToLower(strings.TrimSpace(fp))
		if fp == "" || seen[fp] || fp == self {
			continue
		}
		seen[fp] = true
		if len(roster) >= chat.MaxRoomMembers {
			return nil, errCodeDetail(ErrCodeChatInvalid, fmt.Sprintf("群人数上限 %d 人", chat.MaxRoomMembers))
		}
		display := shortKey(fp)
		if peer, ok := s.peerByFingerprint(fp); ok {
			display = peer.DisplayName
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

	res := &RoomInviteResult{Room: s.roomDTO(r), Errors: map[string]string{}}
	inv := chat.Frame{Type: "invite", Room: r.ID, RName: r.Name, Members: r.Members, Notice: r.Notice, ID: chat.NewMessageID()}
	var pending []chat.RoomMember
	for _, m := range roster[1:] {
		if err := s.sendRoomControl(m.FP, inv); err != nil {
			// 不在线 / 投递失败 → 记入「待邀请」：主机在它上线后自动补发
			// invite（见 retryPendingChatInvites），建群不再因离线半途而废。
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
	s.emitChatRooms()
	slog.Info("群聊已创建", "room", shortKey(r.ID), "members", len(r.Members), "pending", len(pending))
	return res, nil
}

// ChatInviteMembers 向已有群加人（主机操作）：更新名册后，
// 给**所有**成员重发 invite —— invite 兼名册同步，老人也能看到新人。
func (s *Service) ChatInviteMembers(roomID string, memberFPs []string) (*RoomInviteResult, error) {
	r, ok := chat.FindRoom(roomID)
	if !ok {
		return nil, errCodeDetail(ErrCodeChatInvalid, "群聊不存在")
	}
	if !r.IsHost(s.selfFingerprint()) {
		return nil, errCodeDetail(ErrCodeChatInvalid, "只有群主能加人")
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
			return nil, errCodeDetail(ErrCodeChatInvalid, fmt.Sprintf("群人数上限 %d 人", chat.MaxRoomMembers))
		}
		display := shortKey(fp)
		if peer, ok := s.peerByFingerprint(fp); ok {
			display = peer.DisplayName
		} else if c, ok := chat.FindContact(fp); ok {
			display = c.Name
		}
		roster = append(roster, chat.RoomMember{FP: fp, Name: display})
	}
	r, _ = chat.ReplaceRoomMembers(r.ID, roster)

	res := &RoomInviteResult{Room: s.roomDTO(r), Errors: map[string]string{}}
	inv := chat.Frame{Type: "invite", Room: r.ID, RName: r.Name, Members: r.Members, Notice: r.Notice, ID: chat.NewMessageID()}
	var pending []chat.RoomMember
	for _, m := range r.Members {
		if r.IsHost(m.FP) {
			continue // 自己不用发
		}
		if err := s.sendRoomControl(m.FP, inv); err != nil {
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
	s.emitChatRooms()
	return res, nil
}

// ChatLeaveRoom 退出 / 解散群聊：
//   - 成员退出：先给主机发 gleave（主机同步名册），再删本机房间记录；
//   - 主机解散：给所有在线成员发 gbye，再删本机房间记录。
//
// 会话历史与附件都保留（聊天记录是留档，退群不抹历史）。
func (s *Service) ChatLeaveRoom(roomID string) (bool, error) {
	r, ok := chat.FindRoom(roomID)
	if !ok {
		return false, errCodeDetail(ErrCodeChatInvalid, "群聊不存在")
	}
	self := s.selfFingerprint()
	if r.IsHost(self) {
		// 解散：通知所有在线成员。
		bye := chat.Frame{Type: "gbye", Room: r.ID, ID: chat.NewMessageID()}
		for _, m := range r.Members {
			if r.IsHost(m.FP) {
				continue
			}
			if err := s.sendRoomControl(m.FP, bye); err != nil {
				slog.Warn("解散通知失败", "room", shortKey(r.ID), "member", m.Name, "err", err)
			}
		}
	} else {
		// 退出：让主机把名册更新掉（失败不阻断本地退群）。
		leave := chat.Frame{Type: "gleave", Room: r.ID, ID: chat.NewMessageID()}
		if err := s.sendRoomControl(r.HostFP, leave); err != nil {
			slog.Warn("退出通知失败", "room", shortKey(r.ID), "err", err)
		}
	}
	removed := chat.RemoveRoom(r.ID)
	s.emitChatRooms()
	return removed, nil
}

// sendRoomControl 把一帧群控制帧投给指定成员（在线才发，离线静默跳过——
// 解散 / 名册同步对离线成员没有实时意义，它上线后也带不回一个已解散的群）。
// 返回 error 表示「在线但投递失败」，调用方决定要不要上报。
func (s *Service) sendRoomControl(fp string, f chat.Frame) error {
	peer, ok := s.peerByFingerprint(fp)
	if !ok || peer.ChatPort <= 0 {
		return fmt.Errorf("对方不在线")
	}
	ctx, cancel := context.WithTimeout(s.ensureCtx(), chat.AckTimeoutForControl())
	defer cancel()
	return chat.SendControl(ctx, s.chatDialAddr(fp, peer.Addr), fp, s.deviceDisplayName(), f)
}

/* ── 群消息收发 ── */

// ChatRoomHistory 返回房间会话（房间元数据 + 消息，时间正序）。
func (s *Service) ChatRoomHistory(roomID string, limit int) (*RoomThreadDTO, error) {
	r, ok := chat.FindRoom(roomID)
	if !ok {
		return nil, errCodeDetail(ErrCodeChatInvalid, "群聊不存在")
	}
	if limit <= 0 || limit > chat.MaxHistoryLimit {
		limit = chat.MaxHistoryLimit
	}
	return &RoomThreadDTO{Room: s.roomDTO(r), Messages: chat.ThreadRoom(r.ID, limit)}, nil
}

// ChatSendRoom 在群里发一条消息（文本 / 图片 / 文件），replyTo 非空时为引用回复。
//   - 主机：直接编序、落库、扇出，返回已定稿消息；
//   - 成员：发 gmsg 给主机，ack 带回主机分配的 Seq，落库后返回。
//
// 同步语义与 1 对 1 一致：等 ack 才定稿；发送中的占位先推给前端。
func (s *Service) ChatSendRoom(roomID, kind, text, filePath, replyTo string) (*chat.Message, error) {
	r, ok := chat.FindRoom(roomID)
	if !ok {
		return nil, errCodeDetail(ErrCodeChatInvalid, "群聊不存在")
	}
	kind = strings.ToLower(strings.TrimSpace(kind))
	out := chat.Outgoing{
		ID:   chat.NewMessageID(),
		Kind: chat.Kind(kind),
		Text: text,
		Room: r.ID,
	}
	out.ReplyTo, out.ReplyPreview, out.ReplyActor = s.replyMeta(fpKey(r.ID), replyTo)
	// @提及：从正文 @名字 解析成成员指纹，随帧透传，接收端判断「有人 @ 我」。
	out.Mentions = s.resolveMentions(r, text)
	if out.Kind != chat.KindText {
		out.Name = displayNameFromPath(filePath)
		out.Mime = mimeFromName(out.Name)
		out.PayloadPath = filePath
		// 语音不升级大文件卡片（与 1 对 1 同口径，见 chat.go ChatSend）。
		if out.Kind == chat.KindVoice {
			if info, statErr := os.Stat(filePath); statErr != nil {
				return nil, errCodeDetail(ErrCodeChatInvalid, "录音文件不存在")
			} else if info.Size() > chat.MaxAttachmentBytes {
				return nil, errCodeDetail(ErrCodeChatInvalid, "语音超过大小上限")
			}
		}
		// 与 1 对 1 相同的大文件自动转卡片（见 chat.go ChatSend 注释）。
		if out.Kind == chat.KindImage || out.Kind == chat.KindFile {
			if info, statErr := os.Stat(filePath); statErr == nil && info.Size() > chat.MaxAttachmentBytes {
				out.Kind = chat.KindBigFile
			}
		}
		out.Progress = func(sent, total int64) {
			s.emit(EventChatProgress, ChatProgressDTO{ID: out.ID, Conv: r.ID, Sent: sent, Total: total})
		}
	}
	if err := out.Validate(); err != nil {
		return nil, errCodeDetail(ErrCodeChatInvalid, err.Error())
	}

	self := s.selfFingerprint()
	pending := chat.Message{
		ID: out.ID, Dir: "out", Kind: out.Kind, Name: out.Name, Mime: out.Mime,
		Text: out.Text, Path: out.PayloadPath, Room: r.ID,
		Actor: s.deviceDisplayName(), ActorFP: self,
		TS: time.Now().UnixMilli(),
	}
	pending.ReplyTo, pending.ReplyPreview, pending.ReplyActor = out.ReplyTo, out.ReplyPreview, out.ReplyActor
	s.emit(EventChatMessage, pending)

	if r.IsHost(self) {
		m := s.hostSendRoomMessage(r, out)
		s.emit(EventChatMessage, m)
		return &m, nil
	}

	// 成员：必须主机在线才能发（星型拓扑没有绕过主机的路径）。
	if !r.HasMember(self) {
		return nil, errCodeDetail(ErrCodeChatInvalid, "你已不在群成员名单里")
	}
	hostPeer, ok := s.peerByFingerprint(r.HostFP)
	if !ok || hostPeer.ChatPort <= 0 {
		m := pending
		m.State = "failed"
		m.Err = "群主不在线，消息未发出"
		_ = chat.AppendMessage(m)
		s.emit(EventChatMessage, m)
		return &m, nil
	}

	chatSendMu.Lock()
	m, err := chat.Send(s.ensureCtx(), s.chatDialAddr(r.HostFP, hostPeer.Addr), r.HostFP, s.deviceDisplayName(), "群主", out)
	chatSendMu.Unlock()
	if err != nil {
		return nil, errCodeDetail(ErrCodeChatInvalid, err.Error())
	}
	m.Room = r.ID
	m.Actor, m.ActorFP = s.deviceDisplayName(), self
	m.ReplyTo, m.ReplyPreview, m.ReplyActor = out.ReplyTo, out.ReplyPreview, out.ReplyActor
	if m.State == "ok" {
		_ = chat.AppendMessage(m)
		chat.SetRoomSeq(r.ID, m.Seq)
		chat.UpsertRoom(chat.Room{ID: r.ID}, false, true)
	} else {
		// 同 1 对 1：失败原因写日志，图片发不出去时能直接查到。
		slog.Warn("群聊消息发送失败", "room", r.ID, "kind", out.Kind, "name", out.Name, "err", m.Err)
		_ = chat.AppendMessage(m)
	}
	s.emit(EventChatMessage, m)
	return &m, nil
}

// hostSendRoomMessage 主机发自己的群消息：编序 → 落库 → 异步扇出。
func (s *Service) hostSendRoomMessage(r chat.Room, out chat.Outgoing) chat.Message {
	self := s.selfFingerprint()
	seq, err := chat.NextRoomSeq(r.ID)
	if err != nil {
		return chat.Message{ID: out.ID, Dir: "out", Kind: out.Kind, Name: out.Name, Text: out.Text,
			Room: r.ID, Actor: s.deviceDisplayName(), ActorFP: self,
			TS: time.Now().UnixMilli(), State: "failed", Err: err.Error()}
	}
	m := chat.Message{
		ID: out.ID, Dir: "out", Kind: out.Kind, Name: out.Name, Mime: out.Mime,
		Text: out.Text, Path: out.PayloadPath, Room: r.ID, Seq: seq,
		Actor: s.deviceDisplayName(), ActorFP: self,
		Mentions: out.Mentions,
		TS: time.Now().UnixMilli(), State: "ok",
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
	s.fanoutRoomMessage(r, m)
	return m
}

// fanoutRoomMessage 把一条已定稿的群消息推给其他成员（异步，不阻塞发送方 ack）。
// 单个成员失败只影响它自己：它回来后用 gpull 补齐。
func (s *Service) fanoutRoomMessage(r chat.Room, m chat.Message) {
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
	self := s.selfFingerprint()
	go func() {
		roomFanoutMu.Lock()
		defer roomFanoutMu.Unlock()
		for _, mem := range r.Members {
			fp := strings.ToLower(mem.FP)
			if fp == self || fp == strings.ToLower(m.ActorFP) {
				continue // 自己与原始发送人不用推
			}
			peer, ok := s.peerByFingerprint(fp)
			if !ok || peer.ChatPort <= 0 {
				continue // 离线成员靠 gpull 补齐
			}
			ctx, cancel := context.WithTimeout(s.ensureCtx(), 15*time.Second)
			err := chat.Forward(ctx, s.chatDialAddr(fp, peer.Addr), fp, from, frame, payloadPath)
			cancel()
			if err != nil {
				slog.Warn("群消息扇出失败", "room", shortKey(m.Room), "seq", m.Seq, "to", mem.Name, "err", err)
			}
		}
	}()
}

/* ── 群帧的接收分支（chat.Server 回调的分发目标） ── */

// onGroupMessage 处理 gmsg：
//   - 成员发来（Seq==0）且我是主机：验成员身份 → 编序 → 落库 → 扇出，ack 带回 Seq；
//   - 主机发来（Seq>0）且我是成员：验主机身份 → 落库 → 推进本机 Seq。
func (s *Service) onGroupMessage(fp, fromName string, msg chat.Frame, payload []byte) (int64, error) {
	r, ok := chat.FindRoom(msg.Room)
	if !ok {
		return 0, fmt.Errorf("群聊不存在或已退出")
	}
	self := s.selfFingerprint()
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
			TS: now,
		}
		m.ReplyTo, m.ReplyPreview, m.ReplyActor = msg.ReplyTo, msg.ReplyPreview, msg.ReplyActor
		if err := s.ingestGroupMessage(m, chat.Kind(msg.Kind), msg.Name, msg.Mime, msg.Text, payload, msg.RefSize); err != nil {
			// 落库失败（附件写不进等）：序号已经消耗掉，回错误让发送方标红重发。
			return 0, err
		}
		s.emitChatRooms()
		s.maybeNotifyMention(m)
		slog.Info("群消息已收", "room", shortKey(r.ID), "seq", seq, "from", fromName, "kind", msg.Kind)
		// 扇出在 ingest 成功后异步进行；ack 先回发送方（它只关心主机收到了）。
		go func() {
			roomFanoutMu.Lock()
			defer roomFanoutMu.Unlock()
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
				peer, ok := s.peerByFingerprint(memFP)
				if !ok || peer.ChatPort <= 0 {
					continue
				}
				fctx, cancel := context.WithTimeout(s.ensureCtx(), 15*time.Second)
				if err := chat.Forward(fctx, s.chatDialAddr(memFP, peer.Addr), memFP, fromName, frame, payloadPath); err != nil {
					slog.Warn("群消息扇出失败", "room", shortKey(r.ID), "seq", seq, "to", mem.Name, "err", err)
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
		TS: now,
	}
	m.ReplyTo, m.ReplyPreview, m.ReplyActor = msg.ReplyTo, msg.ReplyPreview, msg.ReplyActor
	if err := s.ingestGroupMessage(m, chat.Kind(msg.Kind), msg.Name, msg.Mime, msg.Text, payload, msg.RefSize); err != nil {
		return 0, err
	}
	// 推进本机序号（只前进），供 gap 检测。
	chat.SetRoomSeq(r.ID, msg.Seq)
	s.emitChatRooms()
	s.maybeNotifyMention(m)
	return 0, nil
}

// onGroupInvite 处理 invite（成员侧）：入群或名册同步。
// 只有主机有权重发 invite（改名册）；新群按 TOFU 信任首发邀请的人。
func (s *Service) onGroupInvite(fp string, msg chat.Frame) error {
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
	s.emitChatContacts()
	s.emitChatRooms()
	slog.Info("群聊邀请", "room", shortKey(msg.Room), "from", hostname, "members", len(msg.Members))
	return nil
}

// onGroupPull 处理 gpull（主机侧）：把 Seq > After 的房间消息按序重放给成员。
// 上限：MaxReplayMessages 条 / MaxReplayBytes 字节，防断线一周的老成员灌爆链路。
func (s *Service) onGroupPull(fp string, msg chat.Frame, reply chat.Reply) error {
	r, ok := chat.FindRoom(msg.Room)
	if !ok {
		return fmt.Errorf("群聊不存在")
	}
	if !r.IsHost(s.selfFingerprint()) {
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
			slog.Warn("补拉达到上限，剩余消息等下次", "room", shortKey(r.ID), "sent", sent)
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
	slog.Info("群消息补拉完成", "room", shortKey(r.ID), "to", shortKey(fp), "count", sent)
	return nil
}

// onGroupLeave 处理 gleave（主机侧）：把成员移出名册并同步给其他人。
func (s *Service) onGroupLeave(fp string, msg chat.Frame) error {
	r, ok := chat.FindRoom(msg.Room)
	if !ok {
		return fmt.Errorf("群聊不存在")
	}
	if !r.IsHost(s.selfFingerprint()) {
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
	s.emitChatRooms()
	// 名册同步给剩余成员（离线的跳过，上线后成员列表以下次同步为准）。
	s.syncRoomRoster(r)
	return nil
}

// onGroupBye 处理 gbye（成员侧）：群解散 / 被移出，删除本机房间记录。
func (s *Service) onGroupBye(fp string, msg chat.Frame) error {
	r, ok := chat.FindRoom(msg.Room)
	if !ok {
		return nil // 幂等
	}
	if strings.ToLower(r.HostFP) != strings.ToLower(fp) {
		return fmt.Errorf("解散通知只能来自群主")
	}
	chat.RemoveRoom(r.ID)
	s.emitChatRooms()
	slog.Info("群聊已解散/退出", "room", shortKey(r.ID))
	return nil
}

/* ── 补拉 ── */

// ChatPullRoom 成员向主机补拉缺失消息（Seq > 本机最大 Seq 的部分）。
// 返回补到的条数。主机不在线时报错，前端保持按钮可重试。
func (s *Service) ChatPullRoom(roomID string) (int, error) {
	r, ok := chat.FindRoom(roomID)
	if !ok {
		return 0, errCodeDetail(ErrCodeChatInvalid, "群聊不存在")
	}
	if r.IsHost(s.selfFingerprint()) {
		return 0, errCodeDetail(ErrCodeChatInvalid, "群主不需要补拉")
	}
	hostPeer, ok := s.peerByFingerprint(r.HostFP)
	if !ok || hostPeer.ChatPort <= 0 {
		return 0, errCodeDetail(ErrCodeChatInvalid, "群主不在线，无法补拉")
	}
	maxSeq := int64(0)
	for _, m := range chat.ThreadRoom(r.ID, 0) {
		if m.Seq > maxSeq {
			maxSeq = m.Seq
		}
	}
	ctx, cancel := context.WithTimeout(s.ensureCtx(), 120*time.Second)
	defer cancel()
	count := 0
	err := chat.Pull(ctx, s.chatDialAddr(r.HostFP, hostPeer.Addr), r.HostFP, s.deviceDisplayName(), r.ID, maxSeq, func(f chat.Frame, payload []byte) error {
		if f.Type != "gmsg" {
			return nil
		}
		m := chat.Message{
			ID: f.ID, Dir: "in", Room: r.ID, Seq: f.Seq,
			Actor: f.Actor, ActorFP: f.ActorFP,
			Mentions: f.Mentions,
			TS: time.Now().UnixMilli(),
		}
		m.ReplyTo, m.ReplyPreview, m.ReplyActor = f.ReplyTo, f.ReplyPreview, f.ReplyActor
		if err := s.ingestGroupMessage(m, chat.Kind(f.Kind), f.Name, f.Mime, f.Text, payload, f.RefSize); err != nil {
			slog.Warn("补拉消息落库失败", "room", shortKey(r.ID), "id", f.ID, "err", err)
			return nil // 单条失败不中断整体补拉
		}
		chat.SetRoomSeq(r.ID, f.Seq)
		count++
		return nil
	})
	if err != nil {
		return count, errCodeDetail(ErrCodeChatInvalid, "补拉失败："+err.Error())
	}
	s.emitChatRooms()
	return count, nil
}
