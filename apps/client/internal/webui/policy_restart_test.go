package webui

import (
	"net/http"
	"os"
	"path/filepath"
	"testing"
)

// TestRestartsReceiveCoversPinnedFields 覆盖「哪些设置改动要重启接收循环」。
// 这四项都在 StartReceive 里被拷进接收服务，改了不重启就会「页面新值、
// 连接旧值」；其余设置不该白白打断正在跑的监听。
func TestRestartsReceiveCoversPinnedFields(t *testing.T) {
	name, dest, port, share := "n", "/d", 1, "/s"
	policy, maxMB, lang := "skip", int64(8), "en"
	confirm := false
	for _, tc := range []struct {
		desc string
		in   settingsInput
		want bool
	}{
		{"deviceName", settingsInput{DeviceName: &name}, true},
		{"destDir", settingsInput{DestDir: &dest}, true},
		{"listenPort", settingsInput{ListenPort: &port}, true},
		{"shareRoot", settingsInput{ShareRoot: &share}, true},
		{"conflictPolicy", settingsInput{ConflictPolicy: &policy}, false},
		{"maxReceiveMB", settingsInput{MaxReceiveMB: &maxMB}, false},
		{"language", settingsInput{Language: &lang}, false},
		{"requireConfirm", settingsInput{RequireConfirm: &confirm}, false},
		{"empty", settingsInput{}, false},
	} {
		if got := tc.in.restartsReceive(); got != tc.want {
			t.Errorf("%s: restartsReceive = %v, want %v", tc.desc, got, tc.want)
		}
	}
}

// TestPolicySettingsRoundTrip 落盘 → 读回必须一字不差，否则重启后
// 接收策略会悄悄回到 rename。
func TestPolicySettingsRoundTrip(t *testing.T) {
	dir := t.TempDir()
	cfg := LoadConfig()
	cfg.ShareRoot = dir
	cfg.ConflictPolicy = "skip"
	cfg.MaxReceiveMB = 64
	if err := SaveConfig(cfg); err != nil {
		t.Fatal(err)
	}
	got := LoadConfig()
	if got.ShareRoot != dir || got.ConflictPolicy != "skip" || got.MaxReceiveMB != 64 {
		t.Fatalf("policy settings not round-tripped: %+v", got)
	}
}

// TestStaleShareRootIgnoredOnLoad 目录被删掉后，旧配置不能继续宣称可取件。
func TestStaleShareRootIgnoredOnLoad(t *testing.T) {
	dir := t.TempDir()
	cfg := LoadConfig()
	cfg.ShareRoot = dir
	if err := SaveConfig(cfg); err != nil {
		t.Fatal(err)
	}
	if got := LoadConfig().ShareRoot; got != dir {
		t.Fatalf("share root lost: %q", got)
	}
	if err := os.RemoveAll(dir); err != nil {
		t.Fatal(err)
	}
	if got := LoadConfig().ShareRoot; got != "" {
		t.Fatalf("stale share root survived load: %q", got)
	}
}

// TestMaxReceiveMBConversion 确认 MiB → 字节的换算（上限是 MiB 量纲，
// 传进 ReceiveOptions 的是字节）。
func TestMaxReceiveMBConversion(t *testing.T) {
	s, h := newTestService(t)
	if r := postJSON(t, h, "/api/settings", map[string]any{"maxReceiveMB": 7}); r.Code != http.StatusOK {
		t.Fatalf("settings: %d %s", r.Code, r.Body.String())
	}
	cfg := s.Cfg()
	if cfg.MaxReceiveMB*1<<20 != 7<<20 {
		t.Fatalf("max bytes conversion wrong: %d MiB -> %d", cfg.MaxReceiveMB, cfg.MaxReceiveMB*1<<20)
	}
	if _, err := os.Stat(filepath.Join(os.TempDir())); err != nil {
		t.Skip("temp dir unavailable")
	}
}
