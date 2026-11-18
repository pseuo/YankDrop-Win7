package desktop

// 剪贴板截图直发：前端往文本框 Ctrl+V 一张图片，走这里落成本地临时文件，
// 再进待传清单按普通文件发送——复用现有通道（校验、进度、历史），协议零新增。
//
// 为什么不直接读 Win32 剪贴板位图：前端 paste 事件天然拿得到图像 Blob，
// 浏览器沙箱里就能转 base64，后端只管落盘；省掉 DIB→PNG 的解析与
// Windows 专属 API，路径在 macOS/Linux 上同样成立。

import (
	"encoding/base64"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// SaveImageFile 把一张图片（base64 或 dataURL）写到临时目录，返回待传清单项。
func (s *Service) SaveImageFile(name, b64 string) (*FileDTO, error) {
	b64 = strings.TrimSpace(b64)
	if b64 == "" {
		return nil, errCode(ErrCodeNoFiles)
	}
	// 兼容 dataURL（data:image/png;base64,xxxx）：只取最后一段
	if strings.HasPrefix(b64, "data:") {
		if i := strings.LastIndex(b64, ","); i >= 0 {
			b64 = b64[i+1:]
		}
	}
	data, err := base64.StdEncoding.DecodeString(b64)
	if err != nil {
		slog.Error("粘贴图片解码失败", "err", err, "b64Len", len(b64))
		return nil, errCodeDetail(ErrCodeNoFiles, "bad base64: "+err.Error())
	}

	// 真实字节说了算：扩展名可以骗人，Content-Type 不能
	ext := ".png"
	switch http.DetectContentType(data) {
	case "image/jpeg":
		ext = ".jpg"
	case "image/gif":
		ext = ".gif"
	case "image/webp":
		ext = ".webp"
	case "image/bmp":
		ext = ".bmp"
	}

	// 文件名只取末段并洗掉 Windows 非法字符，防路径穿越；
	// 前端拼的名字里带着本地化时刻的冒号（11/18 14:33:32），
	// 不洗一遍在 Windows 上就是「文件名语法不正确」。
	// 缺省按时间生成，重名直接覆盖（临时目录里无所谓）。
	name = safeFileNameExt(name, "")
	if name == "" {
		name = time.Now().Format("2006-01-02 15-04-05")
	}
	if !strings.HasSuffix(strings.ToLower(name), ext) {
		name += ext
	}

	dir, err := pasteImageDir()
	if err != nil {
		slog.Error("粘贴图片落盘失败", "err", err)
		return nil, err
	}
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, data, 0o644); err != nil {
		// 文件名非法时 Windows 报的是「文件名语法不正确」，
		// 不记日志的话，界面上只会看到一句没头没尾的「粘贴图片失败」。
		slog.Error("粘贴图片落盘失败", "err", err, "path", path)
		return nil, err
	}
	slog.Info("粘贴图片已落盘", "name", name, "size", len(data))
	return &FileDTO{Name: name, Path: path, Size: int64(len(data))}, nil
}

// pasteImageDir 粘贴图片的暂存目录：系统临时目录下的固定子目录，
// 重启系统自然清空，不进用户的下载目录。
func pasteImageDir() (string, error) {
	dir := filepath.Join(os.TempDir(), "yankdrop-paste")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", err
	}
	return dir, nil
}
