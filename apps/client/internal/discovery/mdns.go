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
package discovery

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/grandcat/zeroconf"
)

// ServiceType 是 mDNS 服务类型。改它等于换协议，必须与版本号一起动。
const ServiceType = "_yankdrop._tcp"

// ProtocolVersion 是 mDNS TXT 里的协议版本。
const ProtocolVersion = "1"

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
	// Instance 是 mDNS 服务实例名，用于区分同一台机器上的多个实例
	Instance string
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
func Advertise(instanceName, displayName string, port int) (*Advertiser, error) {
	txt := []string{
		"ver=" + ProtocolVersion,
		"name=" + sanitizeTXT(displayName),
		fmt.Sprintf("port=%d", port),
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
		s = s[:60]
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
			b.mu.Unlock()

			// 只在「新出现」时发事件，避免反复刷新同一个对端把 UI 刷爆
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

	// 优先 IPv4：家用/办公网里 IPv6 常常只有链路本地地址，
	// 且跨网段不可达，拿它拨号会失败得莫名其妙
	var host string
	if len(entry.AddrIPv4) > 0 {
		host = entry.AddrIPv4[0].String()
	} else if len(entry.AddrIPv6) > 0 {
		host = entry.AddrIPv6[0].String()
	} else if entry.HostName != "" {
		host = strings.TrimSuffix(entry.HostName, ".")
	} else {
		return Peer{}, false
	}

	peer := Peer{
		Host:     host,
		Port:     entry.Port,
		Instance: entry.Instance,
		Name:     entry.Instance,
		Version:  "",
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

// Set 返回当前已知的全部对端快照。
func (b *Browser) Set() []Peer {
	b.mu.Lock()
	defer b.mu.Unlock()
	out := make([]Peer, 0, len(b.peers))
	for _, p := range b.peers {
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
	// 给回调一点时间退出再关 channel，避免「向已关闭 channel 发送」
	time.Sleep(50 * time.Millisecond)
	close(b.events)
	close(b.errs)
}

// ErrNoPeer 是「没找到任何对端」的语义化错误。
var ErrNoPeer = errors.New("局域网里没找到其他 YankDrop 设备")
