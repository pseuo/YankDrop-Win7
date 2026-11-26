// Package autostart 管理「开机自启」。
//
// 实现：Windows 写 HKCU\Software\Microsoft\Windows\CurrentVersion\Run
// （只影响当前用户，不需要管理员权限，也不碰 HKLM）；其他平台写
// XDG autostart 的 .desktop 文件，没有桌面环境时明确返回「不支持」。
//
// 三个约束：
//  1. **只写当前用户**。系统级自启要管理员权限，一个传输工具不该要。
//  2. **路径要带引号**。程序可能装在 "C:\Program Files\..." 里，
//     命令行拼错的后果是开机弹一个找不到文件的错误框。
//  3. **参数可配**。默认用 --minimized（界面照常起来，只是不抢焦点），
//     另有 --silent（只开接收与托盘，不开浏览器）与 --no-open。
//     不写死一个参数：静默自启的人可能是想要「只收不发通知」的形态。
package autostart

import (
	"errors"
	"strings"
)

// Mode 是自启动时使用的启动形态。
type Mode string

const (
	// ModeNormal 照常打开浏览器界面（与手动双击一致）。
	ModeNormal Mode = "normal"
	// ModeMinimized 启动界面但不主动弹浏览器窗口（默认）。
	// 用户点托盘/桌面快捷方式时才看界面。
	ModeMinimized Mode = "minimized"
	// ModeSilent 只开接收与聊天，不开浏览器、不弹任何窗口。
	ModeSilent Mode = "silent"
)

// ErrUnsupported 表示当前平台没有可用的自启动机制。
var ErrUnsupported = errors.New("当前平台不支持开机自启")

// Args 返回该形态对应的命令行参数（不含 exe 路径）。
func (m Mode) Args() []string {
	switch m {
	case ModeSilent:
		return []string{"ui", "--silent"}
	case ModeMinimized:
		return []string{"ui", "--minimized"}
	default:
		return []string{"ui"}
	}
}

// Normalize 把任意输入收敛成受支持的形态，未知值回落 minimized。
func Normalize(v string) Mode {
	switch Mode(strings.ToLower(strings.TrimSpace(v))) {
	case ModeNormal:
		return ModeNormal
	case ModeSilent:
		return ModeSilent
	default:
		return ModeMinimized
	}
}

// Valid 报告 v 是否是受支持的形态（空串按 minimized 处理，算合法）。
func Valid(v string) bool {
	switch strings.ToLower(strings.TrimSpace(v)) {
	case "", string(ModeNormal), string(ModeMinimized), string(ModeSilent):
		return true
	}
	return false
}

// commandLine 拼出「带引号的 exe + 参数」，Windows 注册表与 .desktop
// 的 Exec 行共用。引号是必须的：路径里一个空格就能把命令行劈成两半。
func commandLine(exe string, mode Mode) string {
	parts := make([]string, 0, 3)
	parts = append(parts, `"`+exe+`"`)
	parts = append(parts, mode.Args()...)
	return strings.Join(parts, " ")
}
