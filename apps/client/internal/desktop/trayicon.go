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

// trayUnreadPNG 是「有未读消息」的托盘图标（同底图 + 右下角红点）。
// 由 assets/tray.png 离线合成（一次性脚本产物），不随运行时绘制——
// 托盘图标要的是确定性，别让每一帧绘制都变成可能的失败点。
//
//go:embed assets/tray-unread.png
var trayUnreadPNG []byte

// trayDNDPNG 是「勿扰」的托盘图标（同底图 + 左下角月牙）。
//
// 回答的是「为什么别人发不过来 / 我为什么被拒收」——勿扰态（手动与定时
// 生效中一并算）不看菜单也能从图标上读出来。选择优先级（未读 > 勿扰 >
// 常态）在 syncTrayIcon：未读的「有人找我」比「我在拒收」更紧急。
// 与未读红点分居两角，两个状态同时存在时互不遮挡（虽然只有未读会显示）。
//
//go:embed assets/tray-dnd.png
var trayDNDPNG []byte
