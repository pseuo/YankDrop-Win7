package webui

// 聊天保留期清理（第 10 项）。
//
// chat.PruneBefore 早就写好了（含完整的红线测试），但一直是死代码——
// 没有任何调用点。这里把它接上生命周期：
//
//   - 启动时先跑一次（用户设了 30 天，重启后就该立刻兑现）；
//   - 之后每 6 小时跑一次（聊天不是审计日志，但也不该在聊天时突然
//     少掉几屏历史；6 小时是个「大概率不在电脑前」的节拍）。
//
// 清理本身的纪律全在 chat.PruneBefore 里：只删超期消息、附件只认
// chat/files/ 子树、路径越出 files/ 直接跳过（绝不删用户原件）。

import (
	"context"
	"time"

	"github.com/yankdrop/client/internal/chat"
	"github.com/yankdrop/client/internal/crash"
)

// chatPruneInterval 是周期清理的节拍。
const chatPruneInterval = 6 * time.Hour

// startChatPrune 起清理循环。保留期为 0（永久保留）时完全不起——
// 不占一个每 6 小时醒来的 goroutine，也不写日志噪音。
func (s *Service) startChatPrune(ctx context.Context) {
	if s.Cfg().ChatRetentionDays <= 0 {
		return
	}
	crash.Guard("webui-chat-prune", func() {
		// 启动即清一次：设置改了保留期后，重启是用户最直接的
		// 「现在就执行」的手段，等 6 小时不符合预期。
		s.pruneChatOnce()
		tk := time.NewTicker(chatPruneInterval)
		defer tk.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-tk.C:
				s.pruneChatOnce()
			}
		}
	})
}

// pruneChatOnce 按当前保留期跑一轮清理。返回删掉的消息条数（测试用）。
//
// 每次都现读配置：周期任务里用户可能刚把 30 天改成 7 天，下一轮就该
// 按新值删，而不是等重启。
func (s *Service) pruneChatOnce() int {
	days := s.Cfg().ChatRetentionDays
	if days <= 0 {
		return 0
	}
	cutoff := time.Now().AddDate(0, 0, -days)
	msgs, files, err := chat.PruneBefore(cutoff)
	if err != nil {
		logf("聊天清理失败：%v", err)
		return 0
	}
	if msgs > 0 || files > 0 {
		// 只记数量，不记文件名/会话名——日志里不该出现聊天内容。
		logf("聊天清理：移除 %d 条超期消息、%d 个附件（保留期 %d 天）", msgs, files, days)
	}
	return msgs
}
