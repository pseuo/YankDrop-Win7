package desktop

// 撤回 / 编辑 / 已读回执 / 群管理（五、六期）desktop 层集成测试。
//
// 同进程的 Service 共享同一张证书与同一个配置目录（rooms.json /
// history-*.jsonl 都是全局文件），「两端」没法真正隔离——所以：
//   - 会话分支用「种子消息 + 直调 onChatFrame」覆盖 handler 逻辑；
//     绑定（ChatRecall / ChatEdit）对独立种子单独验证本地行为，
//     「帧能过服务端白名单」由 internal/chat 回环测试（frames_test.go）覆盖。
//   - 群管理：handler 分支用 chat.UpsertRoom 手工造房（指定 HostFP），
//     绑定用独立房间验证主机侧行为；两侧不共享同一个房间的断言。

import (
	"strings"
	"testing"
	"time"

	"github.com/yankdrop/client/internal/chat"
)

// seedMsg 造一条落库消息（唯一 ID，避免跨测试撞键）。
func seedMsg(t *testing.T, m chat.Message) chat.Message {
	t.Helper()
	if m.ID == "" {
		m.ID = chat.NewMessageID()
	}
	if m.TS == 0 {
		m.TS = time.Now().UnixMilli()
	}
	if m.State == "" {
		m.State = "ok"
	}
	if err := chat.AppendMessage(m); err != nil {
		t.Fatalf("种子消息落库失败：%v", err)
	}
	return m
}

func threadByID(convKey, msgID string) (chat.Message, bool) {
	for _, m := range chat.ThreadConv(convKey, 0) {
		if m.ID == msgID {
			return m, true
		}
	}
	return chat.Message{}, false
}

func TestChatRecallEditReadDispatch(t *testing.T) {
	svc := NewService()
	senderFP := "aaa1aaa1aaa1aaa1aaa1aaa1aaa1aaa1aaa1aaa1aaa1aaa1aaa1aaa1aaa1aaa1"
	otherFP := "bbb2bbb2bbb2bbb2bbb2bbb2bbb2bbb2bbb2bbb2bbb2bbb2bbb2bbb2bbb2bbb2"
	convKey := fpKey(senderFP)

	inMsg := seedMsg(t, chat.Message{Dir: "in", Kind: chat.KindText, Text: "撤回我",
		PeerFP: senderFP, PeerName: "对方"})
	outMsg := seedMsg(t, chat.Message{Dir: "out", Kind: chat.KindText, Text: "我的话",
		PeerFP: senderFP})
	// 编辑链路用独立消息：inMsg 在撤回链路里会变 recalled，不能复用。
	inMsg2 := seedMsg(t, chat.Message{Dir: "in", Kind: chat.KindText, Text: "原文",
		PeerFP: senderFP, PeerName: "对方"})

	/* ── 撤回：对端撤「它发来的」消息（走 onChatFrame 分发） ── */
	if _, err := svc.onChatFrame(senderFP, "对方", chat.Frame{Type: "recall", ID: inMsg.ID}, nil, nil); err != nil {
		t.Fatalf("对端撤回自己的消息应被接受：%v", err)
	}
	m, ok := threadByID(convKey, inMsg.ID)
	if !ok || m.State != "recalled" || m.Text != "" {
		t.Fatalf("消息应被撤回：%+v ok=%v", m, ok)
	}
	// 对端撤「我发的」消息 → 拒。
	if _, err := svc.onChatFrame(senderFP, "对方", chat.Frame{Type: "recall", ID: outMsg.ID}, nil, nil); err == nil {
		t.Fatal("对端撤回我发的消息应被拒绝")
	}
	// 第三方冒充 → 拒。
	if _, err := svc.onChatFrame(otherFP, "路人", chat.Frame{Type: "recall", ID: inMsg.ID}, nil, nil); err == nil {
		t.Fatal("第三方冒充撤回应被拒绝")
	}

	/* ── 编辑：对端改它自己的文本消息 ── */
	if _, err := svc.onChatFrame(senderFP, "对方", chat.Frame{Type: "edit", ID: inMsg2.ID, Text: "改后的正文"}, nil, nil); err != nil {
		t.Fatalf("对端编辑自己的消息应被接受：%v", err)
	}
	if m, _ := threadByID(convKey, inMsg2.ID); m.Text != "改后的正文" {
		t.Fatalf("编辑应生效：%+v", m)
	}
	// 编辑「我发的」→ 拒。
	if _, err := svc.onChatFrame(senderFP, "对方", chat.Frame{Type: "edit", ID: outMsg.ID, Text: "越权"}, nil, nil); err == nil {
		t.Fatal("对端编辑我发的消息应被拒绝")
	}
	// 撤回后的 → 拒。
	if _, err := svc.onChatFrame(senderFP, "对方", chat.Frame{Type: "edit", ID: inMsg.ID, Text: "再改"}, nil, nil); err == nil {
		t.Fatal("撤回后的消息不应能编辑")
	}

	/* ── ChatRecall / ChatEdit 绑定：本机撤回 / 编辑自己发的 ── */
	if err := svc.ChatRecall(senderFP, outMsg.ID); err != nil {
		t.Fatalf("本机撤回失败：%v", err)
	}
	if m, _ := threadByID(convKey, outMsg.ID); m.State != "recalled" {
		t.Fatalf("本机撤回应生效：%+v", m)
	}
	if err := svc.ChatRecall(senderFP, outMsg.ID); err == nil {
		t.Fatal("重复撤回应报错")
	}
	if err := svc.ChatRecall(senderFP, inMsg.ID); err == nil {
		t.Fatal("撤回别人发来的消息应报错")
	}
	if err := svc.ChatEdit(senderFP, inMsg.ID, "越权"); err == nil {
		t.Fatal("编辑别人发来的消息应报错")
	}
	outMsg2 := seedMsg(t, chat.Message{Dir: "out", Kind: chat.KindText, Text: "初稿",
		PeerFP: senderFP})
	if err := svc.ChatEdit(senderFP, outMsg2.ID, "终稿"); err != nil {
		t.Fatalf("本机编辑失败：%v", err)
	}
	if m, _ := threadByID(convKey, outMsg2.ID); m.Text != "终稿" {
		t.Fatalf("本机编辑应生效：%+v", m)
	}

	/* ── 已读回执：只认「我发出的」消息 ── */
	if _, err := svc.onChatFrame(senderFP, "对方", chat.Frame{Type: "read", IDs: []string{outMsg.ID}}, nil, nil); err != nil {
		t.Fatalf("回执应被接受：%v", err)
	}
	if chat.ReadMarksOf(convKey)[outMsg.ID] == 0 {
		t.Fatal("out 消息应被标记已读")
	}
	if _, err := svc.onChatFrame(senderFP, "对方", chat.Frame{Type: "read", IDs: []string{"no-such-id"}}, nil, nil); err != nil {
		t.Fatalf("空集回执不应报错：%v", err)
	}
	if chat.ReadMarksOf(convKey)["no-such-id"] != 0 {
		t.Fatal("伪造 ID 不应落盘")
	}
	// ChatMarkRead：只回执真实存在的来信；重复调用保留最早时刻。
	if err := svc.ChatMarkRead(senderFP, []string{inMsg.ID, "ghost-id"}); err != nil {
		t.Fatalf("标记已读失败：%v", err)
	}
	firstTS := chat.ReadMarksOf(convKey)[inMsg.ID]
	if firstTS == 0 {
		t.Fatal("in 消息应被标记已读")
	}
	time.Sleep(5 * time.Millisecond)
	if err := svc.ChatMarkRead(senderFP, []string{inMsg.ID}); err != nil {
		t.Fatalf("重复标记不应报错：%v", err)
	}
	if chat.ReadMarksOf(convKey)[inMsg.ID] != firstTS {
		t.Fatal("重复标记应保留最早时刻")
	}
}

func TestGroupAdminHandlers(t *testing.T) {
	host := NewService()
	member := NewService()
	hostFP := host.selfFingerprint() // 同进程共享证书：member 的真实指纹与此相同
	memberFP := "beefbeefbeefbeefbeefbeefbeefbeefbeefbeefbeefbeefbeefbeefbeef01"

	/* ── 建群（绑定）+ 公告随 invite 下发（handler） ── */
	res, err := host.ChatCreateRoom("管理群", []string{memberFP})
	if err != nil {
		t.Fatalf("建房失败：%v", err)
	}
	roomID := res.Room.ID
	waitRoom(t, roomID)

	inv := chat.Frame{
		Type: "invite", Room: roomID, RName: "管理群",
		Members: []chat.RoomMember{{FP: hostFP, Name: "主机"}, {FP: memberFP, Name: "小明"}},
		Notice:  "群规：好好说话",
		ID:      chat.NewMessageID(),
	}
	if err := member.onGroupInvite(hostFP, inv); err != nil {
		t.Fatalf("成员入群失败：%v", err)
	}
	if mr, ok := chat.FindRoom(roomID); !ok || mr.Notice != "群规：好好说话" {
		t.Fatalf("公告应随 invite 同步：%+v ok=%v", mr, ok)
	}
	// 非主机同步名册 → 拒。
	if err := member.onGroupInvite(memberFP, inv); err == nil {
		t.Fatal("非主机同步名册应被拒绝")
	}

	/* ── 转让群主：主机侧绑定（独立房间）+ 成员侧 handler（手工造房） ── */
	res2, err := host.ChatCreateRoom("转让群A", []string{memberFP})
	if err != nil {
		t.Fatalf("建房失败：%v", err)
	}
	waitRoom(t, res2.Room.ID)
	if _, err := host.ChatTransferOwner(res2.Room.ID, memberFP); err != nil {
		t.Fatalf("转让失败：%v", err)
	}
	if hr2, _ := chat.FindRoom(res2.Room.ID); fpKey(hr2.HostFP) != fpKey(memberFP) {
		t.Fatalf("主机侧群主应已变更：%+v", hr2)
	}
	if _, err := host.ChatTransferOwner(res2.Room.ID, memberFP); err == nil {
		t.Fatal("转让后原主机不再是群主，二次转让应失败")
	}

	roomB := chat.NewMessageID()
	chat.UpsertRoom(chat.Room{
		ID: roomB, Name: "转让群B", HostFP: hostFP, Seq: 3,
		Members: []chat.RoomMember{{FP: hostFP, Name: "主机"}, {FP: memberFP, Name: "小明"}},
	}, false, false)
	if err := member.onGroupOwner(hostFP, chat.Frame{Room: roomB, Target: memberFP, Seq: 9}); err != nil {
		t.Fatalf("成员处理 gowner 失败：%v", err)
	}
	if mrB, _ := chat.FindRoom(roomB); fpKey(mrB.HostFP) != fpKey(memberFP) || mrB.Seq < 9 {
		t.Fatalf("成员侧群主/序号应已对齐：%+v", mrB)
	}
	// 冒充者（非现任群主）发来的 gowner 应被拒：roomB 现任群主已是 memberFP，
	// 旧群主（hostFP）再发就是冒充。
	if err := member.onGroupOwner(hostFP, chat.Frame{Room: roomB, Target: memberFP, Seq: 99}); err == nil {
		t.Fatal("非现任群主的 gowner 应被拒绝")
	}

	/* ── @提及解析 + 提示 ── */
	r2, _ := chat.FindRoom(roomB)
	mentions := host.resolveMentions(r2, "@小明 你好")
	if len(mentions) != 1 || fpKey(mentions[0]) != fpKey(memberFP) {
		t.Fatalf("@小明 应解析到成员指纹：%v", mentions)
	}
	if got := host.resolveMentions(r2, "小明（没有@记号）"); len(got) != 0 {
		t.Fatalf("没有 @ 记号不应解析出提及：%v", got)
	}
	// 被提及时弹提示（无 app 环境 emit 只记日志，不 panic 即通过）。
	member.maybeNotifyMention(chat.Message{Room: roomB, Actor: "主机", ActorFP: hostFP, Mentions: []string{memberFP}})

	/* ── 群公告：仅群主可设 ── */
	res3, err := host.ChatCreateRoom("公告群", []string{memberFP})
	if err != nil {
		t.Fatalf("建房失败：%v", err)
	}
	waitRoom(t, res3.Room.ID)
	if _, err := host.ChatSetRoomNotice(res3.Room.ID, "新公告"); err != nil {
		t.Fatalf("群主设公告失败：%v", err)
	}
	if r3, _ := chat.FindRoom(res3.Room.ID); r3.Notice != "新公告" {
		t.Fatalf("公告应更新：%+v", r3)
	}
	if _, err := host.ChatSetRoomNotice(res3.Room.ID, "这条太长了——"+strings.Repeat("长", 600)); err == nil {
		t.Fatal("超长公告应被拒绝")
	}

	/* ── 踢人：主机侧绑定（名册移除）+ 成员侧 handler（删房） ── */
	if _, err := host.ChatKickMember(res3.Room.ID, memberFP); err != nil {
		t.Fatalf("踢人失败：%v", err)
	}
	if hr3, _ := chat.FindRoom(res3.Room.ID); hr3.HasMember(memberFP) {
		t.Fatal("被踢成员应从名册移除")
	}
	roomC := chat.NewMessageID()
	chat.UpsertRoom(chat.Room{
		ID: roomC, Name: "被踢视角", HostFP: hostFP,
		Members: []chat.RoomMember{{FP: hostFP, Name: "主机"}, {FP: memberFP, Name: "小明"}},
	}, false, false)
	// 成员服务的真实指纹就是 hostFP（同证书）；gkick 是主机定向发给
	// 被踢者本人的，target 必须等于接收方 self，所以这里 Target 取
	// member.selfFingerprint()（真实部署里即被踢者的指纹）。
	if err := member.onGroupKick(hostFP, chat.Frame{Room: roomC, Target: member.selfFingerprint()}); err != nil {
		t.Fatalf("成员处理 gkick 失败：%v", err)
	}
	if _, ok := chat.FindRoom(roomC); ok {
		t.Fatal("被踢成员侧房间记录应删除")
	}
	// 冒充主机发 gkick：房间已删时幂等；对还存在的房间应拒绝。
	if _, ok := chat.FindRoom(roomC); !ok {
		roomD := chat.NewMessageID()
		chat.UpsertRoom(chat.Room{
			ID: roomD, Name: "冒充测试", HostFP: memberFP,
			Members: []chat.RoomMember{{FP: memberFP, Name: "小明"}, {FP: hostFP, Name: "主机"}},
		}, false, false)
		if err := member.onGroupKick(hostFP, chat.Frame{Room: roomD, Target: hostFP}); err == nil {
			t.Fatal("非群主的 gkick 应被拒绝")
		}
	}
}
