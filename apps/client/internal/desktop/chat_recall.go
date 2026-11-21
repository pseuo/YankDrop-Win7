package desktop

// 消息撤回 / 编辑：五期增量里的两个「改历史」控制帧。
//
// 信任模型与 react 完全同构（见 chat_features.go onChatReact）：
//   - 1 对 1：连接对端 = 当事人，只允许操作「对方发来的 / 自己发出的」消息；
//   - 群内成员 → 主机：主机验「操作者就是原消息作者」后落库并扇出；
//   - 群内主机 → 成员：验主机身份后落库（作者身份主机已替大家验过）。
//
// 落盘语义：撤回把 State 置 "recalled"、清正文与附件引用（气泡只剩
// 「已撤回」占位），附件文件尽力删除；编辑只放行文本消息。二者都走
// 「读全量 → 改 → 整体重写」，与会话压缩（compactThreadLocked）同一套
// 原子语义。对端通知是 fire-and-forget：本机先撤，通知失败不回滚——
// 与 react 同一口径，主机历史已改，成员回来 gpull 补到的是撤后状态。

import (
	"context"
	"fmt"
	"log/slog"
	"os"
	"strings"

	"github.com/yankdrop/client/internal/chat"
)

// removeAttachmentQuiet 删除一个附件文件（撤回善后）。失败只记日志：
// 附件已经在历史里解除引用，文件残留顶多占点磁盘。
func removeAttachmentQuiet(path string) {
	if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
		slog.Warn("撤回消息：附件删除失败", "path", path, "err", err)
	}
}

// sendConvControl 把一条会话控制帧尽力送到对端（异步 fire-and-forget）。
// 路由规则与 react 相同：群内主机扇出给其他成员、成员发主机；1 对 1 直发。
// 对端不在线时静默丢弃。
func (s *Service) sendConvControl(conv string, frame chat.Frame) {
	self := s.selfFingerprint()
	if room, ok := chat.FindRoom(conv); ok {
		frame.Room = room.ID
		if room.IsHost(self) {
			go s.relayRoomControl(room, frame, self)
			return
		}
		if peer, ok := s.peerByFingerprint(room.HostFP); ok && peer.ChatPort > 0 {
			go func() {
				ctx, cancel := context.WithTimeout(s.ensureCtx(), chat.AckTimeoutForControl())
				defer cancel()
				_ = chat.SendControl(ctx, s.chatDialAddr(room.HostFP, peer.Addr), room.HostFP, s.deviceDisplayName(), frame)
			}()
		}
		return
	}
	if peer, ok := s.peerByFingerprint(conv); ok && peer.ChatPort > 0 {
		go func() {
			ctx, cancel := context.WithTimeout(s.ensureCtx(), chat.AckTimeoutForControl())
			defer cancel()
			_ = chat.SendControl(ctx, s.chatDialAddr(conv, peer.Addr), conv, s.deviceDisplayName(), frame)
		}()
	}
}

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

// applyRecall 本机撤回一条消息：改历史、删附件、推事件。返回原消息供
// 调用方做善后（如群内扇出前核对作者）；消息不存在 / 已撤回时返回 false。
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
	s.emit(EventChatMessage, updated)
	return orig, true
}

// ChatRecall 撤回一条自己发出的消息（1 对 1 / 群聊均可，不限时）。
func (s *Service) ChatRecall(conv, msgID string) error {
	conv = strings.TrimSpace(conv)
	msgID = strings.TrimSpace(msgID)
	if conv == "" || msgID == "" {
		return errCodeDetail(ErrCodeChatInvalid, "参数不完整")
	}
	convKey := fpKey(conv)
	self := s.selfFingerprint()
	m, ok := findThreadMsg(convKey, msgID)
	if !ok {
		return errCodeDetail(ErrCodeChatInvalid, "消息不存在")
	}
	if m.Dir != "out" && fpKey(m.ActorFP) != self {
		return errCodeDetail(ErrCodeChatInvalid, "只能撤回自己的消息")
	}
	if _, applied := s.applyRecall(convKey, msgID); !applied {
		return errCodeDetail(ErrCodeChatInvalid, "消息已撤回")
	}
	s.sendConvControl(conv, chat.Frame{
		Type: "recall", ID: msgID,
		Actor: s.deviceDisplayName(), ActorFP: self,
	})
	return nil
}

// onChatRecall 处理收到的撤回帧。
func (s *Service) onChatRecall(fp string, msg chat.Frame) error {
	fp = strings.ToLower(fp)
	if msg.Room != "" {
		r, ok := chat.FindRoom(msg.Room)
		if !ok {
			return fmt.Errorf("群聊不存在或已退出")
		}
		self := s.selfFingerprint()
		if r.IsHost(self) {
			// 成员 → 主机：连接方必须是作者，且作者与原消息一致。
			orig, found := findThreadMsg(fpKey(r.ID), msg.ID)
			if !found {
				return fmt.Errorf("消息不存在")
			}
			if fpKey(msg.ActorFP) != fpKey(orig.ActorFP) || fpKey(msg.ActorFP) != fpKey(fp) {
				return fmt.Errorf("只能撤回自己的消息")
			}
			s.applyRecall(fpKey(r.ID), msg.ID)
			go s.relayRoomControl(r, msg, self)
			return nil
		}
		// 主机 → 成员：主机已验过作者身份。
		if fpKey(r.HostFP) != fp {
			return fmt.Errorf("群撤回只能来自群主")
		}
		s.applyRecall(fpKey(r.ID), msg.ID)
		return nil
	}
	// 1 对 1：只能撤「对方发来的」消息。
	orig, found := findThreadMsg(fpKey(fp), msg.ID)
	if !found {
		return fmt.Errorf("消息不存在")
	}
	if orig.Dir != "in" {
		return fmt.Errorf("只能撤回对方的消息")
	}
	s.applyRecall(fpKey(fp), msg.ID)
	return nil
}

// ChatEdit 修改自己发出的一条文本消息（1 对 1 / 群聊均可）。
func (s *Service) ChatEdit(conv, msgID, text string) error {
	conv = strings.TrimSpace(conv)
	msgID = strings.TrimSpace(msgID)
	text = strings.TrimSpace(text)
	if conv == "" || msgID == "" || text == "" {
		return errCodeDetail(ErrCodeChatInvalid, "参数不完整")
	}
	if len(text) > chat.MaxTextBytes {
		return errCodeDetail(ErrCodeChatInvalid, "编辑超过长度上限")
	}
	convKey := fpKey(conv)
	self := s.selfFingerprint()
	m, ok := findThreadMsg(convKey, msgID)
	if !ok {
		return errCodeDetail(ErrCodeChatInvalid, "消息不存在")
	}
	if m.Kind != chat.KindText {
		return errCodeDetail(ErrCodeChatInvalid, "只能编辑文本消息")
	}
	if m.Dir != "out" && fpKey(m.ActorFP) != self {
		return errCodeDetail(ErrCodeChatInvalid, "只能编辑自己的消息")
	}
	updated, edited := chat.EditMessageText(convKey, msgID, text)
	if !edited {
		return errCodeDetail(ErrCodeChatInvalid, "消息当前不可编辑")
	}
	s.emit(EventChatMessage, mergeReadMarks(convKey, []chat.Message{updated})[0])
	s.sendConvControl(conv, chat.Frame{
		Type: "edit", ID: msgID, Text: text,
		Actor: s.deviceDisplayName(), ActorFP: self,
	})
	return nil
}

// onChatEdit 处理收到的编辑帧。
func (s *Service) onChatEdit(fp string, msg chat.Frame) error {
	fp = strings.ToLower(fp)
	if strings.TrimSpace(msg.Text) == "" {
		return fmt.Errorf("编辑内容为空")
	}
	if len(msg.Text) > chat.MaxTextBytes {
		return fmt.Errorf("编辑超过长度上限")
	}
	if msg.Room != "" {
		r, ok := chat.FindRoom(msg.Room)
		if !ok {
			return fmt.Errorf("群聊不存在或已退出")
		}
		self := s.selfFingerprint()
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
			s.emit(EventChatMessage, upd)
			go s.relayRoomControl(r, msg, self)
			return nil
		}
		if fpKey(r.HostFP) != fp {
			return fmt.Errorf("群编辑只能来自群主")
		}
		upd, edited := chat.EditMessageText(fpKey(r.ID), msg.ID, msg.Text)
		if !edited {
			return fmt.Errorf("消息当前不可编辑")
		}
		s.emit(EventChatMessage, upd)
		return nil
	}
	// 1 对 1：只接受对端编辑「TA 自己发来的」消息。
	orig, found := findThreadMsg(fpKey(fp), msg.ID)
	if !found {
		return fmt.Errorf("消息不存在")
	}
	if orig.Dir != "in" {
		return fmt.Errorf("只能编辑对方的消息")
	}
	upd, edited := chat.EditMessageText(fpKey(fp), msg.ID, msg.Text)
	if !edited {
		return fmt.Errorf("消息当前不可编辑")
	}
	s.emit(EventChatMessage, upd)
	return nil
}
