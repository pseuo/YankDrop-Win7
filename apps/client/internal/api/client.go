// Package api 是 YankDrop 后端 REST 接口的客户端。
//
// 设计约束：**后端接口一个都不改**。
// 这个客户端存在的意义是给「两台机器之间传文件」提供一个不依赖浏览器的通道，
// 因此它只能用现有端点，不能为它开后门。好处是浏览器版本和客户端版本
// 始终跑在同一套服务端逻辑上，不会出现「两边行为不一致」的经典问题。
//
// 认证模型与服务端一致：
//   - 访问令牌 15 分钟，只放内存，绝不写盘
//   - 刷新令牌是 HttpOnly Cookie，由 http.CookieJar 自动持有
//   - 401 时自动刷新一次再重放原请求
package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"strings"
	"sync"
	"time"
)

// ErrUnauthorized 表示刷新之后仍然拿不到有效身份，调用方应提示重新登录。
var ErrUnauthorized = errors.New("未登录或登录已失效")

// Client 是带自动刷新的 API 客户端，可并发使用。
type Client struct {
	baseURL string
	http    *http.Client
	// stream 是「长传输专用」客户端：与 http 共用 CookieJar 与重定向策略，
	// 但**不带整体超时**。http.Client.Timeout 覆盖的是「从发请求到读完 body
	// 全过程」，注释里写「下载不走 Timeout」救不了它——只要挂在同一个
	// Client 上，30 秒一到，正在下载的大文件、正在上传的 8 MiB 分片统统被掐断。
	// 超时语义在这些路径上交给调用方的 context。
	stream *http.Client

	mu           sync.RWMutex
	accessToken  string
	tokenExpires time.Time
	// tokenGen 在每次成功 applyAuth 时 +1。并发 401 时靠它判断
	// 「我排队等锁的这会儿，是不是已经有别人刷新过了」——刷新令牌是
	// 一次性的（服务端轮换），两个人各刷一次必然互相顶掉，用户被假性登出。
	tokenGen uint64
	// refreshMu 串行化刷新：同一时刻只有一个 goroutine 真正发 /refresh 请求。
	refreshMu sync.Mutex
}

// Options 配置客户端。
type Options struct {
	// BaseURL 形如 http://localhost:8787，结尾斜杠会被去掉
	BaseURL string
	// Timeout 单请求超时
	Timeout time.Duration
}

// New 创建客户端。
func New(opts Options) (*Client, error) {
	if opts.BaseURL == "" {
		return nil, errors.New("必须指定 API 地址")
	}
	if opts.Timeout <= 0 {
		opts.Timeout = 30 * time.Second
	}
	// CookieJar 是刷新令牌的载体：服务端把它设成 HttpOnly Cookie，
	// 我们不需要（也不应该）自己读它，只要带着 jar 就能自动续期。
	jar, err := cookiejar.New(nil)
	if err != nil {
		return nil, fmt.Errorf("创建 cookie jar 失败：%w", err)
	}
	redirectPolicy := func(req *http.Request, via []*http.Request) error {
		// 不自动跟随重定向到别的 host：避免把 Authorization 头带到别处
		if len(via) > 0 && req.URL.Host != via[0].URL.Host {
			return http.ErrUseLastResponse
		}
		return nil
	}
	c := &Client{
		baseURL: strings.TrimRight(opts.BaseURL, "/"),
		http: &http.Client{
			Jar:           jar,
			Timeout:       opts.Timeout,
			CheckRedirect: redirectPolicy,
		},
	}
	// stream 与 http 同 jar / 同重定向策略，只去掉整体超时：
	// 大文件下载与分片上传的时长由调用方 context 决定（见 stream 字段注释）。
	c.stream = &http.Client{
		Jar:           jar,
		CheckRedirect: redirectPolicy,
	}
	return c, nil
}

// AccessToken 返回当前访问令牌（调试用）。
func (c *Client) AccessToken() string {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.accessToken
}

func (c *Client) setToken(token string, expiresAt time.Time) {
	c.mu.Lock()
	c.accessToken = token
	c.tokenExpires = expiresAt
	c.mu.Unlock()
}

// TokenValid 判断访问令牌是否还够用（留 30 秒余量）。
func (c *Client) TokenValid() bool {
	c.mu.RLock()
	defer c.mu.RUnlock()
	if c.accessToken == "" {
		return false
	}
	return time.Now().Add(30 * time.Second).Before(c.tokenExpires)
}

/* ─────────────── 底层请求 ─────────────── */

// apiError 是服务端统一错误体的映射。
type apiError struct {
	Status  int
	Code    string
	Message string
}

func (e *apiError) Error() string {
	if e.Message != "" {
		return e.Message
	}
	return fmt.Sprintf("请求失败（%d）", e.Status)
}

// do 发一次请求。不处理 401，由调用方决定是否刷新后重试。
func (c *Client) do(ctx context.Context, method, path string, body any, out any) error {
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return fmt.Errorf("序列化请求体失败：%w", err)
		}
		reader = bytes.NewReader(raw)
	}

	req, err := http.NewRequestWithContext(ctx, method, c.baseURL+path, reader)
	if err != nil {
		return fmt.Errorf("构造请求失败：%w", err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("Accept", "application/json")
	if token := c.AccessToken(); token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}

	res, err := c.http.Do(req)
	if err != nil {
		return fmt.Errorf("网络请求失败：%w", err)
	}
	defer func() { _ = res.Body.Close() }()

	if res.StatusCode == http.StatusNoContent {
		return nil
	}

	payload, err := io.ReadAll(io.LimitReader(res.Body, 8<<20))
	if err != nil {
		return fmt.Errorf("读取响应失败：%w", err)
	}

	if res.StatusCode >= 400 {
		var envelope struct {
			Error struct {
				Code    string `json:"code"`
				Message string `json:"message"`
			} `json:"error"`
		}
		// 服务端错误体是规范的 {"error":{"code","message"}}，
		// 但网关/代理的错误页可能是 HTML，解析失败就用状态码兜底
		if json.Unmarshal(payload, &envelope) == nil && envelope.Error.Message != "" {
			return &apiError{
				Status:  res.StatusCode,
				Code:    envelope.Error.Code,
				Message: envelope.Error.Message,
			}
		}
		return &apiError{Status: res.StatusCode}
	}

	if out != nil && len(payload) > 0 {
		if err := json.Unmarshal(payload, out); err != nil {
			return fmt.Errorf("解析响应失败：%w", err)
		}
	}
	return nil
}

// call 带一次自动刷新的请求。
//
// 为什么不重试更多次：401 说明身份真的没了，刷新一次是合理的「顺带纠正」，
// 循环重试只会在服务端出问题时变成放大器。
func (c *Client) call(ctx context.Context, method, path string, body any, out any) error {
	wantGen := c.tokenGeneration()
	err := c.do(ctx, method, path, body, out)
	if err == nil {
		return nil
	}
	var ae *apiError
	if !errors.As(err, &ae) || ae.Status != http.StatusUnauthorized {
		return err
	}
	// 局域网通行证请求等场景没有刷新令牌，刷新会失败并返回 401，这是预期
	if refreshErr := c.RefreshOnce(ctx, wantGen); refreshErr != nil {
		return ErrUnauthorized
	}
	return c.do(ctx, method, path, body, out)
}

/* ─────────────── 认证 ─────────────── */

// User 对应服务端 User 契约。
type User struct {
	ID          string `json:"id"`
	Email       string `json:"email"`
	DisplayName string `json:"displayName"`
	CreatedAt   string `json:"createdAt"`
}

type authResponse struct {
	User               User   `json:"user"`
	AccessToken        string `json:"accessToken"`
	AccessTokenExpires string `json:"accessTokenExpiresAt"`
}

func (c *Client) applyAuth(r authResponse) {
	exp := time.Now().Add(15 * time.Minute) // 解析失败时的保守值
	if t, err := time.Parse(time.RFC3339, r.AccessTokenExpires); err == nil {
		exp = t
	}
	c.mu.Lock()
	c.accessToken = r.AccessToken
	c.tokenExpires = exp
	c.tokenGen++ // 代数 +1：并发刷新路径靠它判断「别人已经刷过了」
	c.mu.Unlock()
}

// Register 注册并登录。
func (c *Client) Register(ctx context.Context, email, password, displayName string) (User, error) {
	var out authResponse
	body := map[string]string{
		"email":       email,
		"password":    password,
		"displayName": displayName,
	}
	if err := c.do(ctx, http.MethodPost, "/api/auth/register", body, &out); err != nil {
		return User{}, err
	}
	c.applyAuth(out)
	return out.User, nil
}

// Login 登录。
func (c *Client) Login(ctx context.Context, email, password string) (User, error) {
	var out authResponse
	body := map[string]string{"email": email, "password": password}
	if err := c.do(ctx, http.MethodPost, "/api/auth/login", body, &out); err != nil {
		return User{}, err
	}
	c.applyAuth(out)
	return out.User, nil
}

// Refresh 用 Cookie 里的刷新令牌换新的访问令牌。
func (c *Client) Refresh(ctx context.Context) error {
	c.refreshMu.Lock()
	defer c.refreshMu.Unlock()
	return c.refreshLocked(ctx)
}

// refreshLocked 执行刷新，调用方必须已持有 refreshMu。
func (c *Client) refreshLocked(ctx context.Context) error {
	var out authResponse
	// 用 do 而非 call：刷新本身再 401 就没救了，不能递归
	if err := c.do(ctx, http.MethodPost, "/api/auth/refresh", nil, &out); err != nil {
		return err
	}
	c.applyAuth(out)
	return nil
}

// RefreshOnce 带并发保护的刷新：wantGen 是**这次 401 之前**的令牌代数。
//
// 为什么不能人人直接 Refresh：并发 401 时多个 goroutine 各自发 /refresh，
// 而服务端刷新令牌是轮换的（旧的用一次即作废）——先到的人拿到新令牌，
// 其余人的刷新请求全部 401，然后各自报 ErrUnauthorized，用户被假性登出。
// 正确做法是排队：拿到锁后先看令牌代数有没有变，变过说明排队期间
// 别人已经替这批 401 刷过了，直接复用结果；没变才真正发请求。
func (c *Client) RefreshOnce(ctx context.Context, wantGen uint64) error {
	c.refreshMu.Lock()
	defer c.refreshMu.Unlock()
	if c.tokenGeneration() != wantGen {
		// 排队期间已经有人刷新成功，当前令牌对我们这次 401 就是新的
		return nil
	}
	return c.refreshLocked(ctx)
}

// tokenGeneration 返回当前令牌代数（调用方须持有 refreshMu 或 mu）。
func (c *Client) tokenGeneration() uint64 {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.tokenGen
}

// Logout 注销当前会话。
func (c *Client) Logout(ctx context.Context) error {
	err := c.do(ctx, http.MethodPost, "/api/auth/logout", nil, nil)
	c.setToken("", time.Time{})
	return err
}

// Me 取当前用户。
func (c *Client) Me(ctx context.Context) (User, error) {
	var out User
	err := c.call(ctx, http.MethodGet, "/api/auth/me", nil, &out)
	return out, err
}

/* ─────────────── 传输单 ─────────────── */

// FileMeta 与后端 FileMetaSchema 一一对应。
type FileMeta struct {
	Name string `json:"name"`
	Size int64  `json:"size"`
	Mime string `json:"mime"`
	// Path 是相对路径（目录传输时保留结构）。服务端默认空串。
	Path string `json:"path,omitempty"`
}

// Transfer 是传输记录的视图。
type Transfer struct {
	ID               string     `json:"id"`
	Code             string     `json:"code"`
	Direction        string     `json:"direction"`
	Mode             string     `json:"mode"`
	Status           string     `json:"status"`
	LanOnly          bool       `json:"lanOnly"`
	Files            []FileMeta `json:"files"`
	TotalBytes       int64      `json:"totalBytes"`
	TransferredBytes int64      `json:"transferredBytes"`
	CounterpartLabel string     `json:"counterpartLabel"`
	CreatedAt        string     `json:"createdAt"`
	ExpiresAt        *string    `json:"expiresAt"`
	CompletedAt      *string    `json:"completedAt"`
	ErrorMessage     *string    `json:"errorMessage"`
}

// CreateTransfer 建单。preferDirect=false 时服务端建 relay 记录（会写 expiresAt）。
//
// 客户端总是显式指定 preferDirect：它没有浏览器那套 STUN 探测 + 打洞，
// 让服务端按「未知」去猜反而更容易出意外。
func (c *Client) CreateTransfer(ctx context.Context, files []FileMeta, preferDirect bool) (Transfer, error) {
	var out Transfer
	body := map[string]any{
		"files":        files,
		"preferDirect": preferDirect,
	}
	err := c.call(ctx, http.MethodPost, "/api/transfers", body, &out)
	return out, err
}

// GetTransfer 按 id 取详情。
func (c *Client) GetTransfer(ctx context.Context, id string) (Transfer, error) {
	var out Transfer
	err := c.call(ctx, http.MethodGet, "/api/transfers/"+url.PathEscape(id), nil, &out)
	return out, err
}

// GetByCode 凭接收码取元数据（匿名可读，零安装收件用）。
func (c *Client) GetByCode(ctx context.Context, code string) (Transfer, error) {
	var out Transfer
	// 这个接口允许匿名，所以用 do + 401 时也尝试一次刷新
	err := c.call(ctx, http.MethodGet, "/api/receive/"+url.PathEscape(code), nil, &out)
	return out, err
}

// UpdateStatus 推进状态。
func (c *Client) UpdateStatus(ctx context.Context, id, status string, transferredBytes int64, errMsg string) (Transfer, error) {
	body := map[string]any{"status": status, "transferredBytes": transferredBytes}
	if errMsg != "" {
		body["errorMessage"] = errMsg
	}
	var out Transfer
	err := c.call(ctx, http.MethodPatch, "/api/transfers/"+url.PathEscape(id), body, &out)
	return out, err
}

/* ─────────────── 中转分片 ─────────────── */

// RelayFileState 单个文件的续传状态。
type RelayFileState struct {
	Index         int    `json:"index"`
	Name          string `json:"name"`
	Size          int64  `json:"size"`
	ChunkSize     int64  `json:"chunkSize"`
	TotalChunks   int    `json:"totalChunks"`
	ReceivedParts []int  `json:"receivedParts"`
	StoredBytes   int64  `json:"storedBytes"`
	Completed     bool   `json:"completed"`
}

// RelayStatus 整个传输的续传快照。
type RelayStatus struct {
	Code  string           `json:"code"`
	Files []RelayFileState `json:"files"`
	Ready bool             `json:"ready"`
}

// RelayStatusOf 查询续传快照。**这是断点续传的全部依据**：
// 客户端本地不存任何进度，每次都以服务端存储为准，
// 因此换机器、重装客户端、中途重启都能接着传。
func (c *Client) RelayStatusOf(ctx context.Context, code string) (RelayStatus, error) {
	var out RelayStatus
	err := c.call(ctx, http.MethodGet, "/api/relay/"+url.PathEscape(code)+"/status", nil, &out)
	return out, err
}

// PutPart 上传一个分片（幂等）。
//
// 用原始字节而不是 JSON：服务端为 application/octet-stream 单独注册了解析器，
// base64 会让 8MiB 分片膨胀 33%，纯属浪费带宽与内存。
func (c *Client) PutPart(ctx context.Context, code string, fileIndex, part int, data []byte) error {
	path := fmt.Sprintf("/api/relay/%s/files/%d/parts/%d", url.PathEscape(code), fileIndex, part)

	var lastErr error
	// 分片幂等，失败重试是安全的；这是唯一一处允许自动重试的写操作
	for attempt := 0; attempt < 3; attempt++ {
		if attempt > 0 {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(time.Duration(attempt) * 400 * time.Millisecond):
			}
		}

		req, err := http.NewRequestWithContext(ctx, http.MethodPut, c.baseURL+path, bytes.NewReader(data))
		if err != nil {
			return fmt.Errorf("构造分片请求失败：%w", err)
		}
		req.Header.Set("Content-Type", "application/octet-stream")
		if token := c.AccessToken(); token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}

		// 走 stream 客户端：8 MiB 分片在 <270KB/s 的链路上要 30 秒以上，
		// 挂在带整体超时的 http 客户端上必被掐断（见 stream 字段注释）。
		res, err := c.stream.Do(req)
		if err != nil {
			lastErr = fmt.Errorf("上传分片失败：%w", err)
			continue
		}
		body, _ := io.ReadAll(io.LimitReader(res.Body, 1<<20))
		_ = res.Body.Close()

		if res.StatusCode == http.StatusOK {
			return nil
		}

		var envelope struct {
			Error struct {
				Message string `json:"message"`
			} `json:"error"`
		}
		msg := string(body)
		if json.Unmarshal(body, &envelope) == nil && envelope.Error.Message != "" {
			msg = envelope.Error.Message
		}

		// 401 单独处理：并发保护地刷新一次再继续（见 RefreshOnce）
		if res.StatusCode == http.StatusUnauthorized {
			if refreshErr := c.RefreshOnce(ctx, c.tokenGeneration()); refreshErr != nil {
				return ErrUnauthorized
			}
			continue
		}

		// 4xx（除 401）是客户端错误，重试没有意义
		if res.StatusCode < 500 {
			return &apiError{Status: res.StatusCode, Message: msg}
		}
		lastErr = &apiError{Status: res.StatusCode, Message: msg}
	}
	if lastErr == nil {
		lastErr = errors.New("上传分片失败")
	}
	return lastErr
}

// CompleteRelay 校验齐片并置为 completed。
func (c *Client) CompleteRelay(ctx context.Context, code string) (Transfer, error) {
	var out Transfer
	err := c.call(ctx, http.MethodPost, "/api/relay/"+url.PathEscape(code)+"/complete", nil, &out)
	return out, err
}

// DownloadFile 下载单个文件并写入 dst，返回实际字节数。
func (c *Client) DownloadFile(ctx context.Context, code string, fileIndex int, dst io.Writer) (int64, error) {
	path := fmt.Sprintf("/api/relay/%s/files/%d", url.PathEscape(code), fileIndex)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.baseURL+path, nil)
	if err != nil {
		return 0, fmt.Errorf("构造下载请求失败：%w", err)
	}
	if token := c.AccessToken(); token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}

	// 走 stream 客户端（无整体超时）：大文件耗时可能远超默认超时，
	// 超时语义交给调用方的 context。此前挂在带 Timeout 的 http 客户端上，
	// 注释里说「不走 Timeout」实际上救不了——30 秒一到整条下载被掐断。
	res, err := c.stream.Do(req)
	if err != nil {
		return 0, fmt.Errorf("下载失败：%w", err)
	}
	defer func() { _ = res.Body.Close() }()

	if res.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(res.Body, 1<<20))
		return 0, fmt.Errorf("下载失败（%d）：%s", res.StatusCode, strings.TrimSpace(string(body)))
	}

	return io.Copy(dst, res.Body)
}

// ReceivedPartsOf 返回某文件已落盘的分片序号集合。
func ReceivedPartsOf(state RelayFileState) map[int]bool {
	done := make(map[int]bool, len(state.ReceivedParts))
	for _, p := range state.ReceivedParts {
		done[p] = true
	}
	return done
}
