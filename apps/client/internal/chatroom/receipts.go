package chatroom

// 群 typing 与群已读回执（七期增量）：两个只服务「会话临场感」的
// 轻量控制帧，从「仅 1 对 1」扩展到群（路由与 react 同构，主机转交）。
//
//   - typing：成员 → 主机验成员身份后转交其他成员；主机 → 扇出。
//     帧 Actor / ActorFP 标明真正在输入的人（转发不改写）。协议层无状态。
//   - read：本机读了一批群消息后回执。成员 → 主机转交；主机 → 扇出。
//     各端把「读者 → 消息 → 时刻」记进 room-reads.json（per-actor，
//     与 1 对 1 的 reads.json 分开存——群要算「已读 x/y」，需要 actor
//     维度，硬塞进旧表得做迁移）。作者端在历史合成时拿到 Readers，
//     前端展示「已读 x/y」。
//
// 信任模型与 react / recall 一致：
//   - 主机只认名册内成员发来的帧（转发时保留原始 ActorFP）；
//   - 成员只认群主连接发来的帧（转交过的）；
//   - 只记录本机房间线程里真实存在的消息 ID（防灌帧）。
//
// 去重：发送端按「自己的读者记录」增量回执（MarkRoomRead 返回新增），
// 接收端对同一 (读者, 消息) 幂等。历史与补拉不带已读状态——读者回执
// 只走实时帧，掉线的读者回来后不会补发旧回执（与 1 对 1 同口径：
// 回执是临场感，不是历史事实）。

import (
	"fmt"
	"strings"
	"time"

	"github.com/yankdrop/client/internal/chat"
)

/* ── 发送端 ── */

// SendRoomTyping 发一条群「正在输入」提示（节流在调用方：每 3s 至多一帧）。
// 路由走 SendConvControl 的房间分支：成员 → 主机，主机 → 扇出成员。
func (h *Hub) SendRoomTyping(roomID string) error {
	if _, ok := chat.FindRoom(roomID); !ok {
		return fmt.Errorf("群聊不存在")
	}
	h.SendConvControl(roomID, chat.Frame{
		Type: "typing", Room: roomID,
		Actor: h.env.SelfName(), ActorFP: h.env.SelfFP(),
	})
	return nil
}

// SendRoomReads 把一批「我已读的群消息」回执出去：先记进本机的读者表
//（幂等，同时是外发去重），只把**新增**的那部分发出去——同一批消息
// 不会重复外发。IDs 允许包含已记过的（重复调用安全）。
func (h *Hub) SendRoomReads(roomID string, msgIDs []string) error {
	if len(msgIDs) == 0 {
		return nil
	}
	if _, ok := chat.FindRoom(roomID); !ok {
		return fmt.Errorf("群聊不存在")
	}
	added := h.markOwnRoomReads(roomID, msgIDs)
	if len(added) == 0 {
		return nil
	}
	h.SendConvControl(roomID, chat.Frame{
		Type: "read", Room: roomID, IDs: added,
		Actor: h.env.SelfName(), ActorFP: h.env.SelfFP(),
	})
	return nil
}

/* ── 接收端 ── */

// HandleTyping 处理群 typing 帧（msg.Room 必非空；1 对 1 由宿主自理）。
func (h *Hub) HandleTyping(fp, fromName string, msg chat.Frame) error {
	fp = strings.ToLower(fp)
	r, ok := chat.FindRoom(msg.Room)
	if !ok {
		return fmt.Errorf("群聊不存在或已退出")
	}
	self := h.env.SelfFP()
	actor, actorFP := msg.Actor, strings.ToLower(msg.ActorFP)
	// 兼容回退按字段进行：缺失的才回退到连接身份。整体回退会把「谎报
	// ActorFP + 空 Actor」的冒充帧洗成合法帧——名字可以缺，指纹不能洗。
	if actorFP == "" {
		actorFP = fp
	}
	if actor == "" {
		actor = fromName
	}
	if r.IsHost(self) {
		// 成员 → 主机：必须是名册内成员，转交给其他成员。
		if !r.HasMember(fp) {
			return fmt.Errorf("你不是该群成员")
		}
		// 在输入的人就是连接本身：谎报 ActorFP 在这里挡下（与 read 同款）。
		if fpKey(actorFP) != fp {
			return fmt.Errorf("typing 主体与连接身份不符")
		}
		if fpKey(actorFP) != fpKey(self) {
			go h.relayRoomControl(r, msg, fp)
		}
	} else if fpKey(r.HostFP) != fp {
		return fmt.Errorf("群 typing 只能来自群主")
	}
	h.env.Emit(EventChatTyping, TypingDTO{Room: r.ID, Actor: actor, TS: time.Now().UnixMilli()})
	return nil
}

// HandleRead 处理群 read 帧（msg.Room 必非空；1 对 1 由宿主自理）：
// 记录读者明细并推事件；主机额外转交给其他成员。读者身份优先取帧里的
// ActorFP（主机转交时保留原作者），缺失时以连接身份兜底。
func (h *Hub) HandleRead(fp string, msg chat.Frame) error {
	fp = strings.ToLower(fp)
	if len(msg.IDs) == 0 {
		return nil
	}
	r, ok := chat.FindRoom(msg.Room)
	if !ok {
		return fmt.Errorf("群聊不存在或已退出")
	}
	self := h.env.SelfFP()
	readerFP := strings.ToLower(msg.ActorFP)
	if readerFP == "" {
		// 老版本兼容：没带 ActorFP 就以连接身份为准。
		readerFP = fp
	}
	if r.IsHost(self) {
		// 成员 → 主机：必须是名册内成员，转交给其他成员。
		if !r.HasMember(fp) {
			return fmt.Errorf("你不是该群成员")
		}
		// 读者就是连接本身：谎报 ActorFP 冒充他人回执在这里挡下
		//（成员侧收到的是主机转交的帧，读者由主机背书，不在此列）。
		if fpKey(readerFP) != fp {
			return fmt.Errorf("回执读者与连接身份不符")
		}
		if fpKey(readerFP) != fpKey(self) {
			go h.relayRoomControl(r, msg, fp)
		}
	} else if fpKey(r.HostFP) != fp {
		return fmt.Errorf("群已读回执只能来自群主")
	}
	// 读者是本机自己：自己读自己（回环测试里会出现），不记录。
	if fpKey(readerFP) == fpKey(self) {
		return nil
	}
	// 只记录本机房间线程里真实存在的消息 ID（防灌帧；读到没有的消息
	// 对展示毫无意义）。
	valid := map[string]bool{}
	for _, m := range chat.ThreadRoom(r.ID, 0) {
		valid[m.ID] = true
	}
	pending := make([]string, 0, len(msg.IDs))
	for _, id := range msg.IDs {
		if valid[strings.TrimSpace(id)] {
			pending = append(pending, strings.TrimSpace(id))
		}
	}
	if len(pending) == 0 {
		return nil
	}
	ts := time.Now().UnixMilli()
	added := chat.MarkRoomRead(fpKey(r.ID), readerFP, pending, ts)
	if len(added) == 0 {
		return nil // 该读者这些消息早已记录，无需推前端
	}
	// 事件只带新增的那些消息的读者明细（前端按 msgID 合并进气泡）。
	readers := map[string]map[string]int64{}
	for _, id := range added {
		readers[id] = map[string]int64{readerFP: ts}
	}
	h.env.Emit(EventChatRead, ReadEventDTO{Conv: r.ID, Readers: readers})
	return nil
}

// markOwnRoomReads 记录「本机读了这些群消息」并返回需要回执的增量。
// 本机的读者记录同时是回执去重表：同一批消息不会重复外发。
func (h *Hub) markOwnRoomReads(roomID string, msgIDs []string) []string {
	return chat.MarkRoomRead(fpKey(roomID), h.env.SelfFP(), msgIDs, time.Now().UnixMilli())
}
