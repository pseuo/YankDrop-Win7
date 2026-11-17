//go:build windows

package desktop

// 收件前检查磁盘剩余空间：Windows 走 GetDiskFreeSpaceEx。
// 不查的话，一个大文件传到 90% 才发现写满，用户拿到的是一堆 .ydpart。

import (
	"path/filepath"

	"golang.org/x/sys/windows"
)

func freeSpace(path string) int64 {
	vol := filepath.VolumeName(path)
	if vol == "" {
		vol = "C:"
	}
	root := vol + `\`
	p, err := windows.UTF16PtrFromString(root)
	if err != nil {
		return 0
	}
	var free, total, totalFree uint64
	if err := windows.GetDiskFreeSpaceEx(p, &free, &total, &totalFree); err != nil {
		return 0
	}
	if free > 1<<62 {
		return 0
	}
	return int64(free)
}
