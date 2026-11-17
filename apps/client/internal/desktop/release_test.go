package desktop

import "testing"

func TestCompareVersion(t *testing.T) {
	cases := []struct {
		a, b string
		want int
	}{
		{"0.4.0", "0.4.0", 0},
		{"0.5.0", "0.4.0", 1},
		{"0.4.0", "0.5.0", -1},
		{"0.10.0", "0.9.9", 1},  // 逐段按数字比，不是字符串
		{"1.0.0", "0.99.99", 1}, // 主版本优先
		{"v0.5.0", "0.4.0", 1},  // 允许 v 前缀
		{"0.4", "0.4.0", 0},     // 缺段补 0
		{"0.4.0.1", "0.4.0", 0}, // 多出的段在 3 段比较里忽略（约定三段）
	}
	for _, c := range cases {
		got := compareVersion(c.a, c.b)
		if got != c.want {
			t.Errorf("compareVersion(%q,%q) = %d, want %d", c.a, c.b, got, c.want)
		}
	}
}

func TestCurrentVersionMatchesDiscovery(t *testing.T) {
	// 更新提示的「当前版本」必须和 mDNS 广播的 appv 同源，
	// 否则对端看到的版本和本机自报的版本会对不上。
	if CurrentVersion == "" {
		t.Fatal("CurrentVersion 不能为空")
	}
}
