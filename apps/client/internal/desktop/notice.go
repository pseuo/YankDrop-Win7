package desktop

// 客户端公告：后台 → 桌面客户端的单向通道。
//
// ## 两个通道，两种时效
//
//   - 拉取：启动一次，之后每 pollSeconds（默认 30 分钟）一次，带 ETag。
//     内容没变就是 304，代价接近一次空响应。
//   - SSE：只承载「有紧急公告更新了」这个信号。收到信号后仍然走拉取，
//     于是解析/过滤规则只有一套——SSE 载荷里没有正文。
//
// ## 与「服务端零可见」的关系
//
// 与更新检查同一套前提：ServerURL 为空（纯局域网）时这两条循环都不会发请求；
// 请求里不带设备名、账号、对端、文件名。服务端最多知道「有个匿名客户端
// 来问过公告」。区别只是其中一条连接会保持得久一些。
//
// ## 为什么正文必须当纯文本渲染
//
// 页面运行在 WebView2 里，能用 window.go.* 调发文件、读剪贴板、截图。
// 公告正文是唯一由后台远程写进页面的内容，一旦允许 HTML 就是一条
// 远程执行本机能力的路。服务端写入时已剥标签，前端再用 textContent 渲染。

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/wailsapp/wails/v3/pkg/services/notifications"
	"github.com/yankdrop/client/internal/config"
	"github.com/yankdrop/client/internal/crash"
)

// ClientNoticeDTO 是下发给前端的一条公告。
// 字段与 packages/shared 的 ClientNotice 对齐；null 用空串表达，
// 前端只需要判 `if (!n.actionUrl)`，不用再区分 null 与 undefined。
type ClientNoticeDTO struct {
	ID          string `json:"id"`
	Level       string `json:"level"`
	Display     string `json:"display"`
	Title       string `json:"title"`
	Body        string `json:"body"`
	ActionLabel string `json:"actionLabel"`
	ActionURL   string `json:"actionUrl"`
	PublishedAt string `json:"publishedAt"`
	ExpiresAt   string `json:"expiresAt"`
	UpdatedAt   string `json:"updatedAt"`
}

// ClientNoticeFeedDTO 是一次拉取的完整结果。
//
// Reason 只在「没拿到新鲜数据」时非空：not-configured（纯局域网）、
// offline（网络或服务端问题）、insecure（公网明文 http）。
// 前端据此决定「显示缓存」还是「什么都不显示」，不需要自己猜。
type ClientNoticeFeedDTO struct {
	Notices     []ClientNoticeDTO `json:"notices"`
	IssuedAt    string            `json:"issuedAt"`
	PollSeconds int               `json:"pollSeconds"`
	Reason      string            `json:"reason,omitempty"`
}

// noticePollFallback 服务端没下发 pollSeconds 时的兜底间隔
const noticePollFallback = 30 * time.Minute

// noticeRetryDelays SSE 断线重连的退避序列（最后一档重复使用）
var noticeRetryDelays = []time.Duration{5 * time.Second, 15 * time.Second, 45 * time.Second, 120 * time.Second}

// GetClientNotices 主动拉一次公告。前端启动时调用它拿缓存之外的即时值。
//
// 永不返回错误：公告拉不到不该在界面上变成一次报错弹窗，
// 而是「这次没有新公告」——Reason 字段已经把原因说清楚了。
func (s *Service) GetClientNotices() ClientNoticeFeedDTO {
	s.refreshNotices(true)
	return s.cachedNotices()
}

// OpenNoticeLink 用系统浏览器打开公告里的按钮地址。
//
// 为什么不让前端 window.open：WebView2 里它常被拦或开在应用内，
// 用户看到的是「点了没反应」。走 Browser.OpenURL 才是可靠的系统行为。
func (s *Service) OpenNoticeLink(raw string) error {
	target := strings.TrimSpace(raw)
	if target == "" {
		return errors.New("链接为空")
	}
	u, err := url.Parse(target)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return errors.New("只支持 http / https 链接")
	}
	if s.app == nil {
		return errors.New("应用尚未就绪")
	}
	if err := s.app.Browser.OpenURL(u.String()); err != nil {
		return err
	}
	return nil
}

func (s *Service) cachedNotices() ClientNoticeFeedDTO {
	s.noticeMu.Lock()
	defer s.noticeMu.Unlock()
	out := s.noticeFeed
	// 复制切片，避免调用方改动缓存
	out.Notices = append([]ClientNoticeDTO(nil), s.noticeFeed.Notices...)
	if out.Notices == nil {
		out.Notices = []ClientNoticeDTO{}
	}
	if out.PollSeconds <= 0 {
		out.PollSeconds = int(noticePollFallback / time.Second)
	}
	return out
}

// refreshNotices 拉一次公告；内容有变化时推事件。
//
// emitOnChange 为 false 时只更新缓存（前端主动调用 GetClientNotices 的场景，
// 它会直接拿到返回值，再推一次事件等于同一份数据渲染两遍）。
func (s *Service) refreshNotices(emitOnChange bool) {
	feed, etag, changed, reason := s.fetchNotices()
	if reason != "" && !changed {
		// 没网时保留缓存，只把原因记在缓存副本上——下次前端来问仍能显示旧公告
		s.noticeMu.Lock()
		s.noticeFeed.Reason = reason
		s.noticeMu.Unlock()
		return
	}
	s.noticeMu.Lock()
	s.noticeFeed = feed
	s.noticeFeed.Reason = reason
	if etag != "" {
		s.noticeETag = etag
	}
	s.noticeMu.Unlock()

	if changed {
		/**
		 * 系统通知与 UI 事件在此解耦：即使这次是前端主动调用
		 * （emitOnChange=false，它自己会拿到返回值），新公告也该弹一条系统通知。
		 * 窗口最小化/收托盘时，这才是用户唯一能感知到的提醒。
		 */
		s.considerNoticeNotifications(feed.Notices)
		if emitOnChange {
			s.emit(EventNotice, s.cachedNotices())
		}
	}
}

// fetchNotices 执行一次带条件请求。changed 表示「内容与上次不同」。
func (s *Service) fetchNotices() (feed ClientNoticeFeedDTO, etag string, changed bool, reason string) {
	s.mu.Lock()
	server := strings.TrimSpace(s.settings.ServerURL)
	s.mu.Unlock()

	feed = s.cachedNotices()
	if server == "" {
		return feed, "", false, "not-configured"
	}
	if strings.HasPrefix(server, "http://") && !plainHTTPAllowed(server) {
		return feed, "", false, insecureReason
	}

	endpoint := strings.TrimRight(server, "/") + "/api/client/notices?ver=" + url.QueryEscape(CurrentVersion)
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return feed, "", false, "offline"
	}
	req.Header.Set("Accept", "application/json")
	// 只带 ETag，不带任何设备标识
	s.noticeMu.Lock()
	prevETag := s.noticeETag
	s.noticeMu.Unlock()
	if prevETag != "" {
		req.Header.Set("If-None-Match", prevETag)
	}

	res, err := (&http.Client{Timeout: 4 * time.Second}).Do(req)
	if err != nil {
		return feed, "", false, "offline"
	}
	defer res.Body.Close()

	if res.StatusCode == http.StatusNotModified {
		// 304 = 缓存仍有效。把这次问到的时刻更新一下，前端「刚刚同步」才有意义
		s.noticeMu.Lock()
		s.noticeFeed.IssuedAt = time.Now().Format(time.RFC3339)
		s.noticeMu.Unlock()
		return s.cachedNotices(), "", false, ""
	}
	if res.StatusCode != http.StatusOK {
		return feed, "", false, "offline"
	}

	var payload struct {
		Notices     []ClientNoticeDTO `json:"notices"`
		IssuedAt    string            `json:"issuedAt"`
		PollSeconds int               `json:"pollSeconds"`
	}
	if err := json.NewDecoder(res.Body).Decode(&payload); err != nil {
		return feed, "", false, "offline"
	}

	next := ClientNoticeFeedDTO{
		Notices:     payload.Notices,
		IssuedAt:    payload.IssuedAt,
		PollSeconds: payload.PollSeconds,
	}
	if next.Notices == nil {
		next.Notices = []ClientNoticeDTO{}
	}
	if next.PollSeconds <= 0 {
		next.PollSeconds = int(noticePollFallback / time.Second)
	}
	if next.IssuedAt == "" {
		next.IssuedAt = time.Now().Format(time.RFC3339)
	}
	return next, res.Header.Get("ETag"), true, ""
}

// startNoticeLoops 起两条后台循环：定时拉取 + 紧急信号长连接。
//
// 两条都先看 ServerURL：纯局域网模式下什么都不发，由循环内部每 30 秒
// 复查一次设置——用户中途填了服务地址也能自动接上，不需要重启。
func (s *Service) startNoticeLoops() {
	s.noticeOnce.Do(func() {
		go crash.Guard("notice-pull", s.noticePullLoop)
		go crash.Guard("notice-stream", s.noticeStreamLoop)
	})
}

func (s *Service) noticePullLoop() {
	// 首次拉取晚于首屏：公告条不该抢在设备列表之前闪一下
	time.Sleep(1500 * time.Millisecond)
	for {
		s.refreshNotices(true)
		s.mu.Lock()
		server := strings.TrimSpace(s.settings.ServerURL)
		s.mu.Unlock()
		if server == "" {
			// 纯局域网：不发请求。30 秒后复查一次，等用户可能填上服务地址
			time.Sleep(30 * time.Second)
			continue
		}
		feed := s.cachedNotices()
		wait := time.Duration(feed.PollSeconds) * time.Second
		if wait <= 0 {
			wait = noticePollFallback
		}
		time.Sleep(wait)
	}
}

// noticeStreamLoop 维护紧急公告的 SSE 长连接。
//
// 断线退避是必须的：服务端重启时所有客户端会同时断，若无退避，
// 重连风暴会把刚起来的进程再打一遍。
func (s *Service) noticeStreamLoop() {
	attempt := 0
	for {
		s.mu.Lock()
		server := strings.TrimSpace(s.settings.ServerURL)
		s.mu.Unlock()
		if server == "" || (strings.HasPrefix(server, "http://") && !plainHTTPAllowed(server)) {
			time.Sleep(30 * time.Second)
			continue
		}

		err := s.consumeNoticeStream(server)
		if err == nil {
			attempt = 0
		}
		delay := noticeRetryDelays[len(noticeRetryDelays)-1]
		if attempt < len(noticeRetryDelays) {
			delay = noticeRetryDelays[attempt]
		}
		attempt++
		slog.Debug("公告长连接断开，稍后重连", "err", err, "delay", delay)
		time.Sleep(delay)
	}
}

// consumeNoticeStream 读一条 SSE 连接直到断开。返回 nil 表示对端正常关闭。
func (s *Service) consumeNoticeStream(server string) error {
	endpoint := strings.TrimRight(server, "/") + "/api/client/notices/stream"
	req, err := http.NewRequest(http.MethodGet, endpoint, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "text/event-stream")
	req.Header.Set("Cache-Control", "no-cache")

	// 不设 Client.Timeout：这条连接本来就是长期的，超时会把正常连接掐掉。
	// 断线由心跳缺失和对端关闭来体现。
	client := &http.Client{}
	res, err := client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return errors.New("公告通道返回 " + res.Status)
	}

	reader := bufio.NewReaderSize(res.Body, 16*1024)
	var event string
	var data strings.Builder
	for {
		line, readErr := reader.ReadString('\n')
		if readErr != nil {
			return readErr
		}
		line = strings.TrimRight(line, "\r\n")
		if line == "" {
			// 空行 = 一个事件结束
			if event == "notice" {
				// 载荷只是「变了」的信号，正文仍走拉取接口——
				// 这样过滤规则只有一套
				s.refreshNotices(true)
			}
			event = ""
			data.Reset()
			continue
		}
		if strings.HasPrefix(line, ":") {
			// 注释行是心跳，忽略即可：能读到它就说明连接还活着
			continue
		}
		if strings.HasPrefix(line, "event:") {
			event = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
			continue
		}
		if strings.HasPrefix(line, "data:") {
			data.WriteString(strings.TrimSpace(strings.TrimPrefix(line, "data:")))
		}
	}
}

/* ── 系统通知 ──
 *
 * Wails 的 notifications 服务在各平台分别落到 Windows Toast、macOS
 * 通知中心、Linux 的 libnotify / D-Bus，因此这里只写一份调用，
 * 不需要为三个系统各写一个分支（到件通知也是这么用的）。
 *
 * 与到件通知的区别：公告不是「刚刚发生的事」，所以
 *   1. 只在内容真的变化时弹，不看关闭状态；
 *   2. 应用在前台时不弹（公告条已经在眼前）；
 *   3. 首次运行只登记、不补发，避免升级后一次弹三条历史公告。
 */

/** 已通知记录落点：与 settings.json 同目录 */
func noticeSeenPath() (string, error) {
	base, err := config.Dir()
	if err != nil {
		return "", err
	}
	return filepath.Join(base, "notices-seen.json"), nil
}

/** 读取已通知表；调用方必须持有 noticeSeenMu */
func (s *Service) loadNoticeSeenLocked() map[string]int64 {
	if s.noticeSeenLoaded {
		return s.noticeSeen
	}
	s.noticeSeenLoaded = true
	s.noticeSeen = map[string]int64{}
	path, err := noticeSeenPath()
	if err != nil {
		return s.noticeSeen
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return s.noticeSeen
	}
	var raw map[string]int64
	if json.Unmarshal(data, &raw) == nil && raw != nil {
		s.noticeSeen = raw
	}
	return s.noticeSeen
}

// persistNoticeSeen 把已通知表写回磁盘。
//
// 只在「配了服务地址」时写：纯局域网模式与测试环境不该在用户目录里
// 留下一份空文件，而这两者本来也收不到公告。
func (s *Service) persistNoticeSeen() {
	s.mu.Lock()
	configured := strings.TrimSpace(s.settings.ServerURL) != ""
	s.mu.Unlock()
	if !configured {
		return
	}
	path, err := noticeSeenPath()
	if err != nil {
		return
	}

	s.noticeSeenMu.Lock()
	// 只留最近 120 条：这是「别重复弹」的备忘，不是审计日志
	keys := make([]string, 0, len(s.noticeSeen))
	for k := range s.noticeSeen {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool { return s.noticeSeen[keys[i]] > s.noticeSeen[keys[j]] })
	if len(keys) > 120 {
		for _, k := range keys[120:] {
			delete(s.noticeSeen, k)
		}
	}
	snapshot := make(map[string]int64, len(s.noticeSeen))
	for k, v := range s.noticeSeen {
		snapshot[k] = v
	}
	s.noticeSeenMu.Unlock()

	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return
	}
	data, err := json.Marshal(snapshot)
	if err != nil {
		return
	}
	// 0600：这份文件只对当前用户可读，没必要暴露「装过什么版本、收到过哪些公告」
	_ = os.WriteFile(path, data, 0o600)
}

func noticeLevelRank(level string) int {
	switch level {
	case "critical":
		return 2
	case "warning":
		return 1
	default:
		return 0
	}
}

/** 通知正文只取第一行并截断：系统通知的可视行数有限，长了会被系统自己截 */
func firstNoticeLine(body string) string {
	line := strings.TrimSpace(body)
	if i := strings.IndexAny(line, "\r\n"); i >= 0 {
		line = line[:i]
	}
	runes := []rune(strings.TrimSpace(line))
	if len(runes) > 80 {
		return string(runes[:80]) + "…"
	}
	return string(runes)
}

// considerNoticeNotifications 给「本次新出现」的公告弹系统通知。
//
// 三级公告都会弹：产品上「公告」就是希望用户看见，靠级别去猜哪些值得
// 打扰用户，最后常常变成运营发了却没人知道。
// 抑制噪音的手段放在别处：应用在前台不弹、一轮最多两条、同一条只弹一次、
// 首次运行只登记不补发。
func (s *Service) considerNoticeNotifications(list []ClientNoticeDTO) {
	r := s.runtime
	if r == nil {
		return
	}
	r.mu.Lock()
	notifier := r.notifier
	window := r.window
	r.mu.Unlock()
	if notifier == nil {
		return
	}

	s.noticeSeenMu.Lock()
	firstRun := !s.noticeSeenLoaded
	seen := s.loadNoticeSeenLocked()
	now := time.Now().Unix()
	fresh := make([]ClientNoticeDTO, 0, len(list))
	for _, n := range list {
		key := n.ID + "@" + n.UpdatedAt
		if _, ok := seen[key]; ok {
			continue
		}
		seen[key] = now
		if !firstRun {
			fresh = append(fresh, n)
		}
	}
	s.noticeSeenMu.Unlock()
	s.persistNoticeSeen()

	if len(fresh) == 0 {
		return
	}
	// 第一次拿到公告（新装，或刚升级到带公告的版本）只登记不补发：
	// 那些公告对世界不新，只是对这个版本新，一次性弹三条等于开局就烦人。
	if firstRun {
		return
	}
	// 前台可见时不弹：公告条已经在眼前，再叠一条系统 Toast 只是重复。
	// 记录已经写下，之后也不会补弹。
	if window != nil && window.IsVisible() && window.IsFocused() {
		return
	}

	// 一轮最多两条，紧急优先：一次弹五条的效果等于一条都没弹
	sort.SliceStable(fresh, func(i, j int) bool {
		return noticeLevelRank(fresh[i].Level) > noticeLevelRank(fresh[j].Level)
	})
	if len(fresh) > 2 {
		fresh = fresh[:2]
	}

	lang := s.currentLang()
	for _, n := range fresh {
		// 标题按级别给不同语气：info 只是「通知」，warning/critical 才是「需要你留意」
		title := msg(lang, "拽一下 · 公告", "YankDrop · Notice")
		switch n.Level {
		case "warning":
			title = msg(lang, "拽一下 · 重要提醒", "YankDrop · Important")
		case "critical":
			title = msg(lang, "拽一下 · 紧急公告", "YankDrop · Critical")
		}
		body := n.Title
		if line := firstNoticeLine(n.Body); line != "" {
			body += "\n" + line
		}
		// 不带 CategoryID：点击走平台默认动作，回调里统一「显示并聚焦窗口」
		if err := notifier.SendNotification(notifications.NotificationOptions{
			ID:    "yankdrop-notice-" + n.ID,
			Title: title,
			Body:  body,
			Data:  map[string]interface{}{"noticeId": n.ID},
		}); err != nil {
			// 通知失败不打扰用户（例如 Linux 上没装 libnotify），只留调试日志
			slog.Debug("公告系统通知发送失败", "notice", n.ID, "err", err)
		}
	}
}
