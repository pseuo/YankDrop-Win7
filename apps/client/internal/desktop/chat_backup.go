package desktop

// 聊天数据的备份与恢复。
//
// 聊天数据全部是纯文件（%AppData%/yankdrop/chat/ 下的会话 JSONL、
// contacts/rooms/reactions/reads JSON、附件目录），备份 = 打包这棵子树，
// 恢复 = 校验后覆盖解压。不碰协议、不碰内存结构——恢复后推一次
// contacts/rooms 事件让前端重拉，建议用户重启以重建一切缓存。
//
// 安全是恢复侧的重头戏：zip 是外部数据，entry 名与解压总量都必须过闸
// （路径穿越、盘符、白名单前缀、体积上限），与 preview.go「只放行
// 记录过的收件路径」同一套防御思路。

import (
	"archive/zip"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/yankdrop/client/internal/chat"
)

// ChatBackupDTO 是备份/恢复操作的结果摘要。
type ChatBackupDTO struct {
	Path       string `json:"path,omitempty"`
	FileCount  int    `json:"fileCount"`
	TotalBytes int64  `json:"totalBytes"`
}

// chatBackupMaxBytes 是恢复侧解压总量上限：聊天附件按 20 MB/条、
// 5000 条/会话算，几个会话就能上 GB。8 GB 是「正常使用永远够、
// 恶意 zip 撑不爆」的折中。
const chatBackupMaxBytes = int64(8) << 30
const chatBackupMaxEntries = 50000

// isChatDataEntry 报告一个 zip entry 相对名是否属于聊天数据的白名单。
// 恢复只接受认识的东西——history-*.jsonl、四个 JSON side-file、
// files/ 附件树；别的（可执行、settings.json…）一律拒绝。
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
// 反斜杠混用（统一按 / 归一后再查）。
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

// ChatBackup 把聊天数据整棵打包成一个 zip，存到用户选择的位置。
// 附件可能很大：流式拷贝（zip.Writer 支持流式 entry），不整读进内存。
func (s *Service) ChatBackup() (*ChatBackupDTO, error) {
	root, err := chat.DataDir()
	if err != nil {
		return nil, errCodeDetail(ErrCodeChatInvalid, err.Error())
	}
	if s.app == nil {
		return nil, errCode(ErrCodeNotReady)
	}
	target, err := s.app.Dialog.SaveFile().
		SetMessage(msg(s.currentLang(), "备份聊天记录", "Back up chat data")).
		SetFilename(fmt.Sprintf("yankdrop-chat-backup-%s.zip", time.Now().Format("20060102-150405"))).
		AddFilter(msg(s.currentLang(), "聊天备份", "Chat backup"), "*.zip").
		PromptForSingleSelection()
	if err != nil || target == "" {
		return nil, err
	}

	res, err := zipChatDir(root, target)
	if err != nil {
		return nil, errCodeDetail(ErrCodeChatInvalid, err.Error())
	}
	slog.Info("聊天备份完成", "path", target, "files", res.FileCount, "bytes", res.TotalBytes)
	return res, nil
}

// zipChatDir 打包 root 子树到 target zip（相对路径，/ 分隔）。
func zipChatDir(root, target string) (*ChatBackupDTO, error) {
	if info, err := os.Lstat(target); err == nil {
		if !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 {
			return nil, fmt.Errorf("备份目标必须是普通文件")
		}
	} else if !os.IsNotExist(err) {
		return nil, fmt.Errorf("检查备份目标失败：%w", err)
	}
	tmp, err := os.CreateTemp(filepath.Dir(target), ".yankdrop-chat-backup-*.tmp")
	if err != nil {
		return nil, fmt.Errorf("创建备份文件失败：%w", err)
	}
	tmpPath := tmp.Name()
	committed := false
	defer func() {
		_ = tmp.Close()
		if !committed {
			_ = os.Remove(tmpPath)
		}
	}()
	w := zip.NewWriter(tmp)

	res := &ChatBackupDTO{Path: target}
	err = filepath.WalkDir(root, func(path string, d os.DirEntry, werr error) error {
		if werr != nil {
			return werr
		}
		if d.IsDir() {
			return nil
		}
		if d.Type()&os.ModeSymlink != 0 || !d.Type().IsRegular() {
			slog.Warn("备份跳过非普通文件", "file", path)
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
			// 备份容忍个别文件打不开（被别的进程占用）：记录并跳过，
			// 一个日志文件锁不该让整次备份失败。
			slog.Warn("备份跳过无法读取的文件", "file", rel, "err", oerr)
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
		dst, cerr := w.CreateHeader(hdr)
		if cerr != nil {
			_ = src.Close()
			return cerr
		}
		n, cerr := io.Copy(dst, src)
		_ = src.Close()
		if cerr != nil {
			return cerr
		}
		res.FileCount++
		res.TotalBytes += n
		return nil
	})
	if err != nil {
		_ = w.Close()
		return nil, fmt.Errorf("打包失败：%w", err)
	}
	if err := w.Close(); err != nil {
		return nil, fmt.Errorf("收尾备份文件失败：%w", err)
	}
	if err := tmp.Sync(); err != nil {
		return nil, fmt.Errorf("同步备份文件失败：%w", err)
	}
	if err := tmp.Close(); err != nil {
		return nil, fmt.Errorf("关闭备份文件失败：%w", err)
	}
	var oldPath string
	if _, err := os.Lstat(target); err == nil {
		old, createErr := os.CreateTemp(filepath.Dir(target), ".yankdrop-chat-backup-old-*.tmp")
		if createErr != nil {
			return nil, fmt.Errorf("准备替换旧备份失败：%w", createErr)
		}
		oldPath = old.Name()
		_ = old.Close()
		_ = os.Remove(oldPath)
		if err := os.Rename(target, oldPath); err != nil {
			return nil, fmt.Errorf("暂存旧备份失败：%w", err)
		}
	} else if !os.IsNotExist(err) {
		return nil, fmt.Errorf("检查旧备份失败：%w", err)
	}
	if err := os.Rename(tmpPath, target); err != nil {
		if oldPath != "" {
			_ = os.Rename(oldPath, target)
		}
		return nil, fmt.Errorf("提交备份文件失败：%w", err)
	}
	if oldPath != "" {
		_ = os.Remove(oldPath)
	}
	committed = true
	return res, nil
}

// ChatRestore 从用户选择的备份 zip 恢复聊天数据（覆盖同名文件）。
// 校验从严：entry 名、白名单、总量任一不过闸就整包拒绝——恢复是
// 覆盖性操作，半包数据比不恢复更糟。
func (s *Service) ChatRestore() (*ChatBackupDTO, error) {
	root, err := chat.DataDir()
	if err != nil {
		return nil, errCodeDetail(ErrCodeChatInvalid, err.Error())
	}
	if s.app == nil {
		return nil, errCode(ErrCodeNotReady)
	}
	src, err := s.app.Dialog.OpenFile().
		SetTitle(msg(s.currentLang(), "从备份恢复聊天记录", "Restore chat data")).
		CanChooseFiles(true).
		CanChooseDirectories(false).
		AddFilter(msg(s.currentLang(), "聊天备份", "Chat backup"), "*.zip").
		PromptForSingleSelection()
	if err != nil {
		return nil, err
	}

	res, err := unzipChatArchive(src, root)
	if err != nil {
		return nil, errCodeDetail(ErrCodeChatInvalid, err.Error())
	}
	// 前端重拉联系人 / 群列表（会话历史是打开会话时拉的，天然生效）。
	s.emitChatContacts()
	s.emitChatRooms()
	s.emit(EventToast, msg(s.currentLang(),
		fmt.Sprintf("已从备份恢复 %d 个文件；建议重启应用以重建全部缓存", res.FileCount),
		fmt.Sprintf("Restored %d files from backup; restart the app to rebuild all caches", res.FileCount)))
	slog.Info("聊天恢复完成", "from", src, "files", res.FileCount, "bytes", res.TotalBytes)
	return res, nil
}

// ensureChatRestoreDirs creates missing directories beneath root and refuses symlink components.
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

// unzipChatArchive 校验并把备份 zip 解压覆盖到 chatDir。
func unzipChatArchive(src, root string) (*ChatBackupDTO, error) {
	zr, err := zip.OpenReader(src)
	if err != nil {
		return nil, fmt.Errorf("打开备份文件失败：%w", err)
	}
	defer func() { _ = zr.Close() }()

	// 第一遍：全量校验（名字 + 白名单 + 重复项 + 条目数 + 声明总量）。
	var total int64
	seen := make(map[string]struct{}, len(zr.File))
	res := &ChatBackupDTO{Path: src}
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

	// 暂存区已完整读取并通过 CRC 校验后才触碰正式数据；备份被拒绝时不改动现有文件。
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
