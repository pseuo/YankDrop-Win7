package releasesign

// 发布签名原语（ed25519），客户端与 tools/relesign 共用的唯一实现。
//
// 为什么独立成包：签名方（发布流水线里的 relesign）和验签方（客户端
// release_sign.go）必须对「签的是什么字节」达成一字不差的共识。把
// domain 与 payload 构造放在两边各写一份，迟早漂移出「签名永远验不过」
// 这种最难排查的事故。这里只有 stdlib，cmd/yankdrop 的 Win7 闭包预检
// 不会受影响（desktop 包不进 CLI 依赖，本包也只被需要的一方引用）。

import (
	"crypto/ed25519"
	"encoding/hex"
	"errors"
	"strings"
)

// Domain 是签名的域分隔前缀。
//
// 为什么不裸签 sha256：域分隔防止「拿别的用途的签名来冒充发布签名」
// （跨协议重放）。payload = domain + '\n' + sha256。
const Domain = "yankdrop-release-v1"

// Payload 构造被签名的字节串：Domain + '\n' + 归一化的小写 sha256。
func Payload(sha256Hex string) []byte {
	return []byte(Domain + "\n" + strings.ToLower(strings.TrimSpace(sha256Hex)))
}

// ParseKeys 解析逗号分隔的公钥 hex 列表；非法项跳过而不是报错——
// 一把坏钥不该把整个信任列表清空（fail closed 的语义由 Verify 的
// 「列表空=退化、列表非空=强制」保证，这里只管把能认的都收进来）。
func ParseKeys(raw string) [][]byte {
	var out [][]byte
	for _, part := range strings.Split(raw, ",") {
		b, err := hex.DecodeString(strings.TrimSpace(part))
		if err == nil && len(b) == ed25519.PublicKeySize {
			out = append(out, b)
		}
	}
	return out
}

// Sign 用私钥（64 字节 ed25519.PrivateKey）对 sha256 签名，返回 hex。
func Sign(priv ed25519.PrivateKey, sha256Hex string) string {
	return hex.EncodeToString(ed25519.Sign(priv, Payload(sha256Hex)))
}

// Verify 校验发布签名。
//
// keys 为空时直接放行（由调用方保证 sha256 校验已做——这是未启用签名
// 发布的历史行为，也是最低保障）；keys 非空但签名缺失/格式错/验不过，
// 一律返回错误（fail closed）。多把公钥任一通过即可（换钥过渡）。
func Verify(keys [][]byte, sig, sha256Hex string) error {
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
	payload := Payload(sha256Hex)
	for _, pub := range keys {
		if ed25519.Verify(ed25519.PublicKey(pub), payload, raw) {
			return nil
		}
	}
	return errors.New("发布签名与受信任的公钥不匹配；拒绝自动安装")
}
