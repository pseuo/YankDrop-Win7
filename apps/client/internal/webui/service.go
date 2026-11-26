// Package webui 是 Win7 版客户端的「图形界面」：一个只绑定 127.0.0.1 的
// 本地 HTTP 服务 + 内嵌单页应用，把聊天、网盘、传输三件事装进浏览器。
//
// 为什么使用浏览器界面：Win7 使用 Go 1.20 构建的 CLI，浏览器负责显示内嵌页面。

// 职责边界：
//   - internal/chat、internal/transfer、internal/drive 照常「上线」；
//   - 这里负责生命周期、mDNS 广播带出聊天端口、把状态与事件推给页面
//     （SSE）、把页面的动作翻译成协议调用。
//
// 管理页只绑定 127.0.0.1，局域网开放的网盘页另由来源检查、令牌和口令保护。
// Go 1.20 兼容性红线：本包不许 import log/slog、slices、maps、cmp；
// 日志统一走 internal/logging。构建脚本会预检依赖闭包，避免 Go 1.20 编译失败。
package webui

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/yankdrop/client/internal/autostart"
	"github.com/yankdrop/client/internal/chat"
	"github.com/yankdrop/client/internal/chatroom"
	"github.com/yankdrop/client/internal/config"
	"github.com/yankdrop/client/internal/crash"
	"github.com/yankdrop/client/internal/discovery"
	"github.com/yankdrop/client/internal/drive"
	"github.com/yankdrop/client/internal/logging"
	"github.com/yankdrop/client/internal/transfer"
	"github.com/yankdrop/client/internal/version"
)

// DefaultUIPort 是本地界面的默认端口。绑定 127.0.0.1，与网盘/传输端口
// 完全无关；被占用时给出明确的错误，让用户用 --addr 换一个。
const DefaultUIPort = 8588

const maxTransferLimit int64 = 10240 << 20

// maxReceiveBatchMB 是「单批接收上限」的上限值（1 TiB）。与 CLI 的
// --max-mb 同量纲（MiB）；0 = 不限。这个天花板只是防止把「字节」
// 误当「MiB」填进来（1 << 40 这类值显然是手滑）。
const maxReceiveBatchMB int64 = 1 << 20

// maxChatRetentionDays 是聊天保留期的上限（10 年）。再长就没有意义了，
// 而「把字节数误填进天数」这类手滑必须有个天花板接着。
const maxChatRetentionDays = 3650

// uiHeader 是全部 POST 端点的门槛（见包注释「安全边界」）。
const uiHeader = "X-Yankdrop-UI"

// QuietHoursCfg 是定时勿扰时段（与 GUI 的 QuietHoursDTO 同形）：
// HH:MM 24 小时制；End 早于 Start 视为跨零点；Start == End 全天生效。
type QuietHoursCfg struct {
	Enabled bool   `json:"enabled"`
	Start   string `json:"start,omitempty"`
	End     string `json:"end,omitempty"`
}

// Config 是 ui 模式的全部可持久化配置。
// 落盘在 config.Dir()/ui-settings.json；首次启动时沿用设备名与目录等既有设置。
type Config struct {
	DeviceName      string
	DestDir         string
	DriveDir        string
	DriveUploadPass string
	// Language 是页面界面语言（"zh" / "en"）；空串按 zh 处理。
	// 落 ui-settings.json；空值按中文显示。

	Language string
	// DiscoveryTarget 记住最后一次有效的跨网段搜索目标，不自动扫描。
	DiscoveryTarget string
	// ListenPort 是 QUIC 传输监听端口（0 = 系统分配），与 GUI 同义。
	ListenPort int
	// UIPort 是本地界面端口（0 = 默认 8588）。
	UIPort int
	// RequireConfirm 投递确认制（与 GUI 同名设置同语义）：true 时每笔
	// 投递先推给页面等人决策（2 分钟超时自动拒收）。「记住的设备」
	// （Trusted 指纹表）免询问。默认开——ui 页面此前「收到即落盘」，
	// 与 GUI 的确认制是同一处安全语义差距，本轮对齐。
	RequireConfirm bool
	// ReceiveMode 接收状态：online（默认）/ dnd（自动拒收）/ invisible
	// （停止 mDNS 广播）。见 receive.go。
	ReceiveMode string
	// QuietHours 定时勿扰时段（只在 online 时生效），见 receive.go。
	QuietHours QuietHoursCfg
	// Trusted 是「记住的设备」指纹表（投递免确认）。ui 自己维护，
	// 与 GUI 的信任表互不读取——两边各自记忆各自的邻居。
	Trusted []string
	// TrustedMeta 只保存名称和备注，不能代替 Trusted 授予免确认权限。
	TrustedMeta map[string]TrustedDeviceMeta
	// 直传的方向总上限，单位 B/s；0 表示不限速。
	SendLimitBytes    int64
	ReceiveLimitBytes int64
	// ConflictPolicy 是接收同名文件的策略：rename（默认）/ overwrite / skip。
	//
	// overwrite 是**破坏性**语义（会替换接收目录里已有的同名文件），
	// 所以页面上必须显式确认，且服务端要求请求里带 confirmOverwrite=true
	// ——只靠前端弹层不够，一次手滑的 fetch 就能清掉别人的文件。
	ConflictPolicy string
	// MaxReceiveMB 是单批（一次连接）接收上限，单位 MiB；0 = 不限。
	// 与 CLI 的 --max-mb 同义：超限的清单在规划阶段就被拒收，
	// 不会先写半个盘再报错。
	MaxReceiveMB int64
	// ShareRoot 是本机允许别人「取件」（transfer.Pull）的目录。
	// 空 = 关闭（只发不收，也拒绝别人来取）。
	ShareRoot string
	// ChatRetentionDays 是聊天消息（含附件存档）的保留天数；0 = 永久保留。
	//
	// 清理只在「启动时 + 每 6 小时」跑（见 startChatPrune）：聊天不是
	// 审计日志，但也不该在用户正聊着的时候突然少掉几屏历史——把删除
	// 放到空闲节拍上，用户能预期。附件只删 chat/files/ 子树里、且不再
	// 被任何保留消息引用的文件（chat.PruneBefore 的红线）。
	ChatRetentionDays int
	// AutostartMode 记住「开机自启」用什么形态启动：normal / minimized /
	// silent（见 internal/autostart）。这里只存形态，**不存开关状态**——
	// 开没开是操作系统的事实，每次 /api/state 现问一次（见 autostart.go），
	// 用户在「任务管理器 → 启动」里手动禁用后页面才能如实显示。
	AutostartMode string
}

// uiSettingsFileName 是本包自己的配置文件。
const uiSettingsFileName = "ui-settings.json"

// guiSettingsFileName 是桌面版（GUI）的设置文件——只读它取默认值。
const guiSettingsFileName = "settings.json"

// LoadConfig 读出 ui 配置：ui-settings.json 覆盖 GUI settings.json 的对应键，
// 都没有时按 GUI 的默认口径（设备名 = 主机名，目录 = ~/Downloads）。
//
// 上传口令的合并规则特殊：GUI 配置里的口令只作初始默认；ui-settings.json
// 里只要写入了 driveUploadPass 这个键（哪怕空串），就以它为准——
// 「在页面上清空口令」必须能落得住，不能每次启动被 GUI 的旧值复活。
func LoadConfig() Config {
	cfg := Config{}
	// 确认制的默认口径与 GUI 一致（开）——安全语义的默认值永远从紧，
	// 想关掉是显式动作。
	cfg.RequireConfirm = true
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		cfg.DestDir = filepath.Join(home, "Downloads")
	}
	if hn, err := os.Hostname(); err == nil && strings.TrimSpace(hn) != "" {
		cfg.DeviceName = strings.TrimSpace(hn)
	}
	if cfg.DeviceName == "" {
		cfg.DeviceName = "YankDrop"
	}
	base, err := config.Dir()
	if err != nil {
		return cfg
	}
	// GUI 的设置只取默认值（八个键），绝不写回——那是桌面版的地盘。
	if b, err := os.ReadFile(filepath.Join(base, guiSettingsFileName)); err == nil {
		var gui struct {
			DeviceName      string         `json:"deviceName"`
			DestDir         string         `json:"destDir"`
			DriveDir        string         `json:"driveDir"`
			DriveUploadPass string         `json:"driveUploadPass"`
			ListenPort      int            `json:"listenPort"`
			Language        string         `json:"language"`
			RequireConfirm  *bool          `json:"requireConfirm"`
			ReceiveMode     string         `json:"receiveMode"`
			QuietHours      *QuietHoursCfg `json:"quietHours"`
		}
		if json.Unmarshal(b, &gui) == nil {
			if strings.TrimSpace(gui.DeviceName) != "" {
				cfg.DeviceName = strings.TrimSpace(gui.DeviceName)
			}
			if strings.TrimSpace(gui.DestDir) != "" {
				cfg.DestDir = gui.DestDir
			}
			if strings.TrimSpace(gui.DriveDir) != "" {
				cfg.DriveDir = gui.DriveDir
			}
			if gui.DriveUploadPass != "" {
				cfg.DriveUploadPass = gui.DriveUploadPass
			}
			if gui.ListenPort > 0 && gui.ListenPort < 65536 {
				cfg.ListenPort = gui.ListenPort
			}
			if strings.TrimSpace(gui.Language) != "" {
				cfg.Language = strings.TrimSpace(gui.Language)
			}
			if gui.RequireConfirm != nil {
				cfg.RequireConfirm = *gui.RequireConfirm
			}
			if strings.TrimSpace(gui.ReceiveMode) != "" {
				cfg.ReceiveMode = normalizeReceiveMode(gui.ReceiveMode)
			}
			if gui.QuietHours != nil {
				cfg.QuietHours = *gui.QuietHours
			}
		}
	}
	// 自己的配置覆盖在上面。指针字段 = 「键存在」，空串也是有效值。
	if b, err := os.ReadFile(filepath.Join(base, uiSettingsFileName)); err == nil {
		var disk struct {
			DeviceName        string                       `json:"deviceName"`
			DestDir           string                       `json:"destDir"`
			DriveDir          string                       `json:"driveDir"`
			DriveUploadPass   *string                      `json:"driveUploadPass"`
			ListenPort        *int                         `json:"listenPort"`
			UIPort            *int                         `json:"uiPort"`
			Language          string                       `json:"language"`
			RequireConfirm    *bool                        `json:"requireConfirm"`
			ReceiveMode       string                       `json:"receiveMode"`
			QuietHours        *QuietHoursCfg               `json:"quietHours"`
			Trusted           []string                     `json:"trusted"`
			TrustedMeta       map[string]TrustedDeviceMeta `json:"trustedMeta"`
			SendLimitBytes    int64                        `json:"sendLimitBytes"`
			ReceiveLimitBytes int64                        `json:"receiveLimitBytes"`
			DiscoveryTarget   string                       `json:"discoveryTarget"`
			ConflictPolicy    string                       `json:"conflictPolicy"`
			MaxReceiveMB      int64                        `json:"maxReceiveMB"`
			ShareRoot         string                       `json:"shareRoot"`
			ChatRetentionDays int                          `json:"chatRetentionDays"`
			AutostartMode     string                       `json:"autostartMode"`
		}
		if json.Unmarshal(b, &disk) == nil {
			if strings.TrimSpace(disk.DeviceName) != "" {
				cfg.DeviceName = strings.TrimSpace(disk.DeviceName)
			}
			if strings.TrimSpace(disk.DestDir) != "" {
				cfg.DestDir = disk.DestDir
			}
			if strings.TrimSpace(disk.DriveDir) != "" {
				cfg.DriveDir = disk.DriveDir
			}
			if disk.DriveUploadPass != nil {
				cfg.DriveUploadPass = strings.TrimSpace(*disk.DriveUploadPass)
			}
			if disk.ListenPort != nil && *disk.ListenPort >= 0 && *disk.ListenPort < 65536 {
				cfg.ListenPort = *disk.ListenPort
			}
			if disk.UIPort != nil && *disk.UIPort >= 0 && *disk.UIPort < 65536 {
				cfg.UIPort = *disk.UIPort
			}
			if strings.TrimSpace(disk.Language) != "" {
				cfg.Language = strings.TrimSpace(disk.Language)
			}
			if disk.RequireConfirm != nil {
				cfg.RequireConfirm = *disk.RequireConfirm
			}
			if strings.TrimSpace(disk.ReceiveMode) != "" {
				cfg.ReceiveMode = normalizeReceiveMode(disk.ReceiveMode)
			}
			if disk.QuietHours != nil {
				cfg.QuietHours = *disk.QuietHours
			}
			if disk.Trusted != nil {
				cfg.Trusted = disk.Trusted
			}
			cfg.TrustedMeta = disk.TrustedMeta
			if disk.SendLimitBytes >= 0 && disk.SendLimitBytes <= maxTransferLimit {
				cfg.SendLimitBytes = disk.SendLimitBytes
			}
			if disk.ReceiveLimitBytes >= 0 && disk.ReceiveLimitBytes <= maxTransferLimit {
				cfg.ReceiveLimitBytes = disk.ReceiveLimitBytes
			}
			if target, _, err := discovery.ParseScanTarget(disk.DiscoveryTarget); err == nil {
				cfg.DiscoveryTarget = target
			}
			// 冲突策略：空 = 用默认 rename；未知值也收敛到 rename（不继承
			// GUI 的旧键，策略从来只有 ui 这一处写）。
			cfg.ConflictPolicy = normalizeConflictPolicy(disk.ConflictPolicy)
			if disk.MaxReceiveMB >= 0 && disk.MaxReceiveMB <= maxReceiveBatchMB {
				cfg.MaxReceiveMB = disk.MaxReceiveMB
			}
			// 保留天数：负数当手滑（回落 0 = 永久保留），超上限同样收敛，
			// 免得一个「999999 天」把界面显示成天文数字。
			if disk.ChatRetentionDays >= 0 && disk.ChatRetentionDays <= maxChatRetentionDays {
				cfg.ChatRetentionDays = disk.ChatRetentionDays
			}
			// 自启形态：未知值由 autostart.Normalize 收敛到 minimized。
			if autostart.Valid(disk.AutostartMode) {
				cfg.AutostartMode = string(autostart.Normalize(disk.AutostartMode))
			}
			// 共享目录只在还存在的时侯生效：目录被删了就别再对外宣称可拉取
			// （Pull 用的是启动时钉进服务的值，这里读不到也只是回落「关闭」）。
			if v := strings.TrimSpace(disk.ShareRoot); v != "" {
				if info, err := os.Stat(v); err == nil && info.IsDir() {
					cfg.ShareRoot = v
				}
			}
		}
	}
	cfg.ReceiveMode = normalizeReceiveMode(cfg.ReceiveMode)
	return cfg
}

// SaveConfig 把 ui 配置落盘（0600：里面有上传口令）。
func SaveConfig(cfg Config) error {
	base, err := config.Dir()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(base, 0o755); err != nil {
		return err
	}
	b, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(base, uiSettingsFileName), b, 0o600)
}

/* ── 事件广播（SSE）── */

// hub 维护订阅了 /api/events 的页面连接。广播永不阻塞：
// 页面卡住就丢弃事件（下一轮快照会补上），绝不能拖慢传输。
type hub struct {
	mu   sync.Mutex
	subs map[chan []byte]struct{}
}

func newHub() *hub { return &hub{subs: make(map[chan []byte]struct{})} }

func (h *hub) add() chan []byte {
	ch := make(chan []byte, 64)
	h.mu.Lock()
	h.subs[ch] = struct{}{}
	h.mu.Unlock()
	return ch
}

func (h *hub) remove(ch chan []byte) {
	h.mu.Lock()
	delete(h.subs, ch)
	h.mu.Unlock()
}

// broadcast 推一条 SSE 帧。队列满的订阅者直接被踢掉（它已经跟不上了）。
func (h *hub) broadcast(event string, payload any) {
	data, err := json.Marshal(payload)
	if err != nil {
		return
	}
	buf := make([]byte, 0, len(event)+len(data)+16)
	buf = append(buf, "event: "...)
	buf = append(buf, event...)
	buf = append(buf, '\n', 'd', 'a', 't', 'a', ':')
	buf = append(buf, data...)
	buf = append(buf, '\n', '\n')

	h.mu.Lock()
	for ch := range h.subs {
		select {
		case ch <- buf:
		default:
			close(ch)
			delete(h.subs, ch)
		}
	}
	h.mu.Unlock()
}

/* ── DTO ── */

// PeerInfo 是设备表的一行（discovery.Peer 的页面视图）。
type PeerInfo struct {
	Name        string `json:"name"`
	Addr        string `json:"addr"`
	Fingerprint string `json:"fingerprint,omitempty"`
	ChatPort    int    `json:"chatPort,omitempty"`
	Compatible  bool   `json:"compatible"`
	Version     string `json:"version,omitempty"`
	AppVersion  string `json:"appVersion,omitempty"`
	LastSeen    int64  `json:"lastSeen"`
}

// DriveStateDTO 是网盘共享的状态快照。
type DriveStateDTO struct {
	Active        bool   `json:"active"`
	URL           string `json:"url,omitempty"`
	Port          int    `json:"port,omitempty"`
	Token         string `json:"token,omitempty"`
	ExpiresAt     int64  `json:"expiresAt,omitempty"`
	Root          string `json:"root,omitempty"`
	UploadEnabled bool   `json:"uploadEnabled,omitempty"`
}

// StateDTO 是 /api/state 的整体快照。
type StateDTO struct {
	Version          string        `json:"version"`
	DeviceName       string        `json:"deviceName"`
	Fingerprint      string        `json:"fingerprint"`
	ShortFingerprint string        `json:"shortFp"`
	DestDir          string        `json:"destDir"`
	DriveDir         string        `json:"driveDir"`
	ListenPort       int           `json:"listenPort"`
	UIPort           int           `json:"uiPort"`
	Language         string        `json:"language"`
	Receiving        bool          `json:"receiving"`
	ReceivePort      int           `json:"receivePort"`
	ChatReady        bool          `json:"chatReady"`
	ChatPort         int           `json:"chatPort"`
	ChatAddresses    []string      `json:"chatAddresses"`
	UploadPassSet    bool          `json:"uploadPassSet"`
	Drive            DriveStateDTO `json:"drive"`
	DiscoveryTarget  string        `json:"discoveryTarget"`
	DiscoveryReady   bool          `json:"discoveryReady"`
	DiscoveryError   string        `json:"discoveryError"`
	DiscoveryScan    ScanDTO       `json:"discoveryScan"`
	// 接收状态与确认制（receive.go）：页面画三态开关、勿扰时段
	// 输入框与状态徽标全靠这几个字段。
	ReceiveMode    string        `json:"receiveMode"`
	QuietActive    bool          `json:"quietActive"`
	QuietHours     QuietHoursCfg `json:"quietHours"`
	RequireConfirm bool          `json:"requireConfirm"`
	// DndUntil 是勿扰小睡的恢复时刻（Unix 秒；0 = 没有小睡在生效）。
	DndUntil          int64 `json:"dndUntil,omitempty"`
	SendLimitBytes    int64 `json:"sendLimitBytes"`
	ReceiveLimitBytes int64 `json:"receiveLimitBytes"`
	// 接收策略（第 7 项）与共享目录（第 8 项）。
	ConflictPolicy string `json:"conflictPolicy"`
	MaxReceiveMB   int64  `json:"maxReceiveMB"`
	ShareRoot      string `json:"shareRoot"`
	// 聊天保留期（第 10 项）：0 = 永久保留。
	ChatRetentionDays int `json:"chatRetentionDays"`
	// 开机自启（第 13 项）：开关状态现问系统，形态来自配置。
	Autostart AutostartDTO `json:"autostart"`
}

// AutostartDTO 是设置页「开机自启」区块的视图。
type AutostartDTO struct {
	Enabled   bool   `json:"enabled"`
	Supported bool   `json:"supported"`
	Mode      string `json:"mode"`
}

// ChatContactDTO 是联系人列表的一行（与 GUI 的同名字段同口径）。
type ChatContactDTO struct {
	FP         string `json:"fp"`
	Name       string `json:"name"`
	AddedAt    int64  `json:"addedAt"`
	LastMsgAt  int64  `json:"lastMsgAt,omitempty"`
	Online     bool   `json:"online"`
	Addr       string `json:"addr,omitempty"`
	ChatPort   int    `json:"chatPort,omitempty"`
	ManualAddr string `json:"manualAddr,omitempty"`
	ChatAddr   string `json:"chatAddr,omitempty"`
	Compatible bool   `json:"compatible"`
	Pinned     bool   `json:"pinned"`
	// Unread 是这个会话的未读条数（ui 页面角标用）。
	Unread int `json:"unread,omitempty"`
}

// HistoryItem 是一条传输/文本/网盘记录（页面「记录」表与落盘 jsonl 同形）。
type HistoryItem struct {
	Time       int64    `json:"time"`
	Kind       string   `json:"kind"` // transfer / text / drive
	Direction  string   `json:"direction"`
	Peer       string   `json:"peer,omitempty"`
	FileName   string   `json:"fileName,omitempty"`
	FileCount  int      `json:"fileCount,omitempty"`
	TotalBytes int64    `json:"totalBytes,omitempty"`
	OK         bool     `json:"ok"`
	Error      string   `json:"error,omitempty"`
	Paths      []string `json:"paths,omitempty"`
}

// TaskDTO 是一笔传输任务（发送或接收）的页面视图。
type TaskDTO struct {
	ID         string `json:"id"`
	Dir        string `json:"dir"`   // send / recv
	State      string `json:"state"` // running / done / failed / canceled
	Peer       string `json:"peer,omitempty"`
	FileName   string `json:"fileName,omitempty"`
	FileCount  int    `json:"fileCount,omitempty"`
	BytesDone  int64  `json:"bytesDone,omitempty"`
	BytesTotal int64  `json:"bytesTotal,omitempty"`
	// BytesPerSec / EtaMs 由 startTasksSweeper 采样填入：只在 running 时
	// 有意义，进入终态时清零（「已完成，还剩 3 秒」是荒谬的）。
	BytesPerSec int64 `json:"bytesPerSec,omitempty"`
	EtaMs       int64 `json:"etaMs,omitempty"`
	Verifying   bool  `json:"verifying,omitempty"`
	Verified    bool  `json:"verified,omitempty"`
	Paused      bool  `json:"paused,omitempty"`
	CanPause    bool  `json:"canPause,omitempty"`
	// SavedPaths 是接收任务的落盘路径（「打开所在文件夹」按钮用）。
	// 只存在于任务快照里，不落盘——历史有自己的 Paths 字段。
	SavedPaths []string `json:"savedPaths,omitempty"`
	Texts      []string `json:"texts,omitempty"`
	Err        string   `json:"err,omitempty"`
	StartedAt  int64    `json:"startedAt"`
	EndedAt    int64    `json:"endedAt,omitempty"`
}

// task 是内存里的任务实体（TaskDTO 的超集，cancel 供取消用）。
type task struct {
	dto    TaskDTO
	cancel context.CancelFunc
	gate   *transfer.Gate
	hidden bool // 接收清单到达前，探测／哑连接不展示为任务。

	// 速度采样（只在 s.mu 下读写）：lastBytes/lastAt 是上一个采样点，
	// rate 是 EWMA 平滑后的字节/秒——直接用「两次之差」会让数字乱跳。
	lastBytes int64
	lastAt    time.Time
	rate      float64
}

/* ── Service ── */

// Service 聚合 ui 模式的全部状态。锁规则与其他内部服务一致：
// s.mu 保护字段与 map；broadcast 只拿 hub 自己的锁，绝不在持 s.mu 时
// 做慢 IO（落盘/网络），避免一次广播把整台服务的锁拖住。
type Service struct {
	mu             sync.Mutex
	cfg            Config
	configSaveMu   sync.Mutex
	sendLimiter    *transfer.BandwidthLimiter
	receiveLimiter *transfer.BandwidthLimiter

	// 身份（Start 时确定，之后只读）。
	fp string

	// SSE 广播。
	hub *hub

	// 设备发现：各来源独立保存，再合并成页面与聊天共用的设备表。
	browseCancel   context.CancelFunc
	peers          map[string]PeerInfo // key = addr
	mdnsPeers      map[string]discovery.Peer
	unicastPeers   map[string]discovery.Peer
	discoveryReady bool
	discoveryError string
	scan           ScanDTO
	scanNext       uint64
	scanCancel     context.CancelFunc
	scanDone       chan struct{}

	// 接收端。
	recvSrv    *transfer.Server
	recvCancel context.CancelFunc
	recvDone   chan struct{}
	receiving  bool
	recvPort   int

	// 聊天。
	chatSrv       *chat.Server
	chatPort      int
	chatAddresses []string
	chatMu        sync.Mutex // 串行化发送（与 desktop.ChatSend 同一语义）

	// rooms 是群聊编排层（chatroom.Hub，与 GUI 共用同一份实现）。
	// 本 Service 以 chatroom.Env 身份接入（见 room.go 的粘合点）。
	rooms *chatroom.Hub

	// 跨网中转（relay.go）：上传任务表（id → 任务），按提交顺序展示。
	relayTasks map[string]*relayTaskState
	relayIDs   []string

	// 网盘。
	drive      *driveState
	driveTimer *time.Timer

	// 传输任务与记录。
	tasks    map[string]*task
	taskIDs  []string // 稳定的展示顺序（老的在前）
	nextTask int
	sending  bool // 同一时刻只允许一笔发送（与 GUI 的 beginSend 同语义）
	hist     []HistoryItem
	histMu   sync.Mutex

	// 未读计数（convKey → 条数），随消息推送，打开会话时清零。
	unread map[string]int
	// lastTyping 是「正在输入」的节流表（convKey → 上次发送时刻）。
	lastTyping map[string]time.Time

	// 等待人工决策的投递（接收确认制，receive.go）：单槽，
	// 第二笔投递在确认中到来时立即被拒。
	pending *incomingAsk

	// 勿扰小睡（receive.go）：内存态，不落盘——重启后勿扰本来就
	// 回到配置里的 ReceiveMode。
	dndTimer       *time.Timer
	dndGen         uint64
	dndRestoreFrom string
	dndRestoreAt   time.Time

	// 生命周期。
	ctx    context.Context
	cancel context.CancelFunc
}

// driveState 是网盘共享的运行态（与 desktop.driveState 同构）。
type driveState struct {
	srv     *drive.Server
	url     string
	port    int
	token   string
	expires time.Time
}

// New 创建服务。身份（证书指纹）在这里一并确定：
// transfer.CertificateFingerprint 会加载或生成落盘的自签证书，
// 与传输、聊天共用同一张证书——对方看到的「身份码」在任何入口都一致。
func New(cfg Config) *Service {
	s := &Service{
		cfg:            cloneConfig(cfg),
		sendLimiter:    transfer.NewBandwidthLimiter(cfg.SendLimitBytes),
		receiveLimiter: transfer.NewBandwidthLimiter(cfg.ReceiveLimitBytes),
		hub:            newHub(),
		peers:          make(map[string]PeerInfo),
		mdnsPeers:      make(map[string]discovery.Peer),
		unicastPeers:   make(map[string]discovery.Peer),
		tasks:          make(map[string]*task),
		unread:         make(map[string]int),
		fp:             transfer.CertificateFingerprint(),
		nextTask:       1,
		// Start 之前（单测直连 handler）也要有可用的 ctx：聊天发送、
		// 控制帧都从它派生超时。Start 会换成真正的可取消 ctx。
		ctx:    context.Background(),
		cancel: func() {},
	}
	// 群聊编排层：本 Service 充当 chatroom.Env。钩子保持 ui 侧既有行为：
	// 群消息落库后加房间未读并推 toast；invite 落了新联系人后刷新联系人。
	s.rooms = chatroom.NewHub(s)
	s.rooms.OnMessageIngested = s.onGroupIngested
	s.rooms.OnContactsChanged = s.emitChatContacts
	return s
}

// Start 拉起聊天监听、设备发现与本地 HTTP 界面，返回界面地址。
// 接收端默认一起启动（ui 模式就是「常驻可收」的形态），StartReceive
// 失败不拖垮整体——传输挂了聊天和网盘还活着，逐项提示。
func (s *Service) Start(uiAddr string) (string, error) {
	ctx, cancel := context.WithCancel(context.Background())
	s.mu.Lock()
	s.ctx = ctx
	s.cancel = cancel
	cfg := s.cfg
	s.mu.Unlock()

	if err := os.MkdirAll(cfg.DestDir, 0o755); err != nil {
		cancel()
		return "", fmt.Errorf("接收目录不可用：%w", err)
	}
	if err := s.startChat(); err != nil {
		cancel()
		return "", err
	}
	s.startDiscovery()
	s.loadHistory()
	s.startTasksSweeper(ctx)
	// 聊天保留期清理（prune.go）：保留期为 0 时什么都不起。
	s.startChatPrune(ctx)

	mux := http.NewServeMux()
	s.routes(mux)
	srv := &http.Server{Addr: uiAddr, Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	ln, err := net.Listen("tcp", uiAddr)
	if err != nil {
		cancel()
		return "", fmt.Errorf("本地界面监听 %s 失败：%w（端口被占用？可用 --addr 换一个）", uiAddr, err)
	}

	crash.Guard("webui-http", func() {
		if err := srv.Serve(ln); err != nil && err != http.ErrServerClosed {
			logf("本地界面退出：%v", err)
		}
	})
	go func() {
		<-ctx.Done()
		_ = srv.Close()
	}()

	// 默认开接收：ui 模式的定位是「Win7 上的常驻客户端」。
	if err := s.StartReceive(); err != nil {
		logf("接收端启动失败：%v", err)
	}
	// 定时勿扰的翻牌循环（进 / 出时段推 state + toast）。
	go crash.Guard("webui-quiet-hours", func() { s.startQuietHoursLoop(ctx) })
	s.emitState()

	url := fmt.Sprintf("http://127.0.0.1:%d", portFromAddr(ln.Addr().String()))
	return url, nil
}

// Stop 关闭全部监听与广播。多次调用安全。
func (s *Service) Stop() {
	s.mu.Lock()
	cancel := s.cancel
	s.mu.Unlock()
	s.stopDiscoveryScan()
	s.StopReceive()
	s.stopChat()
	s.stopDrive()
	s.mu.Lock()
	bc := s.browseCancel
	s.browseCancel = nil
	s.mu.Unlock()
	if bc != nil {
		bc()
	}
	if cancel != nil {
		cancel()
	}
}

// Cfg 返回当前配置快照（只读用途）。
func (s *Service) Cfg() Config {
	s.mu.Lock()
	defer s.mu.Unlock()
	return cloneConfig(s.cfg)
}

func cloneConfig(cfg Config) Config {
	cfg.Trusted = append([]string(nil), cfg.Trusted...)
	if cfg.TrustedMeta != nil {
		meta := make(map[string]TrustedDeviceMeta, len(cfg.TrustedMeta))
		for fp, value := range cfg.TrustedMeta {
			meta[fp] = value
		}
		cfg.TrustedMeta = meta
	}
	return cfg
}

// 保存锁先于取快照：较早的修改不能在较新的撤销之后写回旧信任表。
func (s *Service) saveConfig() error {
	s.configSaveMu.Lock()
	defer s.configSaveMu.Unlock()
	return SaveConfig(s.Cfg())
}

/* ── 设备发现 ── */

// startDiscovery 起一个 mDNS 浏览循环：200ms 对齐一次「当前全集」
// （与 desktop.StartDiscovery 同一口径），变化才广播。
func (s *Service) startDiscovery() {
	ctx, cancel := context.WithCancel(s.ctx)
	s.mu.Lock()
	s.browseCancel = cancel
	s.mu.Unlock()

	crash.Guard("webui-discovery", func() {
		browser, err := discovery.Browse(ctx)
		var events <-chan discovery.Peer
		var errs <-chan error
		if err != nil {
			logf("mDNS 搜索失败：%v", err)
		} else {
			defer browser.Close()
			events, errs = browser.Events(), browser.Errors()
		}
		ticker := time.NewTicker(200 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case p, ok := <-events:
				if !ok {
					events = nil
					continue
				}
				s.upsertPeer(p)
			case err, ok := <-errs:
				if !ok {
					errs = nil
					continue
				}
				logf("mDNS 出错：%v", err)
			case <-ticker.C:
				if browser != nil {
					s.syncPeers(browser.Set())
				} else {
					s.syncPeers(nil)
				}
			}
		}
	})
}

func (s *Service) upsertPeer(p discovery.Peer) {
	s.mu.Lock()
	s.mdnsPeers[p.Addr()] = p
	changed := s.mergePeersLocked(time.Now())
	snapshot := s.snapshotPeersLocked()
	s.mu.Unlock()
	s.emitPeerChanges(changed, snapshot)
}

// syncPeers 只替换 mDNS 来源；单播搜索结果单独按 TTL 淘汰。
func (s *Service) syncPeers(list []discovery.Peer) {
	s.mu.Lock()
	s.mdnsPeers = make(map[string]discovery.Peer, len(list))
	for _, p := range list {
		s.mdnsPeers[p.Addr()] = p
	}
	changed := s.mergePeersLocked(time.Now())
	snapshot := s.snapshotPeersLocked()
	s.mu.Unlock()
	s.emitPeerChanges(changed, snapshot)
}

func (s *Service) snapshotPeersLocked() []PeerInfo {
	out := make([]PeerInfo, 0, len(s.peers))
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

// peerByFingerprint 在设备表里按指纹找设备（谁在线、聊天端口多少）。
func (s *Service) peerByFingerprint(fp string) (PeerInfo, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.peerByFingerprintLocked(fp)
}

// peerByFingerprintLocked 是 peerByFingerprint 的持锁版本：
// sync.Mutex 不可重入，chatContactsLocked 这类「调用方已持锁」的路径
// 必须走这里，否则直接死锁（测试真的抓到过）。
func (s *Service) peerByFingerprintLocked(fp string) (PeerInfo, bool) {
	fp = strings.ToLower(fp)
	for _, p := range s.peers {
		if strings.EqualFold(p.Fingerprint, fp) {
			return p, true
		}
	}
	return PeerInfo{}, false
}

func peerInfoOf(p discovery.Peer) PeerInfo {
	last := p.LastSeen.Unix()
	if p.LastSeen.IsZero() {
		last = time.Now().Unix()
	}
	return PeerInfo{
		Name:        p.Name,
		Addr:        p.Addr(),
		Fingerprint: strings.ToLower(p.Fingerprint),
		ChatPort:    p.ChatPort,
		Compatible:  p.Compatible(),
		Version:     p.Version,
		AppVersion:  p.AppVersion,
		LastSeen:    last,
	}
}

/* ── 状态快照 ── */

func (s *Service) stateLocked() StateDTO {
	st := StateDTO{
		Version:           version.Version,
		SendLimitBytes:    s.cfg.SendLimitBytes,
		ReceiveLimitBytes: s.cfg.ReceiveLimitBytes,
		DeviceName:        s.cfg.DeviceName,
		Fingerprint:       s.fp,
		ShortFingerprint:  transfer.ShortFingerprint(s.fp),
		DestDir:           s.cfg.DestDir,
		DriveDir:          s.cfg.DriveDir,
		ListenPort:        s.cfg.ListenPort,
		UIPort:            s.cfg.UIPort,
		// 空串按 zh 下发（页面端 t() 也兜底，但 state 里给规范值省得各处判断）。
		Language:        normalizeUILanguage(s.cfg.Language),
		Receiving:       s.receiving,
		ReceivePort:     s.recvPort,
		ChatReady:       s.chatSrv != nil && s.chatPort > 0,
		ChatPort:        s.chatPort,
		ChatAddresses:   append([]string{}, s.chatAddresses...),
		UploadPassSet:   s.cfg.DriveUploadPass != "",
		DiscoveryTarget: s.cfg.DiscoveryTarget,
		DiscoveryReady:  s.discoveryReady && s.receiving && normalizeReceiveMode(s.cfg.ReceiveMode) != receiveModeInvisible,
		DiscoveryError:  s.discoveryError,
		DiscoveryScan:   s.scan,
	}
	if s.drive != nil {
		st.Drive = DriveStateDTO{
			Active: true, URL: s.drive.url, Port: s.drive.port,
			ExpiresAt: s.drive.expires.Unix(), Root: s.cfg.DriveDir,
			UploadEnabled: s.cfg.DriveUploadPass != "",
		}
	} else {
		st.Drive = DriveStateDTO{Root: s.cfg.DriveDir, UploadEnabled: s.cfg.DriveUploadPass != ""}
	}
	// 接收状态与确认制：receiveMode 落盘值规范成三态之一；
	// quietActive 现算（节拍循环只推变化，快照永远给当下真值）。
	st.ReceiveMode = normalizeReceiveMode(s.cfg.ReceiveMode)
	st.QuietActive = quietActive(s.cfg.QuietHours, time.Now())
	st.QuietHours = s.cfg.QuietHours
	st.RequireConfirm = s.cfg.RequireConfirm
	st.ConflictPolicy = normalizeConflictPolicy(s.cfg.ConflictPolicy)
	st.MaxReceiveMB = s.cfg.MaxReceiveMB
	st.ShareRoot = s.cfg.ShareRoot
	st.ChatRetentionDays = s.cfg.ChatRetentionDays
	// 开机自启：现问系统一次。查注册表 / stat 一个文件都是微秒级，
	// 但「用户在任务管理器里禁用后页面必须立刻如实显示」值这个代价。
	st.Autostart = currentAutostart(s.cfg.AutostartMode)
	if ok, at := s.dndSnoozeStateLocked(); ok {
		st.DndUntil = at.Unix()
	}
	return st
}

// normalizeConflictPolicy 把落盘值收敛成三选一（空 = rename，与 CLI
// 的默认一致）。未知值一律回落 rename：宁可多留一个文件，不误删。
func normalizeConflictPolicy(v string) string {
	switch strings.ToLower(strings.TrimSpace(v)) {
	case "overwrite":
		return "overwrite"
	case "skip":
		return "skip"
	default:
		return "rename"
	}
}

// conflictPolicyOf 把配置值换成 transfer 包的策略常量。
func conflictPolicyOf(v string) transfer.ConflictPolicy {
	switch normalizeConflictPolicy(v) {
	case "overwrite":
		return transfer.ConflictOverwrite
	case "skip":
		return transfer.ConflictSkip
	default:
		return transfer.ConflictRename
	}
}

func (s *Service) emitState() {
	s.mu.Lock()
	st := s.stateLocked()
	s.mu.Unlock()
	s.hub.broadcast("state", st)
}

/* ── HTTP 装配 ── */

// routes 注册全部端点。GET 是只读（页面 / 事件流 / 文件），
// POST 全部过 guard 门槛。
func (s *Service) routes(mux *http.ServeMux) {
	mux.HandleFunc("/", s.handleIndex)
	mux.HandleFunc("/api/events", s.handleEvents)
	mux.HandleFunc("/api/state", func(w http.ResponseWriter, r *http.Request) {
		s.mu.Lock()
		st := s.stateLocked()
		s.mu.Unlock()
		writeJSON(w, st)
	})
	mux.HandleFunc("/api/peers", func(w http.ResponseWriter, r *http.Request) {
		s.mu.Lock()
		peers := s.snapshotPeersLocked()
		s.mu.Unlock()
		writeJSON(w, map[string]any{"peers": peers})
	})
	mux.HandleFunc("/api/history", func(w http.ResponseWriter, r *http.Request) {
		s.histMu.Lock()
		items := append([]HistoryItem(nil), s.hist...)
		s.histMu.Unlock()
		writeJSON(w, map[string]any{"items": items})
	})

	mux.HandleFunc("/api/discovery/state", s.handleDiscoveryState)
	mux.Handle("/api/discovery/scan", s.guard(http.HandlerFunc(s.handleDiscoveryScan)))
	mux.Handle("/api/discovery/cancel", s.guard(http.HandlerFunc(s.handleDiscoveryCancel)))
	mux.Handle("/api/settings", s.guard(http.HandlerFunc(s.handleSettings)))
	// 开机自启（autostart.go）：直接作用于操作系统，开关状态现问现答。
	mux.Handle("/api/autostart", s.guard(http.HandlerFunc(s.handleAutostart)))
	mux.Handle("/api/receive", s.guard(http.HandlerFunc(s.handleReceiveToggle)))
	// 接收确认制与三态接收（receive.go）。
	mux.Handle("/api/incoming/respond", s.guard(http.HandlerFunc(s.handleIncomingRespond)))
	mux.Handle("/api/receive/mode", s.guard(http.HandlerFunc(s.handleReceiveMode)))
	mux.Handle("/api/receive/snooze", s.guard(http.HandlerFunc(s.handleReceiveSnooze)))
	// 转寄 / 转发（forward.go）：记录转发给第三台设备、聊天消息转发。
	mux.Handle("/api/forward", s.guard(http.HandlerFunc(s.handleForward)))
	mux.Handle("/api/chat/forward", s.guard(http.HandlerFunc(s.handleChatForward)))
	mux.Handle("/api/send", s.guard(http.HandlerFunc(s.handleSend)))
	mux.Handle("/api/send-text", s.guard(http.HandlerFunc(s.handleSendText)))
	mux.Handle("/api/cancel", s.guard(http.HandlerFunc(s.handleCancel)))
	mux.Handle("/api/pause", s.guard(http.HandlerFunc(s.handlePause)))
	mux.Handle("/api/trusted/devices", s.guard(http.HandlerFunc(s.handleTrustedDevices)))
	mux.Handle("/api/trusted/device", s.guard(http.HandlerFunc(s.handleTrustedDevice)))

	mux.Handle("/api/chat/contacts", s.guard(http.HandlerFunc(s.handleChatContacts)))
	mux.Handle("/api/chat/contact", s.guard(http.HandlerFunc(s.handleChatContact)))
	mux.Handle("/api/chat/history", s.guard(http.HandlerFunc(s.handleChatHistory)))
	mux.Handle("/api/chat/send", s.guard(http.HandlerFunc(s.handleChatSend)))
	mux.Handle("/api/chat/react", s.guard(http.HandlerFunc(s.handleChatReact)))
	mux.Handle("/api/chat/recall", s.guard(http.HandlerFunc(s.handleChatRecall)))
	mux.Handle("/api/chat/resend", s.guard(http.HandlerFunc(s.handleChatResend)))
	mux.Handle("/api/chat/edit", s.guard(http.HandlerFunc(s.handleChatEdit)))
	mux.Handle("/api/chat/read", s.guard(http.HandlerFunc(s.handleChatRead)))
	mux.Handle("/api/chat/typing", s.guard(http.HandlerFunc(s.handleChatTyping)))
	mux.Handle("/api/chat/pull", s.guard(http.HandlerFunc(s.handleChatPull)))
	// 聊天增强（chatdata.go）：跨会话搜索 / 置顶 / 备份恢复；
	// 导出与备份是 GET 下载（只读、无副作用，不进 guard），
	// 恢复是 POST multipart（过 guard）。
	mux.Handle("/api/chat/search", s.guard(http.HandlerFunc(s.handleChatSearch)))
	mux.Handle("/api/chat/pin", s.guard(http.HandlerFunc(s.handleChatPin)))
	mux.Handle("/api/chat/restore", s.guard(http.HandlerFunc(s.handleChatRestore)))
	mux.HandleFunc("/api/chat/export", s.handleChatExport)
	mux.HandleFunc("/api/chat/backup", s.handleChatBackup)
	// 群聊：列表 / 生命周期（建/邀/退/踢/转/公告）/ 历史 / 发送 / 补拉。
	mux.Handle("/api/chat/rooms", s.guard(http.HandlerFunc(s.handleChatRooms)))
	mux.Handle("/api/chat/room", s.guard(http.HandlerFunc(s.handleChatRoom)))
	mux.Handle("/api/chat/room/history", s.guard(http.HandlerFunc(s.handleChatRoomHistory)))
	mux.Handle("/api/chat/room/send", s.guard(http.HandlerFunc(s.handleChatRoomSend)))
	mux.Handle("/api/chat/room/pull", s.guard(http.HandlerFunc(s.handleChatRoomPull)))
	// 文件读取是 GET（图片/音频的内联展示与附件下载），不在 guard 之列；
	// 它有自己的白名单闸（只放行聊天附件目录），见 handleChatFile。
	mux.HandleFunc("/api/chat/file", s.handleChatFile)

	// 跨网中转：登录态 / 登录 / 登出 / 发送 / 任务快照。
	mux.Handle("/api/relay/state", s.guard(http.HandlerFunc(s.handleRelayState)))
	mux.Handle("/api/relay/login", s.guard(http.HandlerFunc(s.handleRelayLogin)))
	mux.Handle("/api/relay/logout", s.guard(http.HandlerFunc(s.handleRelayLogout)))
	mux.Handle("/api/relay/send", s.guard(http.HandlerFunc(s.handleRelaySend)))
	mux.Handle("/api/relay/receive", s.guard(http.HandlerFunc(s.handleRelayReceive)))
	mux.Handle("/api/relay/tasks", s.guard(http.HandlerFunc(s.relaySnapshot)))
	mux.Handle("/api/relay/resume", s.guard(http.HandlerFunc(s.handleRelayResume)))
	// 历史记录：清空是 POST（过 guard），CSV 导出是 GET 下载（只读）。
	mux.Handle("/api/history/clear", s.guard(http.HandlerFunc(s.handleHistoryClear)))
	mux.Handle("/api/history/open", s.guard(http.HandlerFunc(s.handleOpenInFolder)))
	// 日志目录（logs.go）：固定路径，不收页面参数。
	mux.Handle("/api/logs/open", s.guard(http.HandlerFunc(s.handleOpenLogDir)))
	mux.HandleFunc("/api/history/export.csv", s.handleHistoryExport)
	mux.Handle("/api/drive/on", s.guard(http.HandlerFunc(s.handleDriveOn)))
	mux.Handle("/api/drive/off", s.guard(http.HandlerFunc(s.handleDriveOff)))
	mux.Handle("/api/drive/rotate", s.guard(http.HandlerFunc(s.handleDriveRotate)))
	mux.Handle("/api/drive/pass", s.guard(http.HandlerFunc(s.handleDrivePass)))
	mux.HandleFunc("/api/drive/qr.png", s.handleDriveQR)
}

// guard 给 POST 端点套上三道闸：必须是 POST；必须带 X-Yankdrop-UI；
// 带了 Origin 的话必须来自本机回环（恶意网页发 fetch 会被 CORS
// 预检拦住——我们从不返回放行跨站的头）。
func (s *Service) guard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if r.Header.Get(uiHeader) == "" {
			http.Error(w, "missing ui header", http.StatusForbidden)
			return
		}
		if orig := r.Header.Get("Origin"); orig != "" {
			u, err := url.Parse(orig)
			if err != nil || !isLoopbackHost(u.Hostname()) {
				http.Error(w, "cross-origin request", http.StatusForbidden)
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

func isLoopbackHost(host string) bool {
	host = strings.TrimSpace(host)
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	if host == "localhost" || strings.HasSuffix(host, ".localhost") {
		return true
	}
	if ip := net.ParseIP(host); ip != nil {
		return ip.IsLoopback()
	}
	return false
}

// handleIndex 服务内嵌页面。Cache-Control 明确禁缓存：
// 升级后浏览器（尤其 Win7 上那台老 Chrome）拿到旧页面会连不上新端点。
func (s *Service) handleIndex(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/" {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(pageHTML)
}

// handleEvents 是 SSE 事件流。订阅即收一条 state 快照，之后靠广播。
func (s *Service) handleEvents(w http.ResponseWriter, r *http.Request) {
	fl, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming unsupported", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-store")

	ch := s.hub.add()
	defer s.hub.remove(ch)

	s.mu.Lock()
	st := s.stateLocked()
	s.mu.Unlock()
	writeSSE(w, "state", st)
	fl.Flush()

	keepalive := time.NewTicker(15 * time.Second)
	defer keepalive.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case b, open := <-ch:
			if !open {
				return
			}
			if _, err := w.Write(b); err != nil {
				return
			}
			fl.Flush()
		case <-keepalive.C:
			if _, err := w.Write([]byte(": ping\n\n")); err != nil {
				return
			}
			fl.Flush()
		}
	}
}

func writeSSE(w io.Writer, event string, payload any) {
	data, err := json.Marshal(payload)
	if err != nil {
		return
	}
	fmt.Fprintf(w, "event: %s\ndata: %s\n\n", event, data)
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(v)
}

func writeJSONStatus(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func fail(w http.ResponseWriter, code int, msg string) {
	writeJSONStatus(w, code, map[string]any{"ok": false, "error": msg})
}

// jsonDecodeBody 读取并解码一个有上限的 JSON 请求体；失败时已写出错误响应。
func jsonDecodeBody(w http.ResponseWriter, r *http.Request, v any) error {
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(v); err != nil {
		fail(w, http.StatusBadRequest, "请求格式无效")
		return err
	}
	return nil
}

func okJSON(w http.ResponseWriter, v any) {
	if v == nil {
		v = map[string]any{"ok": true}
	}
	writeJSON(w, v)
}

/* ── 设置 ── */

// settingsInput 是 /api/settings 的请求体。全部字段用指针：
// 键存在才更新，缺省一律「不改」（部分更新语义）。
type settingsInput struct {
	DeviceName        *string        `json:"deviceName"`
	DestDir           *string        `json:"destDir"`
	DriveDir          *string        `json:"driveDir"`
	DriveUploadPass   *string        `json:"driveUploadPass"`
	ListenPort        *int           `json:"listenPort"`
	Language          *string        `json:"language"`
	RequireConfirm    *bool          `json:"requireConfirm"`
	QuietHours        *QuietHoursCfg `json:"quietHours"`
	SendLimitBytes    *int64         `json:"sendLimitBytes"`
	ReceiveLimitBytes *int64         `json:"receiveLimitBytes"`
	ConflictPolicy    *string        `json:"conflictPolicy"`
	// ConfirmOverwrite 是「切换冲突策略为 overwrite」的显式确认。
	// 只在前端弹层点过「我知道会覆盖已有文件」才会带 true；
	// 服务端不接受「悄悄设成 overwrite」——这是破坏性语义。
	ConfirmOverwrite bool    `json:"confirmOverwrite"`
	MaxReceiveMB     *int64  `json:"maxReceiveMB"`
	ShareRoot        *string `json:"shareRoot"`
	// ChatRetentionDays：0 = 永久保留（默认）；改它不需要重启任何服务，
	// 下一次清理节拍就会用新值（清理只在启动与周期任务里跑）。
	ChatRetentionDays *int `json:"chatRetentionDays"`
}

// restartsReceive 判断这次更新是否动了「接收循环启动时读取一次并固定」
// 的字段。设备名 / 接收目录 / 监听端口 / 共享目录都属于这一类：值在
// StartReceive 里被拷进接收服务，改了不重启就会出现「页面写新值、
// 连接还按旧值」——比报一次错糟得多。
func (in settingsInput) restartsReceive() bool {
	return in.DeviceName != nil || in.DestDir != nil || in.ListenPort != nil || in.ShareRoot != nil
}

// handleSettings 应用页面提交的设置。改了「影响接收端」的字段
// （设备名 / 目录 / 端口 / 共享目录）就重启接收循环——语义与 GUI 的
// SetSettings 一致：「界面写着新值、行为还停在旧值」比报一次错糟得多。
func (s *Service) handleSettings(w http.ResponseWriter, r *http.Request) {
	var in settingsInput
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&in); err != nil {
		failCode(w, http.StatusBadRequest, errcodeBadReq, "请求格式无效")
		return
	}

	for _, limit := range []*int64{in.SendLimitBytes, in.ReceiveLimitBytes} {
		if limit != nil && (*limit < 0 || *limit > maxTransferLimit) {
			failCode(w, http.StatusBadRequest, errcodeBadReq, "限速应在 0 到 10240 MiB/s 之间")
			return
		}
	}
	// 冲突策略在这里先做一道语义校验，理由与限速相同：它决定「同名文件
	// 怎么办」，overwrite 会替换接收目录里的既有文件——破坏性动作必须
	// 有显式确认，否则一次误发的设置请求就够清空一个目录。
	if in.ConflictPolicy != nil {
		switch normalizeConflictPolicy(*in.ConflictPolicy) {
		case "overwrite":
			if !in.ConfirmOverwrite {
				failCode(w, http.StatusBadRequest, errcodeBadReq,
					"覆盖同名文件需要显式确认（confirmOverwrite）")
				return
			}
		}
	}
	if in.MaxReceiveMB != nil && (*in.MaxReceiveMB < 0 || *in.MaxReceiveMB > maxReceiveBatchMB) {
		failCode(w, http.StatusBadRequest, errcodeBadReq,
			fmt.Sprintf("单批上限应在 0 到 %d MiB 之间", maxReceiveBatchMB))
		return
	}
	if in.ChatRetentionDays != nil && (*in.ChatRetentionDays < 0 || *in.ChatRetentionDays > maxChatRetentionDays) {
		failCode(w, http.StatusBadRequest, errcodeBadReq,
			fmt.Sprintf("聊天保留期应在 0 到 %d 天之间（0 = 永久保留）", maxChatRetentionDays))
		return
	}
	restartDrive := false
	bad, badCode := "", errcodeBadReq
	func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if in.DeviceName != nil {
			v := strings.TrimSpace(*in.DeviceName)
			if v == "" {
				bad, badCode = "设备名不能为空", errcodeNameEmpty
				return
			}
			s.cfg.DeviceName = v
		}
		if in.DestDir != nil {
			v := strings.TrimSpace(*in.DestDir)
			if info, err := os.Stat(v); err != nil || !info.IsDir() {
				bad, badCode = "接收目录不存在或不是目录", errcodePathInvalid
				return
			}
			s.cfg.DestDir = v
		}
		if in.DriveDir != nil {
			v := strings.TrimSpace(*in.DriveDir)
			if info, err := os.Stat(v); err != nil || !info.IsDir() {
				bad, badCode = "网盘目录不存在或不是目录", errcodePathInvalid
				return
			}
			s.cfg.DriveDir = v
			// 网盘开着换根目录必须重建页面（根目录在启动时钉进服务）。
			restartDrive = s.drive != nil
		}
		if in.DriveUploadPass != nil {
			// 空串 = 关闭上传（网盘回到默认只读）；非空 = 设置口令。
			s.cfg.DriveUploadPass = strings.TrimSpace(*in.DriveUploadPass)
		}
		if in.ListenPort != nil {
			if *in.ListenPort < 0 || *in.ListenPort > 65535 {
				bad, badCode = "端口超出范围", errcodePortInvalid
				return
			}
			s.cfg.ListenPort = *in.ListenPort
		}
		if in.Language != nil {
			// 只认 zh / en，未知值回落 zh（与 GUI 的 normalizeLanguage 同口径）。
			// 改语言不动接收端，SSE 的 state 快照会把新语言带下去。
			s.cfg.Language = normalizeUILanguage(*in.Language)
		}
		if in.RequireConfirm != nil {
			s.cfg.RequireConfirm = *in.RequireConfirm
		}
		if in.QuietHours != nil {
			qh := *in.QuietHours
			// 时段校验从严：开了就必须是合法 HH:MM 对（GUI 同口径——
			// 解析失败的时段会被 quietActive 判成「不在时段内」，那等于
			// 开了个开关却永远不生效，不如当场拒绝）。
			if qh.Enabled {
				if qh.Start == "" || qh.End == "" {
					bad, badCode = "定时勿扰时段不完整", errcodeModeInvalid
					return
				}
				if _, ok1 := parseClock(qh.Start); !ok1 {
					bad, badCode = "开始时间格式应为 HH:MM", errcodeModeInvalid
					return
				}
				if _, ok2 := parseClock(qh.End); !ok2 {
					bad, badCode = "结束时间格式应为 HH:MM", errcodeModeInvalid
					return
				}
			}
			s.cfg.QuietHours = qh
		}
		if in.SendLimitBytes != nil {
			s.cfg.SendLimitBytes = *in.SendLimitBytes
			s.sendLimiter.SetRate(*in.SendLimitBytes)
		}
		if in.ReceiveLimitBytes != nil {
			s.cfg.ReceiveLimitBytes = *in.ReceiveLimitBytes
			s.receiveLimiter.SetRate(*in.ReceiveLimitBytes)
		}
		if in.ConflictPolicy != nil {
			s.cfg.ConflictPolicy = normalizeConflictPolicy(*in.ConflictPolicy)
		}
		if in.MaxReceiveMB != nil {
			s.cfg.MaxReceiveMB = *in.MaxReceiveMB
		}
		if in.ShareRoot != nil {
			v := strings.TrimSpace(*in.ShareRoot)
			if v != "" {
				info, err := os.Stat(v)
				if err != nil || !info.IsDir() {
					bad, badCode = "共享目录不存在或不是目录", errcodePathInvalid
					return
				}
			}
			s.cfg.ShareRoot = v
		}
		if in.ChatRetentionDays != nil {
			s.cfg.ChatRetentionDays = *in.ChatRetentionDays
		}
	}()
	if bad != "" {
		failCode(w, http.StatusBadRequest, badCode, bad)
		return
	}

	if err := s.saveConfig(); err != nil {
		s.emitState()
		failCode(w, http.StatusInternalServerError, "config-save-failed", "设置已更新，但未能保存到磁盘："+err.Error())
		return
	}

	// 接收端影响了（名字/目录/端口/共享目录/开着中）：先停再起，绝不
	// 「改了设置、监听还是旧的」。Stop 等监听真正关闭，紧接着 Start 不会
	// 撞端口。ShareRoot 在 StartReceive 时就钉进接收服务，所以改它也
	// 必须重启——否则页面上显示「允许取件」，实际连接还是按旧值拒。
	if in.restartsReceive() {
		if s.Receiving() {
			s.StopReceive()
			if err := s.StartReceive(); err != nil {
				logf("接收端重启失败：%v", err)
			}
		}
	}
	if restartDrive {
		_ = s.StopDrive()
		if _, err := s.StartDrive(); err != nil {
			logf("网盘页面重启失败：%v", err)
		}
	}
	s.emitState()
	okJSON(w, nil)
}

// normalizeUILanguage 把任意输入收敛成受支持的界面语言（zh / en），
// 未知值一律回落中文（与 GUI 的 normalizeLanguage 同口径）。
func normalizeUILanguage(v string) string {
	if strings.EqualFold(strings.TrimSpace(v), "en") {
		return "en"
	}
	return "zh"
}

// Receiving 报告接收端当前是否开着（cmd 层与页面都可用）。
func (s *Service) Receiving() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.receiving
}

/* ── 日志与杂项 ── */

// logf 把一行事件写到日志（internal/logging：轮转文件 + stderr）。
// 本包不直接 import log/slog——Go 1.20（Win7 工具链）没有它。
//
// 调用方只该传「事件 + 错误」，不传文件名 / 对端设备名 / 地址簿内容：
// 日志会落盘 7 份、可能被用户打包发给支持者。
func logf(format string, args ...any) {
	logging.Info(fmt.Sprintf(format, args...))
}

// portFromAddr 从 "host:port" 里取端口（解析失败为 0）。与 CLI 的同名
// 辅助函数同语义。
func portFromAddr(addr string) int {
	_, p, err := net.SplitHostPort(addr)
	if err != nil {
		return 0
	}
	var n int
	if _, err := fmt.Sscanf(p, "%d", &n); err != nil {
		return 0
	}
	return n
}

// Fingerprint 返回本机身份码（完整 sha256 hex，传输 / 聊天共用同一张证书）。
func (s *Service) Fingerprint() string { return s.fp }

// ShortFingerprint 是身份码的短展示口径（与 transfer 包同语义，cmd 层用）。
func ShortFingerprint(fp string) string { return transfer.ShortFingerprint(fp) }

// openInBrowser 用系统默认浏览器打开 URL（ui 命令启动时调）。
// OpenInBrowser 用系统默认浏览器打开 URL（ui 命令启动时调）。
func OpenInBrowser(url string) error {
	switch runtime.GOOS {
	case "windows":
		return exec.Command("cmd", "/c", "start", "", url).Start()
	case "darwin":
		return exec.Command("open", url).Start()
	default:
		return exec.Command("xdg-open", url).Start()
	}
}

// copyToClipboard 把一段文本放进系统剪贴板（收到「文本条目」时用）。// Windows 上借 clip.exe（Win7 自带），失败静默——剪贴板只是锦上添花，
// 页面上本来就显示着全文。
func copyToClipboard(text string) {
	if runtime.GOOS != "windows" {
		return
	}
	cmd := exec.Command("cmd", "/d", "/c", "clip")
	cmd.Stdin = strings.NewReader(text)
	_ = cmd.Run()
}

// revealInFolder 在系统文件管理器里定位一个文件（Windows 用
// `explorer /select,` 高亮它）。目录本身则直接打开。
//
// 参数只能来自服务端自己记下的落盘路径（历史 Paths / 任务 SavedPaths），
// 绝不接受页面传来的任意路径——这里仍然做了一次「必须在 allowedRoot
// 之内」的断言，因为文件管理器会把路径当成真实路径解析，`..` 会穿透。
func revealInFolder(path, allowedRoot string) error {
	path = strings.TrimSpace(path)
	if path == "" {
		return errors.New("路径为空")
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		return err
	}
	root, err := filepath.Abs(allowedRoot)
	if err != nil {
		return err
	}
	if !pathInside(root, abs) {
		return errors.New("路径不在允许的目录内")
	}
	info, err := os.Stat(abs)
	if err != nil {
		return err
	}
	switch runtime.GOOS {
	case "windows":
		arg := abs
		if !info.IsDir() {
			arg = "/select," + abs
		}
		return exec.Command("explorer", arg).Start()
	case "darwin":
		if info.IsDir() {
			return exec.Command("open", abs).Start()
		}
		return exec.Command("open", "-R", abs).Start()
	default:
		dir := abs
		if !info.IsDir() {
			dir = filepath.Dir(abs)
		}
		return exec.Command("xdg-open", dir).Start()
	}
}
