package desktop

// 发布签名校验（ed25519）。
//
// 为什么需要：更新链路里 sha256 只能证明「你下到的包就是元数据描述的那个」，
// 证明不了**元数据本身**没被换——HTTP 明文链路上，MITM 可以把 zip、哈希
// 一起换掉，客户端毫无察觉。签名把信任锚从「链路」挪到「公钥」：
// 发布方用私钥对摘要签名，客户端内置/注入公钥验签，换包必换签，
// 换签必过不了验。
//
// 公钥的来源：YANKDROP_UPDATE_PUBKEY 环境变量（逗号分隔的 ed25519 公钥 hex，
// 64 字符），也可在构建时用 ldflags 注入同名的默认值。多把公钥是为了
// 换钥过渡：旧钥与新钥都在列表里时，新旧签名都能通过。
//
// 语义：**配置了公钥就强制签名**（fail closed）——签名缺失或验不过，
// 自动替换一律拒绝，退化为「打开下载页手动装」。没配置公钥时校验退化为
// sha256 与元数据一致（这是历史行为，也是未启用签名发布的最低保障）。

import (
	"crypto/ed25519"
	"encoding/hex"
	"errors"
	"os"
	"strings"
)

// UpdatePubKeyEnv 是发布公钥的环境变量名。
const UpdatePubKeyEnv = "YANKDROP_UPDATE_PUBKEY"

// releaseSignatureDomain 是签名的域分隔前缀。
//
// 为什么不裸签 sha256：域分隔防止「拿别的用途的签名来冒充发布签名」
// （跨协议重放）。payload = domain + '\n' + sha256。
const releaseSignatureDomain = "yankdrop-release-v1"

// releaseSignaturePayload 构造被签名的字节串。
func releaseSignaturePayload(sha256Hex string) []byte {
	return []byte(releaseSignatureDomain + "\n" + strings.ToLower(strings.TrimSpace(sha256Hex)))
}

// updatePublicKeys 返回受信任的发布公钥（未配置时为空）。
func updatePublicKeys() [][]byte {
	raw := strings.TrimSpace(os.Getenv(UpdatePubKeyEnv))
	if raw == "" {
		return nil
	}
	var out [][]byte
	for _, part := range strings.Split(raw, ",") {
		b, err := hex.DecodeString(strings.TrimSpace(part))
		if err == nil && len(b) == ed25519.PublicKeySize {
			out = append(out, b)
		}
	}
	return out
}

// verifyReleaseSignature 校验发布签名。
//
// 未配置公钥时直接放行（由调用方保证 sha256 校验已做）；
// 配置了公钥但签名缺失/格式错/验不过，一律返回错误（fail closed）。
func verifyReleaseSignature(sig, sha256Hex string) error {
	keys := updatePublicKeys()
	if len(keys) == 0 {
		return nil
	}
	sig = strings.ToLower(strings.TrimSpace(sig))
	if sig == "" {
		return errors.New("发布未提供签名，而本机已启用签名校验；拒绝自动安装（请从下载页手动安装）")
	}
	raw, err := hex.DecodeString(sig)
	if err != nil || len(raw) != ed25519.SignatureSize {
		return errors.New("发布签名格式不合法")
	}
	payload := releaseSignaturePayload(sha256Hex)
	for _, pub := range keys {
		if ed25519.Verify(ed25519.PublicKey(pub), payload, raw) {
			return nil
		}
	}
	return errors.New("发布签名与受信任的公钥不匹配；拒绝自动安装")
}
