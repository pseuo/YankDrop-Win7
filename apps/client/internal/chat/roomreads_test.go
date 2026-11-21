package chat

// room-reads.json（群已读，per-actor 维度）的存储测试。
// 群已读回执链路的编排层测试在 internal/chatroom；这里只验存储语义。

import (
	"strings"
	"testing"

	"github.com/yankdrop/client/internal/config"
)

func TestRoomReadMarksPerActor(t *testing.T) {
	t.Setenv("YANKDROP_CONFIG_DIR", t.TempDir())
	if _, err := config.Dir(); err != nil {
		t.Skipf("配置目录不可用：%v", err)
	}
	conv := strings.Repeat("ab", 32)
	readerA := strings.Repeat("cd", 32)
	readerB := strings.Repeat("ef", 32)

	added := MarkRoomRead(conv, readerA, []string{"m1", "m2", ""}, 1000)
	if len(added) != 2 || added[0] != "m1" || added[1] != "m2" {
		t.Fatalf("首次记录应新增 2 条：%+v", added)
	}
	// 同一读者重复记录：幂等（最早时刻保留）。
	if added := MarkRoomRead(conv, strings.ToUpper(readerA), []string{"m1", "m3"}, 2000); len(added) != 1 || added[0] != "m3" {
		t.Fatalf("同一读者（指纹大小写不同）应只新增 m3：%+v", added)
	}
	// 另一位读者读同一条：各自记账。
	if added := MarkRoomRead(conv, readerB, []string{"m1"}, 3000); len(added) != 1 {
		t.Fatalf("第二位读者应新增自己的记录：%+v", added)
	}
	marks := RoomReadMarksOf(conv)
	if len(marks["m1"]) != 2 {
		t.Fatalf("m1 应有两位读者：%+v", marks["m1"])
	}
	if marks["m1"][readerA] != 1000 {
		t.Fatalf("m1 最早时刻应保留：%+v", marks["m1"][readerA])
	}
	if marks["m1"][readerB] != 3000 || marks["m3"][readerA] != 2000 {
		t.Fatalf("读者明细不对：%+v", marks)
	}
	// 空参防御。
	if MarkRoomRead("", readerA, []string{"m1"}, 0) != nil || MarkRoomRead(conv, "", []string{"m1"}, 0) != nil {
		t.Fatal("空 conv / 空 actor 应直接返回 nil")
	}
	if other := RoomReadMarksOf(strings.Repeat("ff", 32)); len(other) != 0 {
		t.Fatalf("别的房间不应串数据：%+v", other)
	}
}
