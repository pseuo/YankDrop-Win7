// Package desktop —— 系统集成杂项（RevealPath/CopyText/AppInfo/emit/小工具）。
// 从 service.go 拆出（同包，纯代码搬移）。
package desktop

import (
	"fmt"
	"log/slog"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/yankdrop/client/internal/crash"
	"github.com/yankdrop/client/internal/discovery"
	"github.com/yankdrop/client/internal/transfer"
)

/* ───────────────────────── 系统集成 ───────────────────────── */

// RevealPath 在文件管理器里定位一个文件或打开一个目录。
func (s *Service) RevealPath(path string) error {
	if strings.TrimSpace(path) == "" {
		return errCode(ErrCodePathEmpty)
	}
	return revealInFileManager(path)
}

// CopyText 写系统剪贴板（记录页「复制路径」用）。
func (s *Service) CopyText(text string) error {
	if s.app == nil {
		return errCode(ErrCodeNotReady)
	}
	if !s.app.Clipboard.SetText(text) {
		return errCodeDetail(ErrCodeNotReady, "clipboard")
	}
	return nil
}

// OpenPendingText 处理外部唤起携带来的文本（yankdrop://send?text=…）：
// 主窗口叫到前台，把文本推给前端预填进发送页。
// URL 协议是给脚本 / 其他工具用的「一键发文本」入口；
// 选设备这一步仍然交给用户，不替他做决定。
func (s *Service) OpenPendingText(text string) {
	s.ShowMainWindow()
	s.emit(EventPendingText, map[string]string{"text": text})
}

// GetAppInfo 给前端提供版本与指纹，避免前端硬编码版本号。
func (s *Service) GetAppInfo() AppInfoDTO {
	return AppInfoDTO{
		Version:      CurrentVersion,
		Protocol:     discovery.ProtocolVersion,
		Fingerprint:  transfer.CertificateFingerprint(),
		ShortCode:    transfer.ShortFingerprint(transfer.CertificateFingerprint()),
		Platform:     runtime.GOOS,
		PeerTTLSec:   int(discovery.PeerTTL / time.Second),
		PartFileLife: int(partFileTTL / (24 * time.Hour)),
	}
}

/* ───────────────────────── 辅助 ───────────────────────── */

func (s *Service) emit(name string, data any) {
	if s.app != nil {
		s.app.Event.Emit(name, data)
	} else {
		/**
		 * app 未就绪时事件只能被静默丢弃——这在「启动早期」是正常的，
		 * 但如果是持续出现（例如弹层回调在窗口创建前触发），前端就永远
		 * 收不到。落一条 Debug 日志，排障时至少能回答「事件发了吗」。
		 */
		slog.Debug("事件丢弃（app 未就绪）", "event", name)
	}
	// 传输记录变化后，异步重算设备活跃度并推一帧设备快照。
	// 异步是为了避免某些调用点持着 s.mu 时触发这里的锁，造成自锁。
	if name == EventRecordsChanged {
		crash.Guard("peer-stats", func() {
			s.refreshPeerStats()
			s.refreshPeersAliases()
		})
	}
}

func defaultName() string {
	if h, err := os.Hostname(); err == nil && h != "" {
		return h
	}
	return "yankdrop"
}

func sanitizeInstance(s string) string {
	s = strings.ReplaceAll(s, " ", "-")
	s = strings.Map(func(r rune) rune {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') ||
			(r >= '0' && r <= '9') || r == '-' || r == '_' {
			return r
		}
		return '-'
	}, s)
	if s == "" {
		return "yankdrop"
	}
	if len(s) > 40 {
		s = s[:40]
	}
	return s
}

// firstSavedName 从落盘路径里取第一个文件名，用于通知里展示。
func firstSavedName(paths []string) string {
	if len(paths) == 0 {
		return ""
	}
	return filepath.Base(paths[0])
}

// peerLabel 给历史记录生成一个可读的对端标识。
func peerLabel(name, fp string) string {
	if name != "" {
		return name
	}
	if fp != "" {
		return "指纹 " + transfer.ShortFingerprint(fp)
	}
	return "未知设备"
}

func portFromAddr(addr string) int {
	_, port, err := net.SplitHostPort(addr)
	if err != nil {
		return 0
	}
	var p int
	if _, err := fmt.Sscanf(port, "%d", &p); err != nil {
		return 0
	}
	return p
}
