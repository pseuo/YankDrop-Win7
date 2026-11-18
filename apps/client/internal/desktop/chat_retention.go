package desktop

// 聊天消息保留期的每日清理循环。
//
// 触发时机：启动后等一拍（不与接收/发现的启动 IO 抢场），然后每 24h 一次。
// 设置为 0（永久保留，默认）时空转——清理是 opt-in 的，绝不静默删用户历史。

import (
	"log/slog"
	"time"

	"github.com/yankdrop/client/internal/chat"
	"github.com/yankdrop/client/internal/crash"
)

// chatRetentionInterval 是清理循环的节拍。
const chatRetentionInterval = 24 * time.Hour

func (s *Service) startChatRetention() {
	crash.Guard("chat-retention", func() {
		// 启动先让路：首屏、接收、发现、聊天服务都起来后再动磁盘
		time.Sleep(3 * time.Second)
		for {
			s.mu.Lock()
			days := s.settings.ChatRetentionDays
			s.mu.Unlock()
			if days > 0 {
				msgs, files, err := chat.PruneBefore(time.Now().AddDate(0, 0, -days))
				if err != nil {
					slog.Warn("聊天保留期清理失败", "err", err)
				} else if msgs+files > 0 {
					// 只落日志不弹 toast：清理是用户自己设的策略，
					// 「删了 200 条旧消息」不是需要打扰人的事件。
					slog.Info("聊天保留期清理完成", "messages", msgs, "files", files, "retentionDays", days)
				}
			}
			select {
			case <-time.After(chatRetentionInterval):
			case <-s.ensureCtx().Done():
				return
			}
		}
	})
}
