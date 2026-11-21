package desktop

// 定时勿扰的单元测试：窗口判定（普通/跨零点/全天/边界/非法时刻）
// 与「生效中拒绝投递」的门控。

import (
	"context"
	"testing"
	"time"

	"github.com/yankdrop/client/internal/transfer"
)

// at 是构造本地时刻的便捷函数（分钟粒度足够，勿扰不关心秒）。
func at(h, m int) time.Time {
	return time.Date(2026, 1, 15, h, m, 0, 0, time.Local)
}

func TestParseClock(t *testing.T) {
	cases := []struct {
		in   string
		want int
		ok   bool
	}{
		{"09:30", 9*60 + 30, true},
		{"00:00", 0, true},
		{"23:59", 23*60 + 59, true},
		{" 07:05 ", 7*60 + 5, true},
		{"7:05", 7*60 + 5, true}, // 单位小时数不补零也认
		{"24:00", 0, false},
		{"07:60", 0, false},
		{"7", 0, false},
		{"", 0, false},
		{":30", 0, false},
		{"07:", 0, false},
		{"ab:cd", 0, false},
	}
	for _, c := range cases {
		got, ok := parseClock(c.in)
		if ok != c.ok || (ok && got != c.want) {
			t.Errorf("parseClock(%q) = %d,%v; want %d,%v", c.in, got, ok, c.want, c.ok)
		}
	}
}

func TestInQuietWindow(t *testing.T) {
	cases := []struct {
		name       string
		start, end string
		h, m       int
		want       bool
	}{
		{"普通窗口内", "09:00", "11:00", 10, 0, true},
		{"开始时刻含边", "09:00", "11:00", 9, 0, true},
		{"结束时刻不含边", "09:00", "11:00", 11, 0, false},
		{"窗口外", "09:00", "11:00", 14, 0, false},
		{"跨零点深夜", "22:30", "07:00", 23, 45, true},
		{"跨零点凌晨", "22:30", "07:00", 3, 0, true},
		{"跨零点白天", "22:30", "07:00", 12, 0, false},
		{"起等终=全天", "22:30", "22:30", 12, 0, true},
		{"起等终=全天边界", "00:00", "00:00", 0, 0, true},
		{"时刻非法", "9pm", "11:00", 10, 0, false},
		{"结束时刻非法", "09:00", "11;30", 10, 0, false},
		{"分钟不补零宽容", "09:00", "11:5", 10, 0, true},
	}
	for _, c := range cases {
		if got := inQuietWindow(at(c.h, c.m), c.start, c.end); got != c.want {
			t.Errorf("%s: inQuietWindow(%02d:%02d, %q..%q) = %v; want %v",
				c.name, c.h, c.m, c.start, c.end, got, c.want)
		}
	}
}

func TestQuietActive(t *testing.T) {
	// 关闭时无论时刻如何都不生效。
	if quietActive(QuietHoursDTO{Enabled: false, Start: "00:00", End: "23:59"}, at(10, 0)) {
		t.Fatal("关闭的定时勿扰不应生效")
	}
	// 启用但时刻非法：宁可失效也不能猜。
	if quietActive(QuietHoursDTO{Enabled: true, Start: "9pm", End: "x"}, at(10, 0)) {
		t.Fatal("非法时刻的定时勿扰不应生效")
	}
	if !quietActive(QuietHoursDTO{Enabled: true, Start: "09:00", End: "11:00"}, at(9, 30)) {
		t.Fatal("窗口内应生效")
	}
}

func TestQuietHoursGate(t *testing.T) {
	// 生效中：在线态 + 窗口内 → DecideFiles 拒绝一切投递（与手动勿扰同一路径）。
	s := &Service{settings: defaultSettings(), peers: map[string]PeerDTO{}}
	s.settings.ReceiveMode = ReceiveModeOnline
	s.settings.QuietHours = QuietHoursDTO{Enabled: true, Start: "00:00", End: "00:00"} // 全天窗口
	opts := s.receiveOptions(t.TempDir())
	if opts.DecideFiles == nil {
		t.Fatal("定时勿扰生效时应挂上自动拒收的 DecideFiles")
	}
	if d := opts.DecideFiles(context.Background(), transfer.Offer{}); d.Accept {
		t.Fatal("定时勿扰生效中的投递应被拒收")
	}

	// 关闭时在线态不挂 DecideFiles（不付 resume await 的来回延迟）。
	s2 := &Service{settings: defaultSettings(), peers: map[string]PeerDTO{}}
	s2.settings.ReceiveMode = ReceiveModeOnline
	opts2 := s2.receiveOptions(t.TempDir())
	if opts2.DecideFiles != nil {
		t.Fatal("未启用勿扰时在线态不应挂 DecideFiles")
	}

	// 隐身态不被定时勿扰稀释：广播行为由 StartReceive 管，投递侧仍在线语义。
	s3 := &Service{settings: defaultSettings(), peers: map[string]PeerDTO{}}
	s3.settings.ReceiveMode = ReceiveModeInvisible
	s3.settings.QuietHours = QuietHoursDTO{Enabled: true, Start: "00:00", End: "00:00"}
	_ = s3 // 隐身的投递侧行为由 StartReceive/receiveOptions 既有分支覆盖，这里只锁「编译语义」
}

func TestValidQuietHours(t *testing.T) {
	if !validQuietHours(QuietHoursDTO{}) {
		t.Fatal("关闭态允许空时刻")
	}
	if validQuietHours(QuietHoursDTO{Enabled: true}) {
		t.Fatal("启用态缺时刻应判非法")
	}
	if validQuietHours(QuietHoursDTO{Enabled: true, Start: "09:00", End: "25:00"}) {
		t.Fatal("非法时刻应判非法")
	}
	if !validQuietHours(QuietHoursDTO{Enabled: true, Start: "22:30", End: "07:00"}) {
		t.Fatal("跨零点合法时段应通过")
	}
}
