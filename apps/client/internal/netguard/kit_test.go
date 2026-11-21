package netguard

// SanitizeName 的 fuzz：手机上传的文件名可以是任何东西。
// 不变式：输出是安全的单段文件名，长度有界，仍是合法 UTF-8。
// （随实现一起从 internal/lanshare 迁入。）

import (
	"os"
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
		got := SanitizeName(raw)
		if got == "" {
			return // 全非法时允许为空（调用方会换成默认名）
		}
		if strings.ContainsAny(got, "/\\") {
			t.Fatalf("SanitizeName(%q) = %q 仍含路径分隔符", raw, got)
		}
		if len(got) > MaxNameBytes {
			t.Fatalf("SanitizeName(%q) = %q 超长（%d > %d）", raw, got, len(got), MaxNameBytes)
		}
		if !utf8.ValidString(got) {
			t.Fatalf("SanitizeName(%q) 产出非法 UTF-8：%q", raw, got)
		}
		for _, bad := range []string{"<", ">", ":", `"`, "|", "?", "*", "\x00"} {
			if strings.Contains(got, bad) {
				t.Fatalf("SanitizeName(%q) = %q 含非法字符 %q", raw, got, bad)
			}
		}
		trimmed := strings.Trim(got, " .")
		if trimmed == "" || trimmed == "." || trimmed == ".." {
			t.Fatalf("SanitizeName(%q) = %q 是穿越段或空名", raw, got)
		}
	})
}

func TestReservePartNoCollision(t *testing.T) {
	dir := t.TempDir()
	final1, part1, f1, err := ReservePart(dir, "a.txt")
	if err != nil {
		t.Fatalf("第一次占位失败：%v", err)
	}
	_, _ = f1.WriteString("one")
	final2, part2, f2, err := ReservePart(dir, "a.txt")
	if err != nil {
		t.Fatalf("并发占位失败：%v", err)
	}
	_, _ = f2.WriteString("two")
	if final1 == final2 || part1 == part2 {
		t.Fatalf("两个占位必须互不重叠：%s / %s", final1, final2)
	}
	for _, f := range []*os.File{f1, f2} {
		_ = f.Close()
	}
	for _, p := range []string{part1, part2} {
		if err := os.Remove(p); err != nil {
			t.Fatalf("清理失败：%v", err)
		}
	}
}
