package netguard

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// do 向一个包了守卫的 handler 发请求，可选带令牌 Cookie。
func do(t *testing.T, h http.Handler, method, target, remote, cookie string, hdr map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(method, target, nil)
	req.RemoteAddr = remote
	if cookie != "" {
		req.AddCookie(&http.Cookie{Name: "yd_drive", Value: cookie})
	}
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func newGuard(t *testing.T, ttl time.Duration) http.Handler {
	t.Helper()
	g := New(Config{Token: "test-token", TTL: ttl, CookieName: "yd_drive"})
	return g.Wrap(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("ok"))
	}))
}

func TestGuardTokenRequired(t *testing.T) {
	h := newGuard(t, 0)
	const lan = "192.168.1.7:51234"

	if rec := do(t, h, http.MethodGet, "/", lan, "", nil); rec.Code != http.StatusForbidden {
		t.Fatalf("无令牌应 403，实际 %d", rec.Code)
	}
	if rec := do(t, h, http.MethodGet, "/?t=wrong", lan, "", nil); rec.Code != http.StatusForbidden {
		t.Fatalf("错令牌应 403，实际 %d", rec.Code)
	}
	if rec := do(t, h, http.MethodGet, "/?t=test-token", lan, "", nil); rec.Code != http.StatusOK {
		t.Fatalf("正确令牌应 200，实际 %d", rec.Code)
	}
	if rec := do(t, h, http.MethodGet, "/", lan, "test-token", nil); rec.Code != http.StatusOK {
		t.Fatalf("Cookie 放行应 200，实际 %d", rec.Code)
	}
}

func TestGuardURLTokenRedeemedOnce(t *testing.T) {
	h := newGuard(t, 0)
	const lan = "192.168.1.7:51234"

	if rec := do(t, h, http.MethodGet, "/?t=test-token", lan, "", nil); rec.Code != http.StatusOK {
		t.Fatalf("首次兑换应 200，实际 %d", rec.Code)
	}
	// 兑换过一次后，同一个 ?t= 链接立即作废——转发出去的链接不再是钥匙。
	if rec := do(t, h, http.MethodGet, "/?t=test-token", lan, "", nil); rec.Code != http.StatusForbidden {
		t.Fatalf("二次兑换应 403，实际 %d", rec.Code)
	}
	// 但同一部手机（已种 Cookie）再次打开这条链接是正常路径：
	// ?t= 已废不算数，按 Cookie 放行。
	if rec := do(t, h, http.MethodGet, "/?t=test-token", lan, "test-token", nil); rec.Code != http.StatusOK {
		t.Fatalf("已兑换 ?t= + 有效 Cookie 应放行，实际 %d", rec.Code)
	}
	// Cookie 本身继续有效。
	if rec := do(t, h, http.MethodGet, "/", lan, "test-token", nil); rec.Code != http.StatusOK {
		t.Fatalf("Cookie 应继续放行，实际 %d", rec.Code)
	}
}

func TestGuardLANOnly(t *testing.T) {
	h := newGuard(t, 0)
	// 公网地址即使带着正确令牌也必须拒——没有登录态的页面只靠这层边界。
	if rec := do(t, h, http.MethodGet, "/", "203.0.113.9:443", "test-token", nil); rec.Code != http.StatusForbidden {
		t.Fatalf("公网来源应 403，实际 %d", rec.Code)
	}
	for _, lan := range []string{"192.168.1.7:51234", "10.0.0.3:80", "127.0.0.1:9000", "[fe80::1]:443"} {
		if rec := do(t, h, http.MethodGet, "/", lan, "test-token", nil); rec.Code != http.StatusOK {
			t.Fatalf("私网/回环 %s 应放行，实际 %d", lan, rec.Code)
		}
	}
}

func TestGuardBlocksCrossSite(t *testing.T) {
	h := newGuard(t, 0)
	const lan = "192.168.1.7:51234"
	// 顶层导航 + Cookie 就是「驱动式下载」的攻击载荷，cross-site 一律拒。
	rec := do(t, h, http.MethodGet, "/", lan, "test-token", map[string]string{"Sec-Fetch-Site": "cross-site"})
	if rec.Code != http.StatusForbidden {
		t.Fatalf("cross-site 应 403，实际 %d", rec.Code)
	}
	for _, site := range []string{"same-origin", "none"} {
		rec := do(t, h, http.MethodGet, "/", lan, "test-token", map[string]string{"Sec-Fetch-Site": site})
		if rec.Code != http.StatusOK {
			t.Fatalf("Sec-Fetch-Site=%s 应放行，实际 %d", site, rec.Code)
		}
	}
	// 老浏览器不发这个头：缺少时放行。
	if rec := do(t, h, http.MethodGet, "/", lan, "test-token", nil); rec.Code != http.StatusOK {
		t.Fatalf("缺 Sec-Fetch-Site 应放行，实际 %d", rec.Code)
	}
}

func TestGuardTokenExpiry(t *testing.T) {
	// TTL 已过的守卫：即使 Cookie 正确也必须 403——
	// 「过期令牌继续可用到自然结束」会让有效期形同虚设。
	h := newGuard(t, 10*time.Millisecond)
	time.Sleep(30 * time.Millisecond)
	rec := do(t, h, http.MethodGet, "/", "192.168.1.7:51234", "test-token", nil)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("过期令牌应 403，实际 %d", rec.Code)
	}
}

func TestGuardSetsSecurityHeaders(t *testing.T) {
	h := newGuard(t, 0)
	rec := do(t, h, http.MethodGet, "/", "192.168.1.7:51234", "test-token", nil)
	for k, want := range map[string]string{
		"X-Content-Type-Options": "nosniff",
		"X-Frame-Options":        "DENY",
		"Referrer-Policy":        "no-referrer",
	} {
		if got := rec.Header().Get(k); got != want {
			t.Fatalf("响应头 %s = %q，应为 %q", k, got, want)
		}
	}
	if csp := rec.Header().Get("Content-Security-Policy"); !strings.Contains(csp, "default-src 'none'") {
		t.Fatalf("CSP 应关死 default-src：%q", csp)
	}
}
