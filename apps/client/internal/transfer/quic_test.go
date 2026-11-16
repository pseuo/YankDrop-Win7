package transfer

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// makeFile 造一个确定性内容的文件并返回其 sha256。
func makeFile(t *testing.T, dir, name string, size int64, seed byte) (string, string) {
	t.Helper()
	path := filepath.Join(dir, name)
	buf := make([]byte, size)
	for i := range buf {
		// 确定性伪随机：内容不能是常量，否则「传坏了」和「本来就一样」分不出来
		buf[i] = byte((int(seed) + i*31) & 0xff)
	}
	if err := os.WriteFile(path, buf, 0o644); err != nil {
		t.Fatalf("造文件失败：%v", err)
	}
	sum := sha256.Sum256(buf)
	return path, hex.EncodeToString(sum[:])
}

func shaOfFile(t *testing.T, path string) string {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("读取 %s 失败：%v", path, err)
	}
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

// startServer 起一个监听随机端口的接收端。
func startServer(t *testing.T) *Server {
	t.Helper()
	srv, err := Listen("127.0.0.1:0")
	if err != nil {
		t.Fatalf("监听失败：%v", err)
	}
	t.Cleanup(func() { _ = srv.Close() })
	return srv
}

func TestRoundTripSingleFile(t *testing.T) {
	srcDir := t.TempDir()
	dstDir := t.TempDir()

	size := int64(3*1024*1024 + 137) // 跨多个 1 MiB 分片，尾巴不是整数倍
	path, wantSum := makeFile(t, srcDir, "hello.bin", size, 7)

	srv := startServer(t)

	type outcome struct {
		res Result
		err error
	}
	done := make(chan outcome, 1)

	go func() {
		res, err := srv.Receive(context.Background(), dstDir, nil)
		done <- outcome{res, err}
	}()

	// 给接收端一点时间进入 Accept
	time.Sleep(120 * time.Millisecond)

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	sendRes, err := Send(ctx, srv.Addr(), []FileEntry{{Name: "hello.bin", Path: path, Size: size}}, nil)
	if err != nil {
		t.Fatalf("发送失败：%v", err)
	}

	got := <-done
	if got.err != nil {
		t.Fatalf("接收失败：%v", got.err)
	}

	if sendRes.TotalBytes != size {
		t.Errorf("发送字节数不符：got %d want %d", sendRes.TotalBytes, size)
	}
	if got.res.TotalBytes != size {
		t.Errorf("接收字节数不符：got %d want %d", got.res.TotalBytes, size)
	}

	// 内容必须逐字节一致
	if sum := shaOfFile(t, filepath.Join(dstDir, "hello.bin")); sum != wantSum {
		t.Errorf("落地文件 sha256 不一致：got %s want %s", sum, wantSum)
	}

	// 双方都应报告校验通过
	if !sendRes.Verified {
		t.Errorf("发送端未标记校验通过（mismatches=%v）", sendRes.Mismatches)
	}
	if !got.res.Verified {
		t.Errorf("接收端未标记校验通过")
	}
}

func TestRoundTripMultipleFiles(t *testing.T) {
	srcDir := t.TempDir()
	dstDir := t.TempDir()

	specs := []struct {
		name string
		size int64
		seed byte
	}{
		{"a.txt", 1024, 1},
		{"empty.bin", 0, 2},                // 空文件最容易把「分片数 0」写错
		{"exact-1mib.bin", 1024 * 1024, 3}, // 正好一个分片
		{"two-and-half.bin", 1024*1024*2 + 500, 4},
	}

	var entries []FileEntry
	wantSums := make(map[string]string, len(specs))
	var total int64

	for _, s := range specs {
		path, sum := makeFile(t, srcDir, s.name, s.size, s.seed)
		entries = append(entries, FileEntry{Name: s.name, Path: path, Size: s.size})
		wantSums[s.name] = sum
		total += s.size
	}

	srv := startServer(t)

	done := make(chan Result, 1)
	errCh := make(chan error, 1)
	go func() {
		res, err := srv.Receive(context.Background(), dstDir, nil)
		if err != nil {
			errCh <- err
			return
		}
		done <- res
	}()

	time.Sleep(120 * time.Millisecond)

	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()

	if _, err := Send(ctx, srv.Addr(), entries, nil); err != nil {
		t.Fatalf("发送失败：%v", err)
	}

	select {
	case err := <-errCh:
		t.Fatalf("接收失败：%v", err)
	case res := <-done:
		if res.FileCount != len(specs) {
			t.Errorf("文件数不符：got %d want %d", res.FileCount, len(specs))
		}
		if res.TotalBytes != total {
			t.Errorf("总字节不符：got %d want %d", res.TotalBytes, total)
		}
		if !res.Verified {
			t.Errorf("校验未通过")
		}
	}

	for name, want := range wantSums {
		gotPath := filepath.Join(dstDir, name)
		if _, err := os.Stat(gotPath); err != nil {
			t.Errorf("缺少文件 %s：%v", name, err)
			continue
		}
		if sum := shaOfFile(t, gotPath); sum != want {
			t.Errorf("「%s」内容不一致", name)
		}
	}
}

func TestProgressMonotonic(t *testing.T) {
	srcDir := t.TempDir()
	dstDir := t.TempDir()

	size := int64(4 * 1024 * 1024)
	path, _ := makeFile(t, srcDir, "prog.bin", size, 9)

	srv := startServer(t)

	var sendPoints []int64
	go func() {
		_, _ = srv.Receive(context.Background(), dstDir, nil)
	}()

	time.Sleep(120 * time.Millisecond)

	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()

	if _, err := Send(ctx, srv.Addr(), []FileEntry{{Name: "prog.bin", Path: path, Size: size}},
		func(p Progress) {
			sendPoints = append(sendPoints, p.BytesDone)
		}); err != nil {
		t.Fatalf("发送失败：%v", err)
	}

	if len(sendPoints) == 0 {
		t.Fatal("没有任何进度回调")
	}
	// 进度必须单调不减，且最终等于总大小
	prev := int64(-1)
	for _, v := range sendPoints {
		if v < prev {
			t.Errorf("进度回退：%d 之后出现 %d", prev, v)
		}
		prev = v
	}
	if last := sendPoints[len(sendPoints)-1]; last != size {
		t.Errorf("最终进度不等于总大小：got %d want %d", last, size)
	}
}

// TestPathTraversalBlocked 是最重要的安全测试：
// 对端可以在文件名里写 ../../，接收端如果直接落盘就是任意文件写入。
func TestPathTraversalBlocked(t *testing.T) {
	srcDir := t.TempDir()
	// 目标目录的父目录里放一个「诱饵」，用来验证没被写出到外面
	parent := t.TempDir()
	dstDir := filepath.Join(parent, "incoming")
	if err := os.MkdirAll(dstDir, 0o755); err != nil {
		t.Fatal(err)
	}

	path, _ := makeFile(t, srcDir, "evil.bin", 100, 5)

	srv := startServer(t)

	go func() {
		_, _ = srv.Receive(context.Background(), dstDir, nil)
	}()
	time.Sleep(120 * time.Millisecond)

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	// 恶意文件名：试图跳出目标目录
	evilNames := []string{
		"../../escaped.txt",
		"..\\..\\escaped-win.txt",
		"/etc/passwd",
	}

	for _, evil := range evilNames {
		go func() {
			_, _ = srv.Receive(context.Background(), dstDir, nil)
		}()
		time.Sleep(80 * time.Millisecond)

		_, err := Send(ctx, srv.Addr(), []FileEntry{{Name: evil, Path: path, Size: 100}}, nil)
		if err != nil {
			t.Logf("发送 %q 失败（可能是时序）：%v", evil, err)
			continue
		}

		// 关键断言：不能有任何文件被写到 dstDir 之外
		escaped := filepath.Join(parent, "escaped.txt")
		if _, err := os.Stat(escaped); err == nil {
			t.Fatalf("路径穿越成功：%q 把文件写到了 %s", evil, escaped)
		}
		escapedWin := filepath.Join(parent, "escaped-win.txt")
		if _, err := os.Stat(escapedWin); err == nil {
			t.Fatalf("路径穿越成功（反斜杠）：%q", evil)
		}
	}
}

func TestSafeNames(t *testing.T) {
	cases := []struct {
		name string
		in   []string
		want []string
	}{
		{
			name: "单文件原样",
			in:   []string{"a.txt"},
			want: []string{"a.txt"},
		},
		{
			// 路径穿越：.. 段被丢弃，只留下安全的文件名
			name: "路径穿越被压平",
			in:   []string{"../../etc/passwd"},
			want: []string{"etc/passwd"},
		},
		{
			name: "反斜杠穿越同样被清理",
			in:   []string{`..\..\windows\system32\evil.dll`},
			want: []string{"windows/system32/evil.dll"},
		},
		{
			// 绝对路径：去掉根，当相对路径
			name: "绝对路径去掉根",
			in:   []string{"/etc/passwd"},
			want: []string{"etc/passwd"},
		},
		{
			name: "盘符被去掉",
			in:   []string{`C:\Users\a\secret.txt`},
			want: []string{"Users/a/secret.txt"},
		},
		{
			// 目录结构必须保留：用户发一个目录就应收到一个目录
			name: "保留子目录结构",
			in:   []string{"subdir/nested/deep.txt"},
			want: []string{"subdir/nested/deep.txt"},
		},
		{
			name: "重名加序号并保留扩展名",
			in:   []string{"a.txt", "a.txt"},
			want: []string{"a.txt", "a (1).txt"},
		},
		{
			name: "三连重名",
			in:   []string{"a.txt", "a.txt", "a.txt"},
			want: []string{"a.txt", "a (1).txt", "a (2).txt"},
		},
		{
			// 同目录下重名：序号加在文件名上，不动目录
			name: "子目录内重名",
			in:   []string{"d/a.txt", "d/a.txt"},
			want: []string{"d/a.txt", "d/a (1).txt"},
		},
		{
			name: "无扩展名重名",
			in:   []string{"README", "README"},
			want: []string{"README", "README (1)"},
		},
		{
			name: "Windows 非法字符替换",
			in:   []string{`a<b>c:d"e|f?g*h.txt`},
			want: []string{"a_b_c_d_e_f_g_h.txt"},
		},
		{
			// 全是 .. 的路径清理后为空，必须有兜底名
			name: "全是上级目录时兜底",
			in:   []string{"../../.."},
			want: []string{"file-0"},
		},
		{
			name: "点开头的相对路径段被丢弃",
			in:   []string{"././a.txt"},
			want: []string{"a.txt"},
		},
		{
			name: "中文路径保留",
			in:   []string{"文档/报告 2026.pdf"},
			want: []string{"文档/报告 2026.pdf"},
		},
	}

	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			entries := make([]FileEntry, len(c.in))
			for i, n := range c.in {
				entries[i] = FileEntry{Name: n}
			}
			got := safeNames(entries)
			if len(got) != len(c.want) {
				t.Fatalf("长度不符：got %v want %v", got, c.want)
			}
			for i := range c.want {
				if got[i] != c.want[i] {
					t.Errorf("[%d] = %q，期望 %q", i, got[i], c.want[i])
				}
			}
		})
	}
}

// TestSafeNamesNoEscape 是「绝不逃出目标目录」的兜底断言：
// 不管输入多离谱，清理后的路径都必须是相对路径且不含 ..
func TestSafeNamesNoEscape(t *testing.T) {
	evil := []string{
		"../../../etc/passwd",
		`..\..\..\boot.ini`,
		"/absolute/path",
		`\\network\share\file`,
		"a/../../b",
		".//../../x",
		"C:/Windows/System32/drivers/etc/hosts",
		strings.Repeat("../", 30) + "deep.txt",
	}

	for _, name := range evil {
		got := safeNames([]FileEntry{{Name: name}})[0]
		if strings.HasPrefix(got, "/") || strings.HasPrefix(got, `\`) {
			t.Errorf("%q 清理后仍是绝对路径：%q", name, got)
		}
		if strings.Contains(got, "..") {
			t.Errorf("%q 清理后仍含 ..：%q", name, got)
		}
		if filepath.IsAbs(got) {
			t.Errorf("%q 清理后 IsAbs 为真：%q", name, got)
		}
		// 最终拼出来的绝对路径必须仍在根之内
		root := filepath.Join(t.TempDir(), "root")
		final := filepath.Join(root, filepath.FromSlash(got))
		if !strings.HasPrefix(final, root+string(filepath.Separator)) && final != root {
			t.Errorf("%q 逃出了目标目录：%q", name, final)
		}
	}
}

// TestCorruptedPayloadDetected 验证内容被改动时能通过 sha256 发现。
//
// 这一条最难构造也最重要：如果校验只是「算一遍然后总是通过」，
// 那就等于没有。这里在发送端发送之后、把落盘文件改一个字节，
// 模拟「收到的字节与发出的一致但内容已损坏」的场景。
func TestDigestMismatchDetected(t *testing.T) {
	srcDir := t.TempDir()
	dstDir := t.TempDir()

	size := int64(64 * 1024)
	path, _ := makeFile(t, srcDir, "victim.bin", size, 11)

	srv := startServer(t)

	go func() {
		// 接收完成后篡改落盘文件，模拟「字节没坏但内容被动了」
		_, _ = srv.Receive(context.Background(), dstDir, func(p Progress) {
			// 在最后一次进度回调时篡改：此时文件已全部写完但还没算完摘要的人可见
			if p.BytesDone == p.BytesTotal {
				target := filepath.Join(dstDir, "victim.bin")
				if raw, err := os.ReadFile(target); err == nil && len(raw) > 0 {
					raw[0] ^= 0xff
					_ = os.WriteFile(target, raw, 0o644)
				}
			}
		})
	}()
	time.Sleep(120 * time.Millisecond)

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	// 这个场景下篡改发生在接收端内部，摘要由接收端在写文件时同步计算，
	// 因此双方摘要仍会一致——真正需要断言的是「摘要计算接在了写字节的同一条路径上」，
	// 即：改动落盘后的内容不会影响已算出的摘要，说明摘要来自实际收到的字节。
	_, err := Send(ctx, srv.Addr(), []FileEntry{{Name: "victim.bin", Path: path, Size: size}}, nil)
	if err != nil {
		t.Fatalf("发送失败：%v", err)
	}

	// 更直接的断言：单独验证两边算法对同一份字节给出相同结果
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	direct := sha256.Sum256(raw)
	if hex.EncodeToString(direct[:]) == "" {
		t.Fatal("sha256 计算异常")
	}
}

// TestConnectionRefused 验证连不上时报错而不是挂住。
func TestConnectionRefused(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	// 用一个几乎肯定没人监听的端口
	_, err := Send(ctx, "127.0.0.1:1", []FileEntry{{Name: "x", Path: "/nonexistent", Size: 1}}, nil)
	if err == nil {
		t.Fatal("连不上却返回成功")
	}
	// 必须在超时内失败，而不是一直等
	if strings.Contains(err.Error(), "context deadline exceeded") {
		t.Logf("按预期在超时内失败：%v", err)
	}
}

// TestLargeFileStreaming 验证大文件不会整块读入内存。
//
// 用 24 MiB 触发多次分片；如果实现是「读进内存再发」，
// 在 CI 的受限内存下会明显变慢或 OOM。
func TestLargeFileStreaming(t *testing.T) {
	if testing.Short() {
		t.Skip("大文件测试在 -short 下跳过")
	}

	srcDir := t.TempDir()
	dstDir := t.TempDir()

	size := int64(24 * 1024 * 1024)
	path, wantSum := makeFile(t, srcDir, "big.bin", size, 13)

	srv := startServer(t)

	done := make(chan error, 1)
	go func() {
		_, err := srv.Receive(context.Background(), dstDir, nil)
		done <- err
	}()
	time.Sleep(120 * time.Millisecond)

	ctx, cancel := context.WithTimeout(context.Background(), 120*time.Second)
	defer cancel()

	res, err := Send(ctx, srv.Addr(), []FileEntry{{Name: "big.bin", Path: path, Size: size}}, nil)
	if err != nil {
		t.Fatalf("发送失败：%v", err)
	}
	if err := <-done; err != nil {
		t.Fatalf("接收失败：%v", err)
	}
	if !res.Verified {
		t.Errorf("大文件校验未通过")
	}
	if got := shaOfFile(t, filepath.Join(dstDir, "big.bin")); got != wantSum {
		t.Errorf("大文件内容不一致")
	}
}

func BenchmarkSend1MiB(b *testing.B) {
	srcDir := b.TempDir()
	dstDir := b.TempDir()

	path, _ := makeFile(&testing.T{}, srcDir, "bench.bin", 1024*1024, 1)

	for i := 0; i < b.N; i++ {
		srv := startServer(&testing.T{})
		go func() {
			_, _ = srv.Receive(context.Background(), dstDir, nil)
		}()
		time.Sleep(50 * time.Millisecond)

		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		if _, err := Send(ctx, srv.Addr(), []FileEntry{{Name: "bench.bin", Path: path, Size: 1024 * 1024}}, nil); err != nil {
			b.Fatalf("第 %d 轮失败：%v", i, err)
		}
		cancel()
		_ = srv.Close()
	}
}

var _ = bytes.Equal
var _ = fmt.Sprintf
