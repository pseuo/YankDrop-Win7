package desktop

import (
	"bytes"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
)

// MaxReceivedPreviewBytes 是收件内联预览允许读取的最大文件大小。
// 预览只服务于小型图片和 PDF，不应成为把任意大文件读入 Wails/JS 内存的入口。
const MaxReceivedPreviewBytes int64 = 20 << 20

var receivedPreviewMIMEs = map[string]string{
	".png":  "image/png",
	".jpg":  "image/jpeg",
	".jpeg": "image/jpeg",
	".gif":  "image/gif",
	".webp": "image/webp",
	".pdf":  "application/pdf",
	".mp4":  "video/mp4",
	".webm": "video/webm",
	".mp3":  "audio/mpeg",
	".wav":  "audio/wav",
	".ogg":  "audio/ogg",
}

var errReceivedPreview = errors.New("收件文件不允许预览")

// ReadReceivedAttachment reads a small image, PDF, audio, or video file from successful receive history.
//
// path 必须同时满足：
//   - 出现在 OK=true、direction=recv 的历史记录 Paths 中；
//   - 位于该记录的 Dest 目录内；
//   - 路径及其父级没有符号链接；
//   - 扩展名、文件内容和大小均符合预览白名单。
//
// 返回值沿用聊天附件的 base64 DTO，前端可构造 data URL；不会返回本机文件 URL。
func (s *Service) ReadReceivedAttachment(path string) (*AttachmentDataDTO, error) {
	absPath, rec, err := authorizedReceivedPreviewPath(path)
	if err != nil {
		return nil, err
	}
	if rec == nil {
		return nil, errReceivedPreview
	}

	mime, ok := receivedPreviewMIMEs[strings.ToLower(filepath.Ext(absPath))]
	if !ok {
		return nil, fmt.Errorf("%w：文件类型不支持", errReceivedPreview)
	}

	rootInfo, err := os.Lstat(rec.Dest)
	if err != nil || !rootInfo.IsDir() || rootInfo.Mode()&os.ModeSymlink != 0 {
		return nil, fmt.Errorf("%w：收件目录不可用", errReceivedPreview)
	}
	root, err := os.OpenRoot(rec.Dest)
	if err != nil {
		return nil, fmt.Errorf("%w：收件目录不可用", errReceivedPreview)
	}
	defer func() { _ = root.Close() }()
	openedRootInfo, err := root.Stat(".")
	if err != nil || !os.SameFile(rootInfo, openedRootInfo) {
		return nil, fmt.Errorf("%w：收件目录发生变化", errReceivedPreview)
	}

	rel, err := filepath.Rel(filepath.Clean(rec.Dest), absPath)
	if err != nil || rel == "." || filepath.IsAbs(rel) || rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) {
		return nil, errReceivedPreview
	}
	if err := rejectSymlinkComponents(root, rel); err != nil {
		return nil, fmt.Errorf("%w：路径不安全", errReceivedPreview)
	}

	f, err := root.Open(rel)
	if err != nil {
		return nil, fmt.Errorf("%w：文件不可读", errReceivedPreview)
	}
	defer func() { _ = f.Close() }()

	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() < 1 || info.Size() > MaxReceivedPreviewBytes {
		return nil, fmt.Errorf("%w：文件大小或类型不符合限制", errReceivedPreview)
	}
	data, err := io.ReadAll(io.LimitReader(f, MaxReceivedPreviewBytes+1))
	if err != nil || int64(len(data)) > MaxReceivedPreviewBytes {
		return nil, fmt.Errorf("%w：读取文件失败", errReceivedPreview)
	}
	if !validPreviewContent(mime, data) {
		return nil, fmt.Errorf("%w：文件内容与扩展名不匹配", errReceivedPreview)
	}
	return &AttachmentDataDTO{
		Mime: mime,
		B64:  base64.StdEncoding.EncodeToString(data),
	}, nil
}

// authorizedReceivedPreviewPath 只从成功收件历史中授权路径，拒绝用户任意传入的本机路径。
func authorizedReceivedPreviewPath(path string) (string, *HistoryDTO, error) {
	path = strings.TrimSpace(path)
	if path == "" {
		return "", nil, errReceivedPreview
	}
	absPath, err := filepath.Abs(filepath.Clean(path))
	if err != nil {
		return "", nil, errReceivedPreview
	}

	for _, rec := range loadHistory() {
		if rec.Direction != "recv" || !rec.OK || rec.Dest == "" {
			continue
		}
		root, err := filepath.Abs(filepath.Clean(rec.Dest))
		if err != nil || !withinDir(root, absPath) {
			continue
		}
		for _, saved := range rec.Paths {
			savedAbs, err := filepath.Abs(filepath.Clean(saved))
			if err == nil && samePath(savedAbs, absPath) {
				if err := rejectSymlinkPath(root, absPath); err != nil {
					return "", nil, fmt.Errorf("%w：路径不安全", errReceivedPreview)
				}
				copy := rec
				copy.Dest = root
				return absPath, &copy, nil
			}
		}
	}
	return "", nil, errReceivedPreview
}

func samePath(a, b string) bool {
	a = filepath.Clean(a)
	b = filepath.Clean(b)
	if filepath.IsAbs(a) != filepath.IsAbs(b) {
		return false
	}
	if filepath.VolumeName(a) != "" && filepath.VolumeName(a) != filepath.VolumeName(b) {
		return false
	}
	if os.PathSeparator == '\\' {
		return strings.EqualFold(a, b)
	}
	return a == b
}

// rejectSymlinkPath 检查收件目录和目标文件的每一级路径，避免目录符号链接把读取带出边界。
func rejectSymlinkPath(root, target string) error {
	if err := checkPathComponents(root); err != nil {
		return err
	}
	if err := checkPathComponents(target); err != nil {
		return err
	}
	return nil
}

func checkPathComponents(path string) error {
	abs, err := filepath.Abs(filepath.Clean(path))
	if err != nil {
		return err
	}
	volume := filepath.VolumeName(abs)
	base := volume + string(os.PathSeparator)
	rest := strings.TrimPrefix(abs, base)
	if volume == "" && strings.HasPrefix(abs, string(os.PathSeparator)) {
		base = string(os.PathSeparator)
		rest = strings.TrimPrefix(abs, base)
	}
	current := filepath.Clean(base)
	for _, part := range strings.FieldsFunc(rest, func(r rune) bool { return r == '/' || r == '\\' }) {
		current = filepath.Join(current, part)
		info, err := os.Lstat(current)
		if err != nil {
			return err
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return errReceivedPreview
		}
	}
	return nil
}

// rejectSymlinkComponents repeats the check against the opened root so the relative
// path cannot introduce a link after the absolute-path authorization check.
func rejectSymlinkComponents(root *os.Root, rel string) error {
	clean := filepath.Clean(rel)
	current := "."
	for _, part := range strings.FieldsFunc(clean, func(r rune) bool { return r == '/' || r == '\\' }) {
		current = filepath.Join(current, part)
		info, err := root.Lstat(current)
		if err != nil {
			return err
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return errReceivedPreview
		}
	}
	return nil
}

func validPreviewContent(mime string, data []byte) bool {
	switch mime {
	case "image/png":
		return bytes.HasPrefix(data, []byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a})
	case "image/jpeg":
		return len(data) >= 3 && data[0] == 0xff && data[1] == 0xd8 && data[2] == 0xff
	case "image/gif":
		return bytes.HasPrefix(data, []byte("GIF87a")) || bytes.HasPrefix(data, []byte("GIF89a"))
	case "image/webp":
		return len(data) >= 12 && bytes.Equal(data[:4], []byte("RIFF")) && bytes.Equal(data[8:12], []byte("WEBP"))
	case "application/pdf":
		return bytes.HasPrefix(data, []byte("%PDF-"))
	case "video/mp4":
		return len(data) >= 12 && bytes.Equal(data[4:8], []byte("ftyp"))
	case "video/webm":
		return len(data) >= 4 && bytes.Equal(data[:4], []byte{0x1a, 0x45, 0xdf, 0xa3})
	case "audio/mpeg":
		return bytes.HasPrefix(data, []byte("ID3")) || len(data) >= 2 && data[0] == 0xff && data[1]&0xe0 == 0xe0
	case "audio/wav":
		return len(data) >= 12 && bytes.Equal(data[:4], []byte("RIFF")) && bytes.Equal(data[8:12], []byte("WAVE"))
	case "audio/ogg":
		return bytes.HasPrefix(data, []byte("OggS"))
	default:
		return false
	}
}
