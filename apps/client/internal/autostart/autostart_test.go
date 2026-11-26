package autostart

// 自启动的单元测试。注册表写入本身不进单测（会污染开发机），
// 这里锁的是「命令行长什么样」——路径带空格、参数形态、未知值收敛。

import (
	"strings"
	"testing"
)

func TestModeArgs(t *testing.T) {
	cases := []struct {
		mode Mode
		want string
	}{
		{ModeNormal, "ui"},
		{ModeMinimized, "ui --minimized"},
		{ModeSilent, "ui --silent"},
	}
	for _, c := range cases {
		if got := strings.Join(c.mode.Args(), " "); got != c.want {
			t.Errorf("%s 的参数 = %q，期望 %q", c.mode, got, c.want)
		}
	}
}

func TestCommandLineQuotesExe(t *testing.T) {
	// 路径带空格是最容易踩的坑：不带引号的话，开机时 Windows 会去
	// 找 C:\Program.exe，弹一个「找不到文件」的框。
	got := commandLine(`C:\Program Files\YankDrop\yankdrop.exe`, ModeSilent)
	want := `"C:\Program Files\YankDrop\yankdrop.exe" ui --silent`
	if got != want {
		t.Fatalf("命令行 = %q，期望 %q", got, want)
	}
}

func TestCommandLineNormalHasNoExtraArgs(t *testing.T) {
	got := commandLine(`C:\yankdrop.exe`, ModeNormal)
	if got != `"C:\yankdrop.exe" ui` {
		t.Fatalf("普通形态不该带多余参数：%q", got)
	}
}

func TestNormalize(t *testing.T) {
	cases := map[string]Mode{
		"":          ModeMinimized,
		"normal":    ModeNormal,
		"  NORMAL ": ModeNormal,
		"minimized": ModeMinimized,
		"silent":    ModeSilent,
		"Silent":    ModeSilent,
		"bogus":     ModeMinimized,
	}
	for in, want := range cases {
		if got := Normalize(in); got != want {
			t.Errorf("Normalize(%q) = %q，期望 %q", in, got, want)
		}
	}
}

func TestValid(t *testing.T) {
	for _, v := range []string{"", "normal", "minimized", "silent", "SILENT"} {
		if !Valid(v) {
			t.Errorf("%q 应合法", v)
		}
	}
	for _, v := range []string{"quiet", "true", "1", "max"} {
		if Valid(v) {
			t.Errorf("%q 不该合法", v)
		}
	}
}
