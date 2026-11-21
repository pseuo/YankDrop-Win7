// Package discovery 用 mDNS 在局域网里互相发现。
//
// 为什么这件事值得单独做一个包：
// 浏览器版本靠「扫二维码 / 复制链接」来找人，这在「两台电脑」场景下很别扭——
// 用户得在 A 上拿链接、发到微信、再到 B 上打开。原生客户端能做得更好：
// 同一片局域网里自动看到对方，点一下就开始传。
//
// 用 mDNS（RFC 6762）而不是自己广播 UDP 包的原因：
// mDNS 是 .local 域名的标准实现，各平台都有系统级支持，穿透组播限制的经验也多；
// 自己造一套广播协议，在「AP 隔离」「IPv6 混合网」这些真实环境里会踩更多坑。
//
// 服务类型选 _yankdrop._tcp。约定的 TXT 记录：
//
//	ver=1            协议版本，不兼容时明确拒绝而不是乱试
//	name=<显示名>     用户在界面上看到的对方名字
//	port=<端口>       QUIC 监听端口（也写在 SRV 里，TXT 冗余一份便于不带 SRV 的解析器）
//	appv=<客户端版本>  仅供界面对方显示「版本过旧，发他新版」；不影响兼容判定
//	fp=<证书指纹>      对端 TLS 证书的 sha256（小写十六进制），用于首次信任与防冒充
//	os=<windows|darwin|linux>
//	                 对端操作系统，供界面显示正确的设备类型图标。
//	                 以前靠设备名正则猜（名字里带 Mac 就是笔记本），
//	                 改个名就猜错，而且中文名一律落到「显示器」
//	chat=<端口>       聊天监听端口；0 / 缺失 = 该客户端不支持聊天。
//	                 后加字段，老客户端不认识会忽略，不破坏互通。
//
// appv 与 fp 都是后加的：老客户端不认识这两个 key 会忽略，因此加字段不破坏互通。
// 老客户端也不广播 fp，此时发送端只能退化为「不校验指纹」——这与 0.4 的行为一致。
package discovery

import (
	"context"
	"errors"
	"fmt"
	"net"
	"runtime"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/grandcat/zeroconf"
	"github.com/yankdrop/client/internal/version"
)

// ServiceType 是 mDNS 服务类型。改它等于换协议，必须与版本号一起动。
const ServiceType = "_yankdrop._tcp"

// ProtocolVersion 是 mDNS TXT 里的协议版本。
const ProtocolVersion = "1"

/**
 * AppVersion 是本客户端版本，写进 TXT 的 appv 字段，供对端在设备列表里
 * 显示「对方版本过旧，点这里发他新版」。
 *
 * 刻意与 Compatible 分开：兼容只看协议号 ver，appv 只是展示用的提示信息。
 * 版本旧但协议相同仍能互通（不该拦），协议不同才真正不能传。
 * 它只是 version.Version 的别名：版本单一源在 internal/version，
 * 构建时由 ldflags 注入，这里跟着走，不再单独维护常量。
 */
var AppVersion = version.Version

/**
 * PeerTTL 是「多久没再听到这台设备就认为它下线」。
 *
 * 为什么需要它：mDNS 的浏览器 API 只上报「出现/更新」，不上报「消失」。
 * 0.4 把发现到的设备一直留在内存里，对方关机后卡片仍挂着，点发送必然失败。
 * 90 秒的依据：一次 PTR 查询的响应是秒级，记录 TTL 通常 120 秒；
 * 取 90 秒既能容忍一次丢包，又不至于让关机设备挂太久。
 */
const PeerTTL = 90 * time.Second

// Peer 是发现到的一个对端。
type Peer struct {
	// Name 是对方设置的显示名（来自 TXT 的 name）
	Name string
	// Host 是可直接拨号的地址（IPv4 优先，因为多数局域网 IPv6 不保证可达）
	Host string
	// Port 是对方 QUIC 监听端口
	Port int
	// Version 是对方的协议版本
	Version string
	// AppVersion 是对方的客户端版本（来自 TXT appv），仅用于版本提示；
	// 老客户端没有这个字段时为空，界面不应据此误判为不兼容。
	AppVersion string
	// Fingerprint 是对方证书指纹（来自 TXT fp）。空表示老客户端没广播。
	Fingerprint string
	// OS 是对方的操作系统（来自 TXT os）。空表示老客户端没广播。
	OS string
	// ChatPort 是对方的聊天监听端口（来自 TXT chat）。0 = 老客户端没广播
	// 或不支持聊天，界面上聊天入口应显示「对方版本不支持」。
	ChatPort int
	// Instance 是 mDNS 服务实例名，用于区分同一台机器上的多个实例
	Instance string
	// LastSeen 是最后一次收到该设备广播的时间，用于过期淘汰。
	LastSeen time.Time
}

// Addr 返回 host:port。
func (p Peer) Addr() string {
	return fmt.Sprintf("%s:%d", p.Host, p.Port)
}

// Compatible 判断协议版本是否兼容。
func (p Peer) Compatible() bool {
	return p.Version == ProtocolVersion
}

// Advertiser 把本机广播到局域网。
type Advertiser struct {
	server *zeroconf.Server
	name   string
}

// Advertise 开始广播。
//
// instanceName 建议带上主机名与短随机串：同一台机器可能同时跑多个实例
// （比如测试与正式），实例名重复会让 mDNS 的冲突解决机制互相改名，看起来像「时隐时现」。
func Advertise(instanceName, displayName string, port int, fingerprint ...string) (*Advertiser, error) {
	txt := []string{
		"ver=" + ProtocolVersion,
		"appv=" + AppVersion,
		"name=" + sanitizeTXT(displayName),
		fmt.Sprintf("port=%d", port),
		"os=" + runtime.GOOS,
	}
	// fp 可选：CLI 早期版本与测试不带指纹，此时对端只能退化为「不校验」。
	for _, fp := range fingerprint {
		if fp = strings.TrimSpace(fp); fp != "" {
			txt = append(txt, "fp="+fp)
		}
	}

	server, err := zeroconf.Register(instanceName, ServiceType, "local.", port, txt, nil)
	if err != nil {
		return nil, fmt.Errorf("注册 mDNS 服务失败：%w", err)
	}
	return &Advertiser{server: server, name: instanceName}, nil
}

// AdvertiseChat 开始广播，并在 TXT 里带上聊天端口。
//
// GUI 走这里；CLI 走 Advertise（无聊天）。端口 0 = 本机聊天服务未就绪，
// 广播里就不写 chat 字段——对端看到「不支持」比看到「连不上」诚实。
func AdvertiseChat(instanceName, displayName string, port, chatPort int, fingerprint string) (*Advertiser, error) {
	txt := []string{
		"ver=" + ProtocolVersion,
		"appv=" + AppVersion,
		"name=" + sanitizeTXT(displayName),
		fmt.Sprintf("port=%d", port),
		"os=" + runtime.GOOS,
	}
	if fp := strings.TrimSpace(fingerprint); fp != "" {
		txt = append(txt, "fp="+fp)
	}
	if chatPort > 0 {
		txt = append(txt, fmt.Sprintf("chat=%d", chatPort))
	}
	server, err := zeroconf.Register(instanceName, ServiceType, "local.", port, txt, nil)
	if err != nil {
		return nil, fmt.Errorf("注册 mDNS 服务失败：%w", err)
	}
	return &Advertiser{server: server, name: instanceName}, nil
}

// Stop 停止广播。
func (a *Advertiser) Stop() {
	if a != nil && a.server != nil {
		a.server.Shutdown()
	}
}

// sanitizeTXT 去掉 TXT 记录里不允许的字符。
// TXT 的值是长度前缀的原始字节，出现换行/等号会让解析端切错。
func sanitizeTXT(s string) string {
	s = strings.ReplaceAll(s, "\n", " ")
	s = strings.ReplaceAll(s, "\r", " ")
	s = strings.ReplaceAll(s, "=", "-")
	if len(s) > 60 {
		// 按字节预算、rune 边界截断：中文设备名按字节切会把一个汉字劈成两半，
		// 解析端拿到非法 UTF-8，界面上显示成一串乱码方框。
		var b strings.Builder
		for _, r := range s {
			if b.Len()+utf8.RuneLen(r) > 60 {
				break
			}
			b.WriteRune(r)
		}
		s = b.String()
	}
	if s == "" {
		return "yankdrop"
	}
	return s
}

// Browser 在局域网里搜索对端。
type Browser struct {
	cancel context.CancelFunc
	mu     sync.Mutex
	peers  map[string]Peer // key = instance name，天然去重
	events chan Peer
	errs   chan error
	closed bool
}

// Browse 开始搜索。返回的 Browser 需要调用 Close 释放。
//
// 注意：mDNS 的发现是「持续进行」的，不是一次性查询——
// 对端可能晚几秒才上线、可能换了 IP、也可能中途离开。
// 所以这里维护一个持续更新的 peer 集合，而不是返回一次性的列表。
func Browse(ctx context.Context) (*Browser, error) {
	resolver, err := zeroconf.NewResolver(nil)
	if err != nil {
		return nil, fmt.Errorf("创建 mDNS 解析器失败：%w", err)
	}

	browseCtx, cancel := context.WithCancel(ctx)
	b := &Browser{
		cancel: cancel,
		peers:  make(map[string]Peer),
		// 缓冲一下：发现是后台回调，不能让慢消费者阻塞整个解析
		events: make(chan Peer, 32),
		errs:   make(chan error, 4),
	}

	entries := make(chan *zeroconf.ServiceEntry, 16)
	go func() {
		for entry := range entries {
			peer, ok := peerFromEntry(entry)
			if !ok {
				continue
			}
			b.mu.Lock()
			if b.closed {
				b.mu.Unlock()
				return
			}
			_, existed := b.peers[peer.Instance]
			b.peers[peer.Instance] = peer
			/**
			 * 按指纹归并改名残留：同一台设备改名（或换了端口重启）会带着
			 * **同一个证书指纹**以新实例名重新出现。mDNS 的 goodbye 包
			 * 本可以清掉旧实例名，但 zeroconf v1.0.0 在库里就把 TTL=0 的
			 * 记录过滤掉了（client.go: `if e.TTL == 0 { delete... }`），
			 * 我们收不到——旧条目只能靠这里按指纹清掉，否则设备列表里
			 * 会挂着两张指向同一台机器的卡片。
			 */
			if peer.Fingerprint != "" {
				for inst, old := range b.peers {
					if inst != peer.Instance && old.Fingerprint == peer.Fingerprint {
						delete(b.peers, inst)
					}
				}
			}
			b.mu.Unlock()

			// 只在「新出现」时发事件，避免反复刷新同一个对端把 UI 刷爆。
			// LastSeen 每次都会刷新（见 peerFromEntry），所以老设备不会因为
			// 不发事件而被误判过期。
			if !existed {
				select {
				case b.events <- peer:
				default:
					// 消费者跟不上就丢弃这次事件——Set() 里永远有最新全集可查
				}
			}
		}
	}()

	go func() {
		if err := resolver.Browse(browseCtx, ServiceType, "local.", entries); err != nil {
			select {
			case b.errs <- err:
			default:
			}
		}
		// Browse 返回后 entries 不再有新数据，但也不关闭；
		// 关闭由调用方的 Close 负责（见下）
	}()

	return b, nil
}

// peerFromEntry 把 mDNS 条目转成 Peer。
func peerFromEntry(entry *zeroconf.ServiceEntry) (Peer, bool) {
	if entry == nil || entry.Port == 0 {
		return Peer{}, false
	}

	// 挑「本机最可能拨得通」的地址（见 pickDialHost）：优先 IPv4，且优先
	// 与本机某块网卡**同子网**的那个——多网卡机器上 AddrIPv4[0] 常常是
	// Docker/WSL 的网段，对端在那个网段里根本不可达。
	host := pickDialHost(entry)
	if host == "" {
		return Peer{}, false
	}

	peer := Peer{
		Host:     host,
		Port:     entry.Port,
		Instance: entry.Instance,
		Name:     entry.Instance,
		Version:  "",
		LastSeen: time.Now(),
	}

	for _, txt := range entry.Text {
		// TXT 值必须先反转义：miekg/dns 在解析时会把所有「不可打印」字节
		// 转成 \NNN 八进制转义，而 UTF-8 中文的每个字节都 > '~'，
		// 所以「测试设备」到这一层会变成 "\\230\\181\\139..."。
		// 不还原的话，界面上显示的就是这串数字，用户完全看不懂。
		txt = unescapeTXT(txt)

		key, value, found := strings.Cut(txt, "=")
		if !found {
			continue
		}
		switch key {
		case "name":
			if value != "" {
				peer.Name = value
			}
		case "ver":
			peer.Version = value
		case "appv":
			peer.AppVersion = value
		case "fp":
			peer.Fingerprint = strings.ToLower(value)
		case "os":
			peer.OS = strings.ToLower(strings.TrimSpace(value))
		case "chat":
			var p int
			if _, err := fmt.Sscanf(value, "%d", &p); err == nil && p > 0 {
				peer.ChatPort = p
			}
		case "port":
			// TXT 里的 port 与 SRV 的应当一致；以 SRV 为准，
			// 这里只在 SRV 缺失时兜底（少数解析器不给 SRV）
			if entry.Port == 0 {
				var p int
				if _, err := fmt.Sscanf(value, "%d", &p); err == nil && p > 0 {
					peer.Port = p
				}
			}
		}
	}

	return peer, true
}

/**
 * 还原 TXT 记录里的转义。
 *
 * **这里的 \NNN 是十进制，不是八进制**。miekg/dns 的 escapeByte 就是按
 * 十进制查找 \127..\255 的表（见 types.go 的 escapedByteLarge），
 * 我第一次按八进制解，把 "230" 解成 0x98，中文直接变成乱码。
 *
 * 只处理三种（DNS TXT 规范允许的全部形式）：
 *   \DDD  十进制字节值
 *   \\    字面反斜杠
 *   \"    字面引号
 * 遇到其他反斜杠序列原样保留——宁可留一个可见反斜杠，也不要把正常内容改坏。
 */
func unescapeTXT(s string) string {
	if !strings.Contains(s, "\\") {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); i++ {
		if s[i] != '\\' || i+1 >= len(s) {
			b.WriteByte(s[i])
			continue
		}
		// \DDD：三位十进制（0-255）
		if i+3 < len(s) && isDigit(s[i+1]) && isDigit(s[i+2]) && isDigit(s[i+3]) {
			v := int(s[i+1]-'0')*100 + int(s[i+2]-'0')*10 + int(s[i+3]-'0')
			if v >= 0 && v <= 255 {
				b.WriteByte(byte(v))
				i += 3
				continue
			}
		}
		// \\ 与 \" 是字面量
		if s[i+1] == '\\' || s[i+1] == '"' {
			b.WriteByte(s[i+1])
			i++
			continue
		}
		b.WriteByte(s[i])
	}
	return b.String()
}

func isDigit(c byte) bool { return c >= '0' && c <= '9' }

// Events 返回「新发现对端」的事件流。
func (b *Browser) Events() <-chan Peer {
	return b.events
}

// Errors 返回解析错误流。
func (b *Browser) Errors() <-chan error {
	return b.errs
}

// Set 返回当前已知的全部对端快照，并顺手淘汰长时间没有广播的设备。
//
// 淘汰放在这里而不是单开一个定时器：Set() 由上层每 200ms 调一次，
// 天然是个低频巡检点，多一个 goroutine 只会多一处需要收尾的东西。
func (b *Browser) Set() []Peer {
	b.mu.Lock()
	defer b.mu.Unlock()
	cutoff := time.Now().Add(-PeerTTL)
	out := make([]Peer, 0, len(b.peers))
	for k, p := range b.peers {
		if !p.LastSeen.IsZero() && p.LastSeen.Before(cutoff) {
			delete(b.peers, k)
			continue
		}
		out = append(out, p)
	}
	return out
}

// Find 在超时内等待某个对端出现。
// 返回 nil 表示超时——调用方应把它当成「没找到」而不是错误。
func (b *Browser) Find(ctx context.Context, timeout time.Duration) (*Peer, error) {
	deadline := time.After(timeout)
	// 先看已有集合：对端可能在我们开始等之前就已经发现了
	if peers := b.Set(); len(peers) > 0 {
		return &peers[0], nil
	}
	for {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-deadline:
			return nil, nil
		case err := <-b.errs:
			return nil, err
		case p := <-b.events:
			return &p, nil
		}
	}
}

// Close 停止搜索并释放资源。
//
// 刻意**不关闭** events/errs 两个 channel：生产者是 zeroconf 的回调 goroutine，
// 关闭时它可能正准备发送，一旦撞上就是 "send on closed channel" 直接 panic。
// 0.4 用「sleep 50ms 再关」来赌这个窗口，退出时偶发崩溃。
// 现在改为只置 closed 标记 + cancel，消费方本来就 select 了 ctx.Done，
// 不需要靠 channel 关闭来结束。
func (b *Browser) Close() {
	if b == nil {
		return
	}
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		return
	}
	b.closed = true
	b.mu.Unlock()

	b.cancel()
}

// pickDialHost 从公告条目里挑一个「本机最可能拨得通」的地址字符串。
//
// 修掉的两个真实问题：
//  1. **盲取 AddrIPv4[0]**：顺序由系统决定，多网卡机器上第一个常是
//     Docker/WSL/VPN 的网段——对端在宣告里报了多个地址，应挑与本机
//     同子网的（同子网 = 二层直达，中间没有路由器）。
//  2. **IPv6 回退地址不可拨号**：`fe80::1` 直接拼进 host:port 会变成
//     `fe80::1:47901` 这种歧义串，必须带方括号；且优先选全局单播，
//     链路本地地址跨网卡基本不可达。
//
// IPv4/IPv6 都没有时退回 HostName（记录里的 A 记录由系统解析）。
func pickDialHost(entry *zeroconf.ServiceEntry) string {
	if len(entry.AddrIPv4) > 0 {
		if host := pickIPv4Host(entry.AddrIPv4); host != "" {
			return host
		}
	}
	if len(entry.AddrIPv6) > 0 {
		if ip := pickIPv6Host(entry.AddrIPv6); ip != nil {
			// IPv6 拨号地址必须是 [addr]:port 的形式，缺方括号解析必错
			return "[" + ip.String() + "]"
		}
	}
	if entry.HostName != "" {
		return strings.TrimSuffix(entry.HostName, ".")
	}
	return ""
}

// localIPv4Nets 返回本机各「已启用」网卡的非回环 IPv4 网段。
// 候选地址落在其中之一 ⇒ 与本机同子网，可达性最好。
func localIPv4Nets() []*net.IPNet {
	var out []*net.IPNet
	ifaces, err := net.Interfaces()
	if err != nil {
		return out
	}
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, a := range addrs {
			ipNet, ok := a.(*net.IPNet)
			if !ok {
				continue
			}
			ip4 := ipNet.IP.To4()
			if ip4 == nil || ip4.IsLoopback() || ip4.IsUnspecified() {
				continue
			}
			out = append(out, &net.IPNet{IP: ip4, Mask: ipNet.Mask})
		}
	}
	return out
}

// pickIPv4Host 优先同子网，其次私网地址，最后退回第一个候选。
func pickIPv4Host(candidates []net.IP) string {
	if len(candidates) == 0 {
		return ""
	}
	nets := localIPv4Nets()
	for _, c := range candidates {
		for _, n := range nets {
			if n.Contains(c) {
				return c.String()
			}
		}
	}
	for _, c := range candidates {
		if c.IsPrivate() && !c.IsLinkLocalUnicast() {
			return c.String()
		}
	}
	return candidates[0].String()
}

// pickIPv6Host 优先全局单播，其次任意非回环地址。
func pickIPv6Host(candidates []net.IP) net.IP {
	for _, c := range candidates {
		if !c.IsLinkLocalUnicast() && !c.IsLoopback() && !c.IsUnspecified() {
			return c
		}
	}
	for _, c := range candidates {
		if !c.IsLoopback() && !c.IsUnspecified() {
			return c
		}
	}
	return nil
}

// ErrNoPeer 是「没找到任何对端」的语义化错误。
var ErrNoPeer = errors.New("局域网里没找到其他 YankDrop 设备")
