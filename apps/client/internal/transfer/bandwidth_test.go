package transfer

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// 多个等待者必须分享一份速率，不能每个调用者各拿一份额度。
func TestBandwidthLimiterSharedRate(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	lim := NewBandwidthLimiter(1000)
	start := time.Now()
	done := make(chan error, 2)
	for i := 0; i < 2; i++ {
		go func() { done <- lim.Wait(ctx, 600) }()
	}
	for i := 0; i < 2; i++ {
		if err := <-done; err != nil {
			t.Fatal(err)
		}
	}
	if elapsed := time.Since(start); elapsed < 1050*time.Millisecond {
		t.Fatalf("两份 600 字节共用 1000 B/s，应耗时约 1.2s，实际 %v", elapsed)
	}
}

func TestBandwidthLimiterHotUpdate(t *testing.T) {
	t.Parallel()
	t.Run("increase", func(t *testing.T) {
		lim := NewBandwidthLimiter(1)
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		done := make(chan error, 1)
		go func() { done <- lim.Wait(ctx, 600) }()
		time.Sleep(60 * time.Millisecond)
		start := time.Now()
		lim.SetRate(6000)
		if err := <-done; err != nil {
			t.Fatal(err)
		}
		if elapsed := time.Since(start); elapsed > time.Second {
			t.Fatalf("升速未及时唤醒等待者：%v", elapsed)
		}
		if got := lim.Rate(); got != 6000 {
			t.Fatalf("Rate = %d，期望 6000", got)
		}
	})
	t.Run("decrease", func(t *testing.T) {
		lim := NewBandwidthLimiter(2000)
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		done := make(chan error, 1)
		go func() { done <- lim.Wait(ctx, 600) }()
		time.Sleep(60 * time.Millisecond)
		lim.SetRate(1)
		select {
		case err := <-done:
			t.Fatalf("降到 1 B/s 后不应按旧速率完成：%v", err)
		case <-time.After(450 * time.Millisecond):
		}
		lim.SetRate(0)
		if err := <-done; err != nil {
			t.Fatal(err)
		}
	})
}

func TestBandwidthLimiterUnlimitedWakesAll(t *testing.T) {
	t.Parallel()
	var zero BandwidthLimiter
	var nilLimiter *BandwidthLimiter
	for _, lim := range []*BandwidthLimiter{&zero, nilLimiter, NewBandwidthLimiter(0), NewBandwidthLimiter(-1)} {
		if got := lim.Rate(); got != 0 {
			t.Fatalf("不限速时 Rate = %d", got)
		}
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		err := lim.Wait(ctx, 1<<60)
		cancel()
		if err != nil {
			t.Fatalf("不限速不应等待：%v", err)
		}
	}
	lim := NewBandwidthLimiter(1)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	done := make(chan error, 4)
	for i := 0; i < cap(done); i++ {
		go func() { done <- lim.Wait(ctx, 1<<60) }()
	}
	time.Sleep(60 * time.Millisecond)
	lim.SetRate(0)
	for i := 0; i < cap(done); i++ {
		select {
		case err := <-done:
			if err != nil {
				t.Fatal(err)
			}
		case <-time.After(time.Second):
			t.Fatal("设为不限速没有唤醒全部等待者")
		}
	}
	// 从不限速切回低速后不能沿用不限速期间的额度。
	lim.SetRate(1)
	shortCtx, shortCancel := context.WithTimeout(ctx, 60*time.Millisecond)
	defer shortCancel()
	if err := lim.Wait(shortCtx, 1); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("从不限速切到 1 B/s 后应重新等待：%v", err)
	}
}

func TestBandwidthLimiterCancelLeavesNoReservation(t *testing.T) {
	t.Parallel()
	lim := NewBandwidthLimiter(10)
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Millisecond)
	defer cancel()
	if err := lim.Wait(ctx, 1<<60); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("低速大分片应能取消：%v", err)
	}
	nextCtx, nextCancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
	defer nextCancel()
	if err := lim.Wait(nextCtx, 1); err != nil {
		t.Fatalf("取消的大分片不应留下未来预约：%v", err)
	}
	cancelled, cancelNow := context.WithCancel(context.Background())
	cancelNow()
	if err := (*BandwidthLimiter)(nil).Wait(cancelled, 1); !errors.Is(err, context.Canceled) {
		t.Fatalf("不限速也应尊重已取消的 ctx：%v", err)
	}
}

func TestBandwidthLimiterIdleBurstBounded(t *testing.T) {
	t.Parallel()
	lim := NewBandwidthLimiter(1000)
	time.Sleep(1100 * time.Millisecond)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	start := time.Now()
	if err := lim.Wait(ctx, 900); err != nil {
		t.Fatal(err)
	}
	if elapsed := time.Since(start); elapsed < 450*time.Millisecond {
		t.Fatalf("空闲后不应积累超过约 1/3 秒的额度：%v", elapsed)
	}
}

// 实际并发连接也必须使用传入实例，并且优先于旧数字参数。
func TestSharedTransferBandwidth(t *testing.T) {
	for _, direction := range []string{"send", "receive"} {
		t.Run(direction, func(t *testing.T) {
			t.Parallel()
			srv := startServer(t)
			path, _ := makeFile(t, t.TempDir(), "a.bin", 32<<10, 17)
			entries := []FileEntry{
				{Name: "a.bin", Path: path, Size: 32 << 10},
				{Name: "b.bin", Path: path, Size: 32 << 10},
			}
			dirs := []string{t.TempDir(), t.TempDir()}
			ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
			defer cancel()
			lim := NewBandwidthLimiter(128 << 10)
			sendOpts, recvOpts := SendOptions{}, ReceiveOptions{}
			if direction == "send" {
				sendOpts = SendOptions{Limiter: lim, BytesPerSecond: 1}
			} else {
				recvOpts = ReceiveOptions{Limiter: lim, RateLimitBytes: 1}
			}
			done := make(chan error, 4)
			start := time.Now()
			for _, dir := range dirs {
				dir := dir
				go func() {
					_, err := srv.ReceiveWithOptions(ctx, dir, recvOpts, nil)
					done <- err
				}()
				go func() {
					res, err := SendWithOptions(ctx, srv.Addr(), entries, sendOpts, nil)
					if err == nil && !res.Verified {
						err = errors.New("传输未校验通过")
					}
					done <- err
				}()
			}
			for i := 0; i < cap(done); i++ {
				if err := <-done; err != nil {
					t.Fatal(err)
				}
			}
			if elapsed := time.Since(start); elapsed < 800*time.Millisecond {
				t.Fatalf("并发连接没有合计限速：%v", elapsed)
			}
		})
	}
}

func TestReceiveTextBandwidth(t *testing.T) {
	for _, shared := range []bool{false, true} {
		name := "numeric"
		if shared {
			name = "shared"
		}
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			const size = 24 << 10
			path, _ := makeFile(t, t.TempDir(), "text.txt", size, 3)
			payload, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			dir := t.TempDir()
			srv := startServer(t)
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			opts := ReceiveOptions{RateLimitBytes: 48 << 10}
			if shared {
				opts.Limiter = NewBandwidthLimiter(48 << 10)
				opts.RateLimitBytes = 1
			}
			done := make(chan receiveOutcome, 1)
			go func() {
				res, err := srv.ReceiveWithOptions(ctx, dir, opts, nil)
				done <- receiveOutcome{res, err}
			}()
			start := time.Now()
			if _, err := Send(ctx, srv.Addr(), []FileEntry{{Name: "text.txt", Path: path, Size: size, Text: true}}, nil); err != nil {
				t.Fatal(err)
			}
			out := <-done
			if out.err != nil {
				t.Fatal(out.err)
			}
			if len(out.res.Texts) != 1 || out.res.Texts[0] != string(payload) {
				t.Fatal("限速后文本内容不完整")
			}
			if elapsed := time.Since(start); elapsed < 350*time.Millisecond {
				t.Fatalf("文本绕过接收限速：%v", elapsed)
			}
		})
	}
}

// 公共接收入口的三个分支都必须支持极低速取消，不能卡在大分片内。
func TestReceiveBandwidthCancellation(t *testing.T) {
	for _, branch := range []string{"file", "discard", "text"} {
		t.Run(branch, func(t *testing.T) {
			t.Parallel()
			srv := startServer(t)
			const size = 64 << 10
			path, _ := makeFile(t, t.TempDir(), "a.bin", size, 6)
			dir := t.TempDir()
			if branch == "discard" {
				if err := os.WriteFile(filepath.Join(dir, "a.bin"), []byte("keep"), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			recvCtx, cancelReceive := context.WithCancel(ctx)
			defer cancelReceive()
			started := make(chan struct{})
			received := make(chan error, 1)
			go func() {
				_, err := srv.ReceiveWithOptions(recvCtx, dir, ReceiveOptions{
					Limiter: NewBandwidthLimiter(1), ConflictPolicy: ConflictSkip,
					OnStart: func(int, int64) { close(started) },
				}, nil)
				received <- err
			}()
			sent := make(chan error, 1)
			go func() {
				_, err := Send(ctx, srv.Addr(), []FileEntry{{Name: "a.bin", Path: path, Size: size, Text: branch == "text"}}, nil)
				sent <- err
			}()
			select {
			case <-started:
			case <-ctx.Done():
				t.Fatal(ctx.Err())
			}
			time.Sleep(100 * time.Millisecond)
			cancelReceive()
			select {
			case err := <-received:
				if err == nil {
					t.Fatal("低速接收取消后不应成功")
				}
			case <-time.After(time.Second):
				t.Fatal("接收取消没有解除限速或网络阻塞")
			}
			select {
			case <-sent:
			case <-time.After(time.Second):
				t.Fatal("接收取消后发送端仍未退出")
			}
			if branch == "discard" {
				got, err := os.ReadFile(filepath.Join(dir, "a.bin"))
				if err != nil || string(got) != "keep" {
					t.Fatalf("skip 取消修改了原文件：%q, %v", got, err)
				}
			}
		})
	}
}

func TestSendPausedCancellation(t *testing.T) {
	for _, waiting := range []string{"gate", "limiter"} {
		t.Run(waiting, func(t *testing.T) {
			t.Parallel()
			srv := startServer(t)
			const size = 2 << 20
			path, _ := makeFile(t, t.TempDir(), "a.bin", size, 4)
			dir := t.TempDir()
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			sendCtx, cancelSend := context.WithCancel(ctx)
			defer cancelSend()
			received := make(chan error, 1)
			started := make(chan struct{})
			go func() {
				_, err := srv.ReceiveWithOptions(ctx, dir, ReceiveOptions{
					OnStart: func(int, int64) { close(started) },
				}, nil)
				received <- err
			}()
			gate := NewGate()
			opts := SendOptions{Gate: gate}
			if waiting == "gate" {
				gate.Pause()
			} else {
				opts.Limiter = NewBandwidthLimiter(1)
			}
			sent := make(chan error, 1)
			go func() {
				_, err := SendWithOptions(sendCtx, srv.Addr(), []FileEntry{{Name: "a.bin", Path: path, Size: size}}, opts, nil)
				sent <- err
			}()
			select {
			case <-started:
			case <-ctx.Done():
				t.Fatal(ctx.Err())
			}
			time.Sleep(100 * time.Millisecond)
			gate.Pause()
			cancelSend()
			select {
			case err := <-sent:
				if !errors.Is(err, context.Canceled) {
					t.Fatalf("暂停/限速后取消应返回 ctx 错误：%v", err)
				}
			case <-time.After(time.Second):
				t.Fatal("暂停后取消没有解除发送等待")
			}
			select {
			case <-received:
			case <-time.After(time.Second):
				t.Fatal("发送取消后接收端仍在读网络")
			}
		})
	}
}

// 对端只收控制帧、不读文件数据，强制发送端阻塞在 QUIC Write 中。
func TestSendNetworkBlockedCancellation(t *testing.T) {
	t.Parallel()
	srv := startServer(t)
	path := filepath.Join(t.TempDir(), "large.bin")
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	const size = 64 << 20
	if err := f.Truncate(size); err != nil {
		_ = f.Close()
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	ready := make(chan struct{})
	peerDone := make(chan error, 1)
	go func() {
		c, err := srv.Accept(ctx)
		if err != nil {
			peerDone <- err
			return
		}
		defer c.Close()
		ctrl, err := c.conn.AcceptStream(ctx)
		if err != nil {
			peerDone <- err
			return
		}
		r := newLineReader(ctrl)
		if _, err := readManifest(r); err != nil {
			peerDone <- err
			return
		}
		if err := writeControl(ctrl, control{Type: ctrlResume}); err != nil {
			peerDone <- err
			return
		}
		if _, err := readControl(r); err != nil {
			peerDone <- err
			return
		}
		close(ready)
		select {
		case <-c.conn.Context().Done():
			peerDone <- nil
		case <-ctx.Done():
			peerDone <- ctx.Err()
		}
	}()
	gate := NewGate()
	sendCtx, cancelSend := context.WithCancel(ctx)
	defer cancelSend()
	sent := make(chan error, 1)
	go func() {
		_, err := SendWithOptions(sendCtx, srv.Addr(), []FileEntry{{Name: "large.bin", Path: path, Size: size}}, SendOptions{Gate: gate}, nil)
		sent <- err
	}()
	select {
	case <-ready:
	case err := <-peerDone:
		t.Fatalf("测试对端准备失败：%v", err)
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	select {
	case err := <-sent:
		t.Fatalf("对端不读数据时发送应阻塞：%v", err)
	case <-time.After(150 * time.Millisecond):
	}
	gate.Pause()
	cancelSend()
	select {
	case err := <-sent:
		if err == nil {
			t.Fatal("网络写阻塞取消后不应成功")
		}
	case <-time.After(time.Second):
		t.Fatal("取消没有打断网络 Write")
	}
	if err := <-peerDone; err != nil {
		t.Fatalf("取消没有及时关闭连接：%v", err)
	}
}

func TestLegacySendFileRateCancellation(t *testing.T) {
	t.Parallel()
	path, _ := makeFile(t, t.TempDir(), "legacy.bin", 64<<10, 7)
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Millisecond)
	defer cancel()
	if _, _, err := sendFileFrom(ctx, io.Discard, path, 0, 1, nil, nil); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("旧数字参数路径应支持取消：%v", err)
	}
}
