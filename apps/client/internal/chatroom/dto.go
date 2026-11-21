package chatroom

// 群聊给前端的展示形状（DTO）。字段与 GUI 现有前端约定逐字一致——
// desktop 侧用类型别名保持旧引用可编译，bindings 重生成后落到 chatroom 命名空间。

import (
	"strings"

	"github.com/yankdrop/client/internal/chat"
)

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
	// Unread 是 ui 侧按房间键计的未读数（宿主在返回列表前自行回填，
	// 编排层不感知页面状态；GUI 侧恒为 0，角标走自己的未读通道）。
	Unread int `json:"unread,omitempty"`
}

// RoomThreadDTO 是房间历史的返回：房间元数据 + 消息。
type RoomThreadDTO struct {
	Room     RoomDTO        `json:"room"`
	Messages []chat.Message `json:"messages"`
}

// RoomInviteResult 是建房 / 加人的结果：逐成员的投递结论。
type RoomInviteResult struct {
	Room   RoomDTO           `json:"room"`
	Errors map[string]string `json:"errors,omitempty"` // 成员名 → 失败原因（空 = 全部成功）
}

// ProgressDTO 是附件发送进度事件（id/conv/sent/total，GUI 与 ui 同形）。
type ProgressDTO struct {
	// ID 是发送方生成的消息 ID（前端按它找气泡）。
	ID string `json:"id"`
	// Conv 是会话键（1 对 1 指纹 / 群房间 ID）。
	Conv  string `json:"conv"`
	Sent  int64  `json:"sent"`
	Total int64  `json:"total"`
}

// ReactEventDTO 是表情回应事件（conv/msgId/reactions，两端同形）。
type ReactEventDTO struct {
	Conv      string          `json:"conv"`
	MsgID     string          `json:"msgId"`
	Reactions []chat.Reaction `json:"reactions"`
}

// TypingDTO 是「正在输入」事件的载荷。1 对 1 走 PeerFP（与 GUI 既有
// 前端字段兼容）；群走 Room + Actor（展示「谁在输入」）。
type TypingDTO struct {
	PeerFP string `json:"peerFp,omitempty"`
	Room   string `json:"room,omitempty"`
	Actor  string `json:"actor,omitempty"`
	TS     int64  `json:"ts"`
}

// ReadEventDTO 是群已读回执事件的载荷：conv 下这些消息的读者明细
//（msgID → 读者指纹 → 时刻）。1 对 1 的已读事件沿用 GUI 侧既有的
// {conv, ids, ts} 形状（ChatReadDTO），不经本包。
type ReadEventDTO struct {
	Conv    string                   `json:"conv"`
	Readers map[string]map[string]int64 `json:"readers"`
}

// roomDTO 把 chat.Room 组装成给前端的形状（在线状态、gap 计算都在这）。
func (h *Hub) roomDTO(r chat.Room) RoomDTO {
	self := h.env.SelfFP()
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
		} else if peer, ok := h.env.PeerChat(m.FP); ok {
			mdto.Online = true
			if mdto.Name == "" {
				mdto.Name = peer.Name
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
		if peer, ok := h.env.PeerChat(r.HostFP); ok {
			dto.HostOnline = peer.ChatPort > 0
			dto.HostAddr = peer.Addr
		}
	}
	return dto
}

// RoomsDTO 返回房间列表（在线回填 + gap 计算后的 DTO 快照）。
func (h *Hub) RoomsDTO() []RoomDTO {
	rooms := chat.ListRooms()
	out := make([]RoomDTO, 0, len(rooms))
	for _, r := range rooms {
		out = append(out, h.roomDTO(r))
	}
	return out
}

// EmitRooms 推送房间列表快照（房间列表变化时都要调一次）。
func (h *Hub) EmitRooms() {
	rooms := chat.ListRooms()
	out := make([]RoomDTO, 0, len(rooms))
	for _, r := range rooms {
		out = append(out, h.roomDTO(r))
	}
	h.env.Emit(EventChatRooms, out)
}
