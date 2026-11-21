package webui

// 群聊在 ui 模式的落点（房间编排逻辑在 internal/chatroom，与 GUI 共用）。
//
// 本文件管三件事：
//   1. Service 实现 chatroom.Env——编排层需要的粘合点（生命周期 ctx、
//      聊天身份、设备表、事件推送、toast）；
//   2. 群聊的 HTTP 端点：房间列表 / 建群加人退群踢人转群主公告（action
//      风格）/ 房间历史 / 群消息发送 / 补拉；
//   3. 群消息落库后的宿主侧效应（未读角标、toast、TOFU 后刷新联系人）。
//
// 事件词表：chatroom 用 GUI 侧的 Wails 事件名（chat:rooms / chat:message /
// chat:progress / chat:react），Env.Emit 负责翻译成 SSE 的 chat-rooms /
// chat-msg / chat-progress / chat-react——页面订阅的其余事件名不变。

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"

	"github.com/yankdrop/client/internal/chat"
	"github.com/yankdrop/client/internal/chatroom"
	"github.com/yankdrop/client/internal/crash"
)

/* ── chatroom.Env 的实现 ── */

// Ctx 返回服务生命周期 ctx（Start 前是 Background，单测直连 handler 用）。
func (s *Service) Ctx() context.Context {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.ctx
}

// SelfFP 返回本机聊天身份（证书指纹，New 时确定）。
func (s *Service) SelfFP() string { return s.fp }

// SelfName 返回本机在聊天里的显示名。
func (s *Service) SelfName() string { return s.deviceName() }

// PeerChat 从设备表回填聊天需要的最小设备视图。
func (s *Service) PeerChat(fp string) (chatroom.Peer, bool) {
	p, ok := s.peerByFingerprint(fp)
	if !ok {
		return chatroom.Peer{}, false
	}
	return chatroom.Peer{Name: p.Name, Addr: p.Addr, ChatPort: p.ChatPort}, true
}

// Emit 把编排层事件翻译成 SSE 广播（事件名映射见包注释）。
func (s *Service) Emit(event string, payload any) {
	switch event {
	case chatroom.EventChatMessage:
		s.hub.broadcast("chat-msg", payload)
	case chatroom.EventChatRooms:
		s.hub.broadcast("chat-rooms", payload)
	case chatroom.EventChatProgress:
		s.hub.broadcast("chat-progress", payload)
	case chatroom.EventChatReact:
		s.hub.broadcast("chat-react", payload)
	case chatroom.EventChatTyping:
		s.hub.broadcast("chat-typing", payload)
	case chatroom.EventChatRead:
		s.hub.broadcast("chat-read", payload)
	default:
		s.hub.broadcast(event, payload)
	}
}

// Toast 弹一条页面内提醒（@提及 / 被踢 / 转群主）。ui 页面中文单语，取中文。
func (s *Service) Toast(zh, _ string) {
	s.hub.broadcast("toast", map[string]string{"text": zh})
}

// onGroupIngested 是编排层的落库后钩子：加房间未读、推未读快照与 toast；
// TOFU 新认识了说话人时刷新联系人列表（与 1 对 1 的 onChatIncoming 同语义）。
func (s *Service) onGroupIngested(m chat.Message, learnedContact bool) {
	key := fpKeyOf(m.Room)
	s.mu.Lock()
	if s.unread == nil {
		s.unread = make(map[string]int)
	}
	s.unread[key]++
	n := s.unread[key]
	s.mu.Unlock()
	s.hub.broadcast("chat-unread", map[string]any{"unread": s.unreadSnapshot()})

	name := ""
	if r, ok := chat.FindRoom(m.Room); ok {
		name = r.Name
	}
	who := m.Actor
	if who == "" {
		who = m.ActorFP
	}
	s.hub.broadcast("toast", map[string]string{
		"text": fmt.Sprintf("「%s」里 %s 发来一条消息（未读 %d）", name, who, n),
	})
	if learnedContact {
		s.emitChatContacts()
	}
}

/* ── 房间端点 ── */

// handleChatRooms 返回房间列表（未读角标已回填）。
func (s *Service) handleChatRooms(w http.ResponseWriter, r *http.Request) {
	rooms := s.rooms.RoomsDTO()
	s.mu.Lock()
	for i := range rooms {
		rooms[i].Unread = s.unread[fpKeyOf(rooms[i].ID)]
	}
	s.mu.Unlock()
	okJSON(w, map[string]any{"rooms": rooms})
}

// handleChatRoom 房间生命周期操作（action 风格，与 /api/chat/contact 同款）：
// create 建群 / invite 加人 / leave 退群解散 / kick 移出成员 /
// owner 转让群主 / notice 设置公告。create|invite 返回逐成员投递结论。
func (s *Service) handleChatRoom(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Action  string   `json:"action"`
		Room    string   `json:"room"`
		Name    string   `json:"name"`
		Members []string `json:"members"`
		FP      string   `json:"fp"`
		Text    string   `json:"text"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&in); err != nil {
		fail(w, http.StatusBadRequest, "请求格式无效")
		return
	}
	switch in.Action {
	case "create":
		res, err := s.rooms.CreateRoom(in.Name, in.Members)
		if err != nil {
			fail(w, http.StatusBadRequest, err.Error())
			return
		}
		okJSON(w, map[string]any{"ok": true, "room": res.Room, "errors": res.Errors})
	case "invite":
		res, err := s.rooms.InviteMembers(in.Room, in.Members)
		if err != nil {
			fail(w, http.StatusBadRequest, err.Error())
			return
		}
		okJSON(w, map[string]any{"ok": true, "room": res.Room, "errors": res.Errors})
	case "leave":
		removed, err := s.rooms.LeaveRoom(in.Room)
		if err != nil {
			fail(w, http.StatusBadRequest, err.Error())
			return
		}
		okJSON(w, map[string]any{"ok": true, "removed": removed})
	case "kick":
		dto, err := s.rooms.KickMember(in.Room, in.FP)
		if err != nil {
			fail(w, http.StatusBadRequest, err.Error())
			return
		}
		okJSON(w, map[string]any{"ok": true, "room": *dto})
	case "owner":
		dto, err := s.rooms.TransferOwner(in.Room, in.FP)
		if err != nil {
			fail(w, http.StatusBadRequest, err.Error())
			return
		}
		okJSON(w, map[string]any{"ok": true, "room": *dto})
	case "notice":
		dto, err := s.rooms.SetRoomNotice(in.Room, in.Text)
		if err != nil {
			fail(w, http.StatusBadRequest, err.Error())
			return
		}
		okJSON(w, map[string]any{"ok": true, "room": *dto})
	default:
		fail(w, http.StatusBadRequest, "未知操作："+in.Action)
	}
}

// handleChatRoomHistory 返回房间历史（时间正序）。表情回应在这里合入，
// 与 1 对 1 的 handleChatHistory 同口径（reactions.json 独立 side-file）。
func (s *Service) handleChatRoomHistory(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Room  string `json:"room"`
		Limit int    `json:"limit"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10)).Decode(&in); err != nil {
		fail(w, http.StatusBadRequest, "请求格式无效")
		return
	}
	room := strings.TrimSpace(in.Room)
	if room == "" {
		fail(w, http.StatusBadRequest, "缺少房间标识")
		return
	}
	th, err := s.rooms.RoomHistory(room, in.Limit)
	if err != nil {
		fail(w, http.StatusBadRequest, err.Error())
		return
	}
	reactions := chat.ReactionsOf(fpKeyOf(th.Room.ID))
	for i := range th.Messages {
		if rs, ok := reactions[th.Messages[i].ID]; ok {
			th.Messages[i].Reactions = rs
		}
	}
	okJSON(w, map[string]any{"room": th.Room, "messages": th.Messages})
}

// handleChatRoomSend 在群里发一条消息（text / image / file / voice）。
// multipart 字段与 1 对 1 的 handleChatSend 对齐：room 代替 conv。
//
// 附件落盘口径与 1 对 1 一致：先落临时文件 → 发送 → 编排层负责把附件
// 复制进房间存档（主机分支与成员分支都在 chatroom.SendRoom 里归档）；
// 大文件卡片相反：必须先把文件**搬进房间存档再发**——卡片只带元数据，
// fget 是发送之后才可能到来的，临时文件不能在 ack 后就删。
// 主机不在线时编排层返回 failed 消息（HTTP 仍 200），页面把气泡标红。
func (s *Service) handleChatRoomSend(w http.ResponseWriter, r *http.Request) {
	if err := r.ParseMultipartForm(8 << 20); err != nil {
		fail(w, http.StatusBadRequest, "请求不是有效的 multipart："+err.Error())
		return
	}
	room := strings.TrimSpace(r.FormValue("room"))
	kind := chat.Kind(strings.ToLower(strings.TrimSpace(r.FormValue("kind"))))
	text := r.FormValue("text")
	replyTo := strings.TrimSpace(r.FormValue("replyTo"))

	if room == "" {
		fail(w, http.StatusBadRequest, "缺少房间标识")
		return
	}
	if _, ok := chat.FindRoom(room); !ok {
		fail(w, http.StatusBadRequest, "群聊不存在")
		return
	}

	payloadPath := ""
	var tmpPath string
	if kind != chat.KindText {
		file, header, err := r.FormFile("file")
		if err != nil {
			fail(w, http.StatusBadRequest, "缺少附件或读取失败："+err.Error())
			return
		}
		name := sanitizeUploadName(header.Filename)
		if name == "" {
			_ = file.Close()
			fail(w, http.StatusBadRequest, "附件文件名无效")
			return
		}
		tmp, err := os.CreateTemp("", "yankdrop-chat-*-"+name)
		if err != nil {
			_ = file.Close()
			fail(w, http.StatusInternalServerError, "附件暂存失败："+err.Error())
			return
		}
		size, copyErr := io.Copy(tmp, file)
		closeErr := tmp.Close()
		_ = file.Close()
		if copyErr != nil || closeErr != nil {
			_ = os.Remove(tmp.Name())
			fail(w, http.StatusInternalServerError, "附件暂存失败："+errText(copyErr, closeErr))
			return
		}
		tmpPath = tmp.Name()
		payloadPath = tmpPath

		if kind == chat.KindVoice && size > chat.MaxAttachmentBytes {
			_ = os.Remove(payloadPath)
			fail(w, http.StatusBadRequest, "语音超过大小上限")
			return
		}
		if (kind == chat.KindImage || chat.KindFile == kind) && size > chat.MaxAttachmentBytes {
			// 超限自动转大文件卡片：文件本体先搬进房间存档（持久），
			// 消息只发引用，对方点「下载」时按需拉取。
			copied := chat.CopyAttachmentForSend(fpKeyOf(room), payloadPath, name)
			if copied == "" {
				_ = os.Remove(payloadPath)
				fail(w, http.StatusInternalServerError, "附件归档失败")
				return
			}
			_ = os.Remove(payloadPath)
			kind = chat.KindBigFile
			payloadPath = copied
		}
	}

	m, err := s.rooms.SendRoom(room, string(kind), text, payloadPath, replyTo)
	// 临时文件完成了使命（编排层已把附件归档；失败不保留）。
	if tmpPath != "" && payloadPath == tmpPath {
		_ = os.Remove(tmpPath)
	}
	if err != nil {
		fail(w, http.StatusBadRequest, err.Error())
		return
	}
	okJSON(w, map[string]any{"ok": true, "message": *m})
}

// handleChatRoomPull 成员向主机补拉缺失消息（房间页 gap 提示条按钮）。
func (s *Service) handleChatRoomPull(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Room string `json:"room"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10)).Decode(&in); err != nil {
		fail(w, http.StatusBadRequest, "请求格式无效")
		return
	}
	if strings.TrimSpace(in.Room) == "" {
		fail(w, http.StatusBadRequest, "缺少房间标识")
		return
	}
	n, err := s.rooms.PullRoom(in.Room)
	if err != nil {
		fail(w, http.StatusBadRequest, err.Error())
		return
	}
	okJSON(w, map[string]any{"ok": true, "count": n})
}

// retryPendingInvites 在设备表变化后补发「建群/加人时离线」的邀请。
// 主机才有效（编排层自行判断），失败静默。
func (s *Service) retryPendingInvites() {
	crash.Guard("webui-chat-invites", s.rooms.RetryPendingInvites)
}
