package desktop

// 定时发送的持久化与生命周期测试。
// t.Setenv("APPDATA", t.TempDir()) 重定向存储（与 history/quota 测试同一手法），
// 避免污染真实配置目录。

import (
	"path/filepath"
	"testing"
	"time"

	"github.com/yankdrop/client/internal/logging"
)

func TestScheduledSendLifecycle(t *testing.T) {
	t.Setenv("APPDATA", t.TempDir())
	t.Cleanup(logging.Close) // NewService 会打开日志句柄，Windows 上不关清不掉 TempDir
	svc := NewService()

	// 文件不必真实存在：形状校验不 stat，到点发送失败会落成 failed 任务。
	f := FileDTO{Name: "a.txt", Path: filepath.Join(t.TempDir(), "a.txt"), Size: 10}

	/* ── 形状校验 ── */
	if _, err := svc.ScheduleSend(time.Now().Unix()-1, []string{"127.0.0.1:1"}, []FileDTO{f}, "", nil); err == nil {
		t.Fatal("过去时刻应被拒绝")
	}
	if _, err := svc.ScheduleSend(time.Now().Unix()+60, nil, []FileDTO{f}, "", nil); err == nil {
		t.Fatal("缺少目标应被拒绝")
	}
	if _, err := svc.ScheduleSend(time.Now().Unix()+60, []string{"127.0.0.1:1"}, nil, "", nil); err == nil {
		t.Fatal("缺少文件应被拒绝")
	}

	/* ── 取消：pending → canceled，到点不再触发 ── */
	id, err := svc.ScheduleSend(time.Now().Unix()+1, []string{"127.0.0.1:1"}, []FileDTO{f}, "备注", nil)
	if err != nil {
		t.Fatalf("排程失败：%v", err)
	}
	if !svc.CancelScheduledSend(id) {
		t.Fatal("取消 pending 任务应成功")
	}
	if svc.CancelScheduledSend(id) {
		t.Fatal("取消终态任务应返回 false")
	}
	list := svc.ListScheduledSends()
	if len(list) != 1 || list[0].State != "canceled" {
		t.Fatalf("任务应落成 canceled：%+v", list)
	}

	/* ── 到点发送失败 → failed + 原因 ── */
	id2, err := svc.ScheduleSend(time.Now().Unix()+1, []string{"127.0.0.1:1"}, []FileDTO{f}, "", nil)
	if err != nil {
		t.Fatalf("排程失败：%v", err)
	}
	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		st := svc.ListScheduledSends()
		var cur *ScheduledSendDTO
		for i := range st {
			if st[i].ID == id2 {
				cur = &st[i]
			}
		}
		if cur != nil && cur.State != "pending" {
			if cur.State != "failed" {
				t.Fatalf("死地址发送应落成 failed：%+v", cur)
			}
			if cur.Error == "" {
				t.Fatal("failed 任务应带原因")
			}
			break
		}
		time.Sleep(100 * time.Millisecond)
		if time.Now().After(deadline) {
			t.Fatal("任务迟迟没有到点执行")
		}
	}
}

func TestScheduledStartupRecovery(t *testing.T) {
	t.Setenv("APPDATA", t.TempDir())
	t.Cleanup(logging.Close)
	svc := NewService()

	// 预置三种状态的任务：未来 / 刚错过（补发）/ 错过太久（过期）。
	// 文件路径不真实存在没关系——到点发送必然失败，测试只看终态流转。
	ghost := []FileDTO{{Name: "a.txt", Path: filepath.Join(t.TempDir(), "a.txt"), Size: 10}}
	now := time.Now().Unix()
	future := ScheduledSendDTO{ID: "sch-future", At: now + 3600, Addrs: []string{"127.0.0.1:1"},
		Files: ghost, CreatedAt: now, State: "pending"}
	missed := ScheduledSendDTO{ID: "sch-missed", At: now - 300, Addrs: []string{"127.0.0.1:1"},
		Files: ghost, CreatedAt: now - 600, State: "pending"}
	expired := ScheduledSendDTO{ID: "sch-old", At: now - 7200, Addrs: []string{"127.0.0.1:1"},
		Files: ghost, CreatedAt: now - 8000, State: "pending"}
	scheduledMu.Lock()
	saveScheduled([]ScheduledSendDTO{future, missed, expired})
	scheduledMu.Unlock()

	svc.armScheduledOnStartup()

	deadline := time.Now().Add(12 * time.Second)
	var got map[string]ScheduledSendDTO
	for time.Now().Before(deadline) {
		got = map[string]ScheduledSendDTO{}
		for _, tsk := range svc.ListScheduledSends() {
			got[tsk.ID] = tsk
		}
		if got["sch-old"].State == "expired" && got["sch-missed"].State != "pending" {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if got["sch-future"].State != "pending" {
		t.Fatalf("未来任务应保持 pending：%+v", got["sch-future"])
	}
	if got["sch-old"].State != "expired" {
		t.Fatalf("错过超过 1h 的任务应标 expired：%+v", got["sch-old"])
	}
	if got["sch-missed"].State == "pending" {
		t.Fatalf("容忍窗内错过的任务应已补发（死地址 → failed）：%+v", got["sch-missed"])
	}
	if got["sch-missed"].State != "failed" {
		t.Fatalf("补发结果应为 failed（死地址）：%+v", got["sch-missed"])
	}
}

func TestScheduledCleanupDone(t *testing.T) {
	t.Setenv("APPDATA", t.TempDir())
	t.Cleanup(logging.Close)
	now := time.Now().Unix()
	old := time.Now().Add(-8 * 24 * time.Hour).Unix()
	scheduledMu.Lock()
	saveScheduled([]ScheduledSendDTO{
		{ID: "sch-1", At: now + 60, CreatedAt: now, State: "pending"},
		{ID: "sch-2", At: old, CreatedAt: old, State: "sent"},
		{ID: "sch-3", At: old, CreatedAt: old, State: "pending"},
	})
	scheduledMu.Unlock()
	cleanupScheduledDone()
	list := loadScheduled()
	if len(list) != 2 {
		t.Fatalf("7 天前的终态任务应被清理，剩 2 条：%+v", list)
	}
	for _, tsk := range list {
		if tsk.ID == "sch-2" {
			t.Fatal("终态旧任务应被清掉")
		}
	}
}
