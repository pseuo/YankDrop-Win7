package webui

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/yankdrop/client/internal/discovery"
	"github.com/yankdrop/client/internal/transfer"
)

func scanPeer(addr, fp string) discovery.Peer {
	host, port, _ := net.SplitHostPort(addr)
	return discovery.Peer{Name: "peer", Host: host, Port: portFromAddr("x:" + port), Fingerprint: fp, ChatPort: 12346, Version: discovery.ProtocolVersion, LastSeen: time.Now()}
}

func waitScan(t *testing.T, s *Service) ScanDTO {
	t.Helper()
	s.mu.Lock()
	done := s.scanDone
	s.mu.Unlock()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("scan did not finish")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.scan
}

func TestDiscoveryPeerSources(t *testing.T) {
	s, _ := newTestService(t)
	fp := strings.Repeat("b", 64)
	mdns := scanPeer("192.168.1.10:40000", fp)
	s.syncPeers([]discovery.Peer{mdns})
	p, ok := s.peerByFingerprint(fp)
	if !ok || p.Addr != mdns.Addr() {
		t.Fatalf("missing mDNS peer: %+v", p)
	}
	unicast := scanPeer("192.168.4.10:45000", fp)
	s.addUnicastPeer(unicast)
	for i := 0; i < 3; i++ {
		s.syncPeers([]discovery.Peer{mdns})
	}
	p, ok = s.peerByFingerprint(fp)
	if !ok || p.Addr != unicast.Addr() || len(s.peers) != 1 {
		t.Fatalf("unicast overwritten or duplicated: %+v", s.peers)
	}
	s.syncPeers(nil)
	if len(s.peers) != 1 {
		t.Fatal("mDNS refresh removed unicast result")
	}
	unicast.Port++
	s.addUnicastPeer(unicast)
	if len(s.unicastPeers) != 1 || len(s.peers) != 1 {
		t.Fatal("old dynamic port retained")
	}
	self := scanPeer("192.168.1.1:45678", s.fp)
	if s.addUnicastPeer(self) {
		t.Fatal("included self in results")
	}
	s.syncPeers([]discovery.Peer{mdns, self})
	s.mu.Lock()
	s.mergePeersLocked(time.Now().Add(discovery.PeerTTL + time.Second))
	p, ok = s.peerByFingerprintLocked(fp)
	left := len(s.peers)
	s.mu.Unlock()
	if !ok || p.Addr != mdns.Addr() || left != 1 {
		t.Fatalf("expired unicast did not fall back to mDNS: %+v", p)
	}
	s.syncPeers(nil)
	if len(s.peers) != 0 {
		t.Fatal("expired result stayed in device list")
	}
}

func TestDiscoveryScanCancelAndConfig(t *testing.T) {
	s, h := newTestService(t)
	started := make(chan struct{}, 1)
	probe := func(ctx context.Context, addr string) (discovery.Peer, error) {
		select {
		case started <- struct{}{}:
		default:
		}
		<-ctx.Done()
		return discovery.Peer{}, ctx.Err()
	}
	st, err := s.beginDiscoveryScan("83.20.5.20/23", probe)
	if err != nil {
		t.Fatal(err)
	}
	defer s.stopDiscoveryScan()
	if st.Target != "83.20.4.0/23" || st.Total != 510 || !st.Running {
		t.Fatalf("bad scan: %+v", st)
	}
	if cfg := LoadConfig(); cfg.DiscoveryTarget != st.Target {
		t.Fatalf("target not saved: %+v", cfg)
	}
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("scan not started")
	}
	if _, err := s.beginDiscoveryScan("192.168.4.1", probe); !errors.Is(err, errScanRunning) {
		t.Fatalf("duplicate scan: %v", err)
	}
	if rec := postJSON(t, h, "/api/discovery/scan", map[string]string{"target": "192.168.4.1"}); rec.Code != http.StatusConflict {
		t.Fatalf("duplicate API: %d", rec.Code)
	}
	var restored StateDTO
	if err := json.Unmarshal(get(t, h, "/api/state").Body.Bytes(), &restored); err != nil {
		t.Fatal(err)
	}
	if restored.DiscoveryScan.ID != st.ID || !restored.DiscoveryScan.Running {
		t.Fatalf("missing reconnect snapshot: %+v", restored.DiscoveryScan)
	}
	if rec := postJSON(t, h, "/api/discovery/cancel", nil); rec.Code != 200 {
		t.Fatalf("cancel: %s", rec.Body.String())
	}
	st = waitScan(t, s)
	if st.Running || !st.Cancelled || st.Checked >= st.Total {
		t.Fatalf("cancelled scan: %+v", st)
	}
	if rec := get(t, h, "/api/discovery/state"); rec.Code != 200 {
		t.Fatal(rec.Code)
	}
	// Cancellation must leave the service ready for searches in every supported range.
	for _, target := range []string{"192.168.4.1", "83.99.4.1", "100.200.4.1", "10.255.4.1"} {
		_, err = s.beginDiscoveryScan(target, func(context.Context, string) (discovery.Peer, error) { return discovery.Peer{}, errors.New("offline") })
		if err != nil {
			t.Fatal(err)
		}
		st = waitScan(t, s)
		if st.Target != target || st.Cancelled || st.Found != 0 || st.Checked != 1 {
			t.Fatalf("empty completed scan: %+v", st)
		}
		if cfg := LoadConfig(); cfg.DiscoveryTarget != target {
			t.Fatalf("target not restored: %+v", cfg)
		}
	}
}

func TestDiscoveryScanHTTPValidation(t *testing.T) {
	_, h := newTestService(t)
	for _, target := range []string{"", "8.8.8.8", "192.168.4.0/21", "127.0.0.1", "::1"} {
		if rec := postJSON(t, h, "/api/discovery/scan", map[string]string{"target": target}); rec.Code != 400 {
			t.Errorf("accepted %q: %d", target, rec.Code)
		}
	}
	for _, path := range []string{"/api/discovery/scan", "/api/discovery/cancel"} {
		req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(`{}`))
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("unguarded %s: %d", path, rec.Code)
		}
		if rec := get(t, h, path); rec.Code != http.StatusMethodNotAllowed {
			t.Fatalf("GET mutation %s: %d", path, rec.Code)
		}
	}
}

func TestDiscoveryResponderModesAndPortConflict(t *testing.T) {
	s, _ := newTestService(t)
	s.mu.Lock()
	s.receiving = true
	s.recvPort = 40001
	s.chatPort = 40002
	s.mu.Unlock()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	r := s.startUnicastResponder(ctx, "127.0.0.1:0")
	if r == nil {
		t.Fatal("responder did not start")
	}
	defer r.Close()
	for _, tc := range []struct {
		mode               string
		receiving, visible bool
	}{
		{receiveModeOnline, true, true}, {receiveModeDND, true, true},
		{receiveModeInvisible, true, false}, {receiveModeDND, true, true},
		{receiveModeInvisible, true, false}, {receiveModeOnline, false, false},
	} {
		s.mu.Lock()
		s.cfg.ReceiveMode = tc.mode
		s.receiving = tc.receiving
		s.mu.Unlock()
		short, stop := context.WithTimeout(ctx, 80*time.Millisecond)
		p, err := discovery.DiscoverUnicast(short, r.Addr().String())
		stop()
		if tc.visible && (err != nil || p.Port != 40001 || p.ChatPort != 40002) {
			t.Fatalf("mode %s: %+v %v", tc.mode, p, err)
		}
		if !tc.visible && err == nil {
			t.Fatalf("replied while hidden/stopped: %s", tc.mode)
		}
	}
	// A discovery bind failure must not turn off the transfer receiver.
	s.mu.Lock()
	s.receiving = true
	s.mu.Unlock()
	if second := s.startUnicastResponder(ctx, r.Addr().String()); second != nil {
		second.Close()
		t.Fatal("accepted occupied port")
	}
	s.mu.Lock()
	ready, receiving, msg := s.discoveryReady, s.receiving, s.discoveryError
	s.mu.Unlock()
	if ready || !receiving || msg == "" {
		t.Fatalf("bad bind failure state: %v %v %s", ready, receiving, msg)
	}
}

func TestUnicastDiscoveryThenTransferWithoutMDNS(t *testing.T) {
	receiver, _ := newTestService(t)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	srv, err := transfer.Listen("127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	receiver.mu.Lock()
	receiver.receiving = true
	receiver.recvPort = portFromAddr(srv.Addr())
	receiver.mu.Unlock()
	r := receiver.startUnicastResponder(ctx, "127.0.0.1:0")
	if r == nil {
		t.Fatal("no responder")
	}
	defer r.Close()
	// One process shares a certificate. Give the sender a distinct local filter
	// identity; the discovered fingerprint and actual TLS certificate stay real.
	sender := New(Config{DeviceName: "sender", DestDir: t.TempDir()})
	sender.fp = strings.Repeat("f", 64)
	_, err = sender.beginDiscoveryScan("192.168.4.1", func(ctx context.Context, _ string) (discovery.Peer, error) {
		return discovery.DiscoverUnicast(ctx, r.Addr().String())
	})
	if err != nil {
		t.Fatal(err)
	}
	defer sender.stopDiscoveryScan()
	st := waitScan(t, sender)
	if st.Found != 1 || st.Checked != 1 {
		t.Fatalf("scan: %+v", st)
	}
	peer, ok := sender.peerByFingerprint(receiver.fp)
	if !ok || !peer.Compatible {
		t.Fatalf("missing discovered peer: %+v", peer)
	}
	received := make(chan error, 1)
	go func() {
		conn, err := srv.Accept(ctx)
		if err != nil {
			received <- err
			return
		}
		defer conn.Close()
		receiver.handleReceiveConn(ctx, conn, receiver.Cfg().DestDir)
		received <- nil
	}()
	path := filepath.Join(t.TempDir(), "discovered.txt")
	contents := []byte("discovered through unicast; transferred through QUIC")
	if err := os.WriteFile(path, contents, 0o600); err != nil {
		t.Fatal(err)
	}
	_, err = transfer.SendWithOptions(ctx, peer.Addr, []transfer.FileEntry{{Name: "discovered.txt", Path: path, Size: int64(len(contents))}}, transfer.SendOptions{ExpectedFingerprint: peer.Fingerprint, FromName: "sender"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-received:
		if err != nil {
			t.Fatal(err)
		}
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	got, err := os.ReadFile(filepath.Join(receiver.Cfg().DestDir, "discovered.txt"))
	if err != nil || string(got) != string(contents) {
		t.Fatalf("transfer mismatch: %q %v", got, err)
	}
}
