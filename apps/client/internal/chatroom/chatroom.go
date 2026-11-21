// Package chatroom 是群聊（星型房间）的**共享编排层**，桌面 GUI
//（internal/desktop）与 Win7 浏览器界面（internal/webui）共用同一份实现。
//
// 为什么抽包：群消息的编序 / 扇出 / 名册同步 / 补拉是协议关键逻辑，
// 两端各写一份必然分叉（netguard 上移时已经是同一个判断）。协议底座
// （internal/chat 的帧、Send/SendControl/Forward/Pull、rooms.json 落盘）
// 本来就零 Wails 依赖；desktop 的房间编排层也不含 Wails import，耦合
// 全部收敛在宿主的几个粘合点上，于是这里用一个小接口把它们抽象掉：
//
//	type Env interface {
//	    Ctx() context.Context             // 生命周期 ctx（超时都从它派生）
//	    SelfFP() string                   // 本机聊天身份（证书指纹）
//	    SelfName() string                 // 本机在聊天里的显示名
//	    PeerChat(fp string) (Peer, bool)  // 设备表：显示名 + 传输地址 + 聊天端口
//	    Emit(event string, payload any)   // GUI = Wails 事件 / ui = SSE
//	    Toast(zh, en string)              // @提及 / 被踢 / 转群主的提醒
//	}
//
// 事件名沿用 GUI 侧既有的 "chat:rooms" / "chat:message" / "chat:progress" /
// "chat:react" 词表（前端订阅不变）；webui 的 Emit 负责把名字翻译成 SSE
// 的 "chat-rooms" / "chat-msg" / ……。
//
// 错误口径：本包返回普通 error（中文 detail，与 GUI 现有文案逐字一致）；
// desktop 在绑定方法边界包上 errCode（前端按码翻译），webui 直接把
// detail 放进 HTTP 错误响应。
//
// 宿主侧效应走两个钩子，保持两端现有行为逐字不变：
//   - OnMessageIngested(m, learnedContact)：GUI 在这里接托盘未读；
//     ui 在这里加角标未读、TOFU 后刷新联系人列表；
//   - OnContactsChanged()：invite 落了新联系人后刷新联系人列表。
//
// Go 1.20 兼容性红线（build-win7.sh 预检会逐包检查）：不许 import
// slices / maps / cmp；log/slog 允许，但只能用 Debug/Info/Warn/Error
// (msg, kv...) 形态——构建副本里会被机械替换成 w7log shim。
package chatroom

import (
	"context"
	"net"
	"strconv"
	"strings"
	"sync"

	"github.com/yankdrop/client/internal/chat"
)

// 事件名（与 GUI 前端订阅的 Wails 事件同词表；webui 侧做名字翻译）。
const (
	EventChatRooms    = "chat:rooms"
	EventChatMessage  = "chat:message"
	EventChatProgress = "chat:progress"
	EventChatReact    = "chat:react"
	EventChatTyping   = "chat:typing"
	EventChatRead     = "chat:read"
)

// Peer 是房间编排需要的最小设备视图（宿主从各自设备表回填）。
type Peer struct {
	Name     string // 设备显示名（名册展示 / 联系人兜底名）
	Addr     string // 传输地址（mDNS TXT 里的 host:port）
	ChatPort int    // 聊天端口（>0 表示在线且可拨）
}

// Env 是宿主注入的粘合面。desktop.Service 与 webui.Service 各自实现。
type Env interface {
	Ctx() context.Context
	SelfFP() string
	SelfName() string
	PeerChat(fp string) (Peer, bool)
	Emit(event string, payload any)
	Toast(zh, en string)
}

// Hub 持有一个宿主 Env，提供群聊的全部编排能力：
// 建群 / 加人 / 退群 / 群消息收发 / 补拉 / 踢人 / 转群主 / 群公告 / @提及，
// 以及群控制帧（react / recall / edit）的路由。
type Hub struct {
	env Env

	// fanoutMu 串行化所有房间的扇出：同一房间两条消息并发扇出时，
	// 不锁的话成员可能先收到 Seq=5 再收到 Seq=4（各走各的连接）。
	// 全局一把锁足够：局域网消息小，扇出是毫秒级操作。
	fanoutMu sync.Mutex
	// sendMu 串行化成员向主机发 gmsg（同一时刻只放行一条——并发发送
	// 会让发出顺序与对端到达顺序错位，聊天里乱序比慢半秒刺眼得多）。
	sendMu sync.Mutex

	// OnMessageIngested 在一条群消息落库后回调（m 是已定稿消息，
	// learnedContact 表示这次 TOFU 新认识了说话人）。
	// GUI 接托盘未读；ui 接页面角标 + 联系人刷新。
	OnMessageIngested func(m chat.Message, learnedContact bool)
	// OnContactsChanged 在 invite 把主机记进联系人后回调（刷新联系人列表）。
	OnContactsChanged func()
}

// NewHub 用宿主 Env 构造编排层。钩子在构造后按需挂接。
func NewHub(env Env) *Hub {
	return &Hub{env: env}
}

// fpKey 归一会话键 / 指纹（chat 包口径：小写 hex）。
func fpKey(s string) string { return chat.NormalizeKey(s) }

// shortKey 是日志用的短标识（指纹 / 房间 ID 的前 8 位），
// 对来自网络的字符串做长度防护，避免越界切片。
func shortKey(id string) string {
	if len(id) > 8 {
		return id[:8]
	}
	return id
}

// dialAddr 返回聊天拨号地址：设备表里的 Addr 是**文件传输**端口，聊天有
// 独立的 QUIC 监听（mDNS TXT chat= 广播），凡广播了聊天端口一律改拨
// Host:ChatPort，否则 TLS ALPN 协商必失败（与 desktop.chatDialAddr 同语义）。
func (h *Hub) dialAddr(fp string, p Peer) string {
	if p.ChatPort > 0 {
		if host, _, err := net.SplitHostPort(p.Addr); err == nil {
			return net.JoinHostPort(host, strconv.Itoa(p.ChatPort))
		}
	}
	return p.Addr
}

// contactsChanged 安全触发联系人刷新钩子（钩子可能未挂接）。
func (h *Hub) contactsChanged() {
	if h.OnContactsChanged != nil {
		h.OnContactsChanged()
	}
}

// messageIngested 安全触发落库后钩子。
func (h *Hub) messageIngested(m chat.Message, learned bool) {
	if h.OnMessageIngested != nil {
		h.OnMessageIngested(m, learned)
	}
}

// peerOnline 返回某成员当前是否在线（设备表里有且广播了聊天端口）。
func (h *Hub) peerOnline(fp string) bool {
	p, ok := h.env.PeerChat(fp)
	return ok && p.ChatPort > 0
}

// normalizeFP 归一来自网络的指纹（防大小写混用）。
func normalizeFP(fp string) string { return strings.ToLower(fp) }
