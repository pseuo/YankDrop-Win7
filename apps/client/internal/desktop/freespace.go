package desktop

import "github.com/yankdrop/client/internal/diskfree"

// freeSpace 收件前检查磁盘剩余空间。
//
// 实现在 internal/diskfree：命令行端（`yankdrop recv`）也要做同一件事，
// 之前它只长在桌面包里，CLI 收文件时完全不查空间——盘满了才知道。
func freeSpace(path string) int64 {
	return diskfree.Free(path)
}
