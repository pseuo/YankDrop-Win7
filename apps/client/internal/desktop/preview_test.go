package desktop

import (
	"encoding/base64"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestReadReceivedAttachmentRequiresSuccessfulReceivedHistory(t *testing.T) {
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	t.Setenv("APPDATA", t.TempDir())

	dest := t.TempDir()
	file := filepath.Join(dest, "image.png")
	png := []byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a, 0x00}
	if err := os.WriteFile(file, png, 0o600); err != nil {
		t.Fatal(err)
	}

	if _, err := (&Service{}).ReadReceivedAttachment(file); err == nil {
		t.Fatal("未记录的本机文件不可预览")
	}
	if err := appendHistory(HistoryDTO{Direction: "recv", OK: false, Dest: dest, Paths: []string{file}}); err != nil {
		t.Fatal(err)
	}
	if _, err := (&Service{}).ReadReceivedAttachment(file); err == nil {
		t.Fatal("失败收件记录不可授权预览")
	}
	if err := appendHistory(HistoryDTO{Direction: "recv", OK: true, Dest: dest, Paths: []string{file}}); err != nil {
		t.Fatal(err)
	}

	got, err := (&Service{}).ReadReceivedAttachment(file)
	if err != nil {
		t.Fatalf("成功收件的 PNG 应可预览：%v", err)
	}
	if got.Mime != "image/png" || got.B64 != base64.StdEncoding.EncodeToString(png) {
		t.Fatalf("返回内容不匹配：mime=%q", got.Mime)
	}
}

func TestReadReceivedAttachmentRejectsUnsupportedOrMismatchedContent(t *testing.T) {
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	t.Setenv("APPDATA", t.TempDir())
	dest := t.TempDir()

	cases := []struct {
		name string
		data []byte
	}{
		{"script.svg", []byte("<svg/>")},
		{"fake.pdf", []byte("not a pdf")},
		{"fake.mp4", []byte("not a video")},
		{"fake.mp3", []byte("not audio")},
	}
	for _, tc := range cases {
		file := filepath.Join(dest, tc.name)
		if err := os.WriteFile(file, tc.data, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := appendHistory(HistoryDTO{Direction: "recv", OK: true, Dest: dest, Paths: []string{file}}); err != nil {
			t.Fatal(err)
		}
		if _, err := (&Service{}).ReadReceivedAttachment(file); err == nil {
			t.Errorf("%s 应被拒绝", tc.name)
		}
	}
}

func TestReadReceivedAttachmentSupportsAudioAndVideoSignatures(t *testing.T) {
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	t.Setenv("APPDATA", t.TempDir())
	dest := t.TempDir()
	cases := []struct {
		name string
		data []byte
		mime string
	}{
		{"clip.mp4", []byte{0, 0, 0, 24, 'f', 't', 'y', 'p', 'i', 's', 'o', 'm'}, "video/mp4"},
		{"clip.webm", []byte{0x1a, 0x45, 0xdf, 0xa3, 0x00}, "video/webm"},
		{"track.mp3", []byte("ID3\x04\x00\x00\x00\x00\x00\x00"), "audio/mpeg"},
		{"track.wav", []byte("RIFF\x00\x00\x00\x00WAVEfmt "), "audio/wav"},
		{"track.ogg", []byte("OggS\x00"), "audio/ogg"},
	}
	for _, tc := range cases {
		file := filepath.Join(dest, tc.name)
		if err := os.WriteFile(file, tc.data, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := appendHistory(HistoryDTO{Direction: "recv", OK: true, Dest: dest, Paths: []string{file}}); err != nil {
			t.Fatal(err)
		}
		got, err := (&Service{}).ReadReceivedAttachment(file)
		if err != nil {
			t.Errorf("%s 应可预览：%v", tc.name, err)
			continue
		}
		if got.Mime != tc.mime {
			t.Errorf("%s MIME = %q, want %q", tc.name, got.Mime, tc.mime)
		}
	}
}

func TestReadReceivedAttachmentRejectsOversizedFile(t *testing.T) {
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	t.Setenv("APPDATA", t.TempDir())
	dest := t.TempDir()
	file := filepath.Join(dest, "large.png")
	f, err := os.Create(file)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(MaxReceivedPreviewBytes + 1); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	if err := appendHistory(HistoryDTO{Direction: "recv", OK: true, Dest: dest, Paths: []string{file}}); err != nil {
		t.Fatal(err)
	}
	if _, err := (&Service{}).ReadReceivedAttachment(file); err == nil {
		t.Fatal("超限文件应被拒绝")
	}
}

func TestReadReceivedAttachmentRejectsSymlink(t *testing.T) {
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	t.Setenv("APPDATA", t.TempDir())
	dest := t.TempDir()
	outside := filepath.Join(t.TempDir(), "outside.png")
	if err := os.WriteFile(outside, []byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a}, 0o600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dest, "linked.png")
	if err := os.Symlink(outside, link); err != nil {
		if os.IsPermission(err) || strings.Contains(strings.ToLower(err.Error()), "privilege") {
			t.Skipf("当前环境不允许创建符号链接：%v", err)
		}
		t.Fatal(err)
	}
	if err := appendHistory(HistoryDTO{Direction: "recv", OK: true, Dest: dest, Paths: []string{link}}); err != nil {
		t.Fatal(err)
	}
	if _, err := (&Service{}).ReadReceivedAttachment(link); err == nil {
		t.Fatal("符号链接目标不可预览")
	}
}
