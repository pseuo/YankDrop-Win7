package desktop

// 正在输入 & 已读回执：两个只服务「会话临场感」的轻量控制帧。
//
// 协议形态刻意维持「一发一连」：typing / read 都走 SendControl 的
// fire-and-forget 通道，失败静默——提示与回执丢了不值得知道。
// 两者都覆盖 1 对 1 与群（群分支在 chatroom.receipts：成员 → 主机
// 转交、主机 → 扇出；群已读存 per-actor 的 room-reads.json，作者端
// 展示「已读 x/y」）。本文件只留 1 对 1 分支与绑定层的分流。
//
// 已读落盘沿用 reactions.json 的「独立 side-file + 整读整写」模式：
//   - 1 对 1 走 reads.json（方向合并的两用表，见 store.go）；
//   - 群走 room-reads.json（per-actor，见 chat 包）。

import (
	"context"
	"strings"
	"time"

	"github.com/yankdrop/client/internal/chat"
	"github.com/yankdrop/client/internal/chatroom"
)

// ChatTypingDTO 是「对方正在输入」事件的载荷（1 对 1 带 PeerFP；
// 群带 Room / Actor——类型定义在 chatroom，两端同形）。
type ChatTypingDTO = chatroom.TypingDTO

// ChatReadDTO 是已读回执变化的载荷：对端确认读走了 ids 这批我发出的消息
//（1 对 1 专用；群的已读事件走 chatroom.ReadEventDTO，带读者明细）。
type ChatReadDTO struct {
	Conv string   `json:"conv"`
	IDs  []string `json:"ids"`
	TS   int64    `json:"ts"`
}

// ChatTyping 发送「正在输入」提示（1 对 1 直发；群经主机转交，帧带
// Room / Actor）。前端节流：输入中每 3 秒至多调一次；对端离线或发送
// 失败一律静默——这是提示，不是消息。
func (s *Service) ChatTyping(fp string) error {
	fp = strings.TrimSpace(fp)
	if fp == "" {
		return nil
	}
	if _, ok := chat.FindRoom(fp); ok {
		return s.rooms.SendRoomTyping(fp)
	}
	fp = strings.ToLower(fp)
	if peer, ok := s.peerByFingerprint(fp); ok && peer.ChatPort > 0 {
		go func() {
			ctx, cancel := context.WithTimeout(s.ensureCtx(), 5*time.Second)
			defer cancel()
			_ = chat.SendControl(ctx, s.chatDialAddr(fp, peer.Addr), fp, s.deviceDisplayName(), chat.Frame{Type: "typing"})
		}()
	}
	return nil
}

// onChatTyping 收到「正在输入」提示：转推前端，展示与消失都是前端的事。
func (s *Service) onChatTyping(fp string) error {
	s.emit(EventChatTyping, ChatTypingDTO{PeerFP: strings.ToLower(fp), TS: time.Now().UnixMilli()})
	return nil
}

// ChatMarkRead 把一批「我已读的来信」落盘并尽力回执。前端在会话打开
// 且窗口聚焦时调用；去重表按会话类型分流——1 对 1 走 reads.json，
// 群走 per-actor 的 room-reads.json（chatroom.SendRoomReads 内部增量）。
// 只对真实存在的来信回执：凭空的 ID 不落盘也不外发（防灌帧）。
func (s *Service) ChatMarkRead(fp string, msgIDs []string) error {
	fp = strings.TrimSpace(fp)
	if fp == "" || len(msgIDs) == 0 {
		return nil
	}
	// 群会话：回执「别人发的」（本机视角 dir=in）消息，经主机转交 /
	// 主机扇出；已读同时清托盘未读。
	if _, ok := chat.FindRoom(fp); ok {
		valid := map[string]bool{}
		for _, m := range chat.ThreadRoom(fpKey(fp), 0) {
			if m.Dir == "in" {
				valid[m.ID] = true
			}
		}
		pending := make([]string, 0, len(msgIDs))
		for _, id := range msgIDs {
			if valid[strings.TrimSpace(id)] {
				pending = append(pending, strings.TrimSpace(id))
			}
		}
		if len(pending) == 0 {
			return nil
		}
		if err := s.rooms.SendRoomReads(fp, pending); err != nil {
			return nil
		}
		s.clearChatUnread(fp)
		return nil
	}
	fp = strings.ToLower(fp)
	// 只挑「确实是对方发来的」消息 ID。
	valid := map[string]bool{}
	for _, m := range chat.Thread(fpKey(fp), 0) {
		if m.Dir == "in" {
			valid[m.ID] = true
		}
	}
	pending := make([]string, 0, len(msgIDs))
	for _, id := range msgIDs {
		if valid[strings.TrimSpace(id)] {
			pending = append(pending, strings.TrimSpace(id))
		}
	}
	if len(pending) == 0 {
		return nil
	}
	added := chat.MarkRead(fpKey(fp), pending, time.Now().UnixMilli())
	if len(added) == 0 {
		return nil
	}
	// 已读 = 托盘未读清零（应用内角标由前端自己清，分层说明见 chat_unread.go）。
	s.clearChatUnread(fp)
	peer, online := s.peerByFingerprint(fp)
	if online && peer.ChatPort > 0 {
		go func() {
			ctx, cancel := context.WithTimeout(s.ensureCtx(), chat.AckTimeoutForControl())
			defer cancel()
			_ = chat.SendControl(ctx, s.chatDialAddr(fp, peer.Addr), fp, s.deviceDisplayName(),
				chat.Frame{Type: "read", IDs: added})
		}()
	}
	return nil
}

// onChatRead 处理对端的已读回执。群分支（带 Room）在 chatroom.HandleRead
// ——记录读者明细并转交；这里只留 1 对 1：只认「我发出的」消息。
func (s *Service) onChatRead(fp string, msg chat.Frame) error {
	fp = strings.ToLower(fp)
	if msg.Room != "" {
		return s.rooms.HandleRead(fp, msg)
	}
	if len(msg.IDs) == 0 {
		return nil
	}
	// 只挑「确实是我发给对方的」消息 ID。
	valid := map[string]bool{}
	for _, m := range chat.Thread(fpKey(fp), 0) {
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
	chat.MarkRead(fpKey(fp), confirmed, ts)
	s.emit(EventChatRead, ChatReadDTO{Conv: fp, IDs: confirmed, TS: ts})
	return nil
}
