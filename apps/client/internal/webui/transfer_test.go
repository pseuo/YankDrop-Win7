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
	"strconv"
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

func TestSanitizeUploadRelPath(t *testing.T) {
	cases := []struct{ in, want string }{
		{"photos/a.jpg", "photos/a.jpg"},
		{"photos/2024/03/a.jpg", "photos/2024/03/a.jpg"},
		{"a\\b\\c.txt", "a/b/c.txt"},               // Windows 分隔符归一
		{"C:\\Users\\me\\a.txt", "Users/me/a.txt"}, // 盘符剥离
		{"/etc/passwd", "etc/passwd"},
		{"../../.ssh/authorized_keys", ".ssh/authorized_keys"}, // .. 丢弃；.ssh 是合法名字
		{"a/b/../../../c.txt", "a/b/c.txt"},                    // .. 只丢弃，不回退上一级
		{"..", ""},
		{"../..", ""},
		{"", ""},
		{"a//b.txt", "a/b.txt"},        // 空段丢弃
		{"a/./b.txt", "a/b.txt"},       // . 段丢弃
		{"a/CON", "a/_CON"},            // 保留设备名
		{"a/b. ", "a/b"},               // 尾点空格剥离
		{"a/x<y>z.txt", "a/x_y_z.txt"}, // 非法字符替换
	}
	for _, c := range cases {
		if got := sanitizeUploadRelPath(c.in); got != c.want {
			t.Errorf("sanitizeUploadRelPath(%q) = %q, want %q", c.in, got, c.want)
		}
	}
	// 超深路径截到 16 段（与接收端同口径），仍保留尾部目录名。
	deep := ""
	for i := 0; i < 20; i++ {
		deep += "d" + strconv.Itoa(i) + "/"
	}
	deep += "f.txt"
	got := sanitizeUploadRelPath(deep)
	if parts := strings.Split(got, "/"); len(parts) != 16 || parts[15] != "f.txt" {
		t.Fatalf("deep path not clamped: %q", got)
	}
}

func TestUniqueUploadRel(t *testing.T) {
	used := map[string]bool{}
	first := uniqueUploadRel(used, "a/b.txt")
	second := uniqueUploadRel(used, "a/b.txt")
	third := uniqueUploadRel(used, "a/b.txt")
	if first != "a/b.txt" || second != "a/b (1).txt" || third != "a/b (2).txt" {
		t.Fatalf("dedup mismatch: %q %q %q", first, second, third)
	}
	// 不同目录的同名文件不算撞车。
	if other := uniqueUploadRel(used, "c/b.txt"); other != "c/b.txt" {
		t.Fatalf("unrelated path renamed: %q", other)
	}
}

func TestPathInside(t *testing.T) {
	root := filepath.Join(t.TempDir(), "root")
	if !pathInside(root, filepath.Join(root, "a", "b.txt")) {
		t.Fatal("child rejected")
	}
	if !pathInside(root, root) {
		t.Fatal("root itself rejected")
	}
	if pathInside(root, filepath.Join(root, "..", "escape.txt")) {
		t.Fatal("escape accepted")
	}
	if pathInside(root, filepath.Join(filepath.Dir(root), "sibling")) {
		t.Fatal("sibling accepted")
	}
}

// TestHandleSendKeepsDirectoryStructure 覆盖第 2 项的核心：带 rel 字段的
// 上传必须还原目录结构（前端文件夹上传 → Go 侧逐段校验的相对路径）。
func TestHandleSendKeepsDirectoryStructure(t *testing.T) {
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

	parts := []sendUploadPart{
		{field: "addr", value: srv.Addr()},
		{field: "fp", value: s.fp},
		{field: "rel", value: "album/2024/a.txt"},
		{field: "files", name: "a.txt", value: "AAA"},
		{field: "rel", value: "../../evil/b.txt"},
		{field: "files", name: "b.txt", value: "BBB"},
		{field: "rel", value: "album/2024/a.txt"},
		{field: "files", name: "a.txt", value: "CCC"},
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, newSendUploadRequest(t, parts))
	if rec.Code != http.StatusOK {
		t.Fatalf("send failed（code=%d）：%s", rec.Code, rec.Body.String())
	}
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("receive failed: %v", err)
		}
	case <-ctx.Done():
		t.Fatal("timed out waiting for receive")
	}
	if got, err := os.ReadFile(filepath.Join(dest, "album", "2024", "a.txt")); err != nil || string(got) != "AAA" {
		t.Fatalf("nested file missing/mismatched: %q %v", got, err)
	}
	// 同批撞车的相对路径改成 ` (1)`，两份内容都要到。
	if got, err := os.ReadFile(filepath.Join(dest, "album", "2024", "a (1).txt")); err != nil || string(got) != "CCC" {
		t.Fatalf("deduped file missing/mismatched: %q %v", got, err)
	}
	// `../../evil/b.txt` 的 .. 段被丢弃，落在 dest/evil/b.txt，逃不出接收目录。
	if got, err := os.ReadFile(filepath.Join(dest, "evil", "b.txt")); err != nil || string(got) != "BBB" {
		t.Fatalf("sanitized path missing/mismatched: %q %v", got, err)
	}
	if _, err := os.Stat(filepath.Join(filepath.Dir(dest), "evil")); err == nil {
		t.Fatal("upload escaped destination directory")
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
