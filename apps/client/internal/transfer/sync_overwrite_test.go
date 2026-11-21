package transfer

// 同步覆盖例外（桌面层「增量同步」的协议面）：
//
// ConflictPolicyFor 允许接收方按本连接的清单（留言/自称名/指纹）重定冲突
// 策略。桌面层用它实现「白名单设备 + 同步标记 → 覆盖上一份」，这里在纯
// 传输层验证三条边界：
//
//  1. 回调返回 overwrite → 同名第二次传输覆盖旧文件，不产生 (2) 副本；
//  2. 回调返回空串 → 完全沿用 opts.ConflictPolicy（默认 rename → 副本）；
//  3. 不设回调 → 行为与从前一致（回归锁）。
//
// 与桌面层的分工：标记是什么、对端可不可信，都在桌面层判断（见
// service_receive.go 的 ConflictPolicyFor）；传输层只负责「听话」——
// 回调说覆盖才覆盖，说空串就当自己没被设置过。

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// syncNoteMarker 与桌面层的 syncNote 保持字面一致（桌面层是唯一权威定义）。
const syncNoteMarker = "__yankdrop-sync__"

// writeSource 造一个内容确定的源文件。
func writeSource(t *testing.T, dir, name, content string) (string, int64) {
	t.Helper()
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
		t.Fatalf("造源文件失败：%v", err)
	}
	return p, int64(len(content))
}

func listNames(t *testing.T, dir string) []string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("读取收件目录失败：%v", err)
	}
	var names []string
	for _, e := range entries {
		names = append(names, e.Name())
	}
	return names
}

// receiveAsync 先把接收端挂上（发送方拨号前必须有人在听，否则发送方的
// resume 等待 5s 超时后关闭连接，接收方只会拿到一句 0x0 remote），返回
// 收结果的函数。
func receiveAsync(t *testing.T, srv *Server, dstDir string, opts ReceiveOptions) func() Result {
	t.Helper()
	type out struct {
		res Result
		err error
	}
	ch := make(chan out, 1)
	go func() {
		res, err := srv.ReceiveWithOptions(context.Background(), dstDir, opts, nil)
		ch <- out{res, err}
	}()
	return func() Result {
		select {
		case o := <-ch:
			if o.err != nil {
				t.Fatalf("接收失败：%v", o.err)
			}
			return o.res
		case <-time.After(30 * time.Second):
			t.Fatal("接收超时")
		}
		return Result{}
	}
}

func sendOnce(t *testing.T, srv *Server, entry FileEntry, note string) Result {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	res, err := SendWithOptions(ctx, srv.Addr(), []FileEntry{entry}, SendOptions{Note: note}, nil)
	if err != nil {
		t.Fatalf("发送失败：%v", err)
	}
	return res
}

func TestSyncOverwriteViaConflictPolicyFor(t *testing.T) {
	srcDir := t.TempDir()
	dstDir := t.TempDir()
	srv := startServer(t)

	policyFor := func(peerFP, from, note string) ConflictPolicy {
		if note == syncNoteMarker {
			return ConflictOverwrite
		}
		return "" // 空串 = 不覆写，沿用 opts.ConflictPolicy
	}
	opts := ReceiveOptions{
		ConflictPolicy:    ConflictRename, // 用户设置：改名保底
		ConflictPolicyFor: policyFor,
	}

	// 第一轮：新文件，落在 doc.txt。
	v1, n1 := writeSource(t, srcDir, "src1.txt", "version one")
	recv := receiveAsync(t, srv, dstDir, opts)
	sendOnce(t, srv, FileEntry{Name: "doc.txt", Path: v1, Size: n1}, syncNoteMarker)
	recv()
	if got := strings.Join(listNames(t, dstDir), ","); got != "doc.txt" {
		t.Fatalf("首轮应只有 doc.txt，得到 %q", got)
	}

	// 第二轮：同名但内容已变（增量同步的「更新」）。带标记 → 覆盖。
	v2, n2 := writeSource(t, srcDir, "src2.txt", "version two — changed")
	recv = receiveAsync(t, srv, dstDir, opts)
	sendOnce(t, srv, FileEntry{Name: "doc.txt", Path: v2, Size: n2}, syncNoteMarker)
	recv()
	names := listNames(t, dstDir)
	if len(names) != 1 || names[0] != "doc.txt" {
		t.Fatalf("带标记的更新应原地覆盖（不产生副本），得到 %v", names)
	}
	raw, err := os.ReadFile(filepath.Join(dstDir, "doc.txt"))
	if err != nil || string(raw) != "version two — changed" {
		t.Fatalf("覆盖后的内容应是第二版：%v %q", err, string(raw))
	}
}

func TestConflictPolicyForEmptyFallsBackToSettings(t *testing.T) {
	srcDir := t.TempDir()
	dstDir := t.TempDir()
	srv := startServer(t)

	opts := ReceiveOptions{
		ConflictPolicy: ConflictRename,
		ConflictPolicyFor: func(peerFP, from, note string) ConflictPolicy {
			return "" // 无标记：普通传输，策略不覆写
		},
	}

	v1, n1 := writeSource(t, srcDir, "src1.txt", "version one")
	recv := receiveAsync(t, srv, dstDir, opts)
	sendOnce(t, srv, FileEntry{Name: "doc.txt", Path: v1, Size: n1}, syncNoteMarker)
	recv()

	v2, n2 := writeSource(t, srcDir, "src2.txt", "version two")
	recv = receiveAsync(t, srv, dstDir, opts)
	sendOnce(t, srv, FileEntry{Name: "doc.txt", Path: v2, Size: n2}, syncNoteMarker)
	recv()

	// 空串回落 rename：更新变成副本，doc.txt 保留第一版内容。
	names := listNames(t, dstDir)
	if len(names) != 2 {
		t.Fatalf("无标记的更新应改名成副本（两份），得到 %v", names)
	}
	raw, err := os.ReadFile(filepath.Join(dstDir, "doc.txt"))
	if err != nil || string(raw) != "version one" {
		t.Fatalf("原文件不应被覆盖：%v %q", err, string(raw))
	}
}

func TestNoConflictPolicyForBehavesAsBefore(t *testing.T) {
	// 回归锁：不设回调时行为与 v0.8 之前完全一致（rename → 副本）。
	srcDir := t.TempDir()
	dstDir := t.TempDir()
	srv := startServer(t)

	v1, n1 := writeSource(t, srcDir, "src1.txt", "version one")
	recv := receiveAsync(t, srv, dstDir, ReceiveOptions{})
	sendOnce(t, srv, FileEntry{Name: "doc.txt", Path: v1, Size: n1}, "")
	recv()

	v2, n2 := writeSource(t, srcDir, "src2.txt", "version two")
	recv = receiveAsync(t, srv, dstDir, ReceiveOptions{})
	sendOnce(t, srv, FileEntry{Name: "doc.txt", Path: v2, Size: n2}, "")
	recv()

	if len(listNames(t, dstDir)) != 2 {
		t.Fatalf("不设回调应保持旧版行为（rename 副本），得到 %v", listNames(t, dstDir))
	}
}
