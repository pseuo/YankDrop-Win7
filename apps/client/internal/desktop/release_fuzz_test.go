package desktop

// compareVersion 的 fuzz：版本号来自服务端元数据（不可信输入）。
// 不变式：结果只可能是 -1/0/1，且比较关系自洽（反对称 + 传递由单测覆盖）。

import "testing"

func FuzzCompareVersion(f *testing.F) {
	f.Add("0.6.2", "0.6.10")
	f.Add("v1.2.3", "1.2.3")
	f.Add("1.2.3.1", "1.2.3")
	f.Add("", "0.0.0")
	f.Add("1.2.x", "1.2.0")
	f.Add("10.0.0.0.0.1", "9.9.9.9.9.9")
	f.Fuzz(func(t *testing.T, a, b string) {
		got := compareVersion(a, b)
		if got != -1 && got != 0 && got != 1 {
			t.Fatalf("compareVersion(%q, %q) = %d，超出 [-1,1]", a, b, got)
		}
		// 反对称：交换参数结果取反（相等时仍相等）
		rev := compareVersion(b, a)
		if rev != -got {
			t.Fatalf("反对称被破坏：cmp(%q,%q)=%d, cmp(%q,%q)=%d", a, b, got, b, a, rev)
		}
	})
}

// 第 4 段必须参与比较：这是旧实现丢段导致「hotfix 永不提示更新」的回归。
func TestCompareVersionFourthSegment(t *testing.T) {
	if compareVersion("1.2.3.1", "1.2.3") != 1 {
		t.Fatal("1.2.3.1 应大于 1.2.3")
	}
	if compareVersion("1.2.3", "1.2.3.1") != -1 {
		t.Fatal("1.2.3 应小于 1.2.3.1")
	}
	if compareVersion("1.2.3.0", "1.2.3") != 0 {
		t.Fatal("缺段按 0 处理，1.2.3.0 == 1.2.3")
	}
	if compareVersion("0.6.2", "0.6.2") != 0 {
		t.Fatal("相同版本应判等")
	}
}
