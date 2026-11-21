package desktop

// 托盘未读：人不在窗口前时「有没有人找我」的唯一答案。
//
// 聊天未读的显示分两层：应用内角标由前端 chatUnread Map 负责（打开会话、
// 窗口聚焦都会清零，交互语义全在 main.js）；这一层是它的 Go 侧镜像，
// 只服务托盘——图标双态切换 + 菜单里的「跳到未读会话」。两层各算各的，
// 靠同一组「清零动作」（打开会话 / 1 对 1 已读回执）对齐，见 clearChatUnread。
//
// 为什么不把前端那份状态推过来复用：前端窗口重载（dev 热刷、崩溃恢复）
// 时它的 Map 会清空，托盘若只镜像推送就会跟着丢。Go 侧从消息到达点
// （onChatIncoming / ingestGroupMessage）独立累计，生命周期与进程一致。

import (
	"sort"
	"strings"

	"github.com/yankdrop/client/internal/chat"
)

// ChatUnreadItemDTO 是一个有未读的会话。
type ChatUnreadItemDTO struct {
	// ID 是会话键：1 对 1 是对端指纹（小写），群聊是房间 ID。
	ID string `json:"id"`
	// Name 是展示名（联系人备注 / 房间名），供托盘菜单直接点名。
	Name string `json:"name"`
	// Count 是这个会话的未读条数。
	Count int `json:"count"`
}

// ChatUnreadDTO 是未读汇总快照（EventChatUnread 的载荷，也是 ChatUnreadState 的返回值）。
type ChatUnreadDTO struct {
	Total int                 `json:"total"`
	Items []ChatUnreadItemDTO `json:"items"`
}

// trackChatUnread 在一条「来信」定稿后累计托盘未读并同步托盘。
// 只在真实到达路径调用（onChatIncoming / ingestGroupMessage）：
// 撤回、编辑、回应这类「老消息的更新」走别的 emit 点，不会经过这里。
func (s *Service) trackChatUnread(m chat.Message) {
	if m.Dir != "in" || m.State != "ok" {
		return
	}
	conv := m.Room
	name := ""
	if conv == "" {
		conv = strings.ToLower(m.PeerFP)
		if c, ok := chat.FindContact(conv); ok && c.Name != "" {
			name = c.Name
		}
	} else if r, ok := chat.FindRoom(m.Room); ok && r.Name != "" {
		name = r.Name
	}
	if conv == "" {
		return
	}

	s.unreadMu.Lock()
	if s.chatUnread == nil {
		s.chatUnread = make(map[string]int)
		s.chatUnreadName = make(map[string]string)
	}
	s.chatUnread[conv]++
	if name != "" || s.chatUnreadName[conv] == "" {
		s.chatUnreadName[conv] = name
	}
	snapshot := s.chatUnreadSnapshotLocked()
	s.unreadMu.Unlock()

	s.emit(EventChatUnread, snapshot)
	s.syncTrayUnread(snapshot.Total > 0)
}

// ChatClearUnread 是前端的托盘未读清零入口：打开会话 / 群会话在打开状态下
// 收到新消息时调用。conv 为空 = 全部清零（页面重载后对账）。
//
//wails:exported — 供托盘与前端对齐同一份未读事实。
func (s *Service) ChatClearUnread(conv string) {
	s.clearChatUnread(conv)
}

// clearChatUnread 清空一个（或全部，conv 为空时）会话的托盘未读。
// 调用点：前端打开会话 / 群会话在打开时收到新消息 / 1 对 1 的 ChatMarkRead。
func (s *Service) clearChatUnread(conv string) {
	conv = strings.ToLower(strings.TrimSpace(conv))

	s.unreadMu.Lock()
	if s.chatUnread == nil {
		s.unreadMu.Unlock()
		return
	}
	if conv == "" {
		if len(s.chatUnread) == 0 {
			s.unreadMu.Unlock()
			return
		}
		s.chatUnread = make(map[string]int)
		s.chatUnreadName = make(map[string]string)
	} else {
		if _, ok := s.chatUnread[conv]; !ok {
			s.unreadMu.Unlock()
			return
		}
		delete(s.chatUnread, conv)
		delete(s.chatUnreadName, conv)
	}
	snapshot := s.chatUnreadSnapshotLocked()
	s.unreadMu.Unlock()

	s.emit(EventChatUnread, snapshot)
	s.syncTrayUnread(snapshot.Total > 0)
}

// chatUnreadSnapshotLocked 组装快照，未读最多的会话排最前。
// 调用方须持有 unreadMu。
func (s *Service) chatUnreadSnapshotLocked() ChatUnreadDTO {
	items := make([]ChatUnreadItemDTO, 0, len(s.chatUnread))
	for id, n := range s.chatUnread {
		items = append(items, ChatUnreadItemDTO{ID: id, Name: s.chatUnreadName[id], Count: n})
	}
	sort.Slice(items, func(i, j int) bool {
		if items[i].Count != items[j].Count {
			return items[i].Count > items[j].Count
		}
		return items[i].ID < items[j].ID
	})
	total := 0
	for _, it := range items {
		total += it.Count
	}
	return ChatUnreadDTO{Total: total, Items: items}
}

// ChatUnreadState 返回托盘未读快照（前端首屏对账用；应用内角标以自己的为准）。
func (s *Service) ChatUnreadState() ChatUnreadDTO {
	s.unreadMu.Lock()
	defer s.unreadMu.Unlock()
	if s.chatUnread == nil {
		return ChatUnreadDTO{Items: []ChatUnreadItemDTO{}}
	}
	return s.chatUnreadSnapshotLocked()
}

// chatUnreadTop 返回未读最多的会话与其展示名（托盘菜单点名用）。
func (s *Service) chatUnreadTop() (string, string) {
	s.unreadMu.Lock()
	defer s.unreadMu.Unlock()
	if len(s.chatUnread) == 0 {
		return "", ""
	}
	bestID, bestN := "", 0
	for id, n := range s.chatUnread {
		if n > bestN || (n == bestN && id < bestID) {
			bestID, bestN = id, n
		}
	}
	if bestID == "" {
		return "", ""
	}
	return bestID, s.chatUnreadName[bestID]
}

// openChatFromTray 是托盘「跳到未读会话」的动作：把窗口叫到前台，
// 并让前端直接打开那个会话——不是「打开窗口再让人自己找」，一步到位。
func (s *Service) openChatFromTray(conv string) {
	s.runtime.mu.Lock()
	w := s.runtime.window
	s.runtime.mu.Unlock()
	if w != nil {
		w.Show().Focus()
	}
	s.emit(EventChatOpen, strings.ToLower(conv))
}

// syncTrayUnread 记录未读有无并同步托盘图标（unread > dnd > normal 的
// 选择逻辑统一在 syncTrayIcon；菜单由 refreshTrayRecent 整建）。
func (s *Service) syncTrayUnread(unread bool) {
	r := s.runtime
	if r == nil {
		return
	}
	r.mu.Lock()
	r.trayUnread = unread
	r.mu.Unlock()
	s.syncTrayIcon()
}
