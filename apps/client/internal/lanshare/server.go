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
	"archive/zip"
	"bytes"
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
	"strconv"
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
	// HeicToJpeg 把一张 HEIC/HEIF 解码成 JPEG 字节（手机浏览器基本不认
	// HEVC 编码的 HEIC，必须由桌面端出缩略）。实现在桌面层——走 Windows
	// 系统编解码器（WIC），不引第三方库、不破坏 CGO_ENABLED=0 的纯 Go 构建。
	// 没装 HEIF 编解码器或平台不支持时返回错误，手机端优雅退回图标。
	HeicToJpeg func(path string) ([]byte, error)
}

// SharedFile 是开放给手机下载的文件。
type SharedFile struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Size int64  `json:"size"`
	// Mod 是文件修改时间（Unix 秒）：手机端「刚拍的那张排第一」靠它排序。
	Mod int64 `json:"mod,omitempty"`
	// Img 标记常见位图：手机端出缩略预览（svg 有意排除，见 handleDownload）。
	Img bool `json:"img,omitempty"`
	// Heic 标记 HEIC/HEIF：手机端用 ?thumb=1 取桌面端转出的 JPEG 缩略，
	// 直接 ?preview=1 在 Android 浏览器上是破图（HEVC 无原生解码）。
	Heic bool `json:"heic,omitempty"`
	// Motion 标记「安卓动态照片」：JPEG 尾部内嵌了一段视频（Pixel 的
	// MicroVideo / Samsung 的 SEF 封装），手机端 ?motion=1 可取来播放。
	Motion bool `json:"motion,omitempty"`
	// Pair 是配对的动态视频条目 ID：iPhone 实况照片导出后是「图 + MOV」
	// 一对文件，按同名词干配对，手机端点 LIVE 徽标即可播放那半截。
	Pair string `json:"pair,omitempty"`
	path string
	// motionOff 是内嵌视频在文件里的起始偏移（Motion 时有效）。
	motionOff int64
}

// Server 是内嵌的局域网收发页面。
type Server struct {
	opts Options
	ln   net.Listener
	srv  *http.Server
	port int

	// issuedAt 是令牌的签发时刻，TokenTTL 到期后一切请求都被拒。
	issuedAt time.Time

	// done 关闭后停掉会话清扫协程（RotateShareToken 会反复建停服务，
	// 不收尾的话每轮都泄漏一个 ticker goroutine）。
	done chan struct{}

	mu sync.Mutex
	// shared 是开放给手机下载的文件列表。
	shared []SharedFile
	// uploads 是「正在上传」的计数，防止一台手机开 20 个并发把磁盘写满。
	uploads int
	// pushedText / pushedAt 是电脑推给手机的最新一段文字（电脑→手机方向）。
	// 手机端在下一轮 /api/info 轮询里取走显示，一键复制。
	pushedText string
	pushedAt   time.Time
	// sessions 是进行中的分块上传（断点续传），键是手机端生成的上传 ID。
	sessions map[string]*uploadSession
	// thumbs 是 HEIC→JPEG 的缩略缓存，键是「路径|mtime」，大小受 SetShared 清空约束。
	thumbs map[string][]byte
	// heicFn 是桌面层注入的 HEIC 解码钩子（来自 opts.HeicToJpeg）。
	heicFn func(path string) ([]byte, error)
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
	return &Server{
		opts: opts, issuedAt: time.Now(),
		sessions: map[string]*uploadSession{},
		thumbs:   map[string][]byte{},
		heicFn:   opts.HeicToJpeg,
	}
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
	mux.HandleFunc("/api/zip", s.handleZip)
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
	if s.done != nil {
		select {
		case <-s.done:
		default:
			close(s.done)
		}
	}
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
			Mod:  info.ModTime().Unix(),
			Img:  isRasterImage(p),
			Heic: isHeic(p),
			path: p,
		})
	}
	s.enrichShared(out)

	s.mu.Lock()
	s.shared = out
	// 开放列表变了，旧缩略一并作废（路径可能复用、mtime 可能回拨）。
	s.thumbs = map[string][]byte{}
	s.mu.Unlock()
	return out
}

/**
 * enrichShared 给刚扫出来的文件补上「动态」标记与配对关系。
 *
 *  - 安卓动态照片：JPEG 尾部内嵌视频，当场算出起始偏移缓存进条目，
 *    手机播放时用 SectionReader 直接流，不用每次重新扫；
 *  - iPhone 实况照片：图 + MOV 同词干一对，互指条目 ID。
 */
func (s *Server) enrichShared(files []SharedFile) {
	for i := range files {
		f := &files[i]
		switch {
		case f.Heic:
			// HEIC 的动态标记也认（iPhone 实况照片主图是 HEIC 的场合）
			if off := detectMotionStart(f.path, f.Size); off >= 0 {
				f.Motion, f.motionOff = true, off
			}
		case strings.EqualFold(filepath.Ext(f.Name), ".jpg") ||
			strings.EqualFold(filepath.Ext(f.Name), ".jpeg"):
			if off := detectMotionStart(f.path, f.Size); off >= 0 {
				f.Motion, f.motionOff = true, off
			}
		}
	}

	// 实况照片配对：同词干（大小写不敏感）且「恰好一图一视频」才算一对。
	// 两张图共用一个词干时配对是歧义的，宁可放弃也不配错人。
	// 词干先把「名 (2).ext」这种服务器自己造的冲突后缀归一化掉，
	// 否则 IMG_0002.jpg 与它自己改名出的 IMG_0002 (2).jpg 互相打架。
	type stemInfo struct{ img, vid int }
	stems := map[string]*stemInfo{}
	for i := range files {
		f := &files[i]
		if !isPhotoOrHeic(f.Name) && !isMotionVideoExt(f.Name) {
			continue
		}
		stem := strings.ToLower(strings.TrimSuffix(f.Name, filepath.Ext(f.Name)))
		if k := strings.LastIndex(stem, " ("); k > 0 && strings.HasSuffix(stem, ")") &&
			isDigits(stem[k+2:len(stem)-1]) {
			stem = stem[:k]
		}
		si, ok := stems[stem]
		if !ok {
			si = &stemInfo{img: -1, vid: -1}
			stems[stem] = si
		}
		if isMotionVideoExt(f.Name) {
			if si.vid >= 0 {
				si.vid = -2 // 歧义：同词干两个视频
			} else {
				si.vid = i
			}
		} else if isPhotoOrHeic(f.Name) {
			if si.img >= 0 {
				si.img = -2
			} else {
				si.img = i
			}
		}
	}
	for _, si := range stems {
		if si.img < 0 || si.vid < 0 {
			continue
		}
		files[si.img].Pair = files[si.vid].ID
	}
}

// isDigits 判断字符串是否全为十进制数字（空串不算）。
func isDigits(s string) bool {
	if s == "" {
		return false
	}
	for _, r := range s {
		if r < '0' || r > '9' {
			return false
		}
	}
	return true
}

// isPhotoOrHeic 判断是否「实况照片的主图」候选（位图或 HEIC，排除 svg）。
func isPhotoOrHeic(name string) bool {
	if isRasterImage(name) {
		return true
	}
	return isHeic(name)
}

// isMotionVideoExt 判断是否实况照片的视频半截（iPhone 导出是 MOV）。
func isMotionVideoExt(name string) bool {
	switch strings.ToLower(filepath.Ext(name)) {
	case ".mov", ".mp4":
		return true
	}
	return false
}

// isHeic 判断 HEIC/HEIF 容器。
func isHeic(p string) bool {
	switch strings.ToLower(filepath.Ext(p)) {
	case ".heic", ".heif":
		return true
	}
	return false
}

/**
 * detectMotionStart 找 JPEG/HEIC 尾部内嵌的动态视频起始偏移。
 *
 * 三层策略，从精确到通用：
 *  1. XMP 显式声明（只读头部 256KB，XMP APP1 一定在最前面）：
 *     a) MicroVideoOffset —— Google 老规范。厂商前缀五花八门
 *        （GCamera/Mi/一加/vivo 的自定义 ns…），按属性名子串匹配；
 *     b) GContainer ItemSemantic="MotionPhoto" 的 ItemLength ——
 *        Google 新规范（2020+），Pixel/三星/小米新机型都在用，
 *        视频长度声明为「从文件尾往回 N 字节」。
 *  2. 兜底：在文件尾部扫 MP4 的 ftyp box（4 字节大端长度 + 'ftyp' +
 *     品牌）。Samsung SEF 封装和各品牌变体的视频都是完整的 MP4，
 *     ftyp 紧贴数据起点，扫到最后一个合法命中就是视频起点。
 *
 * XMP 算出的偏移会先做 box 头校验再采用：三星部分机型把 SEF 尾巴
 * 接在视频后面，size-ItemLength 指到的是尾巴而不是视频起点，
 * 校验不过就自动落到层 2，宁可慢一点也不能播出一坨元数据。
 *
 * 返回 -1 表示不是动态照片。
 */
func detectMotionStart(path string, size int64) int64 {
	if size < 64 {
		return -1
	}
	f, err := os.Open(path)
	if err != nil {
		return -1
	}
	defer func() { _ = f.Close() }()

	// 层 1：XMP 显式声明。
	head := make([]byte, min64(256*1024, size))
	if _, err := io.ReadFull(f, head); err == nil {
		for _, n := range []int64{
			findMicroVideoOffset(head),      // 老规范：视频占尾部多少字节
			findContainerMotionLength(head), // 新规范：GContainer ItemLength
		} {
			if n > 0 && n < size && mp4BoxAt(f, size-n) {
				return size - n
			}
		}
	}

	// 层 2：尾部 ftyp 扫描（最多回看 8MB，动态视频通常 2~5MB）。
	tailLen := min64(8*1024*1024, size)
	tail := make([]byte, tailLen)
	if _, err := f.ReadAt(tail, size-tailLen); err != nil && err != io.EOF {
		return -1
	}
	if start := findFtypTail(tail, size-tailLen); start >= 0 {
		return start
	}
	return -1
}

// findMicroVideoOffset 从 XMP 字节里抠 MicroVideoOffset 的十进制值。
//
// 按属性名子串匹配而不是钉死 "GCamera:" 前缀：小米/OPPO/vivo/荣耀等
// 跟随 Google 规范但常换自家命名空间前缀（Mi:MicroVideoOffset、
// OPPO 自己的 ns…），引号也有单双两种。取第一个能解析的命中。
func findMicroVideoOffset(data []byte) int64 {
	return xmpAttrInt(data, "MicroVideoOffset")
}

// findContainerMotionLength 从 XMP 的 GContainer 目录里抠动态视频长度。
//
// 新规范在 <GContainer:Item ItemSemantic="MotionPhoto" ItemLength="N"/>
// 里声明视频长度；前缀同样可能被厂商改写，仍按子串匹配。
// ItemLength 可能写在 ItemSemantic 前后任意位置，取同一个元素
// （从上一个 '>' 到下一个 '>' 之间的窗口）里的值。
func findContainerMotionLength(data []byte) int64 {
	for _, semantic := range []string{"MotionPhoto", "MicroVideo"} {
		key := []byte(`ItemSemantic="` + semantic + `"`)
		i := bytes.Index(data, key)
		if i < 0 {
			// 容忍单引号写法
			key = []byte(`ItemSemantic='` + semantic + `'`)
			i = bytes.Index(data, key)
		}
		if i < 0 {
			continue
		}
		// 展开到整个元素：往前找最近 '>'，往后找最近 '>'。
		start := bytes.LastIndexByte(data[:i], '>')
		if start < 0 {
			start = 0
		}
		end := bytes.IndexByte(data[i:], '>')
		if end < 0 {
			end = len(data)
		} else {
			end += i
		}
		if n := xmpAttrInt(data[start:end], "ItemLength"); n > 0 {
			return n
		}
	}
	return -1
}

// xmpAttrInt 在 XMP 字节里找属性名的十进制值，兼容 ="N" / ='N' / =N。
// data 用整段头部也没关系：属性名子串 + 紧跟的等号基本不会有误命中。
func xmpAttrInt(data []byte, attr string) int64 {
	key := []byte(attr + "=")
	i := bytes.Index(data, key)
	if i < 0 {
		return -1
	}
	rest := data[i+len(key):]
	if len(rest) == 0 {
		return -1
	}
	var end int
	switch rest[0] {
	case '"', '\'':
		end = bytes.IndexByte(rest[1:], rest[0])
		if end <= 0 {
			return -1
		}
		end++ // 跳过开头引号，框住引号内内容
		rest = rest[1:end]
	default:
		// 无引号：吃到第一个非数字为止
		n := 0
		for n < len(rest) && rest[n] >= '0' && rest[n] <= '9' {
			n++
		}
		if n == 0 {
			return -1
		}
		rest = rest[:n]
	}
	v, err := strconv.ParseInt(string(rest), 10, 64)
	if err != nil || v <= 0 {
		return -1
	}
	return v
}

// mp4BoxAt 校验文件在 off 处是一个合理的 MP4 box 开头（4B 大端长度 +
// 已知类型）。动态视频拼接时几乎总是 ftyp 起步；styp 是分片 MP4 的
// 对应物（Samsung msdh 封装）。校验失败说明 XMP 声明的偏移不可信。
func mp4BoxAt(f *os.File, off int64) bool {
	if off < 0 {
		return false
	}
	buf := make([]byte, 12)
	if _, err := f.ReadAt(buf, off); err != nil {
		return false
	}
	switch string(buf[4:8]) {
	case "ftyp", "styp", "moov", "mdat", "free", "skip", "moof":
		return true
	}
	return false
}

// findFtypTail 在尾部字节里找最后一个合法 MP4 ftyp box，返回其在整文件中的偏移。
// 约定：i 指向 'ftyp' 四字节的起点，box 从 i-4 开始（i-4 起是大端长度），
// 品牌在 i+4 起。ftyp box 本体只有几十字节，用「长度合理 + 品牌认识」
// 双重校验过滤掉 mdat 里碰巧出现的 'ftyp' 字面量。
func findFtypTail(tail []byte, tailFileOff int64) int64 {
	brands := map[string]bool{
		"isom": true, "iso2": true, "iso4": true, "iso5": true, "iso6": true,
		"msvd": true, "msdh": true, "mmp4": true,
		"mp41": true, "mp42": true, "mp71": true,
		"hevc": true, "hev1": true, "avc1": true,
		"dash": true, "3gp4": true, "3gp5": true,
	}
	last := int64(-1)
	for i := 4; i+8 <= len(tail); i++ {
		if tail[i] != 'f' || tail[i+1] != 't' || tail[i+2] != 'y' || tail[i+3] != 'p' {
			continue
		}
		ln := int64(tail[i-4])<<24 | int64(tail[i-3])<<16 | int64(tail[i-2])<<8 | int64(tail[i-1])
		if ln < 8 || ln > 128 {
			continue
		}
		if !brands[string(tail[i+4:min64(int64(i+8), int64(len(tail)))])] {
			continue
		}
		last = tailFileOff + int64(i-4)
	}
	return last
}

func min64(a, b int64) int64 {
	if a < b {
		return a
	}
	return b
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
				"connect-src 'self'; img-src 'self' data:; media-src 'self'; "+
				"base-uri 'none'; form-action 'none'; frame-ancestors 'none'")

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
	mux.HandleFunc("/api/zip", s.handleZip)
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
	// 排序服务端做掉：图片在前（有缩略可看），同组按修改时间新→旧。
	// 手机上「刚拍的那张 / 刚截的图」永远该排第一，而不是埋在字母序第 40 位。
	sort.Slice(files, func(i, j int) bool {
		if files[i].Img != files[j].Img {
			return files[i].Img
		}
		if files[i].Mod != files[j].Mod {
			return files[i].Mod > files[j].Mod
		}
		return files[i].Name < files[j].Name
	})
	info := map[string]any{
		"name":     s.opts.DeviceName,
		"maxBytes": s.opts.MaxBytes,
		"files":    files,
	}
	// 电脑推给手机的文字：只给最近 24 小时内的，更老的不再躺进响应。
	s.mu.Lock()
	pushed, pushedAt := s.pushedText, s.pushedAt
	s.mu.Unlock()
	if pushed != "" && time.Since(pushedAt) < 24*time.Hour {
		info["pushed"] = map[string]any{"text": pushed, "at": pushedAt.Unix()}
	}
	writeJSON(w, info)
}

/**
 * handleUpload 收一个文件。
 *
 * 用裸 body + 查询参数而不是 multipart：multipart 会先解析边界、可能把
 * 整个部分读进内存再落盘，5 GB 的文件直接把内存吃光。裸 body 就是一条流，
 * 直接 io.Copy 到 .ydpart，收完才改名。
 *
 * 两条路径：
 *   - 带 id 走分块会话（断点续传），见 handleChunk；
 *   - 不带 id 走旧的单次 POST（现有页面缓存与测试的兼容路径）。
 */
func (s *Server) handleUpload(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()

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
		writeJSON(w, map[string]any{"bytes": n})
		return
	}

	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	name := sanitizeName(q.Get("name"))
	if name == "" {
		writeJSONStatus(w, http.StatusBadRequest, map[string]any{"error": "bad name"})
		return
	}
	if id := q.Get("id"); id != "" {
		s.handleChunk(w, r, id, name)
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

/**
 * uploadSession 是一次分块上传的会话。
 *
 * 手机 Wi-Fi 抖一下，单次 POST 传到 90% 的 2 GB 就前功尽弃——这是手机侧
 * 最大的痛点。协议刻意保持极简：
 *   - 手机端自生成 uploadId，逐块 POST /api/upload?id=..&off=..&total=..；
 *   - 服务端要求 off == 已收字节，否则 409 带回真实字节（客户端以它续传）；
 *   - 收满 total 自动落盘改名；闲置 1 小时的会话由清扫协程关闭除名。
 */
type uploadSession struct {
	id    string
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
func (s *Server) handleChunk(w http.ResponseWriter, r *http.Request, id, name string) {
	q := r.URL.Query()
	off, _ := strconv.ParseInt(q.Get("off"), 10, 64)
	total, _ := strconv.ParseInt(q.Get("total"), 10, 64)
	if total <= 0 || (s.opts.MaxBytes > 0 && total > s.opts.MaxBytes) {
		writeJSONStatus(w, http.StatusBadRequest, map[string]any{"error": "bad total"})
		return
	}

	s.mu.Lock()
	ss := s.sessions[id]
	if ss == nil {
		// 新会话：落地目录先备好，再抢最终名 + 打开半截文件。
		// reservePart 保证两台手机传同名文件时各写各的 .ydpart。
		if err := os.MkdirAll(s.opts.DestDir, 0o755); err != nil {
			s.mu.Unlock()
			writeJSONStatus(w, http.StatusInternalServerError, map[string]any{"error": "dest unusable"})
			return
		}
		final, part, f, err := reservePart(s.opts.DestDir, name)
		if err != nil {
			s.mu.Unlock()
			writeJSONStatus(w, http.StatusInternalServerError, map[string]any{"error": "cannot write"})
			return
		}
		ss = &uploadSession{id: id, final: final, part: part, total: total, f: f, last: time.Now()}
		s.sessions[id] = ss
	} else if ss.total != total {
		n := ss.bytes
		s.mu.Unlock()
		writeJSONStatus(w, http.StatusConflict, map[string]any{"error": "total changed", "bytes": n})
		return
	}
	if off != ss.bytes {
		// 块没接上（重发/乱序）：把真实的续传起点告诉客户端，别写岔。
		n := ss.bytes
		s.mu.Unlock()
		writeJSONStatus(w, http.StatusConflict, map[string]any{"error": "offset mismatch", "bytes": n})
		return
	}
	s.mu.Unlock()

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
			slog.Warn("手机分块写盘失败", "name", name, "err", copyErr)
			writeJSONStatus(w, http.StatusInternalServerError, map[string]any{"error": "write failed", "bytes": n})
			return
		}
		writeJSONStatus(w, http.StatusRequestEntityTooLarge, map[string]any{"error": "too large", "bytes": n})
		return
	}
	finish := ss.bytes >= ss.total
	if !finish {
		n := ss.bytes
		s.mu.Unlock()
		writeJSON(w, map[string]any{"ok": true, "bytes": n})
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
		writeJSONStatus(w, http.StatusInternalServerError, map[string]any{"error": "finish failed"})
		return
	}
	if s.opts.OnUpload != nil {
		s.opts.OnUpload(finalPath, bytes)
	}
	writeJSON(w, map[string]any{"ok": true, "name": filepath.Base(finalPath), "bytes": bytes, "done": true})
}

// PushText 把一段文字推送到手机页面（电脑→手机方向）。
// 手机端在下一轮 /api/info 轮询里拿到，顶部出现文字卡，一键复制。
func (s *Server) PushText(text string) {
	s.mu.Lock()
	s.pushedText = text
	s.pushedAt = time.Now()
	s.mu.Unlock()
}

/**
 * handleZip 把当前开放的所有文件打成一个 zip 流式吐给手机（「全部下载」）。
 *
 * 用 Store 不压缩：手机互传的多数是照片/视频这类已压缩数据，再压一遍
 * 白烧 CPU；流式写出也不需要先落盘临时文件。同名条目（不同目录下的
 * 同名文件同时开放）在包内做去重，zip 规范不允许重名。
 */
func (s *Server) handleZip(w http.ResponseWriter, r *http.Request) {
	files := s.Shared()
	if len(files) == 0 {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", "attachment; filename*=UTF-8''"+urlEncode("yankdrop-files.zip"))
	w.Header().Set("Cache-Control", "no-store")
	zw := zip.NewWriter(w)
	used := map[string]int{}
	for _, f := range files {
		fp, err := os.Open(f.path)
		if err != nil {
			continue
		}
		info, err := fp.Stat()
		if err != nil {
			_ = fp.Close()
			continue
		}
		hdr, err := zip.FileInfoHeader(info)
		if err != nil {
			_ = fp.Close()
			continue
		}
		// 包内重名去重：photo.jpg 与 photo (2).jpg。
		base := hdr.Name
		if n := used[base]; n > 0 {
			ext := filepath.Ext(base)
			hdr.Name = fmt.Sprintf("%s (%d)%s", strings.TrimSuffix(base, ext), n+1, ext)
		}
		used[base]++
		hdr.Method = zip.Store
		entry, err := zw.CreateHeader(hdr)
		if err == nil {
			_, _ = io.Copy(entry, fp)
		}
		_ = fp.Close()
	}
	_ = zw.Close()
}

// isRasterImage 判断是否可安全内联预览的位图。
// svg 有意排除：直接在浏览器打开 SVG 文档时脚本是活的，不给它预览通道。
func isRasterImage(p string) bool {
	switch strings.ToLower(filepath.Ext(p)) {
	case ".jpg", ".jpeg", ".png", ".apng", ".gif", ".webp", ".bmp", ".heic", ".heif", ".avif":
		return true
	}
	return false
}

// imageMime 是预览响应的 Content-Type（自带映射，不依赖系统 mime 数据库）。
func imageMime(ext string) string {
	switch ext {
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".png", ".apng":
		return "image/png"
	case ".gif":
		return "image/gif"
	case ".webp":
		return "image/webp"
	case ".bmp":
		return "image/bmp"
	case ".heic":
		return "image/heic"
	case ".avif":
		return "image/avif"
	}
	return ""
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
	q := r.URL.Query()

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

	// 动态照片的内嵌视频：从缓存的偏移直接 SectionReader 流出去。
	// ServeContent 照样支持 Range，手机上拖进度条、断线续传都正常。
	if q.Get("motion") == "1" && target.Motion && target.motionOff > 0 && target.motionOff < target.Size {
		f, err := os.Open(target.path)
		if err != nil {
			http.Error(w, "gone", http.StatusNotFound)
			return
		}
		defer func() { _ = f.Close() }()
		w.Header().Set("Content-Type", "video/mp4")
		w.Header().Set("Cache-Control", "no-store")
		http.ServeContent(w, r, "motion.mp4", time.Time{},
			io.NewSectionReader(f, target.motionOff, target.Size-target.motionOff))
		return
	}

	// HEIC 缩略：桌面层解码钩子（WIC）转 JPEG，命中缓存直接回。
	// 解不了（没装编解码器）就 404，手机端退回图标。
	if q.Get("thumb") == "1" && target.Heic {
		jpeg, ok := s.thumbJPEG(target)
		if !ok {
			http.Error(w, "no thumb", http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Type", "image/jpeg")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Length", strconv.Itoa(len(jpeg)))
		_, _ = w.Write(jpeg)
		return
	}

	if preview := q.Get("preview") == "1" && target.Img; preview {
		// 内联预览：只对位图开放（isRasterImage 已排除 svg），带 MIME 让
		// <img> 能直接渲染；普通下载仍是 attachment，行为不变。
		mt := imageMime(strings.ToLower(filepath.Ext(target.Name)))
		if mt == "" {
			mt = "application/octet-stream"
		}
		w.Header().Set("Content-Type", mt)
		w.Header().Set("Content-Disposition", "inline; filename*=UTF-8''"+urlEncode(target.Name))
	} else {
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Content-Disposition", "attachment; filename*=UTF-8''"+urlEncode(target.Name))
	}
	w.Header().Set("Cache-Control", "no-store")
	// ServeContent 负责 Range：手机上下载大文件、断线接着下、系统下载器
	// 分片拉取都依赖它。手写 io.Copy 的版本只会「从头再来」。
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
	http.ServeContent(w, r, target.Name, info.ModTime(), f)
}

/**
 * thumbJPEG 取 HEIC 的 JPEG 缩略：先查内存缓存（键=路径|mtime），
 * 未命中调桌面层注入的解码钩子（Windows WIC）。转换结果按字节缓存，
 * 同一张照片手机反复滚动列表不会反复启动 PowerShell。
 */
func (s *Server) thumbJPEG(target *SharedFile) ([]byte, bool) {
	if s.heicFn == nil {
		return nil, false
	}
	info, err := os.Stat(target.path)
	if err != nil {
		return nil, false
	}
	key := target.path + "|" + strconv.FormatInt(info.ModTime().UnixNano(), 10)
	s.mu.Lock()
	if cached, ok := s.thumbs[key]; ok {
		s.mu.Unlock()
		return cached, true
	}
	s.mu.Unlock()

	// 解码在锁外：PowerShell 起一次要一秒级，别把别的请求卡死。
	jpeg, err := s.heicFn(target.path)
	if err != nil || len(jpeg) == 0 {
		slog.Debug("HEIC 缩略转换失败", "path", target.path, "err", err)
		return nil, false
	}
	s.mu.Lock()
	// 缓存上限做个体面护栏：100 张 × 约 2MB ≈ 200MB 内存顶格。
	if len(s.thumbs) > 100 {
		s.thumbs = map[string][]byte{}
	}
	s.thumbs[key] = jpeg
	s.mu.Unlock()
	return jpeg, true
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
