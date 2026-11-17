//go:build !windows

package main

import "github.com/wailsapp/wails/v3/pkg/application"

// windowBackgroundType：macOS 用原生 vibrancy / Liquid Glass，
// Linux 交给合成器，都保留半透明底色。
func windowBackgroundType() application.BackgroundType {
	return application.BackgroundTypeTranslucent
}
