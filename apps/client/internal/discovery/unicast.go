package discovery

// 单播发现补充 mDNS：跨子网时向固定 UDP 端口询问实际的传输和聊天端口。
// 发现信息与 mDNS 一样只提供连接线索，身份仍由后续 TLS 指纹校验确认。
import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"
)

const UnicastPort = 53318
const MaxScanAddresses = 1024

const unicastMagic = "yankdrop-discovery"
const unicastPacketLimit = 1200
const unicastTimeout = 1200 * time.Millisecond

type unicastPacket struct {
	Magic       string `json:"magic"`
	WireVersion int    `json:"wire"`
	Type        string `json:"type"`
	Nonce       string `json:"nonce"`
	Name        string `json:"name,omitempty"`
	Port        int    `json:"port,omitempty"`
	ChatPort    int    `json:"chatPort,omitempty"`
	Version     string `json:"version,omitempty"`
	AppVersion  string `json:"appVersion,omitempty"`
	Fingerprint string `json:"fingerprint,omitempty"`
	OS          string `json:"os,omitempty"`
	Instance    string `json:"instance,omitempty"`
}

// UnicastResponder 在接收服务存活期间回应发现请求。
type UnicastResponder struct {
	conn *net.UDPConn
	done chan struct{}
	once sync.Once
}

// ListenUnicast 的 current 每次请求都会调用；false 表示隐身或停止接收。
// addr 可在测试中使用 127.0.0.1:0，正式服务使用 :53318。
func ListenUnicast(ctx context.Context, addr string, current func() (Peer, bool)) (*UnicastResponder, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if current == nil {
		return nil, errors.New("missing discovery state")
	}
	local, err := net.ResolveUDPAddr("udp4", addr)
	if err != nil {
		return nil, err
	}
	conn, err := net.ListenUDP("udp4", local)
	if err != nil {
		return nil, err
	}
	r := &UnicastResponder{conn: conn, done: make(chan struct{})}
	go func() {
		select {
		case <-ctx.Done():
			r.closeSocket()
		case <-r.done:
		}
	}()
	go func() {
		defer close(r.done)
		defer r.closeSocket()
		buf := make([]byte, unicastPacketLimit+1)
		window, count := time.Now(), 0
		for {
			n, remote, err := conn.ReadFromUDP(buf)
			if err != nil {
				return
			}
			if n > unicastPacketLimit || !(allowedDiscoveryIPv4(remote.IP) || remote.IP.IsLoopback()) {
				continue
			}
			// 全局上限同时限制无效报文的解析成本和应答放大。
			if time.Since(window) >= time.Second {
				window, count = time.Now(), 0
			}
			count++
			if count > 128 {
				continue
			}
			var req unicastPacket
			if json.Unmarshal(buf[:n], &req) != nil || !validUnicastHeader(req, "query") {
				continue
			}
			p, visible := current()
			if !visible || ctx.Err() != nil {
				continue
			}
			resp := unicastPacket{
				Magic: unicastMagic, WireVersion: 1, Type: "reply", Nonce: req.Nonce,
				Name: p.Name, Port: p.Port, ChatPort: p.ChatPort, Version: p.Version,
				AppVersion: p.AppVersion, Fingerprint: strings.ToLower(p.Fingerprint),
				OS: p.OS, Instance: p.Instance,
			}
			if !validUnicastPeer(resp) {
				continue
			}
			data, err := json.Marshal(resp)
			if err != nil || len(data) > unicastPacketLimit {
				continue
			}
			_ = conn.SetWriteDeadline(time.Now().Add(200 * time.Millisecond))
			_, _ = conn.WriteToUDP(data, remote)
		}
	}()
	return r, nil
}

func (r *UnicastResponder) Addr() net.Addr { return r.conn.LocalAddr() }

func (r *UnicastResponder) closeSocket() {
	r.once.Do(func() { _ = r.conn.Close() })
}

func (r *UnicastResponder) Close() error {
	r.closeSocket()
	<-r.done
	return nil
}

func validUnicastHeader(p unicastPacket, kind string) bool {
	if p.Magic != unicastMagic || p.WireVersion != 1 || p.Type != kind || len(p.Nonce) != 32 {
		return false
	}
	_, err := hex.DecodeString(p.Nonce)
	return err == nil
}

func validDiscoveryText(s string, max int, required bool) bool {
	if len(s) > max || !utf8.ValidString(s) || (required && strings.TrimSpace(s) == "") {
		return false
	}
	for _, ch := range s {
		if unicode.IsControl(ch) {
			return false
		}
	}
	return true
}

func validUnicastPeer(p unicastPacket) bool {
	if p.Port < 1 || p.Port > 65535 || p.ChatPort < 0 || p.ChatPort > 65535 || len(p.Fingerprint) != 64 {
		return false
	}
	if _, err := hex.DecodeString(p.Fingerprint); err != nil {
		return false
	}
	return validDiscoveryText(p.Name, 240, true) && validDiscoveryText(p.Version, 32, true) &&
		validDiscoveryText(p.AppVersion, 64, false) && validDiscoveryText(p.OS, 32, false) &&
		validDiscoveryText(p.Instance, 128, false)
}

// DiscoverUnicast 只向指定 IP:端口发送两次请求，总耗时上限 1.2 秒。
// 连接 UDP socket 会过滤其他来源，随机 nonce 则排除旧搜索的应答。
func DiscoverUnicast(parent context.Context, addr string) (Peer, error) {
	ctx, cancel := context.WithTimeout(parent, unicastTimeout)
	defer cancel()
	host, _, err := net.SplitHostPort(addr)
	if err != nil || net.ParseIP(host).To4() == nil {
		return Peer{}, errors.New("discovery requires an IPv4 address and port")
	}
	conn, err := (&net.Dialer{}).DialContext(ctx, "udp4", addr)
	if err != nil {
		return Peer{}, err
	}
	defer conn.Close()
	done := make(chan struct{})
	defer close(done)
	go func() {
		select {
		case <-ctx.Done():
			_ = conn.Close()
		case <-done:
		}
	}()
	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return Peer{}, err
	}
	req := unicastPacket{Magic: unicastMagic, WireVersion: 1, Type: "query", Nonce: hex.EncodeToString(nonce[:])}
	data, err := json.Marshal(req)
	if err != nil {
		return Peer{}, err
	}
	buf := make([]byte, unicastPacketLimit+1)
	deadline, _ := ctx.Deadline()
	for attempt := 0; attempt < 2; attempt++ {
		if err := ctx.Err(); err != nil {
			return Peer{}, err
		}
		if !time.Now().Before(deadline) {
			return Peer{}, context.DeadlineExceeded
		}
		until := time.Now().Add(unicastTimeout / 2)
		if deadline.Before(until) {
			until = deadline
		}
		if err := conn.SetDeadline(until); err != nil {
			return Peer{}, err
		}
		if _, err := conn.Write(data); err != nil {
			if ctx.Err() != nil {
				return Peer{}, ctx.Err()
			}
			return Peer{}, err
		}
		for {
			n, err := conn.Read(buf)
			if err != nil {
				if ctx.Err() != nil {
					return Peer{}, ctx.Err()
				}
				if ne, ok := err.(net.Error); ok && ne.Timeout() {
					break
				}
				return Peer{}, err
			}
			var resp unicastPacket
			if n > unicastPacketLimit || json.Unmarshal(buf[:n], &resp) != nil ||
				!validUnicastHeader(resp, "reply") || resp.Nonce != req.Nonce || !validUnicastPeer(resp) {
				continue
			}
			return Peer{
				Name: resp.Name, Host: host, Port: resp.Port, ChatPort: resp.ChatPort,
				Version: resp.Version, AppVersion: resp.AppVersion,
				Fingerprint: strings.ToLower(resp.Fingerprint), OS: resp.OS,
				Instance: resp.Instance, LastSeen: time.Now(),
			}, nil
		}
	}
	return Peer{}, context.DeadlineExceeded
}

// 现场内网还使用 83.0.0.0/8 和 100.0.0.0/8；搜索端和应答端共用同一地址范围。
func allowedDiscoveryIPv4(ip net.IP) bool {
	ip = ip.To4()
	return ip != nil && (ip.IsPrivate() || ip[0] == 83 || ip[0] == 100)
}

// ParseScanTarget 接受 RFC1918、83.0.0.0/8 或 100.0.0.0/8 内的 IPv4，最多一个 /22；/31 和 /32 不剔除端点。
// 按实际掩码处理网络/广播地址，不能按最后一个字节是否为 0 或 255 判断。
func ParseScanTarget(target string) (string, []net.IP, error) {
	target = strings.TrimSpace(target)
	prefix, err := netip.ParsePrefix(target)
	if err != nil {
		ip, ipErr := netip.ParseAddr(target)
		if ipErr != nil || !ip.Is4() || !allowedDiscoveryIPv4(net.IP(ip.AsSlice())) {
			return "", nil, errors.New("enter a private, 83.x.x.x or 100.x.x.x IPv4 address or CIDR (at most 1024 addresses)")
		}
		return ip.String(), []net.IP{net.IP(ip.AsSlice())}, nil
	}
	if !prefix.Addr().Is4() || !allowedDiscoveryIPv4(net.IP(prefix.Addr().AsSlice())) || prefix.Bits() < 22 {
		return "", nil, errors.New("enter a private, 83.x.x.x or 100.x.x.x IPv4 address or CIDR (at most 1024 addresses)")
	}
	prefix = prefix.Masked()
	first := prefix.Addr().As4()
	start := uint64(binary.BigEndian.Uint32(first[:]))
	count := uint64(1) << uint(32-prefix.Bits())
	end := start + count
	if count > MaxScanAddresses {
		return "", nil, fmt.Errorf("scan exceeds %d addresses", MaxScanAddresses)
	}
	if prefix.Bits() < 31 {
		start++
		end--
	}
	hosts := make([]net.IP, 0, end-start)
	for n := start; n < end; n++ {
		ip := make(net.IP, 4)
		binary.BigEndian.PutUint32(ip, uint32(n))
		if !allowedDiscoveryIPv4(ip) {
			return "", nil, errors.New("scan range must be private IPv4 or within 83.0.0.0/8 or 100.0.0.0/8")
		}
		hosts = append(hosts, ip)
	}
	return prefix.String(), hosts, nil
}
