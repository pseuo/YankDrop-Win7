package lanshare

// 新增能力的集成测试：分块断点续传、打包下载、文字推送、图片预览。
// 与 server_test.go 同一套 httptest 手法，不占真实端口。

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestChunkedUploadResume(t *testing.T) {
	s, dir := newTestServer(t, 0)
	h := s.Handler()

	payload := bytes.Repeat([]byte("yankdrop-block-"), 400) // 6000 字节
	total := int64(len(payload))
	uid := "u-test-1"

	postChunk := func(off int64, body []byte) *httptest.ResponseRecorder {
		url := "/api/upload?name=photo.jpg&id=" + uid + "&off=" + itoa(off) + "&total=" + itoa(total)
		rec := do(t, h, http.MethodPost, url, bytes.NewReader(body), true)
		return rec
	}

	// 第一块：4000 字节，成功但未收满。
	rec := postChunk(0, payload[:4000])
	if rec.Code != http.StatusOK {
		t.Fatalf("第一块应 200，实际 %d：%s", rec.Code, rec.Body.String())
	}
	var res struct{ Bytes int64 }
	if err := json.Unmarshal(rec.Body.Bytes(), &res); err != nil || res.Bytes != 4000 {
		t.Fatalf("响应应报 bytes=4000，实际 %s", rec.Body.String())
	}

	// 模拟断线重连：探针应报 4000。
	rec = do(t, h, http.MethodGet, "/api/upload?probe=1&id="+uid, nil, true)
	if rec.Code != http.StatusOK {
		t.Fatalf("探针应 200，实际 %d", rec.Code)
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &res); err != nil || res.Bytes != 4000 {
		t.Fatalf("探针应报 bytes=4000，实际 %s", rec.Body.String())
	}

	// 偏移不对的块必须被 409 挡回去（并把真实字节带回来）。
	rec = postChunk(100, payload[100:200])
	if rec.Code != http.StatusConflict {
		t.Fatalf("错位块应 409，实际 %d", rec.Code)
	}

	// 续传收尾：剩下的 2000 字节，收满 total 应 done。
	rec = postChunk(4000, payload[4000:])
	if rec.Code != http.StatusOK {
		t.Fatalf("收尾块应 200，实际 %d：%s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), `"done":true`) {
		t.Fatalf("收尾块应带 done:true，实际 %s", rec.Body.String())
	}

	// 落盘内容必须逐字节一致，且不再有 .ydpart 残件。
	got, err := os.ReadFile(filepath.Join(dir, "photo.jpg"))
	if err != nil {
		t.Fatalf("文件未落盘：%v", err)
	}
	if !bytes.Equal(got, payload) {
		t.Fatalf("落盘内容不一致：收到 %d 字节，期望 %d", len(got), len(payload))
	}
	if _, err := os.Stat(filepath.Join(dir, "photo.jpg.ydpart")); !os.IsNotExist(err) {
		t.Fatal("收满后 .ydpart 应已改名消失")
	}
}

func TestChunkedUploadTotalTooBig(t *testing.T) {
	s, _ := newTestServer(t, 1000) // 上限 1000 字节
	h := s.Handler()
	rec := do(t, h, http.MethodPost,
		"/api/upload?name=big.bin&id=u2&off=0&total=5000", bytes.NewReader(make([]byte, 100)), true)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("total 超上限应 400，实际 %d", rec.Code)
	}
}

func TestZipDownload(t *testing.T) {
	s, _ := newTestServer(t, 0)
	h := s.Handler()
	src1 := filepath.Join(t.TempDir(), "a.txt")
	src2 := filepath.Join(t.TempDir(), "a.txt") // 同名文件，包内应去重
	_ = os.WriteFile(src1, []byte("first"), 0o644)
	_ = os.WriteFile(src2, []byte("second"), 0o644)
	s.SetShared([]string{src1, src2})

	rec := do(t, h, http.MethodGet, "/api/zip", nil, true)
	if rec.Code != http.StatusOK {
		t.Fatalf("zip 应 200，实际 %d", rec.Code)
	}
	if ct := rec.Header().Get("Content-Type"); ct != "application/zip" {
		t.Fatalf("Content-Type 应为 application/zip，实际 %s", ct)
	}
	zr, err := zip.NewReader(bytes.NewReader(rec.Body.Bytes()), int64(rec.Body.Len()))
	if err != nil {
		t.Fatalf("响应不是合法 zip：%v", err)
	}
	if len(zr.File) != 2 {
		t.Fatalf("zip 应有 2 个条目，实际 %d", len(zr.File))
	}
	seen := map[string]bool{}
	for _, f := range zr.File {
		if seen[f.Name] {
			t.Fatalf("zip 内重名：%s", f.Name)
		}
		seen[f.Name] = true
	}
	// 空列表应 404 而不是吐一个空包。
	s.SetShared(nil)
	if rec := do(t, h, http.MethodGet, "/api/zip", nil, true); rec.Code != http.StatusNotFound {
		t.Fatalf("无文件时 zip 应 404，实际 %d", rec.Code)
	}
}

func TestPushTextAndInfo(t *testing.T) {
	s, _ := newTestServer(t, 0)
	h := s.Handler()

	// 没推过文字时 info 不应带 pushed 字段。
	rec := do(t, h, http.MethodGet, "/api/info", nil, true)
	if strings.Contains(rec.Body.String(), "pushed") {
		t.Fatal("未推送时 info 不应带 pushed")
	}

	s.PushText("验证码 8848")
	rec = do(t, h, http.MethodGet, "/api/info", nil, true)
	if !strings.Contains(rec.Body.String(), `"验证码 8848"`) {
		t.Fatalf("info 应带推送文字，实际 %s", rec.Body.String())
	}
}

func TestImagePreviewInline(t *testing.T) {
	s, _ := newTestServer(t, 0)
	h := s.Handler()
	dir := t.TempDir()
	img := filepath.Join(dir, "pic.png")
	txt := filepath.Join(dir, "doc.txt")
	_ = os.WriteFile(img, []byte("PNGDATA"), 0o644)
	_ = os.WriteFile(txt, []byte("hello"), 0o644)
	files := s.SetShared([]string{img, txt})

	// 图片 ?preview=1：内联 + 正确 MIME。
	imgID := ""
	txtID := ""
	for _, f := range files {
		if strings.HasSuffix(f.Name, ".png") {
			imgID = f.ID
		} else {
			txtID = f.ID
		}
	}
	rec := do(t, h, http.MethodGet, "/d/"+imgID+"?preview=1", nil, true)
	if rec.Code != http.StatusOK || rec.Header().Get("Content-Type") != "image/png" {
		t.Fatalf("图片预览应 200 + image/png，实际 %d %s", rec.Code, rec.Header().Get("Content-Type"))
	}
	if cd := rec.Header().Get("Content-Disposition"); !strings.HasPrefix(cd, "inline") {
		t.Fatalf("图片预览应 inline，实际 %s", cd)
	}
	// 文本文件即便带上 preview=1 也必须仍是 attachment（svg/任意类型不开放内联）。
	rec = do(t, h, http.MethodGet, "/d/"+txtID+"?preview=1", nil, true)
	if cd := rec.Header().Get("Content-Disposition"); !strings.HasPrefix(cd, "attachment") {
		t.Fatalf("非图片不得内联，实际 %s", cd)
	}
	// info 里 txt 不应标 img。
	rec = do(t, h, http.MethodGet, "/api/info", nil, true)
	if !strings.Contains(rec.Body.String(), `"img":true`) {
		t.Fatal("info 应为图片标 img:true")
	}
}

func TestSessionJanitorClosesIdle(t *testing.T) {
	s, dir := newTestServer(t, 0)
	uid := "u-idle"
	_ = os.WriteFile(filepath.Join(dir, "half.bin.ydpart"), []byte("half"), 0o644)
	f, _ := os.OpenFile(filepath.Join(dir, "half.bin.ydpart"), os.O_RDWR, 0o600)
	s.sessions[uid] = &uploadSession{id: uid, final: filepath.Join(dir, "half.bin"),
		part: filepath.Join(dir, "half.bin.ydpart"), total: 100, bytes: 4, f: f,
		last: time.Now().Add(-2 * sessionIdleTTL)}
	s.cleanStaleSessions()
	if _, ok := s.sessions[uid]; ok {
		t.Fatal("闲置会话应被清扫除名")
	}
}

// itoa 免依赖 strconv 在测试 URL 里拼数字。
func itoa(n int64) string {
	return fmtInt(n)
}

func fmtInt(n int64) string {
	if n == 0 {
		return "0"
	}
	var b [20]byte
	i := len(b)
	neg := n < 0
	if neg {
		n = -n
	}
	for n > 0 {
		i--
		b[i] = byte('0' + n%10)
		n /= 10
	}
	if neg {
		i--
		b[i] = '-'
	}
	return string(b[i:])
}

var _ = io.Discard // 保持 io 导入（未来用例用）
