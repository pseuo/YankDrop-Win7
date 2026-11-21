package desktop

// 网盘的服务层测试：设置读写回、生命周期、与令牌轮换。
//
// 不需要 Wails 运行时（emit 在 app==nil 时是空操作）；StartDrive 会真的
// 起一个只听回环/私网的 HTTP 服务，测完必须停掉释放端口。

import (
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/yankdrop/client/internal/chat"
	"github.com/yankdrop/client/internal/logging"
)

// newDriveTestService 造一个配置目录被隔离的 Service（惯例同 service_test.go）。
func newDriveTestService(t *testing.T) *Service {
	t.Helper()
	tmp := t.TempDir()
	t.Setenv("APPDATA", tmp)
	t.Setenv("XDG_CONFIG_HOME", tmp)
	// NewService 会经 logging.Init 打开日志文件；Windows 上不关掉它，
	// t.TempDir 的清理就会失败。
	t.Cleanup(logging.Close)
	return NewService()
}

// TestDriveSettingsRoundTrip 锁住「键存在才覆盖」的读回语义：
// 上传口令与共享目录是本机秘密/路径，落盘后重启必须原样回来。
func TestDriveSettingsRoundTrip(t *testing.T) {
	s := newDriveTestService(t)
	root := t.TempDir()

	v := s.GetSettings()
	v.DriveEnabled = true
	v.DrivePort = 0
	v.DriveDir = root
	v.DriveUploadPass = "open-sesame"
	if err := s.SetSettings(v); err != nil {
		t.Fatalf("保存设置失败：%v", err)
	}

	// 直接读盘验证（不经 GetSettings，模拟下次启动的 loadSettings）。
	disk := loadSettings()
	if !disk.DriveEnabled {
		t.Fatal("driveEnabled 应落盘为 true")
	}
	if disk.DriveDir != root {
		t.Fatalf("driveDir 应为 %q，实际 %q", root, disk.DriveDir)
	}
	if disk.DriveUploadPass != "open-sesame" {
		t.Fatalf("上传口令应原样落盘，实际 %q", disk.DriveUploadPass)
	}

	// 相对路径的目录在下次读取时会被丢弃（宁可当没设过，也不共享错目录）。
	v2 := s.GetSettings()
	v2.DriveDir = "relative/path"
	if err := s.SetSettings(v2); err == nil {
		t.Fatal("相对路径的网盘目录应被拒绝")
	}
}

// TestDriveLifecycle 走一遍开→状态→HTTP 可达→关的全流程。
func TestDriveLifecycle(t *testing.T) {
	s := newDriveTestService(t)
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "hello.txt"), []byte("hi"), 0o600); err != nil {
		t.Fatal(err)
	}

	// 没选目录时开启必须被拒（drive-no-dir），不能起一个空网盘。
	s.mu.Lock()
	s.settings.DriveDir = ""
	s.mu.Unlock()
	if _, err := s.StartDrive(); err == nil {
		t.Fatal("未设置目录时 StartDrive 应失败")
	}

	s.mu.Lock()
	s.settings.DriveDir = root
	s.settings.DriveUploadPass = "test-pass"
	s.mu.Unlock()

	st, err := s.StartDrive()
	if err != nil {
		t.Fatalf("StartDrive 失败：%v", err)
	}
	if !st.Active || st.URL == "" || st.Token == "" {
		t.Fatalf("状态不对：%+v", st)
	}
	if !st.UploadEnabled {
		t.Fatal("设置了口令后状态应报告 uploadEnabled")
	}
	if !strings.Contains(st.URL, "t=") {
		t.Fatalf("URL 应带一次性令牌：%q", st.URL)
	}
	defer func() { _ = s.StopDrive() }()

	// 直连客户端：禁掉代理环境变量；地址用显式回环——沙箱/企业代理会
	// 截走对 LAN IP 的请求并改写 URL，那是环境不是被测代码。
	client := &http.Client{Transport: &http.Transport{Proxy: nil}}
	base := fmt.Sprintf("http://127.0.0.1:%d", st.Port)

	// 本机（回环）带令牌访问 /api/info 应 200——守卫放行回环是为自测留的口。
	req, err := http.NewRequest(http.MethodGet, base+"/api/info?t="+st.Token, nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("请求网盘页面失败：%v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("带令牌访问应 200，实际 %d", resp.StatusCode)
	}

	// 再来一次 ?t= 已被兑换，同一链接第二次必须 403（一次性语义）。
	req2, _ := http.NewRequest(http.MethodGet, base+"/api/info?t="+st.Token, nil)
	resp2, err := client.Do(req2)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp2.Body.Close()
	if resp2.StatusCode != http.StatusForbidden {
		t.Fatalf("二次使用同一令牌链接应 403，实际 %d", resp2.StatusCode)
	}

	// 停服后 GetDrive 报非激活，令牌状态清空。
	if err := s.StopDrive(); err != nil {
		t.Fatalf("StopDrive 失败：%v", err)
	}
	if got := s.GetDrive(); got.Active {
		t.Fatal("停服后状态不应是 active")
	}
}

func TestChatCopyAttachmentToDrive(t *testing.T) {
	s := newDriveTestService(t)
	root := t.TempDir()
	s.mu.Lock()
	s.settings.DriveDir = root
	s.mu.Unlock()

	if _, err := s.ChatCopyAttachmentToDrive(filepath.Join(t.TempDir(), "outside.txt")); err == nil {
		t.Fatal("网盘关闭时应拒绝复制")
	}

	t.Setenv("YANKDROP_CONFIG_DIR", t.TempDir())
	attachmentDir, err := chat.DataDir()
	if err != nil {
		t.Fatal(err)
	}
	attachmentDir = filepath.Join(attachmentDir, "files", "aabbcc")
	if err := os.MkdirAll(attachmentDir, 0o700); err != nil {
		t.Fatal(err)
	}
	source := filepath.Join(attachmentDir, "report.txt")
	if err := os.WriteFile(source, []byte("chat attachment"), 0o600); err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(t.TempDir(), "outside.txt")
	if _, err := s.ChatCopyAttachmentToDrive(outside); err == nil {
		t.Fatal("聊天附件目录外路径应被拒绝")
	}

	if _, err := s.StartDrive(); err != nil {
		t.Fatalf("启动网盘失败：%v", err)
	}
	defer func() { _ = s.StopDrive() }()
	if err := os.WriteFile(filepath.Join(root, "report.txt"), []byte("keep existing"), 0o600); err != nil {
		t.Fatal(err)
	}
	copied, err := s.ChatCopyAttachmentToDrive(source)
	if err != nil {
		t.Fatalf("复制附件失败：%v", err)
	}
	if filepath.Base(copied) != "report (1).txt" {
		t.Fatalf("同名文件应生成不覆盖副本，得到 %q", copied)
	}
	got, err := os.ReadFile(copied)
	if err != nil || string(got) != "chat attachment" {
		t.Fatalf("复制内容不符：%q, %v", got, err)
	}
	original, err := os.ReadFile(filepath.Join(root, "report.txt"))
	if err != nil || string(original) != "keep existing" {
		t.Fatalf("已有网盘文件被改变：%q, %v", original, err)
	}
}

// TestDriveRotateToken 轮换令牌：新令牌 ≠ 旧令牌，服务保持激活。
func TestDriveDurationTTL(t *testing.T) {
	if got := driveTTLForMode("30m"); got != 30*time.Minute {
		t.Fatalf("30m TTL = %s", got)
	}
	if got := driveTTLForMode("2h"); got != 2*time.Hour {
		t.Fatalf("2h TTL = %s", got)
	}
	today := driveTTLForMode("today")
	if today <= 0 || today > 24*time.Hour {
		t.Fatalf("today TTL out of range: %s", today)
	}
	if got := driveTTLForMode("7d"); got != driveTokenTTL {
		t.Fatalf("7d TTL = %s", got)
	}
	if validDriveDuration("forever") {
		t.Fatal("unknown duration should be invalid")
	}
}

func TestDriveRotateToken(t *testing.T) {
	s := newDriveTestService(t)
	root := t.TempDir()
	s.mu.Lock()
	s.settings.DriveDir = root
	s.mu.Unlock()

	st, err := s.StartDrive()
	if err != nil {
		t.Fatalf("StartDrive 失败：%v", err)
	}
	defer func() { _ = s.StopDrive() }()

	// 轮换会先 StopDrive（落盘 DriveEnabled=false）再以「开着」重启。
	st2, err := s.RotateDriveToken()
	if err != nil {
		t.Fatalf("RotateDriveToken 失败：%v", err)
	}
	if !st2.Active {
		t.Fatal("轮换后应保持激活")
	}
	if st2.Token == st.Token || st2.URL == st.URL {
		t.Fatal("轮换后令牌与 URL 都必须变化")
	}
	if st2.ExpiresAt <= time.Now().Unix() {
		t.Fatal("新令牌的过期时间应指向未来")
	}
}
