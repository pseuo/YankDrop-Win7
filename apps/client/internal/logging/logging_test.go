package logging

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// 轮转的核心承诺：单文件超限后改名 .1，新写入继续进主文件，且最多保留 7 份。
func TestRotatingWriterRotates(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "test.log")
	w := newRotatingWriter(path)

	big := strings.Repeat("x", 64*1024) // 64KB/次，写 100 次 = 6.4 MB，必然触发轮转
	for i := 0; i < 100; i++ {
		if _, err := w.Write([]byte(big)); err != nil {
			t.Fatalf("write: %v", err)
		}
	}
	w.Close()

	if _, err := os.Stat(path + ".1"); err != nil {
		t.Fatalf("轮转后应存在 %s.1：%v", path, err)
	}
	// 主文件被重建，体积回到阈值以下
	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("主文件应存在：%v", err)
	}
	if info.Size() > maxLogBytes {
		t.Fatalf("主文件超出上限：%d > %d", info.Size(), maxLogBytes)
	}
}

// 打不开日志文件时必须静默退化为丢弃，绝不能 panic 或阻塞主流程。
func TestRotatingWriterBadPath(t *testing.T) {
	w := newRotatingWriter(filepath.Join(t.TempDir(), "no-such-dir", "sub", "test.log"))
	for i := 0; i < 3; i++ {
		if n, err := w.Write([]byte("hello")); err != nil || n != 5 {
			t.Fatalf("坏路径下的写入应静默成功，got n=%d err=%v", n, err)
		}
	}
}

// Init 之后日志应该同时进文件与 stderr；Close 后文件句柄必须释放，
// 否则 Windows 上 t.TempDir 清不掉（这是本项目踩过的真坑）。
func TestInitWritesRotatingFile(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("YANKDROP_CONFIG_DIR", dir)
	closeFn := Init()
	if closeFn == nil {
		t.Skip("无法建立日志文件（环境不允许），跳过")
	}
	Info("测试事件", "k", "v")
	Warn("告警事件")
	closeFn()
	Close()

	logDir := Dir()
	if logDir == "" {
		t.Fatal("Dir 不应为空")
	}
	b, err := os.ReadFile(filepath.Join(logDir, "yankdrop.log"))
	if err != nil {
		t.Fatalf("日志文件应存在：%v", err)
	}
	s := string(b)
	for _, want := range []string{"INFO 测试事件 k=v", "WARN 告警事件"} {
		if !strings.Contains(s, want) {
			t.Fatalf("日志里缺少 %q：%s", want, s)
		}
	}
}

// Debug 默认不输出（Info 起步），YANKDROP_LOG=debug 才开。
func TestLevelFromEnv(t *testing.T) {
	t.Setenv("YANKDROP_LOG", "")
	if got := levelFromEnv(); got != LevelInfo {
		t.Fatalf("默认级别 = %v, want Info", got)
	}
	t.Setenv("YANKDROP_LOG", "DEBUG")
	if got := levelFromEnv(); got != LevelDebug {
		t.Fatalf("debug 环境 = %v, want Debug", got)
	}
}

// 键值落单时不能 panic，也不能吞掉那个值。
func TestEmitToleratesOddArgs(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("YANKDROP_CONFIG_DIR", dir)
	closeFn := Init()
	defer func() { Close() }()
	if closeFn == nil {
		t.Skip("无法建立日志文件")
	}
	Error("怪参数", "k", "v", "孤儿")
	closeFn()
	b, _ := os.ReadFile(filepath.Join(Dir(), "yankdrop.log"))
	if !strings.Contains(string(b), "k=v 孤儿") {
		t.Fatalf("落单参数应被原样输出：%s", b)
	}
}
