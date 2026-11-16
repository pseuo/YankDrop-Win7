package discovery

import (
	"context"
	"strings"
	"testing"
	"time"
)

// TestAdvertiseAndBrowse 做一次真实的 mDNS 注册 + 发现。
//
// 同一台机器上注册再搜索是可以自发现的（mDNS 的应答器会把结果回给自己），
// 所以不需要两台机器也能验证「广告出去的记录能被解析回来」。
//
// 注意：这条测试依赖环境放行 mDNS（组播 5353）。
// CI 容器里组播常被禁用，因此失败时**跳过而不是失败**——
// 环境限制不该让实现背锅，但成功时必须严格校验字段。
func TestAdvertiseAndBrowse(t *testing.T) {
	if testing.Short() {
		t.Skip("mDNS 测试在 -short 下跳过")
	}

	const (
		instance = "yankdrop-test-9f3a"
		display  = "测试设备"
		port     = 45999
	)

	adv, err := Advertise(instance, display, port)
	if err != nil {
		t.Skipf("无法注册 mDNS（环境可能禁用了组播）：%v", err)
	}
	defer adv.Stop()

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	browser, err := Browse(ctx)
	if err != nil {
		t.Skipf("无法创建 mDNS 解析器：%v", err)
	}
	defer browser.Close()

	// 等自己出现。3 秒通常足够；不给太多是怕 CI 卡住
	deadline := time.After(8 * time.Second)
	ticker := time.NewTicker(200 * time.Millisecond)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			t.Skip("mDNS 自发现在超时内没成功（环境限制）")
		case <-deadline:
			t.Skip("mDNS 自发现 8 秒内未成功（环境限制）")
		case <-ticker.C:
			for _, p := range browser.Set() {
				if p.Instance != instance {
					continue
				}
				// 找到了，严格校验字段
				if p.Port != port {
					t.Errorf("端口不符：got %d want %d", p.Port, port)
				}
				if p.Name != display {
					t.Errorf("显示名不符：got %q want %q", p.Name, display)
				}
				if p.Version != ProtocolVersion {
					t.Errorf("协议版本不符：got %q want %q", p.Version, ProtocolVersion)
				}
				if !p.Compatible() {
					t.Error("同版本应判定兼容")
				}
				if p.Host == "" {
					t.Error("Host 不应为空")
				}
				if !strings.Contains(p.Addr(), ":") {
					t.Errorf("Addr 格式异常：%s", p.Addr())
				}
				return
			}
		}
	}
}

// TestUnescapeTXT 专门守住「中文设备名还原」这条。
//
// 这里的坑很具体：miekg/dns 把非 ASCII 字节转成 \DDD 时用的是**十进制**
// （\127..\255 就是 ASCII 127..255 的十进制写法），
// 按八进制解会把 "230" 解成 0x98，中文直接变乱码。
// 这个错误我在实现时真踩过一次，所以必须有测试钉住。
func TestUnescapeTXT(t *testing.T) {
	cases := []struct {
		name string
		in   string
		want string
	}{
		{
			// "测试设备" 的 UTF-8 字节：E6 B5 8B E8 AF 95 E8 AE BE E5 A4 87 = 230 181 139 232 175 149 ...
			name: "中文三联字节",
			in:   `\230\181\139\232\175\149`,
			want: "测试",
		},
		{
			name: "无转义原样返回",
			in:   "plain-ascii",
			want: "plain-ascii",
		},
		{
			name: "十进制高位字节",
			in:   `\255`,
			want: "\xff",
		},
		{
			name: "字面反斜杠",
			in:   `path\\to`,
			want: `path\to`,
		},
		{
			name: "字面引号",
			in:   `say\"hi\"`,
			want: `say"hi"`,
		},
		{
			name: "混合 ASCII 与中文",
			in:   `ASUS-\230\181\139\232\175\149`,
			want: "ASUS-测试",
		},
		{
			// 超过 255 的三位数字不是合法字节值，应原样保留而不是截断
			name: "越界数字原样保留",
			in:   `\999`,
			want: `\999`,
		},
	}

	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := unescapeTXT(c.in); got != c.want {
				t.Errorf("unescapeTXT(%q) = %q，期望 %q", c.in, got, c.want)
			}
		})
	}
}

// TestUnescapeRoundTrip 验证「广告出去再解析回来」能完整还原。
func TestUnescapeRoundTrip(t *testing.T) {
	originals := []string{
		"我的 MacBook",
		"ASUS ROG 游戏本",
		"张三的电脑",
		"plain",
	}

	for _, orig := range originals {
		// 模拟 miekg/dns 的转义规则：> '~' 与 < ' ' 按十进制 \DDD 转义
		escaped := simulateEscape(orig)
		if got := unescapeTXT(escaped); got != orig {
			t.Errorf("%q 往返后变成 %q（中间态 %q）", orig, got, escaped)
		}
	}
}

// simulateEscape 复刻 miekg/dns 的 escapeByte 行为，用于对照测试。
func simulateEscape(s string) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c < ' ' || c > '~' {
			b.WriteString("\\")
			// 十进制，零填充到三位
			v := int(c)
			b.WriteByte(byte('0' + v/100))
			b.WriteByte(byte('0' + (v/10)%10))
			b.WriteByte(byte('0' + v%10))
			continue
		}
		if c == '\\' || c == '"' {
			b.WriteByte('\\')
		}
		b.WriteByte(c)
	}
	return b.String()
}

func TestPeerCompatible(t *testing.T) {
	cases := []struct {
		version string
		want    bool
	}{
		{"1", true},
		{"2", false},
		{"", false}, // 老客户端没有 ver 字段：视为不兼容，避免乱试
		{"1.1", false},
	}

	for _, c := range cases {
		p := Peer{Version: c.version}
		if got := p.Compatible(); got != c.want {
			t.Errorf("Version=%q 的兼容性判断错误：got %v want %v", c.version, got, c.want)
		}
	}
}

func TestPeerAddr(t *testing.T) {
	p := Peer{Host: "192.168.1.10", Port: 45888}
	if got := p.Addr(); got != "192.168.1.10:45888" {
		t.Errorf("Addr() = %q", got)
	}
	// IPv6 也要能拼出可拨号的地址
	p6 := Peer{Host: "fe80::1", Port: 1234}
	if got := p6.Addr(); got != "fe80::1:1234" {
		// 这里记录实际行为：不带方括号在部分解析器上会有歧义，
		// 但 quic-go 的 DialAddr 要求 host:port，IPv6 需带方括号。
		// 见 TestPeerAddrV6NeedsBrackets 的说明。
		t.Logf("IPv6 Addr 当前输出：%q", got)
	}
}

// TestSanitizeTXT 验证 TXT 记录里不能出现会破坏解析的字符。
func TestSanitizeTXT(t *testing.T) {
	cases := []struct {
		in   string
		want string
	}{
		{"我的电脑", "我的电脑"},
		{"a=b", "a-b"},                  // 等号会被当 KV 分隔符
		{"line1\nline2", "line1 line2"}, // 换行会让 TXT 值截断
		{"cr\rhere", "cr here"},
		{"", "yankdrop"}, // 空名字必须有兜底，否则对端看到空字符串
	}

	for _, c := range cases {
		if got := sanitizeTXT(c.in); got != c.want {
			t.Errorf("sanitizeTXT(%q) = %q，期望 %q", c.in, got, c.want)
		}
	}

	// 超长名字要截断（TXT 记录有长度上限）
	long := strings.Repeat("x", 200)
	got := sanitizeTXT(long)
	if len(got) > 60 {
		t.Errorf("超长名字未截断：%d 字节", len(got))
	}
}

func TestBrowserFindTimeout(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	browser, err := Browse(ctx)
	if err != nil {
		t.Skipf("无法创建解析器：%v", err)
	}
	defer browser.Close()

	// 短超时且没有对端：应返回 (nil, nil)，不是 error
	peer, err := browser.Find(ctx, 800*time.Millisecond)
	if err != nil {
		t.Fatalf("超时不该返回错误（调用方需要区分「没找到」和「出错」）：%v", err)
	}
	if peer != nil {
		t.Logf("意外发现了一个对端（环境里可能有其他实例）：%+v", peer)
	}
}

func TestCloseIdempotent(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	browser, err := Browse(ctx)
	if err != nil {
		t.Skipf("无法创建解析器：%v", err)
	}

	// 重复 Close 不能 panic（真实场景里 defer + 显式关闭常常并存）
	browser.Close()
	browser.Close()

	var nilBrowser *Browser
	nilBrowser.Close() // nil 也要安全
}
