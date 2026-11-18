package chat

// 大文件卡片（四期）的协议与存储测试：
//   - 卡片发送不带字节（Size=0，RefSize=真实大小），fget 拉取全链路回环；
//   - 文件丢失时拉取端收到明确的失败原因；
//   - FindSentFile / UpdateMessagePath 的存储往返。

import (
	"bytes"
	"context"
	"crypto/rand"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/yankdrop/client/internal/transfer"
)

// TestBigFileCardAndPull 回环验证：发卡片（不传字节）→ fget 拉回文件本体。
func TestBigFileCardAndPull(t *testing.T) {
	localFP := transfer.CertificateFingerprint()

	// 服务端（卡片作者侧）：收卡片记下本地路径；收 fget 用 SendFile 流式回文件。
	var mu sync.Mutex
	sent := map[string]string{} // msgID -> 本地文件路径

	srv, err := Listen("127.0.0.1:0", func(fp, fromName string, msg Frame, payload []byte, reply Reply) (int64, error) {
		switch msg.Type {
		case "msg", "gmsg":
			if msg.Kind == KindBigFile {
				if len(payload) != 0 {
					return 0, fmt.Errorf("大文件卡片不应携带附件字节")
				}
				if msg.RefSize <= 0 {
					return 0, fmt.Errorf("卡片缺少 RefSize")
				}
				mu.Lock()
				sent[msg.ID] = msg.Text // 测试把本地路径塞在 Text 里传递
				mu.Unlock()
			}
			return 0, nil
		case "fget":
			mu.Lock()
			path := sent[msg.ID]
			mu.Unlock()
			if path == "" {
				return 0, fmt.Errorf("文件不存在")
			}
			return 0, reply.SendFile(Frame{Type: "fdata", ID: msg.ID, Kind: KindFile, Name: "big.bin", Size: 0}, path, nil)
		default:
			return 0, nil
		}
	})
	if err != nil {
		t.Fatalf("监听失败：%v", err)
	}
	defer func() { _ = srv.Close() }()

	// 3 MB 的随机文件（比 20 MB 附件上限还大就改成卡片了，这里直接构造卡片）。
	data := make([]byte, 3<<20)
	if _, err := rand.Read(data); err != nil {
		t.Fatal(err)
	}
	srcPath := filepath.Join(t.TempDir(), "big.bin")
	if err := os.WriteFile(srcPath, data, 0o600); err != nil {
		t.Fatal(err)
	}

	/* ── 发卡片 ── */
	out := Outgoing{ID: "id-bigcard", Kind: KindBigFile, Name: "big.bin", Mime: "application/octet-stream", PayloadPath: srcPath, Text: srcPath}
	m, err := Send(context.Background(), srv.Addr(), localFP, "测试机", "对端机", out)
	if err != nil {
		t.Fatalf("发送卡片失败：%v", err)
	}
	if m.State != "ok" {
		t.Fatalf("卡片应送达：%+v", m)
	}
	if m.Size != int64(len(data)) {
		t.Fatalf("卡片应登记真实文件大小：得到 %d，期望 %d", m.Size, len(data))
	}

	/* ── 拉取 ── */
	var got bytes.Buffer
	var progressed bool
	err = PullFile(context.Background(), srv.Addr(), localFP, "拉取方", "id-bigcard", func(r io.Reader, total int64) error {
		if total != int64(len(data)) {
			t.Fatalf("fdata 应携带真实大小：%d", total)
		}
		progressed = true
		// sink 必须精确读 total 字节（多读会把紧随其后的 ack 吞掉）。
		return CopyWithProgress(&got, r, total, nil)
	})
	if err != nil {
		t.Fatalf("拉取失败：%v", err)
	}
	if !progressed {
		t.Fatal("sink 未被调用")
	}
	if !bytes.Equal(got.Bytes(), data) {
		t.Fatalf("拉回的字节损坏：收到 %d 字节，期望 %d", got.Len(), len(data))
	}
}

// TestPullFileMissingFile 对端文件丢失时，拉取端必须收到明确的失败原因。
func TestPullFileMissingFile(t *testing.T) {
	localFP := transfer.CertificateFingerprint()
	srv, err := Listen("127.0.0.1:0", func(fp, fromName string, msg Frame, payload []byte, reply Reply) (int64, error) {
		if msg.Type == "fget" {
			return 0, fmt.Errorf("文件已丢失（可能被移动或删除）")
		}
		return 0, nil
	})
	if err != nil {
		t.Fatalf("监听失败：%v", err)
	}
	defer func() { _ = srv.Close() }()

	err = PullFile(context.Background(), srv.Addr(), localFP, "拉取方", "id-nope", func(r io.Reader, total int64) error {
		t.Fatal("文件丢失时不应有 fdata")
		return nil
	})
	if err == nil || !strings.Contains(err.Error(), "文件已丢失") {
		t.Fatalf("拉取应失败并带原因：%v", err)
	}
}

// TestFindSentFileAndUpdatePath 存储往返：发出卡片可被找到；拉取完成后路径可补写。
func TestFindSentFileAndUpdatePath(t *testing.T) {
	// 用 64 位 hex 键（与指纹同形态），避免污染真实配置目录里的其他会话。
	key := "ab12cd34ab12cd34ab12cd34ab12cd34ab12cd34ab12cd34ab12cd34ab12cd34"
	msgID := NewMessageID()

	card := Message{
		ID: msgID, Dir: "out", Kind: KindBigFile,
		Name: "backup.zip", Size: 123456789, Path: "",
		PeerFP: key, TS: time.Now().UnixMilli(), State: "ok",
	}
	if err := AppendMessage(card); err != nil {
		t.Fatalf("落库失败：%v", err)
	}

	found, ok := FindSentFile(msgID)
	if !ok {
		t.Fatal("发出的卡片应能按 ID 找到")
	}
	if found.Name != "backup.zip" || found.Size != 123456789 {
		t.Fatalf("找到的卡片元数据不对：%+v", found)
	}

	// 拉取后的路径补写。
	newPath := filepath.Join(t.TempDir(), "backup.zip")
	if !UpdateMessagePath(key, msgID, newPath) {
		t.Fatal("UpdateMessagePath 应成功")
	}
	if !UpdateMessagePath(key, msgID, newPath) {
		t.Fatal("UpdateMessagePath 应幂等")
	}

	hist := ThreadConv(key, 0)
	var updated *Message
	for i := range hist {
		if hist[i].ID == msgID {
			m := hist[i]
			updated = &m
		}
	}
	if updated == nil || updated.Path != newPath {
		t.Fatalf("补写后的路径不对：%+v", updated)
	}

	// 乱来的参数应被拒绝而不是写坏历史。
	if UpdateMessagePath(key, "", newPath) || UpdateMessagePath("", msgID, newPath) {
		t.Fatal("空参数应返回 false")
	}
}
