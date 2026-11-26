package webui

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// TestSampleTaskRates 覆盖速度 / ETA 采样的三条规则：
// 平滑后为正、暂停时清零、终态清零。
func TestSampleTaskRates(t *testing.T) {
	s, _ := newTestService(t)
	tk, _, cancel := s.newSendTask("peer")
	defer cancel()
	const total = 100 << 20
	s.mu.Lock()
	tk.dto.BytesTotal = total
	tk.lastAt = time.Now()
	tk.lastBytes = 0
	s.mu.Unlock()

	// 模拟每 300ms 走 3MiB，共四次：1,2,3,4 MiB。
	for i := 1; i <= 4; i++ {
		s.mu.Lock()
		tk.dto.BytesDone = int64(i) * (3 << 20)
		s.mu.Unlock()
		s.sampleTaskRates(time.Now().Add(time.Duration(i) * 300 * time.Millisecond))
	}

	s.mu.Lock()
	rate, eta, paused := tk.dto.BytesPerSec, tk.dto.EtaMs, tk.dto.Paused
	s.mu.Unlock()
	if rate <= 0 {
		t.Fatalf("rate not sampled: %d", rate)
	}
	if eta <= 0 {
		t.Fatalf("eta not computed: %d", eta)
	}

	// 暂停：速度与 ETA 都应立刻归零（暂停不等于 0 字节/秒的「慢」）。
	s.mu.Lock()
	tk.dto.Paused = true
	s.mu.Unlock()
	s.sampleTaskRates(time.Now().Add(2 * time.Second))
	s.mu.Lock()
	rate, eta = tk.dto.BytesPerSec, tk.dto.EtaMs
	s.mu.Unlock()
	if paused == true {
		t.Fatal("task was unexpectedly paused before the pause step")
	}
	if rate != 0 || eta != 0 {
		t.Fatalf("paused task still reports rate=%d eta=%d", rate, eta)
	}

	// 终态：同样清零。
	s.mu.Lock()
	tk.dto.State = "done"
	s.mu.Unlock()
	s.sampleTaskRates(time.Now().Add(3 * time.Second))
	s.mu.Lock()
	rate, eta = tk.dto.BytesPerSec, tk.dto.EtaMs
	s.mu.Unlock()
	if rate != 0 || eta != 0 {
		t.Fatalf("finished task still reports rate=%d eta=%d", rate, eta)
	}
}

// TestSampleTaskRatesHandlesProgressReset 换文件时进度基线可能回退，
// 采样不能因此算出负数速度。
func TestSampleTaskRatesHandlesProgressReset(t *testing.T) {
	s, _ := newTestService(t)
	tk, _, cancel := s.newSendTask("peer")
	defer cancel()
	s.mu.Lock()
	tk.dto.BytesTotal = 100
	tk.dto.BytesDone = 80
	tk.lastAt = time.Now()
	tk.lastBytes = 80
	s.mu.Unlock()
	s.mu.Lock()
	tk.dto.BytesDone = 5 // 回退
	s.mu.Unlock()
	s.sampleTaskRates(time.Now().Add(time.Second))
	s.mu.Lock()
	defer s.mu.Unlock()
	if tk.dto.BytesPerSec < 0 || tk.dto.EtaMs < 0 {
		t.Fatalf("negative sample leaked: rate=%d eta=%d", tk.dto.BytesPerSec, tk.dto.EtaMs)
	}
}

// TestOpenInFolderRejectsOutsideRoots 是安全边界：/api/history/open 不能
// 变成「任意路径交给文件管理器执行」的入口。
func TestOpenInFolderRejectsOutsideRoots(t *testing.T) {
	s, h := newTestService(t)
	dest := s.Cfg().DestDir
	inside := filepath.Join(dest, "ok.txt")
	if err := os.WriteFile(inside, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(t.TempDir(), "secret.txt")
	if err := os.WriteFile(outside, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		path   string
		status int
	}{
		{outside, http.StatusForbidden},
		{filepath.Join(dest, "..", "..", "windows", "system32"), http.StatusForbidden},
		{"", http.StatusBadRequest},
	} {
		r := postJSON(t, h, "/api/history/open", map[string]any{"path": tc.path})
		if r.Code != tc.status {
			t.Errorf("path %q: %d want %d (%s)", tc.path, r.Code, tc.status, r.Body.String())
		}
	}
}

// TestTaskDTOExposesSavedPaths 确认接收任务的落盘路径能到页面上，
// 「打开所在文件夹」才有入口。
func TestTaskDTOExposesSavedPaths(t *testing.T) {
	s, _ := newTestService(t)
	tk, _, cancel := s.newSendTask("peer")
	defer cancel()
	s.mu.Lock()
	tk.dto.SavedPaths = []string{"/recv/a.txt"}
	s.mu.Unlock()
	ch := s.hub.add()
	defer s.hub.remove(ch)
	s.emitTasks()
	var payload struct {
		Tasks []TaskDTO `json:"tasks"`
	}
	frame := <-ch
	start := 0
	for i := 0; i+5 < len(frame); i++ {
		if string(frame[i:i+5]) == "data:" {
			start = i + 5
			break
		}
	}
	if err := json.Unmarshal(frame[start:], &payload); err != nil {
		t.Fatal(err)
	}
	if len(payload.Tasks) != 1 || len(payload.Tasks[0].SavedPaths) != 1 {
		t.Fatalf("savedPaths missing from snapshot: %+v", payload.Tasks)
	}
}
