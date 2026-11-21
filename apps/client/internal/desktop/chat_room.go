package desktop

// 群聊在 GUI 服务层的绑定面。
//
// 编排逻辑（建群/邀请/编序/扇出/补拉/踢人/转群主/群公告/@提及）已整体
// 上移到 internal/chatroom，与 Win7 浏览器界面（internal/webui）共用同一
// 份实现——协议关键逻辑不许两处分叉（netguard 上移时的同一个判断）。
// 这里只留三样东西：
//   1. chatroom.Env 的实现（emit → Wails 事件、设备表 → PeerChat）；
//   2. Wails 绑定方法的一行委托（前端调用的方法名不变，bindings 兼容）；
//   3. DTO 类型别名（旧引用与测试不用改）。
//
// 错误口径：chatroom 返回普通 error（中文 detail），本层统一包上
// errCode（前端按码翻译）——字符串与搬移前逐字一致。

import (
	"context"
	"strings"

	"github.com/yankdrop/client/internal/chat"
	"github.com/yankdrop/client/internal/chatroom"
	"github.com/yankdrop/client/internal/transfer"
)

// EventChatRooms 在房间列表变化（建房 / 被拉群 / 名册同步 / 解散）时推送，
// 载荷是 []RoomDTO 快照。前端直接整表替换。
const EventChatRooms = chatroom.EventChatRooms

// DTO 类型别名：定义在 chatroom（两端共用形状），desktop 保持旧名字。
type (
	RoomMemberDTO    = chatroom.RoomMemberDTO
	RoomDTO          = chatroom.RoomDTO
	RoomThreadDTO    = chatroom.RoomThreadDTO
	RoomInviteResult = chatroom.RoomInviteResult
)

// selfFingerprint 是本机的证书指纹（聊天身份）。
func (s *Service) selfFingerprint() string {
	if s.selfFPOverride != "" {
		return s.selfFPOverride
	}
	return strings.ToLower(transfer.CertificateFingerprint())
}

// shortKey 是日志用的短标识（指纹 / 房间 ID 的前 8 位），
// 对来自网络的字符串做长度防护，避免越界切片。
// （chatroom 包有同款：编排层搬过去时各自保留，省一次跨包导出。）
func shortKey(id string) string {
	if len(id) > 8 {
		return id[:8]
	}
	return id
}

/* ── chatroom.Env 的实现（编排层的宿主粘合点） ── */

// Ctx 返回应用生命周期 ctx（chatroom.Env）。
func (s *Service) Ctx() context.Context { return s.ensureCtx() }

// SelfFP 返回本机聊天身份（chatroom.Env）。
func (s *Service) SelfFP() string { return s.selfFingerprint() }

// SelfName 返回本机在聊天里的显示名（chatroom.Env）。
func (s *Service) SelfName() string { return s.deviceDisplayName() }

// PeerChat 从设备表回填聊天需要的最小设备视图（chatroom.Env）。
func (s *Service) PeerChat(fp string) (chatroom.Peer, bool) {
	p, ok := s.peerByFingerprint(fp)
	if !ok {
		return chatroom.Peer{}, false
	}
	return chatroom.Peer{Name: p.DisplayName, Addr: p.Addr, ChatPort: p.ChatPort}, true
}

// Emit 转发编排层事件到 Wails（chatroom.Env）。
func (s *Service) Emit(event string, payload any) { s.emit(event, payload) }

// Toast 弹一条本机提醒（@提及 / 被踢 / 转群主；chatroom.Env）。
func (s *Service) Toast(zh, en string) { s.emit(EventToast, msg(s.currentLang(), zh, en)) }

/* ── 房间列表 ── */

// ChatSelfFP 返回本机的聊天身份（证书指纹，小写 hex）。
// 前端用它判断「这个回应是不是我点的」（回应条上本机的那份可点击撤回）。
func (s *Service) ChatSelfFP() string { return s.selfFingerprint() }

// ChatRooms 返回房间列表。
func (s *Service) ChatRooms() []RoomDTO { return s.rooms.RoomsDTO() }

// emitChatRooms 推送房间列表快照（desktop 侧既有调用点保持不变）。
func (s *Service) emitChatRooms() { s.rooms.EmitRooms() }

/* ── 房间生命周期（一行委托） ── */

// wrapChatErr 把 chatroom 的普通错误包成前端可翻译的错误码。
func wrapChatErr(err error) error {
	return errCodeDetail(ErrCodeChatInvalid, err.Error())
}

// ChatCreateRoom 发起群聊：本机当主机，拉在线的好友进群。
func (s *Service) ChatCreateRoom(name string, memberFPs []string) (*RoomInviteResult, error) {
	res, err := s.rooms.CreateRoom(name, memberFPs)
	if err != nil {
		return nil, wrapChatErr(err)
	}
	return res, nil
}

// ChatInviteMembers 向已有群加人（主机操作）。
func (s *Service) ChatInviteMembers(roomID string, memberFPs []string) (*RoomInviteResult, error) {
	res, err := s.rooms.InviteMembers(roomID, memberFPs)
	if err != nil {
		return nil, wrapChatErr(err)
	}
	return res, nil
}

// ChatLeaveRoom 退出 / 解散群聊（历史与附件保留）。
func (s *Service) ChatLeaveRoom(roomID string) (bool, error) {
	removed, err := s.rooms.LeaveRoom(roomID)
	if err != nil {
		return false, wrapChatErr(err)
	}
	return removed, nil
}

/* ── 群消息收发（一行委托） ── */

// ChatRoomHistory 返回房间会话（房间元数据 + 消息，时间正序）。
func (s *Service) ChatRoomHistory(roomID string, limit int) (*RoomThreadDTO, error) {
	th, err := s.rooms.RoomHistory(roomID, limit)
	if err != nil {
		return nil, wrapChatErr(err)
	}
	return th, nil
}

// ChatSendRoom 在群里发一条消息（文本 / 图片 / 文件），同步等 ack。
func (s *Service) ChatSendRoom(roomID, kind, text, filePath, replyTo string) (*chat.Message, error) {
	m, err := s.rooms.SendRoom(roomID, kind, text, filePath, replyTo)
	if err != nil {
		return nil, wrapChatErr(err)
	}
	return m, nil
}

// ChatPullRoom 成员向主机补拉缺失消息，返回补到的条数。
func (s *Service) ChatPullRoom(roomID string) (int, error) {
	n, err := s.rooms.PullRoom(roomID)
	if err != nil {
		return 0, wrapChatErr(err)
	}
	return n, nil
}

/* ── 群帧接收分支（chat.Server 回调的分发目标；一行委托） ── */

func (s *Service) onGroupMessage(fp, fromName string, msg chat.Frame, payload []byte) (int64, error) {
	return s.rooms.HandleGroupMessage(fp, fromName, msg, payload)
}

func (s *Service) onGroupInvite(fp string, msg chat.Frame) error {
	return s.rooms.HandleInvite(fp, msg)
}

func (s *Service) onGroupPull(fp string, msg chat.Frame, reply chat.Reply) error {
	return s.rooms.HandlePull(fp, msg, reply)
}

func (s *Service) onGroupLeave(fp string, msg chat.Frame) error {
	return s.rooms.HandleLeave(fp, msg)
}

func (s *Service) onGroupBye(fp string, msg chat.Frame) error {
	return s.rooms.HandleBye(fp, msg)
}
