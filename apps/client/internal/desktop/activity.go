package desktop

// 设备活跃度：从本机传输记录聚合出「和谁传过、传了多少次、最近一次何时」，
// 再结合 mDNS 的 LastSeen 给出一个便于界面显示的活跃等级。
// 全部数据来自本机 history.jsonl，永不上报。

import "time"

// refreshPeerStats 从历史记录重算每台对端的活跃度摘要。
// 只在启动时与每笔传输完成后调用——peerDTO 本身不读盘。
func (s *Service) refreshPeerStats() {
	stats := make(map[string]peerActivity)
	for _, h := range loadHistory() {
		if !h.OK || h.Direction != "send" && h.Direction != "recv" {
			continue
		}
		fp := normalizeFingerprint(h.PeerFingerprint)
		if fp == "" {
			continue // 没有指纹的记录无法可靠归属到某台设备
		}
		a := stats[fp]
		a.TransferCount++
		if h.Time > a.LastTransfer {
			a.LastTransfer = h.Time
		}
		stats[fp] = a
	}
	s.peerMu.Lock()
	s.peerStats = stats
	s.peerMu.Unlock()
}

func normalizeFingerprint(fp string) string {
	out := make([]rune, 0, len(fp))
	for _, r := range fp {
		if (r >= '0' && r <= '9') || (r >= 'a' && r <= 'f') || (r >= 'A' && r <= 'F') {
			out = append(out, r)
		}
	}
	return string(out)
}

// activityOf 结合指纹统计与设备上次被看到的时间，给出活跃度等级。
//
// hot   —— 最近 10 分钟有过成功传输（真正在用）
// warm  —— 今天传输过，或此刻能被 mDNS 看到
// cold  —— 更早 / 仅历史记录
func (s *Service) activityOf(fp string, lastSeenUnix int64) (activity string, lastTransfer int64, count int) {
	s.peerMu.RLock()
	a := s.peerStats[normalizeFingerprint(fp)]
	s.peerMu.RUnlock()

	lastTransfer = a.LastTransfer
	count = a.TransferCount
	now := time.Now().Unix()

	switch {
	case a.LastTransfer > 0 && now-a.LastTransfer <= 600:
		activity = "hot"
	case a.LastTransfer > 0 && isSameDay(now, a.LastTransfer):
		activity = "warm"
	case lastSeenUnix > 0 && now-lastSeenUnix <= 600:
		activity = "warm" // 此刻在线，即便还没传过
	default:
		activity = "cold"
	}
	return
}

func isSameDay(a, b int64) bool {
	ay, am, ad := time.Unix(a, 0).Date()
	by, bm, bd := time.Unix(b, 0).Date()
	return ay == by && am == bm && ad == bd
}
