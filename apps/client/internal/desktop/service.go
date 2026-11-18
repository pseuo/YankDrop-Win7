package desktop

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
	"github.com/yankdrop/client/internal/chat"
	"github.com/yankdrop/client/internal/crash"
	"github.com/yankdrop/client/internal/discovery"
	"github.com/yankdrop/client/internal/logging"
	"github.com/yankdrop/client/internal/transfer"
)

// incomingTimeout 是「等用户决定接不接受」的上限。
// 太短来不及反应，太长会让发送方干等（发送方默认也等 3 分钟）。
const incomingTimeout = 2 * time.Minute

// pendingIncoming 是一次等待用户决定的投递。
type pendingIncoming struct {
	id       string
	peerName string
	peerFP   string
	// ch 传的是完整的决策：接不接、接哪几个。
	ch chan transfer.Decision
}

// transferHandle 是一笔可取消传输的句柄，兼作 map 的键。
type transferHandle struct {
	cancel context.CancelFunc
}

// Service 是 GUI 可调用的后端服务。Wails 会扫描它的导出方法生成 bindings。
type Service struct {
	app *application.App

	mu       sync.Mutex
	ctxMu    sync.Mutex // 只保护 ctx，理由见 ensureCtx 的注释
	ctx      context.Context
	settings SettingsDTO

	// 发现循环
	browseCancel context.CancelFunc
	browsing     bool
	// browseDone 在发现循环真正退出时关闭。RescanDevices「先停再起」时
	// 靠它确定旧循环已经收尾，而不是 sleep 120ms 赌时序——旧循环的同步
	// 周期是 200ms，sleep 120ms 有相当概率撞上「两个 browser 同时写 peers」。
	browseDone chan struct{}

	// 接收循环
	recvCancel context.CancelFunc
	receiving  bool
	// lastRecv 记住最近一次接收状态，供前端在事件竞态时主动拉取（GetReceiveState）。
	lastRecv ReceiveStateDTO

	// active 是当前所有可取消的传输（可能同时有一笔发送和一笔接收）。
	// 用句柄而不是单个 context.CancelFunc：多笔并行时「谁清空谁」很容易写错，
	// 曾经出现过「新传输刚起，上一笔的 defer 把取消按钮清掉」的竞态。
	active map[*transferHandle]struct{}

	// pending 是等待用户确认的投递请求。
	pending *pendingIncoming

	// queued 是「启动参数 / 右键菜单」推进来的待传清单，
	// 由前端启动时通过 TakeQueuedFiles 取走。
	queued []FileDTO

	// 已知设备（供前端即时获取，事件用于增量刷新）
	peers map[string]PeerDTO

	// 桌面常驻能力：托盘 / 通知 / 自启。由 NewService 初始化，
	// 在 ServiceStartup 里同 Wails 生命周期对接。
	runtime *desktopRuntime

	// sendActive 是「正在进行的发送批次」计数。
	// >0 时拒绝新批次：两笔并发会共用一张进度卡（旧版就是这么抖的），
	// 而且用户的真实意图几乎不会是「同时发两批」——更可能是连点了两下。
	sendActive int

	// recvDone 在接收子系统完全停止（监听已关、在途连接都收尾）时关闭。
	// 旧版 StopReceive 只 cancel 不等待，紧接着 StartReceive 会撞 EADDRINUSE，
	// 靠 SetSettings 里 sleep 120ms 兜着，快速连点必现。
	recvDone chan struct{}

	// 客户端公告：内存缓存 + 上次响应的 ETag。
	// 缓存的意义是「断网时也能显示上一次拿到的公告」，不是省请求——
	// 省请求靠 ETag 的 304，服务端那边已经做过。
	noticeMu   sync.Mutex
	noticeFeed ClientNoticeFeedDTO
	noticeETag string
	// noticeOnce 保证两条后台循环只起一次（SetSettings 会重复走到启动逻辑）
	noticeOnce sync.Once
	// noticeSeen 记录「已经弹过系统通知的公告」，键是 id@updatedAt。
	// 不落这一份，每次启动都会把还挂着的公告重新弹一遍通知。
	noticeSeenMu     sync.Mutex
	noticeSeen       map[string]int64
	noticeSeenLoaded bool

	// taskSeq 生成传输任务号，仅用于让前端把进度/完成事件关联到同一笔。
	taskSeq atomic.Uint64

	// 更新检查的运营状态（mu 保护）。
	// lastUpdateCheck：上次**真的向服务端发起过**检查的时刻（失败也算，
	// 「上次检查时间」要如实反映尝试）；not-configured/insecure 这类
	// 没出网的路径不记录。
	// lastUpdateNotified：最近一次已向用户提示过的新版本号——每日复查
	// 不重复弹同一条「发现新版」，托盘长驻用户才不会被天天打扰。
	lastUpdateCheck    time.Time
	lastUpdateNotified string

	// share 是「手机扫码互传」的内嵌 HTTP 服务（懒启动）。
	share *lanShare

	// lastPeer 是最近一次成功发送的目标，供全局热键「发剪贴板」直接用。
	lastPeer string

	// 进度事件的合并缓冲（见 submitProgress）。
	hubMu     sync.Mutex
	hubLatest map[string]ProgressDTO
	hubFlush  bool

	// gates 保存每笔发送的暂停闸门（taskId → gate）。
	// 暂停是「发送方自己踩刹车」，不涉及协议，因此对端完全无感。
	gates map[string]*transfer.Gate

	// peerStats 缓存「按对端指纹聚合的传输活跃度」。peerDTO 会被 mDNS 更新
	// 高频调用，每次都读整个 history.jsonl 太贵；这里在启动与每笔传输后刷新。
	peerMu    sync.RWMutex
	peerStats map[string]peerActivity

	// quotaMu / quotaReserved 是每日配额的「已批准未落账」预留。
	// 配额判断在接收开始时读一次 receivedToday（历史文件），落账在结束时
	// appendHistory。并发接收（MaxConcurrentRecv > 1）时两笔都看同一个旧值，
	// 配额就被并发绕过（TOCTOU）。预留把「在途批次的总字节」计入判断，
	// 判断、预留、释放都在同一把锁下。
	quotaMu       sync.Mutex
	quotaReserved map[string]int64

	// 聊天（一期 · 仅局域网 · 1 对 1）：常驻监听与实际端口。
	// 生命周期见 chat.go：ServiceStartup 启动，退出时关闭；
	// 端口通过 mDNS TXT 的 chat= 字段广播给对端。
	chatSrv  *chat.Server
	chatPort int

	// autoDrop 是本次运行中显式启用的目录自动投递任务。
	autoDropMu     sync.Mutex
	autoDropCancel context.CancelFunc
	autoDropDone   chan struct{}
	autoDropState  AutoDropDTO

	// selfFPOverride 仅测试用：同进程的多个 Service 共享同一张证书
	//（同一个指纹），群聊的「主机 / 成员」角色没法靠真连接区分；
	// 集成测试用它把某个 Service 的「自我认知」指到别处，
	// 覆盖成员侧分支。生产路径永远是空串。
	selfFPOverride string
}

// reserveQuota 记一笔「正在接收、尚未落账」的预留；返回释放函数。
func (s *Service) reserveQuota(taskID string, bytes int64) func() {
	s.quotaMu.Lock()
	s.quotaReserved[taskID] = bytes
	s.quotaMu.Unlock()
	return func() { s.releaseQuota(taskID) }
}

func (s *Service) releaseQuota(taskID string) {
	s.quotaMu.Lock()
	delete(s.quotaReserved, taskID)
	s.quotaMu.Unlock()
}

// reservedQuotaBytes 返回当前在途批次的预留总量。
func (s *Service) reservedQuotaBytes() int64 {
	s.quotaMu.Lock()
	defer s.quotaMu.Unlock()
	var sum int64
	for _, v := range s.quotaReserved {
		sum += v
	}
	return sum
}

// peerActivity 是一台对端的活跃度摘要，从 history.jsonl 聚合而来。
type peerActivity struct {
	LastTransfer  int64
	TransferCount int
}

// NewService 构造服务。
func NewService() *Service {
	// 日志先行：后面所有组件（证书、信任库、更新、接收循环）的失败
	// 都要有地方落字。CLI 不经过这个构造函数，终端本身就是它的日志。
	logging.Init()
	slog.Info("服务构造", "version", CurrentVersion, "os", runtime.GOOS)

	settings := loadSettings()
	// 崩溃上报的开关与去向随设置载入（默认关；ServerURL 空 = 纯局域网不发）
	crash.Configure(crash.Config{
		Enabled:   settings.CrashReportEnabled,
		ServerURL: settings.ServerURL,
		Version:   CurrentVersion,
	})
	s := &Service{
		settings:  settings, // 从用户配置目录恢复上次保存的偏好
		peers:     make(map[string]PeerDTO),
		gates:     make(map[string]*transfer.Gate),
		peerStats: make(map[string]peerActivity),
		runtime:   newDesktopRuntime(settings),
	}
	s.refreshPeerStats()
	return s
}

// SetApp 注入应用实例（用于发事件与弹原生对话框）。
//
// 必须同时落到 runtime.app：托盘 / 通知 / 开机自启都在 desktopRuntime 里，
// 只在 Service 上记一份会让 SetupDesktop 拿到 nil 而整段常驻逻辑直接 return
// —— 表现就是「明明写了托盘菜单，运行时却一个图标都没有」。
//
//wails:ignore
func (s *Service) SetApp(app *application.App) {
	s.app = app
	if s.runtime != nil {
		s.runtime.mu.Lock()
		s.runtime.app = app
		s.runtime.mu.Unlock()
	}
}

// ensureCtx 返回应用生命周期 ctx；未走 ServiceStartup（单测、CLI 复用）时兜底。
//
// 用独立的 ctxMu 而不是 s.mu：这个函数会被**已经持有 s.mu** 的路径调用
// （StartReceive / StartDiscovery / 发送），共用一把锁就是自死锁。
// 启动路径跑在主 goroutine 上，一旦卡住窗口永远不出现 —— 用户看到的现象
// 就是「双击 exe 没反应」。锁序固定为 s.mu → ctxMu，ctxMu 内不再取别的锁。
func (s *Service) ensureCtx() context.Context {
	s.ctxMu.Lock()
	defer s.ctxMu.Unlock()
	if s.ctx == nil {
		s.ctx = context.Background()
	}
	return s.ctx
}

// ServiceStartup 由 Wails 在应用启动时调用，拿到生命周期 ctx。
func (s *Service) ServiceStartup(ctx context.Context, _ application.ServiceOptions) error {
	s.ctxMu.Lock()
	s.ctx = ctx
	s.ctxMu.Unlock()

	// 应用退出时清理后台循环
	crash.Guard("lifecycle-watcher", func() {
		<-ctx.Done()
		s.StopDiscovery()
		s.StopReceive()
		s.StopAutoDrop()
		s.stopChatServer()
	})

	// 系统主题变化 → 推送给前端（供「跟随系统」主题）
	s.app.Event.OnApplicationEvent(events.Common.ThemeChanged, func(_ *application.ApplicationEvent) {
		s.emit(EventAppStatus, StatusDTO{State: "theme-changed"})
	})

	// 对接托盘 / 通知 / 自启 / 关窗拦截。app 已就绪，可安全访问 UI 对象。
	s.SetupDesktop()

	// 聊天监听常驻（端口进 mDNS TXT 的 chat= 字段）。
	// 必须在 StartReceive 之前：广播要用到这里的实际端口。
	s.startChatServer()

	// 聊天保留期清理循环：设置 >0 时每日裁剪超期消息与孤儿附件。
	s.startChatRetention()

	// AirDrop 式常驻的核心：启动即自动开启接收，用户无需再手动点一次。
	// 失败只提示不致命：收件页/托盘仍可手动开启。
	if err := s.StartReceive(); err != nil {
		s.emit(EventToast, msg(s.currentLang(), "自动开启接收失败：", "Couldn't start receiving automatically: ")+err.Error())
	}

	// 证书持久化失败必须在启动时就喊出来：后果是「每次重启，在别人眼里
	// 你都是一台新设备」（TOFU 全失效），静默下去用户只会困惑。
	if persistErr := transfer.CertificatePersistError(); persistErr != "" {
		s.emit(EventToast, msg(s.currentLang(),
			"警告：设备证书未能持久化，重启后设备指纹会变化，对端将无法记住你：",
			"Warning: the device certificate couldn't be persisted — the fingerprint will change on restart and peers won't recognize you: ")+persistErr)
		slog.Warn("证书持久化失败", "err", persistErr)
	}

	s.emit(EventAppStatus, StatusDTO{State: "ready"})

	// 清掉上一轮升级的残留（exe.old/.new、没装完的 zip）。
	// 必须在新进程里做：exe.old 被旧进程占着时删不掉，旧进程退出才有机会。
	crash.Guard("update-artifact-cleanup", cleanupStaleUpdateArtifacts)

	// 手机互传页面：设置里开着就自动拉起（它和接收端是两个独立端口）。
	s.ensureShareOnStartup()

	// 更新检查：配置的「服务地址」为空时 CheckUpdate 会在内部直接跳过。
	s.CheckUpdateAsync()

	// 客户端公告：定时拉取 + 紧急通道。同样在 ServerURL 为空时自动空转，
	// 因此纯局域网模式下一个请求都不会发出去。
	s.startNoticeLoops()
	return nil
}

/* ───────────────────────── 设备发现 ───────────────────────── */

// StartDiscovery 开始扫描局域网，设备变化通过 devices:found 事件推送。
func (s *Service) StartDiscovery() error {
	s.mu.Lock()
	if s.browsing {
		s.mu.Unlock()
		return nil
	}
	ctx, cancel := context.WithCancel(s.ensureCtx())
	done := make(chan struct{})
	s.browseCancel = cancel
	s.browseDone = done
	s.browsing = true
	s.mu.Unlock()

	s.emit(EventAppStatus, StatusDTO{State: "scanning", Message: "正在搜索局域网设备"})

	crash.Guard("discovery", func() {
		// done 最后关闭：RescanDevices 等它确认「旧循环已退出、不再写 peers」。
		defer close(done)
		browser, err := discovery.Browse(ctx)
		if err != nil {
			s.emit(EventToast, msg(s.currentLang(), "无法搜索局域网：", "Couldn't search the LAN: ")+err.Error())
			s.setBrowsing(false)
			return
		}
		defer browser.Close()

		for {
			select {
			case <-ctx.Done():
				return
			case p := <-browser.Events():
				s.upsertPeer(p)
			case err := <-browser.Errors():
				s.emit(EventToast, msg(s.currentLang(), "mDNS 搜索出错：", "mDNS browse error: ")+err.Error())
			case <-time.After(200 * time.Millisecond):
				// 周期性把 Set() 里的全量设备同步一次：
				// 既能覆盖「启动前就在线」的设备，也能把过期的设备删掉。
				s.syncPeers(browser.Set())
			}
		}
	})
	return nil
}

func (s *Service) setBrowsing(v bool) {
	s.mu.Lock()
	s.browsing = v
	s.mu.Unlock()
}

// StopDiscovery 停止扫描。
func (s *Service) StopDiscovery() {
	s.mu.Lock()
	cancel := s.browseCancel
	done := s.browseDone
	s.browseCancel = nil
	s.browseDone = nil
	s.browsing = false
	s.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	// 等 goroutine 真正退出（有上限）：调用方紧接着 StartDiscovery 时，
	// 两个 browser 同时写 peers 的竞态必须在这次调用里关掉，而不是靠
	// 调用方 sleep 赌时序。
	if done != nil {
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			// 兜底：mDNS 回调卡死时不阻塞调用方（监听已由 cancel 触发关闭）
		}
	}
}

/**
 * RescanDevices 是「重新扫描」按钮的真正实现。
 *
 * 旧版直接调 StartDiscovery，而它在「已经在扫」时立刻 return，
 * 前端还先把文案改成了「正在扫描…」，于是按钮看起来完全没反应。
 * 这里改成「先停再起」，并清空已知设备，让用户看到一次真实的重扫。
 */
func (s *Service) RescanDevices() error {
	// StopDiscovery 现在会等旧循环真正退出（不再靠 sleep 120ms 赌时序——
	// 旧循环的同步周期是 200ms，sleep 是赌不赢的）。
	s.StopDiscovery()
	s.mu.Lock()
	s.peers = make(map[string]PeerDTO)
	s.mu.Unlock()
	s.emit(EventDevicesFound, []PeerDTO{})
	return s.StartDiscovery()
}

// ListDevices 返回当前已知设备（供前端首屏即时渲染）。
func (s *Service) ListDevices() []PeerDTO {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.snapshotPeersLocked()
}

func (s *Service) upsertPeer(p discovery.Peer) {
	s.mu.Lock()
	s.peers[p.Addr()] = s.peerDTO(p)
	snapshot := s.snapshotPeersLocked()
	s.mu.Unlock()
	s.emit(EventDevicesFound, snapshot)
}

func (s *Service) peerDTO(p discovery.Peer) PeerDTO {
	last := p.LastSeen.Unix()
	if p.LastSeen.IsZero() {
		last = time.Now().Unix()
	}
	alias := aliasFor(p.Fingerprint)
	display := p.Name
	if alias != "" {
		display = alias
	}
	activity, lastTransfer, count := s.activityOf(p.Fingerprint, last)
	return PeerDTO{
		ID: p.Addr(), Name: p.Name, Addr: p.Addr(),
		Version: p.Version, AppVersion: p.AppVersion, Compatible: p.Compatible(),
		Fingerprint: p.Fingerprint, LastSeen: last,
		Trusted: isTrusted(p.Fingerprint),
		Alias:   alias, DisplayName: display,
		Activity: activity, LastTransfer: lastTransfer, TransferCount: count,
		ChatPort: p.ChatPort,
	}
}

/**
 * syncPeers 把「mDNS 当前全集」与「界面已知集合」对齐。
 *
 * 必须是**双向**同步：旧版只加不删，对方关机后卡片会一直挂着，
 * 点发送必然连不上。现在以 browser.Set() 为准，多出来的删掉。
 * Set() 内部已按 PeerTTL 淘汰过期条目，所以这里拿到的一定是「还活着」的。
 */
func (s *Service) syncPeers(list []discovery.Peer) {
	next := make(map[string]PeerDTO, len(list))
	for _, p := range list {
		next[p.Addr()] = s.peerDTO(p)
	}

	s.mu.Lock()
	changed := len(next) != len(s.peers)
	if !changed {
		for id, p := range next {
			old, ok := s.peers[id]
			if !ok || old.Name != p.Name || old.AppVersion != p.AppVersion ||
				old.Fingerprint != p.Fingerprint || old.Compatible != p.Compatible ||
				old.Trusted != p.Trusted {
				changed = true
				break
			}
		}
	}
	if changed {
		s.peers = next
	}
	snapshot := s.snapshotPeersLocked()
	s.mu.Unlock()

	if changed {
		s.emit(EventDevicesFound, snapshot)
		// 设备表变化是聊天侧两个自动化动作的触发器（都异步，不阻塞这里）：
		// 好友备注跟随设备改名；主机给离线成员补发群邀请。
		s.onPeersChanged()
	}
}

// snapshotPeersLocked 调用方须持有 s.mu。
func (s *Service) snapshotPeersLocked() []PeerDTO {
	out := make([]PeerDTO, 0, len(s.peers))
	for _, p := range s.peers {
		out = append(out, p)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Name != out[j].Name {
			return out[i].Name < out[j].Name
		}
		return out[i].Addr < out[j].Addr
	})
	return out
}

/* ───────────────────────── 文件选择 ───────────────────────── */

// PickFiles 打开原生文件选择对话框，返回用户选中的文件（含路径）。
func (s *Service) PickFiles() ([]FileDTO, error) {
	if s.app == nil {
		return nil, errCode(ErrCodeNotReady)
	}
	sel, err := s.app.Dialog.OpenFile().
		SetTitle(msg(s.currentLang(), "选择要拽过去的文件", "Choose files to send")).
		CanChooseFiles(true).
		CanChooseDirectories(true).
		PromptForMultipleSelection()
	if err != nil {
		return nil, err
	}
	files, skipped, err := expandPaths(sel)
	s.warnSkipped(skipped)
	return files, err
}

/**
 * DescribePaths 把一组绝对路径展开成待传清单。
 *
 * 这是原生拖放的落点：Wails 的 WindowFilesDropped 事件给的是**路径**，
 * 而 WebView2 里的 HTML5 drop 事件拿不到真实路径（File.path 是 Electron 专有），
 * 所以前端必须把路径回传给后端来 stat / 递归展开。
 */
func (s *Service) DescribePaths(paths []string) ([]FileDTO, error) {
	if len(paths) == 0 {
		return nil, errCode(ErrCodeNoFiles)
	}
	files, skipped, err := expandPaths(paths)
	s.warnSkipped(skipped)
	return files, err
}

/**
 * QueueFiles 把一组路径塞进「待传清单」，供前端启动时或第二次启动时取走。
 *
 * 场景：资源管理器右键「用 YankDrop 发送」→ 第二个进程把 --send 参数转给
 * 已在运行的实例 → 这里展开成 FileDTO 并推事件，主窗口被叫到前台时
 * 清单里已经躺着那些文件，用户只需要选一台设备。
 */
func (s *Service) QueueFiles(paths []string) (int, error) {
	files, skipped, err := expandPaths(paths)
	s.warnSkipped(skipped)
	if err != nil {
		return 0, err
	}
	s.mu.Lock()
	s.queued = files
	s.mu.Unlock()
	s.emit(EventOpenFiles, files)
	return len(files), nil
}

// TakeQueuedFiles 取走待传清单（取走即清空，避免重复入队）。
func (s *Service) TakeQueuedFiles() []FileDTO {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := s.queued
	s.queued = nil
	if out == nil {
		return []FileDTO{}
	}
	return out
}

// ShowMainWindow 把主窗口叫到前台（单实例被二次启动时用）。
func (s *Service) ShowMainWindow() {
	r := s.runtime
	if r == nil {
		return
	}
	r.mu.Lock()
	w := r.window
	r.mu.Unlock()
	if w != nil {
		w.Show().Focus()
	}
}

// expandPaths 把文件与目录（递归）展开成 FileDTO 列表，目录保留相对结构。
//
// 返回的 skipped 是「为什么没进去」的逐文件汇报。旧版对 Stat 失败的文件
// 静默 continue、对 Walk 中途出错却整批失败——两个口径互相矛盾，而且
// 用户永远不知道「我明明拖了 5 个文件，怎么只进来 4 个」。现在统一成
// 「能传的照传、进不去的说清楚为什么」，与 CLI 的 collectFiles 同一口径。
func expandPaths(paths []string) ([]FileDTO, []skippedFile, error) {
	out := make([]FileDTO, 0, len(paths))
	var skipped []skippedFile
	for _, p := range paths {
		info, err := os.Stat(p)
		if err != nil {
			skipped = append(skipped, skippedFile{Path: p, Reason: err.Error()})
			continue
		}
		if !info.IsDir() {
			out = append(out, FileDTO{Name: info.Name(), Path: p, Size: info.Size()})
			continue
		}
		// 目录递归展开，保留相对结构（与 CLI collectFiles 一致）。
		// 单个子项读不了（权限/被占用）只汇报该项，不让整批失败。
		err = filepath.Walk(p, func(path string, fi os.FileInfo, walkErr error) error {
			if walkErr != nil {
				skipped = append(skipped, skippedFile{Path: path, Reason: walkErr.Error()})
				return nil
			}
			if fi.IsDir() {
				return nil
			}
			rel, e := filepath.Rel(filepath.Dir(p), path)
			if e != nil {
				rel = fi.Name()
			}
			out = append(out, FileDTO{Name: filepath.ToSlash(rel), Path: path, Size: fi.Size()})
			return nil
		})
		if err != nil {
			return nil, skipped, err
		}
	}
	if len(out) == 0 {
		if len(skipped) > 0 {
			return nil, skipped, errCodeDetail(ErrCodeNoFiles, skipped[0].Path+": "+skipped[0].Reason)
		}
		return nil, skipped, errCode(ErrCodeNoFiles)
	}
	return out, skipped, nil
}

// skippedFile 是「一个没进待传清单的路径 + 原因」。
// 汇总成 toast 给用户：宁可一句话交代，也不让人对着少了一半的清单猜。
type skippedFile struct {
	Path   string `json:"path"`
	Reason string `json:"reason"`
}

// warnSkipped 把 skipped 汇总成一条 toast（最多点名 3 个，其余报总数）。
func (s *Service) warnSkipped(skipped []skippedFile) {
	if len(skipped) == 0 {
		return
	}
	lang := s.currentLang()
	const maxNamed = 3
	parts := make([]string, 0, maxNamed)
	for i, sf := range skipped {
		if i >= maxNamed {
			break
		}
		parts = append(parts, filepath.Base(sf.Path))
	}
	detail := strings.Join(parts, "、")
	if len(skipped) > maxNamed {
		detail = fmt.Sprintf(msg(lang, "%s 等 %d 个", "%s and %d more"), detail, len(skipped))
	}
	s.emit(EventToast, fmt.Sprintf(msg(lang,
		"有 %d 个路径没能加入待传清单：%s（可在日志中查看原因）",
		"%d path(s) couldn't join the queue: %s (see logs for details)"),
		len(skipped), detail))
	for _, sf := range skipped {
		slog.Warn("路径未加入待传清单", "path", sf.Path, "reason", sf.Reason)
	}
}

/* ───────────────────────── 发送 ───────────────────────── */

// SendFiles 向指定设备发送文件。进度通过 transfer:progress 事件推送，
// 完成后推 transfer:done。方法本身立即返回，传输在后台执行。
//
// fingerprint 来自对端 mDNS 广播；非空时会在 TLS 握手阶段校验对端身份，
// 空值（手动输入 IP:端口）表示不做校验。
func (s *Service) SendFiles(addr string, files []FileDTO, fingerprint string, note string) error {
	return s.sendTo([]string{addr}, files, map[string]string{addr: fingerprint}, note)
}

// SendFilesMany 把同一批文件依次发给多台设备（一次选多台）。
// 指纹从当前已知设备里查：只要广播过 fp，群发也一样会校验对端身份。
func (s *Service) SendFilesMany(addrs []string, files []FileDTO, note string) error {
	s.mu.Lock()
	fps := make(map[string]string, len(addrs))
	for _, a := range addrs {
		if p, ok := s.peers[a]; ok {
			fps[a] = p.Fingerprint
		}
	}
	s.mu.Unlock()
	return s.sendTo(addrs, files, fps, note)
}

// sendTo 是发送的唯一实现：单台、多台、安装包都走这里。
//
// 与旧版的三个区别：
//  1. **并发**：多台设备各起一个 goroutine，而不是排队一台一台发。
//     3 台设备发同一份 1 GB，串行要 3 倍时间，而这本来就是「同一份数据，
//     不同目的地」，没有任何必须串行的理由。
//  2. **任务号**：每台设备一个 TaskID，start/progress/done 三个事件都带上它，
//     前端按 id 维护任务行；旧版只有一张卡，群发时会在「已完成」和
//     「正在传」之间来回跳。
//  3. **忙碌门禁**：批次进行中再点一次发送会直接返回 busy，而不是悄悄起第二笔。
func (s *Service) sendTo(addrs []string, files []FileDTO, fingerprints map[string]string, note string) error {
	return s.sendToContext(s.ensureCtx(), addrs, files, fingerprints, note)
}

func (s *Service) sendToContext(parent context.Context, addrs []string, files []FileDTO, fingerprints map[string]string, note string) error {
	if err := parent.Err(); err != nil {
		return err
	}
	clean := make([]string, 0, len(addrs))
	for _, a := range addrs {
		if a = strings.TrimSpace(a); a != "" {
			clean = append(clean, a)
		}
	}
	if len(clean) == 0 {
		return errCode(ErrCodeNoTarget)
	}
	if len(files) == 0 {
		return errCode(ErrCodeNoFiles)
	}

	entries := make([]transfer.FileEntry, 0, len(files))
	var totalBytes int64
	for _, f := range files {
		entries = append(entries, transfer.FileEntry{Name: f.Name, Path: f.Path, Size: f.Size})
		totalBytes += f.Size
	}

	s.mu.Lock()
	name := s.settings.DeviceName
	speedMB := s.settings.SpeedLimitMBps
	passphrase := s.settings.TransferPassphrase
	base := parent
	s.mu.Unlock()

	if !s.beginSend() {
		return errCode(ErrCodeBusy)
	}
	// 记住最后一个目标：全局热键「发剪贴板」默认发给它。
	s.mu.Lock()
	s.lastPeer = clean[len(clean)-1]
	s.mu.Unlock()

	ctx, cancel := context.WithCancel(base)
	h := s.addActive(cancel)

	crash.Guard("send-batch", func() {
		defer s.dropActive(h)
		defer cancel()
		defer s.endSend()

		var wg sync.WaitGroup
		var mu sync.Mutex
		failed := 0
		okCount := 0

		for _, addr := range clean {
			wg.Add(1)
			peer := s.peerDisplayName(addr)
			crash.Guard("send-peer", func() {
				defer wg.Done()
				if ctx.Err() != nil {
					return
				}
				taskID := s.nextTaskID()
				s.emit(EventTransferStart, StartDTO{
					TaskID: taskID, Direction: "send", Peer: addr, PeerName: peer,
					FileCount: len(files), TotalBytes: totalBytes,
				})

				// 手动直连的地址没有 mDNS 广播的指纹，退化为「地址簿里记住的那个」：
				// 第一次连没有可信来源（用户自己粘的地址），之后每次都能核对身份。
				expectFP := fingerprints[addr]
				manual := expectFP == ""
				if manual {
					expectFP = peekBookmarkFingerprint(addr)
				}

				gate := transfer.NewGate()
				s.registerGate(taskID, gate)
				defer s.unregisterGate(taskID)

				res, err := s.sendWithRetry(ctx, addr, entries, transfer.SendOptions{
					ExpectedFingerprint: expectFP,
					FromName:            name,
					BytesPerSecond:      int64(speedMB) * 1024 * 1024,
					Gate:                gate,
					Passphrase:          passphrase,
					// 留言：对方在接收弹层与记录里都能看到。
					Note: note,
				}, s.progressEmitter(taskID, "send", peer, len(files)))

				// 手动直连成功后把对端指纹记下来（TOFU）：下次连不上真身就握手失败。
				// 写盘失败必须让用户知道：否则下一次直连会**静默退化为不校验**
				// （地址簿里没有指纹 = 无从核对），防冒充的承诺悄悄失效。
				if err == nil && manual && res.PeerFingerprint != "" {
					if bmErr := s.BookmarkAddr(addr, "", res.PeerFingerprint); bmErr != nil {
						s.emit(EventToast, msg(s.currentLang(),
							"警告：设备指纹未能写入地址簿，下次直连将无法校验这台设备：",
							"Warning: couldn't save the peer fingerprint — identity checks for this address will be skipped next time: ")+bmErr.Error())
					}
				}

				dto := ResultDTO{
					TaskID: taskID, OK: err == nil, Mode: "lan", Direction: "send",
					FileCount: res.FileCount, TotalBytes: res.TotalBytes,
					DurationMS: res.Duration.Milliseconds(), Verified: res.Verified,
					PeerName: peer,
				}
				for _, idx := range res.Mismatches {
					if idx >= 0 && idx < len(files) {
						dto.Mismatches = append(dto.Mismatches, files[idx].Name)
					}
				}
				if err != nil {
					// 报给前端的是码，前端按当前语言翻译；技术细节留在 detail 里。
					dto.Error = localizeTransferErr(err).Error()
				}
				s.emit(EventTransferDone, dto)

				mu.Lock()
				if err == nil {
					okCount++
				} else if !errors.Is(err, context.Canceled) {
					failed++
				}
				mu.Unlock()

				paths := make([]string, 0, len(files))
				for _, f := range files {
					paths = append(paths, f.Path)
				}
				fileName := ""
				if len(files) > 0 {
					fileName = files[0].Name
					if len(files) > 1 {
						fileName = fmt.Sprintf("%s (+%d)", files[0].Name, len(files)-1)
					}
				}
				_ = appendHistory(HistoryDTO{
					Time:       time.Now().Unix(),
					Direction:  "send",
					Peer:       peer,
					FileName:   fileName,
					FileCount:  res.FileCount,
					TotalBytes: res.TotalBytes,
					DurationMS: res.Duration.Milliseconds(),
					Verified:   res.Verified,
					OK:         err == nil,
					Error:      dto.Error,
					Paths:      paths,
				})
				s.emit(EventRecordsChanged, nil)
				// 托盘里的「发给 <上次那台>」标签要跟着更新。
				s.refreshTrayRecent()
			})
		}

		wg.Wait()
		s.endSendBatch(okCount, failed, len(clean))
	})
	return nil
}

// beginSend 抢占发送权；已有批次在跑时返回 false。
func (s *Service) beginSend() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.sendActive > 0 {
		return false
	}
	s.sendActive++
	return true
}

func (s *Service) endSend() {
	s.mu.Lock()
	if s.sendActive > 0 {
		s.sendActive--
	}
	s.mu.Unlock()
}

// endSendBatch 在整批结束后给一句总结（单台时不打扰）。
func (s *Service) endSendBatch(okCount, failed, total int) {
	if total <= 1 {
		return
	}
	lang := s.currentLang()
	if failed == 0 {
		s.emit(EventToast, fmt.Sprintf(msg(lang, "已发给全部 %d 台设备", "Sent to all %d devices"), total))
		return
	}
	s.emit(EventToast, fmt.Sprintf(msg(lang, "%d 台成功，%d 台失败", "%d succeeded, %d failed"), okCount, failed))
}

// nextTaskID 生成一个进程内唯一的传输任务号。
func (s *Service) nextTaskID() string {
	return fmt.Sprintf("t%d", s.taskSeq.Add(1))
}

// peerDisplayName 把地址翻成设备名；手动直连的地址没有名字就原样返回。
// 内部自带加锁：调用方绝不能在持有 s.mu 时调用——Mutex 不可重入，
// 再 Lock 会当场死锁且外层 Unlock 永远执行不到（clipboard.go 踩过）。
func (s *Service) peerDisplayName(addr string) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if p, ok := s.peers[addr]; ok && p.Name != "" {
		return p.Name
	}
	return addr
}

/**
 * SendText 把一段文本（或剪贴板内容）发给对方。
 *
 * 实现上仍然走文件通道：内容写进临时文件，标记 Text=true，
 * 接收端读到后会投进剪贴板而不是落盘。这样不必为「发一段话」再造一条协议，
 * 而且断点续传、校验、进度全部自动复用。
 */
func (s *Service) SendText(addr, text, fingerprint string) error {
	text = strings.TrimRight(text, "\n")
	if strings.TrimSpace(text) == "" {
		return errCode(ErrCodeTextEmpty)
	}
	if len(text) > 1<<20 {
		return errCode(ErrCodeTextTooLong)
	}
	// 忙碌门禁：与 sendTo 同一套 beginSend/endSend。没有它，批次传输进行中
	// 点「发文本」或按热键会起第二笔并发传输，进度事件互相覆盖——
	// 正是 sendTo 当年修掉的那个 bug 从另一条路径又漏了进来。
	if !s.beginSend() {
		return errCode(ErrCodeBusy)
	}
	name := fmt.Sprintf("剪贴板-%s.txt", time.Now().Format("20060102-150405"))
	tmp := filepath.Join(os.TempDir(), "yankdrop-text-"+newRecordID()+".txt")
	if err := os.WriteFile(tmp, []byte(text), 0o600); err != nil {
		return fmt.Errorf("准备文本失败：%w", err)
	}

	// 临时文件延时清理：只用于喂数据流，没有保留价值。
	crash.Guard("text-tmp-cleanup", func() {
		time.Sleep(10 * time.Minute)
		_ = os.Remove(tmp)
	})

	info, err := os.Stat(tmp)
	if err != nil {
		return err
	}
	entries := []transfer.FileEntry{{Name: name, Path: tmp, Size: info.Size(), Text: true}}

	s.mu.Lock()
	self := s.settings.DeviceName
	passphrase := s.settings.TransferPassphrase
	base := s.ensureCtx()
	s.lastPeer = addr
	s.mu.Unlock()

	// 手动直连的地址没有 mDNS 广播的指纹时，退化为「地址簿里记住的那个」：
	// 与 sendTo 完全同一套 TOFU 语义——第一次连没有可信来源，之后每次都核对。
	manual := fingerprint == ""
	if manual {
		fingerprint = peekBookmarkFingerprint(addr)
	}

	ctx, cancel := context.WithCancel(base)
	h := s.addActive(cancel)
	taskID := s.nextTaskID()
	peer := s.peerDisplayName(addr)

	crash.Guard("send-text", func() {
		defer s.endSend()
		defer s.dropActive(h)
		defer cancel()
		s.emit(EventTransferStart, StartDTO{
			TaskID: taskID, Direction: "send", Peer: addr, PeerName: peer,
			FileCount: 1, TotalBytes: int64(len(text)), Text: true,
		})
		res, err := transfer.SendWithOptions(ctx, addr, entries, transfer.SendOptions{
			ExpectedFingerprint: fingerprint, FromName: self, Passphrase: passphrase,
		}, s.progressEmitter(taskID, "send", peer, 1))

		// TOFU：手动直连成功后记住对端指纹，写盘失败要告警（见 sendTo 同路径）。
		if err == nil && manual && res.PeerFingerprint != "" {
			if bmErr := s.BookmarkAddr(addr, "", res.PeerFingerprint); bmErr != nil {
				s.emit(EventToast, msg(s.currentLang(),
					"警告：设备指纹未能写入地址簿，下次直连将无法校验这台设备：",
					"Warning: couldn't save the peer fingerprint — identity checks for this address will be skipped next time: ")+bmErr.Error())
			}
		}

		dto := ResultDTO{
			TaskID: taskID, OK: err == nil, Mode: "lan", Direction: "send", FileCount: 1,
			TotalBytes: res.TotalBytes, DurationMS: res.Duration.Milliseconds(),
			Verified: res.Verified, PeerName: peer,
		}
		if err != nil {
			dto.Error = localizeTransferErr(err).Error()
		}
		s.emit(EventTransferDone, dto)
		_ = appendHistory(HistoryDTO{
			Time: time.Now().Unix(), Direction: "send", Peer: peer,
			FileName: "文本 · " + name, FileCount: 1, TotalBytes: int64(len(text)),
			Verified: res.Verified, OK: err == nil, Error: dto.Error, Paths: []string{tmp},
		})
		s.emit(EventRecordsChanged, nil)
	})
	return nil
}

/**
 * SendClipboardToLastPeer 把剪贴板内容发给「上次那台设备」。
 *
 * 全局热键（默认 CmdOrCtrl+Shift+V）的落点：复制一段配置、一个链接、
 * 一个验证码 → 按一次组合键就到了对方剪贴板里。没有上次目标时把主窗口
 * 叫到前台，让用户先选一台，而不是静默失败。
 */
func (s *Service) SendClipboardToLastPeer() error {
	if s.app == nil {
		return errCode(ErrCodeNotReady)
	}
	text, ok := s.app.Clipboard.Text()
	if !ok || strings.TrimSpace(text) == "" {
		s.emit(EventToast, msg(s.currentLang(), "剪贴板里没有文本", "Your clipboard has no text"))
		return errCode(ErrCodeTextEmpty)
	}
	s.mu.Lock()
	peer := s.lastPeer
	fp := ""
	if p, ok := s.peers[peer]; ok {
		fp = p.Fingerprint
	}
	s.mu.Unlock()
	if peer == "" {
		s.ShowMainWindow()
		s.emit(EventToast, msg(s.currentLang(), "先选一台设备，之后热键会记住它", "Pick a device first — the shortcut remembers it"))
		return errCode(ErrCodeNoTarget)
	}
	return s.SendText(peer, text, fp)
}

// SendInstaller 把本机的安装包 zip 直传给指定设备（「发他新版 / 邀请同事」的离线路径）。
func (s *Service) SendInstaller(addr string) error {
	if addr == "" {
		return errCode(ErrCodeNoTarget)
	}
	installer, err := s.FindInstaller()
	if err != nil {
		return err
	}
	// 版本守卫：本地包和本机版本不一致（典型是 Downloads 里躺着一份旧 zip）
	// 时拒绝直传——发旧版出去，版本碎片治理就变成碎片制造机。
	// 前端把 installer-stale 翻译出来，引导用下载页。
	if !installer.VersionMatch {
		return errCodeDetail(ErrCodeInstallerStale, fmt.Sprintf(
			"local installer is v%s, current is v%s; use the download page instead",
			installer.Version, CurrentVersion))
	}
	s.emit(EventToast, msg(s.currentLang(), "正在把安装包发给对方：", "Sending the installer: ")+installer.Name)
	// 与普通发送完全同一条路径（含 start 事件 / 进度 / 历史）。
	// 旧版这里自己复制了一遍节流逻辑，结果是进度卡片不出现、速率显示 NaN。
	return s.sendTo([]string{addr}, []FileDTO{{
		Name: installer.Name, Path: installer.Path, Size: installer.Size,
	}}, nil, "")
}

/**
 * SendInstallerToAll 把安装包直传给所有版本落后的设备。
 *
 * 「发他新版」本来是**逐台**触发的：设备卡上点一下，推给那一台。
 * 但版本碎片治理的真实场景是「这一层楼里有十几台都在旧版本」——
 * 逐台点十几次没人愿意做，于是这项治理实际上没落地。
 *
 * 谁该被推：协议不兼容的（Compatible=false）一定要推；协议兼容但
 * app 版本落后的也推——老版本可能缺少某些能力（比如不支持选择性接收）。
 *
 * 返回成功入队的台数；实际传输结果通过 transfer:start/progress/done 事件推送。
 */
func (s *Service) SendInstallerToAll() (InstallerBatchDTO, error) {
	installer, err := s.FindInstaller()
	if err != nil {
		return InstallerBatchDTO{}, err
	}
	// 与 SendInstaller 同一条版本守卫：批量往十几台设备推旧包，危害更大。
	if !installer.VersionMatch {
		return InstallerBatchDTO{}, errCodeDetail(ErrCodeInstallerStale, fmt.Sprintf(
			"local installer is v%s, current is v%s; use the download page instead",
			installer.Version, CurrentVersion))
	}
	self := CurrentVersion

	s.mu.Lock()
	peers := make([]PeerDTO, 0, len(s.peers))
	for _, p := range s.peers {
		peers = append(peers, p)
	}
	s.mu.Unlock()

	targets := installerTargets(peers, self)
	if len(targets) == 0 {
		return InstallerBatchDTO{}, errCode(ErrCodeNothing)
	}

	files := []FileDTO{{Name: installer.Name, Path: installer.Path, Size: installer.Size}}
	addrs := make([]string, 0, len(targets))
	fps := make(map[string]string, len(targets))
	for _, p := range targets {
		addrs = append(addrs, p.Addr)
		if p.Fingerprint != "" {
			fps[p.Addr] = p.Fingerprint
		}
	}
	if err := s.sendTo(addrs, files, fps, ""); err != nil {
		return InstallerBatchDTO{}, err
	}
	return InstallerBatchDTO{Queued: len(addrs)}, nil
}

func installerTargets(peers []PeerDTO, self string) []PeerDTO {
	targets := make([]PeerDTO, 0, len(peers))
	seen := make(map[string]struct{}, len(peers))
	for _, p := range peers {
		addr := strings.TrimSpace(p.Addr)
		if addr == "" {
			addr = strings.TrimSpace(p.ID)
		}
		if addr == "" {
			continue
		}
		if _, ok := seen[addr]; ok {
			continue
		}
		seen[addr] = struct{}{}
		p.Addr = addr
		if !p.Compatible || (p.AppVersion != "" && compareVersion(p.AppVersion, self) < 0) {
			targets = append(targets, p)
		}
	}
	return targets
}

/**
 * progressEmitter 生成一个「同一条传输共用」的进度节流器。
 *
 * 抽出来的原因：原先 SendFiles / SendInstaller 各自抄了一份 120ms 节流 + 速率计算，
 * 其中一份漏了 rate 字段，前端就显示 NaN B/s。现在只有一份实现。
 */
func (s *Service) progressEmitter(taskID, direction, peerName string, fileCount int) func(transfer.Progress) {
	var lastEmit time.Time
	var lastBytes int64
	return func(p transfer.Progress) {
		now := time.Now()
		if now.Sub(lastEmit) < 120*time.Millisecond && p.BytesDone != p.BytesTotal {
			return
		}
		rate := 0.0
		if dt := now.Sub(lastEmit).Seconds(); dt > 0 && !lastEmit.IsZero() {
			rate = float64(p.BytesDone-lastBytes) / dt
		}
		lastEmit, lastBytes = now, p.BytesDone
		pct := 0.0
		if p.BytesTotal > 0 {
			pct = float64(p.BytesDone) / float64(p.BytesTotal) * 100
		}
		if pct > 100 {
			pct = 100
		}
		s.submitProgress(ProgressDTO{
			TaskID: taskID, PeerName: peerName, Verifying: p.Verifying,
			FileName: p.FileName, BytesDone: p.BytesDone, BytesTotal: p.BytesTotal,
			Percent: pct, Rate: rate, Direction: direction, FileCount: fileCount,
		})
	}
}

/* ───────────────────────── 接收 ───────────────────────── */

// StartReceive 启动接收端：在后台监听 QUIC + 广播 mDNS，状态通过 receive:state 事件推送。
//
// 与旧版的差别：accept 循环不再「收完一笔再 accept 下一笔」，而是每笔连接一个
// goroutine + 容量为 1 的信号量。第二台设备来的时候立刻回「我正忙」，
// 而不是让它排在 Accept 队列里干等——对端 5 秒拿不到 resume 就会退化成
// 「无续传、无确认」硬灌，大文件时看起来完全像卡死。
func (s *Service) StartReceive() error {
	s.mu.Lock()
	if s.receiving {
		s.mu.Unlock()
		return nil
	}
	ctx, cancel := context.WithCancel(s.ensureCtx())
	done := make(chan struct{})
	s.recvCancel = cancel
	s.recvDone = done
	s.receiving = true
	name := s.settings.DeviceName
	dest := s.settings.DestDir
	port := s.settings.ListenPort
	preferred := s.settings.PreferredInterface
	maxConc := s.settings.MaxConcurrentRecv
	s.mu.Unlock()
	if maxConc < 1 {
		maxConc = 1 // 0/负值按「单笔」处理：保守默认，语义见 SettingsDTO.MaxConcurrentRecv
	}

	crash.Guard("receive-loop", func() {
		// done 最后关闭：StopReceive 靠它确认「监听已关、在途连接已收尾」，
		// 否则紧接着的 StartReceive 会撞 EADDRINUSE。
		defer close(done)

		addr := ":0"
		if port > 0 {
			addr = fmt.Sprintf(":%d", port)
		}
		server, err := listenWithRetry(addr, port > 0)
		if err != nil {
			slog.Error("接收监听失败", "port", port, "err", err)
			s.emit(EventToast, msg(s.currentLang(), "无法启动接收：", "Couldn't start the receiver: ")+err.Error())
			s.setReceiving(false)
			return
		}

		actualPort := portFromAddr(server.Addr())
		instance := fmt.Sprintf("%s-%d", sanitizeInstance(name), actualPort)
		// 广播时带上聊天端口（chat.go 里的常驻监听）：
		// 对端据此知道「这台设备支持聊天」以及往哪个端口发消息。
		s.mu.Lock()
		chatPort := s.chatPort
		s.mu.Unlock()
		adv, err := discovery.AdvertiseChat(instance, name, actualPort, chatPort, transfer.CertificateFingerprint())
		if err != nil {
			_ = server.Close()
			slog.Error("mDNS 广播失败", "port", actualPort, "err", err)
			s.emit(EventToast, msg(s.currentLang(), "无法广播自己：", "Couldn't announce this device: ")+err.Error())
			s.setReceiving(false)
			return
		}
		defer adv.Stop()

		if err := os.MkdirAll(dest, 0o755); err != nil {
			_ = server.Close()
			slog.Error("接收目录不可用", "err", err)
			s.emit(EventToast, msg(s.currentLang(), "接收目录不可用：", "Receive folder is unusable: ")+err.Error())
			s.setReceiving(false)
			return
		}

		// 用默认路由法/用户指定网卡选 IP，避免 Docker/WSL/VPN 虚拟网卡
		// 让「复制连接信息」给出对方连不上的地址。
		ip, iface := selectLANIP(preferred)
		s.setRecvState(ReceiveStateDTO{
			Active: true, DeviceName: name, IP: ip, Port: actualPort, Dest: dest,
			InterfaceName: iface, Message: "正在等人投递",
			Fingerprint: transfer.ShortFingerprint(transfer.CertificateFingerprint()),
		})
		slog.Info("接收端就绪", "port", actualPort, "maxConcurrent", maxConc)

		// 清掉上次中断留下的、已经不会再续传的临时文件（后台进行，不挡首屏）。
		crash.Guard("clean-stale-parts", func() { cleanStaleParts(dest) })

		var wg sync.WaitGroup
		// 并发接收的容量来自设置（默认 1）。满员时立刻回「忙」，
		// 对端 5 秒拿不到 resume 就会退化成硬灌——所以宁可拒，也不排队。
		busy := make(chan struct{}, maxConc)

		// done 关闭前必须等所有在途连接收尾；顺序见 defer 栈（LIFO）。
		defer wg.Wait()
		defer func() { _ = server.Close() }()

		for {
			conn, accErr := server.Accept(ctx)
			if accErr != nil {
				if ctx.Err() != nil {
					return
				}
				slog.Warn("接收 Accept 失败", "err", accErr)
				s.emit(EventToast, msg(s.currentLang(), "接收出错：", "Receive error: ")+accErr.Error())
				// Accept 在监听正常时不该失败；给它 100ms 避免错误路径空转。
				select {
				case <-ctx.Done():
					return
				case <-time.After(100 * time.Millisecond):
				}
				continue
			}

			select {
			case busy <- struct{}{}:
			default:
				/**
				 * 已有一笔在收：立刻告诉对端「我忙」，别让它干等。
				 *
				 * 同时在本机弹一条提示——旧版只有发送方知道被拒了，接收方
				 * 完全无感。用户事后问「他刚说发了，我怎么没收到」时，
				 * 界面上至少留下过一句「谁试过、被请去重试」。
				 */
				crash.Guard("reject-busy", func() {
					lang := s.currentLang()
					peer := conn.RejectBusy(ctx, msg(lang,
						"对方正在接收另一笔传输，请稍后再发",
						"This device is receiving another transfer — try again in a moment"))
					conn.Close()
					if peer == "" {
						peer = msg(lang, "有人", "Someone")
					}
					s.emit(EventToast, fmt.Sprintf(msg(lang,
						"「%s」想发东西给你，但你正在接收另一笔，已请对方稍后重试",
						"%s tried to send while you were receiving another transfer — asked them to retry"),
						peer))
				})
				continue
			}

			wg.Add(1)
			crash.Guard("receive-conn", func() {
				defer wg.Done()
				defer func() { <-busy }()
				defer conn.Close()
				s.handleReceiveConn(ctx, conn, dest)
			})
		}
	})
	return nil
}

/**
 * listenWithRetry 在固定端口被占用时短暂重试。
 *
 * 两种真实场景都会撞上同一个窗口：升级换版时新进程比旧进程晚一步释放监听；
 * 用户快速连点「接收」开关时，上一个监听还在内核里收尾。这些都不是「端口真被
 * 别的程序占了」，但用户看到的都是同一句 EADDRINUSE。
 *
 * 只在指定了固定端口时重试（addr=":0" 由系统分配，不存在占用）；
 * 累计等待约 1.2 秒，真的被占用时也不会让界面卡太久。
 */
func listenWithRetry(addr string, fixed bool) (*transfer.Server, error) {
	srv, err := transfer.Listen(addr)
	if err == nil || !fixed {
		return srv, err
	}
	for i := 1; i <= 3; i++ {
		time.Sleep(time.Duration(120*i) * time.Millisecond)
		if srv, err = transfer.Listen(addr); err == nil {
			return srv, nil
		}
	}
	return nil, err
}

// handleReceiveConn 处理一笔收到的传输：事件、通知、记录（成功与失败都记）。
// 失败也入历史是这一轮修的指标 bug：旧版只在成功时 appendHistory，
// 于是「成功率」只统计了发送失败，接收失败全被吞掉，数字永远偏高。
func (s *Service) handleReceiveConn(parent context.Context, conn *transfer.Conn, dest string) {
	taskID := s.nextTaskID()
	// 每笔接收单独一个 ctx：这样「取消这一笔」不会连接收端一起停掉。
	tctx, tcancel := context.WithCancel(parent)
	h := s.addActive(tcancel)
	defer s.dropActive(h)
	defer tcancel()

	opts := s.receiveOptions(dest)
	/**
	 * start 事件改由协议层在「清单校验通过」时回调。
	 *
	 * 好处有两个：任务行一出现就带着真实的文件数与总字节（不必先显示
	 * 「准备中…」再跳），以及探测连接（ctrlPing）根本走不到这一步——
	 * 界面上不会为一次「测试连接」闪出一条假任务。
	 */
	started := false
	// quotaRelease 在配额启用时由 OnStart 设置，收尾统一释放。
	var quotaRelease func()
	defer func() {
		if quotaRelease != nil {
			quotaRelease()
		}
	}()
	/**
	 * 哑连接看门狗：握手后不开流（也不发清单）的连接不能无限占住接收槽。
	 *
	 * QUIC 的 keepalive（20s）会让这种连接永远不过空闲超时，而接收槽
	 * 是从 Accept 一直握到 ReceiveWithOptions 返回的——一台故障设备
	 * （或蓄意的资源耗尽）就能让所有真实发送方被拒「对方忙」。
	 * 正常传输几百毫秒内就会读到清单并触发 OnStart，30 秒的余量
	 * 只会命中真正的哑连接。超时后取消这一笔，槽位随即释放。
	 */
	watchdog := time.AfterFunc(30*time.Second, func() { tcancel() })

	opts.OnStart = func(fileCount int, totalBytes int64) {
		started = true
		watchdog.Stop() // 清单到了：哑连接看门狗解除
		// 配额预留：这一批「已批准未落账」的字节从此计入判断，
		// 并发接收的第二笔会看到它，不再双读同一个旧值（TOCTOU）。
		if totalBytes > 0 {
			quotaRelease = s.reserveQuota(taskID, totalBytes)
		}
		s.emit(EventTransferStart, StartDTO{
			TaskID: taskID, Direction: "recv", FileCount: fileCount, TotalBytes: totalBytes,
		})
	}

	// 对端名要等 manifest 才拿得到，进度事件先不带；done 事件会补上。
	res, err := conn.ReceiveWithOptions(tctx, dest, opts,
		s.progressEmitter(taskID, "recv", "", 0))
	watchdog.Stop()

	// 探测连接：不写历史、不弹提示、不发事件。
	if errors.Is(err, transfer.ErrProbe) {
		return
	}

	if !started {
		/**
		 * 清单都没读到：哑连接（被看门狗取消）或发送方在握手后立刻消失。
		 *
		 * 这里绝不能发 done——start 从来没发过，事件流的约定是
		 * 「每个 start 有且只有一个收尾」，凭空发 done 会让前端闪出一条
		 * 没头没尾的「已取消」任务行。写一条 debug 级日志即可。
		 */
		slog.Debug("接收连接未进入传输阶段", "task", taskID, "err", err)
		return
	}

	if err != nil {
		if errors.Is(err, context.Canceled) {
			/**
			 * 取消有两种来源，但**都要发 done**。
			 *
			 * 用户点「取消」→ 只取消这一笔；用户关掉接收开关 → 连 parent 一起取消。
			 * 旧版在第二种情况下直接 return，前端那条任务行就永远停在「进行中」，
			 * 点「全部取消」还会提示「没有进行中的传输」——两个地方互相矛盾。
			 * 事件流的责任是「每个 start 都有且只有一个收尾」，这里不能例外。
			 */
			s.emit(EventTransferDone, ResultDTO{
				TaskID: taskID, OK: false, Direction: "recv",
				Error: errCode(ErrCodeCanceled).Error(), Dest: dest,
				PeerName: res.PeerName,
			})
			return
		}
		if errors.Is(err, transfer.ErrRejected) {
			// 用户点「拒绝」不是故障，不该弹错误提示，但要在历史里留痕，
			// 否则「拒过谁」这件事在界面上完全消失。
			s.emit(EventTransferDone, ResultDTO{
				TaskID: taskID, OK: false, Direction: "recv",
				Error: errCode(ErrCodePeerRejected).Error(), Dest: dest,
				PeerName: res.PeerName,
			})
			s.emit(EventToast, msg(s.currentLang(), "已拒收这次投递", "Declined this drop"))
			_ = appendHistory(HistoryDTO{
				Time: time.Now().Unix(), Direction: "recv",
				Peer:     peerLabel(res.PeerName, res.PeerFingerprint),
				FileName: "已拒收", TotalBytes: res.TotalBytes,
				OK: false, Error: errCode(ErrCodePeerRejected).Error(),
				Dest: dest, PeerFingerprint: res.PeerFingerprint,
			})
			s.emit(EventRecordsChanged, nil)
			return
		}

		s.emit(EventTransferDone, ResultDTO{
			TaskID: taskID, OK: false, Direction: "recv",
			Error: localizeTransferErr(err).Error(), Dest: dest,
			PeerName: res.PeerName,
		})
		s.emit(EventToast, msg(s.currentLang(), "这次没收成：", "Couldn't receive: ")+err.Error())
		_ = appendHistory(HistoryDTO{
			Time: time.Now().Unix(), Direction: "recv",
			Peer:     peerLabel(res.PeerName, res.PeerFingerprint),
			FileName: "接收失败", FileCount: res.FileCount, TotalBytes: res.TotalBytes,
			OK: false, Error: err.Error(),
			Dest: dest, PeerFingerprint: res.PeerFingerprint,
		})
		s.emit(EventRecordsChanged, nil)
		return
	}

	textOnly := len(res.SavedPaths) == 0 && len(res.Texts) > 0
	s.emit(EventTransferDone, ResultDTO{
		TaskID: taskID, OK: true, Mode: "lan", Direction: "recv", FileCount: res.FileCount,
		TotalBytes: res.TotalBytes, DurationMS: res.Duration.Milliseconds(),
		Verified: res.Verified, Texts: res.Texts, Dest: dest,
		PeerName: res.PeerName,
	})
	s.notifyIncoming(res.FileCount, firstSavedName(res.SavedPaths), dest, res.PeerName, textOnly, res.Texts)

	// 「收完自动打开收件目录」：设置里打开后，到件即弹目录，省掉「去哪找」。
	if !textOnly && s.openFolderOnReceive() {
		openInFileManager(dest)
	}

	fileName := firstSavedName(res.SavedPaths)
	if textOnly {
		fileName = "剪贴板文本"
	} else if res.FileCount > 1 {
		fileName = fmt.Sprintf("%s 等 %d 个文件", fileName, res.FileCount)
	}
	_ = appendHistory(HistoryDTO{
		Time:            time.Now().Unix(),
		Direction:       "recv",
		Peer:            peerLabel(res.PeerName, res.PeerFingerprint),
		FileName:        fileName,
		FileCount:       res.FileCount,
		TotalBytes:      res.TotalBytes,
		DurationMS:      res.Duration.Milliseconds(),
		Verified:        res.Verified,
		OK:              true,
		Dest:            dest,
		Paths:           res.SavedPaths,
		PeerFingerprint: res.PeerFingerprint,
	})
	s.emit(EventRecordsChanged, nil)
	s.refreshTrayRecent()
}

// receiveOptions 按当前设置组装一次接收的配置（每笔都读，改设置立刻生效）。
// receiveDest 返回当前配置的收件目录（供空间检查等只读用途）。
func (s *Service) receiveDest() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.settings.DestDir
}

func (s *Service) receiveOptions(dest string) transfer.ReceiveOptions {
	s.mu.Lock()
	policy := s.settings.ConflictPolicy
	maxMB := s.settings.MaxReceiveMB
	requireConfirm := s.settings.RequireConfirm
	trustedOnly := s.settings.TrustedOnly
	quotaMB := s.settings.DailyQuotaMB
	perDeviceDir := s.settings.PerDeviceDir
	dedup := s.settings.DedupOnReceive
	passphrase := s.settings.TransferPassphrase
	rules := s.settings.AutoRules
	lang := normalizeLanguage(s.settings.Language)
	s.mu.Unlock()

	limit := int64(maxMB) * 1024 * 1024
	reject := ""
	if quotaMB > 0 {
		/**
		 * 每日配额是「单批上限」的兜底：后者发 10 批就能绕过。
		 *
		 * 这里最容易写错的地方是「用尽」的表达：如果算出剩余 0 就把 MaxBytes
		 * 设成 0，而 0 在协议里的意思是「不限」，配额会瞬间变成永远不拦。
		 * 所以「用尽」必须走独立的 RejectReason，宁可多一个字段。
		 */
		// 预留也要减掉：并发接收时另一笔「已批准未落账」的字节同样占额度，
		// 否则两笔同时起，都按「历史里还没有记录」算，配额被并发绕过。
		remain := int64(quotaMB)*1024*1024 - receivedToday() - s.reservedQuotaBytes()
		switch {
		case remain <= 0:
			reject = msg(lang,
				"今天的接收额度已经用完了，明天再试，或在设置里调高「每日接收上限」",
				"Today's receive cap is used up — try again tomorrow or raise the daily cap in settings")
			// 同时把上限压到 1 字节：万一拒收帧没送到对端，也绝不会真的落盘。
			limit = 1
		case limit == 0 || remain < limit:
			limit = remain
		}
	}

	opts := transfer.ReceiveOptions{
		ConflictPolicy: transfer.ConflictPolicy(policy),
		MaxBytes:       limit,
		RejectReason:   reject,
		Dedup:          dedup,
		Passphrase:     passphrase,
		FreeSpace:      func() int64 { return freeSpace(dest) },
		OnText: func(text string) {
			// 文本直接进剪贴板：这是「发一句话给旁边同事」最自然的落点，
			// 比在收件目录里堆一堆 clip-xxx.txt 有用得多。
			if s.app != nil {
				s.app.Clipboard.SetText(text)
			}
			s.emit(EventToast, msg(lang, "收到一段文本，已放进剪贴板", "Got a text snippet — copied to your clipboard"))
		},
		/**
		 * 剪贴板取回：只对白名单设备放行。
		 *
		 * 剪贴板里可能躺着密码、验证码、没发出去的草稿——把它交给
		 * 「同网段任何一台设备」是过分慷慨的。指纹来自 TLS 层不可伪造，
		 * 白名单里的设备都是用户显式「记住」过的；不在名单里一律拒绝，
		 * 发起端会看到明确的「对方拒绝了这次取回」。
		 */
		OnClipRequest: func(peerFingerprint string) string {
			if !isTrusted(peerFingerprint) || s.app == nil {
				slog.Info("剪贴板取回被拒绝（对端不在白名单）", "fp", transfer.ShortFingerprint(peerFingerprint))
				return ""
			}
			text, ok := s.app.Clipboard.Text()
			if !ok || strings.TrimSpace(text) == "" {
				return ""
			}
			s.emit(EventToast, msg(lang, "已把剪贴板内容发给受信任的设备", "Clipboard shared with a trusted device"))
			return text
		},
	}

	// 只在真的需要判断时才挂 Decide：挂上就意味着 resume 帧带 await=ask，
	// 发送端要多等一个来回。不需要确认时不该付这笔延迟。
	//
	// 规则（autoRules）也算「需要判断」：哪怕不弹窗，也要先算一遍
	// 「该不该自动接受」。挂上 DecideFiles 后，规则命中就立刻回，
	// 发送端只多等一个来回（毫秒级），换来的是「该问的才问」。
	rulesOn := rules.Enabled && (rules.TrustedAutoAccept || rules.BlockText ||
		strings.TrimSpace(rules.AutoAcceptExts) != "" || strings.TrimSpace(rules.AutoRejectExts) != "")
	if requireConfirm || trustedOnly || rulesOn {
		opts.DecideFiles = func(dctx context.Context, offer transfer.Offer) transfer.Decision {
			trusted := isTrusted(offer.PeerFingerprint)
			if trustedOnly && !trusted {
				s.emit(EventToast, fmt.Sprintf(msg(lang,
					"只接受已信任设备，已拒收来自「%s」的投递",
					"Only trusted devices are accepted — declined a drop from \"%s\""), offerName(offer)))
				return transfer.Decision{Accept: false}
			}
			// 规则判定：命中就自动决定，不弹窗。
			if rulesOn {
				if d, decided := evaluateAutoRules(rules, offer, trusted); decided {
					return d
				}
			}
			if !requireConfirm || trusted {
				return transfer.Decision{Accept: true}
			}
			return s.askIncoming(dctx, offer)
		}
	}

	// 按设备分目录：用 TLS 指纹短码（稳定、不可伪造）作主标识，附清洗后的
	// 自称名便于人读。整段再过一遍 safeDirName，杜绝 ../ 与盘符穿越。
	if perDeviceDir {
		opts.DestDir = func(peerFP, peerName string) string {
			code := transfer.ShortFingerprint(peerFP)
			if code == "" {
				code = "unknown"
			}
			name := safeDirName(peerName)
			if name != "" {
				return code + "_" + name
			}
			return code
		}
	}
	return opts
}

// safeDirName 把对端自称名清洗成可作单个目录名的安全字符串：
// 去掉路径分隔符与盘符、丢弃 . / .. 段、替换 Windows 非法字符、限长。
// 它只产出「一段」名字（不含路径分隔符），因此无法越出收件根目录。
func safeDirName(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	raw = strings.ReplaceAll(raw, "\\", "/")
	// 只取最后一段，顺带挡掉 ../ 之类的路径穿越
	if i := strings.LastIndex(raw, "/"); i >= 0 {
		raw = raw[i+1:]
	}
	b := []rune(raw)
	for i, r := range b {
		switch {
		case r < 0x20, r == '/' || r == '\\' || r == ':' || r == '*' || r == '?' || r == '"' || r == '<' || r == '>' || r == '|':
			b[i] = '_'
		}
	}
	out := strings.Trim(strings.TrimSpace(string(b)), ". ")
	if len([]rune(out)) > 40 {
		out = string([]rune(out)[:40])
	}
	return out
}

// offerName 给「谁发来的」一个兜底名字，避免提示里出现空引号。
func offerName(offer transfer.Offer) string {
	if strings.TrimSpace(offer.PeerName) != "" {
		return offer.PeerName
	}
	return transfer.ShortFingerprint(offer.PeerFingerprint)
}

func incomingFileDTOs(offer transfer.Offer) []IncomingFileDTO {
	entries := make([]IncomingFileDTO, 0, len(offer.Entries))
	for _, e := range offer.Entries {
		entries = append(entries, IncomingFileDTO{
			Index: e.Index, Name: e.Name, Size: e.Size,
			Text: offer.HasText && len(offer.Entries) == 1,
		})
	}
	return entries
}

// askIncoming 弹出「接不接」的确认，阻塞到用户决定或超时。
//
// 返回完整的决策：除了接不接，还带上「接哪几个」。
// 「我只要那个 PDF」是很常见的意图，凑不齐完整清单就做不到。
func (s *Service) askIncoming(ctx context.Context, offer transfer.Offer) transfer.Decision {
	id := newRecordID()
	ch := make(chan transfer.Decision, 1)

	s.mu.Lock()
	if s.pending != nil {
		/**
		 * 已有一个投递在等用户决定：明确拒掉这一个，而不是顶掉上一个。
		 *
		 * pending 是单槽。旧版直接覆盖会让前一个请求的 ch 永远等不到回答，
		 * 发送方干等 2 分钟后被静默拒收——两头都不知道发生过什么。
		 * 多槽排队会牵动前端弹层交互，先把「顶掉」改成「明确拒绝」：
		 * 本机弹一句提示，发送方得到拒收结论，可以稍后重发。
		 */
		s.mu.Unlock()
		s.emit(EventToast, msg(s.currentLang(),
			"已拒收来自「"+offerName(offer)+"」的投递：另一个投递请求正在等你确认",
			"Declined a drop from \""+offerName(offer)+"\": another request is waiting for your answer"))
		return transfer.Decision{Accept: false}
	}
	s.pending = &pendingIncoming{id: id, peerName: offer.PeerName, peerFP: offer.PeerFingerprint, ch: ch}
	base := s.ensureCtx() // ctx 由 ctxMu 保护，持 s.mu 时读它必须走这里
	s.mu.Unlock()

	defer func() {
		s.mu.Lock()
		if s.pending != nil && s.pending.id == id {
			s.pending = nil
		}
		s.mu.Unlock()
	}()

	name := offer.PeerName
	if name == "" {
		name = "一台设备"
	}
	entries := incomingFileDTOs(offer)
	s.emit(EventIncoming, IncomingDTO{
		ID: id, PeerName: name, PeerFingerprint: offer.PeerFingerprint,
		ShortCode: transfer.ShortFingerprint(offer.PeerFingerprint),
		FileCount: offer.FileCount, TotalBytes: offer.TotalBytes,
		Files: offer.Files, HasText: offer.HasText,
		ExpiresIn: int(incomingTimeout / time.Second),
		Entries:   entries,
		Note:      offer.Note,
		// 空间余量给界面：装不下时该在这里就说清楚，
		// 而不是等传到 90% 才在对方那边磁盘满。
		FreeBytes:   freeSpace(s.receiveDest()),
		PickCapable: offer.PickCapable,
	})

	timer := time.NewTimer(incomingTimeout)
	defer timer.Stop()

	select {
	case d := <-ch:
		return d
	case <-timer.C:
		s.emit(EventIncomingCanceled, id)
		s.emit(EventToast, msg(s.currentLang(), "投递请求超时，已自动拒收", "The send request timed out and was declined"))
		return transfer.Decision{Accept: false}
	case <-base.Done():
		s.emit(EventIncomingCanceled, id)
		return transfer.Decision{Accept: false}
	case <-ctx.Done():
		s.emit(EventIncomingCanceled, id)
		return transfer.Decision{Accept: false}
	}
}

/**
 * RespondIncoming 是前端的「接受 / 拒绝」按钮。
 *
 * remember 为 true 且接受时，把对端指纹写进白名单，之后同一台设备不再询问。
 *
 * picked 是用户勾选的文件序号（空 = 全要）。只在对方声明支持选择性接收时
 * 才有意义；对方是老版本时这一段会被忽略（协议层负责退回全收）。
 */
func (s *Service) RespondIncoming(id string, accept bool, remember bool, picked []int) error {
	s.mu.Lock()
	p := s.pending
	if p == nil || (id != "" && p.id != id) {
		s.mu.Unlock()
		return errCodeDetail(ErrCodeNotReady, "incoming expired")
	}
	s.pending = nil
	s.mu.Unlock()

	select {
	case p.ch <- transfer.Decision{Accept: accept, Picked: picked}:
	default:
		return errCodeDetail(ErrCodeBusy, "incoming already handled")
	}

	if accept && remember && p.peerFP != "" {
		if err := addTrusted(p.peerFP, p.peerName); err != nil {
			return fmt.Errorf("已接收，但记住设备失败：%w", err)
		}
		s.emit(EventToast, msg(s.currentLang(), "已记住这台设备，下次不再询问", "Device remembered — won't ask again"))
	}
	return nil
}

// StopReceive 停止接收。
//
// 与旧版的关键区别：**等监听真正关闭再返回**。旧版只 cancel 就返回，
// 上层紧接着 StartReceive（改端口、快速连点开关）会撞 EADDRINUSE，
// 靠 SetSettings 里的 sleep 120ms 兜着，属于赌时序。
func (s *Service) StopReceive() {
	s.mu.Lock()
	cancel := s.recvCancel
	done := s.recvDone
	s.recvCancel = nil
	s.recvDone = nil
	s.receiving = false
	s.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	s.setRecvState(ReceiveStateDTO{Active: false, Message: "已停止接收"})

	if done != nil {
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			// 兜底：某笔传输卡在不会响应的对端上。监听已由 cancel 触发关闭，
			// 这里不再阻塞调用方。
		}
	}
}

func (s *Service) setReceiving(v bool) {
	s.mu.Lock()
	s.receiving = v
	s.mu.Unlock()
}

// setRecvState 记住并广播接收状态。
func (s *Service) setRecvState(st ReceiveStateDTO) {
	s.mu.Lock()
	s.lastRecv = st
	s.mu.Unlock()
	s.emit(EventReceiveState, st)
	s.syncTrayReceive(st.Active)
}

// GetReceiveState 返回当前接收状态快照（前端首屏主动拉取，弥补事件竞态）。
func (s *Service) GetReceiveState() ReceiveStateDTO {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.lastRecv
}

/* ───────────────────────── 传输控制 ───────────────────────── */

// addActive 登记一笔可取消的传输，返回句柄（用于结束时注销）。
func (s *Service) addActive(cancel context.CancelFunc) *transferHandle {
	h := &transferHandle{cancel: cancel}
	s.mu.Lock()
	if s.active == nil {
		s.active = make(map[*transferHandle]struct{})
	}
	s.active[h] = struct{}{}
	s.mu.Unlock()
	return h
}

// dropActive 注销句柄。只删自己，绝不清空别人的——这是并发下最容易出错的地方。
func (s *Service) dropActive(h *transferHandle) {
	if h == nil {
		return
	}
	s.mu.Lock()
	delete(s.active, h)
	s.mu.Unlock()
}

// CancelTransfer 取消当前所有进行中的传输（发送批次 / 接收中的这一笔）。
func (s *Service) CancelTransfer() error {
	s.mu.Lock()
	cancels := make([]context.CancelFunc, 0, len(s.active))
	for h := range s.active {
		cancels = append(cancels, h.cancel)
	}
	s.mu.Unlock()

	if len(cancels) == 0 {
		return errCode(ErrCodeNothing)
	}
	for _, c := range cancels {
		c()
	}
	return nil
}

/* ───────────────────────── 设置 ───────────────────────── */

// GetSettings 返回当前设置。
func (s *Service) GetSettings() SettingsDTO {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.settings
}

// SetSettings 校验并保存设置：更新内存态并原子落盘，重启后仍保留。
func (s *Service) SetSettings(v SettingsDTO) error {
	// 校验要以「当前设置」为兜底，先取一份快照：直接读 s.settings 会在
	// 另一笔传输改设置时构成数据竞争（-race 下能稳定复现）。
	s.mu.Lock()
	cur := s.settings
	s.mu.Unlock()

	v.DeviceName = strings.TrimSpace(v.DeviceName)
	if v.DeviceName == "" {
		return errCode(ErrCodeNameEmpty)
	}
	if strings.TrimSpace(v.DestDir) == "" {
		v.DestDir = cur.DestDir
	}
	if !validTheme(v.Theme) {
		v.Theme = cur.Theme
	}
	if !validGlass(v.Glass) {
		v.Glass = cur.Glass
	}
	if !validConflictPolicy(v.ConflictPolicy) {
		v.ConflictPolicy = cur.ConflictPolicy
	}
	if v.ConflictPolicy == "" {
		v.ConflictPolicy = ConflictRename
	}
	if v.ListenPort < 0 || v.ListenPort > 65535 {
		return errCode(ErrCodePortInvalid)
	}
	if v.LanSharePort < 0 || v.LanSharePort > 65535 {
		return errCode(ErrCodePortInvalid)
	}
	if v.DailyQuotaMB < 0 || v.DailyQuotaMB > 1024*1024 {
		v.DailyQuotaMB = cur.DailyQuotaMB
	}
	if v.SpeedLimitMBps < 0 || v.SpeedLimitMBps > 10240 {
		v.SpeedLimitMBps = cur.SpeedLimitMBps
	}
	if v.MaxReceiveMB < 0 || v.MaxReceiveMB > 1024*1024 {
		v.MaxReceiveMB = cur.MaxReceiveMB
	}
	if v.CleanupDays < 0 || v.CleanupDays > 3650 {
		v.CleanupDays = cur.CleanupDays
	}
	// 并发接收数：0 按「单笔」语义放行（存 0 = 默认单笔），有效域 0..8。
	if v.MaxConcurrentRecv < 0 || v.MaxConcurrentRecv > 8 {
		v.MaxConcurrentRecv = cur.MaxConcurrentRecv
	}
	// 聊天保留期：0 = 永久保留，有效域 0..3650（10 年）。越界回落当前值，
	// 与其他数值类设置同一套「脏数据不能带坏内存态」的语义。
	if v.ChatRetentionDays < 0 || v.ChatRetentionDays > 3650 {
		v.ChatRetentionDays = cur.ChatRetentionDays
	}
	// 传输口令只做长度上限与空白裁剪：它是本机秘密，允许任意可见字符。
	v.TransferPassphrase = strings.TrimSpace(v.TransferPassphrase)
	if len(v.TransferPassphrase) > 128 {
		return errCodeDetail(ErrCodeNameEmpty, "passphrase too long")
	}
	// 语言：未知值回落到当前语言，空值按默认中文处理。
	// 不做 trim 之外的猜测——把 "en-US" 猜成 "en" 只会让以后加地区变麻烦。
	if !validLanguage(v.Language) {
		v.Language = normalizeLanguage(cur.Language)
	}
	v.PreferredInterface = strings.TrimSpace(v.PreferredInterface)
	// 服务地址去掉首尾空白与末尾斜杠。留空 = 纯局域网零出站。
	v.ServerURL = strings.TrimSpace(v.ServerURL)

	s.mu.Lock()
	prev := cur
	s.settings = v
	receiving := s.receiving
	s.mu.Unlock()

	// 设置变更后同步后台常驻行为：托盘/通知/开机自启。失败不阻断设置保存。
	s.applyRuntimeSettings(v)

	// 崩溃上报的开关与去向跟着设置走（ServerURL 变了，上报目标也要立刻变）
	crash.Configure(crash.Config{
		Enabled:   v.CrashReportEnabled,
		ServerURL: v.ServerURL,
		Version:   CurrentVersion,
	})

	if err := persistSettings(v); err != nil {
		return fmt.Errorf("设置已应用，但写入配置文件失败：%w", err)
	}

	// 端口或设备名变了，广播/监听都要重建，否则界面上写的地址是假的。
	// 并发接收数变了同理：信号量容量在 StartReceive 时定格，必须重建。
	// StopReceive 现在会等监听真正关闭（不再靠 sleep 赌时序）。
	if receiving && (prev.ListenPort != v.ListenPort || prev.DeviceName != v.DeviceName ||
		prev.MaxConcurrentRecv != v.MaxConcurrentRecv) {
		s.StopReceive()
		if err := s.StartReceive(); err != nil {
			s.emit(EventToast, msg(s.currentLang(), "重启接收失败：", "Couldn't restart the receiver: ")+err.Error())
		}
	}

	// 手机互传页面：开关、端口、设备名、接收目录变了都要重建（二维码里的地址会变）。
	if prev.LanShareEnabled != v.LanShareEnabled || prev.LanSharePort != v.LanSharePort ||
		prev.DeviceName != v.DeviceName || prev.DestDir != v.DestDir {
		if v.LanShareEnabled {
			_ = s.StopLanShare()
			s.mu.Lock()
			s.settings.LanShareEnabled = true
			s.mu.Unlock()
			if _, err := s.StartLanShare(); err != nil {
				s.emit(EventToast, msg(s.currentLang(), "手机互传页面重启失败：", "Couldn't restart the phone page: ")+err.Error())
			}
		} else if s.GetLanShare().Active {
			_ = s.StopLanShare()
		}
	}

	// 全局热键：开关变了才动注册表，避免每次改设置都去抢一次系统资源。
	if prev.HotkeyEnabled != v.HotkeyEnabled {
		s.syncHotkey(v.HotkeyEnabled)
	}
	// 托盘里的勾选态可能变了（手机互传/接收），重建一次菜单。
	s.refreshTrayRecent()
	return nil
}

// PickDestDir 打开原生目录选择对话框。
func (s *Service) PickDestDir() (string, error) {
	if s.app == nil {
		return "", errCode(ErrCodeNotReady)
	}
	sel, err := s.app.Dialog.OpenFile().
		SetTitle(msg(s.currentLang(), "选择接收目录", "Choose a receive folder")).
		CanChooseDirectories(true).
		CanChooseFiles(false).
		PromptForSingleSelection()
	if err != nil {
		return "", err
	}
	if sel == "" {
		return "", nil
	}
	s.mu.Lock()
	prevDest := s.settings.DestDir
	s.settings.DestDir = sel
	snapshot := s.settings
	receiving := s.receiving
	s.mu.Unlock()

	/**
	 * 换目录必须把接收端与手机页面一起重建。
	 *
	 * 接收循环在 StartReceive 时就把 dest 捕获进闭包了，只改设置不重启的话，
	 * 界面上写着新目录、文件却继续落进旧目录——用户下次找文件时才会发现，
	 * 而且完全不知道去哪了。手机互传页面同理（它自己也持有一份 DestDir）。
	 */
	if receiving && prevDest != sel {
		s.StopReceive()
		if err := s.StartReceive(); err != nil {
			s.emit(EventToast, msg(s.currentLang(), "切换收件目录后重启接收失败：", "Receiver restart failed after changing the inbox: ")+err.Error())
		}
	}
	if s.GetLanShare().Active {
		_ = s.StopLanShare()
		s.mu.Lock()
		s.settings.LanShareEnabled = true
		s.mu.Unlock()
		if _, err := s.StartLanShare(); err != nil {
			s.emit(EventToast, msg(s.currentLang(), "手机互传页面重启失败：", "Couldn't restart the phone page: ")+err.Error())
		}
	}

	if err := persistSettings(snapshot); err != nil {
		return sel, fmt.Errorf("目录已更新，但写入配置文件失败：%w", err)
	}
	return sel, nil
}

/* ───────────────────────── 传输记录 ───────────────────────── */

// ListHistory 返回本机持久化的传输记录（最新在前）。
func (s *Service) ListHistory() []HistoryDTO {
	all := loadHistory()
	// 文件里是追加顺序（旧→新），前端要最新在前。
	for i, j := 0, len(all)-1; i < j; i, j = i+1, j-1 {
		all[i], all[j] = all[j], all[i]
	}
	return all
}

/**
 * ExportHistoryCSV 把传输记录导出成 CSV，供对账 / 走报销 / 贴到工单里。
 *
 * 带 UTF-8 BOM：Excel 在中文 Windows 上默认按 GBK 打开无 BOM 的 CSV，
 * 中文文件名会全变乱码，而这正是这个功能最常见的去向。
 */
func (s *Service) ExportHistoryCSV() (string, error) {
	if s.app == nil {
		return "", errCode(ErrCodeNotReady)
	}
	lang := s.currentLang()
	target, err := s.app.Dialog.SaveFile().
		SetMessage(msg(lang, "导出传输记录", "Export transfer history")).
		SetFilename("yankdrop-history.csv").
		AddFilter("CSV", "*.csv").
		PromptForSingleSelection()
	if err != nil || target == "" {
		return "", err
	}

	recs := s.ListHistory()
	var b strings.Builder
	b.WriteString("\ufeff")
	b.WriteString("time,direction,peer,file,count,bytes,duration_ms,verified,ok,error,dest\n")
	for _, r := range recs {
		row := []string{
			time.Unix(r.Time, 0).Format("2006-01-02 15:04:05"),
			r.Direction, r.Peer, r.FileName,
			fmt.Sprintf("%d", r.FileCount),
			fmt.Sprintf("%d", r.TotalBytes),
			fmt.Sprintf("%d", r.DurationMS),
			fmt.Sprintf("%t", r.Verified),
			fmt.Sprintf("%t", r.OK),
			r.Error, r.Dest,
		}
		for i := range row {
			row[i] = csvEscape(row[i])
		}
		b.WriteString(strings.Join(row, ","))
		b.WriteString("\n")
	}
	if err := os.WriteFile(target, []byte(b.String()), 0o600); err != nil {
		return "", err
	}
	return target, nil
}

// ClearHistory 清空本机传输记录。
func (s *Service) ClearHistory() error {
	if err := clearHistory(); err != nil {
		return err
	}
	s.emit(EventRecordsChanged, nil)
	return nil
}

/* ───────────────────────── 系统集成 ───────────────────────── */

// RevealPath 在文件管理器里定位一个文件或打开一个目录。
func (s *Service) RevealPath(path string) error {
	if strings.TrimSpace(path) == "" {
		return errCode(ErrCodePathEmpty)
	}
	return revealInFileManager(path)
}

// CopyText 写系统剪贴板（记录页「复制路径」用）。
func (s *Service) CopyText(text string) error {
	if s.app == nil {
		return errCode(ErrCodeNotReady)
	}
	if !s.app.Clipboard.SetText(text) {
		return errCodeDetail(ErrCodeNotReady, "clipboard")
	}
	return nil
}

// GetAppInfo 给前端提供版本与指纹，避免前端硬编码版本号。
func (s *Service) GetAppInfo() AppInfoDTO {
	return AppInfoDTO{
		Version:      CurrentVersion,
		Protocol:     discovery.ProtocolVersion,
		Fingerprint:  transfer.CertificateFingerprint(),
		ShortCode:    transfer.ShortFingerprint(transfer.CertificateFingerprint()),
		Platform:     runtime.GOOS,
		PeerTTLSec:   int(discovery.PeerTTL / time.Second),
		PartFileLife: int(partFileTTL / (24 * time.Hour)),
	}
}

/* ───────────────────────── 辅助 ───────────────────────── */

func (s *Service) emit(name string, data any) {
	if s.app != nil {
		s.app.Event.Emit(name, data)
	} else {
		/**
		 * app 未就绪时事件只能被静默丢弃——这在「启动早期」是正常的，
		 * 但如果是持续出现（例如弹层回调在窗口创建前触发），前端就永远
		 * 收不到。落一条 Debug 日志，排障时至少能回答「事件发了吗」。
		 */
		slog.Debug("事件丢弃（app 未就绪）", "event", name)
	}
	// 传输记录变化后，异步重算设备活跃度并推一帧设备快照。
	// 异步是为了避免某些调用点持着 s.mu 时触发这里的锁，造成自锁。
	if name == EventRecordsChanged {
		crash.Guard("peer-stats", func() {
			s.refreshPeerStats()
			s.refreshPeersAliases()
		})
	}
}

func defaultName() string {
	if h, err := os.Hostname(); err == nil && h != "" {
		return h
	}
	return "yankdrop"
}

func sanitizeInstance(s string) string {
	s = strings.ReplaceAll(s, " ", "-")
	s = strings.Map(func(r rune) rune {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') ||
			(r >= '0' && r <= '9') || r == '-' || r == '_' {
			return r
		}
		return '-'
	}, s)
	if s == "" {
		return "yankdrop"
	}
	if len(s) > 40 {
		s = s[:40]
	}
	return s
}

// firstSavedName 从落盘路径里取第一个文件名，用于通知里展示。
func firstSavedName(paths []string) string {
	if len(paths) == 0 {
		return ""
	}
	return filepath.Base(paths[0])
}

// peerLabel 给历史记录生成一个可读的对端标识。
func peerLabel(name, fp string) string {
	if name != "" {
		return name
	}
	if fp != "" {
		return "指纹 " + transfer.ShortFingerprint(fp)
	}
	return "未知设备"
}

func portFromAddr(addr string) int {
	_, port, err := net.SplitHostPort(addr)
	if err != nil {
		return 0
	}
	var p int
	if _, err := fmt.Sscanf(port, "%d", &p); err != nil {
		return 0
	}
	return p
}
