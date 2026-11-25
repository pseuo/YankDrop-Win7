package discovery

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestParseScanTarget(t *testing.T) {
	for _, tc := range []struct {
		in, canonical, first, last string
		count                      int
	}{
		{"192.168.4.0/23", "192.168.4.0/23", "192.168.4.1", "192.168.5.254", 510},
		{" 192.168.5.20/23 ", "192.168.4.0/23", "192.168.4.1", "192.168.5.254", 510},
		{"192.168.1.0", "192.168.1.0", "192.168.1.0", "192.168.1.0", 1},
		{"10.0.0.0/22", "10.0.0.0/22", "10.0.0.1", "10.0.3.254", 1022},
		{"172.16.1.0/31", "172.16.1.0/31", "172.16.1.0", "172.16.1.1", 2},
		{"192.168.4.7/32", "192.168.4.7/32", "192.168.4.7", "192.168.4.7", 1},
		{"83.20.4.7", "83.20.4.7", "83.20.4.7", "83.20.4.7", 1},
		{" 83.20.5.20/23 ", "83.20.4.0/23", "83.20.4.1", "83.20.5.254", 510},
		{"83.20.0.0/22", "83.20.0.0/22", "83.20.0.1", "83.20.3.254", 1022},
		{"83.20.255.254/31", "83.20.255.254/31", "83.20.255.254", "83.20.255.255", 2},
		{"83.20.4.7/32", "83.20.4.7/32", "83.20.4.7", "83.20.4.7", 1},
		{"83.0.0.1", "83.0.0.1", "83.0.0.1", "83.0.0.1", 1},
		{" 83.99.5.20/23 ", "83.99.4.0/23", "83.99.4.1", "83.99.5.254", 510},
		{"83.255.252.0/22", "83.255.252.0/22", "83.255.252.1", "83.255.255.254", 1022},
		{"100.0.0.1", "100.0.0.1", "100.0.0.1", "100.0.0.1", 1},
		{"100.64.5.20/23", "100.64.4.0/23", "100.64.4.1", "100.64.5.254", 510},
		{"100.255.255.254/31", "100.255.255.254/31", "100.255.255.254", "100.255.255.255", 2},
		{"100.128.4.7/32", "100.128.4.7/32", "100.128.4.7", "100.128.4.7", 1},
		{"10.255.4.7", "10.255.4.7", "10.255.4.7", "10.255.4.7", 1},
	} {
		t.Run(tc.in, func(t *testing.T) {
			canonical, hosts, err := ParseScanTarget(tc.in)
			if err != nil {
				t.Fatal(err)
			}
			if canonical != tc.canonical || len(hosts) != tc.count || hosts[0].String() != tc.first || hosts[len(hosts)-1].String() != tc.last {
				t.Fatalf("unexpected range: %s, %d, %s .. %s", canonical, len(hosts), hosts[0], hosts[len(hosts)-1])
			}
			if tc.in == "192.168.4.0/23" {
				foundZero, found255 := false, false
				for _, host := range hosts {
					foundZero = foundZero || host.String() == "192.168.5.0"
					found255 = found255 || host.String() == "192.168.4.255"
				}
				if !foundZero || !found255 {
					t.Fatal("valid /23 hosts were excluded")
				}
			}
		})
	}
	for _, target := range []string{"", "192.168.4", "192.168.4.0/21", "10.0.0.0/8", "8.8.8.8", "127.0.0.1", "169.254.1.1", "172.15.0.0/24", "172.32.0.0/24", "82.255.255.255", "84.0.0.0/24", "99.255.255.255", "101.0.0.0/24", "83.0.0.0/8", "100.0.0.0/8", "83.20.0.0/16", "83.20.4.0/21", "100.0.0.0/21", "::ffff:83.20.4.7", "::ffff:100.64.1.1", "0.0.0.0/0", "::1", "::ffff:192.168.4.1", "fd00::/120", "192.168.4.1:53318"} {
		if _, _, err := ParseScanTarget(target); err == nil {
			t.Errorf("accepted %q", target)
		}
	}
}

func TestAllowedDiscoveryIPv4(t *testing.T) {
	for _, tc := range []struct {
		ip      string
		allowed bool
	}{
		{"10.0.0.1", true},
		{"172.16.0.1", true},
		{"192.168.1.1", true},
		{"83.20.0.0", true},
		{"83.20.255.255", true},
		{"::ffff:83.20.4.7", true},
		{"83.0.0.0", true},
		{"83.19.255.255", true},
		{"83.21.0.0", true},
		{"83.255.255.255", true},
		{"100.0.0.0", true},
		{"100.64.0.1", true},
		{"100.128.0.1", true},
		{"100.255.255.255", true},
		{"10.255.255.255", true},
		{"82.255.255.255", false},
		{"84.0.0.0", false},
		{"99.255.255.255", false},
		{"101.0.0.0", false},
		{"8.8.8.8", false},
		{"127.0.0.1", false},
		{"fd00::1", false},
		{"", false},
	} {
		t.Run(tc.ip, func(t *testing.T) {
			if got := allowedDiscoveryIPv4(net.ParseIP(tc.ip)); got != tc.allowed {
				t.Fatalf("allowedDiscoveryIPv4(%q) = %v, want %v", tc.ip, got, tc.allowed)
			}
		})
	}
}

func testUnicastPeer() Peer {
	return Peer{Name: "测试机", Port: 43210, ChatPort: 43211, Version: ProtocolVersion, AppVersion: "test", Fingerprint: strings.Repeat("a", 64), OS: "windows"}
}

func TestUnicastRoundTripAndLifecycle(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var hidden atomic.Bool
	r, err := ListenUnicast(ctx, "127.0.0.1:0", func() (Peer, bool) { return testUnicastPeer(), !hidden.Load() })
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	p, err := DiscoverUnicast(ctx, r.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	if p.Host != "127.0.0.1" || p.Port != 43210 || p.ChatPort != 43211 || p.Name != "测试机" || p.Fingerprint != strings.Repeat("a", 64) || p.LastSeen.IsZero() {
		t.Fatalf("bad peer: %+v", p)
	}
	if other, err := ListenUnicast(ctx, r.Addr().String(), func() (Peer, bool) { return testUnicastPeer(), true }); err == nil {
		other.Close()
		t.Fatal("accepted occupied port")
	}
	hidden.Store(true)
	short, stop := context.WithTimeout(ctx, 80*time.Millisecond)
	defer stop()
	if _, err := DiscoverUnicast(short, r.Addr().String()); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("invisible responder replied: %v", err)
	}
	hidden.Store(false)
	if _, err := DiscoverUnicast(ctx, r.Addr().String()); err != nil {
		t.Fatal(err)
	}
	cancel()
	select {
	case <-r.done:
	case <-time.After(time.Second):
		t.Fatal("responder did not stop")
	}
	if err := r.Close(); err != nil {
		t.Fatal(err)
	}
	// Socket must be released, including a second Close.
	next, err := ListenUnicast(context.Background(), r.Addr().String(), func() (Peer, bool) { return testUnicastPeer(), true })
	if err != nil {
		t.Fatal(err)
	}
	next.Close()
}

func TestUnicastCancelBlockedRead(t *testing.T) {
	conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { _, err := DiscoverUnicast(ctx, conn.LocalAddr().String()); done <- err }()
	buf := make([]byte, 1500)
	conn.SetReadDeadline(time.Now().Add(time.Second))
	if _, _, err := conn.ReadFromUDP(buf); err != nil {
		t.Fatal(err)
	}
	cancel()
	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("got %v", err)
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatal("cancel did not interrupt read")
	}
}

func TestUnicastIgnoresInvalidReplies(t *testing.T) {
	conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	done := make(chan error, 1)
	go func() {
		buf := make([]byte, 1500)
		conn.SetReadDeadline(time.Now().Add(time.Second))
		n, remote, err := conn.ReadFromUDP(buf)
		if err != nil {
			done <- err
			return
		}
		var req unicastPacket
		if err := json.Unmarshal(buf[:n], &req); err != nil {
			done <- err
			return
		}
		good := unicastPacket{Magic: unicastMagic, WireVersion: 1, Type: "reply", Nonce: req.Nonce, Name: "peer", Port: 45678, Version: ProtocolVersion, Fingerprint: strings.Repeat("B", 64)}
		bad := good
		bad.Nonce = strings.Repeat("0", 32)
		data, _ := json.Marshal(bad)
		conn.WriteToUDP(data, remote)
		bad = good
		bad.Port = 70000
		data, _ = json.Marshal(bad)
		conn.WriteToUDP(data, remote)
		bad = good
		bad.WireVersion = 2
		data, _ = json.Marshal(bad)
		conn.WriteToUDP(data, remote)
		conn.WriteToUDP([]byte(strings.Repeat("x", unicastPacketLimit+1)), remote)
		conn.WriteToUDP([]byte("not-json"), remote)
		data, _ = json.Marshal(good)
		_, err = conn.WriteToUDP(data, remote)
		done <- err
	}()
	p, err := DiscoverUnicast(context.Background(), conn.LocalAddr().String())
	if err != nil {
		t.Fatal(err)
	}
	if p.Port != 45678 || p.Fingerprint != strings.Repeat("b", 64) {
		t.Fatalf("bad peer: %+v", p)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

func TestUnicastFieldValidation(t *testing.T) {
	good := unicastPacket{Name: "peer", Port: 1, Version: ProtocolVersion, Fingerprint: strings.Repeat("a", 64)}
	if !validUnicastPeer(good) {
		t.Fatal("valid peer rejected")
	}
	for _, mutate := range []func(*unicastPacket){
		func(p *unicastPacket) { p.Port = 0 }, func(p *unicastPacket) { p.ChatPort = -1 },
		func(p *unicastPacket) { p.ChatPort = 65536 }, func(p *unicastPacket) { p.Name = "" },
		func(p *unicastPacket) { p.Name = "x\nspoof" }, func(p *unicastPacket) { p.Name = strings.Repeat("a", 241) },
		func(p *unicastPacket) { p.Fingerprint = strings.Repeat("z", 64) }, func(p *unicastPacket) { p.Fingerprint = "ab" },
		func(p *unicastPacket) { p.Version = "" }, func(p *unicastPacket) { p.AppVersion = strings.Repeat("a", 65) },
	} {
		p := good
		mutate(&p)
		if validUnicastPeer(p) {
			t.Fatalf("accepted invalid peer: %+v", p)
		}
	}
}
