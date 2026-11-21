package desktop

// 聊天（一期 · 仅局域网 · 1 对 1）在 GUI 服务层的落点。
//
// 职责边界：
//   - internal/chat 只管「上线」（协议、拨号、监听、ack）与「落盘」（会话 JSONL、附件）；
//   - 这里负责把它们接到 Wails 生命周期与前端：启动监听、mDNS 带出聊天端口、
//     收到消息落库 + 推事件、联系人（好友）的增删改查。
//
// 身份模型与文件直传完全一致：好友 = 对端证书指纹 + 本机备注名，
// 永不上报服务器。首次收到消息自动加为联系人（TOFU），
// 用户可以在聊天页重命名或删除。

import (
	"encoding/base64"
	"fmt"
	"io"
	"log/slog"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/yankdrop/client/internal/chat"
)

// AttachmentDataDTO 是附件的内容快照（base64）。
type AttachmentDataDTO struct {
	Mime string `json:"mime"`
	B64  string `json:"b64"`
}

/* ── Service 上的聊天状态（字段挂在 service.go 的 struct 里）── */

const (
	// EventChatMessage 在每条消息定稿（收到 / 发出成功 / 发出失败）时推送，
	// 载荷是 chat.Message。前端据此刷新会话与未读角标。
	EventChatMessage = "chat:message"
	// EventChatContacts 在联系人变化（自动加好友 / 重命名 / 删除）时推送，
	// 载荷是 []ChatContactDTO 快照。前端直接整表替换。
	EventChatContacts = "chat:contacts"
	// EventChatProgress 是附件发送进度（chat 包分块拷贝时回报），
	// 载荷是 ProgressDTO。前端按消息 ID 找到气泡画进度条。
	EventChatProgress = "chat:progress"
	// EventChatReact 是一条消息的回应列表变化，载荷是 ReactEventDTO。
	// 前端按 (conv, msgID) 更新气泡下的回应条。
	EventChatReact = "chat:react"
	// EventChatTyping 是「对方正在输入」提示（仅 1 对 1），载荷是
	// ChatTypingDTO。前端展示几秒后自行消失，协议层完全无状态。
	EventChatTyping = "chat:typing"
	// EventChatRead 是已读回执变化（仅 1 对 1），载荷是 ChatReadDTO：
	// 对端确认读走了一批我发出的消息。
	EventChatRead = "chat:read"
	// EventChatUnread 是托盘侧未读汇总变化，载荷是 ChatUnreadDTO。
	// 前端自己的角标（chatUnread Map）仍是应用内唯一事实；这份快照
	// 服务的是「人不在窗口前」的场景——托盘图标与托盘菜单需要它。
	EventChatUnread = "chat:unread"
	// EventChatOpen 由托盘菜单「跳到未读会话」触发，载荷是会话键
	// （对端指纹或房间 ID）。前端据此切到聊天页并打开那个会话。
	EventChatOpen = "chat:open"
)

// ChatContactDTO 是联系人列表的一行，已与当前在线设备合并：
// Online / Addr / ChatPort 由 peers 快照按指纹回填，列表不必再拉一次设备。
type ChatContactDTO struct {
	FP        string `json:"fp"`
	Name      string `json:"name"`
	AddedAt   int64  `json:"addedAt"`
	LastMsgAt int64  `json:"lastMsgAt,omitempty"`
	Online    bool   `json:"online"`
	// Addr / ChatPort 只有在线时有值；ChatPort=0 表示对方客户端不支持聊天。
	Addr       string `json:"addr,omitempty"`
	ChatPort   int    `json:"chatPort,omitempty"`
	Compatible bool   `json:"compatible"`
	// Pinned 是本机是否置顶了这位好友。
	Pinned bool `json:"pinned"`
}

// startChatServer 启动聊天监听（进程生命周期，随应用退出而结束）。
// 端口临时分配（:0），实际端口通过 mDNS TXT 的 chat= 字段广播。
// 失败只记日志与提示：聊天挂了不影响传输主功能。
func (s *Service) startChatServer() {
	s.mu.Lock()
	if s.chatSrv != nil {
		s.mu.Unlock()
		return
	}
	s.mu.Unlock()

	// 群聊帧（gmsg/invite/gpull/…）在 onChatFrame 里分发；
	// reply 是 gpull 重放用的回帧通道，seq 是主机编序的结果（随 ack 回给发送方）。
	onMsg := func(fp, fromName string, msg chat.Frame, payload []byte, reply chat.Reply) (int64, error) {
		return s.onChatFrame(fp, fromName, msg, payload, reply)
	}
	srv, err := chat.Listen(":0", onMsg)
	if err != nil {
		slog.Error("聊天服务启动失败", "err", err)
		s.emit(EventToast, msg(s.currentLang(), "聊天服务启动失败：", "Couldn't start the chat service: ")+err.Error())
		return
	}

	s.mu.Lock()
	s.chatSrv = srv
	s.chatPort = srv.Port()
	s.mu.Unlock()
	slog.Info("聊天服务就绪", "port", s.chatPort)
}

// stopChatServer 在应用退出时关闭监听（lifecycle-watcher 里调用）。
func (s *Service) stopChatServer() {
	s.mu.Lock()
	srv := s.chatSrv
	s.chatSrv = nil
	s.chatPort = 0
	s.mu.Unlock()
	if srv != nil {
		_ = srv.Close()
	}
}

// ChatReady 报告聊天能力是否可用（服务已监听）。前端用它决定页面提示。
func (s *Service) ChatReady() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.chatSrv != nil && s.chatPort > 0
}

/* ── 联系人 ── */

// ChatContacts 返回好友列表（已合并在线状态）。
func (s *Service) ChatContacts() []ChatContactDTO {
	list := chat.ListContacts()
	out := make([]ChatContactDTO, 0, len(list))
	for _, c := range list {
		dto := ChatContactDTO{
			FP:        c.FP,
			Name:      c.Name,
			AddedAt:   c.AddedAt,
			LastMsgAt: c.LastMsgAt,
			Online:    false,
			Pinned:    c.Pinned,
		}
		if peer, ok := s.peerByFingerprint(c.FP); ok {
			dto.Online = true
			dto.Addr = peer.Addr
			dto.ChatPort = peer.ChatPort
			dto.Compatible = peer.Compatible
		}
		out = append(out, dto)
	}
	return out
}

// ChatAddContact 把一台**已发现**的设备加为好友。
// 指纹必填：没有指纹的「好友」既无法验证也无法回信，等于一个错误。
// name 为空时用设备当前显示名。
func (s *Service) ChatAddContact(fp, name string) (*ChatContactDTO, error) {
	fp = strings.ToLower(strings.TrimSpace(fp))
	if fp == "" {
		return nil, errCodeDetail(ErrCodeChatInvalid, "缺少设备指纹，无法添加好友")
	}
	display := strings.TrimSpace(name)
	if display == "" {
		if peer, ok := s.peerByFingerprint(fp); ok {
			display = peer.DisplayName
		}
	}
	c := chat.UpsertContact(fp, display, false)
	if c.FP == "" {
		return nil, errCodeDetail(ErrCodeChatInvalid, "设备指纹无效")
	}
	s.emitChatContacts()
	dto := ChatContactDTO{FP: c.FP, Name: c.Name, AddedAt: c.AddedAt, LastMsgAt: c.LastMsgAt}
	if peer, ok := s.peerByFingerprint(c.FP); ok {
		dto.Online = true
		dto.Addr = peer.Addr
		dto.ChatPort = peer.ChatPort
		dto.Compatible = peer.Compatible
	}
	return &dto, nil
}

// ChatRemoveContact 删除好友。会话历史保留。
func (s *Service) ChatRemoveContact(fp string) (bool, error) {
	fp = strings.ToLower(strings.TrimSpace(fp))
	if fp == "" {
		return false, errCodeDetail(ErrCodeChatInvalid, "缺少设备指纹")
	}
	removed := chat.RemoveContact(fp)
	if removed {
		s.emitChatContacts()
	}
	return removed, nil
}

// ChatRenameContact 给好友改备注名。手动改过的名字不会被设备改名同步覆盖。
func (s *Service) ChatRenameContact(fp, name string) (*ChatContactDTO, error) {
	fp = strings.ToLower(strings.TrimSpace(fp))
	name = strings.TrimSpace(name)
	if fp == "" || name == "" {
		return nil, errCodeDetail(ErrCodeChatInvalid, "指纹与备注名都不能为空")
	}
	c := chat.UpsertContact(fp, name, false)
	if c.FP == "" {
		return nil, errCodeDetail(ErrCodeChatInvalid, "设备指纹无效")
	}
	chat.MarkContactRenamed(fp)
	s.emitChatContacts()
	return &ChatContactDTO{FP: c.FP, Name: c.Name, AddedAt: c.AddedAt, LastMsgAt: c.LastMsgAt}, nil
}

// emitChatContacts 推送联系人快照（列表变化时）。
func (s *Service) emitChatContacts() {
	s.emit(EventChatContacts, s.ChatContacts())
}

/* ── 会话 ── */

// ChatHistory 返回与某好友的会话记录（最多 limit 条，时间正序）。
func (s *Service) ChatHistory(fp string, limit int) ([]chat.Message, error) {
	fp = strings.ToLower(strings.TrimSpace(fp))
	if fp == "" {
		return nil, errCodeDetail(ErrCodeChatInvalid, "缺少设备指纹")
	}
	if limit <= 0 || limit > chat.MaxHistoryLimit {
		limit = chat.MaxHistoryLimit
	}
	return mergeReadMarks(fpKey(fp), chat.Thread(fp, limit)), nil
}

// mergeReadMarks 把 reads.json 里的已读时刻合进 out 消息（ReadAt 字段）。
// 已读回执只在 1 对 1 生效，群消息不合成。
func mergeReadMarks(convKey string, all []chat.Message) []chat.Message {
	marks := chat.ReadMarksOf(convKey)
	if len(marks) == 0 {
		return all
	}
	for i := range all {
		if all[i].Dir == "out" && all[i].State != "recalled" {
			if ts, ok := marks[all[i].ID]; ok && ts > all[i].ReadAt {
				all[i].ReadAt = ts
			}
		}
	}
	return all
}

// ChatOpenFile 用系统默认程序打开一个聊天附件（图片查看器等）。
func (s *Service) ChatOpenFile(path string) error {
	if !strings.HasPrefix(path, chatAttachmentPrefix()) {
		return errCodeDetail(ErrCodeChatInvalid, "只允许打开聊天附件目录下的文件")
	}
	openInFileManager(path)
	return nil
}

// ChatCopyAttachmentToDrive publishes one local chat attachment into the active drive root.
func (s *Service) ChatCopyAttachmentToDrive(path string) (string, error) {
	chatDir, err := chat.DataDir()
	if err != nil {
		return "", errCodeDetail(ErrCodeChatInvalid, "无法定位聊天附件目录")
	}
	filesRoot := filepath.Join(chatDir, "files")
	cleanPath, err := filepath.Abs(filepath.Clean(path))
	if err != nil {
		return "", errCodeDetail(ErrCodeChatInvalid, "附件路径无效")
	}
	cleanFilesRoot, err := filepath.Abs(filesRoot)
	if err != nil {
		return "", errCodeDetail(ErrCodeChatInvalid, "无法定位聊天附件目录")
	}
	rel, err := filepath.Rel(cleanFilesRoot, cleanPath)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) {
		return "", errCodeDetail(ErrCodeChatInvalid, "只允许复制聊天附件目录下的文件")
	}
	current := cleanFilesRoot
	for _, part := range strings.Split(rel, string(os.PathSeparator)) {
		current = filepath.Join(current, part)
		component, statErr := os.Lstat(current)
		if statErr != nil || component.Mode()&os.ModeSymlink != 0 {
			return "", errCodeDetail(ErrCodeChatInvalid, "附件路径包含无效目录或符号链接")
		}
	}

	info, err := os.Lstat(cleanPath)
	if err != nil || !info.Mode().IsRegular() {
		return "", errCodeDetail(ErrCodeChatInvalid, "附件不存在或不是普通文件")
	}

	s.mu.Lock()
	if s.drive == nil {
		s.mu.Unlock()
		return "", errCodeDetail(ErrCodeDriveOff, "请先开启网盘共享")
	}
	root := s.settings.DriveDir
	s.mu.Unlock()

	rootInfo, err := os.Stat(root)
	if err != nil || !rootInfo.IsDir() {
		return "", errCodeDetail(ErrCodeDriveNoDir, "网盘共享目录不可用")
	}
	name := filepath.Base(cleanPath)
	for i := 0; i < 1000; i++ {
		candidate := name
		if i > 0 {
			ext := filepath.Ext(name)
			candidate = fmt.Sprintf("%s (%d)%s", strings.TrimSuffix(name, ext), i, ext)
		}
		target := filepath.Join(root, candidate)
		dst, openErr := os.OpenFile(target, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
		if os.IsExist(openErr) {
			continue
		}
		if openErr != nil {
			return "", fmt.Errorf("无法创建网盘文件：%w", openErr)
		}
		src, srcErr := os.Open(cleanPath)
		if srcErr != nil {
			_ = dst.Close()
			_ = os.Remove(target)
			return "", errCodeDetail(ErrCodeChatInvalid, "无法读取聊天附件")
		}
		_, copyErr := io.Copy(dst, src)
		closeSrcErr := src.Close()
		closeDstErr := dst.Close()
		if copyErr == nil {
			copyErr = closeSrcErr
		}
		if copyErr == nil {
			copyErr = closeDstErr
		}
		if copyErr != nil {
			_ = os.Remove(target)
			return "", fmt.Errorf("复制到网盘失败：%w", copyErr)
		}
		return target, nil
	}
	return "", errCodeDetail(ErrCodeChatInvalid, "同名文件过多，无法安全命名")
}

// ChatReadAttachment 把一个聊天附件读成 base64（图片消息的缩略图渲染用）。
//
// 为什么不直接 <img src="file://…">：WebView2 里页面跑在 http://wails.localhost
// 这个源上，file:// 的子资源会被拦，图片永远裂开。数据 URL 一次读全。
// 上下限与发送对齐：超过 20 MB 的附件不做缩略图（界面点「打开」看原件）。
func (s *Service) ChatReadAttachment(path string) (*AttachmentDataDTO, error) {
	if !strings.HasPrefix(path, chatAttachmentPrefix()) {
		return nil, errCodeDetail(ErrCodeChatInvalid, "只允许读取聊天附件目录下的文件")
	}
	info, err := os.Stat(path)
	if err != nil {
		return nil, errCodeDetail(ErrCodeChatInvalid, "附件不存在")
	}
	if info.Size() > chat.MaxAttachmentBytes {
		return nil, errCodeDetail(ErrCodeChatInvalid, "附件过大，不做预览")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, errCodeDetail(ErrCodeChatInvalid, "读取附件失败："+err.Error())
	}
	return &AttachmentDataDTO{
		Mime: mimeFromName(filepath.Base(path)),
		B64:  base64.StdEncoding.EncodeToString(data),
	}, nil
}

// ChatSend 发一条消息（文本 / 图片 / 文件），replyTo 非空时为引用回复。
//
// 同步语义：等待对端 ack 才返回定稿消息（ok / failed + 原因）。
// 同一时刻只放行一条（sendMu 串行化）：并发发送会让「发出顺序」
// 与「对端到达顺序」错位，聊天里乱序比慢半秒刺眼得多。
func (s *Service) ChatSend(fp, addr, kind, text, filePath, replyTo string) (*chat.Message, error) {
	fp = strings.ToLower(strings.TrimSpace(fp))
	kind = strings.ToLower(strings.TrimSpace(kind))
	if fp == "" {
		return nil, errCodeDetail(ErrCodeChatInvalid, "缺少设备指纹")
	}

	// 地址优先用调用方给的；没给（前端只传了指纹）就从在线设备表回查。
	// 无论来源，只要设备表广播了聊天端口就改拨聊天端口（见 chatDialAddr）。
	if strings.TrimSpace(addr) == "" {
		if peer, ok := s.peerByFingerprint(fp); ok {
			addr = peer.Addr
		}
	}
	addr = s.chatDialAddr(fp, addr)
	peerName := fp
	if peer, ok := s.peerByFingerprint(fp); ok {
		peerName = peer.DisplayName
	} else if c, ok := chat.FindContact(fp); ok {
		peerName = c.Name
	}

	out := chat.Outgoing{
		ID:   chat.NewMessageID(),
		Kind: chat.Kind(kind),
		Text: text,
		Name: "",
	}
	out.ReplyTo, out.ReplyPreview, out.ReplyActor = s.replyMeta(fpKey(fp), replyTo)
	if out.Kind != chat.KindText {
		out.Name = displayNameFromPath(filePath)
		out.Mime = mimeFromName(out.Name)
		out.PayloadPath = filePath
		// 语音不升级大文件卡片：录音前端就限在 10 分钟内，远小于附件上限；
		// 超限直接报错（录音拖太久是使用问题，不该静默变成一张卡片）。
		if out.Kind == chat.KindVoice {
			if info, statErr := os.Stat(filePath); statErr != nil {
				return nil, errCodeDetail(ErrCodeChatInvalid, "录音文件不存在")
			} else if info.Size() > chat.MaxAttachmentBytes {
				return nil, errCodeDetail(ErrCodeChatInvalid, "语音超过大小上限")
			}
		}
		// 大文件自动转卡片：超过 20 MB 的文件不再随消息传字节，
		// 只发一张引用卡片，接收方点「下载」时按需拉取（见 chat_bigfile.go）。
		// 图片同理——超限的照片以卡片形式投递，避免发送必然失败。
		if out.Kind == chat.KindImage || out.Kind == chat.KindFile {
			if info, statErr := os.Stat(filePath); statErr == nil && info.Size() > chat.MaxAttachmentBytes {
				out.Kind = chat.KindBigFile
			}
		}
	}
	// 附件发送进度：直接推前端事件，气泡里画进度条。
	if out.Kind != chat.KindText {
		out.Progress = func(sent, total int64) {
			s.emit(EventChatProgress, ChatProgressDTO{ID: out.ID, Conv: fp, Sent: sent, Total: total})
		}
	}

	// 立刻把「待发」消息推给前端（State 空 = 发送中），界面不用等网络。
	pending := chat.Message{
		ID: out.ID, Dir: "out", Kind: out.Kind, Name: out.Name, Mime: out.Mime,
		Text: out.Text, Path: out.PayloadPath, PeerFP: fp, PeerName: peerName,
		TS: time.Now().UnixMilli(),
	}
	pending.ReplyTo, pending.ReplyPreview, pending.ReplyActor = out.ReplyTo, out.ReplyPreview, out.ReplyActor
	s.emit(EventChatMessage, pending)

	// 注意：本机监听挂了**不影响发送**——那是收消息的事，别把两件事捆死。
	chatSendMu.Lock()
	m, err := chat.Send(s.ensureCtx(), addr, fp, s.deviceDisplayName(), peerName, out)
	chatSendMu.Unlock()
	if err != nil {
		// chat.Send 把协议层失败折进 failed 消息；到这里还报错属于调用错误。
		return nil, errCodeDetail(ErrCodeChatInvalid, err.Error())
	}
	m.PeerFP = fp
	m.ReplyTo, m.ReplyPreview, m.ReplyActor = out.ReplyTo, out.ReplyPreview, out.ReplyActor
	if m.State == "ok" {
		// 附件复制进聊天存档：历史里的路径必须指向**本机也读得到**的地方。
		// 不复制的话，1 对 1 的图片消息在发送方这边仍指向临时文件——
		// ChatReadAttachment 只放行聊天附件目录下的文件，临时文件读不出来，
		// 气泡就是一张裂图；「打开 / 定位」也会被同一道闸挡住。
		// 群聊那边本来就这么做（见 ChatSendRoom），这里补齐 1 对 1。
		if out.Kind != chat.KindText && out.Kind != chat.KindBigFile {
			m.Path = chat.CopyAttachmentForSend(fpKey(fp), out.PayloadPath, out.Name)
		}
		chat.UpsertContact(fp, "", true)
		_ = chat.AppendMessage(m)
		s.emitChatContacts()
	} else {
		// 失败也落库：历史里能看到那条红色「未送达」，而不是凭空消失。
		// 同时写日志：图片/截图发不出去的原因（对端不在线、附件读不到、
		// 文件名非法）只有这里能看到，光看历史那条红字是猜不出来的。
		slog.Warn("聊天消息发送失败", "peer", shortKey(fp), "kind", out.Kind, "name", out.Name, "err", m.Err)
		_ = chat.AppendMessage(m)
	}
	s.emit(EventChatMessage, m)
	return &m, nil
}

// replyMeta 从本机会话历史里取出被引用消息的展示元数据。
// convKey 是归一后的会话键（指纹或房间 ID）。
// 历史里找不到（比如引用的是很老的消息）就只透传 ID，前端显示退化引用条。
func (s *Service) replyMeta(convKey, replyTo string) (to, preview, actor string) {
	if strings.TrimSpace(replyTo) == "" {
		return "", "", ""
	}
	for _, m := range chat.ThreadConv(convKey, 0) {
		if m.ID == replyTo {
			self := s.selfFingerprint()
			if m.Dir == "out" || fpKey(m.ActorFP) == self {
				actor = s.deviceDisplayName()
			} else if m.Actor != "" {
				actor = m.Actor
			} else {
				actor = m.PeerName
			}
			return m.ID, messagePreview(m), actor
		}
	}
	return replyTo, "", ""
}

// messagePreview 是引用条 / 通知里的一句话摘要。
func messagePreview(m chat.Message) string {
	if m.State == "recalled" {
		return "消息已撤回"
	}
	if m.Kind == chat.KindText {
		r := []rune(strings.TrimSpace(m.Text))
		if len(r) > 120 {
			return string(r[:120]) + "…"
		}
		return string(r)
	}
	label := "文件"
	if m.Kind == chat.KindImage {
		label = "图片"
	}
	if m.Kind == chat.KindBigFile {
		label = "大文件"
	}
	if m.Kind == chat.KindVoice {
		label = "语音"
	}
	return "[" + label + "] " + m.Name
}

/* ── 收消息 ── */

// onChatFrame 是 chat.Server 的回调：收到一条完整帧，按帧型分发。
// 返回的 seq 只对「主机收到成员 gmsg」有意义（随 ack 回给发送方对齐时间线）；
// 返回 error 会作为 ack 的 Err 回给发送方。
func (s *Service) onChatFrame(fp, fromName string, msg chat.Frame, payload []byte, reply chat.Reply) (int64, error) {
	fp = strings.ToLower(fp)
	switch msg.Type {
	case "msg":
		return 0, s.onChatIncoming(fp, fromName, msg, payload)
	case "gmsg":
		return s.onGroupMessage(fp, fromName, msg, payload)
	case "invite":
		return 0, s.onGroupInvite(fp, msg)
	case "gpull":
		return 0, s.onGroupPull(fp, msg, reply)
	case "gleave":
		return 0, s.onGroupLeave(fp, msg)
	case "gbye":
		return 0, s.onGroupBye(fp, msg)
	case "react":
		return 0, s.onChatReact(fp, fromName, msg)
	case "recall":
		return 0, s.onChatRecall(fp, msg)
	case "edit":
		return 0, s.onChatEdit(fp, msg)
	case "typing":
		if msg.Room != "" {
			return 0, s.rooms.HandleTyping(fp, fromName, msg)
		}
		return 0, s.onChatTyping(fp)
	case "read":
		return 0, s.onChatRead(fp, msg)
	case "gkick":
		return 0, s.onGroupKick(fp, msg)
	case "gowner":
		return 0, s.onGroupOwner(fp, msg)
	case "fget":
		return 0, s.onChatFileGet(fp, msg, reply)
	default:
		return 0, fmt.Errorf("不支持的帧型 %q", msg.Type)
	}
}

// onChatIncoming 处理 1 对 1 消息（一期逻辑保持不变，三期加引用与通知，
// 四期加大文件卡片：卡片不落附件，文件本体等对方点「下载」再拉）。
func (s *Service) onChatIncoming(fp, fromName string, msg chat.Frame, payload []byte) error {
	fp = strings.ToLower(fp)
	kind := chat.Kind(msg.Kind)
	if kind != chat.KindText && kind != chat.KindImage && chat.KindFile != kind && kind != chat.KindBigFile && kind != chat.KindVoice {
		return fmt.Errorf("不支持的消息类型 %q", msg.Kind)
	}

	m := chat.Message{
		ID: msg.ID, Dir: "in", Kind: kind,
		Name: msg.Name, Mime: msg.Mime, Text: msg.Text,
		PeerFP: fp, PeerName: fromName,
		TS: time.Now().UnixMilli(), State: "ok",
	}
	m.ReplyTo, m.ReplyPreview, m.ReplyActor = msg.ReplyTo, msg.ReplyPreview, msg.ReplyActor
	// 引用元数据以接收方自己的历史为准：对方眼里的「作者名」未必与
	// 本机备注一致，本机有原文就换成本机视角（找不到就沿用对方的）。
	if m.ReplyTo != "" {
		if _, preview, actor := s.replyMeta(fpKey(fp), m.ReplyTo); preview != "" {
			m.ReplyPreview, m.ReplyActor = preview, actor
		}
	}

	if kind != chat.KindText {
		if msg.Name == "" {
			return fmt.Errorf("附件缺少文件名")
		}
		if kind == chat.KindBigFile {
			// 大文件卡片：只登记元数据，文件本体不落盘（按需拉取）。
			if msg.RefSize < 0 || msg.RefSize > chat.MaxBigFileBytes {
				return fmt.Errorf("文件大小异常")
			}
			m.Size = msg.RefSize
		} else {
			path, err := chat.SaveAttachment(fp, msg.Name, func(w *os.File) error {
				_, werr := w.Write(payload)
				return werr
			})
			if err != nil {
				return fmt.Errorf("保存附件失败：%w", err)
			}
			m.Path = path
			m.Size = int64(len(payload))
		}
	}

	// 落库 + 自动加好友（TOFU）：首次收到消息就把对方记进联系人，
	// 名字用对方自报的显示名，用户之后可以改。
	chat.AppendMessage(m)
	chat.UpsertContact(fp, fromName, true)
	s.emitChatContacts()
	s.emit(EventChatMessage, m)
	s.trackChatUnread(m)
	s.notifyChatIncoming(m)
	slog.Info("收到聊天消息", "from", shortKey(fp), "kind", kind, "size", m.Size)
	return nil
}

// ingestGroupMessage 把一条群消息（收到的或主机扇出的）落库并推事件。
// kind / payload 的处理与 1 对 1 相同，附件落在房间目录下；
// bigfile 卡片不落附件，refSize 是卡片声明的文件大小。
func (s *Service) ingestGroupMessage(m chat.Message, kind chat.Kind, name, mime, text string, payload []byte, refSize int64) error {
	if kind != chat.KindText && kind != chat.KindImage && kind != chat.KindFile && kind != chat.KindBigFile && kind != chat.KindVoice {
		return fmt.Errorf("不支持的消息类型 %q", kind)
	}
	m.Kind, m.Name, m.Mime, m.Text = kind, name, mime, text
	if kind != chat.KindText {
		if name == "" {
			return fmt.Errorf("附件缺少文件名")
		}
		if kind == chat.KindBigFile {
			// 大文件卡片：登记大小即可，文件本体从卡片作者处按需拉取。
			if refSize < 0 || refSize > chat.MaxBigFileBytes {
				return fmt.Errorf("文件大小异常")
			}
			m.Size = refSize
		} else {
			path, err := chat.SaveAttachment(m.Room, name, func(w *os.File) error {
				_, werr := w.Write(payload)
				return werr
			})
			if err != nil {
				return fmt.Errorf("保存附件失败：%w", err)
			}
			m.Path = path
			m.Size = int64(len(payload))
		}
	}
	m.State = "ok"
	chat.AppendMessage(m)
	if _, ok := chat.FindRoom(m.Room); ok {
		chat.UpsertRoom(chat.Room{ID: m.Room}, false, true)
	}
	if m.ActorFP != "" {
		// TOFU：没见过说话的人就把 TA 记进联系人（主机替成员转发的也认脸）。
		chat.UpsertContact(m.ActorFP, m.Actor, false)
	}
	s.emit(EventChatMessage, m)
	s.trackChatUnread(m)
	return nil
}

// peerByFingerprint 在当前在线设备表里按指纹找设备（peers 的锁由调用点管理）。
func (s *Service) peerByFingerprint(fp string) (PeerDTO, bool) {
	key := strings.ToLower(fp)
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, p := range s.peers {
		if strings.EqualFold(p.Fingerprint, key) {
			return p, true
		}
	}
	return PeerDTO{}, false
}

// chatDialAddr 返回聊天拨号地址。
//
// 设备表里的 Addr 是**文件传输**端口；聊天有自己的独立 QUIC 监听
// （mDNS TXT chat= 广播），ALPN 也不同（yankdrop-chat/1）——拨传输端口
// 的结果是 TLS ALPN 协商失败，跨设备聊天必然连不上。
// 所以凡是对端在设备表里且广播了聊天端口，一律改拨 Host:ChatPort；
// 设备表没有（测试回环显式传了聊天地址）时保持调用方给的地址。
func (s *Service) chatDialAddr(fp, fallback string) string {
	if peer, ok := s.peerByFingerprint(fp); ok && peer.ChatPort > 0 {
		if host, _, err := net.SplitHostPort(peer.Addr); err == nil {
			return net.JoinHostPort(host, strconv.Itoa(peer.ChatPort))
		}
	}
	return fallback
}

// deviceDisplayName 是「我」在聊天里的名字（对方 hello 里看到的）。
func (s *Service) deviceDisplayName() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	name := s.settings.DeviceName
	if name == "" {
		name = "YankDrop"
	}
	return name
}

// chatAttachmentPrefix 返回聊天附件目录（含分隔符），ChatOpenFile 的白名单。
func chatAttachmentPrefix() string {
	dir, err := chat.DataDir()
	if err != nil {
		return "\x00" // 拿不到目录时让白名单永远不匹配
	}
	return dir + string(os.PathSeparator)
}

// chatSendMu 串行化发送（见 ChatSend）。包级变量即可：Service 是单例。
var chatSendMu sync.Mutex

// displayNameFromPath 取路径的文件名部分（附件展示名）。
func displayNameFromPath(path string) string {
	return filepath.Base(strings.ReplaceAll(path, "\\", "/"))
}

// mimeFromName 按扩展名猜 MIME；猜不出按二进制流处理，浏览器照样能下载。
func mimeFromName(name string) string {
	switch strings.ToLower(filepath.Ext(name)) {
	case ".png":
		return "image/png"
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".webp":
		return "image/webp"
	case ".gif":
		return "image/gif"
	case ".pdf":
		return "application/pdf"
	case ".txt", ".md":
		return "text/plain"
	case ".webm":
		return "audio/webm"
	case ".m4a", ".mp4a":
		return "audio/mp4"
	case ".ogg", ".oga", ".opus":
		return "audio/ogg"
	case ".mp3":
		return "audio/mpeg"
	case ".wav":
		return "audio/wav"
	default:
		return "application/octet-stream"
	}
}
