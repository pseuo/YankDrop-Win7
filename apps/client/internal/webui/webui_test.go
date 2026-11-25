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
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/yankdrop/client/internal/chat"
	"github.com/yankdrop/client/internal/chatroom"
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

func TestManualChatContactHTTPValidationAndOfflineSend(t *testing.T) {
	s, h := newTestService(t)
	if err := s.startChat(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.stopChat)

	addr := net.JoinHostPort("127.0.0.1", strconv.Itoa(s.chatPort))
	fp := strings.ToLower(s.fp)
	rec := postJSON(t, h, "/api/chat/contact", map[string]any{
		"action": "add", "name": "手动好友", "addr": addr,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("只填地址应自动探测并添加：%d %s", rec.Code, rec.Body.String())
	}
	var added struct {
		FP string `json:"fp"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &added); err != nil || added.FP != fp {
		t.Fatalf("添加结果应返回真实证书指纹：%s", rec.Body.String())
	}
	c, ok := chat.FindContact(fp)
	if !ok || c.ChatAddr != addr {
		t.Fatalf("手动地址没有保存：%+v found=%v", c, ok)
	}
	var dto struct {
		Contacts []ChatContactDTO `json:"contacts"`
	}
	if rec := postJSON(t, h, "/api/chat/contacts", nil); json.NewDecoder(rec.Body).Decode(&dto) != nil {
		t.Fatalf("联系人列表解码失败")
	}
	found := false
	for _, contact := range dto.Contacts {
		if contact.FP == fp {
			found = contact.ManualAddr == addr && contact.ChatAddr == addr
		}
	}
	if !found {
		t.Fatalf("联系人 DTO 未带手动地址：%+v", dto.Contacts)
	}
	if rec := postJSON(t, h, "/api/chat/contact", map[string]any{
		"action": "add", "addr": addr,
	}); rec.Code != http.StatusOK {
		t.Fatalf("已保存地址应继续校验并可再次添加：%d %s", rec.Code, rec.Body.String())
	}
	if saved, _ := chat.FindContact(fp); saved.Name != "手动好友" {
		t.Fatalf("再次添加不应覆盖已有备注：%+v", saved)
	}

	wrongFP := strings.Repeat("0", 64)
	if wrongFP == fp {
		wrongFP = strings.Repeat("1", 64)
	}
	if rec := postJSON(t, h, "/api/chat/contact", map[string]any{
		"action": "add", "fp": wrongFP, "name": "错误身份", "addr": addr,
	}); rec.Code != http.StatusBadRequest {
		t.Fatalf("错误指纹应拒绝：%d %s", rec.Code, rec.Body.String())
	}
	if _, ok := chat.FindContact(wrongFP); ok {
		t.Fatal("错误指纹不能写入联系人")
	}
	for _, bad := range []map[string]any{
		{"action": "add", "fp": fp, "addr": "127.0.0.1"},
		{"action": "add", "fp": "1234", "addr": addr},
		{"action": "add", "addr": "127.0.0.1"},
		{"action": "add", "addr": "127.0.0.1:0"},
		{"action": "add", "addr": "127.0.0.1:65536"},
		{"action": "add"},
		{"action": "rename", "name": "缺少身份"},
		{"action": "remove"},
	} {
		if rec := postJSON(t, h, "/api/chat/contact", bad); rec.Code != http.StatusBadRequest {
			t.Errorf("无效手动联系人请求应拒绝：%d %s", rec.Code, rec.Body.String())
		}
	}

	if out := chatSendText(t, h, fp, "无 mDNS 的手动连接"); out["ok"] != true {
		t.Fatalf("无发现记录时应使用手动地址发送：%v", out)
	}
	s.Stop()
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

/* ── 群聊回路 ── */

// chatRoomSend 在群里发一条文本（multipart，对齐 handleChatRoomSend）。
func chatRoomSend(t *testing.T, h http.Handler, room, text string) map[string]any {
	t.Helper()
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	_ = mw.WriteField("room", room)
	_ = mw.WriteField("kind", "text")
	_ = mw.WriteField("text", text)
	_ = mw.Close()
	req := httptest.NewRequest(http.MethodPost, "/api/chat/room/send", &buf)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	req.Header.Set(uiHeader, "1")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	var out map[string]any
	if err := json.NewDecoder(rec.Body).Decode(&out); err != nil {
		t.Fatalf("群聊发送响应解析失败（code=%d）：%s", rec.Code, rec.Body.String())
	}
	return out
}

// chatRooms 拉房间列表。
func chatRooms(t *testing.T, h http.Handler) []chatroom.RoomDTO {
	t.Helper()
	rec := postJSON(t, h, "/api/chat/rooms", nil)
	var res struct {
		Rooms []chatroom.RoomDTO `json:"rooms"`
	}
	// 注意：必须解码进全新的结构体。encoding/json 解码数组时会复用
	// 旧 slice 的元素，JSON 里缺省的字段（unread/gap=0 被 omitempty 省略）
	// 会保留上一次解码留下的旧值——1 对 1 回路测试被这个坑骗过一次。
	if err := json.NewDecoder(rec.Body).Decode(&res); err != nil {
		t.Fatalf("rooms 响应解析失败：%s", rec.Body.String())
	}
	return res.Rooms
}

func TestChatRoomFlowViaHTTP(t *testing.T) {
	s, h := newTestService(t)
	offlineFP := strings.Repeat("cd", 32)
	fakeHostFP := strings.Repeat("ab", 32)

	/* ── 主机侧（HTTP 全链路）：建房 → 发消息 → 历史 / 列表 ── */
	rec := postJSON(t, h, "/api/chat/room", map[string]any{
		"action": "create", "name": "项目群", "members": []string{offlineFP},
	})
	if rec.Code != 200 {
		t.Fatalf("建房失败：%s", rec.Body.String())
	}
	var created struct {
		Room   chatroom.RoomDTO  `json:"room"`
		Errors map[string]string `json:"errors"`
	}
	if err := json.NewDecoder(rec.Body).Decode(&created); err != nil {
		t.Fatal(err)
	}
	roomA := created.Room.ID
	if roomA == "" || !created.Room.IsHost || len(created.Errors) != 1 {
		t.Fatalf("建房结果不对：%+v（离线成员应进 errors）", created)
	}

	out := chatRoomSend(t, h, roomA, "主机开场白")
	msg, _ := out["message"].(map[string]any)
	if msg == nil || msg["state"] != "ok" {
		t.Fatalf("群消息未定稿：%v", out)
	}
	if msg["seq"].(float64) != 1 {
		t.Fatalf("主机消息应编到 Seq=1：%v", msg["seq"])
	}

	rooms := chatRooms(t, h)
	found := false
	for _, r := range rooms {
		if r.ID == roomA {
			found = true
			if !r.IsHost || r.LastSeq != 1 {
				t.Fatalf("房间列表数据不对：%+v", r)
			}
		}
	}
	if !found {
		t.Fatal("房间列表缺新建的房间")
	}

	// 历史 + 回应合入（与 1 对 1 同口径：reactions.json 在读取层合成）。
	hist := postJSON(t, h, "/api/chat/room/history", map[string]any{"room": roomA})
	var hres struct {
		Room     chatroom.RoomDTO `json:"room"`
		Messages []chat.Message   `json:"messages"`
	}
	if err := json.NewDecoder(hist.Body).Decode(&hres); err != nil {
		t.Fatalf("群历史解码失败：%s", hist.Body.String())
	}
	if len(hres.Messages) != 1 || hres.Room.ID != roomA {
		t.Fatalf("群历史不对：%+v", hres)
	}
	msgID := hres.Messages[0].ID
	if rec := postJSON(t, h, "/api/chat/react", map[string]any{
		"conv": roomA, "msgId": msgID, "emoji": "👍", "on": true,
	}); rec.Code != 200 {
		t.Fatalf("群内回应失败：%s", rec.Body.String())
	}

	// 撤回自己的群消息。
	if rec := postJSON(t, h, "/api/chat/recall", map[string]any{"conv": roomA, "msgId": msgID}); rec.Code != 200 {
		t.Fatalf("群内撤回失败：%s", rec.Body.String())
	}

	// 群公告。
	if rec := postJSON(t, h, "/api/chat/room", map[string]any{
		"action": "notice", "room": roomA, "text": "只许老板潜水",
	}); rec.Code != 200 {
		t.Fatalf("设公告失败：%s", rec.Body.String())
	}

	// 踢掉离线成员（通知失败静默，名册生效）。
	if rec := postJSON(t, h, "/api/chat/room", map[string]any{
		"action": "kick", "room": roomA, "fp": offlineFP,
	}); rec.Code != 200 {
		t.Fatalf("踢人失败：%s", rec.Body.String())
	}

	/* ── 成员侧（帧入口）：被拉群 → 收扇出 → gap → 离线主机 ── */
	roomB := chat.NewMessageID()
	roster := []chat.RoomMember{
		{FP: fakeHostFP, Name: "群主"},
		{FP: s.fp, Name: "测试机"},
	}
	invite := chat.Frame{Type: "invite", Room: roomB, RName: "二期测试群", Members: roster}
	if _, err := s.onChatFrame(fakeHostFP, "群主", invite, nil, nil); err != nil {
		t.Fatalf("入群失败：%v", err)
	}
	fanout := chat.Frame{Type: "gmsg", Room: roomB, Seq: 5, ID: chat.NewMessageID(),
		Kind: chat.KindText, Text: "你错过的消息", Actor: "群主", ActorFP: fakeHostFP}
	if _, err := s.onChatFrame(fakeHostFP, "群主", fanout, nil, nil); err != nil {
		t.Fatalf("收扇出失败：%v", err)
	}

	rooms2 := chatRooms(t, h)
	for _, r := range rooms2 {
		if r.ID == roomB {
			if r.Unread < 1 {
				t.Errorf("群消息未读没有累计：%+v", r)
			}
			if r.HostOnline {
				t.Errorf("假主机不在线却显示在线：%+v", r)
			}
		}
	}

	// 成员发消息：主机不在线 → 返回 failed 消息（HTTP 仍 200，气泡标红）。
	out2 := chatRoomSend(t, h, roomB, "呼叫群主")
	m2, _ := out2["message"].(map[string]any)
	if m2 == nil || m2["state"] != "failed" {
		t.Fatalf("主机离线应返回 failed 消息：%v", out2)
	}

	// gap：主机名册推进到 8（本机只到 5）→ Gap=3。
	chat.SetRoomSeq(roomB, 8)
	rooms3 := chatRooms(t, h)
	for _, r := range rooms3 {
		if r.ID == roomB && r.Gap != 3 {
			t.Fatalf("Gap 应为 3：%+v", r)
		}
	}

	// 补拉：主机不在线 → 明确报错（按钮可重试）。
	if rec := postJSON(t, h, "/api/chat/room/pull", map[string]any{"room": roomB}); rec.Code == 200 {
		t.Fatal("主机离线补拉应报错")
	}

	// 群已读：只清本机角标（无全员回执语义）。
	if rec := postJSON(t, h, "/api/chat/read", map[string]any{"conv": roomB, "ids": []string{"whatever"}}); rec.Code != 200 {
		t.Fatalf("群已读失败：%s", rec.Body.String())
	}
	rooms4 := chatRooms(t, h)
	for _, r := range rooms4 {
		if r.ID == roomB && r.Unread != 0 {
			t.Fatalf("群已读后未读应清零：%+v", r.Unread)
		}
	}

	// 退出群 B（成员视角：给主机发 gleave，主机不在线静默）。
	if rec := postJSON(t, h, "/api/chat/room", map[string]any{"action": "leave", "room": roomB}); rec.Code != 200 {
		t.Fatalf("退群失败：%s", rec.Body.String())
	}
	for _, r := range chatRooms(t, h) {
		if r.ID == roomB {
			t.Fatal("退群后房间应从列表消失")
		}
	}

	s.Stop()
}

/* ── 界面语言 ── */

func TestLanguageRoundtrip(t *testing.T) {
	s, h := newTestService(t)
	_ = s
	// 默认 zh。
	if st := get(t, h, "/api/state"); !strings.Contains(st.Body.String(), `"language":"zh"`) {
		t.Fatalf("默认语言应为 zh：%s", st.Body.String())
	}
	// 切 en：state 跟着变，且落盘到 ui-settings.json（重启保留）。
	if rec := postJSON(t, h, "/api/settings", map[string]any{"language": "en"}); rec.Code != 200 {
		t.Fatalf("切语言失败：%s", rec.Body.String())
	}
	if st := get(t, h, "/api/state"); !strings.Contains(st.Body.String(), `"language":"en"`) {
		t.Fatalf("语言没切过去：%s", st.Body.String())
	}
	// 未知语言回落 zh（与 GUI 的 normalizeLanguage 同口径）。
	if rec := postJSON(t, h, "/api/settings", map[string]any{"language": "fr"}); rec.Code != 200 {
		t.Fatalf("未知语言应回落而不是报错：%s", rec.Body.String())
	}
	if st := get(t, h, "/api/state"); !strings.Contains(st.Body.String(), `"language":"zh"`) {
		t.Fatalf("未知语言应回落 zh：%s", st.Body.String())
	}
	s.Stop()
}

/* ── 跨网（离线可测的部分）── */

func TestRelayStateAndGuards(t *testing.T) {
	s, h := newTestService(t)
	_ = s
	// 未登录：state 如实报告（无地址无令牌）。
	rec := postJSON(t, h, "/api/relay/state", nil)
	var st relayLoginDTO
	if err := json.NewDecoder(rec.Body).Decode(&st); err != nil {
		t.Fatalf("relay state 解码失败：%s", rec.Body.String())
	}
	if st.LoggedIn || st.TokenBad {
		t.Fatalf("未登录状态不对：%+v", st)
	}
	// 未登录直接发送：明确报错。
	if rec := postJSON(t, h, "/api/relay/send", map[string]any{}); rec.Code == 200 {
		t.Fatal("未登录发送应报错")
	}
	// 登录缺参：明确报错。
	if rec := postJSON(t, h, "/api/relay/login", map[string]any{"server": "https://x.example.com"}); rec.Code != 400 {
		t.Fatalf("缺令牌应 400：%d", rec.Code)
	}
	// 地址不带协议：明确报错（不发起网络请求）。
	if rec := postJSON(t, h, "/api/relay/login", map[string]any{"server": "x.example.com", "token": "yd_pat_x"}); rec.Code != 400 {
		t.Fatalf("无协议地址应 400：%d", rec.Code)
	}
	// 登出幂等（没登录也能安全调用）。
	if rec := postJSON(t, h, "/api/relay/logout", nil); rec.Code != 200 {
		t.Fatalf("登出应幂等成功：%s", rec.Body.String())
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
	for _, marker := range []string{"tab-chat", "tab-drive", "tab-relay", "/api/events", "X-Yankdrop-UI", "/api/chat/rooms", "btn-new-room", "/api/relay/state"} {
		if !strings.Contains(body, marker) {
			t.Errorf("页面缺少关键标记 %q", marker)
		}
	}
	if rec := get(t, h, "/nope"); rec.Code != 404 {
		t.Fatalf("未知路径应 404，得到 %d", rec.Code)
	}
	s.Stop()
}
