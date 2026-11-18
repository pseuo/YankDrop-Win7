package desktop

// 聊天三期增量在 GUI 服务层的落点：搜索 / 导出 / 置顶 / 表情回应 /
// 设备改名自动同步 / 离线邀请补发 / 新消息系统通知。
//
// 设计口径与一二期一致：能复用既有原语就复用（回应走 SendControl 的
// 传输路径、导出走 SaveFile 对话框、通知走 notifications 服务），
// 不为单个小功能引入新的协议形态。

import (
	"context"
	"fmt"
	"html"
	"log/slog"
	"os"
	"strings"
	"time"

	"github.com/wailsapp/wails/v3/pkg/services/notifications"
	"github.com/yankdrop/client/internal/chat"
)

// fpKey 与 chat 包同口径的键归一（桌面层做会话定位时用）。
// 房间 ID / 指纹都先过这一道，保证和存储层键一致。
func fpKey(s string) string { return chat.NormalizeKey(s) }

// ChatProgressDTO 是聊天附件发送进度的载荷（EventChatProgress）。
// 不复用文件传输的 ProgressDTO：那边的字段（TaskID/Verifying/Percent）
// 对聊天没有意义，两个事件共用一个类型只会互相牵制。
type ChatProgressDTO struct {
	// ID 是发送方生成的消息 ID（前端按它找气泡）。
	ID string `json:"id"`
	// Conv 是会话键（1 对 1 指纹 / 群房间 ID）。
	Conv string `json:"conv"`
	Sent  int64 `json:"sent"`
	Total int64 `json:"total"`
}

// ReactEventDTO 是一条消息回应列表变化的载荷（EventChatReact）。
type ReactEventDTO struct {
	Conv      string          `json:"conv"`
	MsgID     string          `json:"msgId"`
	Reactions []chat.Reaction `json:"reactions"`
}

/* ── 搜索 ── */

// ChatSearch 跨会话搜索消息。conv 为空搜全部会话，否则限定单个会话
//（指纹或房间 ID）。fromTS / toTS 是毫秒时间窗（0 = 不限）。
func (s *Service) ChatSearch(query, conv string, fromTS, toTS int64) ([]chat.Message, error) {
	if strings.TrimSpace(query) == "" {
		return nil, errCodeDetail(ErrCodeChatInvalid, "搜索关键词不能为空")
	}
	conv = strings.TrimSpace(conv)
	// 限定会话时校验键存在性不是必须的——空结果即可表达「没有匹配」。
	return chat.SearchAll(query, conv, fromTS, toTS, 200), nil
}

/* ── 导出 ── */

// ChatExport 把一个会话导出为 Markdown 或 HTML 存档。
// conv 是指纹或房间 ID；format 是 "md" 或 "html"。
// 返回写入的文件路径（用户在原生保存对话框里选的）。
func (s *Service) ChatExport(conv, format string) (string, error) {
	conv = strings.TrimSpace(conv)
	if conv == "" {
		return "", errCodeDetail(ErrCodeChatInvalid, "请先选择要导出的会话")
	}
	format = strings.ToLower(strings.TrimSpace(format))
	if format != "md" && format != "html" {
		return "", errCodeDetail(ErrCodeChatInvalid, "导出格式只支持 md / html")
	}
	title, msgs, reactions := s.exportConversation(conv)
	if len(msgs) == 0 {
		return "", errCodeDetail(ErrCodeChatInvalid, "该会话没有可导出的消息")
	}
	if s.app == nil {
		return "", errCode(ErrCodeNotReady)
	}
	lang := s.currentLang()
	safe := sanitizeExportName(title)
	suffix := format
	if suffix == "md" {
		suffix = "md"
	} else {
		suffix = "html"
	}
	target, err := s.app.Dialog.SaveFile().
		SetMessage(msg(lang, "导出聊天记录", "Export chat history")).
		SetFilename(safe + "." + suffix).
		AddFilter(strings.ToUpper(suffix), "*."+suffix).
		PromptForSingleSelection()
	if err != nil || target == "" {
		return "", err // 用户取消
	}

	var data []byte
	if format == "md" {
		data = []byte(exportMarkdown(title, msgs, reactions))
	} else {
		data = []byte(exportHTML(title, msgs, reactions))
	}
	if err := os.WriteFile(target, data, 0o600); err != nil {
		return "", errCodeDetail(ErrCodeChatInvalid, "写入导出文件失败："+err.Error())
	}
	slog.Info("聊天记录已导出", "conv", shortKey(conv), "format", format, "messages", len(msgs))
	return target, nil
}

// exportConversation 取出会话的标题、全部消息与回应。
func (s *Service) exportConversation(conv string) (string, []chat.Message, map[string][]chat.Reaction) {
	key := fpKey(conv)
	if r, ok := chat.FindRoom(conv); ok {
		return r.Name, chat.ThreadRoom(r.ID, 0), chat.ReactionsOf(key)
	}
	title := ""
	if c, ok := chat.FindContact(conv); ok {
		title = c.Name
	} else if peer, ok := s.peerByFingerprint(conv); ok {
		title = peer.DisplayName
	}
	if title == "" {
		title = shortKey(conv)
	}
	return title, chat.ThreadConv(key, 0), chat.ReactionsOf(key)
}

// sanitizeExportName 清洗导出文件名（沿用附件名的字符白名单思路）。
func sanitizeExportName(name string) string {
	out := strings.Map(func(r rune) rune {
		switch r {
		case '\\', '/', ':', '*', '?', '"', '<', '>', '|':
			return '_'
		}
		if r < 0x20 {
			return '_'
		}
		return r
	}, strings.TrimSpace(name))
	if out == "" {
		out = "chat"
	}
	return out
}

// reactionLine 把一条消息的回应折叠成「👍×2 😂×1」形态。
func reactionLine(rs []chat.Reaction) string {
	if len(rs) == 0 {
		return ""
	}
	counts := map[string]int{}
	order := []string{}
	for _, r := range rs {
		if _, ok := counts[r.Emoji]; !ok {
			order = append(order, r.Emoji)
		}
		counts[r.Emoji]++
	}
	parts := make([]string, 0, len(order))
	for _, e := range order {
		if counts[e] > 1 {
			parts = append(parts, fmt.Sprintf("%s×%d", e, counts[e]))
		} else {
			parts = append(parts, e)
		}
	}
	return strings.Join(parts, " ")
}

func exportMarkdown(title string, msgs []chat.Message, reactions map[string][]chat.Reaction) string {
	var b strings.Builder
	b.WriteString("# " + title + "\n\n")
	b.WriteString(fmt.Sprintf("> 导出时间：%s · 共 %d 条消息 · 本机留档，仅供个人查阅\n\n",
		time.Now().Format("2006-01-02 15:04"), len(msgs)))
	for _, m := range msgs {
		who := m.PeerName
		if m.Actor != "" {
			who = m.Actor
		}
		if m.Dir == "out" && who == "" {
			who = "我"
		}
		ts := time.UnixMilli(m.TS).Format("2006-01-02 15:04")
		b.WriteString(fmt.Sprintf("**%s**（%s）\n\n", who, ts))
		switch m.Kind {
		case chat.KindText:
			b.WriteString(m.Text + "\n\n")
		case chat.KindImage:
			b.WriteString(fmt.Sprintf("🖼️ 图片：%s（%s）\n\n", m.Name, humanSize(m.Size)))
		default:
			b.WriteString(fmt.Sprintf("📎 文件：%s（%s）\n\n", m.Name, humanSize(m.Size)))
		}
		if line := reactionLine(reactions[m.ID]); line != "" {
			b.WriteString(line + "\n\n")
		}
	}
	return b.String()
}

func exportHTML(title string, msgs []chat.Message, reactions map[string][]chat.Reaction) string {
	var b strings.Builder
	b.WriteString("<!DOCTYPE html>\n<html lang=\"zh\">\n<head>\n<meta charset=\"utf-8\">\n")
	b.WriteString("<title>" + html.EscapeString(title) + "</title>\n<style>")
	b.WriteString("body{font-family:system-ui,-apple-system,'Segoe UI',sans-serif;max-width:760px;margin:32px auto;padding:0 16px;color:#222;line-height:1.6}")
	b.WriteString("h1{font-size:22px} .meta{color:#888;font-size:13px}")
	b.WriteString("li{list-style:none;margin:14px 0;padding:8px 12px;background:#f6f6f8;border-radius:10px}")
	b.WriteString(".who{font-weight:700;font-size:13px}.ts{color:#999;font-size:12px;margin-left:8px}")
	b.WriteString(".react{color:#555;font-size:13px;margin-top:4px}")
	b.WriteString("</style>\n</head>\n<body>\n")
	b.WriteString("<h1>" + html.EscapeString(title) + "</h1>\n")
	b.WriteString(fmt.Sprintf("<p class=\"meta\">导出时间：%s · 共 %d 条消息</p>\n<ul>",
		time.Now().Format("2006-01-02 15:04"), len(msgs)))
	for _, m := range msgs {
		who := m.PeerName
		if m.Actor != "" {
			who = m.Actor
		}
		if m.Dir == "out" && who == "" {
			who = "我"
		}
		ts := time.UnixMilli(m.TS).Format("2006-01-02 15:04")
		b.WriteString("<li><span class=\"who\">" + html.EscapeString(who) + "</span>")
		b.WriteString("<span class=\"ts\">" + ts + "</span>")
		switch m.Kind {
		case chat.KindText:
			b.WriteString("<div>" + html.EscapeString(m.Text) + "</div>")
		case chat.KindImage:
			b.WriteString("<div>🖼️ " + html.EscapeString(m.Name+"（"+humanSize(m.Size)+"）") + "</div>")
		default:
			b.WriteString("<div>📎 " + html.EscapeString(m.Name+"（"+humanSize(m.Size)+"）") + "</div>")
		}
		if line := reactionLine(reactions[m.ID]); line != "" {
			b.WriteString("<div class=\"react\">" + html.EscapeString(line) + "</div>")
		}
		b.WriteString("</li>\n")
	}
	b.WriteString("</ul>\n</body>\n</html>\n")
	return b.String()
}

// humanSize 与前端 humanBytes 同口径的简化版（导出文案用）。
func humanSize(n int64) string {
	switch {
	case n >= 1<<20:
		return fmt.Sprintf("%.1f MB", float64(n)/(1<<20))
	case n >= 1<<10:
		return fmt.Sprintf("%.1f KB", float64(n)/(1<<10))
	default:
		return fmt.Sprintf("%d B", n)
	}
}

/* ── 置顶 ── */

// ChatTogglePin 置顶 / 取消置顶一个会话（好友指纹或房间 ID）。
// 返回操作后的状态。
func (s *Service) ChatTogglePin(conv string, pinned bool) (bool, error) {
	conv = strings.TrimSpace(conv)
	if conv == "" {
		return false, errCodeDetail(ErrCodeChatInvalid, "缺少会话标识")
	}
	if _, ok := chat.FindRoom(conv); ok {
		if !chat.SetRoomPinned(conv, pinned) {
			return false, errCodeDetail(ErrCodeChatInvalid, "群聊不存在")
		}
		s.emitChatRooms()
		return pinned, nil
	}
	if _, ok := chat.FindContact(conv); ok {
		chat.SetContactPinned(conv, pinned)
		s.emitChatContacts()
		return pinned, nil
	}
	return false, errCodeDetail(ErrCodeChatInvalid, "会话不存在")
}

/* ── 表情回应 ── */

// ChatReact 给一条消息加 / 撤一个表情回应。
// conv 是会话键（指纹或房间 ID）。
//   - 1 对 1：本机落库 + 直接把 react 帧发给对端；
//   - 群聊：本机落库；主机验身份后转发给其他成员，成员发给主机转交。
//
// 对端不在线时回应只落本机——回应是锦上添花，不值得为它标红。
func (s *Service) ChatReact(conv, msgID, emoji string, on bool) (*ReactEventDTO, error) {
	conv = strings.TrimSpace(conv)
	msgID = strings.TrimSpace(msgID)
	emoji = strings.TrimSpace(emoji)
	if conv == "" || msgID == "" || emoji == "" {
		return nil, errCodeDetail(ErrCodeChatInvalid, "回应参数不完整")
	}
	// 单条消息的回应上限：历史 5000 条的会话不可能每条都被刷满，
	// 32 个 emoji 足够表达；防的是恶意灌帧。
	if rs := chat.ReactionsForMessage(conv, msgID); on && len(rs) >= 32 {
		return nil, errCodeDetail(ErrCodeChatInvalid, "这条消息的回应已经够多了")
	}
	self := s.selfFingerprint()
	r := chat.Reaction{Emoji: emoji, ActorFP: self, Actor: s.deviceDisplayName(), TS: time.Now().UnixMilli()}
	var list []chat.Reaction
	if on {
		list = chat.AddReaction(conv, msgID, r)
	} else {
		list = chat.RemoveReaction(conv, msgID, self, emoji)
	}
	dto := &ReactEventDTO{Conv: conv, MsgID: msgID, Reactions: list}
	s.emit(EventChatReact, *dto)

	// 通知对端（群 = 主机或成员们）。失败静默：回应丢失可接受。
	frame := chat.Frame{
		Type: "react", ID: msgID, React: emoji, ReactOn: on,
		Actor: r.Actor, ActorFP: self,
	}
	if room, ok := chat.FindRoom(conv); ok {
		frame.Room = room.ID
		if room.IsHost(self) {
			go s.relayRoomReact(room, frame, self)
		} else if peer, ok := s.peerByFingerprint(room.HostFP); ok && peer.ChatPort > 0 {
			go func() {
				ctx, cancel := context.WithTimeout(s.ensureCtx(), chat.AckTimeoutForControl())
				defer cancel()
				_ = chat.SendControl(ctx, s.chatDialAddr(room.HostFP, peer.Addr), room.HostFP, s.deviceDisplayName(), frame)
			}()
		}
		return dto, nil
	}
	// 1 对 1。
	if peer, ok := s.peerByFingerprint(conv); ok && peer.ChatPort > 0 {
		go func() {
			ctx, cancel := context.WithTimeout(s.ensureCtx(), chat.AckTimeoutForControl())
			defer cancel()
			_ = chat.SendControl(ctx, s.chatDialAddr(conv, peer.Addr), conv, s.deviceDisplayName(), frame)
		}()
	}
	return dto, nil
}

// relayRoomReact 主机把一个回应转发给其他成员（异步）。
func (s *Service) relayRoomReact(r chat.Room, frame chat.Frame, exceptFP string) {
	roomFanoutMu.Lock()
	defer roomFanoutMu.Unlock()
	for _, mem := range r.Members {
		fp := strings.ToLower(mem.FP)
		if fp == strings.ToLower(exceptFP) || fp == strings.ToLower(frame.ActorFP) {
			continue
		}
		peer, ok := s.peerByFingerprint(fp)
		if !ok || peer.ChatPort <= 0 {
			continue
		}
		ctx, cancel := context.WithTimeout(s.ensureCtx(), 10*time.Second)
		err := chat.Forward(ctx, s.chatDialAddr(fp, peer.Addr), fp, s.deviceDisplayName(), frame, "")
		cancel()
		if err != nil {
			slog.Debug("回应转发失败", "room", shortKey(r.ID), "to", mem.Name, "err", err)
		}
	}
}

// onChatReact 处理收到的 react 帧：
//   - 1 对 1：对端直接发来；
//   - 群内成员 → 主机：验成员身份，落库并转发给其他成员；
//   - 群内主机 → 成员：验主机身份，落库。
func (s *Service) onChatReact(fp, fromName string, msg chat.Frame) error {
	fp = strings.ToLower(fp)
	actor, actorFP := msg.Actor, strings.ToLower(msg.ActorFP)
	if actor == "" || actorFP == "" {
		// 直发帧没带 actor 字段（老版本兼容）：以连接身份为准。
		actor, actorFP = fromName, fp
	}
	if msg.Room != "" {
		r, ok := chat.FindRoom(msg.Room)
		if !ok {
			return fmt.Errorf("群聊不存在或已退出")
		}
		self := s.selfFingerprint()
		if r.IsHost(self) {
			// 成员 → 主机：必须是名册内成员发起的回应。
			if !r.HasMember(fp) {
				return fmt.Errorf("你不是该群成员")
			}
			if actorFP == "" {
				actorFP = fp
			}
			go s.relayRoomReact(r, msg, self)
		} else if strings.ToLower(r.HostFP) != fp {
			return fmt.Errorf("群回应只能来自群主")
		}
	} else {
		// 1 对 1：回应人就是连接对端。
		actorFP = fp
		if actor == "" {
			actor = fromName
		}
	}
	rr := chat.Reaction{Emoji: msg.React, ActorFP: actorFP, Actor: actor, TS: time.Now().UnixMilli()}
	conv := msg.Room
	if conv == "" {
		conv = fp // 1 对 1 会话键 = 对端指纹
	}
	var list []chat.Reaction
	if msg.ReactOn {
		list = chat.AddReaction(conv, msg.ID, rr)
	} else {
		list = chat.RemoveReaction(conv, msg.ID, actorFP, msg.React)
	}
	s.emit(EventChatReact, ReactEventDTO{Conv: conv, MsgID: msg.ID, Reactions: list})
	return nil
}

/* ── 设备改名自动同步 + 离线邀请补发 ── */

// onPeersChanged 在设备表变化后由 updatePeers 调用：
//   - 好友名跟随设备自报名（用户手动改过备注的除外）；
//   - 主机给「建群 / 加人时离线」的成员补发 invite。
//
// 两件事都可能有磁盘写与网络 IO，放后台跑，不阻塞设备表刷新。
func (s *Service) onPeersChanged() {
	go s.syncChatContactNames()
	go s.retryPendingChatInvites()
}

// syncChatContactNames 让联系人备注跟随设备改名。
// 规则：用户手动改过（Renamed）的不覆盖；名字相同不写盘不推事件。
func (s *Service) syncChatContactNames() {
	changed := false
	for _, c := range chat.ListContacts() {
		peer, ok := s.peerByFingerprint(c.FP)
		if !ok || peer.DisplayName == "" || peer.DisplayName == c.Name {
			continue
		}
		if chat.SyncContactName(c.FP, peer.DisplayName) {
			changed = true
			slog.Info("好友备注已跟随设备改名", "fp", shortKey(c.FP), "name", peer.DisplayName)
		}
	}
	if changed {
		s.emitChatContacts()
	}
}

// retryPendingChatInvites 主机侧：把「建群 / 加人时离线」的成员
// 在它们上线后补发 invite（名册同步），成功即移出待邀请名单。
func (s *Service) retryPendingChatInvites() {
	self := s.selfFingerprint()
	for _, r := range chat.ListRooms() {
		if !r.IsHost(self) || len(r.Pending) == 0 {
			continue
		}
		inv := chat.Frame{Type: "invite", Room: r.ID, RName: r.Name, Members: r.Members, ID: chat.NewMessageID()}
		var still []chat.RoomMember
		for _, m := range r.Pending {
			peer, ok := s.peerByFingerprint(m.FP)
			if !ok || peer.ChatPort <= 0 {
				still = append(still, m) // 还没上线，继续等
				continue
			}
			ctx, cancel := context.WithTimeout(s.ensureCtx(), chat.AckTimeoutForControl())
			err := chat.SendControl(ctx, s.chatDialAddr(m.FP, peer.Addr), m.FP, s.deviceDisplayName(), inv)
			cancel()
			if err != nil {
				still = append(still, m)
				slog.Debug("待邀请补发失败", "room", shortKey(r.ID), "member", m.Name, "err", err)
				continue
			}
			slog.Info("待邀请补发成功", "room", shortKey(r.ID), "member", m.Name)
		}
		if len(still) != len(r.Pending) {
			chat.SetRoomPending(r.ID, still)
			s.emitChatRooms()
		}
	}
}

/* ── 新消息系统通知 ── */

// notifyChatIncoming 收到聊天消息后弹系统通知。
// 复用「收到文件」的开关与通知服务：用户关掉通知就彻底安静，
// 不给聊天单独再设一个开关（设置页多一个开关比少一个功能的代价大）。
func (s *Service) notifyChatIncoming(m chat.Message) {
	if s.runtime == nil {
		return
	}
	s.runtime.mu.Lock()
	enabled := s.runtime.settings.NotifyOnReceive
	notifier := s.runtime.notifier
	s.runtime.mu.Unlock()
	if !enabled || notifier == nil {
		return
	}
	lang := s.currentLang()
	who := m.PeerName
	if m.Actor != "" {
		who = m.Actor
	}
	body := messagePreview(m)
	if who != "" {
		body = who + ": " + body
	}
	err := notifier.SendNotificationWithActions(notifications.NotificationOptions{
		ID:    fmt.Sprintf("chat-%d", time.Now().UnixNano()),
		Title: msg(lang, "拽一下 · 新消息", "YankDrop · new message"),
		Body:  body,
	})
	if err != nil {
		slog.Debug("聊天通知发送失败", "err", err)
	}
}
