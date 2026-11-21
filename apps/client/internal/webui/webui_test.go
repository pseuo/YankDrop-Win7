package webui

// 测试口径：
//   - 全部走 YANKDROP_CONFIG_DIR 指到临时目录——证书、聊天记录、
//     ui-settings 都落在那里，测试之间互不污染（证书是进程级单例，
//     所以整个包共用同一个身份，回路测试的「对端」就是自己）；
//   - HTTP 层用 httptest 直连 routes() 注册的 mux，不起 Start
//     （Start 会拉 mDNS / 接收循环，不是单测该碰的东西）；
//   - 聊天回路：把「自己」注进设备表（地址指向本机聊天端口），
//     于是 handleChatSend → chat.Send → 本机 chat 服务 → onChatIncoming
//     → 落库 → history 的整条链路都能在单进程里走通——GUI 的
//     desktop/chat_test.go 也是这个打法。

import (
	"bytes"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/yankdrop/client/internal/chat"
)

// newTestService 建一个重定向了配置目录的服务（含 mux）。
func newTestService(t *testing.T) (*Service, http.Handler) {
	t.Helper()
	t.Setenv("YANKDROP_CONFIG_DIR", t.TempDir())
	s := New(Config{DeviceName: "测试机", DestDir: t.TempDir()})
	mux := http.NewServeMux()
	s.routes(mux)
	return s, mux
}

func postJSON(t *testing.T, h http.Handler, path string, body any) *httptest.ResponseRecorder {
	t.Helper()
	b, _ := json.Marshal(body)
	req := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(b))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set(uiHeader, "1")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func get(t *testing.T, h http.Handler, path string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, path, nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

/* ── 上传文件名清洗 ── */

func TestSanitizeUploadName(t *testing.T) {
	cases := []struct{ in, want string }{
		{"report.pdf", "report.pdf"},
		{"../../.ssh/authorized_keys", "authorized_keys"},
		{"a\\b\\c.txt", "c.txt"},
		{"a/b/c.txt", "c.txt"},
		{"", ""},
		{".", ""},
		{"..", ""},
		{"  报表.xlsx  ", "报表.xlsx"},
	}
	for _, c := range cases {
		if got := sanitizeUploadName(c.in); got != c.want {
			t.Errorf("sanitizeUploadName(%q)=%q, want %q", c.in, got, c.want)
		}
	}
}

func TestFirstSavedNameAndErrText(t *testing.T) {
	if got := firstSavedName([]string{`C:\x\a.zip`, `C:\x\b.zip`}, false, 2); got != "a.zip 等 2 个文件" {
		t.Errorf("firstSavedName 多文件 = %q", got)
	}
	if got := firstSavedName(nil, true, 1); got != "剪贴板文本" {
		t.Errorf("firstSavedName 文本 = %q", got)
	}
	if got := errText(nil, io.EOF); got != "EOF" {
		t.Errorf("errText(nil,EOF)=%q", got)
	}
}

/* ── 配置合并 ── */

func TestLoadConfigMergesGUISettings(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("YANKDROP_CONFIG_DIR", dir)
	write := func(name, body string) {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write("settings.json", `{"deviceName":"GUI名字","destDir":"D:\\收件","driveUploadPass":"gui-pass"}`)
	cfg := LoadConfig()
	if cfg.DeviceName != "GUI名字" || cfg.DestDir != `D:\收件` || cfg.DriveUploadPass != "gui-pass" {
		t.Fatalf("GUI 默认值没读进来：%+v", cfg)
	}

	// ui 自己的配置覆盖 GUI；driveUploadPass 键存在（空串）时清空口令。
	SaveConfig(Config{DeviceName: "UI名字", DestDir: cfg.DestDir, DriveUploadPass: ""})
	cfg = LoadConfig()
	if cfg.DeviceName != "UI名字" {
		t.Errorf("ui 配置没有覆盖 deviceName：%+v", cfg)
	}
	if cfg.DriveUploadPass != "" {
		t.Errorf("ui 里显式空串的口令被 GUI 旧值复活了：%q", cfg.DriveUploadPass)
	}

	// ui 里没写 driveUploadPass 键时，GUI 的值仍是默认。
	write(uiSettingsFileName, `{"deviceName":"UI名字"}`)
	if cfg := LoadConfig(); cfg.DriveUploadPass != "gui-pass" {
		t.Errorf("缺键时应该沿用 GUI 口令，得到 %q", cfg.DriveUploadPass)
	}
}

/* ── HTTP 门槛 ── */

func TestGuardRejectsMissingHeader(t *testing.T) {
	s, h := newTestService(t)
	_ = s
	req := httptest.NewRequest(http.MethodPost, "/api/settings", strings.NewReader("{}"))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("缺 ui 头的 POST 应 403，得到 %d", rec.Code)
	}
	// GET（只读端点）不需要头。
	if rec := get(t, h, "/api/state"); rec.Code != 200 {
		t.Fatalf("GET /api/state 应 200，得到 %d", rec.Code)
	}
}

func TestStateAndDriveFlow(t *testing.T) {
	s, h := newTestService(t)
	_ = s

	rec := get(t, h, "/api/state")
	var st StateDTO
	if err := json.NewDecoder(rec.Body).Decode(&st); err != nil {
		t.Fatal(err)
	}
	if st.DeviceName != "测试机" || st.Fingerprint == "" {
		t.Fatalf("state 不完整：%+v", st)
	}

	// 目录没设置就开网盘 → 明确报错。
	if rec := postJSON(t, h, "/api/drive/on", nil); rec.Code != http.StatusBadRequest {
		t.Fatalf("无目录开网盘应 400，得到 %d", rec.Code)
	}

	// 设好目录再开 → active，二维码是 PNG，关掉后回到未开启。
	root := t.TempDir()
	if rec := postJSON(t, h, "/api/settings", map[string]any{"driveDir": root}); rec.Code != 200 {
		t.Fatalf("保存网盘目录失败：%s", rec.Body.String())
	}
	rec = postJSON(t, h, "/api/drive/on", nil)
	if rec.Code != 200 {
		t.Fatalf("开网盘失败：%s", rec.Body.String())
	}
	var onRes struct {
		Drive DriveStateDTO `json:"drive"`
	}
	_ = json.NewDecoder(rec.Body).Decode(&onRes)
	if !onRes.Drive.Active || onRes.Drive.URL == "" {
		t.Fatalf("网盘状态异常：%+v", onRes.Drive)
	}
	qr := get(t, h, "/api/drive/qr.png")
	if qr.Code != 200 || !bytes.HasPrefix(qr.Body.Bytes(), []byte{0x89, 'P', 'N', 'G'}) {
		t.Fatalf("二维码不是 PNG（code=%d）", qr.Code)
	}
	// 换令牌：旧的立即失效（token 必须变化）。
	old := onRes.Drive.Token
	rec = postJSON(t, h, "/api/drive/rotate", nil)
	var rotRes struct {
		Drive DriveStateDTO `json:"drive"`
	}
	_ = json.NewDecoder(rec.Body).Decode(&rotRes)
	if rotRes.Drive.Token == old {
		t.Fatal("轮换后令牌没变")
	}
	_ = postJSON(t, h, "/api/drive/off", nil)
	if st2 := get(t, h, "/api/state"); strings.Contains(st2.Body.String(), `"active":true`) {
		t.Fatal("关闭后网盘仍是 active")
	}
	s.Stop()
}

/* ── 聊天回路 ── */

// injectSelfPeer 把本机注进设备表（聊天地址指向本机聊天监听），
// 让 handleChatSend 的整条链路在单进程内闭环。
func injectSelfPeer(t *testing.T, s *Service) {
	t.Helper()
	if err := s.startChat(); err != nil {
		t.Fatal(err)
	}
	s.mu.Lock()
	s.peers["127.0.0.1:1"] = PeerInfo{
		Name: "测试机", Addr: "127.0.0.1:1",
		Fingerprint: s.fp, ChatPort: s.chatPort, Compatible: true,
	}
	s.mu.Unlock()
	t.Cleanup(s.stopChat)
}

func chatSendText(t *testing.T, h http.Handler, conv, text string) map[string]any {
	t.Helper()
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	_ = mw.WriteField("conv", conv)
	_ = mw.WriteField("kind", "text")
	_ = mw.WriteField("text", text)
	_ = mw.Close()
	req := httptest.NewRequest(http.MethodPost, "/api/chat/send", &buf)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	req.Header.Set(uiHeader, "1")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	var out map[string]any
	if err := json.NewDecoder(rec.Body).Decode(&out); err != nil {
		t.Fatalf("聊天发送响应解析失败（code=%d）：%s", rec.Code, rec.Body.String())
	}
	if rec.Code != 200 || out["ok"] != true {
		t.Fatalf("聊天发送失败（code=%d）：%s", rec.Code, rec.Body.String())
	}
	return out
}

func chatHistory(t *testing.T, h http.Handler, conv string) []chat.Message {
	t.Helper()
	rec := postJSON(t, h, "/api/chat/history", map[string]any{"conv": conv})
	var res struct {
		Messages []chat.Message `json:"messages"`
	}
	if err := json.NewDecoder(rec.Body).Decode(&res); err != nil {
		t.Fatalf("history 响应解析失败：%s", rec.Body.String())
	}
	return res.Messages
}

func TestChatLoopbackViaHTTP(t *testing.T) {
	s, h := newTestService(t)
	injectSelfPeer(t, s)

	out := chatSendText(t, h, s.fp, "你好，Win7")
	msg, _ := out["message"].(map[string]any)
	if msg == nil || msg["state"] != "ok" {
		t.Fatalf("发送未定稿：%v", out)
	}
	id, _ := msg["id"].(string)
	if id == "" {
		t.Fatal("响应缺少消息 ID")
	}

	// 发送侧与接收侧各落一条（同一 ID，dir=out / dir=in）。
	all := chatHistory(t, h, s.fp)
	var outCount, inCount int
	for _, m := range all {
		if m.ID == id {
			switch m.Dir {
			case "out":
				outCount++
			case "in":
				inCount++
			}
		}
	}
	if outCount != 1 || inCount != 1 {
		t.Fatalf("回路消息没落库：out=%d in=%d（共 %d 条）", outCount, inCount, len(all))
	}

	// TOFU：接收后联系人自动出现，且带未读计数。
	rec := postJSON(t, h, "/api/chat/contacts", nil)
	var cres struct {
		Contacts []ChatContactDTO `json:"contacts"`
	}
	_ = json.NewDecoder(rec.Body).Decode(&cres)
	found := false
	for _, c := range cres.Contacts {
		if c.FP == s.fp {
			found = true
			if c.Unread < 1 {
				t.Errorf("联系人的未读计数没有增加：%+v", c)
			}
		}
	}
	if !found {
		t.Fatal("回路接收后没有自动加联系人")
	}

	// 回应：本机端点 + 对端帧都会合进 history 的 reactions。
	if rec := postJSON(t, h, "/api/chat/react", map[string]any{
		"conv": s.fp, "msgId": id, "emoji": "👍", "on": true,
	}); rec.Code != 200 {
		t.Fatalf("回应失败：%s", rec.Body.String())
	}
	var reacted bool
	for _, m := range chatHistory(t, h, s.fp) {
		if m.ID == id {
			for _, r := range m.Reactions {
				if r.Emoji == "👍" {
					reacted = true
				}
			}
		}
	}
	if !reacted {
		t.Fatal("回应没有合入历史")
	}

	// 已读：清未读。
	inIDs := []string{}
	for _, m := range all {
		if m.Dir == "in" {
			inIDs = append(inIDs, m.ID)
		}
	}
	if rd := postJSON(t, h, "/api/chat/read", map[string]any{"conv": s.fp, "ids": inIDs}); rd.Code != 200 {
		t.Fatalf("read 端点失败：%s", rd.Body.String())
	}
	rec = postJSON(t, h, "/api/chat/contacts", nil)
	// 注意：必须解码进全新的结构体。encoding/json 解码数组时会复用
	// 旧 slice 的元素，JSON 里缺省的字段（unread=0 被 omitempty 省略）
	// 会保留上一次解码留下的旧值——第一次就被这个坑骗过。
	var cres2 struct {
		Contacts []ChatContactDTO `json:"contacts"`
	}
	if err := json.NewDecoder(rec.Body).Decode(&cres2); err != nil {
		t.Fatalf("contacts 响应解码失败：%v", err)
	}
	for _, c := range cres2.Contacts {
		if c.FP == s.fp && c.Unread != 0 {
			t.Errorf("已读后未读计数没有清零：%+v", c.Unread)
		}
	}

	// 离线对端发送 → 明确报错（不是静默挂死）。
	s.mu.Lock()
	s.peers = map[string]PeerInfo{}
	s.mu.Unlock()
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	_ = mw.WriteField("conv", s.fp)
	_ = mw.WriteField("kind", "text")
	_ = mw.WriteField("text", "没人收")
	_ = mw.Close()
	req := httptest.NewRequest(http.MethodPost, "/api/chat/send", &buf)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	req.Header.Set(uiHeader, "1")
	rec2 := httptest.NewRecorder()
	h.ServeHTTP(rec2, req)
	if rec2.Code == 200 {
		t.Fatal("对端离线时发送应该报错")
	}

	s.Stop()
}

/* ── 页面资源 ── */

func TestPageServed(t *testing.T) {
	s, h := newTestService(t)
	_ = s
	rec := get(t, h, "/")
	if rec.Code != 200 {
		t.Fatalf("页面应 200，得到 %d", rec.Code)
	}
	body := rec.Body.String()
	for _, marker := range []string{"tab-chat", "tab-drive", "/api/events", "X-Yankdrop-UI"} {
		if !strings.Contains(body, marker) {
			t.Errorf("页面缺少关键标记 %q", marker)
		}
	}
	if rec := get(t, h, "/nope"); rec.Code != 404 {
		t.Fatalf("未知路径应 404，得到 %d", rec.Code)
	}
	s.Stop()
}
