package transfer

import (
	"context"
	"io"
	"sync"
	"time"

	"github.com/quic-go/quic-go"
)

// BandwidthLimiter 是可跨连接共享、可热更新的字节速率限制器。
// 同一方向的调用方应共用一个实例；零值与 bps <= 0 都表示不限速。
// 额度最多保留约 1/3 秒（极低速时至少 1 字节），长时间空闲不会积累无限突发。
// Wait 逐步消费已有额度，不预约未来额度，取消不会给其他调用者留下长时间欠账。
type BandwidthLimiter struct {
	mu      sync.Mutex
	bps     int64
	credit  float64
	updated time.Time
	changed chan struct{}
}

// NewBandwidthLimiter 创建限速器，bps 的单位是字节/秒，0 表示不限速。
func NewBandwidthLimiter(bps int64) *BandwidthLimiter {
	l := &BandwidthLimiter{}
	l.SetRate(bps)
	return l
}

// SetRate 更新速率并唤醒所有等待者；负数按不限速处理。
func (l *BandwidthLimiter) SetRate(bps int64) {
	if l == nil {
		return
	}
	if bps < 0 {
		bps = 0
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.bps != bps {
		// 旧档位的额度不带进新档位，也不把不限速期间算成可用额度。
		l.credit = 0
		l.bps = bps
		l.updated = time.Now()
	}
	if l.changed != nil {
		close(l.changed)
	}
	l.changed = make(chan struct{})
}

// Rate 返回当前字节/秒速率，0 表示不限速。nil 限速器也可直接使用。
func (l *BandwidthLimiter) Rate() int64 {
	if l == nil {
		return 0
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.bps
}

// skipWaitUnder 避免高速档频繁进行比 Windows 定时器粒度更小的等待。
// 允许的总欠账只有 2ms 的额度，多个调用者不能各自跳过一份等待。
const skipWaitUnder = 2 * time.Millisecond

// Wait 等待 n 字节的共享额度，支持取消与等待中的调速，不持锁睡眠。
func (l *BandwidthLimiter) Wait(ctx context.Context, n int64) error {
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		if l == nil || n <= 0 {
			return nil
		}
		l.mu.Lock()
		if l.bps <= 0 {
			l.mu.Unlock()
			return ctx.Err()
		}
		rate := float64(l.bps)
		now := time.Now()
		if !l.updated.IsZero() {
			l.credit += now.Sub(l.updated).Seconds() * rate
		}
		l.updated = now
		burst := rate / 3
		if burst < 1 {
			burst = 1
		}
		if l.credit > burst {
			l.credit = burst
		}
		if l.credit >= 1 {
			take := int64(l.credit)
			if take > n {
				take = n
			}
			n -= take
			l.credit -= float64(take)
		}
		need := float64(n) - l.credit
		if need <= rate*skipWaitUnder.Seconds() {
			l.credit -= float64(n)
			l.mu.Unlock()
			return ctx.Err()
		}
		// 大分片只消耗当前已有的额度，每轮最多等约 1/3 秒。
		// 调速通过 changed 立即打断定时器，低速时也不用等完整个分片。
		seconds := need / rate
		if seconds > 1.0/3 {
			seconds = 1.0 / 3
		}
		wait := time.Duration(seconds * float64(time.Second))
		if wait < skipWaitUnder {
			wait = skipWaitUnder
		}
		if l.changed == nil {
			l.changed = make(chan struct{})
		}
		changed := l.changed
		l.mu.Unlock()

		timer := time.NewTimer(wait)
		select {
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		case <-changed:
			timer.Stop()
		case <-timer.C:
		}
	}
}

// rateLimiter 保留包内旧调用方式；新传输通过 Wait 传入会话的 ctx。
type rateLimiter = BandwidthLimiter

func newRateLimiter(bps int64) *rateLimiter {
	if bps <= 0 {
		return nil
	}
	return NewBandwidthLimiter(bps)
}

func (l *BandwidthLimiter) wait(n int64) {
	_ = l.Wait(context.Background(), n)
}

// bandwidthReader 让文件、discard 和文本共用接收方向的限速及取消路径。
// 分片大小随当前速率调整，极低速时不再一次读入几 MiB 后才开始等待。
//
// gate 非空时每次读之前先等闸门放行——这就是接收侧暂停的全部实现：
// 不再读意味着 QUIC 流控窗口很快被填满，发送端随之停在自己的写循环里。
// 暂停期间连接靠 keepalive 保活，不会触发对端的空闲超时；
// 对端若是旧版本，它只是看不到暂停按钮，协议层完全不受影响。
type bandwidthReader struct {
	ctx     context.Context
	reader  io.Reader
	limiter *BandwidthLimiter
	gate    *Gate
}

func (r *bandwidthReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	if r.gate != nil {
		if err := r.gate.Wait(r.ctx); err != nil {
			return 0, err
		}
	}
	if size := limiterBufSize(r.limiter.Rate()); len(p) > size {
		p = p[:size]
	}
	n, err := r.reader.Read(p)
	if n > 0 {
		if waitErr := r.limiter.Wait(r.ctx, int64(n)); waitErr != nil {
			return 0, waitErr
		}
	}
	return n, err
}

// watchTransferContext 让 ctx 取消同时打断控制流/数据流的阻塞读写。
// 返回的清理函数等待 watcher 退出，不依赖 Go 1.21 的 context.AfterFunc。
func watchTransferContext(ctx context.Context, conn *quic.Conn) func() {
	stop, done := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(done)
		select {
		case <-ctx.Done():
			_ = conn.CloseWithError(0, "取消传输")
		case <-conn.Context().Done():
		case <-stop:
		}
	}()
	return func() {
		close(stop)
		<-done
	}
}
