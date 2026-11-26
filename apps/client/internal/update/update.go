// Package update 是「显式触发的更新检查」。
//
// ## 为什么不做自动更新
//
// 这个客户端的一条硬承诺是「默认不出网」：`send` 一个字节都不经过服务器，
// `recv` 只听局域网，只有 `push` / `relay` 这种用户亲手选的命令才联网。
// 一个在后台偷偷请求 GitHub 的检查器会破坏这条承诺——用户看不到它，
// 却能从防火墙日志里看到它。所以这里只提供 `yankdrop update --check`：
// **用户明确敲了这个命令**才联网，一次，然后退出。
//
// ## 验签是硬门槛
//
// 发布 metadata 里的 sha256 与签名由 ed25519 公钥校验（internal/releasesign）。
// 公钥在构建时用 ldflags 注入（YANKDROP_UPDATE_PUBKEY），随二进制走——
// 从网络上拿到的任何东西都不能改变信任锚。
//
// 三种状态必须分清楚：
//  1. 公钥已注入 + 签名有效 → 可以提示下载；
//  2. 公钥已注入 + 签名无效/缺失 → 拒绝，明确说「不要装」；
//  3. 公钥未注入（开发构建）→ 只显示版本号，**不声称已验证**。
//
// 第 3 种不是「验签通过」：没注入公钥的构建本来就不该替用户判断真伪。
package update

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/yankdrop/client/internal/releasesign"
	"github.com/yankdrop/client/internal/version"
)

// PublicKeys 是注入的发布公钥（逗号分隔的 hex，支持换钥过渡）。
//
// 构建时注入：
//
//	go build -ldflags "-X github.com/yankdrop/client/internal/update.PublicKeys=<hex>"
//
// 为空表示这是开发构建：检查可以跑，但结果只当「有新版」的提示，
// 不声称验签通过。
var PublicKeys = ""

// DefaultMetadataURL 是发布 metadata 的地址（GitHub Release 的固定资产名）。
//
// 用 releases/latest/download/<asset> 而不是 API：后者有速率限制，
// 且返回的是「最新 release」的 JSON 包裹，多一层解析就多一层出错可能。
const DefaultMetadataURL = "https://github.com/pseuo/YankDrop-Win7/releases/latest/download/release-metadata.json"

// Metadata 是 release-metadata.json 的结构（与 CI 生成的一一对应）。
type Metadata struct {
	Version     string `json:"version"`
	ReleasedAt  string `json:"releasedAt"`
	SHA256      string `json:"sha256"`
	Signature   string `json:"signature"`
	DownloadURL string `json:"downloadUrl"`
	Files       []struct {
		SHA256 string `json:"sha256"`
		Name   string `json:"name"`
	} `json:"files"`
}

// Result 是一次检查的结论。
type Result struct {
	// Current 是本机版本，Latest 是发布版本（都不带 v 前缀）。
	Current string
	Latest  string
	// Newer 报告 Latest 是否比 Current 新。
	Newer bool
	// Verified 表示签名已用注入的公钥验过。
	Verified bool
	// Trusted 表示本构建带了公钥（即「验签这件事有意义」）。
	Trusted bool
	// DownloadURL / SHA256 / ReleasedAt 只在 Newer 时有展示价值。
	DownloadURL string
	SHA256      string
	ReleasedAt  string
}

// ErrInsecureURL 表示 metadata 或下载地址不是 https。
var ErrInsecureURL = errors.New("更新地址必须是 https")

// Check 拉取 metadata 并给出结论。ctx 控制超时与取消。
//
// 网络与解析错误原样返回（调用方给用户看）；签名问题的语义见包注释。
func Check(ctx context.Context, client *http.Client, metadataURL string) (Result, error) {
	if client == nil {
		client = &http.Client{Timeout: 20 * time.Second}
	}
	u, err := url.Parse(metadataURL)
	if err != nil || u.Scheme != "https" || u.Host == "" {
		return Result{}, ErrInsecureURL
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, metadataURL, nil)
	if err != nil {
		return Result{}, err
	}
	// 只接受 JSON：GitHub 在资产不存在时会回一个 HTML 错误页，
	// 让它进入解析器只会得到一句「invalid character '<'」。
	req.Header.Set("Accept", "application/json")
	res, err := client.Do(req)
	if err != nil {
		return Result{}, fmt.Errorf("连接发布服务器失败：%w", err)
	}
	defer func() { _ = res.Body.Close() }()

	// 512 KB 足够放这份 metadata（几十行），超出的内容不该被信任。
	body, err := io.ReadAll(io.LimitReader(res.Body, 512<<10))
	if err != nil {
		return Result{}, fmt.Errorf("读取发布信息失败：%w", err)
	}
	if res.StatusCode != http.StatusOK {
		return Result{}, fmt.Errorf("发布服务器返回 %d（可能是还没有发布过版本）", res.StatusCode)
	}
	var md Metadata
	if err := json.Unmarshal(body, &md); err != nil {
		return Result{}, fmt.Errorf("发布信息格式无效：%w", err)
	}
	return Evaluate(md, version.Version, PublicKeys)
}

// Evaluate 把一份 metadata 与本机版本对比（纯函数，便于单测）。
func Evaluate(md Metadata, current, keysRaw string) (Result, error) {
	latest := strings.TrimPrefix(strings.TrimSpace(md.Version), "v")
	if latest == "" {
		return Result{}, errors.New("发布信息缺少版本号")
	}
	if !validVersion(latest) {
		return Result{}, fmt.Errorf("发布版本号格式不合法：%q", latest)
	}
	sha := strings.ToLower(strings.TrimSpace(md.SHA256))
	if sha != "" && !validSHA256(sha) {
		return Result{}, fmt.Errorf("发布信息的 sha256 格式不合法")
	}

	res := Result{
		Current:     strings.TrimPrefix(strings.TrimSpace(current), "v"),
		Latest:      latest,
		SHA256:      sha,
		DownloadURL: strings.TrimSpace(md.DownloadURL),
		ReleasedAt:  strings.TrimSpace(md.ReleasedAt),
	}
	res.Newer = CompareVersions(res.Current, latest) < 0

	keys := releasesign.ParseKeys(keysRaw)
	res.Trusted = len(keys) > 0
	if !res.Trusted {
		// 开发构建：不声称验签。版本号照常比较，但调用方必须
		// 把「未验证」这一点写进输出。
		return res, nil
	}
	// 有公钥就必须验：sha256 缺失等于没有可签的内容。
	if sha == "" {
		return res, errors.New("发布信息缺少 sha256，无法验签")
	}
	if err := releasesign.Verify(keys, md.Signature, sha); err != nil {
		return res, err
	}
	res.Verified = true
	return res, nil
}

// CompareVersions 比较两个三段式版本号：返回 -1 / 0 / 1。
//
// 只支持「数字.数字.数字」，可带 -suffix（预发布标记比正式版小）。
// 不是通用 semver：这个项目只有一种版本号格式，通用实现反而会掩盖
// 「版本号写错了」这类问题。
func CompareVersions(a, b string) int {
	an, apre := splitVersion(a)
	bn, bpre := splitVersion(b)
	for i := 0; i < 3; i++ {
		if an[i] != bn[i] {
			if an[i] < bn[i] {
				return -1
			}
			return 1
		}
	}
	// 数字相同：没有预发布标记的更大（1.0.0 > 1.0.0-rc1）。
	switch {
	case apre == "" && bpre == "":
		return 0
	case apre == "":
		return 1
	case bpre == "":
		return -1
	case apre == bpre:
		return 0
	case apre < bpre:
		return -1
	default:
		return 1
	}
}

// splitVersion 把 "1.2.3-rc1" 拆成 [1,2,3] 与 "rc1"；非法输入按 0 处理
// （CompareVersions 不返回错误：它只用来决定「要不要提示有新版」，
// 一个解析不出的版本号最坏结果也只是不提示）。
func splitVersion(v string) ([3]int, string) {
	var nums [3]int
	v = strings.TrimPrefix(strings.TrimSpace(v), "v")
	pre := ""
	if i := strings.IndexAny(v, "-+"); i >= 0 {
		pre = v[i+1:]
		v = v[:i]
	}
	for i, part := range strings.SplitN(v, ".", 3) {
		if i > 2 {
			break
		}
		n, err := strconv.Atoi(strings.TrimSpace(part))
		if err != nil || n < 0 {
			n = 0
		}
		nums[i] = n
	}
	return nums, pre
}

func validVersion(v string) bool {
	core := v
	if i := strings.IndexAny(v, "-+"); i >= 0 {
		core = v[:i]
	}
	parts := strings.Split(core, ".")
	if len(parts) != 3 {
		return false
	}
	for _, p := range parts {
		if p == "" {
			return false
		}
		for _, c := range p {
			if c < '0' || c > '9' {
				return false
			}
		}
	}
	return true
}

func validSHA256(s string) bool {
	if len(s) != 64 {
		return false
	}
	for _, c := range s {
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return false
		}
	}
	return true
}
