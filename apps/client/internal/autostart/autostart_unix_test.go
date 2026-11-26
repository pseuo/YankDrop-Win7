//go:build !windows

package autostart

// 非 Windows 的启动项内容测试：.desktop 的 %% 转义与 plist 的 XML 转义。
// 这两条都不是「好看」问题——写错就是启动项静默失效。

import (
	"strings"
	"testing"
)

// TestDesktopEntryEscapesPercent 锁住 .desktop 规范里的 %% 转义：
// 不转义的话，路径里一个 % 就会被当成字段码，启动项直接失效。
func TestDesktopEntryEscapesPercent(t *testing.T) {
	body := desktopEntry("/opt/100%/yankdrop", ModeMinimized)
	if !strings.Contains(body, `Exec="/opt/100%%/yankdrop" ui --minimized`) {
		t.Fatalf("百分号未按规范转义：\n%s", body)
	}
	if !strings.Contains(body, "X-GNOME-Autostart-enabled=true") {
		t.Fatalf("缺少自启标记：\n%s", body)
	}
}

// TestLaunchAgentEscapesXML 锁住 plist 的 XML 转义：
// 路径里的 & 不转义会让 plist 解析失败，LaunchAgent 静默不生效。
func TestLaunchAgentEscapesXML(t *testing.T) {
	body := launchAgent(`/Applications/A&B/yankdrop`, ModeSilent)
	if !strings.Contains(body, "<string>/Applications/A&amp;B/yankdrop</string>") {
		t.Fatalf("XML 特殊字符未转义：\n%s", body)
	}
	if !strings.Contains(body, "<string>--silent</string>") {
		t.Fatalf("参数应逐项进 ProgramArguments：\n%s", body)
	}
	if !strings.Contains(body, "<key>RunAtLoad</key><true/>") {
		t.Fatalf("缺少 RunAtLoad：\n%s", body)
	}
}
