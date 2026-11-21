// Package webui 是 Win7 版客户端的「图形界面」：一个只绑定 127.0.0.1 的
// 本地 HTTP 服务 + 内嵌单页应用，把聊天、网盘、传输三件事装进浏览器。
//
// 为什么是浏览器而不是原生窗口：GUI 用的 Wails v3 要求 Go 1.26，而 Go 1.21
// 起编译出的 exe 的 PE 子系统版本是 10.0，Win7 的加载器直接拒绝启动（见
// build-win7.sh 顶部说明）。Go 1.20 是 Win7 上唯一可用的工具链，所以
// Win7 的「界面」只剩两条路：控制台，或系统里现成的浏览器（Chrome 109 /
// Firefox 115 ESR 是 Win7 上的最后版本，渲染这套页面绰绰有余）。
//
// 职责边界（与 internal/desktop 同构，但没有 Wails）：
//   - internal/chat、internal/transfer、internal/drive 照常「上线」；
//   - 这里负责生命周期、mDNS 广播带出聊天端口、把状态与事件推给页面
//     （SSE）、把页面的动作翻译成协议调用。协议语义与 GUI 完全一致，
//     Win7 版与 Win10/11 的 GUI 客户端可以互相发现、互传、互聊。
//
// 安全边界：
//   - 界面只绑 127.0.0.1——局域网里的其他设备访问不到这套管理页面；
//   - 所有 POST 要求自定义头 X-Yankdrop-UI：跨站请求带不了自定义头，
//     浏览器的预检会被拦下，恶意网页无法借用户的浏览器操控本机；
//   - 网盘（对局域网开放的那个页面）走 internal/drive 自己的
//     netguard + 令牌 + 口令闸，与本包无关。
//
// Go 1.20 兼容性红线：本包（含内嵌页面）不许 import log/slog、slices、
// maps、cmp——那是 Win7 构建线（build-win7.sh）预检会拦下的东西，
// 依赖闭包里只有 chat/transfer/drive 这些 Go 1.20 时代的包。
package webui

import (
	"context"
	"encoding/json"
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

	"github.com/yankdrop/client/internal/chat"
	"github.com/yankdrop/client/internal/chatroom"
	"github.com/yankdrop/client/internal/config"
	"github.com/yankdrop/client/internal/crash"
	"github.com/yankdrop/client/internal/discovery"
	"github.com/yankdrop/client/internal/drive"
	"github.com/yankdrop/client/internal/transfer"
	"github.com/yankdrop/client/internal/version"
)

// DefaultUIPort 是本地界面的默认端口。绑定 127.0.0.1，与网盘/传输端口
// 完全无关；被占用时给出明确的错误，让用户用 --addr 换一个。
const DefaultUIPort = 8588

// uiHeader 是全部 POST 端点的门槛（见包注释「安全边界」）。
const uiHeader = "X-Yankdrop-UI"

// Config 是 ui 模式的全部可持久化配置。
// 落盘在 config.Dir()/ui-settings.json；首次启动时以 GUI 的 settings.json
// （deviceName / destDir / driveDir 等键）为默认值——同一台机器换着用
// 两个版本时，设备名与目录保持一致，而不是各说各话。
type Config struct {
	DeviceName      string
	DestDir         string
	DriveDir        string
	DriveUploadPass string
	// Language 是页面界面语言（"zh" / "en"）；空串按 zh 处理。
	// 落 ui-settings.json；首次启动取 GUI settings.json 的 language 当默认，
	// 之后 ui 自己的值说了算。
	Language string
	// ListenPort 是 QUIC 传输监听端口（0 = 系统分配），与 GUI 同义。
	ListenPort int
	// UIPort 是本地界面端口（0 = 默认 8588）。
	UIPort int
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
	// GUI 的设置只取默认值（五个键），绝不写回——那是桌面版的地盘。
	if b, err := os.ReadFile(filepath.Join(base, guiSettingsFileName)); err == nil {
		var gui struct {
			DeviceName      string `json:"deviceName"`
			DestDir         string `json:"destDir"`
			DriveDir        string `json:"driveDir"`
			DriveUploadPass string `json:"driveUploadPass"`
			ListenPort      int    `json:"listenPort"`
			Language        string `json:"language"`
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
		}
	}
	// 自己的配置覆盖在上面。指针字段 = 「键存在」，空串也是有效值。
	if b, err := os.ReadFile(filepath.Join(base, uiSettingsFileName)); err == nil {
		var disk struct {
			DeviceName      string  `json:"deviceName"`
			DestDir         string  `json:"destDir"`
			DriveDir        string  `json:"driveDir"`
			DriveUploadPass *string `json:"driveUploadPass"`
			ListenPort      *int    `json:"listenPort"`
			UIPort          *int    `json:"uiPort"`
			Language        string  `json:"language"`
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
		}
	}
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
	UploadPassSet    bool          `json:"uploadPassSet"`
	Drive            DriveStateDTO `json:"drive"`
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
	ID         string   `json:"id"`
	Dir        string   `json:"dir"`   // send / recv
	State      string   `json:"state"` // running / done / failed / canceled
	Peer       string   `json:"peer,omitempty"`
	FileName   string   `json:"fileName,omitempty"`
	FileCount  int      `json:"fileCount,omitempty"`
	BytesDone  int64    `json:"bytesDone,omitempty"`
	BytesTotal int64    `json:"bytesTotal,omitempty"`
	Verifying  bool     `json:"verifying,omitempty"`
	Verified   bool     `json:"verified,omitempty"`
	Texts      []string `json:"texts,omitempty"`
	Err        string   `json:"err,omitempty"`
	StartedAt  int64    `json:"startedAt"`
	EndedAt    int64    `json:"endedAt,omitempty"`
}

// task 是内存里的任务实体（TaskDTO 的超集，cancel 供取消用）。
type task struct {
	dto    TaskDTO
	cancel context.CancelFunc
}

/* ── Service ── */

// Service 聚合 ui 模式的全部状态。锁规则与 internal/desktop 相同：
// s.mu 保护字段与 map；broadcast 只拿 hub 自己的锁，绝不在持 s.mu 时
// 做慢 IO（落盘/网络），避免一次广播把整台服务的锁拖住。
type Service struct {
	mu  sync.Mutex
	cfg Config

	// 身份（Start 时确定，之后只读）。
	fp string

	// SSE 广播。
	hub *hub

	// 设备发现。
	browseCancel context.CancelFunc
	peers        map[string]PeerInfo // key = addr

	// 接收端。
	recvSrv    *transfer.Server
	recvCancel context.CancelFunc
	recvDone   chan struct{}
	receiving  bool
	recvPort   int

	// 聊天。
	chatSrv  *chat.Server
	chatPort int
	chatMu   sync.Mutex // 串行化发送（与 desktop.ChatSend 同一语义）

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
		cfg:      cfg,
		hub:      newHub(),
		peers:    make(map[string]PeerInfo),
		tasks:    make(map[string]*task),
		unread:   make(map[string]int),
		fp:       transfer.CertificateFingerprint(),
		nextTask: 1,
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
	s.emitState()

	url := fmt.Sprintf("http://127.0.0.1:%d", portFromAddr(ln.Addr().String()))
	return url, nil
}

// Stop 关闭全部监听与广播。多次调用安全。
func (s *Service) Stop() {
	s.mu.Lock()
	cancel := s.cancel
	s.mu.Unlock()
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
	return s.cfg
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
		if err != nil {
			logf("mDNS 搜索失败：%v", err)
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
				logf("mDNS 出错：%v", err)
			case <-time.After(200 * time.Millisecond):
				s.syncPeers(browser.Set())
			}
		}
	})
}

func (s *Service) upsertPeer(p discovery.Peer) {
	info := peerInfoOf(p)
	s.mu.Lock()
	old, had := s.peers[info.Addr]
	s.peers[info.Addr] = info
	snapshot := s.snapshotPeersLocked()
	s.mu.Unlock()
	if !had || old != info {
		s.hub.broadcast("peers", map[string]any{"peers": snapshot})
		// 设备表变了：主机给「建群 / 加人时离线」的成员补发 invite。
		s.retryPendingInvites()
	}
}

// syncPeers 以 mDNS 的当前全集为准双向同步：多出来的删掉（对方关机
// 不能留一张永远点不动的卡片）。
func (s *Service) syncPeers(list []discovery.Peer) {
	next := make(map[string]PeerInfo, len(list))
	for _, p := range list {
		next[p.Addr()] = peerInfoOf(p)
	}
	s.mu.Lock()
	changed := len(next) != len(s.peers)
	if !changed {
		for k, v := range next {
			old, ok := s.peers[k]
			if !ok || old != v {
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
		s.hub.broadcast("peers", map[string]any{"peers": snapshot})
		// 设备表变了：主机给「建群 / 加人时离线」的成员补发 invite。
		s.retryPendingInvites()
	}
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
		Version:          version.Version,
		DeviceName:       s.cfg.DeviceName,
		Fingerprint:      s.fp,
		ShortFingerprint: transfer.ShortFingerprint(s.fp),
		DestDir:          s.cfg.DestDir,
		DriveDir:         s.cfg.DriveDir,
		ListenPort:       s.cfg.ListenPort,
		UIPort:           s.cfg.UIPort,
		// 空串按 zh 下发（页面端 t() 也兜底，但 state 里给规范值省得各处判断）。
		Language:         normalizeUILanguage(s.cfg.Language),
		Receiving:        s.receiving,
		ReceivePort:      s.recvPort,
		ChatReady:        s.chatSrv != nil && s.chatPort > 0,
		UploadPassSet:    s.cfg.DriveUploadPass != "",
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
	return st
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

	mux.Handle("/api/settings", s.guard(http.HandlerFunc(s.handleSettings)))
	mux.Handle("/api/receive", s.guard(http.HandlerFunc(s.handleReceiveToggle)))
	mux.Handle("/api/send", s.guard(http.HandlerFunc(s.handleSend)))
	mux.Handle("/api/send-text", s.guard(http.HandlerFunc(s.handleSendText)))
	mux.Handle("/api/cancel", s.guard(http.HandlerFunc(s.handleCancel)))

	mux.Handle("/api/chat/contacts", s.guard(http.HandlerFunc(s.handleChatContacts)))
	mux.Handle("/api/chat/contact", s.guard(http.HandlerFunc(s.handleChatContact)))
	mux.Handle("/api/chat/history", s.guard(http.HandlerFunc(s.handleChatHistory)))
	mux.Handle("/api/chat/send", s.guard(http.HandlerFunc(s.handleChatSend)))
	mux.Handle("/api/chat/react", s.guard(http.HandlerFunc(s.handleChatReact)))
	mux.Handle("/api/chat/recall", s.guard(http.HandlerFunc(s.handleChatRecall)))
	mux.Handle("/api/chat/edit", s.guard(http.HandlerFunc(s.handleChatEdit)))
	mux.Handle("/api/chat/read", s.guard(http.HandlerFunc(s.handleChatRead)))
	mux.Handle("/api/chat/typing", s.guard(http.HandlerFunc(s.handleChatTyping)))
	mux.Handle("/api/chat/pull", s.guard(http.HandlerFunc(s.handleChatPull)))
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
	mux.Handle("/api/relay/tasks", s.guard(http.HandlerFunc(s.relaySnapshot)))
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
		case b := <-ch:
			_, _ = w.Write(b)
			fl.Flush()
		case <-keepalive.C:
			_, _ = w.Write([]byte(": ping\n\n"))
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

// handleSettings 应用页面提交的设置。改了「影响接收端」的字段
// （设备名 / 目录 / 端口）就重启接收循环——语义与 GUI 的 SetSettings 一致：
// 「界面写着新值、行为还停在旧值」比报一次错糟得多。
func (s *Service) handleSettings(w http.ResponseWriter, r *http.Request) {
	var in struct {
		DeviceName      *string `json:"deviceName"`
		DestDir         *string `json:"destDir"`
		DriveDir        *string `json:"driveDir"`
		DriveUploadPass *string `json:"driveUploadPass"`
		ListenPort      *int    `json:"listenPort"`
		Language        *string `json:"language"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&in); err != nil {
		fail(w, http.StatusBadRequest, "请求格式无效")
		return
	}

	restartDrive := false
	bad := ""
	func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if in.DeviceName != nil {
			v := strings.TrimSpace(*in.DeviceName)
			if v == "" {
				bad = "设备名不能为空"
				return
			}
			s.cfg.DeviceName = v
		}
		if in.DestDir != nil {
			v := strings.TrimSpace(*in.DestDir)
			if info, err := os.Stat(v); err != nil || !info.IsDir() {
				bad = "接收目录不存在或不是目录"
				return
			}
			s.cfg.DestDir = v
		}
		if in.DriveDir != nil {
			v := strings.TrimSpace(*in.DriveDir)
			if info, err := os.Stat(v); err != nil || !info.IsDir() {
				bad = "网盘目录不存在或不是目录"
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
				bad = "端口超出范围"
				return
			}
			s.cfg.ListenPort = *in.ListenPort
		}
		if in.Language != nil {
			// 只认 zh / en，未知值回落 zh（与 GUI 的 normalizeLanguage 同口径）。
			// 改语言不动接收端，SSE 的 state 快照会把新语言带下去。
			s.cfg.Language = normalizeUILanguage(*in.Language)
		}
	}()
	if bad != "" {
		fail(w, http.StatusBadRequest, bad)
		return
	}

	cfg := s.Cfg()
	if err := SaveConfig(cfg); err != nil {
		logf("配置落盘失败：%v", err)
	}

	// 接收端影响了（名字/目录/端口/开着中）：先停再起，绝不「改了设置、
	// 监听还是旧的」。Stop 等监听真正关闭，紧接着 Start 不会撞端口。
	if in.DeviceName != nil || in.DestDir != nil || in.ListenPort != nil {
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
func (s *Service) Receiving() bool {	s.mu.Lock()
	defer s.mu.Unlock()
	return s.receiving
}

/* ── 日志与杂项 ── */

// logf 把一行日志写到 stderr。本包刻意不用 log/slog：
// Go 1.20（Win7 工具链）没有它，包内任何一处 import 都会让
// build-win7.sh 的闭包预检失败。
func logf(format string, args ...any) {
	fmt.Fprintf(os.Stderr, "[yankdrop-ui] "+format+"\n", args...)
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

// copyToClipboard 把一段文本放进系统剪贴板（收到「文本条目」时用）。
// Windows 上借 clip.exe（Win7 自带），失败静默——剪贴板只是锦上添花，
// 页面上本来就显示着全文。
func copyToClipboard(text string) {
	if runtime.GOOS != "windows" {
		return
	}
	cmd := exec.Command("cmd", "/d", "/c", "clip")
	cmd.Stdin = strings.NewReader(text)
	_ = cmd.Run()
}
