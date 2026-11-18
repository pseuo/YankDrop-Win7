package main

// 终端不回显读取一行输入（login 的令牌输入用）。
//
// 旧版的「输入不回显」是注释里的一句空话：bufio.Reader 直接读 stdin，
// 终端处于默认回显模式，令牌明文打进屏幕、留在终端缓冲与滚动历史里。
// 看过屏幕的人（录屏、投屏、旁边的人、shell 日志采集）都算泄露。
//
// 实现：临时关掉回显位（ECHO / ENABLE_ECHO_INPUT），读完立刻恢复。
// 两个平台各有细节，见 secret_windows.go / secret_unix.go。
// stdin 不是终端（CI 管道、重定向文件）时退化为普通读取——
// 此时没有回显可言，但必须仍然可用。

import (
	"bufio"
	"fmt"
	"os"
	"strings"
)

// readSecret 读一行敏感输入，尽平台所能不回显。
func readSecret() (string, error) {
	fd := int(os.Stdin.Fd())
	restore, err := suppressEcho(fd)
	if err != nil {
		// 不是终端（管道/重定向）：没有回显问题，直接读。
		restore = nil
	} else {
		defer restore()
		fmt.Fprintln(os.Stderr, "（输入不回显，粘贴后回车）")
	}

	line, readErr := readLineRaw()
	if readErr != nil && line == "" {
		return "", fmt.Errorf("读取输入失败：%w", readErr)
	}
	if err == nil {
		// 回车本身会回显一个换行，这里补齐排版；非终端场景由调用方处理。
		fmt.Fprintln(os.Stderr)
	}
	return strings.TrimSpace(line), nil
}

// readLineRaw 从 stdin 读一行（不含行尾换行符）。
func readLineRaw() (string, error) {
	reader := bufio.NewReader(os.Stdin)
	line, err := reader.ReadString('\n')
	return strings.TrimRight(line, "\r\n"), err
}
