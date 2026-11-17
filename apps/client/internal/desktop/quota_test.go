package desktop

import (
	"strings"
	"testing"
	"time"
)

/*
 * 每日额度用尽时必须是「明确拒收」，不能退化成「不限」。
 *
 * 这是上一版真实存在的漏洞：remain 算到 0 之后写进 MaxBytes，而 MaxBytes 的
 * 0 在协议里表示「不限」——配额打开、额度用尽，实际却什么都能收，而且界面上
 * 没有任何异常可看。这个用例把三种情况都钉住。
 */
func TestDailyQuotaRejectsWhenExhausted(t *testing.T) {
	t.Setenv("APPDATA", t.TempDir())

	// 今天已经收了 5 MB。
	if err := appendHistory(HistoryDTO{
		Time: time.Now().Unix(), Direction: "recv", Peer: "peer",
		FileName: "old.bin", FileCount: 1, TotalBytes: 5 << 20, OK: true,
	}); err != nil {
		t.Fatalf("写历史失败：%v", err)
	}

	dest := t.TempDir()

	// ① 额度 1 MB，已用 5 MB → 必须拒收。
	s := &Service{}
	s.settings.DailyQuotaMB = 1
	opts := s.receiveOptions(dest)
	if opts.RejectReason == "" {
		t.Fatal("额度已用尽却给了空拒绝理由——配额又变成摆设了")
	}
	if !strings.Contains(opts.RejectReason, "额度") {
		t.Fatalf("拒收理由应是「额度用尽」，实际：%q", opts.RejectReason)
	}
	// 兜底：即使拒收帧没送到，也不能真把文件写进来。
	if opts.MaxBytes != 1 {
		t.Fatalf("拒收时 MaxBytes 应为 1（兜底不落盘），实际 %d", opts.MaxBytes)
	}

	// ② 额度 10 MB，已用 5 MB → 放行，但上限压到剩余的 5 MB。
	s.settings.DailyQuotaMB = 10
	opts = s.receiveOptions(dest)
	if opts.RejectReason != "" {
		t.Fatalf("还有额度却拒收：%q", opts.RejectReason)
	}
	if opts.MaxBytes != 5<<20 {
		t.Fatalf("单批上限应压到剩余 5 MB，实际 %d", opts.MaxBytes)
	}

	// ③ 配额关闭（0）→ 不设限，也不拒收。
	s.settings.DailyQuotaMB = 0
	opts = s.receiveOptions(dest)
	if opts.RejectReason != "" || opts.MaxBytes != 0 {
		t.Fatalf("关掉配额后不该限制：reason=%q max=%d", opts.RejectReason, opts.MaxBytes)
	}
}

// TestReceiveOptionsKeepsSingleBatchLimit 保证「单批上限」与「每日额度」取更严的那个。
func TestReceiveOptionsKeepsSingleBatchLimit(t *testing.T) {
	t.Setenv("APPDATA", t.TempDir())

	s := &Service{}
	s.settings.MaxReceiveMB = 3
	s.settings.DailyQuotaMB = 100
	opts := s.receiveOptions(t.TempDir())
	if opts.MaxBytes != 3<<20 {
		t.Fatalf("单批上限更严时应取它，实际 %d", opts.MaxBytes)
	}
}
