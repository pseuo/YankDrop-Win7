package transfer

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// TestRejectReason 钉住「接收端用 RejectReason 主动拒收」这条路径。
//
// 为什么值得单独测：每日配额用尽时，上一版把 MaxBytes 设成 0 来表达拒绝，
// 而 0 的语义是「不限」——配额永远不会生效，且没有任何报错。这个用例保证
// 「拒绝」是一个独立信号，而不是靠某个数值的边界含义。
func TestRejectReason(t *testing.T) {
	srv, err := Listen("127.0.0.1:0")
	if err != nil {
		t.Fatalf("监听失败：%v", err)
	}
	defer func() { _ = srv.Close() }()

	src := t.TempDir()
	f := filepath.Join(src, "a.txt")
	if err := os.WriteFile(f, []byte("hello"), 0o600); err != nil {
		t.Fatal(err)
	}
	dst := t.TempDir()

	done := make(chan struct{})
	go func() {
		defer close(done)
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		conn, accErr := srv.Accept(ctx)
		if accErr != nil {
			return
		}
		defer conn.Close()
		_, _ = conn.ReceiveWithOptions(ctx, dst, ReceiveOptions{RejectReason: "今天的接收额度已经用完了"}, nil)
	}()

	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	_, sendErr := Send(ctx, srv.Addr(), []FileEntry{{Name: "a.txt", Path: f, Size: 5}}, nil)
	<-done

	if sendErr == nil {
		t.Fatal("被拒收时发送应失败，实际成功")
	}
	if !strings.Contains(sendErr.Error(), "额度") {
		t.Fatalf("错误里应带上拒收原因，实际：%v", sendErr)
	}
	// 拒收绝不能落盘：连 .ydpart 都不该留下。
	entries, _ := os.ReadDir(dst)
	if len(entries) != 0 {
		t.Fatalf("拒收后目标目录应为空，实际有 %d 个文件", len(entries))
	}
}
