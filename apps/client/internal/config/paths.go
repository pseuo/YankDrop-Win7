package config

// Package config 统一管理客户端本地数据目录。
// 默认使用系统用户配置目录；设置 YANKDROP_CONFIG_DIR，或在可执行文件旁放置
// .yankdrop-portable（也可设置 YANKDROP_PORTABLE=1）后，数据改存到便携目录。
// 便携模式不会搬运已有用户文件，启用后只对后续读写生效。

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
)

const (
	configEnv    = "YANKDROP_CONFIG_DIR"
	portableEnv  = "YANKDROP_PORTABLE"
	portableMark = ".yankdrop-portable"
	appDirName   = "yankdrop"
)

// Dir 返回 YankDrop 的统一数据根目录。
func Dir() (string, error) {
	if raw := strings.TrimSpace(os.Getenv(configEnv)); raw != "" {
		return filepath.Abs(filepath.Clean(raw))
	}
	if portableEnabled() {
		exe, err := os.Executable()
		if err != nil {
			return "", err
		}
		return filepath.Join(filepath.Dir(exe), appDirName), nil
	}
	base, err := os.UserConfigDir()
	if err != nil || strings.TrimSpace(base) == "" {
		if err == nil {
			err = errors.New("无法确定用户配置目录")
		}
		return "", err
	}
	return filepath.Join(base, appDirName), nil
}

func portableEnabled() bool {
	v := strings.ToLower(strings.TrimSpace(os.Getenv(portableEnv)))
	if v == "1" || v == "true" || v == "yes" {
		return true
	}
	exe, err := os.Executable()
	if err != nil {
		return false
	}
	_, err = os.Stat(filepath.Join(filepath.Dir(exe), portableMark))
	return err == nil
}
