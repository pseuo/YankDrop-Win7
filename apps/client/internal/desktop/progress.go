package desktop

// 进度事件的合并发送。
//
// 背景：每笔传输自己按 120ms 节流，N 台并发时就是 N×8 帧/秒，每帧都要跨一次
// Go→JS 的桥（JSON 序列化 + 事件派发）。10 台设备一起发的时候，光是把进度送到
// 界面上就要占掉主线程不小的一块，而用户根本看不出 8 帧/秒和 10 帧/秒的区别。
//
// 这里在 Go 侧做一层合并：同一笔任务只保留「最新一帧」，每 100ms 统一推一次。
// 帧数与并发设备数无关，恒定 10 帧/秒。

import (
	"time"

	"github.com/yankdrop/client/internal/crash"
)

// progressFlushInterval 是合并窗口。100ms 与前端之前的 120ms 节流基本等价，
// 但把「N 笔各自的时钟」换成了「一个全局时钟」。
const progressFlushInterval = 100 * time.Millisecond

/**
 * submitProgress 记录一笔任务的最新进度，必要时启动合并发送。
 *
 * 没有待发数据时 goroutine 会自行退出（见 flushLoop），因此不会常驻一个
 * 空转的 ticker——传输空闲时这个功能完全不占资源。
 */
func (s *Service) submitProgress(dto ProgressDTO) {
	if dto.TaskID == "" {
		// 没有任务号的帧无法合并且前端也认不了，直接按老路径发出去。
		s.emit(EventTransferProgress, dto)
		return
	}

	s.hubMu.Lock()
	if s.hubLatest == nil {
		s.hubLatest = make(map[string]ProgressDTO, 4)
	}
	s.hubLatest[dto.TaskID] = dto
	if !s.hubFlush {
		s.hubFlush = true
		crash.Guard("progress-flush", s.flushProgress)
	}
	s.hubMu.Unlock()

	// 托盘「正在传输」动态项：同一帧顺手喂给任务登记表（tray_transfer.go）。
	s.trayTaskProgress(dto)
}

func (s *Service) flushProgress() {
	ticker := time.NewTicker(progressFlushInterval)
	defer ticker.Stop()

	for range ticker.C {
		s.hubMu.Lock()
		if len(s.hubLatest) == 0 {
			// 没有新数据：停表退出，下一次 submitProgress 会重新拉起。
			s.hubFlush = false
			s.hubMu.Unlock()
			return
		}
		batch := make([]ProgressDTO, 0, len(s.hubLatest))
		for _, d := range s.hubLatest {
			batch = append(batch, d)
		}
		s.hubLatest = make(map[string]ProgressDTO, len(batch))
		s.hubMu.Unlock()

		s.emit(EventTransferProgressBatch, batch)
	}
}
