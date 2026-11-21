package desktop

// 聊天备份 / 恢复的往返与安全闸测试。
// 备份与恢复的对话框分支需要 app，这里直接测 zipChatDir / unzipChatArchive
// 纯函数层；恶意 zip（穿越、盘符、白名单外条目）必须整包拒绝。

import (
	"archive/zip"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/yankdrop/client/internal/chat"
	"github.com/yankdrop/client/internal/logging"
)

func TestChatBackupRoundtrip(t *testing.T) {
	t.Setenv("APPDATA", t.TempDir())
	t.Cleanup(logging.Close)
	src := NewService() // 顺手建出 chat 目录（logging 收尾防 TempDir 清不掉）
	_ = src

	// 种子聊天数据：一条会话历史 + 一份 contacts + 一个附件。
	senderFP := "cccc1cccc1cccc1cccc1cccc1cccc1cccc1cccc1cccc1cccc1cccc1cccc1ccc1"
	if err := chat.AppendMessage(chat.Message{ID: chat.NewMessageID(), Dir: "in",
		Kind: chat.KindText, Text: "备份我", PeerFP: senderFP, TS: time.Now().UnixMilli(), State: "ok"}); err != nil {
		t.Fatalf("种子消息失败：%v", err)
	}
	chat.UpsertContact(senderFP, "备份对象", true)

	root, err := chat.DataDir()
	if err != nil {
		t.Fatalf("chat 目录定位失败：%v", err)
	}
	attDir := filepath.Join(root, "files", fpKey(senderFP))
	if err := os.MkdirAll(attDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(attDir, "pic.png"), []byte("fake-png-bytes"), 0o600); err != nil {
		t.Fatal(err)
	}

	target := filepath.Join(t.TempDir(), "backup.zip")
	res, err := zipChatDir(root, target)
	if err != nil {
		t.Fatalf("备份失败：%v", err)
	}
	if res.FileCount == 0 || res.TotalBytes == 0 {
		t.Fatalf("备份应包含数据：%+v", res)
	}

	// 换一个空目录恢复（模拟新机器），数据应完整回来。
	restoreRoot := filepath.Join(t.TempDir(), "chat")
	if err := os.MkdirAll(restoreRoot, 0o700); err != nil {
		t.Fatal(err)
	}
	got, err := unzipChatArchive(target, restoreRoot)
	if err != nil {
		t.Fatalf("恢复失败：%v", err)
	}
	if got.FileCount != res.FileCount {
		t.Fatalf("恢复条数应一致：%d vs %d", got.FileCount, res.FileCount)
	}
	// 会话历史内容一致。
	hist := filepath.Join(restoreRoot, "history-"+fpKey(senderFP)+".jsonl")
	if _, err := os.Stat(hist); err != nil {
		t.Fatalf("会话历史应被恢复：%v", err)
	}
	att := filepath.Join(restoreRoot, "files", fpKey(senderFP), "pic.png")
	if data, err := os.ReadFile(att); err != nil || string(data) != "fake-png-bytes" {
		t.Fatalf("附件应原样恢复：%v %q", err, data)
	}
}

func TestChatRestoreRejectsBadEntries(t *testing.T) {
	restoreRoot := t.TempDir()

	mk := func(names ...string) string {
		p := filepath.Join(t.TempDir(), "evil.zip")
		f, err := os.Create(p)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = f.Close() }()
		w := zip.NewWriter(f)
		for _, n := range names {
			hw, cerr := w.Create(n)
			if cerr != nil {
				t.Fatal(cerr)
			}
			if _, cerr := hw.Write([]byte("x")); cerr != nil {
				t.Fatal(cerr)
			}
		}
		if err := w.Close(); err != nil {
			t.Fatal(err)
		}
		return p
	}
	cases := []struct {
		name  string
		entry string
	}{
		{"穿越", "contacts.json/../settings.json"},
		{"绝对路径", "/etc/passwd"},
		{"盘符", "C:/yankdrop/settings.json"},
		{"白名单外", "settings.json"},
		{"白名单外可执行", "chat/files/x/mal.exe"},
	}
	for _, c := range cases {
		zipPath := mk(c.entry)
		if _, err := unzipChatArchive(zipPath, restoreRoot); err == nil {
			t.Fatalf("%s：%s 应被拒绝", c.name, c.entry)
		}
	}
	// 正常条目应放行。
	zipPath := mk("contacts.json", "files/abc/pic.png", "history-abc.jsonl")
	if _, err := unzipChatArchive(zipPath, restoreRoot); err != nil {
		t.Fatalf("正常条目应放行：%v", err)
	}
	if _, err := os.Stat(filepath.Join(restoreRoot, "contacts.json")); err != nil {
		t.Fatalf("contacts.json 应被解压：%v", err)
	}
}

func TestChatRestoreKeepsExistingFilesOnCorruptArchive(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "contacts.json"), []byte("original"), 0o600); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "corrupt.zip")
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	w := zip.NewWriter(f)
	entry, err := w.Create("contacts.json")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := entry.Write([]byte("replacement")); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	data[len(data)/2] ^= 0xff
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := unzipChatArchive(path, root); err == nil {
		t.Fatal("CRC 受损备份应被拒绝")
	}
	got, err := os.ReadFile(filepath.Join(root, "contacts.json"))
	if err != nil || string(got) != "original" {
		t.Fatalf("拒绝损坏备份后原文件必须保持不变：%v %q", err, got)
	}
}

func TestChatRestoreRejectsSymlinkComponents(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()
	if err := os.Symlink(outside, filepath.Join(root, "files")); err != nil {
		t.Skipf("当前平台不允许创建符号链接：%v", err)
	}
	path := filepath.Join(t.TempDir(), "link.zip")
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	w := zip.NewWriter(f)
	entry, err := w.Create("files/peer/attachment.bin")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = entry.Write([]byte("data"))
	_ = w.Close()
	_ = f.Close()
	if _, err := unzipChatArchive(path, root); err == nil {
		t.Fatal("符号链接目录应被拒绝")
	}
	if _, err := os.Stat(filepath.Join(outside, "peer", "attachment.bin")); !os.IsNotExist(err) {
		t.Fatalf("解压不能写入符号链接目标：%v", err)
	}
}

func TestChatBackupNameGuards(t *testing.T) {
	bad := []string{"", "a/../b.json", "..\\evil.json", "C:/x.json", strings.Repeat("长", 300) + ".json"}
	for _, n := range bad {
		if err := checkZipEntryName(n); err == nil {
			t.Fatalf("%q 应被拒绝", n)
		}
	}
	good := []string{"contacts.json", "files/a/b.png", "history-abc.jsonl"}
	for _, n := range good {
		if err := checkZipEntryName(n); err != nil {
			t.Fatalf("%q 应放行：%v", n, err)
		}
	}
}
