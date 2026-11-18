// Command syncversion 把 internal/version.Version 同步到 Windows 版本资源
//（cmd/yankdrop-gui/build/windows/info.json）。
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
