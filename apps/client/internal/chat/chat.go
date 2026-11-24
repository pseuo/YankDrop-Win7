// Package chat 实现桌面客户端之间的局域网一对一聊天。
//
// 一期口径（已拍板）：只做局域网、只做 1 对 1、消息类型为文本 / 图片 / 文件；
// 截图经由桌面层剪贴板落盘后按图片发送，本包不感知来源。
//
// 传输复用文件直传的同一套信任模型：QUIC + 自签证书 + 指纹校验，
// 身份就是对端证书指纹（transfer.CertificateFingerprint 的口径），
// 「好友」在本机只是一条 {指纹, 备注} 记录，永不上报服务器。
//
// 协议形态刻意选「一发一连」而不是「长会话」：
//   - 每条消息独立拨号、独立流、独立 ack，连接坏了只影响这一条；
//     不需要心跳、重连、会话恢复这些状态机（那是二期群聊的事）。
//   - 局域网 RTT 亚毫秒级，QUIC 1-RTT 握手的手感与长连接没有可感知差别。
//   - 顺序以**接收方的到达时刻**为准：发送方本地时间不可信（两台机器
//     时钟可能差几分钟），接收方按到达顺序落盘，时间线天然单调。
package chat

import "time"

// ALPN 是聊天协议的应用层协议标识。
// 与文件直传（yankdrop/1）不同值：ALPN 层就把两个协议分开，
// 拨错端口时握手直接失败，而不是把聊天帧喂给文件解析器。
const ALPN = "yankdrop-chat/1"

const (
	// MaxTextBytes 是单条文本消息的字节上限。聊天不是便签，16 KiB 足够。
	MaxTextBytes = 16 << 10
	// MaxAttachmentBytes 是单条图片 / 文件附件的字节上限。
	// 截图与手机照片都在几 MB 量级；20 MB 覆盖 99% 的日常场景，
	// 更大的文件走「大文件卡片」：聊天里只发引用，文件本体按需拉取
	//（fget / fdata 协议，见 Send 与 PullFile），上限见 MaxBigFileBytes。
	MaxAttachmentBytes = 20 << 20
	// MaxBigFileBytes 是单张大文件卡片指向的文件体积上限。
	// 卡片消息本身只有几百字节的元数据，不随消息传文件本体；
	// 对方点「下载」时按需从发送方拉取。上限 2 GB 只是防呆闸
	//（防止声明几百 GB 把对端磁盘写爆），局域网直传的合理边界。
	MaxBigFileBytes = int64(2) << 30
	// ackTimeout 是发送方等待对方确认的上限。
	// 局域网里正常是毫秒级；10 秒足够穿过一次系统休眠唤醒。
	ackTimeout = 10 * time.Second
	// dialTimeout 是 QUIC 握手的上限。对方不在线时尽早失败，
	// 让消息标成「未送达」而不是让用户盯着转圈。
	dialTimeout = 5 * time.Second
	// MaxRoomMembers 是单个群聊的人数上限。局域网当面建群，
	// 拉人靠手动点选；32 人覆盖一间大办公室 + 一层楼的场景。
	// 星型拓扑下主机要给每个人扇出，人数再往上主机带宽先扛不住。
	MaxRoomMembers = 32
	// MaxReplayMessages / MaxReplayBytes 是一次 gpull 补拉的上限：
	// 成员断线几天后回来，主机不能无脑把整个历史灌过去。
	MaxReplayMessages = 300
	MaxReplayBytes    = 128 << 20
)

// Kind 是消息载荷类型。
type Kind string

const (
	KindText  Kind = "text"
	KindImage Kind = "image"
	KindFile  Kind = "file"
	// KindBigFile 是「大文件卡片」：消息只带元数据（文件名 / 大小 / 备注），
	// 不随帧传文件本体。接收方点「下载」时用 fget 帧按需从发送方拉取。
	// 需要 4.0 及以上两端支持；老版本收到会拒收该消息（ack 报不支持类型）。
	KindBigFile Kind = "bigfile"
	// KindVoice 是语音消息：与 image / file 同通道传字节（≤ MaxAttachmentBytes），
	// 前端录制成 webm/opus 后按附件发送，气泡上直接内嵌播放。
	// 与 bigfile 同款降级：老版本对端拒收（ack 报不支持类型）。
	KindVoice Kind = "voice"
)

// Frame 是流上的一行 JSON 帧。附件字节紧跟在帧后面（Size 个字节）。
//
// 二期群聊在同一协议上加帧型（拓扑是星型：成员 → 主机 → 其他成员，
// 主机统一编序，见 Room.Seq）：
//   - invite：主机 → 成员，入群邀请兼名册同步（成员每次名单变化都重发一份）
//   - gmsg：成员 → 主机（Seq=0，原始消息）/ 主机 → 成员（Seq>0，扇出副本）
//   - gpull：成员 → 主机，按序号补拉（断线补投），主机回多帧 + 最终 ack
//   - gleave：成员 → 主机，退出群聊
//   - gbye：主机 → 成员，解散群 / 把成员移出群
//
// 三期增量：
//   - react：表情回应。1 对 1 直发；群内成员 → 主机，主机验身份后
//     转发给其他成员。回应不参与编序（幂等去重即可，不需要全局顺序）。
//   - ReplyTo / ReplyPreview / ReplyActor：引用回复的元数据，随
//     msg / gmsg 帧透传，接收方原样落库展示。
//
// 大文件卡片（四期增量）：
//   - msg / gmsg 帧 Kind=bigfile：只带元数据，RefSize 是文件真实大小，
//     帧后**不跟任何字节**（Size 恒为 0，维持「Size = 紧随字节数」的铁律）。
//   - fget：接收方 → 发送方，按消息 ID 请求拉取卡片指向的文件。
//   - fdata：发送方 → 接收方的应答帧，帧后紧跟 RefSize（=文件大小）个字节；
//     文件读不出来时直接回 ack err，不发 fdata。
//
// 五期增量（轻量控制帧，仿 react 先例：一发一连、fire-and-forget、
// 老对端回 ack err「未知帧型」即静默降级）：
//   - recall：撤回消息。1 对 1 直发；群内成员 → 主机，主机验「撤回的是
//     自己发的」后转发给其他成员。ID 是被撤回的消息 ID。
//   - edit：编辑自己已发出的文本消息。载荷在 Text，ID 是目标消息 ID。
//   - typing：正在输入。1 对 1 直发；群内成员 → 主机，主机验成员身份后
//     转交其他成员（帧带 Room + Actor，接收端展示「谁在输入」）。
//     前端节流（每 3s 至多一帧），展示 4s 后自动消失，协议层完全无状态。
//   - read：已读回执。IDs 是本机已读的消息 ID 批次。1 对 1 直发对端；
//     群内成员 → 主机转交其他成员、主机 → 扇出（帧带 Room + ActorFP
//     标明读者），各端记进 room-reads.json（per-actor），作者端展示
//     「已读 x/y」。去重靠各端自己的回执表。
//
// 六期增量（群管理，主机权威）：
//   - gkick：主机 → 被踢成员，逐出（目标侧删房、保历史）；主机侧同时
//     改名册并对剩余成员重发 invite 同步。
//   - gowner：主机 → 全体成员，转让群主。Target 是新主机指纹，
//     Seq 携带转让时刻已分配的最大序号，新主机从该值继续分配。
//   - invite 帧 Notice 字段：群公告随名册同步自然扩散（创建 / 加人 /
//     离开 / 被踢后都会重发 invite），离线成员靠 Pending 补发。
type Frame struct {
	// Type: "hello" | "msg" | "invite" | "gmsg" | "gpull" | "gleave" | "gbye" | "react" | "fget"
	//        | "recall" | "edit" | "typing" | "read" | "gkick" | "gowner" | "ack"
	// （fdata 只出现在服务端应答方向，不进白名单）
	Type string `json:"t"`
	// ID 是消息的幂等标识（发送方生成的随机 hex）。
	ID string `json:"id,omitempty"`
	// Kind: text / image / file。仅 msg / gmsg 帧携带。
	Kind Kind   `json:"kind,omitempty"`
	Name string `json:"name,omitempty"`
	Mime string `json:"mime,omitempty"`
	// Size 是紧随其后的附件字节数；文本为 0。
	Size int64  `json:"size,omitempty"`
	Text string `json:"text,omitempty"`
	// From 是发送方在 hello 帧里自报的显示名，仅供对方「首次收到消息」
	// 时给联系人起默认名。身份认指纹，名字只是展示。
	From string `json:"from,omitempty"`
	// OK / Err 是 ack 帧的结论。Seq 是群消息 ack 帧里主机分配的序号。
	OK  bool   `json:"ok,omitempty"`
	Err string `json:"err,omitempty"`

	// Room 是群聊房间 ID（invite / gmsg / gpull / gleave / gbye 必带）。
	Room string `json:"room,omitempty"`
	// RName 是 invite 帧里的房间名。
	RName string `json:"rname,omitempty"`
	// Seq 是房间内序号：主机分配，单调递增；成员原始 gmsg 帧恒为 0。
	Seq int64 `json:"seq,omitempty"`
	// Actor / ActorFP 是群消息的实际发送人（主机转发时从 hello / 连接指纹回填；
	// 群里每个人都能看到「谁说的」，而不是只看到「主机转发」）。
	Actor   string `json:"actor,omitempty"`
	ActorFP string `json:"actorfp,omitempty"`
	// After 是 gpull 帧里的补拉起点：重放 Seq > After 的消息。
	After int64 `json:"after,omitempty"`
	// Members 是 invite 帧里的完整名册（含主机自己）。
	Members []RoomMember `json:"members,omitempty"`

	// ReplyTo / ReplyPreview / ReplyActor 是引用回复的元数据：
	// 被引用消息的 ID、内容预览（文本截 120 字，附件用文件名）、原作者名。
	// 预览在发送方生成——接收方未必有被引用消息的原文（补拉场景），不能靠 ID 反查。
	ReplyTo      string `json:"replyTo,omitempty"`
	ReplyPreview string `json:"replyPreview,omitempty"`
	ReplyActor   string `json:"replyActor,omitempty"`
	// React / ReactOn 是表情回应帧的载荷：emoji 与「加上 / 撤掉」。
	// ID 复用为被回应的消息 ID。
	React   string `json:"react,omitempty"`
	ReactOn bool   `json:"reactOn,omitempty"`
	// RefSize 是大文件卡片（Kind=bigfile）指向的文件真实大小。
	// 卡片帧后面不跟字节，所以不能复用 Size（那是「紧随字节数」的语义）；
	// fdata 应答帧复用 Size 携带同样的大小（那边真的跟字节）。
	RefSize int64 `json:"refSize,omitempty"`
	// IDs 是已读回执帧（read）里的消息 ID 批次；control 帧单发效率太低，
	// 聚成一批一次连接发完。
	IDs []string `json:"ids,omitempty"`
	// Target 是群管理帧（gkick / gowner）的操作目标成员指纹。
	Target string `json:"target,omitempty"`
	// Notice 是 invite 帧携带的群公告（主机编辑后随名册同步下发）。
	Notice string `json:"notice,omitempty"`
	// Mentions 是 gmsg / msg 帧里被 @ 的成员指纹列表（发送端从正文
	// @名字解析而来；接收端据此判断「有人 @ 我」）。老版本对端解码时
	// 忽略未知字段，不影响互操作。
	Mentions []string `json:"mentions,omitempty"`
}

// RoomMember 是群聊名册里的一位成员。
type RoomMember struct {
	FP   string `json:"fp"`
	Name string `json:"name,omitempty"`
}

// Outgoing 是一次待发送的消息（desktop 层组装，chat 包负责上线）。
type Outgoing struct {
	ID   string
	Kind Kind
	Name string // 附件显示名（Kind != text 时必填）
	Mime string
	Text string // Kind == text 时的正文
	// Room 非空表示这是发往群聊的消息（接收方=主机，主机编序后扇出）。
	Room string
	// 引用回复的元数据（原样随帧透传）。
	ReplyTo      string
	ReplyPreview string
	ReplyActor   string
	// Mentions 是被 @ 的成员指纹列表（群消息用，原样随帧透传）。
	Mentions []string
	// Progress 是附件发送的进度回调（可选）：每写 64 KiB 调一次，
	// sent 从 0 到 total。nil 表示不需要进度（转发 / 控制帧）。
	Progress func(sent, total int64)
	// PayloadPath 是附件在本机的路径。chat 包只读这一处，
	// 不接收字节切片：20 MB 的图片经 Wails 桥传 base64 是灾难，
	// 而路径让接收方与发送方两侧都只碰磁盘一次。
	PayloadPath string
}

// Message 是一条已落库的聊天消息（读接口与事件的统一形状）。
type Message struct {
	ID string `json:"id"`
	// Dir: "in"（收到）/ "out"（发出）。
	Dir  string `json:"dir"`
	Kind Kind   `json:"kind"`
	Name string `json:"name,omitempty"`
	Mime string `json:"mime,omitempty"`
	Size int64  `json:"size,omitempty"`
	Text string `json:"text,omitempty"`
	// Path 是附件在本机的落盘路径（接收方收到的 / 发送方的原件）。
	Path string `json:"path,omitempty"`
	// PeerFP / PeerName 标识 1 对 1 会话对端；群消息时为空，
	// 会话用 Room 定位，发送人用 Actor / ActorFP 展示。
	PeerFP   string `json:"peerFp"`
	PeerName string `json:"peerName,omitempty"`
	// Room 是群消息所属房间 ID（1 对 1 消息为空）。
	Room string `json:"room,omitempty"`
	// Actor / ActorFP 是群消息实际发送人的显示名与指纹。
	Actor   string `json:"actor,omitempty"`
	ActorFP string `json:"actorFp,omitempty"`
	// Seq 是主机分配的房间内序号（群消息才有）。
	Seq int64 `json:"seq,omitempty"`
	// 引用回复元数据（原样落库展示）。
	ReplyTo      string `json:"replyTo,omitempty"`
	ReplyPreview string `json:"replyPreview,omitempty"`
	ReplyActor   string `json:"replyActor,omitempty"`
	// Reactions 是这条消息收到的表情回应（渲染时叠加在气泡下缘）。
	// 独立于会话 JSONL 存（reactions.json），落库时由读取层合入。
	Reactions []Reaction `json:"reactions,omitempty"`
	// Mentions 是被 @ 的成员指纹列表（随帧透传落库；接收端判断「有人 @ 我」）。
	Mentions []string `json:"mentions,omitempty"`
	// ReadAt 是对端确认已读的时刻（Unix 毫秒，仅 out 消息有值）。
	// 独立于会话 JSONL 存（reads.json），落库时由读取层合入，同 Reactions。
	ReadAt int64 `json:"readAt,omitempty"`
	// Readers 是群消息的已读明细（读者指纹 → 时刻，不含消息作者自己）。
	// 存在 room-reads.json（per-actor 维度），由读取层合入；1 对 1 恒为空
	//（那条走 ReadAt）。前端用它展示「已读 x/y」。
	Readers map[string]int64 `json:"readers,omitempty"`
	// TS 是消息时刻（Unix 毫秒）。收到的消息以**本机收到**的时刻为准。
	TS int64 `json:"ts"`
	// State: "ok" / "failed"。仅 out 消息有 failed 的可能。
	State string `json:"state,omitempty"`
	Err   string `json:"err,omitempty"`
}

// Reaction 是一条表情回应。
type Reaction struct {
	// Emoji 是回应的字符（👍 / 😂 / ❤️ …）。
	Emoji string `json:"emoji"`
	// ActorFP / Actor 是回应人。去重按 (消息, ActorFP, Emoji)。
	ActorFP string `json:"actorFp"`
	Actor   string `json:"actor,omitempty"`
	// TS 是回应时刻（Unix 毫秒，展示用）。
	TS int64 `json:"ts,omitempty"`
}

// Room 是一个群聊房间。发起方是主机（HostFP = 自己），
// 一切消息经主机中转与编序 —— 星型拓扑，没有 mesh 要维护。
type Room struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	HostFP string `json:"hostFp"`
	// Members 是完整名册，含主机自己；顺序即入群顺序。
	Members   []RoomMember `json:"members"`
	CreatedAt int64        `json:"createdAt"`
	LastMsgAt int64        `json:"lastMsgAt,omitempty"`
	// Seq 在主机侧是「已分配的最大序号」；在成员侧复用为
	// 「最近一次收到的序号」（LastSeq 语义），两者都不回退。
	Seq int64 `json:"seq"`
	// Pending 是「已入名册但建群 / 加人时离线」的成员（仅主机侧维护）：
	// 主机在它们上线后补发 invite（名册同步），成功即移出。
	Pending []RoomMember `json:"pending,omitempty"`
	// Notice 是群公告（主机编辑；随 invite 名册同步下发到各成员）。
	Notice   string `json:"notice,omitempty"`
	NoticeAt int64  `json:"noticeAt,omitempty"`
	// Pinned 是本机是否置顶了这个会话（列表排序用，纯本地偏好）。
	Pinned   bool  `json:"pinned,omitempty"`
	PinnedAt int64 `json:"pinnedAt,omitempty"`
}

// IsHost 报告本机（selfFP）是不是这个房间的主机。
func (r Room) IsHost(selfFP string) bool {
	return fpKey(r.HostFP) != "" && fpKey(r.HostFP) == fpKey(selfFP)
}

// AckTimeoutForControl 暴露控制帧（invite/gleave/gbye）的 ack 等待上限，
// desktop 层给 SendControl 的 ctx 超时用。
func AckTimeoutForControl() time.Duration { return ackTimeout }

// HasMember 报告 fp 是否在名册里。
func (r Room) HasMember(fp string) bool {
	key := fpKey(fp)
	for _, m := range r.Members {
		if fpKey(m.FP) == key {
			return true
		}
	}
	return false
}

// MemberCount 返回名册人数。
func (r Room) MemberCount() int { return len(r.Members) }

// Contact 是一位好友（本机通讯录的一条记录）。
type Contact struct {
	FP   string `json:"fp"`
	Name string `json:"name"`
	// ChatAddr 是用户手动配置的聊天 QUIC 地址（host:port）。
	// 为空时仍可完全依赖 mDNS 发现，兼容旧版联系人文件。
	ChatAddr string `json:"chatAddr,omitempty"`
	// AddedAt 是加好友的时刻（Unix 毫秒）。
	AddedAt int64 `json:"addedAt"`
	// LastMsgAt 是最近一条消息的时刻，联系人列表按它排序。
	LastMsgAt int64 `json:"lastMsgAt,omitempty"`
	// Renamed 表示用户手动改过备注名：设备改名自动同步时不覆盖。
	Renamed bool `json:"renamed,omitempty"`
	// Pinned 是本机是否置顶了这位好友。
	Pinned   bool  `json:"pinned,omitempty"`
	PinnedAt int64 `json:"pinnedAt,omitempty"`
}

// Validate 校验一条待发送消息的形状。错误信息面向用户（经 ack 或本地失败态展示）。
func (o Outgoing) Validate() error {
	switch o.Kind {
	case KindText:
		if o.Text == "" {
			return errTextEmpty
		}
		if len(o.Text) > MaxTextBytes {
			return errTextTooLong
		}
	case KindImage, KindFile, KindVoice:
		if o.PayloadPath == "" {
			return errNoPayload
		}
		if o.Name == "" {
			return errNoPayload
		}
	case KindBigFile:
		// 卡片不随帧传字节，但发送方必须持有原件：接收方拉取时
		// 服务端要从这个路径读文件流。文件丢了会在 fget 时报错。
		if o.PayloadPath == "" || o.Name == "" {
			return errNoPayload
		}
	default:
		return errBadKind
	}
	return nil
}
