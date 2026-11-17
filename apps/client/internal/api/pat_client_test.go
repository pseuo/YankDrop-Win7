package api

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

/** 与客户端联调时使用的分片大小（8 MiB）。服务端 RELAY_CHUNK_SIZE 必须一致 */
const relayChunkSize int64 = 8 * 1024 * 1024

/**
 * PAT 客户端的单元测试。
 *
 * 全部用 httptest 起假服务器，不依赖真实后端——理由：
 * 这一层要验的是**请求形状**（路径、方法、请求头、分片偏移），
 * 而真实后端的可用性会让这些断言变成「有时红有时绿」。
 * 端到端那一条另见 scripts/pat-cli-test.mjs。
 */

func TestNewPatClientValidation(t *testing.T) {
	if _, err := NewPatClient("", "ydp_x"); err == nil {
		t.Fatal("缺地址应报错")
	}
	if _, err := NewPatClient("https://a.example.com", ""); err == nil {
		t.Fatal("缺令牌应报错")
	}
	c, err := NewPatClient("https://a.example.com/", " ydp_x ")
	if err != nil {
		t.Fatalf("构造失败：%v", err)
	}
	// 尾斜杠要去掉、令牌要去空白：否则拼出来的 URL 会是 //api/v1
	if c.baseURL != "https://a.example.com" {
		t.Fatalf("baseURL 应去掉尾斜杠，实际 %q", c.baseURL)
	}
	if c.token != "ydp_x" {
		t.Fatalf("token 应 trim，实际 %q", c.token)
	}
}

func TestMeSendsBearer(t *testing.T) {
	var gotAuth string
	var gotPath string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		gotPath = r.URL.Path
		_ = json.NewEncoder(w).Encode(WhoAmI{
			UserID: "u1", Email: "a@b.c", TokenName: "ci", Scopes: []string{"transfers:write"},
		})
	}))
	defer srv.Close()

	c, _ := NewPatClient(srv.URL, "ydp_test")
	me, err := c.Me(context.Background())
	if err != nil {
		t.Fatalf("请求失败：%v", err)
	}
	if gotPath != "/api/v1/me" {
		t.Fatalf("路径错误：%q", gotPath)
	}
	if gotAuth != "Bearer ydp_test" {
		t.Fatalf("Authorization 头错误：%q", gotAuth)
	}
	if me.Email != "a@b.c" || !me.Can("transfers:write") || me.Can("upload:relay") {
		t.Fatalf("解析或作用域判断错误：%+v", me)
	}
}

func TestMeUnauthorizedGivesActionableMessage(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
	}))
	defer srv.Close()

	c, _ := NewPatClient(srv.URL, "ydp_test")
	_, err := c.Me(context.Background())
	if err == nil {
		t.Fatal("期望 401")
	}
	/*
	 * 401 的文案必须指路。
	 *
	 * 只说「401」会让用户去查网络、查防火墙、查服务有没有起，
	 * 而真实原因永远是「这把钥匙不认了」。把「去哪建新的」写进错误里，
	 * 他就不需要问任何人。
	 */
	if !strings.Contains(err.Error(), "设置 → 访问令牌") {
		t.Fatalf("401 文案应指路到设置页，实际 %q", err.Error())
	}
}

func TestCreateTransferAlwaysRelay(t *testing.T) {
	var body map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(raw, &body)
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(Transfer{ID: "t1", Code: "abcd1234", Mode: "relay"})
	}))
	defer srv.Close()

	c, _ := NewPatClient(srv.URL, "ydp_test")
	tr, err := c.CreateTransfer(context.Background(), CreateTransferRequest{
		Files: []FileMeta{{Name: "a.txt", Size: 3, Mime: "text/plain", Path: "dir/a.txt"}},
		Note:  "第三版",
	})
	if err != nil {
		t.Fatalf("建单失败：%v", err)
	}
	if tr.Code != "abcd1234" {
		t.Fatalf("接收码解析错误：%q", tr.Code)
	}

	// preferDirect 必须显式为 false：脚本没有打洞能力，
	// 让服务端按「没探测结论」去猜等于把选路交给默认值
	if body["preferDirect"] != false {
		t.Fatalf("preferDirect 应为 false，实际 %v", body["preferDirect"])
	}
	if body["note"] != "第三版" {
		t.Fatalf("note 未透传：%v", body["note"])
	}

	files, _ := body["files"].([]any)
	if len(files) != 1 {
		t.Fatalf("files 数量错误：%v", body["files"])
	}
	first, _ := files[0].(map[string]any)
	if first["path"] != "dir/a.txt" {
		t.Fatalf("path 未透传（目录结构会丢）：%v", first["path"])
	}
}

func TestCreateTransferOmitsZeroRetention(t *testing.T) {
	var body map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(raw, &body)
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(Transfer{Code: "x"})
	}))
	defer srv.Close()

	c, _ := NewPatClient(srv.URL, "ydp_test")
	_, err := c.CreateTransfer(context.Background(), CreateTransferRequest{
		Files: []FileMeta{{Name: "a.txt", Size: 1}},
	})
	if err != nil {
		t.Fatalf("建单失败：%v", err)
	}
	/*
	 * retentionHours=0 表示「不指定」，必须**省略这个字段**而不是传 0。
	 *
	 * 服务端对 0 的处理是拒绝（不在档位里）；而「省略」才会走到
	 * 「用服务端默认档」。传 0 会让每一次不指定保留期的 push 都 400。
	 */
	if _, exists := body["retentionHours"]; exists {
		t.Fatalf("未指定保留档时不该带这个字段：%v", body["retentionHours"])
	}
}

func TestUploadPartSendsRawBytes(t *testing.T) {
	var gotPath, gotCT, gotAuth string
	var gotBody []byte

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		gotCT = r.Header.Get("Content-Type")
		gotAuth = r.Header.Get("Authorization")
		gotBody, _ = io.ReadAll(r.Body)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer srv.Close()

	c, _ := NewPatClient(srv.URL, "ydp_test")
	payload := []byte("hello-part")
	if err := c.UploadPart(context.Background(), "code1", 2, 3, payload); err != nil {
		t.Fatalf("上传失败：%v", err)
	}

	wantPath := "/api/v1/relay/code1/files/2/parts/3"
	if gotPath != wantPath {
		t.Fatalf("路径错误：期望 %q，实际 %q", wantPath, gotPath)
	}
	/*
	 * 必须是二进制而不是 JSON/base64：base64 让 8 MiB 分片膨胀 33%，
	 * 而这个接口的唯一目的就是吞吐。服务端为 octet-stream 单独注册了解析器。
	 */
	if gotCT != "application/octet-stream" {
		t.Fatalf("Content-Type 错误：%q", gotCT)
	}
	if gotAuth != "Bearer ydp_test" {
		t.Fatalf("Authorization 错误：%q", gotAuth)
	}
	if !bytes.Equal(gotBody, payload) {
		t.Fatalf("请求体被改写：%q", gotBody)
	}
}

func TestUploadPartRetriesOn5xx(t *testing.T) {
	attempts := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		attempts++
		if attempts < 3 {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	c, _ := NewPatClient(srv.URL, "ydp_test")
	if err := c.UploadPart(context.Background(), "c", 0, 1, []byte("x")); err != nil {
		t.Fatalf("应当重试后成功：%v", err)
	}
	if attempts != 3 {
		t.Fatalf("期望尝试 3 次，实际 %d", attempts)
	}
}

func TestUploadPartDoesNotRetry4xx(t *testing.T) {
	attempts := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		attempts++
		w.WriteHeader(http.StatusBadRequest)
		_, _ = w.Write([]byte(`{"error":{"message":"分片大小不符"}}`))
	}))
	defer srv.Close()

	c, _ := NewPatClient(srv.URL, "ydp_test")
	err := c.UploadPart(context.Background(), "c", 0, 1, []byte("x"))
	if err == nil {
		t.Fatal("期望失败")
	}
	// 4xx 是「这条请求本身不被接受」，重试一百次也是同样结果
	if attempts != 1 {
		t.Fatalf("4xx 不该重试，实际尝试 %d 次", attempts)
	}
	if !strings.Contains(err.Error(), "分片大小不符") {
		t.Fatalf("应透出服务端文案，实际 %q", err.Error())
	}
}

/* ─────────────── 分片计划 ─────────────── */

func TestPlanParts(t *testing.T) {
	cases := []struct {
		size  int64
		total int
	}{
		{0, 0},
		{1, 1},
		{relayChunkSize, 1},
		{relayChunkSize + 1, 2},
		{relayChunkSize * 3, 3},
	}
	for _, c := range cases {
		plan := PlanParts(c.size, relayChunkSize)
		if plan.Total != c.total {
			t.Fatalf("size=%d 期望 %d 片，实际 %d", c.size, c.total, plan.Total)
		}
	}
}

func TestReadPartOffsets(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "f.bin")

	// 造一个 2.5 片的文件：3+3+1 字节，chunk=3
	content := []byte("abcdefg")
	if err := os.WriteFile(p, content, 0o600); err != nil {
		t.Fatalf("写测试文件失败：%v", err)
	}
	f, err := os.Open(p)
	if err != nil {
		t.Fatalf("打开失败：%v", err)
	}
	defer func() { _ = f.Close() }()

	size := int64(len(content))
	chunk := int64(3)

	want := map[int]string{1: "abc", 2: "def", 3: "g"}
	for part, expect := range want {
		got, err := ReadPart(f, part, chunk, size)
		if err != nil {
			t.Fatalf("第 %d 片读取失败：%v", part, err)
		}
		if string(got) != expect {
			t.Fatalf("第 %d 片：期望 %q，实际 %q", part, expect, string(got))
		}
	}

	// 越界必须报错而不是返回空切片：空切片会让上层发出一个 0 字节分片，
	// 而服务端对空分片回 400，错误信息会指向「分片内容为空」——
	// 与本地的真实原因（序号算错）完全对不上
	if _, err := ReadPart(f, 4, chunk, size); err == nil {
		t.Fatal("越界应报错")
	}
}

func TestParseApiError(t *testing.T) {
	err := parseApiError(409, []byte(`{"error":{"code":"CONFLICT","message":"该传输已失效"}}`))
	if !strings.Contains(err.Error(), "该传输已失效") {
		t.Fatalf("应取 error.message，实际 %q", err.Error())
	}

	// 非 JSON（网关 HTML 错误页）：退回状态码，并且截断避免刷屏
	long := []byte(strings.Repeat("x", 1000))
	err = parseApiError(502, long)
	if len(err.Error()) > 420 {
		t.Fatalf("错误文案未截断，长度 %d", len(err.Error()))
	}
}
