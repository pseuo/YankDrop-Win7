package main

// 升级重启的单实例锁等待。
//
// 竞态现场：ApplyUpdate 先启动新 exe、再 Quit 旧进程。Wails 的单实例实现
// 里，晚到的进程会把启动参数转发给「已在运行的那个」然后退出——此时
// 旧实例还握着锁，新进程于是转发参数（给一个马上要死的实例）后自杀，
// 旧实例随后 Quit。最终零个实例在跑，用户看到「点升级后程序消失了」。
//
// 解法：ApplyUpdate 启动新进程时通过 YANKDROP_UPGRADE_WAIT_PID 传旧 PID；
// 新进程在这里等旧进程退出后再继续启动（拿锁必然成功）。等待有上限：
// 旧进程卡在退出流程里超过 30 秒属于异常状态，此时照常继续——
// 最好情况是正常升级，最坏情况退回到「双击图标再开一次」。

import (
	"os"
	"strconv"
	"strings"
	"time"
)

// upgradeWaitTimeout 是等旧进程退出的上限。
const upgradeWaitTimeout = 30 * time.Second

// waitForUpgradeParent 在「升级重启」路径上等旧进程退出后再返回。
// 不是升级重启（环境变量没设）时立即返回。
func waitForUpgradeParent() {
	raw := strings.TrimSpace(os.Getenv(upgradeWaitPIDEnv))
	if raw == "" {
		return
	}
	pid, err := strconv.Atoi(raw)
	if err != nil || pid <= 0 || pid == os.Getpid() {
		return
	}
	waitForPIDExit(pid, upgradeWaitTimeout)
	_ = os.Unsetenv(upgradeWaitPIDEnv)
}
