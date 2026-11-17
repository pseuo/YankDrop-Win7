package transfer

import (
	"context"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// TestBusyRejection 验证「接收端正忙时立刻回 error 帧」能被发送端正确解读。
//
// 这是这轮修的一个真实体验问题：旧实现让第二台设备排在 Accept 队列里，
// 发送端 5 秒拿不到 resume 就退化成「无续传、无确认」硬灌，大文件时看起来
// 完全像卡死。现在接收端读掉 manifest 后立刻回 error，发送端要能看到原因。
func TestBusyRejection(t *testing.T) {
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

	done := make(chan struct{})
	go func() {
		defer close(done)
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		conn, accErr := srv.Accept(ctx)
		if accErr != nil {
			return
		}
		conn.RejectBusy(ctx, "对方正在接收另一笔传输")
		conn.Close()
	}()

	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	_, sendErr := Send(ctx, srv.Addr(), []FileEntry{{Name: "a.txt", Path: f, Size: 5}}, nil)
	<-done

	if sendErr == nil {
		t.Fatal("忙碌时发送应该失败，实际成功了")
	}
	if !strings.Contains(sendErr.Error(), "另一笔") {
		t.Fatalf("错误里应带上忙碌原因，实际：%v", sendErr)
	}
}

// TestRateLimiter 验证节流器确实按累计字节推迟写入。
func TestRateLimiter(t *testing.T) {
	lim := newRateLimiter(10_000) // 10 KB/s
	start := time.Now()
	// 30 KB 在 10 KB/s 下至少要 3 秒；这里只推进两段并检查单调推迟，
	// 不做精确计时（CI 上会有抖动），只断言「确实被拖慢了」。
	lim.wait(10_000)
	if elapsed := time.Since(start); elapsed < 900*time.Millisecond {
		t.Fatalf("第一节应该被限速到约 1 秒，实际 %v", elapsed)
	}
	lim.wait(5_000)
	if elapsed := time.Since(start); elapsed < 1400*time.Millisecond {
		t.Fatalf("累计 1.5 万字节应至少 1.5 秒，实际 %v", elapsed)
	}
}

// TestUnlimitedRate 确认 bps=0 时完全不睡（默认路径不能被限速逻辑拖慢）。
func TestUnlimitedRate(t *testing.T) {
	if lim := newRateLimiter(0); lim != nil {
		t.Fatal("bps=0 时不应创建限速器")
	}
	start := time.Now()
	if lim := newRateLimiter(0); lim != nil {
		lim.wait(1 << 20)
	}
	if elapsed := time.Since(start); elapsed > 50*time.Millisecond {
		t.Fatalf("不限速时不应有等待，实际 %v", elapsed)
	}
}

// TestReceiveBusyKeepsListenerUsable 验证忙拒一笔之后监听仍然可用：
// 拒收走的是「读完清单再回帧」的完整路径，不能把连接状态搞坏。
func TestReceiveBusyKeepsListenerUsable(t *testing.T) {
	srv, err := Listen("127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = srv.Close() }()

	// 第一笔：忙拒。
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		if c, accErr := srv.Accept(ctx); accErr == nil {
			c.RejectBusy(ctx, "busy")
			c.Close()
		}
	}()
	ctx1, cancel1 := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel1()
	src := t.TempDir()
	f := filepath.Join(src, "x.bin")
	if err := os.WriteFile(f, []byte("payload"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := Send(ctx1, srv.Addr(), []FileEntry{{Name: "x.bin", Path: f, Size: 7}}, nil); err == nil {
		t.Fatal("第一笔应被拒")
	}

	// 第二笔：正常接收，证明监听没被前一笔拖坏。
	dst := t.TempDir()
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
		defer cancel()
		_, _ = srv.ReceiveWithOptions(ctx, dst, ReceiveOptions{}, nil)
	}()
	ctx2, cancel2 := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel2()
	if _, err := Send(ctx2, srv.Addr(), []FileEntry{{Name: "x.bin", Path: f, Size: 7}}, nil); err != nil {
		t.Fatalf("第二笔应成功，实际：%v", err)
	}
	if _, err := os.Stat(filepath.Join(dst, "x.bin")); err != nil {
		t.Fatalf("文件没落盘：%v", err)
	}

	_ = net.IPv4len // 保留 net 导入（地址解析在某些平台需要）
}
