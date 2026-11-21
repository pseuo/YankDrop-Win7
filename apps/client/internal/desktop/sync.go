package desktop

// 增量同步：把一个本地目录持续对齐到固定的局域网对端，只传新增/变更的
// 文件（rsync 思路）。它是已有三个零件的拼装——常用收件人（地址簿 +
// 指纹）、定时发送（调度骨架）、目录监控（扫描与防抖）——而不是一条
// 新的传输通道：发送仍然走 sendToContext，进度/任务行/历史/事件一概复用。
//
// 语义三条，全部写死在实现里：
//  1. **只新增/更新，永不删除对方文件**。协议没有删除帧，也不该有——
//     「源目录删错了，对面也跟着没了」是同步类功能最常见的数据事故，
//     这里从根上杜绝。
//  2. **变更检测 = rel路径 + size + mtime**，三者一致即视为没变（rsync
//     快查口径），不做每轮全量哈希；sha256 只在真的发送之后由批量结果
//     槽带回（res.SendDigests 本来就算），落进清单供排查与未来核对。
//  3. **更新走覆盖例外**：批次留言带 syncNote 标记，接收端仅对白名单
//     设备放行覆盖（见 service_receive.go 的 ConflictPolicyFor）——没有
//     标记或不在名单里，行为与普通传输完全一致。
//
// 边界（不越线）：只对齐局域网在线设备；没有云端、没有服务器参与；
// 对端删了文件这边不会重发（清单是「我发过什么」的事实记录，不是
// 「对面该有什么」的期望）。

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/yankdrop/client/internal/config"
	"github.com/yankdrop/client/internal/crash"
)

// syncNote 是同步批次的清单留言标记。接收端据此 + 白名单决定是否放行
// 覆盖。串里不带可读词：手填一句「自动同步」的普通发送不该意外撞上
// 覆盖语义。
const syncNote = "__yankdrop-sync__"

const syncFileName = "sync.json"

// syncMaxFiles 是单条规则能覆盖的文件数上限，与 maxAutoDropFiles 同一口径：
// 超过它说明用户选错了目录（比如整个用户主目录），宁可拒绝也不悄悄扫半截。
const syncMaxFiles = 10000

const (
	syncDefaultIntervalMin = 5
	syncMinIntervalMin     = 1
	syncMaxIntervalMin     = 1440
	// syncTickInterval 是调度循环的节拍。interval 的最小单位是分钟，
	// 15 秒的节拍只为让「设备上线就同步」「手动立即同步」不必等满一分钟。
	syncTickInterval = 15 * time.Second
)

// SyncRuleDTO 是一条「这个目录 → 那台设备」的同步规则。
type SyncRuleDTO struct {
	ID          string `json:"id"`
	Folder      string `json:"folder"`
	Addr        string `json:"addr"`
	Fingerprint string `json:"fingerprint"`
	// PeerName 是创建规则时的对端自称名，仅供展示（设备可能改名）。
	PeerName    string `json:"peerName,omitempty"`
	IntervalMin int    `json:"intervalMin"`
	Enabled     bool   `json:"enabled"`
	CreatedAt   int64  `json:"createdAt"`
	LastRunAt   int64  `json:"lastRunAt,omitempty"`
	LastOK      bool   `json:"lastOK,omitempty"`
	// LastMessage 是最近一次运行的结论（人话），前端原样展示。
	LastMessage string `json:"lastMessage,omitempty"`
}

// syncEntry 是清单里「这个相对路径我发过哪一版」。
type syncEntry struct {
	Size   int64  `json:"size"`
	MTime  int64  `json:"mtime"`
	Digest string `json:"digest,omitempty"`
}

// syncManifest 是一条规则的清单：rel路径（正斜杠）→ 条目。
type syncManifest map[string]syncEntry

// syncStore 是 sync.json 的落盘结构：规则与各规则的清单放一起，
// 读改写由 syncFileMu 串行化（与 scheduled.go 同一模式）。
type syncStore struct {
	Rules     []SyncRuleDTO           `json:"rules"`
	Manifests map[string]syncManifest `json:"manifests,omitempty"`
}

var syncFileMu sync.Mutex

func syncPath() (string, error) {
	base, err := config.Dir()
	if err != nil {
		return "", err
	}
	return filepath.Join(base, syncFileName), nil
}

func loadSyncStore() syncStore {
	st := syncStore{Manifests: map[string]syncManifest{}}
	p, err := syncPath()
	if err != nil {
		return st
	}
	b, err := os.ReadFile(p)
	if err != nil {
		return st
	}
	if err := json.Unmarshal(b, &st); err != nil {
		slog.Warn("sync.json 解析失败，按空库处理", "err", err)
		return syncStore{Manifests: map[string]syncManifest{}}
	}
	if st.Manifests == nil {
		st.Manifests = map[string]syncManifest{}
	}
	return st
}

// saveSyncStore 原子落盘（tmp + rename，0600），Windows rename 失败退回直写
// ——与 persistSettings 同一套兜底。
func saveSyncStore(st syncStore) error {
	p, err := syncPath()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return err
	}
	b, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return err
	}
	tmp := p + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, p); err != nil {
		_ = os.Remove(tmp)
		return os.WriteFile(p, b, 0o600)
	}
	return nil
}

// mutateSyncStore 在锁内完成「读 → 改 → 写」，调用方拿到的是改后的整库。
// 所有需要持久化的规则操作都走它，避免各处自己拼锁序。
func mutateSyncStore(fn func(st *syncStore)) error {
	syncFileMu.Lock()
	defer syncFileMu.Unlock()
	st := loadSyncStore()
	fn(&st)
	return saveSyncStore(st)
}

func newSyncRuleID() string {
	b := make([]byte, 8)
	if _, err := rand.Read(b); err != nil {
		return fmt.Sprintf("s%d", time.Now().UnixNano())
	}
	return "s" + hex.EncodeToString(b)
}

/* ───────────── 纯函数：扫描与差量（供单测直接覆盖） ───────────── */

// syncFile 是扫描结果里的一项：rel 用正斜杠（与清单键、协议名一致），
// Path 是本地绝对路径。
type syncFile struct {
	Rel   string
	Path  string
	Size  int64
	MTime int64
}

// walkSyncTree 递归扫描目录，产出清单所需的扁平列表。只收常规文件：
// 符号链接（指向未知深度的另一棵树）与套接字等一律跳过——目录符号链接
// filepath.Walk 本来就不跟进，文件符号链接在这里显式排除。
// 上限 syncMaxFiles：超限返回错误，不做「扫到哪算哪」。
func walkSyncTree(folder string) ([]syncFile, error) {
	var out []syncFile
	err := filepath.Walk(folder, func(path string, fi os.FileInfo, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if fi.IsDir() || !fi.Mode().IsRegular() {
			return nil
		}
		rel, err := filepath.Rel(folder, path)
		if err != nil {
			return err
		}
		out = append(out, syncFile{
			Rel:   filepath.ToSlash(rel),
			Path:  path,
			Size:  fi.Size(),
			MTime: fi.ModTime().UnixNano(),
		})
		if len(out) > syncMaxFiles {
			return errCodeDetail(ErrCodeSyncFailed, fmt.Sprintf("目录超过 %d 个文件，不适合做增量同步", syncMaxFiles))
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// diffSyncTree 对比扫描结果与上次清单，返回需要（重新）发送的文件。
// 未变的文件跳过——这是增量同步的全部意义；清单里已消失的条目顺手剪掉
// （对端删了不重发，见文件头第 1 条语义）。
func diffSyncTree(files []syncFile, manifest syncManifest) (changed []syncFile) {
	seen := make(map[string]bool, len(files))
	for _, f := range files {
		seen[f.Rel] = true
		e, ok := manifest[f.Rel]
		if ok && e.Size == f.Size && e.MTime == f.MTime {
			continue
		}
		changed = append(changed, f)
	}
	for rel := range manifest {
		if !seen[rel] {
			delete(manifest, rel)
		}
	}
	return changed
}

/* ───────────── 绑定：规则管理 ───────────── */

// ListSyncRules 返回全部规则（含各自最近一次运行的结论）。
func (s *Service) ListSyncRules() []SyncRuleDTO {
	syncFileMu.Lock()
	defer syncFileMu.Unlock()
	st := loadSyncStore()
	return st.Rules
}

// AddSyncRule 新建一条同步规则并立即跑第一轮（设备在线时）。
//
// 校验刻意从严：对端必须已在白名单（TOFU 指纹）——同步是「往后每次都
// 自动写你另一台机器」的授权，不该落在只见过一面的设备上；目录不允许
// 与收件目录/配置目录/其他同步目录重叠，理由与 auto_drop 相同：自喂循环
// （收件目录做源目录，收到的东西又同步回去）与无限嵌套。
func (s *Service) AddSyncRule(folder, addr, fingerprint, peerName string, intervalMin int) (SyncRuleDTO, error) {
	folder = filepath.Clean(strings.TrimSpace(folder))
	addr = strings.TrimSpace(addr)
	fingerprint = strings.ToLower(strings.TrimSpace(fingerprint))
	if !filepath.IsAbs(folder) {
		return SyncRuleDTO{}, errCodeDetail(ErrCodeNameEmpty, "sync folder must be absolute")
	}
	if info, err := os.Stat(folder); err != nil || !info.IsDir() {
		return SyncRuleDTO{}, errCodeDetail(ErrCodeNoFiles, "sync folder is not a directory")
	}
	if folder == filepath.Clean(filepath.VolumeName(folder)+string(filepath.Separator)) || folder == string(filepath.Separator) {
		return SyncRuleDTO{}, errCodeDetail(ErrCodeNameEmpty, "sync folder must not be a volume root")
	}
	if addr == "" {
		return SyncRuleDTO{}, errCode(ErrCodeNoTarget)
	}
	if !isTrusted(fingerprint) {
		return SyncRuleDTO{}, errCode(ErrCodePeerRejected)
	}
	s.mu.Lock()
	destDir := s.settings.DestDir
	s.mu.Unlock()
	base, _ := config.Dir()
	if pathsOverlap(folder, destDir) || (base != "" && pathsOverlap(folder, base)) {
		return SyncRuleDTO{}, errCodeDetail(ErrCodeNameEmpty, "sync folder overlaps the receive/config directory")
	}
	if intervalMin <= 0 {
		intervalMin = syncDefaultIntervalMin
	}
	if intervalMin < syncMinIntervalMin {
		intervalMin = syncMinIntervalMin
	}
	if intervalMin > syncMaxIntervalMin {
		intervalMin = syncMaxIntervalMin
	}

	rule := SyncRuleDTO{
		ID:          newSyncRuleID(),
		Folder:      folder,
		Addr:        addr,
		Fingerprint: fingerprint,
		PeerName:    strings.TrimSpace(peerName),
		IntervalMin: intervalMin,
		Enabled:     true,
		CreatedAt:   time.Now().Unix(),
	}
	// 目录重叠查重：两条规则扫同一棵树是纯浪费，还可能互相踩清单。
	// 闭包里的拒绝结论单独放一个变量：mutateSyncStore 的返回值（保存成败）
	// 赋给同一个符号时会把闭包里写的错误覆盖掉——别问怎么知道的。
	var dupErr error
	saveErr := mutateSyncStore(func(st *syncStore) {
		for _, r := range st.Rules {
			if pathsOverlap(r.Folder, folder) {
				dupErr = errCodeDetail(ErrCodeNameEmpty, "another sync rule already covers this folder")
				return
			}
		}
		st.Rules = append(st.Rules, rule)
	})
	if saveErr != nil {
		return SyncRuleDTO{}, saveErr
	}
	if dupErr != nil {
		return SyncRuleDTO{}, dupErr
	}
	slog.Info("新增增量同步规则", "folder", folder, "addr", addr, "intervalMin", intervalMin)
	// 首轮不等调度节拍：加完规则用户的第一反应就是「去对面看看」，
	// 设备在线时立刻给结果，离线时结论也会写进规则供前端展示。
	go s.runSyncRule(s.ensureCtx(), rule.ID, true)
	return rule, nil
}

// SetSyncRuleEnabled 启停一条规则（停用不清清单：重新启用后按清单继续增量）。
func (s *Service) SetSyncRuleEnabled(id string, enabled bool) error {
	return mutateSyncStore(func(st *syncStore) {
		for i := range st.Rules {
			if st.Rules[i].ID == id {
				st.Rules[i].Enabled = enabled
				return
			}
		}
	})
}

// RemoveSyncRule 删除规则与它的清单（对端已收到的文件不动——本功能
// 从来没有「删除对面」的语义）。
func (s *Service) RemoveSyncRule(id string) error {
	return mutateSyncStore(func(st *syncStore) {
		out := st.Rules[:0]
		for _, r := range st.Rules {
			if r.ID != id {
				out = append(out, r)
			}
		}
		st.Rules = out
		delete(st.Manifests, id)
	})
}

// RunSyncNow 立即同步一条规则（同步等待完成，供前端按钮拿实时结果）。
func (s *Service) RunSyncNow(id string) error {
	syncFileMu.Lock()
	st := loadSyncStore()
	var rule *SyncRuleDTO
	for i := range st.Rules {
		if st.Rules[i].ID == id {
			rule = &st.Rules[i]
		}
	}
	syncFileMu.Unlock()
	if rule == nil {
		return errCodeDetail(ErrCodeNoTarget, "sync rule not found")
	}
	return s.runSyncRule(s.ensureCtx(), id, false)
}

/* ───────────── 引擎：调度与单轮同步 ───────────── */

// startSyncLoop 是同步的调度循环：每拍检查启用的规则，「到期」或「对端
// 刚刚上线」才真正扫描目录——15 秒一轮的 stat 全树是对 SSD 的不敬。
func (s *Service) startSyncLoop() {
	crash.Guard("sync-loop", func() {
		wasOnline := map[string]bool{}
		for {
			select {
			case <-time.After(syncTickInterval):
			case <-s.ensureCtx().Done():
				return
			}
			syncFileMu.Lock()
			st := loadSyncStore()
			var due []SyncRuleDTO
			for _, r := range st.Rules {
				if !r.Enabled {
					wasOnline[r.ID] = false
					continue
				}
				online := s.syncPeerOnline(r.Addr, r.Fingerprint)
				appeared := online && !wasOnline[r.ID]
				wasOnline[r.ID] = online
				lastRun := r.LastRunAt
				if online && (appeared || time.Now().Unix()-lastRun >= int64(r.IntervalMin)*60) {
					due = append(due, r)
				}
			}
			syncFileMu.Unlock()
			for _, r := range due {
				go s.runSyncRule(s.ensureCtx(), r.ID, true)
			}
		}
	})
}

// syncPeerOnline 判断规则的目标设备是否在线且身份对得上（与 auto_drop
// 同一套闸：在线 + 兼容 + 指纹一致）。
func (s *Service) syncPeerOnline(addr, fingerprint string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	peer, ok := s.peers[addr]
	return ok && peer.Compatible && strings.EqualFold(peer.Fingerprint, fingerprint)
}

// runSyncRule 跑一轮同步：同一条规则不并发（周期循环与手动按钮可能同时
// 到达），结果回写进规则与清单。report 为 true 时把结论弹成 toast。
func (s *Service) runSyncRule(ctx context.Context, id string, report bool) error {
	s.mu.Lock()
	if s.syncRunning == nil {
		s.syncRunning = map[string]bool{}
	}
	if s.syncRunning[id] {
		s.mu.Unlock()
		return nil
	}
	s.syncRunning[id] = true
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.syncRunning, id)
		s.mu.Unlock()
	}()

	syncFileMu.Lock()
	st := loadSyncStore()
	var rule *SyncRuleDTO
	for i := range st.Rules {
		if st.Rules[i].ID == id {
			rule = &st.Rules[i]
		}
	}
	syncFileMu.Unlock()
	if rule == nil {
		return errCodeDetail(ErrCodeNoTarget, "sync rule not found")
	}
	manifest := st.Manifests[id]
	if manifest == nil {
		manifest = syncManifest{}
	}

	err := s.runSyncOnce(ctx, rule, manifest)
	// 结论回写：无论成败，LastRunAt 都前进——「到期」判断不能因为一轮失败
	// 就每拍重试把失败打满屏；对端不在线这类瞬时问题交给「上线即触发」。
	message := ""
	if err != nil {
		message = err.Error()
	}
	_ = mutateSyncStore(func(s2 *syncStore) {
		for i := range s2.Rules {
			if s2.Rules[i].ID == id {
				s2.Rules[i].LastRunAt = time.Now().Unix()
				s2.Rules[i].LastOK = err == nil
				s2.Rules[i].LastMessage = message
			}
		}
		s2.Manifests[id] = manifest
	})
	if err == nil {
		slog.Info("增量同步完成", "rule", id, "folder", rule.Folder)
	} else {
		slog.Warn("增量同步失败", "rule", id, "folder", rule.Folder, "err", err)
		if report {
			s.emit(EventToast, msg(s.currentLang(), "增量同步未完成：", "Incremental sync didn't finish: ")+err.Error())
		}
	}
	return err
}

// runSyncOnce 扫描 → 差量 → 发送 → 清单回写。manifest 原地更新：
// 只有真的送达的字段才写（失败的那轮留下次重试）。
func (s *Service) runSyncOnce(ctx context.Context, rule *SyncRuleDTO, manifest syncManifest) error {
	if !s.syncPeerOnline(rule.Addr, rule.Fingerprint) {
		return errCodeDetail(ErrCodeNoTarget, "设备不在线，等它上线后会自动同步")
	}
	files, err := walkSyncTree(rule.Folder)
	if err != nil {
		return err
	}
	changed := diffSyncTree(files, manifest)
	if len(changed) == 0 {
		return nil
	}
	entries := make([]FileDTO, 0, len(changed))
	for _, f := range changed {
		entries = append(entries, FileDTO{Name: f.Rel, Path: f.Path, Size: f.Size})
	}
	// 发送仍走唯一入口：进度事件、任务行、历史、忙碌闸全部继承。
	// 失败（含「正在手发、闸被占」）原样上抛，由 runSyncRule 落结论。
	if err := s.sendToContext(ctx, []string{rule.Addr}, entries,
		map[string]string{rule.Addr: rule.Fingerprint}, syncNote); err != nil {
		return err
	}
	out := s.waitSendBatchOutcome(ctx)
	if out.ok == 0 {
		return errCodeDetail(ErrCodeSyncFailed, fmt.Sprintf("%d 个文件全部发送失败", len(entries)))
	}
	// 逐文件回写清单。digests 的下标对齐 entries；个别文件缺摘要（旧对端）
	// 就只记 size/mtime——下次运行会因哈希缺失保持原样，但 size/mtime 一致
	// 依旧判为未变，不会造成重复发送。
	for idx, f := range changed {
		e := syncEntry{Size: f.Size, MTime: f.MTime}
		if out.digests != nil {
			e.Digest = out.digests[idx]
		}
		manifest[f.Rel] = e
	}
	return nil
}
