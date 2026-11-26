// Package instance 保证同一台机器上只有一个 yankdrop ui 在跑。
//
// 为什么需要：双击 exe 两次、或者开机自启之后用户又手动点了一次，
// 会起第二个进程去抢同一个界面端口——第二个必然报「端口被占用」，
// 用户看到的是一个一闪而过的错误窗口，而界面上那个实例其实好好的。
// 更糟的是两个实例各自持有一份接收端与聊天状态，谁都只看到一半。
//
// 做法是**文件锁**而不是「探测端口」：端口可能是用户用 --addr 改过的，
// 而且「端口被占用」不代表占用者就是自己人（别的程序也可能占着 8588）。
// 锁文件落在配置目录里，进程退出（含崩溃）时由操作系统释放——不留
// 「上次没删掉，这次永远起不来」的死结。
package instance

import (
	"errors"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"strings"
)

// 锁文件与地址文件的名字。都在配置目录里。
const (
	lockFileName = "ui.lock"
	urlFileName  = "ui-url.txt"
)

// Lock 是已持有的单实例锁。Release 之后本进程不再持有。
type Lock struct {
	f    *os.File
	path string
}

// ErrAlreadyRunning 由 Acquire 之外的入口使用；Acquire 本身用布尔值
// 表达「已有实例」，调用方不需要判错。
var ErrAlreadyRunning = errors.New("已有实例在运行")

// Acquire 尝试独占 dir 下的 ui.lock。
//
// 返回 (lock, true, nil) 表示拿到锁，本进程是唯一实例；
// 返回 (nil, false, nil) 表示已有实例在跑，这不是错误；
// 只有文件系统真的出问题（权限、磁盘）才返回 error。
//
// 锁的语义：Windows 上是不共享的独占句柄，Unix 上是 flock(LOCK_EX)。
// 两者都随进程退出自动释放，锁文件本身**不删**——删了会和「刚打开
// 文件、还没来得及加锁」的下一个进程赛跑（经典的 unlink 竞态）。
func Acquire(dir string) (*Lock, bool, error) {
	if strings.TrimSpace(dir) == "" {
		return nil, false, errors.New("配置目录为空")
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, false, err
	}
	p := filepath.Join(dir, lockFileName)
	f, err := openExclusive(p)
	if err != nil {
		if isBusy(err) {
			return nil, false, nil
		}
		return nil, false, err
	}
	return &Lock{f: f, path: p}, true, nil
}

// Release 放开锁。可重复调用。
func (l *Lock) Release() error {
	if l == nil || l.f == nil {
		return nil
	}
	err := l.f.Close()
	l.f = nil
	return err
}

// WriteURL 记下本实例的界面地址，供后来者把浏览器指过来。
// 0600：只有本用户能读，避免同机其他账户拿到界面入口。
func WriteURL(dir, uiURL string) error {
	p := filepath.Join(dir, urlFileName)
	// 先删再写：WriteFile 会截断，但显式删掉能保证旧内容不会在
	// 「写入失败」时残留一半。
	_ = os.Remove(p)
	return os.WriteFile(p, []byte(uiURL), 0o600)
}

// ClearURL 删掉地址文件。调用时机必须在 Release **之前**：
// 先放锁再清文件，会和刚拿到锁、已经写好自己地址的新实例赛跑，
// 把它的地址删掉。
func ClearURL(dir string) {
	_ = os.Remove(filepath.Join(dir, urlFileName))
}

// ReadURL 读回上一个实例记录的界面地址；读不到或不安全时返回空串。
//
// 这个文件在配置目录里，但仍然按**不可信输入**处理：它可能被替换成
// http://evil.example/ 之类，直接丢给浏览器就是一次点击劫持。所以只
// 放行「http + 回环 IP + 带端口 + 无凭据/查询/片段」的形态——
// 与 Start 写进来的值完全同构，多一个字符都不认。
func ReadURL(dir string) string {
	b, err := os.ReadFile(filepath.Join(dir, urlFileName))
	if err != nil {
		return ""
	}
	raw := strings.TrimSpace(string(b))
	if raw == "" || len(raw) > 300 {
		return ""
	}
	u, err := url.Parse(raw)
	if err != nil {
		return ""
	}
	if u.Scheme != "http" || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return ""
	}
	ip := net.ParseIP(u.Hostname())
	if ip == nil || !ip.IsLoopback() {
		return ""
	}
	if u.Port() == "" || u.Path != "" {
		return ""
	}
	return u.String()
}
