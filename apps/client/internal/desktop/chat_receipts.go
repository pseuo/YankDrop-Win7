package desktop

// 正在输入 & 已读回执：两个只服务「会话临场感」的轻量控制帧。
//
// 协议形态刻意维持「一发一连」：typing / read 都走 SendControl 的
// fire-and-forget 通道，失败静默——提示与回执丢了不值得知道。
// 两者都只覆盖 1 对 1（群内 typing 太吵、群已读要维护全员状态，
// 收益配不上复杂度）。
//
// 已读落盘沿用 reactions.json 的「独立 side-file + 整读整写」模式
// （store.go 里的 reads.json）：两个方向共用一张表，
//   - 本机读了对面的 in 消息 → 记录，防止对同一批消息反复回执；
//   - 对面读了我发的 out 消息 → 记录时刻，读历史时合成 Message.ReadAt。

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/yankdrop/client/internal/chat"
)

// ChatTypingDTO 是「对方正在输入」事件的载荷。
type ChatTypingDTO struct {
	PeerFP string `json:"peerFp"`
	// TS 是事件到达时刻（Unix 毫秒）。前端据此决定提示还剩几秒消失。
	TS int64 `json:"ts"`
}

// ChatReadDTO 是已读回执变化的载荷：对端确认读走了 ids 这批我发出的消息。
type ChatReadDTO struct {
	Conv string   `json:"conv"`
	IDs  []string `json:"ids"`
	TS   int64    `json:"ts"`
}

// ChatTyping 发送「正在输入」提示（仅 1 对 1）。前端节流：输入中每 3 秒
// 至多调一次；对端离线或发送失败一律静默——这是提示，不是消息。
func (s *Service) ChatTyping(fp string) error {
	fp = strings.ToLower(strings.TrimSpace(fp))
	if fp == "" {
		return nil
	}
	peer, ok := s.peerByFingerprint(fp)
	if !ok || peer.ChatPort <= 0 {
		return nil
	}
	go func() {
		ctx, cancel := context.WithTimeout(s.ensureCtx(), 5*time.Second)
		defer cancel()
		_ = chat.SendControl(ctx, s.chatDialAddr(fp, peer.Addr), fp, s.deviceDisplayName(), chat.Frame{Type: "typing"})
	}()
	return nil
}

// onChatTyping 收到「正在输入」提示：转推前端，展示与消失都是前端的事。
func (s *Service) onChatTyping(fp string) error {
	s.emit(EventChatTyping, ChatTypingDTO{PeerFP: strings.ToLower(fp), TS: time.Now().UnixMilli()})
	return nil
}

// ChatMarkRead 把一批「我已读的 1 对 1 来信」落盘并尽力回执给对端。
// 前端在会话打开且窗口聚焦时调用；reads.json 去重，重复调用只回执增量。
// 只对真实存在的来信回执：凭空的 ID 不落盘也不外发（防灌帧）。
func (s *Service) ChatMarkRead(fp string, msgIDs []string) error {
	fp = strings.ToLower(strings.TrimSpace(fp))
	if fp == "" || len(msgIDs) == 0 {
		return nil
	}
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

// onChatRead 处理对端的已读回执：只认「我发出的」消息，落盘后推前端。
func (s *Service) onChatRead(fp string, msg chat.Frame) error {
	fp = strings.ToLower(fp)
	if msg.Room != "" {
		return fmt.Errorf("已读回执仅支持 1 对 1")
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
