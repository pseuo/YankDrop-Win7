// Package desktop 把 YankDrop 的 CLI 内核封装成 Wails v3 服务，
// 供玻璃风格 GUI 调用。所有传输仍走 internal/transfer（QUIC）与
// internal/discovery（mDNS），本包只做生命周期与事件桥接。
package desktop

// ──────────────────────────────────────────────────────────
// 前端可见的数据传输对象（DTO）
// Wails binding 生成器会为这些导出类型生成 TypeScript 定义。
// 字段名用 JSON 风格，前端直接消费。
// ──────────────────────────────────────────────────────────

// PeerDTO 是局域网里的一台可接收设备。
type PeerDTO struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Addr    string `json:"addr"`
	Version string `json:"version"`
	/** AppVersion 是对端客户端版本（TXT appv），仅用于「发他新版」提示；空 = 老客户端没广播 */
	AppVersion string `json:"appVersion,omitempty"`
	Compatible bool   `json:"compatible"`
	// Fingerprint 是对端证书指纹（TXT fp）。发送时用它校验对端身份，
	// 空表示老客户端没广播，只能退化为不校验。
	Fingerprint string `json:"fingerprint,omitempty"`
	// LastSeen 是最后一次收到该设备广播的 Unix 秒，供界面显示「刚刚 / 2 分钟前」。
	LastSeen int64 `json:"lastSeen"`
	// Trusted 表示本机已记住这台设备（白名单），投递时无需确认。
	Trusted bool `json:"trusted,omitempty"`
	// OS 是对端操作系统（TXT os），用于显示正确的设备类型图标；空 = 老客户端没广播。
	OS string `json:"os,omitempty"`
	// Alias 是本机给这台设备起的别名（按指纹），空表示没起。
	Alias string `json:"alias,omitempty"`
	// DisplayName 是界面应显示的名字：有别名用别名，否则用对端自报的 Name。
	DisplayName string `json:"displayName,omitempty"`
	// Activity 是活跃度等级：hot（最近 10 分钟在传/在线）/ warm（今天见过）/ cold（更早）。
	Activity string `json:"activity,omitempty"`
	// LastTransfer 是本机与这台设备上次成功传输的 Unix 秒；0 表示还没有记录。
	LastTransfer int64 `json:"lastTransfer,omitempty"`
	// TransferCount 是本机与这台设备累计成功传输的次数。
	TransferCount int `json:"transferCount,omitempty"`
	// ChatPort 是对端聊天监听端口（mDNS TXT chat=）。0 = 对端不支持聊天
	//（老版本客户端）或聊天服务未就绪。
	ChatPort int `json:"chatPort,omitempty"`
}

// StartDTO 是一笔传输开始时的快照，通过 "transfer:start" 事件推送。
//
// TaskID 是本轮新增的核心：以前前端只维护「一张进度卡」，群发时每台设备
// 各发一条 start/done，卡片就会在「已完成」和「正在传输」之间来回跳。
// 现在每笔传输有自己的 id，前端按 id 维护任务列表，互不干扰。
type StartDTO struct {
	TaskID     string `json:"taskId"`
	Direction  string `json:"direction"` // send / recv
	Peer       string `json:"peer,omitempty"`
	PeerName   string `json:"peerName,omitempty"`
	FileCount  int    `json:"fileCount"`
	TotalBytes int64  `json:"totalBytes,omitempty"`
	Text       bool   `json:"text,omitempty"`
}

// FileDTO 是待传清单里的一项。
type FileDTO struct {
	Name string `json:"name"`
	Path string `json:"path"`
	Size int64  `json:"size"`
}

// ProgressDTO 通过 "transfer:progress" 事件推送。
type ProgressDTO struct {
	TaskID   string `json:"taskId"`
	PeerName string `json:"peerName,omitempty"`
	FileName string `json:"fileName"`
	// Verifying 表示当前在「为续传补齐摘要」，网络上还没有新字节。
	Verifying  bool    `json:"verifying,omitempty"`
	BytesDone  int64   `json:"bytesDone"`
	BytesTotal int64   `json:"bytesTotal"`
	Percent    float64 `json:"percent"`
	Rate       float64 `json:"rate"` // 字节/秒
	// Direction 是 "send" / "recv"：收件也要有进度，否则大文件传输期间界面一片死寂。
	Direction string `json:"direction"`
	// FileCount 是本批次文件总数，供前端显示「第 2/5 个」。
	FileCount int `json:"fileCount,omitempty"`
}

// ResultDTO 是一次传输的结果。
type ResultDTO struct {
	TaskID     string   `json:"taskId"`
	OK         bool     `json:"ok"`
	FileCount  int      `json:"fileCount"`
	TotalBytes int64    `json:"totalBytes"`
	DurationMS int64    `json:"durationMs"`
	Verified   bool     `json:"verified"`
	Mismatches []string `json:"mismatches"`
	Mode       string   `json:"mode"` // "lan"；客户端刻意不做中转
	Error      string   `json:"error,omitempty"`
	// Direction 让前端能把「已送达」和「已收到」说对：
	// 收件方被推一条 transfer:done 时，文案不该是「已送达」。
	Direction string `json:"direction"`
	// Texts 是收到的文本条目（通常直接进剪贴板，也回给前端做提示）。
	Texts []string `json:"texts,omitempty"`
	// Dest 是本次收件的落盘目录，供「打开所在位置」。
	Dest string `json:"dest,omitempty"`
	// PeerName 是对端设备名（发送时是自己填的目标名，接收时是对方自称）。
	PeerName string `json:"peerName,omitempty"`
	// Digests 是逐文件 sha256（发送成功时按清单序号带出）。它让「传输报告
	// 一键复制」在任务完成的瞬间就有凭证可用——发送过程本来就算过这些
	// 哈希（校验用），带出来是零成本；没有它，贴凭证就得传完再整盘重读。
	Digests []FileDigestDTO `json:"digests,omitempty"`
}

// FileDigestDTO 是「文件名 + sha256」一行，传输报告与历史记录共用。
// Name 是清单里的相对路径（与发送时的待传清单一致）。
type FileDigestDTO struct {
	Name   string `json:"name"`
	Sha256 string `json:"sha256"`
}

// ReceiveStateDTO 是接收端状态快照，通过 "receive:state" 事件推送。
type ReceiveStateDTO struct {
	Active     bool   `json:"active"`
	DeviceName string `json:"deviceName"`
	IP         string `json:"ip"`
	Port       int    `json:"port"`
	Dest       string `json:"dest"`
	// InterfaceName 是实际选中的网卡，供 UI 提示「当前用的是哪块网卡」。
	InterfaceName string `json:"interfaceName,omitempty"`
	Message       string `json:"message,omitempty"`
	// Fingerprint 是本机证书指纹（短码），对方可据此核对「是不是同一台机器」。
	Fingerprint string `json:"fingerprint,omitempty"`
	// Mode 是当前接收三态（online/dnd/invisible）。空值按 online 处理；
	// 前端据此在收件页显示「勿扰中 / 隐身中」徽标。
	Mode string `json:"mode,omitempty"`
	// QuietActive 为 true 表示「定时勿扰」时段此刻正在生效。它与 Mode 独立：
	// 定时勿扰叠加在「在线」之上，行为与手动勿扰一致（自动拒收、零打扰）。
	QuietActive bool `json:"quietActive,omitempty"`
}

// 接收三态：online 正常收；dnd 勿扰（监听照开，投递一律自动拒收，本机零打扰）；
// invisible 隐身（不再对外广播，知道直连地址的设备仍可投递，自己发别人不受影响）。
const (
	ReceiveModeOnline    = "online"
	ReceiveModeDND       = "dnd"
	ReceiveModeInvisible = "invisible"
)

func validReceiveMode(s string) bool {
	return s == "" || s == ReceiveModeOnline || s == ReceiveModeDND || s == ReceiveModeInvisible
}

// SettingsDTO 是本地偏好设置。
type SettingsDTO struct {
	DeviceName string `json:"deviceName"`
	DestDir    string `json:"destDir"`
	Theme      string `json:"theme"` // dark / light / auto
	Glass      string `json:"glass"` // full / static
	Autostart  bool   `json:"autostart"`
	// PreferredInterface 是用户指定的监听网卡名；空表示自动选择（默认路由法）。
	PreferredInterface string `json:"preferredInterface,omitempty"`
	// ConflictPolicy 是同名文件冲突策略：rename（默认，改名保底）/ overwrite（覆盖）/ skip（跳过）。
	ConflictPolicy string `json:"conflictPolicy,omitempty"`
	// MinimizeToTray 决定关闭窗口是否缩到托盘而非退出。
	// 不用 omitempty：默认值是 true，用户显式关掉（false）是有效信息。
	// 省略 false 的话，加载端「键存在才覆盖默认值」的逻辑会把它当
	// 「老配置没有这个键」，重启后悄悄回退成 true——用户关掉的开关静默打开。
	MinimizeToTray bool `json:"minimizeToTray"`
	// NotifyOnReceive 决定收到文件时是否弹系统通知。同上，不用 omitempty。
	NotifyOnReceive bool `json:"notifyOnReceive"`
	/**
	 * ServerURL 是可选的服务端地址（如 http://192.168.1.9:8787 或公网域名）。
	 *
	 * 默认留空 = 纯局域网模式：客户端**不发起任何出站请求**，更新检查静默跳过、
	 * 邀请走「直传安装包」。这是守住「服务端对传输零可见」承诺的关键默认值。
	 * 只有用户主动填入地址，才会去拉取一次只读的 release 元数据；
	 * 即便填了，客户端也只 GET 版本号/下载链接，从不上传文件名、IP 或对端。
	 */
	ServerURL string `json:"serverUrl,omitempty"`
	/**
	 * ListenPort 是固定的接收端口（1-65535），0 表示每次启动由系统分配。
	 *
	 * 为什么需要固定：手动直连用的是「IP:端口」，端口每次变的话，
	 * 发出去的那串地址重启即失效，对方粘进来只会超时。
	 */
	ListenPort int `json:"listenPort"`
	/**
	 * RequireConfirm 决定收到投递前是否先问一句「接不接」。
	 *
	 * 关掉时任何人只要能发现你就能往你盘里写；打开后除了白名单设备，
	 * 每次投递都要在界面上点一下。默认关，与 0.4 行为一致。
	 */
	RequireConfirm bool `json:"requireConfirm"`
	/**
	 * MaxReceiveMB 是单次接收的总量上限（MB），0 表示不限。
	 * 防的是「同网段有人往你盘里塞 200 GB」这种最朴素的耗盘方式。
	 */
	MaxReceiveMB int `json:"maxReceiveMB"`
	/**
	 * CleanupDays 是「清理收件」用的默认天数（只清本客户端记录过的收件，
	 * 且必须手动触发，不做后台静默删除）。0 表示关闭该功能。
	 */
	CleanupDays int `json:"cleanupDays"`
	/**
	 * Language 是界面语言：zh（默认）/ en。
	 *
	 * 存在设置里而不是只存前端 localStorage：托盘菜单、系统通知、窗口标题
	 * 都由 Go 侧创建，重启后必须按同一个语言重建，否则会出现
	 * 「主界面英文、托盘中文」这种半截状态。
	 */
	Language string `json:"language"`
	/**
	 * TrustedOnly 为 true 时，只接收白名单里设备的投递。
	 *
	 * 与 RequireConfirm 的区别：那个是「每次问一句」，这个是「不认识的直接拒」。
	 * 一个人用、或者放在公共办公区时，前者太烦、后者才安全。
	 */
	TrustedOnly bool `json:"trustedOnly,omitempty"`
	/**
	 * DailyQuotaMB 是「每天最多接收多少 MB」，0 表示不限。
	 *
	 * MaxReceiveMB 管的是单批，发 10 批就绕过了；这一条才是真正的兜底。
	 */
	DailyQuotaMB int `json:"dailyQuotaMB,omitempty"`
	/**
	 * SpeedLimitMBps 是发送限速（MB/s），0 表示不限。
	 * 共享 Wi-Fi 里一个人传大文件会把整条链路占满。
	 */
	SpeedLimitMBps int `json:"speedLimitMBps,omitempty"`
	/**
	 * RecvSpeedLimitMBps 是**接收**限速（MB/s），0 表示不限。
	 * 发送限速管的是「我发出去多快」；这一条管「别人发进来我收多快」——
	 * 一边录屏/开会一边收大文件时，磁盘与网卡不该被吃满。
	 */
	RecvSpeedLimitMBps int `json:"recvSpeedLimitMBps,omitempty"`
	/**
	 * CopyHashOnReceive 为 true 时，一笔校验通过的接收完成后，
	 * 把首个落盘文件的 sha256 复制进剪贴板（并发到 toast）。
	 * 对接「传完要登记/比对」的工作流：哈希收端本来就算了，复制是零成本。
	 */
	CopyHashOnReceive bool `json:"copyHashOnReceive,omitempty"`
	/**
	 * RecvCommand 是接收完成后执行的自定义命令（留空 = 不执行）。
	 *
	 * 环境变量注入：YANKDROP_FILES（分号分隔的落盘路径）、YANKDROP_DEST
	 * （收件目录）、YANKDROP_COUNT（文件数）。异步执行、30 秒超时，
	 * 失败只记日志不弹错——收件本身已经成功，后处理不该让它标红。
	 * 典型用途：落盘后自动跑一遍杀毒扫描 / 归档脚本。
	 */
	RecvCommand string `json:"recvCommand,omitempty"`
	// LanShareEnabled 决定是否开启「手机扫码互传」（内嵌 HTTP 页面）。默认关。
	LanShareEnabled bool `json:"lanShareEnabled,omitempty"`
	// LanSharePort 是手机互传页面用的端口，0 = 随接收端口偏移（推荐）。
	LanSharePort int `json:"lanSharePort,omitempty"`
	/**
	 * DriveEnabled 决定是否开启「网盘」共享（internal/drive 的内嵌页面）。
	 *
	 * 与手机互传的分工：互传是「临时的、明确的」（开放哪几个文件、开多久
	 * 都由当次操作决定），网盘是「常驻的、按目录的」——指定一个文件夹，
	 * 里面的一切自动可被同网设备浏览下载。默认关：常驻共享必须显式打开。
	 */
	DriveEnabled bool `json:"driveEnabled,omitempty"`
	// DrivePort 是网盘页面用的端口，0 = 随接收端口偏移（互传占 +1，网盘占 +2）。
	DrivePort int `json:"drivePort,omitempty"`
	// DriveDir 是网盘的共享根目录，空 = 未设置（开启时会被要求先选）。
	// 只把这个目录里的内容共享出去，目录之外的任何路径一律不可达。
	DriveDir string `json:"driveDir,omitempty"`
	/**
	 * DriveUploadPass 是网盘的上传口令，空 = 上传功能整体关闭（默认只读）。
	 *
	 * 存放在 settings.json（0600，与 TransferPassphrase 同级的本机秘密），
	 * 只在局域网页面里参与核对，永不出网、永不入日志。对方页面拿到口令后
	 * 只存在浏览器内存里、逐请求携带——借用手机的人默认没有写权限。
	 */
	DriveUploadPass string `json:"driveUploadPass,omitempty"`
	// DriveDuration 是本次网盘开放时长：30m / 2h / today / 7d（默认）。
	DriveDuration string `json:"driveDuration,omitempty"`
	// MountProtocol 是远程网络盘协议：smb 或 webdav。
	MountProtocol string `json:"mountProtocol,omitempty"`
	// MountSource 是 SMB UNC 路径或 WebDAV http(s) 地址。
	MountSource   string `json:"mountSource,omitempty"`
	MountUsername string `json:"mountUsername,omitempty"`
	// MountPassword 仅存本机设置文件，不会进入状态 DTO、命令行或日志。
	MountPassword string `json:"mountPassword,omitempty"`
	// MountPoint 是 Windows 盘符，如 Z:。
	MountPoint string `json:"mountPoint,omitempty"`
	// HotkeyEnabled 决定是否注册全局热键「把剪贴板发给上次那台设备」。
	// 主开关：下面的三个加速键只在它为 true 时注册。
	HotkeyEnabled bool `json:"hotkeyEnabled,omitempty"`
	// HotkeyShow / HotkeyShot 是可选的全局热键（Wails 加速键格式，
	// 如 "CmdOrCtrl+Shift+Y"），空 = 未启用。Show 呼出主窗口，
	// Shot 触发聊天截图流程。与 HotkeyEnabled 同一口径：注册失败
	// 只发 toast，绝不阻断启动。
	HotkeyShow string `json:"hotkeyShow,omitempty"`
	HotkeyShot string `json:"hotkeyShot,omitempty"`
	// AutoUpdate 决定发现新版本时是否自动下载（仍要用户确认才替换）。
	AutoUpdate bool `json:"autoUpdate,omitempty"`
	/**
	 * CrashReportEnabled 决定崩溃时是否向**用户自配的服务器**上报一条
	 * 元数据（版本/系统/panic 值/调用栈）。默认关闭：
	 * 「纯局域网对传输零可见」是产品承诺，上报必须由用户逐台设备显式打开。
	 * 绝不包含设备名、对端、文件名（见 internal/crash 的包注释）。
	 */
	CrashReportEnabled bool `json:"crashReportEnabled,omitempty"`
	/**
	 * PerDeviceDir 为 true 时，按对端设备在收件目录下各建一个子目录。
	 *
	 * 收件目录名取对端证书指纹短码（不可伪造、稳定），后接清洗过的自称名，
	 * 形如 "a1b2-c3d4-e5f6-7890_张三的MacBook"。多人混传时不必在几百个文件里翻。
	 */
	PerDeviceDir bool `json:"perDeviceDir,omitempty"`
	/**
	 * DedupOnReceive 为 true 时，文件内容与收件目录里已有文件完全相同（大小+sha256）
	 * 就不再落第二份，记录指向已有那份。与 ConflictPolicy 独立，默认关闭。
	 */
	DedupOnReceive bool `json:"dedupOnReceive,omitempty"`
	/**
	 * OpenFolderOnReceive 为 true 时，一笔接收完成后自动打开收件目录。
	 *
	 * 「收完去哪找」是 AirDrop 之后最高频的下一个动作；对大文件，等下载完
	 * 再手动翻目录不如直接弹出来。默认关：收件目录本来就可能开着一堆窗口。
	 */
	OpenFolderOnReceive bool `json:"openFolderOnReceive,omitempty"`
	/**
	 * MaxConcurrentRecv 是同时接收的笔数上限（1-8，默认 1）。
	 *
	 * 0.6 的容量 1 是刻意取舍：多笔并发时进度会插来插去。但任务卡模型
	 * （taskId）已经支持多行，「卡混乱」的前提不再成立。仍默认 1——
	 * 保守起点，需要的人自己调；改动要求重启接收（端口语义一致）。
	 */
	MaxConcurrentRecv int `json:"maxConcurrentRecv,omitempty"`
	/**
	 * ChatRetentionDays 是聊天消息的保留期（天），0 = 永久保留（默认）。
	 *
	 * 聊天是常驻落盘的（会话 JSONL + 附件目录），与「传完即焚」的产品叙事
	 * 分属两个世界；这个设置把数据足迹的最小化承诺补回到聊天上：
	 * 用户显式选择保留期后，超期消息与不再被引用的附件由每日清理静默移除。
	 * 默认 0 是刻意保守——静默删用户聊天历史这种事，绝不能替用户做主。
	 */
	ChatRetentionDays int `json:"chatRetentionDays,omitempty"`
	/**
	 * TransferPassphrase 是可选的传输口令。
	 *
	 * 双方设置同一口令后，发送端在 manifest 握手里携带口令派生的 HMAC 证明，
	 * 接收端核对不上就在开流前拒收——酒店/会议 Wi-Fi 上「不依赖首次信任」
	 * 的那道闸。存放在 settings.json（0600，与 ServerURL 同级的本机秘密），
	 * 只在局域网握手时参与计算，永不出网、永不入日志。
	 */
	TransferPassphrase string `json:"transferPassphrase,omitempty"`
	/**
	 * OnboardingDone 表示「首次运行引导」已完成。
	 *
	 * 用「已完成」而不是「首次运行」来存：升级用户没有这个键，会被当成首次
	 * 运行弹出引导——但那恰恰是最不需要引导的人。所以判断逻辑在 settigns 的
	 * 读取端：文件里连这个键都没有时，按「老用户」处理（见 loadSettings）。
	 */
	// 不用 omitempty：false 也是有效信息（「还没走引导」），省略掉就会被
	// 读取端当成「老配置里没这个键」，反而判成已完成。
	OnboardingDone bool `json:"onboardingDone"`
	/**
	 * ReceiveMode 是接收的三态：online（默认）/ dnd（勿扰）/ invisible（隐身）。
	 *
	 * 场景很日常：开会、给别人演示、只想当发送方。逐单确认（RequireConfirm）
	 * 与白名单（TrustedOnly）都回答不了「接下来一小时谁都别发我」：
	 *   - 勿扰：监听与广播照开，投递一律自动拒收——对端拿到明确的「对方拒绝接收」，
	 *     本机不弹窗、不弹 toast（弹了就违背了勿扰的本意）；
	 *   - 隐身：停掉 mDNS 广播，设备表里看不见你；监听仍开着，知道直连地址的
	 *     设备照样能发，自己主动发别人完全不受影响。
	 * 存在设置里持久化，托盘与收件页都能一键切换（SetReceiveMode）。
	 */
	ReceiveMode string `json:"receiveMode,omitempty"`
	/**
	 * AutoRules 是「自动接收规则」。
	 *
	 * 默认全关：开了规则就意味着「有些投递不问你了」，
	 * 这必须由用户显式打开，不能默认生效。
	 */
	AutoRules AutoRulesDTO `json:"autoRules,omitempty"`
	/**
	 * QuietHours 是「定时勿扰」的每日时段。
	 *
	 * 手动勿扰是「接下来一段时间谁都别发我」的临时意图，每天都得手动开一次、
	 * 开完还要记得关。每天的例会、午休、睡前是固定节奏，不该由人来记：
	 * 时间到了自动进入勿扰（与手动勿扰完全同一语义：自动拒收、本机零打扰），
	 * 出了时段自动恢复。只影响「在线」态——勿扰/隐身本来就是更强的承诺，
	 * 定时不去稀释它们。默认关闭：静默拒收是会丢文件的行为，必须显式 opt-in。
	 */
	QuietHours QuietHoursDTO `json:"quietHours,omitempty"`
}

// QuietHoursDTO 是「定时勿扰」的每日时段。
//
// Start/End 都是 "HH:MM"（24 小时制本地时间）。End 早于 Start 视为跨零点
// （22:30–07:00），Start 等于 End 视为全天——没有第三种模糊解释。
type QuietHoursDTO struct {
	Enabled bool   `json:"enabled"`
	Start   string `json:"start,omitempty"`
	End     string `json:"end,omitempty"`
}

// AutoRulesDTO 是「自动接收规则」。
//
// 为什么需要它：现有的四个开关（TrustedOnly / RequireConfirm /
// MaxReceiveMB / DailyQuotaMB）都是**整体**的——要么全问，要么全收，
// 没法表达「这个来源可以自动收」「这类文件别收」。
// 而这两种诉求在共享办公区很常见：同事的机器要自动收，
// 别人发来的 exe 要挡住。
type AutoRulesDTO struct {
	// Enabled 打开规则。关掉时行为与从前完全一样（不额外判断）。
	Enabled bool `json:"enabled"`
	// TrustedAutoAccept 为真时，白名单里的设备自动接受，不再逐次弹窗。
	TrustedAutoAccept bool `json:"trustedAutoAccept"`
	// AutoAcceptExts 是「这些扩展名自动接受」，逗号分隔（忽略大小写）。
	// 空 = 不按扩展名自动接受。
	AutoAcceptExts string `json:"autoAcceptExts,omitempty"`
	// AutoRejectExts 是「这些扩展名自动拒绝」，逗号分隔（忽略大小写）。
	// 命中的优先级高于自动接受：拒绝一条比接受一条更安全。
	AutoRejectExts string `json:"autoRejectExts,omitempty"`
	// BlockText 为真时拒绝纯文本/剪贴板条目。
	//
	// 理由：文本条目会直接进本机剪贴板。不认识的人发一个「文本」过来，
	// 就等于往剪贴板里塞东西——用户下一次粘贴就会把它带出去。
	BlockText bool `json:"blockText,omitempty"`
}

// IncomingFileDTO 是投递清单里的一个文件，供接收端勾选。
type IncomingFileDTO struct {
	// Index 是这个文件在传输清单里的序号（勾选结果按它回传）。
	Index int `json:"index"`
	// Name 是清洗后的文件名。
	Name string `json:"name"`
	// Size 是字节数。
	Size int64 `json:"size"`
	// Text 为 true 表示这是文本/剪贴板条目（不落盘，进剪贴板）。
	Text bool `json:"text,omitempty"`
}

// IncomingDTO 是「有人要给你发东西」的待决请求，通过 transfer:incoming 事件推送。
type IncomingDTO struct {
	ID              string   `json:"id"`
	PeerName        string   `json:"peerName"`
	PeerFingerprint string   `json:"peerFingerprint"`
	ShortCode       string   `json:"shortCode"`
	FileCount       int      `json:"fileCount"`
	TotalBytes      int64    `json:"totalBytes"`
	Files           []string `json:"files"`
	HasText         bool     `json:"hasText"`
	// ExpiresIn 是剩余等待秒数，前端可据此显示倒计时。
	ExpiresIn int `json:"expiresIn"`
	/**
	 * Entries 是完整清单（可勾选）。
	 *
	 * Files 只给前 8 个名字，够显示但不够让人挑——「我只要那个 PDF」
	 * 是很常见的意图，凑不齐清单就做不到。
	 */
	Entries []IncomingFileDTO `json:"entries"`
	// Note 是发送方留下的一句话（可为空）。
	Note string `json:"note,omitempty"`
	/**
	 * FreeBytes 是本机收件目录所在磁盘的可用字节数（0 = 不知道）。
	 *
	 * 有了它，界面才能在接收前就说清「只剩 2 GB，这批 20 GB 装不下」，
	 * 而不是等传到 90% 才在对方那边磁盘满。
	 */
	FreeBytes int64 `json:"freeBytes,omitempty"`
	/**
	 * PickCapable 为真时，界面可以让用户只勾选其中几个。
	 *
	 * 为假（对端是老版本）时不能挑：老发送端会把全部文件都发过来，
	 * 接收端若按子集跳过就会与对端的文件流序号错位。
	 */
	PickCapable bool `json:"pickCapable,omitempty"`
}

// TrustedPeerDTO 是设备白名单的一项。
type TrustedPeerDTO struct {
	Fingerprint string `json:"fingerprint"`
	ShortCode   string `json:"shortCode"`
	Name        string `json:"name"`
	AddedAt     int64  `json:"addedAt"`
}

// AppInfoDTO 给前端提供版本与指纹，避免前端硬编码 "0.4.0 · 协议 1"。
type AppInfoDTO struct {
	Version     string `json:"version"`
	Protocol    string `json:"protocol"`
	Fingerprint string `json:"fingerprint"`
	ShortCode   string `json:"shortCode"`
	Platform    string `json:"platform"`
	// PeerTTLSec 是「多久没听到广播就认为对方下线」（秒），供界面解释设备会自己消失。
	PeerTTLSec   int `json:"peerTtlSec"`
	PartFileLife int `json:"partFileDays"`
}

// CleanupStatDTO 是「清理收件」的预览/执行结果。
type CleanupStatDTO struct {
	Count int   `json:"count"`
	Bytes int64 `json:"bytes"`
}

// HistoryDTO 是一条本地传输记录，持久化在 history.jsonl（不经服务器）。
type HistoryDTO struct {
	ID         string `json:"id"`
	Time       int64  `json:"time"`           // Unix 秒
	Direction  string `json:"direction"`      // send / recv
	Peer       string `json:"peer,omitempty"` // 对端设备名或 IP:端口
	FileName   string `json:"fileName"`
	FileCount  int    `json:"fileCount"`
	TotalBytes int64  `json:"totalBytes"`
	DurationMS int64  `json:"durationMs"`
	Verified   bool   `json:"verified"`
	OK         bool   `json:"ok"`
	Error      string `json:"error,omitempty"`
	Dest       string `json:"dest,omitempty"` // 收件落盘目录（recv）
	// Paths 是本次实际落盘文件的绝对路径，供「打开所在位置 / 复制路径 / 再发一次」。
	Paths []string `json:"paths,omitempty"`
	// PeerFingerprint 是对端证书指纹，用于「这台设备是谁」的追溯。
	PeerFingerprint string `json:"peerFingerprint,omitempty"`
	// PeerAddr 是本次发送的直连地址（IP:端口）。设备名会变、mDNS 不一定
	// 还在，但「上次是连这个地址发的」永远是可用的重发兜底。
	PeerAddr string `json:"peerAddr,omitempty"`
	// Digests 是发送成功时的逐文件 sha256（接收侧为空：它落盘后随时能重算）。
	// 留在历史里，「传输报告一键复制」对过去的任意一笔发送都可用，
	// 与 web 端记录详情（A4）的审计口径对齐。
	Digests []FileDigestDTO `json:"digests,omitempty"`
}

// StatusDTO 是 app:status 事件的载荷。
type StatusDTO struct {
	State   string `json:"state"` // starting / ready / error
	Message string `json:"message,omitempty"`
}

// UpdateDTO 是「更新通道」的产物：来自服务端只读元数据 + 本地版本比对。
//
// 这里刻意只有版本与下载信息，没有任何「本机装了多少台 / 传了多少文件」
// 的字段。检查更新是客户端主动拉一次，服务端不知道是谁来问的——
// 这是「纯局域网零可见」承诺在更新功能上的落点。
type UpdateDTO struct {
	CurrentVersion  string `json:"currentVersion"`
	LatestVersion   string `json:"latestVersion"`
	HasUpdate       bool   `json:"hasUpdate"`
	DownloadUrl     string `json:"downloadUrl,omitempty"`
	DownloadPageUrl string `json:"downloadPageUrl,omitempty"`
	Notes           string `json:"notes,omitempty"`
	ReleasedAt      string `json:"releasedAt,omitempty"`
	// SHA256 是安装包的摘要，来自服务端元数据。非空时客户端下载后会校验，
	// 不匹配就丢弃；为空则只允许「下载到本地」而不允许自动替换。
	SHA256 string `json:"sha256,omitempty"`
	// Signature 是服务端对发布元数据的 ed25519 签名（hex，覆盖 sha256，
	// 见 verifyReleaseSignature）。客户端配置了发布公钥时必须验证通过
	// 才允许自动替换——没有它，MITM 可以把包和哈希一起换掉。
	Signature string `json:"signature,omitempty"`
	/**
	 * Reason 说明这次检查为什么没有给出更新：
	 * - ""            正常比对（HasUpdate 有意义）
	 * - "not-configured" 没配服务地址，纯局域网模式，静默跳过
	 * - "offline"       配了但连不上（纯局域网常见），静默跳过
	 * - "insecure"      配置指向公网明文 http，链路不可信，拒绝拉取
	 */
	Reason string `json:"reason,omitempty"`
}

// InstallerDTO 是本机能发给同事的安装包（邀请/发他新版用）。
type InstallerDTO struct {
	Name string `json:"name"`
	Path string `json:"path"`
	Size int64  `json:"size"`
	// Version 是从 zip 内 VERSION 条目或文件名解析出的安装包版本；
	// 两处都解析不出时为空（不猜——猜错就是把旧版发出去）。
	Version string `json:"version,omitempty"`
	// VersionMatch 表示 Version 与当前客户端一致。不一致时后端拒绝直传：
	// 「发他新版」发出去一份旧包，等于亲手加剧版本碎片。
	VersionMatch bool `json:"versionMatch"`
}

// InstallerBatchDTO 是批量安装包发送的受理结果；实际传输结果通过 transfer 事件推送。
type InstallerBatchDTO struct {
	Queued int `json:"queued"`
}

// ProbeDTO 是「测试连接」的结果。
type ProbeDTO struct {
	// OK 表示连上了（哪怕对方正忙，连接本身是通的）。
	OK bool `json:"ok"`
	// Busy 表示对方在接收另一笔——路通、人忙。
	Busy bool `json:"busy,omitempty"`
	// MS 是握手 + 一问一答的耗时（毫秒）。
	MS int64 `json:"ms,omitempty"`
	// Error 是失败原因（已本地化）。
	Error string `json:"error,omitempty"`
}

// BookmarkDTO 是地址簿里的一条手动直连地址。
//
// 为什么需要它：mDNS 依赖组播，企业网 / 容器 / 部分 AP 隔离环境里收不到广播，
// 这时只能手动填 IP:端口。而端口固定后这串地址是长期有效的，每次重粘毫无意义。
type BookmarkDTO struct {
	Addr        string `json:"addr"`
	Name        string `json:"name,omitempty"`
	Fingerprint string `json:"fingerprint,omitempty"`
	// ShortCode 是指纹短码（a1b2-c3d4-e5f6-7890），供界面展示与人工核对。
	// TOFU 记下的指纹不摆到脸上，就等于没核对过。
	ShortCode string `json:"shortCode,omitempty"`
	LastUsed  int64  `json:"lastUsed"`
	Pinned    bool   `json:"pinned,omitempty"`
}

// CheckDTO 是「网络自检」的一项结果。
type CheckDTO struct {
	ID     string `json:"id"`
	Status string `json:"status"` // ok / warn / fail
	Detail string `json:"detail,omitempty"`
	// Action 是可选的操作提示（前端按 id 决定要不要给按钮），如 "firewall"。
	Action string `json:"action,omitempty"`
}

// LanShareStateDTO 是手机互传页面的当前状态。
type LanShareStateDTO struct {
	Active bool   `json:"active"`
	URL    string `json:"url,omitempty"`
	Port   int    `json:"port,omitempty"`
	Token  string `json:"token,omitempty"`
	// Shared 是当前开放给手机下载的文件数。
	Shared int    `json:"shared"`
	Error  string `json:"error,omitempty"`
	// ExpiresAt 是令牌过期时间（Unix 秒），0 表示未知。前端可据此提示续期。
	ExpiresAt int64 `json:"expiresAt,omitempty"`
}

// MountConfigDTO 是网络盘映射配置；密码仅在发起挂载时使用。
type MountConfigDTO struct {
	Protocol   string `json:"protocol"`
	Source     string `json:"source"`
	Username   string `json:"username,omitempty"`
	Password   string `json:"password,omitempty"`
	MountPoint string `json:"mountPoint"`
}

// MountStateDTO 是网络盘映射状态，不返回密码。
type MountStateDTO struct {
	Active     bool   `json:"active"`
	Protocol   string `json:"protocol,omitempty"`
	Source     string `json:"source,omitempty"`
	MountPoint string `json:"mountPoint,omitempty"`
	Error      string `json:"error,omitempty"`
}

// DriveStateDTO 是网盘共享的当前状态。
type DriveStateDTO struct {
	Active bool   `json:"active"`
	URL    string `json:"url,omitempty"`
	Port   int    `json:"port,omitempty"`
	Token  string `json:"token,omitempty"`
	// Root 是共享根目录（未设置时为空，前端据此引导先选目录）。
	Root string `json:"root,omitempty"`
	// UploadEnabled 表示对方页面上是否存在上传卡（主人设置了口令）。
	UploadEnabled bool   `json:"uploadEnabled,omitempty"`
	Error         string `json:"error,omitempty"`
	// ExpiresAt 是令牌过期时间（Unix 秒），0 表示未知。网盘令牌 7 天一换。
	ExpiresAt int64 `json:"expiresAt,omitempty"`
}

// 事件名常量：前端监听名必须与此完全一致。
const (
	EventDevicesFound     = "devices:found"
	EventTransferStart    = "transfer:start"
	EventTransferProgress = "transfer:progress"
	/**
	 * EventTransferProgressBatch 是这一轮新增的「批量进度」事件。
	 *
	 * 为什么需要：进度节流是「每笔 120ms 一帧」，N 台并发就是 N×8 帧/秒，
	 * 每一帧都要跨一次 Go→JS 的桥（序列化 + 事件派发）。10 台设备同时发时
	 * 光传进度就把主线程占去了。
	 *
	 * 现在改为 Go 侧按 100ms 合并，一次事件带「每笔任务的最新一帧」，
	 * 帧数与设备数无关，恒定 10 帧/秒。旧的单帧事件仍然保留（CLI 与老前端
	 * 不受影响），新前端优先用批量事件。
	 */
	EventTransferProgressBatch = "transfer:progress:batch"
	EventTransferDone          = "transfer:done"
	EventReceiveState          = "receive:state"
	EventAppStatus             = "app:status"
	EventToast                 = "app:toast"
	// EventRecordsChanged 在传输记录追加/清空后推送，供前端增量刷新。
	EventRecordsChanged = "records:changed"
	// EventOpenFolder 由托盘菜单 / 通知点击触发，前端切到记录页或打开目录。
	EventOpenFolder = "app:open-folder"
	// EventUpdateFound 在启动检查发现新版本时推送，载荷是 UpdateDTO。
	EventUpdateFound = "app:update-found"
	// EventNotice 在客户端公告有变化时推送，载荷是 ClientNoticeFeedDTO。
	// 首次拉取、定时拉取发现变化、以及紧急通道收到信号后重新拉取都会推它。
	EventNotice = "app:notice"
	// EventNoticeOpen 在用户点击「公告系统通知」时推送，载荷是公告 id。
	// 前端据此无视本地已读状态，把这条公告重新展示出来。
	EventNoticeOpen = "app:notice-open"
	// EventIncoming 在有设备要投递、且本机要求确认时推送，载荷是 IncomingDTO。
	// 前端弹出「接受 / 拒绝」后调 RespondIncoming。
	EventIncoming = "transfer:incoming"
	// EventIncomingCanceled 在请求超时或被另一端撤回时推送，前端据此关闭弹层。
	EventIncomingCanceled = "transfer:incoming-canceled"
	// EventOpenFiles 在「右键菜单 / 命令行 --send」把文件塞进待传清单时推送，
	// 载荷是 []FileDTO；前端据此直接渲染清单，不必再点一次选择文件。
	EventOpenFiles = "app:open-files"
	/**
	 * EventSelfCheck 是自检的流式逐项结果，载荷是单个 CheckDTO。
	 *
	 * 旧版 SelfCheck 同步跑完 2.5 秒的 mDNS 探测才一次性返回全部结果，
	 * 前端只能靠转圈掩盖——其实第一项（接收端状态）在毫秒级就已出结论。
	 * 流式推送让界面「逐项亮灯」：亮的顺序就是检查的顺序，每一项的延迟
	 * 都能看到，2.5 秒不再是一整块黑盒。SelfCheck（同步版）保留给测试与
	 * 一次性拉取场景。
	 */
	EventSelfCheck = "app:selfcheck"
	// EventSelfCheckDone 自检全部完成时推送（载荷是 []CheckDTO 快照）。
	EventSelfCheckDone = "app:selfcheck-done"
	// EventShotHotkey 是全局截图热键触发（载荷恒为 true）：前端据此
	// 拉起聊天截图的框选流程（框选画布在前端，热键只能负责呼出）。
	EventShotHotkey = "app:shot-hotkey"
	// EventPendingText 是「外部唤起携带来的文本」（yankdrop://send?text=…）：
	// 前端切到发送页并预填，用户选完设备点发送。
	EventPendingText = "app:pending-text"
)

// 同名文件冲突策略的合法取值。
const (
	ConflictRename    = "rename"
	ConflictOverwrite = "overwrite"
	ConflictSkip      = "skip"
)

func validConflictPolicy(s string) bool {
	return s == "" || s == ConflictRename || s == ConflictOverwrite || s == ConflictSkip
}
