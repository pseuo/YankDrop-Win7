package desktop

/**
 * 服务层的三个纯逻辑点：设备集合的双向同步、信任白名单、收件清理的边界。
 *
 * 这些函数都不需要 Wails 运行时（emit 在 app==nil 时是空操作），
 * 所以能直接在单测里跑——这正是把「设备过期」这类 bug 钉住的地方。
 */

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/yankdrop/client/internal/discovery"
	"github.com/yankdrop/client/internal/logging"
)

// TestSyncPeersDropsOfflineDevices 锁住「设备只增不删」这个旧 bug。
func TestSyncPeersDropsOfflineDevices(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("APPDATA", tmp)
	t.Setenv("XDG_CONFIG_HOME", tmp)
	// NewService 会经 logging.Init 打开 <tmp>/yankdrop/logs/yankdrop.log；
	// Windows 上不关掉它，t.TempDir 的清理就会失败。
	t.Cleanup(logging.Close)

	s := NewService()
	// 模拟「对方关机了，mDNS 里已经没有它」
	s.peers["192.168.1.9:1234"] = PeerDTO{ID: "192.168.1.9:1234", Name: "已经关机的设备"}

	s.syncPeers(nil)

	if got := s.ListDevices(); len(got) != 0 {
		t.Fatalf("离线设备应被移除，实际仍有 %d 台：%+v", len(got), got)
	}
}

// TestSyncPeersKeepsOnlineDevice 确认不会把在线的误删。
func TestSyncPeersKeepsOnlineDevice(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("APPDATA", tmp)
	t.Setenv("XDG_CONFIG_HOME", tmp)
	// NewService 会经 logging.Init 打开 <tmp>/yankdrop/logs/yankdrop.log；
	// Windows 上不关掉它，t.TempDir 的清理就会失败。
	t.Cleanup(logging.Close)

	s := NewService()
	s.syncPeers([]discovery.Peer{{
		Host: "192.168.1.7", Port: 45888, Name: "前台笔记本",
		Version: discovery.ProtocolVersion, LastSeen: time.Now(),
	}})

	got := s.ListDevices()
	if len(got) != 1 || got[0].Name != "前台笔记本" {
		t.Fatalf("在线设备应保留，实际 %+v", got)
	}
}

// TestTrustedRoundTrip 验证白名单落盘与大小写无关的匹配。
func TestTrustedRoundTrip(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("APPDATA", tmp)
	t.Setenv("XDG_CONFIG_HOME", tmp)
	// NewService 会经 logging.Init 打开 <tmp>/yankdrop/logs/yankdrop.log；
	// Windows 上不关掉它，t.TempDir 的清理就会失败。
	t.Cleanup(logging.Close)

	const fp = "A1B2C3D4E5F60718293A4B5C6D7E8F90"
	if isTrusted(fp) {
		t.Fatalf("初始状态不应信任任何设备")
	}
	if err := addTrusted(fp, "会议室投影"); err != nil {
		t.Fatalf("addTrusted: %v", err)
	}
	if !isTrusted("a1b2c3d4e5f60718293a4b5c6d7e8f90") {
		t.Fatalf("大小写不同也应视为同一台设备")
	}
	list := loadTrusted()
	if len(list) != 1 || list[0].Name != "会议室投影" {
		t.Fatalf("白名单内容不符：%+v", list)
	}
	if err := removeTrusted(fp); err != nil {
		t.Fatalf("removeTrusted: %v", err)
	}
	if isTrusted(fp) {
		t.Fatalf("移除后不应再信任")
	}
}

// TestStartReceiveDoesNotDeadlock 锁住「双击 exe 没反应」那个启动死锁。
//
// 背景：ServiceStartup 在主 goroutine 上自动调用 StartReceive，而它在持有
// s.mu 的情况下取生命周期 ctx。只要「取 ctx」也去锁 s.mu（sync.Mutex 不可
// 重入），启动流程就永久卡在这一步——进程活着、窗口永远不显示、也没有任何
// 报错，用户看到的就是「点了没反应」。
func TestStartReceiveDoesNotDeadlock(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("APPDATA", tmp)
	t.Setenv("XDG_CONFIG_HOME", tmp)
	// NewService 会经 logging.Init 打开 <tmp>/yankdrop/logs/yankdrop.log；
	// Windows 上不关掉它，t.TempDir 的清理就会失败。
	t.Cleanup(logging.Close)

	s := NewService()
	s.settings.ListenPort = 0 // 随机端口，别撞上本机正在跑的实例
	s.settings.DestDir = tmp
	t.Cleanup(s.StopReceive)

	done := make(chan error, 1)
	go func() { done <- s.StartReceive() }()

	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("StartReceive 失败：%v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("StartReceive 3 秒内没有返回：取 ctx 与 s.mu 自死锁，GUI 启动会卡死在这里")
	}
}

// TestStartDiscoveryDoesNotDeadlock 同上，扫描路径也是「持锁取 ctx」。
func TestStartDiscoveryDoesNotDeadlock(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("APPDATA", tmp)
	t.Setenv("XDG_CONFIG_HOME", tmp)
	// NewService 会经 logging.Init 打开 <tmp>/yankdrop/logs/yankdrop.log；
	// Windows 上不关掉它，t.TempDir 的清理就会失败。
	t.Cleanup(logging.Close)

	s := NewService()
	t.Cleanup(s.StopDiscovery)

	done := make(chan error, 1)
	go func() { done <- s.StartDiscovery() }()

	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("StartDiscovery 失败：%v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("StartDiscovery 3 秒内没有返回：取 ctx 与 s.mu 自死锁")
	}
}

// TestWithinDirRejectsEscape 保证清理逻辑不会越出收件目录。
func TestWithinDirRejectsEscape(t *testing.T) {
	root := t.TempDir()
	inside := filepath.Join(root, "sub", "a.txt")
	if !withinDir(root, inside) {
		t.Fatalf("目录内的文件应被接受")
	}
	if withinDir(root, filepath.Join(root, "..", "outside.txt")) {
		t.Fatalf("目录外的路径必须被拒绝")
	}
	if withinDir(root, root) {
		t.Fatalf("目录本身不该被当作待删文件")
	}
	if withinDir("", inside) {
		t.Fatalf("空根目录必须安全失败")
	}
}

// TestCleanupCandidatesIgnoresUnrecordedFiles 确认「没记录过的文件不碰」。
func TestCleanupCandidatesIgnoresUnrecordedFiles(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("APPDATA", tmp)
	t.Setenv("XDG_CONFIG_HOME", tmp)
	// NewService 会经 logging.Init 打开 <tmp>/yankdrop/logs/yankdrop.log；
	// Windows 上不关掉它，t.TempDir 的清理就会失败。
	t.Cleanup(logging.Close)

	dest := t.TempDir()
	// 收件目录里有一个用户自己的文件，但没有历史记录
	own := filepath.Join(dest, "我自己放的.docx")
	if err := os.WriteFile(own, []byte("keep"), 0o644); err != nil {
		t.Fatal(err)
	}

	got := cleanupCandidates(7, dest)
	if len(got) != 0 {
		t.Fatalf("没有历史记录时不应产生清理候选，实际 %+v", got)
	}
	if _, err := os.Stat(own); err != nil {
		t.Fatalf("用户文件被动过：%v", err)
	}
}
