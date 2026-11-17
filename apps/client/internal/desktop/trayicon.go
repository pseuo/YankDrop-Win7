package desktop

import _ "embed"

// trayIconPNG 是托盘图标（64×64 PNG，圆角拽青底 + 白色闪电）。
//
// 单独一份而不是复用 exe 的 .ico：托盘要的是小尺寸、带透明圆角、在深浅两种
// 任务栏上都能看清的图形。Wails 的 SetIcon 接受 PNG 或 ICO 字节，
// Windows 侧会按系统小图标尺寸重新栅格化。
//
//go:embed assets/tray.png
var trayIconPNG []byte
