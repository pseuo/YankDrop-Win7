package desktop

// 剪贴板取回：从对方设备把**它的**剪贴板内容拉到本机。
//
// 之前的方向只有「我把剪贴板发过去」（SendText / 热键），而跨设备复制的
// 高频另一半是「把对面那段内容拿过来」——在 A 机复制了一个链接，走到
// B 机想粘。协议层是 quic.PullClipboard 的一个 clip-req 帧；信任规则在
// 对端那一侧（只对白名单设备交出剪贴板），本机这一侧只管发起与落剪贴板。
//
// 为什么取回也走同一个通道：内容本身就是「对方发的一段文本」，落盘校验、
// 指纹信任、错误码全部复用，不需要第二条协议。

import (
	"context"
	"strings"
	"time"

	"github.com/yankdrop/client/internal/crash"
	"github.com/yankdrop/client/internal/transfer"
)

// PullClipboardFrom 向指定设备发起剪贴板取回；成功后内容进本机剪贴板。
// 方法立即返回，取回在后台执行，结果通过 toast 告知。
func (s *Service) PullClipboardFrom(addr, fingerprint string) error {
	addr = strings.TrimSpace(addr)
	if addr == "" {
		return errCode(ErrCodeNoTarget)
	}
	if s.app == nil {
		return errCode(ErrCodeNotReady)
	}

	s.mu.Lock()
	peer := s.peerDisplayName(addr)
	s.mu.Unlock()

	crash.Guard("pull-clipboard", func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		text, err := transfer.PullClipboard(ctx, addr, fingerprint)
		if err != nil {
			s.emit(EventToast, msg(s.currentLang(),
				"取回剪贴板失败：", "Couldn't pull the clipboard: ")+err.Error())
			return
		}
		if !s.app.Clipboard.SetText(text) {
			s.emit(EventToast, msg(s.currentLang(), "已取回，但写入剪贴板失败", "Pulled, but couldn't write to clipboard"))
			return
		}
		s.emit(EventToast, msg(s.currentLang(),
			"已取回「"+peer+"」的剪贴板内容",
			"Pulled the clipboard from \""+peer+"\""))
	})
	return nil
}
