package chatroom

// 群聊管理（六期增量）：踢人、转让群主、群公告、@提及，以及群内
// react / recall / edit 控制帧的收发路由。
//
// 拓扑没有变：主机仍是唯一权威。
//   - gkick：主机 → 被踢成员（定向单发，目标删房保历史）；主机侧改名册后
//     给剩余成员重发 invite 同步（他人无需感知 gkick 本身）。
//   - gowner：主机 → 全体成员扇出。Seq 携带转让时刻已分配的最大序号，
//     新主机从该值继续编序，避免序号回卷撞车。
//   - 群公告不设独立帧：invite 本来就是「名册 + 房间元数据」的同步帧
//     （创建 / 加人 / 离开 / 被踢后都会重发），公告搭它的车，离线成员
//     由 RetryPendingInvites 自动补发。
//   - @提及是 gmsg 的载荷扩展：发送端把 @名字 解析成指纹随帧透传，
//     老版本对端解码时忽略未知字段，不影响互操作。
//
// 原样自 internal/desktop/chat_group_admin.go / chat_features.go /
// chat_recall.go 搬移（2026-11-21，两端共用）。

import (
	"context"
	"fmt"
	"github.com/yankdrop/client/internal/logging"
	"os"
	"strings"
	"time"

	"github.com/yankdrop/client/internal/chat"
)

// syncRoomRoster 主机把当前名册（连同群公告）重发给所有在线成员。
// 离线的跳过——它们上线后以下一次名册同步为准。
func (h *Hub) SyncRoster(r chat.Room) {
	inv := chat.Frame{Type: "invite", Room: r.ID, RName: r.Name, Members: r.Members, Notice: r.Notice, ID: chat.NewMessageID()}
	for _, m := range r.Members {
		if r.IsHost(m.FP) {
			continue
		}
		if err := h.sendRoomControl(m.FP, inv); err != nil {
			logging.Debug("名册同步失败", "room", shortKey(r.ID), "err", err)
		}
	}
}

// resolveMentions 从正文里解析 @提及：按群成员名匹配 @<名字>，
// 返回被提及成员的指纹列表（去重、不含自己——@ 自己没有提醒价值）。
// 名字匹配是尽力而为：重名/改名场景允许漏配，不影响消息本身送达。
func (h *Hub) ResolveMentions(r chat.Room, text string) []string {
	if text == "" || len(r.Members) <= 1 {
		return nil
	}
	self := h.env.SelfFP()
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
// HandleGroupMessage 的两条实时路径调用）。
func (h *Hub) NotifyMention(m chat.Message) {
	if len(m.Mentions) == 0 {
		return
	}
	self := h.env.SelfFP()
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
		h.env.Toast("群聊「"+name+"」里 "+who+" @了你",
			who+" mentioned you in \""+name+"\"")
		return
	}
}

/* ── 踢人 ── */

// KickMember 把一位成员移出群聊（仅群主）。被踢者在线时收到 gkick
// 删房保历史；离线者收不到，但名册已无它，下次同步自然出局。
func (h *Hub) KickMember(roomID, memberFP string) (*RoomDTO, error) {
	r, ok := chat.FindRoom(roomID)
	if !ok {
		return nil, fmt.Errorf("群聊不存在")
	}
	if !r.IsHost(h.env.SelfFP()) {
		return nil, fmt.Errorf("只有群主能移出成员")
	}
	memberFP = strings.ToLower(strings.TrimSpace(memberFP))
	if fpKey(memberFP) == fpKey(h.env.SelfFP()) {
		return nil, fmt.Errorf("不能把自己移出群聊（请用退出）")
	}
	if !r.HasMember(memberFP) {
		return nil, fmt.Errorf("对方不在群成员名单里")
	}
	kick := chat.Frame{
		Type: "gkick", Room: r.ID, Target: memberFP,
		Actor: h.env.SelfName(), ActorFP: h.env.SelfFP(),
		ID: chat.NewMessageID(),
	}
	if err := h.sendRoomControl(memberFP, kick); err != nil {
		// 离线 / 投递失败都继续：踢人的事实靠名册生效，通知只是让对方立刻知道。
		logging.Warn("移出通知失败（成员将从名册移除）", "room", shortKey(r.ID), "member", shortKey(memberFP), "err", err)
	}
	r, changed := chat.RemoveRoomMember(r.ID, memberFP)
	if !changed {
		return nil, fmt.Errorf("移出失败")
	}
	h.SyncRoster(r)
	h.EmitRooms()
	dto := h.roomDTO(r)
	return &dto, nil
}

// HandleKick 处理 gkick（被踢者侧）：验证来自主机且目标是本机后删房。
func (h *Hub) HandleKick(fp string, f chat.Frame) error {
	r, ok := chat.FindRoom(f.Room)
	if !ok {
		return nil // 幂等：已经不在群里
	}
	if strings.ToLower(r.HostFP) != strings.ToLower(fp) {
		return fmt.Errorf("移出通知只能来自群主")
	}
	if fpKey(f.Target) != h.env.SelfFP() {
		return nil // 发错对象的帧，忽略
	}
	chat.RemoveRoom(r.ID)
	h.EmitRooms()
	h.env.Toast("你已被移出群聊「"+r.Name+"」", "You were removed from \""+r.Name+"\"")
	logging.Info("被移出群聊", "room", shortKey(r.ID), "by", shortKey(fp))
	return nil
}

/* ── 转让群主 ── */

// TransferOwner 把群主转让给一位成员（仅群主）。本机先改群主，
// 再向全体成员扇出 gowner（新主机从转让时刻的 Seq 继续编序）。
func (h *Hub) TransferOwner(roomID, newHostFP string) (*RoomDTO, error) {
	r, ok := chat.FindRoom(roomID)
	if !ok {
		return nil, fmt.Errorf("群聊不存在")
	}
	if !r.IsHost(h.env.SelfFP()) {
		return nil, fmt.Errorf("只有群主能转让群主")
	}
	newHostFP = strings.ToLower(strings.TrimSpace(newHostFP))
	if fpKey(newHostFP) == fpKey(h.env.SelfFP()) {
		return nil, fmt.Errorf("自己已经是群主")
	}
	if !r.HasMember(newHostFP) {
		return nil, fmt.Errorf("对方不在群成员名单里")
	}
	r, changed := chat.SetRoomHost(r.ID, newHostFP, r.Seq)
	if !changed {
		return nil, fmt.Errorf("转让失败")
	}
	frame := chat.Frame{
		Type: "gowner", Room: r.ID, Target: newHostFP, Seq: r.Seq,
		Actor: h.env.SelfName(), ActorFP: h.env.SelfFP(),
		ID: chat.NewMessageID(),
	}
	go h.relayRoomControl(r, frame, h.env.SelfFP())
	h.EmitRooms()
	dto := h.roomDTO(r)
	return &dto, nil
}

// HandleOwner 处理 gowner（成员侧）：验现任群主后改 HostFP 并推进 Seq。
func (h *Hub) HandleOwner(fp string, f chat.Frame) error {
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
	h.EmitRooms()
	if fpKey(f.Target) == h.env.SelfFP() {
		h.env.Toast("你现在是群聊「"+r2.Name+"」的群主", "You are now the owner of \""+r2.Name+"\"")
	}
	logging.Info("群主已转让", "room", shortKey(r.ID), "to", shortKey(f.Target))
	return nil
}

/* ── 群公告 ── */

// SetRoomNotice 设置群公告（仅群主）。公告随 invite 名册同步下发，
// 在线成员立刻收到，离线成员由待邀请补发机制兜底。
func (h *Hub) SetRoomNotice(roomID, notice string) (*RoomDTO, error) {
	r, ok := chat.FindRoom(roomID)
	if !ok {
		return nil, fmt.Errorf("群聊不存在")
	}
	if !r.IsHost(h.env.SelfFP()) {
		return nil, fmt.Errorf("只有群主能设置公告")
	}
	notice = strings.TrimSpace(notice)
	if len(notice) > 500 {
		return nil, fmt.Errorf("公告太长（上限 500 字）")
	}
	r, _ = chat.SetRoomNotice(r.ID, notice, time.Now().UnixMilli())
	// 公告被设置或清空都要同步，确保成员端不会残留旧公告。
	h.SyncRoster(r)
	h.EmitRooms()
	dto := h.roomDTO(r)
	return &dto, nil
}

/* ── 控制帧的路由 ── */

// relayRoomControl 主机把一条控制帧（react / recall / edit / gkick / gowner）
// 扇出给其他成员（异步）。单个成员失败只影响它自己——回来后从 gpull /
// 下次名册同步补救，不阻塞其他成员。
func (h *Hub) relayRoomControl(r chat.Room, frame chat.Frame, exceptFP string) {
	h.fanoutMu.Lock()
	defer h.fanoutMu.Unlock()
	for _, mem := range r.Members {
		fp := strings.ToLower(mem.FP)
		if fp == strings.ToLower(exceptFP) || fp == strings.ToLower(frame.ActorFP) {
			continue
		}
		peer, ok := h.env.PeerChat(fp)
		if !ok || peer.ChatPort <= 0 {
			continue
		}
		ctx, cancel := context.WithTimeout(h.env.Ctx(), 10*time.Second)
		err := chat.Forward(ctx, h.dialAddr(fp, peer), fp, h.env.SelfName(), frame, "")
		cancel()
		if err != nil {
			logging.Debug("控制帧转发失败", "room", shortKey(r.ID), "to", shortKey(mem.FP), "type", frame.Type, "err", err)
		}
	}
}

// SendConvControl 把一条会话控制帧尽力送到对端（异步 fire-and-forget）。
// 路由规则与 react 相同：群内主机扇出给其他成员、成员发主机；1 对 1 直发。
// 对端不在线时静默丢弃。conv 是会话键（好友指纹或房间 ID）。
func (h *Hub) SendConvControl(conv string, frame chat.Frame) {
	self := h.env.SelfFP()
	if room, ok := chat.FindRoom(conv); ok {
		frame.Room = room.ID
		if room.IsHost(self) {
			go h.relayRoomControl(room, frame, self)
			return
		}
		if peer, ok := h.env.PeerChat(room.HostFP); ok && peer.ChatPort > 0 {
			go func() {
				ctx, cancel := context.WithTimeout(h.env.Ctx(), chat.AckTimeoutForControl())
				defer cancel()
				_ = chat.SendControl(ctx, h.dialAddr(room.HostFP, peer), room.HostFP, h.env.SelfName(), frame)
			}()
		}
		return
	}
	if peer, ok := h.env.PeerChat(conv); ok && peer.ChatPort > 0 {
		go func() {
			ctx, cancel := context.WithTimeout(h.env.Ctx(), chat.AckTimeoutForControl())
			defer cancel()
			_ = chat.SendControl(ctx, h.dialAddr(conv, peer), conv, h.env.SelfName(), frame)
		}()
	}
}

// RetryPendingInvites 主机侧：把「建群 / 加人时离线」的成员
// 在它们上线后补发 invite（名册同步），成功即移出待邀请名单。
// 宿主在设备表变化后调用（desktop.onPeersChanged / webui 设备表刷新）。
func (h *Hub) RetryPendingInvites() {
	self := h.env.SelfFP()
	for _, r := range chat.ListRooms() {
		if !r.IsHost(self) || len(r.Pending) == 0 {
			continue
		}
		inv := chat.Frame{Type: "invite", Room: r.ID, RName: r.Name, Members: r.Members, Notice: r.Notice, ID: chat.NewMessageID()}
		var still []chat.RoomMember
		for _, m := range r.Pending {
			peer, ok := h.env.PeerChat(m.FP)
			if !ok || peer.ChatPort <= 0 {
				still = append(still, m) // 还没上线，继续等
				continue
			}
			ctx, cancel := context.WithTimeout(h.env.Ctx(), chat.AckTimeoutForControl())
			err := chat.SendControl(ctx, h.dialAddr(m.FP, peer), m.FP, h.env.SelfName(), inv)
			cancel()
			if err != nil {
				still = append(still, m)
				logging.Debug("待邀请补发失败", "room", shortKey(r.ID), "err", err)
				continue
			}
			logging.Info("待邀请补发成功", "room", shortKey(r.ID), "member", shortKey(m.FP))
		}
		if len(still) != len(r.Pending) {
			chat.SetRoomPending(r.ID, still)
			h.EmitRooms()
		}
	}
}

/* ── 群内 react / recall / edit（收端）── */

// findThreadMsg 在一个会话里按消息 ID 找消息（convKey 已归一）。
func findThreadMsg(convKey, msgID string) (chat.Message, bool) {
	if convKey == "" || strings.TrimSpace(msgID) == "" {
		return chat.Message{}, false
	}
	for _, m := range chat.ThreadConv(convKey, 0) {
		if m.ID == msgID {
			return m, true
		}
	}
	return chat.Message{}, false
}

// removeAttachmentQuiet 删除一个附件文件（撤回善后）。失败只记日志：
// 附件已经在历史里解除引用，文件残留顶多占点磁盘。
func removeAttachmentQuiet(path string) {
	if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
		logging.Warn("撤回消息：附件删除失败", "err", err)
	}
}

// applyRecall 本机撤回一条消息：改历史、删附件、推事件。返回原消息供
// 调用方做善后；消息不存在 / 已撤回时返回 false。
func (h *Hub) applyRecall(convKey, msgID string) (chat.Message, bool) {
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
	h.env.Emit(EventChatMessage, updated)
	return orig, true
}

// HandleReact 处理收到的群 react 帧（msg.Room 必非空；1 对 1 由宿主自理）：
//   - 群内成员 → 主机：验成员身份，落库并转发给其他成员；
//   - 群内主机 → 成员：验主机身份，落库。
func (h *Hub) HandleReact(fp, fromName string, msg chat.Frame) error {
	fp = strings.ToLower(fp)
	if msg.React == "" || msg.ID == "" {
		return fmt.Errorf("回应帧不完整")
	}
	actor, actorFP := msg.Actor, strings.ToLower(msg.ActorFP)
	if actor == "" || actorFP == "" {
		// 直发帧没带 actor 字段（老版本兼容）：以连接身份为准。
		actor, actorFP = fromName, fp
	}
	r, ok := chat.FindRoom(msg.Room)
	if !ok {
		return fmt.Errorf("群聊不存在或已退出")
	}
	self := h.env.SelfFP()
	if r.IsHost(self) {
		// 成员 → 主机：必须是名册内成员发起的回应。
		if !r.HasMember(fp) {
			return fmt.Errorf("你不是该群成员")
		}
		if actorFP == "" {
			actorFP = fp
		}
		go h.relayRoomControl(r, msg, self)
	} else if strings.ToLower(r.HostFP) != fp {
		return fmt.Errorf("群回应只能来自群主")
	}
	rr := chat.Reaction{Emoji: msg.React, ActorFP: actorFP, Actor: actor, TS: time.Now().UnixMilli()}
	conv := msg.Room
	var list []chat.Reaction
	if msg.ReactOn {
		list = chat.AddReaction(conv, msg.ID, rr)
	} else {
		list = chat.RemoveReaction(conv, msg.ID, actorFP, msg.React)
	}
	h.env.Emit(EventChatReact, ReactEventDTO{Conv: conv, MsgID: msg.ID, Reactions: list})
	return nil
}

// HandleRecall 处理收到的群撤回帧（msg.Room 必非空；1 对 1 由宿主自理）。
// 信任模型与 react 同构：成员 → 主机验「操作者就是原消息作者」后落库扇出；
// 主机 → 成员验主机身份后落库（作者身份主机已替大家验过）。
func (h *Hub) HandleRecall(fp string, msg chat.Frame) error {
	fp = strings.ToLower(fp)
	r, ok := chat.FindRoom(msg.Room)
	if !ok {
		return fmt.Errorf("群聊不存在或已退出")
	}
	self := h.env.SelfFP()
	if r.IsHost(self) {
		// 成员 → 主机：连接方必须是作者，且作者与原消息一致。
		orig, found := findThreadMsg(fpKey(r.ID), msg.ID)
		if !found {
			return fmt.Errorf("消息不存在")
		}
		if fpKey(msg.ActorFP) != fpKey(orig.ActorFP) || fpKey(msg.ActorFP) != fpKey(fp) {
			return fmt.Errorf("只能撤回自己的消息")
		}
		h.applyRecall(fpKey(r.ID), msg.ID)
		go h.relayRoomControl(r, msg, self)
		return nil
	}
	// 主机 → 成员：主机已验过作者身份。
	if fpKey(r.HostFP) != fp {
		return fmt.Errorf("群撤回只能来自群主")
	}
	h.applyRecall(fpKey(r.ID), msg.ID)
	return nil
}

// HandleEdit 处理收到的群编辑帧（msg.Room 必非空；1 对 1 由宿主自理）。
func (h *Hub) HandleEdit(fp string, msg chat.Frame) error {
	fp = strings.ToLower(fp)
	if strings.TrimSpace(msg.Text) == "" {
		return fmt.Errorf("编辑内容为空")
	}
	if len(msg.Text) > chat.MaxTextBytes {
		return fmt.Errorf("编辑超过长度上限")
	}
	r, ok := chat.FindRoom(msg.Room)
	if !ok {
		return fmt.Errorf("群聊不存在或已退出")
	}
	self := h.env.SelfFP()
	if r.IsHost(self) {
		orig, found := findThreadMsg(fpKey(r.ID), msg.ID)
		if !found {
			return fmt.Errorf("消息不存在")
		}
		if fpKey(msg.ActorFP) != fpKey(orig.ActorFP) || fpKey(msg.ActorFP) != fpKey(fp) {
			return fmt.Errorf("只能编辑自己的消息")
		}
		if orig.Kind != chat.KindText {
			return fmt.Errorf("只能编辑文本消息")
		}
		upd, edited := chat.EditMessageText(fpKey(r.ID), msg.ID, msg.Text)
		if !edited {
			return fmt.Errorf("消息当前不可编辑")
		}
		h.env.Emit(EventChatMessage, upd)
		go h.relayRoomControl(r, msg, self)
		return nil
	}
	if fpKey(r.HostFP) != fp {
		return fmt.Errorf("群编辑只能来自群主")
	}
	upd, edited := chat.EditMessageText(fpKey(r.ID), msg.ID, msg.Text)
	if !edited {
		return fmt.Errorf("消息当前不可编辑")
	}
	h.env.Emit(EventChatMessage, upd)
	return nil
}
