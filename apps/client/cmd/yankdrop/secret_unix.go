//go:build !windows

package main

// 类 Unix 版回显抑制：termios 的 ECHO 位。
// x/sys/unix（模块已在依赖图里）提供 IoctlGetTermios / IoctlSetTermios，
// Linux 与 macOS/BSD 都有实现。

import (
	"os"

	"golang.org/x/sys/unix"
)

// suppressEcho 临时关闭终端回显，返回恢复函数。
// fd 不是终端（重定向/管道）时返回错误，调用方退化为普通读取。
func suppressEcho(fd int) (restore func(), err error) {
	termios, err := unix.IoctlGetTermios(fd, unix.TIOCGETA)
	if err != nil {
		// 部分平台（Linux）用 TCGETS，unix 包在对应平台会把 TIOCGETA
		// 映射过去；再不行就按「不是终端」处理。
		return nil, err
	}
	old := *termios
	termios.Lflag &^= unix.ECHO
	// 保持 ICANON：仍按行读取，只摘回显。
	if err := unix.IoctlSetTermios(fd, unix.TIOCSETA, termios); err != nil {
		return nil, err
	}
	return func() { _ = unix.IoctlSetTermios(fd, unix.TIOCSETA, &old) }, nil
}
