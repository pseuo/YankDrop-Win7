package lanshare

// sanitizeName 的 fuzz：手机上传的文件名可以是任何东西。
// 不变式：输出是安全的单段文件名，长度有界，仍是合法 UTF-8。

import (
	"strings"
	"testing"
	"unicode/utf8"
)

func FuzzSanitizeName(f *testing.F) {
	f.Add("../../etc/passwd")
	f.Add("照片 2026-11-18.jpg")
	f.Add(strings.Repeat("中", 300))
	f.Add("a/b/c/d.txt")
	f.Add("..")
	f.Add("NUL\x00byte.png")
	f.Add("报告：最终版|2026.docx")
	f.Add(strings.Repeat("e😀", 200))
	f.Fuzz(func(t *testing.T, raw string) {
		got := sanitizeName(raw)
		if got == "" {
			return // 全非法时允许为空（调用方会换成默认名）
		}
		if strings.ContainsAny(got, "/\\") {
			t.Fatalf("sanitizeName(%q) = %q 仍含路径分隔符", raw, got)
		}
		if len(got) > maxNameBytes {
			t.Fatalf("sanitizeName(%q) = %q 超长（%d > %d）", raw, got, len(got), maxNameBytes)
		}
		if !utf8.ValidString(got) {
			t.Fatalf("sanitizeName(%q) 产出非法 UTF-8：%q", raw, got)
		}
		for _, bad := range []string{"<", ">", ":", `"`, "|", "?", "*", "\x00"} {
			if strings.Contains(got, bad) {
				t.Fatalf("sanitizeName(%q) = %q 含非法字符 %q", raw, got, bad)
			}
		}
		trimmed := strings.Trim(got, " .")
		if trimmed == "" || trimmed == "." || trimmed == ".." {
			t.Fatalf("sanitizeName(%q) = %q 是穿越段或空名", raw, got)
		}
	})
}
