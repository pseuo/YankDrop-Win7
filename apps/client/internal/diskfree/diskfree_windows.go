//go:build windows

package diskfree

import (
	"path/filepath"
	"syscall"
	"unsafe"
)

// kernel32 的 GetDiskFreeSpaceEx。
//
// 标准库的 syscall 包不导出这个 API（只在 zsyscall_windows.go 里有一批别的），
// 但它导出了 NewLazyDLL / NewProc / LazyProc.Call ——那正是 x/sys/windows
// 底下做的事。自己调一层就不必引 x/sys，Win7 构建线也就不用为它多背依赖。
var (
	kernel32DLL            = syscall.NewLazyDLL("kernel32.dll")
	procGetDiskFreeSpaceEx = kernel32DLL.NewProc("GetDiskFreeSpaceEx")
)

// free 走 GetDiskFreeSpaceEx 取卷的可用字节数。
//
// 传的是**卷根**（C:\）而不是 path 本身：GetDiskFreeSpaceEx 接受目录路径，
// 但对 UNC 路径与长路径的行为不稳，而卷根永远有效。
func free(path string) int64 {
	vol := filepath.VolumeName(path)
	if vol == "" {
		vol = "C:"
	}
	// LazyProc.Call 在过程找不到时会直接 panic（mustfind）——受限环境
	// （测试沙箱、精简系统）恰恰会这样。包约定「查不到一律返回 0」，
	// 所以先 Find 把失败折回正常返回值，调用方永远不需要 recover。
	if err := procGetDiskFreeSpaceEx.Find(); err != nil {
		return 0
	}
	root, err := syscall.UTF16PtrFromString(vol + `\`)
	if err != nil {
		return 0
	}
	var freeBytes, total, totalFree uint64
	r, _, _ := procGetDiskFreeSpaceEx.Call(
		uintptr(unsafe.Pointer(root)),
		uintptr(unsafe.Pointer(&freeBytes)),
		uintptr(unsafe.Pointer(&total)),
		uintptr(unsafe.Pointer(&totalFree)),
	)
	if r == 0 {
		return 0
	}
	// 上限保护：某些网络卷会返回 0xFFFFFFFFFFFFFFFF，转 int64 会变成负数。
	if freeBytes > 1<<62 {
		return 0
	}
	return int64(freeBytes)
}
