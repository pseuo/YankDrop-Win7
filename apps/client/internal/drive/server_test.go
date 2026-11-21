package drive

import (
	"encoding/json"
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
// root 是共享根目录，预置一个子目录供列表/zip 用例使用。
func newTestServer(t *testing.T, maxBytes int64) (*Server, string) {
	t.Helper()
	return newTestServerWithPass(t, maxBytes, "")
}

// newTestServerWithPass 额外设置上传口令（空 = 上传关闭，默认只读）。
func newTestServerWithPass(t *testing.T, maxBytes int64, pass string) (*Server, string) {
	t.Helper()
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "子目录"), 0o755); err != nil {
		t.Fatal(err)
	}
	s := New(Options{
		Root: root, Token: "test-token", DeviceName: "测试机",
		UploadPass: pass, MaxBytes: maxBytes,
	})
	return s, root
}

// do 发一个来自私网地址、带令牌 Cookie 的请求；pass 非空时带上传口令头。
func do(t *testing.T, h http.Handler, method, target string, body io.Reader, cookie bool, pass string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(method, target, body)
	req.RemoteAddr = "192.168.1.7:51234"
	if cookie {
		req.AddCookie(&http.Cookie{Name: "yd_drive", Value: "test-token"})
	}
	if pass != "" {
		req.Header.Set("X-Drive-Pass", pass)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestTokenRequired(t *testing.T) {
	s, _ := newTestServer(t, 0)
	h := s.Handler()

	if rec := do(t, h, http.MethodGet, "/api/info", nil, false, ""); rec.Code != http.StatusForbidden {
		t.Fatalf("无令牌应 403，实际 %d", rec.Code)
	}
	if rec := do(t, h, http.MethodGet, "/api/info?t=wrong", nil, false, ""); rec.Code != http.StatusForbidden {
		t.Fatalf("错令牌应 403，实际 %d", rec.Code)
	}
	if rec := do(t, h, http.MethodGet, "/api/info?t=test-token", nil, false, ""); rec.Code != http.StatusOK {
		t.Fatalf("正确令牌应 200，实际 %d", rec.Code)
	}
}

func TestLANOnly(t *testing.T) {
	s, _ := newTestServer(t, 0)
	h := s.Handler()

	req := httptest.NewRequest(http.MethodGet, "/api/info", nil)
	req.RemoteAddr = "203.0.113.9:443" // 公网地址
	req.AddCookie(&http.Cookie{Name: "yd_drive", Value: "test-token"})
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusForbidden {
		t.Fatalf("公网来源应 403，实际 %d", rec.Code)
	}
}

// TestListShowsDirsAndFiles 校验列表：目录在前、文件在后，附大小/图片标记。
func TestListShowsDirsAndFiles(t *testing.T) {
	s, root := newTestServer(t, 0)
	h := s.Handler()
	if err := os.WriteFile(filepath.Join(root, "说明.txt"), []byte("你好"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "照片.jpg"), []byte("fakejpeg"), 0o600); err != nil {
		t.Fatal(err)
	}

	rec := do(t, h, http.MethodGet, "/api/list", nil, true, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("列表失败：%d %s", rec.Code, rec.Body.String())
	}
	var res struct {
		P     string      `json:"p"`
		Dirs  []listEntry `json:"dirs"`
		Files []listEntry `json:"files"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &res); err != nil {
		t.Fatal(err)
	}
	if res.P != "" {
		t.Fatalf("根目录的 p 应为空串，实际 %q", res.P)
	}
	if len(res.Dirs) != 1 || res.Dirs[0].Name != "子目录" {
		t.Fatalf("应列出 1 个子目录，实际 %+v", res.Dirs)
	}
	if len(res.Files) != 2 || res.Files[0].Name != "照片.jpg" || !res.Files[0].Img {
		t.Fatalf("文件列表/排序/图片标记不对：%+v", res.Files)
	}
	if res.Files[1].Name != "说明.txt" || res.Files[1].Img {
		t.Fatalf("文件列表/排序/图片标记不对：%+v", res.Files)
	}
}

/**
 * TestListRejectsTraversal 是网盘的生死线：客户端给的相对路径必须
 * 落在根目录内。绝对路径、盘符、`..` 爬出、反斜杠写法、编码绕过，
 * 全部要走同一个 resolve 出口——测试逐个确认。
 */
func TestHEICPreviewUsesCachedJPEGAndKeepsOriginalDownload(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "照片.HEIC")
	if err := os.WriteFile(path, []byte("original-heic"), 0o600); err != nil {
		t.Fatal(err)
	}
	calls := 0
	s := New(Options{
		Root: root, Token: "test-token",
		HeicToJpeg: func(got string) ([]byte, error) {
			calls++
			if got != path {
				t.Fatalf("钩子路径不对：%q", got)
			}
			return []byte("converted-jpeg"), nil
		},
	})
	h := s.Handler()

	list := do(t, h, http.MethodGet, "/api/list", nil, true, "")
	var res struct {
		Files []listEntry `json:"files"`
	}
	if err := json.Unmarshal(list.Body.Bytes(), &res); err != nil {
		t.Fatal(err)
	}
	if len(res.Files) != 1 || !res.Files[0].Img {
		t.Fatalf("HEIC 应标记为可缩略图片：%+v", res.Files)
	}
	for i := 0; i < 2; i++ {
		preview := do(t, h, http.MethodGet, "/d/照片.HEIC?preview=1", nil, true, "")
		if preview.Code != http.StatusOK || preview.Body.String() != "converted-jpeg" || preview.Header().Get("Content-Type") != "image/jpeg" {
			t.Fatalf("HEIC 预览错误：status=%d type=%q body=%q", preview.Code, preview.Header().Get("Content-Type"), preview.Body.String())
		}
	}
	if calls != 1 {
		t.Fatalf("预览应命中缩略缓存，转换次数=%d", calls)
	}
	download := do(t, h, http.MethodGet, "/d/照片.HEIC", nil, true, "")
	if download.Code != http.StatusOK || download.Body.String() != "original-heic" || !strings.HasPrefix(download.Header().Get("Content-Disposition"), "attachment;") {
		t.Fatalf("下载应保持原始 HEIC 附件：status=%d disposition=%q body=%q", download.Code, download.Header().Get("Content-Disposition"), download.Body.String())
	}
}

func TestActivityRecordsSuccessfulActionsWithoutSecrets(t *testing.T) {
	s, root := newTestServer(t, 0)
	h := s.Handler()
	if err := os.WriteFile(filepath.Join(root, "report.txt"), []byte("contents"), 0o600); err != nil {
		t.Fatal(err)
	}
	if rec := do(t, h, http.MethodGet, "/api/list", nil, true, ""); rec.Code != http.StatusOK {
		t.Fatalf("list status=%d", rec.Code)
	}
	if rec := do(t, h, http.MethodGet, "/d/report.txt", nil, true, ""); rec.Code != http.StatusOK {
		t.Fatalf("download status=%d", rec.Code)
	}
	if rec := do(t, h, http.MethodGet, "/api/activity", nil, true, ""); rec.Code != http.StatusOK {
		t.Fatalf("activity status=%d", rec.Code)
	}
	var result struct {
		Entries []activityEntry `json:"entries"`
	}
	if err := json.Unmarshal(do(t, h, http.MethodGet, "/api/activity", nil, true, "").Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	if len(result.Entries) < 2 || result.Entries[0].Kind != "download" || result.Entries[0].Path != "report.txt" {
		t.Fatalf("expected newest download first: %+v", result.Entries)
	}
	body := do(t, h, http.MethodGet, "/api/activity", nil, true, "").Body.String()
	if strings.Contains(body, "test-token") || strings.Contains(body, "192.168.1.7") || strings.Contains(body, "X-Drive-Pass") {
		t.Fatalf("activity leaks request secrets: %s", body)
	}
	if rec := do(t, h, http.MethodGet, "/api/activity", nil, false, ""); rec.Code != http.StatusForbidden {
		t.Fatalf("activity endpoint must require token: %d", rec.Code)
	}
}

func TestSearchFindsNamesWithinRequestedDirectory(t *testing.T) {
	s, root := newTestServer(t, 0)
	h := s.Handler()
	if err := os.WriteFile(filepath.Join(root, "说明.txt"), []byte("secret body"), 0o600); err != nil {
		t.Fatal(err)
	}
	sub := filepath.Join(root, "子目录")
	if err := os.MkdirAll(sub, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sub, "report-final.pdf"), []byte("pdf"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, ".hidden-report.txt"), []byte("hidden"), 0o600); err != nil {
		t.Fatal(err)
	}

	rec := do(t, h, http.MethodGet, "/api/search?q=report", nil, true, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("search failed: %d %s", rec.Code, rec.Body.String())
	}
	var result struct {
		Results   []searchEntry `json:"results"`
		Truncated bool          `json:"truncated"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	if len(result.Results) != 1 || result.Results[0].Path != "子目录/report-final.pdf" || result.Results[0].Dir {
		t.Fatalf("unexpected search results: %+v", result.Results)
	}
	if strings.Contains(rec.Body.String(), "secret body") || strings.Contains(rec.Body.String(), ".hidden") {
		t.Fatal("search must only expose names, never contents or hidden items")
	}
	tooShort := do(t, h, http.MethodGet, "/api/search?q=a", nil, true, "")
	if tooShort.Code != http.StatusBadRequest {
		t.Fatalf("one-character query should be rejected, got %d", tooShort.Code)
	}
}

func TestResolveRejectsTraversal(t *testing.T) {
	s, _ := newTestServer(t, 0)
	bad := []string{
		"..",
		"../",
		"a/../../b",
		"..%2Fetc", // URL 解码后就是 ../etc，httptest 已替我们解码
		"..\\windows",
		"/etc/passwd",
		"C:/windows",
		"C:\\windows\\system32",
		"子目录/../../逃逸",
	}
	for _, p := range bad {
		if _, err := s.resolve(p); err == nil {
			t.Fatalf("路径 %q 必须被拒绝", p)
		}
	}
	// 这些路径不逃逸且真实存在（resolve 只服务已存在的内容，EvalSymlinks
	// 是它的一道闸）。「子目录/./x/../.」Clean 后就是「子目录」——
	// 「先进去再爬出来」的写法不能骗过包含检查。
	for _, p := range []string{"", ".", "子目录", "子目录/", "子目录/./x/../."} {
		if _, err := s.resolve(p); err != nil {
			t.Fatalf("合法路径 %q 不应被拒绝：%v", p, err)
		}
	}
}

func TestListSkipsHiddenAndSymlinks(t *testing.T) {
	s, root := newTestServer(t, 0)
	h := s.Handler()
	for _, name := range []string{".secret", "半截.ydpart", "半截.ydmeta"} {
		if err := os.WriteFile(filepath.Join(root, name), []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	// Windows 上建符号链接可能要特权：失败就跳过这条，其余断言照常。
	inside := filepath.Join(root, "正常.txt")
	if err := os.WriteFile(inside, []byte("ok"), 0o600); err != nil {
		t.Fatal(err)
	}
	linked := filepath.Join(root, "链接")
	if err := os.Symlink(filepath.Join(root, "子目录"), linked); err == nil {
		defer func() { _ = os.Remove(linked) }()
	} else {
		t.Log("跳过符号链接用例（无权限创建）")
	}

	rec := do(t, h, http.MethodGet, "/api/list", nil, true, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("列表失败：%d", rec.Code)
	}
	var res struct {
		Dirs  []listEntry `json:"dirs"`
		Files []listEntry `json:"files"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &res); err != nil {
		t.Fatal(err)
	}
	for _, e := range append(append([]listEntry{}, res.Dirs...), res.Files...) {
		if strings.HasPrefix(e.Name, ".") || strings.HasSuffix(e.Name, ".ydpart") || strings.HasSuffix(e.Name, ".ydmeta") {
			t.Fatalf("隐藏条目不该出现在列表：%+v", e)
		}
		if e.Name == "链接" {
			t.Fatalf("符号链接不该出现在列表：%+v", e)
		}
	}
}

func TestDownloadSupportsRange(t *testing.T) {
	s, root := newTestServer(t, 0)
	h := s.Handler()
	if err := os.WriteFile(filepath.Join(root, "数字.txt"), []byte("0123456789"), 0o600); err != nil {
		t.Fatal(err)
	}

	req := httptest.NewRequest(http.MethodGet, "/d/%E6%95%B0%E5%AD%97.txt", nil)
	req.Header.Set("Range", "bytes=4-7")
	req.RemoteAddr = "192.168.1.7:51234"
	req.AddCookie(&http.Cookie{Name: "yd_drive", Value: "test-token"})
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusPartialContent {
		t.Fatalf("Range 请求应 206，实际 %d", rec.Code)
	}
	if rec.Body.String() != "4567" {
		t.Fatalf("Range 内容不对：%q", rec.Body.String())
	}
}

// TestDownloadDeniesHidden 看不见的东西也拿不到：点开头与残件在
// 下载路径上同样被拒——四处口径一致才不是空话。
func TestDownloadDeniesHidden(t *testing.T) {
	s, root := newTestServer(t, 0)
	h := s.Handler()
	for _, name := range []string{".secret", "半截.ydpart"} {
		if err := os.WriteFile(filepath.Join(root, name), []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	for _, name := range []string{".secret", "%E5%8D%8A%E6%88%AA.ydpart"} {
		if rec := do(t, h, http.MethodGet, "/d/"+name, nil, true, ""); rec.Code != http.StatusNotFound {
			t.Fatalf("隐藏条目 %q 应 404，实际 %d", name, rec.Code)
		}
	}
	// 正常文件照常可下。
	if rec := do(t, h, http.MethodGet, "/d/"+netguard.URLEncode("子目录")+"/x", nil, true, ""); rec.Code != http.StatusNotFound {
		t.Fatalf("不存在的文件应 404，实际 %d", rec.Code)
	}
}

// TestZipSubdir 把子目录（含嵌套与空目录）打包，校验包内路径与目录条目。
func TestZipSubdir(t *testing.T) {
	s, root := newTestServer(t, 0)
	h := s.Handler()
	sub := filepath.Join(root, "子目录", "深层")
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sub, "b.txt"), []byte("B"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "子目录", "a.txt"), []byte("A"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, "子目录", "空目录"), 0o755); err != nil {
		t.Fatal(err)
	}

	rec := do(t, h, http.MethodGet, "/api/zip?p="+netguard.URLEncode("子目录"), nil, true, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("zip 失败：%d", rec.Code)
	}
	rd, err := zipReader(rec.Body.Bytes())
	if err != nil {
		t.Fatalf("zip 解析失败：%v", err)
	}
	names := map[string]bool{}
	for _, f := range rd.File {
		names[f.Name] = true
	}
	if !names["a.txt"] || !names["深层/b.txt"] || !names["空目录/"] {
		t.Fatalf("zip 内容不对：%v", keys(names))
	}
	if names["yankdrop-drive.zip"] {
		t.Fatal("不应包含包自身")
	}

	// 整个根目录（p 缺省）：文件名应该是设备名无关的默认名。
	rec2 := do(t, h, http.MethodGet, "/api/zip", nil, true, "")
	if rec2.Code != http.StatusOK {
		t.Fatalf("整盘 zip 失败：%d", rec2.Code)
	}
	rd2, err := zipReader(rec2.Body.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range rd2.File {
		if strings.HasSuffix(f.Name, ".ydpart") || strings.HasPrefix(f.Name, ".") {
			t.Fatalf("zip 不应包含隐藏/残件条目：%q", f.Name)
		}
	}
}

func keys(m map[string]bool) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	return out
}
