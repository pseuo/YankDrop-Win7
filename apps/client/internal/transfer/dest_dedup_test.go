package transfer

import (
	"context"
	"path/filepath"
	"testing"
	"time"
)

// 分目录回调 + 内容去重一起生效：文件落进子目录；重复发第二份相同内容时不新增副本。
func TestReceiveWithOptionsDestDirAndDedup(t *testing.T) {
	srcDir := t.TempDir()
	dstDir := t.TempDir()

	path, wantSum := makeFile(t, srcDir, "hello.bin", 4096, 5)
	entry := []FileEntry{{Name: "hello.bin", Path: path, Size: 4096}}
	called := 0

	opts := ReceiveOptions{
		ConflictPolicy: ConflictRename,
		// 按「对端」分到固定子目录；这里不关心指纹值，只验证回调被用上。
		DestDir: func(peerFP, peerName string) string {
			called++
			return "from-peer"
		},
		Dedup: true,
	}

	// 第一笔：正常落盘子目录
	srv := startServer(t)
	type outcome struct {
		res Result
		err error
	}
	done := make(chan outcome, 1)
	go func() {
		res, err := srv.ReceiveWithOptions(context.Background(), dstDir, opts, nil)
		done <- outcome{res, err}
	}()
	time.Sleep(120 * time.Millisecond)
	if _, err := Send(context.Background(), srv.Addr(), entry, nil); err != nil {
		t.Fatalf("首次发送失败：%v", err)
	}
	first := <-done
	if first.err != nil {
		t.Fatalf("首次接收失败：%v", first.err)
	}
	if called == 0 {
		t.Fatal("DestDir 回调未被调用")
	}
	sub := filepath.Join(dstDir, "from-peer")
	landed := filepath.Join(sub, "hello.bin")
	if sum := shaOfFile(t, landed); sum != wantSum {
		t.Fatalf("文件未落进子目录或内容不符：%s", sum)
	}
	if first.res.Deduped != 0 {
		t.Fatalf("首次接收不应命中去重，得到 %d", first.res.Deduped)
	}

	// 关闭该 server，第二笔用新 server、同一个 dstDir，内容是同一份文件
	_ = srv.Close()
	srv2 := startServer(t)
	done2 := make(chan outcome, 1)
	go func() {
		res, err := srv2.ReceiveWithOptions(context.Background(), dstDir, opts, nil)
		done2 <- outcome{res, err}
	}()
	time.Sleep(120 * time.Millisecond)
	if _, err := Send(context.Background(), srv2.Addr(), entry, nil); err != nil {
		t.Fatalf("二次发送失败：%v", err)
	}
	second := <-done2
	if second.err != nil {
		t.Fatalf("二次接收失败：%v", second.err)
	}
	if second.res.Deduped != 1 {
		t.Fatalf("二次接收应命中去重 1 个，得到 %d", second.res.Deduped)
	}
	// 不能出现 report(2) 之类的重复副本
	if _, err := filepath.Glob(filepath.Join(sub, "hello*.bin")); err != nil {
		t.Fatal(err)
	}
	matches, _ := filepath.Glob(filepath.Join(sub, "hello*.bin"))
	if len(matches) != 1 {
		t.Fatalf("去重后子目录里应只有 1 份文件，得到 %v", matches)
	}
}
