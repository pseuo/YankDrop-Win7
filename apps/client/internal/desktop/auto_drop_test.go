package desktop

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestAutoDropSnapshotAndStability(t *testing.T) {
	dir := t.TempDir()
	existing := filepath.Join(dir, "existing.txt")
	if err := os.WriteFile(existing, []byte("old"), 0o600); err != nil {
		t.Fatal(err)
	}
	known, err := snapshotAutoDrop(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(dir, "nested"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "nested", "ignored"), []byte("nested"), 0o600); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "new.txt")
	if err := os.WriteFile(path, []byte("new"), 0o600); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < autoDropStableChecks-1; i++ {
		ready, err := scanAutoDrop(dir, known)
		if err != nil || len(ready) != 0 {
			t.Fatalf("文件未稳定时不应发送: %v %v", ready, err)
		}
	}
	if err := os.WriteFile(path, []byte("still writing"), 0o600); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < autoDropStableChecks; i++ {
		ready, err := scanAutoDrop(dir, known)
		if err != nil {
			t.Fatal(err)
		}
		if i < autoDropStableChecks-1 && len(ready) != 0 {
			t.Fatal("写入后应重新等待稳定")
		}
		if i == autoDropStableChecks-1 && (len(ready) != 1 || ready[0].Path != path) {
			t.Fatalf("只应发送新文件: %v", ready)
		}
	}
	known[path].sent = true
	ready, err := scanAutoDrop(dir, known)
	if err != nil || len(ready) != 0 {
		t.Fatalf("已发和启动前文件不应重复: %v %v", ready, err)
	}
}

func TestAutoDropStartStopAndTrust(t *testing.T) {
	t.Setenv("YANKDROP_CONFIG_DIR", t.TempDir())
	folder, inbox := t.TempDir(), t.TempDir()
	s := &Service{settings: defaultSettings(), peers: map[string]PeerDTO{}}
	s.settings.DestDir = inbox
	fp, addr := strings.Repeat("a", 64), "127.0.0.1:12345"
	if err := s.StartAutoDrop(folder, addr, fp); err == nil {
		t.Fatal("未信任设备不能自动投递")
	}
	if err := addTrusted(fp, "test"); err != nil {
		t.Fatal(err)
	}
	s.peers[addr] = PeerDTO{Fingerprint: fp, Compatible: true}
	if err := s.StartAutoDrop(inbox, addr, fp); err == nil {
		t.Fatal("收件目录不能同时监听")
	}
	if err := s.StartAutoDrop(folder, addr, fp); err != nil {
		t.Fatal(err)
	}
	s.mu.Lock()
	done := s.autoDropDone
	s.mu.Unlock()
	if !s.GetAutoDrop().Active {
		t.Fatal("启动状态未更新")
	}
	if err := s.StartAutoDrop(folder, addr, fp); err == nil {
		t.Fatal("不能同时启动第二个监听")
	}
	s.StopAutoDrop()
	select {
	case <-done:
	default:
		t.Fatal("停止后工作循环必须退出")
	}
	if s.GetAutoDrop().Active {
		t.Fatal("停止状态未更新")
	}
	s.StopAutoDrop()
}
