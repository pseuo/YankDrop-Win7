package instance

// 单实例锁与地址文件的回归护栏。
//
// 重点不是「能拿到锁」，而是三件容易写错的事：
//   1. 同一目录的第二次 Acquire 必须**不报错地**失败（已有实例不是错误）；
//   2. 放锁之后必须能再次拿到（崩溃/正常退出都不能留死结）；
//   3. ReadURL 必须把地址文件当不可信输入——它可能被替换成任意外部 URL。

import (
	"net"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestAcquireIsExclusive(t *testing.T) {
	dir := t.TempDir()
	first, ok, err := Acquire(dir)
	if err != nil || !ok {
		t.Fatalf("首次应拿到锁：ok=%v err=%v", ok, err)
	}
	defer first.Release()

	second, ok2, err2 := Acquire(dir)
	if err2 != nil {
		t.Fatalf("已有实例不该报错，实际：%v", err2)
	}
	if ok2 || second != nil {
		t.Fatal("第二次必须拿不到锁")
	}
}

func TestAcquireAfterRelease(t *testing.T) {
	dir := t.TempDir()
	l, ok, err := Acquire(dir)
	if err != nil || !ok {
		t.Fatalf("首次应拿到锁：ok=%v err=%v", ok, err)
	}
	if err := l.Release(); err != nil {
		t.Fatalf("放锁失败：%v", err)
	}
	l2, ok2, err2 := Acquire(dir)
	if err2 != nil || !ok2 {
		t.Fatalf("放锁后应能重新拿到：ok=%v err=%v", ok2, err2)
	}
	_ = l2.Release()
}

func TestReleaseIsIdempotent(t *testing.T) {
	l, ok, err := Acquire(t.TempDir())
	if err != nil || !ok {
		t.Fatalf("应拿到锁：ok=%v err=%v", ok, err)
	}
	_ = l.Release()
	if err := l.Release(); err != nil {
		t.Fatalf("重复放锁不该报错：%v", err)
	}
	var nilLock *Lock
	if err := nilLock.Release(); err != nil {
		t.Fatalf("nil 锁放锁不该报错：%v", err)
	}
}

func TestAcquireRejectsEmptyDir(t *testing.T) {
	if _, _, err := Acquire(""); err == nil {
		t.Fatal("空目录应报错")
	}
}

func TestAcquireCreatesDir(t *testing.T) {
	base := t.TempDir()
	dir := filepath.Join(base, "nested", "cfg")
	l, ok, err := Acquire(dir)
	if err != nil || !ok {
		t.Fatalf("应自动建目录并拿到锁：ok=%v err=%v", ok, err)
	}
	defer l.Release()
	if info, err := os.Stat(dir); err != nil || !info.IsDir() {
		t.Fatalf("配置目录应已创建：%v", err)
	}
}

func TestURLRoundTrip(t *testing.T) {
	dir := t.TempDir()
	want := "http://127.0.0.1:8588"
	if err := WriteURL(dir, want); err != nil {
		t.Fatal(err)
	}
	if got := ReadURL(dir); got != want {
		t.Fatalf("地址往返不符：got %q want %q", got, want)
	}
	// 0600：同机其他账户不该读到界面入口。
	// Windows 不按 POSIX 权限位映射文件 ACL，这里只在类 Unix 上断言。
	if runtime.GOOS != "windows" {
		info, err := os.Stat(filepath.Join(dir, urlFileName))
		if err != nil {
			t.Fatal(err)
		}
		if info.Mode().Perm()&0o077 != 0 {
			t.Fatalf("地址文件权限过宽：%v", info.Mode().Perm())
		}
	}
}

func TestURLMissingReturnsEmpty(t *testing.T) {
	if got := ReadURL(t.TempDir()); got != "" {
		t.Fatalf("没有地址文件时应返回空串，实际 %q", got)
	}
}

func TestClearURL(t *testing.T) {
	dir := t.TempDir()
	if err := WriteURL(dir, "http://127.0.0.1:9000"); err != nil {
		t.Fatal(err)
	}
	ClearURL(dir)
	if got := ReadURL(dir); got != "" {
		t.Fatalf("清理后应为空，实际 %q", got)
	}
	ClearURL(dir) // 幂等
}

// TestReadURLRejectsUntrusted 锁住「地址文件是不可信输入」这条：
// 能写配置目录的恶意程序可以把这里改成任意外部地址，
// 而我们会把它直接交给浏览器。
func TestReadURLRejectsUntrusted(t *testing.T) {
	dir := t.TempDir()
	cases := []string{
		"http://evil.example:8588",            // 非回环
		"https://127.0.0.1:8588",              // 非 http
		"file:///C:/Windows/System32/cmd.exe", // 非 http
		"http://127.0.0.1:8588/?x=1",          // 带查询
		"http://127.0.0.1:8588/#frag",         // 带片段
		"http://user:pass@127.0.0.1:8588",     // 带凭据
		"http://127.0.0.1",                    // 无端口
		"http://127.0.0.1:8588/path",          // 带路径
		"javascript:alert(1)",                 // 完全不是 URL
		"http://[::1]:8588",                   // IPv6 回环：合法，下面单列
	}
	for _, c := range cases {
		if err := os.WriteFile(filepath.Join(dir, urlFileName), []byte(c), 0o600); err != nil {
			t.Fatal(err)
		}
		got := ReadURL(dir)
		want := ""
		if c == "http://[::1]:8588" {
			// IPv6 回环是合法的界面地址（Start 可能绑在 ::1 上）。
			if ip := net.ParseIP("::1"); ip == nil || !ip.IsLoopback() {
				t.Fatal("测试前提不成立")
			}
			want = c
		}
		if got != want {
			t.Errorf("ReadURL(%q) = %q，期望 %q", c, got, want)
		}
	}
}

func TestReadURLRejectsOversized(t *testing.T) {
	dir := t.TempDir()
	big := make([]byte, 400)
	for i := range big {
		big[i] = 'a'
	}
	if err := os.WriteFile(filepath.Join(dir, urlFileName), big, 0o600); err != nil {
		t.Fatal(err)
	}
	if got := ReadURL(dir); got != "" {
		t.Fatalf("超长内容应被拒，实际 %q", got)
	}
}
