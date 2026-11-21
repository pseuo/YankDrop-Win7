package desktop

// 接收后动作：收完之后的两项可选自动化（复制校验值 / 跑自定义命令）。
// 都挂在 handleReceiveConn 的成功分支——收件本身已经成功，
// 动作失败不回滚、不标红，只记日志。

import (
	"context"
	"log/slog"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"time"
)

// copyHashOnReceive 读「收完复制校验值」开关。
func (s *Service) copyHashOnReceive() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.settings.CopyHashOnReceive
}

// recvCommand 读「收完执行命令」配置（空 = 不执行）。
func (s *Service) recvCommand() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.settings.RecvCommand
}

// firstSavedDigest 取首个落盘文件的 sha256。Digests 与 SavedPaths
// 在协议层严格对齐（Result 组装处保证），长度不符视为异常直接放弃——
// 复制校验值是锦上添花，不值得为它冒险取错。
func firstSavedDigest(paths, digests []string) string {
	if len(paths) == 0 || len(digests) != len(paths) {
		return ""
	}
	return digests[0]
}

// recvCommandTimeout 是接收后命令的执行上限：扫描一个目录的杀毒软件
// 通常几秒内结束；30 秒还没完就该把线程让出来了。
const recvCommandTimeout = 30 * time.Second

// runRecvCommand 异步执行接收后命令。
//
// 路径经环境变量传递（YANKDROP_FILES 分号分隔 / YANKDROP_DEST /
// YANKDROP_COUNT），不拼进命令行——收件目录带空格是常态，命令行
// 拼接的引号转义在 cmd / 与 sh 之间没有可移植写法。
// 执行结果只进日志：这是用户自配的本机自动化，界面上无需打扰。
func runRecvCommand(cmdLine, dest string, paths []string, count int) {
	if strings.TrimSpace(cmdLine) == "" {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), recvCommandTimeout)
		defer cancel()
		var cmd *exec.Cmd
		if runtime.GOOS == "windows" {
			cmd = exec.CommandContext(ctx, "cmd", "/c", cmdLine)
		} else {
			cmd = exec.CommandContext(ctx, "sh", "-c", cmdLine)
		}
		cmd.Env = append(os.Environ(),
			"YANKDROP_FILES="+strings.Join(paths, ";"),
			"YANKDROP_DEST="+dest,
			"YANKDROP_COUNT="+strconv.Itoa(count),
		)
		out, err := cmd.CombinedOutput()
		if err != nil {
			slog.Warn("接收后命令执行失败", "cmd", cmdLine, "err", err, "out", truncateForLog(out))
			return
		}
		slog.Info("接收后命令执行完成", "cmd", cmdLine, "files", count, "out", truncateForLog(out))
	}()
}

// truncateForLog 把命令输出截到日志友好长度。
func truncateForLog(out []byte) string {
	s := strings.TrimSpace(string(out))
	if len(s) > 500 {
		return s[:500] + "…"
	}
	return s
}
