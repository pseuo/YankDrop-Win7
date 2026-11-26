//go:build windows

package instance

// Windows 单实例：CreateFile 打开锁文件时**不共享**（share mode = 0）。
// 第一个进程拿到句柄，第二个进程会收到 ERROR_SHARING_VIOLATION
// （32）或 ERROR_LOCK_VIOLATION（33）。句柄随进程退出关闭，锁自动释放。
//
// 不走命名互斥体（CreateMutex）：它的名字在全局命名空间里，任何进程
// 都能抢先创建同名互斥体把本程序永久挡在门外（拒绝服务）；文件锁至少
// 需要配置目录的写权限，门槛与本程序的信任边界一致。
//
// 也不用 x/sys：Win7 构建线用 Go 1.20 + 老的 x/sys，而标准库 syscall
// 的 CreateFile 在这条线上一直可用（与 launch_windows.go 同一种取舍）。

import (
	"errors"
	"os"
	"syscall"
)

const (
	genericRead    = 0x80000000
	genericWrite   = 0x40000000
	openAlways     = 4
	fileAttribNorm = 0x80
)

// Windows 错误码：锁文件被别的进程以「不共享」方式打开时出现。
var (
	errSharingViola = syscall.Errno(32) // ERROR_SHARING_VIOLATION
	errLockViola    = syscall.Errno(33) // ERROR_LOCK_VIOLATION
)

// openExclusive 以「不共享」方式打开（必要时创建）锁文件。
func openExclusive(path string) (*os.File, error) {
	p, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return nil, err
	}
	// OPEN_ALWAYS：文件不存在就建，存在就打开。两者都会拿到独占句柄。
	h, err := syscall.CreateFile(p,
		genericRead|genericWrite,
		0, // 不共享——这就是锁本身
		nil, openAlways, fileAttribNorm, 0)
	if err != nil {
		return nil, err
	}
	return os.NewFile(uintptr(h), path), nil
}

// isBusy 判断错误是否表示「锁被别人拿着」。
func isBusy(err error) bool {
	return errors.Is(err, errSharingViola) || errors.Is(err, errLockViola)
}
