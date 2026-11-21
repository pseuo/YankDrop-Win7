package desktop

// 定时勿扰：把「勿扰」从一次手动切换升级为按时间表自动生效。
//
// 动机：三态里的勿扰是「接下来一段时间谁都别发我」的临时意图，每天都得
// 手动开一次、开完还要记得关。每天的例会、午休、睡前是固定节奏，不该由
// 人来记——时间到了自动进入勿扰，出了时段自动恢复原状。
//
// 设计边界（刻意收窄，全部写死在实现里）：
//   - 只有一个每日时段，End 早于 Start 视为跨零点（22:30–07:00）；
//   - 只影响「在线」态：勿扰/隐身本来就是更强的承诺，定时不去稀释它们；
//   - 生效语义与手动勿扰完全一致（复用 receiveOptions 的同一条自动拒收
//     路径，不新增第三种行为），所以「勿扰不弹 toast、不写历史」的原有
//     承诺自动继承；
//   - 默认关闭：静默拒收是会丢文件的行为，必须显式 opt-in。

import (
	"log/slog"
	"strconv"
	"strings"
	"time"

	"github.com/yankdrop/client/internal/crash"
)

// quietHoursCheckInterval 是定时勿扰的轮询节拍。勿扰的精度需求是「分钟级」，
// 每分钟看一眼足够；再密只是白烧 CPU。
const quietHoursCheckInterval = time.Minute

// parseClock 解析 "HH:MM" 为当天分钟数（0..1439）。只认 24 小时制，
// 不做 "7pm" 之类的猜测——时刻配置错了宁可整个时段失效，也不能猜出
// 一个用户没预期的窗口。
func parseClock(s string) (int, bool) {
	s = strings.TrimSpace(s)
	i := strings.IndexByte(s, ':')
	if i <= 0 || i == len(s)-1 {
		return 0, false
	}
	h, errH := strconv.Atoi(s[:i])
	m, errM := strconv.Atoi(s[i+1:])
	if errH != nil || errM != nil || h < 0 || h > 23 || m < 0 || m > 59 {
		return 0, false
	}
	return h*60 + m, true
}

// validQuietHours 判断整个 QuietHours 配置是否合法：关闭时时刻可以缺省，
// 启用则两个时刻都必须能解析。
func validQuietHours(q QuietHoursDTO) bool {
	if !q.Enabled {
		return true
	}
	_, okS := parseClock(q.Start)
	_, okE := parseClock(q.End)
	return okS && okE
}

// inQuietWindow 判断 now 是否落在 [start, end) 内。End 早于 Start 视为
// 跨零点；Start 等于 End 视为全天。任意一端解析失败都返回 false——
// 一个非法的时段不该意外生效。
func inQuietWindow(now time.Time, start, end string) bool {
	sMin, okS := parseClock(start)
	eMin, okE := parseClock(end)
	if !okS || !okE {
		return false
	}
	cur := now.Hour()*60 + now.Minute()
	switch {
	case sMin == eMin:
		return true
	case eMin > sMin:
		return cur >= sMin && cur < eMin
	default:
		return cur >= sMin || cur < eMin
	}
}

// quietActive 是定时勿扰的唯一判定入口（now 由调用方注入，便于测试）。
func quietActive(q QuietHoursDTO, now time.Time) bool {
	return q.Enabled && inQuietWindow(now, q.Start, q.End)
}

// quietActiveNow 读当前设置判断定时勿扰是否生效（每笔投递都读，改设置立刻生效）。
func (s *Service) quietActiveNow() bool {
	s.mu.Lock()
	q := s.settings.QuietHours
	s.mu.Unlock()
	return quietActive(q, time.Now())
}

// startQuietHoursLoop 是定时勿扰的哨兵循环：进/出时段时广播一次状态，
// 让收件页徽标、托盘指示与 toast 跟上时间表。
//
// 只在「状态翻转」时动作，平时每分钟一次的 tick 是零输出——静默期里
// 它唯一的工作是记住「我现在该不该拒收」，而这由 receiveOptions 逐笔
// 现算，循环本身不参与传输决策，翻转检测只为 UI 服务。
func (s *Service) startQuietHoursLoop() {
	crash.Guard("quiet-hours", func() {
		prev := s.quietActiveNow()
		for {
			select {
			case <-time.After(quietHoursCheckInterval):
			case <-s.ensureCtx().Done():
				return
			}
			cur := s.quietActiveNow()
			if cur == prev {
				continue
			}
			prev = cur
			slog.Info("定时勿扰状态翻转", "active", cur)
			// 只有「在线」态的行为真的变了；勿扰/隐身本来就是拒收或无广播，
			// 时段翻不翻转都不改变行为，不该用 toast 打扰人。
			if s.currentReceiveMode() == ReceiveModeOnline {
				s.emit(EventReceiveState, s.GetReceiveState())
				s.emit(EventToast, s.quietTransitionToast(cur))
				s.refreshTrayRecent()
			}
		}
	})
}

// quietTransitionToast 是进/出时段的回声提示。
func (s *Service) quietTransitionToast(active bool) string {
	lang := s.currentLang()
	if active {
		return msg(lang, "已进入定时勿扰：投递会被自动拒收", "Scheduled do-not-disturb is on: incoming drops will be declined")
	}
	return msg(lang, "定时勿扰已结束：恢复正常接收", "Scheduled do-not-disturb is over: receiving as usual")
}
