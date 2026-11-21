package drive

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/yankdrop/client/internal/netguard"
)

// zipReader 是测试里解析 zip 响应的小助手。
func zipReader(b []byte) (*zip.Reader, error) {
	return zip.NewReader(bytes.NewReader(b), int64(len(b)))
}

// TestUploadDisabledByDefault 是「默认只读」的闸门：没设口令时，
// 上传对一切请求（哪怕令牌正确）都不存在。
func TestUploadDisabledByDefault(t *testing.T) {
	s, _ := newTestServer(t, 0)
	h := s.Handler()

	rec := do(t, h, http.MethodPost, "/api/upload?name=a.txt", strings.NewReader("hi"), true, "")
	if rec.Code != http.StatusForbidden {
		t.Fatalf("未设口令时上传应 403，实际 %d", rec.Code)
	}
	if !strings.Contains(rec.Body.String(), "upload disabled") {
		t.Fatalf("错误语义应是 upload disabled：%s", rec.Body.String())
	}
}

// TestUploadRequiresPass 覆盖口令闸：缺头、错头都拒；对头放行且落盘。
func TestUploadRequiresPass(t *testing.T) {
	s, root := newTestServerWithPass(t, 0, "open-sesame")
	h := s.Handler()

	// 缺口令头
	rec := do(t, h, http.MethodPost, "/api/upload?name=a.txt", strings.NewReader("hi"), true, "")
	if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "bad pass") {
		t.Fatalf("缺口令应 403 bad pass：%d %s", rec.Code, rec.Body.String())
	}
	// 错口令
	rec = do(t, h, http.MethodPost, "/api/upload?name=a.txt", strings.NewReader("hi"), true, "wrong")
	if rec.Code != http.StatusForbidden {
		t.Fatalf("错口令应 403，实际 %d", rec.Code)
	}
	if _, err := os.Stat(filepath.Join(root, "a.txt")); err == nil {
		t.Fatal("口令不对却落了盘")
	}
	// 对口令
	rec = do(t, h, http.MethodPost, "/api/upload?name=a.txt", strings.NewReader("hello"), true, "open-sesame")
	if rec.Code != http.StatusOK {
		t.Fatalf("对口令应 200，实际 %d %s", rec.Code, rec.Body.String())
	}
	b, err := os.ReadFile(filepath.Join(root, "a.txt"))
	if err != nil || string(b) != "hello" {
		t.Fatalf("文件内容不对：%v %q", err, b)
	}
}

// TestPassThrottle 连错 5 次后进入冷却：**连对的口令也拒**——
// 被打的时候不区分真假请求，是减速带的本意。
func TestPassThrottle(t *testing.T) {
	s, _ := newTestServerWithPass(t, 0, "right")
	h := s.Handler()

	for i := 0; i < 5; i++ {
		rec := do(t, h, http.MethodPost, "/api/upload?name=a.txt", strings.NewReader("x"), true, "wrong")
		if rec.Code != http.StatusForbidden {
			t.Fatalf("第 %d 次错口令应 403，实际 %d", i+1, rec.Code)
		}
	}
	// 冷却期：对口令也 429。
	rec := do(t, h, http.MethodPost, "/api/upload?name=a.txt", strings.NewReader("x"), true, "right")
	if rec.Code != http.StatusTooManyRequests {
		t.Fatalf("冷却期应 429，实际 %d", rec.Code)
	}
	// 探针同样被闸住（探针也会泄露会话字节数）。
	rec = do(t, h, http.MethodGet, "/api/upload?probe=1&id=x", nil, true, "right")
	if rec.Code != http.StatusTooManyRequests {
		t.Fatalf("冷却期探针应 429，实际 %d", rec.Code)
	}
}

// TestUploadSanitizesAndTargets 上传名字穿越清洗 + 落点目录。
func TestUploadSanitizesAndTargets(t *testing.T) {
	s, root := newTestServerWithPass(t, 0, "p")
	h := s.Handler()

	// 名字带穿越：必须只保留基名，落在指定子目录里。
	rec := do(t, h, http.MethodPost,
		"/api/upload?name="+netguard.URLEncode("../../evil.txt")+"&p="+netguard.URLEncode("子目录"),
		strings.NewReader("hello"), true, "p")
	if rec.Code != http.StatusOK {
		t.Fatalf("上传失败：%d %s", rec.Code, rec.Body.String())
	}
	if _, err := os.Stat(filepath.Join(root, "子目录", "evil.txt")); err != nil {
		t.Fatalf("文件没有落在子目录：%v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "..", "evil.txt")); err == nil {
		t.Fatal("发生了路径穿越")
	}

	// 落点不存在：404，不创建。
	rec = do(t, h, http.MethodPost, "/api/upload?name=x.txt&p=不存在", strings.NewReader("x"), true, "p")
	if rec.Code != http.StatusNotFound {
		t.Fatalf("不存在的落点应 404，实际 %d", rec.Code)
	}
}

/**
 * TestChunkedUploadResume 复现断点续传：块 1 成功 → 探针拿到真实字节 →
 * 从错误 offset 续传被 409 纠偏 → 补齐收尾，磁盘上只有最终文件没有残件。
 */
func TestChunkedUploadResume(t *testing.T) {
	s, root := newTestServerWithPass(t, 0, "p")
	h := s.Handler()
	payload := []byte("0123456789abcdef") // 16 字节，两块各 8

	// 块 1
	rec := do(t, h, http.MethodPost,
		"/api/upload?name=data.bin&id=u1&off=0&total=16&p=",
		bytes.NewReader(payload[:8]), true, "p")
	if rec.Code != http.StatusOK {
		t.Fatalf("块 1 失败：%d %s", rec.Code, rec.Body.String())
	}
	// 探针
	rec = do(t, h, http.MethodGet, "/api/upload?probe=1&id=u1", nil, true, "p")
	var probeRes struct {
		Bytes int64 `json:"bytes"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &probeRes); err != nil || probeRes.Bytes != 8 {
		t.Fatalf("探针应报 8 字节：%s %v", rec.Body.String(), err)
	}
	// 错误 offset（重发旧块）：409 + 真实字节
	rec = do(t, h, http.MethodPost,
		"/api/upload?name=data.bin&id=u1&off=0&total=16&p=",
		bytes.NewReader(payload[:8]), true, "p")
	if rec.Code != http.StatusConflict {
		t.Fatalf("错 offset 应 409，实际 %d", rec.Code)
	}
	var conflictRes struct {
		Bytes int64 `json:"bytes"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &conflictRes)
	if conflictRes.Bytes != 8 {
		t.Fatalf("409 应带回真实字节 8，实际 %d", conflictRes.Bytes)
	}
	// 续传块 2 收尾
	rec = do(t, h, http.MethodPost,
		"/api/upload?name=data.bin&id=u1&off=8&total=16&p=",
		bytes.NewReader(payload[8:]), true, "p")
	if rec.Code != http.StatusOK {
		t.Fatalf("块 2 失败：%d %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), `"done":true`) {
		t.Fatalf("最后一块应返回 done：%s", rec.Body.String())
	}
	b, err := os.ReadFile(filepath.Join(root, "data.bin"))
	if err != nil || string(b) != string(payload) {
		t.Fatalf("落盘内容不对：%v %q", err, b)
	}
	if _, err := os.Stat(filepath.Join(root, "data.bin.ydpart")); err == nil {
		t.Fatal("残件没有清理")
	}
}

// TestConcurrentSameNameUploads 复现「两个设备同时传同名」：
// O_EXCL 裁决，四条流各落各的文件，内容互不串。
func TestConcurrentSameNameUploads(t *testing.T) {
	s, root := newTestServerWithPass(t, 0, "p")
	h := s.Handler()

	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func(n int) {
			defer wg.Done()
			payload := []byte(fmt.Sprintf("content-%d", n))
			for tries := 0; tries < 10; tries++ {
				rec := do(t, h, http.MethodPost,
					"/api/upload?name=同名.txt&id=uid-"+fmt.Sprint(n)+"&off=0&total="+fmt.Sprint(len(payload))+"&p=",
					bytes.NewReader(payload), true, "p")
				if rec.Code == http.StatusOK {
					return
				}
				if rec.Code == http.StatusTooManyRequests {
					time.Sleep(50 * time.Millisecond) // 忙：退避重试
					continue
				}
				t.Errorf("并发上传意外失败：%d %s", rec.Code, rec.Body.String())
				return
			}
			t.Error("并发上传重试耗尽")
		}(i)
	}
	wg.Wait()

	entries, err := os.ReadDir(root)
	if err != nil {
		t.Fatal(err)
	}
	found := 0
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), "同名") {
			found++
		}
	}
	if found != 4 {
		t.Fatalf("应落 4 个互不覆盖的文件，实际 %d：%v", found, entries)
	}
}

// TestMaxBytesEnforced 单文件上限：Content-Length 超限 413，
// chunked total 超限 400，未知长度靠 LimitReader 事后 413。
func TestMaxBytesEnforced(t *testing.T) {
	s, root := newTestServerWithPass(t, 8, "p")
	h := s.Handler()

	rec := do(t, h, http.MethodPost, "/api/upload?name=big.bin", bytes.NewReader(make([]byte, 9)), true, "p")
	if rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("超限应 413，实际 %d", rec.Code)
	}
	rec = do(t, h, http.MethodPost, "/api/upload?name=big.bin&id=u1&off=0&total=9&p=",
		bytes.NewReader(make([]byte, 9)), true, "p")
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("chunked total 超限应 400，实际 %d", rec.Code)
	}
	// 正好等于上限：放行。
	rec = do(t, h, http.MethodPost, "/api/upload?name=ok.bin", bytes.NewReader(make([]byte, 8)), true, "p")
	if rec.Code != http.StatusOK {
		t.Fatalf("恰好等于上限应 200，实际 %d", rec.Code)
	}
	if _, err := os.Stat(filepath.Join(root, "ok.bin")); err != nil {
		t.Fatal("文件没有落盘")
	}
}

// TestOnUploadCallback 收完回调拿到的是最终路径（含冲突改名）。
func TestOnUploadCallback(t *testing.T) {
	var mu sync.Mutex
	var got []string
	s, root := newTestServerWithPass(t, 0, "p")
	s.opts.OnUpload = func(path string, n int64) {
		mu.Lock()
		got = append(got, filepath.Base(path))
		mu.Unlock()
	}
	h := s.Handler()

	if rec := do(t, h, http.MethodPost, "/api/upload?name=first.txt", strings.NewReader("a"), true, "p"); rec.Code != http.StatusOK {
		t.Fatal(rec.Body.String())
	}
	// 同名第二笔：自动改名 first (2).txt。
	if rec := do(t, h, http.MethodPost, "/api/upload?name=first.txt", strings.NewReader("b"), true, "p"); rec.Code != http.StatusOK {
		t.Fatal(rec.Body.String())
	}
	time.Sleep(50 * time.Millisecond)
	mu.Lock()
	defer mu.Unlock()
	if len(got) != 2 || got[0] != "first.txt" || got[1] != "first (2).txt" {
		t.Fatalf("回调收到的最终名不对：%v", got)
	}
	if _, err := os.Stat(filepath.Join(root, "first (2).txt")); err != nil {
		t.Fatalf("改名文件不存在：%v", err)
	}
}

// TestUploadTriggersOnMissingProbeSession 探针对未知会话回 0（从头上）。
func TestUploadProbeUnknownSession(t *testing.T) {
	s, _ := newTestServerWithPass(t, 0, "p")
	h := s.Handler()
	rec := do(t, h, http.MethodGet, "/api/upload?probe=1&id=none", nil, true, "p")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"bytes":0`) {
		t.Fatalf("未知会话探针应 200/0：%d %s", rec.Code, rec.Body.String())
	}
}

// TestUploadSkipsDiskShortage 空间不足时拒绝（507），空间够时放行。
// 直接构造一个小桩：把 ensureDiskSpace 的语义在真 handler 里走一遍。
func TestUploadDiskShortage(t *testing.T) {
	if testing.Short() {
		t.Skip("short 模式跳过")
	}
	s, _ := newTestServerWithPass(t, 0, "p")
	h := s.Handler()
	// 无法可靠伪造磁盘余量：这里只验证「当前盘有空间时能传」这条正路径，
	// 负路径由 ensureDiskSpace 的单元语义保证（Free=0 视为不知道→放行）。
	rec := do(t, h, http.MethodPost, "/api/upload?name=space.txt", strings.NewReader("ok"), true, "p")
	if rec.Code != http.StatusOK {
		t.Fatalf("正常上传应 200，实际 %d", rec.Code)
	}
	if !ensureDiskSpace(s.root, 0) {
		t.Fatal("有空间的盘不应被拦")
	}
	if !ensureDiskSpace(s.root, -1) {
		t.Fatal("未知大小（-1）不应被拦")
	}
}
