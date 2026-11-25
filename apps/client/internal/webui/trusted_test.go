package webui

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/yankdrop/client/internal/chat"
	"github.com/yankdrop/client/internal/transfer"
)

func trustedTestFP(n int) string { return fmt.Sprintf("%064x", n) }

func trustedTestDevices(t *testing.T, h http.Handler) []trustedDeviceDTO {
	t.Helper()
	rec := postJSON(t, h, "/api/trusted/devices", map[string]any{})
	if rec.Code != http.StatusOK {
		t.Fatalf("list: %d %s", rec.Code, rec.Body.String())
	}
	var result struct {
		Devices []trustedDeviceDTO `json:"devices"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	if result.Devices == nil {
		t.Fatalf("devices must be an array, got %s", rec.Body.String())
	}
	return result.Devices
}

func TestTrustedEmptyList(t *testing.T) {
	_, h := newTestService(t)
	if devices := trustedTestDevices(t, h); len(devices) != 0 {
		t.Fatalf("unexpected trusted devices: %+v", devices)
	}
}

func TestTrustedLegacyConfigCompatibility(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("YANKDROP_CONFIG_DIR", dir)
	fp := trustedTestFP(1)
	old := `{"trusted":["` + fp + `"],"requireConfirm":true}`
	if err := os.WriteFile(filepath.Join(dir, uiSettingsFileName), []byte(old), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg := LoadConfig()
	if !cfg.RequireConfirm || len(cfg.Trusted) != 1 || cfg.Trusted[0] != fp {
		t.Fatalf("old config lost authorization or confirmation setting: %+v", cfg)
	}
	s := New(cfg)
	mux := http.NewServeMux()
	s.routes(mux)
	if !s.isTrusted(fp) {
		t.Fatal("old trusted entry stopped being trusted")
	}
	devices := trustedTestDevices(t, mux)
	if len(devices) != 1 || devices[0].FP != fp || devices[0].Name != "" || devices[0].Note != "" {
		t.Fatalf("old config should yield an unnamed device: %+v", devices)
	}
	if rec := postJSON(t, mux, "/api/trusted/device", map[string]any{
		"action": "note", "fp": fp, "note": "旧设备",
	}); rec.Code != http.StatusOK {
		t.Fatalf("adding first metadata to old config: %d %s", rec.Code, rec.Body.String())
	}
	if got := LoadConfig().TrustedMeta[fp].Note; got != "旧设备" {
		t.Fatalf("old config note not persisted: %q", got)
	}
}

func TestTrustedDeviceNamesAndAuthority(t *testing.T) {
	s, h := newTestService(t)
	a, b, c, d, ghost := trustedTestFP(10), trustedTestFP(11), trustedTestFP(12), trustedTestFP(13), trustedTestFP(14)
	chat.UpsertContact(a, "不应覆盖在线名称", false)
	chat.UpsertContact(b, "不应覆盖保存名称", false)
	chat.UpsertContact(c, "联系人兜底", false)
	chat.UpsertContact(ghost, "仅联系人", false)
	s.mu.Lock()
	s.cfg.Trusted = []string{strings.ToUpper(a), a, b, c, d}
	s.cfg.TrustedMeta = map[string]TrustedDeviceMeta{
		a:     {Name: "保存名称 A", Note: "A 备注"},
		b:     {Name: "保存名称 B"},
		ghost: {Name: "孤立元数据", Note: "不能授信"},
	}
	s.peers = map[string]PeerInfo{
		"older": {Fingerprint: a, Name: "旧在线名称", LastSeen: 1},
		"newer": {Fingerprint: strings.ToUpper(a), Name: "当前在线名称", LastSeen: 2},
		"blank": {Fingerprint: b, Name: "   ", LastSeen: 3},
		"ghost": {Fingerprint: ghost, Name: "仅在线设备", LastSeen: 4},
	}
	s.mu.Unlock()
	devices := trustedTestDevices(t, h)
	wantNames := []string{"当前在线名称", "保存名称 B", "联系人兜底", ""}
	if len(devices) != len(wantNames) {
		t.Fatalf("only unique trusted fingerprints belong in list: %+v", devices)
	}
	for i, want := range wantNames {
		if devices[i].Name != want {
			t.Errorf("device %d name = %q, want %q", i, devices[i].Name, want)
		}
	}
	if devices[0].FP != a || devices[0].Note != "A 备注" {
		t.Fatalf("fingerprint normalization or note lost: %+v", devices[0])
	}
	if s.isTrusted(ghost) {
		t.Fatal("metadata, contacts, and discovery must not grant trust")
	}
	if rec := postJSON(t, h, "/api/trusted/device", map[string]any{
		"action": "note", "fp": ghost, "note": "不能间接授信",
	}); rec.Code != http.StatusNotFound {
		t.Fatalf("metadata-only device note must be 404: %d %s", rec.Code, rec.Body.String())
	}
}

func TestTrustedNoteSaveReloadAndPlainText(t *testing.T) {
	s, h := newTestService(t)
	fp := trustedTestFP(1)
	if err := s.rememberTrusted(fp, "接收时的设备名"); err != nil {
		t.Fatal(err)
	}
	wait := hubSubscribe(t, s)
	for _, note := range []string{
		`<img src=x onerror="alert(1)"> & ' " <script>`,
		strings.Repeat("中😀文", 20), // 60 code points, many more UTF-8 bytes.
		"  保留两侧空格  ",
		"",
	} {
		rec := postJSON(t, h, "/api/trusted/device", map[string]any{
			"action": "note", "fp": strings.ToUpper(fp), "note": note,
		})
		if rec.Code != http.StatusOK {
			t.Fatalf("note %q: %d %s", note, rec.Code, rec.Body.String())
		}
		if !strings.Contains(wait("trusted-changed"), fp) {
			t.Fatal("trusted-changed must identify the changed fingerprint")
		}
		meta := LoadConfig().TrustedMeta[fp]
		if meta.Name != "接收时的设备名" || meta.Note != note {
			t.Fatalf("note/name must round-trip as plain data: %+v, want note %q", meta, note)
		}
		devices := trustedTestDevices(t, h)
		if len(devices) != 1 || devices[0].Note != note {
			t.Fatalf("list changed plain-text note: %+v", devices)
		}
	}
}

func TestTrustedAPIValidation(t *testing.T) {
	s, h := newTestService(t)
	fp := trustedTestFP(1)
	if err := s.rememberTrusted(fp, "原设备名"); err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		name string
		body any
	}{
		{"missing fingerprint", map[string]any{"action": "revoke"}},
		{"short fingerprint", map[string]any{"action": "revoke", "fp": "abcd"}},
		{"nonhex fingerprint", map[string]any{"action": "revoke", "fp": strings.Repeat("g", 64)}},
		{"long fingerprint", map[string]any{"action": "revoke", "fp": strings.Repeat("a", 65)}},
		{"unsupported action", map[string]any{"action": "add", "fp": fp}},
		{"missing note", map[string]any{"action": "note", "fp": fp}},
		{"null note", map[string]any{"action": "note", "fp": fp, "note": nil}},
		{"wrong note type", map[string]any{"action": "note", "fp": fp, "note": 1}},
		{"61 unicode characters", map[string]any{"action": "note", "fp": fp, "note": strings.Repeat("中", 61)}},
	}
	for _, control := range []string{"\x00", "\t", "\n", "\r", "\x1b", "\x7f", "\u0085", "\u009f"} {
		cases = append(cases, struct {
			name string
			body any
		}{fmt.Sprintf("control %q", control), map[string]any{"action": "note", "fp": fp, "note": "before" + control + "after"}})
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := postJSON(t, h, "/api/trusted/device", tc.body)
			if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), `"code":"bad-request"`) {
				t.Fatalf("want 400 bad-request: %d %s", rec.Code, rec.Body.String())
			}
		})
	}
	for _, body := range []string{
		`{`, `null`, `[]`,
		`{"action":"revoke","fp":"` + fp + `"} {}`,
		`{"action":"revoke","fp":"` + fp + `"}` + strings.Repeat(" ", 4<<10),
		`{"action":"note","fp":"` + fp + `","note":"` + strings.Repeat("a", 4<<10) + `"}`,
	} {
		req := httptest.NewRequest(http.MethodPost, "/api/trusted/device", strings.NewReader(body))
		req.Header.Set(uiHeader, "1")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("malformed/oversized request should be 400: %d %s", rec.Code, rec.Body.String())
		}
	}
	if !s.isTrusted(fp) || s.Cfg().TrustedMeta[fp].Note != "" {
		t.Fatal("invalid requests mutated trust or note")
	}
	unknown := trustedTestFP(2)
	rec := postJSON(t, h, "/api/trusted/device", map[string]any{"action": "note", "fp": unknown, "note": "备注"})
	if rec.Code != http.StatusNotFound || !strings.Contains(rec.Body.String(), `"code":"not-found"`) {
		t.Fatalf("unknown note: %d %s", rec.Code, rec.Body.String())
	}
	if validTrustedNote(string([]byte{0xff})) {
		t.Fatal("invalid UTF-8 cannot be a valid note")
	}
}

func TestTrustedAPIGuard(t *testing.T) {
	_, h := newTestService(t)
	for _, path := range []string{"/api/trusted/devices", "/api/trusted/device"} {
		for _, tc := range []struct {
			name, method, header, origin string
			status                       int
		}{
			{"get", http.MethodGet, "1", "", http.StatusMethodNotAllowed},
			{"missing ui header", http.MethodPost, "", "", http.StatusForbidden},
			{"remote origin", http.MethodPost, "1", "https://evil.example", http.StatusForbidden},
			{"loopback origin", http.MethodPost, "1", "http://127.0.0.1:8588", http.StatusOK},
		} {
			t.Run(path+"/"+tc.name, func(t *testing.T) {
				body := `{"action":"revoke","fp":"` + trustedTestFP(1) + `"}`
				req := httptest.NewRequest(tc.method, path, strings.NewReader(body))
				if tc.header != "" {
					req.Header.Set(uiHeader, tc.header)
				}
				if tc.origin != "" {
					req.Header.Set("Origin", tc.origin)
				}
				rec := httptest.NewRecorder()
				h.ServeHTTP(rec, req)
				if rec.Code != tc.status {
					t.Fatalf("got %d %s, want %d", rec.Code, rec.Body.String(), tc.status)
				}
			})
		}
	}
}

func TestTrustedRevokeImmediateRequireConfirm(t *testing.T) {
	s, h := newTestService(t)
	fp, other := trustedTestFP(10), trustedTestFP(11)
	s.mu.Lock()
	s.cfg.RequireConfirm = true
	s.mu.Unlock()
	if err := s.rememberTrusted(fp, "待撤销设备"); err != nil {
		t.Fatal(err)
	}
	if err := s.rememberTrusted(other, "其他设备"); err != nil {
		t.Fatal(err)
	}
	offer := transfer.Offer{PeerFingerprint: fp, PeerName: "待撤销设备"}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if decision := s.confirmDecideFiles(ctx, offer); !decision.Accept {
		t.Fatal("trusted device should bypass confirmation")
	}
	wait := hubSubscribe(t, s)
	for i := 0; i < 2; i++ {
		rec := postJSON(t, h, "/api/trusted/device", map[string]any{"action": "revoke", "fp": strings.ToUpper(fp)})
		if rec.Code != http.StatusOK {
			t.Fatalf("revoke %d: %d %s", i, rec.Code, rec.Body.String())
		}
		wait("trusted-changed")
		if s.isTrusted(fp) {
			t.Fatal("revoked fingerprint still trusted")
		}
		if decision := s.confirmDecideFiles(ctx, offer); decision.Accept {
			t.Fatal("revoked device bypassed global confirmation")
		}
	}
	if !s.isTrusted(other) || !s.Cfg().RequireConfirm {
		t.Fatal("revoke changed another device or global RequireConfirm")
	}
	cfg := LoadConfig()
	if len(cfg.Trusted) != 1 || cfg.Trusted[0] != other {
		t.Fatalf("revocation did not persist: %+v", cfg.Trusted)
	}
	if _, exists := cfg.TrustedMeta[fp]; exists {
		t.Fatal("revoked metadata survived save/reload")
	}
}

func TestTrustedIncomingRemembersOfferName(t *testing.T) {
	s, h := newTestService(t)
	fp := trustedTestFP(1)
	wait := hubSubscribe(t, s)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	done := make(chan transfer.Decision, 1)
	go func() {
		done <- s.askIncoming(ctx, transfer.Offer{PeerFingerprint: fp, PeerName: "offer 设备名"})
	}()
	var incoming IncomingDTO
	if err := json.Unmarshal([]byte(ssePayload(wait("transfer:incoming"))), &incoming); err != nil {
		t.Fatal(err)
	}
	rec := postJSON(t, h, "/api/incoming/respond", map[string]any{"id": incoming.ID, "accept": true, "remember": true})
	if rec.Code != http.StatusOK {
		t.Fatalf("remember incoming: %d %s", rec.Code, rec.Body.String())
	}
	select {
	case d := <-done:
		if !d.Accept {
			t.Fatal("accepted offer was declined")
		}
	case <-ctx.Done():
		t.Fatal("accepted offer did not finish")
	}
	if meta := LoadConfig().TrustedMeta[fp]; meta.Name != "offer 设备名" {
		t.Fatalf("offer name not persisted: %+v", meta)
	}
}

func TestTrustedRememberDedupEviction(t *testing.T) {
	s, h := newTestService(t)
	first, last, ghost := trustedTestFP(1), trustedTestFP(trustedMax), trustedTestFP(trustedMax+10)
	s.mu.Lock()
	s.cfg.TrustedMeta = make(map[string]TrustedDeviceMeta)
	for n := 1; n <= trustedMax; n++ {
		fp := trustedTestFP(n)
		s.cfg.Trusted = append(s.cfg.Trusted, fp)
		s.cfg.TrustedMeta[fp] = TrustedDeviceMeta{Name: fmt.Sprintf("设备%d", n), Note: "原备注"}
	}
	s.cfg.Trusted = append(s.cfg.Trusted, strings.ToUpper(last))
	s.cfg.TrustedMeta[ghost] = TrustedDeviceMeta{Name: "孤立元数据"}
	s.mu.Unlock()
	if err := s.rememberTrusted(strings.ToUpper(last), "更新名称"); err != nil {
		t.Fatal(err)
	}
	cfg := s.Cfg()
	if len(cfg.Trusted) != trustedMax || !s.isTrusted(first) || cfg.TrustedMeta[last].Name != "更新名称" || cfg.TrustedMeta[last].Note != "原备注" {
		t.Fatalf("dedup must preserve capacity, membership and note: len=%d last=%+v", len(cfg.Trusted), cfg.TrustedMeta[last])
	}
	if err := s.rememberTrusted(last); err != nil {
		t.Fatal(err)
	}
	if got := s.Cfg().TrustedMeta[last].Name; got != "更新名称" {
		t.Fatalf("legacy rememberTrusted(fp) cleared name: %q", got)
	}
	next := trustedTestFP(trustedMax + 1)
	if err := s.rememberTrusted(next, "新设备"); err != nil {
		t.Fatal(err)
	}
	cfg = LoadConfig()
	if len(cfg.Trusted) != trustedMax || cfg.Trusted[0] != trustedTestFP(2) || cfg.Trusted[trustedMax-1] != next || s.isTrusted(first) {
		t.Fatalf("oldest entry was not evicted: first=%q last=%q len=%d", cfg.Trusted[0], cfg.Trusted[len(cfg.Trusted)-1], len(cfg.Trusted))
	}
	if _, exists := cfg.TrustedMeta[first]; exists {
		t.Fatal("evicted metadata survived")
	}
	if _, exists := cfg.TrustedMeta[ghost]; exists {
		t.Fatal("orphan metadata survived cleanup")
	}
	if got := len(trustedTestDevices(t, h)); got != trustedMax {
		t.Fatalf("list length = %d, want %d", got, trustedMax)
	}
}

func TestTrustedConfigSnapshotIsolation(t *testing.T) {
	s, _ := newTestService(t)
	fp := trustedTestFP(1)
	if err := s.rememberTrusted(fp, "原名称"); err != nil {
		t.Fatal(err)
	}
	snapshot := s.Cfg()
	snapshot.Trusted[0] = trustedTestFP(2)
	snapshot.TrustedMeta[fp] = TrustedDeviceMeta{Name: "外部修改", Note: "外部备注"}
	delete(snapshot.TrustedMeta, fp)
	if !s.isTrusted(fp) || s.isTrusted(trustedTestFP(2)) || s.Cfg().TrustedMeta[fp].Name != "原名称" {
		t.Fatal("Cfg exposed mutable trust state")
	}
}

func TestTrustedSaveFailureDoesNotRestoreRevocation(t *testing.T) {
	s, h := newTestService(t)
	fp := trustedTestFP(1)
	s.mu.Lock()
	s.cfg.RequireConfirm = true
	s.mu.Unlock()
	if err := s.rememberTrusted(fp, "保存失败设备"); err != nil {
		t.Fatal(err)
	}
	// 文件路径替换成目录，在 Windows 和 Unix 都确定性地阻止 WriteFile。
	path := filepath.Join(os.Getenv("YANKDROP_CONFIG_DIR"), uiSettingsFileName)
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(path, 0o755); err != nil {
		t.Fatal(err)
	}
	wait := hubSubscribe(t, s)
	rec := postJSON(t, h, "/api/trusted/device", map[string]any{"action": "note", "fp": fp, "note": "未能保存的备注"})
	if rec.Code != http.StatusInternalServerError || !strings.Contains(rec.Body.String(), "未能保存") {
		t.Fatalf("note persistence failure must be reported: %d %s", rec.Code, rec.Body.String())
	}
	wait("trusted-changed")
	if !s.isTrusted(fp) || s.Cfg().TrustedMeta[fp].Note != "未能保存的备注" {
		t.Fatal("failed note save corrupted in-memory trust state")
	}
	for i := 0; i < 2; i++ {
		rec = postJSON(t, h, "/api/trusted/device", map[string]any{"action": "revoke", "fp": fp})
		if rec.Code != http.StatusInternalServerError || !strings.Contains(rec.Body.String(), "当前进程已撤销") || !strings.Contains(rec.Body.String(), "未能保存") {
			t.Fatalf("revoke save failure %d: %d %s", i, rec.Code, rec.Body.String())
		}
		wait("trusted-changed")
		if s.isTrusted(fp) {
			t.Fatal("save failure restored in-memory authorization")
		}
		if _, exists := s.Cfg().TrustedMeta[fp]; exists {
			t.Fatal("save failure restored metadata")
		}
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		if decision := s.confirmDecideFiles(ctx, transfer.Offer{PeerFingerprint: fp}); decision.Accept {
			t.Fatal("save failure allowed revoked device to bypass confirmation")
		}
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	rec = postJSON(t, h, "/api/trusted/device", map[string]any{"action": "revoke", "fp": fp})
	if rec.Code != http.StatusOK || len(LoadConfig().Trusted) != 0 {
		t.Fatalf("idempotent retry must save revocation after storage recovers: %d %s", rec.Code, rec.Body.String())
	}
}

func TestTrustedConcurrentSavesKeepRevocation(t *testing.T) {
	s, h := newTestService(t)
	fp, other := trustedTestFP(1), trustedTestFP(2)
	if err := s.rememberTrusted(fp, "撤销设备"); err != nil {
		t.Fatal(err)
	}
	if err := s.rememberTrusted(other, "保留设备"); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	responses := make(chan *httptest.ResponseRecorder, 17)
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func(n int) {
			defer wg.Done()
			body, _ := json.Marshal(map[string]any{"action": "note", "fp": other, "note": fmt.Sprintf("备注%d", n)})
			req := httptest.NewRequest(http.MethodPost, "/api/trusted/device", bytes.NewReader(body))
			req.Header.Set(uiHeader, "1")
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			responses <- rec
		}(i)
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		req := httptest.NewRequest(http.MethodPost, "/api/trusted/device", strings.NewReader(`{"action":"revoke","fp":"`+fp+`"}`))
		req.Header.Set(uiHeader, "1")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		responses <- rec
	}()
	wg.Wait()
	close(responses)
	for rec := range responses {
		if rec.Code != http.StatusOK {
			t.Fatalf("concurrent mutation: %d %s", rec.Code, rec.Body.String())
		}
	}
	cfg := LoadConfig()
	if s.isTrusted(fp) || len(cfg.Trusted) != 1 || cfg.Trusted[0] != other {
		t.Fatalf("concurrent save restored revoked authorization: %+v", cfg.Trusted)
	}
	if _, exists := cfg.TrustedMeta[fp]; exists {
		t.Fatal("concurrent save restored revoked metadata")
	}
}
