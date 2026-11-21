package desktop

// 定时 / 稍后发送：把一批文件排到将来的某个时刻自动发出。
//
// 与 Auto Drop 的分工：Auto Drop 是「目录里出现新文件就发」（持续监听），
// 这里是「这批文件到点发一次」（一次性任务）。到点后复用 sendToContext
// 全链路——进度、重试、历史记录、TOFU 书签全部继承，协议零新增。
//
// 持久化到 scheduled.json（与 settings.json 同目录，原子写）：
// 定时任务排的常常是「明早发给同事」这种跨重启的时刻，进程不在了
// 任务不能跟着蒸发。重启后重新布防：错过 ≤1h 的立即补发（机器睡眠
// 错过几分钟是常态），更久的标记过期留给用户手动清理——静默补发
// 一周前的文件不符合任何人的预期。

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/yankdrop/client/internal/config"
)

const (
	// scheduledMaxTasks 是同时挂起的定时任务上限：防的是脚本/误操作灌盘。
	scheduledMaxTasks = 100
	// scheduledMaxFiles 是单个任务携带的文件数上限（与发送队列口径一致）。
	scheduledMaxFiles = 200
	// scheduledGracePeriod 是「错过多久以内仍补发」的容忍窗。
	scheduledGracePeriod = time.Hour
)

// ScheduledSendDTO 是一条定时发送任务。
type ScheduledSendDTO struct {
	ID  string `json:"id"`
	At  int64  `json:"at"` // 计划发送时刻（Unix 秒）
	// Addrs 是目标地址（IP:端口 或设备名解析前的原样地址）；Fingerprints
	// 是 addr → 期望指纹（可缺省：靠 mDNS/书签兜底解析）。
	Addrs        []string  `json:"addrs"`
	Fingerprints map[string]string `json:"fingerprints,omitempty"`
	Files        []FileDTO `json:"files"`
	Note         string    `json:"note,omitempty"`
	// CreatedAt 是任务创建时刻（Unix 秒，列表排序用）。
	CreatedAt int64 `json:"createdAt"`
	// State: pending / sent / failed / canceled / expired。终态保留给
	// 前端展示，直到用户清掉或被新的任务挤出。
	State string `json:"state,omitempty"`
	// Error 是终态失败时的一次性原因（不重试，避免深夜静默重传）。
	Error string `json:"error,omitempty"`
}

// scheduledMu 串行化任务表与持久化文件的所有访问。
var scheduledMu sync.Mutex

// sendBatchOutcome 是「最近一次发送批次」的结果槽。
// beginSend() 保证了同一时刻只有一批在发，单槽不会串批；
// fireScheduled 据此把任务落成 sent / failed——sendToContext 的
// 逐台失败走事件与 toast，返回值恒为 nil，不能直接用。
type sendBatchOutcome struct {
	ok     int
	failed int
	// digests 是最后成功那台设备返回的逐文件 sha256（下标对齐发送时的
	// files 切片，来自 res.SendDigests——发送校验本来就要算，零额外开销）。
	// 目前只有单台批次的消费方（增量同步的清单回写）在用；多台群发时取
	// 最后完成的一台，对现有消费方（fireScheduled 只看 ok/failed）无影响。
	digests map[int]string
}

func (s *Service) setSendBatchOutcome(o sendBatchOutcome) {
	s.mu.Lock()
	s.lastBatch = o
	s.mu.Unlock()
}

func (s *Service) takeSendBatchOutcome() sendBatchOutcome {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.lastBatch
}

// waitSendBatchOutcome 等待当前批次的结束信号（crash.Guard 是异步的，
// sendToContext 返回时批次可能还没跑），超时/取消则直接读当前槽。
func (s *Service) waitSendBatchOutcome(ctx context.Context) sendBatchOutcome {
	s.mu.Lock()
	done := s.lastBatchDone
	s.mu.Unlock()
	if done != nil {
		select {
		case <-done:
		case <-ctx.Done():
		}
	}
	return s.takeSendBatchOutcome()
}

func scheduledPath() (string, error) {
	base, err := config.Dir()
	if err != nil {
		return "", err
	}
	return filepath.Join(base, "scheduled.json"), nil
}

func loadScheduled() []ScheduledSendDTO {
	p, err := scheduledPath()
	if err != nil {
		return nil
	}
	data, err := os.ReadFile(p)
	if err != nil {
		return nil
	}
	var list []ScheduledSendDTO
	if json.Unmarshal(data, &list) != nil {
		return nil
	}
	return list
}

func saveScheduled(list []ScheduledSendDTO) {
	p, err := scheduledPath()
	if err != nil {
		return
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		return
	}
	data, err := json.MarshalIndent(list, "", "  ")
	if err != nil {
		return
	}
	tmp := p + ".tmp"
	if os.WriteFile(tmp, data, 0o600) != nil {
		return
	}
	if os.Rename(tmp, p) != nil {
		_ = os.Remove(tmp)
	}
}

// s.timerMu 保护运行中的定时器表；s.timerCancel 按任务 ID 取消。
// （字段挂在 Service 上，见 service.go struct。）

// ScheduleSend 把一批文件排到 atUnix（Unix 秒）时刻发送。
// 地址与指纹的解析不在排程时做——到点发的时候再用当次的设备表解析
// （设备可能中途换 IP），这里只做形状校验。
func (s *Service) ScheduleSend(atUnix int64, addrs []string, files []FileDTO, note string, fingerprints map[string]string) (string, error) {
	if atUnix <= time.Now().Unix() {
		return "", errCodeDetail(ErrCodeChatInvalid, "定时时刻必须在未来")
	}
	if atUnix > time.Now().Unix()+365*24*3600 {
		return "", errCodeDetail(ErrCodeChatInvalid, "定时时刻最多排到一年之后")
	}
	clean := make([]string, 0, len(addrs))
	for _, a := range addrs {
		a = strings.TrimSpace(a)
		if a != "" {
			clean = append(clean, a)
		}
	}
	if len(clean) == 0 {
		return "", errCodeDetail(ErrCodeChatInvalid, "缺少目标设备")
	}
	if len(files) == 0 {
		return "", errCodeDetail(ErrCodeChatInvalid, "缺少要发送的文件")
	}
	if len(files) > scheduledMaxFiles {
		return "", errCodeDetail(ErrCodeChatInvalid, fmt.Sprintf("单次定时最多 %d 个文件", scheduledMaxFiles))
	}

	task := ScheduledSendDTO{
		ID:           fmt.Sprintf("sch-%d", time.Now().UnixNano()),
		At:           atUnix,
		Addrs:        clean,
		Fingerprints: fingerprints,
		Files:        files,
		Note:         note,
		CreatedAt:    time.Now().Unix(),
		State:        "pending",
	}

	scheduledMu.Lock()
	list := loadScheduled()
	// 挤掉最老的终态任务，为表腾位；没有终态任务时拒绝（用户该清一清了）。
	if len(list) >= scheduledMaxTasks {
		dropped := false
		kept := list[:0]
		for _, t := range list {
			if !dropped && t.State != "" && t.State != "pending" {
				dropped = true
				continue
			}
			kept = append(kept, t)
		}
		if !dropped {
			scheduledMu.Unlock()
			return "", errCodeDetail(ErrCodeChatInvalid, "定时任务太多，请先清理已完成的")
		}
		list = kept
	}
	list = append(list, task)
	saveScheduled(list)
	scheduledMu.Unlock()

	s.armScheduled(task)
	slog.Info("定时发送已排程", "id", task.ID, "at", atUnix, "files", len(files))
	return task.ID, nil
}

// ListScheduledSends 返回全部定时任务（按计划时刻正序）。
func (s *Service) ListScheduledSends() []ScheduledSendDTO {
	scheduledMu.Lock()
	defer scheduledMu.Unlock()
	list := loadScheduled()
	sort.SliceStable(list, func(i, j int) bool {
		if list[i].At != list[j].At {
			return list[i].At < list[j].At
		}
		return list[i].ID < list[j].ID
	})
	return list
}

// CancelScheduledSend 取消一条 pending 任务（终态任务返回 false）。
func (s *Service) CancelScheduledSend(id string) bool {
	scheduledMu.Lock()
	list := loadScheduled()
	found := false
	for i := range list {
		if list[i].ID != id {
			continue
		}
		if list[i].State != "pending" {
			scheduledMu.Unlock()
			return false
		}
		list[i].State = "canceled"
		found = true
		break
	}
	if found {
		saveScheduled(list)
	}
	scheduledMu.Unlock()
	if found {
		s.mu.Lock()
		if cancel, ok := s.timerCancel[id]; ok {
			cancel()
			delete(s.timerCancel, id)
		}
		s.mu.Unlock()
	}
	return found
}

// armScheduled 给一条 pending 任务布防 timer（重启恢复与新建共用）。
func (s *Service) armScheduled(task ScheduledSendDTO) {
	delay := time.Until(time.Unix(task.At, 0))
	if delay < 0 {
		// 排程时不该出现；重启恢复路径走 armScheduledOnStartup。
		delay = 0
	}
	s.mu.Lock()
	if s.timerCancel == nil {
		s.timerCancel = map[string]context.CancelFunc{}
	}
	ctx, cancel := context.WithCancel(s.ensureCtx())
	s.timerCancel[task.ID] = cancel
	s.mu.Unlock()
	timer := time.AfterFunc(delay, func() {
		s.fireScheduled(ctx, task)
	})
	s.mu.Lock()
	if s.timerCancel[task.ID] != nil {
		s.timerCancel[task.ID] = context.CancelFunc(func() {
			timer.Stop()
			cancel()
		})
	} else {
		// 排程后立刻被取消：把 timer 也停掉。
		timer.Stop()
	}
	s.mu.Unlock()
}

// armScheduledOnStartup 重启后重新布防：
//   - 未来时刻 → 正常排队；
//   - 错过 ≤1h → 立即补发（机器睡眠错过了几分钟是常态）；
//   - 错过 >1h → 标记 expired，不静默补发。
func (s *Service) armScheduledOnStartup() {
	scheduledMu.Lock()
	list := loadScheduled()
	changed := false
	now := time.Now().Unix()
	var due []ScheduledSendDTO
	for i := range list {
		switch {
		case list[i].State != "pending":
			// 终态任务保留展示，超过 7 天再清（见 cleanupScheduledDone）。
		case list[i].At > now:
			changed = true
			due = append(due, list[i]) // 稍后布防（锁外）
		case now-list[i].At <= int64(scheduledGracePeriod.Seconds()):
			list[i].State = "pending"
			changed = true
			due = append(due, list[i])
		default:
			list[i].State = "expired"
			list[i].Error = "错过计划时刻超过 1 小时，未自动发送"
			changed = true
		}
	}
	if changed {
		saveScheduled(list)
	}
	scheduledMu.Unlock()
	for _, t := range due {
		s.armScheduled(t)
	}
	if len(due) > 0 {
		slog.Info("定时发送布防完成", "count", len(due))
	}
}

// fireScheduled 到点发送：改状态 → 走 sendToContext 全链路 → 落终态。
// 失败不重试：定时发送的语义是「到点发一次」，静默重传一小时的旧文件
// 比失败一次更伤人。历史记录由 sendToContext 自己落。
func (s *Service) fireScheduled(ctx context.Context, task ScheduledSendDTO) {
	s.mu.Lock()
	delete(s.timerCancel, task.ID)
	s.mu.Unlock()

	// 排程后到发送前，任务可能被取消——取消已改过状态，这里让路。
	scheduledMu.Lock()
	list := loadScheduled()
	still := false
	for i := range list {
		if list[i].ID == task.ID && list[i].State == "pending" {
			still = true
			break
		}
	}
	scheduledMu.Unlock()
	if !still || ctx.Err() != nil {
		return
	}

	fps := map[string]string{}
	for k, v := range task.Fingerprints {
		fps[strings.TrimSpace(k)] = strings.ToLower(strings.TrimSpace(v))
	}
	s.setSendBatchOutcome(sendBatchOutcome{})
	sendErr := s.sendToContext(ctx, task.Addrs, task.Files, fps, task.Note)
	var out sendBatchOutcome
	if sendErr == nil {
		out = s.waitSendBatchOutcome(ctx)
	}
	var err error
	switch {
	case sendErr != nil:
		err = sendErr
	case out.failed > 0:
		err = fmt.Errorf("%d 台目标中有 %d 台发送失败", len(task.Addrs), out.failed)
	}

	scheduledMu.Lock()
	list = loadScheduled()
	for i := range list {
		if list[i].ID != task.ID {
			continue
		}
		if err != nil {
			list[i].State = "failed"
			list[i].Error = err.Error()
		} else {
			list[i].State = "sent"
		}
		break
	}
	saveScheduled(list)
	scheduledMu.Unlock()

	if err != nil {
		slog.Warn("定时发送失败", "id", task.ID, "err", err)
		s.emit(EventToast, msg(s.currentLang(),
			"定时发送失败："+err.Error(),
			"Scheduled send failed: "+err.Error()))
	} else {
		slog.Info("定时发送完成", "id", task.ID, "files", len(task.Files))
	}
}

// cleanupScheduledDone 清理超过 7 天的终态任务（启动时调用一次）。
func cleanupScheduledDone() {
	scheduledMu.Lock()
	defer scheduledMu.Unlock()
	list := loadScheduled()
	cutoff := time.Now().Add(-7 * 24 * time.Hour).Unix()
	kept := list[:0]
	changed := false
	for _, t := range list {
		if t.State != "" && t.State != "pending" && t.CreatedAt < cutoff {
			changed = true
			continue
		}
		kept = append(kept, t)
	}
	if changed {
		saveScheduled(kept)
	}
}
