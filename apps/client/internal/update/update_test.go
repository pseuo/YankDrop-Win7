package update

// 更新检查的单元测试。不联网：Evaluate 是纯函数，Check 用 httptest。
//
// 要锁的核心是**信任语义**：
//  1. 有公钥时，签名无效/缺失必须报错（fail closed）；
//  2. 没公钥时，结果里 Verified 必须为 false——不能假装验过；
//  3. 版本比较只在真的更新时才说「有新版本」。

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/yankdrop/client/internal/releasesign"
)

// signedMetadata 造一份带合法签名的 metadata，返回它和公钥 hex。
func signedMetadata(t *testing.T, ver, sha string) (Metadata, string) {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	md := Metadata{
		Version:     ver,
		ReleasedAt:  "2026-11-26T00:00:00Z",
		SHA256:      sha,
		Signature:   releasesign.Sign(priv, sha),
		DownloadURL: "https://example.com/YankDrop.zip",
	}
	return md, hex.EncodeToString(pub)
}

const testSHA = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

func TestEvaluateNewerWithValidSignature(t *testing.T) {
	md, pub := signedMetadata(t, "0.8.0", testSHA)
	res, err := Evaluate(md, "0.7.1", pub)
	if err != nil {
		t.Fatalf("验签应通过：%v", err)
	}
	if !res.Newer || !res.Verified || !res.Trusted {
		t.Fatalf("结论不符：%+v", res)
	}
	if res.Latest != "0.8.0" || res.Current != "0.7.1" {
		t.Fatalf("版本字段不符：%+v", res)
	}
}

func TestEvaluateSameVersionIsNotNewer(t *testing.T) {
	md, pub := signedMetadata(t, "0.7.1", testSHA)
	res, err := Evaluate(md, "0.7.1", pub)
	if err != nil {
		t.Fatal(err)
	}
	if res.Newer {
		t.Fatalf("同版本不该报有新版本：%+v", res)
	}
}

func TestEvaluateOlderReleaseIsNotNewer(t *testing.T) {
	// 用户手动装了更新的版本（或回滚过），发布页还是旧的：
	// 不能提示「有新版本」，否则每次检查都在骗人。
	md, pub := signedMetadata(t, "0.7.0", testSHA)
	res, err := Evaluate(md, "0.7.1", pub)
	if err != nil {
		t.Fatal(err)
	}
	if res.Newer {
		t.Fatalf("旧版本不该报有新版本：%+v", res)
	}
}

func TestEvaluateBadSignatureFailsClosed(t *testing.T) {
	md, pub := signedMetadata(t, "0.8.0", testSHA)
	// 篡改：换一个字节的 sha256，签名就不再对得上。
	md.SHA256 = strings.Repeat("f", 64)
	if _, err := Evaluate(md, "0.7.1", pub); err == nil {
		t.Fatal("签名不匹配必须报错")
	}
}

func TestEvaluateMissingSignatureFailsClosed(t *testing.T) {
	md, pub := signedMetadata(t, "0.8.0", testSHA)
	md.Signature = ""
	if _, err := Evaluate(md, "0.7.1", pub); err == nil {
		t.Fatal("有公钥但缺签名必须报错")
	}
}

func TestEvaluateMissingSHAWithKeysFails(t *testing.T) {
	md, pub := signedMetadata(t, "0.8.0", testSHA)
	md.SHA256 = ""
	if _, err := Evaluate(md, "0.7.1", pub); err == nil {
		t.Fatal("有公钥但没有 sha256 时无法验签，必须报错")
	}
}

func TestEvaluateUntrustedBuildDoesNotClaimVerified(t *testing.T) {
	// 开发构建（没注入公钥）：可以比较版本，但绝不能声称验过。
	md, _ := signedMetadata(t, "0.8.0", testSHA)
	res, err := Evaluate(md, "0.7.1", "")
	if err != nil {
		t.Fatalf("无公钥时不该报错：%v", err)
	}
	if res.Verified {
		t.Fatal("没有公钥却声称 Verified=true")
	}
	if res.Trusted {
		t.Fatal("没有公钥却声称 Trusted=true")
	}
	if !res.Newer {
		t.Fatal("版本比较仍应生效")
	}
}

func TestEvaluateBadVersionRejected(t *testing.T) {
	for _, v := range []string{"", "abc", "1.2", "1.2.3.4", "v", "1..3"} {
		if _, err := Evaluate(Metadata{Version: v, SHA256: testSHA}, "0.7.1", ""); err == nil {
			t.Errorf("版本号 %q 应被拒", v)
		}
	}
}

func TestEvaluateBadSHARejected(t *testing.T) {
	md, _ := signedMetadata(t, "0.8.0", testSHA)
	md.SHA256 = "not-a-hash"
	if _, err := Evaluate(md, "0.7.1", ""); err == nil {
		t.Fatal("非法 sha256 应被拒")
	}
}

func TestCompareVersions(t *testing.T) {
	cases := []struct {
		a, b string
		want int
	}{
		{"0.7.1", "0.7.1", 0},
		{"0.7.0", "0.7.1", -1},
		{"0.7.2", "0.7.1", 1},
		{"0.10.0", "0.9.9", 1},
		{"1.0.0", "0.99.99", 1},
		{"v0.8.0", "0.7.1", 1},
		{"1.0.0-rc1", "1.0.0", -1},
		{"1.0.0", "1.0.0-rc1", 1},
		{"1.0.0-rc1", "1.0.0-rc1", 0},
	}
	for _, c := range cases {
		if got := CompareVersions(c.a, c.b); got != c.want {
			t.Errorf("CompareVersions(%q, %q) = %d，期望 %d", c.a, c.b, got, c.want)
		}
	}
}

func TestCheckRejectsNonHTTPS(t *testing.T) {
	for _, u := range []string{"http://example.com/x.json", "file:///etc/passwd", "ftp://x/y"} {
		if _, err := Check(context.Background(), nil, u); err != ErrInsecureURL {
			t.Errorf("%q 应被拒为不安全地址，实际 %v", u, err)
		}
	}
}

func TestCheckFetchesAndVerifies(t *testing.T) {
	md, pub := signedMetadata(t, "0.9.0", testSHA)
	body, err := json.Marshal(md)
	if err != nil {
		t.Fatal(err)
	}
	// httptest 默认是 http；Check 要求 https，所以这里测 Evaluate 的
	// 网络前段是分开的：用一台假服务器验证「能拉下来并解析」，
	// 再手工把 PublicKeys 换成它的公钥。
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Accept") != "application/json" {
			t.Errorf("应声明 Accept: application/json，实际 %q", r.Header.Get("Accept"))
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(body)
	}))
	defer srv.Close()

	old := PublicKeys
	PublicKeys = pub
	t.Cleanup(func() { PublicKeys = old })

	res, err := Check(context.Background(), srv.Client(), srv.URL)
	if err != nil {
		t.Fatalf("检查失败：%v", err)
	}
	if !res.Verified || !res.Newer {
		t.Fatalf("结论不符：%+v", res)
	}
}

func TestCheckReportsHTTPError(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.NotFound(w, r)
	}))
	defer srv.Close()
	if _, err := Check(context.Background(), srv.Client(), srv.URL); err == nil {
		t.Fatal("404 应报错")
	}
}

func TestCheckRejectsHTMLBody(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("<html>not json</html>"))
	}))
	defer srv.Close()
	if _, err := Check(context.Background(), srv.Client(), srv.URL); err == nil {
		t.Fatal("HTML 响应应报错（而不是当成 JSON 解析出空结构）")
	}
}
