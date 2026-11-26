package webui

// 开机自启端点（第 13 项）的接线测试。
//
// 这里不碰真实注册表：autostartEnabledFn / EnableFn / DisableFn 三个
// 间接层在测试里换成内存实现。要锁的四件事：
//   1. 开关只作用于系统，不写「开/关」进配置文件；
//   2. 形态（mode）会落盘，下次省略 mode 时沿用；
//   3. 系统查询失败时 supported=false，页面据此置灰；
//   4. 未知形态直接 400，不替调用方猜。

import (
	"encoding/json"
	"errors"
	"net/http"
	"testing"

	"github.com/yankdrop/client/internal/autostart"
)

var errFakeAutostart = errors.New("模拟的系统调用失败")

// fakeAutostart 换掉三个系统调用，返回「当前是否开着」的读写句柄。
func fakeAutostart(t *testing.T) *bool {
	t.Helper()
	on := false
	origE, origEn, origD, origExe := autostartEnabledFn, autostartEnableFn, autostartDisableFn, executableFn
	autostartEnabledFn = func() (bool, error) { return on, nil }
	autostartEnableFn = func(exe string, mode autostart.Mode) error {
		if exe == "" {
			t.Error("Enable 收到的 exe 为空")
		}
		on = true
		return nil
	}
	autostartDisableFn = func() error { on = false; return nil }
	executableFn = func() (string, error) { return `C:\fake\yankdrop.exe`, nil }
	t.Cleanup(func() {
		autostartEnabledFn, autostartEnableFn, autostartDisableFn, executableFn = origE, origEn, origD, origExe
	})
	return &on
}

func TestAutostartEnableDisable(t *testing.T) {
	fakeAutostart(t)
	s, h := newTestService(t)

	// 打开。
	rr := postJSON(t, h, "/api/autostart", map[string]any{"enabled": true, "mode": "silent"})
	if rr.Code != http.StatusOK {
		t.Fatalf("开启失败：%d %s", rr.Code, rr.Body.String())
	}
	var st AutostartDTO
	if err := json.Unmarshal(rr.Body.Bytes(), &st); err != nil {
		t.Fatalf("响应不是 AutostartDTO：%s", rr.Body.String())
	}
	if !st.Enabled || st.Mode != "silent" {
		t.Fatalf("开启后状态不符：%+v", st)
	}

	// 形态应已落盘。
	if got := s.Cfg().AutostartMode; got != "silent" {
		t.Fatalf("形态未落盘：%q", got)
	}

	// 关闭。
	rr = postJSON(t, h, "/api/autostart", map[string]any{"enabled": false})
	if rr.Code != http.StatusOK {
		t.Fatalf("关闭失败：%d %s", rr.Code, rr.Body.String())
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &st); err != nil {
		t.Fatal(err)
	}
	if st.Enabled {
		t.Fatalf("关闭后仍显示开启：%+v", st)
	}
	// 关闭不该忘掉形态。
	if s.Cfg().AutostartMode != "silent" {
		t.Fatalf("关闭后形态被清掉了：%q", s.Cfg().AutostartMode)
	}
}

func TestAutostartModeDefaultsFromConfig(t *testing.T) {
	fakeAutostart(t)
	_, h := newTestService(t)

	// 先设一次 minimized，落盘。
	if rr := postJSON(t, h, "/api/autostart", map[string]any{"enabled": true, "mode": "minimized"}); rr.Code != http.StatusOK {
		t.Fatalf("设置形态失败：%s", rr.Body.String())
	}
	// 再开启但不带 mode：应沿用 minimized。
	rr := postJSON(t, h, "/api/autostart", map[string]any{"enabled": true})
	if rr.Code != http.StatusOK {
		t.Fatalf("开启失败：%s", rr.Body.String())
	}
	var st AutostartDTO
	if err := json.Unmarshal(rr.Body.Bytes(), &st); err != nil {
		t.Fatal(err)
	}
	if st.Mode != "minimized" {
		t.Fatalf("省略 mode 时应沿用配置，实际 %q", st.Mode)
	}
}

func TestAutostartRejectsUnknownMode(t *testing.T) {
	fakeAutostart(t)
	_, h := newTestService(t)
	rr := postJSON(t, h, "/api/autostart", map[string]any{"enabled": true, "mode": "whenever"})
	if rr.Code != http.StatusBadRequest {
		t.Fatalf("未知形态应 400，实际 %d %s", rr.Code, rr.Body.String())
	}
}

func TestAutostartRequiresEnabledField(t *testing.T) {
	fakeAutostart(t)
	_, h := newTestService(t)
	rr := postJSON(t, h, "/api/autostart", map[string]any{"mode": "silent"})
	if rr.Code != http.StatusBadRequest {
		t.Fatalf("缺 enabled 应 400，实际 %d", rr.Code)
	}
}

func TestAutostartUnsupportedPlatformIsGrayedOut(t *testing.T) {
	fakeAutostart(t)
	autostartEnabledFn = func() (bool, error) { return false, autostart.ErrUnsupported }
	autostartEnableFn = func(string, autostart.Mode) error { return autostart.ErrUnsupported }
	_, h := newTestService(t)

	// state 里应标记 supported=false。
	r := get(t, h, "/api/state")
	var body struct {
		Autostart AutostartDTO `json:"autostart"`
	}
	if err := json.Unmarshal(r.Body.Bytes(), &body); err != nil {
		t.Fatalf("state 不是 JSON：%s", r.Body.String())
	}
	if body.Autostart.Supported {
		t.Fatal("不支持的平台应标记 supported=false")
	}

	// 打开应明确报「不支持」，而不是假装成功。
	rr := postJSON(t, h, "/api/autostart", map[string]any{"enabled": true})
	if rr.Code != http.StatusBadRequest {
		t.Fatalf("不支持的平台应 400，实际 %d %s", rr.Code, rr.Body.String())
	}
}

func TestAutostartQueryFailureMarksUnsupported(t *testing.T) {
	fakeAutostart(t)
	autostartEnabledFn = func() (bool, error) { return false, errFakeAutostart }
	_, h := newTestService(t)
	r := get(t, h, "/api/state")
	var body struct {
		Autostart AutostartDTO `json:"autostart"`
	}
	if err := json.Unmarshal(r.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if body.Autostart.Supported {
		t.Fatal("查询失败应标记 supported=false（页面置灰），而不是显示成「关」")
	}
}
