package webui

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/yankdrop/client/internal/transfer"
)

type sendUploadPart struct {
	field string
	name  string
	value string
}

func newSendUploadRequest(t *testing.T, parts []sendUploadPart) *http.Request {
	t.Helper()
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	for _, part := range parts {
		if part.name == "" {
			if err := mw.WriteField(part.field, part.value); err != nil {
				t.Fatal(err)
			}
			continue
		}
		file, err := mw.CreateFormFile(part.field, part.name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := io.WriteString(file, part.value); err != nil {
			t.Fatal(err)
		}
	}
	if err := mw.Close(); err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, "/api/send", &body)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	req.Header.Set(uiHeader, "1")
	return req
}

func TestHandleSendMultipartRoundTrip(t *testing.T) {
	for _, filesFirst := range []bool{false, true} {
		name := "fields_first"
		if filesFirst {
			name = "files_first"
		}
		t.Run(name, func(t *testing.T) {
			s, h := newTestService(t)
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			s.ctx = ctx
			srv, err := transfer.Listen("127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			defer srv.Close()
			dest := t.TempDir()
			done := make(chan error, 1)
			go func() {
				_, err := srv.Receive(ctx, dest, nil)
				done <- err
			}()

			fields := []sendUploadPart{
				{field: "addr", value: "  " + srv.Addr() + "  "},
				{field: "fp", value: "  " + strings.ToUpper(s.fp) + "  "},
			}
			files := []sendUploadPart{
				{field: "files", name: "hello.txt", value: "文件发送回归测试\n"},
				{field: "files", name: "empty.txt"},
			}
			parts := append(fields, files...)
			if filesFirst {
				parts = append(files, fields...)
			}
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, newSendUploadRequest(t, parts))
			if rec.Code != http.StatusOK {
				t.Fatalf("发送上传失败（code=%d）：%s", rec.Code, rec.Body.String())
			}
			var out struct {
				OK     bool   `json:"ok"`
				TaskID string `json:"taskId"`
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
				t.Fatal(err)
			}
			if !out.OK || out.TaskID == "" {
				t.Fatalf("没有返回发送任务：%s", rec.Body.String())
			}
			select {
			case err := <-done:
				if err != nil {
					t.Fatalf("接收失败：%v", err)
				}
			case <-ctx.Done():
				t.Fatal("等待接收超时")
			}

			ticker := time.NewTicker(5 * time.Millisecond)
			defer ticker.Stop()
			for {
				s.mu.Lock()
				sending := s.sending
				task, ok := s.tasks[out.TaskID]
				if !ok {
					s.mu.Unlock()
					t.Fatalf("找不到发送任务 %s", out.TaskID)
				}
				state, taskErr := task.dto.State, task.dto.Err
				s.mu.Unlock()
				if !sending {
					if state != "done" {
						t.Fatalf("发送任务未成功：state=%s err=%s", state, taskErr)
					}
					break
				}
				select {
				case <-ticker.C:
				case <-ctx.Done():
					t.Fatal("等待发送任务结束超时")
				}
			}
			for _, file := range files {
				got, err := os.ReadFile(filepath.Join(dest, file.name))
				if err != nil {
					t.Fatal(err)
				}
				if string(got) != file.value {
					t.Errorf("文件 %s 内容不一致：got %q want %q", file.name, got, file.value)
				}
			}
		})
	}
}

func TestHandleSendTextRoundTrip(t *testing.T) {
	s, h := newTestService(t)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	s.ctx = ctx
	srv, err := transfer.Listen("127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	dest := t.TempDir()
	type outcome struct {
		result transfer.Result
		err    error
	}
	done := make(chan outcome, 1)
	go func() {
		result, err := srv.Receive(ctx, dest, nil)
		done <- outcome{result: result, err: err}
	}()

	text := "文本发送测试：你好，🙂\n第二行包含 \"引号\" 和 \\ 路径"
	rec := postJSON(t, h, "/api/send-text", map[string]string{
		"addr": "  " + srv.Addr() + "  ",
		"fp":   strings.ToUpper(s.fp),
		"text": text,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("文本发送请求失败（code=%d）：%s", rec.Code, rec.Body.String())
	}
	var out struct {
		OK     bool   `json:"ok"`
		TaskID string `json:"taskId"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if !out.OK || out.TaskID == "" {
		t.Fatalf("没有返回文本发送任务：%s", rec.Body.String())
	}
	select {
	case got := <-done:
		if got.err != nil {
			t.Fatalf("文本接收失败：%v", got.err)
		}
		if len(got.result.Texts) != 1 || got.result.Texts[0] != text {
			t.Fatalf("收到的文本不一致：%q", got.result.Texts)
		}
		if !got.result.Verified {
			t.Fatal("文本接收未通过完整性校验")
		}
	case <-ctx.Done():
		t.Fatal("等待文本接收超时")
	}

	ticker := time.NewTicker(5 * time.Millisecond)
	defer ticker.Stop()
	for {
		s.mu.Lock()
		sending := s.sending
		task, ok := s.tasks[out.TaskID]
		if !ok {
			s.mu.Unlock()
			t.Fatalf("找不到文本发送任务 %s", out.TaskID)
		}
		state, taskErr := task.dto.State, task.dto.Err
		s.mu.Unlock()
		if !sending {
			if state != "done" {
				t.Fatalf("文本发送任务未成功：state=%s err=%s", state, taskErr)
			}
			break
		}
		select {
		case <-ticker.C:
		case <-ctx.Done():
			t.Fatal("等待文本发送任务结束超时")
		}
	}
	files, err := os.ReadDir(dest)
	if err != nil {
		t.Fatal(err)
	}
	if len(files) != 0 {
		t.Fatalf("文本条目不应落盘：%v", files)
	}
}

func TestHandleSendInvalidUpload(t *testing.T) {
	cases := []struct {
		name  string
		parts []sendUploadPart
		want  string
	}{
		{"missing_addr", []sendUploadPart{{field: "files", name: "hello.txt", value: "hello"}}, "缺少目标地址"},
		{"blank_addr", []sendUploadPart{{field: "addr", value: "  "}, {field: "files", name: "hello.txt", value: "hello"}}, "缺少目标地址"},
		{"missing_files", []sendUploadPart{{field: "addr", value: "127.0.0.1:1"}}, "没有收到文件"},
		{"oversized_addr", []sendUploadPart{{field: "addr", value: strings.Repeat("a", (64<<10)+1)}}, "上传字段过长"},
		{"oversized_fp", []sendUploadPart{{field: "addr", value: "127.0.0.1:1"}, {field: "fp", value: strings.Repeat("a", (64<<10)+1)}}, "上传字段过长"},
		{"not_multipart", nil, "请求不是 multipart"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			s, h := newTestService(t)
			req := newSendUploadRequest(t, tc.parts)
			if tc.name == "not_multipart" {
				req.Header.Set("Content-Type", "application/json")
			}
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), tc.want) {
				t.Fatalf("应拒绝上传并提示 %q，得到 code=%d body=%s", tc.want, rec.Code, rec.Body.String())
			}
			if s.sending || len(s.tasks) != 0 {
				t.Fatal("无效上传不应创建发送任务")
			}
		})
	}
}
