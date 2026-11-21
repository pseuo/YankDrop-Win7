// Package desktop —— 设备发现（mDNS 浏览/重扫/设备表同步）。
// 从 service.go 拆出（同包，纯代码搬移）。
package desktop

import (
	"context"
	"sort"
	"time"

	"github.com/yankdrop/client/internal/crash"
	"github.com/yankdrop/client/internal/discovery"
)

func (s *Service) StartDiscovery() error {
	s.mu.Lock()
	if s.browsing {
		s.mu.Unlock()
		return nil
	}
	ctx, cancel := context.WithCancel(s.ensureCtx())
	done := make(chan struct{})
	s.browseCancel = cancel
	s.browseDone = done
	s.browsing = true
	s.mu.Unlock()

	s.emit(EventAppStatus, StatusDTO{State: "scanning", Message: "正在搜索局域网设备"})

	crash.Guard("discovery", func() {
		// done 最后关闭：RescanDevices 等它确认「旧循环已退出、不再写 peers」。
		defer close(done)
		browser, err := discovery.Browse(ctx)
		if err != nil {
			s.emit(EventToast, msg(s.currentLang(), "无法搜索局域网：", "Couldn't search the LAN: ")+err.Error())
			s.setBrowsing(false)
			return
		}
		defer browser.Close()

		for {
			select {
			case <-ctx.Done():
				return
			case p := <-browser.Events():
				s.upsertPeer(p)
			case err := <-browser.Errors():
				s.emit(EventToast, msg(s.currentLang(), "mDNS 搜索出错：", "mDNS browse error: ")+err.Error())
			case <-time.After(200 * time.Millisecond):
				// 周期性把 Set() 里的全量设备同步一次：
				// 既能覆盖「启动前就在线」的设备，也能把过期的设备删掉。
				s.syncPeers(browser.Set())
			}
		}
	})
	return nil
}

func (s *Service) setBrowsing(v bool) {
	s.mu.Lock()
	s.browsing = v
	s.mu.Unlock()
}

// StopDiscovery 停止扫描。
func (s *Service) StopDiscovery() {
	s.mu.Lock()
	cancel := s.browseCancel
	done := s.browseDone
	s.browseCancel = nil
	s.browseDone = nil
	s.browsing = false
	s.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	// 等 goroutine 真正退出（有上限）：调用方紧接着 StartDiscovery 时，
	// 两个 browser 同时写 peers 的竞态必须在这次调用里关掉，而不是靠
	// 调用方 sleep 赌时序。
	if done != nil {
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			// 兜底：mDNS 回调卡死时不阻塞调用方（监听已由 cancel 触发关闭）
		}
	}
}

/**
 * RescanDevices 是「重新扫描」按钮的真正实现。
 *
 * 旧版直接调 StartDiscovery，而它在「已经在扫」时立刻 return，
 * 前端还先把文案改成了「正在扫描…」，于是按钮看起来完全没反应。
 * 这里改成「先停再起」，并清空已知设备，让用户看到一次真实的重扫。
 */
func (s *Service) RescanDevices() error {
	// StopDiscovery 现在会等旧循环真正退出（不再靠 sleep 120ms 赌时序——
	// 旧循环的同步周期是 200ms，sleep 是赌不赢的）。
	s.StopDiscovery()
	s.mu.Lock()
	s.peers = make(map[string]PeerDTO)
	s.mu.Unlock()
	s.emit(EventDevicesFound, []PeerDTO{})
	return s.StartDiscovery()
}

// ListDevices 返回当前已知设备（供前端首屏即时渲染）。
func (s *Service) ListDevices() []PeerDTO {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.snapshotPeersLocked()
}

func (s *Service) upsertPeer(p discovery.Peer) {
	s.mu.Lock()
	s.peers[p.Addr()] = s.peerDTO(p)
	snapshot := s.snapshotPeersLocked()
	s.mu.Unlock()
	s.emit(EventDevicesFound, snapshot)
}

func (s *Service) peerDTO(p discovery.Peer) PeerDTO {
	last := p.LastSeen.Unix()
	if p.LastSeen.IsZero() {
		last = time.Now().Unix()
	}
	alias := aliasFor(p.Fingerprint)
	display := p.Name
	if alias != "" {
		display = alias
	}
	activity, lastTransfer, count := s.activityOf(p.Fingerprint, last)
	return PeerDTO{
		ID: p.Addr(), Name: p.Name, Addr: p.Addr(),
		Version: p.Version, AppVersion: p.AppVersion, Compatible: p.Compatible(),
		Fingerprint: p.Fingerprint, LastSeen: last,
		Trusted: isTrusted(p.Fingerprint),
		Alias:   alias, DisplayName: display,
		Activity: activity, LastTransfer: lastTransfer, TransferCount: count,
		ChatPort: p.ChatPort,
	}
}

/**
 * syncPeers 把「mDNS 当前全集」与「界面已知集合」对齐。
 *
 * 必须是**双向**同步：旧版只加不删，对方关机后卡片会一直挂着，
 * 点发送必然连不上。现在以 browser.Set() 为准，多出来的删掉。
 * Set() 内部已按 PeerTTL 淘汰过期条目，所以这里拿到的一定是「还活着」的。
 */
func (s *Service) syncPeers(list []discovery.Peer) {
	next := make(map[string]PeerDTO, len(list))
	for _, p := range list {
		next[p.Addr()] = s.peerDTO(p)
	}

	s.mu.Lock()
	changed := len(next) != len(s.peers)
	if !changed {
		for id, p := range next {
			old, ok := s.peers[id]
			if !ok || old.Name != p.Name || old.AppVersion != p.AppVersion ||
				old.Fingerprint != p.Fingerprint || old.Compatible != p.Compatible ||
				old.Trusted != p.Trusted {
				changed = true
				break
			}
		}
	}
	if changed {
		s.peers = next
	}
	snapshot := s.snapshotPeersLocked()
	s.mu.Unlock()

	if changed {
		s.emit(EventDevicesFound, snapshot)
		// 设备表变化是聊天侧两个自动化动作的触发器（都异步，不阻塞这里）：
		// 好友备注跟随设备改名；主机给离线成员补发群邀请。
		s.onPeersChanged()
	}
}

// snapshotPeersLocked 调用方须持有 s.mu。
func (s *Service) snapshotPeersLocked() []PeerDTO {
	out := make([]PeerDTO, 0, len(s.peers))
	for _, p := range s.peers {
		out = append(out, p)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Name != out[j].Name {
			return out[i].Name < out[j].Name
		}
		return out[i].Addr < out[j].Addr
	})
	return out
}
