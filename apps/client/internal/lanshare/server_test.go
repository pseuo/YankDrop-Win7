package lanshare

import (
	"bytes"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/yankdrop/client/internal/netguard"
)

// newTestServer 造一个只跑在内存里的实例（用 httptest，不占真实端口）。
func newTestServer(t *testing.T, maxBytes int64) (*Server, string) {
	t.Helper()
	dir := t.TempDir()
	s := New(Options{DestDir: dir, Token: "test-token", DeviceName: "测试机", MaxBytes: maxBytes})
	return s, dir
}

// do 发一个来自私网地址的请求。
func do(t *testing.T, h http.Handler, method, target string, body io.Reader, cookie bool) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(method, target, body)
	req.RemoteAddr = "192.168.1.7:51234"
	if cookie {
		req.AddCookie(&http.Cookie{Name: "yd_share", Value: "test-token"})
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestTokenRequired(t *testing.T) {
	s, _ := newTestServer(t, 0)
	h := s.Handler()

	if rec := do(t, h, http.MethodGet, "/api/info", nil, false); rec.Code != http.StatusForbidden {
		t.Fatalf("无令牌应 403，实际 %d", rec.Code)
	}
	if rec := do(t, h, http.MethodGet, "/api/info?t=wrong", nil, false); rec.Code != http.StatusForbidden {
		t.Fatalf("错令牌应 403，实际 %d", rec.Code)
	}
	if rec := do(t, h, http.MethodGet, "/api/info?t=test-token", nil, false); rec.Code != http.StatusOK {
		t.Fatalf("正确令牌应 200，实际 %d", rec.Code)
	}
}

func TestLANOnly(t *testing.T) {
	s, _ := newTestServer(t, 0)
	h := s.Handler()

	req := httptest.NewRequest(http.MethodGet, "/api/info", nil)
	req.RemoteAddr = "203.0.113.9:443" // 公网地址
	req.AddCookie(&http.Cookie{Name: "yd_share", Value: "test-token"})
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusForbidden {
		t.Fatalf("公网来源应 403，实际 %d", rec.Code)
	}
}

func TestUploadSanitizesAndRenames(t *testing.T) {
	s, dir := newTestServer(t, 0)
	h := s.Handler()

	// 名字里带路径穿越：必须落到 destDir 下，且只保留基名。
	rec := do(t, h, http.MethodPost, "/api/upload?name="+netguard.URLEncode("../../evil.txt"),
		strings.NewReader("hello"), true)
	if rec.Code != http.StatusOK {
		t.Fatalf("上传失败：%d %s", rec.Code, rec.Body.String())
	}
	if _, err := os.Stat(filepath.Join(dir, "evil.txt")); err != nil {
		t.Fatalf("文件没有落在收件目录：%v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, "..", "evil.txt")); err == nil {
		t.Fatal("发生了路径穿越")
	}

	// 同名第二次：应改名而不是覆盖。
	rec = do(t, h, http.MethodPost, "/api/upload?name=evil.txt", strings.NewReader("second"), true)
	if rec.Code != http.StatusOK {
		t.Fatalf("第二次上传失败：%d", rec.Code)
	}
	data, err := os.ReadFile(filepath.Join(dir, "evil.txt"))
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != "hello" {
		t.Fatalf("原文件被覆盖了：%q", data)
	}
	if _, err := os.Stat(filepath.Join(dir, "evil (2).txt")); err != nil {
		t.Fatalf("没有生成改名后的文件：%v", err)
	}
}

func TestUploadRejectsOversize(t *testing.T) {
	s, dir := newTestServer(t, 8)
	h := s.Handler()

	rec := do(t, h, http.MethodPost, "/api/upload?name=big.bin", bytes.NewReader(make([]byte, 32)), true)
	if rec.Code == http.StatusOK {
		t.Fatal("超限文件不该被接受")
	}
	entries, _ := os.ReadDir(dir)
	if len(entries) != 0 {
		t.Fatalf("超限文件留下了残骸：%v", entries)
	}
}

func TestDownloadShared(t *testing.T) {
	s, dir := newTestServer(t, 0)
	path := filepath.Join(dir, "报告.txt")
	if err := os.WriteFile(path, []byte("payload"), 0o600); err != nil {
		t.Fatal(err)
	}
	shared := s.SetShared([]string{path, filepath.Join(dir, "missing.txt")})
	if len(shared) != 1 {
		t.Fatalf("应只接受存在的文件，实际 %d", len(shared))
	}

	h := s.Handler()
	rec := do(t, h, http.MethodGet, "/d/"+shared[0].ID, nil, true)
	if rec.Code != http.StatusOK || rec.Body.String() != "payload" {
		t.Fatalf("下载失败：%d %q", rec.Code, rec.Body.String())
	}
	if cd := rec.Header().Get("Content-Disposition"); !strings.Contains(cd, "UTF-8''") {
		t.Fatalf("中文名应按 RFC 5987 编码，实际 %q", cd)
	}

	// 不存在的 id 不能把目录里的其他文件吐出来。
	if rec := do(t, h, http.MethodGet, "/d/f99", nil, true); rec.Code != http.StatusNotFound {
		t.Fatalf("未知 id 应 404，实际 %d", rec.Code)
	}
}

func TestTextCallback(t *testing.T) {
	dir := t.TempDir()
	var got string
	s := New(Options{DestDir: dir, Token: "test-token", OnText: func(t string) { got = t }})
	h := s.Handler()

	rec := do(t, h, http.MethodPost, "/api/text", strings.NewReader("一段话"), true)
	if rec.Code != http.StatusOK {
		t.Fatalf("文本发送失败：%d", rec.Code)
	}
	if got != "一段话" {
		t.Fatalf("回调没拿到文本：%q", got)
	}
}

// PWA 资产（清单 + 图标）必须能带 Cookie 正常下发，且 CSP 放行 manifest——
// 「添加到主屏幕」的三件套少一件，手机上就装不成独立窗口。
func TestPWAAssetsServed(t *testing.T) {
	s, _ := newTestServer(t, 0)
	h := s.Handler()

	cases := []struct {
		path    string
		ct      string
		pattern string
	}{
		{"/manifest.webmanifest", "application/manifest+json", `"name": "拽一下 · 手机互传"`},
		{"/icon.svg", "image/svg+xml", "<svg"},
		{"/icon-192.png", "image/png", ""},
	}
	for _, c := range cases {
		rec := do(t, h, http.MethodGet, c.path, nil, true)
		if rec.Code != http.StatusOK {
			t.Fatalf("%s 应 200，实际 %d", c.path, rec.Code)
		}
		if got := rec.Header().Get("Content-Type"); got != c.ct {
			t.Fatalf("%s Content-Type 应为 %s，实际 %s", c.path, c.ct, got)
		}
		if c.pattern != "" && !strings.Contains(rec.Body.String(), c.pattern) {
			t.Fatalf("%s 内容不符：%q", c.path, rec.Body.String()[:80])
		}
		if !strings.Contains(rec.Header().Get("Content-Security-Policy"), "manifest-src 'self'") {
			t.Fatalf("CSP 应放行 manifest-src 'self'")
		}
	}

	// 清单里的 start_url 必须是 "/"：PWA 从主屏图标打开时不带 ?t= 令牌，
	// 落在过期态（页面会提示重新扫码），不能指向带令牌的 URL 把钥匙烤进清单。
	manifest := do(t, h, http.MethodGet, "/manifest.webmanifest", nil, true).Body.String()
	if !strings.Contains(manifest, `"start_url": "/"`) {
		t.Fatal("start_url 必须是 /（不能把令牌烤进清单）")
	}
}
