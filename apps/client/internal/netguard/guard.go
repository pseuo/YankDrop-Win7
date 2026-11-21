// Package netguard 是「局域网扫码页面」的统一请求守卫与工具箱。
//
// 桌面端有两个只跑在局域网里的内嵌 HTTP 页面：手机互传（internal/lanshare）
// 与网盘（internal/drive）。它们的安全边界一模一样：只认同网、令牌访问、
// 到期即死、拦跨站请求、收紧响应头。这条边界写两份必然分叉——某天在其中
// 一份修掉的反驱动式漏洞，另一份还带着。所以全部收敛到这里，两个服务都
// 只做「业务路由」，把请求放进来之前统一过这道闸。
//
// 守卫做的事（顺序即优先级，全部通过才放行）：
//  1. **只认同网**：远端必须是私网/链路本地，公网转发过来的一律 403。
//    这些页面没有登录态，只靠「在同一片网里」这一层边界，必须守住。
//  2. **令牌过期**：有效期一过，一切请求（含 Cookie 路径）都拒——
//    「过期令牌继续可用到自然结束」会让有效期形同虚设。
//  3. **拦跨站发起**：Sec-Fetch-Site 不是 same-origin/none 的请求 403。
//  4. **收紧响应头**：nosniff / 禁 iframe / no-referrer / CSP 关死。
//  5. **令牌校验**：URL 里的 ?t= 一次性兑换成 HttpOnly Cookie，之后
//    靠 Cookie 放行，常量时间比较。
package netguard

import (
	"crypto/subtle"
	"net"
	"net/http"
	"sync"
	"time"
)

// defaultTTL 是令牌的默认有效期。
//
// 二维码会被拍照、转发、投屏，令牌不该永远有效——过期后必须回桌面端
// 重新拿新码，这是「链接泄露」最便宜的止血方式。
const defaultTTL = 24 * time.Hour

// Config 是守卫的构造参数。
type Config struct {
	// Token 是访问令牌（由调用方用 CSPRNG 生成，32 字节 hex）。
	Token string
	// TTL 是令牌有效期，<= 0 表示默认 24 小时。
	TTL time.Duration
	// CookieName 是兑换后的 Cookie 名。不同页面用不同名字，避免同一台
	// 浏览器同时开着互传页与网盘页时两把钥匙互相覆盖（SameSite=Lax 下
	// 本来就不会串发，但 Cookie 按「域名+路径+名字」存，同名会互相顶掉）。
	// 空值用 "yd_share"（历史默认，互传页在用）。
	CookieName string
}

// Guard 是一份守卫实例，与一次「开启页面」同寿命：签发时刻、令牌、
// 兑换状态都钉在实例上。轮换令牌（RotateShareToken）就是整个实例重建。
type Guard struct {
	token  string
	ttl    time.Duration
	cookie string

	// issuedAt 是签发时刻，TTL 到期后一切请求都被拒。
	issuedAt time.Time

	// mu 保护 urlTokenUsed：兑换是「查了就改」的读改写，必须串行。
	mu sync.Mutex
	// urlTokenUsed 记录「URL 里的 ?t= 是否已被兑换过」。
	//
	// 一次性语义：第一次带 ?t= 的请求把它兑换成 HttpOnly Cookie，之后
	// 这个查询参数立即作废——转发出去的链接（群里、大屏照片里）在第一次
	// 打开后就不再是钥匙。页面本身靠 Cookie 继续工作，不受影响。
	urlTokenUsed bool
}

// New 创建守卫。
func New(cfg Config) *Guard {
	if cfg.TTL <= 0 {
		cfg.TTL = defaultTTL
	}
	if cfg.CookieName == "" {
		cfg.CookieName = "yd_share"
	}
	return &Guard{token: cfg.Token, ttl: cfg.TTL, cookie: cfg.CookieName, issuedAt: time.Now()}
}

// CookieName 返回兑换 Cookie 的名字（测试要用它种 Cookie）。
func (g *Guard) CookieName() string { return g.cookie }

// TTL 返回令牌有效期（调用方排「到期自动停服」定时器用）。
func (g *Guard) TTL() time.Duration { return g.ttl }

// Wrap 把业务路由包进守卫。
func (g *Guard) Wrap(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !IsPrivateRemote(r.RemoteAddr) {
			http.Error(w, "forbidden: LAN only", http.StatusForbidden)
			return
		}
		// 令牌过期：一切请求（含 Cookie 路径）都拒。页面上的 XHR 会拿到
		// 403，访问者需要回桌面端重新拿码——这是刻意的。
		if time.Since(g.issuedAt) > g.ttl {
			http.Error(w, "forbidden: token expired", http.StatusForbidden)
			return
		}
		/**
		 * Sec-Fetch-Site 挡「驱动式」请求。
		 *
		 * 场景：同网段的恶意网页里放一句 `<a href="http://ip:port/d/x">`，
		 * 用户点一下（顶层导航）就悄悄下载了你共享的文件——顶层导航
		 * 会带上 Cookie，没有这一层就防不住。现代浏览器都发这个头：
		 *   - same-origin：本页面自己发起的请求（正常路径）；
		 *   - none：地址栏直接输入 / 书签（正常）；
		 *   - cross-site / same-site：别的网站发起的（一律拒绝）。
		 * 老浏览器不发这个头：缺少头时放行——防线对准现代浏览器，
		 * 不为旧 Safari 把整个页面弄坏。
		 */
		if site := r.Header.Get("Sec-Fetch-Site"); site != "" &&
			site != "same-origin" && site != "none" {
			http.Error(w, "forbidden: cross-site request", http.StatusForbidden)
			return
		}
		/**
		 * 这几个头对这类页面特别值得加：
		 *
		 *  - nosniff：上传的文件名与内容都来自对方设备，绝不能被浏览器
		 *    「猜」成 HTML；
		 *  - frame-ancestors / X-Frame-Options：防止同网段的人把这页套进
		 *    iframe 做点击劫持（页面里有「发送」按钮，点到就走他的账）；
		 *  - CSP：页面只有内联样式与内联脚本、只连自己，干脆把 default-src
		 *    关死。'unsafe-inline' 在这里是必要的（单文件页面，没有构建
		 *    步骤），但其余来源全部显式列出，等于把可加载的东西锁到
		 *    「本页自己」。
		 */
		h := w.Header()
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("X-Frame-Options", "DENY")
		h.Set("Referrer-Policy", "no-referrer")
		// manifest-src 'self'：PWA 清单（手机互传页的「添加到主屏幕」）。
		// 清单只是元数据声明，多放行这一个来源不扩大任何可执行面。
		h.Set("Content-Security-Policy",
			"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; "+
				"connect-src 'self'; img-src 'self' data:; media-src 'self'; "+
				"manifest-src 'self'; "+
				"base-uri 'none'; form-action 'none'; frame-ancestors 'none'")

		// 二维码里的 token 走 query，兑换成 Cookie 后续请求就不用再带。
		// 「一次性」：兑换过一次后，?t= 立即作废——转发出去的链接在第一次
		// 打开后不再是钥匙（Cookie 只在第一部手机上）。已兑换或 ?t= 不对时
		// 回退到 Cookie 校验：同一部手机的浏览器再次打开这条链接是正常路径，
		// 一次性挡的是「链接在新设备上变成钥匙」，不该把已有钥匙的设备
		// 也锁在门外——新设备没有 Cookie，依旧 403。
		if q := r.URL.Query().Get("t"); q != "" {
			g.mu.Lock()
			redeemed := false
			if !g.urlTokenUsed && g.tokenOK(q) {
				g.urlTokenUsed = true
				redeemed = true // 首次兑换，本次放行
			}
			g.mu.Unlock()
			if !redeemed {
				// ?t= 已经兑换过或本身不对：不再当钥匙，但请求若自带有效
				// Cookie（同一部手机的浏览器再次打开这条链接）仍按 Cookie 放行。
				c, err := r.Cookie(g.cookie)
				if err != nil || !g.tokenOK(c.Value) {
					http.Error(w, "forbidden: token used or bad", http.StatusForbidden)
					return
				}
				next.ServeHTTP(w, r)
				return
			}
			http.SetCookie(w, &http.Cookie{
				Name:     g.cookie,
				Value:    g.token,
				Path:     "/",
				HttpOnly: true,
				SameSite: http.SameSiteLaxMode,
				// Cookie 与令牌同寿命：过期后浏览器自己丢掉，不给「半死令牌」
				// 留尾巴。用 __Host- 前缀需要 Secure 属性，而这类页面跑在
				// 局域网明文 http 上，Secure Cookie 会被浏览器拒收——所以
				// 用普通名字 + HttpOnly + Lax。
				MaxAge: int(g.ttl / time.Second),
			})
			next.ServeHTTP(w, r)
			return
		}
		c, err := r.Cookie(g.cookie)
		if err != nil || !g.tokenOK(c.Value) {
			http.Error(w, "forbidden: token required", http.StatusForbidden)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// tokenOK 常量时间比较令牌。
//
// 二维码地址会被拍照、转发，别给时序侧信道留口子。
func (g *Guard) tokenOK(v string) bool {
	return subtle.ConstantTimeCompare([]byte(v), []byte(g.token)) == 1
}

// IsPrivateRemote 判断请求是否来自同网段/链路本地。
//
// 允许回环是为了本地自测（curl 127.0.0.1），浏览器从公网访问时这里拿到的
// 是真实来源，不会是回环。
func IsPrivateRemote(remoteAddr string) bool {
	host, _, err := net.SplitHostPort(remoteAddr)
	if err != nil {
		host = remoteAddr
	}
	ip := net.ParseIP(host)
	if ip == nil {
		return false
	}
	if ip.IsLoopback() {
		return true
	}
	return ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast()
}
