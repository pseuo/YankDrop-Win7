// Package logging 给客户端一个「总得有地方落字」的日志设施。
//
// 在它出现之前，internal/desktop 里没有任何 log/slog：证书写盘失败、
// TOFU 指纹写失败、自动下载失败……全部静默。用户报障时没有任何可查的
// 东西，支持者只能让用户「再试一次看看」。
//
// 设计约束（与项目的隐私承诺一致）：
//   - 日志只落本机用户配置目录下的 logs/，绝不出网；
//   - 只记事件与错误，不记文件名、对端设备名、地址簿内容——排障需要的是
//     「哪一步失败、为什么」，不是「用户传了什么」；
//   - 体积有界：单文件超过 5 MB 轮转，保留 7 份，满了自动丢弃最旧的；
//   - 打不开日志文件（权限/磁盘满）绝不影响主流程：退回 io.Discard。
package logging

import (
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"sync"

	"github.com/yankdrop/client/internal/config"
)

const (
	maxLogBytes = 5 << 20 // 单文件 5 MB
	maxLogFiles = 7       // 保留 yankdrop.log.1 ~ .7
	filePerm    = 0o600
)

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

// Dir 返回日志目录（设置页「打开日志文件夹」用）。
// 目录在 Init 时已创建；未初始化时返回空串。
func Dir() string {
	return dirOnce()
}

// current 记录 Init 装上的文件 writer，供 Close 关闭。
// 测试里尤其重要：Windows 上打开着的日志文件会让 t.TempDir 的清理
// 直接失败（进程无法删除被占用的文件），每个测试收尾必须 Close。
var current *rotatingWriter

// Init 建立全局 slog：写轮转文件 + 标准错误（CLI 场景 stderr 天然可见）。
// 文件打不开时退化为只写 stderr，主流程不受影响。
// 返回关闭函数（可为 nil），进程退出时调用以落盘。
func Init() func() {
	dir, err := defaultDir()
	if err != nil {
		slog.SetDefault(slog.New(slog.NewTextHandler(os.Stderr, handlerOpts())))
		return nil
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		slog.SetDefault(slog.New(slog.NewTextHandler(os.Stderr, handlerOpts())))
		return nil
	}
	w := newRotatingWriter(filepath.Join(dir, "yankdrop.log"))
	current = w
	core := slog.New(slog.NewTextHandler(io.MultiWriter(w, os.Stderr), handlerOpts()))
	slog.SetDefault(core)
	return w.Close
}

// Close 关闭 Init 打开的日志文件（幂等，未 Init 过是空操作）。
// 测试收尾必须调它，否则 Windows 上 TempDir 清不掉。
func Close() {
	if current != nil {
		current.Close()
		current = nil
	}
}

func handlerOpts() *slog.HandlerOptions {
	// Level: Info 起步；调试时用 YANKDROP_LOG=debug 打开 Debug。
	if os.Getenv("YANKDROP_LOG") == "debug" {
		return &slog.HandlerOptions{Level: slog.LevelDebug}
	}
	return &slog.HandlerOptions{Level: slog.LevelInfo}
}

func defaultDir() (string, error) {
	base, err := config.Dir()
	if err != nil {
		return "", err
	}
	return filepath.Join(base, "logs"), nil
}

func dirOnce() string {
	d, _ := defaultDir()
	return d
}
