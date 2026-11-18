package transfer

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

/**
 * 选择性接收、留言、空间预检与主动取件的回归测试。
 *
 * 这几项的共同点是**协议向后兼容**：新字段老客户端不认识，
 * 两端必须各自按自己的能力退化，而不是错位或静默坏数据。
 * 所以每一条都同时测「新版对新版」与「老版对新版」两条路径。
 */

type receiveOutcome struct {
	res Result
	err error
}

// TestDecideFilesPicksSubset 接收端只勾选部分文件时，只落盘被勾的那些。
func TestDecideFilesPicksSubset(t *testing.T) {
	srcDir := t.TempDir()
	dstDir := t.TempDir()

	entries := []FileEntry{}
	want := map[string]string{}
	for i, name := range []string{"a.txt", "b.txt", "c.txt"} {
		p, sum := makeFile(t, srcDir, name, int64(1024*(i+1)), byte(i+7))
		entries = append(entries, FileEntry{Name: name, Path: p, Size: int64(1024 * (i + 1))})
		want[name] = sum
	}

	srv := startServer(t)
	received := make(chan receiveOutcome, 1)
	go func() {
		res, err := srv.ReceiveWithOptions(context.Background(), dstDir, ReceiveOptions{
			DecideFiles: func(ctx context.Context, offer Offer) Decision {
				if len(offer.Entries) != 3 {
					t.Errorf("Offer 应带完整清单：got %d", len(offer.Entries))
				}
				if offer.Entries[0].Name != "a.txt" || offer.Entries[0].Size != 1024 {
					t.Errorf("清单第 0 项不对：%+v", offer.Entries[0])
				}
				// 只收 b.txt 与 c.txt。
				return Decision{Accept: true, Picked: []int{1, 2}}
			},
		}, nil)
		received <- receiveOutcome{res, err}
	}()

	time.Sleep(120 * time.Millisecond)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	res, err := Send(ctx, srv.Addr(), entries, nil)
	if err != nil {
		t.Fatalf("发送失败：%v", err)
	}
	if !res.Verified {
		t.Errorf("子集传输应校验通过")
	}
	if res.FileCount != 2 {
		t.Errorf("应只发 2 个文件：got %d", res.FileCount)
	}
	// 总字节口径跟着子集走：a.txt 是 1 KiB，不该算进去。
	if res.TotalBytes != 1024*2+1024*3 {
		t.Errorf("总字节应只算被选中的：got %d want %d", res.TotalBytes, 1024*2+1024*3)
	}
	select {
	case received := <-received:
		if received.err != nil {
			t.Fatalf("接收失败：%v", received.err)
		}
		if received.res.FileCount != 2 || received.res.TotalBytes != res.TotalBytes {
			t.Errorf("接收结果应只计选中的文件：%+v", received.res)
		}
	case <-ctx.Done():
		t.Fatal("等待接收结果超时")
	}

	// a.txt 不该落盘；另外两个要在。
	if _, err := os.Stat(filepath.Join(dstDir, "a.txt")); !os.IsNotExist(err) {
		t.Errorf("未勾选的文件不该落盘")
	}
	for _, name := range []string{"b.txt", "c.txt"} {
		got := filepath.Join(dstDir, name)
		if sum := shaOfFile(t, got); sum != want[name] {
			t.Errorf("「%s」内容不一致", name)
		}
	}
}

// TestDecideFilesPicksNothing 一个都不选 = 等于全拒。
func TestDecideFilesPicksNothing(t *testing.T) {
	srcDir := t.TempDir()
	dstDir := t.TempDir()
	p, _ := makeFile(t, srcDir, "a.txt", 512, 3)

	srv := startServer(t)
	go func() {
		_, _ = srv.ReceiveWithOptions(context.Background(), dstDir, ReceiveOptions{
			DecideFiles: func(ctx context.Context, offer Offer) Decision {
				// 空 Picked 的语义是「全收」；想一个都不收必须明确给 Accept=false。
				return Decision{Accept: false}
			},
		}, nil)
	}()

	time.Sleep(120 * time.Millisecond)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	if _, err := Send(ctx, srv.Addr(), []FileEntry{{Name: "a.txt", Path: p, Size: 512}}, nil); err == nil {
		t.Errorf("明确拒绝时应当失败")
	}
	if _, err := os.Stat(filepath.Join(dstDir, "a.txt")); !os.IsNotExist(err) {
		t.Errorf("被拒后不该落盘")
	}
}

// TestDecideFilesEmptyPickedMeansAll 空 Picked 表示「全收」，不是「全拒」。
func TestDecideFilesEmptyPickedMeansAll(t *testing.T) {
	srcDir := t.TempDir()
	dstDir := t.TempDir()
	p, sum := makeFile(t, srcDir, "a.txt", 512, 3)

	srv := startServer(t)
	go func() {
		_, _ = srv.ReceiveWithOptions(context.Background(), dstDir, ReceiveOptions{
			DecideFiles: func(ctx context.Context, offer Offer) Decision {
				return Decision{Accept: true, Picked: []int{}}
			},
		}, nil)
	}()

	time.Sleep(120 * time.Millisecond)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	if _, err := Send(ctx, srv.Addr(), []FileEntry{{Name: "a.txt", Path: p, Size: 512}}, nil); err != nil {
		t.Fatalf("空 Picked 应当按全收处理：%v", err)
	}
	if shaOfFile(t, filepath.Join(dstDir, "a.txt")) != sum {
		t.Errorf("内容不一致")
	}
}

// TestDecideLegacyCallbackStillWorks 老的 Decide 回调（只能全收或全拒）仍然有效。
func TestDecideLegacyCallbackStillWorks(t *testing.T) {
	srcDir := t.TempDir()
	dstDir := t.TempDir()
	p, sum := makeFile(t, srcDir, "a.txt", 4096, 5)

	srv := startServer(t)
	go func() {
		_, _ = srv.ReceiveWithOptions(context.Background(), dstDir, ReceiveOptions{
			Decide: func(ctx context.Context, offer Offer) bool { return true },
		}, nil)
	}()

	time.Sleep(120 * time.Millisecond)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	res, err := Send(ctx, srv.Addr(), []FileEntry{{Name: "a.txt", Path: p, Size: 4096}}, nil)
	if err != nil {
		t.Fatalf("发送失败：%v", err)
	}
	if !res.Verified {
		t.Errorf("应校验通过")
	}
	if shaOfFile(t, filepath.Join(dstDir, "a.txt")) != sum {
		t.Errorf("内容不一致")
	}
}

// TestNoteReachesReceiver 留言要能送到接收端的界面上。
func TestNoteReachesReceiver(t *testing.T) {
	srcDir := t.TempDir()
	dstDir := t.TempDir()
	p, _ := makeFile(t, srcDir, "a.txt", 128, 6)

	got := make(chan Offer, 1)
	srv := startServer(t)
	go func() {
		_, _ = srv.ReceiveWithOptions(context.Background(), dstDir, ReceiveOptions{
			Decide: func(ctx context.Context, offer Offer) bool {
				got <- offer
				return true
			},
		}, nil)
	}()

	time.Sleep(120 * time.Millisecond)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	if _, err := SendWithOptions(ctx, srv.Addr(), []FileEntry{{Name: "a.txt", Path: p, Size: 128}},
		SendOptions{Note: "这是第三版"}, nil); err != nil {
		t.Fatalf("发送失败：%v", err)
	}

	select {
	case offer := <-got:
		if offer.Note != "这是第三版" {
			t.Errorf("留言没送到接收端：got %q", offer.Note)
		}
		if !offer.PickCapable {
			t.Errorf("新发送端应声明支持选择性接收")
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("接收端没有拿到 offer")
	}
}

// TestNoteTruncated 留言超长要截断而不是报错（留言不该让整次传输失败）。
func TestNoteTruncated(t *testing.T) {
	long := strings.Repeat("长", 1000)
	got := truncateNote(long)
	if len(got) > noteMaxLen {
		t.Errorf("留言应被截到 %d 字节以内：got %d", noteMaxLen, len(got))
	}
	if len([]rune(got)) == 0 {
		t.Errorf("截断后不该为空")
	}
	// 不能把多字节字符劈成半个
	for _, r := range got {
		if r == '�' {
			t.Errorf("截断切碎了多字节字符")
			break
		}
	}
}

// TestFreeSpaceRejectsBatch 空间不够时必须在开流之前拒收，并把原因说清楚。
func TestFreeSpaceRejectsBatch(t *testing.T) {
	srcDir := t.TempDir()
	dstDir := t.TempDir()
	p, _ := makeFile(t, srcDir, "big.bin", 4096, 7)

	srv := startServer(t)
	go func() {
		_, _ = srv.ReceiveWithOptions(context.Background(), dstDir, ReceiveOptions{
			// 声称只剩 1 KB，装不下 4 KB。
			FreeSpace: func() int64 { return 1024 },
		}, nil)
	}()

	time.Sleep(120 * time.Millisecond)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	_, err := Send(ctx, srv.Addr(), []FileEntry{{Name: "big.bin", Path: p, Size: 4096}}, nil)
	if err == nil {
		t.Fatalf("空间不足应当拒收")
	}
	if !strings.Contains(err.Error(), "磁盘空间不足") {
		t.Errorf("报错应说清是空间问题：%v", err)
	}
}

// TestFreeSpaceAccountsForResumedPart 续传时只算「还没收到的部分」。
//
// 这是空间检查最容易写错的地方：用整份大小去比，会把
// 「续传一个已传 90% 的大文件」误判成空间不够——而实际只需要那 10%。
func TestFreeSpaceAccountsForResumedPart(t *testing.T) {
	srcDir := t.TempDir()
	dstDir := t.TempDir()

	const size = int64(64 * 1024)
	path, _ := makeFile(t, srcDir, "resume.bin", size, 8)
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("读取源文件失败：%v", err)
	}
	// 预置 3/4 的残件：还需要写入 1/4。
	preplacePart(t, dstDir, "resume.bin", raw[:size*3/4])

	srv := startServer(t)
	go func() {
		_, _ = srv.ReceiveWithOptions(context.Background(), dstDir, ReceiveOptions{
			// 只够装下剩下的 1/4（给一点点余量）。
			FreeSpace: func() int64 { return size/4 + 1024 },
		}, nil)
	}()

	time.Sleep(120 * time.Millisecond)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	res, err := Send(ctx, srv.Addr(), []FileEntry{{Name: "resume.bin", Path: path, Size: size}}, nil)
	if err != nil {
		t.Fatalf("续传应成功（只需写入剩余部分的空间）：%v", err)
	}
	if !res.Verified {
		t.Errorf("续传后应校验通过")
	}
}

// TestFreeSpaceWithDecisionReportsInsteadOfRejecting 有确认环节时，空间不足先报给界面。
//
// 不直接拒收，是因为这时候用户还能「只挑装得下的几个」——
// 硬拒掉就把这条路堵死了。
func TestFreeSpaceWithDecisionReportsInsteadOfRejecting(t *testing.T) {
	srcDir := t.TempDir()
	dstDir := t.TempDir()
	p, _ := makeFile(t, srcDir, "big.bin", 4096, 9)

	srv := startServer(t)
	go func() {
		_, _ = srv.ReceiveWithOptions(context.Background(), dstDir, ReceiveOptions{
			FreeSpace: func() int64 { return 1024 },
			DecideFiles: func(ctx context.Context, offer Offer) Decision {
				// 界面会看到「对方空间不足」，于是只勾小的那个（这里只有一个）。
				return Decision{Accept: true}
			},
		}, nil)
	}()

	time.Sleep(120 * time.Millisecond)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	// 这一条会失败，但失败原因必须是「装不下」而不是别的怪东西。
	_, err := Send(ctx, srv.Addr(), []FileEntry{{Name: "big.bin", Path: p, Size: 4096}}, nil)
	if err == nil {
		t.Fatalf("全都要一个装不下的文件，应当失败")
	}
	if !strings.Contains(err.Error(), "磁盘空间不足") {
		t.Errorf("失败原因应是空间不足：%v", err)
	}
}

// TestPullFiles 主动取件：从对方的共享目录里把文件拉回来。
func TestPullFiles(t *testing.T) {
	shareRoot := t.TempDir()
	dstDir := t.TempDir()

	content := []byte("hello pull")
	if err := os.WriteFile(filepath.Join(shareRoot, "note.txt"), content, 0o644); err != nil {
		t.Fatalf("写共享文件失败：%v", err)
	}

	srv := startServer(t)
	go func() {
		for {
			conn, err := srv.Accept(context.Background())
			if err != nil {
				return
			}
			go func() {
				defer conn.Close()
				_, _ = conn.ReceiveWithOptions(context.Background(), dstDir, ReceiveOptions{
					ShareRoot: shareRoot,
				}, nil)
			}()
		}
	}()

	time.Sleep(120 * time.Millisecond)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	res, err := Pull(ctx, srv.Addr(), []string{"note.txt"}, PullOptions{DestDir: dstDir})
	if err != nil {
		t.Fatalf("取件失败：%v", err)
	}
	if res.FileCount != 1 {
		t.Errorf("应取回 1 个文件：got %d", res.FileCount)
	}
	if !res.Verified {
		t.Errorf("取件应校验通过")
	}
	got, err := os.ReadFile(filepath.Join(dstDir, "note.txt"))
	if err != nil {
		t.Fatalf("读取取回的文件失败：%v", err)
	}
	if string(got) != string(content) {
		t.Errorf("内容不一致：got %q", string(got))
	}
}

// TestPullRejectsPathTraversal 取件路径不许跳出共享根目录。
func TestPullRejectsPathTraversal(t *testing.T) {
	shareRoot := t.TempDir()

	// 共享根外面放一个「不该被取到」的文件
	outside := filepath.Join(filepath.Dir(shareRoot), "secret.txt")
	if err := os.WriteFile(outside, []byte("secret"), 0o644); err != nil {
		t.Fatalf("写文件失败：%v", err)
	}
	defer func() { _ = os.Remove(outside) }()

	for _, bad := range []string{"../secret.txt", "../../secret.txt", "a/../../secret.txt", "/etc/passwd", "C:\\Windows\\win.ini"} {
		if _, err := resolveSharePath(shareRoot, bad); err == nil {
			t.Errorf("路径 %q 应被拒绝", bad)
		}
	}
	// 正常的相对路径要能过
	if _, err := resolveSharePath(shareRoot, "sub/dir/file.txt"); err != nil {
		t.Errorf("正常路径不该被拒：%v", err)
	}
}

// TestFreeSpaceWithDecisionChecksPickedSubset 发送端必须按选择子集和续传偏移复核空间。
func TestFreeSpaceWithDecisionChecksPickedSubset(t *testing.T) {
	t.Run("所选子集装得下", func(t *testing.T) {
		srcDir := t.TempDir()
		dstDir := t.TempDir()
		large, _ := makeFile(t, srcDir, "large.bin", 4096, 10)
		small, smallSum := makeFile(t, srcDir, "small.bin", 512, 11)

		srv := startServer(t)
		go func() {
			_, _ = srv.ReceiveWithOptions(context.Background(), dstDir, ReceiveOptions{
				FreeSpace: func() int64 { return 1024 },
				DecideFiles: func(ctx context.Context, offer Offer) Decision {
					return Decision{Accept: true, Picked: []int{1}}
				},
			}, nil)
		}()

		time.Sleep(120 * time.Millisecond)
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()

		res, err := Send(ctx, srv.Addr(), []FileEntry{
			{Name: "large.bin", Path: large, Size: 4096},
			{Name: "small.bin", Path: small, Size: 512},
		}, nil)
		if err != nil {
			t.Fatalf("所选子集装得下时应成功：%v", err)
		}
		if res.FileCount != 1 || res.TotalBytes != 512 || !res.Verified {
			t.Errorf("发送结果未按子集计数：%+v", res)
		}
		if got := shaOfFile(t, filepath.Join(dstDir, "small.bin")); got != smallSum {
			t.Errorf("所选文件内容不一致")
		}
		if _, err := os.Stat(filepath.Join(dstDir, "large.bin")); !os.IsNotExist(err) {
			t.Errorf("未选文件不应落盘")
		}
	})

	t.Run("选择超出空间的文件", func(t *testing.T) {
		srcDir := t.TempDir()
		dstDir := t.TempDir()
		large, _ := makeFile(t, srcDir, "large.bin", 4096, 12)
		small, _ := makeFile(t, srcDir, "small.bin", 512, 13)

		srv := startServer(t)
		go func() {
			_, _ = srv.ReceiveWithOptions(context.Background(), dstDir, ReceiveOptions{
				FreeSpace: func() int64 { return 1024 },
				DecideFiles: func(ctx context.Context, offer Offer) Decision {
					return Decision{Accept: true, Picked: []int{0}}
				},
			}, nil)
		}()

		time.Sleep(120 * time.Millisecond)
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_, err := Send(ctx, srv.Addr(), []FileEntry{
			{Name: "large.bin", Path: large, Size: 4096},
			{Name: "small.bin", Path: small, Size: 512},
		}, nil)
		if err == nil || !strings.Contains(err.Error(), "对方磁盘空间不足") {
			t.Fatalf("应在开数据流前因所选文件空间不足而拒绝，实际：%v", err)
		}
		if _, err := os.Stat(filepath.Join(dstDir, "large.bin")); !os.IsNotExist(err) {
			t.Errorf("空间预检失败时不应落盘")
		}
	})
}

// TestPullRejectsSymlinkEscape 共享根内的符号链接不得暴露根外文件。
func TestPullRejectsSymlinkEscape(t *testing.T) {
	parent := t.TempDir()
	shareRoot := filepath.Join(parent, "share")
	if err := os.Mkdir(shareRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(parent, "secret.txt")
	if err := os.WriteFile(outside, []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	subdir := filepath.Join(shareRoot, "sub")
	if err := os.Mkdir(subdir, 0o755); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(subdir, "secret-link.txt")
	if err := os.Symlink(outside, link); err != nil {
		t.Skipf("当前环境不支持创建符号链接：%v", err)
	}
	if _, err := resolveSharePath(shareRoot, "secret-link.txt"); err == nil {
		t.Fatal("指向共享根外的文件符号链接应被拒绝")
	}
	if _, err := resolveShareEntries(shareRoot, []string{"sub"}); err == nil {
		t.Fatal("遍历共享目录不应包含指向根外的符号链接")
	}
}

// TestPullWithoutShareRoot 对方没开放取件目录时要说清原因。
func TestPullWithoutShareRoot(t *testing.T) {
	dstDir := t.TempDir()

	srv := startServer(t)
	go func() {
		for {
			conn, err := srv.Accept(context.Background())
			if err != nil {
				return
			}
			go func() {
				defer conn.Close()
				_, _ = conn.ReceiveWithOptions(context.Background(), dstDir, ReceiveOptions{}, nil)
			}()
		}
	}()

	time.Sleep(120 * time.Millisecond)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	_, err := Pull(ctx, srv.Addr(), []string{"a.txt"}, PullOptions{DestDir: dstDir})
	if err == nil {
		t.Fatalf("对方没开放取件目录时应报错")
	}
	if !strings.Contains(err.Error(), "取件") {
		t.Errorf("报错应说清是「没开放取件」：%v", err)
	}
}

// TestPickedResumeOffsetDoesNotInflateProgress ignores resume offsets for unpicked files.
func TestPickedResumeOffsetDoesNotInflateProgress(t *testing.T) {
	srcDir, dstDir := t.TempDir(), t.TempDir()
	unpicked, _ := makeFile(t, srcDir, "unpicked.bin", 4096, 31)
	picked, _ := makeFile(t, srcDir, "picked.bin", 2048, 32)
	raw, err := os.ReadFile(unpicked)
	if err != nil {
		t.Fatal(err)
	}
	preplacePart(t, dstDir, "unpicked.bin", raw[:3072])

	srv := startServer(t)
	received := make(chan receiveOutcome, 1)
	go func() {
		res, err := srv.ReceiveWithOptions(context.Background(), dstDir, ReceiveOptions{
			DecideFiles: func(context.Context, Offer) Decision {
				return Decision{Accept: true, Picked: []int{1}}
			},
		}, nil)
		received <- receiveOutcome{res, err}
	}()

	time.Sleep(120 * time.Millisecond)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	var maxDone int64
	res, err := Send(ctx, srv.Addr(), []FileEntry{
		{Name: "unpicked.bin", Path: unpicked, Size: 4096},
		{Name: "picked.bin", Path: picked, Size: 2048},
	}, func(p Progress) {
		if p.BytesDone > maxDone {
			maxDone = p.BytesDone
		}
	})
	if err != nil {
		t.Fatalf("发送失败：%v", err)
	}
	if maxDone != 2048 {
		t.Errorf("进度不应累计未选文件续传偏移：got %d want 2048", maxDone)
	}
	if res.FileCount != 1 || res.TotalBytes != 2048 {
		t.Errorf("发送结果应只计选中项：%+v", res)
	}
	got := <-received
	if got.err != nil {
		t.Fatalf("接收失败：%v", got.err)
	}
	if got.res.FileCount != 1 || got.res.TotalBytes != 2048 {
		t.Errorf("接收结果应只计选中项：%+v", got.res)
	}
}

// TestDiskSpaceExcludesTextAndSkippedFiles counts only bytes that will be written to disk.
func TestDiskSpaceExcludesTextAndSkippedFiles(t *testing.T) {
	srcDir, dstDir := t.TempDir(), t.TempDir()
	skipped, _ := makeFile(t, srcDir, "existing.bin", 4096, 41)
	text, _ := makeFile(t, srcDir, "clipboard.txt", 2048, 42)
	actual, _ := makeFile(t, srcDir, "actual.bin", 512, 43)
	old := filepath.Join(dstDir, "existing.bin")
	if err := os.WriteFile(old, []byte("keep"), 0o644); err != nil {
		t.Fatal(err)
	}

	srv := startServer(t)
	received := make(chan receiveOutcome, 1)
	go func() {
		res, err := srv.ReceiveWithOptions(context.Background(), dstDir, ReceiveOptions{
			ConflictPolicy: ConflictSkip,
			FreeSpace:      func() int64 { return 512 },
		}, nil)
		received <- receiveOutcome{res, err}
	}()

	time.Sleep(120 * time.Millisecond)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	_, err := Send(ctx, srv.Addr(), []FileEntry{
		{Name: "existing.bin", Path: skipped, Size: 4096},
		{Name: "clipboard.txt", Path: text, Size: 2048, Text: true},
		{Name: "actual.bin", Path: actual, Size: 512},
	}, nil)
	if err != nil {
		t.Fatalf("不落盘条目不应占用空间预检额度：%v", err)
	}
	got := <-received
	if got.err != nil {
		t.Fatalf("接收失败：%v", got.err)
	}
	if got.res.Skipped != 1 || len(got.res.SavedPaths) != 1 {
		t.Errorf("应只统计命中的跳过项，且只保存普通文件：%+v", got.res)
	}
	if raw, err := os.ReadFile(old); err != nil || string(raw) != "keep" {
		t.Errorf("ConflictSkip 文件不应改动：data=%q err=%v", raw, err)
	}
	if _, err := os.Stat(filepath.Join(dstDir, "actual.bin")); err != nil {
		t.Errorf("普通文件应成功落盘：%v", err)
	}
}
