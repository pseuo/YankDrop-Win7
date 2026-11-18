package transfer

/**
 * v0.5 传输层新增能力的回归测试。
 *
 * 这一轮改了三件容易「看起来对、实际错」的事：
 *
 *  1. 断点续传改以 `.ydpart` 为准（此前以目标文件为准，在默认的改名策略下
 *     永远命不中，等于没做）；
 *  2. 收件确认（decision 帧）——拒绝必须是**干净的失败**，不能落半截文件；
 *  3. 文本条目与总量/指纹限制。
 *
 * 所以每个用例都盯一个具体的错误行为，而不是笼统地「能传完」。
 */

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

// TestResumeFromPartFileUnderRenamePolicy 是这次修复的核心：
// 默认策略是「同名自动改名」，续传判据必须与最终名字解耦。
func TestResumeFromPartFileUnderRenamePolicy(t *testing.T) {
	srcDir, dstDir := t.TempDir(), t.TempDir()

	const size = int64(6*1024*1024 + 7)
	const offset = int64(5*1024*1024 + 3) // 已传大半，剩余 < 1 MiB

	path, wantSum := makeFile(t, srcDir, "big.bin", size, 41)
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("读取源文件失败：%v", err)
	}

	// 上一次传输中断，留下 .ydpart（内容是正确的真实前缀）。
	// 新机制下，上次会话还会随写入进度留下 .ydmeta 内容指纹（writePartMeta）：
	// 没有指纹的残件会被判为「不可信」而从零重传——那是防「同名异容残件
	// 按长度续传拼出错位文件」的校验，所以模拟上次会话必须把指纹一起补上。
	part := filepath.Join(dstDir, "big.bin"+PartSuffix())
	if err := os.WriteFile(part, raw[:offset], 0o644); err != nil {
		t.Fatalf("预置 .ydpart 失败：%v", err)
	}
	prefixHash := sha256.Sum256(raw[:offset])
	writePartMeta(part, partMeta{Size: offset, Digest: hex.EncodeToString(prefixHash[:])})
	// 同时放一个同名旧文件，确保走「改名」分支而不是覆盖
	if err := os.WriteFile(filepath.Join(dstDir, "big.bin"), []byte("OLD CONTENT"), 0o644); err != nil {
		t.Fatalf("预置同名文件失败：%v", err)
	}

	srv := startServer(t)
	type outcome struct {
		res Result
		err error
	}
	done := make(chan outcome, 1)
	go func() {
		res, err := srv.ReceiveWithOptions(context.Background(), dstDir,
			ReceiveOptions{ConflictPolicy: ConflictRename}, nil)
		done <- outcome{res, err}
	}()
	time.Sleep(120 * time.Millisecond)

	var firstProgress int64 = -1
	var sawVerifying bool
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	if _, err := Send(ctx, srv.Addr(), []FileEntry{{Name: "big.bin", Path: path, Size: size}},
		func(p Progress) {
			// 续传前会先为前缀补摘要，那一阶段的 done 是「已哈希字节」，
			// 不是「已上网字节」，不能拿来判断「有没有真的跳过前缀」。
			if p.Verifying {
				sawVerifying = true
				return
			}
			if firstProgress < 0 {
				firstProgress = p.BytesDone
			}
		}); err != nil {
		t.Fatalf("发送失败：%v", err)
	}
	if !sawVerifying {
		t.Error("续传时应先报「校验已有数据」阶段，否则界面会停在某个百分比上一动不动")
	}

	out := <-done
	if out.err != nil {
		t.Fatalf("接收失败：%v", out.err)
	}
	if !out.res.Verified {
		t.Errorf("续传后应校验通过")
	}

	// 关键断言：第一次进度回调就应该接近断点，而不是从 0 重新开始。
	// 不做续传时第一次回调最多一个分片（1 MiB），这里预置了 5 MiB。
	if firstProgress < 4*1024*1024 {
		t.Fatalf("没有从 .ydpart 续传：首次进度 %d 字节，期望 ≥ 断点 %d", firstProgress, offset)
	}

	// 最终文件必须按改名策略落到 big (2).bin，且旧文件原样保留
	if got, _ := os.ReadFile(filepath.Join(dstDir, "big.bin")); string(got) != "OLD CONTENT" {
		t.Fatalf("旧文件被覆盖了")
	}
	renamed := filepath.Join(dstDir, "big (2).bin")
	if sum := shaOfFile(t, renamed); sum != wantSum {
		t.Fatalf("续传结果内容不一致")
	}
	if len(out.res.SavedPaths) != 1 || out.res.SavedPaths[0] != renamed {
		t.Fatalf("SavedPaths=%v，期望 [%s]", out.res.SavedPaths, renamed)
	}
	// 临时文件必须已经消失（完成即改名）
	if _, err := os.Stat(part); !os.IsNotExist(err) {
		t.Fatalf(".ydpart 应在完成后被改名，实际仍存在")
	}
}

// TestDecisionRejectWritesNothing 验证「拒收」是干净的：不落盘、返回语义化错误。
func TestDecisionRejectWritesNothing(t *testing.T) {
	srcDir, dstDir := t.TempDir(), t.TempDir()
	const size = int64(512 * 1024)
	path, _ := makeFile(t, srcDir, "reject.bin", size, 42)

	srv := startServer(t)
	done := make(chan error, 1)
	go func() {
		_, err := srv.ReceiveWithOptions(context.Background(), dstDir, ReceiveOptions{
			ConflictPolicy: ConflictRename,
			Decide: func(context.Context, Offer) bool {
				return false
			},
		}, nil)
		done <- err
	}()
	time.Sleep(120 * time.Millisecond)

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	_, err := Send(ctx, srv.Addr(), []FileEntry{{Name: "reject.bin", Path: path, Size: size}}, nil)
	if !errors.Is(err, ErrRejected) {
		t.Fatalf("发送端应收到 ErrRejected，实际 %v", err)
	}
	// 接收端同样应该把这个当成「拒收」而不是一般错误
	if recvErr := <-done; !errors.Is(recvErr, ErrRejected) {
		t.Fatalf("接收端应返回 ErrRejected，实际 %v", recvErr)
	}

	entries, _ := os.ReadDir(dstDir)
	if len(entries) != 0 {
		t.Fatalf("拒收后不应留下任何文件，实际：%v", entries)
	}
}

// TestTextEntryGoesToClipboardCallback 验证「发一段话」走文本通道、不落盘。
func TestTextEntryGoesToClipboardCallback(t *testing.T) {
	dstDir := t.TempDir()
	srcDir := t.TempDir()

	const content = "https://example.com/一个链接\n第二行"
	tmp := filepath.Join(srcDir, "clip.txt")
	if err := os.WriteFile(tmp, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}

	var mu sync.Mutex
	var got []string

	srv := startServer(t)
	type outcome struct {
		res Result
		err error
	}
	done := make(chan outcome, 1)
	go func() {
		res, err := srv.ReceiveWithOptions(context.Background(), dstDir, ReceiveOptions{
			OnText: func(s string) {
				mu.Lock()
				got = append(got, s)
				mu.Unlock()
			},
		}, nil)
		done <- outcome{res, err}
	}()
	time.Sleep(120 * time.Millisecond)

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if _, err := Send(ctx, srv.Addr(), []FileEntry{{
		Name: "剪贴板.txt", Path: tmp, Size: int64(len(content)), Text: true,
	}}, nil); err != nil {
		t.Fatalf("发送失败：%v", err)
	}

	out := <-done
	if out.err != nil {
		t.Fatalf("接收失败：%v", out.err)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(got) != 1 || got[0] != content {
		t.Fatalf("文本回调内容不符：%q", got)
	}
	if len(out.res.Texts) != 1 || out.res.Texts[0] != content {
		t.Fatalf("Result.Texts 不符：%q", out.res.Texts)
	}
	if len(out.res.SavedPaths) != 0 {
		t.Fatalf("文本不应落盘，实际写了 %v", out.res.SavedPaths)
	}
	if entries, _ := os.ReadDir(dstDir); len(entries) != 0 {
		t.Fatalf("收件目录应为空，实际：%v", entries)
	}
}

// TestMaxBytesRejectsBeforeStreaming 验证超限在开流之前就被拒，且原因回传。
func TestMaxBytesRejectsBeforeStreaming(t *testing.T) {
	srcDir, dstDir := t.TempDir(), t.TempDir()
	path, _ := makeFile(t, srcDir, "huge.bin", 2*1024*1024, 43)

	srv := startServer(t)
	go func() {
		_, _ = srv.ReceiveWithOptions(context.Background(), dstDir, ReceiveOptions{
			MaxBytes: 1024, // 1 KiB，必然超
		}, nil)
	}()
	time.Sleep(120 * time.Millisecond)

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	_, err := Send(ctx, srv.Addr(), []FileEntry{{Name: "huge.bin", Path: path, Size: 2 * 1024 * 1024}}, nil)
	if err == nil {
		t.Fatalf("超限时发送端应收到错误")
	}
	if entries, _ := os.ReadDir(dstDir); len(entries) != 0 {
		t.Fatalf("超限不应留下文件，实际：%v", entries)
	}
}

// TestFingerprintMismatchFailsHandshake 验证「冒充的接收方」连不上。
func TestFingerprintMismatchFailsHandshake(t *testing.T) {
	srcDir := t.TempDir()
	path, _ := makeFile(t, srcDir, "a.bin", 4096, 44)
	srv := startServer(t)

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_, err := SendWithOptions(ctx, srv.Addr(), []FileEntry{{Name: "a.bin", Path: path, Size: 4096}},
		SendOptions{ExpectedFingerprint: "0000000000000000000000000000000000000000000000000000000000000000"}, nil)
	if err == nil {
		t.Fatalf("指纹不匹配时不应连上")
	}
}

// TestFingerprintMatchSucceeds 验证正确指纹不影响正常传输。
func TestFingerprintMatchSucceeds(t *testing.T) {
	srcDir, dstDir := t.TempDir(), t.TempDir()
	path, wantSum := makeFile(t, srcDir, "ok.bin", 128*1024, 45)

	srv := startServer(t)
	type outcome struct {
		res Result
		err error
	}
	done := make(chan outcome, 1)
	go func() {
		res, err := srv.ReceiveWithOptions(context.Background(), dstDir, ReceiveOptions{}, nil)
		done <- outcome{res, err}
	}()
	time.Sleep(120 * time.Millisecond)

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if _, err := SendWithOptions(ctx, srv.Addr(), []FileEntry{{Name: "ok.bin", Path: path, Size: 128 * 1024}},
		SendOptions{ExpectedFingerprint: CertificateFingerprint()}, nil); err != nil {
		t.Fatalf("指纹一致时不应失败：%v", err)
	}
	out := <-done
	if out.err != nil || !out.res.Verified {
		t.Fatalf("接收结果异常：%+v %v", out.res, out.err)
	}
	if sum := shaOfFile(t, filepath.Join(dstDir, "ok.bin")); sum != wantSum {
		t.Fatalf("内容不一致")
	}
}
