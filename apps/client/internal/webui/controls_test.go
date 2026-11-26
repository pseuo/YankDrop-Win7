package webui

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/yankdrop/client/internal/transfer"
)

func TestTaskPauseResumeAndCancel(t *testing.T) {
	s, h := newTestService(t)
	task, ctx, cancel := s.newSendTask("peer")
	defer cancel()
	id := task.dto.ID
	for _, paused := range []bool{true, true, false, false, true} {
		r := postJSON(t, h, "/api/pause", map[string]any{"taskId": id, "paused": paused})
		if r.Code != http.StatusOK {
			t.Fatalf("pause=%v: %d %s", paused, r.Code, r.Body.String())
		}
		if task.dto.Paused != paused || task.gate.Paused() != paused {
			t.Fatalf("pause state mismatch: %+v", task.dto)
		}
	}
	waiting := make(chan error, 1)
	go func() { waiting <- task.gate.Wait(ctx) }()
	r := postJSON(t, h, "/api/cancel", map[string]any{"taskId": id})
	if r.Code != http.StatusOK {
		t.Fatalf("cancel: %d %s", r.Code, r.Body.String())
	}
	select {
	case err := <-waiting:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("paused wait returned %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("cancel did not release paused task")
	}
	s.endTask(id, "canceled", "", false)
	if task.dto.Paused || task.dto.CanPause || task.gate != nil || task.cancel != nil {
		t.Fatal("terminal task retained controls")
	}
	if r := postJSON(t, h, "/api/pause", map[string]any{"taskId": id, "paused": false}); r.Code != http.StatusNotFound {
		t.Fatalf("terminal pause status = %d", r.Code)
	}
}

func TestTaskControlRejectsInvalidTargets(t *testing.T) {
	s, h := newTestService(t)
	recv := s.newTask("recv", "peer") // 无 gate 的接收任务（握手阶段）
	cases := []struct {
		path   string
		body   map[string]any
		status int
	}{
		{"/api/cancel", map[string]any{"taskId": "missing"}, http.StatusNotFound},
		{"/api/pause", map[string]any{"taskId": "missing", "paused": true}, http.StatusNotFound},
		{"/api/pause", map[string]any{"taskId": recv.dto.ID, "paused": true}, http.StatusConflict},
		{"/api/pause", map[string]any{"taskId": recv.dto.ID}, http.StatusBadRequest},
	}
	for _, c := range cases {
		if r := postJSON(t, h, c.path, c.body); r.Code != c.status {
			t.Errorf("%s %+v: %d, want %d", c.path, c.body, r.Code, c.status)
		}
	}
}

// TestReceiveTaskPause 覆盖接收侧暂停：清单到达后 CanPause 打开，
// 暂停走同一个 /api/pause 端点，闸门状态与 DTO 同步。
func TestReceiveTaskPause(t *testing.T) {
	s, h := newTestService(t)
	task := s.newControlledTask("recv", "peer", nil, transfer.NewGate())
	id := task.dto.ID
	if r := postJSON(t, h, "/api/pause", map[string]any{"taskId": id, "paused": true}); r.Code != http.StatusConflict {
		t.Fatalf("handshake-phase pause status = %d", r.Code)
	}
	// OnStart 的等价动作：清单到达后打开暂停。
	s.mu.Lock()
	task.dto.CanPause = true
	s.mu.Unlock()
	for _, paused := range []bool{true, false} {
		if r := postJSON(t, h, "/api/pause", map[string]any{"taskId": id, "paused": paused}); r.Code != http.StatusOK {
			t.Fatalf("pause=%v: %d %s", paused, r.Code, r.Body.String())
		}
		if task.dto.Paused != paused || task.gate.Paused() != paused {
			t.Fatalf("receive pause state mismatch: %+v", task.dto)
		}
	}
	s.endTask(id, "done", "", false)
	if task.dto.CanPause || task.gate != nil {
		t.Fatal("terminal receive task retained pause control")
	}
}

func TestTaskRetentionPreservesPausedTask(t *testing.T) {
	s, _ := newTestService(t)
	active, _, cancel := s.newSendTask("paused")
	defer cancel()
	active.gate.Pause()
	active.dto.Paused = true
	for i := 0; i < 60; i++ {
		finished := s.newTask("recv", "peer")
		s.endTask(finished.dto.ID, "done", "", false)
	}
	if s.tasks[active.dto.ID] != active || len(s.taskIDs) > 50 {
		t.Fatalf("retention lost active task or exceeded history bound: %d", len(s.taskIDs))
	}
}

func TestTransferLimitSettings(t *testing.T) {
	s, h := newTestService(t)
	stopped := false
	s.receiving = true
	s.recvCancel = func() { stopped = true }
	r := postJSON(t, h, "/api/settings", map[string]any{"sendLimitBytes": 2 << 20, "receiveLimitBytes": 3 << 20})
	if r.Code != http.StatusOK {
		t.Fatalf("settings: %d %s", r.Code, r.Body.String())
	}
	if stopped || !s.receiving {
		t.Fatal("changing limits restarted receiver")
	}
	if s.sendLimiter.Rate() != 2<<20 || s.receiveLimiter.Rate() != 3<<20 {
		t.Fatal("live limiters were not updated")
	}
	cfg := LoadConfig()
	if cfg.SendLimitBytes != 2<<20 || cfg.ReceiveLimitBytes != 3<<20 {
		t.Fatalf("limits not persisted: %+v", cfg)
	}
	var state StateDTO
	if err := json.Unmarshal(get(t, h, "/api/state").Body.Bytes(), &state); err != nil {
		t.Fatal(err)
	}
	if state.SendLimitBytes != cfg.SendLimitBytes || state.ReceiveLimitBytes != cfg.ReceiveLimitBytes {
		t.Fatal("state omitted limits")
	}
	// An unrelated partial update must not reset the limits.
	if r := postJSON(t, h, "/api/settings", map[string]any{"language": "en"}); r.Code != http.StatusOK {
		t.Fatal(r.Body.String())
	}
	if s.Cfg().SendLimitBytes != 2<<20 {
		t.Fatal("omitted limit reset by partial update")
	}
	if r := postJSON(t, h, "/api/settings", map[string]any{"sendLimitBytes": 0}); r.Code != http.StatusOK || s.sendLimiter.Rate() != 0 {
		t.Fatal("zero did not disable sending limit")
	}
}

func TestTransferLimitValidation(t *testing.T) {
	s, h := newTestService(t)
	for _, value := range []any{-1, maxTransferLimit + 1, 1.5, "fast"} {
		r := postJSON(t, h, "/api/settings", map[string]any{"sendLimitBytes": 123, "receiveLimitBytes": value})
		if r.Code != http.StatusBadRequest {
			t.Errorf("invalid limit %v: %d", value, r.Code)
		}
		if s.Cfg().SendLimitBytes != 0 || s.sendLimiter.Rate() != 0 {
			t.Fatal("invalid pair partially changed limits")
		}
	}
	if cfg := LoadConfig(); cfg.SendLimitBytes != 0 || cfg.ReceiveLimitBytes != 0 {
		t.Fatal("old configuration must default to unlimited")
	}
}

func TestEventsStopsWhenSubscriptionClosed(t *testing.T) {
	s, _ := newTestService(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	request := httptest.NewRequest(http.MethodGet, "/api/events", nil).WithContext(ctx)
	done := make(chan struct{})
	go func() {
		s.handleEvents(httptest.NewRecorder(), request)
		close(done)
	}()
	deadline := time.Now().Add(time.Second)
	closed := false
	for !closed && time.Now().Before(deadline) {
		s.hub.mu.Lock()
		for ch := range s.hub.subs {
			close(ch)
			delete(s.hub.subs, ch)
			closed = true
		}
		s.hub.mu.Unlock()
		if !closed {
			time.Sleep(time.Millisecond)
		}
	}
	if !closed {
		t.Fatal("event stream did not subscribe")
	}
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("closed event stream did not exit")
	}
}

func TestTaskSnapshotsHideUnstartedReceivers(t *testing.T) {
	s, _ := newTestService(t)
	ch := s.hub.add()
	defer s.hub.remove(ch)
	receiver := s.newTask("recv", "")
	s.emitTasks()
	readTasks := func() []TaskDTO {
		t.Helper()
		frame := <-ch
		start := bytes.Index(frame, []byte("data:"))
		if start < 0 {
			t.Fatalf("invalid task frame: %s", frame)
		}
		var payload struct {
			Tasks []TaskDTO `json:"tasks"`
		}
		if err := json.Unmarshal(bytes.TrimSpace(frame[start+5:]), &payload); err != nil {
			t.Fatal(err)
		}
		return payload.Tasks
	}
	if tasks := readTasks(); len(tasks) != 0 {
		t.Fatal("probe connection appeared in task snapshot")
	}
	s.mu.Lock()
	receiver.hidden = false
	s.mu.Unlock()
	s.emitTasks()
	if tasks := readTasks(); len(tasks) != 1 || tasks[0].ID != receiver.dto.ID {
		t.Fatal("started receiver missing from snapshot")
	}
}
