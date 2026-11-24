package webui

// 接收确认制与勿扰 / 定时勿扰 / 隐身在 ui 模式的落点。
//
// 这里把 GUI 侧 service_receive.go / quiet.go / dnd_snooze.go 的三层接收
// 语义对齐过来（协议零改动，全部是「接不接」的编排）：
//
//   - 确认制（RequireConfirm）：投递先推给页面等人决策，2 分钟超时自动
//     拒收；「记住的设备」（Trusted 指纹表）免询问直接收。GUI 的对应物
//     是 pendingIncoming + RespondIncoming；这里以 SSE transfer:incoming
//     事件 + POST /api/incoming/respond 复刻同一生命周期。单槽语义一致：
//     确认中来了第二笔，第二笔立即被拒（绝不排队）。
//   - 接收状态（online / dnd / invisible）：dnd = 投递一律自动拒收
//     （本机不弹窗、不留痕，对端收到「已拒收」）；invisible = 停止 mDNS
//     广播——设备列表里看不到你，监听照开，知道地址的设备仍可直连，
//     自己主动发别人不受影响。
//   - 定时勿扰（QuietHours）：HH:MM–HH:MM（可跨零点）时段内自动拒收，
//     语义与手动勿扰同一套，只在 online 时生效——稀释的永远是「在线」，
//     不稀释手动勿扰 / 隐身。
//
// 与 GUI 的一处刻意差异：SetReceiveMode 不做「无条件重启接收循环」——
// dnd 与 online 的监听 / 广播配置完全相同，重启只会把正在进行的传输
// 连坐杀掉；只有 invisible ↔ 非 invisible 才真正需要重建广播。
// GUI 那边的无条件重启是托盘菜单的产物，这里按需重启。

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/yankdrop/client/internal/transfer"
)

// 接收状态值（与 desktop.ReceiveMode* 同字面量）。
const (
	receiveModeOnline    = "online"
	receiveModeDND       = "dnd"
	receiveModeInvisible = "invisible"
)

// incomingTimeout 与 GUI 的同名常量同值：2 分钟不决策就自动拒收
// （发送方的默认等待是 3 分钟，接收方 2 分钟先到期，留出余量）。
const incomingTimeout = 2 * time.Minute

// quietCheckInterval 定时勿扰的轮询节拍（与 GUI 同值：一分钟一轮）。
// 「到期即拒」不靠这个节拍——每个投递在决策时都会现算 quietActive；
// 节拍只负责把「进 / 出时段」的状态变化推给页面。
const quietCheckInterval = time.Minute

// DndSnoozeDuration 勿扰小睡时长（与 GUI 托盘同款：1 小时，到点自动恢复）。
const DndSnoozeDuration = time.Hour

// trustedMax 是「记住的设备」表的容量上限：指纹表落在 ui-settings.json，
// 512 台设备远超任何一台 Win7 机器会见到的邻居数，防的是恶意灌表。
const trustedMax = 512

// incomingAsk 是一笔等待人工决策的投递（GUI 的 pendingIncoming 同构）。
type incomingAsk struct {
	id     string
	peerFP string
	ch     chan transfer.Decision
}

// IncomingEntryDTO 是投递清单里一个条目的页面视图。
type IncomingEntryDTO struct {
	Index int    `json:"index"`
	Name  string `json:"name"`
	Size  int64  `json:"size"`
}

// IncomingDTO 是 transfer:incoming 事件的载荷（与 GUI 的 IncomingDTO 同形）。
type IncomingDTO struct {
	ID          string             `json:"id"`
	PeerName    string             `json:"peerName"`
	PeerFP      string             `json:"peerFingerprint"`
	ShortCode   string             `json:"shortCode"`
	FileCount   int                `json:"fileCount"`
	TotalBytes  int64              `json:"totalBytes"`
	Files       []string           `json:"files"`
	HasText     bool               `json:"hasText"`
	Note        string             `json:"note,omitempty"`
	ExpiresIn   int                `json:"expiresIn"`
	PickCapable bool               `json:"pickCapable"`
	Entries     []IncomingEntryDTO `json:"entries"`
}

/* ── 决策入口 ── */

// confirmDecideFiles 是 ReceiveOptions.DecideFiles 的 ui 实现：
// 勿扰 / 定时勿扰的短路在 handleReceiveConn 里前置（压根不进这里）；
// 进到这里只有两种可能——免确认直接收，或弹层等人。
func (s *Service) confirmDecideFiles(ctx context.Context, offer transfer.Offer) transfer.Decision {
	cfg := s.Cfg()
	if !cfg.RequireConfirm || s.isTrusted(offer.PeerFingerprint) {
		return transfer.Decision{Accept: true}
	}
	return s.askIncoming(ctx, offer)
}

// askIncoming 把一笔投递挂进单槽、推给页面，阻塞到人工决策 / 超时 /
// 连接取消。锁纪律：只在读写 s.pending 时持锁，等 channel 期间绝不持锁
// （respond 端点要拿同一把锁查槽位）。
func (s *Service) askIncoming(ctx context.Context, offer transfer.Offer) transfer.Decision {
	fp := strings.ToLower(offer.PeerFingerprint)
	s.mu.Lock()
	if s.pending != nil {
		// 单槽已被占：立即拒掉这一笔（与 GUI 同语义——确认弹层一次
		// 只服务一笔，第二笔不该默默排队让发送方干等到超时）。
		name := offer.PeerName
		if name == "" {
			name = "有人"
		}
		s.mu.Unlock()
		s.hub.broadcast("toast", map[string]string{
			"text": fmt.Sprintf("已拒收来自「%s」的投递：另一个投递请求正在等你确认", name),
		})
		return transfer.Decision{Accept: false}
	}
	id := fmt.Sprintf("in%d", time.Now().UnixNano())
	ask := &incomingAsk{id: id, peerFP: fp, ch: make(chan transfer.Decision, 1)}
	s.pending = ask
	s.mu.Unlock()

	defer func() {
		s.mu.Lock()
		if s.pending == ask {
			s.pending = nil
		}
		s.mu.Unlock()
	}()

	timer := time.NewTimer(incomingTimeout)
	defer timer.Stop()
	s.hub.broadcast("transfer:incoming", incomingDTOOf(offer, id))
	logf("投递待确认 peer=%s files=%d bytes=%d id=%s", fp, offer.FileCount, offer.TotalBytes, id)

	select {
	case d := <-ask.ch:
		return d
	case <-timer.C:
		s.emitIncomingCanceled(id)
		s.hub.broadcast("toast", map[string]string{"text": "投递请求超时，已自动拒收"})
		return transfer.Decision{Accept: false}
	case <-ctx.Done():
		s.emitIncomingCanceled(id)
		return transfer.Decision{Accept: false}
	}
}

// incomingDTOOf 把协议层的 Offer 折成页面视图。Entries 全量下发
// （清单本身有协议层上限），页面自己做滚动与勾选。
func incomingDTOOf(offer transfer.Offer, id string) IncomingDTO {
	files := offer.Files
	if len(files) > 8 {
		files = files[:8]
	}
	entries := make([]IncomingEntryDTO, 0, len(offer.Entries))
	for _, e := range offer.Entries {
		entries = append(entries, IncomingEntryDTO{Index: e.Index, Name: e.Name, Size: e.Size})
	}
	return IncomingDTO{
		ID:          id,
		PeerName:    offer.PeerName,
		PeerFP:      strings.ToLower(offer.PeerFingerprint),
		ShortCode:   transfer.ShortFingerprint(offer.PeerFingerprint),
		FileCount:   offer.FileCount,
		TotalBytes:  offer.TotalBytes,
		Files:       files,
		HasText:     offer.HasText,
		Note:        offer.Note,
		ExpiresIn:   int(incomingTimeout.Seconds()),
		PickCapable: offer.PickCapable,
		Entries:     entries,
	}
}

func (s *Service) emitIncomingCanceled(id string) {
	s.hub.broadcast("transfer:incoming-canceled", map[string]string{"id": id})
}

// respondIncoming 是 RespondIncoming 的 ui 等价物：把决策递进等待中的
// askIncoming。remember && accept 时把对端记进 Trusted 表（下次免询问）。
func (s *Service) respondIncoming(id string, accept, remember bool, picked []int) error {
	s.mu.Lock()
	ask := s.pending
	s.mu.Unlock()
	if ask == nil || ask.id != id {
		return fmt.Errorf("投递已过期或已处理")
	}
	if remember && accept && ask.peerFP != "" {
		s.rememberTrusted(ask.peerFP)
		s.hub.broadcast("toast", map[string]string{"text": "已记住这台设备，下次不再询问"})
	}
	d := transfer.Decision{Accept: accept}
	if accept && len(picked) > 0 {
		d.Picked = picked
	}
	select {
	case ask.ch <- d:
		return nil
	default:
		return fmt.Errorf("投递已处理")
	}
}

// rememberTrusted 把指纹记进 Trusted 表（去重 + 有界），落盘。
func (s *Service) rememberTrusted(fp string) {
	fp = strings.ToLower(strings.TrimSpace(fp))
	if fp == "" {
		return
	}
	s.mu.Lock()
	for _, x := range s.cfg.Trusted {
		if x == fp {
			s.mu.Unlock()
			return
		}
	}
	if len(s.cfg.Trusted) >= trustedMax {
		// 挤掉最旧的一条（表头），而不是拒绝记忆——记住设备是用户显式
		// 动作，静默失败比挤掉一条旧记录更糟。
		s.cfg.Trusted = append(s.cfg.Trusted[1:], fp)
	} else {
		s.cfg.Trusted = append(s.cfg.Trusted, fp)
	}
	cfg := s.cfg
	s.mu.Unlock()
	if err := SaveConfig(cfg); err != nil {
		logf("信任表落盘失败：%v", err)
	}
}

// forgetTrusted 把指纹移出 Trusted 表。
func (s *Service) forgetTrusted(fp string) {
	fp = strings.ToLower(strings.TrimSpace(fp))
	s.mu.Lock()
	out := make([]string, 0, len(s.cfg.Trusted))
	for _, x := range s.cfg.Trusted {
		if x != fp {
			out = append(out, x)
		}
	}
	s.cfg.Trusted = out
	cfg := s.cfg
	s.mu.Unlock()
	if err := SaveConfig(cfg); err != nil {
		logf("信任表落盘失败：%v", err)
	}
}

func (s *Service) isTrusted(fp string) bool {
	fp = strings.ToLower(strings.TrimSpace(fp))
	if fp == "" {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, x := range s.cfg.Trusted {
		if x == fp {
			return true
		}
	}
	return false
}

/* ── 接收状态（三态）与勿扰小睡 ── */

// normalizeReceiveMode 把任意输入收敛成三种合法状态（空串 = online，
// 与 GUI 的 normalizeReceiveMode 同口径）。
func normalizeReceiveMode(v string) string {
	switch strings.ToLower(strings.TrimSpace(v)) {
	case receiveModeDND:
		return receiveModeDND
	case receiveModeInvisible:
		return receiveModeInvisible
	default:
		return receiveModeOnline
	}
}

// SetReceiveMode 切换接收状态。invisible ↔ 非 invisible 会真正重启
// 接收循环（广播必须重建）；dnd / online 只改决策逻辑，不动监听。
func (s *Service) SetReceiveMode(mode string) error {
	mode = normalizeReceiveMode(mode)
	s.mu.Lock()
	old := normalizeReceiveMode(s.cfg.ReceiveMode)
	if old == mode {
		s.mu.Unlock()
		return nil
	}
	s.cfg.ReceiveMode = mode
	if mode != receiveModeDND {
		s.cancelDndSnoozeLocked()
	}
	s.mu.Unlock()
	_ = SaveConfig(s.Cfg())

	// 广播形态变了（隐身 / 恢复广播）才重启监听；Stop 等真正关闭，
	// 紧接着的 Start 不会撞端口。
	if (old == receiveModeInvisible) != (mode == receiveModeInvisible) && s.Receiving() {
		s.StopReceive()
		if err := s.StartReceive(); err != nil {
			logf("接收端按新状态重启失败：%v", err)
		}
	}
	s.emitState()
	return nil
}

// ArmDndSnooze 勿扰小睡 1 小时：切到 dnd 并挂定时器，到点恢复原状态。
// 重复点击 = 延长（与 GUI 托盘同语义）；手动切出勿扰则作废小睡。
func (s *Service) ArmDndSnooze() {
	s.mu.Lock()
	if s.dndRestoreFrom == "" {
		s.dndRestoreFrom = normalizeReceiveMode(s.cfg.ReceiveMode)
	}
	s.dndRestoreAt = time.Now().Add(DndSnoozeDuration)
	gen := s.dndGen + 1
	s.dndGen = gen
	if s.dndTimer != nil {
		s.dndTimer.Stop()
	}
	s.dndTimer = time.AfterFunc(DndSnoozeDuration, func() { s.dndSnoozeFire(gen) })
	s.cfg.ReceiveMode = receiveModeDND
	s.mu.Unlock()
	_ = SaveConfig(s.Cfg())
	s.emitState()
}

// dndSnoozeFire 到点恢复：gen 不匹配（中途又点过一次小睡）或已被手动
// 切出勿扰时不动——恢复的依据是「最后一次小睡」，不是最先一次。
func (s *Service) dndSnoozeFire(gen uint64) {
	s.mu.Lock()
	if gen != s.dndGen || normalizeReceiveMode(s.cfg.ReceiveMode) != receiveModeDND {
		s.mu.Unlock()
		return
	}
	restore := s.dndRestoreFrom
	if restore == "" {
		restore = receiveModeOnline
	}
	s.cfg.ReceiveMode = restore
	s.cancelDndSnoozeLocked()
	s.mu.Unlock()
	_ = SaveConfig(s.Cfg())
	s.emitState()
	s.hub.broadcast("toast", map[string]string{"text": "勿扰结束：已恢复在线"})
}

// cancelDndSnoozeLocked 作废小睡（调用方持锁）。恢复来源一并清空：
// 下次小睡从当时的实际状态重新记。
func (s *Service) cancelDndSnoozeLocked() {
	if s.dndTimer != nil {
		s.dndTimer.Stop()
	}
	s.dndTimer = nil
	s.dndGen = 0
	s.dndRestoreFrom = ""
	s.dndRestoreAt = time.Time{}
}

// dndSnoozeState 报告小睡是否在生效（页面按钮的展示态）。
func (s *Service) dndSnoozeState() (bool, time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.dndSnoozeStateLocked()
}

// dndSnoozeStateLocked 是 dndSnoozeState 的持锁版本：stateLocked
//（调用方已持锁）要用它——sync.Mutex 不可重入，嵌套拿锁直接死锁
//（§16.2 的 peerByFingerprintLocked 是同一个坑）。
func (s *Service) dndSnoozeStateLocked() (bool, time.Time) {
	if s.dndTimer == nil || s.dndRestoreAt.IsZero() {
		return false, time.Time{}
	}
	return true, s.dndRestoreAt
}

/* ── 定时勿扰 ── */

// quietActive 报告现在是否处于定时勿扰时段。End < Start 视为跨零点
// （如 22:30–07:00）；Start == End 视为全天；任何解析失败都视为不在
// 时段内（严格 HH:MM，不猜 12 小时制——与 GUI 的 parseClock 同口径）。
func quietActive(cfg QuietHoursCfg, now time.Time) bool {
	if !cfg.Enabled || cfg.Start == "" || cfg.End == "" {
		return false
	}
	sm, ok1 := parseClock(cfg.Start)
	em, ok2 := parseClock(cfg.End)
	if !ok1 || !ok2 {
		return false
	}
	cur := now.Hour()*60 + now.Minute()
	if sm == em {
		return true
	}
	if sm < em {
		return cur >= sm && cur < em
	}
	return cur >= sm || cur < em
}

func parseClock(s string) (int, bool) {
	parts := strings.Split(strings.TrimSpace(s), ":")
	if len(parts) != 2 {
		return 0, false
	}
	h, err1 := strconv.Atoi(strings.TrimSpace(parts[0]))
	m, err2 := strconv.Atoi(strings.TrimSpace(parts[1]))
	if err1 != nil || err2 != nil || h < 0 || h > 23 || m < 0 || m > 59 {
		return 0, false
	}
	return h*60 + m, true
}

// startQuietHoursLoop 每分钟对一次表：进 / 出时段（且当前是 online）时
// 推一次 state + toast。真正的「时段内自动拒收」不靠它——每笔投递
// 决策时都会现算；这里只负责让页面上的状态徽标跟着翻转。
func (s *Service) startQuietHoursLoop(ctx context.Context) {
	last := quietActive(s.Cfg().QuietHours, time.Now())
	tk := time.NewTicker(quietCheckInterval)
	defer tk.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case now := <-tk.C:
			active := quietActive(s.Cfg().QuietHours, now)
			if active == last {
				continue
			}
			last = active
			if normalizeReceiveMode(s.Cfg().ReceiveMode) == receiveModeOnline {
				s.emitState()
				text := "定时勿扰已结束：恢复正常接收"
				if active {
					text = "已进入定时勿扰：投递会被自动拒收"
				}
				s.hub.broadcast("toast", map[string]string{"text": text})
			}
		}
	}
}

/* ── HTTP 端点 ── */

// handleIncomingRespond 页面对一笔待确认投递的答复
//（accept / decline / remember / picked 子集）。
func (s *Service) handleIncomingRespond(w http.ResponseWriter, r *http.Request) {
	var in struct {
		ID       string `json:"id"`
		Accept   bool   `json:"accept"`
		Remember bool   `json:"remember"`
		Picked   []int  `json:"picked"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 64<<10)).Decode(&in); err != nil {
		failCode(w, http.StatusBadRequest, errcodeBadReq, "请求格式无效")
		return
	}
	if err := s.respondIncoming(strings.TrimSpace(in.ID), in.Accept, in.Remember, in.Picked); err != nil {
		failCode(w, http.StatusNotFound, errcodeNotFound, err.Error())
		return
	}
	okJSON(w, nil)
}

// handleReceiveMode 切换接收状态（online / dnd / invisible）。
func (s *Service) handleReceiveMode(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Mode string `json:"mode"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4<<10)).Decode(&in); err != nil {
		failCode(w, http.StatusBadRequest, errcodeBadReq, "请求格式无效")
		return
	}
	mode := strings.ToLower(strings.TrimSpace(in.Mode))
	if mode != receiveModeOnline && mode != receiveModeDND && mode != receiveModeInvisible {
		failCode(w, http.StatusBadRequest, errcodeModeInvalid, "接收状态只支持 online / dnd / invisible")
		return
	}
	if err := s.SetReceiveMode(mode); err != nil {
		failCode(w, http.StatusInternalServerError, errcodeNotReady, err.Error())
		return
	}
	okJSON(w, nil)
}

// handleReceiveSnooze 勿扰小睡 1 小时（到点自动恢复，重复点击 = 延长）。
func (s *Service) handleReceiveSnooze(w http.ResponseWriter, r *http.Request) {
	if normalizeReceiveMode(s.Cfg().ReceiveMode) == receiveModeInvisible {
		// 隐身比勿扰更严格（连广播都没了），小睡只会把状态变宽松，
		// 拒绝它——想让别人找到你，先显式退出隐身。
		failCode(w, http.StatusConflict, errcodeModeInvalid, "隐身状态下不支持勿扰小睡")
		return
	}
	s.ArmDndSnooze()
	okJSON(w, nil)
}
