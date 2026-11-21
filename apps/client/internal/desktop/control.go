package desktop

// 传输控制：暂停/继续、忙碌退避重试、连接探测。
//
// 这三件事都发生在「发送方这一侧」，彼此共用一个背景：局域网传输失败时，
// 用户能做的动作其实只有三个——等一等、自己踩刹车、先确认对方在不在。
// 把它们做成显式能力，比让用户盯着进度条猜要诚实得多。

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/yankdrop/client/internal/transfer"
)

const (
	// busyRetries 是撞上「对方正忙」后额外重试的次数（总共 3 次尝试）。
	busyRetries = 2
	// busyRetryDelay 是两次重试之间的间隔。
	// 5 秒是个折中：对方正在收的那笔多半是几秒到几分钟，间隔太短只是白撞，
	// 太长用户会以为程序停了。
	busyRetryDelay = 5 * time.Second
)

// lastPeerLabel 返回「上次发送目标」的显示名（用于托盘菜单文案）。
// 有设备名就用名字，手动地址就原样给出——两者都比「上次那台设备」有信息量。
func (s *Service) lastPeerLabel() string {
	s.mu.Lock()
	addr := s.lastPeer
	s.mu.Unlock()
	if addr == "" {
		return ""
	}
	return s.peerDisplayName(addr)
}

func (s *Service) registerGate(id string, g *transfer.Gate) {
	s.mu.Lock()
	// 与 addActive 同一套兜底：裸 Service（单测直接 &Service{}）里 gates
	// 是 nil，写入 nil map 会 panic——而 send-peer 跑在 crash.Guard 里，
	// panic 被静默收掉后 s.mu 就成了没人能解的僵尸锁（真实踩过）。
	if s.gates == nil {
		s.gates = make(map[string]*transfer.Gate)
	}
	s.gates[id] = g
	s.mu.Unlock()
}

func (s *Service) unregisterGate(id string) {
	s.mu.Lock()
	delete(s.gates, id)
	s.mu.Unlock()
}

/**
 * PauseTransfer 暂停/继续一笔正在发送的传输。
 *
 * 停的是「读盘→写流」这个循环，连接保持不动：QUIC 的 keepalive 每 20 秒
 * 发一次包，空闲超时（10 分钟）不会触发，所以暂停可以是无限期的。
 * 对端看到的现象只是「数据暂时不来了」，恢复后接着收——不需要任何协议支持，
 * 也就不存在与旧版本互通的问题。
 *
 * 只能暂停发送：接收端是被动方，它停不下来「对方还在写」这件事。
 */
func (s *Service) PauseTransfer(taskID string, paused bool) error {
	s.mu.Lock()
	g := s.gates[taskID]
	s.mu.Unlock()
	if g == nil {
		// 任务已经结束（或还没开始退避重试）——前端可以安心忽略这个错误。
		return errCodeDetail(ErrCodeNothing, "task not running")
	}
	if paused {
		g.Pause()
	} else {
		g.Resume()
	}
	return nil
}

/**
 * sendWithRetry 在「对方正忙」时自动退避重试。
 *
 * 为什么值得自动重试：以前第二台设备被拒后直接失败，用户看到一条错误，
 * 只能自己隔一会儿再点一次。而「忙」这个状态本来就是暂时的——对方收完
 * 这一笔就会空出来，自动等两轮比让用户猜什么时候再试要好。
 *
 * 其它错误（连不上、被拒收、超限）一律不重试：那些重试也不会变好，
 * 只会把一次失败变成三次失败、还多等十秒。
 */
func (s *Service) sendWithRetry(
	ctx context.Context,
	addr string,
	entries []transfer.FileEntry,
	opts transfer.SendOptions,
	onProgress func(transfer.Progress),
) (transfer.Result, error) {
	var res transfer.Result
	var err error
	lang := s.currentLang()

	for attempt := 0; attempt <= busyRetries; attempt++ {
		res, err = transfer.SendWithOptions(ctx, addr, entries, opts, onProgress)
		if err == nil || !errors.Is(err, transfer.ErrPeerBusy) {
			return res, err
		}
		if attempt == busyRetries {
			break
		}
		s.emit(EventToast, fmt.Sprintf(msg(lang,
			"对方正在接收另一笔，%d 秒后自动重试（%d/%d）",
			"The other side is busy — retrying in %ds (%d/%d)"),
			int(busyRetryDelay.Seconds()), attempt+1, busyRetries))

		select {
		case <-ctx.Done():
			return res, ctx.Err()
		case <-time.After(busyRetryDelay):
		}
	}
	return res, err
}

/**
 * ProbeAddr 测一次「现在能不能连上这台设备」。
 *
 * 走的是真实的 QUIC 握手 + 一条 ping/pong 控制帧，因此结论比「端口通不通」
 * 更有意义：能连上但对方正忙，会明确说「对方在忙」而不是「失败」。
 *
 * 手动填地址的场景全靠它——以前粘错一个数字要等 5 秒超时才报错，
 * 而现在 1 秒内就能分清「地址错了」「对方没开接收」「对方在忙」。
 */
func (s *Service) ProbeAddr(addr, fingerprint string) (ProbeDTO, error) {
	addr = strings.TrimSpace(addr)
	if addr == "" {
		return ProbeDTO{}, errCode(ErrCodeBadAddr)
	}
	if fingerprint == "" {
		// 手动直连没有 mDNS 指纹，用地址簿里记住的那个做校验（TOFU）。
		fingerprint = peekBookmarkFingerprint(addr)
	}

	// 4 秒：握手自己最多 5 秒，这里卡在 4 秒是为了让「测试」比「发送」更快出结论。
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()

	ms, err := transfer.Probe(ctx, addr, fingerprint)
	if errors.Is(err, transfer.ErrPeerBusy) {
		return ProbeDTO{OK: true, Busy: true, MS: ms.Milliseconds()}, nil
	}
	if err != nil {
		return ProbeDTO{Error: localizeTransferErr(err).Error()}, err
	}
	return ProbeDTO{OK: true, MS: ms.Milliseconds()}, nil
}
