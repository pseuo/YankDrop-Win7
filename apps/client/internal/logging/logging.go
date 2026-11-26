// Package logging 给客户端一个「总得有地方落字」的日志设施。
//
// 在它出现之前，客户端里没有任何日志：证书写盘失败、TOFU 指纹写失败、
// 自动下载失败……全部静默。用户报障时没有任何可查的东西，支持者只能
// 让用户「再试一次看看」。
//
// 为什么不用 log/slog：Win7 构建线跑 Go 1.20，标准库里没有 log/slog，
// 而 build-win7.sh 原先要为此在构建副本里生成一个同签名 shim。这个包
// 的四个入口（Debug/Info/Warn/Error）本来就是 shim 的形态，索性让全项目
// 只依赖这一处——构建脚本里的整段替换逻辑随之失去意义，Win7 线也少一个
// 「替换不彻底就编不过」的隐患。
//
// 设计约束（与项目的隐私承诺一致）：
//   - 日志只落本机用户配置目录下的 logs/，绝不出网；
//   - 只记事件与错误，不记文件名、对端设备名、地址簿内容——排障需要的是
//     「哪一步失败、为什么」，不是「用户传了什么」；
//   - 体积有界：单文件超过 5 MB 轮转，保留 7 份，满了自动丢弃最旧的；
//   - 打不开日志文件（权限/磁盘满）绝不影响主流程：退回只写 stderr。
package logging

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/yankdrop/client/internal/config"
)

const (
	maxLogBytes = 5 << 20 // 单文件 5 MB
	maxLogFiles = 7       // 保留 yankdrop.log.1 ~ .7
	filePerm    = 0o600
)

// Level 是日志级别。数值越大越严重；默认 Info（Debug 需 YANKDROP_LOG=debug）。
type Level int32

const (
	LevelDebug Level = iota
	LevelInfo
	LevelWarn
	LevelError
)

func (l Level) String() string {
	switch l {
	case LevelDebug:
		return "DEBUG"
	case LevelWarn:
		return "WARN"
	case LevelError:
		return "ERROR"
	default:
		return "INFO"
	}
}

// rotatingWriter 是按大小轮转的日志写入器。
//
// 为什么不用 lumberjack 之类的库：轮转逻辑总共 60 行，引一个依赖换不来
// 任何这里需要的东西；且轮转必须与「保留份数」一起收紧，否则日志目录
// 会悄悄吃掉用户几百 MB。
type rotatingWriter struct {
	mu   sync.Mutex
	path string
	f    *os.File
	size int64
}

func newRotatingWriter(path string) *rotatingWriter {
	return &rotatingWriter{path: path}
}

func (w *rotatingWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.f == nil {
		f, err := os.OpenFile(w.path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, filePerm)
		if err != nil {
			// 打不开就静默丢弃：日志永远不能成为新的故障点
			return len(p), nil
		}
		w.f = f
		if info, err := f.Stat(); err == nil {
			w.size = info.Size()
		}
	}
	if w.size+int64(len(p)) > maxLogBytes {
		w.rotateLocked()
	}
	n, err := w.f.Write(p)
	w.size += int64(n)
	if err != nil {
		// 写失败（磁盘满等）：关掉重开一次，还不行就丢弃，不再滚雪球
		_ = w.f.Close()
		w.f = nil
		w.size = 0
	}
	return n, nil
}

// rotateLocked 关闭当前文件并把 .1~.6 顺移、.7 丢弃。调用方须持有 mu。
func (w *rotatingWriter) rotateLocked() {
	if w.f != nil {
		_ = w.f.Close()
		w.f = nil
		w.size = 0
	}
	for i := maxLogFiles - 1; i >= 1; i-- {
		old := fmt.Sprintf("%s.%d", w.path, i)
		next := fmt.Sprintf("%s.%d", w.path, i+1)
		_ = os.Rename(old, next)
	}
	_ = os.Rename(w.path, w.path+".1")
}

// Close 落盘并关闭（进程退出时调用；不关也不丢数据，OS 会收尾）。
func (w *rotatingWriter) Close() {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.f != nil {
		_ = w.f.Close()
		w.f = nil
	}
}

/* ── 全局状态 ── */

var (
	stateMu sync.Mutex
	level   = LevelInfo
	out     io.Writer = os.Stderr
	// current 记录 Init 装上的文件 writer，供 Close 关闭。
	// 测试里尤其重要：Windows 上打开着的日志文件会让 t.TempDir 的清理
	// 直接失败（进程无法删除被占用的文件），每个测试收尾必须 Close。
	current *rotatingWriter
)

// Dir 返回日志目录（设置页「打开日志文件夹」用）。目录在 Init 时创建；
// 未初始化时也返回配置路径（界面拿它展示/打开，目录不存在由调用方处理）。
func Dir() string {
	d, _ := defaultDir()
	return d
}

// Init 建立日志输出：写轮转文件 + 标准错误（CLI 场景 stderr 天然可见）。
// 文件打不开时退化为只写 stderr，主流程不受影响。
// 返回关闭函数（可为 nil），进程退出时调用以落盘。
func Init() func() {
	dir, err := defaultDir()
	if err == nil {
		err = os.MkdirAll(dir, 0o755)
	}
	var w *rotatingWriter
	if err == nil {
		w = newRotatingWriter(filepath.Join(dir, "yankdrop.log"))
	}
	stateMu.Lock()
	level = levelFromEnv()
	current = w
	if w != nil {
		out = io.MultiWriter(w, os.Stderr)
	} else {
		out = os.Stderr
	}
	stateMu.Unlock()
	if w == nil {
		return nil
	}
	return w.Close
}

// Close 关闭 Init 打开的日志文件（幂等，未 Init 过是空操作）。
// 测试收尾必须调它，否则 Windows 上 TempDir 清不掉。
func Close() {
	stateMu.Lock()
	w := current
	current = nil
	out = os.Stderr
	stateMu.Unlock()
	if w != nil {
		w.Close()
	}
}

// SetLevel 动态调整级别（调试开关用）。
func SetLevel(l Level) {
	stateMu.Lock()
	level = l
	stateMu.Unlock()
}

// levelFromEnv：默认 Info；YANKDROP_LOG=debug 打开 Debug。
func levelFromEnv() Level {
	if strings.EqualFold(strings.TrimSpace(os.Getenv("YANKDROP_LOG")), "debug") {
		return LevelDebug
	}
	return LevelInfo
}

/* ── 四个入口（与 log/slog 的同名方法同签名） ── */

func Debug(msg string, args ...any) { emit(LevelDebug, msg, args...) }
func Info(msg string, args ...any)  { emit(LevelInfo, msg, args...) }
func Warn(msg string, args ...any)  { emit(LevelWarn, msg, args...) }
func Error(msg string, args ...any) { emit(LevelError, msg, args...) }

// emit 拼一行写出去：`时间 级别 消息 k=v k=v`。
// 键值成对；落单的最后一个参数按值输出（与旧 shim 的容错一致）。
func emit(l Level, msg string, args ...any) {
	stateMu.Lock()
	if l < level || out == nil {
		stateMu.Unlock()
		return
	}
	w := out
	stateMu.Unlock()

	var b strings.Builder
	b.Grow(48 + len(msg) + len(args)*16)
	b.WriteString(time.Now().Format("2006-01-02T15:04:05.000"))
	b.WriteByte(' ')
	b.WriteString(l.String())
	b.WriteByte(' ')
	b.WriteString(msg)
	for i := 0; i < len(args); i += 2 {
		b.WriteByte(' ')
		if i+1 < len(args) {
			fmt.Fprintf(&b, "%v=%v", args[i], args[i+1])
		} else {
			fmt.Fprintf(&b, "%v", args[i])
		}
	}
	b.WriteByte('\n')
	// 写失败只能吞掉：日志不是故障点。
	_, _ = io.WriteString(w, b.String())
}

func defaultDir() (string, error) {
	base, err := config.Dir()
	if err != nil {
		return "", err
	}
	return filepath.Join(base, "logs"), nil
}
