package desktop

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDecodeSettingsPreservesSecret(t *testing.T) {
	cur := defaultSettings()
	cur.TransferPassphrase = "keep-secret"
	data, err := json.Marshal(SettingsDTO{DeviceName: "box", DestDir: t.TempDir(), Theme: "auto", Glass: "full", Language: LangZH})
	if err != nil {
		t.Fatal(err)
	}
	got, err := decodeSettings(data, cur)
	if err != nil {
		t.Fatal(err)
	}
	if got.TransferPassphrase != "keep-secret" {
		t.Fatalf("import must preserve existing secret, got %q", got.TransferPassphrase)
	}
}

func TestExportSettingsOmitsSecretsAndURLCredentials(t *testing.T) {
	path := filepath.Join(t.TempDir(), "backup.json")
	settings := defaultSettings()
	settings.TransferPassphrase = "secret-passphrase"
	settings.ServerURL = "https://user:password@example.test/api"
	if err := exportSettingsFile(path, settings); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	text := string(data)
	for _, forbidden := range []string{"secret-passphrase", "user:password"} {
		if strings.Contains(text, forbidden) {
			t.Fatalf("export contains secret %q", forbidden)
		}
	}
}

func TestImportSettingsAppliesAndPersists(t *testing.T) {
	t.Setenv("YANKDROP_CONFIG_DIR", t.TempDir())
	s := &Service{settings: defaultSettings()}
	s.settings.TransferPassphrase = "local-secret"
	path := filepath.Join(t.TempDir(), "settings.json")
	if err := os.WriteFile(path, []byte(`{"deviceName":"imported","transferPassphrase":"injected"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := importSettingsFile(path, s); err != nil {
		t.Fatal(err)
	}
	if got := loadSettings(); got.DeviceName != "imported" || got.TransferPassphrase != "local-secret" {
		t.Fatalf("导入没有统一落盘或覆盖了秘密：%+v", got)
	}
	if err := os.WriteFile(path, []byte(`{"listenPort":70000}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := importSettingsFile(path, s); err == nil {
		t.Fatal("应拒绝无效端口")
	}
	if s.GetSettings().ListenPort != 0 {
		t.Fatal("校验失败不应修改设置")
	}
}

func TestDecodeSettingsRejectsInvalidDocuments(t *testing.T) {
	for _, data := range []string{"null", "[]", "{} {}", `{"cleanupDays":-1}`, `{"theme":"unknown"}`, `{"driveDuration":"forever"}`} {
		if _, err := decodeSettings([]byte(data), defaultSettings()); err == nil {
			t.Fatalf("应拒绝 %s", data)
		}
	}
}

func TestDecodeSettingsRejectsUnknownFields(t *testing.T) {
	_, err := decodeSettings([]byte(`{"deviceName":"box","destDir":"C:/Inbox","theme":"auto","glass":"full","language":"zh","unknown":true}`), defaultSettings())
	if err == nil || !strings.Contains(err.Error(), "unknown") {
		t.Fatalf("expected unknown field error, got %v", err)
	}
}
