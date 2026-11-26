package webui

// 聊天保留期（第 10 项）的接线测试：PruneBefore 本身在 internal/chat
// 有完整覆盖，这里锁的是「设置 → 清理」这条链路：
//   - 保留期 0 时一轮清理什么都不删；
//   - 保留期 N 天时按 N 天前的 cutoff 删；
//   - 设置能落盘、能读回（LoadConfig 写全读窄是这类字段的经典 bug）；
//   - 非法值被拒。
// 绝不在这里重建 PruneBefore 的语义（那是 chat 包的测试的事）。

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/yankdrop/client/internal/chat"
)

func TestPruneChatOnceNoOpWhenRetentionZero(t *testing.T) {
	_, _ = newTestService(t)
	// newTestService 已 t.Setenv(YANKDROP_CONFIG_DIR, temp)，这里的
	// chat 写入会落到那个临时目录。
	old := chat.Message{ID: "old-1", Dir: "in", Kind: chat.KindText, Text: "很久以前", PeerFP: strings.Repeat("aa", 32), TS: time.Now().AddDate(0, 0, -400).UnixMilli()}
	if err := chat.AppendMessage(old); err != nil {
		t.Fatal(err)
	}
	s := New(Config{DeviceName: "t", DestDir: t.TempDir()})
	if n := s.pruneChatOnce(); n != 0 {
		t.Fatalf("保留期为 0 时不该删任何消息，实际删了 %d", n)
	}
	if got := chat.ThreadConv(strings.Repeat("aa", 32), 0); len(got) != 1 {
		t.Fatalf("消息应保留，实际剩 %d 条", len(got))
	}
}

func TestPruneChatOnceRemovesExpired(t *testing.T) {
	_, _ = newTestService(t)
	peer := strings.Repeat("bb", 32)
	old := chat.Message{ID: "old-2", Dir: "in", Kind: chat.KindText, Text: "老消息", PeerFP: peer, TS: time.Now().AddDate(0, 0, -40).UnixMilli()}
	fresh := chat.Message{ID: "new-2", Dir: "in", Kind: chat.KindText, Text: "新消息", PeerFP: peer, TS: time.Now().UnixMilli()}
	for _, m := range []chat.Message{old, fresh} {
		if err := chat.AppendMessage(m); err != nil {
			t.Fatal(err)
		}
	}
	s := New(Config{DeviceName: "t", DestDir: t.TempDir(), ChatRetentionDays: 30})
	if n := s.pruneChatOnce(); n != 1 {
		t.Fatalf("应删 1 条超期消息，实际 %d", n)
	}
	got := chat.ThreadConv(peer, 0)
	if len(got) != 1 || got[0].ID != "new-2" {
		t.Fatalf("保留的应是新消息，实际 %+v", got)
	}
}

// TestPruneChatNeverDeletesUserOriginals 是 chat 包红线的接线版：
// 出站消息的 Path 指向用户原件（不在 chat/files/ 下），清理必须不碰它。
func TestPruneChatNeverDeletesUserOriginals(t *testing.T) {
	_, _ = newTestService(t)
	peer := strings.Repeat("cc", 32)
	original := filepath.Join(t.TempDir(), "用户原件.txt")
	if err := os.WriteFile(original, []byte("不要删我"), 0o600); err != nil {
		t.Fatal(err)
	}
	// 把 mtime 也做旧，确保「文件自身超期」这条闸也放行——真正挡住它的
	// 只能是「路径不在 files/ 子树」。
	oldTime := time.Now().AddDate(0, 0, -400)
	if err := os.Chtimes(original, oldTime, oldTime); err != nil {
		t.Fatal(err)
	}
	m := chat.Message{
		ID: "out-1", Dir: "out", Kind: chat.KindFile, Name: "用户原件.txt",
		PeerFP: peer, Path: original, TS: oldTime.UnixMilli(),
	}
	if err := chat.AppendMessage(m); err != nil {
		t.Fatal(err)
	}
	s := New(Config{DeviceName: "t", DestDir: t.TempDir(), ChatRetentionDays: 7})
	s.pruneChatOnce()
	if _, err := os.Stat(original); err != nil {
		t.Fatalf("用户原件被删了：%v", err)
	}
}

func TestChatRetentionSettingsPersist(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("YANKDROP_CONFIG_DIR", dir)
	cfg := LoadConfig()
	cfg.ChatRetentionDays = 45
	if err := SaveConfig(cfg); err != nil {
		t.Fatal(err)
	}
	if got := LoadConfig().ChatRetentionDays; got != 45 {
		t.Fatalf("保留期读回 = %d, want 45", got)
	}
	// 0 也要能落得住（从 45 改回永久保留）。
	cfg.ChatRetentionDays = 0
	if err := SaveConfig(cfg); err != nil {
		t.Fatal(err)
	}
	if got := LoadConfig().ChatRetentionDays; got != 0 {
		t.Fatalf("清空后读回 = %d, want 0", got)
	}
}

func TestChatRetentionOutOfRangeIsIgnoredOnLoad(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("YANKDROP_CONFIG_DIR", dir)
	// 手改配置文件塞一个荒唐值：读回应回落 0（永久保留），
	// 而不是让界面显示「保留 999999 天」。
	body := `{"chatRetentionDays": 999999}`
	if err := os.WriteFile(filepath.Join(dir, "ui-settings.json"), []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := LoadConfig().ChatRetentionDays; got != 0 {
		t.Fatalf("超范围值应回落 0，实际 %d", got)
	}
}

func TestChatRetentionRejectsInvalidInput(t *testing.T) {
	_, h := newTestService(t)
	for _, days := range []int{-1, maxChatRetentionDays + 1} {
		r := postJSON(t, h, "/api/settings", map[string]any{"chatRetentionDays": days})
		if r.Code != 400 {
			t.Fatalf("chatRetentionDays=%d 应被拒，状态 = %d", days, r.Code)
		}
	}
	r := postJSON(t, h, "/api/settings", map[string]any{"chatRetentionDays": 30})
	if r.Code != 200 {
		t.Fatalf("合法保留期被拒：%d %s", r.Code, r.Body.String())
	}
}

func TestChatRetentionExposedInState(t *testing.T) {
	s, h := newTestService(t)
	s.mu.Lock()
	s.cfg.ChatRetentionDays = 14
	s.mu.Unlock()
	r := get(t, h, "/api/state")
	if !strings.Contains(r.Body.String(), `"chatRetentionDays":14`) {
		t.Fatalf("state 里应带 chatRetentionDays：%s", r.Body.String())
	}
}
