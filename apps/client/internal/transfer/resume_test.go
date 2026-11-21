package transfer

/**
 * 断点续传的单元测试。
 *
 * 这里的重点不是「能传完」（那是 TestRoundTrip* 的事），而是三个容易写错的地方：
 *
 * 1. **偏移方向**：从第 N 字节继续，且 N 之前的字节不被覆盖、不被跳过。
 * 2. **摘要口径**：续传后接收方算出的 sha256 必须等于**整份文件**的 sha256，
 *    而不是「剩余部分」的。这一点错了会表现成「每次续传都报内容不一致」。
 * 3. **空偏移与满偏移**：0 字节文件、已完整的文件、比声明更大的旧文件，
 *    都不能让续传逻辑陷入死循环或凭空追加。
 *
 * 之所以能在没有真实断网的条件下测：续传的唯一输入是「上次落盘了多少字节」，
 * 只要在 Receive 之前把残件放好，走的就完全是同一条代码路径。
 *
 * ��「残件」到底是什么，必须说准：
 *
 * 续传的判据是 **.ydpart 残件 + .ydmeta 指纹 sidecar**，不是最终文件名。
 * 这一版的测试以前预置的是「最终文件名」（resume.bin）——可实现早就不看它了，
 * 于是那些用例其实**一次都没走过续传路径**：把残件预置逻辑整个删掉，
 * 它们照样全绿。这正是「只审读不算验证」的典型反例。
 * 现在预置的是真正的 .ydpart，并且用「发送端有没有出现校验前缀阶段」
 * 来证明续传真的发生了（见下面的 sawVerifying 断言）。
 */

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// newSliceReader 把一段字节包装成 io.Reader（避免为此引入额外的 import 逻辑）。
func newSliceReader(b []byte) *bytes.Reader {
	return bytes.NewReader(b)
}

// shaOfBytes 算一段字节的 sha256，用于断言「摘要覆盖整份文件」。
func shaOfBytes(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

/**
 * preplacePart 预置一个「上次传了一半」的残件。
 *
 * 写的是 .ydpart（传输中间态）并补上 .ydmeta 指纹 sidecar——
 * 缺 sidecar 的残件会被判为不可信（见 verifyPartPrefix），从零重传。
 */
func preplacePart(t *testing.T, dstDir, name string, content []byte) {
	t.Helper()
	pp := filepath.Join(dstDir, name) + partSuffix
	if err := os.WriteFile(pp, content, 0o644); err != nil {
		t.Fatalf("预置残件失败：%v", err)
	}
	sum := sha256.Sum256(content)
	writePartMeta(pp, partMeta{Size: int64(len(content)), Digest: hex.EncodeToString(sum[:])})
}

// TestResumeFromPartialFile 预置半截残件，验证只补传剩余部分且摘要正确。
func TestResumeFromPartialFile(t *testing.T) {
	srcDir := t.TempDir()
	dstDir := t.TempDir()

	const size = int64(3*1024*1024 + 12345) // 跨多个 1 MiB 分片，边界才有意义
	const sentinel = int64(1024*1024 + 7)   // 预置的「已收到」字节数

	path, wantSum := makeFile(t, srcDir, "resume.bin", size, 21)

	// 残件内容必须是真实文件的前 sentinel 字节：
	// 续传是「接着写」，拼出来的必须是原文件本身。
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("读取源文件失败：%v", err)
	}
	preplacePart(t, dstDir, "resume.bin", raw[:sentinel])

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

	/**
	 * sawVerifying 是「续传真的发生了」的唯一可靠信号。
	 *
	 * 发送端只在 startAt > 0 时才会先读一遍已有前缀来补齐摘要，
	 * 这段时间没有新字节上网，只报 Verifying=true 的进度。
	 * 没有这一步，说明残件没被认出来（白预置了），或者对方根本没给偏移。
	 */
	var sawVerifying bool
	var lastSent int64
	if _, err := Send(ctx, srv.Addr(), []FileEntry{{Name: "resume.bin", Path: path, Size: size}},
		func(p Progress) {
			if p.Verifying {
				sawVerifying = true
			}
			lastSent = p.BytesDone
		}); err != nil {
		t.Fatalf("发送失败：%v", err)
	}

	select {
	case err := <-errCh:
		t.Fatalf("接收失败：%v", err)
	case res := <-done:
		if !res.Verified {
			t.Errorf("续传后校验未通过")
		}
		if res.TotalBytes != size {
			t.Errorf("总字节应等于完整文件大小：got %d want %d", res.TotalBytes, size)
		}
	}

	if !sawVerifying {
		t.Errorf("没有出现「给已有前缀补摘要」阶段：残件没被认出来，续传路径没走到")
	}

	// 进度回调里最后一次的值必须回到「整份文件」的量级，而不是只有剩余部分
	if lastSent != size {
		t.Errorf("最终进度应等于文件总大小：got %d want %d", lastSent, size)
	}

	got := filepath.Join(dstDir, "resume.bin")
	if sum := shaOfFile(t, got); sum != wantSum {
		t.Errorf("续传后内容不一致（摘要口径很可能只算了剩余部分）")
	}
	if info, err := os.Stat(got); err != nil || info.Size() != size {
		t.Errorf("续传后大小不符：want %d", size)
	}
}

// TestResumeSkipsCompletedFile 已完整的残件不该重传，也不该报错。
func TestResumeSkipsCompletedFile(t *testing.T) {
	srcDir := t.TempDir()
	dstDir := t.TempDir()

	const size = int64(256 * 1024)
	path, wantSum := makeFile(t, srcDir, "done.bin", size, 22)

	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("读取源文件失败：%v", err)
	}
	// 残件已经是完整的：续传应当从末尾开始，一个字节都不用重传。
	preplacePart(t, dstDir, "done.bin", raw)

	srv := startServer(t)
	errCh := make(chan error, 1)
	done := make(chan Result, 1)
	go func() {
		res, err := srv.Receive(context.Background(), dstDir, nil)
		if err != nil {
			errCh <- err
			return
		}
		done <- res
	}()

	time.Sleep(120 * time.Millisecond)

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	// 完整的残件：发送端只补摘要，不发数据。
	var sawVerifying bool
	var maxSent int64
	if _, err := Send(ctx, srv.Addr(), []FileEntry{{Name: "done.bin", Path: path, Size: size}},
		func(p Progress) {
			if p.Verifying {
				sawVerifying = true
			}
			if p.BytesDone > maxSent {
				maxSent = p.BytesDone
			}
		}); err != nil {
		t.Fatalf("发送失败：%v", err)
	}

	select {
	case err := <-errCh:
		t.Fatalf("接收失败：%v", err)
	case res := <-done:
		if !res.Verified {
			t.Errorf("已完整文件仍应校验通过")
		}
	}
	if !sawVerifying {
		t.Errorf("完整残件应被认成断点（应出现补摘要阶段）")
	}
	if sum := shaOfFile(t, filepath.Join(dstDir, "done.bin")); sum != wantSum {
		t.Errorf("内容被意外改动")
	}
}

// TestResumeIgnoresOversizedPart 残件比声明更大（同名不同内容）时，必须丢弃重来。
func TestResumeIgnoresOversizedPart(t *testing.T) {
	srcDir := t.TempDir()
	dstDir := t.TempDir()

	const size = int64(200 * 1024)
	path, wantSum := makeFile(t, srcDir, "conflict.bin", size, 23)

	// 预置一个更大的残件：内容完全无关
	preplacePart(t, dstDir, "conflict.bin", make([]byte, size*2))

	srv := startServer(t)
	errCh := make(chan error, 1)
	done := make(chan Result, 1)
	go func() {
		res, err := srv.Receive(context.Background(), dstDir, nil)
		if err != nil {
			errCh <- err
			return
		}
		done <- res
	}()

	time.Sleep(120 * time.Millisecond)

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	// 比声明更大 → 不该被当成续传起点，必须从零重传。
	var sawVerifying bool
	if _, err := Send(ctx, srv.Addr(), []FileEntry{{Name: "conflict.bin", Path: path, Size: size}},
		func(p Progress) {
			if p.Verifying {
				sawVerifying = true
			}
		}); err != nil {
		t.Fatalf("发送失败：%v", err)
	}
	if sawVerifying {
		t.Errorf("比声明更大的残件不该被当成续传起点")
	}

	select {
	case err := <-errCh:
		t.Fatalf("接收失败：%v", err)
	case res := <-done:
		if !res.Verified {
			t.Errorf("重传后应校验通过")
		}
	}

	got := filepath.Join(dstDir, "conflict.bin")
	if info, err := os.Stat(got); err != nil || info.Size() != size {
		t.Errorf("应被重传成声明尺寸 %d，实际 %v", size, info)
	}
	if sum := shaOfFile(t, got); sum != wantSum {
		t.Errorf("重传后内容不一致")
	}
}

// TestResumeIgnoresPartWithoutSidecar 没有指纹 sidecar 的残件不可信，必须从零重来。
//
// 这条路径防的是「拿别的传输留下的残件冒充续传起点」：
// 按长度续传会拼出一个「前半是旧内容、后半是新内容」的错位文件，
// 而且照样落盘、照样自报成功。
func TestResumeIgnoresPartWithoutSidecar(t *testing.T) {
	srcDir := t.TempDir()
	dstDir := t.TempDir()

	const size = int64(128 * 1024)
	path, wantSum := makeFile(t, srcDir, "noside.bin", size, 24)

	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("读取源文件失败：%v", err)
	}
	// 只有 .ydpart，没有 .ydmeta。
	pp := filepath.Join(dstDir, "noside.bin") + partSuffix
	if err := os.WriteFile(pp, raw[:1024], 0o644); err != nil {
		t.Fatalf("预置残件失败：%v", err)
	}

	srv := startServer(t)
	errCh := make(chan error, 1)
	done := make(chan Result, 1)
	go func() {
		res, err := srv.Receive(context.Background(), dstDir, nil)
		if err != nil {
			errCh <- err
			return
		}
		done <- res
	}()

	time.Sleep(120 * time.Millisecond)

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	var sawVerifying bool
	if _, err := Send(ctx, srv.Addr(), []FileEntry{{Name: "noside.bin", Path: path, Size: size}},
		func(p Progress) {
			if p.Verifying {
				sawVerifying = true
			}
		}); err != nil {
		t.Fatalf("发送失败：%v", err)
	}
	if sawVerifying {
		t.Errorf("没有指纹 sidecar 的残件不该被当成续传起点")
	}

	select {
	case err := <-errCh:
		t.Fatalf("接收失败：%v", err)
	case res := <-done:
		if !res.Verified {
			t.Errorf("重传后应校验通过")
		}
	}
	if sum := shaOfFile(t, filepath.Join(dstDir, "noside.bin")); sum != wantSum {
		t.Errorf("重传后内容不一致")
	}
}

// TestReceiveIntoFileOffsetAppends 直接验证落盘函数：偏移之后是追加而不是截断。
func TestReceiveIntoFileOffsetAppends(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "append.bin")

	full := make([]byte, 4096)
	for i := range full {
		full[i] = byte(i & 0xff)
	}
	const offset = 1000

	// 先写入前缀，模拟上次传到这里断了
	if err := os.WriteFile(target, full[:offset], 0o644); err != nil {
		t.Fatalf("预置前缀失败：%v", err)
	}

	reader := newSliceReader(full[offset:])
	written, sum, err := receiveIntoFile(reader, target, int64(len(full)), offset, nil, nil)
	if err != nil {
		t.Fatalf("续写失败：%v", err)
	}
	if written != int64(len(full)) {
		t.Errorf("返回的写入量应含偏移：got %d want %d", written, len(full))
	}

	got, err := os.ReadFile(target)
	if err != nil {
		t.Fatalf("读取结果失败：%v", err)
	}
	if len(got) != len(full) {
		t.Fatalf("大小不符：got %d want %d", len(got), len(full))
	}
	for i := range full {
		if got[i] != full[i] {
			t.Fatalf("第 %d 字节不一致（说明偏移处理错了）", i)
		}
	}

	// 摘要必须是整份文件的
	if want := shaOfBytes(full); sum != want {
		t.Errorf("摘要口径错误：应为整份文件的 sha256")
	}
}
