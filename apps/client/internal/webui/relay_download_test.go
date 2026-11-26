package webui

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/yankdrop/client/internal/api"
)

// relayTestServer 起一个假的跨网服务器：/api/v1/me 验令牌，
// /api/v1/receive/:code 给清单，/api/v1/relay/:code/files/:i 给字节。
// 只实现 ui 取件真正用到的三个端点。
func relayTestServer(t *testing.T, files []api.FileMeta, body []byte, rangeOK bool) *httptest.Server {
	t.Helper()
	mux := http.NewServeMux()
	mux.HandleFunc("/api/v1/me", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") == "" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		_ = json.NewEncoder(w).Encode(api.WhoAmI{Email: "a@b.c", Scopes: []string{"transfers:write"}})
	})
	mux.HandleFunc("/api/v1/receive/", func(w http.ResponseWriter, r *http.Request) {
		code := strings.TrimPrefix(r.URL.Path, "/api/v1/receive/")
		_ = json.NewEncoder(w).Encode(api.Transfer{
			Code: code, Files: files, Status: "completed",
		})
	})
	mux.HandleFunc("/api/v1/relay/", func(w http.ResponseWriter, r *http.Request) {
		// 路径形如 /api/v1/relay/<code>/files/<idx>
		if !strings.Contains(r.URL.Path, "/files/") {
			http.NotFound(w, r)
			return
		}
		start := int64(0)
		if rh := r.Header.Get("Range"); rh != "" && rangeOK {
			// bytes=N-
			var n int64
			if _, err := fmtSscanf(rh, &n); err == nil {
				start = n
			}
			w.Header().Set("Content-Range", contentRange(start, int64(len(body))))
			w.WriteHeader(http.StatusPartialContent)
		}
		_, _ = w.Write(body[start:])
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv
}

func fmtSscanf(rh string, n *int64) (int, error) {
	trimmed := strings.TrimSuffix(strings.TrimPrefix(rh, "bytes="), "-")
	var v int64
	for _, c := range trimmed {
		if c < '0' || c > '9' {
			return 0, io.ErrUnexpectedEOF
		}
		v = v*10 + int64(c-'0')
	}
	*n = v
	return 1, nil
}

func contentRange(start, size int64) string {
	if size == 0 {
		return ""
	}
	return "bytes " + itoa(start) + "-" + itoa(size-1) + "/" + itoa(size)
}

func itoa(v int64) string {
	if v == 0 {
		return "0"
	}
	var b []byte
	for v > 0 {
		b = append([]byte{byte('0' + v%10)}, b...)
		v /= 10
	}
	return string(b)
}

// TestRelayDownloadWritesAndRenames 端到端：取件把 .ydpart 写成正式文件。
func TestRelayDownloadWritesAndRenames(t *testing.T) {
	body := []byte("relay payload bytes")
	files := []api.FileMeta{{Name: "a.txt", Size: int64(len(body)), Mime: "text/plain"}}
	srv := relayTestServer(t, files, body, true)

	s, _ := newTestService(t)
	dest := t.TempDir()
	c, err := api.NewPatClient(srv.URL, "ydp_test_token_1234567890")
	if err != nil {
		t.Fatal(err)
	}
	task := &relayTaskState{ID: "d1", State: "running", Dir: "down", Files: 1, Total: int64(len(body))}
	var done int64
	if err := s.relayDownloadFile(context.Background(), c, "code1", 0, "a.txt", int64(len(body)), dest, task, &done); err != nil {
		t.Fatalf("取件失败：%v", err)
	}
	got, err := os.ReadFile(filepath.Join(dest, "a.txt"))
	if err != nil {
		t.Fatalf("目标文件不存在：%v", err)
	}
	if string(got) != string(body) {
		t.Fatalf("内容不符：%q", got)
	}
	if _, err := os.Stat(filepath.Join(dest, "a.txt.ydpart")); !os.IsNotExist(err) {
		t.Fatal("收满后 .ydpart 应已改名消失")
	}
	if done != int64(len(body)) {
		t.Fatalf("进度计数不符：%d", done)
	}
}

// TestRelayDownloadResumesFromPart 本地残件多长就从哪里接着下（Range）。
func TestRelayDownloadResumesFromPart(t *testing.T) {
	body := []byte("0123456789")
	files := []api.FileMeta{{Name: "b.bin", Size: int64(len(body))}}
	srv := relayTestServer(t, files, body, true)

	s, _ := newTestService(t)
	dest := t.TempDir()
	// 预置一个 4 字节的残件（正确前缀）。
	if err := os.WriteFile(filepath.Join(dest, "b.bin.ydpart"), body[:4], 0o600); err != nil {
		t.Fatal(err)
	}
	c, _ := api.NewPatClient(srv.URL, "ydp_test_token_1234567890")
	task := &relayTaskState{ID: "d2", State: "running", Dir: "down", Files: 1, Total: int64(len(body))}
	var done int64
	if err := s.relayDownloadFile(context.Background(), c, "code2", 0, "b.bin", int64(len(body)), dest, task, &done); err != nil {
		t.Fatalf("续传失败：%v", err)
	}
	got, _ := os.ReadFile(filepath.Join(dest, "b.bin"))
	if string(got) != string(body) {
		t.Fatalf("续传后内容不符：%q", got)
	}
	// 续传只应写入剩下的 6 字节。
	if done != int64(len(body)-4) {
		t.Fatalf("续传进度应只算本次写入，实际 %d", done)
	}
}

// TestRelayDownloadServerIgnoringRangeRemovesPart 服务端不支持 Range 时，
// 必须删掉残件并明确报错——绝不让用户拿到一个「半新半旧」的文件。
func TestRelayDownloadServerIgnoringRangeRemovesPart(t *testing.T) {
	body := []byte("0123456789")
	files := []api.FileMeta{{Name: "c.bin", Size: int64(len(body))}}
	srv := relayTestServer(t, files, body, false) // 不认 Range

	s, _ := newTestService(t)
	dest := t.TempDir()
	if err := os.WriteFile(filepath.Join(dest, "c.bin.ydpart"), body[:4], 0o600); err != nil {
		t.Fatal(err)
	}
	c, _ := api.NewPatClient(srv.URL, "ydp_test_token_1234567890")
	task := &relayTaskState{ID: "d3", State: "running", Dir: "down", Files: 1, Total: int64(len(body))}
	var done int64
	err := s.relayDownloadFile(context.Background(), c, "code3", 0, "c.bin", int64(len(body)), dest, task, &done)
	if err == nil {
		t.Fatal("服务端忽略 Range 时应报错")
	}
	if _, statErr := os.Stat(filepath.Join(dest, "c.bin.ydpart")); !os.IsNotExist(statErr) {
		t.Fatal("不支持的残件应被删掉")
	}
	if _, statErr := os.Stat(filepath.Join(dest, "c.bin")); !os.IsNotExist(statErr) {
		t.Fatal("失败时不该留下正式文件")
	}
}

// TestRelayDownloadSkipsAlreadySaved 同名且大小吻合的成品直接跳过（幂等）。
func TestRelayDownloadSkipsAlreadySaved(t *testing.T) {
	body := []byte("done already")
	files := []api.FileMeta{{Name: "d.txt", Size: int64(len(body))}}
	srv := relayTestServer(t, files, body, true)

	s, _ := newTestService(t)
	dest := t.TempDir()
	if err := os.WriteFile(filepath.Join(dest, "d.txt"), body, 0o600); err != nil {
		t.Fatal(err)
	}
	c, _ := api.NewPatClient(srv.URL, "ydp_test_token_1234567890")
	task := &relayTaskState{ID: "d4", State: "running", Dir: "down", Files: 1, Total: int64(len(body))}
	var done int64
	if err := s.relayDownloadFile(context.Background(), c, "code4", 0, "d.txt", int64(len(body)), dest, task, &done); err != nil {
		t.Fatalf("已存在应跳过：%v", err)
	}
	if done != int64(len(body)) || len(task.Saved) != 1 {
		t.Fatalf("跳过时进度应计满：done=%d saved=%v", done, task.Saved)
	}
}

// TestRelayDownloadRejectsBadNames 文件名清洗后为空必须失败，不能落一个空名文件。
func TestRelayDownloadRejectsBadNames(t *testing.T) {
	s, _ := newTestService(t)
	for _, bad := range []string{"..", ".", "", "   "} {
		if name := sanitizeUploadName(bad); name != "" {
			t.Fatalf("%q 应清洗为空，实际 %q", bad, name)
		}
	}
	if name := sanitizeUploadName("../../etc/passwd"); name != "passwd" {
		t.Fatalf("路径应剥成 base name，实际 %q", name)
	}
	_ = s
}

// TestHandleRelayReceiveRequiresLogin 未登录时必须拒绝——这个端点不能
// 变成公开下载器。
func TestHandleRelayReceiveRequiresLogin(t *testing.T) {
	_, h := newTestService(t)
	r := postJSON(t, h, "/api/relay/receive", map[string]any{"code": "abc"})
	if r.Code != http.StatusBadRequest {
		t.Fatalf("未登录取件状态 = %d", r.Code)
	}
	if !strings.Contains(r.Body.String(), "登录") {
		t.Fatalf("错误文案应提示登录：%s", r.Body.String())
	}
}

// TestHandleRelayReceiveRejectsEmptyCode 空接收码就地拒绝，不打服务器。
func TestHandleRelayReceiveRejectsEmptyCode(t *testing.T) {
	_, h := newTestService(t)
	// 先伪造登录态：写入令牌与服务器地址。
	srv := relayTestServer(t, nil, nil, false)
	if err := os.Setenv("YANKDROP_TOKEN", "ydp_test_token_1234567890"); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = os.Unsetenv("YANKDROP_TOKEN") }()
	if err := saveRelayServer(srv.URL); err != nil {
		t.Fatal(err)
	}
	r := postJSON(t, h, "/api/relay/receive", map[string]any{"code": "   "})
	if r.Code != http.StatusBadRequest {
		t.Fatalf("空接收码状态 = %d", r.Code)
	}
}
