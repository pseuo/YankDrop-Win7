//go:build windows

package main

// Windows 版回显抑制：SetConsoleMode 临时摘掉 ENABLE_ECHO_INPUT。
// 标准库 syscall 不导出 Console API，用 golang.org/x/sys/windows
// （模块已在依赖图里，wails 拉进来的）。

import (
	"os"

	"golang.org/x/sys/windows"
)

// suppressEcho 临时关闭控制台回显，返回恢复函数。
// fd 不是控制台输入（重定向/管道）时返回错误，调用方退化为普通读取。
func suppressEcho(fd int) (restore func(), err error) {
	h := windows.Handle(os.Stdin.Fd())
	var mode uint32
	if err := windows.GetConsoleMode(h, &mode); err != nil {
		return nil, err
	}
	// ENABLE_ECHO_INPUT（0x0004）只对行输入模式生效，摘掉即可不回显。
	// 不动行缓冲/处理其他位：读入与退格行为保持不变。
	if err := windows.SetConsoleMode(h, mode&^windows.ENABLE_ECHO_INPUT); err != nil {
		return nil, err
	}
	return func() { _ = windows.SetConsoleMode(h, mode) }, nil
}
