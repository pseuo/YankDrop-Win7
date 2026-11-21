package desktop

// 托盘新菜单项的后端逻辑单测：
//   - 在传任务登记表（tray_transfer.go）：start/progress/finish 生命周期；
//   - 一键勿扰（dnd_snooze.go）：布防、撤防、到点恢复的记账与门控；
//   - 「正在传输」菜单行的组装（trayTransferLabel，纯函数）。
//
// 这里测的是「托盘读到的状态是否真实」；菜单对象本身是原生 UI，
// 由 buildTrayMenu 按同一份状态生成，不在单测覆盖范围（Wails 依赖 app 实例）。

import (
	"strings"
	"testing"
	"time"
)

/* ───────────────────────── 在传任务登记表 ───────────────────────── */

func TestTrayTaskLifecycle(t *testing.T) {
	s := &Service{}

	// start 登记：一收一发，顺序稳定（发送在前，按 start 顺序）。
	s.trayTaskStarted(StartDTO{TaskID: "t1", Direction: "send", FileCount: 2, TotalBytes: 100})
	s.trayTaskStarted(StartDTO{TaskID: "t2", Direction: "recv", FileCount: 1, TotalBytes: 50})
	tasks := s.trayTaskSnapshot()
	if len(tasks) != 2 {
		t.Fatalf("start 后应有 2 笔在传，实际 %d", len(tasks))
	}
	if tasks[0].TaskID != "t1" || tasks[1].TaskID != "t2" {
		t.Fatalf("在传顺序应为 start 顺序 [t1 t2]，实际 %v %v", tasks[0].TaskID, tasks[1].TaskID)
	}

	// progress 更新同一笔，不新增条目（乱序兜底：progress 先到也补登记）。
	s.trayTaskProgress(ProgressDTO{TaskID: "t1", Direction: "send", FileName: "report.pdf", Percent: 45})
	tasks = s.trayTaskSnapshot()
	if len(tasks) != 2 {
		t.Fatalf("progress 后仍应 2 笔，实际 %d", len(tasks))
	}
	if tasks[0].FileName != "report.pdf" || tasks[0].Percent != 45 {
		t.Fatalf("进度帧应更新 t1，实际 %+v", tasks[0])
	}

	// done 移除：成败都算收尾；重复 done 幂等。
	s.trayTaskFinished("t1")
	s.trayTaskFinished("t1")
	tasks = s.trayTaskSnapshot()
	if len(tasks) != 1 || tasks[0].TaskID != "t2" {
		t.Fatalf("t1 收尾后应只剩 t2，实际 %+v", tasks)
	}

	// 空任务号拒绝：没有任务号的帧无法与 done 配对，登记表直接不收。
	s.trayTaskStarted(StartDTO{TaskID: "", Direction: "send"})
	s.trayTaskFinished("")
	if got := len(s.trayTaskSnapshot()); got != 1 {
		t.Fatalf("空任务号不应入表，实际 %d 笔", got)
	}
}

func TestTrayTransferLabel(t *testing.T) {
	cases := []struct {
		name string
		dto  ProgressDTO
		want string
	}{
		{
			"发送带文件名与对端",
			ProgressDTO{TaskID: "t", Direction: "send", FileName: "report.pdf", PeerName: "会议平板", Percent: 45},
			"↑ 发送中 report.pdf → 会议平板 45%",
		},
		{
			"接收无对端名（进度事件先不带）",
			ProgressDTO{TaskID: "t", Direction: "recv", FileName: "photo.jpg", Percent: 7},
			"↓ 接收中 photo.jpg 7%",
		},
		{
			"校验中换动词",
			ProgressDTO{TaskID: "t", Direction: "send", FileName: "a.zip", Verifying: true, Percent: 100},
			"↑ 校验中 a.zip 100%",
		},
		{
			"无文件名报文件数",
			ProgressDTO{TaskID: "t", Direction: "recv", FileCount: 3, Percent: 12},
			"↓ 接收中 3 个文件 12%",
		},
	}
	for _, c := range cases {
		if got := trayTransferLabel("zh", c.dto); got != c.want {
			t.Errorf("%s: trayTransferLabel = %q; want %q", c.name, got, c.want)
		}
	}
	// 超长文件名截断不炸（中文按字符截，别切出乱码）。
	long := strings.Repeat("长", 40)
	got := trayTransferLabel("zh", ProgressDTO{TaskID: "t", Direction: "send", FileName: long, Percent: 1})
	if !strings.Contains(got, "…") || len([]rune(got)) > len([]rune(long))+20 {
		t.Errorf("超长文件名应截断，实际 %q", got)
	}
}

/* ───────────────────────── 一键勿扰 ───────────────────────── */

func TestDndSnoozeArmCancel(t *testing.T) {
	s := &Service{}

	// 未布防：状态为零值。
	if armed, _ := s.dndSnoozeState(); armed {
		t.Fatal("未布防时 dndSnoozeState 不应报生效")
	}

	// 撤防在未布防时也安全（SetReceiveMode 每次手动切换都会调用）。
	s.cancelDndSnooze()
	if armed, _ := s.dndSnoozeState(); armed {
		t.Fatal("撤防后不应报生效")
	}

	// 直接操作记账字段验证状态读回（不真调 SetReceiveMode——那会落盘配置，
	// 完整路径的行为由 runtime 层的集成验证覆盖）。
	s.dndMu.Lock()
	s.dndRestoreFrom = ReceiveModeOnline
	s.dndRestoreAt = time.Now().Add(DndSnoozeDuration)
	s.dndTimer = time.NewTimer(time.Minute)
	s.dndMu.Unlock()
	defer func() {
		s.dndMu.Lock()
		if s.dndTimer != nil {
			s.dndTimer.Stop()
			s.dndTimer = nil
		}
		s.dndMu.Unlock()
	}()

	armed, until := s.dndSnoozeState()
	if !armed {
		t.Fatal("布防后应报生效")
	}
	if remain := time.Until(until); remain <= 0 || remain > DndSnoozeDuration+time.Minute {
		t.Fatalf("恢复点 %v 不在合理范围内", until)
	}

	// 撤防清干净：计时器停、记账归零。
	s.cancelDndSnooze()
	if armed, until := s.dndSnoozeState(); armed || !until.IsZero() {
		t.Fatalf("撤防后应清零，actual armed=%v until=%v", armed, until)
	}
}

func TestDndSnoozeFireGuards(t *testing.T) {
	// 到点恢复的门控：当前不是勿扰时（用户中途手动切走），fire 不应改模式。
	// 裸 Service 的 currentReceiveMode 读零值设置 → online，正合适。
	// fire 内部走 SetReceiveMode（会落盘），重定向配置目录避免碰真实用户配置。
	t.Setenv("YANKDROP_CONFIG_DIR", t.TempDir())
	s := &Service{}
	s.dndMu.Lock()
	s.dndRestoreFrom = ReceiveModeOnline
	s.dndRestoreAt = time.Now().Add(-time.Second)
	s.dndTimer = time.NewTimer(time.Minute) // 非 nil 代表「曾布防」
	s.dndMu.Unlock()

	s.dndSnoozeFire(s.dndGen)

	if got := s.currentReceiveMode(); got != ReceiveModeOnline {
		t.Fatalf("非勿扰态下到点不应改模式，实际 %q", got)
	}
	if armed, _ := s.dndSnoozeState(); armed {
		t.Fatal("fire 后记账应清零")
	}
}

func TestDndSnoozeStaleFireIgnored(t *testing.T) {
	// 代次门控：重新布防后，老计时器的到点回调必须作废——否则一键延长
	// 的瞬间老 fire 并发执行，会把新布防的记账清掉（甚至拉扯模式）。
	t.Setenv("YANKDROP_CONFIG_DIR", t.TempDir())
	s := &Service{}

	s.dndMu.Lock()
	s.dndGen = 2 // 已经历两轮布防；老回调带着 gen=1 迟到
	s.dndRestoreFrom = ReceiveModeInvisible
	s.dndRestoreAt = time.Now().Add(time.Hour)
	s.dndTimer = time.NewTimer(time.Hour)
	s.dndMu.Unlock()
	defer func() {
		s.dndMu.Lock()
		if s.dndTimer != nil {
			s.dndTimer.Stop()
		}
		s.dndMu.Unlock()
	}()

	s.dndSnoozeFire(1) // 迟到的老代次

	if armed, until := s.dndSnoozeState(); !armed {
		t.Fatal("代次不匹配的 fire 不应清掉当前布防")
	} else if remain := time.Until(until); remain <= 0 {
		t.Fatalf("布防记账被迟到回调破坏，until=%v", until)
	}
	if from := func() string {
		s.dndMu.Lock()
		defer s.dndMu.Unlock()
		return s.dndRestoreFrom
	}(); from != ReceiveModeInvisible {
		t.Fatalf("恢复目标不应被迟到回调清空，实际 %q", from)
	}
}

/* ───────────────────────── 更新缓存 ───────────────────────── */

func TestUpdateInfoCache(t *testing.T) {
	s := &Service{}

	// 从没查过：菜单靠第二个返回值区分「没查过」与「查过没更新」。
	if _, ok := s.cachedUpdateInfo(); ok {
		t.Fatal("未检查时不应有缓存")
	}

	s.cacheUpdateInfo(UpdateDTO{CurrentVersion: "0.7.0", Reason: "offline"})
	info, ok := s.cachedUpdateInfo()
	if !ok || info.Reason != "offline" {
		t.Fatalf("缓存应可读回，actual ok=%v info=%+v", ok, info)
	}

	s.cacheUpdateInfo(UpdateDTO{CurrentVersion: "0.7.0", LatestVersion: "0.8.0", HasUpdate: true})
	info, _ = s.cachedUpdateInfo()
	if !info.HasUpdate || info.LatestVersion != "0.8.0" {
		t.Fatalf("最新一次检查应覆盖旧缓存，actual %+v", info)
	}
}
