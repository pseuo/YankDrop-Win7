package pat

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

/**
 * 这些用例只测「形状校验 + 落盘」这两件事。
 *
 * 不测「令牌是否有效」：那需要联网，属于集成测试的范畴（见 scripts/pat-cli-test.mjs）。
 * 而形状校验恰恰是最容易写错、也最容易让用户卡住的一层——
 * 一个复制漏了几位的令牌，报「网络错误」和报「令牌太短」是两种完全不同的体验。
 */

func TestValidate(t *testing.T) {
	good := Prefix + strings.Repeat("a", 64)

	cases := []struct {
		name    string
		input   string
		wantErr string
	}{
		{"正常令牌", good, ""},
		{"前后空白被 trim", "  " + good + "\n", ""},
		{"空串", "", "令牌为空"},
		{"只有空白", "   ", "令牌为空"},
		{"缺前缀", strings.Repeat("a", 64), "应该以 " + Prefix + " 开头"},
		{"前缀错", "pat_" + strings.Repeat("a", 64), "应该以 " + Prefix + " 开头"},
		{"太短", Prefix + "abc", "太短"},
	}

	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got, err := validate(c.input)
			if c.wantErr == "" {
				if err != nil {
					t.Fatalf("期望通过，实际报错：%v", err)
				}
				if got != strings.TrimSpace(c.input) {
					t.Fatalf("期望 %q，实际 %q", strings.TrimSpace(c.input), got)
				}
				return
			}
			if err == nil {
				t.Fatalf("期望报错（%s），实际通过", c.wantErr)
			}
			if !strings.Contains(err.Error(), c.wantErr) {
				t.Fatalf("期望错误里含 %q，实际 %q", c.wantErr, err.Error())
			}
		})
	}
}

func TestSaveAndLoad(t *testing.T) {
	dir := t.TempDir()
	store := Store{Path: filepath.Join(dir, "yankdrop", "token")}

	// 未配置时应回 ErrNoToken（而不是某个包装过的错误：
	// 调用方要能靠 errors.Is 判断「是没配，还是读失败」）
	if _, err := store.Load(); err == nil {
		t.Fatal("期望 ErrNoToken，实际 nil")
	} else if !strings.Contains(err.Error(), "还没有配置") {
		t.Fatalf("期望 ErrNoToken 的文案，实际 %q", err.Error())
	}

	token := Prefix + strings.Repeat("b", 64)
	if err := store.Save(token); err != nil {
		t.Fatalf("保存失败：%v", err)
	}

	got, err := store.Load()
	if err != nil {
		t.Fatalf("读回失败：%v", err)
	}
	if got != token {
		t.Fatalf("读回不一致：期望 %q，实际 %q", token, got)
	}

	/*
	 * 权限必须是 0600。
	 *
	 * Windows 上跳过：NTFS 不走 POSIX 权限位，os.Chmod 只影响只读标志，
	 * 断言它等于 0600 会得到一个「在 Linux CI 上绿、在开发机上红」的用例。
	 * 真正的隔离来自 %APPDATA% 本身的 ACL，这一点在 ensureFileMode 里写明了。
	 */
	if runtime.GOOS != "windows" {
		info, err := os.Stat(store.Path)
		if err != nil {
			t.Fatalf("stat 失败：%v", err)
		}
		if mode := info.Mode().Perm(); mode != 0o600 {
			t.Fatalf("权限应为 0600，实际 %o", mode)
		}
	}
}

func TestEnvOverridesFile(t *testing.T) {
	dir := t.TempDir()
	store := Store{Path: filepath.Join(dir, "token")}

	fileToken := Prefix + strings.Repeat("c", 64)
	if err := store.Save(fileToken); err != nil {
		t.Fatalf("保存失败：%v", err)
	}

	envToken := Prefix + strings.Repeat("d", 64)
	t.Setenv(EnvToken, envToken)

	got, err := store.Load()
	if err != nil {
		t.Fatalf("读回失败：%v", err)
	}
	// 环境变量压过磁盘：`YANKDROP_TOKEN=... yankdrop push` 的语义是「临时换一把」
	if got != envToken {
		t.Fatalf("环境变量应该覆盖文件：期望 %q，实际 %q", envToken, got)
	}
}

func TestClearIdempotent(t *testing.T) {
	dir := t.TempDir()
	store := Store{Path: filepath.Join(dir, "token")}

	if err := store.Save(Prefix + strings.Repeat("e", 64)); err != nil {
		t.Fatalf("保存失败：%v", err)
	}
	if err := store.Clear(); err != nil {
		t.Fatalf("首次清除失败：%v", err)
	}
	// 第二次不该报错：用户点两次「清除」是常态，
	// 报「文件不存在」只会让他怀疑第一次有没有成功
	if err := store.Clear(); err != nil {
		t.Fatalf("重复清除不该报错：%v", err)
	}
}

func TestMasked(t *testing.T) {
	token := Prefix + "abcdefghijklmnopqrstuvwxyz012345"
	masked := Masked(token)

	if !strings.HasPrefix(masked, Prefix+"abcd") {
		t.Fatalf("掩码应保留前缀与 4 位明文：%q", masked)
	}
	if !strings.HasSuffix(masked, token[len(token)-4:]) {
		t.Fatalf("掩码应保留后 4 位：%q", masked)
	}
	// 掩码不能等于原文（那就等于把令牌打印到终端与日志里）
	if masked == token {
		t.Fatal("掩码泄露了完整令牌")
	}
	// 也不能包含中间那一大段（切片要按实际长度取，别写死下标）
	if len(token) > 40 && strings.Contains(masked, token[20:40]) {
		t.Fatal("掩码包含了中间段明文")
	}
}

func TestServerURLPrecedence(t *testing.T) {
	t.Setenv(EnvServer, "https://from-env.example.com/")

	if got := ServerURL("https://from-flag.example.com/"); got != "https://from-flag.example.com" {
		t.Fatalf("命令行应优先，且去掉尾斜杠：%q", got)
	}
	if got := ServerURL(""); got != "https://from-env.example.com" {
		t.Fatalf("空参数应回退到环境变量：%q", got)
	}
}

func TestSaveRejectsBadToken(t *testing.T) {
	dir := t.TempDir()
	store := Store{Path: filepath.Join(dir, "token")}

	// 不该把一个明显错的令牌写进磁盘：那会让用户以为配置成功了
	if err := store.Save("not-a-token"); err == nil {
		t.Fatal("期望拒绝非法令牌")
	}
	if _, err := os.Stat(store.Path); !os.IsNotExist(err) {
		t.Fatal("非法令牌不应落盘")
	}
}
