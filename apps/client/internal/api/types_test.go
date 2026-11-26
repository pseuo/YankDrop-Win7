package api

// 数据契约的纯类型测试。
//
// 这里只留不依赖网络的断言：旧会话式 Client 删除后，它的 HTTP 契约测试
// 一并消失（那套端点客户端已经不再使用），但分片续传的集合语义仍被
// webui 与 CLI 共用，值得一条回归护栏。

import "testing"

func TestReceivedPartsOf(t *testing.T) {
	state := RelayFileState{ReceivedParts: []int{1, 3, 5}}
	got := ReceivedPartsOf(state)
	if len(got) != 3 {
		t.Fatalf("集合大小不符：%d", len(got))
	}
	for _, p := range []int{1, 3, 5} {
		if !got[p] {
			t.Errorf("缺少分片 %d", p)
		}
	}
	if got[2] {
		t.Error("不该含分片 2")
	}
}

func TestReceivedPartsOfEmpty(t *testing.T) {
	// 新传输单的 ReceivedParts 是 null；不能返回 nil map，
	// 否则调用方 done[p] 读到 false 没问题，但写入会 panic。
	got := ReceivedPartsOf(RelayFileState{})
	if got == nil {
		t.Fatal("空状态也应返回可用（非 nil）的集合")
	}
	if len(got) != 0 {
		t.Fatalf("空状态集合应为空：%d", len(got))
	}
	got[0] = true // 必须可写
}
