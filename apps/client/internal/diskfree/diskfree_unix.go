//go:build !windows

package diskfree

import "syscall"

// free 走 statfs 取卷的可用字节数（Bavail 是「非特权用户也能用」的量）。
//
// 用标准库 syscall 而不是 x/sys/unix：两者字段名一致，但标准库不引入
// 额外依赖，Win7 那条构建线（Go 1.20）不会被 x/sys 的 go 指令版本卡住。
func free(path string) int64 {
	var st syscall.Statfs_t
	if err := syscall.Statfs(path, &st); err != nil {
		return 0
	}
	avail := int64(st.Bavail)
	bsize := int64(st.Bsize)
	if avail <= 0 || bsize <= 0 {
		return 0
	}
	freeBytes := avail * bsize
	if freeBytes <= 0 {
		return 0
	}
	return freeBytes
}
