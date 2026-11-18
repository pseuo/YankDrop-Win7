//go:build !windows

package main

// 非 Windows 版「等旧进程退出」：轮询 /proc/<pid>（Linux/类 Unix）。
// macOS 上 ApplyUpdate 本来就拒绝原地替换（.app bundle 结构），这段
// 代码几乎不会跑，轮询实现足够。查不到进程（os.IsNotExist）即已退出。

import (
	"os"
	"strconv"
	"time"
)

// upgradeWaitPIDEnv 与 desktop.ApplyUpdate 里的常量保持一致（见 upgrade_wait_windows.go）。
const upgradeWaitPIDEnv = "YANKDROP_UPGRADE_WAIT_PID"

// waitForPIDExit 阻塞直到 pid 对应的进程退出或超时。
func waitForPIDExit(pid int, timeout time.Duration) {
	procPath := "/proc/" + strconv.Itoa(pid)
	deadline := time.Now().Add(timeout)
	for {
		if _, err := os.Stat(procPath); os.IsNotExist(err) {
			return // 进程已退出
		}
		if time.Now().After(deadline) {
			return // 等待超时：照常继续
		}
		time.Sleep(100 * time.Millisecond)
	}
}
