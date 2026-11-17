package desktop

// 更新通道 + 安装包发现。
//
// 这里所有网络行为都是**拉取**：客户端主动 GET 服务端的只读元数据，
// 从不上传任何东西。纯局域网模式（ServerURL 为空）下连这次 GET 都不会发生。
// 产品承诺「服务端对传输零可见」因此不被更新功能破坏：
// 服务端最多知道「有一个匿名请求来问过版本号」，不知道是谁、传过什么。

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/yankdrop/client/internal/crash"
	"github.com/yankdrop/client/internal/discovery"
)

// CurrentVersion 是本机客户端版本。与 discovery.mDNS 广播的 appv、CLI 版本同源。
const CurrentVersion = discovery.AppVersion

// releaseMetadata 是服务端 GET /api/client/release 的响应体。
// 字段与 packages/shared 的 ClientRelease 对齐——只有版本与下载信息。
type releaseMetadata struct {
	Version         string  `json:"version"`
	DownloadUrl     *string `json:"downloadUrl"`
	DownloadPageUrl *string `json:"downloadPageUrl"`
	Notes           string  `json:"notes"`
	ReleasedAt      *string `json:"releasedAt"`
	SHA256          *string `json:"sha256"`
}

// CheckUpdate 检查是否有新版本。
//
// 三条硬约束：
// 1. ServerURL 为空 → 直接返回 not-configured，一个包都不发（纯局域网默认）。
// 2. 失败一律吞掉并返回 offline，绝不弹 toast——「检查更新」失败不该打扰传文件的人。
// 3. 只 GET 元数据，请求里不带任何本机标识（设备名/IP/对端/统计）。
func (s *Service) CheckUpdate() UpdateDTO {
	out := UpdateDTO{CurrentVersion: CurrentVersion}
	s.mu.Lock()
	server := strings.TrimSpace(s.settings.ServerURL)
	s.mu.Unlock()

	if server == "" {
		out.Reason = "not-configured"
		return out
	}
	base := strings.TrimRight(server, "/")
	url := base + "/api/client/release"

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
	return out
}

// CheckUpdateAsync 在启动后台跑一次检查；静默跳过是常态，不打扰用户。
func (s *Service) CheckUpdateAsync() {
	// goroutine 里的 panic 不接住会直接带走整个进程；用 crash.Guard 捕获并上报
	crash.Guard("update-check", func() {
		// 让主界面先完成首屏渲染，避免更新提示抢在设备列表之前闪一下。
		time.Sleep(1200 * time.Millisecond)
		info := s.CheckUpdate()
		if !info.HasUpdate {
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
		if path, err := s.DownloadUpdate(); err == nil {
			s.emit(EventToast, msg(s.currentLang(), "新版已下载并校验完成：点击提示条即可升级",
				"New version downloaded and verified — click the banner to install"))
			_ = path
		}
	})
}

// compareVersion 比较两个点分版本号，返回 -1/0/1。
//
// 为什么不用 semver 库：客户端版本号是 0.4.0 这种三段数字，
// 引入一个完整 semver 解析器（还要处理预发布/构建元数据）是过度设计。
// 这里只做「缺段补 0、逐段比数字」，遇到非数字段按字符串比较兜底。
func compareVersion(a, b string) int {
	parse := func(v string) []string {
		v = strings.TrimPrefix(strings.TrimSpace(v), "v")
		parts := strings.Split(v, ".")
		out := make([]string, 3)
		for i := range out {
			if i < len(parts) {
				out[i] = parts[i]
			} else {
				out[i] = "0"
			}
		}
		return out
	}
	pa, pb := parse(a), parse(b)
	for i := range pa {
		ia, ea := strconv.Atoi(pa[i])
		ib, eb := strconv.Atoi(pb[i])
		if ea == nil && eb == nil {
			if ia != ib {
				if ia > ib {
					return 1
				}
				return -1
			}
			continue
		}
		if pa[i] != pb[i] {
			if pa[i] > pb[i] {
				return 1
			}
			return -1
		}
	}
	return 0
}

// FindInstaller 在本机找可发给同事的安装包 zip。
//
// 查找顺序：可执行文件同目录 → 用户下载目录。只认 zip，且文件名带 yankdrop
// （避免把用户桌面随便一个 zip 当成安装包发出去）。
// 便携包本身就放在发布目录搭档 exe，因此「解压即用」的用户天然具备直传能力。
func (s *Service) FindInstaller() (InstallerDTO, error) {
	candidates := make([]string, 0, 2)
	if exe, err := os.Executable(); err == nil {
		candidates = append(candidates, filepath.Dir(exe))
	}
	if home, err := os.UserHomeDir(); err == nil {
		candidates = append(candidates, filepath.Join(home, "Downloads"))
	}

	type hit struct {
		path string
		info os.FileInfo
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
			hits = append(hits, hit{full, info})
		}
	}
	if len(hits) == 0 {
		return InstallerDTO{}, fmt.Errorf(
			"没有找到安装包 zip。把 YankDrop 的便携 zip 放在客户端同目录或「下载」文件夹后再试；也可以用下载页链接发给对方",
		)
	}
	// 同名多版本时取最新修改的——通常就是刚下载的新版。
	sort.Slice(hits, func(i, j int) bool {
		return hits[i].info.ModTime().After(hits[j].info.ModTime())
	})
	return InstallerDTO{
		Name: hits[0].info.Name(),
		Path: hits[0].path,
		Size: hits[0].info.Size(),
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
