package main

// 「update」子命令：显式触发一次更新检查（第 14 项）。
//
// 设计前提：**默认不出网**。这个命令是唯一的联网入口，而且必须由用户
// 亲手敲出来；没有任何后台定时器、没有启动时的静默请求。想升级就敲，
// 不敲就永远不联网。
//
// 它不下载、不安装——只做「有没有新版 + 签名是否可信」这一件事，
// 把下载链接交回给用户。自动安装需要替换正在运行的 exe，在 Win7 上
// 这是一串「先改名、再重启、再清理」的麻烦事，失败后果比收益大。
//
// 退出码：
//   0  已是最新
//   10 有新版本（脚本可据此触发下载）
//   1  检查失败（网络 / 格式 / 验签不过）

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/yankdrop/client/internal/update"
)

// exitNewer 是「发现新版本」的退出码。0 留给「已是最新」，
// 1 留给失败——脚本能一眼分清三种结果，不必解析文案。
const exitNewer = 10

// errUpdateAvailable 是「发现新版本」的内部信号。不直接用 os.Exit：
// 让它走 main 的统一退出路径，退出码的映射只在一处（测试也能断言）。
var errUpdateAvailable = errors.New("有新版本可用")

func cmdUpdate(args []string) error {
	fs := flag.NewFlagSet("update", flag.ExitOnError)
	check := fs.Bool("check", false, "只检查有没有新版本（不下载、不安装）")
	jsonOut := fs.Bool("json", false, "把结果折成 JSON 到 stdout")
	metaURL := fs.String("metadata", update.DefaultMetadataURL,
		"发布信息地址（默认官方 GitHub Release；必须是 https）")
	timeout := fs.Duration("timeout", 20*time.Second, "网络超时")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() > 0 {
		return fmt.Errorf("update 不接受多余参数：%q", fs.Arg(0))
	}
	if !*check {
		// 目前只实现了检查。明确说清楚，而不是默默什么都不做。
		return errors.New("目前只支持 `yankdrop update --check`（检查更新）；" +
			"下载与安装请到发布页手动完成")
	}

	ctx, cancel := context.WithTimeout(context.Background(), *timeout)
	defer cancel()

	res, err := update.Check(ctx, &http.Client{Timeout: *timeout}, *metaURL)
	if err != nil {
		return err
	}

	if *jsonOut {
		if err := printUpdateJSON(res); err != nil {
			return err
		}
		if res.Newer {
			return errUpdateAvailable
		}
		return nil
	}
	printUpdateHuman(res)
	if res.Newer {
		// 交给 main 的统一出口：退出码 10 在那里映射。
		return errUpdateAvailable
	}
	return nil
}

// printUpdateHuman 是给人看的三段式输出：当前 / 最新 / 建议。
func printUpdateHuman(res update.Result) {
	fmt.Printf("当前版本    v%s\n", res.Current)
	fmt.Printf("最新版本    v%s", res.Latest)
	if res.ReleasedAt != "" {
		fmt.Printf("（发布于 %s）", res.ReleasedAt)
	}
	fmt.Println()
	switch {
	case !res.Newer:
		fmt.Println("已经是最新版本。")
		return
	case !res.Trusted:
		// 开发构建：不声称验证过。这是诚实问题，不是技术问题。
		fmt.Println()
		fmt.Println("有新版本可用。注意：这个构建没有内置发布公钥，无法验证发布信息真伪——")
		fmt.Println("请从官方发布页确认版本号与 sha256 后再下载。")
	case res.Verified:
		fmt.Println()
		fmt.Println("有新版本可用（发布签名已用内置公钥验证通过）。")
	default:
		// 走到这里说明有公钥但没验过——Evaluate 会把它当错误返回，
		// 所以这一支实际上不会出现。留着是为了让 switch 覆盖完整。
		fmt.Println()
		fmt.Println("有新版本可用，但发布签名未能验证。请勿直接安装。")
	}
	if res.SHA256 != "" {
		fmt.Printf("sha256      %s\n", res.SHA256)
	}
	if res.DownloadURL != "" {
		fmt.Printf("下载        %s\n", res.DownloadURL)
	}
	fmt.Println()
	fmt.Println("这个命令只做检查，不下载、不安装。")
}

// printUpdateJSON 是给脚本的机器可读输出。
func printUpdateJSON(res update.Result) error {
	// 手写 JSON：只有几个字段，引入 encoder 反而要多处理 error。
	// 字符串里的引号/反斜杠都来自发布 metadata，必须转义。
	var b strings.Builder
	b.WriteString("{")
	writeJSONField := func(key, val string, last bool) {
		b.WriteString(`"` + key + `":"` + jsonEscape(val) + `"`)
		if !last {
			b.WriteString(",")
		}
	}
	writeJSONBool := func(key string, val bool, last bool) {
		b.WriteString(`"` + key + `":`)
		if val {
			b.WriteString("true")
		} else {
			b.WriteString("false")
		}
		if !last {
			b.WriteString(",")
		}
	}
	writeJSONField("current", res.Current, false)
	writeJSONField("latest", res.Latest, false)
	writeJSONBool("newer", res.Newer, false)
	writeJSONBool("verified", res.Verified, false)
	writeJSONBool("trusted", res.Trusted, false)
	writeJSONField("sha256", res.SHA256, false)
	writeJSONField("downloadUrl", res.DownloadURL, false)
	writeJSONField("releasedAt", res.ReleasedAt, true)
	b.WriteString("}\n")
	_, err := os.Stdout.WriteString(b.String())
	return err
}

// jsonEscape 转义 JSON 字符串内容。
func jsonEscape(s string) string {
	var b strings.Builder
	b.Grow(len(s) + 8)
	for _, r := range s {
		switch r {
		case '"':
			b.WriteString(`\"`)
		case '\\':
			b.WriteString(`\\`)
		case '\n':
			b.WriteString(`\n`)
		case '\r':
			b.WriteString(`\r`)
		case '\t':
			b.WriteString(`\t`)
		default:
			if r < 0x20 {
				fmt.Fprintf(&b, `\u%04x`, r)
				continue
			}
			b.WriteRune(r)
		}
	}
	return b.String()
}
