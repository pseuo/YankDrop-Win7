package webui

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/yankdrop/client/internal/crash"
	"github.com/yankdrop/client/internal/discovery"
)

// ScanDTO 是可恢复的搜索快照，独立于传输任务。
type ScanDTO struct {
	ID        string `json:"id"`
	Target    string `json:"target"`
	Running   bool   `json:"running"`
	Total     int    `json:"total"`
	Checked   int    `json:"checked"`
	Found     int    `json:"found"`
	Cancelled bool   `json:"cancelled"`
	Error     string `json:"error,omitempty"`
}

var errScanRunning = errors.New("discovery scan already running")

type discoveryProbe func(context.Context, string) (discovery.Peer, error)

func (s *Service) startUnicastResponder(ctx context.Context, addr string) *discovery.UnicastResponder {
	r, err := discovery.ListenUnicast(ctx, addr, func() (discovery.Peer, bool) {
		s.mu.Lock()
		defer s.mu.Unlock()
		visible := ctx.Err() == nil && s.receiving && s.recvPort > 0 &&
			normalizeReceiveMode(s.cfg.ReceiveMode) != receiveModeInvisible
		return discovery.Peer{
			Name: s.cfg.DeviceName, Port: s.recvPort, ChatPort: s.chatPort,
			Version: discovery.ProtocolVersion, AppVersion: discovery.AppVersion,
			Fingerprint: s.fp, OS: runtime.GOOS,
		}, visible
	})
	s.mu.Lock()
	s.discoveryReady = err == nil && ctx.Err() == nil
	s.discoveryError = ""
	if err != nil && ctx.Err() == nil {
		s.discoveryError = "discovery-port-unavailable"
	}
	s.mu.Unlock()
	if err != nil && ctx.Err() == nil {
		logf("单播发现监听 %s 失败：%v；接收服务继续运行", addr, err)
	}
	return r
}

func (s *Service) emitPeerChanges(changed bool, peers []PeerInfo) {
	if !changed {
		return
	}
	s.hub.broadcast("peers", map[string]any{"peers": peers})
	s.retryPendingInvites()
}

// mergePeersLocked 优先保留刚经单播确认的地址，避免 mDNS 的另一网卡地址
// 覆盖跨网段可达地址。同指纹设备去重；无指纹的旧设备仍按地址区分。
func (s *Service) mergePeersLocked(now time.Time) bool {
	byIdentity := make(map[string]PeerInfo)
	add := func(source map[string]discovery.Peer, expire bool) {
		keys := make([]string, 0, len(source))
		for addr := range source {
			keys = append(keys, addr)
		}
		sort.Strings(keys)
		for _, addr := range keys {
			p := source[addr]
			if expire && now.Sub(p.LastSeen) >= discovery.PeerTTL {
				delete(source, addr)
				continue
			}
			if p.Port < 1 || (s.fp != "" && strings.EqualFold(p.Fingerprint, s.fp)) {
				continue
			}
			info := peerInfoOf(p)
			key := "addr:" + info.Addr
			if info.Fingerprint != "" {
				key = "fp:" + info.Fingerprint
			}
			old, exists := byIdentity[key]
			if !exists || expire || info.LastSeen > old.LastSeen {
				byIdentity[key] = info
			}
		}
	}
	add(s.mdnsPeers, false)
	add(s.unicastPeers, true)
	next := make(map[string]PeerInfo, len(byIdentity))
	for _, info := range byIdentity {
		next[info.Addr] = info
	}
	changed := len(next) != len(s.peers)
	for addr, info := range next {
		if old, ok := s.peers[addr]; !ok || old != info {
			changed = true
			break
		}
	}
	if changed {
		s.peers = next
	}
	return changed
}

func (s *Service) addUnicastPeer(p discovery.Peer) bool {
	s.mu.Lock()
	if s.fp != "" && strings.EqualFold(p.Fingerprint, s.fp) {
		s.mu.Unlock()
		return false
	}
	// 同一身份改了地址或动态端口时，旧结果不应重新浮现。
	for addr, old := range s.unicastPeers {
		if p.Fingerprint != "" && strings.EqualFold(old.Fingerprint, p.Fingerprint) {
			delete(s.unicastPeers, addr)
		}
	}
	p.LastSeen = time.Now()
	s.unicastPeers[p.Addr()] = p
	changed := s.mergePeersLocked(time.Now())
	peers := s.snapshotPeersLocked()
	s.mu.Unlock()
	s.emitPeerChanges(changed, peers)
	return true
}

func (s *Service) handleDiscoveryState(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	s.mu.Lock()
	st := s.scan
	s.mu.Unlock()
	writeJSON(w, st)
}

func (s *Service) handleDiscoveryScan(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Target string `json:"target"`
	}
	if jsonDecodeBody(w, r, &in) != nil {
		return
	}
	st, err := s.beginDiscoveryScan(in.Target, discovery.DiscoverUnicast)
	if err != nil {
		code, status := "discovery-target-invalid", http.StatusBadRequest
		if errors.Is(err, errScanRunning) {
			code, status = "discovery-running", http.StatusConflict
		} else if st.ID != "" {
			code, status = "discovery-save-failed", http.StatusInternalServerError
		}
		failCode(w, status, code, err.Error())
		return
	}
	writeJSON(w, st)
}

func (s *Service) beginDiscoveryScan(target string, probe discoveryProbe) (ScanDTO, error) {
	canonical, hosts, err := discovery.ParseScanTarget(target)
	if err != nil {
		return ScanDTO{}, err
	}
	s.mu.Lock()
	if s.scan.Running {
		s.mu.Unlock()
		return ScanDTO{}, errScanRunning
	}
	ctx, cancel := context.WithCancel(s.ctx)
	done := make(chan struct{})
	s.scanNext++
	s.scan = ScanDTO{ID: strconv.FormatUint(s.scanNext, 10), Target: canonical, Running: true, Total: len(hosts)}
	s.scanCancel, s.scanDone = cancel, done
	s.cfg.DiscoveryTarget = canonical
	st, cfg := s.scan, s.cfg
	s.mu.Unlock()
	if err := SaveConfig(cfg); err != nil {
		cancel()
		s.mu.Lock()
		s.scan.Running, s.scan.Error = false, "discovery-save-failed"
		s.scanCancel = nil
		st = s.scan
		close(done)
		s.mu.Unlock()
		return st, err
	}
	s.hub.broadcast("discovery-scan", st)
	s.emitState()
	crash.Guard("webui-unicast-scan", func() {
		defer close(done)
		defer cancel()
		s.runDiscoveryScan(ctx, st.ID, hosts, probe)
	})
	return st, nil
}

// 有界 worker pool，不发广播；只对用户指定范围的固定发现端口单播。
func (s *Service) runDiscoveryScan(ctx context.Context, id string, hosts []net.IP, probe discoveryProbe) {
	type result struct {
		peer discovery.Peer
		err  error
	}
	jobs := make(chan net.IP)
	results := make(chan result, 32)
	var wg sync.WaitGroup
	for i := 0; i < 32; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for ip := range jobs {
				if ctx.Err() != nil {
					return
				}
				p, err := probe(ctx, net.JoinHostPort(ip.String(), strconv.Itoa(discovery.UnicastPort)))
				select {
				case results <- result{p, err}:
				case <-ctx.Done():
					return
				}
			}
		}()
	}
	go func() {
		defer close(jobs)
		pace := time.NewTicker(15 * time.Millisecond)
		defer pace.Stop()
		for _, ip := range hosts {
			select {
			case <-ctx.Done():
				return
			case <-pace.C:
			}
			select {
			case <-ctx.Done():
				return
			case jobs <- ip:
			}
		}
	}()
	go func() { wg.Wait(); close(results) }()
	seen := make(map[string]bool)
	lastUpdate := time.Now()
	for res := range results {
		found := false
		if res.err == nil && ctx.Err() == nil && s.addUnicastPeer(res.peer) {
			key := strings.ToLower(res.peer.Fingerprint)
			if key == "" {
				key = res.peer.Addr()
			}
			if !seen[key] {
				seen[key], found = true, true
			}
		}
		s.mu.Lock()
		s.scan.Checked++
		if found {
			s.scan.Found++
		}
		st := s.scan
		s.mu.Unlock()
		if found || time.Since(lastUpdate) >= 100*time.Millisecond {
			s.hub.broadcast("discovery-scan", st)
			lastUpdate = time.Now()
		}
	}
	s.mu.Lock()
	if s.scan.ID == id {
		s.scan.Running = false
		s.scan.Cancelled = ctx.Err() != nil
		s.scanCancel = nil
	}
	st := s.scan
	s.mu.Unlock()
	s.hub.broadcast("discovery-scan", st)
	s.emitState()
}

func (s *Service) handleDiscoveryCancel(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	if s.scan.Running && s.scanCancel != nil {
		s.scan.Cancelled = true
		s.scanCancel()
	}
	st := s.scan
	s.mu.Unlock()
	s.hub.broadcast("discovery-scan", st)
	writeJSON(w, st)
}

func (s *Service) stopDiscoveryScan() {
	s.mu.Lock()
	cancel, done := s.scanCancel, s.scanDone
	s.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	if done != nil {
		<-done
	}
}

func unicastListenAddr() string { return fmt.Sprintf(":%d", discovery.UnicastPort) }
