package desktop

import (
	"context"
	"log/slog"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
	"github.com/yankdrop/client/internal/chat"
	"github.com/yankdrop/client/internal/chatroom"
	"github.com/yankdrop/client/internal/crash"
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

	// drive 是「网盘共享」的内嵌 HTTP 服务（懒启动），与 share 平行。
	drive *driveState
	// mount 是当前系统网络盘映射（懒启动）。
	mount mountState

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

	// rooms 是群聊编排层（chatroom.Hub，与 webui 共用同一份实现）。
	// 本 Service 以 chatroom.Env 身份接入（见 chat_room.go 的粘合点），
	// 群聊的全部协议编排（编序 / 扇出 / 名册 / 补拉 / 管理）都在那边。
	rooms *chatroom.Hub

	// 托盘未读（chat_unread.go）：按会话键累计的来信计数 + 展示名。
	// 与前端 chatUnread 各算各的（见 chat_unread.go 包注释），清零动作共享。
	unreadMu       sync.Mutex
	chatUnread     map[string]int
	chatUnreadName map[string]string

	// 托盘「正在传输」动态项（tray_transfer.go）：在传任务的最新进度帧，
	// start 登记、done 移除；进度帧按 1 秒节流驱动托盘整建。
	trayTaskMu    sync.Mutex
	trayTasks     map[string]ProgressDTO
	trayTaskOrder []string
	lastTrayNudge time.Time

	// 一键勿扰（dnd_snooze.go）：布防状态与到点恢复计时器。
	// 只在内存里记账：进程没了「一小时」自然作废，不落盘。
	// dndGen 是布防代次：撤防/重新布防都会递增，作废老计时器的到点回调。
	dndMu          sync.Mutex
	dndGen         uint64
	dndRestoreFrom string
	dndRestoreAt   time.Time
	dndTimer       *time.Timer

	// 更新检查的结果缓存：托盘菜单读这里，绝不在菜单重建里发网络请求——
	// 整建在任意 goroutine 里触发，卡 4 秒的检查会把菜单整建堵死。
	// CheckUpdate / updateCheckOnce 写入（updateInfoSet 区分「没查过」与「没更新」）。
	updateMu       sync.Mutex
	lastUpdateInfo UpdateDTO
	updateInfoSet  bool

	// autoDrop 是本次运行中显式启用的目录自动投递任务。
	autoDropMu     sync.Mutex
	autoDropCancel context.CancelFunc
	autoDropDone   chan struct{}
	// timerCancel 是定时发送任务的取消表（见 scheduled.go）。
	timerCancel map[string]context.CancelFunc
	// lastBatch 是最近一次发送批量的结果槽（beginSend 串行化保证不串批）；
	// lastBatchDone 在该批真正结束时关闭，供需要结果的调用方等待。
	lastBatch     sendBatchOutcome
	lastBatchDone chan struct{}

	// 增量同步（sync.go）：正在运行的规则集合（防同一条规则被周期循环和
	// 手动「立即同步」同时跑），由 s.mu 保护。
	syncRunning map[string]bool

	autoDropState AutoDropDTO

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
	// 群聊编排层：本 Service 充当 chatroom.Env。钩子保持 desktop 既有行为：
	// 群消息落库后接托盘未读；invite 落了新联系人后刷新联系人列表。
	s.rooms = chatroom.NewHub(s)
	s.rooms.OnMessageIngested = func(m chat.Message, _ bool) { s.trackChatUnread(m) }
	s.rooms.OnContactsChanged = s.emitChatContacts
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
		_ = s.StopMount()
		s.stopChatServer()
	})

	// 系统主题变化 → 推送给前端（供「跟随系统」主题）
	s.app.Event.OnApplicationEvent(events.Common.ThemeChanged, func(_ *application.ApplicationEvent) {
		s.emit(EventAppStatus, StatusDTO{State: "theme-changed"})
	})

	/**
	 * 系统级「打开方式 / Dock 拖放」入口（feature：系统分享入口）。
	 *
	 * macOS 在 Info.plist 声明 CFBundleDocumentTypes 后，「访达 → 打开方式」
	 * 与「拖文件到 Dock 图标」都会走 odoc AppleEvent，Wails 的 darwin 委托层
	 * 把它转成 ApplicationOpenedWithFile（一文件一事件）；Linux/Windows 的
	 * 委托层对「用参数关联打开」发同一事件。三条平台一条处理：
	 * 路径推进发送队列 + 主窗口到前台——与右键菜单 --send 完全同一条链路，
	 * 队列在前端消费（app:open-files），不改任何传输语义。
	 */
	s.app.Event.OnApplicationEvent(events.Common.ApplicationOpenedWithFile, func(e *application.ApplicationEvent) {
		path := ""
		if e.Context() != nil {
			path = e.Context().Filename()
		}
		if strings.TrimSpace(path) == "" {
			return
		}
		slog.Info("系统打开方式入口", "path", path)
		if _, err := s.QueueFiles([]string{path}); err != nil {
			slog.Warn("系统打开方式的文件入队失败", "path", path, "err", err)
		}
		s.ShowMainWindow()
	})

	// 对接托盘 / 通知 / 自启 / 关窗拦截。app 已就绪，可安全访问 UI 对象。
	s.SetupDesktop()

	// 聊天监听常驻（端口进 mDNS TXT 的 chat= 字段）。
	// 必须在 StartReceive 之前：广播要用到这里的实际端口。
	s.startChatServer()

	// 聊天保留期清理循环：设置 >0 时每日裁剪超期消息与孤儿附件。
	s.startChatRetention()

	// 定时勿扰哨兵：进/出时段时广播状态翻转（拒收判定本身逐笔现算）。
	s.startQuietHoursLoop()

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

	// 网盘共享：同上独立端口，设置里开着就自动拉起。
	s.ensureDriveOnStartup()

	// 更新检查：配置的「服务地址」为空时 CheckUpdate 会在内部直接跳过。
	s.CheckUpdateAsync()

	// 客户端公告：定时拉取 + 紧急通道。同样在 ServerURL 为空时自动空转，
	// 因此纯局域网模式下一个请求都不会发出去。
	s.startNoticeLoops()

	// 定时发送：重启后重新布防（错过的在容忍窗内补发），顺手清掉
	// 7 天前的终态任务。
	go func() {
		cleanupScheduledDone()
		s.armScheduledOnStartup()
	}()

	// 增量同步调度：启用的规则按各自间隔对齐到局域网对端（对端上线即补跑）。
	s.startSyncLoop()
	return nil
}

/* ───────────────────────── 设备发现 ───────────────────────── */

// StartDiscovery 开始扫描局域网，设备变化通过 devices:found 事件推送。
