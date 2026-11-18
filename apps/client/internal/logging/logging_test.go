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
