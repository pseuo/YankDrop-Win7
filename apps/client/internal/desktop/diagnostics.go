package desktop

// 一键诊断包：把排障所需的信息打包成一个本地文本文件，用户可自愿发给支持者。
// 严格遵循「零上报」：只写本地文件，客户端绝不主动上传任何内容。
// 脱敏：不写收件目录的绝对路径、不写任何传输文件名/文件路径、不写服务端凭据。

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/yankdrop/client/internal/config"
	"github.com/yankdrop/client/internal/transfer"
)

// ExportDiagnostics 生成诊断报告，返回文件路径供前端「打开所在位置」。
func (s *Service) ExportDiagnostics() (string, error) {
	lang := s.currentLang()

	s.mu.Lock()
	set := s.settings
	receiving := s.receiving
	peers := len(s.peers)
	s.mu.Unlock()

	var b strings.Builder
	b.WriteString("YankDrop diagnostics\n")
	b.WriteString("====================\n")
	fmt.Fprintf(&b, "generated_at: %s\n", time.Now().Format(time.RFC3339))
	fmt.Fprintf(&b, "version: %s\n", CurrentVersion)
	fmt.Fprintf(&b, "protocol: %s\n", "1")
	fmt.Fprintf(&b, "platform: %s %s\n", runtime.GOOS, runtime.GOARCH)
	fmt.Fprintf(&b, "device_name: %s\n", set.DeviceName)
	fmt.Fprintf(&b, "language: %s\n", set.Language)
	fmt.Fprintf(&b, "receiving: %t\n", receiving)
	fmt.Fprintf(&b, "known_peers: %d\n", peers)
	fmt.Fprintf(&b, "listen_port: %d\n", set.ListenPort)
	fmt.Fprintf(&b, "server_configured: %t\n", strings.TrimSpace(set.ServerURL) != "")
	fmt.Fprintf(&b, "short_code: %s\n", transfer.ShortFingerprint(transfer.CertificateFingerprint()))
	b.WriteString("\n[settings]\n")
	fmt.Fprintf(&b, "theme=%s glass=%s conflict=%s\n", set.Theme, set.Glass, set.ConflictPolicy)
	fmt.Fprintf(&b, "require_confirm=%t trusted_only=%t min_to_tray=%t notify=%t autostart=%t\n",
		set.RequireConfirm, set.TrustedOnly, set.MinimizeToTray, set.NotifyOnReceive, set.Autostart)
	fmt.Fprintf(&b, "max_receive_mb=%d daily_quota_mb=%d speed_limit_mbps=%d cleanup_days=%d\n",
		set.MaxReceiveMB, set.DailyQuotaMB, set.SpeedLimitMBps, set.CleanupDays)
	fmt.Fprintf(&b, "per_device_dir=%t dedup=%t lan_share=%t hotkey=%t auto_update=%t\n",
		set.PerDeviceDir, set.DedupOnReceive, set.LanShareEnabled, set.HotkeyEnabled, set.AutoUpdate)
	// 以下为主动排障开关状态，均不含隐私数据
	fmt.Fprintf(&b, "lan_share_port=%d preferred_interface=%s\n", set.LanSharePort, set.PreferredInterface)

	b.WriteString("\n[self-check]\n")
	for _, c := range s.SelfCheck() {
		fmt.Fprintf(&b, "- [%s] %s: %s\n", c.Status, c.ID, c.Detail)
	}

	b.WriteString("\n[history-summary]\n")
	hist := loadHistory()
	okCount, failCount := 0, 0
	var lastTS int64
	for _, h := range hist {
		if h.OK {
			okCount++
		} else {
			failCount++
		}
		if h.Time > lastTS {
			lastTS = h.Time
		}
	}
	fmt.Fprintf(&b, "records=%d ok=%d failed=%d last_time=%s\n",
		len(hist), okCount, failCount, time.Unix(lastTS, 0).Format(time.RFC3339))

	// 落盘到用户配置目录，文件名带时间戳避免覆盖。
	base, err := config.Dir()
	if err != nil {
		return "", err
	}
	dir := filepath.Join(base, "diagnostics")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	name := fmt.Sprintf("yankdrop-diag-%s.txt", time.Now().Format("20060102-150405"))
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, []byte(b.String()), 0o600); err != nil {
		return "", err
	}
	s.emit(EventToast, msg(lang,
		"诊断报告已导出（不含文件名与目录路径）：", "Diagnostics exported (no file names or paths): ")+p)
	return p, nil
}
