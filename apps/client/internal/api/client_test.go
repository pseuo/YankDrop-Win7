package api

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeServer 模拟 YankDrop 后端的认证与传输接口。
//
// 为什么用真实 HTTP 服务而不是 mock 接口：
// 这个客户端唯一的职责就是「和后端契约对齐」。如果 mock 掉传输层，
// 那测的就是「我脑子里以为的契约」，而不是真实契约——两者不一致正是最容易出问题的地方。
func fakeServer(t *testing.T) (*httptest.Server, *serverState) {
	t.Helper()
	st := &serverState{
		users:     map[string]string{}, // email -> password
		refresh:   map[string]string{}, // refreshToken -> email
		access:    map[string]string{}, // accessToken -> email
		transfers: map[string]*Transfer{},
	}

	mux := http.NewServeMux()

	writeJSON := func(w http.ResponseWriter, status int, v any) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(v)
	}
	writeErr := func(w http.ResponseWriter, status int, code, msg string) {
		writeJSON(w, status, map[string]any{
			"error": map[string]string{"code": code, "message": msg},
		})
	}

	mux.HandleFunc("/api/auth/register", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Email       string `json:"email"`
			Password    string `json:"password"`
			DisplayName string `json:"displayName"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		if body.Email == "" || len(body.Password) < 8 {
			writeErr(w, 400, "VALIDATION", "密码至少 8 位")
			return
		}
		st.mu.Lock()
		if _, exists := st.users[body.Email]; exists {
			st.mu.Unlock()
			writeErr(w, 409, "CONFLICT", "邮箱已注册")
			return
		}
		st.users[body.Email] = body.Password
		tok, refresh := st.issue(body.Email)
		st.mu.Unlock()

		http.SetCookie(w, &http.Cookie{Name: "yd_rt", Value: refresh, Path: "/api/auth", HttpOnly: true})
		writeJSON(w, 201, map[string]any{
			"user": map[string]string{
				"id": "u-1", "email": body.Email,
				"displayName": body.DisplayName, "createdAt": "2026-01-01T00:00:00Z",
			},
			"accessToken":          tok,
			"accessTokenExpiresAt": time.Now().Add(15 * time.Minute).Format(time.RFC3339),
		})
	})

	mux.HandleFunc("/api/auth/login", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Email    string `json:"email"`
			Password string `json:"password"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		st.mu.Lock()
		want, ok := st.users[body.Email]
		st.mu.Unlock()
		if !ok || want != body.Password {
			writeErr(w, 401, "UNAUTHORIZED", "邮箱或密码不对")
			return
		}
		st.mu.Lock()
		tok, refresh := st.issue(body.Email)
		st.mu.Unlock()
		http.SetCookie(w, &http.Cookie{Name: "yd_rt", Value: refresh, Path: "/api/auth", HttpOnly: true})
		writeJSON(w, 200, map[string]any{
			"user": map[string]string{
				"id": "u-1", "email": body.Email,
				"displayName": "测试", "createdAt": "2026-01-01T00:00:00Z",
			},
			"accessToken":          tok,
			"accessTokenExpiresAt": time.Now().Add(15 * time.Minute).Format(time.RFC3339),
		})
	})

	mux.HandleFunc("/api/auth/refresh", func(w http.ResponseWriter, r *http.Request) {
		c, err := r.Cookie("yd_rt")
		if err != nil {
			writeErr(w, 401, "UNAUTHORIZED", "没有刷新令牌")
			return
		}
		st.mu.Lock()
		email, ok := st.refresh[c.Value]
		if ok {
			// 轮转：旧刷新令牌立刻作废
			delete(st.refresh, c.Value)
		}
		st.mu.Unlock()
		if !ok {
			writeErr(w, 401, "UNAUTHORIZED", "刷新令牌无效")
			return
		}
		st.mu.Lock()
		tok, refresh := st.issue(email)
		st.mu.Unlock()
		http.SetCookie(w, &http.Cookie{Name: "yd_rt", Value: refresh, Path: "/api/auth", HttpOnly: true})
		writeJSON(w, 200, map[string]any{
			"user": map[string]string{
				"id": "u-1", "email": email,
				"displayName": "测试", "createdAt": "2026-01-01T00:00:00Z",
			},
			"accessToken":          tok,
			"accessTokenExpiresAt": time.Now().Add(15 * time.Minute).Format(time.RFC3339),
		})
	})

	mux.HandleFunc("/api/auth/me", func(w http.ResponseWriter, r *http.Request) {
		email, ok := st.authOK(r)
		if !ok {
			writeErr(w, 401, "UNAUTHORIZED", "请先登录")
			return
		}
		writeJSON(w, 200, map[string]string{
			"id": "u-1", "email": email, "displayName": "测试",
			"createdAt": "2026-01-01T00:00:00Z",
		})
	})

	mux.HandleFunc("/api/transfers", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.WriteHeader(405)
			return
		}
		if _, ok := st.authOK(r); !ok {
			writeErr(w, 401, "UNAUTHORIZED", "请先登录")
			return
		}
		var body struct {
			Files        []FileMeta `json:"files"`
			PreferDirect bool       `json:"preferDirect"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)

		mode := "relay"
		var expires any
		if body.PreferDirect {
			mode = "lan"
		} else {
			expires = time.Now().Add(6 * time.Hour).Format(time.RFC3339)
		}

		var total int64
		for _, f := range body.Files {
			total += f.Size
		}
		tr := &Transfer{
			ID: "t-1", Code: "abc12345", Direction: "outbound",
			Mode: mode, Status: "pending", Files: body.Files, TotalBytes: total,
			CreatedAt: time.Now().Format(time.RFC3339),
		}
		if s, ok := expires.(string); ok {
			tr.ExpiresAt = &s
		}
		st.mu.Lock()
		st.transfers[tr.Code] = tr
		st.mu.Unlock()
		writeJSON(w, 201, tr)
	})

	mux.HandleFunc("/api/receive/", func(w http.ResponseWriter, r *http.Request) {
		code := strings.TrimPrefix(r.URL.Path, "/api/receive/")
		st.mu.Lock()
		tr, ok := st.transfers[code]
		st.mu.Unlock()
		if !ok {
			writeErr(w, 404, "NOT_FOUND", "接收码无效或已失效")
			return
		}
		writeJSON(w, 200, tr)
	})

	mux.HandleFunc("/api/relay/", func(w http.ResponseWriter, r *http.Request) {
		// /api/relay/:code/status | files/:i/parts/:p | complete
		parts := strings.Split(strings.TrimPrefix(r.URL.Path, "/api/relay/"), "/")
		if len(parts) < 2 {
			w.WriteHeader(404)
			return
		}
		code := parts[0]
		action := strings.Join(parts[1:], "/")

		switch {
		case action == "status" && r.Method == http.MethodGet:
			writeJSON(w, 200, RelayStatus{
				Code: code,
				Files: []RelayFileState{
					{Index: 0, Name: "a.bin", Size: 10, ChunkSize: 8388608, TotalChunks: 1, ReceivedParts: []int{}, StoredBytes: 0},
				},
				Ready: false,
			})
		case strings.HasSuffix(action, "/complete") && r.Method == http.MethodPost:
			if _, ok := st.authOK(r); !ok {
				writeErr(w, 401, "UNAUTHORIZED", "请先登录")
				return
			}
			writeJSON(w, 200, map[string]string{"id": "t-1", "status": "completed"})
		case strings.Contains(action, "/parts/") && r.Method == http.MethodPut:
			if _, ok := st.authOK(r); !ok {
				writeErr(w, 401, "UNAUTHORIZED", "请先登录")
				return
			}
			// 校验分片大小必须与声明一致（真实服务端的规矩）
			if r.Header.Get("Content-Type") != "application/octet-stream" {
				writeErr(w, 400, "VALIDATION", "分片必须是 application/octet-stream")
				return
			}
			var buf [64]byte
			n, _ := r.Body.Read(buf[:])
			st.mu.Lock()
			st.parts = append(st.parts, n)
			st.mu.Unlock()
			writeJSON(w, 200, map[string]any{"ok": true})
		default:
			w.WriteHeader(404)
		}
	})

	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv, st
}

type serverState struct {
	mu        sync.Mutex
	users     map[string]string
	refresh   map[string]string
	access    map[string]string
	transfers map[string]*Transfer
	parts     []int
	n         int
}

func (s *serverState) issue(email string) (access, refresh string) {
	s.n++
	access = "at-" + email + "-" + time.Now().Format("150405.000000")
	refresh = "rt-" + email + "-" + time.Now().Format("150405.000000")
	s.access[access] = email
	s.refresh[refresh] = email
	return
}

func (s *serverState) authOK(r *http.Request) (string, bool) {
	h := r.Header.Get("Authorization")
	if !strings.HasPrefix(h, "Bearer ") {
		return "", false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	email, ok := s.access[strings.TrimPrefix(h, "Bearer ")]
	return email, ok
}

func TestRegisterAndMe(t *testing.T) {
	srv, _ := fakeServer(t)
	c, err := New(Options{BaseURL: srv.URL})
	if err != nil {
		t.Fatal(err)
	}

	ctx := context.Background()
	user, err := c.Register(ctx, "a@example.com", "password123", "小明")
	if err != nil {
		t.Fatalf("注册失败：%v", err)
	}
	if user.Email != "a@example.com" {
		t.Errorf("邮箱不符：%s", user.Email)
	}
	if c.AccessToken() == "" {
		t.Error("注册后应持有访问令牌")
	}
	if !c.TokenValid() {
		t.Error("刚拿到的令牌应判定有效")
	}

	me, err := c.Me(ctx)
	if err != nil {
		t.Fatalf("取当前用户失败：%v", err)
	}
	if me.Email != "a@example.com" {
		t.Errorf("me 返回的邮箱不符：%s", me.Email)
	}
}

func TestLoginWrongPassword(t *testing.T) {
	srv, _ := fakeServer(t)
	c, _ := New(Options{BaseURL: srv.URL})
	ctx := context.Background()

	if _, err := c.Register(ctx, "b@example.com", "password123", "B"); err != nil {
		t.Fatal(err)
	}

	c2, _ := New(Options{BaseURL: srv.URL})
	_, err := c2.Login(ctx, "b@example.com", "wrong-password")
	if err == nil {
		t.Fatal("密码错误却登录成功")
	}
	var ae *apiError
	if !errors.As(err, &ae) {
		t.Fatalf("错误类型不是 apiError：%T", err)
	}
	if ae.Status != 401 {
		t.Errorf("状态码应为 401，实际 %d", ae.Status)
	}
	if !strings.Contains(ae.Message, "密码") {
		t.Errorf("错误信息应来自服务端：%q", ae.Message)
	}
}

// TestAutoRefreshOn401 验证「访问令牌失效后自动刷新并重放」。
func TestAutoRefreshOn401(t *testing.T) {
	srv, st := fakeServer(t)
	c, _ := New(Options{BaseURL: srv.URL})
	ctx := context.Background()

	if _, err := c.Register(ctx, "c@example.com", "password123", "C"); err != nil {
		t.Fatal(err)
	}

	// 人为让访问令牌失效，模拟 15 分钟过期
	st.mu.Lock()
	st.access = map[string]string{}
	st.mu.Unlock()

	// jar 里还有刷新令牌，Me 应当自动刷新后成功
	me, err := c.Me(ctx)
	if err != nil {
		t.Fatalf("401 后应自动刷新并重放，实际失败：%v", err)
	}
	if me.Email != "c@example.com" {
		t.Errorf("刷新后身份不对：%s", me.Email)
	}
}

// TestRefreshInsufficient 验证没有刷新令牌时返回 ErrUnauthorized，而不是死循环重试。
func TestRefreshInsufficient(t *testing.T) {
	srv, _ := fakeServer(t)
	c, _ := New(Options{BaseURL: srv.URL})
	ctx := context.Background()

	// 完全没有登录过
	_, err := c.Me(ctx)
	if !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("应返回 ErrUnauthorized，实际：%v", err)
	}
}

func TestCreateTransferRelayAndLan(t *testing.T) {
	srv, _ := fakeServer(t)
	c, _ := New(Options{BaseURL: srv.URL})
	ctx := context.Background()

	if _, err := c.Register(ctx, "d@example.com", "password123", "D"); err != nil {
		t.Fatal(err)
	}

	files := []FileMeta{{Name: "x.bin", Size: 100, Mime: "application/octet-stream"}}

	// relay：应当带 expiresAt
	relay, err := c.CreateTransfer(ctx, files, false)
	if err != nil {
		t.Fatalf("建中转单失败：%v", err)
	}
	if relay.Mode != "relay" {
		t.Errorf("mode 应为 relay，实际 %s", relay.Mode)
	}
	if relay.ExpiresAt == nil {
		t.Error("中转单必须有过期时间（6 小时后销毁）")
	}

	// lan：不应有过期时间
	lan, err := c.CreateTransfer(ctx, files, true)
	if err != nil {
		t.Fatalf("建直传单失败：%v", err)
	}
	if lan.Mode != "lan" {
		t.Errorf("mode 应为 lan，实际 %s", lan.Mode)
	}
	if lan.ExpiresAt != nil {
		t.Errorf("直传单不该有过期时间，实际 %v", *lan.ExpiresAt)
	}
}

func TestGetByCodeAnonymous(t *testing.T) {
	srv, _ := fakeServer(t)
	c, _ := New(Options{BaseURL: srv.URL})
	ctx := context.Background()

	if _, err := c.Register(ctx, "e@example.com", "password123", "E"); err != nil {
		t.Fatal(err)
	}
	tr, err := c.CreateTransfer(ctx, []FileMeta{{Name: "y.txt", Size: 5, Mime: "text/plain"}}, false)
	if err != nil {
		t.Fatal(err)
	}

	// 换一个全新客户端（无身份），模拟收件方零安装打开链接
	anon, _ := New(Options{BaseURL: srv.URL})
	got, err := anon.GetByCode(ctx, tr.Code)
	if err != nil {
		t.Fatalf("匿名凭码取件失败：%v", err)
	}
	if got.Code != tr.Code {
		t.Errorf("接收码不符：%s vs %s", got.Code, tr.Code)
	}
	if len(got.Files) != 1 || got.Files[0].Name != "y.txt" {
		t.Errorf("文件清单不符：%+v", got.Files)
	}
}

func TestRelayStatusShape(t *testing.T) {
	srv, _ := fakeServer(t)
	c, _ := New(Options{BaseURL: srv.URL})
	ctx := context.Background()

	if _, err := c.Register(ctx, "f@example.com", "password123", "F"); err != nil {
		t.Fatal(err)
	}

	st, err := c.RelayStatusOf(ctx, "abc12345")
	if err != nil {
		t.Fatalf("查续传状态失败：%v", err)
	}
	if len(st.Files) != 1 {
		t.Fatalf("文件状态数不符：%d", len(st.Files))
	}
	f := st.Files[0]
	if f.Name != "a.bin" || f.TotalChunks != 1 {
		t.Errorf("文件状态字段不符：%+v", f)
	}
	if f.Completed {
		t.Error("未传完不应标记 completed")
	}
}

func TestPutPartSendsRawBytes(t *testing.T) {
	srv, st := fakeServer(t)
	c, _ := New(Options{BaseURL: srv.URL})
	ctx := context.Background()

	if _, err := c.Register(ctx, "g@example.com", "password123", "G"); err != nil {
		t.Fatal(err)
	}

	payload := []byte("0123456789")
	if err := c.PutPart(ctx, "abc12345", 0, 1, payload); err != nil {
		t.Fatalf("上传分片失败：%v", err)
	}

	st.mu.Lock()
	defer st.mu.Unlock()
	if len(st.parts) != 1 {
		t.Fatalf("服务端收到分片数不符：%d", len(st.parts))
	}
	// 必须是原始字节，不能是 base64（那会让 8MiB 分片膨胀 33%）
	if st.parts[0] != len(payload) {
		t.Errorf("服务端收到的分片长度不符：%d，期望 %d（可能发成了 base64）", st.parts[0], len(payload))
	}
}

func TestNetworkErrorWrapped(t *testing.T) {
	// 指向一个不存在的地址
	c, _ := New(Options{BaseURL: "http://127.0.0.1:1", Timeout: 2 * time.Second})
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	_, err := c.Login(ctx, "x@example.com", "whatever")
	if err == nil {
		t.Fatal("连不上却返回成功")
	}
	if !strings.Contains(err.Error(), "网络请求失败") {
		t.Errorf("网络错误应被包装成可读文案，实际：%v", err)
	}
}

func TestReceivedPartsOf(t *testing.T) {
	state := RelayFileState{ReceivedParts: []int{1, 3, 5}}
	got := ReceivedPartsOf(state)
	if len(got) != 3 {
		t.Fatalf("集合大小不符：%d", len(got))
	}
	for _, p := range []int{1, 3, 5} {
		if !got[p] {
			t.Errorf("缺少分片 %d", p)
		}
	}
	if got[2] {
		t.Error("不该含分片 2")
	}
}

func TestTokenNotPersisted(t *testing.T) {
	// 这条是「令牌只放内存」的回归护栏。
	// 如果哪天有人加了缓存文件，这里不会失败——所以它其实靠代码审查，
	// 但至少把「客户端结构体里只有内存字段」这个事实固定下来。
	srv, _ := fakeServer(t)
	c, _ := New(Options{BaseURL: srv.URL})
	ctx := context.Background()

	if _, err := c.Register(ctx, "h@example.com", "password123", "H"); err != nil {
		t.Fatal(err)
	}
	if c.AccessToken() == "" {
		t.Fatal("应持有令牌")
	}

	_ = c.Logout(ctx)
	if c.AccessToken() != "" {
		t.Error("登出后内存里的令牌应被清空")
	}
}
