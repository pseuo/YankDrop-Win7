package chat

import (
	"bytes"
	"context"
	"crypto/rand"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/yankdrop/client/internal/transfer"
)

// 回环测试：同机起服务端 + 客户端，验证 hello/msg/payload/ack 全链路
// 与身份指纹（同机自测时双方共享同一张证书，指纹应等于本机指纹）。
func TestLoopbackTextAndAttachment(t *testing.T) {
	localFP := transfer.CertificateFingerprint()

	type received struct {
		fp       string
		fromName string
		msg      Frame
		payload  []byte
	}
	got := make(chan received, 4)

	srv, err := Listen("127.0.0.1:0", func(fp, fromName string, msg Frame, payload []byte, _ Reply) (int64, error) {
		b := make([]byte, len(payload))
		copy(b, payload)
		got <- received{fp: fp, fromName: fromName, msg: msg, payload: b}
		return 0, nil
	})
	if err != nil {
		t.Fatalf("监听失败：%v", err)
	}
	defer func() { _ = srv.Close() }()

	if srv.Port() == 0 {
		t.Fatalf("端口分配异常：%s", srv.Addr())
	}

	/* ── 文本 ── */
	out := Outgoing{ID: "id-text-1", Kind: KindText, Text: "你好，局域网"}
	m, err := Send(context.Background(), srv.Addr(), localFP, "测试机", "对端机", out)
	if err != nil {
		t.Fatalf("发送文本失败：%v", err)
	}
	if m.State != "ok" {
		t.Fatalf("文本应送达，得到 %s（%s）", m.State, m.Err)
	}

	select {
	case r := <-got:
		if r.msg.Text != "你好，局域网" || r.msg.Kind != KindText {
			t.Fatalf("收到的文本不对：%+v", r.msg)
		}
		if !strings.EqualFold(r.fp, localFP) {
			t.Fatalf("发送方指纹不符：%s vs %s", r.fp, localFP)
		}
		if r.fromName != "测试机" {
			t.Fatalf("hello 名字丢失：%q", r.fromName)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("等待文本消息超时")
	}

	/* ── 图片附件 ── */
	img := make([]byte, 128*1024)
	if _, err := rand.Read(img); err != nil {
		t.Fatal(err)
	}
	path := t.TempDir() + "/shot.png"
	if err := writeFile(path, img); err != nil {
		t.Fatal(err)
	}
	out2 := Outgoing{ID: "id-img-1", Kind: KindImage, Name: "shot.png", Mime: "image/png", PayloadPath: path}
	m2, err := Send(context.Background(), srv.Addr(), localFP, "测试机", "对端机", out2)
	if err != nil {
		t.Fatalf("发送图片失败：%v", err)
	}
	if m2.State != "ok" || m2.Size != int64(len(img)) {
		t.Fatalf("图片应送达：%+v", m2)
	}

	select {
	case r := <-got:
		if r.msg.Kind != KindImage || r.msg.Name != "shot.png" {
			t.Fatalf("收到的附件元数据不对：%+v", r.msg)
		}
		if !bytes.Equal(r.payload, img) {
			t.Fatalf("附件字节损坏：收到 %d 字节，发出 %d 字节", len(r.payload), len(img))
		}
	case <-time.After(5 * time.Second):
		t.Fatal("等待图片消息超时")
	}
}

// 超限附件必须在发送端本地拦截，不消耗网络往返。
func TestOversizeAttachmentRejectedLocally(t *testing.T) {
	srv, err := Listen("127.0.0.1:0", func(fp, fromName string, msg Frame, payload []byte, _ Reply) (int64, error) {
		t.Fatal("超限消息不应到达对端")
		return 0, nil
	})
	if err != nil {
		t.Fatalf("监听失败：%v", err)
	}
	defer func() { _ = srv.Close() }()

	// 声明超过上限的文件无法真的写 20MB 到磁盘——用一个「谎报大小」的
	// 场景不可行，因为 Send 以真实 stat 为准。这里用一个大文件验证
	// 真实路径：写 20MB+1 到临时目录。
	big := t.TempDir() + "/big.bin"
	if err := makeFile(big, MaxAttachmentBytes+1); err != nil {
		t.Skipf("无法创建大文件：%v", err)
	}
	out := Outgoing{ID: "id-big", Kind: KindFile, Name: "big.bin", PayloadPath: big}
	m, err := Send(context.Background(), srv.Addr(), "", "测试机", "对端机", out)
	if err != nil {
		t.Fatalf("发送不应报错，而是返回 failed 消息：%v", err)
	}
	if m.State != "failed" || !strings.Contains(m.Err, "20 MB") {
		t.Fatalf("应为本地超限失败：%+v", m)
	}
}

// 指纹不符必须拒绝（防冒充），错误落到消息 failed 状态。
func TestFingerprintMismatch(t *testing.T) {
	srv, err := Listen("127.0.0.1:0", func(fp, fromName string, msg Frame, payload []byte, _ Reply) (int64, error) {
		t.Fatal("指纹不符的连接不应完成消息投递")
		return 0, nil
	})
	if err != nil {
		t.Fatalf("监听失败：%v", err)
	}
	defer func() { _ = srv.Close() }()

	wrong := "deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef"
	out := Outgoing{ID: "id-fp", Kind: KindText, Text: "冒充测试"}
	m, err := Send(context.Background(), srv.Addr(), wrong, "测试机", "对端机", out)
	if err != nil {
		t.Fatalf("发送应返回 failed 消息而不是 error：%v", err)
	}
	if m.State != "failed" || m.Err == "" {
		t.Fatalf("指纹校验失败应落到消息状态：%+v", m)
	}
}

func TestProbeAddressReturnsCertificateFingerprint(t *testing.T) {
	srv, err := Listen("127.0.0.1:0", func(string, string, Frame, []byte, Reply) (int64, error) {
		t.Error("地址探测不应投递聊天消息")
		return 0, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	want := transfer.CertificateFingerprint()
	for _, pin := range []string{"", want} {
		fp, err := ProbeAddress(context.Background(), srv.Addr(), pin)
		if err != nil || fp != want {
			t.Fatalf("探测应返回实际指纹：%q %v", fp, err)
		}
	}
	wrong := strings.Repeat("0", 64)
	if wrong == want {
		wrong = strings.Repeat("1", 64)
	}
	if fp, err := ProbeAddress(context.Background(), srv.Addr(), wrong); err == nil || fp != "" {
		t.Fatalf("错误的已知指纹应拒绝：%q %v", fp, err)
	}
}

func writeFile(path string, data []byte) error {
	return os.WriteFile(path, data, 0o600)
}

func makeFile(path string, size int64) error {
	f, err := os.Create(path)
	if err != nil {
		return err
	}
	defer func() { _ = f.Close() }()
	return f.Truncate(size)
}
