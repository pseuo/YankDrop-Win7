package webui

// 日志入口（第 11 项）的接线测试。
//
// 这里不真的拉起文件管理器：openDirFn 在测试里被替换成记录器。
// 要锁的两件事：
//   1. 端点不接受任何页面参数（路径永远由服务端算）；
//   2. 目录不存在时先建出来再打开（否则 explorer 会弹系统错误框）。

import (
	"encoding/json"
	"net/http"
	"os"
	"testing"

	"github.com/yankdrop/client/internal/logging"
)

func TestOpenLogDirCreatesAndOpens(t *testing.T) {
	newTestService(t) // 设置 YANKDROP_CONFIG_DIR 到临时目录
	var opened string
	orig := openDirFn
	openDirFn = func(dir string) error { opened = dir; return nil }
	t.Cleanup(func() { openDirFn = orig })

	_, h := newTestService(t)
	r := postJSON(t, h, "/api/logs/open", map[string]any{"path": "C:/Windows/System32"})
	if r.Code != http.StatusOK {
		t.Fatalf("打开日志目录失败：%d %s", r.Code, r.Body.String())
	}
	if opened != logging.Dir() {
		t.Fatalf("打开的应是日志目录 %q，实际 %q", logging.Dir(), opened)
	}
	if info, err := os.Stat(opened); err != nil || !info.IsDir() {
		t.Fatalf("日志目录应已创建：%v", err)
	}
	// 页面塞的 path 必须被完全忽略。
	if opened == "C:/Windows/System32" {
		t.Fatal("端点不能接受页面传入的路径")
	}
}

func TestOpenLogDirReportsFailure(t *testing.T) {
	newTestService(t)
	orig := openDirFn
	openDirFn = func(string) error { return os.ErrPermission }
	t.Cleanup(func() { openDirFn = orig })

	_, h := newTestService(t)
	r := postJSON(t, h, "/api/logs/open", map[string]any{})
	if r.Code != http.StatusInternalServerError {
		t.Fatalf("打开失败应回 500，实际 %d", r.Code)
	}
	var body map[string]any
	if err := json.Unmarshal(r.Body.Bytes(), &body); err != nil {
		t.Fatalf("响应不是 JSON：%s", r.Body.String())
	}
	if body["ok"] != false {
		t.Fatalf("失败响应应带 ok:false：%s", r.Body.String())
	}
}
