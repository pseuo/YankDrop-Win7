package desktop

// 统计报表：近 30 天的聚合卡片。
//
// 数据都在 history.jsonl（方向、字节数、设备、成功率、耗时），差的只是
// 一个「按时间窗聚合」的视图。汇总口径与记录页一致：**只算成功的传输**——
// 传了一半断开的 2 GB 不该抬高「近 30 天送达」，那正是用户唯一会拿去
// 说「我传了多少」的数字。
//
// 隐私边界不变：全部数据来自本机历史文件，聚合在本机完成，永不上报。

import "time"

// StatsDTO 是近 30 天的聚合结果，供记录页的统计卡片。
type StatsDTO struct {
	// Days 固定 30：窗口写死，避免前端自己再算一遍口径。
	Days int `json:"days"`
	// Bytes / Count 只统计成功的传输。
	Bytes int64 `json:"bytes"`
	Count int   `json:"count"`
	// SentBytes / RecvBytes 分方向的字节数，回答「发得多还是收得多」。
	SentBytes int64 `json:"sentBytes"`
	RecvBytes int64 `json:"recvBytes"`
	// FailCount 是窗口内的失败笔数，成功率 = Count / (Count + FailCount)。
	FailCount int `json:"failCount"`
	// TopSend / TopRecv 是最常发给 / 最常收自的对端（次数最多者）。
	TopSend string `json:"topSend,omitempty"`
	TopRecv string `json:"topRecv,omitempty"`
	// PerDay 是窗口内逐日的成功字节（从旧到新，30 个元素），
	// 前端画 sparkline 用；没有记录的天是 0。
	PerDay []int64 `json:"perDay"`
}

// Stats30d 聚合最近 30 天的传输记录。空历史返回全零结构（不是错误）。
func (s *Service) Stats30d() StatsDTO {
	const window = 30 * 24 * time.Hour
	now := time.Now()
	// 逐日桶按「本地日」切：用户看的是自己的日历，不是 UTC。
	todayStart := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, now.Location())
	cutoff := todayStart.Add(-window).Unix()

	out := StatsDTO{Days: 30, PerDay: make([]int64, 30)}
	sendTally := map[string]int{}
	recvTally := map[string]int{}

	for _, r := range loadHistory() {
		if r.Time < cutoff {
			continue
		}
		if r.OK {
			out.Count++
			out.Bytes += r.TotalBytes
			if r.Direction == "send" {
				out.SentBytes += r.TotalBytes
				if r.Peer != "" {
					sendTally[r.Peer]++
				}
			} else if r.Direction == "recv" {
				out.RecvBytes += r.TotalBytes
				if r.Peer != "" {
					recvTally[r.Peer]++
				}
			}
			// 落进对应的日子：dayIdx 0 = 29 天前，29 = 今天。
			if dayIdx := 29 - int((todayStart.Unix()-r.Time)/86400); dayIdx >= 0 && dayIdx < 30 {
				out.PerDay[dayIdx] += r.TotalBytes
			}
			continue
		}
		out.FailCount++
	}

	out.TopSend = topOf(sendTally)
	out.TopRecv = topOf(recvTally)
	return out
}

// topOf 取计数最多的对端；空表返回空串。
func topOf(tally map[string]int) string {
	best, n := "", 0
	for k, v := range tally {
		if v > n {
			best, n = k, v
		}
	}
	return best
}
