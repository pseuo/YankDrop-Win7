package main

import (
	"strings"
	"testing"

	"github.com/yankdrop/client/internal/transfer"
)

/**
 * 命令行端的解析测试。
 *
 * 这些函数看起来都是「小工具」，但每一件都直接影响「用户以为做了什么」
 * 与「程序真的做了什么」是否一致：
 * 策略解析错了会把「覆盖」当成「改名」（安全语义被悄悄改掉），
 * 地址解析错了会把设备名当成 IP:端口（连不上还看不出原因）。
 */

// TestParseConflictPolicy 认不出来的策略必须报错，不能静默退回默认。
func TestRecvRejectsExtraDestinations(t *testing.T) {
	err := cmdRecv([]string{"first", "second"})
	if err == nil || !strings.Contains(err.Error(), "最多接受一个目标目录") {
		t.Fatalf("多余位置参数应清晰报错，实际：%v", err)
	}
}

func TestParseConflictPolicy(t *testing.T) {
	cases := []struct {
		in   string
		want transfer.ConflictPolicy
	}{
		{"", transfer.ConflictRename},
		{"rename", transfer.ConflictRename},
		{"RENAME", transfer.ConflictRename},
		{" overwrite ", transfer.ConflictOverwrite},
		{"skip", transfer.ConflictSkip},
	}
	for _, c := range cases {
		got, err := parseConflictPolicy(c.in)
		if err != nil {
			t.Errorf("「%q」不该报错：%v", c.in, err)
			continue
		}
		if got != c.want {
			t.Errorf("「%q」应解析成 %q，实际 %q", c.in, c.want, got)
		}
	}
	for _, bad := range []string{"overwrite2", "删除", "yes"} {
		if _, err := parseConflictPolicy(bad); err == nil {
			t.Errorf("「%q」应报错而不是静默退回默认", bad)
		}
	}
}

/**
 * TestParseAddr 地址解析要和前端的 util.js parseAddr 对齐。
 *
 * 用户粘来的往往不是光秃秃的 "ip:port"，而是对方「复制连接信息」里的
 * 一整段文本；认不出来就会退回去按设备名找——那是完全不同的另一台机器。
 */
func TestParseAddr(t *testing.T) {
	cases := []struct {
		in   string
		want string
	}{
		{"192.168.1.20:49657", "192.168.1.20:49657"},
		{"  192.168.1.20:49657  ", "192.168.1.20:49657"},
		{"192.168.1.20：49657", "192.168.1.20:49657"},   // 全角冒号
		{"192.168.1.20 : 49657", "192.168.1.20:49657"}, // 冒号前后有空格
		{"192.168.1.20:49657\n（YankDrop 接收地址 · 设备名：power）", "192.168.1.20:49657"},
		{"host.local:1234", "host.local:1234"},
		{"[fe80::1]:9000", "[fe80::1]:9000"},
		{"", ""},
		{"power", ""},              // 设备名不是地址
		{"192.168.1.20", ""},       // 没有端口
		{"192.168.1.20:99999", ""}, // 端口越界
		{"192.168.1.20:abc", ""},   // 端口不是数字
	}
	for _, c := range cases {
		if got := parseAddr(c.in); got != c.want {
			t.Errorf("parseAddr(%q) = %q，期望 %q", c.in, got, c.want)
		}
	}
}

// TestNormalizeRaw 全角标点与零宽字符要规整掉。
func TestNormalizeRaw(t *testing.T) {
	got := normalizeRaw("  192.168.1.20：49657​  ")
	if got != "192.168.1.20:49657" {
		t.Errorf("规整结果不对：%q", got)
	}
}

// TestIsValidHost 主机部分的校验。
func TestIsValidHost(t *testing.T) {
	for _, ok := range []string{"192.168.1.1", "10.0.0.255", "host", "a-b.c", "fe80::1", "2001:db8::1234", "node9.example2.com"} {
		if !isValidHost(ok) {
			t.Errorf("「%q」应被认成合法主机", ok)
		}
	}
	for _, bad := range []string{"", "256.1.1.1", "1.2.3", "ho st", "a/b"} {
		if isValidHost(bad) {
			t.Errorf("「%q」不该被认成合法主机", bad)
		}
	}
}
