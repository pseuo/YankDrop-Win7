package desktop

// 大文件卡片的 desktop 层端到端测试：同机两个 Service（共享证书，
// 用 selfFPOverride 区分角色），覆盖
//   - ChatSend 自动转卡片（>20 MB 的文件不再随消息传字节）；
//   - 接收侧落库为不带路径的 bigfile 卡片；
//   - ChatPullFile 全链路拉取：fget → 流式落盘 → 原地补写 Path；
//   - 重复拉取幂等返回已有路径。

import (
	"bytes"
	"crypto/rand"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/yankdrop/client/internal/chat"
	"github.com/yankdrop/client/internal/discovery"
	"github.com/yankdrop/client/internal/transfer"
)

func TestChatBigFileCardAndPull(t *testing.T) {
	receiver := NewService()
	sender := NewService()
	receiver.selfFPOverride = "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111"
	receiver.startChatServer()
	defer receiver.stopChatServer()
	sender.startChatServer()
	defer sender.stopChatServer()

	fp := strings.ToLower(transfer.CertificateFingerprint()) // 双方共享同一张证书
	recvAddr := fmt.Sprintf("127.0.0.1:%d", receiver.chatPort)

	// 注入设备表：拉取方向是 receiver → sender，receiver 要能按指纹找到 sender
	//（真实场景这一步由 mDNS 完成）。
	receiver.upsertPeer(discovery.Peer{
		Name: "发送机", Host: "127.0.0.1", Port: 1,
		ChatPort: sender.chatPort, Fingerprint: fp,
	})

	/* ── 20 MB +1 的源文件：应自动转成大文件卡片 ── */
	data := make([]byte, chat.MaxAttachmentBytes+1)
	if _, err := rand.Read(data); err != nil {
		t.Fatal(err)
	}
	src := filepath.Join(t.TempDir(), "movie.mp4")
	if err := os.WriteFile(src, data, 0o600); err != nil {
		t.Fatal(err)
	}

	m, err := sender.ChatSend(fp, recvAddr, "file", "", src, "")
	if err != nil {
		t.Fatalf("ChatSend 报错：%v", err)
	}
	if m == nil || m.State != "ok" {
		t.Fatalf("卡片应送达：%+v", m)
	}
	if m.Kind != chat.KindBigFile {
		t.Fatalf("超限文件应自动转为 bigfile 卡片：%s", m.Kind)
	}
	if m.Size != int64(len(data)) {
		t.Fatalf("卡片应登记真实大小：%d vs %d", m.Size, len(data))
	}

	/* ── 接收侧：卡片落库，不带附件路径 ── */
	deadline := time.Now().Add(3 * time.Second)
	var card *chat.Message
	for time.Now().Before(deadline) {
		for i := range chat.Thread(fp, 50) {
			x := chat.Thread(fp, 50)[i]
			if x.Dir == "in" && x.Kind == chat.KindBigFile && x.ID == m.ID {
				c := x
				card = &c
			}
		}
		if card != nil {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if card == nil {
		t.Fatal("接收侧应落库大文件卡片")
	}
	if card.Path != "" {
		t.Fatalf("卡片不应带附件路径（文件本体未拉取）：%+v", card)
	}
	if card.Size != int64(len(data)) || card.Name != "movie.mp4" {
		t.Fatalf("卡片元数据不对：%+v", card)
	}

	/* ── 拉取：fget 全链路 → 落盘 → 原地补写路径 ── */
	path, err := receiver.ChatPullFile(fp, card.ID)
	if err != nil {
		t.Fatalf("ChatPullFile 失败：%v", err)
	}
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("读取落盘文件失败：%v", err)
	}
	if !bytes.Equal(got, data) {
		t.Fatalf("拉回的字节损坏：%d vs %d", len(got), len(data))
	}

	// 卡片消息（in 记录）应补写落盘路径；共享配置目录下同 ID 的
	// 发送方 out 记录也会被一并补写，两者都必须指向落盘文件。
	for _, x := range chat.Thread(fp, 50) {
		if x.ID == card.ID && x.Path != path {
			t.Fatalf("卡片消息应补写落盘路径：%+v", x)
		}
	}

	/* ── 幂等：再次拉取直接返回已有路径 ── */
	path2, err := receiver.ChatPullFile(fp, card.ID)
	if err != nil || path2 != path {
		t.Fatalf("重复拉取应幂等返回同一路径：%v / %s", err, path2)
	}

	/* ── 发送侧文件被删后，拉取必须给出明确失败 ── */
	card2, err := sender.ChatSend(fp, recvAddr, "file", "", src, "")
	if err != nil || card2.State != "ok" {
		t.Fatalf("第二张卡片应送达：%+v", card2)
	}
	delCardID := card2.ID
	if err := os.Remove(src); err != nil {
		t.Fatal(err)
	}
	// FindSentFile 找到的路径已不存在 → fget 报「文件已丢失」。
	if _, ok := chat.FindSentFile(delCardID); !ok {
		t.Fatal("发送侧应能找到自己发出的卡片")
	}
	if _, err := receiver.ChatPullFile(fp, delCardID); err == nil {
		t.Fatal("源文件删除后拉取应失败")
	}
}
