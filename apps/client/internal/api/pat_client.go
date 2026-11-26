// 开放 API（/api/v1）客户端：个人访问令牌那条路。
//
// ## 与 client.go 的分工
//
// client.go 走的是**前台会话**（邮箱密码 → 15 分钟访问令牌 + HttpOnly 刷新 Cookie），
// 那条路要 CookieJar、要 401 刷新重放，对命令行工具来说全是多余状态。
//
// 这个文件走的是**个人访问令牌**：一个静态字符串，没有刷新、没有 Cookie。
// 因此它刻意**不复用 Client**——共用一个结构体会让「令牌是哪种」
// 变成一个运行时的 if，而这两种令牌在加密层就是互不认账的（audience 不同）。
//
// ## 为什么客户端要支持这条路
//
// 客户端原来的定位是「只在同一片局域网、只走 QUIC 直连」，跨网时明确报错。
// 这个取舍是对的，但它留下一个空洞：换个网络 `yankdrop push` 就走不通，
// 而用户得自己意识到「该改用网页版」。
// 有了 /api/v1 之后，只需一把可撤销、作用域受限的 PAT 就能补上这条路。
package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

// PatClient 是用个人访问令牌调 /api/v1 的客户端。
//
// 无 Cookie、无刷新：令牌要么有效要么无效，中间没有第三种状态。
// 这让整条路径的错误处理简单到只剩「401 就提示换一把」。
type PatClient struct {
	baseURL string
	token   string
	http    *http.Client
	// stream 是分片上传专用客户端：与 http 同重定向策略但**不带整体超时**。
	// http.Client.Timeout 覆盖「发请求到读完响应」全过程，8 MiB 分片在
	// 慢链路上超过 30 秒必被掐断——partCtx 的 5 分钟上限管不了它。
	// 上传时长由 partCtx（5 分钟/片）决定，见 UploadPart。
	stream *http.Client
}

// NewPatClient 创建客户端。token 为空时返回错误而不是延迟到首次请求：
// 「配置缺了一项」应当在命令开始时就暴露，而不是传了半小时才在最后一步失败。
func NewPatClient(baseURL, token string) (*PatClient, error) {
	if strings.TrimSpace(baseURL) == "" {
		return nil, errors.New("必须指定服务器地址（--server 或 YANKDROP_SERVER）")
	}
	if strings.TrimSpace(token) == "" {
		return nil, errors.New("必须提供访问令牌（--token、YANKDROP_TOKEN 或先运行 yankdrop login）")
	}
	redirectPolicy := func(req *http.Request, via []*http.Request) error {
		// 不跟随跨 host 重定向：避免把 Authorization 头带到别处
		if len(via) > 0 && req.URL.Host != via[0].URL.Host {
			return http.ErrUseLastResponse
		}
		return nil
	}
	return &PatClient{
		baseURL: strings.TrimRight(baseURL, "/"),
		token:   strings.TrimSpace(token),
		http: &http.Client{
			// 元数据请求给 30 秒；上传分片走 stream（见 UploadPart）
			Timeout:       30 * time.Second,
			CheckRedirect: redirectPolicy,
		},
		stream: &http.Client{
			// 不设 Timeout：分片上传的时长由 partCtx 决定
			CheckRedirect: redirectPolicy,
		},
	}, nil
}

// WhoAmI 对应 GET /api/v1/me。脚本用它确认「这把令牌是什么权限」。
type WhoAmI struct {
	UserID    string   `json:"userId"`
	Email     string   `json:"email"`
	TokenName string   `json:"tokenName"`
	Scopes    []string `json:"scopes"`
	ExpiresAt *string  `json:"expiresAt"`
}

// Can 判断令牌是否有某个作用域。
func (w WhoAmI) Can(scope string) bool {
	for _, s := range w.Scopes {
		if s == scope {
			return true
		}
	}
	return false
}

// Me 取令牌身份（GET /api/v1/me）。
func (c *PatClient) Me(ctx context.Context) (WhoAmI, error) {
	var out WhoAmI
	err := c.do(ctx, http.MethodGet, "/api/v1/me", nil, &out)
	return out, err
}

/* ─────────────── 传输 ─────────────── */

// CreateTransferRequest 是 POST /api/v1/transfers 的请求体。
//
// 字段与服务端 CreateTransferInput 对齐，但刻意只带客户端真会用到的那些：
// 提取码、定向收件人、永久保存这些属于「人在网页上做的决定」，
// CLI 传它们会诱使脚本去设置一些没人复核的访问限制。
type CreateTransferRequest struct {
	Files []FileMeta `json:"files"`
	// Note 是发件留言（≤200 字）
	Note string `json:"note,omitempty"`
	// RetentionHours 保留档（小时）。0 表示不指定，用服务端默认档
	RetentionHours int `json:"retentionHours,omitempty"`
}

// CreateTransfer 建单。返回的记录里带 code，后续分片上传要用它。
//
// preferDirect 固定 false：脚本没有浏览器那套 STUN 探测，也无法参与打洞。
// 服务端对「没探测结论」的请求本来也会按 relay 处理，这里显式声明是为了
// 让「这次一定走服务器」在代码里一眼可见。
func (c *PatClient) CreateTransfer(ctx context.Context, req CreateTransferRequest) (Transfer, error) {
	var out Transfer
	body := map[string]any{
		"files":        req.Files,
		"preferDirect": false,
	}
	if req.Note != "" {
		body["note"] = req.Note
	}
	if req.RetentionHours > 0 {
		body["retentionHours"] = req.RetentionHours
	}
	err := c.do(ctx, http.MethodPost, "/api/v1/transfers", body, &out)
	return out, err
}

// UpdateStatus 推进状态（PATCH /api/v1/transfers/:id）。
func (c *PatClient) UpdateStatus(ctx context.Context, id, status string) (Transfer, error) {
	var out Transfer
	body := map[string]any{"status": status}
	err := c.do(ctx, http.MethodPatch, "/api/v1/transfers/"+url.PathEscape(id), body, &out)
	return out, err
}

// TransferByCode 凭接收码取元数据（GET /api/v1/receive/:code）。
//
// 取件方需要它先知道「这个码里有哪些文件、各多大」，才能规划下载与续传
// （本地 .ydpart 的长度要和清单里的 size 对得上）。
// 接收码本身就是凭证，所以这个请求不需要额外的收件人身份——但仍然带
// Bearer：ui 的跨网通道只在登录过的机器上开放（见 webui.handleRelayReceive）。
func (c *PatClient) TransferByCode(ctx context.Context, code string) (Transfer, error) {
	var out Transfer
	err := c.do(ctx, http.MethodGet, "/api/v1/receive/"+url.PathEscape(code), nil, &out)
	return out, err
}

// DeleteTransfer 撤回（DELETE /api/v1/transfers/:id）。
func (c *PatClient) DeleteTransfer(ctx context.Context, id string) error {
	return c.do(ctx, http.MethodDelete, "/api/v1/transfers/"+url.PathEscape(id), nil, nil)
}

/* ─────────────── 分片上传 ─────────────── */

// UploadPart 上传一个分片（PUT /api/v1/relay/:code/files/:index/parts/:part）。
//
// 这是唯一会往服务器塞字节的调用，因此单独给更长的超时：
// 8 MiB 分片在慢链路上可能要几十秒，用元数据那 30 秒会误判成失败。
func (c *PatClient) UploadPart(ctx context.Context, code string, fileIndex, part int, data []byte) error {
	endpoint := fmt.Sprintf(
		"/api/v1/relay/%s/files/%d/parts/%d",
		url.PathEscape(code), fileIndex, part,
	)

	req, err := http.NewRequestWithContext(ctx, http.MethodPut, c.baseURL+endpoint, bytes.NewReader(data))
	if err != nil {
		return fmt.Errorf("构造分片请求失败：%w", err)
	}
	req.Header.Set("Content-Type", "application/octet-stream")
	req.Header.Set("Authorization", "Bearer "+c.token)
	req.ContentLength = int64(len(data))

	// 分片幂等（服务端覆盖写），所以重试是安全的
	var lastErr error
	for attempt := 0; attempt < 3; attempt++ {
		if attempt > 0 {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(time.Duration(attempt) * 500 * time.Millisecond):
			}
			// 请求体是一次性的，重试必须重建
			req, err = http.NewRequestWithContext(ctx, http.MethodPut, c.baseURL+endpoint, bytes.NewReader(data))
			if err != nil {
				return fmt.Errorf("构造分片请求失败：%w", err)
			}
			req.Header.Set("Content-Type", "application/octet-stream")
			req.Header.Set("Authorization", "Bearer "+c.token)
			req.ContentLength = int64(len(data))
		}

		// 走 stream 客户端（无整体超时），时长上限由 partCtx 决定：
		// 此前挂在带 30s Timeout 的 http 客户端上，partCtx 的 5 分钟
		// 根本管不了它——8 MiB 分片在 <270KB/s 链路上次次超时。
		partCtx, cancel := context.WithTimeout(ctx, 5*time.Minute)
		res, err := c.stream.Do(req.WithContext(partCtx))
		if err != nil {
			cancel()
			lastErr = fmt.Errorf("上传分片失败：%w", err)
			continue
		}
		body, _ := io.ReadAll(io.LimitReader(res.Body, 1<<20))
		_ = res.Body.Close()
		cancel()

		if res.StatusCode >= 200 && res.StatusCode < 300 {
			return nil
		}

		apiErr := parseApiError(res.StatusCode, body)
		// 4xx（除 401/429）是客户端错误：重试没有意义
		if res.StatusCode < 500 && res.StatusCode != http.StatusUnauthorized && res.StatusCode != http.StatusTooManyRequests {
			return apiErr
		}
		lastErr = apiErr
	}
	return lastErr
}

// CompleteRelay 校验齐片并置为 completed（POST /api/v1/relay/:code/complete）。
func (c *PatClient) CompleteRelay(ctx context.Context, code string) (Transfer, error) {
	var out Transfer
	err := c.do(ctx, http.MethodPost, "/api/v1/relay/"+url.PathEscape(code)+"/complete", nil, &out)
	return out, err
}

// RelayStatusOf 查询续传快照（GET /api/v1/relay/:code/status）。
//
// **这是 push 断点续传的全部依据**：客户端本地不存任何进度，
// 每次都以服务端存储为准——换机器、重装客户端、中断重跑都能接着传。
// 与前台会话版 Client.RelayStatusOf 指向同一份存储，只是鉴权域不同。
func (c *PatClient) RelayStatusOf(ctx context.Context, code string) (RelayStatus, error) {
	var out RelayStatus
	err := c.do(ctx, http.MethodGet, "/api/v1/relay/"+url.PathEscape(code)+"/status", nil, &out)
	return out, err
}

/* ─────────────── 分片下载 ─────────────── */

// DownloadFile 把某个文件从头下载到 dst，返回写入的字节数。
//
// ## 为什么这里不做「按分片续传」
//
// 上传能续传，是因为服务端存着每个分片、能报出 receivedParts；下载没有
// 等价的服务端状态——取件接口就是一个普通 GET 流。真正的续传只能靠
// HTTP Range，而 Range 需要服务端配合（206 + Content-Range）。
//
// 因此这里分两层：
//   - DownloadFile 只做「从头下」，行为可预测；
//   - DownloadFileFrom 带 offset，用 Range 从断点继续，由调用方根据
//     本地已有字节数决定。服务端不认 Range（回 200 而不是 206）时，
//     **不静默重下**，而是明确报错——否则会把已有数据拼成坏文件。
//
// ## 为什么不用 c.http（带 30s Timeout）
//
// 与 UploadPart 同一个理由：大文件在慢链路上远超 30 秒，整体超时会把
// 一次正常下载掐断。时长上限交给调用方的 ctx（见 downloadCtx）。
func (c *PatClient) DownloadFile(ctx context.Context, code string, fileIndex int, dst io.Writer) (int64, error) {
	return c.DownloadFileFrom(ctx, code, fileIndex, 0, dst)
}

// DownloadFileFrom 从 offset 起下载到 dst，返回本次写入的字节数。
//
// offset > 0 时发 Range: bytes=<offset>- 并**要求** 206：
// 服务端回 200 说明它忽略了 Range，此时若继续写 dst，已有内容会被从头
// 覆盖成「半新半旧」的坏文件。宁可报错让调用方清掉重下，也不能产出
// 一个看起来完整、实际损坏的文件。
func (c *PatClient) DownloadFileFrom(ctx context.Context, code string, fileIndex int, offset int64, dst io.Writer) (int64, error) {
	if offset < 0 {
		return 0, fmt.Errorf("下载起点不能为负：%d", offset)
	}
	endpoint := fmt.Sprintf("/api/v1/relay/%s/files/%d", url.PathEscape(code), fileIndex)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.baseURL+endpoint, nil)
	if err != nil {
		return 0, fmt.Errorf("构造下载请求失败：%w", err)
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	req.Header.Set("User-Agent", "yankdrop-cli")
	if offset > 0 {
		req.Header.Set("Range", fmt.Sprintf("bytes=%d-", offset))
	}

	res, err := c.stream.Do(req)
	if err != nil {
		return 0, fmt.Errorf("下载失败：%w", err)
	}
	defer func() { _ = res.Body.Close() }()

	if offset > 0 && res.StatusCode == http.StatusOK {
		return 0, fmt.Errorf("服务端不支持断点续传（忽略 Range），请删掉半截文件重新下载")
	}
	if res.StatusCode == http.StatusRequestedRangeNotSatisfiable {
		// 本地文件比服务端记录还长（上次下载写多了 / 服务端文件被换掉）：
		// 这不是网络错误，而是「本地状态脏了」，必须让用户重新开始。
		return 0, fmt.Errorf("续传位置超出文件大小（服务端回 416），请删掉半截文件重新下载")
	}
	if res.StatusCode != http.StatusOK && res.StatusCode != http.StatusPartialContent {
		body, _ := io.ReadAll(io.LimitReader(res.Body, 1<<20))
		return 0, parseApiError(res.StatusCode, body)
	}
	if offset > 0 && res.StatusCode == http.StatusPartialContent {
		// 校验 Content-Range 的起点：服务端「按 Range 回了 206」但起点不对，
		// 说明它把 offset 理解成了别的东西，继续写同样会拼坏文件。
		if got, ok := contentRangeStart(res.Header.Get("Content-Range")); ok && got != offset {
			return 0, fmt.Errorf("服务端返回的续传起点是 %d，与请求的 %d 不一致", got, offset)
		}
	}

	// 进度回调用包装的 writer 还是 io.Copy 的缓冲区？选前者：调用方（webui
	// 任务）需要「已写多少」来算速度/ETA，而 io.Copy 的内部缓冲不可见。
	n, err := io.Copy(dst, res.Body)
	if err != nil {
		return n, fmt.Errorf("下载中断（已写 %d 字节）：%w", n, err)
	}
	return n, nil
}

// contentRangeStart 从 `bytes 123-456/789` 里取起点。格式不对返回 false
// ——Header 缺失不该让一次正常的 206 失败。
func contentRangeStart(v string) (int64, bool) {
	v = strings.TrimSpace(v)
	if !strings.HasPrefix(v, "bytes ") {
		return 0, false
	}
	rest := strings.TrimPrefix(v, "bytes ")
	dash := strings.IndexByte(rest, '-')
	if dash <= 0 {
		return 0, false
	}
	start, err := strconv.ParseInt(strings.TrimSpace(rest[:dash]), 10, 64)
	if err != nil || start < 0 {
		return 0, false
	}
	return start, true
}

/* ─────────────── 底层 ─────────────── */

func parseApiError(status int, body []byte) error {
	var envelope struct {
		Error struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	msg := strings.TrimSpace(string(body))
	if json.Unmarshal(body, &envelope) == nil && envelope.Error.Message != "" {
		msg = envelope.Error.Message
	}
	if msg == "" {
		msg = fmt.Sprintf("请求失败（%d）", status)
	}
	// 截断：网关的 HTML 错误页会让终端刷屏。按 rune 截——按字节切会把
	// 汉字劈成两半，终端上就是一串乱码（与 netguard.SanitizeName 同一口径）。
	const maxErrMsg = 400
	if utf8.RuneCountInString(msg) > maxErrMsg {
		msg = string([]rune(msg)[:maxErrMsg]) + "…"
	}
	return &apiError{Status: status, Message: msg}
}

// do 发一次 JSON 请求。原始字节上传走 UploadPart，不经过这里。
func (c *PatClient) do(ctx context.Context, method, p string, body any, out any) error {
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return fmt.Errorf("序列化请求体失败：%w", err)
		}
		reader = bytes.NewReader(raw)
	}

	req, err := http.NewRequestWithContext(ctx, method, c.baseURL+p, reader)
	if err != nil {
		return fmt.Errorf("构造请求失败：%w", err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Authorization", "Bearer "+c.token)
	req.Header.Set("User-Agent", "yankdrop-cli")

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
		if res.StatusCode == http.StatusUnauthorized {
			return &apiError{
				Status:  res.StatusCode,
				Message: "令牌无效、已过期或已被撤销。请在网页版「设置 → 访问令牌」重新建一把",
			}
		}
		return parseApiError(res.StatusCode, payload)
	}

	if out != nil && len(payload) > 0 {
		if err := json.Unmarshal(payload, out); err != nil {
			return fmt.Errorf("解析响应失败：%w", err)
		}
	}
	return nil
}

/* ─────────────── 分片读取 ─────────────── */

// PartPlan 描述一个文件该怎么切片。
type PartPlan struct {
	// ChunkSize 与服务器 RELAY_CHUNK_SIZE 必须一致（8 MiB）
	ChunkSize int64
	// Total 分片总数（从 1 开始编号）
	Total int
}

// PlanParts 计算分片计划。
//
// 必须与服务端 expectedPartSize/totalChunksOf 逐字节一致：
// 服务端会校验「分片大小 = 该序号应有的字节数」，差一个字节直接 400。
// 因此这里不做任何「向上取整到更整齐的块」之类的优化。
func PlanParts(size, chunkSize int64) PartPlan {
	if size <= 0 {
		return PartPlan{ChunkSize: chunkSize, Total: 0}
	}
	return PartPlan{ChunkSize: chunkSize, Total: int((size + chunkSize - 1) / chunkSize)}
}

// ReadPart 读出第 part 个分片（1 基）的字节。
//
// 按偏移 seek + 读一块，不把整个文件读进内存：
// 这是客户端相对浏览器版的核心优势之一，别在这里丢掉。
func ReadPart(f *os.File, part int, chunkSize, fileSize int64) ([]byte, error) {
	start := int64(part-1) * chunkSize
	if start >= fileSize {
		return nil, fmt.Errorf("分片序号越界：%d", part)
	}
	length := chunkSize
	if remain := fileSize - start; remain < length {
		length = remain
	}
	buf := make([]byte, length)
	n, err := f.ReadAt(buf, start)
	if err != nil && err != io.EOF {
		return nil, fmt.Errorf("读取第 %d 片失败：%w", part, err)
	}
	// 短读必须报错，不能把零填充分片传上去：文件在传输途中被并发截短时，
	// ReadAt 返回 (n < len, io.EOF)。旧版只看 err 不看 n，剩下的缓冲区
	// 保持零值——服务端收到一个「结尾全零」的分片照样落盘，
	// 拼出来的文件尾部是坏的。并发改写源文件是用户的真实场景（日志、
	// 正在下载的文件），宁可在这一片上失败重跑，也不传坏数据。
	if n < len(buf) {
		return nil, fmt.Errorf("读取第 %d 片失败：文件被并发修改（读到 %d/%d 字节）", part, n, len(buf))
	}
	return buf, nil
}

// BaseName 取文件名（跨平台，去掉目录部分）。
func BaseName(p string) string {
	return path.Base(strings.ReplaceAll(p, "\\", "/"))
}
