package webui

// 本轮新增功能（接收确认制 / 三态勿扰 / 聊天增强 / 转发 / 历史导出 /
// errCode）的测试。口径与 webui_test.go 一致：httptest 直连 routes()
// 的 mux，不起 Start；聊天回路用 injectSelfPeer 自闭环。
//
// 跨网续传只测守卫（拉快照 / 比对需要一台部署好的服务器，
// 端到端验收在 manual-acceptance §8.7）；投递确认走 askIncoming 直连
// + hub 订阅读事件，决策经 /api/incoming/respond 回灌。

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/yankdrop/client/internal/transfer"
)

// hubSubscribe 订阅 SSE hub 并返回一个「按事件名取下一帧」的读取器。
// 订阅在多次读取间保持；测试结束统一清理（Service.Stop 不清 hub，
// 测试进程退出自然回收）。不匹配的帧被跳过（消费掉）。
func hubSubscribe(t *testing.T, s *Service) func(string) string {
	t.Helper()
	ch := s.hub.add()
	return func(prefix string) string {
		deadline := time.After(2 * time.Second)
		for {
			select {
			case b := <-ch:
				if strings.HasPrefix(string(b), "event: "+prefix) {
					return string(b)
				}
			case <-deadline:
				s.hub.remove(ch)
				t.Fatalf("2 秒内没等到 %s 事件", prefix)
			}
		}
	}
}

// ssePayload 取一帧 SSE 的 data 段。注意 hub.broadcast 的帧是
// "data:{json}"（无空格，service.go 的 hand-built buffer），
// writeSSE 的帧是 "data: {json}"——两种都兼容。
func ssePayload(frame string) string {
	i := strings.Index(frame, "data:")
	if i < 0 {
		return ""
	}
	return strings.TrimSpace(frame[i+5:])
}

/* ── 接收确认制 ── */

func TestIncomingConfirmFlow(t *testing.T) {
	s, h := newTestService(t)
	_ = h
	wait := hubSubscribe(t, s)

	offer := transfer.Offer{
		PeerName: "邻居机", PeerFingerprint: "abcd1234abcd1234",
		FileCount: 2, TotalBytes: 100, PickCapable: true,
		Files:  []string{"a.txt", "b.txt"},
		Entries: []transfer.OfferFile{{Index: 0, Name: "a.txt", Size: 40}, {Index: 1, Name: "b.txt", Size: 60}},
	}

	type askResult struct {
		d transfer.Decision
	}
	res := make(chan askResult, 1)
	go func() {
		res <- askResult{s.askIncoming(context.Background(), offer)}
	}()

	// 页面收到 transfer:incoming，凭 id 回复。
	frame := wait("transfer:incoming")
	var dto IncomingDTO
	if err := json.NewDecoder(strings.NewReader(ssePayload(frame))).Decode(&dto); err != nil {
		t.Fatalf("incoming 事件解码失败：%v\n%s", err, frame)
	}
	if dto.ID == "" || dto.PeerName != "邻居机" || dto.FileCount != 2 || !dto.PickCapable {
		t.Fatalf("incoming 载荷不完整：%+v", dto)
	}
	if len(dto.Entries) != 2 {
		t.Fatalf("entries 应全量下发：%+v", dto.Entries)
	}

	// 接收 + 记住设备（挑了第 0 个文件，pickCapable 生效时按子集发）。
	if rec := postJSON(t, h, "/api/incoming/respond", map[string]any{
		"id": dto.ID, "accept": true, "remember": true, "picked": []int{0},
	}); rec.Code != 200 {
		t.Fatalf("respond 失败：%s", rec.Body.String())
	}
	got := <-res
	if !got.d.Accept || len(got.d.Picked) != 1 || got.d.Picked[0] != 0 {
		t.Fatalf("决策没递到位：%+v", got.d)
	}
	if !s.isTrusted("abcd1234abcd1234") {
		t.Fatal("remember=true 应把对端记进信任表")
	}
	// 同一 id 二次回复：槽位已清，明确报错（带 errCode）。
	rec := postJSON(t, h, "/api/incoming/respond", map[string]any{"id": dto.ID, "accept": true})
	if rec.Code != http.StatusNotFound || !strings.Contains(rec.Body.String(), `"code":"not-found"`) {
		t.Fatalf("过期投递应 404 + not-found：%d %s", rec.Code, rec.Body.String())
	}

	// 拒收：Decision{Accept:false}。
	go func() { res <- askResult{s.askIncoming(context.Background(), offer)} }()
	frame = wait("transfer:incoming")
	var dto2 IncomingDTO
	_ = json.NewDecoder(strings.NewReader(ssePayload(frame))).Decode(&dto2)
	if rec := postJSON(t, h, "/api/incoming/respond", map[string]any{"id": dto2.ID, "accept": false}); rec.Code != 200 {
		t.Fatalf("拒收失败：%s", rec.Body.String())
	}
	if got := <-res; got.d.Accept {
		t.Fatal("拒收决策应是 Accept=false")
	}
	s.Stop()
}

func TestIncomingSingleSlot(t *testing.T) {
	s, h := newTestService(t)
	wait := hubSubscribe(t, s)
	done := make(chan transfer.Decision, 1)
	go func() {
		done <- s.askIncoming(context.Background(), transfer.Offer{PeerName: "A", PeerFingerprint: "fp-a"})
	}()
	frame := wait("transfer:incoming")
	var dto IncomingDTO
	if err := json.NewDecoder(strings.NewReader(ssePayload(frame))).Decode(&dto); err != nil {
		t.Fatalf("incoming 事件解码失败：%v", err)
	}

	// 第二笔（不同指纹）：立即被拒 + 本机推一句 toast（单槽语义），
	// 绝不排队让发送方干等到超时。
	if d2 := s.askIncoming(context.Background(), transfer.Offer{PeerName: "B", PeerFingerprint: "fp-b"}); d2.Accept {
		t.Fatal("确认中的第二笔应立即被拒")
	}
	toast := wait("toast")
	if !strings.Contains(toast, "另一个投递请求正在等你确认") {
		t.Fatalf("第二笔被拒应推提示：%s", toast)
	}

	// 第一笔的槽位还在：凭 id 正常决策。
	if rec := postJSON(t, h, "/api/incoming/respond", map[string]any{"id": dto.ID, "accept": true}); rec.Code != 200 {
		t.Fatalf("respond 失败：%s", rec.Body.String())
	}
	if d := <-done; !d.Accept {
		t.Fatalf("第一笔决策没递到位：%+v", d)
	}
	s.Stop()
}

/* ── 三态接收与定时勿扰 ── */

func TestReceiveModesAndQuiet(t *testing.T) {
	s, h := newTestService(t)
	_ = s
	// 非法状态值：明确报错（带 errCode）。
	if rec := postJSON(t, h, "/api/receive/mode", map[string]any{"mode": "loud"}); rec.Code != 400 ||
		!strings.Contains(rec.Body.String(), `"code":"mode-invalid"`) {
		t.Fatalf("非法状态应 400 + mode-invalid：%d %s", rec.Code, rec.Body.String())
	}
	// 三态切换：state 跟随。
	for _, mode := range []string{"dnd", "invisible", "online"} {
		if rec := postJSON(t, h, "/api/receive/mode", map[string]any{"mode": mode}); rec.Code != 200 {
			t.Fatalf("切 %s 失败：%s", mode, rec.Body.String())
		}
		if st := get(t, h, "/api/state"); !strings.Contains(st.Body.String(), `"receiveMode":"`+mode+`"`) {
			t.Fatalf("状态没切过去（%s）：%s", mode, st.Body.String())
		}
	}
	// 设置页改确认制开关：state 跟随。
	if rec := postJSON(t, h, "/api/settings", map[string]any{"requireConfirm": false}); rec.Code != 200 {
		t.Fatalf("关确认制失败：%s", rec.Body.String())
	}
	if st := get(t, h, "/api/state"); !strings.Contains(st.Body.String(), `"requireConfirm":false`) {
		t.Fatal("确认制开关没生效")
	}
	// 定时勿扰：非法时段拒绝（开了但时间格式不对）。
	if rec := postJSON(t, h, "/api/settings", map[string]any{
		"quietHours": map[string]any{"enabled": true, "start": "25:00", "end": "07:00"},
	}); rec.Code != 400 {
		t.Fatalf("非法时段应 400：%d %s", rec.Code, rec.Body.String())
	}
	// 合法时段（跨零点）：保存 + state 带出。
	if rec := postJSON(t, h, "/api/settings", map[string]any{
		"quietHours": map[string]any{"enabled": true, "start": "22:30", "end": "07:00"},
	}); rec.Code != 200 {
		t.Fatalf("保存时段失败：%s", rec.Body.String())
	}
	if st := get(t, h, "/api/state"); !strings.Contains(st.Body.String(), `"start":"22:30"`) {
		t.Fatalf("时段没落进 state：%s", st.Body.String())
	}
	s.Stop()
}

func TestQuietActiveWindows(t *testing.T) {
	at := func(h, m int) time.Time { return time.Date(2026, 11, 22, h, m, 0, 0, time.Local) }
	qh := QuietHoursCfg{Enabled: true, Start: "22:30", End: "07:00"} // 跨零点
	if !quietActive(qh, at(23, 0)) || !quietActive(qh, at(2, 0)) {
		t.Fatal("跨零点时段（22:30-07:00）夜里应生效")
	}
	if quietActive(qh, at(12, 0)) {
		t.Fatal("白天不应生效")
	}
	qh2 := QuietHoursCfg{Enabled: true, Start: "09:00", End: "18:00"} // 不跨零点
	if !quietActive(qh2, at(10, 0)) || quietActive(qh2, at(20, 0)) {
		t.Fatal("普通时段判定不对")
	}
	qh3 := QuietHoursCfg{Enabled: true, Start: "08:00", End: "08:00"} // 全天
	if !quietActive(qh3, at(3, 33)) {
		t.Fatal("Start==End 应视为全天")
	}
	bad := QuietHoursCfg{Enabled: true, Start: "9点", End: "07:00"}
	if quietActive(bad, at(10, 0)) {
		t.Fatal("解析失败的时段必须视为不生效")
	}
	if quietActive(QuietHoursCfg{Enabled: false, Start: "22:30", End: "07:00"}, at(23, 0)) {
		t.Fatal("未启用不应生效")
	}
}

/* ── 聊天增强：搜索 / 置顶 / 导出 / 备份恢复 ── */

func TestChatSearchPinExportBackupRestore(t *testing.T) {
	s, h := newTestService(t)
	injectSelfPeer(t, s)
	fp := s.fp
	chatSendText(t, h, fp, "今晚一起吃饭吗")

	// 搜索：命中刚才那条。
	rec := postJSON(t, h, "/api/chat/search", map[string]any{"query": "吃饭"})
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), "今晚一起吃饭吗") {
		t.Fatalf("搜索没命中：%s", rec.Body.String())
	}
	// 空关键词：明确报错。
	if rec := postJSON(t, h, "/api/chat/search", map[string]any{"query": " "}); rec.Code != 400 {
		t.Fatal("空关键词应 400")
	}

	// 置顶：contacts DTO 带出 pinned。
	if rec := postJSON(t, h, "/api/chat/pin", map[string]any{"conv": fp, "pinned": true}); rec.Code != 200 {
		t.Fatalf("置顶失败：%s", rec.Body.String())
	}
	if rec := postJSON(t, h, "/api/chat/contacts", nil); !strings.Contains(rec.Body.String(), `"pinned":true`) {
		t.Fatalf("置顶没落进联系人表：%s", rec.Body.String())
	}
	// 取消置顶。
	_ = postJSON(t, h, "/api/chat/pin", map[string]any{"conv": fp, "pinned": false})
	if rec := postJSON(t, h, "/api/chat/contacts", nil); strings.Contains(rec.Body.String(), `"pinned":true`) {
		t.Fatal("取消置顶没生效")
	}

	// 导出：md / html 各下载一份，内容包含标题与消息文本。
	exp := get(t, h, "/api/chat/export?conv="+fp+"&format=md")
	if exp.Code != 200 || !strings.Contains(exp.Body.String(), "今晚一起吃饭吗") {
		t.Fatalf("md 导出失败：%d %s", exp.Code, exp.Body.String())
	}
	if !strings.Contains(exp.Header().Get("Content-Disposition"), ".md") {
		t.Fatal("md 导出应带附件文件名")
	}
	expHTML := get(t, h, "/api/chat/export?conv="+fp+"&format=html")
	if expHTML.Code != 200 || !strings.Contains(expHTML.Body.String(), "<!DOCTYPE html>") {
		t.Fatalf("html 导出失败：%d", expHTML.Code)
	}
	if rec := get(t, h, "/api/chat/export?conv="+fp+"&format=pdf"); rec.Code != 400 {
		t.Fatal("不支持的导出格式应 400")
	}

	// 备份：zip 落盘 → 删联系人 → 恢复 → 联系人回来。
	bk := get(t, h, "/api/chat/backup")
	if bk.Code != 200 || !bytes.HasPrefix(bk.Body.Bytes(), []byte("PK")) {
		t.Fatalf("备份不是 zip（code=%d）", bk.Code)
	}
	zipPath := filepath.Join(t.TempDir(), "backup.zip")
	if err := os.WriteFile(zipPath, bk.Body.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	if rec := postJSON(t, h, "/api/chat/contact", map[string]any{"action": "remove", "fp": fp}); rec.Code != 200 {
		t.Fatalf("删联系人失败：%s", rec.Body.String())
	}
	if rec := postJSON(t, h, "/api/chat/contacts", nil); strings.Contains(rec.Body.String(), fp) {
		t.Fatal("删除后联系人应不在列表里")
	}
	// 恢复：multipart 上传 zip。
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	fw, _ := mw.CreateFormFile("file", "backup.zip")
	zf, _ := os.Open(zipPath)
	_, _ = io.Copy(fw, zf)
	_ = zf.Close()
	_ = mw.Close()
	req := httptest.NewRequest(http.MethodPost, "/api/chat/restore", &buf)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	req.Header.Set(uiHeader, "1")
	recRestore := httptest.NewRecorder()
	h.ServeHTTP(recRestore, req)
	if recRestore.Code != 200 {
		t.Fatalf("恢复失败：%s", recRestore.Body.String())
	}
	if rec := postJSON(t, h, "/api/chat/contacts", nil); !strings.Contains(rec.Body.String(), fp) {
		t.Fatal("恢复后联系人应回来")
	}

	// 恢复侧的闸：白名单外的条目整包拒绝。
	bad := filepath.Join(t.TempDir(), "bad.zip")
	bw, _ := os.Create(bad)
	zw := zip.NewWriter(bw)
	entry, _ := zw.Create("settings.json")
	_, _ = entry.Write([]byte("{}"))
	_ = zw.Close()
	_ = bw.Close()
	var buf2 bytes.Buffer
	mw2 := multipart.NewWriter(&buf2)
	fw2, _ := mw2.CreateFormFile("file", "bad.zip")
	bf, _ := os.Open(bad)
	_, _ = io.Copy(fw2, bf)
	_ = bf.Close()
	_ = mw2.Close()
	req2 := httptest.NewRequest(http.MethodPost, "/api/chat/restore", &buf2)
	req2.Header.Set("Content-Type", mw2.FormDataContentType())
	req2.Header.Set(uiHeader, "1")
	recBad := httptest.NewRecorder()
	h.ServeHTTP(recBad, req2)
	if recBad.Code != 400 || !strings.Contains(recBad.Body.String(), `"code":"chat-invalid"`) {
		t.Fatalf("白名单外条目应整包拒绝：%d %s", recBad.Code, recBad.Body.String())
	}
	s.Stop()
}

/* ── 转发 / 转寄（离线可测的守卫）── */

func TestForwardGuards(t *testing.T) {
	s, h := newTestService(t)
	_ = s
	// 缺地址：no-target。
	if rec := postJSON(t, h, "/api/forward", map[string]any{"paths": []string{"x"}}); rec.Code != 400 ||
		!strings.Contains(rec.Body.String(), `"code":"no-target"`) {
		t.Fatalf("缺地址应 no-target：%d %s", rec.Code, rec.Body.String())
	}
	// 缺文件：no-files。
	if rec := postJSON(t, h, "/api/forward", map[string]any{"addr": "127.0.0.1:9"}); rec.Code != 400 ||
		!strings.Contains(rec.Body.String(), `"code":"no-files"`) {
		t.Fatalf("缺文件应 no-files：%d %s", rec.Code, rec.Body.String())
	}
	// 路径不存在：no-files + 明确文案。
	if rec := postJSON(t, h, "/api/forward", map[string]any{
		"addr": "127.0.0.1:9", "paths": []string{filepath.Join(t.TempDir(), "nope.bin")},
	}); rec.Code != 400 {
		t.Fatalf("不存在的文件应 400：%d %s", rec.Code, rec.Body.String())
	}
	// 存在的文件 + 目标不可达：任务启动后异步失败（HTTP 200 拿到 taskId）。
	src := filepath.Join(t.TempDir(), "ok.txt")
	_ = os.WriteFile(src, []byte("hi"), 0o600)
	rec := postJSON(t, h, "/api/forward", map[string]any{"addr": "127.0.0.1:9", "paths": []string{src}})
	if rec.Code != 200 {
		t.Fatalf("合法转发应接受并后台跑：%d %s", rec.Code, rec.Body.String())
	}
	// 聊天转发：消息不存在 → not-found。
	if rec := postJSON(t, h, "/api/chat/forward", map[string]any{
		"conv": "abcd", "msgId": "nope", "fp": s.fp,
	}); rec.Code != http.StatusNotFound {
		t.Fatalf("消息不存在应 404：%d %s", rec.Code, rec.Body.String())
	}
	// room 与 fp 同时缺省 / 同时给出 → chat-invalid。
	if rec := postJSON(t, h, "/api/chat/forward", map[string]any{"conv": "abcd", "msgId": "x"}); rec.Code != 400 {
		t.Fatalf("缺目标应 400：%d", rec.Code)
	}
	s.Stop()
}

/* ── 历史：导出 CSV / 清空 ── */

func TestHistoryExportAndClear(t *testing.T) {
	s, h := newTestService(t)
	_ = s
	s.appendHistory(HistoryItem{
		Time: time.Now().Unix(), Kind: "transfer", Direction: "recv",
		Peer: "张三", FileName: "报表,最终版.csv", FileCount: 1, TotalBytes: 123, OK: true,
	})
	s.appendHistory(HistoryItem{
		Time: time.Now().Unix(), Kind: "transfer", Direction: "send",
		Peer: "李四", FileName: "b.zip", FileCount: 2, TotalBytes: 456, OK: false, Error: "连接失败",
	})

	csv := get(t, h, "/api/history/export.csv")
	body := csv.Body.String()
	if !strings.HasPrefix(body, "\uFEFF") || !strings.Contains(body, historyCSVHeader) {
		t.Fatal("CSV 应带 BOM 与表头")
	}
	// 含逗号的文件名要被引号包住（csvEscape）。
	if !strings.Contains(body, `"报表,最终版.csv"`) {
		t.Fatalf("含逗号的字段应加引号：%s", body)
	}
	// 过滤：只看失败。
	csvFail := get(t, h, "/api/history/export.csv?failOnly=1")
	if strings.Contains(csvFail.Body.String(), "张三") || !strings.Contains(csvFail.Body.String(), "李四") {
		t.Fatalf("failOnly 过滤不对：%s", csvFail.Body.String())
	}

	// 清空：内存 + 导出都空。
	if rec := postJSON(t, h, "/api/history/clear", nil); rec.Code != 200 {
		t.Fatalf("清空失败：%s", rec.Body.String())
	}
	if csv2 := get(t, h, "/api/history/export.csv"); strings.Contains(csv2.Body.String(), "李四") {
		t.Fatal("清空后导出应不含旧记录")
	}
	s.Stop()
}

/* ── 跨网续传守卫（端到端见 manual-acceptance §8.7）── */

func TestRelayResumeGuards(t *testing.T) {
	s, h := newTestService(t)
	_ = s
	// 任务不存在：404 + not-found（带重启清表提示语义）。
	if rec := postJSON(t, h, "/api/relay/resume", map[string]any{"id": "r999"}); rec.Code != http.StatusNotFound ||
		!strings.Contains(rec.Body.String(), `"code":"not-found"`) {
		t.Fatalf("未知任务应 404 + not-found：%d %s", rec.Code, rec.Body.String())
	}
	// 构造一个「不能续传」的任务：失败但 resumable=false（staging 为空）。
	task := &relayTaskState{ID: "r1", State: "failed", Err: "x"}
	s.relayPutTask(task)
	if rec := postJSON(t, h, "/api/relay/resume", map[string]any{"id": "r1"}); rec.Code != http.StatusConflict {
		t.Fatalf("不可续传任务应 409：%d %s", rec.Code, rec.Body.String())
	}
	// 未登录 + 可续传任务：no-login 明确报错（不发网络请求）。
	task2 := &relayTaskState{ID: "r2", State: "failed", Resumable: true,
		staging: &relayStaging{dir: t.TempDir(), entries: []relayEntry{{Name: "a", Path: "nope", Size: 1}}}}
	s.relayPutTask(task2)
	if rec := postJSON(t, h, "/api/relay/resume", map[string]any{"id": "r2"}); rec.Code != 400 ||
		!strings.Contains(rec.Body.String(), `"code":"no-login"`) {
		t.Fatalf("未登录续传应 no-login：%d %s", rec.Code, rec.Body.String())
	}
	s.Stop()
}

/* ── errCode 响应形状 ── */

func TestErrorCodeShape(t *testing.T) {
	s, h := newTestService(t)
	_ = s
	// 带 code 的错误：{ok:false,error,code} 三件套。
	if rec := postJSON(t, h, "/api/chat/search", map[string]any{"query": ""}); rec.Code != 400 ||
		!strings.Contains(rec.Body.String(), `"code":"chat-invalid"`) {
		t.Fatalf("failCode 形状不对：%d %s", rec.Code, rec.Body.String())
	}
	// 普通 fail（无码）仍然可用——页面回退展示原文。
	if rec := postJSON(t, h, "/api/chat/contact", map[string]any{"action": "add"}); rec.Code == 400 &&
		strings.Contains(rec.Body.String(), `"code"`) {
		t.Fatalf("普通 fail 不应带 code 字段：%s", rec.Body.String())
	}
	s.Stop()
}
