//go:build !windows

package main

// 非 Windows 没有「双击独占控制台」这回事（终端里敲 yankdrop 不带参数
// 就是在要用法说明），恒返回 false——双击入口只在 Windows 上生效，
// 与 launch_windows.go 成对。

func launchedByDoubleClick() bool { return false }
