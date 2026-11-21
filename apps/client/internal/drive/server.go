// Package drive 提供「网盘」：把一个专用文件夹共享出去的局域网页面。
//
// 与手机互传（internal/lanshare）的分工：互传是「临时的、明确的」——
// 开放哪几个文件、开多久都由当次操作决定；网盘是「常驻的、按目录的」——
// 指定一个文件夹，放进来的东西自动可被浏览和下载，像一块小的共享盘。
//
// 三条硬约束（与互传同源，见 internal/netguard）：
//  1. **只认同网**：公网转发过来的请求一律 403。
//  2. **令牌访问**：一次性兑换 + 有效期，链接泄露可以止血。
//  3. **默认只读**：上传必须由主人显式设置口令才存在；没有口令时，
//     上传端点对一切请求 403——「网盘」先是一个安全的展示窗，其次才是
//     可写的投放箱。口令不落 Cookie、只在对方页面的内存里，逐请求携带。
package drive

import (
	"archive/zip"
	"crypto/subtle"
	"embed"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/yankdrop/client/internal/diskfree"
	"github.com/yankdrop/client/internal/netguard"
)

//go:embed page.html
var pageFS embed.FS

// Options 是启动参数。
type Options struct {
	// Root 是共享根目录（必须已存在）。目录树里的内容都可通过页面浏览下载。
	Root string
	// Token 是一次性访问令牌（由调用方生成）。
	Token string
	// DeviceName 显示在页面顶部，让访问者确认「没扫错」。
	DeviceName string
	// UploadPass 是上传口令；**空表示关闭上传**（默认只读）。
	// 口令由主人在客户端里设置，逐请求携带、不落 Cookie。
	UploadPass string
	// MaxBytes 是单个上传文件的上限，0 表示不限。
	MaxBytes int64
	// TokenTTL 是令牌的有效期，0 表示默认 24 小时。
	TokenTTL time.Duration
	// OnUpload 在某个文件收完后回调（路径、字节数）——用于写历史与弹通知。
	OnUpload func(path string, bytes int64)
	// HeicToJpeg 将 HEIC/HEIF 转为浏览器可显示的 JPEG，仅用于预览。
	HeicToJpeg func(path string) ([]byte, error)
}

// Server 是内嵌的网盘页面。
type Server struct {
	opts Options
	ln   net.Listener
	srv  *http.Server
	port int

	// root 是清洗过的根目录绝对路径；rootReal 是解析符号链接后的形态，
	// 作为 filepath.Rel 判断「没逃出根」的基准。
	root     string
	rootReal string

	// guard 是统一请求守卫（internal/netguard），与互传页共用一份实现。
	guard *netguard.Guard

	// done 关闭后停掉会话清扫协程。
	done chan struct{}

	activityMu sync.Mutex
	activity   []activityEntry

	mu sync.Mutex
	// uploads 是「正在上传」的计数，防止一个浏览器开 20 个并发把磁盘写满。
	uploads int
	// sessions 是进行中的分块上传（断点续传），键是客户端生成的上传 ID。
	sessions map[string]*uploadSession
	// passFails / passBlockedUntil 是口令错误的节流闸：连错 5 次冷却 30 秒。
	// 令牌是 256 位熵猜不动，口令是人记的，必须给它配暴力破解的减速带。
	passFails        int
	passBlockedUntil time.Time

	// statsCache 缓存根目录的文件数/总大小，10 秒内不重算。
	// 树大时全量走一遍要秒级，页面 4 秒轮询一次 info，不能每次都算。
	statsMu       sync.Mutex
	statsFiles    int64
	statsBytes    int64
	statsAt       time.Time
	statsComputed bool
	thumbMu       sync.Mutex
	thumbs        map[string][]byte
}

// defaultTokenTTL 是令牌的默认有效期。
const defaultTokenTTL = 24 * time.Hour

// New 创建服务（不监听）。Root 必须已存在，由调用方（桌面层）把关。
func New(opts Options) *Server {
	if opts.TokenTTL <= 0 {
		opts.TokenTTL = defaultTokenTTL
	}
	root := opts.Root
	rootReal := root
	if real, err := filepath.EvalSymlinks(root); err == nil {
		rootReal = real
	}
	return &Server{
		opts:     opts,
		root:     root,
		rootReal: rootReal,
		guard:    netguard.New(netguard.Config{Token: opts.Token, TTL: opts.TokenTTL, CookieName: "yd_drive"}),
		sessions: map[string]*uploadSession{},
		thumbs:   map[string][]byte{},
	}
}

// Start 在 addr 上监听并开始服务，返回实际端口。
func (s *Server) Start(addr string) (int, error) {
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return 0, fmt.Errorf("网盘页面启动失败：%w", err)
	}
	s.ln = ln
	if tcp, ok := ln.Addr().(*net.TCPAddr); ok {
		s.port = tcp.Port
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/", s.handleIndex)
	mux.HandleFunc("/api/info", s.handleInfo)
	mux.HandleFunc("/api/activity", s.handleActivity)
	mux.HandleFunc("/api/list", s.handleList)
	mux.HandleFunc("/api/search", s.handleSearch)
	mux.HandleFunc("/api/upload", s.handleUpload)
	mux.HandleFunc("/api/zip", s.handleZip)
	mux.HandleFunc("/d/", s.handleDownload)

	s.srv = &http.Server{
		Handler:           s.guard.Wrap(mux),
		ReadHeaderTimeout: 10 * time.Second,
		// 上传大文件时不能有整体读写超时，否则 5 GB 传到一半被掐断。
		IdleTimeout: 2 * time.Minute,
	}
	go func() {
		_ = s.srv.Serve(ln)
	}()
	// 分块上传会话清扫：闲置超时的会话关句柄除名，防句柄泄漏。
	s.done = make(chan struct{})
	go func() {
		t := time.NewTicker(10 * time.Minute)
		defer t.Stop()
		for {
			select {
			case <-t.C:
				s.cleanStaleSessions()
			case <-s.done:
				return
			}
		}
	}()
	// 启动时清扫孤儿 .ydpart：上传写盘途中进程被杀的话，半截残件会一直
	// 占地方。与互传页不同，网盘的上传可以落在任意子目录，所以要递归扫
	// （有条目数上限，不为扫残件拖住启动）。
	go cleanOrphanParts(s.root)
	return s.port, nil
}

// partOrphanTTL 是孤儿 .ydpart 的保留期：超过它还没被上传续上，就认为
// 那次上传不会再来了。
const partOrphanTTL = 7 * 24 * time.Hour

// cleanOrphanParts 递归删除 Root 下超过保留期的 .ydpart / .ydmeta。
// 有条目上限：网盘目录是主人自己的数据，可以很大，清扫永远不值得拖住启动。
func cleanOrphanParts(root string) {
	if root == "" {
		return
	}
	cutoff := time.Now().Add(-partOrphanTTL)
	walked := 0
	_ = filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		walked++
		if walked > 20000 {
			return fs.SkipAll
		}
		if d.IsDir() {
			return nil
		}
		name := strings.ToLower(d.Name())
		if !strings.HasSuffix(name, ".ydpart") && !strings.HasSuffix(name, ".ydmeta") {
			return nil
		}
		info, err := d.Info()
		if err != nil || info.ModTime().After(cutoff) {
			return nil
		}
		_ = os.Remove(path)
		return nil
	})
}

// Port 返回实际监听端口。
func (s *Server) Port() int { return s.port }

// Stop 关闭服务。
func (s *Server) Stop() {
	if s == nil || s.srv == nil {
		return
	}
	_ = s.srv.Close()
	if s.done != nil {
		select {
		case <-s.done:
		default:
			close(s.done)
		}
	}
}

// Handler 暴露带守卫的处理器（只给测试用；生产走 Start）。
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/", s.handleIndex)
	mux.HandleFunc("/api/info", s.handleInfo)
	mux.HandleFunc("/api/activity", s.handleActivity)
	mux.HandleFunc("/api/list", s.handleList)
	mux.HandleFunc("/api/search", s.handleSearch)
	mux.HandleFunc("/api/upload", s.handleUpload)
	mux.HandleFunc("/api/zip", s.handleZip)
	mux.HandleFunc("/d/", s.handleDownload)
	return s.guard.Wrap(mux)
}

/* ───────────────────── 路径安全 ───────────────────── */

// errEscape 表示请求路径没有落在根目录内。
var errEscape = errors.New("path escapes root")

// isHiddenName 判断一个名字是否「隐藏」：点开头，或上传残件。
// 隐藏条目在列表、下载、zip、统计四处口径一致——看不见的东西也拿不到。
func isHiddenName(name string) bool {
	if strings.HasPrefix(name, ".") {
		return true
	}
	low := strings.ToLower(name)
	return strings.HasSuffix(low, ".ydpart") || strings.HasSuffix(low, ".ydmeta")
}

// relEscapes 判断清洗后的相对路径是否逃出根。
// "../" 与 "..\\" 两种分隔符形态都查：Windows 上 Clean 会折成 \，
// 但这条逻辑也要在别的平台正确。
func relEscapes(p string) bool {
	return p == ".." || strings.HasPrefix(p, "../") || strings.HasPrefix(p, "..\\")
}

/**
 * resolve 把客户端给的相对路径解析成根目录内的绝对路径。
 *
 * 四道闸，一道都不能少：
 *  1. 绝对路径 / 盘符直接拒（`C:\x`、`/etc/passwd`）；
 *  2. Clean 之后以 `..` 开头的拒——`a/../../b` 这种「先进去再爬出来」
 *     的写法在 Clean 后会现出原形；
 *  3. 解析符号链接后再做一次 Rel 包含检查——目录里的软链接/junction
 *     可能指向盘上任何地方，只查字面路径拦不住它；
 *  4. EvalSymlinks 顺带要求目标存在：这条解析只服务「已在盘上的内容」，
 *     上传的新文件走 resolveDir（只解析目标目录）。
 *
 * Windows 大小写不敏感：这是文件系统自己的语义，路径里大小写不同
 * 指向同一个文件，不算逃逸。
 */
func (s *Server) resolve(rel string) (string, error) {
	if strings.TrimSpace(rel) == "" {
		return s.rootReal, nil
	}
	// 反斜杠统一按分隔符看：URL 里手工敲的路径两种写法都会出现。
	rel = strings.ReplaceAll(rel, "\\", "/")
	if filepath.IsAbs(rel) || filepath.VolumeName(rel) != "" {
		return "", errEscape
	}
	cleaned := filepath.Clean(rel)
	if relEscapes(cleaned) {
		return "", errEscape
	}
	abs := filepath.Join(s.root, cleaned)
	real, err := filepath.EvalSymlinks(abs)
	if err != nil {
		return "", err
	}
	r2, err := filepath.Rel(s.rootReal, real)
	if err != nil || relEscapes(r2) {
		return "", errEscape
	}
	return real, nil
}

// resolveDir 解析一个必须是「已存在目录」的相对路径（上传的落点、zip 的对象）。
func (s *Server) resolveDir(rel string) (string, error) {
	dir, err := s.resolve(rel)
	if err != nil {
		return "", err
	}
	info, err := os.Stat(dir)
	if err != nil {
		return "", err
	}
	if !info.IsDir() {
		return "", errors.New("not a directory")
	}
	return dir, nil
}

// relOf 算一个已解析路径相对根目录的展示路径（分隔符统一成 /）。
// 空串表示根。解析失败的极端情形（目录树在请求间隙被重组）回退到基名。
func (s *Server) relOf(real string) string {
	rel, err := filepath.Rel(s.rootReal, real)
	if err != nil || rel == "." {
		return ""
	}
	return filepath.ToSlash(rel)
}

/* ───────────────────── 页面与元信息 ───────────────────── */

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

// driveStats 是根目录的概览（页面顶部的「多少个文件、多大」）。
type driveStats struct {
	Files int64 `json:"files"`
	Bytes int64 `json:"bytes"`
}

// stats 返回缓存的目录概览，10 秒重算一次。
func (s *Server) stats() driveStats {
	s.statsMu.Lock()
	cached := s.statsComputed && time.Since(s.statsAt) < 10*time.Second
	if cached {
		out := driveStats{Files: s.statsFiles, Bytes: s.statsBytes}
		s.statsMu.Unlock()
		return out
	}
	s.statsMu.Unlock()

	var files, bytes int64
	_ = filepath.WalkDir(s.root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if d.IsDir() {
			if path != s.root && (isHiddenName(d.Name()) || d.Type()&os.ModeSymlink != 0) {
				return fs.SkipDir
			}
			return nil
		}
		if !d.Type().IsRegular() || isHiddenName(d.Name()) {
			return nil
		}
		info, err := d.Info()
		if err != nil {
			return nil
		}
		files++
		bytes += info.Size()
		return nil
	})

	s.statsMu.Lock()
	s.statsFiles, s.statsBytes, s.statsAt, s.statsComputed = files, bytes, time.Now(), true
	s.statsMu.Unlock()
	return driveStats{Files: files, Bytes: bytes}
}

// invalidateStats 让目录概览失效（上传收完后立刻调，下次 info 重算）。
// 不主动重算：4 秒后的下一轮 info 会把新数字带出来。
func (s *Server) invalidateStats() {
	s.statsMu.Lock()
	s.statsComputed = false
	s.statsMu.Unlock()
}

type activityEntry struct {
	At   int64  `json:"at"`
	Kind string `json:"kind"`
	Path string `json:"path"`
}

const activityMaxEntries = 100

func (s *Server) recordActivity(kind, path string) {
	path = strings.Trim(filepath.ToSlash(path), "/")
	if len(path) > 512 {
		path = path[:512]
	}
	s.activityMu.Lock()
	now := time.Now().Unix()
	if n := len(s.activity); n > 0 {
		last := s.activity[n-1]
		if last.Kind == kind && last.Path == path && now-last.At < 20 {
			s.activityMu.Unlock()
			return
		}
	}
	s.activity = append(s.activity, activityEntry{At: now, Kind: kind, Path: path})
	if len(s.activity) > activityMaxEntries {
		s.activity = append([]activityEntry(nil), s.activity[len(s.activity)-activityMaxEntries:]...)
	}
	s.activityMu.Unlock()
}

func (s *Server) handleActivity(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	s.activityMu.Lock()
	entries := append([]activityEntry(nil), s.activity...)
	s.activityMu.Unlock()
	for i, j := 0, len(entries)-1; i < j; i, j = i+1, j-1 {
		entries[i], entries[j] = entries[j], entries[i]
	}
	netguard.WriteJSON(w, map[string]any{"entries": entries})
}

func (s *Server) handleInfo(w http.ResponseWriter, r *http.Request) {
	netguard.WriteJSON(w, map[string]any{
		"name":          s.opts.DeviceName,
		"maxBytes":      s.opts.MaxBytes,
		"uploadEnabled": s.opts.UploadPass != "",
		"stats":         s.stats(),
	})
}

/* ───────────────────── 浏览与下载 ───────────────────── */

// listEntry 是目录列表里的一条。
type listEntry struct {
	Name string `json:"name"`
	Size int64  `json:"size,omitempty"`
	Mod  int64  `json:"mod,omitempty"`
	// Img 标记常见位图：页面出内联预览（svg 有意排除，见 handleDownload）。
	Img bool `json:"img,omitempty"`
}

// handleList 列出一个子目录。目录在前、文件在后，各自按名字排序——
// 网盘是「找东西」的场景，字母序比互传页的「最新优先」更合适。
func (s *Server) handleList(w http.ResponseWriter, r *http.Request) {
	dir, err := s.resolveDir(r.URL.Query().Get("p"))
	if err != nil {
		if errors.Is(err, errEscape) {
			netguard.WriteJSONStatus(w, http.StatusBadRequest, map[string]any{"error": "bad path"})
			return
		}
		netguard.WriteJSONStatus(w, http.StatusNotFound, map[string]any{"error": "not found"})
		return
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		netguard.WriteJSONStatus(w, http.StatusNotFound, map[string]any{"error": "not found"})
		return
	}
	dirs, files := []listEntry{}, []listEntry{}
	for _, e := range entries {
		name := e.Name()
		// 隐藏条目与符号链接一律跳过：前者是「看不见也拿不到」的口径，
		// 后者的目标可能指向盘上任何地方——宁可少列，不可多列。
		if isHiddenName(name) || e.Type()&os.ModeSymlink != 0 {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue
		}
		if info.IsDir() {
			dirs = append(dirs, listEntry{Name: name, Mod: info.ModTime().Unix()})
		} else if info.Mode().IsRegular() {
			files = append(files, listEntry{
				Name: name, Size: info.Size(), Mod: info.ModTime().Unix(),
				Img: netguard.IsRasterImage(name) || (s.opts.HeicToJpeg != nil && isHEIC(name)),
			})
		}
	}
	sort.Slice(dirs, func(i, j int) bool { return dirs[i].Name < dirs[j].Name })
	sort.Slice(files, func(i, j int) bool { return files[i].Name < files[j].Name })
	rel := s.relOf(dir)
	s.recordActivity("browse", rel)
	netguard.WriteJSON(w, map[string]any{
		"p":     rel,
		"dirs":  dirs,
		"files": files,
	})
}

// handleDownload 按 /d/<相对路径> 下载单个文件。
// ServeContent 负责 Range：下载大文件、断线接着下、系统下载器分片拉取
// 都依赖它——这是与互传页 /d/ 同款的做法。
type searchEntry struct {
	Path string `json:"path"`
	Name string `json:"name"`
	Size int64  `json:"size,omitempty"`
	Mod  int64  `json:"mod,omitempty"`
	Dir  bool   `json:"dir,omitempty"`
}

const (
	searchMaxEntries = 10000
	searchMaxResults = 200
)

// handleSearch searches names under the requested directory without indexing file contents.
func (s *Server) handleSearch(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	query := strings.TrimSpace(r.URL.Query().Get("q"))
	if len([]rune(query)) < 2 {
		netguard.WriteJSONStatus(w, http.StatusBadRequest, map[string]any{"error": "query too short"})
		return
	}
	base, err := s.resolveDir(r.URL.Query().Get("p"))
	if err != nil {
		http.NotFound(w, r)
		return
	}
	query = strings.ToLower(query)
	s.recordActivity("search", s.relOf(base))
	results := make([]searchEntry, 0, 32)
	walked := 0
	truncated := false
	_ = filepath.WalkDir(base, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		if path == base {
			return nil
		}
		walked++
		if walked > searchMaxEntries {
			truncated = true
			return fs.SkipAll
		}
		if d.IsDir() && (isHiddenName(d.Name()) || d.Type()&os.ModeSymlink != 0) {
			return fs.SkipDir
		}
		if isHiddenName(d.Name()) || d.Type()&os.ModeSymlink != 0 || (!d.IsDir() && !d.Type().IsRegular()) {
			return nil
		}
		if !strings.Contains(strings.ToLower(d.Name()), query) {
			return nil
		}
		info, err := d.Info()
		if err != nil {
			return nil
		}
		if d.IsDir() || info.Mode().IsRegular() {
			rel, err := filepath.Rel(s.rootReal, path)
			if err != nil || relEscapes(rel) {
				return nil
			}
			results = append(results, searchEntry{
				Path: filepath.ToSlash(rel), Name: d.Name(), Size: info.Size(),
				Mod: info.ModTime().Unix(), Dir: d.IsDir(),
			})
			if len(results) >= searchMaxResults {
				truncated = true
				return fs.SkipAll
			}
		}
		return nil
	})
	sort.Slice(results, func(i, j int) bool { return strings.ToLower(results[i].Path) < strings.ToLower(results[j].Path) })
	netguard.WriteJSON(w, map[string]any{"results": results, "truncated": truncated})
}

func (s *Server) handleDownload(w http.ResponseWriter, r *http.Request) {
	target, err := s.resolve(strings.TrimPrefix(r.URL.Path, "/d/"))
	if err != nil {
		// 穿越与「不存在」一律 404：对外的失败不给「路径语法对不对」的信号。
		http.NotFound(w, r)
		return
	}
	info, err := os.Stat(target)
	if err != nil || !info.Mode().IsRegular() {
		http.NotFound(w, r)
		return
	}
	name := filepath.Base(target)
	if isHiddenName(name) {
		http.NotFound(w, r)
		return
	}
	if r.URL.Query().Get("preview") == "1" && isHEIC(name) {
		jpeg, ok := s.thumbJPEG(target, info)
		if !ok {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "image/jpeg")
		w.Header().Set("Content-Disposition", "inline; filename*=UTF-8''"+netguard.URLEncode(name))
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Length", strconv.Itoa(len(jpeg)))
		s.recordActivity("download", s.relOf(filepath.Dir(target))+"/"+name)
		_, _ = w.Write(jpeg)
		return
	}
	if r.URL.Query().Get("preview") == "1" && netguard.IsRasterImage(name) {
		// 内联预览：只对位图开放（netguard.IsRasterImage 已排除 svg），带 MIME 让
		// <img> 能直接渲染；普通下载仍是 attachment，行为不变。
		mt := netguard.ImageMime(strings.ToLower(filepath.Ext(name)))
		if mt == "" {
			mt = "application/octet-stream"
		}
		w.Header().Set("Content-Type", mt)
		w.Header().Set("Content-Disposition", "inline; filename*=UTF-8''"+netguard.URLEncode(name))
	} else {
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Content-Disposition", "attachment; filename*=UTF-8''"+netguard.URLEncode(name))
	}
	w.Header().Set("Cache-Control", "no-store")
	f, err := os.Open(target)
	if err != nil {
		http.Error(w, "gone", http.StatusNotFound)
		return
	}
	defer func() { _ = f.Close() }()
	s.recordActivity("download", s.relOf(filepath.Dir(target))+"/"+name)
	http.ServeContent(w, r, name, info.ModTime(), f)
}

func isHEIC(name string) bool {
	switch strings.ToLower(filepath.Ext(name)) {
	case ".heic", ".heif":
		return true
	default:
		return false
	}
}

func (s *Server) thumbJPEG(path string, info os.FileInfo) ([]byte, bool) {
	if s.opts.HeicToJpeg == nil {
		return nil, false
	}
	key := path + "|" + strconv.FormatInt(info.ModTime().UnixNano(), 10)
	s.thumbMu.Lock()
	if b, ok := s.thumbs[key]; ok {
		out := append([]byte(nil), b...)
		s.thumbMu.Unlock()
		return out, true
	}
	s.thumbMu.Unlock()

	b, err := s.opts.HeicToJpeg(path)
	if err != nil || len(b) == 0 {
		return nil, false
	}
	out := append([]byte(nil), b...)
	s.thumbMu.Lock()
	if len(s.thumbs) >= 128 {
		for k := range s.thumbs {
			delete(s.thumbs, k)
			break
		}
	}
	s.thumbs[key] = out
	s.thumbMu.Unlock()
	return append([]byte(nil), out...), true
}

/**
 * handleZip 把一个子目录（缺省 = 整个网盘）打成一个 zip 流式吐出去。
 *
 * 用 Store 不压缩：盘里多数是照片/视频这类已压缩数据，再压一遍白烧 CPU；
 * 流式写出也不需要先落盘临时文件。目录条目会写进包里（保住空目录的
 * 形状）；隐藏条目与符号链接按全局口径跳过——「看不见的东西拿不到」
 * 在打包路径上同样成立。
 */
func (s *Server) handleZip(w http.ResponseWriter, r *http.Request) {
	dir, err := s.resolveDir(r.URL.Query().Get("p"))
	if err != nil {
		http.NotFound(w, r)
		return
	}
	s.recordActivity("zip", s.relOf(dir))
	// 包名：根目录用设备名，子目录用目录名。
	base := filepath.Base(dir)
	zipName := "yankdrop-drive.zip"
	if s.relOf(dir) != "" && base != "" {
		zipName = base + ".zip"
	}
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", "attachment; filename*=UTF-8''"+netguard.URLEncode(zipName))
	w.Header().Set("Cache-Control", "no-store")

	zw := zip.NewWriter(w)
	_ = filepath.WalkDir(dir, func(path string, d fs.DirEntry, werr error) error {
		if werr != nil {
			return nil // 单个条目读不了不打断整包：网盘是主人的数据，能带走的先带走
		}
		// 包内路径相对**被压缩的目录**：下载「子目录」拿到的 zip 里是
		// a.txt 而不是 子目录/a.txt——与系统资源管理器「压缩此文件夹」
		// 的习惯一致，解开就是目录本来的样子。
		rel, rerr := filepath.Rel(dir, path)
		if rerr != nil || rel == "." {
			return nil // 被压缩目录自身不作为条目
		}
		zipPath := filepath.ToSlash(rel)
		if d.IsDir() {
			// 隐藏目录整枝跳过；符号链接目录跟着走进去可能出根，整枝跳过。
			if isHiddenName(d.Name()) || d.Type()&os.ModeSymlink != 0 {
				return fs.SkipDir
			}
			// 目录条目以 / 结尾：zip 规范里这是「目录」的约定，空目录才需要它。
			hdr := &zip.FileHeader{Name: zipPath + "/", Method: zip.Store}
			if info, ierr := d.Info(); ierr == nil {
				hdr.Modified = info.ModTime()
			}
			_, _ = zw.CreateHeader(hdr)
			return nil
		}
		if !d.Type().IsRegular() || isHiddenName(d.Name()) {
			return nil
		}
		f, err := os.Open(path)
		if err != nil {
			return nil
		}
		defer func() { _ = f.Close() }()
		info, err := f.Stat()
		if err != nil {
			return nil
		}
		hdr, err := zip.FileInfoHeader(info)
		if err != nil {
			return nil
		}
		hdr.Name = zipPath
		hdr.Method = zip.Store
		entry, err := zw.CreateHeader(hdr)
		if err == nil {
			_, _ = io.Copy(entry, f)
		}
		return nil
	})
	_ = zw.Close()
}

/* ───────────────────── 上传（口令闸内） ───────────────────── */

/**
 * handleUpload 收一个文件到网盘。
 *
 * 用裸 body + 查询参数而不是 multipart：multipart 会先解析边界、可能把
 * 整个部分读进内存再落盘，5 GB 的文件直接把内存吃光。裸 body 就是一条流，
 * 直接 io.Copy 到 .ydpart，收完才改名。
 *
 * 与互传页的两处差别：
 *   - 每个请求都要过口令闸（X-Drive-Pass 头，常量时间比较）；
 *   - 落点由 `p` 参数指定当前浏览的目录，不再是固定 DestDir。
 *
 * 两条路径：带 id 走分块会话（断点续传），不带 id 走单次 POST。
 */
func (s *Server) handleUpload(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	if !s.uploadAllowed(w, r) {
		return
	}

	// 断点续传探针：客户端断线重连后先问「你已经收到哪了」，再从那里接着传。
	// 会话没了（闲置过期/服务轮换）就回 0：从头上，语义仍然安全。
	if q.Get("probe") == "1" {
		if r.Method != http.MethodGet {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		s.mu.Lock()
		var n int64
		if ss := s.sessions[q.Get("id")]; ss != nil {
			n = ss.bytes
		}
		s.mu.Unlock()
		netguard.WriteJSON(w, map[string]any{"bytes": n})
		return
	}

	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	name := netguard.SanitizeName(q.Get("name"))
	if name == "" {
		netguard.WriteJSONStatus(w, http.StatusBadRequest, map[string]any{"error": "bad name"})
		return
	}
	// 落点：当前浏览的目录。目录必须已存在（页面上只会给出真实存在的目录，
	// 这里再拦一遍是防手工构造的请求）。
	dir, err := s.resolveDir(q.Get("p"))
	if err != nil {
		if errors.Is(err, errEscape) {
			netguard.WriteJSONStatus(w, http.StatusBadRequest, map[string]any{"error": "bad path"})
			return
		}
		netguard.WriteJSONStatus(w, http.StatusNotFound, map[string]any{"error": "dest not found"})
		return
	}
	if id := q.Get("id"); id != "" {
		s.handleChunk(w, r, id, name, dir)
		return
	}
	s.uploadSingle(w, r, name, dir)
}

/**
 * uploadAllowed 是上传的口令闸。
 *
 * 默认只读的落点在这里：没有设置口令时，上传这个功能对页面**不存在**——
 * 不是「提示要口令」，而是 403。页面靠 /api/info 的 uploadEnabled 决定
 * 要不要渲染上传卡，这里再拦一遍是防手工构造的请求。
 *
 * 口令错误有节流：连错 5 次冷却 30 秒。令牌是 256 位熵猜不动，口令是
 * 人记的，得给它配一条暴力破解的减速带。冷却期内**连对的口令也拒**——
 * 被打的时候不区分真假请求，是减速带的本意。
 */
func (s *Server) uploadAllowed(w http.ResponseWriter, r *http.Request) bool {
	if s.opts.UploadPass == "" {
		netguard.WriteJSONStatus(w, http.StatusForbidden, map[string]any{"error": "upload disabled"})
		return false
	}
	s.mu.Lock()
	blocked := time.Now().Before(s.passBlockedUntil)
	s.mu.Unlock()
	if blocked {
		netguard.WriteJSONStatus(w, http.StatusTooManyRequests, map[string]any{"error": "try later"})
		return false
	}
	// 常量时间比较：口令会被逐字节试出来，别给时序侧信道留口子。
	// 长度不等时 ConstantTimeCompare 立即假——「试哪个长度」本身不是
	// 秘密（口令上限 128 可枚举），侧信道关心的是逐字节的对错节奏。
	if subtle.ConstantTimeCompare([]byte(r.Header.Get("X-Drive-Pass")), []byte(s.opts.UploadPass)) == 1 {
		s.mu.Lock()
		s.passFails = 0
		s.mu.Unlock()
		return true
	}
	s.mu.Lock()
	s.passFails++
	if s.passFails >= 5 {
		s.passBlockedUntil = time.Now().Add(30 * time.Second)
		s.passFails = 0
	}
	s.mu.Unlock()
	netguard.WriteJSONStatus(w, http.StatusForbidden, map[string]any{"error": "bad pass"})
	return false
}

// freeSpaceMargin 是「传完这个文件之后盘上还要留出的余量」。
// 盘满会导致别人正在看的目录读取也失败（某些系统），留足缓冲。
const freeSpaceMargin = 64 * 1024 * 1024

// ensureDiskSpace 在开传之前确认目标盘的剩余空间够。
// diskfree 查不到（0）时按「不知道」处理放行——它的包注释约定 0 是
// 「查不到」而不是「没空间」。
func ensureDiskSpace(dir string, need int64) bool {
	free := diskfree.Free(dir)
	if free <= 0 {
		return true
	}
	return free-need > freeSpaceMargin
}

/**
 * uploadSingle 是单次 POST 上传（页面缓存与简单客户端的兼容路径）。
 */
func (s *Server) uploadSingle(w http.ResponseWriter, r *http.Request, name, dir string) {
	s.mu.Lock()
	if s.uploads >= 2 {
		s.mu.Unlock()
		netguard.WriteJSONStatus(w, http.StatusTooManyRequests, map[string]any{"error": "busy"})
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
		netguard.WriteJSONStatus(w, http.StatusRequestEntityTooLarge, map[string]any{"error": "too large"})
		return
	}
	if !ensureDiskSpace(dir, r.ContentLength) {
		netguard.WriteJSONStatus(w, http.StatusInsufficientStorage, map[string]any{"error": "no space"})
		return
	}

	// 抢一个独占的 .ydpart：两个设备同时传同名文件时，谁先创建谁赢，
	// 输的一方换下一个候选名，绝不会出现两条流写同一个文件。
	final, part, f, err := netguard.ReservePart(dir, name)
	if err != nil {
		netguard.WriteJSONStatus(w, http.StatusInternalServerError, map[string]any{"error": "cannot write"})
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
		// 清理残件后区分「超限」（413）与「写盘失败」（500）。旧版把
		// io.Copy 的 OS 错误原文回给客户端——那里面可能有路径、权限、
		// 磁盘拓扑信息，给浏览器另一端的人看属于信息泄漏。
		_ = os.Remove(part)
		if s.opts.MaxBytes > 0 && written > s.opts.MaxBytes {
			netguard.WriteJSONStatus(w, http.StatusRequestEntityTooLarge, map[string]any{"error": "too large"})
			return
		}
		slog.Warn("网盘上传写盘失败", "name", name, "err", copyErr)
		netguard.WriteJSONStatus(w, http.StatusInternalServerError, map[string]any{"error": "upload failed"})
		return
	}
	if err := os.Rename(part, final); err != nil {
		_ = os.Remove(part)
		netguard.WriteJSONStatus(w, http.StatusInternalServerError, map[string]any{"error": "rename failed"})
		return
	}

	s.invalidateStats()
	if s.opts.OnUpload != nil {
		s.opts.OnUpload(final, written)
	}
	netguard.WriteJSON(w, map[string]any{"ok": true, "name": filepath.Base(final), "bytes": written})
}

/**
 * uploadSession 是一次分块上传的会话。
 *
 * 手机 Wi-Fi 抖一下，单次 POST 传到 90% 的 2 GB 就前功尽弃——这是手机侧
 * 最大的痛点。协议刻意保持极简：
 *   - 客户端自生成 uploadId，逐块 POST /api/upload?p=..&id=..&off=..&total=..；
 *   - 服务端要求 off == 已收字节，否则 409 带回真实字节（客户端以它续传）；
 *   - 收满 total 自动落盘改名；闲置 1 小时的会话由清扫协程关闭除名。
 *
 * 与互传页唯一的不同是多了 dir（落点目录），在创建会话时就钉死——
 * 断线续传时浏览目录变了也不影响半截文件的去向。
 */
type uploadSession struct {
	id    string
	dir   string
	final string
	part  string
	total int64
	bytes int64
	f     *os.File
	last  time.Time
}

// sessionIdleTTL 是分块会话的闲置保留期。半截 .ydpart 留在磁盘上，
// 由 cleanOrphanParts 按更长的 TTL 兜底清理，两道闸不冲突。
const sessionIdleTTL = time.Hour

// cleanStaleSessions 关闭闲置超时的分块上传会话。
func (s *Server) cleanStaleSessions() {
	cutoff := time.Now().Add(-sessionIdleTTL)
	s.mu.Lock()
	defer s.mu.Unlock()
	for id, ss := range s.sessions {
		if ss.last.Before(cutoff) {
			_ = ss.f.Close()
			delete(s.sessions, id)
		}
	}
}

/**
 * handleChunk 处理分块上传的一个块。
 *
 * 块大小建议 4~8 MB：Wi-Fi 上几秒一块，断了只重传这一块。并发闸沿用
 * uploads 计数（与单次路径同一条闸）；写盘在锁外做，元数据在锁内改，
 * 同一会话乱序到达的块会被 off != bytes 的 409 挡回去。
 */
func (s *Server) handleChunk(w http.ResponseWriter, r *http.Request, id, name, dir string) {
	q := r.URL.Query()
	off, _ := strconv.ParseInt(q.Get("off"), 10, 64)
	total, _ := strconv.ParseInt(q.Get("total"), 10, 64)
	if total <= 0 || (s.opts.MaxBytes > 0 && total > s.opts.MaxBytes) {
		netguard.WriteJSONStatus(w, http.StatusBadRequest, map[string]any{"error": "bad total"})
		return
	}

	s.mu.Lock()
	ss := s.sessions[id]
	if ss == nil {
		// 新会话：落点空间先确认，再抢最终名 + 打开半截文件。
		// ReservePart 保证两个设备传同名文件时各写各的 .ydpart。
		if !ensureDiskSpace(dir, total) {
			s.mu.Unlock()
			netguard.WriteJSONStatus(w, http.StatusInsufficientStorage, map[string]any{"error": "no space"})
			return
		}
		final, part, f, err := netguard.ReservePart(dir, name)
		if err != nil {
			s.mu.Unlock()
			netguard.WriteJSONStatus(w, http.StatusInternalServerError, map[string]any{"error": "cannot write"})
			return
		}
		ss = &uploadSession{id: id, dir: dir, final: final, part: part, total: total, f: f, last: time.Now()}
		s.sessions[id] = ss
	} else if ss.total != total {
		n := ss.bytes
		s.mu.Unlock()
		netguard.WriteJSONStatus(w, http.StatusConflict, map[string]any{"error": "total changed", "bytes": n})
		return
	}
	if off != ss.bytes {
		// 块没接上（重发/乱序）：把真实的续传起点告诉客户端，别写岔。
		n := ss.bytes
		s.mu.Unlock()
		netguard.WriteJSONStatus(w, http.StatusConflict, map[string]any{"error": "offset mismatch", "bytes": n})
		return
	}
	s.mu.Unlock()

	s.mu.Lock()
	if s.uploads >= 2 {
		s.mu.Unlock()
		netguard.WriteJSONStatus(w, http.StatusTooManyRequests, map[string]any{"error": "busy"})
		return
	}
	s.uploads++
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		s.uploads--
		s.mu.Unlock()
	}()

	written, copyErr := io.Copy(ss.f, r.Body)

	// 元数据更新与收尾要抢回锁：bytes 是探针与续传的裁判依据。
	s.mu.Lock()
	ss.bytes += written
	ss.last = time.Now()
	if copyErr != nil || ss.bytes > ss.total {
		// 这块坏了/超了：保留会话与半截文件——断点续传的宿命就是
		// 「失败不算终局」，客户端会带着探针回来接着写。
		n := ss.bytes
		s.mu.Unlock()
		if copyErr != nil {
			slog.Warn("网盘分块写盘失败", "name", name, "err", copyErr)
			netguard.WriteJSONStatus(w, http.StatusInternalServerError, map[string]any{"error": "write failed", "bytes": n})
			return
		}
		netguard.WriteJSONStatus(w, http.StatusRequestEntityTooLarge, map[string]any{"error": "too large", "bytes": n})
		return
	}
	finish := ss.bytes >= ss.total
	if !finish {
		n := ss.bytes
		s.mu.Unlock()
		netguard.WriteJSON(w, map[string]any{"ok": true, "bytes": n})
		return
	}
	// 收满 total：落盘改名，会话除名。
	if syncErr := ss.f.Sync(); syncErr != nil {
		copyErr = syncErr
	}
	_ = ss.f.Close()
	finalPath, bytes := ss.final, ss.bytes
	if copyErr == nil {
		copyErr = os.Rename(ss.part, finalPath)
	}
	delete(s.sessions, id)
	s.mu.Unlock()

	if copyErr != nil {
		_ = os.Remove(ss.part)
		netguard.WriteJSONStatus(w, http.StatusInternalServerError, map[string]any{"error": "finish failed"})
		return
	}
	s.invalidateStats()
	if s.opts.OnUpload != nil {
		s.opts.OnUpload(finalPath, bytes)
	}
	netguard.WriteJSON(w, map[string]any{"ok": true, "name": filepath.Base(finalPath), "bytes": bytes, "done": true})
}
