package config

import (
	"os"
	"path/filepath"
	"testing"
)

func TestDirUsesExplicitOverride(t *testing.T) {
	want := filepath.Join(t.TempDir(), "portable-data")
	t.Setenv(configEnv, want)
	t.Setenv(portableEnv, "1")
	got, err := Dir()
	if err != nil {
		t.Fatal(err)
	}
	if got != want {
		t.Fatalf("目录覆盖应优先：got %q, want %q", got, want)
	}
	if _, err := os.Stat(got); !os.IsNotExist(err) {
		t.Fatal("解析路径不应自动创建或迁移文件")
	}
}

func TestPortableEnvUsesExecutableDirectory(t *testing.T) {
	t.Setenv(configEnv, "")
	t.Setenv(portableEnv, "1")
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	got, err := Dir()
	if err != nil {
		t.Fatal(err)
	}
	want := filepath.Join(filepath.Dir(exe), "yankdrop")
	if got != want {
		t.Fatalf("便携数据应在程序目录：got %q, want %q", got, want)
	}
}

func TestDefaultDirectoryRemainsUnchanged(t *testing.T) {
	t.Setenv(configEnv, "")
	t.Setenv(portableEnv, "")
	t.Setenv("APPDATA", t.TempDir())
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	base, err := os.UserConfigDir()
	if err != nil {
		t.Fatal(err)
	}
	got, err := Dir()
	if err != nil {
		t.Fatal(err)
	}
	if got != filepath.Join(base, "yankdrop") {
		t.Fatalf("默认目录变化：%q", got)
	}
}
