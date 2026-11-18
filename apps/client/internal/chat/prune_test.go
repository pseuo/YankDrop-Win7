package chat

// 保留期清理的单测。三个易错点各钉一条：
//  1. 出站消息的 Path 是用户原件——绝不能被清掉；
//  2. 附件引用是**全量**判定（别的会话还在引用就不能删）；
//  3. 新落的附件（mtime 在 cutoff 之后）即使消息已超期也不删——
//     大文件按需拉取的场景里文件可能比消息年轻。

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

// setupChatDir 把数据根目录指到临时目录，返回 chat/ 数据目录本身。
// YANKDROP_CONFIG_DIR 指向的目录**就是** yankdrop 数据目录（config.Dir 原样返回）。
func setupChatDir(t *testing.T) string {
	t.Helper()
	base := t.TempDir()
	t.Setenv("YANKDROP_CONFIG_DIR", base)
	root := filepath.Join(base, "chat")
	if err := os.MkdirAll(root, 0o700); err != nil {
		t.Fatal(err)
	}
	return root
}

func TestPruneBeforeRemovesOldMessagesKeepsReferencedFiles(t *testing.T) {
	root := setupChatDir(t)
	now := time.Now()
	old := now.AddDate(0, 0, -90)
	newTs := now.Add(-time.Hour)

	// 老消息带附件（files/ 子树内），新消息引用同一个文件——不能删
	att := filepath.Join(root, "files", "aabb", "photo.png")
	if err := os.MkdirAll(filepath.Dir(att), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(att, []byte("img"), 0o600); err != nil {
		t.Fatal(err)
	}
	oldMsg := Message{ID: "old1", Kind: KindImage, PeerFP: "aabb", TS: old.UnixMilli(), Path: att}
	newMsg := Message{ID: "new1", Kind: KindImage, PeerFP: "aabb", TS: newTs.UnixMilli(), Path: att}
	if err := AppendMessage(oldMsg); err != nil {
		t.Fatal(err)
	}
	if err := AppendMessage(newMsg); err != nil {
		t.Fatal(err)
	}

	msgs, files, err := PruneBefore(now.AddDate(0, 0, -30))
	if err != nil {
		t.Fatalf("PruneBefore: %v", err)
	}
	if msgs != 1 || files != 0 {
		t.Fatalf("应裁掉 1 条消息、0 个附件（文件仍被新消息引用），得到 %d/%d", msgs, files)
	}
	if _, err := os.Stat(att); err != nil {
		t.Fatalf("被保留消息引用的附件不能删: %v", err)
	}
	if len(Thread("aabb", 10)) != 1 {
		t.Fatalf("会话应只剩 1 条消息")
	}
}

func TestPruneBeforeRemovesOrphanAgedFilesOnly(t *testing.T) {
	root := setupChatDir(t)
	now := time.Now()

	orphan := filepath.Join(root, "files", "ccdd", "old.bin")
	if err := os.MkdirAll(filepath.Dir(orphan), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(orphan, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	// 把 mtime 拨到 cutoff 之前
	stale := now.AddDate(0, 0, -60)
	if err := os.Chtimes(orphan, stale, stale); err != nil {
		t.Fatal(err)
	}
	fresh := filepath.Join(root, "files", "ccdd", "fresh.bin")
	if err := os.WriteFile(fresh, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}

	// 会话里只有一条超期消息（引用 orphan）；fresh 无引用但足够新
	msg := Message{ID: "m1", Kind: KindFile, PeerFP: "ccdd", TS: stale.UnixMilli(), Path: orphan}
	if err := AppendMessage(msg); err != nil {
		t.Fatal(err)
	}

	msgs, files, err := PruneBefore(now.AddDate(0, 0, -30))
	if err != nil {
		t.Fatalf("PruneBefore: %v", err)
	}
	if msgs != 1 || files != 1 {
		t.Fatalf("应裁掉 1 条消息 + 1 个超期孤儿附件，得到 %d/%d", msgs, files)
	}
	if _, err := os.Stat(orphan); !os.IsNotExist(err) {
		t.Fatalf("超期孤儿附件应被删除")
	}
	if _, err := os.Stat(fresh); err != nil {
		t.Fatalf("新附件即使无引用也不删（mtime 晚于 cutoff）: %v", err)
	}
}

func TestPruneBeforeNeverTouchesUserOriginals(t *testing.T) {
	setupChatDir(t)
	now := time.Now()

	// 出站消息的 Path 指向用户目录下的原件——不在 chat/ 里，绝不能删
	original := filepath.Join(t.TempDir(), "report.docx")
	if err := os.WriteFile(original, []byte("doc"), 0o600); err != nil {
		t.Fatal(err)
	}
	stale := now.AddDate(0, 0, -90)
	msg := Message{ID: "m1", Kind: KindFile, Dir: "out", PeerFP: "eeff", TS: stale.UnixMilli(), Path: original}
	if err := AppendMessage(msg); err != nil {
		t.Fatal(err)
	}
	if _, _, err := PruneBefore(now.AddDate(0, 0, -30)); err != nil {
		t.Fatalf("PruneBefore: %v", err)
	}
	if _, err := os.Stat(original); err != nil {
		t.Fatalf("用户原件绝不能被清理程序碰: %v", err)
	}
}

func TestPruneBeforeEmptyChatDir(t *testing.T) {
	setupChatDir(t)
	msgs, files, err := PruneBefore(time.Now())
	if err != nil || msgs != 0 || files != 0 {
		t.Fatalf("空 chat 目录应无事可做，得到 %d/%d, err=%v", msgs, files, err)
	}
}
