package chatroom

// chatroom 编排层的集成测试：用 fakeEnv 直接驱动 Hub，不经过 desktop。
//
// desktop 侧的房间测试（chat_room_test.go 等）经由 Service 委托覆盖了同
// 一批编排逻辑；这里的价值是**验证 Env 抽象本身**——webui 接入时也要用
// 一个自己的 Env 实现（它的 PeerChat / Emit 与 desktop 完全不同构），
// 本文件证明编排层不依赖 desktop 的任何具体类型。
//
// 与 desktop 测试同一口径：同进程共享同一张证书，主机 / 成员角色用
// fakeEnv 的 fp 字段区分；协议层的多身份往返由 internal/chat 的回环测试覆盖。

import (
	"context"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/yankdrop/client/internal/chat"
)

// fakeEnv 是最小可用的宿主：可变 fp（模拟成员视角）、可注册的在线设备表、
// 事件与 toast 收集。锁保护 slices——fanout 在 goroutine 里 Emit。
type fakeEnv struct {
	mu     sync.Mutex
	fp     string
	name   string
	peers  map[string]Peer // key = 小写指纹
	events []struct {
		name    string
		payload any
	}
	toasts []string
}

func newFakeEnv(fp, name string) *fakeEnv {
	return &fakeEnv{fp: strings.ToLower(fp), name: name, peers: make(map[string]Peer)}
}

func (e *fakeEnv) Ctx() context.Context { return context.Background() }
func (e *fakeEnv) SelfFP() string       { return e.fp }
func (e *fakeEnv) SelfName() string     { return e.name }
func (e *fakeEnv) PeerChat(fp string) (Peer, bool) {
	e.mu.Lock()
	defer e.mu.Unlock()
	p, ok := e.peers[strings.ToLower(fp)]
	return p, ok
}
func (e *fakeEnv) online(fp string, port int) {
	e.mu.Lock()
	e.peers[strings.ToLower(fp)] = Peer{Name: "设备" + shortKey(fp), Addr: "127.0.0.1:1", ChatPort: port}
	e.mu.Unlock()
}
func (e *fakeEnv) Emit(event string, payload any) {
	e.mu.Lock()
	e.events = append(e.events, struct {
		name    string
		payload any
	}{event, payload})
	e.mu.Unlock()
}
func (e *fakeEnv) Toast(zh, _ string) {
	e.mu.Lock()
	e.toasts = append(e.toasts, zh)
	e.mu.Unlock()
}

// eventNames 返回已收到的事件名序列（断言推送顺序用）。
func (e *fakeEnv) eventNames() []string {
	e.mu.Lock()
	defer e.mu.Unlock()
	out := make([]string, 0, len(e.events))
	for _, ev := range e.events {
		out = append(out, ev.name)
	}
	return out
}

func newTestHub(t *testing.T, fp, name string) (*Hub, *fakeEnv) {
	t.Helper()
	t.Setenv("YANKDROP_CONFIG_DIR", t.TempDir())
	env := newFakeEnv(fp, name)
	return NewHub(env), env
}

// mockReply 收集 HandlePull 重放出的帧，验证补拉内容用。
type mockReply struct {
	frames   []chat.Frame
	payloads [][]byte
}

func (m *mockReply) SendFrame(f chat.Frame, payload []byte) error {
	m.frames = append(m.frames, f)
	m.payloads = append(m.payloads, payload)
	return nil
}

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

func TestHubHostFlow(t *testing.T) {
	host, env := newTestHub(t, strings.ToLower(strings.Repeat("ab", 32)), "主机")
	inviteeFP := strings.Repeat("cd", 32)

	res, err := host.CreateRoom("项目群", []string{inviteeFP})
	if err != nil {
		t.Fatalf("建房失败：%v", err)
	}
	if res.Room.ID == "" || !res.Room.IsHost {
		t.Fatalf("房间 DTO 不对：%+v", res.Room)
	}
	r := waitRoom(t, res.Room.ID)
	if len(r.Members) != 2 {
		t.Fatalf("主机侧房间记录不对：%+v", r)
	}
	if len(res.Errors) != 1 {
		t.Fatalf("离线成员应进 Errors：%+v", res.Errors)
	}
	// 事件推送：rooms 列表要出现在事件里（webui 靠它整表刷新）。
	if !containsEvent(env.eventNames(), EventChatRooms) {
		t.Fatalf("建房应推 %s 事件：%v", EventChatRooms, env.eventNames())
	}

	m, err := host.SendRoom(r.ID, "text", "主机开场白", "", "")
	if err != nil {
		t.Fatalf("主机发群消息失败：%v", err)
	}
	if m.State != "ok" || m.Seq != 1 || m.Room != r.ID || m.Dir != "out" {
		t.Fatalf("主机消息应定稿 Seq=1：%+v", m)
	}
	m2, _ := host.SendRoom(r.ID, "text", "第二句", "", "")
	if m2.Seq != 2 {
		t.Fatalf("第二条应编到 Seq=2：%+v", m2)
	}

	th, err := host.RoomHistory(r.ID, 10)
	if err != nil {
		t.Fatalf("RoomHistory 失败：%v", err)
	}
	if len(th.Messages) != 2 || th.Room.Gap != 0 {
		t.Fatalf("主机历史不对：%+v", th.Room)
	}

	// 成员来补拉：按 Seq 重放全部消息；After=1 只重放第二条。
	rep := &mockReply{}
	if err := host.HandlePull(inviteeFP, chat.Frame{Type: "gpull", Room: r.ID, After: 0}, rep); err != nil {
		t.Fatalf("HandlePull 失败：%v", err)
	}
	if len(rep.frames) != 2 || rep.frames[0].Seq != 1 || rep.frames[1].Seq != 2 {
		t.Fatalf("重放应含 2 帧且有序：%+v", rep.frames)
	}
	rep2 := &mockReply{}
	if err := host.HandlePull(inviteeFP, chat.Frame{Type: "gpull", Room: r.ID, After: 1}, rep2); err != nil {
		t.Fatalf("HandlePull(After=1) 失败：%v", err)
	}
	if len(rep2.frames) != 1 || rep2.frames[0].Seq != 2 {
		t.Fatalf("After=1 应只重放 Seq=2：%+v", rep2.frames)
	}
	// 非成员来补拉必须被拒。
	if err := host.HandlePull("ffffffff"+strings.Repeat("ff", 24), chat.Frame{Type: "gpull", Room: r.ID, After: 0}, rep); err == nil {
		t.Fatal("非成员补拉应被拒")
	}

	// 成员 gleave：名册减一。
	if err := host.HandleLeave(inviteeFP, chat.Frame{Type: "gleave", Room: r.ID}); err != nil {
		t.Fatalf("HandleLeave 失败：%v", err)
	}
	r2, _ := chat.FindRoom(r.ID)
	if len(r2.Members) != 1 {
		t.Fatalf("退出后名册应只剩主机：%+v", r2.Members)
	}

	if ok, err := host.LeaveRoom(r.ID); !ok || err != nil {
		t.Fatalf("解散失败：%v %v", ok, err)
	}
	if _, ok := chat.FindRoom(r.ID); ok {
		t.Fatal("解散后房间记录应删除")
	}
}

func TestHubMemberFlow(t *testing.T) {
	member, _ := newTestHub(t, strings.Repeat("ef", 32), "成员甲")
	hostFP := strings.Repeat("ab", 32)

	roomID := chat.NewMessageID()
	roster := []chat.RoomMember{
		{FP: hostFP, Name: "群主"},
		{FP: member.env.SelfFP(), Name: "成员甲"},
	}
	if err := member.HandleInvite(hostFP, chat.Frame{Type: "invite", Room: roomID, RName: "二期测试群", Members: roster}); err != nil {
		t.Fatalf("入群失败：%v", err)
	}
	waitRoom(t, roomID)
	if _, ok := chat.FindContact(hostFP); !ok {
		t.Fatal("入群应把主机记进联系人（TOFU）")
	}
	// 非主机重发 invite 必须被拒。
	if err := member.HandleInvite("bbbb"+strings.Repeat("bb", 14), chat.Frame{Type: "invite", Room: roomID, RName: "x", Members: roster}); err == nil {
		t.Fatal("非主机同步名册应被拒")
	}

	// 收主机扇出：Seq 推进、落库、gap 归零。
	frame := chat.Frame{Type: "gmsg", Room: roomID, Seq: 5, ID: chat.NewMessageID(),
		Kind: chat.KindText, Text: "你错过的消息", Actor: "群主", ActorFP: hostFP}
	seq, err := member.HandleGroupMessage(hostFP, "群主", frame, nil)
	if err != nil {
		t.Fatalf("收扇出失败：%v", err)
	}
	if seq != 0 {
		t.Fatalf("成员收扇出不分配新序号：%d", seq)
	}
	th, err := member.RoomHistory(roomID, 10)
	if err != nil {
		t.Fatalf("RoomHistory 失败：%v", err)
	}
	if len(th.Messages) != 1 || th.Messages[0].Seq != 5 || th.Room.LastSeq != 5 || th.Room.Gap != 0 {
		t.Fatalf("扇出消息落库不对：%+v", th.Room)
	}

	// 谎称主机的扇出必须被拒。
	fake := chat.Frame{Type: "gmsg", Room: roomID, Seq: 6, ID: chat.NewMessageID(), Kind: chat.KindText, Text: "冒充"}
	if _, err := member.HandleGroupMessage("cccc"+strings.Repeat("cc", 14), "冒充者", fake, nil); err == nil {
		t.Fatal("非主机的扇出应被拒")
	}

	// gap 检测：主机名册推进到 8（本机只到 5）→ Gap=3。
	chat.SetRoomSeq(roomID, 8)
	th2, _ := member.RoomHistory(roomID, 10)
	if th2.Room.Gap != 3 {
		t.Fatalf("Gap 应为 3：%+v", th2.Room)
	}

	// 主机不在线时成员发消息：立即标 failed。
	m, err := member.SendRoom(roomID, "text", "呼叫群主", "", "")
	if err != nil {
		t.Fatalf("SendRoom 不应报 error：%v", err)
	}
	if m.State != "failed" || m.Err == "" {
		t.Fatalf("主机离线应标 failed：%+v", m)
	}

	// 解散通知（gbye）：删本机房间记录；重复通知幂等。
	if err := member.HandleBye(hostFP, chat.Frame{Type: "gbye", Room: roomID}); err != nil {
		t.Fatalf("HandleBye 失败：%v", err)
	}
	if _, ok := chat.FindRoom(roomID); ok {
		t.Fatal("gbye 后房间记录应删除")
	}
	if err := member.HandleBye(hostFP, chat.Frame{Type: "gbye", Room: roomID}); err != nil {
		t.Fatalf("重复 gbye 应幂等：%v", err)
	}
}

func TestHubAdminAndRecallEdit(t *testing.T) {
	host, henv := newTestHub(t, strings.Repeat("ab", 32), "主机")
	memberFP := strings.Repeat("ef", 32)
	henv.online(memberFP, 1) // 在线（端口是假的，扇出失败只记日志，不影响断言）

	res, err := host.CreateRoom("管理群", []string{memberFP})
	if err != nil {
		t.Fatalf("建房失败：%v", err)
	}
	roomID := res.Room.ID
	waitRoom(t, roomID)

	// 成员发来一条消息（经主机编序落库）。
	raw := chat.Frame{Type: "gmsg", Room: roomID, ID: chat.NewMessageID(), Kind: chat.KindText, Text: "成员的话"}
	seq, err := host.HandleGroupMessage(memberFP, "成员甲", raw, nil)
	if err != nil || seq != 1 {
		t.Fatalf("成员消息应编到 Seq=1：%v %d", err, seq)
	}
	msgs := chat.ThreadRoom(roomID, 0)
	if len(msgs) != 1 {
		t.Fatalf("历史应有 1 条：%d", len(msgs))
	}
	msgID := msgs[0].ID

	// 成员 react：主机验成员身份后落库 + 转发（对端假地址，失败静默）。
	if err := host.HandleReact(memberFP, "成员甲", chat.Frame{Type: "react", Room: roomID, ID: msgID, React: "👍", ReactOn: true, Actor: "成员甲", ActorFP: memberFP}); err != nil {
		t.Fatalf("群 react 失败：%v", err)
	}
	if got := chat.ReactionsForMessage(fpKey(roomID), msgID); len(got) != 1 {
		t.Fatalf("回应应落库：%+v", got)
	}
	// 非成员的回应必须被拒。
	if err := host.HandleReact("cccc"+strings.Repeat("cc", 14), "路人", chat.Frame{Type: "react", Room: roomID, ID: msgID, React: "👍", ReactOn: true}); err == nil {
		t.Fatal("非成员回应应被拒")
	}

	// 成员撤回自己的消息：主机验「操作者=作者=连接方」后落库扇出。
	if err := host.HandleRecall(memberFP, chat.Frame{Type: "recall", Room: roomID, ID: msgID, ActorFP: memberFP}); err != nil {
		t.Fatalf("群撤回失败：%v", err)
	}
	recalled := chat.ThreadRoom(roomID, 0)[0]
	if recalled.State != "recalled" {
		t.Fatalf("撤回应落库：%+v", recalled)
	}
	// 冒名撤回（ActorFP 不是连接方）必须被拒。
	seed2 := chat.Frame{Type: "gmsg", Room: roomID, ID: chat.NewMessageID(), Kind: chat.KindText, Text: "第二条"}
	if _, err := host.HandleGroupMessage(memberFP, "成员甲", seed2, nil); err != nil {
		t.Fatalf("第二条失败：%v", err)
	}
	if err := host.HandleRecall(memberFP, chat.Frame{Type: "recall", Room: roomID, ID: chat.ThreadRoom(roomID, 0)[1].ID, ActorFP: strings.Repeat("ab", 32)}); err == nil {
		t.Fatal("冒名撤回应被拒")
	}

	// 成员编辑自己的文本消息。
	if err := host.HandleEdit(memberFP, chat.Frame{Type: "edit", Room: roomID, ID: chat.ThreadRoom(roomID, 0)[1].ID, Text: "改口", ActorFP: memberFP}); err != nil {
		t.Fatalf("群编辑失败：%v", err)
	}
	if got := chat.ThreadRoom(roomID, 0)[1].Text; got != "改口" {
		t.Fatalf("编辑应落库：%q", got)
	}

	// 群公告：主机设置成功并写进房间记录。
	if _, err := host.SetRoomNotice(roomID, "只许老板潜水"); err != nil {
		t.Fatalf("主机设公告失败：%v", err)
	}
	if r, _ := chat.FindRoom(roomID); r.Notice != "只许老板潜水" {
		t.Fatalf("公告应落库：%q", r.Notice)
	}

	// 踢人：先补一位第三成员进来，再把 TA 移出（通知失败静默）。
	thirdFP := strings.Repeat("77", 32)
	if _, err := host.InviteMembers(roomID, []string{thirdFP}); err != nil {
		t.Fatalf("加人失败：%v", err)
	}
	if _, err := host.KickMember(roomID, thirdFP); err != nil {
		t.Fatalf("踢人失败：%v", err)
	}
	if r, _ := chat.FindRoom(roomID); r.HasMember(thirdFP) {
		t.Fatal("被踢者应从名册移除")
	}

	// 转群主：成员成为新群主；原主机随后设公告必须被拒。
	if _, err := host.TransferOwner(roomID, memberFP); err != nil {
		t.Fatalf("转群主失败：%v", err)
	}
	if r, _ := chat.FindRoom(roomID); !r.IsHost(memberFP) {
		t.Fatalf("群主应已变更：%+v", r)
	}
	if _, err := host.SetRoomNotice(roomID, "新规"); err == nil {
		t.Fatal("原主机（已不是群主）设公告应被拒")
	}

	// @提及解析 + toast（名册名来自 fakeEnv 的设备名，按实际名匹配）。
	r, _ := chat.FindRoom(roomID)
	memberName := ""
	for _, mem := range r.Members {
		if strings.EqualFold(mem.FP, memberFP) {
			memberName = mem.Name
		}
	}
	if got := host.ResolveMentions(r, "@"+memberName+" 你好"); len(got) != 1 || !strings.EqualFold(got[0], memberFP) {
		t.Fatalf("@提及应解析出成员指纹：%+v", got)
	}
	host.NotifyMention(chat.Message{Room: roomID, Actor: "成员甲", ActorFP: memberFP, Mentions: []string{strings.Repeat("ab", 32)}})
	if len(henv.toasts) == 0 {
		t.Fatal("@ 我应弹 toast")
	}
}

func containsEvent(names []string, want string) bool {
	for _, n := range names {
		if n == want {
			return true
		}
	}
	return false
}
