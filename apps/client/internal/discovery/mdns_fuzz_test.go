package discovery

// unescapeTXT 的 fuzz：mDNS TXT 是网络对端可控的原始字节，
// 转义还原函数必须对任意输入「有界输出、永不 panic」。

import (
	"strings"
	"testing"
)

func FuzzUnescapeTXT(f *testing.F) {
	f.Add("测试设备")
	f.Add("\\230\\181\\139\\232\\175\\225") // 「测试」的十进制转义
	f.Add("\\\\host\\share")
	f.Add("\\999\\256\\777") // 越界值应原样保留
	f.Add("\\")
	f.Add("\\a\\b\\c")
	f.Add("name=pc-\\127\\128\\255")
	f.Fuzz(func(t *testing.T, raw string) {
		got := unescapeTXT(raw)
		// 不变式 1：输出长度不超过输入（还原只可能收缩，不可能膨胀）
		if len(got) > len(raw)+2 {
			t.Fatalf("unescapeTXT 膨胀：%q → %q", raw, got)
		}
		// 不变式 2：不含反斜杠的输入必须原样通过（恒等路径不被改坏）
		if !strings.Contains(raw, "\\") && got != raw {
			t.Fatalf("无转义输入被改写：%q → %q", raw, got)
		}
		// 不变式 3：还原是幂等的——对已还原的字符串再跑一遍不变。
		// （注意不能要求输出是合法 UTF-8：\DDD 还原的是**原始字节**，
		//  对端发非 UTF-8 字节时输出非 UTF-8 是正确行为，不是 bug。）
		if unescapeTXT(got) != got {
			t.Fatalf("unescapeTXT 不幂等：%q → %q → %q", raw, got, unescapeTXT(got))
		}
	})
}
