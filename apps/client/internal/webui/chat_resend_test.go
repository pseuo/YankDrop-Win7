package webui

// 重发的服务端闸门测试：重发本身要拨号，测试里没有对端，
// 所以这里只锁「什么能进、什么必须被拒」以及「失败消息的
// 附件原件已经不在，不能假装能重发」这条语义。

import (
	"net/http"
	"strings"
	"testing"

	"github.com/yankdrop/client/internal/chat"
)

func seedChatMsg(t *testing.T, m chat.Message) {
	t.Helper()
	if err := chat.AppendMessage(m); err != nil {
		t.Fatalf("落库失败：%v", err)
	}
}

// TestChatResendRejectsIncoming 收到的消息不能重发（那不是「重发」，是转发）。
func TestChatResendRejectsIncoming(t *testing.T) {
	_, h := newTestService(t)
	peer := strings.Repeat("ab", 32)
	seedChatMsg(t, chat.Message{ID: "in-1", Dir: "in", Kind: chat.KindText, Text: "hi", PeerFP: peer})

	r := postJSON(t, h, "/api/chat/resend", map[string]any{"conv": peer, "msgId": "in-1"})
	if r.Code != http.StatusForbidden {
		t.Fatalf("收到的消息重发应被拒，状态 = %d", r.Code)
	}
}

// TestChatResendRejectsDelivered 已送达的消息没有「重发」语义——
// 再发一次就是重复消息，不是补投。
func TestChatResendRejectsDelivered(t *testing.T) {
	_, h := newTestService(t)
	peer := strings.Repeat("cd", 32)
	seedChatMsg(t, chat.Message{ID: "ok-1", Dir: "out", Kind: chat.KindText, Text: "hi", PeerFP: peer, State: "ok"})

	r := postJSON(t, h, "/api/chat/resend", map[string]any{"conv": peer, "msgId": "ok-1"})
	if r.Code != http.StatusBadRequest {
		t.Fatalf("已送达消息重发应被拒，状态 = %d", r.Code)
	}
}

// TestChatResendRejectsMissingAttachment 失败的普通附件原件已删，
// 必须明确拒绝，而不是发一条指向空路径的消息出去。
func TestChatResendRejectsMissingAttachment(t *testing.T) {
	_, h := newTestService(t)
	peer := strings.Repeat("ef", 32)
	seedChatMsg(t, chat.Message{
		ID: "att-1", Dir: "out", Kind: chat.KindFile, Name: "a.txt", PeerFP: peer, State: "failed",
	})

	r := postJSON(t, h, "/api/chat/resend", map[string]any{"conv": peer, "msgId": "att-1"})
	if r.Code != http.StatusBadRequest {
		t.Fatalf("附件重发应被拒，状态 = %d", r.Code)
	}
	if !strings.Contains(r.Body.String(), "重新选择文件") {
		t.Fatalf("错误文案应提示重新选文件：%s", r.Body.String())
	}
}

// TestChatResendRejectsBigFileWithoutArchive 大文件卡片重发依赖聊天存档，
// 存档没了就不能装作还能发。
func TestChatResendRejectsBigFileWithoutArchive(t *testing.T) {
	_, h := newTestService(t)
	peer := strings.Repeat("01", 32)
	seedChatMsg(t, chat.Message{
		ID: "big-1", Dir: "out", Kind: chat.KindBigFile, Name: "movie.mkv", PeerFP: peer, State: "failed",
		Path: t.TempDir() + "/gone.mkv",
	})

	r := postJSON(t, h, "/api/chat/resend", map[string]any{"conv": peer, "msgId": "big-1"})
	if r.Code != http.StatusBadRequest {
		t.Fatalf("存档丢失的重发应被拒，状态 = %d", r.Code)
	}
	if !strings.Contains(r.Body.String(), "存档已丢失") {
		t.Fatalf("错误文案应说明存档丢失：%s", r.Body.String())
	}
}

// TestChatResendUnknownMessage 不存在的消息 id 回 404。
func TestChatResendUnknownMessage(t *testing.T) {
	_, h := newTestService(t)
	r := postJSON(t, h, "/api/chat/resend", map[string]any{"conv": strings.Repeat("22", 32), "msgId": "nope"})
	if r.Code != http.StatusNotFound {
		t.Fatalf("未知消息状态 = %d", r.Code)
	}
}

// TestChatResendTextToOfflinePeerIsRejected 文本可以重发，但对方不在线
// 且没有手动地址时，要在拨号前就拒掉（避免一条注定失败的 pending 气泡）。
func TestChatResendTextToOfflinePeerIsRejected(t *testing.T) {
	_, h := newTestService(t)
	peer := strings.Repeat("33", 32)
	seedChatMsg(t, chat.Message{ID: "t-1", Dir: "out", Kind: chat.KindText, Text: "hello", PeerFP: peer, State: "failed"})

	r := postJSON(t, h, "/api/chat/resend", map[string]any{"conv": peer, "msgId": "t-1"})
	if r.Code != http.StatusBadRequest {
		t.Fatalf("离线重发状态 = %d", r.Code)
	}
	if !strings.Contains(r.Body.String(), "不在线") {
		t.Fatalf("错误文案应说明离线：%s", r.Body.String())
	}
}
