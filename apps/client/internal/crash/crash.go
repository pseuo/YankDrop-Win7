// Package crash 实现客户端崩溃上报（NEW-4）。
//
// 产品边界（与「纯局域网对传输零可见」承诺的相容性）：
//   - **默认关闭**。只有用户显式打开（settings.json: crashReportEnabled）才工作。
//   - **只上报元数据**：版本 / 系统 / 架构 / 组件名 / panic 值 / 调用栈。
//     绝不包含设备名、对端、文件名、传输统计——一旦带上任何一项，
//     「崩溃」就不再是崩溃，而是遥测。
//   - **只在配了服务地址时发**：纯局域网模式（ServerURL 为空）连这一次 POST
//     都不会发生。上报走用户自己配的服务器，不是厂商的收集端点。
//   - fire-and-forget：上报失败静默（进程多半已经处在崩溃路径上，
//     为一次上报失败阻塞退出没有任何意义）。
package crash

import (
	"bytes"
	"encoding/json"
	"net/http"
	"runtime"
	"sync"
	"time"
)

// Config 是上报的全部前提条件。由 desktop.Service 在设置变化时刷新。
type Config struct {
	Enabled   bool   // 用户显式开关（默认 false）
	ServerURL string // 用户配置的服务地址；空 = 纯局域网，绝不发
	Version   string // 客户端版本，随包构建
}

var (
	mu  sync.RWMutex
	cfg Config
)

// Configure 刷新上报配置。任何时刻都线程安全。
func Configure(c Config) {
	c.ServerURL = trimTrailingSlash(c.ServerURL)
	mu.Lock()
	cfg = c
	mu.Unlock()
}

// Enabled 返回当前是否会上报（测试与诊断页用）。
func Enabled() bool {
	mu.RLock()
	defer mu.RUnlock()
	return cfg.Enabled && cfg.ServerURL != ""
}

// maxStackBytes 是上报调用栈的截断长度：栈里不含用户数据，
// 但一个深递归的栈可能几 MB，没必要全部出网。
const maxStackBytes = 8 << 10

// payload 与服务端 /api/client/crash 的校验 schema 对齐。
type payload struct {
	Version    string `json:"version"`
	OS         string `json:"os"`
	Arch       string `json:"arch"`
	Component  string `json:"component"`
	Panic      string `json:"panic"`
	Stack      string `json:"stack,omitempty"`
	OccurredAt string `json:"occurredAt"`
}

// Report 上报一次崩溃。永不阻塞、永不 panic：
// 它最常被调用的位置是 recover 之后——在这里再抛一次是荒谬的。
func Report(component string, rec any) {
	mu.RLock()
	c := cfg
	mu.RUnlock()

	if !c.Enabled || c.ServerURL == "" {
		return
	}

	stack := stackSnapshot()
	if len(stack) > maxStackBytes {
		stack = stack[:maxStackBytes]
	}

	body, err := json.Marshal(payload{
		Version:    c.Version,
		OS:         runtime.GOOS,
		Arch:       runtime.GOARCH,
		Component:  component,
		Panic:      stringify(rec),
		Stack:      string(stack),
		OccurredAt: time.Now().UTC().Format(time.RFC3339),
	})
	if err != nil {
		return
	}

	url := c.ServerURL + "/api/client/crash"
	req, err := http.NewRequest(http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		return
	}
	req.Header.Set("Content-Type", "application/json")

	go func() {
		client := &http.Client{Timeout: 5 * time.Second}
		res, err := client.Do(req)
		if err == nil {
			_ = res.Body.Close()
		}
		// 响应内容不读不记：上报本身不该有任何后续交互
	}()
}

// Guard 包装一个 goroutine：panic 被捕获、上报，然后 goroutine 安静退出。
// 用它替代裸 `go func()`，否则一次未捕获的 panic 直接带走整个进程——
// 而 UI 层（Wails）在事件回调里 panic 时，用户看到的常常只是「点了没反应」。
func Guard(component string, fn func()) {
	go func() {
		defer func() {
			if rec := recover(); rec != nil {
				Report(component, rec)
			}
		}()
		fn()
	}()
}

// Recover 在主 goroutine 里使用：捕获 panic、上报，然后**重新 panic**。
// 重新抛出保持进程的崩溃语义（退出码、崩溃日志一个不少），
// 上报只是多拷贝一份证据。
func Recover(component string) {
	if rec := recover(); rec != nil {
		Report(component, rec)
		panic(rec)
	}
}

func stackSnapshot() []byte {
	buf := make([]byte, maxStackBytes+256)
	n := runtime.Stack(buf, false)
	return buf[:n]
}

func stringify(rec any) string {
	switch v := rec.(type) {
	case error:
		return v.Error()
	case string:
		return v
	default:
		b, err := json.Marshal(v)
		if err != nil {
			return "unknown panic value"
		}
		s := string(b)
		if len(s) > 500 {
			s = s[:500]
		}
		return s
	}
}

func trimTrailingSlash(s string) string {
	for len(s) > 0 && s[len(s)-1] == '/' {
		s = s[:len(s)-1]
	}
	return s
}
