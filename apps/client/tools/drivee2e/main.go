// drivee2e 是网盘的手动验证 harness（不属于发布物）：真实端口 + 真实目录 + 上传口令。
//
// 用法：go run ./tools/drivee2e <共享目录> <上传口令>
// 输出 READY 行里带一次性令牌的地址，用浏览器/curl 验证。
package main

import (
	"fmt"
	"os"
	"path/filepath"

	"github.com/yankdrop/client/internal/drive"
)

func main() {
	if len(os.Args) < 3 {
		fmt.Fprintln(os.Stderr, "usage: drivee2e <share-root> <upload-pass>")
		os.Exit(2)
	}
	root, pass := os.Args[1], os.Args[2]
	if err := os.MkdirAll(filepath.Join(root, "照片"), 0o755); err != nil {
		panic(err)
	}
	_ = os.WriteFile(filepath.Join(root, "hello.txt"), []byte("你好，网盘！"), 0o600)
	_ = os.WriteFile(filepath.Join(root, "照片", "pic.jpg"), []byte("fakejpegdata"), 0o600)
	token := "e2e-token-e2e-token-e2e-token-e2e-to"
	s := drive.New(drive.Options{
		Root: root, Token: token, DeviceName: "E2E 测试机",
		UploadPass: pass,
		OnUpload:   func(path string, n int64) { fmt.Printf("UPLOADED %s %d\n", path, n) },
	})
	port, err := s.Start(":0")
	if err != nil {
		panic(err)
	}
	defer s.Stop()
	fmt.Printf("READY http://127.0.0.1:%d/?t=%s\n", port, token)
	select {}
}
