package desktop

// 群聊管理（六期增量）：踢人、转让群主、群公告、@提及。
//
// 拓扑没有变：主机仍是唯一权威。
//   - gkick：主机 → 被踢成员（定向单发，目标删房保历史）；主机侧改名册后
//     给剩余成员重发 invite 同步（他人无需感知 gkick 本身）。
//   - gowner：主机 → 全体成员扇出。Seq 携带转让时刻已分配的最大序号，
//     新主机从该值继续编序，避免序号回卷撞车。
//   - 群公告不设独立帧：invite 本来就是「名册 + 房间元数据」的同步帧
//     （创建 / 加人 / 离开 / 被踢后都会重发），公告搭它的车，离线成员
//     由 retryPendingChatInvites 自动补发。
//   - @提及是 gmsg 的载荷扩展：发送端把 @名字 解析成指纹随帧透传，
//     老版本对端解码时忽略未知字段，不影响互操作。

import (
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/yankdrop/client/internal/chat"
)

// syncRoomRoster 主机把当前名册（连同群公告）重发给所有在线成员。
// 离线的跳过——它们上线后以下一次名册同步为准。
func (s *Service) syncRoomRoster(r chat.Room) {
	inv := chat.Frame{Type: "invite", Room: r.ID, RName: r.Name, Members: r.Members, Notice: r.Notice, ID: chat.NewMessageID()}
	for _, m := range r.Members {
		if r.IsHost(m.FP) {
			continue
		}
		if err := s.sendRoomControl(m.FP, inv); err != nil {
			slog.Debug("名册同步失败", "room", shortKey(r.ID), "member", m.Name, "err", err)
		}
	}
}

// resolveMentions 从正文里解析 @提及：按群成员名匹配 @<名字>，
// 返回被提及成员的指纹列表（去重、不含自己——@ 自己没有提醒价值）。
// 名字匹配是尽力而为：重名/改名场景允许漏配，不影响消息本身送达。
func (s *Service) resolveMentions(r chat.Room, text string) []string {
	if text == "" || len(r.Members) <= 1 {
		return nil
	}
	self := s.selfFingerprint()
	seen := map[string]bool{}
	var out []string
	for _, mem := range r.Members {
		fp := strings.ToLower(mem.FP)
		if fp == fpKey(self) || mem.Name == "" || seen[fp] {
			continue
		}
		if strings.Contains(text, "@"+mem.Name) {
			seen[fp] = true
			out = append(out, mem.FP)
		}
	}
	return out
}

// maybeNotifyMention 群消息 @ 了我 → 弹一条 toast 提示。@是显式动作，
// 即使窗口在前台也值得打扰一下；补拉重放的历史消息不触发（只在
// onGroupMessage 的两条实时路径调用）。
func (s *Service) maybeNotifyMention(m chat.Message) {
	if len(m.Mentions) == 0 {
		return
	}
	self := s.selfFingerprint()
	for _, fp := range m.Mentions {
		if fpKey(fp) != fpKey(self) {
			continue
		}
		name := ""
		if r, ok := chat.FindRoom(m.Room); ok {
			name = r.Name
		}
		who := m.Actor
		if who == "" {
			who = m.ActorFP
		}
		s.emit(EventToast, msg(s.currentLang(),
			"群聊「"+name+"」里 "+who+" @了你",
			who+" mentioned you in \""+name+"\""))
		return
	}
}

/* ── 踢人 ── */

// ChatKickMember 把一位成员移出群聊（仅群主）。被踢者在线时收到 gkick
// 删房保历史；离线者收不到，但名册已无它，下次同步自然出局。
func (s *Service) ChatKickMember(roomID, memberFP string) (*RoomDTO, error) {
	r, ok := chat.FindRoom(roomID)
	if !ok {
		return nil, errCodeDetail(ErrCodeChatInvalid, "群聊不存在")
	}
	if !r.IsHost(s.selfFingerprint()) {
		return nil, errCodeDetail(ErrCodeChatInvalid, "只有群主能移出成员")
	}
	memberFP = strings.ToLower(strings.TrimSpace(memberFP))
	if fpKey(memberFP) == fpKey(s.selfFingerprint()) {
		return nil, errCodeDetail(ErrCodeChatInvalid, "不能把自己移出群聊（请用退出）")
	}
	if !r.HasMember(memberFP) {
		return nil, errCodeDetail(ErrCodeChatInvalid, "对方不在群成员名单里")
	}
	kick := chat.Frame{
		Type: "gkick", Room: r.ID, Target: memberFP,
		Actor: s.deviceDisplayName(), ActorFP: s.selfFingerprint(),
		ID: chat.NewMessageID(),
	}
	if err := s.sendRoomControl(memberFP, kick); err != nil {
		// 离线 / 投递失败都继续：踢人的事实靠名册生效，通知只是让对方立刻知道。
		slog.Warn("移出通知失败（成员将从名册移除）", "room", shortKey(r.ID), "member", memberFP, "err", err)
	}
	r, changed := chat.RemoveRoomMember(r.ID, memberFP)
	if !changed {
		return nil, errCodeDetail(ErrCodeChatInvalid, "移出失败")
	}
	s.syncRoomRoster(r)
	s.emitChatRooms()
	dto := s.roomDTO(r)
	return &dto, nil
}

// onGroupKick 处理 gkick（被踢者侧）：验证来自主机且目标是本机后删房。
func (s *Service) onGroupKick(fp string, f chat.Frame) error {
	r, ok := chat.FindRoom(f.Room)
	if !ok {
		return nil // 幂等：已经不在群里
	}
	if strings.ToLower(r.HostFP) != strings.ToLower(fp) {
		return fmt.Errorf("移出通知只能来自群主")
	}
	if fpKey(f.Target) != s.selfFingerprint() {
		return nil // 发错对象的帧，忽略
	}
	chat.RemoveRoom(r.ID)
	s.emitChatRooms()
	s.emit(EventToast, msg(s.currentLang(),
		"你已被移出群聊「"+r.Name+"」",
		"You were removed from \""+r.Name+"\""))
	slog.Info("被移出群聊", "room", shortKey(r.ID), "by", shortKey(fp))
	return nil
}

/* ── 转让群主 ── */

// ChatTransferOwner 把群主转让给一位成员（仅群主）。本机先改群主，
// 再向全体成员扇出 gowner（新主机从转让时刻的 Seq 继续编序）。
func (s *Service) ChatTransferOwner(roomID, newHostFP string) (*RoomDTO, error) {
	r, ok := chat.FindRoom(roomID)
	if !ok {
		return nil, errCodeDetail(ErrCodeChatInvalid, "群聊不存在")
	}
	if !r.IsHost(s.selfFingerprint()) {
		return nil, errCodeDetail(ErrCodeChatInvalid, "只有群主能转让群主")
	}
	newHostFP = strings.ToLower(strings.TrimSpace(newHostFP))
	if fpKey(newHostFP) == fpKey(s.selfFingerprint()) {
		return nil, errCodeDetail(ErrCodeChatInvalid, "自己已经是群主")
	}
	if !r.HasMember(newHostFP) {
		return nil, errCodeDetail(ErrCodeChatInvalid, "对方不在群成员名单里")
	}
	r, changed := chat.SetRoomHost(r.ID, newHostFP, r.Seq)
	if !changed {
		return nil, errCodeDetail(ErrCodeChatInvalid, "转让失败")
	}
	frame := chat.Frame{
		Type: "gowner", Room: r.ID, Target: newHostFP, Seq: r.Seq,
		Actor: s.deviceDisplayName(), ActorFP: s.selfFingerprint(),
		ID: chat.NewMessageID(),
	}
	go s.relayRoomControl(r, frame, s.selfFingerprint())
	s.emitChatRooms()
	dto := s.roomDTO(r)
	return &dto, nil
}

// onGroupOwner 处理 gowner（成员侧）：验现任群主后改 HostFP 并推进 Seq。
func (s *Service) onGroupOwner(fp string, f chat.Frame) error {
	r, ok := chat.FindRoom(f.Room)
	if !ok {
		return nil // 幂等
	}
	if strings.ToLower(r.HostFP) != strings.ToLower(fp) {
		return fmt.Errorf("群主转让只能来自现任群主")
	}
	if strings.TrimSpace(f.Target) == "" {
		return fmt.Errorf("缺少新群主")
	}
	r2, changed := chat.SetRoomHost(r.ID, f.Target, f.Seq)
	if !changed {
		return nil
	}
	s.emitChatRooms()
	if fpKey(f.Target) == s.selfFingerprint() {
		s.emit(EventToast, msg(s.currentLang(),
			"你现在是群聊「"+r2.Name+"」的群主",
			"You are now the owner of \""+r2.Name+"\""))
	}
	slog.Info("群主已转让", "room", shortKey(r.ID), "to", shortKey(f.Target))
	return nil
}

/* ── 群公告 ── */

// ChatSetRoomNotice 设置群公告（仅群主）。公告随 invite 名册同步下发，
// 在线成员立刻收到，离线成员由待邀请补发机制兜底。
func (s *Service) ChatSetRoomNotice(roomID, notice string) (*RoomDTO, error) {
	r, ok := chat.FindRoom(roomID)
	if !ok {
		return nil, errCodeDetail(ErrCodeChatInvalid, "群聊不存在")
	}
	if !r.IsHost(s.selfFingerprint()) {
		return nil, errCodeDetail(ErrCodeChatInvalid, "只有群主能设置公告")
	}
	notice = strings.TrimSpace(notice)
	if len(notice) > 500 {
		return nil, errCodeDetail(ErrCodeChatInvalid, "公告太长（上限 500 字）")
	}
	r, _ = chat.SetRoomNotice(r.ID, notice, time.Now().UnixMilli())
	// 公告被设置或清空都要同步，确保成员端不会残留旧公告。
	s.syncRoomRoster(r)
	s.emitChatRooms()
	dto := s.roomDTO(r)
	return &dto, nil
}
