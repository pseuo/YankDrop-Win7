package transfer

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

/*
 * 暂停必须真的「停住」、恢复必须真的「接着走」。
 *
 * 这里验证的是最容易被写错的一点：暂停不能只是 UI 上改个字。
 * 挂起期间网络上不该再有新字节（进度回调不涨），而恢复后整份文件要能
 * 完好送达——毕竟我们停的是读盘循环，不是重开连接。
 */
func TestGatePausesAndResumes(t *testing.T) {
	srv, err := Listen("127.0.0.1:0")
	if err != nil {
		t.Fatalf("监听失败：%v", err)
	}
	defer func() { _ = srv.Close() }()

	src := t.TempDir()
	payload := make([]byte, 3<<20) // 3 MiB，足够跨越多个分片
	for i := range payload {
		payload[i] = byte(i % 251)
	}
	f := filepath.Join(src, "big.bin")
	if err := os.WriteFile(f, payload, 0o600); err != nil {
		t.Fatal(err)
	}
	dst := t.TempDir()

	recvDone := make(chan error, 1)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		conn, accErr := srv.Accept(ctx)
		if accErr != nil {
			recvDone <- accErr
			return
		}
		defer conn.Close()
		_, err := conn.ReceiveWithOptions(ctx, dst, ReceiveOptions{}, nil)
		recvDone <- err
	}()

	gate := NewGate()
	gate.Pause()

	var progressed atomic.Int64
	sendErr := make(chan error, 1)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_, err := SendWithOptions(ctx, srv.Addr(),
			[]FileEntry{{Name: "big.bin", Path: f, Size: int64(len(payload))}},
			SendOptions{Gate: gate},
			func(p Progress) {
				if p.BytesDone > 0 {
					progressed.Store(p.BytesDone)
				}
			})
		sendErr <- err
	}()

	// 挂起 400ms：这段时间里不该有任何一个字节被读出去。
	time.Sleep(400 * time.Millisecond)
	if got := progressed.Load(); got != 0 {
		t.Fatalf("暂停期间仍在发送：已发 %d 字节", got)
	}

	gate.Resume()

	select {
	case err := <-sendErr:
		if err != nil {
			t.Fatalf("恢复后发送失败：%v", err)
		}
	case <-time.After(20 * time.Second):
		t.Fatal("恢复后传输没有完成")
	}
	if err := <-recvDone; err != nil {
		t.Fatalf("接收失败：%v", err)
	}

	got, err := os.ReadFile(filepath.Join(dst, "big.bin"))
	if err != nil {
		t.Fatalf("读回文件失败：%v", err)
	}
	if len(got) != len(payload) {
		t.Fatalf("大小不符：%d vs %d", len(got), len(payload))
	}
	if string(got) != string(payload) {
		t.Fatal("暂停/恢复后内容不一致")
	}
}

/*
 * 测试连接：通就回耗时，忙就说「忙」，不该混成同一句「失败」。
 *
 * 这三种结论对用户的意义完全不同：通=可以发；忙=等一会儿；失败=地址或防火墙错了。
 * 以前手动填地址只能等 5 秒超时，然后统一报「连接失败」。
 */
func TestProbeStates(t *testing.T) {
	t.Run("ok", func(t *testing.T) {
		srv, err := Listen("127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = srv.Close() }()

		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			conn, accErr := srv.Accept(ctx)
			if accErr != nil {
				return
			}
			defer conn.Close()
			// 正常接收路径会看到 ctrlPing 并回 pong，然后返回 ErrProbe。
			_, _ = conn.ReceiveWithOptions(ctx, t.TempDir(), ReceiveOptions{}, nil)
		}()

		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		ms, err := Probe(ctx, srv.Addr(), "")
		if err != nil {
			t.Fatalf("探测应成功：%v", err)
		}
		// 只断言「不是负数」。回环握手快的时候 time.Since 可能落在同一个
		// 计时 tick 里返回 0——Windows 的时钟粒度约 0.5~15ms，这不是缺陷。
		if ms < 0 {
			t.Fatalf("耗时不可能是负数，实际 %v", ms)
		}
	})

	t.Run("busy", func(t *testing.T) {
		srv, err := Listen("127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = srv.Close() }()

		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			conn, accErr := srv.Accept(ctx)
			if accErr != nil {
				return
			}
			conn.RejectBusy(ctx, "忙")
			conn.Close()
		}()

		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if _, err := Probe(ctx, srv.Addr(), ""); !errors.Is(err, ErrPeerBusy) {
			t.Fatalf("对方忙时应返回 ErrPeerBusy，实际 %v", err)
		}
	})
}

// TestProbeRejectsWrongFingerprint 保证探测和发送用同一套身份校验。
// 探测如果放松了校验，用户会看到「测试通过、发送失败」这种自相矛盾的结论。
func TestProbeRejectsWrongFingerprint(t *testing.T) {
	srv, err := Listen("127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = srv.Close() }()

	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		c, accErr := srv.Accept(ctx)
		if accErr == nil {
			c.Close()
		}
	}()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, err := Probe(ctx, srv.Addr(), "deadbeef"); err == nil {
		t.Fatal("指纹不符时探测应失败")
	}
}
