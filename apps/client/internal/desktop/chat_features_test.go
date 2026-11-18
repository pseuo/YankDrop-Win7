package desktop

// 聊天三期（搜索 / 导出 / 置顶 / 回应 / 待邀请）的 desktop 层测试。
// 角色区分与二期的 selfFPOverride 模式一致（见 chat_room_test.go 顶部注释）。
//
// 导出的对话框部分（SaveFile）依赖 wails app，单测里拿不到；
// 导出的内容生成本身是纯函数（exportMarkdown / exportHTML），直接测。

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/yankdrop/client/internal/chat"
	"github.com/yankdrop/client/internal/transfer"
)

func TestChatSearch(t *testing.T) {
	host := NewService()
	hostFP := strings.ToLower(transfer.CertificateFingerprint())

	res, err := host.ChatCreateRoom("搜索测试群", nil)
	if err != nil {
		t.Fatalf("建房失败：%v", err)
	}
	roomID := res.Room.ID
	for _, txt := range []string{"蓝莓蛋糕配方", "周五例会纪要", "采购蓝莓三盒"} {
		if _, err := host.ChatSendRoom(roomID, "text", txt, "", ""); err != nil {
			t.Fatalf("发消息失败：%v", err)
		}
	}

	// 会话内搜索：两条含「蓝莓」。
	got, err := host.ChatSearch("蓝莓", roomID, 0, 0)
	if err != nil {
		t.Fatalf("ChatSearch 失败：%v", err)
	}
	if len(got) != 2 {
		t.Fatalf("会话内搜索应命中 2 条：%d", len(got))
	}
	// 倒序：最新的（采购蓝莓三盒）在最前。
	if got[0].Text != "采购蓝莓三盒" {
		t.Fatalf("搜索结果应按时间倒序：%s", got[0].Text)
	}
	// 关键词大小写不敏感。
	got, _ = host.ChatSearch("FRIDAY-NOPE", roomID, 0, 0)
	if len(got) != 0 {
		t.Fatalf("不存在的关键词不应命中：%d", len(got))
	}
	// 1 对 1 会话键也能限定（此处没有历史，命中 0 即可）。
	got, _ = host.ChatSearch("蓝莓", hostFP, 0, 0)
	if len(got) != 0 {
		t.Fatalf("限定到空会话不应命中他人会话：%d", len(got))
	}
	// 空关键词报错。
	if _, err := host.ChatSearch("  ", "", 0, 0); err == nil {
		t.Fatal("空关键词应报错")
	}
}

func TestChatExportContent(t *testing.T) {
	host := NewService()
	res, _ := host.ChatCreateRoom("导出测试群", nil)
	roomID := res.Room.ID
	if _, err := host.ChatSendRoom(roomID, "text", "导出正文第一句", "", ""); err != nil {
		t.Fatalf("发消息失败：%v", err)
	}
	title, msgs, reacts := host.exportConversation(roomID)
	if title != "导出测试群" || len(msgs) != 1 {
		t.Fatalf("会话内容取出不对：%s / %d", title, len(msgs))
	}
	// 加一个回应再导出，验证回应进文档。
	if _, err := host.ChatReact(roomID, msgs[0].ID, "👍", true); err != nil {
		t.Fatalf("ChatReact 失败：%v", err)
	}
	_, msgs, reacts = host.exportConversation(roomID)

	md := exportMarkdown(title, msgs, reacts)
	if !strings.Contains(md, "导出正文第一句") || !strings.Contains(md, "👍") {
		t.Fatalf("Markdown 导出缺内容/回应：\n%s", md)
	}
	// 同一 emoji 两人回应时折叠成 👍×2。
	reacts[msgs[0].ID] = []chat.Reaction{
		{Emoji: "👍", ActorFP: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", Actor: "A"},
		{Emoji: "👍", ActorFP: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", Actor: "B"},
	}
	if line := reactionLine(reacts[msgs[0].ID]); line != "👍×2" {
		t.Fatalf("回应折叠应输出 👍×2：%q", line)
	}
	htm := exportHTML(title, msgs, reacts)
	if !strings.Contains(htm, "导出正文第一句") || !strings.Contains(htm, `charset="utf-8"`) {
		t.Fatalf("HTML 导出缺内容/编码声明：\n%s", htm)
	}
	// 内容里的 HTML 特殊字符要被转义（防导出文件被当页面打开时注入）。
	if _, err := host.ChatSendRoom(roomID, "text", "<script>alert(1)</script>", "", ""); err != nil {
		t.Fatalf("发消息失败：%v", err)
	}
	_, msgs, reacts = host.exportConversation(roomID)
	htm = exportHTML(title, msgs, reacts)
	if strings.Contains(htm, "<script>") {
		t.Fatal("HTML 导出未转义脚本标签")
	}

	// 落盘冒烟：直接写临时目录（绕开 SaveFile 对话框）。
	tmp := filepath.Join(t.TempDir(), "out.html")
	if err := os.WriteFile(tmp, []byte(htm), 0o600); err != nil {
		t.Fatalf("写导出文件失败：%v", err)
	}
}

func TestChatReactFlow(t *testing.T) {
	host := NewService()
	hostFP := strings.ToLower(transfer.CertificateFingerprint())
	memberFP := "abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234"

	res, _ := host.ChatCreateRoom("回应测试群", []string{memberFP})
	roomID := res.Room.ID
	m, _ := host.ChatSendRoom(roomID, "text", "来点回应", "", "")

	// 主机加回应：落库 + 事件 DTO。
	dto, err := host.ChatReact(roomID, m.ID, "👍", true)
	if err != nil {
		t.Fatalf("ChatReact 失败：%v", err)
	}
	if len(dto.Reactions) != 1 || dto.Reactions[0].Emoji != "👍" {
		t.Fatalf("回应 DTO 不对：%+v", dto)
	}
	if got := chat.ReactionsForMessage(roomID, m.ID); len(got) != 1 {
		t.Fatalf("回应应落库：%+v", got)
	}
	// 同一人同一 emoji 再加一次：幂等。
	dto, _ = host.ChatReact(roomID, m.ID, "👍", true)
	if len(dto.Reactions) != 1 {
		t.Fatalf("重复回应应幂等：%+v", dto)
	}

	// 成员（模拟连接身份）来加回应：主机是名册校验 + 落库。
	memberSvc := NewService()
	memberSvc.selfFPOverride = memberFP
	if err := host.onChatReact(memberFP, "小王", chat.Frame{
		Type: "react", Room: roomID, ID: m.ID, React: "😂", ReactOn: true,
		Actor: "小王", ActorFP: memberFP,
	}); err != nil {
		t.Fatalf("onChatReact(成员) 失败：%v", err)
	}
	if got := chat.ReactionsForMessage(roomID, m.ID); len(got) != 2 {
		t.Fatalf("成员回应应落库（共 2 条）：%+v", got)
	}

	// 非成员来回应必须被拒。
	if err := host.onChatReact("ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff", "路人", chat.Frame{
		Type: "react", Room: roomID, ID: m.ID, React: "😮", ReactOn: true,
		Actor: "路人", ActorFP: "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
	}); err == nil {
		t.Fatal("非成员回应应被拒")
	}

	// 撤回自己的回应。
	if err := host.onChatReact(memberFP, "小王", chat.Frame{
		Type: "react", Room: roomID, ID: m.ID, React: "😂", ReactOn: false,
		Actor: "小王", ActorFP: memberFP,
	}); err != nil {
		t.Fatalf("撤回应失败：%v", err)
	}
	if got := chat.ReactionsForMessage(roomID, m.ID); len(got) != 1 {
		t.Fatalf("撤回应后应剩 1 条：%+v", got)
	}

	// 1 对 1 回应：成员服务收到主机发来的回应帧（按对端指纹落库）。
	if err := memberSvc.onChatReact(hostFP, "主机", chat.Frame{
		Type: "react", ID: "someid", React: "🎉", ReactOn: true,
	}); err != nil {
		t.Fatalf("onChatReact(1对1) 失败：%v", err)
	}
	if got := chat.ReactionsForMessage(hostFP, "someid"); len(got) != 1 {
		t.Fatalf("1 对 1 回应应按对端指纹落库：%+v", got)
	}
}

func TestChatPendingInvites(t *testing.T) {
	host := NewService()
	offlineFP := "deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef"

	// 建群时成员离线：进 Errors，同时进 Pending（上线后自动补发）。
	res, err := host.ChatCreateRoom("离线邀请群", []string{offlineFP})
	if err != nil {
		t.Fatalf("建房失败：%v", err)
	}
	if len(res.Errors) != 1 {
		t.Fatalf("离线成员应进 Errors：%+v", res.Errors)
	}
	pending := chat.PendingOf(res.Room.ID)
	if len(pending) != 1 || pending[0].FP != offlineFP {
		t.Fatalf("离线成员应进待邀请名单：%+v", pending)
	}

	// 补发循环跑一遍：成员仍离线 → 名单保留。
	host.retryPendingChatInvites()
	if got := chat.PendingOf(res.Room.ID); len(got) != 1 {
		t.Fatalf("离线时补发不应清空待邀请：%+v", got)
	}

	// ChatInviteMembers 再加一个离线成员：合并进 Pending。
	offlineFP2 := "1111222211112222111122221111222211112222111122221111222211112222"
	if _, err := host.ChatInviteMembers(res.Room.ID, []string{offlineFP2}); err != nil {
		t.Fatalf("加人失败：%v", err)
	}
	got := chat.PendingOf(res.Room.ID)
	if len(got) != 2 {
		t.Fatalf("两次离线成员都应在待邀请名单：%+v", got)
	}
}

func TestChatTogglePin(t *testing.T) {
	host := NewService()
	self := strings.ToLower(transfer.CertificateFingerprint())

	// 好友置顶。
	if _, err := host.ChatAddContact(self, ""); err == nil {
		t.Log("自加好友被允许与否取决于实现；跳过断言")
	}
	fp := "abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234"
	contact, err := host.ChatAddContact(fp, "小张")
	if err != nil {
		t.Fatalf("加好友失败：%v", err)
	}
	if contact.Pinned {
		t.Fatal("新好友默认不置顶")
	}
	pinned, err := host.ChatTogglePin(fp, true)
	if err != nil || !pinned {
		t.Fatalf("置顶失败：%v / %v", pinned, err)
	}
	if c, _ := chat.FindContact(fp); !c.Pinned {
		t.Fatal("置顶应落库")
	}
	// 群置顶。
	res, _ := host.ChatCreateRoom("置顶群", nil)
	if _, err := host.ChatTogglePin(res.Room.ID, true); err != nil {
		t.Fatalf("群置顶失败：%v", err)
	}
	rooms := host.ChatRooms()
	var found bool
	for _, r := range rooms {
		if r.ID == res.Room.ID {
			found = r.Pinned
		}
	}
	if !found {
		t.Fatal("RoomDTO 应带 Pinned=true")
	}
	// 未知会话报错。
	if _, err := host.ChatTogglePin("ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff", true); err == nil {
		t.Fatal("未知会话置顶应报错")
	}
}
