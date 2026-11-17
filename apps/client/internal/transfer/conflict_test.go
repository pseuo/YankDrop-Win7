package transfer

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// sendWithPolicy 起一个接收端，用给定策略接收，同时发送指定文件。
func sendWithPolicy(t *testing.T, dstDir string, policy ConflictPolicy, files ...FileEntry) Result {
	t.Helper()
	srv := startServer(t)
	type outcome struct {
		res Result
		err error
	}
	done := make(chan outcome, 1)
	go func() {
		res, err := srv.ReceiveWithOptions(context.Background(), dstDir, ReceiveOptions{ConflictPolicy: policy}, nil)
		done <- outcome{res, err}
	}()
	time.Sleep(120 * time.Millisecond)

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if _, err := Send(ctx, srv.Addr(), files, nil); err != nil {
		t.Fatalf("Send: %v", err)
	}
	out := <-done
	if out.err != nil {
		t.Fatalf("Receive: %v", out.err)
	}
	return out.res
}

func TestConflictRenameDoesNotOverwrite(t *testing.T) {
	srcDir, dstDir := t.TempDir(), t.TempDir()
	path, _ := makeFile(t, srcDir, "report.pdf", 1024, 3)

	// 目标已存在一份内容不同的旧文件。
	old := filepath.Join(dstDir, "report.pdf")
	if err := os.WriteFile(old, []byte("OLD CONTENT"), 0o644); err != nil {
		t.Fatal(err)
	}

	res := sendWithPolicy(t, dstDir, ConflictRename, FileEntry{Name: "report.pdf", Path: path, Size: 1024})

	// 旧文件必须原封不动。
	if got, _ := os.ReadFile(old); string(got) != "OLD CONTENT" {
		t.Fatalf("rename 策略覆盖了已有文件，内容变成 %q", got)
	}
	// 新文件应落到 report (2).pdf。
	renamed := filepath.Join(dstDir, "report (2).pdf")
	if _, err := os.Stat(renamed); err != nil {
		t.Fatalf("应生成改名文件 %s: %v", renamed, err)
	}
	if len(res.SavedPaths) != 1 || res.SavedPaths[0] != renamed {
		t.Fatalf("SavedPaths 应记录实际落盘路径 %q，得到 %v", renamed, res.SavedPaths)
	}
}

func TestConflictRenameSequential(t *testing.T) {
	srcDir, dstDir := t.TempDir(), t.TempDir()
	path, _ := makeFile(t, srcDir, "a.txt", 512, 9)
	for _, name := range []string{"a.txt", "a (2).txt"} {
		if err := os.WriteFile(filepath.Join(dstDir, name), []byte("old"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	res := sendWithPolicy(t, dstDir, ConflictRename, FileEntry{Name: "a.txt", Path: path, Size: 512})
	want := filepath.Join(dstDir, "a (3).txt")
	if _, err := os.Stat(want); err != nil {
		t.Fatalf("第三次应落到 %s: %v", want, err)
	}
	if len(res.SavedPaths) != 1 || res.SavedPaths[0] != want {
		t.Fatalf("SavedPaths=%v, want [%s]", res.SavedPaths, want)
	}
}

func TestConflictOverwriteKeepsOriginalBehavior(t *testing.T) {
	srcDir, dstDir := t.TempDir(), t.TempDir()
	path, wantSum := makeFile(t, srcDir, "x.bin", 2048, 5)
	old := filepath.Join(dstDir, "x.bin")
	// 旧文件尺寸 >= 声明尺寸才不会触发断点续传，确认 overwrite 的纯覆盖语义。
	if err := os.WriteFile(old, make([]byte, 2048), 0o644); err != nil {
		t.Fatal(err)
	}
	sendWithPolicy(t, dstDir, ConflictOverwrite, FileEntry{Name: "x.bin", Path: path, Size: 2048})
	if got := shaOfFile(t, old); got != wantSum {
		t.Fatalf("overwrite 应覆盖为目标内容：got %s want %s", got, wantSum)
	}
}

func TestConflictSkipDoesNotSave(t *testing.T) {
	srcDir, dstDir := t.TempDir(), t.TempDir()
	path, _ := makeFile(t, srcDir, "keep.bin", 1024, 1)
	old := filepath.Join(dstDir, "keep.bin")
	if err := os.WriteFile(old, []byte("KEEP"), 0o644); err != nil {
		t.Fatal(err)
	}
	res := sendWithPolicy(t, dstDir, ConflictSkip, FileEntry{Name: "keep.bin", Path: path, Size: 1024})
	if got, _ := os.ReadFile(old); string(got) != "KEEP" {
		t.Fatalf("skip 不应覆盖已有文件，内容变成 %q", got)
	}
	if len(res.SavedPaths) != 0 {
		t.Fatalf("skip 不应有落盘路径，得到 %v", res.SavedPaths)
	}
}
