//go:build !windows

package autostart

// 非 Windows：写 XDG autostart 的 .desktop 文件（Linux 桌面）或
// LaunchAgent（macOS）。没有桌面环境时返回 ErrUnsupported，
// 让调用方给出一句「这个平台请用系统服务」而不是假装成功。

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

const desktopFileName = "yankdrop.desktop"

// launchAgentID 是 macOS LaunchAgent 的标签。
const launchAgentID = "com.yankdrop.client"

// Enabled 报告自启动是否已设置。
func Enabled() (bool, error) {
	p, err := entryPath()
	if err != nil {
		return false, err
	}
	_, statErr := os.Stat(p)
	if statErr != nil {
		if os.IsNotExist(statErr) {
			return false, nil
		}
		return false, statErr
	}
	return true, nil
}

// entryPath 返回该平台的启动项文件路径。
func entryPath() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return "", errors.New("无法确定用户主目录")
	}
	switch runtime.GOOS {
	case "darwin":
		return filepath.Join(home, "Library", "LaunchAgents", launchAgentID+".plist"), nil
	case "linux", "freebsd", "openbsd", "netbsd":
		base := strings.TrimSpace(os.Getenv("XDG_CONFIG_HOME"))
		if base == "" {
			base = filepath.Join(home, ".config")
		}
		return filepath.Join(base, "autostart", desktopFileName), nil
	default:
		return "", ErrUnsupported
	}
}

// Enable 写入启动项。
func Enable(exe string, mode Mode) error {
	if exe == "" {
		return errors.New("可执行文件路径为空")
	}
	p, err := entryPath()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return err
	}
	body := desktopEntry(exe, mode)
	if runtime.GOOS == "darwin" {
		body = launchAgent(exe, mode)
	}
	// 0600：这是用户自己的启动项，没必要让同机其他账户读到路径。
	return os.WriteFile(p, []byte(body), 0o600)
}

// Disable 删除启动项。本来就没有也算成功。
func Disable() error {
	p, err := entryPath()
	if err != nil {
		return err
	}
	if err := os.Remove(p); err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}

// desktopEntry 生成 .desktop 内容。Exec 行里 % 要转义成 %%（桌面条目
// 规范），否则含 % 的路径会被当成字段码。
func desktopEntry(exe string, mode Mode) string {
	exec := commandLine(exe, mode)
	exec = strings.ReplaceAll(exec, "%", "%%")
	return fmt.Sprintf(`[Desktop Entry]
Type=Application
Name=YankDrop
Comment=LAN file transfer client
Exec=%s
Terminal=false
X-GNOME-Autostart-enabled=true
`, exec)
}

// launchAgent 生成 macOS plist。用 ProgramArguments 数组逐项传参，
// 绕开 shell 引号的所有麻烦。
func launchAgent(exe string, mode Mode) string {
	args := append([]string{exe}, mode.Args()...)
	var b strings.Builder
	b.WriteString(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>` + launchAgentID + `</string>
  <key>ProgramArguments</key>
  <array>
`)
	for _, a := range args {
		b.WriteString("    <string>" + xmlEscape(a) + "</string>\n")
	}
	b.WriteString(`  </array>
  <key>RunAtLoad</key><true/>
</dict>
</plist>
`)
	return b.String()
}

// xmlEscape 转义 XML 特殊字符（路径里可能出现 & 或引号）。
func xmlEscape(s string) string {
	r := strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", `"`, "&quot;", "'", "&apos;")
	return r.Replace(s)
}
