//go:build linux || darwin || freebsd || netbsd || openbsd || dragonfly

package main

// 类 Unix 版回显抑制：termios 的 ECHO 位。
//
// 取/设 termios 的 ioctl 号各平台不一致（Linux 是 TCGETS/TCSETS，
// macOS 与 BSD 是 TIOCGETA/TIOCSETA），所以这里只留公共逻辑，
// 具体调用放在 secret_termios_*.go 里。原先这份代码直接写了 TIOCGETA，
// 结果只有 macOS 能编过，Linux 上整个包编译失败。

import (
	"golang.org/x/sys/unix"
)

// suppressEcho 临时关闭终端回显，返回恢复函数。
// fd 不是终端（重定向/管道）时返回错误，调用方退化为普通读取。
func suppressEcho(fd int) (restore func(), err error) {
	termios, err := getTermios(fd)
	if err != nil {
		return nil, err
	}
	old := *termios
	termios.Lflag &^= unix.ECHO
	// 保持 ICANON：仍按行读取，只摘回显。
	if err := setTermios(fd, termios); err != nil {
		return nil, err
	}
	return func() { _ = setTermios(fd, &old) }, nil
}
