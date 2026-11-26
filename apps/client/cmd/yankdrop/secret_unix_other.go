//go:build !windows && !linux && !darwin && !freebsd && !netbsd && !openbsd && !dragonfly

package main

import "errors"

// 其余类 Unix 平台（aix / solaris / illumos 等）的 termios 在
// x/sys/unix 里形态不同，这里不做特殊处理：返回错误让调用方退化为
// 普通读取。代价是这些平台上令牌会回显——但它们不是本项目的目标平台，
// 明确退化比编造一个可能弄坏终端的实现要好。
func suppressEcho(fd int) (restore func(), err error) {
	return nil, errors.New("当前平台不支持关闭终端回显")
}
