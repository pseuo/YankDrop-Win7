//go:build windows

package main

// Windows 版「等旧进程退出」：打开进程句柄（SYNCHRONIZE）后轮询等待。
// 用标准库 syscall（kernel32 的 OpenProcess / WaitForSingleObject），
// 不为此引 golang.org/x/sys。

import (
	"syscall"
	"time"
)

// upgradeWaitPIDEnv 与 desktop.ApplyUpdate 里的常量保持一致。
// 不能直接 import desktop 包：这个值属于「两端约定」，字符串复制一份
// 反而避免 GUI 入口被 desktop 的依赖拖住（Wails 服务包很重）。
const upgradeWaitPIDEnv = "YANKDROP_UPGRADE_WAIT_PID"

// waitForPIDExit 阻塞直到 pid 对应的进程退出或超时。
//
// 句柄可能打不开（权限不够、进程已退）：打不开就按「已退出」处理——
// 漏等只会回到竞态，多等最坏也就白等。
func waitForPIDExit(pid int, timeout time.Duration) {
	h, err := syscall.OpenProcess(syscall.SYNCHRONIZE, false, uint32(pid))
	if err != nil || h == 0 {
		return // 已经退出（或无权观察）：没有可等的东西
	}
	defer func() { _ = syscall.CloseHandle(h) }()

	deadline := time.Now().Add(timeout)
	for {
		event, err := syscall.WaitForSingleObject(h, 200)
		if err == nil && event == syscall.WAIT_OBJECT_0 {
			return // 旧进程已退出
		}
		if time.Now().After(deadline) {
			return // 等待超时：照常继续（见 upgrade_wait.go 的说明）
		}
	}
}
