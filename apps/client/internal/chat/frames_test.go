package chat

// 五期 / 六期新增帧的白名单与校验测试：recall / edit / typing / read /
// gkick / gowner 走真实 QUIC 回环（Listen + SendControl），验证服务端
// 放行规则——老版本对端对未知帧回「未知帧型」ack err，新版本按本文件口径放行。

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/yankdrop/client/internal/transfer"
)

func startTestChatServer(t *testing.T, onMsg Handler) *Server {
	t.Helper()
	srv, err := Listen("127.0.0.1:0", onMsg)
	if err != nil {
		t.Fatalf("聊天监听失败：%v", err)
	}
	t.Cleanup(func() { _ = srv.Close() })
	return srv
}

func sendCtrl(t *testing.T, srv *Server, f Frame) error {
	t.Helper()
	fp := strings.ToLower(transfer.CertificateFingerprint())
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	return SendControl(ctx, srv.Addr(), fp, "测试机", f)
}

func TestNewControlFramesAccepted(t *testing.T) {
	srv := startTestChatServer(t, func(fp, fromName string, msg Frame, payload []byte, reply Reply) (int64, error) {
		return 0, nil // 一律接受：这里只测白名单与形状校验
	})
	cases := []struct {
		name string
		f    Frame
	}{
		{"typing", Frame{Type: "typing"}},
		{"recall", Frame{Type: "recall", ID: "abc123"}},
		{"edit", Frame{Type: "edit", ID: "abc123", Text: "改后的正文"}},
		{"read", Frame{Type: "read", IDs: []string{"a", "b"}}},
		{"gkick", Frame{Type: "gkick", Room: "room1", Target: "fp1"}},
		{"gowner", Frame{Type: "gowner", Room: "room1", Target: "fp1", Seq: 7}},
		{"invite带公告", Frame{Type: "invite", Room: "room1", RName: "n", Members: []RoomMember{{FP: "fp1"}}, Notice: "群规"}},
	}
	for _, c := range cases {
		if err := sendCtrl(t, srv, c.f); err != nil {
			t.Fatalf("%s 帧应被放行：%v", c.name, err)
		}
	}
}

func TestNewControlFramesRejected(t *testing.T) {
	srv := startTestChatServer(t, func(fp, fromName string, msg Frame, payload []byte, reply Reply) (int64, error) {
		t.Fatal("非法帧不应到达 handler")
		return 0, nil
	})
	cases := []struct {
		name string
		f    Frame
	}{
		{"撤回缺ID", Frame{Type: "recall"}},
		{"编辑缺ID", Frame{Type: "edit", Text: "x"}},
		{"回执缺IDs", Frame{Type: "read"}},
		{"gkick缺房间", Frame{Type: "gkick", Target: "fp1"}},
		{"gkick缺目标", Frame{Type: "gkick", Room: "room1"}},
		{"gowner缺目标", Frame{Type: "gowner", Room: "room1"}},
	}
	for _, c := range cases {
		if err := sendCtrl(t, srv, c.f); err == nil {
			t.Fatalf("%s 帧应被拒绝", c.name)
		}
	}
	// 未知帧型仍然拒绝（老版本兼容口径不变）。
	if err := sendCtrl(t, srv, Frame{Type: "totally-new"}); err == nil {
		t.Fatal("未知帧型应被拒绝")
	}
}
