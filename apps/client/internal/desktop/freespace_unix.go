//go:build !windows

package desktop

// 收件前检查磁盘剩余空间：类 Unix 走 statfs。

import "golang.org/x/sys/unix"

func freeSpace(path string) int64 {
	var st unix.Statfs_t
	if err := unix.Statfs(path, &st); err != nil {
		return 0
	}
	free := int64(st.Bavail) * int64(st.Bsize)
	if free < 0 {
		return 0
	}
	return free
}
