// Package diskfree 查询某个目录所在卷的可用空间。
//
// 为什么单独成包：接收前检查磁盘余量这件事有**两个**调用方——
// 桌面端（GUI 的收件前检查、自检面板）和命令行端（`yankdrop recv`）。
// 之前它只长在 internal/desktop 里，CLI 用不上，于是 CLI 收文件时
// 完全不做空间检查——盘满了才知道，用户拿到的是一堆 .ydpart。
//
// 为什么不用 golang.org/x/sys：Win7 那条构建线（build-win7.sh）用 Go 1.20，
// 而较新的 x/sys 要求更高的 go 指令版本。这里只用标准库 syscall，
// 让 Win7 线不需要为「查一下剩余空间」多背一个依赖。
//
// 语义约定：查不到（路径不存在、权限不足、平台不支持）一律返回 0，
// 调用方把 0 理解成「不知道」并跳过检查，而不是「没有空间」。
package diskfree

// Free 返回 path 所在卷的可用字节数；查不到时返回 0。
func Free(path string) int64 {
	if path == "" {
		return 0
	}
	return free(path)
}
