package desktop

// 面向前端的错误码。
//
// 为什么不再直接把中文 error 抛给前端：英文界面上会原样显示
// 「没有可发送的文件」夹在一句英文里，用户看到的就是半截翻译。
// 这里把「能给用户看的那类」校验错误码化，前端按 code 翻译；
// 传输层的技术细节（对端返回的原因、系统调用错误）仍以 detail 追加，
// 因为那本来就该原样呈现给排障的人，硬翻反而丢信息。
//
// 协议：Error() 返回 "yd:<code>" 或 "yd:<code>|<detail>"。
// 前端用正则 /yd:([a-z0-9-]+)(?:\|(.*))?/s 提取。

import (
	"context"
	"errors"
	"strings"

	"github.com/yankdrop/client/internal/transfer"
)

// 用户可见的错误码。新增时记得在 frontend/src/i18n.js 的 err.* 下补两条。
const (
	ErrCodeNoTarget    = "no-target"
	ErrCodeNoFiles     = "no-files"
	ErrCodeTextEmpty   = "text-empty"
	ErrCodeTextTooLong = "text-too-long"
	ErrCodeNameEmpty   = "name-empty"
	ErrCodePortInvalid = "port-invalid"
	ErrCodeNotReady    = "not-ready"
	ErrCodeBusy        = "busy"
	ErrCodeNoInstaller = "no-installer"
	// ErrCodeInstallerStale：本地找到的安装包版本与当前客户端不一致。
	// 「发他新版」直传旧包会加剧版本碎片，后端直接拒绝（fail closed），
	// 前端转而引导用下载页。
	ErrCodeInstallerStale = "installer-stale"
	ErrCodeBadAddr        = "bad-addr"
	ErrCodePeerRejected   = "peer-rejected"
	ErrCodePeerTimeout    = "peer-timeout"
	ErrCodeCanceled       = "canceled"
	ErrCodeShareOff       = "share-off"
	ErrCodeShareFailed    = "share-failed"
	// 网盘：共享没开 / 还没选共享目录。与互传的 share-off 同一性质，
	// 分开取码是为了前端能给出准确的引导文案（「先选个文件夹」≠「先打开开关」）。
	ErrCodeDriveOff         = "drive-off"
	ErrCodeDriveNoDir       = "drive-no-dir"
	ErrCodeMountInvalid     = "mount-invalid"
	ErrCodeMountUnsupported = "mount-unsupported"
	ErrCodeMountFailed      = "mount-failed"
	ErrCodeUpdateNone       = "update-none"
	ErrCodeUpdateFailed     = "update-failed"
	ErrCodeConnFailed       = "conn-failed"
	ErrCodePathEmpty        = "path-empty"
	ErrCodeQuota            = "quota-exceeded"
	ErrCodeUntrusted        = "untrusted"
	ErrCodeNothing          = "nothing-running"
	ErrCodePeerBusy         = "peer-busy"
	// 聊天（一期）的校验类错误码。detail 带具体原因，前端有翻译时优先用翻译。
	ErrCodeChatInvalid  = "chat-invalid"
	ErrCodeChatNotReady = "chat-not-ready"
	// 抓屏、落盘这类「功能内部失败」：不是聊天参数不对，
	// 报成参数错误会让人以为是自己填错了。
	ErrCodeCaptureFailed = "capture-failed"
	// 增量同步（v0.8）：规则存在但本轮没成功（目录超限 / 对端离线 /
	// 发送失败）。detail 带人话原因，前端有翻译时优先用翻译。
	ErrCodeSyncFailed = "sync-failed"
)

// codedError 是带错误码的 error。
type codedError struct {
	code   string
	detail string
}

func (e codedError) Error() string {
	if e.detail == "" {
		return "yd:" + e.code
	}
	return "yd:" + e.code + "|" + e.detail
}

// errCode 构造一个只有码的错误。
func errCode(code string) error { return codedError{code: code} }

// errCodeDetail 构造一个「码 + 技术细节」的错误。
func errCodeDetail(code, detail string) error {
	return codedError{code: code, detail: detail}
}

// codeOf 取错误的码；不是 codedError 时返回空串。
func codeOf(err error) string {
	var ce codedError
	if errors.As(err, &ce) {
		return ce.code
	}
	return ""
}

/**
 * localizeTransferErr 把传输层的错误收敛成「码 + 细节」。
 *
 * 只认几类有明确语义的：拒收、取消、等确认超时、连接失败。
 * 其余（磁盘满、权限、路径非法）保留原文——那些是操作系统的原话，
 * 翻译它只会让人查不到对应资料。
 */
func localizeTransferErr(err error) error {
	if err == nil {
		return nil
	}
	switch {
	case errors.Is(err, context.Canceled):
		return errCode(ErrCodeCanceled)
	case errors.Is(err, transfer.ErrRejected):
		return errCode(ErrCodePeerRejected)
	case errors.Is(err, transfer.ErrPeerBusy):
		// 自动重试也试过了：明确告诉用户「对方一直在忙」，而不是「连接失败」。
		return errCode(ErrCodePeerBusy)
	}
	msg := err.Error()
	switch {
	case strings.Contains(msg, "等待对方确认接收超时"):
		return errCode(ErrCodePeerTimeout)
	case strings.Contains(msg, "对方拒绝接收"):
		return errCodeDetail(ErrCodePeerRejected, strings.TrimPrefix(msg, "对方拒绝接收："))
	case strings.Contains(msg, "连接 ") && strings.Contains(msg, " 失败"):
		return errCodeDetail(ErrCodeConnFailed, msg)
	}
	return err
}
