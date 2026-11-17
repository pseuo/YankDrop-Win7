package desktop

import "testing"

func TestSafeDirName(t *testing.T) {
	cases := []struct {
		in   string
		want string
	}{
		{"张三的MacBook", "张三的MacBook"},
		{"  office-pc  ", "office-pc"},
		{"../../.ssh", "ssh"},                  // 路径穿越 → 只取末段，再去掉前导点
		{"C:\\Users\\me\\pc", "pc"},            // 盘符 + 反斜杠
		{"a/b/c", "c"},
		{"dev:pc*?", "dev_pc__"},                // Windows 非法字符逐个替换
		{"", ""},
		{"...", ""}, // 纯点段被清空
	}
	for _, c := range cases {
		if got := safeDirName(c.in); got != c.want {
			t.Errorf("safeDirName(%q) = %q, want %q", c.in, got, c.want)
		}
	}
}

// 超长名字按 rune 截断，不能劈开汉字产生乱码。
func TestSafeDirNameTruncatesByRune(t *testing.T) {
	long := "一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十"
	got := safeDirName(long)
	if len([]rune(got)) != 40 {
		t.Fatalf("应截到 40 个 rune，得到 %d：%q", len([]rune(got)), got)
	}
}
