package chat

// 本地存储：联系人（contacts.json）与会话历史（JSONL，按对端指纹一文件）。
//
// 与 history.jsonl 同一套思路：追加写、崩溃最多丢最后一行、坏行跳过。
// 全部落在本机用户配置目录，永不上报：
//   Windows: %AppData%/yankdrop/chat/…
//   macOS:   ~/Library/Application Support/yankdrop/chat/…
//   Linux:   $XDG_CONFIG_HOME/yankdrop/chat/…
//
// 附件落盘到 chat/files/<指纹前 12 位>/ 下，保留原始文件名（重名自动加序号）：
// 图片消息直接以缩略图回放这个文件，文件消息双击打开也指向它。

import (
	"bufio"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/yankdrop/client/internal/config"
)

var (
	errTextEmpty   = errors.New("消息内容为空")
	errTextTooLong = errors.New("消息太长（上限 16 KiB）")
	errNoPayload   = errors.New("缺少附件内容")
	errBadKind     = errors.New("不支持的消息类型")
)

// maxThreadLines 是单个会话的保留上限。
// 一行消息元数据约 200 字节，5000 条 ≈ 1 MB；聊天不是审计，够翻旧账就行。
const maxThreadLines = 5000

// threadMu 保护同一进程内对同一会话文件的并发追加。
// 键是对端指纹（已小写）；接收循环与发送路径可能同时写同一个会话。
var (
	threadMu sync.Mutex
	threads  = map[string]*sync.Mutex{}
)

func threadLock(fp string) *sync.Mutex {
	threadMu.Lock()
	defer threadMu.Unlock()
	if m, ok := threads[fp]; ok {
		return m
	}
	m := &sync.Mutex{}
	threads[fp] = m
	return m
}

// chatDir 返回聊天数据根目录（…/yankdrop/chat）。
func chatDir() (string, error) {
	base, err := config.Dir()
	if err != nil {
		return "", err
	}
	return filepath.Join(base, "chat"), nil
}

// fpKey 把指纹归一成文件名安全的小写串。
var fpSafe = regexp.MustCompile(`[^0-9a-f]`)

func fpKey(fp string) string {
	return fpSafe.ReplaceAllString(strings.ToLower(fp), "")
}

// NormalizeKey 是 fpKey 的导出别名：桌面层定位会话键时用同一套归一规则，
// 避免在包外复制正则。
func NormalizeKey(s string) string { return fpKey(s) }

func threadPath(fp string) (string, error) {
	dir, err := chatDir()
	if err != nil {
		return "", err
	}
	key := fpKey(fp)
	if key == "" {
		return "", errors.New("对端指纹为空，无法定位会话")
	}
	return filepath.Join(dir, "history-"+key+".jsonl"), nil
}

// newMessageID 生成消息 id（16 位随机 hex）。rand 不可用时退回时间戳，
// 只影响唯一性，不影响功能。
func newMessageID() string {
	b := make([]byte, 8)
	if _, err := rand.Read(b); err == nil {
		return hex.EncodeToString(b)
	}
	return fmt.Sprintf("t%d", time.Now().UnixNano())
}

// NewMessageID 生成一条新消息的幂等 id（desktop 层组装 Outgoing 时用）。
func NewMessageID() string { return newMessageID() }

// MaxHistoryLimit 是单次取历史记录的条数上限（前端拉会话用）。
const MaxHistoryLimit = maxThreadLines

// DataDir 返回聊天数据根目录；ChatOpenFile 的白名单用它圈定可打开范围。
func DataDir() (string, error) { return chatDir() }

/* ── 会话历史 ── */

// AppendMessage 追加一条消息到对应会话（1 对 1 按 PeerFP，群消息按 Room）。
// 单行 O_APPEND 写入；超过体积阈值时顺手压缩到最近 maxThreadLines 条。
func AppendMessage(m Message) error {
	key := convKeyOf(m)
	lock := threadLock(key)
	lock.Lock()
	defer lock.Unlock()
	return appendMessageLocked(m)
}

// convKeyOf 返回一条消息所属会话的存储键。
// 1 对 1 = 对端指纹；群消息 = 房间 ID。房间 ID 是 16 位随机 hex，
// 指纹是 64 位 hex，fpKey 归一后长度不同，天然不会撞键。
func convKeyOf(m Message) string {
	if m.Room != "" {
		return fpKey(m.Room)
	}
	return fpKey(m.PeerFP)
}

func appendMessageLocked(m Message) error {
	id := m.PeerFP
	if m.Room != "" {
		id = m.Room
	}
	p, err := threadPath(id)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		return err
	}
	f, err := os.OpenFile(p, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	defer func() { _ = f.Close() }()
	line, err := json.Marshal(m)
	if err != nil {
		return err
	}
	if _, err = f.Write(append(line, '\n')); err != nil {
		return err
	}
	if info, statErr := f.Stat(); statErr == nil && info.Size() > 4<<20 {
		compactThreadLocked(id)
	}
	return nil
}

// compactThreadLocked 把会话文件重写成最近 maxThreadLines 条。
// 调用方必须已持有该会话的锁。先写 .tmp 再 rename，崩溃不损坏原文件。
func compactThreadLocked(id string) {
	all := loadThread(id)
	rewriteThread(id, all)
}

// rewriteThread 把给定的消息列表整体重写回会话文件（调用方须持锁）。
// 先写 .tmp 再 rename，崩溃不损坏原文件。
func rewriteThread(id string, all []Message) {
	if len(all) == 0 {
		return
	}
	p, err := threadPath(id)
	if err != nil {
		slog.Warn("会话重写失败（定位路径）", "id", id, "err", err)
		return
	}
	tmp := p + ".tmp"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		slog.Warn("会话重写失败（创建临时文件）", "file", tmp, "err", err)
		return
	}
	w := bufio.NewWriter(f)
	for _, m := range all {
		b, mErr := json.Marshal(m)
		if mErr != nil {
			continue
		}
		if _, wErr := w.Write(append(b, '\n')); wErr != nil {
			_ = f.Close()
			_ = os.Remove(tmp)
			slog.Warn("会话重写失败（写入）", "file", tmp, "err", wErr)
			return
		}
	}
	if w.Flush() != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		slog.Warn("会话重写失败（flush）", "file", tmp)
		return
	}
	if f.Close() != nil {
		_ = os.Remove(tmp)
		slog.Warn("会话重写失败（close）", "file", tmp)
		return
	}
	if err := os.Rename(tmp, p); err != nil {
		// 静默失败会让「原地补写」看起来成功而磁盘没变——至少留下一条日志。
		slog.Warn("会话重写失败（rename）", "file", p, "err", err)
		_ = os.Remove(tmp)
	}
}

// loadThread 读取某个会话的全部消息（坏行跳过，超限行丢弃该行）。
// id 是对端指纹或房间 ID（threadPath 内部会归一）。已按 (TS, ID) 排序。
func loadThread(id string) []Message {
	p, err := threadPath(id)
	if err != nil {
		return []Message{}
	}
	f, err := os.Open(p)
	if err != nil {
		return []Message{}
	}
	defer func() { _ = f.Close() }()

	all := make([]Message, 0)
	r := bufio.NewReaderSize(f, 64*1024)
	for {
		line, readErr := r.ReadBytes('\n')
		if len(line) > 0 {
			var m Message
			if json.Unmarshal(trimBreak(line), &m) == nil && m.ID != "" {
				all = append(all, m)
			}
		}
		if readErr != nil {
			break
		}
	}
	sort.SliceStable(all, func(i, j int) bool {
		if all[i].TS != all[j].TS {
			return all[i].TS < all[j].TS
		}
		return all[i].ID < all[j].ID
	})
	if len(all) > maxThreadLines {
		all = all[len(all)-maxThreadLines:]
	}
	return all
}

// Thread 返回某个 1 对 1 会话的消息（最多 limit 条，按时间正序）。
func Thread(fp string, limit int) []Message {
	return ThreadConv(fpKey(fp), limit)
}

// ThreadRoom 返回某个群聊房间的消息（最多 limit 条，按时间正序）。
func ThreadRoom(roomID string, limit int) []Message {
	return ThreadConv(fpKey(roomID), limit)
}

// ThreadConv 按存储键取会话消息（最多 limit 条）。
func ThreadConv(key string, limit int) []Message {
	if key == "" {
		return []Message{}
	}
	lock := threadLock(key)
	lock.Lock()
	defer lock.Unlock()
	all := loadThread(key)
	if limit > 0 && len(all) > limit {
		all = all[len(all)-limit:]
	}
	return all
}

func trimBreak(line []byte) []byte {
	n := len(line)
	for n > 0 && (line[n-1] == '\n' || line[n-1] == '\r') {
		n--
	}
	return line[:n]
}

// FindSentFile 按消息 ID 找一条**本机发出**的大文件卡片（fget 服务端用）。
// 扫描全部会话文件：拉取是低频操作（每文件一次），全扫的代价可接受。
//
// 安全口径是 capability：消息 ID 是 16 位随机 hex，只有真实收到这条
// 消息的对端才知道 ID——拿到 ID 即视为获授权拉取，与局域网信任模型一致。
func FindSentFile(msgID string) (Message, bool) {
	msgID = strings.TrimSpace(msgID)
	if msgID == "" {
		return Message{}, false
	}
	dir, err := chatDir()
	if err != nil {
		return Message{}, false
	}
	entries, lsErr := os.ReadDir(dir)
	if lsErr != nil {
		return Message{}, false
	}
	var found Message
	ok := false
	for _, e := range entries {
		name := e.Name()
		if !strings.HasPrefix(name, "history-") || !strings.HasSuffix(name, ".jsonl") {
			continue
		}
		key := strings.TrimSuffix(strings.TrimPrefix(name, "history-"), ".jsonl")
		for _, m := range loadThread(key) {
			if m.ID == msgID && m.Dir == "out" && m.Kind == KindBigFile {
				// 同 ID 理论上不重复；万一出现（ID 退化成时间戳撞车），
				// 取最新的那份。
				if !ok || m.TS >= found.TS {
					found = m
				}
				ok = true
			}
		}
	}
	return found, ok
}

// UpdateMessagePath 把一条消息的附件落盘路径补写进历史
// （大文件拉取完成后调用：卡片消息从「待下载」变成「已保存」）。
// JSONL 是追加写，这里用「读全量 → 改 → 整体重写」实现原地更新，
// 与压缩（compactThreadLocked）同一套落盘语义。
func UpdateMessagePath(convKey, msgID, path string) bool {
	key := fpKey(convKey)
	if key == "" || strings.TrimSpace(msgID) == "" || path == "" {
		return false
	}
	lock := threadLock(key)
	lock.Lock()
	defer lock.Unlock()
	all := loadThread(key)
	changed := false
	for i := range all {
		if all[i].ID == msgID {
			all[i].Path = path
			changed = true
		}
	}
	if !changed {
		return false
	}
	rewriteThread(key, all)
	return true
}

// RecallMessage 撤回一条消息：State 置 "recalled"、正文与附件引用清空
// （保留 Kind / TS / 发送人，气泡里只剩「已撤回」占位）。返回撤回前的
// 原消息（调用方据此清理附件文件），消息不存在或已撤回时返回 false。
// 与 UpdateMessagePath 同一套「读全量 → 改 → 整体重写」落盘语义。
func RecallMessage(convKey, msgID string) (Message, bool) {
	key := fpKey(convKey)
	msgID = strings.TrimSpace(msgID)
	if key == "" || msgID == "" {
		return Message{}, false
	}
	lock := threadLock(key)
	lock.Lock()
	defer lock.Unlock()
	all := loadThread(key)
	for i := range all {
		if all[i].ID != msgID || all[i].State == "recalled" {
			continue
		}
		orig := all[i]
		all[i].State = "recalled"
		all[i].Text = ""
		all[i].Name = ""
		all[i].Path = ""
		all[i].Mime = ""
		rewriteThread(key, all)
		return orig, true
	}
	return Message{}, false
}

// EditMessageText 修改一条**文本**消息的正文（仅本人编辑自己的文本消息）。
// 返回编辑后的消息；消息不存在 / 不是文本 / 已撤回时返回 false。
func EditMessageText(convKey, msgID, text string) (Message, bool) {
	key := fpKey(convKey)
	msgID = strings.TrimSpace(msgID)
	if key == "" || msgID == "" || text == "" || len(text) > MaxTextBytes {
		return Message{}, false
	}
	lock := threadLock(key)
	lock.Lock()
	defer lock.Unlock()
	all := loadThread(key)
	for i := range all {
		if all[i].ID != msgID || all[i].State == "recalled" || all[i].Kind != KindText {
			continue
		}
		all[i].Text = text
		rewriteThread(key, all)
		return all[i], true
	}
	return Message{}, false
}

/* ── 附件落盘 ── */

// SaveAttachment 把收到的附件写到本地，返回可展示 / 可打开的路径。
// 重名自动追加序号：聊天附件是「留档」，覆盖别人刚发的同名图是不可接受的。
func SaveAttachment(peerFP, displayName string, write func(w *os.File) error) (string, error) {
	dir, err := chatDir()
	if err != nil {
		return "", err
	}
	key := fpKey(peerFP)
	if key == "" {
		return "", errors.New("对端指纹为空，无法存放附件")
	}
	attDir := filepath.Join(dir, "files", key)
	if err := os.MkdirAll(attDir, 0o700); err != nil {
		return "", err
	}
	target := filepath.Join(attDir, safeFileName(displayName))
	f, err := os.OpenFile(target, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	for i := 1; err != nil && i < 1000; i++ {
		ext := filepath.Ext(target)
		stem := strings.TrimSuffix(target, ext)
		f, err = os.OpenFile(fmt.Sprintf("%s(%d)%s", stem, i, ext), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	}
	if err != nil {
		return "", err
	}
	defer func() { _ = f.Close() }()
	if err := write(f); err != nil {
		_ = os.Remove(f.Name())
		return "", err
	}
	return f.Name(), nil
}

// CopyAttachmentForSend 把要发送的附件复制一份到聊天存档，
// 让历史里的路径不依赖用户可能移动 / 删除的源文件。
// 失败不阻断发送：存档只是锦上添花，发送路径仍是源文件。
func CopyAttachmentForSend(peerFP, srcPath, displayName string) string {
	data, err := os.ReadFile(srcPath)
	if err != nil {
		return srcPath
	}
	path, err := SaveAttachment(peerFP, displayName, func(w *os.File) error {
		_, err := w.Write(data)
		return err
	})
	if err != nil {
		return srcPath
	}
	return path
}

// safeFileName 清洗附件显示名，禁止路径穿越与 Windows 非法字符。
func safeFileName(name string) string {
	name = strings.TrimSpace(name)
	name = strings.Map(func(r rune) rune {
		switch r {
		case '\\', '/', ':', '*', '?', '"', '<', '>', '|':
			return '_'
		}
		if r < 0x20 {
			return '_'
		}
		return r
	}, name)
	if name == "" || name == "." || name == ".." {
		return "attachment"
	}
	if len(name) > 120 {
		// 保留扩展名，截断主名。
		ext := filepath.Ext(name)
		name = strings.TrimSuffix(name[:min(len(name), 120)], ext) + ext
	}
	return name
}

func min(a, b int) int {
	if a < b {
		return a
	}
	return b
}

/* ── 联系人 ── */

func contactsPath() (string, error) {
	dir, err := chatDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "contacts.json"), nil
}

var contactsMu sync.Mutex

// ListContacts 返回全部好友，按最近消息时间倒序（新朋友在后面按 addedAt 倒序）。
func ListContacts() []Contact {
	contactsMu.Lock()
	defer contactsMu.Unlock()
	list, _ := loadContacts()
	sort.SliceStable(list, func(i, j int) bool {
		if list[i].LastMsgAt != list[j].LastMsgAt {
			return list[i].LastMsgAt > list[j].LastMsgAt
		}
		return list[i].AddedAt > list[j].AddedAt
	})
	return list
}

// FindContact 按指纹取一个好友；没有返回 null。
func FindContact(fp string) (Contact, bool) {
	key := fpKey(fp)
	contactsMu.Lock()
	defer contactsMu.Unlock()
	list, _ := loadContacts()
	for _, c := range list {
		if fpKey(c.FP) == key {
			return c, true
		}
	}
	return Contact{}, false
}

// UpsertContact 添加 / 更新好友（按指纹幂等）。
// name 为空且已有记录时保留原名；touch 会刷新最近消息时刻。
func UpsertContact(fp, name string, touch bool) Contact {
	key := fpKey(fp)
	if key == "" {
		return Contact{}
	}
	contactsMu.Lock()
	defer contactsMu.Unlock()
	list, _ := loadContacts()
	for i := range list {
		if fpKey(list[i].FP) == key {
			if name != "" {
				list[i].Name = name
			}
			if touch {
				list[i].LastMsgAt = time.Now().UnixMilli()
			}
			saveContacts(list)
			return list[i]
		}
	}
	c := Contact{FP: strings.ToLower(fp), Name: name, AddedAt: time.Now().UnixMilli()}
	if c.Name == "" {
		c.Name = "新朋友"
	}
	list = append(list, c)
	saveContacts(list)
	return c
}

// SetContactChatAddr 保存好友的手动聊天地址，不改变联系人名称或时间线。
func SetContactChatAddr(fp, addr string) Contact {
	key := fpKey(fp)
	if key == "" {
		return Contact{}
	}
	contactsMu.Lock()
	defer contactsMu.Unlock()
	list, _ := loadContacts()
	for i := range list {
		if fpKey(list[i].FP) == key {
			list[i].ChatAddr = strings.TrimSpace(addr)
			saveContacts(list)
			return list[i]
		}
	}
	return Contact{}
}

// RemoveContact 删除好友。会话历史保留（删好友不该抹掉聊天记录）。
func RemoveContact(fp string) bool {
	key := fpKey(fp)
	contactsMu.Lock()
	defer contactsMu.Unlock()
	list, _ := loadContacts()
	out := list[:0]
	removed := false
	for _, c := range list {
		if fpKey(c.FP) == key {
			removed = true
			continue
		}
		out = append(out, c)
	}
	if removed {
		saveContacts(out)
	}
	return removed
}

func loadContacts() ([]Contact, error) {
	p, err := contactsPath()
	if err != nil {
		return nil, err
	}
	data, err := os.ReadFile(p)
	if err != nil {
		return []Contact{}, nil
	}
	var list []Contact
	if err := json.Unmarshal(data, &list); err != nil {
		return []Contact{}, nil
	}
	return list, nil
}

func saveContacts(list []Contact) {
	p, err := contactsPath()
	if err != nil {
		return
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		return
	}
	tmp := p + ".tmp"
	data, err := json.MarshalIndent(list, "", "  ")
	if err != nil {
		return
	}
	if os.WriteFile(tmp, data, 0o600) != nil {
		return
	}
	if os.Rename(tmp, p) != nil {
		_ = os.Remove(tmp)
	}
}

/* ── 群聊房间 ── */

func roomsPath() (string, error) {
	dir, err := chatDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "rooms.json"), nil
}

var roomsMu sync.Mutex

// ListRooms 返回全部房间，按最近消息时间倒序。
func ListRooms() []Room {
	roomsMu.Lock()
	defer roomsMu.Unlock()
	list, _ := loadRooms()
	sort.SliceStable(list, func(i, j int) bool {
		if list[i].LastMsgAt != list[j].LastMsgAt {
			return list[i].LastMsgAt > list[j].LastMsgAt
		}
		return list[i].CreatedAt > list[j].CreatedAt
	})
	return list
}

// FindRoom 按房间 ID 取一个房间；没有返回 false。
func FindRoom(roomID string) (Room, bool) {
	key := fpKey(roomID)
	if key == "" {
		return Room{}, false
	}
	roomsMu.Lock()
	defer roomsMu.Unlock()
	list, _ := loadRooms()
	for _, r := range list {
		if fpKey(r.ID) == key {
			return r, true
		}
	}
	return Room{}, false
}

// UpsertRoom 新建 / 更新房间（按 ID 幂等）。rename 为 true 时覆盖名称与名册
// （invite 名册同步的语义）；为 false 时只保留已有记录、不存在才新建。
// touch 会刷新最近消息时刻。返回更新后的房间。
func UpsertRoom(r Room, rename, touch bool) Room {
	key := fpKey(r.ID)
	if key == "" {
		return Room{}
	}
	roomsMu.Lock()
	defer roomsMu.Unlock()
	list, _ := loadRooms()
	for i := range list {
		if fpKey(list[i].ID) == key {
			if rename {
				list[i].Name = r.Name
				list[i].Members = r.Members
			}
			if touch {
				list[i].LastMsgAt = time.Now().UnixMilli()
			}
			if r.Seq > list[i].Seq {
				list[i].Seq = r.Seq
			}
			saveRooms(list)
			return list[i]
		}
	}
	if r.CreatedAt == 0 {
		r.CreatedAt = time.Now().UnixMilli()
	}
	list = append(list, r)
	saveRooms(list)
	return r
}

// RemoveRoom 删除房间记录。会话历史与附件保留（解散不该抹掉留档）。
func RemoveRoom(roomID string) bool {
	key := fpKey(roomID)
	if key == "" {
		return false
	}
	roomsMu.Lock()
	defer roomsMu.Unlock()
	list, _ := loadRooms()
	out := list[:0]
	removed := false
	for _, r := range list {
		if fpKey(r.ID) == key {
			removed = true
			continue
		}
		out = append(out, r)
	}
	if removed {
		saveRooms(out)
	}
	return removed
}

// NextRoomSeq 分配房间的下一个序号（主机编序的唯一入口）。
// 房间不存在时报错；序号随 rooms.json 持久化，重启不回退。
func NextRoomSeq(roomID string) (int64, error) {
	key := fpKey(roomID)
	if key == "" {
		return 0, errors.New("房间 ID 无效")
	}
	roomsMu.Lock()
	defer roomsMu.Unlock()
	list, _ := loadRooms()
	for i := range list {
		if fpKey(list[i].ID) == key {
			list[i].Seq++
			saveRooms(list)
			return list[i].Seq, nil
		}
	}
	return 0, errors.New("房间不存在")
}

// SetRoomSeq 把房间序号推进到 seq（成员侧收到扇出后对齐用，只前进不后退）。
// 返回是否真的推进了（false = 已经更新过，可能是重复投递）。
func SetRoomSeq(roomID string, seq int64) bool {
	key := fpKey(roomID)
	if key == "" || seq <= 0 {
		return false
	}
	roomsMu.Lock()
	defer roomsMu.Unlock()
	list, _ := loadRooms()
	for i := range list {
		if fpKey(list[i].ID) == key {
			if seq <= list[i].Seq {
				return false
			}
			list[i].Seq = seq
			saveRooms(list)
			return true
		}
	}
	return false
}

// ReplaceRoomMembers 整体替换名册（主机侧加人 / 踢人 / 成员退出后同步），
// 并在名册里保留主机自己。返回更新后的房间；房间不存在返回 false。
func ReplaceRoomMembers(roomID string, members []RoomMember) (Room, bool) {
	key := fpKey(roomID)
	roomsMu.Lock()
	defer roomsMu.Unlock()
	list, _ := loadRooms()
	for i := range list {
		if fpKey(list[i].ID) == key {
			list[i].Members = members
			saveRooms(list)
			return list[i], true
		}
	}
	return Room{}, false
}

// RemoveRoomMember 把一位成员移出名册（主机踢人）。返回更新后的房间；
// 成员不在名册 / 房间不存在时返回 false。
func RemoveRoomMember(roomID, memberFP string) (Room, bool) {
	key := fpKey(roomID)
	mKey := fpKey(memberFP)
	if key == "" || mKey == "" {
		return Room{}, false
	}
	roomsMu.Lock()
	defer roomsMu.Unlock()
	list, _ := loadRooms()
	for i := range list {
		if fpKey(list[i].ID) != key {
			continue
		}
		out := list[i].Members[:0]
		removed := false
		for _, m := range list[i].Members {
			if fpKey(m.FP) == mKey {
				removed = true
				continue
			}
			out = append(out, m)
		}
		if !removed {
			return list[i], false
		}
		list[i].Members = out
		saveRooms(list)
		return list[i], true
	}
	return Room{}, false
}

// SetRoomHost 转让群主：改 HostFP 并把 Seq 推进到 max(现有, seq)——
// 新主机从转让时刻的已分配序号继续编序，避免序号回卷撞车。
// 返回更新后的房间；房间不存在返回 false。
func SetRoomHost(roomID, hostFP string, seq int64) (Room, bool) {
	key := fpKey(roomID)
	hostFP = strings.TrimSpace(hostFP)
	if key == "" || hostFP == "" {
		return Room{}, false
	}
	roomsMu.Lock()
	defer roomsMu.Unlock()
	list, _ := loadRooms()
	for i := range list {
		if fpKey(list[i].ID) == key {
			list[i].HostFP = hostFP
			if seq > list[i].Seq {
				list[i].Seq = seq
			}
			saveRooms(list)
			return list[i], true
		}
	}
	return Room{}, false
}

// SetRoomNotice 设置群公告（主机编辑下发；成员侧收到 invite 帧时同样
// 以主机为准无条件覆盖，公告被清空也要能传到）。noticeAt 为时刻（Unix 毫秒）。
// 返回更新后的房间；房间不存在返回 false。
func SetRoomNotice(roomID, notice string, noticeAt int64) (Room, bool) {
	key := fpKey(roomID)
	roomsMu.Lock()
	defer roomsMu.Unlock()
	list, _ := loadRooms()
	for i := range list {
		if fpKey(list[i].ID) == key {
			list[i].Notice = notice
			if noticeAt > 0 {
				list[i].NoticeAt = noticeAt
			}
			saveRooms(list)
			return list[i], true
		}
	}
	return Room{}, false
}

func loadRooms() ([]Room, error) {
	p, err := roomsPath()
	if err != nil {
		return nil, err
	}
	data, err := os.ReadFile(p)
	if err != nil {
		return []Room{}, nil
	}
	var list []Room
	if err := json.Unmarshal(data, &list); err != nil {
		return []Room{}, nil
	}
	return list, nil
}

func saveRooms(list []Room) {
	p, err := roomsPath()
	if err != nil {
		return
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		return
	}
	tmp := p + ".tmp"
	data, err := json.MarshalIndent(list, "", "  ")
	if err != nil {
		return
	}
	if os.WriteFile(tmp, data, 0o600) != nil {
		return
	}
	if os.Rename(tmp, p) != nil {
		_ = os.Remove(tmp)
	}
}

/* ── 置顶 / 改名同步 / 待邀请（三期）── */

// SetContactPinned 置顶 / 取消置顶一位好友。返回是否真的改了。
func SetContactPinned(fp string, pinned bool) bool {
	key := fpKey(fp)
	if key == "" {
		return false
	}
	contactsMu.Lock()
	defer contactsMu.Unlock()
	list, _ := loadContacts()
	for i := range list {
		if fpKey(list[i].FP) == key {
			list[i].Pinned = pinned
			if pinned {
				list[i].PinnedAt = time.Now().UnixMilli()
			} else {
				list[i].PinnedAt = 0
			}
			saveContacts(list)
			return true
		}
	}
	return false
}

// MarkContactRenamed 标记用户手动改过备注名（设备改名自动同步不再覆盖）。
func MarkContactRenamed(fp string) {
	key := fpKey(fp)
	if key == "" {
		return
	}
	contactsMu.Lock()
	defer contactsMu.Unlock()
	list, _ := loadContacts()
	for i := range list {
		if fpKey(list[i].FP) == key {
			list[i].Renamed = true
			saveContacts(list)
			return
		}
	}
}

// SyncContactName 让联系人名跟随设备自报名（改名自动同步）：
// 用户手动改过（Renamed）就不动；名字没变也不写盘。
// 返回是否真的改了（调用方据此决定要不要推联系人快照）。
func SyncContactName(fp, name string) bool {
	key := fpKey(fp)
	name = strings.TrimSpace(name)
	if key == "" || name == "" {
		return false
	}
	contactsMu.Lock()
	defer contactsMu.Unlock()
	list, _ := loadContacts()
	for i := range list {
		if fpKey(list[i].FP) == key {
			if list[i].Renamed || list[i].Name == name {
				return false
			}
			list[i].Name = name
			saveContacts(list)
			return true
		}
	}
	return false
}

// SetRoomPinned 置顶 / 取消置顶一个群聊。
func SetRoomPinned(roomID string, pinned bool) bool {
	key := fpKey(roomID)
	if key == "" {
		return false
	}
	roomsMu.Lock()
	defer roomsMu.Unlock()
	list, _ := loadRooms()
	for i := range list {
		if fpKey(list[i].ID) == key {
			list[i].Pinned = pinned
			if pinned {
				list[i].PinnedAt = time.Now().UnixMilli()
			} else {
				list[i].PinnedAt = 0
			}
			saveRooms(list)
			return true
		}
	}
	return false
}

// SetRoomPending 覆盖房间的「待邀请」名单（主机侧）。
// 房间不存在或本机不是主机时忽略——成员侧没有补发 invite 的职责。
func SetRoomPending(roomID string, pending []RoomMember) {
	key := fpKey(roomID)
	roomsMu.Lock()
	defer roomsMu.Unlock()
	list, _ := loadRooms()
	for i := range list {
		if fpKey(list[i].ID) == key {
			list[i].Pending = pending
			saveRooms(list)
			return
		}
	}
}

// PendingOf 返回房间的待邀请名单。
func PendingOf(roomID string) []RoomMember {
	key := fpKey(roomID)
	if key == "" {
		return nil
	}
	roomsMu.Lock()
	defer roomsMu.Unlock()
	list, _ := loadRooms()
	for _, r := range list {
		if fpKey(r.ID) == key {
			return r.Pending
		}
	}
	return nil
}

/* ── 表情回应存储 ── */

// 回应独立于会话 JSONL 存放：消息行是追加式不可变的，每来一个回应
// 重写整个会话文件既贵又容易和接收循环打架；reactions.json 按
// 会话键 → 消息 ID → 回应列表三级组织，量级很小（表情×人数），
// 整读整写足够，崩溃最多丢最后一次回应。
var reactMu sync.Mutex

func reactionsPath() (string, error) {
	dir, err := chatDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "reactions.json"), nil
}

type reactionFile map[string]map[string][]Reaction

func loadReactions() reactionFile {
	p, err := reactionsPath()
	if err != nil {
		return reactionFile{}
	}
	data, err := os.ReadFile(p)
	if err != nil {
		return reactionFile{}
	}
	var out reactionFile
	if json.Unmarshal(data, &out) != nil || out == nil {
		return reactionFile{}
	}
	return out
}

func saveReactions(r reactionFile) {
	p, err := reactionsPath()
	if err != nil {
		return
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		return
	}
	tmp := p + ".tmp"
	data, err := json.Marshal(r)
	if err != nil {
		return
	}
	if os.WriteFile(tmp, data, 0o600) != nil {
		return
	}
	if os.Rename(tmp, p) != nil {
		_ = os.Remove(tmp)
	}
}

// AddReaction 给消息加一个回应。(消息, ActorFP, Emoji) 已存在时是幂等 no-op。
// 返回该消息回应后的完整列表。
func AddReaction(convKey, msgID string, r Reaction) []Reaction {
	convKey, msgID = fpKey(convKey), strings.TrimSpace(msgID)
	if convKey == "" || msgID == "" || strings.TrimSpace(r.Emoji) == "" {
		return nil
	}
	reactMu.Lock()
	defer reactMu.Unlock()
	all := loadReactions()
	msg := all[convKey]
	if msg == nil {
		msg = map[string][]Reaction{}
		all[convKey] = msg
	}
	for _, exist := range msg[msgID] {
		if fpKey(exist.ActorFP) == fpKey(r.ActorFP) && exist.Emoji == r.Emoji {
			return msg[msgID]
		}
	}
	msg[msgID] = append(msg[msgID], r)
	saveReactions(all)
	return msg[msgID]
}

// RemoveReaction 撤掉一条回应（按消息 + 回应人 + emoji 精确匹配）。
// 返回撤掉后的完整列表（可能为空）。
func RemoveReaction(convKey, msgID, actorFP, emoji string) []Reaction {
	convKey, msgID = fpKey(convKey), strings.TrimSpace(msgID)
	if convKey == "" || msgID == "" {
		return nil
	}
	reactMu.Lock()
	defer reactMu.Unlock()
	all := loadReactions()
	msg := all[convKey]
	if msg == nil {
		return nil
	}
	out := msg[msgID][:0]
	for _, exist := range msg[msgID] {
		if fpKey(exist.ActorFP) == fpKey(actorFP) && exist.Emoji == emoji {
			continue
		}
		out = append(out, exist)
	}
	msg[msgID] = out
	saveReactions(all)
	return out
}

// ReactionsOf 返回一个会话键下全部回应（消息 ID → 列表）。
// 会话渲染时一次性拿走，避免每个气泡查一次盘。
func ReactionsOf(convKey string) map[string][]Reaction {
	reactMu.Lock()
	defer reactMu.Unlock()
	return loadReactions()[fpKey(convKey)]
}

// ReactionsForMessage 返回单条消息的回应列表。
func ReactionsForMessage(convKey, msgID string) []Reaction {
	reactMu.Lock()
	defer reactMu.Unlock()
	return loadReactions()[fpKey(convKey)][msgID]
}

/* ── 已读回执存储 ── */

// 已读回执同样独立于会话 JSONL：两个方向共用一张表——
//   - 本机读了对面的 in 消息 → 记下来，下次不再给对方发 read 帧（去重）；
//   - 对面读了我发的 out 消息 → 记下时刻，渲染时合成 Message.ReadAt。
//
// 消息 ID 全局唯一，两个方向不会撞键；reads.json 整读整写，语义同 reactions.json。
var readMu sync.Mutex

func readsPath() (string, error) {
	dir, err := chatDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "reads.json"), nil
}

type readMarkFile map[string]map[string]int64

func loadReadMarks() readMarkFile {
	p, err := readsPath()
	if err != nil {
		return readMarkFile{}
	}
	data, err := os.ReadFile(p)
	if err != nil {
		return readMarkFile{}
	}
	var out readMarkFile
	if json.Unmarshal(data, &out) != nil || out == nil {
		return readMarkFile{}
	}
	return out
}

func saveReadMarks(r readMarkFile) {
	p, err := readsPath()
	if err != nil {
		return
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		return
	}
	tmp := p + ".tmp"
	data, err := json.Marshal(r)
	if err != nil {
		return
	}
	if os.WriteFile(tmp, data, 0o600) != nil {
		return
	}
	if os.Rename(tmp, p) != nil {
		_ = os.Remove(tmp)
	}
}

// MarkRead 记录一批消息的已读时刻（ts 为 Unix 毫秒，0 则取当前时刻）。
// 幂等：已存在的记录保留最早时刻。返回真正**新增**的 ID 子集——
// 调用方用它过滤回执帧，避免重复发给对端。
func MarkRead(convKey string, msgIDs []string, ts int64) []string {
	key := fpKey(convKey)
	if key == "" || len(msgIDs) == 0 {
		return nil
	}
	if ts <= 0 {
		ts = time.Now().UnixMilli()
	}
	readMu.Lock()
	defer readMu.Unlock()
	all := loadReadMarks()
	conv := all[key]
	if conv == nil {
		conv = map[string]int64{}
		all[key] = conv
	}
	added := make([]string, 0, len(msgIDs))
	for _, id := range msgIDs {
		id = strings.TrimSpace(id)
		if id == "" {
			continue
		}
		if _, seen := conv[id]; seen {
			continue
		}
		conv[id] = ts
		added = append(added, id)
	}
	if len(added) > 0 {
		saveReadMarks(all)
	}
	return added
}

// ReadMarksOf 返回一个会话键下全部已读标记（消息 ID → 时刻）。
func ReadMarksOf(convKey string) map[string]int64 {
	readMu.Lock()
	defer readMu.Unlock()
	return loadReadMarks()[fpKey(convKey)]
}

/* ── 群已读回执存储（room-reads.json，per-actor 维度）── */

// 群已读与 1 对 1 的 reads.json 分开存：群的语义是「每个成员各自读了
// 哪些消息」（作者端要算「已读 x/y」），需要 actor 维度；1 对 1 的表
// 是方向合并的两用表，硬塞 actor 进去要做迁移。两个 side-file 语义
// 各自独立，群退群后房间键残留由 compaction 口径一致处理。
var roomReadMu sync.Mutex

func roomReadsPath() (string, error) {
	dir, err := chatDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "room-reads.json"), nil
}

// roomReadFile: convKey → msgID → actorFP → 已读时刻（Unix 毫秒）。
type roomReadFile map[string]map[string]map[string]int64

func loadRoomReads() roomReadFile {
	p, err := roomReadsPath()
	if err != nil {
		return roomReadFile{}
	}
	data, err := os.ReadFile(p)
	if err != nil {
		return roomReadFile{}
	}
	var out roomReadFile
	if json.Unmarshal(data, &out) != nil || out == nil {
		return roomReadFile{}
	}
	return out
}

func saveRoomReads(r roomReadFile) {
	p, err := roomReadsPath()
	if err != nil {
		return
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		return
	}
	tmp := p + ".tmp"
	data, err := json.Marshal(r)
	if err != nil {
		return
	}
	if os.WriteFile(tmp, data, 0o600) != nil {
		return
	}
	if os.Rename(tmp, p) != nil {
		_ = os.Remove(tmp)
	}
}

// MarkRoomRead 记录某位读者对一批群消息的已读时刻（幂等：该读者已
// 记过的 ID 不动）。返回该读者**新增**的 ID 子集——收到回执帧的端
// 用它判断「有没有新东西可推」；发送回执的端用它做增量去重。
func MarkRoomRead(convKey, actorFP string, msgIDs []string, ts int64) []string {
	key := fpKey(convKey)
	actor := fpKey(actorFP)
	if key == "" || actor == "" || len(msgIDs) == 0 {
		return nil
	}
	if ts <= 0 {
		ts = time.Now().UnixMilli()
	}
	roomReadMu.Lock()
	defer roomReadMu.Unlock()
	all := loadRoomReads()
	conv := all[key]
	if conv == nil {
		conv = map[string]map[string]int64{}
		all[key] = conv
	}
	added := make([]string, 0, len(msgIDs))
	for _, id := range msgIDs {
		id = strings.TrimSpace(id)
		if id == "" {
			continue
		}
		msg := conv[id]
		if msg == nil {
			msg = map[string]int64{}
			conv[id] = msg
		}
		if _, seen := msg[actor]; seen {
			continue
		}
		msg[actor] = ts
		added = append(added, id)
	}
	if len(added) > 0 {
		saveRoomReads(all)
	}
	return added
}

// RoomReadMarksOf 返回一个房间键下全部群已读标记（msgID → 读者 → 时刻）。
func RoomReadMarksOf(convKey string) map[string]map[string]int64 {
	roomReadMu.Lock()
	defer roomReadMu.Unlock()
	return loadRoomReads()[fpKey(convKey)]
}

/* ── 全局搜索 ── */

// SearchAll 跨会话搜索消息：关键词（大小写不敏感，匹配文本正文与附件名）、
// 可选限定单个会话（指纹或房间 ID）、可选时间窗（毫秒，0 = 不限）。
// 结果按时间倒序（最新的在最上面，这是搜索的习惯顺序），最多 limit 条。
// 每条结果自带 PeerFP / Room，前端据此跳回对应会话。
func SearchAll(query, conv string, fromTS, toTS int64, limit int) []Message {
	query = strings.ToLower(strings.TrimSpace(query))
	if query == "" {
		return []Message{}
	}
	if limit <= 0 || limit > 200 {
		limit = 200
	}
	keys := []string{}
	if key := fpKey(conv); key != "" {
		keys = []string{key}
	} else {
		// 全部会话：扫 history-*.jsonl 文件名拿键。
		dir, err := chatDir()
		if err == nil {
			entries, lsErr := os.ReadDir(dir)
			if lsErr == nil {
				for _, e := range entries {
					name := e.Name()
					if strings.HasPrefix(name, "history-") && strings.HasSuffix(name, ".jsonl") {
						keys = append(keys, strings.TrimSuffix(strings.TrimPrefix(name, "history-"), ".jsonl"))
					}
				}
			}
		}
	}
	var out []Message
	for _, key := range keys {
		for _, m := range loadThread(key) {
			if m.TS > 0 && fromTS > 0 && m.TS < fromTS {
				continue
			}
			if m.TS > 0 && toTS > 0 && m.TS > toTS {
				continue
			}
			hay := m.Text
			if m.Kind != KindText {
				hay = m.Name + " " + m.Text
			}
			if !strings.Contains(strings.ToLower(hay), query) {
				continue
			}
			out = append(out, m)
			if len(out) >= limit {
				sort.SliceStable(out, func(i, j int) bool { return out[i].TS > out[j].TS })
				return out
			}
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].TS > out[j].TS })
	return out
}
