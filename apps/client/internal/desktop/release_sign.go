package desktop

// 发布签名校验（ed25519）——桌面层的信任来源解析 + 转发。
//
// 为什么需要：更新链路里 sha256 只能证明「你下到的包就是元数据描述的那个」，
// 证明不了**元数据本身**没被换——HTTP 明文链路上，MITM 可以把 zip、哈希
// 一起换掉，客户端毫无察觉。签名把信任锚从「链路」挪到「公钥」：
// 发布方用私钥对摘要签名，客户端内置/注入公钥验签，换包必换签，
// 换签必过不了验。原语（domain/payload/verify）在 internal/releasesign，
// 与发布流水线的 tools/relesign 共用同一实现，签/验两端不会漂移。
//
// 公钥的来源有两个，按优先级：
//  1. YANKDROP_UPDATE_PUBKEY 环境变量（逗号分隔的 ed25519 公钥 hex，64 字符）——
//     运行时出口，用于换钥过渡与本机测试；
//  2. 构建时用 ldflags 注入的包级变量 updatePubKeysDefault——信任锚。
//
//     go build -ldflags "-X github.com/yankdrop/client/internal/desktop.updatePubKeysDefault=<hex>"
//
//     为什么必须有这一个变量：此前注释声称「可用 ldflags 注入」，但代码只读
//     环境变量——环境变量没法被 -X 注入，「强制验签」的构建就只能要求每台
//     机器手工设环境变量，等于没有部署路径。有了包级变量，发布流水线把
//     公钥烘进二进制，用户装上即验签。
//
// 多把公钥是为了换钥过渡：旧钥与新钥都在列表里时，新旧签名都能通过。
// 构建注入 + 环境变量可以叠加生效（两者合并去重），换钥期把新钥先挂到
// 环境变量、再随下一版烘进默认值，即可无缝轮换。
//
// 语义：**配置了公钥就强制签名**（fail closed）——签名缺失或验不过，
// 自动替换一律拒绝，退化为「打开下载页手动装」。没配置公钥时校验退化为
// sha256 与元数据一致（这是历史行为，也是未启用签名发布的最低保障）。

import (
	"os"
	"strings"

	"github.com/yankdrop/client/internal/releasesign"
)

// UpdatePubKeyEnv 是发布公钥的环境变量名。
const UpdatePubKeyEnv = "YANKDROP_UPDATE_PUBKEY"

// updatePubKeysDefault 是构建时经 ldflags 注入的默认公钥（逗号分隔 hex），
// 是「强制验签」构建的信任锚；见文件头注释的来源优先级说明。
// 注意：-X 只能改 string 且要求无复杂初始化，这里保持裸声明。
var updatePubKeysDefault string

// updatePublicKeys 返回受信任的发布公钥（未配置时为空）。
// 环境变量优先于构建注入的默认值；两者都配置时合并去重（换钥过渡期共存）。
func updatePublicKeys() [][]byte {
	env := strings.TrimSpace(os.Getenv(UpdatePubKeyEnv))
	if env == "" {
		// 构建注入是唯一信任锚：env 未设置时必须用默认值，否则注入形同虚设。
		return releasesign.ParseKeys(updatePubKeysDefault)
	}
	out := releasesign.ParseKeys(env)
	seen := map[string]bool{}
	for _, k := range out {
		seen[string(k)] = true
	}
	for _, k := range releasesign.ParseKeys(updatePubKeysDefault) {
		if !seen[string(k)] {
			out = append(out, k)
		}
	}
	return out
}

// verifyReleaseSignature 校验发布签名；原语见 internal/releasesign.Verify。
func verifyReleaseSignature(sig, sha256Hex string) error {
	return releasesign.Verify(updatePublicKeys(), sig, sha256Hex)
}
