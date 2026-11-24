//go:build windows

package main

// 双击启动检测：README 承诺「双击 yankdrop.exe 会自动打开浏览器界面」，
// 但 run() 此前对无参数只打印用法就退出——双击的人看到的是黑窗一闪
// 而过（用户口中的「闪退」），什么界面都没有。
//
// 判断「双击」的标准手法是数控制台里的进程（kernel32 的
// GetConsoleProcessList）：
//   - 双击（以及 Win+R「运行」）：explorer 为进程新建一个控制台，
//     里面只有本进程一个 → 1；
//   - 从 cmd / PowerShell / Git Bash 启动：shell 与本进程同处一个
//     控制台 → ≥ 2；
//   - 管道 / 重定向 / 计划任务：根本没有控制台 → 返回 0。
//
// 于是「人在窗口前双击」进 ui（唯一有界面的形态，控制台驻留显示
// 状态），「脚本在调用 CLI」维持打印用法——两条路互不干扰。
//
// 走 syscall.NewLazyDLL 直调 kernel32：x/sys/windows 没有包装这个 API
// （v0.48.0 里确实没有），标准库的 LazyDLL 在 Go 1.20 构建线也一样可用，
// 不引入任何新依赖。

import (
	"syscall"
	"unsafe"
)

var procGetConsoleProcessList = syscall.NewLazyDLL("kernel32.dll").NewProc("GetConsoleProcessList")

// launchedByDoubleClick 报告进程是否「独占一个新控制台」——即双击启动。
// 缓冲区给 2 个位子足够：只需要区分 1（双击）与 ≥2（shell）。
// 缓冲区比实际进程数小时 API 返回的是进程总数，不影响 ≥2 的判断。
func launchedByDoubleClick() bool {
	var buf [2]uint32
	r1, _, _ := procGetConsoleProcessList.Call(uintptr(unsafe.Pointer(&buf[0])), 2)
	if r1 == 0 {
		// 无控制台（输出被重定向 / 计划任务）：当作脚本调用，保持用法。
		return false
	}
	return r1 == 1
}
