package webui

// webui 的错误码口径。
//
// HTTP 错误响应带稳定的机器可读 code 字段，页面按 code 展示对应文案；
// 无映射时保留服务端原始错误消息。

import "net/http"

const (
	errcodeBadReq      = "bad-request"      // 请求体 / 参数格式无效
	errcodeNotFound    = "not-found"        // 目标不存在（任务、消息、投递…）
	errcodeBusy        = "busy"             // 上一笔还在进行 / 目标已处理
	errcodeNoTarget    = "no-target"        // 缺少目标地址
	errcodeNoFiles     = "no-files"         // 没有可发送的文件
	errcodeTextEmpty   = "text-empty"       // 文本为空
	errcodeTextTooLong = "text-too-long"    // 文本超长
	errcodeNameEmpty   = "name-empty"       // 设备名 / 备注名为空
	errcodePortInvalid = "port-invalid"     // 端口超出范围
	errcodePathInvalid = "path-invalid"     // 目录不存在或不是目录
	errcodeModeInvalid = "mode-invalid"     // 接收状态值非法
	errcodeNotReady    = "not-ready"        // 应用 / 服务还没准备好
	errcodePeerOffline = "peer-offline"     // 对方不在线，无法发送 / 拉取
	errcodeChatInvalid = "chat-invalid"     // 聊天参数不对
	errcodeDriveOff    = "drive-off"        // 网盘共享还没开启
	errcodeNoLogin     = "no-login"         // 跨网未登录（GUI 没有跨网，新码）
)

// failCode 与 fail 同形，多带一个机器可读的错误码。
// 既有 fail() 调用点保持原样（那些错误是拼接上下文的一次性文案，
// 没有稳定的词表可翻）；本包只在「同一错误会反复出现、且页面值得
// 为它配译文」的地方用 failCode。
func failCode(w http.ResponseWriter, status int, code, msg string) {
	writeJSONStatus(w, status, map[string]any{"ok": false, "error": msg, "code": code})
}
