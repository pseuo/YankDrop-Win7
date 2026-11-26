//go:build windows

package autostart

// Windows 自启动：HKCU\Software\Microsoft\Windows\CurrentVersion\Run。
//
// 用 golang.org/x/sys/windows/registry 而不是手写 RegSetValueEx：
// 注册表句柄的关闭、UTF-16 转换、REG_SZ 的类型处理都由它包好，
// 而且 x/sys 已在依赖图里（secret_windows.go 用它读控制台模式），
// Win7 线上钉的 v0.8.0 也带 registry 子包。

import (
	"errors"
	"fmt"
	"os"

	"golang.org/x/sys/windows/registry"
)

// runKeyPath 是「当前用户的开机启动项」。
const runKeyPath = `Software\Microsoft\Windows\CurrentVersion\Run`

// valueName 是启动项的名字。带产品名，用户在
// 「任务管理器 → 启动」里能认出来并直接禁用。
const valueName = "YankDrop"

// Enabled 报告当前是否已设置自启动。
func Enabled() (bool, error) {
	k, err := registry.OpenKey(registry.CURRENT_USER, runKeyPath, registry.QUERY_VALUE)
	if err != nil {
		if errors.Is(err, registry.ErrNotExist) {
			return false, nil
		}
		return false, err
	}
	defer func() { _ = k.Close() }()
	v, _, err := k.GetStringValue(valueName)
	if err != nil {
		if errors.Is(err, registry.ErrNotExist) {
			return false, nil
		}
		return false, err
	}
	return v != "", nil
}

// Enable 把当前可执行文件写进启动项。
//
// exe 必须已经是绝对路径（调用方用 os.Executable 取，那里会解析符号链接）；
// 这里再校验一次，免得把相对路径写进注册表——那在开机时会以
// C:\Windows\System32 为工作目录，指向一个不存在的东西。
func Enable(exe string, mode Mode) error {
	if exe == "" {
		return errors.New("可执行文件路径为空")
	}
	if !isAbs(exe) {
		return fmt.Errorf("可执行文件路径必须是绝对路径：%s", exe)
	}
	if _, err := os.Stat(exe); err != nil {
		return fmt.Errorf("可执行文件不可用：%w", err)
	}
	k, _, err := registry.CreateKey(registry.CURRENT_USER, runKeyPath, registry.SET_VALUE)
	if err != nil {
		return err
	}
	defer func() { _ = k.Close() }()
	return k.SetStringValue(valueName, commandLine(exe, mode))
}

// Disable 删掉启动项。本来就没有也算成功（幂等）。
func Disable() error {
	k, err := registry.OpenKey(registry.CURRENT_USER, runKeyPath, registry.SET_VALUE)
	if err != nil {
		if errors.Is(err, registry.ErrNotExist) {
			return nil
		}
		return err
	}
	defer func() { _ = k.Close() }()
	if err := k.DeleteValue(valueName); err != nil && !errors.Is(err, registry.ErrNotExist) {
		return err
	}
	return nil
}

// isAbs 判断路径是否绝对。不用 filepath.IsAbs：它对 `C:foo`（盘符
// 相对）返回 false，但那在开机上下文里同样是错的路径，一并拒掉。
func isAbs(p string) bool {
	if len(p) < 3 {
		return false
	}
	if !((p[0] >= 'A' && p[0] <= 'Z') || (p[0] >= 'a' && p[0] <= 'z')) {
		return false
	}
	return p[1] == ':' && (p[2] == '\\' || p[2] == '/')
}
