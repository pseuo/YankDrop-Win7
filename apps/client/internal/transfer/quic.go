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
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/quic-go/quic-go"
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

// Offer 是「有人要给你发东西」的完整描述，交给 UI 决定接不接。
type Offer struct {
	// PeerFingerprint 是发送端的证书指纹（来自 TLS 层，不可伪造）。
	PeerFingerprint string
	// PeerName 是发送端自称的设备名（manifest 的 from 字段，可伪造，仅供展示）。
	PeerName   string
	FileCount  int
	TotalBytes int64
	// Files 是清洗后的文件名，最多前 8 个，供弹层展示。
	Files []string
	// HasText 表示这批里含文本/剪贴板条目。
	HasText bool
}

// ReceiveOptions 是接收端的可选配置。零值等价于默认改名策略、不确认、不限量。
type ReceiveOptions struct {
	ConflictPolicy ConflictPolicy
	/**
	 * Decide 在数据流开始前被调用，返回 true 表示接受这批文件。
	 *
	 * 实现方（GUI）应阻塞到用户点「接受 / 拒绝」，并自行控制超时。
	 * 为 nil 表示不确认，直接接收（CLI 与自动化场景）。
	 */
	Decide func(ctx context.Context, offer Offer) bool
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
	// Gate 非空时，数据循环在每个分片前都会等闸门放行（用于暂停/继续）。
	Gate *Gate
}

// partSuffix 是传输中文件的临时后缀。
//
// 为什么必须用临时文件而不是直接写最终路径：
//   - 半截文件对外可见会被下载器索引、播放器打开、备份软件抓走，用户拿到的是坏文件；
//   - 只有「完成即改名」才能保证「出现在收件目录里的文件一定是完整的」；
//   - 更关键的是它让**断点续传与同名策略解耦**：续传判据是 .ydpart 的长度，
//     与最终叫 report.pdf 还是 report (2).pdf 无关。此前用目标文件长度做判据，
//     在默认的改名策略下永远命不中（目标名每次都变），续传等于没做。
const partSuffix = ".ydpart"

// PartSuffix 暴露临时后缀给上层（收件清理与记录过滤要认它）。
func PartSuffix() string { return partSuffix }

// conflictPlan 是接收前的落盘计划。
//
// 注意它只决定「要不要跳过」，不再提前决定最终文件名：最终名在文件收完、
// 拿到完整 .ydpart 之后再定，避免「先算好一个名字，中途名字被别人占了」。
type conflictPlan struct {
	skip []bool // skip 策略下目标已存在 → 收完即丢
}

// planConflict 算出「哪些文件收完直接丢」。
//
// 真正的改名/覆盖在 finalTarget 里做，因为最终名字要等文件完整落盘时才能确定。
func planConflict(destDir string, names []string, policy ConflictPolicy) conflictPlan {
	policy = normalizeConflictPolicy(policy)
	plan := conflictPlan{skip: make([]bool, len(names))}
	if policy != ConflictSkip {
		return plan
	}
	for i, rel := range names {
		abs := filepath.Join(destDir, filepath.FromSlash(rel))
		if _, err := os.Lstat(abs); err == nil {
			plan.skip[i] = true
		}
	}
	return plan
}

// finalTarget 决定一个文件最终落到哪个相对路径。
// reserved 收集本批次已分配的名字，避免两个文件改到同一个名字。
func finalTarget(destDir, rel string, policy ConflictPolicy, reserved map[string]bool) string {
	switch normalizeConflictPolicy(policy) {
	case ConflictOverwrite:
		return rel
	case ConflictSkip:
		return rel
	default:
		abs := filepath.Join(destDir, filepath.FromSlash(rel))
		if _, err := os.Lstat(abs); err == nil || reserved[rel] {
			return uniqueRelPath(destDir, rel, reserved)
		}
		return rel
	}
}

// partPath 返回某个相对路径对应的传输中临时文件。
func partPath(destDir, rel string) string {
	return filepath.Join(destDir, filepath.FromSlash(rel)) + partSuffix
}

// uniqueRelPath 在 destDir 下为 rel 找一个不存在且未被本次占用的名字：
// report.pdf → report (2).pdf → report (3).pdf …
func uniqueRelPath(destDir, rel string, reserved map[string]bool) string {
	dir, base := path.Split(rel)
	ext := path.Ext(base)
	stem := strings.TrimSuffix(base, ext)
	for n := 2; ; n++ {
		candidate := fmt.Sprintf("%s (%d)%s", stem, n, ext)
		full := dir + candidate
		if reserved[full] {
			continue
		}
		if _, err := os.Lstat(filepath.Join(destDir, filepath.FromSlash(full))); err != nil {
			return full
		}
	}
}

// findDuplicateByContent 在 destDir 下找一份与 size+sha256 都匹配的已落盘文件，
// 返回其绝对路径；没有则空串。跳过 .ydpart 临时文件与本次目标路径本身。
//
// 先按 size 过滤再算摘要：同一批收件目录里等大小的文件是少数，避免对每个文件
// 都读一遍全量算 sha256。只扫顶层（不递归）：内容去重针对「收进来的文件」，
// 它们的落盘位置就是 destDir / 子目录的顶层，不去翻历史子目录。
func findDuplicateByContent(destDir, excludeAbs string, size int64, sum string) string {
	if sum == "" {
		return ""
	}
	entries, err := os.ReadDir(destDir)
	if err != nil {
		return ""
	}
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		name := e.Name()
		if strings.HasSuffix(name, partSuffix) {
			continue
		}
		abs := filepath.Join(destDir, name)
		if abs == excludeAbs {
			continue
		}
		info, err := e.Info()
		if err != nil || info.Size() != size {
			continue
		}
		f, err := os.Open(abs)
		if err != nil {
			continue
		}
		h := sha256.New()
		_, copyErr := io.Copy(h, f)
		_ = f.Close()
		if copyErr == nil && hex.EncodeToString(h.Sum(nil)) == sum {
			return abs
		}
	}
	return ""
}

// receiveToDiscard 接收完整文件流并算 sha256，但不落盘（skip 策略）。
// 仍做尺寸与摘要校验，让发送方知道数据完整到达、只是被跳过保存。
func receiveToDiscard(r io.Reader, expected int64, onChunk func(int64)) (int64, string, error) {
	hasher := sha256.New()
	var received int64
	buf := make([]byte, ChunkSize)
	for {
		n, readErr := r.Read(buf)
		if n > 0 {
			chunk := buf[:n]
			_, _ = hasher.Write(chunk)
			received += int64(n)
			if onChunk != nil {
				onChunk(received)
			}
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			return received, "", fmt.Errorf("读取流失败：%w", readErr)
		}
	}
	if expected > 0 && received != expected {
		return received, "", fmt.Errorf("大小不符：声明 %d，实收 %d", expected, received)
	}
	return received, hex.EncodeToString(hasher.Sum(nil)), nil
}

// Server 是接收端。监听一个端口，来一个连接就收一次文件。
type Server struct {
	listener *quic.Listener
	addr     string
}

// Listen 开始监听。
func Listen(addr string) (*Server, error) {
	tlsConf := &tls.Config{
		// 局域网直连用自签证书：QUIC 强制 TLS，但这里没有 PKI 可用。
		// 安全边界是「同一片局域网」而不是「公网可验证身份」，
		// 与 mDNS 的发现范围一致。InsecureSkipVerify 在接收端不起作用
		// （接收端是服务方，不需要验证自己），对端在客户端侧配置。
		Certificates: []tls.Certificate{selfSignedCert()},
		NextProtos:   []string{ALPN},
		MinVersion:   tls.VersionTLS13,
	}

	ln, err := quic.ListenAddr(addr, tlsConf, &quic.Config{
		// 大文件传输可能很久，空闲超时给足
		MaxIdleTimeout:  10 * time.Minute,
		KeepAlivePeriod: 20 * time.Second,
		// 流控窗口：单流给 32 MiB，够让「发送端灌满」而不被窗口卡住。
		// 这两个值决定了「带宽时延积」的上限：窗口太小会让高速网络上的吞吐
		// 被 RTT 锁死（窗口 / RTT = 最大吞吐），和浏览器版背压水位是同一个道理。
		MaxStreamReceiveWindow:     32 * 1024 * 1024,
		MaxConnectionReceiveWindow: 64 * 1024 * 1024,
	})
	if err != nil {
		return nil, fmt.Errorf("监听 %s 失败：%w", addr, err)
	}
	return &Server{listener: ln, addr: ln.Addr().String()}, nil
}

// Addr 返回实际监听地址（端口为 0 时是系统分配的）。
func (s *Server) Addr() string { return s.addr }

// Close 关闭监听。
func (s *Server) Close() error {
	if s == nil || s.listener == nil {
		return nil
	}
	return s.listener.Close()
}

// ReceiveWithOptions 接受一个连接并把文件收到 destDir，支持同名冲突策略、
// 接收确认、总量限制与文本条目。
//
// 这里是「单笔」语义：Accept 之后立刻收。并发服务多笔连接请用 Accept +
// Conn.ReceiveWithOptions——GUI 需要它来做「忙时立刻拒收」，而不是让第二台
// 设备卡在 Accept 队列里干等（对端 5 秒拿不到 resume 就会退化成无续传、无确认）。
func (s *Server) ReceiveWithOptions(ctx context.Context, destDir string, opts ReceiveOptions, onProgress func(Progress)) (Result, error) {
	c, err := s.Accept(ctx)
	if err != nil {
		return Result{}, err
	}
	defer c.Close()
	return c.ReceiveWithOptions(ctx, destDir, opts, onProgress)
}

// Conn 是一笔已经完成 QUIC 握手的连接。
type Conn struct {
	conn *quic.Conn
}

// Accept 取下一笔连接。调用方负责 Close。
func (s *Server) Accept(ctx context.Context) (*Conn, error) {
	conn, err := s.listener.Accept(ctx)
	if err != nil {
		return nil, fmt.Errorf("接受连接失败：%w", err)
	}
	return &Conn{conn: conn}, nil
}

// Close 关闭连接（正常关闭，不重置）。
func (c *Conn) Close() {
	if c == nil || c.conn == nil {
		return
	}
	_ = c.conn.CloseWithError(0, "")
}

/**
 * RejectBusy 读掉对端清单后回一个 error 帧，告诉它「我现在正忙」。
 *
 * 为什么必须先把 manifest 读掉：发送方发完清单就阻塞等 resume（最多 5 秒），
 * 这里若不读清单直接挂断，对端只会看到连接被重置，报「连接失败」而不是
 * 「对方正在接收另一笔」——文案差了十万八千里，用户会以为是网络坏了。
 *
 * 读完之后像正常拒收一样「把话说完再挂」：先关流、等对端读完并主动断开，
 * 最多等 1.5 秒，避免 decision 帧还躺在发送缓冲里就被 CloseWithError 重置掉。
 */
func (c *Conn) RejectBusy(ctx context.Context, reason string) string {
	if c == nil || c.conn == nil {
		return ""
	}
	ctrl, err := c.conn.AcceptStream(ctx)
	if err != nil {
		return ""
	}
	reader := newLineReader(ctrl)
	manifest, _ := readControl(reader) // 主要是为了拿 from：提示里要有「谁」
	if reason == "" {
		reason = "对方正在接收另一笔传输"
	}
	_ = writeControl(ctrl, control{Type: ctrlBusy, Error: reason})
	_ = ctrl.Close()
	select {
	case <-c.conn.Context().Done():
	case <-time.After(1500 * time.Millisecond):
	}
	return strings.TrimSpace(manifest.From)
}

// ReceiveWithOptions 在已有连接上收一笔文件。
func (c *Conn) ReceiveWithOptions(ctx context.Context, destDir string, opts ReceiveOptions, onProgress func(Progress)) (Result, error) {
	conn := c.conn
	if conn == nil {
		return Result{}, errors.New("连接已关闭")
	}
	defer c.Close()

	started := time.Now()
	policy := normalizeConflictPolicy(opts.ConflictPolicy)

	// 对端身份直接取自 TLS 层：这是本次连接唯一不可伪造的信息，
	// 「记住这台设备」与设备白名单都靠它。
	peerFP := PeerFingerprint(conn.ConnectionState().TLS)

	// 控制流由发起方打开（第一条流）
	ctrlStream, err := conn.AcceptStream(ctx)
	if err != nil {
		return Result{}, fmt.Errorf("打开控制流失败：%w", err)
	}
	ctrlReader := newLineReader(ctrlStream)

	manifest, err := readControl(ctrlReader)
	if err != nil {
		return Result{}, fmt.Errorf("读取清单失败：%w", err)
	}
	// 探测连接：回一个 pong 就散伙，不进任何传输流程。
	if manifest.Type == ctrlPing {
		_ = writeControl(ctrlStream, control{Type: ctrlPong})
		_ = ctrlStream.Close()
		select {
		case <-conn.Context().Done():
		case <-time.After(500 * time.Millisecond):
		}
		return Result{}, ErrProbe
	}
	if manifest.Type != ctrlManifest {
		return Result{}, fmt.Errorf("协议错误：期望 %s，收到 %s", ctrlManifest, manifest.Type)
	}

	// 声明的总量与逐项之和必须一致，否则「限制总量」就成了摆设。
	var declared int64
	hasText := false
	for _, f := range manifest.Files {
		if f.Size < 0 {
			return Result{}, fmt.Errorf("协议错误：文件大小不能为负")
		}
		declared += f.Size
		if f.Text {
			hasText = true
		}
	}
	if declared != manifest.Total {
		return Result{}, fmt.Errorf("协议错误：清单总量 %d 与逐项之和 %d 不一致", manifest.Total, declared)
	}

	if opts.OnStart != nil {
		opts.OnStart(len(manifest.Files), declared)
	}

	if opts.RejectReason != "" {
		return Result{}, rejectAndWait(conn, ctrlStream, opts.RejectReason)
	}

	if opts.MaxBytes > 0 && declared > opts.MaxBytes {
		return Result{}, rejectAndWait(conn, ctrlStream,
			fmt.Sprintf("这批文件共 %d 字节，超过本机单次接收上限 %d 字节", declared, opts.MaxBytes))
	}
	if opts.FreeSpace != nil {
		if free := opts.FreeSpace(); free > 0 && declared > free {
			return Result{}, rejectAndWait(conn, ctrlStream,
				fmt.Sprintf("磁盘空间不足：需要 %d 字节，可用 %d 字节", declared, free))
		}
	}

	// 按设备分目录收件：拿到对端身份（TLS 指纹不可伪造 + 自称名）后才可能决定子目录。
	// 回调返回相对名，拼到根目录下——所有下游（planConflict/partPath/MkdirAll）自动生效。
	// 老调用方不设此回调，destDir 原样不变，行为与旧版一致。
	if opts.DestDir != nil {
		if sub := strings.TrimSpace(opts.DestDir(peerFP, manifest.From)); sub != "" {
			destDir = filepath.Join(destDir, filepath.FromSlash(sub))
		}
	}

	if err := os.MkdirAll(destDir, 0o755); err != nil {
		return Result{}, fmt.Errorf("创建目标目录失败：%w", err)
	}

	names := safeNames(manifest.Files)
	digests := make(map[int]string, len(manifest.Files))
	plan := planConflict(destDir, names, policy)
	savedPaths := make([]string, 0, len(names))
	var texts []string
	dedupHits := 0 // 内容去重命中的文件数（内容已存在，本次不重复落盘）

	/**
	 * total 只记「此前的文件已完整收下的字节」，**不预置续传偏移**。
	 *
	 * 为什么不能预置：进度回调里的 done 已经是「本文件累计落盘字节」（含偏移），
	 * 若 total 再预置一份偏移，续传时进度会直接虚高到接近 100%，
	 * 用户看到「一上来就 90% 然后不动了」，比不做续传更让人困惑。
	 */
	total := int64(0)

	/**
	 * diskTotal 是「落盘总量」：所有文件在磁盘上的最终字节数，**含**续传已存在的前缀。
	 *
	 * 和 total（进度基数）刻意分开：它才是 Result.TotalBytes 的口径，
	 * 必须与发送端报的「整份文件大小」对得上。
	 */
	diskTotal := int64(0)

	/**
	 * 断点续传：判据是 **.ydpart 的长度**，与同名策略无关。
	 *
	 * 上一版用「目标文件长度」做判据，在默认的改名策略下永远命不中：
	 * 中断重来时会算成 report (2).pdf，于是从 0 重传，还白留一个残缺文件。
	 * 换成 .ydpart 之后，改名策略与续传彻底解耦。
	 */
	resumeOffsets := make(map[int]int64, len(manifest.Files))
	for i, meta := range manifest.Files {
		if meta.Text || plan.skip[i] {
			continue
		}
		pp := partPath(destDir, names[i])
		info, statErr := os.Stat(pp)
		if statErr != nil || info.IsDir() {
			continue
		}
		switch {
		case info.Size() > meta.Size:
			// 比声明更大说明不是同一份内容（或上次写坏了），删掉重来。
			_ = os.Remove(pp)
		case info.Size() > 0:
			resumeOffsets[i] = info.Size()
		}
	}

	// resume 帧总是发（哪怕 Offsets 为空）：发送方只保留「等 resume」一条路径。
	resumeFrame := control{Type: ctrlResume, Offsets: resumeOffsets}
	if opts.Decide != nil {
		resumeFrame.Await = awaitAsk
	}
	if err := writeControl(ctrlStream, resumeFrame); err != nil {
		return resultOf(manifest, diskTotal, started, false, savedPaths, texts, peerFP),
			fmt.Errorf("回传续传偏移失败：%w", err)
	}

	// 需要确认时，先让用户决定再接数据流。
	// 顺序很关键：resume 已经发出（发送方据此知道要等），decision 必须在开流之前写。
	if opts.Decide != nil {
		offer := Offer{
			PeerFingerprint: peerFP,
			PeerName:        manifest.From,
			FileCount:       len(manifest.Files),
			TotalBytes:      declared,
			HasText:         hasText,
		}
		for i, n := range names {
			if i >= 8 {
				break
			}
			offer.Files = append(offer.Files, n)
		}
		accepted := opts.Decide(ctx, offer)
		if err := writeControl(ctrlStream, control{Type: ctrlDecision, Accept: accepted}); err != nil {
			return resultOf(manifest, diskTotal, started, false, savedPaths, texts, peerFP),
				fmt.Errorf("回传接收决定失败：%w", err)
		}
		if !accepted {
			/**
			 * 拒绝也要「把话说完」再挂断。
			 *
			 * 直接 return 会走到函数末尾的 CloseWithError，那是**重置**连接：
			 * decision 帧还在发送缓冲里就被丢掉，对方只会看到连接被重置，
			 * 报「读取对方决定失败」而不是「对方拒收」——文案差了十万八千里。
			 * 所以这里先关流、等对端读完并主动断开，最多等 2 秒。
			 */
			_ = ctrlStream.Close()
			select {
			case <-conn.Context().Done():
			case <-time.After(2 * time.Second):
			}
			return resultOf(manifest, diskTotal, started, false, savedPaths, texts, peerFP), ErrRejected
		}
	}

	// reserved 跨整个批次有效：同一批里两个文件可能改成同一个名字。
	reserved := make(map[string]bool, len(names))

	for i, meta := range manifest.Files {
		// 每个文件一条独立流，接收方按开启顺序 Accept
		stream, err := conn.AcceptStream(ctx)
		if err != nil {
			return resultOf(manifest, diskTotal, started, false, savedPaths, texts, peerFP),
				fmt.Errorf("打开文件流 %d 失败：%w", i, err)
		}

		begin, err := readControl(ctrlReader)
		if err != nil {
			return resultOf(manifest, diskTotal, started, false, savedPaths, texts, peerFP),
				fmt.Errorf("读取文件头 %d 失败：%w", i, err)
		}
		if begin.Type != ctrlFileBegin || begin.Index != i {
			return resultOf(manifest, diskTotal, started, false, savedPaths, texts, peerFP),
				fmt.Errorf("协议错误：文件头顺序不符（期望 %d，收到 %s/%d）", i, begin.Type, begin.Index)
		}

		// 核对对端实际起点与我们要求的偏移一致，避免拼出错位文件
		wantOffset := resumeOffsets[i]
		if begin.Offset != wantOffset {
			return resultOf(manifest, diskTotal, started, false, savedPaths, texts, peerFP),
				fmt.Errorf("「%s」续传起点不一致：本机要求从 %d 开始，对端从 %d 开始",
					names[i], wantOffset, begin.Offset)
		}

		switch {
		case plan.skip[i]:
			// skip：照收并校验，但不落盘、不覆盖已有文件。
			written, sum, err := receiveToDiscard(stream, meta.Size, func(done int64) {
				if onProgress != nil {
					onProgress(Progress{
						BytesDone:  total + done,
						BytesTotal: manifest.Total,
						FileName:   names[i],
					})
				}
			})
			if err != nil {
				return resultOf(manifest, diskTotal, started, false, savedPaths, texts, peerFP),
					fmt.Errorf("接收「%s」（跳过保存）失败：%w", names[i], err)
			}
			digests[i] = sum
			total += written
			diskTotal += written

		case meta.Text:
			content, sum, err := receiveText(stream, meta.Size)
			if err != nil {
				return resultOf(manifest, diskTotal, started, false, savedPaths, texts, peerFP),
					fmt.Errorf("接收文本条目失败：%w", err)
			}
			digests[i] = sum
			texts = append(texts, content)
			if opts.OnText != nil {
				opts.OnText(content)
			}
			total += meta.Size
			diskTotal += meta.Size

		default:
			pp := partPath(destDir, names[i])
			if err := os.MkdirAll(filepath.Dir(pp), 0o755); err != nil {
				return resultOf(manifest, diskTotal, started, false, savedPaths, texts, peerFP),
					fmt.Errorf("创建目录失败：%w", err)
			}

			written, sum, err := receiveIntoFile(stream, pp, meta.Size, wantOffset, func(done int64) {
				if onProgress != nil {
					onProgress(Progress{
						BytesDone:  total + done,
						BytesTotal: manifest.Total,
						FileName:   names[i],
					})
				}
			})
			if err != nil {
				return resultOf(manifest, diskTotal, started, false, savedPaths, texts, peerFP),
					fmt.Errorf("接收「%s」失败：%w", names[i], err)
			}
			if written != meta.Size {
				return resultOf(manifest, diskTotal, started, false, savedPaths, texts, peerFP),
					fmt.Errorf("「%s」大小不符：声明 %d，实收 %d", names[i], meta.Size, written)
			}

			digests[i] = sum

			// 内容级去重：摘要算出来后，先看收件目录里是否已有内容完全相同的文件。
			// 命中就丢弃本次 .ydpart，savedPaths 指向已有那份——磁盘不重复占空间，
			// 但摘要照常回传比对、进度照常推进，对发送方完全透明。
			dup := ""
			if opts.Dedup {
				dup = findDuplicateByContent(destDir, pp, meta.Size, sum)
			}
			if dup != "" {
				_ = os.Remove(pp)
				dedupHits++
				savedPaths = append(savedPaths, dup)
				total += written - wantOffset
				diskTotal += written
			} else {
				// 完成才改名：收件目录里出现的文件一定是完整的。
				final := finalTarget(destDir, names[i], policy, reserved)
				reserved[final] = true
				finalAbs := filepath.Join(destDir, filepath.FromSlash(final))
				if err := os.MkdirAll(filepath.Dir(finalAbs), 0o755); err != nil {
					return resultOf(manifest, diskTotal, started, false, savedPaths, texts, peerFP),
						fmt.Errorf("创建目录失败：%w", err)
				}
				if err := os.Rename(pp, finalAbs); err != nil {
					return resultOf(manifest, diskTotal, started, false, savedPaths, texts, peerFP),
						fmt.Errorf("落盘「%s」失败：%w", names[i], err)
				}
				savedPaths = append(savedPaths, finalAbs)
				total += written - wantOffset
				diskTotal += written
			}
		}

		end, err := readControl(ctrlReader)
		if err != nil {
			return resultOf(manifest, diskTotal, started, false, savedPaths, texts, peerFP),
				fmt.Errorf("读取文件结束帧 %d 失败：%w", i, err)
		}
		if end.Type != ctrlFileEnd || end.Index != i {
			return resultOf(manifest, diskTotal, started, false, savedPaths, texts, peerFP),
				fmt.Errorf("协议错误：文件结束帧不符（期望 %d）", i)
		}
	}

	done, err := readControl(ctrlReader)
	if err != nil {
		return resultOf(manifest, diskTotal, started, false, savedPaths, texts, peerFP),
			fmt.Errorf("读取整单结束帧失败：%w", err)
	}
	if done.Type != ctrlTransferEnd {
		return resultOf(manifest, diskTotal, started, false, savedPaths, texts, peerFP),
			fmt.Errorf("协议错误：期望整单结束，收到 %s", done.Type)
	}

	// 回传逐文件摘要，由发送方比对。
	// 这一步不能省：发送方据此判断「你收到的」是不是「我发出的」，
	// 而字节数一致并不能证明内容一致。
	if err := writeControl(ctrlStream, control{Type: ctrlDigests, Digests: digests}); err != nil {
		// 回传失败不致命：文件已在磁盘上，只是这次没法交叉验证
		return resultOf(manifest, diskTotal, started, false, savedPaths, texts, peerFP), nil
	}

	/**
	 * 必须显式关闭控制流，并等对端先断开，然后再返回。
	 *
	 * 两个坑叠在一起：
	 * 1. 直接 return 会让函数末尾的 `conn.CloseWithError(0, "")` 立刻生效，
	 *    它**重置**整条连接，丢掉还在发送缓冲里的摘要帧 —— 发送端收不到 Digest，
	 *    只能超时并按「未校验」处理（校验明明成功了却报成没做成）。
	 * 2. 光 Close() 流还不够：Close 只是把 FIN 排进队列，数据可能还在飞。
	 *    必须等对端消费完并主动断开（发送端读完摘要就会关连接），
	 *    否则仍然会踩到同一个竞态。
	 *
	 * 等对端断开而不是 sleep 固定时长：既没有多余延迟，也不依赖时序假设。
	 * 上限 5 秒兜底，防止对端异常不退导致接收端卡死。
	 */
	_ = ctrlStream.Close()

	select {
	case <-conn.Context().Done():
		// 对端读完了摘要并主动关闭，正常路径
	case <-time.After(5 * time.Second):
		// 对端没断（旧版本客户端/异常退出）：这里直接返回，
		// 外层 defer 会关掉连接。数据早已 Flush，不影响已落盘的文件。
	}

	res := resultOf(manifest, diskTotal, started, true, savedPaths, texts, peerFP)
	res.Skipped = 0
	for _, s := range plan.skip {
		if s {
			res.Skipped++
		}
	}
	res.Deduped = dedupHits
	return res, nil
}

// failControl 尽量把失败原因回给对端，让发送方看到「为什么没成」。
func failControl(w io.Writer, reason string) {
	_ = writeControl(w, control{Type: ctrlError, Error: reason})
}

/**
 * rejectAndWait 把拒收理由「说完整再挂」，然后返回给调用方一个错误。
 *
 * 为什么不能写完就 close：failControl 只是把帧放进流的发送缓冲，紧接着
 * CloseWithError(0) 会重置连接、把还没送出去的帧一起丢掉。对端这时已经在等
 * resume 帧，看到的是 "Application error 0x0 (remote)"——一句纯技术黑话，
 * 而真实原因（「今天的接收额度用完了」）永远到不了用户眼前。
 *
 * 所以这里先关控制流（对端读到 EOF/错误帧），再等对端主动断开，最多 1.2 秒。
 * 与 RejectBusy 是同一个套路，只是那边等的是「对方读完再挂」。
 */
func rejectAndWait(conn *quic.Conn, w io.WriteCloser, reason string) error {
	failControl(w, reason)
	_ = w.Close()
	if conn != nil {
		select {
		case <-conn.Context().Done():
		case <-time.After(1200 * time.Millisecond):
		}
	}
	return fmt.Errorf("%s", reason)
}

// receiveText 把文本条目读进内存（上限 1 MiB，超出即失败）。
func receiveText(r io.Reader, expected int64) (string, string, error) {
	const maxText = 1 << 20
	if expected > maxText {
		return "", "", fmt.Errorf("文本条目过大：%d 字节", expected)
	}
	hasher := sha256.New()
	buf := make([]byte, 0, expected)
	tmp := make([]byte, 32*1024)
	var got int64
	for {
		n, readErr := r.Read(tmp)
		if n > 0 {
			got += int64(n)
			if got > maxText {
				return "", "", fmt.Errorf("文本条目过大")
			}
			hasher.Write(tmp[:n])
			buf = append(buf, tmp[:n]...)
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			return "", "", readErr
		}
	}
	if expected > 0 && got != expected {
		return "", "", fmt.Errorf("文本条目大小不符：声明 %d，实收 %d", expected, got)
	}
	return string(buf), hex.EncodeToString(hasher.Sum(nil)), nil
}

func resultOf(manifest control, total int64, started time.Time, verified bool, savedPaths, texts []string, peerFP string) Result {
	return Result{
		FileCount:       len(manifest.Files),
		TotalBytes:      total,
		Duration:        time.Since(started),
		Verified:        verified,
		SavedPaths:      savedPaths,
		Texts:           texts,
		PeerFingerprint: peerFP,
		PeerName:        manifest.From,
	}
}

// Receive 接受一个连接并把文件收到 destDir。
// 兼容旧调用与 CLI：保持覆盖 + 断点续传语义。GUI 走 ReceiveWithOptions 显式
// 传用户配置的冲突策略（默认改名），避免静默覆盖丢文件。
func (s *Server) Receive(ctx context.Context, destDir string, onProgress func(Progress)) (Result, error) {
	return s.ReceiveWithOptions(ctx, destDir, ReceiveOptions{ConflictPolicy: ConflictOverwrite}, onProgress)
}

// Send 以默认选项发送（不校验指纹、不等待确认）。
//
// 保留这个签名是为了 CLI 与既有测试；GUI 走 SendWithOptions 以启用指纹校验。
func Send(ctx context.Context, addr string, files []FileEntry, onProgress func(Progress)) (Result, error) {
	return SendWithOptions(ctx, addr, files, SendOptions{}, onProgress)
}

// SendWithOptions 把文件发到 addr，可指定期望的对端指纹与确认超时。
/**
 * dialPeer 建立到对方的 QUIC 连接，并在 TLS 层核对证书指纹。
 *
 * 抽出来给两处用：正常发送，以及「测试连接」的探测。两边的安全边界必须完全一致
 * ——探测如果放松了校验，用户就会看到「测试通过、发送失败」这种自相矛盾的结论。
 */
func dialPeer(ctx context.Context, addr, expectedFingerprint string) (*quic.Conn, error) {
	tlsConf := &tls.Config{
		// 自签证书，无法用 PKI 验证；见 Listen 里的说明。
		// 这里必须显式跳过系统校验，改为下面的指纹校验。
		InsecureSkipVerify: true,
		NextProtos:         []string{ALPN},
		MinVersion:         tls.VersionTLS13,
		VerifyPeerCertificate: func(rawCerts [][]byte, _ [][]*x509.Certificate) error {
			want := strings.TrimSpace(expectedFingerprint)
			if want == "" {
				return nil
			}
			if len(rawCerts) == 0 {
				return errors.New("对端没有出示证书")
			}
			got := FingerprintOfDER(rawCerts[0])
			if !strings.EqualFold(got, want) {
				return fmt.Errorf("对端证书指纹与广播不一致（可能是冒充）：广播 %s，实际 %s", want, got)
			}
			return nil
		},
	}

	conn, err := quic.DialAddr(ctx, addr, tlsConf, &quic.Config{
		MaxIdleTimeout:  10 * time.Minute,
		KeepAlivePeriod: 20 * time.Second,
		// 握手超时显式给 5 秒（默认也是 5 秒，写出来是为了让人知道有这回事）。
		// 对端离线或防火墙挡了 UDP 时，QUIC 不会像 TCP 那样立刻 RST，
		// 而是一直重传 Initial 直到超时——不给上限用户就会盯着「正在连接」干等。
		HandshakeIdleTimeout:       5 * time.Second,
		MaxStreamReceiveWindow:     32 * 1024 * 1024,
		MaxConnectionReceiveWindow: 64 * 1024 * 1024,
	})
	if err != nil {
		return nil, fmt.Errorf("连接 %s 失败（对方可能已退出，或防火墙挡了 UDP）：%w", addr, err)
	}
	return conn, nil
}

/**
 * Probe 测一次「现在能不能连上这台设备」，返回握手 + 一问一答的耗时。
 *
 * 为什么不是「只做握手」：端口被别的程序占着时握手也会成功（只要它说 QUIC），
 * 而 ping/pong 证明的是「对面真的是 YankDrop，而且应用层在正常处理连接」。
 * 手动填地址的场景里，这个区别决定了用户是「等 5 秒后看到超时」还是
 * 「1 秒内知道地址打错了」。
 */
func Probe(ctx context.Context, addr, expectedFingerprint string) (time.Duration, error) {
	started := time.Now()
	conn, err := dialPeer(ctx, addr, expectedFingerprint)
	if err != nil {
		return 0, err
	}
	defer func() { _ = conn.CloseWithError(0, "") }()

	pctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()

	stream, err := conn.OpenStreamSync(pctx)
	if err != nil {
		return 0, fmt.Errorf("打开探测流失败：%w", err)
	}
	if err := writeControl(stream, control{Type: ctrlPing}); err != nil {
		return 0, fmt.Errorf("发送探测帧失败：%w", err)
	}
	msg, err := readControl(newLineReader(stream))
	if err != nil {
		// 老版本接收端不认识 ping，会按「协议错误」直接挂断——连接本身是通的，
		// 但对端不会回 pong。这里要把可能性说出来，别让用户以为地址填错了。
		return 0, fmt.Errorf("对方没有回应探测（0.6.1 及更早的版本不支持测试连接）：%w", err)
	}
	if msg.Type == ctrlBusy {
		// 能连上、但对方正在接收另一笔——这是「路通了、人忙」，不是故障。
		return time.Since(started), ErrPeerBusy
	}
	if msg.Type != ctrlPong {
		return 0, fmt.Errorf("对方回应异常：%s", msg.Type)
	}
	return time.Since(started), nil
}

func SendWithOptions(ctx context.Context, addr string, files []FileEntry, opts SendOptions, onProgress func(Progress)) (Result, error) {
	conn, err := dialPeer(ctx, addr, opts.ExpectedFingerprint)
	if err != nil {
		return Result{}, err
	}
	defer func() { _ = conn.CloseWithError(0, "") }()

	started := time.Now()
	// 对端身份同样取自 TLS 层：手动直连第一次没有可信来源，
	// 上层可以把它记下来，第二次起就有了「是不是同一台机器」的判据。
	peerFP := PeerFingerprint(conn.ConnectionState().TLS)

	ctrlStream, err := conn.OpenStreamSync(ctx)
	if err != nil {
		return Result{}, fmt.Errorf("打开控制流失败：%w", err)
	}
	ctrlReader := newLineReader(ctrlStream)

	var total int64
	for _, f := range files {
		total += f.Size
	}

	if err := writeControl(ctrlStream, control{Type: ctrlManifest, Files: files, Total: total, From: opts.FromName}); err != nil {
		return Result{}, fmt.Errorf("发送清单失败：%w", err)
	}

	sent := int64(0)
	localDigests := make(map[int]string, len(files))

	/**
	 * 发完 manifest 后等接收方的 resume 帧。
	 *
	 * 这里**必须等**，而不是「发完就传」：接收方要先把已落盘的字节数算出来，
	 * 发送方才知道每个文件从哪个偏移开始。
	 *
	 * 等不到时按「全部从 0 开始」处理，这是与旧版接收端的兼容路径：
	 * 旧版收到 manifest 后会直接 AcceptStream 等文件流，不会回 resume，
	 * 所以这里超时后继续发，旧版照样能收（只是少了续传能力）。
	 *
	 * 超时取 5 秒而不是 30 秒，是权衡后的结果：
	 * - 正常情况接收端 stat 几个文件是毫秒级，5 秒足够宽松；
	 * - 而「新旧混用」时这 5 秒是**纯等待**，取 30 秒会让每次传输都白等半分钟，
	 *   用户会以为客户端卡死。宁可把兼容代价压到 5 秒。
	 */
	resumeOffsets := map[int]int64{}
	awaitConfirm := false
	{
		resumeCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		type resumeResult struct {
			msg control
			err error
		}
		rc := make(chan resumeResult, 1)
		go func() {
			msg, err := readControl(ctrlReader)
			rc <- resumeResult{msg: msg, err: err}
		}()

		select {
		case <-resumeCtx.Done():
			// 对端是旧版本（不发 resume）：按全量传输处理
			cancel()
		case r := <-rc:
			cancel()
			if r.err == nil && r.msg.Type == ctrlBusy {
				// 对方正忙：这是可重试的，交一个单独的哨兵给上层决定要不要退避。
				return Result{}, fmt.Errorf("%w（%s）", ErrPeerBusy, strings.TrimSpace(r.msg.Error))
			}
			if r.err == nil && r.msg.Type == ctrlError {
				// 接收端在开始接数据前就拒了（超限 / 空间不足 / 路径不可用）
				return Result{}, fmt.Errorf("对方拒绝接收：%s", r.msg.Error)
			}
			if r.err == nil && r.msg.Type == ctrlResume {
				resumeOffsets = r.msg.Offsets
				awaitConfirm = r.msg.Await == awaitAsk
				for i, off := range resumeOffsets {
					// 防御：对端给的偏移超出声明尺寸说明协议错乱，按 0 处理重新传
					if i < 0 || i >= len(files) || off < 0 || off > files[i].Size {
						delete(resumeOffsets, i)
						continue
					}
					sent += off
				}
			}
		}
	}

	/**
	 * 对方要求「先确认再接」时，在这里等决定，**不要**先开数据流。
	 *
	 * 为什么值得多等这一下：不确认就开流的话，对方一旦点「拒绝」，
	 * 我已经白白往网络里灌了几十 MB。等待是有上限的（默认 3 分钟，
	 * 可被调用方的 ctx 提前打断），超时按「对方没响应」报错，不静默继续。
	 */
	if awaitConfirm {
		timeout := opts.DecisionTimeout
		if timeout <= 0 {
			timeout = 3 * time.Minute
		}
		dctx, dcancel := context.WithTimeout(ctx, timeout)
		type decisionResult struct {
			msg control
			err error
		}
		dc := make(chan decisionResult, 1)
		go func() {
			msg, err := readControl(ctrlReader)
			dc <- decisionResult{msg: msg, err: err}
		}()
		select {
		case <-dctx.Done():
			dcancel()
			return Result{}, fmt.Errorf("等待对方确认接收超时")
		case d := <-dc:
			dcancel()
			if d.err != nil {
				return Result{}, fmt.Errorf("读取对方决定失败：%w", d.err)
			}
			if d.msg.Type != ctrlDecision {
				return Result{}, fmt.Errorf("协议错误：期望接收决定，收到 %s", d.msg.Type)
			}
			if !d.msg.Accept {
				return Result{}, ErrRejected
			}
		}
	}

	for i, f := range files {
		startAt := resumeOffsets[i]

		stream, err := conn.OpenStreamSync(ctx)
		if err != nil {
			return Result{}, fmt.Errorf("打开文件流 %d 失败：%w", i, err)
		}

		// 把偏移写进 file-begin：接收方据此核对，避免两边算法不一致时拼出错位文件
		if err := writeControl(ctrlStream, control{Type: ctrlFileBegin, Index: i, Offset: startAt}); err != nil {
			return Result{}, fmt.Errorf("发送文件头 %d 失败：%w", i, err)
		}

		/**
		 * 从 startAt 开始发，但摘要要对**整份文件**算。
		 *
		 * sendFileFrom 内部先把 [0, startAt) 读进 hasher（不发送），
		 * 再从 startAt 开始边发边累积。这样接收方拿到的 sha256 与本地一致，
		 * 校验才有意义——否则每次续传都会报「内容不一致」。
		 */
		/*
		 * 进度的基数必须是「此前文件已完成的字节」，**不含本文件的续传偏移**。
		 * done 已经是「本文件累计已发字节」（含 startAt），若基数里再算一次偏移，
		 * 续传时进度会虚高到接近 100%，用户会以为卡住了。
		 */
		priorBytes := sent - startAt
		sum, written, err := sendFileFrom(ctx, stream, f.Path, startAt, opts.BytesPerSecond, opts.Gate, func(done int64, verifying bool) {
			if onProgress != nil {
				onProgress(Progress{
					BytesDone:  priorBytes + done,
					BytesTotal: total,
					FileName:   f.Name,
					Verifying:  verifying,
				})
			}
		})
		if err != nil {
			return Result{}, fmt.Errorf("发送「%s」失败：%w", f.Name, err)
		}
		if written != f.Size {
			return Result{}, fmt.Errorf("「%s」实际大小与声明不符：%d vs %d", f.Name, written, f.Size)
		}
		localDigests[i] = sum
		// sent 已经在 resume 阶段预置了 startAt，这里只加本次新增的
		sent += written - startAt

		// 关闭写方向，让对端读到 EOF。
		// 注意是 Close 而不是 CancelWrite：后者会重置流并丢弃未送达的数据。
		if err := stream.Close(); err != nil {
			return Result{}, fmt.Errorf("关闭文件流 %d 失败：%w", i, err)
		}

		if err := writeControl(ctrlStream, control{Type: ctrlFileEnd, Index: i}); err != nil {
			return Result{}, fmt.Errorf("发送文件结束帧 %d 失败：%w", i, err)
		}
	}

	if err := writeControl(ctrlStream, control{Type: ctrlTransferEnd}); err != nil {
		return Result{}, fmt.Errorf("发送整单结束帧失败：%w", err)
	}

	// 等对端回摘要。给 2 分钟：GB 级文件算 sha256 也要一会儿。
	digestCtx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()

	type readResult struct {
		msg control
		err error
	}
	ch := make(chan readResult, 1)
	go func() {
		msg, err := readControl(ctrlReader)
		ch <- readResult{msg: msg, err: err}
	}()

	res := Result{FileCount: len(files), TotalBytes: sent, PeerFingerprint: peerFP}

	select {
	case <-digestCtx.Done():
		// 对端没回摘要（可能算得慢或已退出）：字节已送达，但一致性未证实
		res.Duration = time.Since(started)
		return res, nil
	case r := <-ch:
		res.Duration = time.Since(started)
		if r.err != nil || r.msg.Type != ctrlDigests {
			return res, nil
		}
		var mismatches []int
		for i := range files {
			theirs, ok := r.msg.Digests[i]
			if !ok || theirs != localDigests[i] {
				mismatches = append(mismatches, i)
			}
		}
		res.Verified = len(mismatches) == 0
		res.Mismatches = mismatches
		return res, nil
	}
}

/**
 * sendFileFrom 从 startAt 偏移开始发送，但摘要覆盖**整份文件**。
 *
 * 为什么不复用 sendFile：续传时若只对剩余部分算摘要，接收方（对整份文件算）
 * 一定与之不等，每次续传都会被报成「内容不一致」。
 *
 * 前缀不发送但仍要读：hasher 必须看到完整字节序列。
 * 这段读取是纯磁盘 IO，不占网络，通常远快于重新传输。
 */
func sendFileFrom(ctx context.Context, w io.Writer, path string, startAt int64, bps int64, gate *Gate, onChunk func(done int64, verifying bool)) (string, int64, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", 0, fmt.Errorf("打开文件失败：%w", err)
	}
	defer func() { _ = f.Close() }()

	/*
	 * 严格按「打开时的实际尺寸」判断：文件在传输过程中被改动（比如日志文件
	 * 被另一个进程持续追加）时，声明尺寸与真实尺寸会不一致。
	 * 这里以真实文件为准，让上层的「written != f.Size」检查去发现并报错。
	 */
	info, statErr := f.Stat()
	if statErr != nil {
		return "", 0, fmt.Errorf("读取文件信息失败：%w", statErr)
	}
	realSize := info.Size()

	if startAt < 0 || startAt > realSize {
		return "", 0, fmt.Errorf("续传偏移越界：%d 不在 [0, %d] 内", startAt, realSize)
	}

	hasher := sha256.New()

	/**
	 * ① 前缀只进摘要、不上网。
	 *
	 * 必须分段读并检查 ctx：整段 io.CopyN 在 GB 级续传时是一口气跑完的，
	 * 期间既不能取消（用户点了取消要等到读完才响应），也不报进度
	 * （界面停在「92%」纹丝不动）。分段之后两件事都能做。
	 */
	if startAt > 0 {
		prefixBuf := make([]byte, 1<<20)
		var hashed int64
		for hashed < startAt {
			if err := ctx.Err(); err != nil {
				return "", startAt, err
			}
			want := int64(len(prefixBuf))
			if remain := startAt - hashed; remain < want {
				want = remain
			}
			n, readErr := io.ReadFull(f, prefixBuf[:want])
			if n > 0 {
				if _, err := hasher.Write(prefixBuf[:n]); err != nil {
					return "", startAt, fmt.Errorf("计算摘要失败：%w", err)
				}
				hashed += int64(n)
				if onChunk != nil {
					onChunk(hashed, true)
				}
			}
			if readErr != nil {
				return "", startAt, fmt.Errorf("读取续传前缀失败：%w", readErr)
			}
		}
	}

	var sent = startAt
	/*
	 * 限速时把每次读取缩小到「约 100ms 的数据量」。
	 *
	 * 直接用 1 MiB 分片 + 事后等待是不行的：1 MiB 在 1 MB/s 的限速下要睡 1 秒，
	 * 而单次等待如果被截断（为了「取消要快」），实际速率就会远超设定值
	 * （截到 250ms → 4 倍速）。缩小读取粒度之后，每次只需睡 ~100ms，
	 * 既精确又能在取消时最多等 100ms 就退出。
	 */
	bufSize := ChunkSize
	if bps > 0 {
		bufSize = int(bps / 10)
		if bufSize < 4096 {
			bufSize = 4096
		}
		if bufSize > ChunkSize {
			bufSize = ChunkSize
		}
	}
	buf := make([]byte, bufSize)
	// 限速器只统计「真正上网的字节」，续传前缀不算进来，否则一上来就要睡很久。
	lim := newRateLimiter(bps)

	for {
		// 暂停点放在「读盘之前」：已经读进内存的那一片会照常发完，
		// 对端不会看到半个分片，恢复时也不用回头补。
		if err := gate.Wait(ctx); err != nil {
			return "", sent, err
		}
		n, readErr := f.Read(buf)
		if n > 0 {
			chunk := buf[:n]
			if _, err := hasher.Write(chunk); err != nil {
				return "", sent, fmt.Errorf("计算摘要失败：%w", err)
			}
			if lim != nil {
				lim.wait(int64(n))
			}
			if _, err := w.Write(chunk); err != nil {
				return "", sent, fmt.Errorf("写入流失败：%w", err)
			}
			sent += int64(n)
			if onChunk != nil {
				onChunk(sent, false)
			}
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			return "", sent, fmt.Errorf("读取文件失败：%w", readErr)
		}
	}

	return hex.EncodeToString(hasher.Sum(nil)), sent, nil
}

/**
 * rateLimiter 是「按累计字节数反推应耗时」的节流器。
 *
 * 不引 golang.org/x/time/rate：这里只需要一个单调的平均速率，不需要突发桶；
 * 多一个依赖换来的只是更漂亮的 API。
 *
 * 每次等待不再截断：调用方已把分片缩到「约 100ms 的数据量」，
 * 所以单次等待天然就是百毫秒级，取消最多等这么久。
 * （旧版把等待截到 250ms，代价是低速限速形同虚设：1 MB/s 变成 4 MB/s。）
 */
type rateLimiter struct {
	bps     int64
	start   time.Time
	written int64
}

func newRateLimiter(bps int64) *rateLimiter {
	if bps <= 0 {
		return nil
	}
	return &rateLimiter{bps: bps, start: time.Now()}
}

func (r *rateLimiter) wait(n int64) {
	if r == nil || r.bps <= 0 || n <= 0 {
		return
	}
	r.written += n
	want := time.Duration(float64(r.written) / float64(r.bps) * float64(time.Second))
	if ahead := want - time.Since(r.start); ahead > 0 {
		time.Sleep(ahead)
	}
}

// writeStreamToFile 接收一条流并落盘，同时算 sha256。
//
// 保留这个函数是为了兼容「从头接收」的简单场景（测试直接用）。
// 断点续传走 receiveIntoFile。
func writeStreamToFile(r io.Reader, path string, expected int64, onChunk func(int64)) (int64, string, error) {
	return receiveIntoFile(r, path, expected, 0, onChunk)
}

/**
 * receiveIntoFile 按偏移把流落到目标文件，并返回**整份文件**的 sha256。
 *
 * 断点续传的正确性全在这三个细节上：
 *
 * 1. **前缀必须先喂给 hasher**。摘要要对整份文件算，只对本次新增的部分算，
 *    结果一定与发送方不一致，用户会看到「内容不一致，建议重传」——
 *    而实际上文件是好的。所以这里把已落盘的前缀读一遍再继续累积。
 *    代价是续传时要多读一次磁盘，换来的是校验语义不变。
 *
 * 2. **追加而不是截断**。offset > 0 时**不加 O_TRUNC**，而是 Seek 到 offset 再写。
 *    如果这里用了 O_TRUNC（或 os.Create），续传就变成「把已传的部分删了重来」，
 *    比不做续传更糟：进度条会先回退到 0。
 *    注意这里没有用 O_APPEND：O_APPEND 会强制每次写都回到文件末尾，
 *    而我们需要先读前缀算摘要、再定位写，混用会写错位置。
 *
 * 3. **分段 Sync**。每 32 MiB fsync 一次，把「已落盘但还在页缓存」的窗口压小。
 *    不做 Sync 的话，进程被 kill 后文件长度可能是 0 或短于实际写入量，
 *    下次续传就会从一个偏小的偏移重新要数据（无害但白传）；做了 Sync，
 *    最坏情况是重传最近 32 MiB。
 */
func receiveIntoFile(
	r io.Reader,
	path string,
	expected int64,
	offset int64,
	onChunk func(int64),
) (int64, string, error) {
	// offset > 0 时保留已有内容（续传）；否则截断旧文件（上次失败留下的残缺文件）
	//
	// 续传必须用 O_RDWR 而不是 O_WRONLY：下面第 ① 步要把已落盘的前缀读出来喂给
	// hasher（摘要要对整份文件算），而 O_WRONLY 打开的句柄读不了——
	// 在 Windows 上直接报 `Access is denied`，在类 Unix 上是 EBADF。
	// 这是个只在「offset > 0」时才暴露的坑，所以从头传的用例永远是绿的。
	flags := os.O_CREATE | os.O_WRONLY
	if offset > 0 {
		flags = os.O_CREATE | os.O_RDWR
	} else {
		flags |= os.O_TRUNC
	}

	f, err := os.OpenFile(path, flags, 0o644)
	if err != nil {
		return 0, "", fmt.Errorf("创建文件失败：%w", err)
	}
	defer func() { _ = f.Close() }()

	hasher := sha256.New()

	if offset > 0 {
		// ① 先补齐前缀摘要：摘要必须覆盖整份文件
		if _, err := f.Seek(0, io.SeekStart); err != nil {
			return 0, "", fmt.Errorf("定位到文件开头失败：%w", err)
		}
		if _, err := io.CopyN(hasher, f, offset); err != nil {
			return 0, "", fmt.Errorf("读取已落盘部分失败：%w", err)
		}
		// ② 定位到断点，准备追加
		if _, err := f.Seek(offset, io.SeekStart); err != nil {
			return 0, "", fmt.Errorf("定位到断点失败：%w", err)
		}
	}

	var received int64 = offset
	var sinceSync int64
	buf := make([]byte, ChunkSize)

	const syncEvery = 32 * 1024 * 1024

	for {
		n, readErr := r.Read(buf)
		if n > 0 {
			chunk := buf[:n]
			if _, err := hasher.Write(chunk); err != nil {
				return received, "", fmt.Errorf("计算摘要失败：%w", err)
			}
			if _, err := f.Write(chunk); err != nil {
				return received, "", fmt.Errorf("写入文件失败：%w", err)
			}
			received += int64(n)
			sinceSync += int64(n)
			if onChunk != nil {
				onChunk(received)
			}
			if sinceSync >= syncEvery {
				if err := f.Sync(); err != nil {
					return received, "", fmt.Errorf("落盘失败：%w", err)
				}
				sinceSync = 0
			}
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			return received, "", fmt.Errorf("读取流失败：%w", readErr)
		}
	}

	if err := f.Sync(); err != nil {
		return received, "", fmt.Errorf("落盘失败：%w", err)
	}

	// 尺寸校验放在这里而不是调用方：调用方拿到 received 之后还要判断，
	// 但两者不一致时错误信息需要带上 expected，只有这里同时知道两个值。
	if expected > 0 && received != expected {
		return received, "", fmt.Errorf("大小不符：声明 %d，实收 %d", expected, received)
	}

	return received, hex.EncodeToString(hasher.Sum(nil)), nil
}

/* ─────────────── 控制帧读写 ─────────────── */

// writeControl 写一行 JSON。用换行分隔而不是长度前缀：
// 控制帧很小，换行分隔更省事，也方便用眼睛调试。
func writeControl(w io.Writer, msg control) error {
	raw, err := json.Marshal(msg)
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	_, err = w.Write(raw)
	return err
}

func readControl(r *lineReader) (control, error) {
	line, err := r.ReadLine()
	if err != nil {
		return control{}, err
	}
	var msg control
	if err := json.Unmarshal(line, &msg); err != nil {
		return control{}, fmt.Errorf("解析控制帧失败：%w", err)
	}
	return msg, nil
}

// lineReader 按字节读出一行，不依赖 bufio.Scanner（后者有 64KB 上限且行为不一致）。
type lineReader struct {
	r   io.Reader
	buf []byte
}

func newLineReader(r io.Reader) *lineReader {
	return &lineReader{r: r, buf: make([]byte, 0, 512)}
}

func (l *lineReader) ReadLine() ([]byte, error) {
	tmp := make([]byte, 1)
	for {
		n, err := l.r.Read(tmp)
		if n > 0 {
			if tmp[0] == '\n' {
				out := l.buf
				l.buf = make([]byte, 0, 512)
				return out, nil
			}
			l.buf = append(l.buf, tmp[0])
			// 控制帧不该超过 1MB，超了说明协议错乱，直接失败而不是吃内存
			if len(l.buf) > 1<<20 {
				return nil, errors.New("控制帧过大，协议可能已错乱")
			}
		}
		if err != nil {
			if errors.Is(err, io.EOF) && len(l.buf) > 0 {
				out := l.buf
				l.buf = nil
				return out, nil
			}
			return nil, err
		}
	}
}

// safeNames 生成安全的落地相对路径。
//
// 这是**必须**做的安全检查：对端可以在文件名里写 `../../.ssh/authorized_keys`，
// 直接落盘就变成了任意文件写入。
//
// 同时要**保留目录结构**：用户发一个目录，就应当收到一个目录，
// 而不是一堆平铺的散文件（后者在多目录同名文件时会彻底乱掉）。
//
// 做法是逐段清理：
//   - 绝对路径（/ 或 C:\）→ 去掉根，当作相对路径处理
//   - `..` 与 `.` 段 → 直接丢弃（不是替换成 _，而是删除，避免拼出怪异名字）
//   - Windows 非法字符 → 换成 _
//   - 规范化后为空的段 → 丢弃
//
// 最后按清理后的相对路径去重：`a/b.txt` 与 `a/b.txt` → `a/b (1).txt`。
func safeNames(files []FileEntry) []string {
	used := make(map[string]bool, len(files))
	out := make([]string, len(files))

	for i, f := range files {
		rel := sanitizeRelPath(f.Name)
		if rel == "" {
			rel = fmt.Sprintf("file-%d", i)
		}

		name := rel
		for n := 1; used[name]; n++ {
			dir := path.Dir(rel)
			base := path.Base(rel)
			ext := path.Ext(base)
			stem := base[:len(base)-len(ext)]
			renamed := fmt.Sprintf("%s (%d)%s", stem, n, ext)
			if dir != "." && dir != "" {
				name = dir + "/" + renamed
			} else {
				name = renamed
			}
		}
		used[name] = true
		out[i] = name
	}
	return out
}

// sanitizeRelPath 把对端给的名字清理成安全的**相对**路径。
// 返回空字符串表示整个路径都不可用（全是 .. 之类）。
func sanitizeRelPath(raw string) string {
	// 统一分隔符：Windows 的反斜杠也要当作路径分隔，否则能绕过检查
	normalized := strings.ReplaceAll(raw, "\\", "/")

	// 去掉盘符（C:/foo → /foo）与开头的斜杠，避免变成绝对路径
	if len(normalized) >= 2 && normalized[1] == ':' {
		normalized = normalized[2:]
	}
	normalized = strings.TrimLeft(normalized, "/")

	segments := strings.Split(normalized, "/")
	clean := make([]string, 0, len(segments))

	for _, seg := range segments {
		seg = strings.TrimSpace(seg)
		// . 与 .. 一律丢弃：这是路径穿越的唯一入口
		if seg == "" || seg == "." || seg == ".." {
			continue
		}
		seg = sanitizeFilename(seg)
		if seg == "" {
			continue
		}
		clean = append(clean, seg)
	}

	// 限制深度：正常用户不会传 20 层目录，过深多半是在试探
	if len(clean) > 16 {
		clean = clean[len(clean)-16:]
	}
	return strings.Join(clean, "/")
}

func sanitizeFilename(s string) string {
	bad := []string{"<", ">", ":", `"`, "|", "?", "*", "\x00"}
	for _, b := range bad {
		s = replaceAll(s, b, "_")
	}
	if len(s) > 200 {
		s = s[:200]
	}
	if s == "" {
		s = "file"
	}
	return s
}

func replaceAll(s, old, new string) string {
	if old == "" {
		return s
	}
	out := make([]byte, 0, len(s))
	for i := 0; i < len(s); {
		if i+len(old) <= len(s) && s[i:i+len(old)] == old {
			out = append(out, new...)
			i += len(old)
			continue
		}
		out = append(out, s[i])
		i++
	}
	return string(out)
}
