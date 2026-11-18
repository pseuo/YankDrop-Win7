// relesign —— YankDrop 发布签名小工具（ed25519）。
//
// 发布链路的信任锚落在「公钥」上：发布方用私钥对安装包 sha256 签名，
// 客户端用内置/注入的公钥验签（见 internal/desktop/release_sign.go 与
// internal/releasesign）。本工具是私钥侧的唯一入口，与客户端共用
// internal/releasesign 的 domain/payload 实现，签出的签名必然可验。
//
// 用法（私钥 hex 仅经 secrets / 本机环境传递，绝不落库）：
//
//	go run ./tools/relesign keygen                       # 生成一对密钥
//	go run ./tools/relesign pubkey  -key <seed-hex>      # 由私钥导出公钥
//	go run ./tools/relesign sign    -key <seed-hex> (-file <path> | -sha256 <hex>)
//	go run ./tools/relesign verify  -pubkey <hex> -sig <hex> (-file <path> | -sha256 <hex>)
//
// CI：client-release.yml 用 secret YANKDROP_RELEASE_PRIVKEY（seed hex）调
// sign 产出 release-metadata.json 里的 signature 字段；公钥用
// YANKDROP_UPDATE_PUBKEY 注入客户端构建（ldflags -X）。
package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"flag"
	"fmt"
	"os"
	"strings"

	"github.com/yankdrop/client/internal/releasesign"
)

func fatalf(format string, args ...any) {
	fmt.Fprintf(os.Stderr, "relesign: "+format+"\n", args...)
	os.Exit(1)
}

// readKey 读取 64 字符的私钥 seed hex 并展开成 ed25519.PrivateKey。
func readKey(seedHex string) ed25519.PrivateKey {
	seed, err := hex.DecodeString(strings.TrimSpace(seedHex))
	if err != nil || len(seed) != ed25519.SeedSize {
		fatalf("私钥应为 %d 字符的 seed hex（keygen 输出），得到 %d 字节", ed25519.SeedSize, len(seed))
	}
	return ed25519.NewKeyFromSeed(seed)
}

func main() {
	if len(os.Args) < 2 {
		fatalf("缺少子命令：keygen | pubkey | sign | verify")
	}
	switch os.Args[1] {
	case "keygen":
		pub, priv, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			fatalf("生成密钥失败: %v", err)
		}
		fmt.Println("YANKDROP_RELEASE_PRIVKEY(私钥 seed，只进 secrets，勿提交):")
		fmt.Println("  " + hex.EncodeToString(priv.Seed()))
		fmt.Println("YANKDROP_UPDATE_PUBKEY(公钥 hex，注入客户端构建/服务端元数据):")
		fmt.Println("  " + hex.EncodeToString(pub))
	case "pubkey":
		fs := flag.NewFlagSet("pubkey", flag.ExitOnError)
		key := fs.String("key", "", "私钥 seed hex")
		_ = fs.Parse(os.Args[2:])
		if *key == "" {
			fatalf("pubkey 需要 -key <seed-hex>")
		}
		priv := readKey(*key)
		fmt.Println(hex.EncodeToString(priv.Public().(ed25519.PublicKey)))
	case "sign":
		fs := flag.NewFlagSet("sign", flag.ExitOnError)
		key := fs.String("key", "", "私钥 seed hex")
		file := fs.String("file", "", "待签文件（计算其 sha256 后签名）")
		sha := fs.String("sha256", "", "已知的 sha256 hex（与 -file 二选一，-file 优先）")
		_ = fs.Parse(os.Args[2:])
		if *key == "" {
			fatalf("sign 需要 -key <seed-hex>")
		}
		priv := readKey(*key)
		*sha = strings.TrimSpace(*sha)
		if *file != "" {
			*sha = fileSHA256(*file)
		}
		*sha = strings.ToLower(*sha)
		if len(*sha) != 64 {
			fatalf("需要 64 位 sha256 hex（用 -file 或 -sha256 提供）")
		}
		fmt.Println(releasesign.Sign(priv, *sha))
	case "verify":
		fs := flag.NewFlagSet("verify", flag.ExitOnError)
		pubHex := fs.String("pubkey", "", "公钥 hex")
		sig := fs.String("sig", "", "签名 hex")
		file := fs.String("file", "", "待验文件")
		sha := fs.String("sha256", "", "已知的 sha256 hex（与 -file 二选一，-file 优先）")
		_ = fs.Parse(os.Args[2:])
		if *pubHex == "" || *sig == "" {
			fatalf("verify 需要 -pubkey <hex> -sig <hex>")
		}
		keys := releasesign.ParseKeys(*pubHex)
		if len(keys) == 0 {
			fatalf("公钥格式不合法")
		}
		*sha = strings.TrimSpace(*sha)
		if *file != "" {
			*sha = fileSHA256(*file)
		}
		*sha = strings.ToLower(*sha)
		if len(*sha) != 64 {
			fatalf("需要 64 位 sha256 hex（用 -file 或 -sha256 提供）")
		}
		if err := releasesign.Verify(keys, *sig, *sha); err != nil {
			fatalf("%v", err)
		}
		fmt.Println("OK")
	default:
		fatalf("未知子命令 %q：可用 keygen | pubkey | sign | verify", os.Args[1])
	}
}

// fileSHA256 计算文件 sha256（小写 hex）；失败直接退出——签名/验签场景下
// 读不到文件就是致命错误，静默返回空串会导致签出错误信任。
func fileSHA256(path string) string {
	data, err := os.ReadFile(path)
	if err != nil {
		fatalf("读取 %s 失败: %v", path, err)
	}
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}
