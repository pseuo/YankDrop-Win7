package desktop

// 聊天图片链路（截图 / 粘贴图片）的回归测试。
//
// 这两条链路踩过的同一个坑：自动生成的文件名里带了本地化时刻的冒号
// （「11/18 14:33:32」），Windows 直接拒绝创建文件，用户看到的是
// 「文件名语法不正确」，截图与粘贴**两条链路同时失效**。
// 修复落在 safeFileNameExt（统一洗名字）与 shotFileName / 前端拼名
// （一律用短横线分隔时刻）。这里的用例把那条链路钉死，防止再退化。

import (
	"bytes"
	"encoding/base64"
	"fmt"
	"image/png"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/yankdrop/client/internal/chat"
	"github.com/yankdrop/client/internal/transfer"
)

// png1x1 是真实的 1×1 PNG：DetectContentType 靠字节头认类型，
// 拿假字节会被判成 application/octet-stream，扩展名也就跟着错。
const png1x1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="

// windowsIllegal 是 Windows 文件名里绝对不能出现的字符。
var windowsIllegal = []string{":", "*", "?", `"`, "<", ">", "|", "/", `\`}

// assertWindowsSafeName 断言文件名能安全落盘（不被系统拒绝）。
func assertWindowsSafeName(t *testing.T, name string) {
	t.Helper()
	for _, bad := range windowsIllegal {
		if strings.Contains(name, bad) {
			t.Fatalf("文件名 %q 含 Windows 非法字符 %q", name, bad)
		}
	}
	if strings.HasSuffix(name, ".") || strings.HasSuffix(name, " ") {
		t.Fatalf("文件名 %q 以点或空格结尾，Windows 会悄悄剥掉", name)
	}
}

// TestChatCaptureScreenshotProducesLoadablePNG 截图必须真的产出一张可读的 PNG。
//
// 这条链路此前**完全没有测试覆盖**，而它恰恰是最容易整条坏掉的一环：
// 抓屏、拼多屏、编码 PNG、落盘，任何一步失败都是「用户点一下没反应」。
func TestChatCaptureScreenshotProducesLoadablePNG(t *testing.T) {
	s := &Service{}

	shot, err := s.ChatCaptureScreenshot(false)
	if err != nil {
		t.Fatalf("截图应成功：%v", err)
	}
	defer func() { _ = os.Remove(shot.Path) }()

	if shot == nil || shot.Path == "" {
		t.Fatal("截图应返回文件路径")
	}
	assertWindowsSafeName(t, shot.Name)

	data, err := os.ReadFile(shot.Path)
	if err != nil {
		t.Fatalf("截图文件应真实落盘：%v", err)
	}
	if len(data) == 0 {
		t.Fatal("截图文件不应为空")
	}
	if !bytes.HasPrefix(data, []byte("\x89PNG\r\n\x1a\n")) {
		t.Fatal("截图内容应是 PNG")
	}
	if int64(len(data)) != shot.Size {
		t.Fatalf("返回的大小 %d 与实际 %d 不一致", shot.Size, len(data))
	}
	// 框选层要靠原始尺寸把屏幕上的选框换算成图片像素，尺寸必须给对。
	if shot.Width <= 0 || shot.Height <= 0 {
		t.Fatalf("截图应带像素尺寸，得到 %dx%d", shot.Width, shot.Height)
	}

	// ChatSend 就是靠这个名字算 MIME 的——算错的话接收端只能靠内容猜类型。
	if got := mimeFromName(shot.Name); got != "image/png" {
		t.Fatalf("截图的 MIME 应为 image/png，得到 %q", got)
	}
}

// TestChatCaptureScreenshotHideSelf 隐藏本窗口的模式下也要出图。
//
// 单测里没有挂窗口，hideSelfWindow 会退化成空操作——
// 真实窗口的行为只能靠手动点一次验证，但「传 true 不至于失败」这条要守住。
func TestChatCaptureScreenshotHideSelf(t *testing.T) {
	s := &Service{}

	shot, err := s.ChatCaptureScreenshot(true)
	if err != nil {
		t.Fatalf("隐藏本窗口后截图仍应成功：%v", err)
	}
	defer func() { _ = os.Remove(shot.Path) }()

	if shot.Path == "" || shot.Width <= 0 {
		t.Fatalf("隐藏模式应照常返回截图：%+v", shot)
	}
}

// TestChatReadShot 框选层要能把截图读出来显示。
func TestChatReadShot(t *testing.T) {
	s := &Service{}

	shot, err := s.ChatCaptureScreenshot(false)
	if err != nil {
		t.Fatalf("截图应成功：%v", err)
	}
	defer func() { _ = os.Remove(shot.Path) }()

	data, err := s.ChatReadShot(shot.Path)
	if err != nil {
		t.Fatalf("读截图应成功：%v", err)
	}
	raw, err := base64.StdEncoding.DecodeString(data.B64)
	if err != nil {
		t.Fatalf("base64 应可解码：%v", err)
	}
	if !bytes.HasPrefix(raw, []byte("\x89PNG\r\n\x1a\n")) {
		t.Fatal("读出来的应是 PNG")
	}
	if data.Mime != "image/png" {
		t.Fatalf("MIME 应为 image/png，得到 %q", data.Mime)
	}
}

// TestChatReadShotRejectsOutsidePath 只允许读截图暂存目录里的文件。
//
// 前端传进来的是路径，不设闸等于让它读任意文件。
func TestChatReadShotRejectsOutsidePath(t *testing.T) {
	s := &Service{}
	if _, err := s.ChatReadShot(filepath.Join(os.TempDir(), "not-a-shot.png")); err == nil {
		t.Fatal("暂存目录之外的文件应被拒绝")
	}
}

// TestChatCropShot 区域框选：裁出来的图尺寸要对，像素要对得上。
func TestChatCropShot(t *testing.T) {
	s := &Service{}

	shot, err := s.ChatCaptureScreenshot(false)
	if err != nil {
		t.Fatalf("截图应成功：%v", err)
	}
	defer func() { _ = os.Remove(shot.Path) }()

	// 裁一小块：宁可往里缩，也不要越界（越界会被夹，不该走到这）。
	cw, ch := 100, 80
	if shot.Width < cw || shot.Height < ch {
		t.Skipf("屏幕太小，裁不了 %dx%d", cw, ch)
	}
	cropped, err := s.ChatCropShot(shot.Path, 10, 20, cw, ch)
	if err != nil {
		t.Fatalf("裁剪应成功：%v", err)
	}
	defer func() { _ = os.Remove(cropped.Path) }()

	if cropped.Width != cw || cropped.Height != ch {
		t.Fatalf("裁剪尺寸应为 %dx%d，得到 %dx%d", cw, ch, cropped.Width, cropped.Height)
	}

	// 裁出来的必须是真 PNG，且尺寸与声明一致。
	fh, err := os.Open(cropped.Path)
	if err != nil {
		t.Fatalf("打开裁剪结果失败：%v", err)
	}
	defer func() { _ = fh.Close() }()
	img, err := png.Decode(fh)
	if err != nil {
		t.Fatalf("裁剪结果应是合法 PNG：%v", err)
	}
	if img.Bounds().Dx() != cw || img.Bounds().Dy() != ch {
		t.Fatalf("裁剪结果的像素尺寸应为 %dx%d，得到 %dx%d", cw, ch, img.Bounds().Dx(), img.Bounds().Dy())
	}
}

// TestChatCropShotClampsOutOfBounds 选区拖出边界时要夹住，不能整张图崩掉。
func TestChatCropShotClampsOutOfBounds(t *testing.T) {
	s := &Service{}

	shot, err := s.ChatCaptureScreenshot(false)
	if err != nil {
		t.Fatalf("截图应成功：%v", err)
	}
	defer func() { _ = os.Remove(shot.Path) }()

	// 故意越界：x/y 为负、宽高超出图片。
	cropped, err := s.ChatCropShot(shot.Path, -50, -30, shot.Width+9999, shot.Height+9999)
	if err != nil {
		t.Fatalf("越界选区应被夹住而不是报错：%v", err)
	}
	defer func() { _ = os.Remove(cropped.Path) }()

	if cropped.Width != shot.Width || cropped.Height != shot.Height {
		t.Fatalf("夹住后应等于整图 %dx%d，得到 %dx%d", shot.Width, shot.Height, cropped.Width, cropped.Height)
	}
}

// TestChatCropShotRejectsOutsidePath 裁剪同样只能动暂存目录里的文件。
func TestChatCropShotRejectsOutsidePath(t *testing.T) {
	s := &Service{}
	if _, err := s.ChatCropShot(filepath.Join(os.TempDir(), "not-a-shot.png"), 0, 0, 10, 10); err == nil {
		t.Fatal("暂存目录之外的文件应被拒绝")
	}
}

// TestChatCaptureScreenshotTwiceNotOverwrite 连拍两张不能互相覆盖。
func TestChatCaptureScreenshotTwiceNotOverwrite(t *testing.T) {
	s := &Service{}

	a, err := s.ChatCaptureScreenshot(false)
	if err != nil {
		t.Fatalf("第一次截图应成功：%v", err)
	}
	defer func() { _ = os.Remove(a.Path) }()

	b, err := s.ChatCaptureScreenshot(false)
	if err != nil {
		t.Fatalf("第二次截图应成功：%v", err)
	}
	defer func() { _ = os.Remove(b.Path) }()

	if a.Path == b.Path {
		t.Fatalf("两次截图应落到不同文件：%q", a.Path)
	}
}

// TestSaveImageFileSanitizesName 粘贴图片：名字带冒号也要能落盘。
//
// 这是「截图与粘贴同时坏掉」那个故障的另一半：前端拼的名字带冒号。
func TestSaveImageFileSanitizesName(t *testing.T) {
	s := &Service{}

	dto, err := s.SaveImageFile("截图 11-18 14:33:32.png", base64.StdEncoding.EncodeToString([]byte(png1x1)))
	if err != nil {
		t.Fatalf("带冒号的名字应能落盘：%v", err)
	}
	defer func() { _ = os.Remove(dto.Path) }()

	assertWindowsSafeName(t, dto.Name)
	if _, err := os.Stat(dto.Path); err != nil {
		t.Fatalf("文件应真实落盘：%v", err)
	}
	if got := mimeFromName(dto.Name); got != "image/png" {
		t.Fatalf("粘贴图片的 MIME 应为 image/png，得到 %q", got)
	}
}

// TestChatImageSendRoundtrip 完整走一遍用户场景：
// 粘贴图片 → 落盘 → 作为图片消息发出 → 对端收到并落盘 → 字节一致。
func TestChatImageSendRoundtrip(t *testing.T) {
	receiver := NewService()
	sender := NewService()
	receiver.startChatServer()
	defer receiver.stopChatServer()
	if receiver.chatPort == 0 {
		t.Fatal("聊天端口未分配")
	}

	fp := strings.ToLower(transfer.CertificateFingerprint())
	addr := fmt.Sprintf("127.0.0.1:%d", receiver.chatPort)

	if _, err := sender.ChatAddContact(fp, "接收机"); err != nil {
		t.Fatalf("加好友失败：%v", err)
	}

	// ① 粘贴图片落盘（带冒号的历史故障名）
	src, err := sender.SaveImageFile("截图 11-18 14:33:32.png", base64.StdEncoding.EncodeToString([]byte(png1x1)))
	if err != nil {
		t.Fatalf("粘贴图片落盘失败：%v", err)
	}
	defer func() { _ = os.Remove(src.Path) }()

	// ② 作为图片消息发出
	m, err := sender.ChatSend(fp, addr, "image", "", src.Path, "")
	if err != nil {
		t.Fatalf("图片消息发送报错：%v", err)
	}
	if m == nil || m.State != "ok" {
		t.Fatalf("图片应送达：%+v", m)
	}
	if m.Kind != chat.KindImage {
		t.Fatalf("消息类型应为 image，得到 %q", m.Kind)
	}

	// 发送方自己那条也要能显示：附件必须已复制进聊天存档，
	// 否则路径还指向临时文件，而 ChatReadAttachment 只放行聊天附件目录——
	// 结果就是发送方这边一张裂图、「打开 / 定位」也被同一道闸挡住。
	if _, err := sender.ChatReadAttachment(m.Path); err != nil {
		t.Fatalf("发送方应能读到自己发出的附件（路径应已归档）：%v", err)
	}

	// ③ 对端收到图片消息并落盘
	deadline := time.Now().Add(3 * time.Second)
	var got *chat.Message
	for time.Now().Before(deadline) {
		for _, msg := range chat.Thread(fp, 100) {
			if msg.Dir == "in" && msg.Kind == chat.KindImage && msg.Name == src.Name {
				got = &msg
				break
			}
		}
		if got != nil {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if got == nil {
		t.Fatal("接收侧应落库这条图片消息")
	}
	if got.Path == "" {
		t.Fatal("接收侧应保存附件路径")
	}

	// ④ 字节必须一致：图片最容易在这里被截断或错位
	want, err := os.ReadFile(src.Path)
	if err != nil {
		t.Fatalf("读源文件失败：%v", err)
	}
	have, err := os.ReadFile(got.Path)
	if err != nil {
		t.Fatalf("读接收侧附件失败：%v", err)
	}
	if !bytes.Equal(want, have) {
		t.Fatalf("图片字节不一致：源 %d 字节，收到 %d 字节", len(want), len(have))
	}
}
