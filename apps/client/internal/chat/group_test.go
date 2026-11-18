package chat

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/yankdrop/client/internal/transfer"
)

// 群协议回环测试：一台「主机」+ 一台「成员」（同机同证书）。
// 验证 invite → gmsg（主机编序 + ack 带 Seq）→ gpull（重放多帧）全链路。
func TestGroupLoopback(t *testing.T) {
	localFP := transfer.CertificateFingerprint()
	self := RoomMember{FP: localFP, Name: "主机"}

	var mu sync.Mutex
	hostRooms := map[string]*Room{} // 主机侧的房间快照（键=房间 ID）

	/* ── 主机监听（语义与 desktop 层 onChatIncoming 的群分支一致） ── */
	hostSrv, err := Listen("127.0.0.1:0", func(fp, fromName string, msg Frame, payload []byte, _ Reply) (int64, error) {
		mu.Lock()
		defer mu.Unlock()
		switch msg.Type {
		case "invite", "gpull":
			// invite 在真实拓扑里是主机→成员；自环测试里发给自己，直接确认。
			return 0, nil
		case "gmsg":
			room := hostRooms[msg.Room]
			if room == nil {
				return 0, fmt.Errorf("房间不存在")
			}
			if !room.HasMember(fp) {
				return 0, fmt.Errorf("不是群成员")
			}
			room.Seq++
			return room.Seq, nil
		default:
			return 0, fmt.Errorf("意外帧型 %s", msg.Type)
		}
	})
	if err != nil {
		t.Fatalf("主机监听失败：%v", err)
	}
	defer func() { _ = hostSrv.Close() }()

	/* ── 建房（本机逻辑，等价于 desktop 层 ChatCreateRoom 的存储部分） ── */
	room := Room{
		ID:      NewMessageID(),
		Name:    "测试群",
		HostFP:  localFP,
		Members: []RoomMember{self, {FP: localFP, Name: "成员甲"}},
	}
	hostRooms[room.ID] = &room

	/* ── 主机 → 成员 invite（这里自发自收，验证帧往返与名册传输） ── */
	inv := Frame{Type: "invite", Room: room.ID, RName: room.Name, Members: room.Members, ID: "inv-1"}
	if err := SendControl(context.Background(), hostSrv.Addr(), localFP, "主机", inv); err != nil {
		t.Fatalf("invite 往返失败：%v", err)
	}

	/* ── 成员 → 主机 gmsg：ack 应回带编序 ── */
	out := Outgoing{ID: "gmsg-1", Kind: KindText, Text: "群里第一条", Room: room.ID}
	m, err := Send(context.Background(), hostSrv.Addr(), localFP, "成员甲", "主机", out)
	if err != nil {
		t.Fatalf("群消息发送失败：%v", err)
	}
	if m.State != "ok" || m.Seq != 1 || m.Room != room.ID {
		t.Fatalf("群消息应送达且带回 Seq=1：%+v", m)
	}

	out2 := Outgoing{ID: "gmsg-2", Kind: KindText, Text: "群里第二条", Room: room.ID}
	m2, err := Send(context.Background(), hostSrv.Addr(), localFP, "成员甲", "主机", out2)
	if err != nil {
		t.Fatalf("群消息发送失败：%v", err)
	}
	if m2.State != "ok" || m2.Seq != 2 {
		t.Fatalf("第二条应编到 Seq=2：%+v", m2)
	}

	/* ── 房间不存在的发送必须被拒 ── */
	out3 := Outgoing{ID: "gmsg-3", Kind: KindText, Text: "冒充", Room: "nonexistent-room"}
	m3, err := Send(context.Background(), hostSrv.Addr(), localFP, "路人", "主机", out3)
	if err != nil {
		t.Fatalf("发送不应报 error：%v", err)
	}
	if m3.State != "failed" {
		t.Fatalf("房间不存在的消息应被拒：%+v", m3)
	}

	/* ── gpull 重放：主机按 Seq 回多帧（第 2 条带附件）+ 最终 ack ── */
	img := []byte("fake-png-bytes-for-replay")
	imgPath := filepath.Join(t.TempDir(), "shot.png")
	if err := os.WriteFile(imgPath, img, 0o600); err != nil {
		t.Fatal(err)
	}
	replaySrv, err := Listen("127.0.0.1:0", func(fp, fromName string, msg Frame, payload []byte, reply Reply) (int64, error) {
		if msg.Type != "gpull" {
			return 0, fmt.Errorf("意外帧型 %s", msg.Type)
		}
		for i := int64(1); i <= 3; i++ {
			var payload []byte
			if i == 2 {
				payload = img
			}
			if err := reply.SendFrame(Frame{
				Type: "gmsg", Room: msg.Room, Seq: i, ID: fmt.Sprintf("r%d", i),
				Kind: KindText, Text: fmt.Sprintf("重放%d", i),
			}, payload); err != nil {
				return 0, err
			}
		}
		return 0, nil
	})
	if err != nil {
		t.Fatalf("重放服务监听失败：%v", err)
	}
	defer func() { _ = replaySrv.Close() }()

	var replayed []Frame
	err = Pull(context.Background(), replaySrv.Addr(), localFP, "成员甲", room.ID, 0, func(f Frame, payload []byte) error {
		replayed = append(replayed, f)
		if f.ID == "r2" && len(payload) != len(img) {
			t.Errorf("重放附件字节不符：%d vs %d", len(payload), len(img))
		}
		return nil
	})
	if err != nil {
		t.Fatalf("gpull 失败：%v", err)
	}
	if len(replayed) != 3 {
		t.Fatalf("应重放 3 条，实际 %d：%+v", len(replayed), replayed)
	}
	for i, f := range replayed {
		if f.Seq != int64(i+1) {
			t.Fatalf("重放顺序错乱：第 %d 条 Seq=%d", i+1, f.Seq)
		}
	}
}

// 房间存储：编序持久化、名册替换、房间删除。
func TestRoomStore(t *testing.T) {
	// 这组测试落在真实用户目录（与其他 chat 测试同目录），用唯一 ID 防串扰。
	id := "roomtest" + NewMessageID()

	r := Room{ID: id, Name: "存储测试", HostFP: "aabb", Members: []RoomMember{{FP: "aabb"}, {FP: "ccdd"}}}
	got := UpsertRoom(r, false, false)
	if got.ID == "" || got.Name != "存储测试" {
		t.Fatalf("建房失败：%+v", got)
	}

	if _, ok := FindRoom(id); !ok {
		t.Fatal("应能找到刚建的房间")
	}

	seq1, err := NextRoomSeq(id)
	if err != nil || seq1 != 1 {
		t.Fatalf("第一次编序应为 1：%d %v", seq1, err)
	}
	seq2, _ := NextRoomSeq(id)
	if seq2 != 2 {
		t.Fatalf("第二次编序应为 2：%d", seq2)
	}

	if !SetRoomSeq(id, 5) {
		t.Fatal("成员侧推进序号应成功")
	}
	if SetRoomSeq(id, 3) {
		t.Fatal("序号不允许回退")
	}
	if seq3, _ := NextRoomSeq(id); seq3 != 6 {
		t.Fatalf("推进后再编序应为 6：%d", seq3)
	}

	upd, ok := ReplaceRoomMembers(id, []RoomMember{{FP: "aabb"}})
	if !ok || len(upd.Members) != 1 {
		t.Fatalf("名册替换失败：%+v", upd)
	}
	if !HasRoomMemberString(id, "aabb") {
		t.Fatal("名册应含 aabb")
	}

	if !RemoveRoom(id) {
		t.Fatal("删房应成功")
	}
	if _, ok := FindRoom(id); ok {
		t.Fatal("删除后不应再找到")
	}
}

// HasRoomMemberString 是测试辅助：直接复用 Room.HasMember 的逻辑路径。
func HasRoomMemberString(roomID, fp string) bool {
	r, ok := FindRoom(roomID)
	if !ok {
		return false
	}
	return r.HasMember(fp)
}

var _ = time.Now
