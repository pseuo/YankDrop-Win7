//go:build !windows

package instance

// Unix 单实例：flock(LOCK_EX | LOCK_NB)。锁随文件描述符关闭（进程退出）
// 自动释放，不需要也不应该手动 unlink——删掉锁文件会让「刚创建、还没
// 加锁」的进程与后来者各持一个 inode，锁形同虚设。
//
// 标准库 syscall 在 linux/darwin/bsd 上都提供 Flock，不引入 x/sys。

import (
	"errors"
	"os"
	"syscall"
)

func openExclusive(path string) (*os.File, error) {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		_ = f.Close()
		return nil, err
	}
	return f, nil
}

// isBusy 判断错误是否表示「锁被别人拿着」。EWOULDBLOCK 是 LOCK_NB 的
// 标准返回；EAGAIN 在部分平台上与之同值，一并认下。
func isBusy(err error) bool {
	return errors.Is(err, syscall.EWOULDBLOCK) || errors.Is(err, syscall.EAGAIN)
}
