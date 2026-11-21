package desktop

// 文件名落盘清洗的测试。
//
// 重点回归的是一个真实故障：截图文件名里带了冒号
// （「截图 11-18 14:33:32.png」），Windows 直接拒绝创建，
// 用户看到的是「文件名语法不正确」，整个截图功能不可用。
// 粘贴图片走的是同一条路（前端拼的名字同样带冒号），一并覆盖。

import (
	"encoding/base64"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestSafeFileNameExt(t *testing.T) {
	cases := []struct {
		in   string
		want string
	}{
		{"截图 11-18 14-33-32.png", "截图 11-18 14-33-32.png"}, // 正常名原样保留
		{"截图 11-18 14:33:32.png", "截图 11-18 14_33_32.png"}, // 冒号 → 下划线
		{"dev:pc*?", "dev_pc__"},
		{"../../.ssh", "ssh"},               // 路径穿越 → 只取末段
		{"C:\\Users\\me\\pc.png", "pc.png"}, // 盘符 + 反斜杠
		{"a/b/c.png", "c.png"},
		{"CON", "_CON"}, // 保留设备名 → 加前缀
		{"con.txt", "_con.txt"},
		{"report. ", "report"}, // 结尾的点与空格会被 Windows 剥掉
		{"  空白  ", "空白"},
		{"", ""},
		{"...", ""},
		{".png", "png"}, // 前导点去掉，与 safeDirName 同一套口径
	}
	for _, c := range cases {
		if got := safeFileNameExt(c.in, ""); got != c.want {
			t.Errorf("safeFileNameExt(%q) = %q, want %q", c.in, got, c.want)
		}
	}
}

// 超长名字只砍主干，扩展名必须留着——
// 扩展名没了，接收端就只能靠内容猜类型了。
func TestSafeFileNameExtKeepsExt(t *testing.T) {
	long := strings.Repeat("长", 300) + ".png"
	got := safeFileNameExt(long, "")
	if !strings.HasSuffix(got, ".png") {
		t.Fatalf("扩展名应保留，得到 %q", got)
	}
	if len([]rune(got)) > 104 {
		t.Fatalf("主干应被截断，得到 %d 个 rune", len([]rune(got)))
	}
}

// 截图文件名里绝不能出现 Windows 非法字符。
func TestShotFileNameIsWindowsSafe(t *testing.T) {
	now := time.Date(2026, 11, 18, 14, 33, 32, 456_000_000, time.Local)
	name := shotFileName(now)

	for _, bad := range []string{":", "*", "?", `"`, "<", ">", "|"} {
		if strings.Contains(name, bad) {
			t.Fatalf("文件名 %q 含非法字符 %q", name, bad)
		}
	}
	if !strings.HasSuffix(name, ".png") {
		t.Fatalf("截图文件名应以 .png 结尾，得到 %q", name)
	}
	if !strings.Contains(name, "14-33-32") {
		t.Fatalf("截图文件名应带时刻，得到 %q", name)
	}
}

// 同一秒内连拍两张，后一张不能把前一张覆盖掉。
func TestShotFileNameUniqueWithinSecond(t *testing.T) {
	base := time.Date(2026, 11, 18, 14, 33, 32, 0, time.Local)
	if shotFileName(base) == shotFileName(base.Add(100*time.Millisecond)) {
		t.Fatal("同一秒内的两张截图应得到不同文件名")
	}
}

// 粘贴图片：名字里带冒号时必须照样落盘成功（真实故障回归）。
func TestSaveImageFileWithColonName(t *testing.T) {
	const png1x1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="
	b64 := base64.StdEncoding.EncodeToString([]byte(png1x1))

	s := &Service{}
	dto, err := s.SaveImageFile("截图 11-18 14:33:32.png", b64)
	if err != nil {
		t.Fatalf("带冒号的名字应能落盘：%v", err)
	}
	defer func() { _ = os.Remove(dto.Path) }()

	if strings.Contains(dto.Name, ":") {
		t.Fatalf("文件名仍含冒号：%q", dto.Name)
	}
	if _, err := os.Stat(dto.Path); err != nil {
		t.Fatalf("截图应真实落盘：%v", err)
	}
	if filepath.Base(dto.Path) != dto.Name {
		t.Fatalf("返回的显示名与实际文件名不一致：%q vs %q", dto.Name, filepath.Base(dto.Path))
	}
}
