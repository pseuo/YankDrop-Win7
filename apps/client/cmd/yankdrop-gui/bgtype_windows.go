//go:build windows

package main

import (
	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/w32"
)

// windowBackgroundType 决定窗口底色走不走系统材质（Mica/Acrylic）。
//
// Windows 10 的 DWM 在 WS_EX_NOREDIRECTIONBITMAP（半透明窗口）下画不好标题栏：
// 标题文字会被连着一块白/黑底糊在强调色标题栏上，看着像贴了张便签。
// 所以只有 Win11（build 22000+，真的支持 Mica/Acrylic）才开半透明，
// Win10 退回纯色 —— 界面里的玻璃感由 CSS 自己画，不依赖系统合成。
func windowBackgroundType() application.BackgroundType {
	info, err := w32.GetWindowsVersionInfo()
	if err != nil || info == nil || info.Build < 22000 {
		return application.BackgroundTypeSolid
	}
	return application.BackgroundTypeTranslucent
}
