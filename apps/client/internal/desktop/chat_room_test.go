package desktop

// 群聊（二期）desktop 层集成测试。
//
// 同进程的所有 Service 共享同一张证书（同一个真实指纹），
// 「主机 / 成员」两种角色没法靠真连接区分（协议层的多身份往返
// 由 internal/chat 的回环测试覆盖）。这里用 selfFPOverride
// 改变某个 Service 的「自我认知」，覆盖 desktop 层的全部分支：
//
//	host Service（self = 真实指纹）：建房 / 主机发消息（编序+落库）/ gpull / gleave / gbye
//	member Service（self = 覆盖指纹）：invite 入群 / 收扇出（Seq 推进）/ 退群

import (
	"os"
	"strings"
	"testing"
	"time"

	"github.com/yankdrop/client/internal/chat"
	"github.com/yankdrop/client/internal/transfer"
)

// mockReply 收集 onGroupPull 重放出的帧，验证补拉内容用。
type mockReply struct {
	frames   []chat.Frame
	payloads [][]byte
}

func (m *mockReply) SendFrame(f chat.Frame, payload []byte) error {
	m.frames = append(m.frames, f)
	m.payloads = append(m.payloads, payload)
	return nil
}

// SendFile 满足四期扩展的 Reply 接口：补拉重放不会走到它（大文件卡片
// 只重放元数据），实现为记录一帧空 payload 即可。
func (m *mockReply) SendFile(f chat.Frame, path string, progress func(sent, total int64)) error {
	info, err := os.Stat(path)
	if err != nil {
		return err
	}
	f.Size = info.Size()
	return m.SendFrame(f, nil)
}

func waitRoom(t *testing.T, roomID string) chat.Room {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if r, ok := chat.FindRoom(roomID); ok {
			return r
		}
		time.Sleep(30 * time.Millisecond)
	}
	t.Fatal("房间记录迟迟未出现")
	return chat.Room{}
}

func TestRoomHostFlow(t *testing.T) {
	host := NewService()
	hostFP := strings.ToLower(transfer.CertificateFingerprint())

	// 没有在线成员时建房：房间照建，所有成员进 Errors（对方不在线）。
	res, err := host.ChatCreateRoom("项目群", []string{"deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef"})
	if err != nil {
		t.Fatalf("建房失败：%v", err)
	}
	if res.Room.ID == "" || !res.Room.IsHost {
		t.Fatalf("房间 DTO 不对：%+v", res.Room)
	}
	r := waitRoom(t, res.Room.ID)
	if r.HostFP != hostFP || len(r.Members) != 2 {
		t.Fatalf("主机侧房间记录不对：%+v", r)
	}
	if len(res.Errors) != 1 {
		t.Fatalf("离线成员应进 Errors：%+v", res.Errors)
	}

	// 主机发文本：编序 Seq=1、落库、事件定稿。
	m, err := host.ChatSendRoom(r.ID, "text", "主机开场白", "", "")
	if err != nil {
		t.Fatalf("主机发群消息失败：%v", err)
	}
	if m.State != "ok" || m.Seq != 1 || m.Room != r.ID || m.Dir != "out" {
		t.Fatalf("主机消息应定稿 Seq=1：%+v", m)
	}

	// 主机再发一条：Seq 单调。
	m2, _ := host.ChatSendRoom(r.ID, "text", "第二句", "", "")
	if m2.Seq != 2 {
		t.Fatalf("第二条应编到 Seq=2：%+v", m2)
	}

	// 历史读回。
	th, err := host.ChatRoomHistory(r.ID, 10)
	if err != nil {
		t.Fatalf("ChatRoomHistory 失败：%v", err)
	}
	if len(th.Messages) != 2 {
		t.Fatalf("主机历史应有 2 条：%d", len(th.Messages))
	}
	if th.Room.IsHost == false || th.Room.Gap != 0 {
		t.Fatalf("主机视角不应有 gap：%+v", th.Room)
	}

	// 主机视角的 gpull：成员来补拉，应按 Seq 重放全部消息。
	hist := chat.ThreadRoom(r.ID, 0)
	if len(hist) != 2 {
		t.Fatalf("补拉数据源应有 2 条：%d", len(hist))
	}
	rep := &mockReply{}
	inviteeFP := "deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef"
	if err := host.onGroupPull(inviteeFP, chat.Frame{Type: "gpull", Room: r.ID, After: 0}, rep); err != nil {
		t.Fatalf("onGroupPull 失败：%v", err)
	}
	if len(rep.frames) != 2 || rep.frames[0].Seq != 1 || rep.frames[1].Seq != 2 {
		t.Fatalf("重放应含 2 帧且有序：%+v", rep.frames)
	}
	// After=1 只重放第二条。
	rep2 := &mockReply{}
	if err := host.onGroupPull(inviteeFP, chat.Frame{Type: "gpull", Room: r.ID, After: 1}, rep2); err != nil {
		t.Fatalf("onGroupPull(After=1) 失败：%v", err)
	}
	if len(rep2.frames) != 1 || rep2.frames[0].Seq != 2 {
		t.Fatalf("After=1 应只重放 Seq=2：%+v", rep2.frames)
	}

	// 非成员来补拉必须被拒。
	if err := host.onGroupPull("ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff", chat.Frame{Type: "gpull", Room: r.ID, After: 0}, rep); err == nil {
		t.Fatal("非成员补拉应被拒")
	}

	// 成员 gleave：名册减一。
	leave := chat.Frame{Type: "gleave", Room: r.ID}
	if err := host.onGroupLeave(inviteeFP, leave); err != nil {
		t.Fatalf("onGroupLeave 失败：%v", err)
	}
	r2, _ := chat.FindRoom(r.ID)
	if len(r2.Members) != 1 {
		t.Fatalf("退出后名册应只剩主机：%+v", r2.Members)
	}

	// 房间列表。
	if rooms := host.ChatRooms(); len(rooms) == 0 {
		t.Fatal("ChatRooms 不应为空")
	}

	// 清理：解散（主机视角，没有在线成员，通知静默失败）。
	if ok, err := host.ChatLeaveRoom(r.ID); !ok || err != nil {
		t.Fatalf("解散失败：%v %v", ok, err)
	}
	if _, ok := chat.FindRoom(r.ID); ok {
		t.Fatal("解散后房间记录应删除")
	}
}

func TestRoomMemberFlow(t *testing.T) {
	member := NewService()
	// 覆盖「自我认知」：让这个 Service 认为自己不是主机（真实指纹是主机）。
	member.selfFPOverride = "aaaabbbbccccdddd000000000000000000000000000000000000000000000000"
	hostFP := strings.ToLower(transfer.CertificateFingerprint())

	/* ── invite 入群（TOFU） ── */
	roomID := chat.NewMessageID()
	roster := []chat.RoomMember{
		{FP: hostFP, Name: "群主"},
		{FP: member.selfFPOverride, Name: "成员甲"},
	}
	inv := chat.Frame{Type: "invite", Room: roomID, RName: "二期测试群", Members: roster}
	if err := member.onGroupInvite(hostFP, inv); err != nil {
		t.Fatalf("入群失败：%v", err)
	}
	r := waitRoom(t, roomID)
	if r.HostFP != hostFP || r.Name != "二期测试群" || len(r.Members) != 2 {
		t.Fatalf("成员侧房间记录不对：%+v", r)
	}
	// TOFU：主机应出现在联系人里。
	if _, ok := chat.FindContact(hostFP); !ok {
		t.Fatal("入群应把主机记进联系人")
	}

	/* ── 非主机重发 invite 必须被拒 ── */
	if err := member.onGroupInvite("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", inv); err == nil {
		t.Fatal("非主机同步名册应被拒")
	}

	/* ── 收主机扇出的消息：Seq 推进、落库、gap 归零 ── */
	frame := chat.Frame{Type: "gmsg", Room: roomID, Seq: 5, ID: chat.NewMessageID(),
		Kind: chat.KindText, Text: "你错过的消息", Actor: "群主", ActorFP: hostFP}
	seq, err := member.onGroupMessage(hostFP, "群主", frame, nil)
	if err != nil {
		t.Fatalf("收扇出失败：%v", err)
	}
	if seq != 0 {
		t.Fatalf("成员收扇出不分配新序号：%d", seq)
	}
	th, err := member.ChatRoomHistory(roomID, 10)
	if err != nil {
		t.Fatalf("ChatRoomHistory 失败：%v", err)
	}
	if len(th.Messages) != 1 || th.Messages[0].Seq != 5 || th.Messages[0].Actor != "群主" {
		t.Fatalf("扇出消息落库不对：%+v", th.Messages)
	}
	if th.Room.LastSeq != 5 || th.Room.Gap != 0 {
		t.Fatalf("成员侧 Seq 应推进到 5 且无 gap：%+v", th.Room)
	}

	/* ── 谎称主机的扇出必须被拒 ── */
	fake := chat.Frame{Type: "gmsg", Room: roomID, Seq: 6, ID: chat.NewMessageID(), Kind: chat.KindText, Text: "冒充"}
	if _, err := member.onGroupMessage("cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc", "冒充者", fake, nil); err == nil {
		t.Fatal("非主机的扇出应被拒")
	}

	/* ── gap 检测：主机名册推进到 8（本机只到 5）→ Gap=3 ── */
	chat.SetRoomSeq(roomID, 8)
	th2, _ := member.ChatRoomHistory(roomID, 10)
	if th2.Room.Gap != 3 {
		t.Fatalf("Gap 应为 3：%+v", th2.Room)
	}

	/* ── 主机不在线时成员发消息：立即标 failed ── */
	m, err := member.ChatSendRoom(roomID, "text", "呼叫群主", "", "")
	if err != nil {
		t.Fatalf("ChatSendRoom 不应报 error：%v", err)
	}
	if m.State != "failed" || m.Err == "" {
		t.Fatalf("主机离线应标 failed：%+v", m)
	}

	/* ── 解散通知（gbye）：删本机房间记录 ── */
	if err := member.onGroupBye(hostFP, chat.Frame{Type: "gbye", Room: roomID}); err != nil {
		t.Fatalf("onGroupBye 失败：%v", err)
	}
	if _, ok := chat.FindRoom(roomID); ok {
		t.Fatal("gbye 后房间记录应删除")
	}
	// 房间不存在的 gbye 是幂等 no-op（重发的解散通知不该报错）。
	if err := member.onGroupBye(hostFP, chat.Frame{Type: "gbye", Room: roomID}); err != nil {
		t.Fatalf("重复 gbye 应幂等：%v", err)
	}
}

func TestRoomCreateValidation(t *testing.T) {
	svc := NewService()
	if _, err := svc.ChatCreateRoom("", nil); err != nil {
		t.Fatalf("空名应回退默认名而不是报错：%v", err)
	}
	if _, err := svc.ChatSendRoom("no-such-room", "text", "hi", "", ""); err == nil {
		t.Fatal("发送到不存在的房间应报错")
	}
	if _, err := svc.ChatRoomHistory("no-such-room", 10); err == nil {
		t.Fatal("读取不存在的房间应报错")
	}
	if _, err := svc.ChatPullRoom("no-such-room"); err == nil {
		t.Fatal("补拉不存在的房间应报错")
	}
	if _, err := svc.ChatLeaveRoom("no-such-room"); err == nil {
		t.Fatal("退出不存在的房间应报错")
	}
}

// 成员附件消息的扇出 → 本机落盘 → gpull 重放带附件字节，同进程串起来验证。
func TestRoomAttachmentRoundtrip(t *testing.T) {
	host := NewService()
	memberFP := "1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd"

	res, err := host.ChatCreateRoom("附件群", []string{memberFP})
	if err != nil {
		t.Fatalf("建房失败：%v", err)
	}
	roomID := res.Room.ID
	// 离线成员邀请失败不影响本地房间（Errors 有记录）。
	waitRoom(t, roomID)

	// 主机发一条图片消息（截图落盘 → CopyAttachmentForSend 进房间存档）。
	img := []byte("png-png-png-png")
	src := t.TempDir() + "/shot.png"
	if err := writeFileHelper(src, img); err != nil {
		t.Fatal(err)
	}
	m, err := host.ChatSendRoom(roomID, "image", "", src, "")
	if err != nil {
		t.Fatalf("发图片失败：%v", err)
	}
	if m.State != "ok" || m.Path == "" {
		t.Fatalf("图片消息应定稿且带房间存档路径：%+v", m)
	}

	// gpull 重放：应带附件字节。
	rep := &mockReply{}
	if err := host.onGroupPull(memberFP, chat.Frame{Type: "gpull", Room: roomID, After: 0}, rep); err != nil {
		t.Fatalf("onGroupPull 失败：%v", err)
	}
	if len(rep.frames) != 1 {
		t.Fatalf("应重放 1 帧：%+v", rep.frames)
	}
	if len(rep.payloads[0]) != len(img) || string(rep.payloads[0]) != string(img) {
		t.Fatalf("重放附件字节损坏：%d vs %d", len(rep.payloads[0]), len(img))
	}

}

func writeFileHelper(path string, data []byte) error {
	return os.WriteFile(path, data, 0o600)
}
