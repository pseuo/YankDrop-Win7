package desktop

import (
	"fmt"
	"sync"
	"testing"
	"time"
)

/*
 * 并发追加不能丢记录。
 *
 * 群发到多台设备时，每台的收尾 goroutine 都会 appendHistory；其中任何一个
 * 撞上体积阈值还会顺手压缩（读全部 → 写 .tmp → rename）。没有互斥的话，
 * 压缩窗口里追加的那条会随着 rename 一起消失——不报错，用户只是发现
 * 「刚才传的那次没记录」。
 *
 * 这个用例不构造 3 MB 触发压缩（太慢），只验证并发追加本身不丢不串；
 * 配合 -race 能覆盖掉共享状态的问题。
 */
func TestConcurrentAppendKeepsEveryRecord(t *testing.T) {
	t.Setenv("APPDATA", t.TempDir())

	const n = 40
	var wg sync.WaitGroup
	wg.Add(n)
	for i := 0; i < n; i++ {
		go func(i int) {
			defer wg.Done()
			_ = appendHistory(HistoryDTO{
				Time:      time.Now().Unix(),
				Direction: "send",
				Peer:      fmt.Sprintf("peer-%d", i),
				FileName:  fmt.Sprintf("f-%d.bin", i),
				FileCount: 1, TotalBytes: int64(i), OK: true,
			})
		}(i)
	}
	wg.Wait()

	all := loadHistory()
	if len(all) != n {
		t.Fatalf("应有 %d 条记录，实际 %d 条（丢了 %d）", n, len(all), n-len(all))
	}
	seen := make(map[string]bool, n)
	for _, r := range all {
		seen[r.Peer] = true
	}
	for i := 0; i < n; i++ {
		if !seen[fmt.Sprintf("peer-%d", i)] {
			t.Fatalf("peer-%d 的记录丢了", i)
		}
	}
}
