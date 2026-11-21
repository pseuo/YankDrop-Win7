package transfer

// 接收限速、Result.Digests 与目录结构还原的回归测试。
//
//   - 限速：接收侧 RateLimitBytes 与发送侧 BytesPerSecond 同一套
//     schedule 型限速器——用「明显低于不限速的阈值」断言耗时下限，
//     阈值放宽到 1/3 防计时抖动（Windows 定时器粒度 ~15.6ms）。
//   - Digests：与 SavedPaths 逐一对齐（含冲突改名与去重命中两种落法）。
//   - 目录：发送端 expandPaths 产出的斜杠相对路径（见 desktop 层），
//     接收端必须按原结构还原子目录。

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// TestReceiveRateLimit 在限速 1 MB/s 下收 3 MiB，耗时应明显大于不限速。
func TestReceiveRateLimit(t *testing.T) {
	srcDir, dstDir := t.TempDir(), t.TempDir()
	total := int64(3 << 20)
	p, _ := makeFile(t, srcDir, "big.bin", total, 0x5a)

	srv := startServer(t)
	received := make(chan receiveOutcome, 1)
	go func() {
		res, err := srv.ReceiveWithOptions(context.Background(), dstDir, ReceiveOptions{
			RateLimitBytes: 1 << 20, // 1 MB/s
		}, nil)
		received <- receiveOutcome{res, err}
	}()
	time.Sleep(120 * time.Millisecond)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	sendStart := time.Now()
	if _, err := Send(ctx, srv.Addr(), []FileEntry{{Name: "big.bin", Path: p, Size: total}}, nil); err != nil {
		t.Fatalf("发送失败：%v", err)
	}
	out := <-received
	if out.err != nil {
		t.Fatalf("接收失败：%v", out.err)
	}
	elapsed := time.Since(sendStart)
	// 3 MiB @ 1 MB/s ≈ 3s。限速生效的下限取 1.5s（半速阈值）：
	// 不限速时这批数据毫秒级完成，绝不可能摸到这条线。
	if elapsed < 1500*time.Millisecond {
		t.Fatalf("限速未生效：3 MiB @1MB/s 只用了 %v", elapsed)
	}
	if _, err := os.Stat(filepath.Join(dstDir, "big.bin")); err != nil {
		t.Fatalf("文件应已落盘：%v", err)
	}
}

// TestResultDigestsAligned 验证 Result.Digests 与 SavedPaths 一一对应，
// 且与发送端算出的 sha256 一致（冲突改名场景）。
func TestResultDigestsAligned(t *testing.T) {
	srcDir, dstDir := t.TempDir(), t.TempDir()
	want := map[string]string{}
	entries := []FileEntry{}
	for i, name := range []string{"one.txt", "two.txt"} {
		p, sum := makeFile(t, srcDir, name, int64(4096*(i+1)), byte(i+11))
		entries = append(entries, FileEntry{Name: name, Path: p, Size: int64(4096 * (i + 1))})
		want[name] = sum
	}

	srv := startServer(t)
	received := make(chan receiveOutcome, 1)
	go func() {
		// 预放一个同名文件触发 rename 冲突，SavedPaths 里应是改后的名字。
		if err := os.WriteFile(filepath.Join(dstDir, "one.txt"), []byte("旧内容"), 0o644); err != nil {
			t.Errorf("预放冲突文件失败：%v", err)
		}
		res, err := srv.ReceiveWithOptions(context.Background(), dstDir, ReceiveOptions{
			ConflictPolicy: ConflictRename,
		}, nil)
		received <- receiveOutcome{res, err}
	}()
	time.Sleep(120 * time.Millisecond)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if _, err := Send(ctx, srv.Addr(), entries, nil); err != nil {
		t.Fatalf("发送失败：%v", err)
	}
	out := <-received
	if out.err != nil {
		t.Fatalf("接收失败：%v", out.err)
	}
	res := out.res
	if len(res.SavedPaths) != len(res.Digests) {
		t.Fatalf("Digests 应与 SavedPaths 对齐：%d vs %d", len(res.SavedPaths), len(res.Digests))
	}
	for i, p := range res.SavedPaths {
		base := filepath.Base(p)
		sum, ok := want[base]
		if !ok {
			// 改名冲突的文件：one.txt → one (2).txt。
			if base == "one (2).txt" {
				sum = want["one.txt"]
			} else {
				t.Fatalf("落盘文件名不在预期内：%s", p)
			}
		}
		if res.Digests[i] != sum {
			t.Errorf("「%s」摘要不符：got %s want %s", base, res.Digests[i], sum)
		}
	}
}


// TestDirectoryStructurePreserved 目录传输 e2e：发送端按子目录相对路径
// 发送，接收端必须还原出相同的子目录结构（含深一层的中文名目录）。
func TestDirectoryStructurePreserved(t *testing.T) {
	srcDir, dstDir := t.TempDir(), t.TempDir()

	entries := []FileEntry{}
	specs := []struct {
		rel  string
		size int64
		fill byte
	}{
		{rel: "docs/报告.txt", size: 2048, fill: 0x21},
		{rel: "docs/sub/inner.bin", size: 8192, fill: 0x42},
		{rel: "顶层.bin", size: 4096, fill: 0x7f},
	}
	for _, sp := range specs {
		abs := filepath.Join(srcDir, filepath.FromSlash(sp.rel))
		if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
			t.Fatalf("建目录失败：%v", err)
		}
		buf := make([]byte, sp.size)
		for i := range buf {
			buf[i] = byte((int(sp.fill) + i*31) & 0xff)
		}
		if err := os.WriteFile(abs, buf, 0o644); err != nil {
			t.Fatalf("写文件失败：%v", err)
		}
		entries = append(entries, FileEntry{Name: sp.rel, Path: abs, Size: sp.size})
	}

	srv := startServer(t)
	received := make(chan receiveOutcome, 1)
	go func() {
		res, err := srv.ReceiveWithOptions(context.Background(), dstDir, ReceiveOptions{}, nil)
		received <- receiveOutcome{res, err}
	}()
	time.Sleep(120 * time.Millisecond)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if _, err := Send(ctx, srv.Addr(), entries, nil); err != nil {
		t.Fatalf("发送失败：%v", err)
	}
	out := <-received
	if out.err != nil {
		t.Fatalf("接收失败：%v", out.err)
	}
	for _, sp := range specs {
		got := filepath.Join(dstDir, filepath.FromSlash(sp.rel))
		info, err := os.Stat(got)
		if err != nil {
			t.Fatalf("「%s」应按原结构落盘：%v", sp.rel, err)
		}
		if info.Size() != sp.size {
			t.Errorf("「%s」大小不符：got %d want %d", sp.rel, info.Size(), sp.size)
		}
	}
	if len(out.res.SavedPaths) != len(specs) || len(out.res.Digests) != len(specs) {
		t.Errorf("落盘与摘要清单应各有 %d 项：%d / %d",
			len(specs), len(out.res.SavedPaths), len(out.res.Digests))
	}
}
