package webui

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"testing"
)

// TestConflictPolicyRequiresOverwriteConfirmation 是安全语义的核心断言：
// 把策略切成 overwrite 必须带 confirmOverwrite=true，否则一律 400。
// 覆盖是破坏性动作，服务端不信任前端是否弹过确认层。
func TestConflictPolicyRequiresOverwriteConfirmation(t *testing.T) {
	s, h := newTestService(t)

	r := postJSON(t, h, "/api/settings", map[string]any{"conflictPolicy": "overwrite"})
	if r.Code != http.StatusBadRequest {
		t.Fatalf("unconfirmed overwrite status = %d (%s)", r.Code, r.Body.String())
	}
	if s.Cfg().ConflictPolicy != "" {
		t.Fatal("rejected overwrite leaked into configuration")
	}

	r = postJSON(t, h, "/api/settings", map[string]any{
		"conflictPolicy": "overwrite", "confirmOverwrite": true,
	})
	if r.Code != http.StatusOK {
		t.Fatalf("confirmed overwrite status = %d (%s)", r.Code, r.Body.String())
	}
	if s.Cfg().ConflictPolicy != "overwrite" {
		t.Fatalf("policy not applied: %q", s.Cfg().ConflictPolicy)
	}

	var state StateDTO
	if err := json.Unmarshal(get(t, h, "/api/state").Body.Bytes(), &state); err != nil {
		t.Fatal(err)
	}
	if state.ConflictPolicy != "overwrite" {
		t.Fatalf("state omitted conflict policy: %+v", state)
	}
}

// TestConflictPolicyNormalizesAndAcceptsNonDestructivePolicies 确认
// rename / skip 不需要确认位，未知值与空值都收敛到 rename。
func TestConflictPolicyNormalizesAndAcceptsNonDestructivePolicies(t *testing.T) {
	s, h := newTestService(t)
	for _, tc := range []struct{ in, want string }{
		{"skip", "skip"},
		{" SKIP ", "skip"},
		{"rename", "rename"},
		{"bogus", "rename"},
		{"", "rename"},
	} {
		r := postJSON(t, h, "/api/settings", map[string]any{"conflictPolicy": tc.in})
		if r.Code != http.StatusOK {
			t.Fatalf("%q: %d %s", tc.in, r.Code, r.Body.String())
		}
		if got := normalizeConflictPolicy(s.Cfg().ConflictPolicy); got != tc.want {
			t.Fatalf("%q normalized to %q, want %q", tc.in, got, tc.want)
		}
	}
	if string(conflictPolicyOf("overwrite")) == "" {
		t.Fatal("overwrite must map to a transfer policy")
	}
}

// TestMaxReceiveMBValidation 越界（负数、超过硬上限、非整数）都要拒绝，
// 而且不能只改一半（策略与上限在同一请求里原子生效）。
func TestMaxReceiveMBValidation(t *testing.T) {
	s, h := newTestService(t)
	for _, bad := range []any{-1, maxReceiveBatchMB + 1, 1.5} {
		r := postJSON(t, h, "/api/settings", map[string]any{"maxReceiveMB": bad, "conflictPolicy": "skip"})
		if r.Code != http.StatusBadRequest {
			t.Errorf("maxReceiveMB=%v: %d", bad, r.Code)
		}
		if s.Cfg().MaxReceiveMB != 0 || s.Cfg().ConflictPolicy == "skip" {
			t.Fatal("invalid batch size partially applied settings")
		}
	}
	r := postJSON(t, h, "/api/settings", map[string]any{"maxReceiveMB": 512})
	if r.Code != http.StatusOK || s.Cfg().MaxReceiveMB != 512 {
		t.Fatalf("valid batch size rejected: %d %s", r.Code, r.Body.String())
	}
	var state StateDTO
	if err := json.Unmarshal(get(t, h, "/api/state").Body.Bytes(), &state); err != nil {
		t.Fatal(err)
	}
	if state.MaxReceiveMB != 512 {
		t.Fatalf("state omitted batch limit: %+v", state)
	}
	// 0 = 不限，必须是合法值。
	if r := postJSON(t, h, "/api/settings", map[string]any{"maxReceiveMB": 0}); r.Code != http.StatusOK || s.Cfg().MaxReceiveMB != 0 {
		t.Fatal("zero did not disable the batch limit")
	}
}

// TestShareRootMustExist 共享目录是「允许别人来取件」的白名单根，
// 指向不存在的路径只会让 Pull 静默失败，所以设置时就拒绝。
func TestShareRootMustExist(t *testing.T) {
	s, h := newTestService(t)
	missing := filepath.Join(t.TempDir(), "not-here")
	if r := postJSON(t, h, "/api/settings", map[string]any{"shareRoot": missing}); r.Code != http.StatusBadRequest {
		t.Fatalf("missing share root status = %d", r.Code)
	}
	file := filepath.Join(t.TempDir(), "a.txt")
	if err := os.WriteFile(file, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if r := postJSON(t, h, "/api/settings", map[string]any{"shareRoot": file}); r.Code != http.StatusBadRequest {
		t.Fatalf("file share root status = %d", r.Code)
	}

	dir := t.TempDir()
	if r := postJSON(t, h, "/api/settings", map[string]any{"shareRoot": "  " + dir + "  "}); r.Code != http.StatusOK {
		t.Fatalf("valid share root rejected: %d %s", r.Code, r.Body.String())
	}
	if s.Cfg().ShareRoot != dir {
		t.Fatalf("share root not trimmed/applied: %q", s.Cfg().ShareRoot)
	}
	var state StateDTO
	if err := json.Unmarshal(get(t, h, "/api/state").Body.Bytes(), &state); err != nil {
		t.Fatal(err)
	}
	if state.ShareRoot != dir {
		t.Fatalf("state omitted share root: %+v", state)
	}
	// 空串 = 关闭共享。
	if r := postJSON(t, h, "/api/settings", map[string]any{"shareRoot": ""}); r.Code != http.StatusOK || s.Cfg().ShareRoot != "" {
		t.Fatal("empty share root did not disable sharing")
	}
}

// TestPolicySettingsPersist 确认三项设置能落盘并被 LoadConfig 读回，
// 否则重启后接收策略会悄悄回到 rename。
func TestPolicySettingsPersist(t *testing.T) {
	_, h := newTestService(t)
	share := t.TempDir()
	r := postJSON(t, h, "/api/settings", map[string]any{
		"conflictPolicy": "overwrite", "confirmOverwrite": true,
		"maxReceiveMB": 256, "shareRoot": share,
	})
	if r.Code != http.StatusOK {
		t.Fatalf("settings: %d %s", r.Code, r.Body.String())
	}
	cfg := LoadConfig()
	if cfg.ConflictPolicy != "overwrite" || cfg.MaxReceiveMB != 256 || cfg.ShareRoot != share {
		t.Fatalf("settings not persisted: %+v", cfg)
	}
}

// TestPolicyPartialUpdateKeepsOthers 部分更新不能把没提到的项重置回默认，
// 否则页面上改一次语言就会把覆盖策略悄悄改回 rename。
func TestPolicyPartialUpdateKeepsOthers(t *testing.T) {
	s, h := newTestService(t)
	share := t.TempDir()
	if r := postJSON(t, h, "/api/settings", map[string]any{
		"conflictPolicy": "skip", "maxReceiveMB": 128, "shareRoot": share,
	}); r.Code != http.StatusOK {
		t.Fatal(r.Body.String())
	}
	if r := postJSON(t, h, "/api/settings", map[string]any{"language": "en"}); r.Code != http.StatusOK {
		t.Fatal(r.Body.String())
	}
	cfg := s.Cfg()
	if cfg.ConflictPolicy != "skip" || cfg.MaxReceiveMB != 128 || cfg.ShareRoot != share {
		t.Fatalf("partial update reset policy settings: %+v", cfg)
	}
}
