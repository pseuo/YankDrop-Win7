package webui

// 日志目录入口（第 11 项）：设置页的「打开日志文件夹」。
//
// 与 /api/history/open 的区别：那条路接受用户/服务端记下的任意落盘路径
// （仍然过根目录断言），而日志目录是**固定的**——它永远只能是
// logging.Dir()，页面没有任何参数可传。所以这里连 path 都不解码：
// 少一个入参就少一处能被执行文件管理器误用的地方。

import (
	"errors"
	"net/http"
	"os"
	"os/exec"
	"runtime"

	"github.com/yankdrop/client/internal/logging"
)

// openDir 用系统文件管理器打开一个目录。
// 与 revealInFolder 同口径：Windows 用 explorer，macOS 用 open，
// 其它平台 xdg-open。路径必须由调用方保证是服务端自己算出来的。
func openDir(dir string) error {
	if dir == "" {
		return errors.New("目录为空")
	}
	info, err := os.Stat(dir)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return errors.New("不是目录")
	}
	switch runtime.GOOS {
	case "windows":
		return exec.Command("explorer", dir).Start()
	case "darwin":
		return exec.Command("open", dir).Start()
	default:
		return exec.Command("xdg-open", dir).Start()
	}
}

// openDirFn 是 openDir 的间接层：单测里替换成记录调用，避免真的拉起
// 文件管理器（CI 上没有 xdg-open，explorer 也不该被测试弹出来）。
var openDirFn = openDir

// handleOpenLogDir 在系统文件管理器里打开日志目录（必要时先建出来）。
func (s *Service) handleOpenLogDir(w http.ResponseWriter, r *http.Request) {
	dir := logging.Dir()
	if dir == "" {
		failCode(w, http.StatusInternalServerError, errcodeNotReady, "无法确定日志目录")
		return
	}
	// 还没写过日志（或刚清过）时目录可能不存在；先建出来再打开，
	// 否则 explorer 会弹一个「找不到路径」的系统对话框。
	if err := os.MkdirAll(dir, 0o755); err != nil {
		failCode(w, http.StatusInternalServerError, errcodeNotReady, "日志目录不可用："+err.Error())
		return
	}
	if err := openDirFn(dir); err != nil {
		failCode(w, http.StatusInternalServerError, errcodeNotReady, "打开日志目录失败："+err.Error())
		return
	}
	okJSON(w, map[string]any{"ok": true, "dir": dir})
}
