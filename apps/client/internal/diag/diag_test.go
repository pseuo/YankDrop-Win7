package diag

// 自检逻辑的测试。
//
// 网络项（mDNS / 端口试绑）在单测里一律跳过：CI 没有组播，
// 端口可用性也不该决定测试结果。这里锁的是**只读与判定语义**：
//  1. Run 不写配置、不留文件（探针写完就删）；
//  2. fail 才让 Failed() 为真，warn 不影响退出码；
//  3. 配置目录不可写必须报 fail，而不是静默跳过。

import (
	"os"
	"path/filepath"

	"testing"

	"github.com/yankdrop/client/internal/update"
)

func TestRunOfflineProducesChecks(t *testing.T) {
	t.Setenv("YANKDROP_CONFIG_DIR", t.TempDir())
	rep := Run(Options{SkipNetwork: true})
	if len(rep.Checks) == 0 {
		t.Fatal("应至少产出一项检查")
	}
	names := map[string]bool{}
	for _, c := range rep.Checks {
		names[c.Name] = true
		if c.Status != StatusOK && c.Status != StatusWarn && c.Status != StatusFail {
			t.Errorf("非法状态 %q（检查 %q）", c.Status, c.Name)
		}
		if c.Detail == "" {
			t.Errorf("检查 %q 没有说明文字", c.Name)
		}
	}
	for _, want := range []string{"配置目录", "接收目录", "日志目录", "运行中的实例"} {
		if !names[want] {
			t.Errorf("缺少检查项 %q", want)
		}
	}
}

func TestRunOfflineSkipsNetworkChecks(t *testing.T) {
	t.Setenv("YANKDROP_CONFIG_DIR", t.TempDir())
	rep := Run(Options{SkipNetwork: true})
	for _, c := range rep.Checks {
		switch c.Name {
		case "接收端口（QUIC）", "本地界面端口", "设备发现（mDNS）", "本机局域网地址":
			t.Errorf("--offline 不该跑网络检查 %q", c.Name)
		}
	}
}

// TestRunLeavesNoTrace 是「只读」这条约束的护栏：
// 自检不能留下探针文件，也不能创建配置目录之外的东西。
func TestRunLeavesNoTrace(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("YANKDROP_CONFIG_DIR", dir)
	_ = Run(Options{SkipNetwork: true})

	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if e.Name() == ".doctor-probe" {
			t.Fatal("自检留下了探针文件")
		}
	}
}

func TestConfigDirUnwritableIsFail(t *testing.T) {
	// 把一个普通文件当成父目录：MkdirAll 在任何平台上都必然失败
	// （Windows 上是 "cannot find the path specified"，Unix 上是 ENOTDIR）。
	// 这比构造「只读目录」可靠——后者在 Windows 上要动 ACL。
	base := t.TempDir()
	blocker := filepath.Join(base, "not-a-dir")
	if err := os.WriteFile(blocker, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("YANKDROP_CONFIG_DIR", filepath.Join(blocker, "cfg"))
	rep := Run(Options{SkipNetwork: true})
	var found bool
	for _, c := range rep.Checks {
		if c.Name == "配置目录" {
			found = true
			if c.Status != StatusFail {
				t.Fatalf("配置目录不可用时应为 fail，实际 %q（%s）", c.Status, c.Detail)
			}
			if c.Hint == "" {
				t.Error("fail 项应给出修复建议")
			}
		}
	}
	if !found {
		t.Fatal("缺少配置目录检查")
	}
	if !rep.Failed() {
		t.Fatal("有 fail 项时 Failed() 必须为真")
	}
}

func TestWarningsDoNotFail(t *testing.T) {
	rep := Report{Checks: []Check{{Name: "x", Status: StatusWarn}, {Name: "y", Status: StatusOK}}}
	if rep.Failed() {
		t.Fatal("只有 warn 时 Failed() 应为假（退出码保持 0）")
	}
	if rep.Warnings() != 1 {
		t.Fatalf("Warnings() = %d，期望 1", rep.Warnings())
	}
}

func TestFailedDetection(t *testing.T) {
	rep := Report{Checks: []Check{{Status: StatusOK}, {Status: StatusFail}}}
	if !rep.Failed() {
		t.Fatal("有 fail 项时 Failed() 必须为真")
	}
}

// TestVersionCheckFlagsMissingPubkey 锁住「开发构建不假装能验签」：
// 没注入公钥时版本项必须是 warn，且说明里点明这一点。
func TestVersionCheckFlagsMissingPubkey(t *testing.T) {
	old := update.PublicKeys
	update.PublicKeys = ""
	t.Cleanup(func() { update.PublicKeys = old })

	c := checkVersion()
	if c.Status != StatusWarn {
		t.Fatalf("无公钥时应为 warn，实际 %q", c.Status)
	}
	if c.Hint == "" {
		t.Fatal("应说明 update --check 不验签")
	}
}

func TestPlatformLineNotEmpty(t *testing.T) {
	if PlatformLine() == "" {
		t.Fatal("平台行不该为空")
	}
}
