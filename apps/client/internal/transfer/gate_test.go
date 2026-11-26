package transfer

import (
	"bytes"
	"context"
	"io"
	"testing"
	"time"
)

// TestBandwidthReaderHonorsGate 覆盖接收侧暂停的数据路径：
// 闸门关上时 Read 阻塞（不读 = 不落盘 = 真正暂停），放行后继续，
// 取消时立即返回 ctx 错误而不是一直等闸门。
func TestBandwidthReaderHonorsGate(t *testing.T) {
	gate := NewGate()
	gate.Pause()
	r := &bandwidthReader{
		ctx:    context.Background(),
		reader: bytes.NewReader(make([]byte, 16)),
		gate:   gate,
	}
	done := make(chan struct{})
	go func() {
		_, _ = r.Read(make([]byte, 8))
		close(done)
	}()
	select {
	case <-done:
		t.Fatal("read did not block while paused")
	case <-time.After(80 * time.Millisecond):
	}
	gate.Resume()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("read did not resume after gate opened")
	}

	// 取消要能刺穿暂停，否则「暂停中点取消」会永远挂住。
	gate.Pause()
	ctx, cancel := context.WithCancel(context.Background())
	r2 := &bandwidthReader{ctx: ctx, reader: bytes.NewReader(make([]byte, 8)), gate: gate}
	errc := make(chan error, 1)
	go func() { _, err := r2.Read(make([]byte, 4)); errc <- err }()
	select {
	case err := <-errc:
		t.Fatalf("read returned early: %v", err)
	case <-time.After(50 * time.Millisecond):
	}
	cancel()
	select {
	case err := <-errc:
		if err == nil || err == io.EOF {
			t.Fatalf("cancel during pause returned %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("cancel did not interrupt paused read")
	}
}

// TestBandwidthReaderWithoutGate 确认 Gate 为空时行为完全不变（旧路径）。
func TestBandwidthReaderWithoutGate(t *testing.T) {
	payload := []byte("hello yankdrop")
	r := &bandwidthReader{ctx: context.Background(), reader: bytes.NewReader(payload)}
	got, err := io.ReadAll(r)
	if err != nil || !bytes.Equal(got, payload) {
		t.Fatalf("read=%q err=%v", got, err)
	}
}
