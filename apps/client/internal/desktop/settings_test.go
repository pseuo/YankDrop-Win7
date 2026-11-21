package desktop

import (
	"os"
	"path/filepath"
	"testing"
)

func TestSettingsRoundTrip(t *testing.T) {
	// 把用户配置目录指到临时目录，隔离真实环境。
	tmp := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", tmp) // Linux/macOS 分支
	t.Setenv("APPDATA", tmp)         // Windows 分支

	d := defaultSettings()
	want := SettingsDTO{
		DeviceName:      "我的暗夜笔记本",
		DestDir:         filepath.Join(tmp, "Inbox"),
		Theme:           "light",
		Glass:           "static",
		Autostart:       true,
		ConflictPolicy:  d.ConflictPolicy, // 新增字段会回填默认值
		MinimizeToTray:  d.MinimizeToTray,
		NotifyOnReceive: d.NotifyOnReceive,
		Language:        d.Language,
		// v0.6+ 的安全/成本类字段必须往返一致：这些曾因 loadSettings 漏读而在
		// 重启后静默回退。全部设非默认值，确保「写了就能读回来」被测试钉死。
		TrustedOnly:     true,
		DailyQuotaMB:    512,
		SpeedLimitMBps:  20,
		LanShareEnabled: true,
		LanSharePort:    47891,
		HotkeyEnabled:   true,
		AutoUpdate:      true,
		AutoRules: AutoRulesDTO{
			Enabled: true, TrustedAutoAccept: true,
			AutoAcceptExts: ".pdf, .txt", AutoRejectExts: ".exe", BlockText: true,
		},
		// 定时勿扰：跨零点时段必须原样往返（loadSettings 的「键存在才覆盖」
		// 对结构体字段同样适用，漏读就会在重启后静默回到关闭）。
		QuietHours: QuietHoursDTO{Enabled: true, Start: "22:30", End: "07:00"},
	}
	if err := persistSettings(want); err != nil {
		t.Fatalf("persistSettings: %v", err)
	}
	got := loadSettings()
	if got != want {
		t.Fatalf("loadSettings 往返不一致：got %+v, want %+v", got, want)
	}
}

func TestLoadSettingsFallsBackOnCorruptFile(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", tmp)
	t.Setenv("APPDATA", tmp)

	p, err := settingsPath()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte("{not json"), 0o600); err != nil {
		t.Fatal(err)
	}

	got := loadSettings()
	if got.DeviceName == "" || got.DestDir == "" || got.Theme == "" || got.Glass == "" {
		t.Fatalf("损坏配置应回落默认值，得到 %+v", got)
	}
}

func TestSetSettingsTrimsAndPersists(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", tmp)
	t.Setenv("APPDATA", tmp)

	s := &Service{settings: defaultSettings()}
	if err := s.SetSettings(SettingsDTO{DeviceName: "  空格名字  ", DestDir: "/tmp/in", Theme: "dark", Glass: "full"}); err != nil {
		t.Fatalf("SetSettings: %v", err)
	}
	if s.settings.DeviceName != "空格名字" {
		t.Fatalf("设备名应去空白，得到 %q", s.settings.DeviceName)
	}
	if got := loadSettings().DeviceName; got != "空格名字" {
		t.Fatalf("SetSettings 应落盘，读回得到 %q", got)
	}
	if err := s.SetSettings(SettingsDTO{DeviceName: "   "}); err == nil {
		t.Fatal("空白设备名应被拒绝")
	}
}

// 语言必须落盘并在重启后仍然生效；未知值不能把界面切成第三种语言。
func TestLanguagePersistsAndRejectsUnknown(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", tmp)
	t.Setenv("APPDATA", tmp)

	s := &Service{settings: defaultSettings()}
	if s.settings.Language != LangZH {
		t.Fatalf("默认语言应为中文，得到 %q", s.settings.Language)
	}

	if err := s.SetSettings(SettingsDTO{DeviceName: "en-box", DestDir: "/tmp/in", Theme: "dark", Glass: "full", Language: LangEN}); err != nil {
		t.Fatalf("SetSettings: %v", err)
	}
	if got := loadSettings().Language; got != LangEN {
		t.Fatalf("语言应落盘为 en，读回得到 %q", got)
	}

	// 未知语言值：保持当前语言，而不是写进磁盘变成「无语言」。
	if err := s.SetSettings(SettingsDTO{DeviceName: "en-box", Language: "fr"}); err != nil {
		t.Fatalf("SetSettings: %v", err)
	}
	if s.settings.Language != LangEN {
		t.Fatalf("未知语言应保持当前值 en，得到 %q", s.settings.Language)
	}
}

// 老版本的配置文件没有 language 键，升级后必须是中文而不是空字符串。
func TestLanguageDefaultsOnLegacyConfig(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", tmp)
	t.Setenv("APPDATA", tmp)

	p, err := settingsPath()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	legacy := `{"deviceName":"旧机器","theme":"dark","glass":"full"}`
	if err := os.WriteFile(p, []byte(legacy), 0o600); err != nil {
		t.Fatal(err)
	}

	if got := loadSettings().Language; got != LangZH {
		t.Fatalf("老配置应默认中文，得到 %q", got)
	}
}

// 启用但时刻非法的定时勿扰必须整体丢弃：一个随机生效的拒收时段比没有
// 这个功能更糟。回落到默认关闭，而不是部分保留。
func TestLoadSettingsDropsInvalidQuietHours(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", tmp)
	t.Setenv("APPDATA", tmp)

	p, err := settingsPath()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	bad := `{"deviceName":"x","theme":"dark","glass":"full","quietHours":{"enabled":true,"start":"9pm","end":"11:00"}}`
	if err := os.WriteFile(p, []byte(bad), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := loadSettings().QuietHours; got.Enabled {
		t.Fatalf("非法时刻的定时勿扰应回落关闭，得到 %+v", got)
	}
}
