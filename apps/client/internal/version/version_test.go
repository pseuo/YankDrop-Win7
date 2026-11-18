package version

import "testing"

// Version 的格式约束：三段数字、不带 v 前缀。
// compareVersion（desktop）与 mDNS 广播都假设这个形状。
func TestVersionFormat(t *testing.T) {
	if Version == "" {
		t.Fatal("Version 不能为空")
	}
	if Version[0] == 'v' {
		t.Fatalf("Version 不应带 v 前缀（展示层负责）：%q", Version)
	}
	seg := 0
	for i := 0; i < len(Version); i++ {
		switch {
		case Version[i] == '.':
			seg++
		case Version[i] < '0' || Version[i] > '9':
			t.Fatalf("Version 含非数字段：%q", Version)
		}
	}
	if seg != 2 {
		t.Fatalf("Version 应为三段数字（x.y.z），实际段数 %d：%q", seg+1, Version)
	}
}
