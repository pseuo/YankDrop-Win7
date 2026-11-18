// Package lanshare 提供一个「手机扫码就能用」的局域网收发页面。
//
// 为什么需要它：客户端装得再顺，也总有「对方没装」的场合——会议室里那台
// 只用来投屏的 iPad、来访同事的手机、客户自己的笔记本。这些设备上装不了
// 桌面客户端，于是整条通道就断了。内嵌一个只跑在局域网里的 HTTP 页面，
// 用二维码把地址递过去，对方用浏览器就能把文件丢给你、或取走你选中的文件。
//
// 三条硬约束：
//  1. **只认同网**：远端地址必须是私网/链路本地，公网转发过来的请求一律 403。
//     这个页面没有登录态，只靠「在同一片网里」这一层边界，必须守住。
//  2. **一次性令牌**：每次开启都生成新 token，写在 URL 里并落到 Cookie。
//     同网段的人猜不到路径，也猜不到 token。
//  3. **不落临时文件**：上传直接写 `<name>.ydpart`，收完才改名，
//     与 QUIC 通道的语义一致——收件目录里出现的文件一定是完整的。
package lanshare

import (
	"crypto/subtle"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

//go:embed page.html
var pageFS embed.FS

// Options 是启动参数。
type Options struct {
	// DestDir 是上传落地目录。
	DestDir string
	// Token 是一次性访问令牌（由调用方生成）。
	Token string
	// DeviceName 显示在页面顶部，让手机主人确认「没扫错」。
	DeviceName string
	// MaxBytes 是单个文件上限，0 表示不限。
	MaxBytes int64
	// TokenTTL 是令牌的有效期，0 表示默认 24 小时。
	// 二维码会被拍照、转发、投屏，令牌不该永远有效——过期后必须
	// 回桌面端重新扫码，这是「链接泄露」最便宜的止血方式。
	TokenTTL time.Duration
	// OnUpload 在某个文件收完后回调（路径、字节数）——用于写历史与弹通知。
	OnUpload func(path string, bytes int64)
	// OnText 收到一段文本时回调（写剪贴板）。
	OnText func(text string)
}

// SharedFile 是开放给手机下载的文件。
type SharedFile struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Size int64  `json:"size"`
	path string
}

// Server 是内嵌的局域网收发页面。
type Server struct {
	opts Options
	ln   net.Listener
	srv  *http.Server
	port int

	// issuedAt 是令牌的签发时刻，TokenTTL 到期后一切请求都被拒。
	issuedAt time.Time

	mu sync.Mutex
	// shared 是开放给手机下载的文件列表。
	shared []SharedFile
	// uploads 是「正在上传」的计数，防止一台手机开 20 个并发把磁盘写满。
	uploads int
	// urlTokenUsed 记录「URL 里的 ?t= 是否已被兑换过」。
	//
	// 一次性语义：第一次带 ?t= 的请求把它兑换成 HttpOnly Cookie，之后
	// 这个查询参数立即作废——转发出去的链接（群里、大屏照片里）在第一次
	// 打开后就不再是钥匙。页面本身靠 Cookie 继续工作，不受影响。
	urlTokenUsed bool
}

// defaultTokenTTL 是令牌的默认有效期。
const defaultTokenTTL = 24 * time.Hour

// New 创建服务（不监听）。
func New(opts Options) *Server {
	if opts.TokenTTL <= 0 {
		opts.TokenTTL = defaultTokenTTL
	}
	return &Server{opts: opts, issuedAt: time.Now()}
}

// Start 在 addr 上监听并开始服务，返回实际端口。
func (s *Server) Start(addr string) (int, error) {
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return 0, fmt.Errorf("手机互传页面启动失败：%w", err)
	}
	s.ln = ln
	if tcp, ok := ln.Addr().(*net.TCPAddr); ok {
		s.port = tcp.Port
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/", s.handleIndex)
	mux.HandleFunc("/api/info", s.handleInfo)
	mux.HandleFunc("/api/upload", s.handleUpload)
	mux.HandleFunc("/api/text", s.handleText)
	mux.HandleFunc("/d/", s.handleDownload)

	s.srv = &http.Server{
		Handler:           s.guard(mux),
		ReadHeaderTimeout: 10 * time.Second,
		// 上传大文件时不能有整体读写超时，否则 5 GB 传到一半被掐断。
		IdleTimeout: 2 * time.Minute,
	}
	go func() {
		_ = s.srv.Serve(ln)
	}()
	// 启动时清扫孤儿 .ydpart / .ydmeta：上传写盘途中进程被杀的话，半截残件
	// 会一直占地方。QUIC 路径有 cleanStaleParts，这里必须同样有——否则
	// 「收件目录出现的文件一定完整」的承诺对 HTTP 路径不成立：
	// 残件叫 `X.ydpart`，用户不会点开它，但磁盘空间在漏。
	go cleanOrphanParts(s.opts.DestDir)
	return s.port, nil
}

// partOrphanTTL 是孤儿 .ydpart 的保留期：超过它还没被上传续上，就认为
// 那次上传不会再来了。与 QUIC 侧的 partFileTTL 同一量级。
const partOrphanTTL = 7 * 24 * time.Hour

// cleanOrphanParts 只扫 DestDir 顶层，删除超过保留期的 .ydpart / .ydmeta。
// 不递归：上传只会落在顶层；条目数有上限，不为一堆孤儿文件拖住启动。
func cleanOrphanParts(dest string) {
	if dest == "" {
		return
	}
	cutoff := time.Now().Add(-partOrphanTTL)
	entries, err := os.ReadDir(dest)
	if err != nil {
		return
	}
	for i, e := range entries {
		if i >= 20000 {
			return
		}
		if e.IsDir() {
			continue
		}
		name := strings.ToLower(e.Name())
		if !strings.HasSuffix(name, ".ydpart") && !strings.HasSuffix(name, ".ydmeta") {
			continue
		}
		info, err := e.Info()
		if err != nil || info.ModTime().After(cutoff) {
			continue
		}
		_ = os.Remove(filepath.Join(dest, e.Name()))
	}
}

// Port 返回实际监听端口。
func (s *Server) Port() int { return s.port }

// Stop 关闭服务。
func (s *Server) Stop() {
	if s == nil || s.srv == nil {
		return
	}
	_ = s.srv.Close()
}

// SetShared 设置「开放给手机下载」的文件列表，返回实际可用的条目。
func (s *Server) SetShared(paths []string) []SharedFile {
	out := make([]SharedFile, 0, len(paths))
	for i, p := range paths {
		info, err := os.Stat(p)
		if err != nil || info.IsDir() {
			continue
		}
		out = append(out, SharedFile{
			ID:   fmt.Sprintf("f%d", i+1),
			Name: filepath.Base(p),
			Size: info.Size(),
			path: p,
		})
	}
	s.mu.Lock()
	s.shared = out
	s.mu.Unlock()
	return out
}

// Shared 返回当前开放的条目（不含真实路径）。
func (s *Server) Shared() []SharedFile {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]SharedFile, len(s.shared))
	copy(out, s.shared)
	return out
}

// guard 做五件事：只认同网、校验令牌（含过期）、拦跨站发起的请求、
// 一次性兑换 URL 令牌、加一层与内容无关的响应头。
func (s *Server) guard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !isPrivateRemote(r.RemoteAddr) {
			http.Error(w, "forbidden: LAN only", http.StatusForbidden)
			return
		}
		// 令牌过期：一切请求（含 Cookie 路径）都拒。页面上的 XHR 会拿到
		// 403，手机主人需要回桌面端重新扫码——这是刻意的，过期令牌
		// 「继续可用到自然结束」会让有效期形同虚设。
		if time.Since(s.issuedAt) > s.opts.TokenTTL {
			http.Error(w, "forbidden: token expired", http.StatusForbidden)
			return
		}
		/**
		 * Sec-Fetch-Site 挡「驱动式」请求。
		 *
		 * 场景：同网段的恶意网页里放一句 `<a href="http://ip:port/d/f1">`，
		 * 用户点一下（顶层导航）就悄悄下载了你开放的文件——顶层导航
		 * 会带上 Cookie，没有这一层就防不住。现代浏览器都发这个头：
		 *   - same-origin：本页面自己发起的请求（正常路径）；
		 *   - none：地址栏直接输入 / 书签（正常）；
		 *   - cross-site / same-site：别的网站发起的（一律拒绝）。
		 * 老浏览器不发这个头：缺少头时放行——防线对准现代浏览器，
		 * 不为旧 Safari 把整个页面弄坏。
		 */
		if site := r.Header.Get("Sec-Fetch-Site"); site != "" &&
			site != "same-origin" && site != "none" {
			http.Error(w, "forbidden: cross-site request", http.StatusForbidden)
			return
		}
		/**
		 * 这几个头对这个页面特别值得加：
		 *
		 *  - nosniff：上传的文件名与内容都来自手机，绝不能被浏览器「猜」成 HTML；
		 *  - frame-ancestors / X-Frame-Options：防止同网段的人把这页套进 iframe
		 *    做点击劫持（页面里有「发送」按钮，点到就走他的账）；
		 *  - CSP：页面只有内联样式与内联脚本、只连自己，干脆把 default-src 关死。
		 *    'unsafe-inline' 在这里是必要的（单文件页面，没有构建步骤），
		 *    但其余来源全部显式列出，等于把可加载的东西锁到「本页自己」。
		 */
		h := w.Header()
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("X-Frame-Options", "DENY")
		h.Set("Referrer-Policy", "no-referrer")
		h.Set("Content-Security-Policy",
			"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; "+
				"connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")

		// 二维码里的 token 走 query，兑换成 Cookie 后续请求就不用再带。
		// 「一次性」：兑换过一次后，?t= 立即作废——转发出去的链接在第一次
		// 打开后不再是钥匙（Cookie 只在第一部手机上）。
		if q := r.URL.Query().Get("t"); q != "" {
			s.mu.Lock()
			used := s.urlTokenUsed
			if !used && s.tokenOK(q) {
				s.urlTokenUsed = true
				used = false // 本次放行
			} else {
				used = true
			}
			s.mu.Unlock()
			if used {
				http.Error(w, "forbidden: token used or bad", http.StatusForbidden)
				return
			}
			http.SetCookie(w, &http.Cookie{
				Name:     "yd_share",
				Value:    s.opts.Token,
				Path:     "/",
				HttpOnly: true,
				SameSite: http.SameSiteLaxMode,
				// Cookie 与令牌同寿命：过期后浏览器自己丢掉，不给「半死令牌」留尾巴。
				// 用 __Host- 前缀需要 Secure 属性，而这个页面跑在局域网明文 http 上，
				// Secure Cookie 会被浏览器拒收——所以用普通名字 + HttpOnly + Lax。
				MaxAge: int(s.opts.TokenTTL / time.Second),
			})
			next.ServeHTTP(w, r)
			return
		}
		c, err := r.Cookie("yd_share")
		if err != nil || !s.tokenOK(c.Value) {
			http.Error(w, "forbidden: token required", http.StatusForbidden)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Server) tokenOK(v string) bool {
	// 常量时间比较：二维码地址会被拍照、转发，别给时序侧信道留口子。
	return subtle.ConstantTimeCompare([]byte(v), []byte(s.opts.Token)) == 1
}

// Handler 暴露带守卫的处理器（只给测试用；生产走 Start）。
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/", s.handleIndex)
	mux.HandleFunc("/api/info", s.handleInfo)
	mux.HandleFunc("/api/upload", s.handleUpload)
	mux.HandleFunc("/api/text", s.handleText)
	mux.HandleFunc("/d/", s.handleDownload)
	return s.guard(mux)
}

func (s *Server) handleIndex(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/" {
		http.NotFound(w, r)
		return
	}
	b, err := pageFS.ReadFile("page.html")
	if err != nil {
		http.Error(w, "page missing", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	_, _ = w.Write(b)
}

func (s *Server) handleInfo(w http.ResponseWriter, r *http.Request) {
	files := s.Shared()
	sort.Slice(files, func(i, j int) bool { return files[i].Name < files[j].Name })
	writeJSON(w, map[string]any{
		"name":     s.opts.DeviceName,
		"maxBytes": s.opts.MaxBytes,
		"files":    files,
	})
}

/**
 * handleUpload 收一个文件。
 *
 * 用裸 body + 查询参数而不是 multipart：multipart 会先解析边界、可能把
 * 整个部分读进内存再落盘，5 GB 的文件直接把内存吃光。裸 body 就是一条流，
 * 直接 io.Copy 到 .ydpart，收完才改名。
 */
func (s *Server) handleUpload(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	name := sanitizeName(r.URL.Query().Get("name"))
	if name == "" {
		writeJSONStatus(w, http.StatusBadRequest, map[string]any{"error": "bad name"})
		return
	}

	s.mu.Lock()
	if s.uploads >= 2 {
		s.mu.Unlock()
		writeJSONStatus(w, http.StatusTooManyRequests, map[string]any{"error": "busy"})
		return
	}
	s.uploads++
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		s.uploads--
		s.mu.Unlock()
	}()

	if s.opts.MaxBytes > 0 && r.ContentLength > s.opts.MaxBytes {
		writeJSONStatus(w, http.StatusRequestEntityTooLarge, map[string]any{"error": "too large"})
		return
	}

	if err := os.MkdirAll(s.opts.DestDir, 0o755); err != nil {
		writeJSONStatus(w, http.StatusInternalServerError, map[string]any{"error": "dest unusable"})
		return
	}

	// 抢一个独占的 .ydpart：两台手机同时传同名文件时，谁先创建谁赢，
	// 输的一方换下一个候选名，绝不会出现两条流写同一个文件。
	final, part, f, err := reservePart(s.opts.DestDir, name)
	if err != nil {
		writeJSONStatus(w, http.StatusInternalServerError, map[string]any{"error": "cannot write"})
		return
	}

	var reader io.Reader = r.Body
	if s.opts.MaxBytes > 0 {
		// +1 是为了能区分「正好等于上限」和「超过上限」。
		reader = io.LimitReader(r.Body, s.opts.MaxBytes+1)
	}
	written, copyErr := io.Copy(f, reader)
	if syncErr := f.Sync(); syncErr != nil && copyErr == nil {
		copyErr = syncErr
	}
	_ = f.Close()

	if copyErr == nil && s.opts.MaxBytes > 0 && written > s.opts.MaxBytes {
		copyErr = errors.New("too large")
	}
	if copyErr != nil {
		// 清理残件后区分「超限」（413，手机端按提示改小）与「写盘失败」
		//（500，通用文案）。旧版把 io.Copy 的 OS 错误原文回给客户端——
		// 那里面可能有路径、权限、磁盘拓扑信息，给浏览器另一端的人看
		// 属于信息泄漏；给用户看也是一句英文技术黑话。
		_ = os.Remove(part)
		if s.opts.MaxBytes > 0 && written > s.opts.MaxBytes {
			writeJSONStatus(w, http.StatusRequestEntityTooLarge, map[string]any{"error": "too large"})
			return
		}
		slog.Warn("手机上传写盘失败", "name", name, "err", copyErr)
		writeJSONStatus(w, http.StatusInternalServerError, map[string]any{"error": "upload failed"})
		return
	}
	if err := os.Rename(part, final); err != nil {
		_ = os.Remove(part)
		writeJSONStatus(w, http.StatusInternalServerError, map[string]any{"error": "rename failed"})
		return
	}

	if s.opts.OnUpload != nil {
		s.opts.OnUpload(final, written)
	}
	writeJSON(w, map[string]any{"ok": true, "name": filepath.Base(final), "bytes": written})
}

func (s *Server) handleText(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		writeJSONStatus(w, http.StatusBadRequest, map[string]any{"error": "read failed"})
		return
	}
	text := strings.TrimSpace(string(body))
	if text == "" {
		writeJSONStatus(w, http.StatusBadRequest, map[string]any{"error": "empty"})
		return
	}
	if s.opts.OnText != nil {
		s.opts.OnText(text)
	}
	writeJSON(w, map[string]any{"ok": true})
}

func (s *Server) handleDownload(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimPrefix(r.URL.Path, "/d/")

	// 先把条目复制出来再放锁：接下来是几分钟的文件流，
	// 持锁会把「开放新文件」整段卡住（顺带也是 data race 的修复——
	// 旧版在这里无锁遍历 s.shared，与 SetShared 并发时属于未定义行为）。
	s.mu.Lock()
	var target *SharedFile
	for i := range s.shared {
		if s.shared[i].ID == id {
			cp := s.shared[i]
			target = &cp
			break
		}
	}
	s.mu.Unlock()
	if target == nil {
		http.NotFound(w, r)
		return
	}

	f, err := os.Open(target.path)
	if err != nil {
		http.Error(w, "gone", http.StatusNotFound)
		return
	}
	defer func() { _ = f.Close() }()
	info, err := f.Stat()
	if err != nil {
		http.Error(w, "gone", http.StatusNotFound)
		return
	}

	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Disposition", "attachment; filename*=UTF-8''"+urlEncode(target.Name))
	w.Header().Set("Cache-Control", "no-store")
	// ServeContent 负责 Range：手机上下载大文件、断线接着下、系统下载器
	// 分片拉取都依赖它。手写 io.Copy 的版本只会「从头再来」。
	http.ServeContent(w, r, target.Name, info.ModTime(), f)
}

/* ───────────────────── 工具 ───────────────────── */

func writeJSON(w http.ResponseWriter, v any) {
	writeJSONStatus(w, http.StatusOK, v)
}

func writeJSONStatus(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

// isPrivateRemote 判断请求是否来自同网段/链路本地。
//
// 允许回环是为了本地自测（curl 127.0.0.1），浏览器从公网访问时这里拿到的
// 是真实来源，不会是回环。
func isPrivateRemote(remoteAddr string) bool {
	host, _, err := net.SplitHostPort(remoteAddr)
	if err != nil {
		host = remoteAddr
	}
	ip := net.ParseIP(host)
	if ip == nil {
		return false
	}
	if ip.IsLoopback() {
		return true
	}
	return ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast()
}

// sanitizeName 把上传文件名压成一个安全的单段文件名。
//
// 手机上常见的名字里带 `/`、`..`、NUL、Windows 非法字符；这里的策略是
// 「取基名 + 替换非法字符」，而不是拒绝——用户没法改手机上的文件名。
func sanitizeName(raw string) string {
	raw = strings.ReplaceAll(raw, "\\", "/")
	raw = strings.TrimSpace(raw)
	if i := strings.LastIndex(raw, "/"); i >= 0 {
		raw = raw[i+1:]
	}
	raw = strings.Map(func(r rune) rune {
		switch r {
		case '<', '>', ':', '"', '|', '?', '*', 0:
			return '_'
		}
		if r < 0x20 {
			return -1
		}
		return r
	}, raw)
	raw = strings.Trim(raw, " .")
	if raw == "" || raw == "." || raw == ".." {
		return ""
	}
	// Windows 保留设备名（CON/NUL/COM1…，含「保留名 + 扩展名」组合）：
	// 直接落盘时 os.OpenFile 会把它解析成设备而不是文件，写入的内容凭空消失。
	// 前缀一个下划线让它变成普通文件名。
	stem := raw
	if i := strings.LastIndex(stem, "."); i > 0 {
		stem = stem[:i]
	}
	switch strings.ToLower(stem) {
	case "con", "prn", "aux", "nul",
		"com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
		"lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9":
		raw = "_" + raw
	}
	/**
	 * 截断要按字节预算、按 rune 边界切。
	 *
	 * 两个坑：按字节直接切会把一个汉字劈成两半，得到非法 UTF-8 的文件名
	 * （Windows 与手机上都显示成方框）；而「按字符数限制」又不够——
	 * 汉字 3 字节，120 个字符就是 360 字节，早就超过文件系统的单段上限了。
	 * 所以按字节算预算，逐个 rune 累加。
	 */
	if len(raw) > maxNameBytes {
		ext := filepath.Ext(raw)
		if len(ext) > 20 {
			ext = ""
		}
		base := strings.TrimSuffix(raw, ext)
		budget := maxNameBytes - len(ext)
		var b strings.Builder
		for _, r := range base {
			if b.Len()+utf8.RuneLen(r) > budget {
				break
			}
			b.WriteRune(r)
		}
		raw = b.String() + ext
	}
	return raw
}

/**
 * maxNameBytes 是压缩后的单段文件名上限。
 *
 * 取 200 而不是 255：上传时还要拼 `.ydpart`（7 字节），冲突改名时还会加
 * ` (12)`，留出余量才能保证中间态也不越界。
 */
const maxNameBytes = 200

/**
 * reservePart 在 dest 下抢一个独占的 `.ydpart` 并打开它。
 *
 * 为什么不能用「先 uniquePath 查空 → 再 O_CREATE」：这两步之间是竞态窗口，
 * 两台手机同时传 `IMG_0001.jpg` 时会算出同一个候选名，然后同时用 O_TRUNC
 * 打开同一个 .ydpart，两条流交错写入，最后落盘的是一个两半拼起来的坏图
 * ——而且两台手机都显示「已送达」。
 *
 * 还有一层容易漏的：uniquePath 只看「最终文件在不在」，而并发上传期间
 * 磁盘上只有 `X.ydpart`、还没有 `X`。所以这里的候选必须同时避开
 * 「最终名已存在」和「有人在写这个前缀」，否则会一直撞同一个名字。
 *
 * O_EXCL 是最终裁决：检查与创建在同一个系统调用里，输的一方换下一个候选。
 */
func reservePart(dest, name string) (string, string, *os.File, error) {
	ext := filepath.Ext(name)
	stem := strings.TrimSuffix(name, ext)

	candidate := func(i int) string {
		if i == 1 {
			return filepath.Join(dest, name)
		}
		return filepath.Join(dest, fmt.Sprintf("%s (%d)%s", stem, i, ext))
	}

	for i := 1; i <= 9999; i++ {
		final := candidate(i)
		if _, err := os.Lstat(final); err == nil {
			continue
		}
		part := final + ".ydpart"
		if _, err := os.Lstat(part); err == nil {
			continue
		}
		f, err := os.OpenFile(part, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
		if err == nil {
			return final, part, f, nil
		}
		if errors.Is(err, os.ErrExist) {
			continue
		}
		return "", "", nil, err
	}

	// 兜底：名字冲突到 9999 个候选都被占（病态但可能），用时间戳破局。
	final := filepath.Join(dest, fmt.Sprintf("%s-%d%s", stem, time.Now().UnixNano(), ext))
	part := final + ".ydpart"
	f, err := os.OpenFile(part, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return "", "", nil, err
	}
	return final, part, f, nil
}

// uniquePath 在 dest 下找一个不冲突的路径：a.txt → a (2).txt。
func uniquePath(dest, name string) string {
	full := filepath.Join(dest, name)
	if _, err := os.Lstat(full); err != nil {
		return full
	}
	ext := filepath.Ext(name)
	stem := strings.TrimSuffix(name, ext)
	for i := 2; i < 10000; i++ {
		candidate := filepath.Join(dest, fmt.Sprintf("%s (%d)%s", stem, i, ext))
		if _, err := os.Lstat(candidate); err != nil {
			return candidate
		}
	}
	return filepath.Join(dest, fmt.Sprintf("%s-%d%s", stem, time.Now().UnixNano(), ext))
}

// urlEncode 是 Content-Disposition 里 RFC 5987 的百分号编码（只留 ASCII 安全字符）。
func urlEncode(s string) string {
	var b strings.Builder
	for _, c := range []byte(s) {
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') ||
			c == '-' || c == '_' || c == '.' || c == '~' {
			b.WriteByte(c)
			continue
		}
		b.WriteString(fmt.Sprintf("%%%02X", c))
	}
	return b.String()
}
