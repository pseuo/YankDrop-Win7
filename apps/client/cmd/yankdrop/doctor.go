package main

// 「doctor」子命令：自检（第 15 项）。
//
// 它回答的是「为什么我这台机器收不到东西」这类问题。用户不用懂日志、
// 不用会抓包——跑一条命令，看到配置目录在哪、端口能不能绑、防火墙是否
// 挡了 mDNS、本机 IP 是什么。
//
// 三个设计约束：
//  1. **只读**：不改配置、不写文件（探针文件写完立刻删）。自检不该把
//     要排查的环境弄变。
//  2. **不联网**：除了本机回环与 mDNS 组播，不出网。跑 doctor 不该
//     有任何隐私顾虑。
//  3. **退出码有意义**：有 fail 才返回 1，warn 不影响——用户要看报告，
//     不是要被一个可选项判成失败。

import (
	"flag"
	"fmt"
	"os"
	"strings"

	"github.com/yankdrop/client/internal/diag"
)

func cmdDoctor(args []string) error {
	fs := flag.NewFlagSet("doctor", flag.ExitOnError)
	offline := fs.Bool("offline", false, "跳过网络检查（mDNS 与端口试绑）")
	jsonOut := fs.Bool("json", false, "把结果折成 JSON 到 stdout（给支持者排障用）")
	mdnsTimeout := fs.Duration("mdns-timeout", 0, "等 mDNS 响应的时长（默认 2s）")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() > 0 {
		return fmt.Errorf("doctor 不接受多余参数：%q", fs.Arg(0))
	}

	rep := diag.Run(diag.Options{SkipNetwork: *offline, MDNSTimeout: *mdnsTimeout})

	if *jsonOut {
		return printDoctorJSON(rep)
	}
	printDoctorHuman(rep)

	if rep.Failed() {
		return errDoctorFailed
	}
	return nil
}

// errDoctorFailed 让 main 走统一的错误出口（退出码 1）。
// 报告已经打印过，main 那里只按「失败」处理、不再重复长文案。
var errDoctorFailed = fmt.Errorf("自检发现需要处理的问题（详见上方报告）")

func printDoctorHuman(rep diag.Report) {
	fmt.Printf("\x1b[36m拽一下 · 自检\x1b[0m  v%s\n", rep.Version)
	fmt.Printf("  %s\n\n", diag.PlatformLine())
	for _, c := range rep.Checks {
		var mark string
		switch c.Status {
		case diag.StatusOK:
			mark = "\x1b[32m✓\x1b[0m"
		case diag.StatusWarn:
			mark = "\x1b[33m!\x1b[0m"
		default:
			mark = "\x1b[31m✗\x1b[0m"
		}
		fmt.Printf("  %s %s %s\n", mark, padDisplay(c.Name, 18), c.Detail)
		if c.Hint != "" {
			fmt.Printf("      %s\n", c.Hint)
		}
	}
	fmt.Println()
	fails := 0
	for _, c := range rep.Checks {
		if c.Status == diag.StatusFail {
			fails++
		}
	}
	switch {
	case fails > 0:
		fmt.Printf("\x1b[31m发现 %d 个必须处理的问题\x1b[0m", fails)
		if w := rep.Warnings(); w > 0 {
			fmt.Printf("，另有 %d 条提示", w)
		}
		fmt.Println()
	case rep.Warnings() > 0:
		fmt.Printf("基本正常（%d 条提示，不影响使用）\n", rep.Warnings())
	default:
		fmt.Println("\x1b[32m一切正常\x1b[0m")
	}
	fmt.Println()
	fmt.Println("报告只包含本机信息，不含文件名、设备名或聊天内容；可以安全地发给支持者。")
}

// padDisplay 按**终端显示宽度**补空格：中文/全角字符占两列，
// 用 %-14s 补出来的表格会被中文名挤歪（%s 按字节数算宽度）。
// 这是纯展示问题，但自检报告本来就是给人看的。
func padDisplay(s string, width int) string {
	w := 0
	for _, r := range s {
		if isWide(r) {
			w += 2
		} else {
			w++
		}
	}
	if w >= width {
		return s
	}
	return s + strings.Repeat(" ", width-w)
}

// isWide 判断一个 rune 在等宽终端里是否占两列。
// 覆盖 CJK、全角标点与常见符号；判错的代价只是表格轻微错位。
func isWide(r rune) bool {
	switch {
	case r >= 0x1100 && r <= 0x115F: // Hangul Jamo
		return true
	case r >= 0x2E80 && r <= 0xA4CF: // CJK 部首、假名、汉字
		return true
	case r >= 0xAC00 && r <= 0xD7A3: // Hangul 音节
		return true
	case r >= 0xF900 && r <= 0xFAFF: // CJK 兼容汉字
		return true
	case r >= 0xFE30 && r <= 0xFE6F: // CJK 兼容形式
		return true
	case r >= 0xFF00 && r <= 0xFF60: // 全角 ASCII
		return true
	case r >= 0xFFE0 && r <= 0xFFE6: // 全角符号
		return true
	}
	return false
}

func printDoctorJSON(rep diag.Report) error {
	var b strings.Builder
	b.WriteString("{")
	b.WriteString(`"version":"` + jsonEscape(rep.Version) + `",`)
	b.WriteString(`"platform":"` + jsonEscape(diag.PlatformLine()) + `",`)
	b.WriteString(`"failed":`)
	if rep.Failed() {
		b.WriteString("true")
	} else {
		b.WriteString("false")
	}
	b.WriteString(`,"checks":[`)
	for i, c := range rep.Checks {
		if i > 0 {
			b.WriteString(",")
		}
		b.WriteString(`{"name":"` + jsonEscape(c.Name) + `",`)
		b.WriteString(`"status":"` + string(c.Status) + `",`)
		b.WriteString(`"detail":"` + jsonEscape(c.Detail) + `"`)
		if c.Hint != "" {
			b.WriteString(`,"hint":"` + jsonEscape(c.Hint) + `"`)
		}
		b.WriteString("}")
	}
	b.WriteString("]}\n")
	_, err := os.Stdout.WriteString(b.String())
	return err
}
