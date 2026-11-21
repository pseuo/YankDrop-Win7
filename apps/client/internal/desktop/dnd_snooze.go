package desktop

// 勿扰 1 小时：给接收三态补上「接下来一段时间」这个时间维度。
//
// 场景在接收三态的注释里早就写明了——「接下来一小时谁都别发我」是会议与
// 演示前的临时意图。手动勿扰每次都要记得关；定时勿扰是固定时段。两者之间
// 缺的就是「从现在起一小时，到点自己恢复」的一键版本。
//
// 设计边界：
//   - 只在内存里记账，不落盘。重启后进程都没了，「一小时」自然作废；
//     持久化反而要回答「重启后要不要把剩下的 20 分钟补上」这种没人问的问题。
//   - 恢复动作只在「当前仍是勿扰」时执行：用户中途手动切去隐身/在线，
//     计时器到点不再拉扯——显式选择永远压过定时器。
//   - 与 SetReceiveMode 完全同一生效路径（含 toast、菜单整建），不新增
//     第三种行为。

import (
	"log/slog"
	"time"

	"github.com/yankdrop/client/internal/crash"
)

// DndSnoozeDuration 是一键勿扰的固定时长。
// 一小时覆盖典型会议/演示；要更长就用定时勿扰或手动三态。
const DndSnoozeDuration = time.Hour

// armDndSnooze 一键勿扰：切到勿扰并布防到点恢复。
func (s *Service) armDndSnooze(d time.Duration) {
	// 恢复目标 = 布防时刻的三态。若当时是「在线 + 定时勿扰生效中」，
	// 恢复到在线后行为仍由定时表接管（拒收判定逐笔现算），无需特判。
	prev := s.currentReceiveMode()
	until := time.Now().Add(d)

	s.dndMu.Lock()
	// 重复点击 = 延长：停掉旧计时器、递增代次作废它的到点回调，再布新的一小时。
	// 老计时器可能已经触发、回调正在跑（Stop 不等已在执行的函数），
	// 代次不匹配的 fire 直接返回，不会把新布防的记账清掉。
	if s.dndTimer != nil {
		s.dndTimer.Stop()
	}
	s.dndGen++
	gen := s.dndGen
	s.dndRestoreFrom = prev
	s.dndRestoreAt = until
	s.dndTimer = time.AfterFunc(d, func() {
		crash.Guard("dnd-snooze-fire", func() { s.dndSnoozeFire(gen) })
	})
	s.dndMu.Unlock()

	slog.Info("勿扰 1 小时已布防", "restoreAt", until.Format("15:04:05"), "restoreTo", prev)
	if err := s.SetReceiveMode(ReceiveModeDND); err != nil {
		s.emit(EventToast, msg(s.currentLang(), "切换勿扰失败：", "Couldn't switch to do-not-disturb: ")+err.Error())
	}
}

// dndSnoozeFire 到点恢复。gen 是布防时的代次：撤防/重新布防都会递增，
// 不匹配说明这次到点已经作废（用户一键延长了，或手动切走了）。
// 即便匹配，也只有「当前仍是勿扰」才执行——用户中途的显式切换不该被
// 一小时前的定时器推翻。
func (s *Service) dndSnoozeFire(gen uint64) {
	s.dndMu.Lock()
	if gen != s.dndGen {
		s.dndMu.Unlock()
		return
	}
	from := s.dndRestoreFrom
	s.dndRestoreFrom = ""
	s.dndRestoreAt = time.Time{}
	s.dndTimer = nil
	s.dndMu.Unlock()

	if s.currentReceiveMode() != ReceiveModeDND {
		return
	}
	target := from
	if target == "" || target == ReceiveModeDND {
		// 没记下原状态（理论上不会发生）：恢复成在线是最不意外的落点。
		target = ReceiveModeOnline
	}
	if err := s.SetReceiveMode(target); err != nil {
		slog.Warn("勿扰到点恢复失败", "err", err)
	}
}

// cancelDndSnooze 撤销布防（用户手动切走勿扰时由 SetReceiveMode 调用）。
// 只清计时器与记账，不再改接收模式——调用方自己正在切。
// 递增代次作废可能已在执行中的到点回调。
func (s *Service) cancelDndSnooze() {
	s.dndMu.Lock()
	armed := s.dndTimer != nil
	if s.dndTimer != nil {
		s.dndTimer.Stop()
		s.dndTimer = nil
	}
	s.dndRestoreFrom = ""
	s.dndRestoreAt = time.Time{}
	s.dndGen++
	s.dndMu.Unlock()
	if armed {
		s.refreshTrayRecent()
	}
}

// dndSnoozeState 返回一键勿扰的布防状态：是否生效、到点时刻。
func (s *Service) dndSnoozeState() (bool, time.Time) {
	s.dndMu.Lock()
	defer s.dndMu.Unlock()
	if s.dndTimer == nil {
		return false, time.Time{}
	}
	return true, s.dndRestoreAt
}
