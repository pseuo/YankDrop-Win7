package lanshare

import (
	"bytes"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/yankdrop/client/internal/netguard"
	"time"
	"unicode/utf8"
)

/*
 * 同名并发上传必须各写各的。
 *
 * 复现的是「两台手机同时传 IMG_0001.jpg」：旧实现先 uniquePath 查空、
 * 再用 O_TRUNC 打开，两条流会写同一个 .ydpart，最后落盘一张两半拼起来的
 * 坏图，而两台手机都显示「已送达」。现在靠 O_EXCL 抢占，输的一方换名。
 */
func TestConcurrentSameNameUploads(t *testing.T) {
	s, dir := newTestServer(t, 0)
	h := s.Handler()

	const n = 4
	var wg sync.WaitGroup
	payloads := make([]string, n)
	for i := 0; i < n; i++ {
		payloads[i] = strings.Repeat(fmt.Sprintf("%d", i), 2000)
	}

	wg.Add(n)
	for i := 0; i < n; i++ {
		go func(i int) {
			defer wg.Done()
			// 服务端「同时最多 2 个上传」是刻意的磁盘保护，撞上 429 就退避重试
			// ——手机页面现在也是这么做的。这里断言的是「重试之后不丢、不串」。
			for attempt := 0; attempt < 20; attempt++ {
				body := bytes.NewReader([]byte(payloads[i]))
				rec := do(t, h, http.MethodPost, "/api/upload?name=IMG_0001.jpg", body, true)
				if rec.Code == http.StatusOK {
					return
				}
				if rec.Code != http.StatusTooManyRequests {
					t.Errorf("第 %d 条上传失败：%d %s", i, rec.Code, rec.Body.String())
					return
				}
				time.Sleep(20 * time.Millisecond)
			}
			t.Errorf("第 %d 条上传一直 429", i)
		}(i)
	}
	wg.Wait()

	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != n {
		names := make([]string, 0, len(entries))
		for _, e := range entries {
			names = append(names, e.Name())
		}
		t.Fatalf("应有 %d 个互不覆盖的文件，实际 %d：%v", n, len(entries), names)
	}

	// 每个文件的内容都必须完整等于某一份 payload——拼坏的文件会在这里露出来。
	left := map[string]int{}
	for i, p := range payloads {
		left[p] = i
	}
	for _, e := range entries {
		if strings.HasSuffix(e.Name(), ".ydpart") {
			t.Fatalf("不该留下 .ydpart：%s", e.Name())
		}
		b, err := os.ReadFile(filepath.Join(dir, e.Name()))
		if err != nil {
			t.Fatal(err)
		}
		if _, ok := left[string(b)]; !ok {
			t.Fatalf("%s 的内容不是任何一份完整 payload（长度 %d）", e.Name(), len(b))
		}
		delete(left, string(b))
	}
}

// TestSanitizeNameLongCJK 保证超长中文名被截断后仍是合法 UTF-8。
// 按字节切会把一个汉字劈成两半，文件名在 Windows 与手机上都显示成「□」。
func TestSanitizeNameLongCJK(t *testing.T) {
	long := strings.Repeat("设计稿", 80) + ".psd"
	got := netguard.SanitizeName(long)
	if !utf8.ValidString(got) {
		t.Fatalf("截断后不是合法 UTF-8：%q", got)
	}
	if len(got) > 255 {
		t.Fatalf("文件名仍超过单段上限：%d 字节", len(got))
	}
	if !strings.HasSuffix(got, ".psd") {
		t.Fatalf("扩展名丢了：%q", got)
	}
	if !strings.HasPrefix(got, "设计稿") {
		t.Fatalf("开头被改坏了：%q", got)
	}
}

// TestDownloadSupportsRange 保证手机端能断点续传 / 分片下载。
// 手写 io.Copy 的版本会无视 Range，只回 200 + 全量，系统下载器会一直从头再来。
func TestDownloadSupportsRange(t *testing.T) {
	s, dir := newTestServer(t, 0)
	content := []byte("0123456789abcdef")
	p := filepath.Join(dir, "range.txt")
	if err := os.WriteFile(p, content, 0o600); err != nil {
		t.Fatal(err)
	}
	s.SetShared([]string{p})
	h := s.Handler()

	if rec := do(t, h, http.MethodGet, "/d/f1", nil, true); rec.Code != http.StatusOK {
		t.Fatalf("不带 Range 应 200，实际 %d", rec.Code)
	}

	req := httptest.NewRequest(http.MethodGet, "/d/f1", nil)
	req.RemoteAddr = "192.168.1.7:51234"
	req.AddCookie(&http.Cookie{Name: "yd_share", Value: "test-token"})
	req.Header.Set("Range", "bytes=4-7")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusPartialContent {
		t.Fatalf("带 Range 应 206，实际 %d", rec.Code)
	}
	if got := rec.Body.String(); got != "4567" {
		t.Fatalf("Range 内容不对：%q", got)
	}
}
