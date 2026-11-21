package desktop

// 托盘的「正在传输」动态项。
//
// 人不在窗口前时，托盘是唯一能瞥一眼「现在是不是正在传东西」的地方——
// 与「未读 N 条」同一个设计模式：条件出现，回答此刻最该知道的事。
//
// 数据来源是进度事件管线：submitProgress 本来就汇聚了收发两个方向的
// 最新进度帧，这里额外把「哪几笔任务还活着」记下来，done 事件时移除。
// 与 hubLatest 的区别：那是合并发送的暂存区（flush 即清空），这里记录
// 的是任务存活状态，生命周期覆盖整笔传输。
//
// 刷新节奏：菜单是整建的（见 buildTrayMenu），进度帧 ~10 帧/秒，逐帧
// 重建原生菜单不可接受——进度驱动的刷新按 1 秒节流，start/done 这类
// 低频事件立即刷新。

import (
	"fmt"
	"time"
)

// trayProgressRefreshInterval 是进度驱动的托盘刷新节流窗口。
const trayProgressRefreshInterval = time.Second

// trayTransferNudge 按需触发一次托盘整建。
// force=false 时按节流窗口去重（进度帧）；force=true 立即放行（start/done）。
func (s *Service) trayTransferNudge(force bool) {
	s.trayTaskMu.Lock()
	now := time.Now()
	if !force && now.Sub(s.lastTrayNudge) < trayProgressRefreshInterval {
		s.trayTaskMu.Unlock()
		return
	}
	s.lastTrayNudge = now
	s.trayTaskMu.Unlock()
	s.refreshTrayRecent()
}

// trayTaskStarted 记录一笔新任务（收发两个方向都算）。
// 调用点：EventTransferStart 的所有 emit 处——start 是「菜单该出现」的信号。
func (s *Service) trayTaskStarted(dto StartDTO) {
	if dto.TaskID == "" {
		return
	}
	s.trayTaskMu.Lock()
	if s.trayTasks == nil {
		s.trayTasks = make(map[string]ProgressDTO, 4)
	}
	if _, exists := s.trayTasks[dto.TaskID]; !exists {
		s.trayTaskOrder = append(s.trayTaskOrder, dto.TaskID)
	}
	s.trayTasks[dto.TaskID] = ProgressDTO{
		TaskID: dto.TaskID, Direction: dto.Direction,
		PeerName: dto.PeerName, FileCount: dto.FileCount,
		BytesTotal: dto.TotalBytes,
	}
	s.trayTaskMu.Unlock()
	s.trayTransferNudge(true)
}

// trayTaskProgress 更新一笔任务的最新进度帧。
// 调用点：submitProgress——收发两个方向的进度都经过这里。
func (s *Service) trayTaskProgress(dto ProgressDTO) {
	if dto.TaskID == "" {
		return
	}
	s.trayTaskMu.Lock()
	if _, ok := s.trayTasks[dto.TaskID]; !ok {
		// start 还没到（事件乱序兜底）：补登记，别让菜单漏一笔。
		if s.trayTasks == nil {
			s.trayTasks = make(map[string]ProgressDTO, 4)
		}
		s.trayTaskOrder = append(s.trayTaskOrder, dto.TaskID)
	}
	s.trayTasks[dto.TaskID] = dto
	s.trayTaskMu.Unlock()
	s.trayTransferNudge(false)
}

// trayTaskFinished 移除一笔已收尾的任务（成败都算收尾）。
// 调用点：EventTransferDone 的所有 emit 处——「每个 start 有且只有一个收尾」
// 的约定同时保证了这里的成对移除。
func (s *Service) trayTaskFinished(taskID string) {
	if taskID == "" {
		return
	}
	s.trayTaskMu.Lock()
	if _, ok := s.trayTasks[taskID]; !ok {
		s.trayTaskMu.Unlock()
		return
	}
	delete(s.trayTasks, taskID)
	for i, id := range s.trayTaskOrder {
		if id == taskID {
			s.trayTaskOrder = append(s.trayTaskOrder[:i], s.trayTaskOrder[i+1:]...)
			break
		}
	}
	s.trayTaskMu.Unlock()
	s.trayTransferNudge(true)
}

// trayTaskSnapshot 返回当前在传任务的快照（按 start 顺序，发送在前）。
func (s *Service) trayTaskSnapshot() []ProgressDTO {
	s.trayTaskMu.Lock()
	defer s.trayTaskMu.Unlock()
	if len(s.trayTaskOrder) == 0 {
		return nil
	}
	out := make([]ProgressDTO, 0, len(s.trayTaskOrder))
	for _, id := range s.trayTaskOrder {
		if t, ok := s.trayTasks[id]; ok {
			out = append(out, t)
		}
	}
	return out
}

// trayTransferLabel 组装一个在传任务的菜单行：↑ report.pdf 45%。
// 禁用项——它是状态展示不是动作，点了不该有任何反应。
func trayTransferLabel(lang string, t ProgressDTO) string {
	arrow := "↑"
	verb := msg(lang, "发送中", "Sending")
	if t.Direction == "recv" {
		arrow = "↓"
		verb = msg(lang, "接收中", "Receiving")
	}
	if t.Verifying {
		verb = msg(lang, "校验中", "Verifying")
	}
	name := t.FileName
	if name == "" {
		name = fmt.Sprintf(msg(lang, "%d 个文件", "%d file(s)"), t.FileCount)
	}
	if t.PeerName != "" {
		name += " → " + t.PeerName
	}
	return fmt.Sprintf("%s %s %s %d%%", arrow, verb, truncateLabel(name, 28), int(t.Percent))
}
