package desktop

// 聊天的 desktop 层集成测试：同机起两个 Service（共享同一张证书），
// 走 ChatSend → chat.Server → onChatIncoming 全链路，
// 验证落库、自动加好友（TOFU）与历史读取。

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/yankdrop/client/internal/chat"
	"github.com/yankdrop/client/internal/transfer"
)

func TestChatSendReceiveLoop(t *testing.T) {
	receiver := NewService()
	sender := NewService()
	receiver.startChatServer()
	defer receiver.stopChatServer()
	if receiver.chatPort == 0 {
		t.Fatal("聊天端口未分配")
	}

	// 同机证书相同：指纹即本机指纹。真实场景里两台机器各有一张。
	fp := strings.ToLower(transfer.CertificateFingerprint())
	addr := fmt.Sprintf("127.0.0.1:%d", receiver.chatPort)

	if _, err := sender.ChatAddContact(fp, "接收机"); err != nil {
		t.Fatalf("加好友失败：%v", err)
	}

	/* ── 文本 ── */
	m, err := sender.ChatSend(fp, addr, "text", "你好，桌面层", "", "")
	if err != nil {
		t.Fatalf("ChatSend 报错：%v", err)
	}
	if m == nil || m.State != "ok" {
		t.Fatalf("文本应送达：%+v", m)
	}
	if m.PeerFP != fp {
		t.Fatalf("落库消息应带对端指纹：%+v", m)
	}

	/* ── 等接收侧落库（异步 goroutine），最多 3 秒 ── */
	deadline := time.Now().Add(3 * time.Second)
	var thread []chat.Message
	for time.Now().Before(deadline) {
		thread = chat.Thread(fp, 50)
		if len(thread) > 0 {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	var inMsg *chat.Message
	for i := range thread {
		if thread[i].Dir == "in" && thread[i].Text == "你好，桌面层" {
			inMsg = &thread[i]
		}
	}
	if inMsg == nil {
		t.Fatalf("接收侧应落库这条消息：%+v", thread)
	}
	if inMsg.State != "ok" || inMsg.PeerFP != fp {
		t.Fatalf("收到消息字段不对：%+v", *inMsg)
	}

	/* ── 自动加好友（TOFU）：接收侧联系人里应出现发送方 ── */
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if _, ok := chat.FindContact(fp); ok {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if _, ok := chat.FindContact(fp); !ok {
		t.Fatal("收到消息后应自动把发送方加为联系人")
	}

	/* ── ChatHistory 读回 ── */
	hist, err := receiver.ChatHistory(fp, 10)
	if err != nil {
		t.Fatalf("ChatHistory 报错：%v", err)
	}
	if len(hist) == 0 {
		t.Fatal("历史不应为空")
	}

	/* ── 联系人列表 / 删除 ── */
	contacts := sender.ChatContacts()
	if len(contacts) == 0 {
		t.Fatal("发送侧联系人不应为空")
	}
	if ok, _ := sender.ChatRemoveContact(fp); !ok {
		t.Fatal("删除好友应成功")
	}
}

// 不在线的对端：消息应标 failed 且原因可读，而不是挂死。
func TestChatSendToOfflinePeer(t *testing.T) {
	sender := NewService()
	fp := strings.ToLower(transfer.CertificateFingerprint())
	if _, err := sender.ChatAddContact(fp, "不在线的机器"); err != nil {
		t.Fatalf("加好友失败：%v", err)
	}
	// 用一个几乎必然没人监听的端口。
	m, err := sender.ChatSend(fp, "127.0.0.1:1", "text", "呼叫", "", "")
	if err != nil {
		t.Fatalf("离线发送不应报 error：%v", err)
	}
	if m == nil || m.State != "failed" {
		t.Fatalf("离线发送应返回 failed 消息：%+v", m)
	}
}
