package webui

// 开机自启的页面接线（第 13 项）。
//
// 页面上的开关直接作用于操作系统（Windows 注册表 / XDG autostart），
// 不是本程序的一个内部设置——所以它**不进** ui-settings.json 的
// 「是否开启」字段，而是每次 /api/state 现问系统一次。这样即使用户
// 在「任务管理器 → 启动」里手动禁用了，页面也会立刻显示真实状态，
// 而不是继续展示一个骗人的开。
//
// 唯一落盘的是**形态**（AutostartMode）：下次用户再打开开关时，
// 按上次选的形态写入（普通 / 最小化 / 静默）。

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"strings"

	"github.com/yankdrop/client/internal/autostart"
)

// 让测试不碰真实注册表 / 启动目录。
var (
	autostartEnabledFn = autostart.Enabled
	autostartEnableFn  = autostart.Enable
	autostartDisableFn = autostart.Disable
	// executableFn 单独抽出：测试里给它一个存在的假路径。
	executableFn = os.Executable
)

// currentAutostart 现问系统一次。查询失败按「未开启」显示并把 supported
// 置 false——页面据此把开关置灰，而不是让用户点了没反应。
func currentAutostart(mode string) AutostartDTO {
	m := autostart.Normalize(mode)
	st := AutostartDTO{Supported: true, Mode: string(m)}
	on, err := autostartEnabledFn()
	if err != nil {
		// 查询失败（权限、注册表被锁、平台不支持）都算不可用，
		// 但保留 mode 供页面显示当前选择的形态。
		st.Supported = false
		return st
	}
	st.Enabled = on
	return st
}

// handleAutostart 打开 / 关闭开机自启。
//
// 请求体：{"enabled": true, "mode": "minimized"}。mode 省略时用配置里
// 记住的形态；未知形态直接拒绝——页面只有三个选项，收到第四个值
// 说明请求不是页面发的，没必要替它猜。
func (s *Service) handleAutostart(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Enabled *bool  `json:"enabled"`
		Mode    string `json:"mode"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<16)).Decode(&in); err != nil {
		failCode(w, http.StatusBadRequest, errcodeBadReq, "请求格式无效")
		return
	}
	if in.Enabled == nil {
		failCode(w, http.StatusBadRequest, errcodeBadReq, "缺少 enabled")
		return
	}
	modeStr := strings.TrimSpace(in.Mode)
	if modeStr != "" && !autostart.Valid(modeStr) {
		failCode(w, http.StatusBadRequest, errcodeBadReq, "未知的自启形态")
		return
	}

	s.mu.Lock()
	curMode := s.cfg.AutostartMode
	s.mu.Unlock()
	if modeStr == "" {
		modeStr = curMode
	}
	mode := autostart.Normalize(modeStr)

	if *in.Enabled {
		exe, err := executableFn()
		if err != nil {
			failCode(w, http.StatusInternalServerError, errcodeNotReady,
				"无法确定程序路径："+err.Error())
			return
		}
		if err := autostartEnableFn(exe, mode); err != nil {
			if errors.Is(err, autostart.ErrUnsupported) {
				failCode(w, http.StatusBadRequest, errcodeBadReq,
					"当前系统没有可用的开机自启机制")
				return
			}
			failCode(w, http.StatusInternalServerError, errcodeNotReady,
				"设置开机自启失败："+err.Error())
			return
		}
		// 记住形态，下次开关沿用。
		s.mu.Lock()
		s.cfg.AutostartMode = string(mode)
		s.mu.Unlock()
		if err := s.saveConfig(); err != nil {
			logf("自启形态保存失败：%v", err)
		}
	} else {
		if err := autostartDisableFn(); err != nil {
			if errors.Is(err, autostart.ErrUnsupported) {
				failCode(w, http.StatusBadRequest, errcodeBadReq,
					"当前系统没有可用的开机自启机制")
				return
			}
			failCode(w, http.StatusInternalServerError, errcodeNotReady,
				"关闭开机自启失败："+err.Error())
			return
		}
	}

	st := currentAutostart(string(mode))
	s.emitState()
	okJSON(w, st)
}
