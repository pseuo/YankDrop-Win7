package desktop

// 更新通道 + 安装包发现。
//
// 这里所有网络行为都是**拉取**：客户端主动 GET 服务端的只读元数据，
// 从不上传任何东西。纯局域网模式（ServerURL 为空）下连这次 GET 都不会发生。
// 产品承诺「服务端对传输零可见」因此不被更新功能破坏：
// 服务端最多知道「有一个匿名请求来问过版本号」，不知道是谁、传过什么。

import (
	"archive/zip"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/yankdrop/client/internal/crash"
	"github.com/yankdrop/client/internal/version"
)

// CurrentVersion 是本机客户端版本。单一源在 internal/version（ldflags 注入），
// mDNS 广播的 appv、CLI 的 version 子命令都指向它。
var CurrentVersion = version.Version

// releaseMetadata 是服务端 GET /api/client/release 的响应体。
// 字段与 packages/shared 的 ClientRelease 对齐——只有版本与下载信息。
type releaseMetadata struct {
	Version         string  `json:"version"`
	DownloadUrl     *string `json:"downloadUrl"`
	DownloadPageUrl *string `json:"downloadPageUrl"`
	Notes           string  `json:"notes"`
	ReleasedAt      *string `json:"releasedAt"`
	SHA256          *string `json:"sha256"`
	// Signature 是发布方对安装包 sha256 的 ed25519 签名（hex）。
	// 客户端配置了发布公钥（YANKDROP_UPDATE_PUBKEY）时必须验证通过，
	// 自动替换才被允许——见 release_sign.go。
	Signature *string `json:"signature,omitempty"`
}

// CheckUpdate 检查是否有新版本。
//
// 三条硬约束：
//  1. ServerURL 为空 → 直接返回 not-configured，一个包都不发（纯局域网默认）。
//  2. 失败一律吞掉并返回 offline，绝不弹 toast——「检查更新」失败不该打扰传文件的人。
//  3. 只 GET 元数据，请求里不带任何本机标识（设备名/IP/对端/统计）。
//  4. 明文 http 只对回环/局域网地址放行；公网走 http 视为链路不可信，
//     返回 insecure 拒绝拉取（见 update.go 的 plainHTTPAllowed）。
func (s *Service) CheckUpdate() UpdateDTO {
	out := UpdateDTO{CurrentVersion: CurrentVersion}
	s.mu.Lock()
	server := strings.TrimSpace(s.settings.ServerURL)
	s.mu.Unlock()

	if server == "" {
		out.Reason = "not-configured"
		return out
	}
	// 明文 http 的元数据接口：只允许架在回环/局域网里的自建服务端。
	// 公网域名走 http 等于把「替换安装包」的权力交给链路上的任何人。
	if strings.HasPrefix(server, "http://") && !plainHTTPAllowed(server) {
		out.Reason = insecureReason
		return out
	}
	base := strings.TrimRight(server, "/")
	url := base + "/api/client/release"

	// 记录「上次检查时间」（设置页展示）：从这一步起是真的要出网了，
	// 之后任何失败（offline/超时）也都算检查过——如实反映，不粉饰。
	s.mu.Lock()
	s.lastUpdateCheck = time.Now()
	s.mu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		out.Reason = "offline"
		return out
	}
	// 只声明接受 JSON；不带 Authorization、不带设备标识。
	req.Header.Set("Accept", "application/json")

	res, err := (&http.Client{Timeout: 4 * time.Second}).Do(req)
	if err != nil {
		out.Reason = "offline"
		return out
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		out.Reason = "offline"
		return out
	}

	var meta releaseMetadata
	if err := json.NewDecoder(res.Body).Decode(&meta); err != nil || meta.Version == "" {
		out.Reason = "offline"
		return out
	}

	out.LatestVersion = meta.Version
	out.HasUpdate = compareVersion(meta.Version, CurrentVersion) > 0
	if meta.DownloadUrl != nil {
		out.DownloadUrl = *meta.DownloadUrl
	}
	if meta.DownloadPageUrl != nil {
		out.DownloadPageUrl = *meta.DownloadPageUrl
	}
	out.Notes = meta.Notes
	if meta.ReleasedAt != nil {
		out.ReleasedAt = *meta.ReleasedAt
	}
	if meta.SHA256 != nil {
		out.SHA256 = strings.ToLower(strings.TrimSpace(*meta.SHA256))
	}
	if meta.Signature != nil {
		out.Signature = strings.TrimSpace(*meta.Signature)
	}
	return out
}

// CheckUpdateAsync 在启动后台跑一次检查；静默跳过是常态，不打扰用户。
//
// 之后每天静默复查一次：AirDrop 式常驻的托盘用户可能几周不重启，
// 只在启动后 1.2 秒查那一次，他们永远看不到新版——版本碎片治理
// 对这批最需要它的用户失效。复查仍是纯拉取，同一个新版只提示一次
// （lastUpdateNotified 去重），不重复弹条。
func (s *Service) CheckUpdateAsync() {
	// goroutine 里的 panic 不接住会直接带走整个进程；用 crash.Guard 捕获并上报
	crash.Guard("update-check", func() {
		// 让主界面先完成首屏渲染，避免更新提示抢在设备列表之前闪一下。
		time.Sleep(1200 * time.Millisecond)
		s.updateCheckOnce()

		ticker := time.NewTicker(24 * time.Hour)
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				s.updateCheckOnce()
			case <-s.ensureCtx().Done():
				return
			}
		}
	})
}

// updateCheckOnce 做一次检查并在「发现尚未提示过的新版」时提醒 + 预下载。
func (s *Service) updateCheckOnce() {
	info := s.CheckUpdate()
	// 托盘菜单的条件项「新版本可用」读的是这份缓存，不是现场检查——
	// 每日复查与手动检查都会经过这里刷新它。
	s.cacheUpdateInfo(info)
	if !info.HasUpdate {
		return
	}
	// 同一个新版只提示一次：每日复查都会拿到相同 HasUpdate，
	// 没有去重就是每天弹一条一样的提示条。
	s.mu.Lock()
	already := s.lastUpdateNotified == info.LatestVersion
	s.lastUpdateNotified = info.LatestVersion
	s.mu.Unlock()
	if already {
		return
	}
	s.emit(EventUpdateFound, info)

	/**
	 * 自动下载只做「下载 + 校验」，不做替换。
	 *
	 * 替换需要用户点一下提示条：把正在运行的程序换掉是不可逆动作，
	 * 静默做会让人事后说不清「我什么时候升的级」。下载则完全可以后台做，
	 * 用户点「立即升级」时就已经是本地文件了，不用再等一遍。
	 */
	s.mu.Lock()
	auto := s.settings.AutoUpdate
	s.mu.Unlock()
	if !auto || info.DownloadUrl == "" || info.SHA256 == "" {
		return
	}
	if path, err := s.DownloadUpdate(); err != nil {
		// 自动下载失败不再静默：老版本这里 `_ = path` 一笔带过，
		// 用户只看到「说好自动下载，怎么点升级还要重新下一遍」。
		// 落一条日志（排障用）+ 一条 toast（不打扰但看得见）。
		slog.Warn("自动下载更新失败", "err", err)
		s.emit(EventToast, msg(s.currentLang(),
			"新版自动下载失败，点「立即升级」时会重新下载",
			"Automatic download failed — \"Install now\" will download again"))
	} else {
		slog.Info("更新包已预下载", "path", path)
		s.emit(EventToast, msg(s.currentLang(), "新版已下载并校验完成：点击提示条即可升级",
			"New version downloaded and verified — click the banner to install"))
	}
}

// cacheUpdateInfo 记下最近一次检查结果（含「没更新」）：updateInfoSet 区分
// 「从没查过」（菜单不显示任何更新项）与「查过、没更新」。
func (s *Service) cacheUpdateInfo(info UpdateDTO) {
	s.updateMu.Lock()
	s.lastUpdateInfo = info
	s.updateInfoSet = true
	s.updateMu.Unlock()
}

// cachedUpdateInfo 返回最近一次检查结果的只读快照与「查过没有」。
func (s *Service) cachedUpdateInfo() (UpdateDTO, bool) {
	s.updateMu.Lock()
	defer s.updateMu.Unlock()
	return s.lastUpdateInfo, s.updateInfoSet
}

/**
 * checkUpdateFromTray 托盘「检查更新」：后台检查，完成后刷新菜单并回话。
 *
 * 为什么不能在菜单点击回调里同步查：CheckUpdate 有 4 秒超时，而点击回调
 * 跑在托盘菜单自己的上下文里，卡住菜单等于「点了没反应」的另一种形态。
 * 后台跑 + toast 回声，菜单是轻的，反馈靠事件。
 */
func (s *Service) checkUpdateFromTray() {
	crash.Guard("update-check-tray", func() {
		info := s.CheckUpdate()
		s.cacheUpdateInfo(info)
		s.refreshTrayRecent()
		lang := s.currentLang()
		switch {
		case info.HasUpdate:
			s.emit(EventToast, fmt.Sprintf(msg(lang, "发现新版本 v%s，托盘菜单里可一键升级",
				"New version v%s found — one click in the tray menu to install"), info.LatestVersion))
		case info.Reason == "not-configured":
			s.emit(EventToast, msg(lang, "纯局域网模式没有更新通道：升级请用下载页或直传安装包",
				"No update channel in LAN-only mode: use the download page or send the installer directly"))
		case info.Reason != "":
			s.emit(EventToast, msg(lang, "检查更新失败（连不上发布服务器）", "Couldn't check for updates (release server unreachable)"))
		default:
			s.emit(EventToast, fmt.Sprintf(msg(lang, "已是最新版本（v%s）", "Already up to date (v%s)"), info.CurrentVersion))
		}
	})
}

/**
 * installUpdateFromTray 托盘「新版本可用」的落点：后台下载 → 校验 → 替换重启。
 *
 * 与前端「立即升级」走同一个 InstallUpdate（含预下载复用与 sha256/签名校验），
 * 成功时 ApplyUpdate 内部会 Quit；失败 toast 带原因。托盘用户没有提示条可点，
 * 这条路径就是把同一个动作带到人不在窗口前的地方。
 */
func (s *Service) installUpdateFromTray() {
	lang := s.currentLang()
	s.emit(EventToast, msg(lang, "正在下载并校验新版本，完成后自动重启……",
		"Downloading and verifying the new version — the app will restart when ready…"))
	crash.Guard("update-install-tray", func() {
		if err := s.InstallUpdate(); err != nil {
			s.emit(EventToast, msg(s.currentLang(), "升级失败：", "Couldn't install the update: ")+err.Error())
		}
	})
}

// compareVersion 比较两个点分版本号，返回 -1/0/1。
//
// 为什么不用 semver 库：客户端版本号是 0.4.0 这种三段数字，
// 引入一个完整 semver 解析器（还要处理预发布/构建元数据）是过度设计。
// 这里只做「缺段补 0、逐段比数字」，遇到非数字段按字符串比较兜底。
//
// 段数取两边的**最大值**，不再固定截成 3 段：旧实现把第 4 段直接丢掉，
// 「1.2.3.1」和「1.2.3」会被判相等——服务端用四段表达 hotfix 时，
// 更新检查永远不触发。缺段按 0 处理，所以 1.2.3 < 1.2.3.1 成立。
func compareVersion(a, b string) int {
	parse := func(v string) []string {
		v = strings.TrimPrefix(strings.TrimSpace(v), "v")
		return strings.Split(v, ".")
	}
	pa, pb := parse(a), parse(b)
	n := len(pa)
	if len(pb) > n {
		n = len(pb)
	}
	seg := func(parts []string, i int) string {
		if i < len(parts) {
			return parts[i]
		}
		return "0"
	}
	for i := 0; i < n; i++ {
		sa, sb := seg(pa, i), seg(pb, i)
		ia, ea := strconv.Atoi(sa)
		ib, eb := strconv.Atoi(sb)
		if ea == nil && eb == nil {
			if ia != ib {
				if ia > ib {
					return 1
				}
				return -1
			}
			continue
		}
		if sa != sb {
			if sa > sb {
				return 1
			}
			return -1
		}
	}
	return 0
}

// installerVersionName 从文件名兜底解析版本：YankDrop-Windows-x64-v0.7.0.zip。
var installerVersionName = regexp.MustCompile(`-v(\d+\.\d+\.\d+)`)

// installerVersionOf 解析安装包 zip 的版本：优先读 zip 内根目录的 VERSION
// 条目（build-package.ps1 / build-win7.sh / release CI 都会放），兜底解析
// 文件名里的 -vX.Y.Z。两处都读不出返回空串——不猜，猜错就是把旧版发出去。
func installerVersionOf(path, name string) string {
	if r, err := zip.OpenReader(path); err == nil {
		defer func() { _ = r.Close() }()
		for _, f := range r.File {
			if f.FileInfo().IsDir() || !strings.EqualFold(filepath.Base(f.Name), "VERSION") {
				continue
			}
			rc, err := f.Open()
			if err != nil {
				break
			}
			// 版本号一行足矣；限制读取量，防恶意 zip 里的超大条目
			buf := make([]byte, 32)
			n, _ := io.ReadFull(rc, buf)
			_ = rc.Close()
			if v := strings.TrimSpace(string(buf[:n])); v != "" && len(v) <= 32 {
				return strings.TrimPrefix(v, "v")
			}
			break
		}
	}
	if m := installerVersionName.FindStringSubmatch(strings.ToLower(name)); m != nil {
		return m[1]
	}
	return ""
}

// FindInstaller 在本机找可发给同事的安装包 zip。
//
// 查找顺序：可执行文件同目录 → 用户下载目录。只认 zip，且文件名带 yankdrop
// （避免把用户桌面随便一个 zip 当成安装包发出去）。
// 便携包本身就放在发布目录搭档 exe，因此「解压即用」的用户天然具备直传能力。
//
// 版本守卫（防「发他新版」发出去的是旧版）：每个候选都解出 VERSION 与
// 当前版本比对，**版本一致的优先**，同级才按修改时间。全部不一致时仍返回
// 最新的一个，但 VersionMatch=false——SendInstaller 会拒绝直传，前端转而
// 引导去下载页。Downloads 里躺着一份改过时间的旧 zip 时，单靠「取最新」
// 会反向加剧版本碎片，这一步是硬闸门。
func (s *Service) FindInstaller() (InstallerDTO, error) {
	candidates := make([]string, 0, 2)
	if exe, err := os.Executable(); err == nil {
		candidates = append(candidates, filepath.Dir(exe))
	}
	if home, err := os.UserHomeDir(); err == nil {
		candidates = append(candidates, filepath.Join(home, "Downloads"))
	}

	type hit struct {
		path    string
		name    string
		size    int64
		modTime time.Time
		version string
		matched bool
	}
	var hits []hit
	seen := map[string]bool{}
	for _, dir := range candidates {
		entries, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, e := range entries {
			if e.IsDir() || seen[e.Name()] {
				continue
			}
			name := strings.ToLower(e.Name())
			if !strings.HasSuffix(name, ".zip") || !strings.Contains(name, "yankdrop") {
				continue
			}
			info, err := e.Info()
			if err != nil || info.Size() == 0 {
				continue
			}
			full := filepath.Join(dir, e.Name())
			seen[e.Name()] = true
			v := installerVersionOf(full, e.Name())
			hits = append(hits, hit{
				path:    full,
				name:    info.Name(),
				size:    info.Size(),
				modTime: info.ModTime(),
				version: v,
				matched: v != "" && compareVersion(v, CurrentVersion) == 0,
			})
		}
	}
	if len(hits) == 0 {
		return InstallerDTO{}, fmt.Errorf(
			"没有找到安装包 zip。把 YankDrop 的便携 zip 放在客户端同目录或「下载」文件夹后再试；也可以用下载页链接发给对方",
		)
	}
	sort.Slice(hits, func(i, j int) bool {
		if hits[i].matched != hits[j].matched {
			return hits[i].matched
		}
		return hits[i].modTime.After(hits[j].modTime)
	})
	best := hits[0]
	return InstallerDTO{
		Name:         best.name,
		Path:         best.path,
		Size:         best.size,
		Version:      best.version,
		VersionMatch: best.matched,
	}, nil
}

// OpenDownloadPage 用系统默认浏览器打开下载页。
//
// 为什么不用前端 window.open：WebView2 里 window.open 常被拦或开在应用内，
// 用户看到的是「点了没反应」。走 Wails 的 Browser.OpenURL 是可靠的系统行为。
// 纯局域网模式下没有下载页地址，此时返回明确错误，前端转为提示「直传安装包」。
func (s *Service) OpenDownloadPage() error {
	s.mu.Lock()
	server := strings.TrimSpace(s.settings.ServerURL)
	s.mu.Unlock()
	if server == "" {
		return fmt.Errorf("当前是纯局域网模式，没有配置服务地址。请把安装包直接拖给对方，或在设置里填写服务地址")
	}
	url := strings.TrimRight(server, "/") + "/download"
	if s.app == nil {
		return fmt.Errorf("应用尚未就绪")
	}
	if err := s.app.Browser.OpenURL(url); err != nil {
		return fmt.Errorf("打开下载页失败：%w", err)
	}
	return nil
}
