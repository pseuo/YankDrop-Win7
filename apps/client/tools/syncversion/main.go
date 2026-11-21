// Command syncversion 把 internal/version.Version 同步到 Windows 版本资源
// （cmd/yankdrop-gui/build/windows/info.json）。
//
// 为什么需要它：版本号曾经三处打架——mDNS 广播 0.6.0、README 0.6.2、
// info.json 0.1.0。收敛到 version 包之后，info.json 不再手写，
// 构建前跑一次 `go run ./tools/syncversion` 即可对齐。
//
// 两种模式：
//
//	go run ./tools/syncversion          # 把 info.json 改写成当前 Version
//	go run ./tools/syncversion -check   # 只校验不一致时退出码 1（CI 用）
//
// -ts 用于把版本同步到 TS 侧的单文件镜像（packages/shared/src/version.ts）：
// 服务端 /download 页与构建信息都引用它，不另持常量。
//
// file_version 用四段格式（0.6.2.0）：Windows 的 VERSIONINFO 要求四段，
// 缺段会被补 0，显式写全省得每台机器猜法不一样。
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/yankdrop/client/internal/version"
)

// tsTemplate 是 version.ts 的完整期望内容。整文件比对而不是局部替换：
// 局部替换会让注释漂移出无人在意的分叉，整文件比对让「文件即生成物」。
const tsTemplate = `// 全仓共享的客户端版本号。**不要手改**：
// 单一源在 apps/client/internal/version/version.go，发布/改版后跑
//   cd apps/client && go run ./tools/syncversion -ts ../../packages/shared/src/version.ts
// 对齐；CI 的 version single-source check 校验一致性。
export const APP_VERSION = %q;
`

type infoFile struct {
	Fixed struct {
		FileVersion string `json:"file_version"`
	} `json:"fixed"`
	Info map[string]struct {
		ProductVersion string `json:"ProductVersion"`
		CompanyName    string `json:"CompanyName"`
	} `json:"info"`
}

func main() {
	check := flag.Bool("check", false, "只校验 info.json 与 version.Version 一致，不改写")
	// 默认相对 apps/client 运行（CI 与 Taskfile 的工作目录）；
	// 从别处调用时用 -path 指定。
	path := flag.String("path", filepath.Join("cmd", "yankdrop-gui", "build", "windows", "info.json"), "info.json 路径")
	tsPath := flag.String("ts", "", "同步 packages/shared/src/version.ts 的路径；空 = 不同步 TS 侧")
	flag.Parse()

	raw, err := os.ReadFile(*path)
	if err != nil {
		fail("读 info.json 失败：%v", err)
	}
	var cur infoFile
	if err := json.Unmarshal(raw, &cur); err != nil {
		fail("info.json 不是合法 JSON：%v", err)
	}

	want := version.Version
	wantFixed := want + ".0"

	curFixed := cur.Fixed.FileVersion
	if curFixed != wantFixed {
		if *check {
			fail("file_version=%s 与 version.Version=%s 不一致（应为 %s）", curFixed, want, wantFixed)
		}
		cur.Fixed.FileVersion = wantFixed
	}
	for lang, meta := range cur.Info {
		if meta.ProductVersion != "" && meta.ProductVersion != want {
			if *check {
				fail("info[%s].ProductVersion=%s 与 version.Version=%s 不一致", lang, meta.ProductVersion, want)
			}
			meta.ProductVersion = want
			cur.Info[lang] = meta
		}
	}
	if *tsPath != "" {
		wantTS := fmt.Sprintf(tsTemplate, want)
		rawTS, tsErr := os.ReadFile(*tsPath)
		if tsErr != nil || string(rawTS) != wantTS {
			if *check {
				fail("%s 与 version.Version=%s 不一致（%v），跑 syncversion -ts 重新生成",
					*tsPath, want, tsErr)
			}
			if err := os.WriteFile(*tsPath, []byte(wantTS), 0o644); err != nil {
				fail("写 %s 失败：%v", *tsPath, err)
			}
			fmt.Printf("version.ts 已同步到 %s\n", want)
		}
	}

	if *check {
		fmt.Printf("info.json 与 version.Version=%s 一致\n", want)
		return
	}

	out, err := json.MarshalIndent(cur, "", "\t")
	if err != nil {
		fail("序列化失败：%v", err)
	}
	if err := os.WriteFile(*path, append(out, '\n'), 0o644); err != nil {
		fail("写 info.json 失败：%v", err)
	}
	fmt.Printf("info.json 已同步到 %s\n", want)
}

func fail(format string, args ...any) {
	fmt.Fprintf(os.Stderr, strings.TrimSpace(format)+"\n", args...)
	os.Exit(1)
}
