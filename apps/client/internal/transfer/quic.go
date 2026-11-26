// Package transfer 用 QUIC 在局域网内直传文件。
//
// 为什么是 QUIC 而不是 TCP：
// 家用/办公 Wi-Fi 丢包很常见，TCP 一丢包就整体降速（拥塞窗口减半 + 队头阻塞），
// 而 QUIC 的流级重传不会阻塞其他流，实测在高丢包链路上吞吐能高出数倍。
// 另外 QUIC 自带 TLS 1.3，传输本身是加密的——局域网里也不该裸传。
//
// 为什么不用 WebRTC（浏览器版本用的那套）：
// WebRTC 需要一个信令服务器来交换 SDP/ICE，而「同局域网」场景下我们从 mDNS
// 就能直接拿到 IP:port，多一步信令纯属自找麻烦。代价是它和浏览器版
// 不能互通——这是刻意的取舍：客户端要的是「零配置、局域网内最快」。
package transfer

import (
	"context"
	"errors"
	"sync"
	"time"
)

// ALPN 用于区分协议版本。对端 ALPN 不匹配时 QUIC 握手直接失败，
// 比「连上了才发现协议不同」早得多，也清楚得多。
const ALPN = "yankdrop/1"

// 分片大小：1 MiB。
//
// 比浏览器版的 64 KiB 大得多，因为 QUIC 的流控窗口是按字节给的，
// 小分片只会增加帧头与调度开销。1 MiB 在千兆网里约 8ms 传完，
// 既能填满带宽，又不至于让进度反馈变得迟钝。
const ChunkSize = 1024 * 1024

// Progress 是传输进度回调。
//
// 速率刻意不放在这里：它需要「两次采样之间」才能算出来，由
// desktop.progressEmitter 按时间差计算比在这里塞一个瞬时值更准。
type Progress struct {
	BytesDone  int64
	BytesTotal int64
	FileName   string
	/**
	 * Verifying 为 true 表示「正在为续传补齐摘要」，此时网络上还没有新字节。
	 *
	 * 续传时发送端必须先把 [0, startAt) 读一遍算 sha256（否则对端拿到的摘要
	 * 与本地不一致，每次续传都会报「内容不一致」）。这一段对 GB 级文件可能是
	 * 十几秒，期间既不发数据也不报进度：界面上看起来就是「卡在 92% 不动」。
	 * 把这个阶段显式报出来，用户至少知道它在干活，而不是以为程序死了。
	 */
	Verifying bool
}

// FileEntry 描述要发的一个文件。
//
// Text 为 true 表示这一项是「文本 / 剪贴板」而不是磁盘文件：发送端仍然
// 走同一条数据流（内容来自临时文件），接收端则把内容投进剪贴板、不落盘。
// 复用同一条流的好处是不需要为文本再造一套传输路径。
type FileEntry struct {
	Name string
	Path string
	Size int64
	Text bool `json:"text,omitempty"`
}

// control 是控制帧（JSON，换行分隔）。
//
// 为什么控制帧和文件字节分两条连接路径：控制帧要能被可靠、有序地读到，
// 而文件字节是「持续灌」的。混在同一个流里就得自己造分帧，
// 分开用两个独立流则天然隔离，实现也简单。
type control struct {
	Type  string      `json:"type"`
	Files []FileEntry `json:"files,omitempty"`
	Total int64       `json:"total,omitempty"`
	Index int         `json:"index,omitempty"`
	Error string      `json:"error,omitempty"`
	/**
	 * Offset 是 file-begin 帧里的「本文件从第几字节开始发」。
	 *
	 * 断点续传时接收方先算出偏移，发送方按它 lseek 后只发剩余部分；
	 * 这个字段回传一遍是为了让接收方能**核对**自己要求的偏移被遵守了——
	 * 只信本地计算、不核对对端实际发出的起点，一旦两边算法不一致，
	 * 拼出来的文件就是错位的，而 sha256 要到最后一刻才报错。
	 */
	Offset int64 `json:"offset,omitempty"`
	// Digests 是接收方回传的逐文件 sha256，键是文件序号
	Digests map[int]string `json:"digests,omitempty"`
	/**
	 * Offsets 是**断点续传**的核心字段，键是文件序号、值是「已经安全落盘的字节数」。
	 *
	 * 只在接收方回 resume 帧时携带，语义是「这几个文件我从第 N 字节继续要」。
	 * 发送方据此 lseek 到对应偏移、只发剩下的部分。
	 *
	 * 为什么用 map 而不是数组：断点续传通常是「个别大文件断了」，
	 * 传一个只含受影响文件的稀疏表比让发送方为每个文件都算一遍更省事。
	 */
	Offsets map[int]int64 `json:"offsets,omitempty"`
	// Discard 是 resume 帧中只接收、不落盘的文件序号，用于发送端空间预检。
	// 旧客户端不携带此字段时，仍按普通文件估算空间。
	Discard []int `json:"discard,omitempty"`
	/**
	 * Await 是接收方在 resume 帧里给发送方的额外指示。
	 *
	 * 取值 "ask" 表示「我在等用户点接受，请先别开数据流」。
	 * 老发送端不认识这个字段，会直接开流——此时数据最多积压一个流控窗口，
	 * 用户在窗口内点了接受就照常收完；点拒绝则连接被关掉。这是可接受的降级。
	 */
	Await string `json:"await,omitempty"`
	// Accept 是 decision 帧的结论：true 接收，false 拒收。
	Accept bool `json:"accept,omitempty"`
	// Text 标记该文件项是文本/剪贴板条目（不落盘）。
	Text bool `json:"text,omitempty"`
	// From 是发送端的设备名（manifest 帧携带），供接收方在确认弹层里显示
	// 「谁要发东西给你」。老客户端不发这个字段时为空。
	From string `json:"from,omitempty"`
	/**
	 * More 表示「后面还有同类型的续页帧」。
	 *
	 * manifest 与 digests 都可能超过单帧的合理体积（几万个小文件时仅文件名
	 * 就能撑到几 MB）。分页协议：首帧带 More=true，后续同类型帧继续携带，
	 * 直到 More=false。老客户端不认识 More 字段：JSON 解析会忽略它，
	 * 于是老发送端永远单帧（小于阈值不分页），老接收端读到分页 manifest
	 * 时会因「清单总量与逐项之和不一致」明确报错——这是 loud failure，
	 * 不是静默坏数据，与项目的一贯取舍一致。
	 */
	More bool `json:"more,omitempty"`
	/**
	 * Auth 是「传输口令」的握手字段（manifest 携带，可选）。
	 *
	 * TOFU 解决「是谁」，口令解决「酒店 Wi-Fi 上的陌生人能不能收走这批文件」：
	 * 发送端设置口令后，接收端必须持有同一口令才能放行，否则在开流之前
	 * 直接拒收——一个字节都不会发过去。证明是 HMAC 而不是口令本身，
	 * 且覆盖整个文件清单，防止截断重放。
	 */
	Auth *authProof `json:"auth,omitempty"`
	// Clip 是 clip-res 帧携带的剪贴板文本（取回方向）。
	Clip string `json:"clip,omitempty"`
	// Note 是发送方留下的一句话。
	//
	// 传输是「东西过去了」，但人常想知道「这是什么」。浏览器版早有发件备注，
	// 客户端的聊天里有、文件传输里一直没有。放在 manifest 里，
	// 接收端在确认弹层与传输记录里都能显示。
	Note string `json:"note,omitempty"`
	// PickCapable 表示发送端支持「选择性接收」。
	//
	// 接收端要在 decision 里给出子集时，必须先确认对端认这个字段：
	// 老发送端不认识 Picked，会把全部文件都发过来；接收端若按子集跳过，
	// 文件流的序号就与对端错位（一号流对二号文件），必然报错。
	// 两端各自按自己的能力退化——老接收端忽略 PickCapable 照收全部，
	// 老发送端让新接收端退回全收——不会静默坏数据。
	PickCapable bool `json:"pickCapable,omitempty"`
	// Picked 是接收端选中的文件序号（空 = 全收）。
	//
	// 只在 PickCapable 为真时才有意义。
	Picked []int `json:"picked,omitempty"`
	// Free 是接收端回传的可用磁盘字节数（0 = 不知道）。
	//
	// 发送端据此在开流之前就告诉用户「对方只剩 2 GB，装不下这 20 GB」，
	// 而不是等传到 90% 才在对方那边磁盘满。
	Free int64 `json:"free,omitempty"`
	// Paths 是 pull-req 帧携带的远端路径（相对对方的共享根目录）。
	Paths []string `json:"paths,omitempty"`
}

// authProof 是传输口令的握手证明。
type authProof struct {
	// Salt 是 16 字节随机数的 hex。每次发送都换新盐，同一口令的证明不可重放。
	Salt string `json:"salt"`
	// Proof 是 HMAC-SHA256(key, salt‖清单)，key 由口令与盐派生（见 authKey）。
	Proof string `json:"proof"`
}

// awaitAsk 是 resume 帧里 Await 的唯一取值。
const awaitAsk = "ask"

// ErrRejected 表示对方明确拒收了这次投递（不是故障）。
var ErrRejected = errors.New("对方拒收了这次投递")

// ErrPeerBusy 表示对方正在接收另一笔传输（可以退避后重试，不是故障）。
var ErrPeerBusy = errors.New("对方正在接收另一笔传输")

/**
 * ErrProbe 是「这是一次连接探测，不是传输」的标记。
 *
 * 接收端用它把探测连接从正常传输里分流出去：探测不该写历史、不该弹通知、
 * 更不该在记录里留下一条「接收失败」。
 */
var ErrProbe = errors.New("连接探测")

/**
 * ErrClipHandled 标记「这是一次剪贴板取回，不是文件传输」。
 *
 * 与 ErrProbe 同一个分流思路：请求已被应答（成功或拒绝），
 * 不该写历史、不该弹通知、更不该留一条「接收失败」。
 */
var ErrClipHandled = errors.New("剪贴板取回")

// ErrAuthRequired 表示对方要求传输口令而本机未设置（或设置得不一致）。
var ErrAuthRequired = errors.New("对方要求传输口令")

const (
	ctrlManifest    = "manifest"
	ctrlFileBegin   = "file-begin"
	ctrlFileEnd     = "file-end"
	ctrlTransferEnd = "transfer-end"
	ctrlDigests     = "digests"
	ctrlError       = "error"
	/**
	 * ctrlResume 是接收方在读完 manifest 后回的第一个帧。
	 *
	 * 它**总是**会被发送（哪怕是空 Offsets），这样发送方只有一条路径要走：
	 * 「等 resume → 按 Offsets 决定从哪开始」。如果做成「有断点才发」，
	 * 发送方就得处理「等到了」和「没等到」两种时序，超时值还要凭猜。
	 */
	ctrlResume = "resume"
	/**
	 * ctrlDecision 是接收方在「需要用户确认」时的结论帧。
	 *
	 * 只在 resume 帧携带 Await="ask" 后才会出现，因此老发送端永远收不到它；
	 * 新发送端在收到 Await="ask" 后阻塞等这一帧，最多等 SendOptions.DecisionTimeout。
	 */
	ctrlDecision = "decision"
	/**
	 * ctrlBusy 是「我正忙，请稍后重试」的专用帧。
	 *
	 * 为什么不用 ctrlError 捎带一句话：发送端要靠**机器可读**的信号决定
	 * 要不要自动退避重试。混在 ctrlError 里就只能靠匹配文案——文案还要跟着
	 * 语言变，一改就失效。单独一个类型，语义清楚，老客户端收到会当成协议
	 * 错误直接失败（与「忙」的实际体验一致，属于可接受的降级）。
	 */
	ctrlBusy = "busy"
	/**
	 * ctrlPing / ctrlPong 是「测试连接」用的最小握手。
	 *
	 * 只做 TLS + QUIC 握手并不能证明对方**应用层**就绪（可能端口被别的程序占着，
	 * 或对方已经卡在别的连接上），而发一条真实控制帧能得到确定的答复与 RTT。
	 */
	ctrlPing = "ping"
	ctrlPong = "pong"
	/**
	 * ctrlManifestMore / ctrlDigestsMore 是分页协议的续页帧。
	 *
	 * 只在首帧带 More=true 时出现，收端逐页累积，直到 More=false。
	 * 老客户端永远不会发送它们；新客户端只在「单帧装不下」时才用，
	 * 常规批次（≤ 每页上限）走的仍是与旧版完全一致的单帧路径。
	 */
	ctrlManifestMore = "manifest-more"
	ctrlDigestsMore  = "digests-more"
	/**
	 * ctrlClipReq / ctrlClipRes 是「取回对方剪贴板」的最小握手。
	 *
	 * 复用发送文本的同一条信任链（TLS 指纹），但方向相反：发起方只发一个
	 * 请求帧，接收方把**本机**剪贴板内容放回 clip-res。是否愿意交出剪贴板
	 * 由接收方决定（桌面层只对白名单设备放行），协议层只负责把请求与答案
	 * 可靠地送到。老客户端不认识这个帧，会按协议错误挂断——发起端拿到
	 * 明确的失败信息。
	 */
	ctrlClipReq = "clip-req"
	ctrlClipRes = "clip-res"
	/**
	 * ctrlPullReq / ctrlPullRes 是「主动从对方那里取文件」的握手。
	 *
	 * 方向与常规传输相反：发起方（pull）先发请求，对端（被取的机器）
	 * 回一份清单再逐个发文件。复用同一套 file-begin/file-end/file-end 帧，
	 * 因此断点续传、摘要校验、路径清洗这些机制全都直接可用。
	 *
	 * 老接收端不认识 pull-req，会按协议错误挂断——发起方拿到明确的失败信息，
	 * 不会卡住不动。
	 */
	ctrlPullReq = "pull-req"
	ctrlPullRes = "pull-res"
)

// Result 是传输结果。
type Result struct {
	FileCount  int
	TotalBytes int64
	Duration   time.Duration
	// Verified 为 true 表示双方 sha256 一致
	Verified bool
	// Mismatches 是摘要不一致的文件序号
	Mismatches []int
	// SavedPaths 是本次实际落盘的绝对路径（已按冲突策略改名），
	// 供 GUI 通知「打开所在目录」与传输记录使用。跳过落盘的文件不含在内。
	SavedPaths []string
	// Digests 与 SavedPaths 一一对应：每个落盘文件的 sha256。
	// 接收端本来就算这个哈希（协议里的 digests 帧就是它），
	// 顺手带出来，「接收后复制校验值」就不用整盘重读一遍。
	Digests []string
	// SendDigests 是发送侧按清单序号记录的本地 sha256（键 = FileEntry 序号）。
	// 发送过程中本来就为「逐文件比对」算过一遍（localDigests），带出来让
	// 「传输报告一键复制」在传完的瞬间就有逐文件凭证，不必整盘重读。
	SendDigests map[int]string
	// Texts 是本次收到的文本条目内容（按到达顺序）。
	Texts []string
	// Skipped 是被跳过落盘的文件数（skip 策略命中同名）。
	Skipped int
	// Deduped 是内容去重命中的文件数：内容已在收件目录存在，本次未重复落盘。
	// SavedPaths 里对应的项是「已有那份」的路径，而非本次临时文件。
	Deduped int
	// PeerFingerprint 是发送端的证书指纹，供「记住这台设备」使用。
	PeerFingerprint string
	// PeerName 是发送端自称的设备名（manifest.from），可能为空或不可信。
	PeerName string
}

// ConflictPolicy 定义目标文件已存在时的处理策略。
type ConflictPolicy string

const (
	// ConflictRename 自动改名（report.pdf → report (2).pdf），绝不覆盖已有文件。
	// 这是默认值：同名覆盖会静默丢失用户数据，是最不可接受的失败模式。
	ConflictRename ConflictPolicy = "rename"
	// ConflictOverwrite 直接覆盖同名文件。
	ConflictOverwrite ConflictPolicy = "overwrite"
	// ConflictSkip 跳过同名文件：数据照收但丢弃，不落盘也不覆盖。
	ConflictSkip ConflictPolicy = "skip"
)

func normalizeConflictPolicy(p ConflictPolicy) ConflictPolicy {
	switch p {
	case ConflictOverwrite, ConflictSkip:
		return p
	default:
		return ConflictRename
	}
}

// OfferFile 是投递清单里的一个条目。
//
// 之前 Offer.Files 只有文件名（且最多 8 个），接收端没法告诉用户
// 「这批一共多大、哪个文件占地方」，也没法让人只挑其中几个。
type OfferFile struct {
	// Index 是这个文件在 manifest 里的序号（选中子集时用它回话）。
	Index int
	// Name 是清洗后的文件名。
	Name string
	// Size 是字节数。
	Size int64
}

// Offer 是「有人要给你发东西」的完整描述，交给 UI 决定接不接。
type Offer struct {
	// PeerFingerprint 是发送端的证书指纹（来自 TLS 层，不可伪造）。
	PeerFingerprint string
	// PeerName 是发送端自称的设备名（manifest 的 from 字段，可伪造，仅供展示）。
	PeerName   string
	FileCount  int
	TotalBytes int64
	/**
	 * Files 是清洗后的文件名，最多前 8 个，供弹层展示。
	 *
	 * 保留是为了兼容只读这个字段的老调用方；完整清单在 Entries 里。
	 */
	Files []string
	// Entries 是完整清单（可能很长，UI 负责滚动）。
	Entries []OfferFile
	// HasText 表示这批里含文本/剪贴板条目。
	HasText bool
	// Note 是发送方留的一句话（可为空）。
	Note string
	// PickCapable 为真时，接收端可以在决策里挑一个子集（只收其中几个）。
	//
	// 为假时（对端是老版本）挑子集会让两边的文件流序号错位，
	// 所以此时只能全收或全拒。
	PickCapable bool
}

// Decision 是接收端对一次投递的结论。
type Decision struct {
	// Accept 是接不接。
	Accept bool
	// Picked 是要接的文件序号（空 = 全部都接）。
	//
	// 只有对端声明 PickCapable 时才生效，否则整份决策会退回「全收」。
	Picked []int
}

// ReceiveOptions 是接收端的可选配置。零值等价于默认改名策略、不确认、不限量。
type ReceiveOptions struct {
	ConflictPolicy ConflictPolicy
	/**
	 * Decide 在数据流开始前被调用，返回 true 表示接受这批文件。
	 *
	 * 实现方（GUI）应阻塞到用户点「接受 / 拒绝」，并自行控制超时。
	 * 为 nil 表示不确认，直接接收（CLI 与自动化场景）。
	 *
	 * 只能表达「全收或全拒」。要表达「只收其中几个」请用 DecideFiles——
	 * 两个回调并存时 DecideFiles 优先，Decide 不会被调用。
	 */
	Decide func(ctx context.Context, offer Offer) bool
	/**
	 * DecideFiles 是「接不接 + 接哪几个」的决策入口。
	 *
	 * 返回的 Picked 是要接的文件序号；为空表示全收。
	 * 只有对端声明支持（Offer.PickCapable）时才会真的按子集发，
	 * 否则一律退回全收——老发送端会无视子集把文件全发过来，
	 * 接收端若按子集跳过就会与对端的文件流序号错位。
	 */
	DecideFiles func(ctx context.Context, offer Offer) Decision
	/**
	 * ShareRoot 是「允许别人来取」的目录根。
	 *
	 * 非空时，本机除了被动接收，也接受对方的 pull 请求：从这个根目录
	 * 下按相对路径取文件。留空表示不开放取件——对方来 pull 会收到
	 * 「对方没有开放取件目录」。
	 *
	 * 所有请求路径都要拼到根下再校验（见 resolveSharePath），
	 * 绝不能直接用请求里的路径开文件。
	 */
	ShareRoot string
	// MaxBytes > 0 时限制单次接收的总字节数（0 = 不限）。
	MaxBytes int64
	/**
	 * RejectReason 非空时，读完清单就立刻拒收，理由原样回给发送方。
	 *
	 * 为什么不用「把 MaxBytes 设成 0 或负数」来表达拒收：MaxBytes 的 0 语义是
	 * 「不限」，用一个表示「无限」的值去表达「一律拒绝」是反的——上一版每日配额
	 * 用尽时算出 remain=0，正好落进「不限」分支，配额形同虚设。宁可多一个字段，
	 * 也不让「拒绝」和「不限」共用同一个值。
	 */
	RejectReason string
	// FreeSpace 返回接收目录所在磁盘的可用字节数；0 或 nil 表示跳过检查。
	FreeSpace func() int64
	// OnText 收到文本条目时回调（GUI 写剪贴板）；为 nil 时文本被丢弃。
	OnText func(string)
	/**
	 * OnStart 在清单校验通过后回调一次（文件数、总字节）。
	 *
	 * 放在协议层而不是调用方：调用方在 ReceiveWithOptions 返回前并不知道
	 * 对面要发什么，先发一条「开始」事件只能填 0 个文件——任务行于是先显示
	 * 「准备中…」再跳成真实数字。更要紧的是探测连接（ctrlPing）：它走到这里
	 * 就返回 ErrProbe 了，OnStart 根本不会触发，界面上不会闪一条假任务。
	 */
	OnStart func(fileCount int, totalBytes int64)
	/**
	 * DestDir 在拿到对端身份后调用，返回相对 destDir 的子目录名（可为空）。
	 *
	 * 用于「按设备分目录收件」：桌面层按对端指纹/名字算出一个安全子目录，
	 * 传输层把它拼到根收件目录下。返回空字符串表示仍用根目录——老调用方
	 * 不设置这个回调，行为与 v0.6 完全一致。
	 *
	 * 注意：这里只做拼接，不做安全清洗；清洗由调用方负责（它更清楚该用
	 * 指纹还是名字，以及本地文件系统的命名限制）。
	 */
	DestDir func(peerFingerprint, peerName string) string
	/**
	 * Dedup 开启内容级去重：每个文件收完、拿到完整 sha256 后，在 destDir 内
	 * 找「大小与摘要都相同」的已落盘文件；找到则丢弃本次 .ydpart，把已有
	 * 文件记入 SavedPaths（指向它，而不是再存一份）。
	 *
	 * 为什么要摘要而非仅比对大小：大小相同但内容不同的文件太常见，误判会
	 * 静默丢数据。为什么放在收完之后：manifest 不带发送方摘要，收前无从判断。
	 *
	 * 这是独立开关，与 ConflictPolicy 无关——用户可能既想保留「同名自动改名」
	 * 的策略，又想让「内容完全相同的重复文件」不占第二份空间。
	 */
	Dedup bool
	/**
	 * Passphrase 是本机的传输口令。
	 *
	 * 只在对方 manifest 带了 Auth 证明时参与校验：算一遍 HMAC 与对端比对，
	 * 不一致（或本机为空）就在开流之前拒收——错误原因会原样回给发送端。
	 * 对方没带证明时不做任何事：老发送端没有这个概念，不能因为本机设了
	 * 口令就把它们全拒了。
	 */
	Passphrase string
	/**
	 * OnClipRequest 在收到「取回剪贴板」请求时回调，参数是对端指纹
	 * （TLS 层，不可伪造）。返回剪贴板文本；返回空串表示拒绝或剪贴板没有文本。
	 *
	 * 是否交出剪贴板是接收方的决定：桌面层只对白名单设备放行（剪贴板里
	 * 可能躺着密码与验证码），协议层不替它做这个判断。
	 */
	OnClipRequest func(peerFingerprint string) string
	/**
	 * RateLimitBytes 是**接收侧**的限速（字节/秒，0 = 不限）。
	 *
	 * 发送侧早有限速（SendOptions.BytesPerSecond）；接收侧此前没有——
	 * 「别人给我发多快」其实也是本机的体验：一边录屏一边收几个 GB 的
	 * 电影，磁盘与网卡都被吃满。语义与发送侧一致（平均速率），
	 * 未提供 Limiter 时限的是整个连接（跨文件累计），不是单文件。
	 */
	RateLimitBytes int64
	// Limiter 非空时优先于 RateLimitBytes；同方向共用实例可合计限速并热更新。
	Limiter *BandwidthLimiter
	/**
	 * ConflictPolicyFor 允许按本连接的清单重定冲突策略（可为空）。
	 *
	 * 冲突策略原本是接收方设置里的一锤定音（ConflictPolicy），但「增量同步」
	 * 需要例外：同步批次里「内容变了」的文件必须覆盖对方上一份，而不是
	 * 重命名成 name (2)。回调在清单读完之后、落盘规划之前调用一次，参数是
	 * 本次连接的三要素（对端指纹来自 TLS 不可伪造、自称名、留言）。
	 *
	 * 返回空串表示「不覆写」，沿用 opts.ConflictPolicy——调用方可以用空串
	 * 表达「这个连接不配享受例外」。桌面层只对「白名单设备 + 同步标记」
	 * 放行覆盖，就是靠这个空串兜底的：标记谁都能抄，白名单抄不了。
	 */
	ConflictPolicyFor func(peerFP, from, note string) ConflictPolicy
	/**
	 * Gate 非空时，接收侧的数据循环在每个分片前等闸门放行（暂停/继续）。
	 *
	 * 与发送侧同一个 Gate 类型、同一套语义：暂停只是「不读下一个分片」，
	 * 不关连接、不发协议帧。QUIC 的流控窗口会被填满，发送端自然停在
	 * Write 上——两端都停在「等数据」的状态，keepalive 让连接继续保活，
	 * 与旧版本互通（旧版只是看不到暂停按钮而已）。
	 *
	 * 为什么挂在读而不是挂在写：接收侧唯一的「推进」就是读流；不读
	 * 就不落盘，这才是真正的暂停（而不是把数据先收进内存再卡住）。
	 */
	Gate *Gate
}

// SendOptions 是发送端的可选配置。
/**
 * Gate 是发送侧的暂停闸门。
 *
 * 实现上只有一条规则：把数据循环「卡在两次读盘之间」，不关连接、不发信号。
 * 这能成立的前提是 QUIC 的 keepalive（20s）会持续给对端发包，空闲超时（10min）
 * 因此永远不触发——对端只是在等更多数据，流控窗口满了它自然就停在那里。
 * 所以暂停不需要协议支持，也就不会破坏与旧版本的互通。
 *
 * 用 channel 而不是 sync.Cond：Wait 要能被 ctx 打断（取消要立刻生效，
 * 不能等用户点了「继续」才响应取消）。
 */
type Gate struct {
	mu     sync.Mutex
	ch     chan struct{} // 关闭 = 放行；未关闭 = 暂停中
	paused bool
}

// NewGate 创建一个默认放行的闸门。
func NewGate() *Gate {
	ch := make(chan struct{})
	close(ch)
	return &Gate{ch: ch}
}

// Pause 暂停后续的数据发送。
func (g *Gate) Pause() {
	if g == nil {
		return
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.paused {
		return
	}
	g.paused = true
	g.ch = make(chan struct{})
}

// Resume 恢复发送。
func (g *Gate) Resume() {
	if g == nil {
		return
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if !g.paused {
		return
	}
	g.paused = false
	close(g.ch)
}

// Paused 返回当前是否处于暂停。
func (g *Gate) Paused() bool {
	if g == nil {
		return false
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.paused
}

// Wait 在暂停期间阻塞，直到恢复或被 ctx 取消。
func (g *Gate) Wait(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if g == nil {
		return nil
	}
	g.mu.Lock()
	ch := g.ch
	g.mu.Unlock()
	select {
	case <-ch:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

type SendOptions struct {
	/**
	 * ExpectedFingerprint 是期望的对端证书指纹（来自 mDNS TXT 的 fp）。
	 *
	 * 非空时在 TLS 握手阶段校验：对端证书必须与广播的一致，否则拒绝连接。
	 * 这把「同网段任何人冒充接收方」的口子堵上——攻击者能广播同名设备，
	 * 但拿不到原设备的私钥，指纹必然对不上。
	 */
	ExpectedFingerprint string
	// DecisionTimeout 是等待对方「接收确认」的上限，零值取 3 分钟。
	DecisionTimeout time.Duration
	// FromName 是本机设备名，写进 manifest 供对方确认弹层展示。
	FromName string
	/**
	 * BytesPerSecond > 0 时按此速率节流（字节/秒）。
	 *
	 * 共享 Wi-Fi 里「一个人传 20 GB」会把整条链路占满，别人开会都卡。
	 * 限速是礼貌，不是技术妥协：节流点在读盘之后、写流之前，只影响发送节奏。
	 */
	BytesPerSecond int64
	// Limiter 非空时优先于 BytesPerSecond；同方向共用实例可合计限速并热更新。
	Limiter *BandwidthLimiter
	// Gate 非空时，数据循环在每个分片前都会等闸门放行（用于暂停/继续）。
	Gate *Gate
	/**
	 * Passphrase 非空时，manifest 会携带一张由口令派生的 HMAC 证明。
	 *
	 * 接收端必须持有同一口令才能放行（见 ReceiveOptions.Passphrase）。
	 * 证明覆盖文件清单，且每次发送换新盐：抓到一次握手推不出口令，
	 * 重放一次握手也会因清单不同而对不上。
	 */
	Passphrase string
	/**
	 * Note 是给接收方看的一句话（可为空）。
	 *
	 * 写进 manifest，接收端在确认弹层与传输记录里显示。
	 * 长度上限见 noteMaxLen。
	 */
	Note string
}

// noteMaxLen 是留言的长度上限（字节）。
//
// manifest 是控制帧，单帧体积有上限；留言是给人看的一句话，
// 超长说明用错了地方。超限直接截断，不报错——留言不该让整次传输失败。
const noteMaxLen = 512
