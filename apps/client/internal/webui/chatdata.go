package webui

// 聊天数据增强操作：跨会话搜索、置顶、导出、备份与恢复。导出通过浏览器下载。
// 备份恢复安全检查包含路径穿越校验、白名单与体积上限，全部校验通过后才写入正式数据。
//
// Go 1.20 红线：archive/zip、archive/……都在标准库老版本里，无碍；
// 本文件与 chat_features.go 一脉相承，不用 slog（logf 代替）。

import (
	"archive/zip"
	"encoding/json"
	"fmt"
	"html"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/yankdrop/client/internal/chat"
)

/* ── 搜索 ── */

// handleChatSearch 跨会话搜索消息（conv 为空搜全部；指纹或房间 ID 皆可）。
func (s *Service) handleChatSearch(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Query string `json:"query"`
		Conv  string `json:"conv"`
		From  int64  `json:"from"`
		To    int64  `json:"to"`
	}
	if err := decodeJSON(w, r, &in, 64<<10); err != nil {
		return
	}
	if strings.TrimSpace(in.Query) == "" {
		failCode(w, http.StatusBadRequest, errcodeChatInvalid, "搜索关键词不能为空")
		return
	}
	okJSON(w, map[string]any{"messages": chat.SearchAll(in.Query, strings.TrimSpace(in.Conv), in.From, in.To, 200)})
}

/* ── 置顶 ── */

// handleChatPin 置顶 / 取消置顶一个会话（好友指纹或房间 ID）。
func (s *Service) handleChatPin(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Conv   string `json:"conv"`
		Pinned bool   `json:"pinned"`
	}
	if err := decodeJSON(w, r, &in, 4<<10); err != nil {
		return
	}
	conv := strings.TrimSpace(in.Conv)
	if conv == "" {
		failCode(w, http.StatusBadRequest, errcodeChatInvalid, "缺少会话标识")
		return
	}
	if _, ok := chat.FindRoom(conv); ok {
		if !chat.SetRoomPinned(conv, in.Pinned) {
			failCode(w, http.StatusBadRequest, errcodeChatInvalid, "群聊不存在")
			return
		}
		s.emitChatRooms()
		okJSON(w, map[string]any{"ok": true, "pinned": in.Pinned})
		return
	}
	if _, ok := chat.FindContact(conv); ok {
		chat.SetContactPinned(conv, in.Pinned)
		s.emitChatContacts()
		okJSON(w, map[string]any{"ok": true, "pinned": in.Pinned})
		return
	}
	failCode(w, http.StatusBadRequest, errcodeChatInvalid, "会话不存在")
}

// emitChatRooms 推一份房间列表快照（payload 是数组，页面整表替换——
// 与 chatroom.Emit(EventChatRooms) 的载荷形状一致）。
func (s *Service) emitChatRooms() {
	rooms := s.rooms.RoomsDTO()
	s.mu.Lock()
	for i := range rooms {
		rooms[i].Unread = s.unread[fpKeyOf(rooms[i].ID)]
	}
	s.mu.Unlock()
	s.hub.broadcast("chat-rooms", rooms)
}

/* ── 导出 ── */

// handleChatExport 把一个会话导出为 Markdown / HTML 下载
//（GET ?conv=&format=md|html）。GUI 走原生保存对话框，浏览器页面
// 没有这个入口——Content-Disposition 让浏览器直接落「下载」目录。
func (s *Service) handleChatExport(w http.ResponseWriter, r *http.Request) {
	conv := strings.TrimSpace(r.URL.Query().Get("conv"))
	format := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("format")))
	if conv == "" {
		httpError(w, http.StatusBadRequest, "请先选择要导出的会话")
		return
	}
	if format != "md" && format != "html" {
		httpError(w, http.StatusBadRequest, "导出格式只支持 md / html")
		return
	}
	title, msgs, reactions := s.exportConversation(conv)
	if len(msgs) == 0 {
		httpError(w, http.StatusBadRequest, "该会话没有可导出的消息")
		return
	}
	var data []byte
	if format == "md" {
		data = []byte(exportMarkdown(title, msgs, reactions))
	} else {
		data = []byte(exportHTML(title, msgs, reactions))
	}
	name := sanitizeExportName(title) + "-" + time.Now().Format("20060102-150405") + "." + format
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": name}))
	_, _ = w.Write(data)
}

// exportConversation 取出会话的标题、全部消息与回应（desktop 同名函数
// 的移植：房间走 ThreadRoom，联系人走 ThreadConv，标题层层回退）。
func (s *Service) exportConversation(conv string) (string, []chat.Message, map[string][]chat.Reaction) {
	key := fpKeyOf(conv)
	if rm, ok := chat.FindRoom(conv); ok {
		return rm.Name, chat.ThreadRoom(rm.ID, 0), chat.ReactionsOf(key)
	}
	title := ""
	if c, ok := chat.FindContact(conv); ok {
		title = c.Name
	} else if peer, ok := s.peerByFingerprint(conv); ok {
		title = peer.Name
	}
	if title == "" {
		title = shortKeyOf(conv)
	}
	return title, chat.ThreadConv(key, 0), chat.ReactionsOf(key)
}

func shortKeyOf(key string) string {
	if len(key) > 12 {
		return key[:8] + "…"
	}
	return key
}

// sanitizeExportName 清洗导出文件名（desktop 同名函数的移植）。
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

// reactionLine 把一条消息的回应折叠成「👍×2 😂×1」形态（desktop 移植）。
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

// humanSize 与前端 humanBytes 同口径的简化版（导出文案用，desktop 移植）。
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

/* ── 备份 ── */

// chatBackupResult 是备份 / 恢复的结果摘要。
type chatBackupResult struct {
	FileCount  int    `json:"fileCount"`
	TotalBytes int64  `json:"totalBytes"`
	Path       string `json:"path,omitempty"`
}

// chatBackupMaxBytes / chatBackupMaxEntries 与 desktop 同值：
// 恢复侧的双上限（「正常使用永远够、恶意 zip 撑不爆」）。
const (
	chatBackupMaxBytes   = int64(8) << 30
	chatBackupMaxEntries = 50000
)

// handleChatBackup 把聊天数据整棵打包成 zip 下载（GET）。
// 附件可能很大：流式拷贝（zip.Writer 支持流式 entry），不整读进内存。
func (s *Service) handleChatBackup(w http.ResponseWriter, r *http.Request) {
	root, err := chat.DataDir()
	if err != nil {
		httpError(w, http.StatusInternalServerError, "聊天目录不可用："+err.Error())
		return
	}
	name := fmt.Sprintf("yankdrop-chat-backup-%s.zip", time.Now().Format("20060102-150405"))
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": name}))
	zw := zip.NewWriter(w)
	count, total := 0, int64(0)
	// 备份容忍个别文件打不开（被别的进程占用）：跳过而不是失败——
	// 一个日志文件锁不该让整次备份失败（desktop 同口径）。
	_ = filepath.WalkDir(root, func(path string, d fs.DirEntry, werr error) error {
		if werr != nil {
			return werr
		}
		if d.IsDir() || d.Type()&os.ModeSymlink != 0 || !d.Type().IsRegular() {
			return nil
		}
		rel, rerr := filepath.Rel(root, path)
		if rerr != nil {
			return rerr
		}
		info, serr := d.Info()
		if serr != nil {
			return serr
		}
		src, oerr := os.Open(path)
		if oerr != nil {
			logf("备份跳过无法读取的文件 %s：%v", rel, oerr)
			return nil
		}
		hdr, cerr := zip.FileInfoHeader(info)
		if cerr != nil {
			_ = src.Close()
			return cerr
		}
		hdr.Name = filepath.ToSlash(rel)
		hdr.Method = zip.Deflate
		hdr.Modified = info.ModTime()
		dst, cerr := zw.CreateHeader(hdr)
		if cerr != nil {
			_ = src.Close()
			return cerr
		}
		n, cerr := io.Copy(dst, src)
		_ = src.Close()
		if cerr != nil {
			return cerr
		}
		count++
		total += n
		return nil
	})
	_ = zw.Close()
	logf("聊天备份完成 files=%d bytes=%d", count, total)
}

// handleChatRestore 从页面上传的备份 zip 恢复聊天数据（覆盖同名文件）。
// 校验从严：entry 名、白名单、总量任一不过闸就整包拒绝。
func (s *Service) handleChatRestore(w http.ResponseWriter, r *http.Request) {
	if err := r.ParseMultipartForm(8 << 20); err != nil {
		failCode(w, http.StatusBadRequest, errcodeBadReq, "请求不是有效的 multipart："+err.Error())
		return
	}
	file, _, err := r.FormFile("file")
	if err != nil {
		failCode(w, http.StatusBadRequest, errcodeNoFiles, "缺少备份文件")
		return
	}
	defer func() { _ = file.Close() }()

	root, err := chat.DataDir()
	if err != nil {
		failCode(w, http.StatusInternalServerError, errcodeNotReady, "聊天目录不可用："+err.Error())
		return
	}
	// zip.OpenReader 要文件路径：把上传体落临时文件，用完即删。
	tmp, err := os.CreateTemp("", "yankdrop-chat-restore-*.zip")
	if err != nil {
		failCode(w, http.StatusInternalServerError, errcodeNotReady, "暂存备份文件失败："+err.Error())
		return
	}
	tmpPath := tmp.Name()
	defer func() { _ = os.Remove(tmpPath) }()
	if _, err := io.Copy(tmp, file); err != nil {
		_ = tmp.Close()
		failCode(w, http.StatusBadRequest, errcodeBadReq, "读取备份文件失败："+err.Error())
		return
	}
	if err := tmp.Close(); err != nil {
		failCode(w, http.StatusInternalServerError, errcodeNotReady, "暂存备份文件失败："+err.Error())
		return
	}
	res, err := unzipChatArchive(tmpPath, root)
	if err != nil {
		failCode(w, http.StatusBadRequest, errcodeChatInvalid, err.Error())
		return
	}
	// 页面重拉联系人 / 群列表（会话历史是打开会话时拉的，天然生效）；
	// 恢复改变了联系人表，未读快照也推一份对齐。
	s.emitChatContacts()
	s.emitChatRooms()
	s.hub.broadcast("chat-unread", map[string]any{"unread": s.unreadSnapshot()})
	s.hub.broadcast("toast", map[string]string{
		"text": fmt.Sprintf("已从备份恢复 %d 个文件；建议刷新页面以重建全部列表", res.FileCount),
	})
	logf("聊天恢复完成 files=%d bytes=%d", res.FileCount, res.TotalBytes)
	okJSON(w, map[string]any{"ok": true, "fileCount": res.FileCount, "totalBytes": res.TotalBytes})
}

// isChatDataEntry 报告一个 zip entry 相对名是否属于聊天数据的白名单
//（desktop 同名函数的移植）。
func isChatDataEntry(name string) bool {
	name = strings.ReplaceAll(name, "\\", "/")
	if name == "contacts.json" || name == "rooms.json" || name == "reactions.json" || name == "reads.json" {
		return true
	}
	if strings.HasPrefix(name, "files/") {
		return true
	}
	if strings.HasPrefix(name, "history-") && strings.HasSuffix(name, ".jsonl") {
		return true
	}
	return false
}

// checkZipEntryName 校验 entry 相对路径：拒绝绝对路径、盘符、.. 穿越、
// 反斜杠混用（统一按 / 归一后再查）。（desktop 同名函数的移植。）
func checkZipEntryName(name string) error {
	clean := strings.ReplaceAll(name, "\\", "/")
	if clean == "" || strings.HasSuffix(clean, "/") {
		return fmt.Errorf("空路径或目录项")
	}
	if strings.ContainsAny(clean, ":") || strings.HasPrefix(clean, "/") {
		return fmt.Errorf("非法路径 %q", name)
	}
	for _, seg := range strings.Split(clean, "/") {
		if seg == "" || seg == "." || seg == ".." {
			return fmt.Errorf("非法路径段 %q", name)
		}
		if len(seg) > 200 {
			return fmt.Errorf("路径段过长 %q", name)
		}
	}
	if len(clean) > 512 {
		return fmt.Errorf("路径过长 %q", name)
	}
	return nil
}

// ensureChatRestoreDirs 在 root 下建缺失目录，拒绝符号链接部件
//（desktop 同名函数的移植）。
func ensureChatRestoreDirs(root, target string) error {
	rel, err := filepath.Rel(root, target)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return fmt.Errorf("恢复目录越界")
	}
	current := root
	if rel == "." {
		return nil
	}
	for _, part := range strings.Split(rel, string(filepath.Separator)) {
		current = filepath.Join(current, part)
		info, err := os.Lstat(current)
		if os.IsNotExist(err) {
			if err := os.Mkdir(current, 0o700); err != nil && !os.IsExist(err) {
				return fmt.Errorf("创建恢复目录失败：%w", err)
			}
			info, err = os.Lstat(current)
		}
		if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("恢复路径包含无效目录或符号链接")
		}
	}
	return nil
}

// unzipChatArchive 校验并把备份 zip 解压覆盖到 chatDir（desktop 同名
// 函数的移植：两遍读——先全量校验，再暂存 + 旧文件回滚提交）。
func unzipChatArchive(src, root string) (*chatBackupResult, error) {
	zr, err := zip.OpenReader(src)
	if err != nil {
		return nil, fmt.Errorf("打开备份文件失败：%w", err)
	}
	defer func() { _ = zr.Close() }()

	// 第一遍：全量校验（名字 + 白名单 + 重复项 + 条目数 + 声明总量）。
	var total int64
	seen := make(map[string]struct{}, len(zr.File))
	res := &chatBackupResult{Path: src}
	if len(zr.File) > chatBackupMaxEntries {
		return nil, fmt.Errorf("备份条目数量超过上限")
	}
	for _, f := range zr.File {
		if f.FileInfo().IsDir() {
			continue
		}
		if err := checkZipEntryName(f.Name); err != nil {
			return nil, err
		}
		if !isChatDataEntry(f.Name) {
			return nil, fmt.Errorf("备份包含聊天数据之外的条目 %q", f.Name)
		}
		cleanName := filepath.ToSlash(filepath.Clean(strings.ReplaceAll(f.Name, "\\", "/")))
		if _, exists := seen[cleanName]; exists {
			return nil, fmt.Errorf("备份包含重复条目 %q", f.Name)
		}
		seen[cleanName] = struct{}{}
		if f.UncompressedSize64 > uint64(chatBackupMaxBytes) {
			return nil, fmt.Errorf("条目 %q 超过大小上限", f.Name)
		}
		total += int64(f.UncompressedSize64)
		if total > chatBackupMaxBytes {
			return nil, fmt.Errorf("备份总量超过上限")
		}
	}

	if err := os.MkdirAll(root, 0o700); err != nil {
		return nil, fmt.Errorf("准备聊天目录失败：%w", err)
	}
	rootInfo, err := os.Lstat(root)
	if err != nil || !rootInfo.IsDir() || rootInfo.Mode()&os.ModeSymlink != 0 {
		return nil, fmt.Errorf("聊天目录无效或为符号链接")
	}
	stage, err := os.MkdirTemp(root, ".restore-*")
	if err != nil {
		return nil, fmt.Errorf("创建恢复暂存目录失败：%w", err)
	}
	defer os.RemoveAll(stage)
	staged := make([]string, 0, len(zr.File))
	var actualTotal int64
	for _, f := range zr.File {
		if f.FileInfo().IsDir() {
			continue
		}
		rel := filepath.FromSlash(strings.ReplaceAll(f.Name, "\\", "/"))
		stagePath := filepath.Join(stage, rel)
		if err := os.MkdirAll(filepath.Dir(stagePath), 0o700); err != nil {
			return nil, fmt.Errorf("创建暂存目录失败：%w", err)
		}
		rc, oerr := f.Open()
		if oerr != nil {
			return nil, fmt.Errorf("读取条目 %q 失败：%w", f.Name, oerr)
		}
		dst, cerr := os.OpenFile(stagePath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
		if cerr != nil {
			_ = rc.Close()
			return nil, fmt.Errorf("写入暂存条目 %q 失败：%w", f.Name, cerr)
		}
		remaining := chatBackupMaxBytes - actualTotal
		n, copyErr := io.Copy(dst, io.LimitReader(rc, remaining+1))
		closeReadErr := rc.Close()
		closeWriteErr := dst.Close()
		if copyErr == nil {
			copyErr = closeReadErr
		}
		if copyErr == nil {
			copyErr = closeWriteErr
		}
		if copyErr != nil {
			return nil, fmt.Errorf("暂存条目 %q 失败：%w", f.Name, copyErr)
		}
		actualTotal += n
		if actualTotal > chatBackupMaxBytes {
			return nil, fmt.Errorf("备份实际解压总量超过上限")
		}
		if uint64(n) != f.UncompressedSize64 {
			return nil, fmt.Errorf("条目 %q 解压大小与声明不符", f.Name)
		}
		staged = append(staged, rel)
	}

	// 暂存区已完整读取并通过 CRC 校验后才触碰正式数据；备份被拒绝时
	// 不改动现有文件。旧文件先挪进暂存目录里的回滚区，失败按序回滚。
	backupDir := filepath.Join(stage, ".previous")
	if err := os.Mkdir(backupDir, 0o700); err != nil {
		return nil, fmt.Errorf("准备回滚目录失败：%w", err)
	}
	type committedFile struct{ target, backup string }
	committed := make([]committedFile, 0, len(staged))
	rollback := func() {
		for i := len(committed) - 1; i >= 0; i-- {
			item := committed[i]
			_ = os.Remove(item.target)
			if item.backup != "" {
				_ = os.Rename(item.backup, item.target)
			}
		}
	}
	for _, rel := range staged {
		target := filepath.Join(root, rel)
		parent := filepath.Dir(target)
		if err := ensureChatRestoreDirs(root, parent); err != nil {
			rollback()
			return nil, err
		}
		item := committedFile{target: target}
		if info, err := os.Lstat(target); err == nil {
			if !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 {
				rollback()
				return nil, fmt.Errorf("恢复目标不是普通文件：%s", rel)
			}
			item.backup = filepath.Join(backupDir, fmt.Sprintf("%06d", len(committed)))
			if err := os.Rename(target, item.backup); err != nil {
				rollback()
				return nil, fmt.Errorf("备份现有文件 %q 失败：%w", rel, err)
			}
		} else if !os.IsNotExist(err) {
			rollback()
			return nil, fmt.Errorf("检查恢复目标 %q 失败：%w", rel, err)
		}
		committed = append(committed, item)
		if err := os.Rename(filepath.Join(stage, rel), target); err != nil {
			rollback()
			return nil, fmt.Errorf("提交恢复文件 %q 失败：%w", rel, err)
		}
	}
	res.FileCount = len(staged)
	res.TotalBytes = actualTotal
	return res, nil
}

/* ── 小工具 ── */

// decodeJSON 是 chatdata 各端点共用的请求体读取（有上限 + 统一报错）。
func decodeJSON(w http.ResponseWriter, r *http.Request, v any, limit int64) error {
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, limit)).Decode(v); err != nil {
		failCode(w, http.StatusBadRequest, errcodeBadReq, "请求格式无效")
		return err
	}
	return nil
}

// httpError 是 GET 下载端点的错误出口（非 JSON 请求，纯文本足够——
// 浏览器把它当下载失败信息展示）。
func httpError(w http.ResponseWriter, status int, msg string) {
	http.Error(w, msg, status)
}
