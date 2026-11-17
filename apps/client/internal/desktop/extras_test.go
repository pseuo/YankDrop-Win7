package desktop

import (
	"strings"
	"testing"
	"time"
)

// TestCodedErrorProtocol 钉住「yd:code|detail」这个前后端约定。
// 前端 errText() 用 /yd:([a-z0-9-]+)(?:\|([\s\S]*))?/ 解析，改格式等于改协议。
func TestCodedErrorProtocol(t *testing.T) {
	if got := errCode(ErrCodeBusy).Error(); got != "yd:busy" {
		t.Fatalf("裸错误码格式变了：%q", got)
	}
	withDetail := errCodeDetail(ErrCodeConnFailed, "dial udp 192.168.1.9:45888: timeout")
	if !strings.HasPrefix(withDetail.Error(), "yd:conn-failed|") {
		t.Fatalf("带细节的错误应以码+竖线开头：%q", withDetail)
	}
	if codeOf(withDetail) != ErrCodeConnFailed {
		t.Fatalf("codeOf 解析错了：%q", codeOf(withDetail))
	}
	if codeOf(errCode(ErrCodeNoTarget)) != ErrCodeNoTarget {
		t.Fatal("codeOf 对裸码失效")
	}
}

// TestBookmarkRoundTrip 覆盖地址簿的增/查/删，以及「重复添加只更新时间」。
//
// 用临时 APPDATA：默认落点是真实用户配置目录，测试不能污染它。
func TestBookmarkRoundTrip(t *testing.T) {
	t.Setenv("APPDATA", t.TempDir())

	s := &Service{}
	addr := "192.168.1.42:45888"
	if err := s.BookmarkAddr(addr, "会议室", "ABCDEF"); err != nil {
		t.Fatalf("写入失败：%v", err)
	}
	// 第二次只更新名字，不该产生重复条目。
	time.Sleep(10 * time.Millisecond)
	if err := s.BookmarkAddr(addr, "会议室 · 投影", ""); err != nil {
		t.Fatalf("更新失败：%v", err)
	}
	list := s.ListBookmarks()
	if len(list) != 1 {
		t.Fatalf("应只有 1 条，实际 %d", len(list))
	}
	if list[0].Name != "会议室 · 投影" {
		t.Fatalf("名字没更新：%q", list[0].Name)
	}
	if list[0].Fingerprint != "abcdef" {
		t.Fatalf("指纹应被小写保存：%q", list[0].Fingerprint)
	}

	// 手动直连靠它做 TOFU：能按地址取回指纹。
	if fp := peekBookmarkFingerprint(addr); fp != "abcdef" {
		t.Fatalf("TOFU 指纹取不回来：%q", fp)
	}

	if err := s.RemoveBookmark(addr); err != nil {
		t.Fatalf("删除失败：%v", err)
	}
	if len(s.ListBookmarks()) != 0 {
		t.Fatal("删除后仍有条目")
	}
}

// TestCSVEscape 覆盖导出记录时最容易踩的三种情况。
func TestCSVEscape(t *testing.T) {
	cases := map[string]string{
		"plain":       "plain",
		"a,b":         `"a,b"`,
		`say "hi"`:    `"say ""hi"""`,
		"line\nbreak": `"line` + "\n" + `break"`,
		"":            "",
		"中文文件名.zip":   "中文文件名.zip",
	}
	for in, want := range cases {
		if got := csvEscape(in); got != want {
			t.Errorf("csvEscape(%q) = %q，期望 %q", in, got, want)
		}
	}
}
