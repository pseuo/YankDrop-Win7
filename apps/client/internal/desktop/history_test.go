package desktop

import (
	"os"
	"path/filepath"
	"testing"
)

func TestHistoryAppendLoadClear(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", tmp)
	t.Setenv("APPDATA", tmp)

	if got := loadHistory(); len(got) != 0 {
		t.Fatalf("初始应为空，得到 %v", got)
	}

	want := []HistoryDTO{
		{Time: 100, Direction: "send", FileName: "a.pdf", TotalBytes: 123, OK: true, Verified: true},
		{Time: 200, Direction: "recv", FileName: "b.zip", TotalBytes: 456, OK: true},
	}
	for _, rec := range want {
		if err := appendHistory(rec); err != nil {
			t.Fatalf("appendHistory: %v", err)
		}
	}

	got := loadHistory()
	if len(got) != 2 {
		t.Fatalf("应有 2 条，得到 %d: %+v", len(got), got)
	}
	if got[0].FileName != "a.pdf" || got[1].FileName != "b.zip" {
		t.Fatalf("顺序/内容不对：%+v", got)
	}
	if got[0].ID == "" {
		t.Fatal("应自动生成 ID")
	}

	if err := clearHistory(); err != nil {
		t.Fatalf("clearHistory: %v", err)
	}
	if got := loadHistory(); len(got) != 0 {
		t.Fatalf("清空后应为空，得到 %v", got)
	}
}

func TestHistorySkipsCorruptLine(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", tmp)
	t.Setenv("APPDATA", tmp)

	p, _ := historyPath()
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	content := "{bad json\n" +
		`{"id":"x","time":1,"direction":"send","fileName":"ok.txt","ok":true}` + "\n" +
		"another broken\n"
	if err := os.WriteFile(p, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}

	got := loadHistory()
	if len(got) != 1 || got[0].FileName != "ok.txt" {
		t.Fatalf("坏行应跳过，只留有效记录，得到 %+v", got)
	}
}
