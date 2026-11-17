package transfer

import (
	"os"
	"path/filepath"
	"testing"
)

// findDuplicateByContent 只认「大小 + 摘要」都吻合、且不是 .ydpart / 非本次目标的已有文件。
func TestFindDuplicateByContent(t *testing.T) {
	dir := t.TempDir()

	_, sum := makeFile(t, dir, "report.pdf", 2048, 11)           // 目标内容
	makeFile(t, dir, "other.pdf", 2048, 99)                     // 同大小、不同内容 → 不能命中
	makeFile(t, dir, "short.pdf", 1024, 11)                     // 不同大小 → 不能命中
	makeFile(t, dir, "stale.pdf"+partSuffix, 2048, 11)          // 同内容但是临时文件 → 不能命中

	// 命中那份内容相同的正式文件
	got := findDuplicateByContent(dir, "", 2048, sum)
	want := filepath.Join(dir, "report.pdf")
	if got != want {
		t.Fatalf("应命中 %q，得到 %q", want, got)
	}

	// 排除本次目标：即使内容相同（续传场景），也不能把自己当重复项
	if got := findDuplicateByContent(dir, want, 2048, sum); got != "" {
		t.Fatalf("排除本次目标后不应命中，得到 %q", got)
	}

	// 摘要不匹配时空串
	if got := findDuplicateByContent(dir, "", 2048, "deadbeef"); got != "" {
		t.Fatalf("摘要不匹配应返回空，得到 %q", got)
	}
}

// findDuplicateByContent 对空摘要直接短路，不做任何磁盘扫描（未算摘要时不能盲目去重）。
func TestFindDuplicateByContentEmptySum(t *testing.T) {
	dir := t.TempDir()
	makeFile(t, dir, "a.bin", 16, 1)
	if got := findDuplicateByContent(dir, "", 16, ""); got != "" {
		t.Fatalf("空摘要应返回空，得到 %q", got)
	}
}

// findDuplicateByContent 必须跳过子目录，不递归——内容去重只针对收件目录顶层的落盘文件。
func TestFindDuplicateSkipsDirs(t *testing.T) {
	dir := t.TempDir()
	sub := filepath.Join(dir, "sub")
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	_, sum := makeFile(t, sub, "nested.bin", 64, 3)
	if got := findDuplicateByContent(dir, "", 64, sum); got != "" {
		t.Fatalf("不应递归进子目录，得到 %q", got)
	}
}
