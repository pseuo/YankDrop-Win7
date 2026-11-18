package desktop

// 发布签名信任来源的单测。
//
// 重点覆盖 P0-4 修复的语义：ldflags 注入的 updatePubKeysDefault 是
// env 未设置时的唯一信任锚；env 与默认值叠加时合并去重；fail closed。

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/hex"
	"os"
	"strings"
	"testing"

	"github.com/yankdrop/client/internal/releasesign"
)

// withPubKeys 临时替换构建注入的默认公钥与环境变量，测试结束复原。
func withPubKeys(t *testing.T, def string, env string) {
	t.Helper()
	oldDef := updatePubKeysDefault
	oldEnv, hadEnv := os.LookupEnv(UpdatePubKeyEnv)
	updatePubKeysDefault = def
	if env == "" {
		_ = os.Unsetenv(UpdatePubKeyEnv)
	} else {
		t.Setenv(UpdatePubKeyEnv, env)
	}
	t.Cleanup(func() {
		updatePubKeysDefault = oldDef
		if hadEnv {
			t.Setenv(UpdatePubKeyEnv, oldEnv)
		} else {
			_ = os.Unsetenv(UpdatePubKeyEnv)
		}
	})
}

func genKeyPair(t *testing.T) (seedHex, pubHex string) {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("生成密钥失败: %v", err)
	}
	return hex.EncodeToString(priv.Seed()), hex.EncodeToString(pub)
}

func hexToPrivateKey(seedHex string) (ed25519.PrivateKey, error) {
	seed, err := hex.DecodeString(seedHex)
	if err != nil {
		return nil, err
	}
	return ed25519.NewKeyFromSeed(seed), nil
}

func TestUpdatePublicKeysDefaultFallback(t *testing.T) {
	_, pub := genKeyPair(t)

	// env 未设置 + 未注入 → 无公钥（退化为 sha256-only）
	withPubKeys(t, "", "")
	if got := updatePublicKeys(); len(got) != 0 {
		t.Fatalf("未配置时应无公钥，得到 %d 把", len(got))
	}

	// env 未设置 + ldflags 注入 → 默认值是唯一信任锚（P0-4 的核心语义）
	withPubKeys(t, pub, "")
	got := updatePublicKeys()
	if len(got) != 1 || hex.EncodeToString(got[0]) != pub {
		t.Fatalf("注入的默认公钥应生效，得到 %v", got)
	}

	// 只有 env → 用 env
	_, pub2 := genKeyPair(t)
	withPubKeys(t, "", pub2)
	got = updatePublicKeys()
	if len(got) != 1 || hex.EncodeToString(got[0]) != pub2 {
		t.Fatalf("env 应优先且默认值为空时不合并，得到 %v", got)
	}

	// env + 默认值叠加 → 合并去重（换钥过渡：两把钥都在列表里）
	withPubKeys(t, pub, pub2+","+pub)
	got = updatePublicKeys()
	if len(got) != 2 {
		t.Fatalf("env 与默认值应合并去重为 2 把，得到 %d 把: %v", len(got), got)
	}
}

func TestVerifyReleaseSignatureFailClosed(t *testing.T) {
	seed, pub := genKeyPair(t)
	priv, err := hexToPrivateKey(seed)
	if err != nil {
		t.Fatalf("展开私钥失败: %v", err)
	}
	sha := strings.Repeat("ab", 32) // 64 hex chars
	sig := releasesign.Sign(priv, sha)

	// 未配置公钥 → 退化放行（sha256 由调用方强制）
	withPubKeys(t, "", "")
	if err := verifyReleaseSignature("", sha); err != nil {
		t.Fatalf("未配置公钥时应放行: %v", err)
	}

	// 配置公钥（默认值注入）后：
	withPubKeys(t, pub, "")
	// 签名缺失 → 拒绝
	if err := verifyReleaseSignature("", sha); err == nil {
		t.Fatal("配置公钥后签名缺失必须拒绝（fail closed）")
	}
	// 签名验不过 → 拒绝
	if err := verifyReleaseSignature(hex.EncodeToString(make([]byte, ed25519.SignatureSize)), sha); err == nil {
		t.Fatal("错误签名必须拒绝")
	}
	// 摘要不匹配的签名 → 拒绝
	if err := verifyReleaseSignature(sig, strings.Repeat("cd", 32)); err == nil {
		t.Fatal("对另一摘要的签名必须拒绝")
	}
	// 正确签名 → 通过
	if err := verifyReleaseSignature(sig, sha); err != nil {
		t.Fatalf("正确签名应通过: %v", err)
	}
	// 大写 hex 签名也应通过（归一化）
	if err := verifyReleaseSignature(strings.ToUpper(sig), sha); err != nil {
		t.Fatalf("大写 hex 签名应通过: %v", err)
	}
}
