package desktop

// 日志入口与「收完打开目录」的小助手。
//
// 零日志是客户端报障成本高企的根本原因：证书写盘失败、指纹写失败、
// 自动下载失败，用户界面上什么都看不到，支持者手里也没有任何证据。
// internal/logging 提供轮转文件 + slog，这里只暴露两个动作：
//   - OpenLogFolder：设置页「打开日志文件夹」——历史记录页早就有同款
//     「打开所在目录」的交互，日志没有理由更难找。
//   - openFolderOnReceive：读一次设置（收件路径在 handleReceiveConn 调用）。

import (
	"log/slog"
	"os"

	"github.com/yankdrop/client/internal/logging"
)

// OpenLogFolder 在文件管理器里打开日志目录。目录不存在时先建出来：
// 「打不开文件夹」这种失败比没有日志更让人恼火。
func (s *Service) OpenLogFolder() error {
	dir := logging.Dir()
	if dir == "" {
		return errCodeDetail(ErrCodeNotReady, "log dir unavailable")
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	slog.Info("打开日志文件夹", "dir", dir)
	openInFileManager(dir)
	return nil
}

// openFolderOnReceive 读取「收完自动打开目录」设置。
func (s *Service) openFolderOnReceive() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.settings.OpenFolderOnReceive
}
