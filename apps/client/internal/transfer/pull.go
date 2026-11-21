package transfer

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"

	"github.com/quic-go/quic-go"
)

/**
 * 主动取件（pull）：从对方那里把文件**拉**到本机。
 *
 * 为什么要有这个方向：常规传输永远是「我推给你」。但真实场景里有一类
 * 请求是反过来的——「我需要你机器上那个文件」。没有 pull 时唯一的办法是
 * 让对方打开客户端、找到文件、拖给你——三步，其中两步要对方配合。
 *
 * 协议形状刻意与常规传输对称，于是断点续传、sha256 校验、路径清洗
 * 这些机制全部直接可用：
 *
 *   取件方 → pull-req（要哪些相对路径）
 *   被取方 → pull-res（能不能取）+ manifest（这些文件的清单）
 *   取件方 → resume（从第几字节续）
 *   被取方 → 逐个文件流（file-begin / 字节 / file-end）
 *   被取方 → digests（逐文件摘要）
 *
 * 老接收端不认识 pull-req，会按协议错误挂断——发起方拿到明确的失败信息，
 * 不会卡住不动。
 */

// truncateNote 把留言裁到长度上限内。
//
// 按 rune 截而不是按字节：按字节截会把多字节字符劈成半个，
// 接收端界面上的留言会变成乱码。
func truncateNote(s string) string {
	s = strings.TrimSpace(s)
	if len(s) <= noteMaxLen {
		return s
	}
	runes := []rune(s)
	for len(runes) > 0 && len(string(runes)) > noteMaxLen {
		runes = runes[:len(runes)-1]
	}
	return string(runes)
}

/**
 * resolveSharePath 把对方请求的相对路径解析到共享根目录下。
 *
 * 安全边界是这个函数存在的全部理由：请求里的路径是**外部输入**，
 * 直接拿去开文件就等于把整个磁盘交出去（../../.ssh/id_rsa）。
 *
 * 三道闸：
 *  1. 拒绝绝对路径与盘符（对方没资格指定绝对路径）；
 *  2. 逐段检查，".." 一律**报错**而不是静默抹掉——
 *     静默抹掉会把 "../secret.txt" 变成 "<根>/secret.txt"，
 *     虽然不越界，但用户拿到的是「另一个文件」或一句莫名其妙的「找不到」；
 *     明确报错才说得清发生了什么；
 *  3. 拼完之后再校验结果仍在根目录之内（防符号链接与 Windows 的盘符诡计）。
 */
func resolveSharePath(root, rel string) (string, error) {
	root = strings.TrimSpace(root)
	if root == "" {
		return "", errors.New("对方没有开放取件目录")
	}
	rel = strings.TrimSpace(rel)
	if rel == "" {
		return "", errors.New("请求里没有指定文件")
	}
	// 统一成 / 再逐段处理：Windows 的 "\" 与 Unix 的 "/" 在这里没有区别。
	rel = strings.ReplaceAll(rel, "\\", "/")
	if strings.HasPrefix(rel, "/") || filepath.IsAbs(rel) {
		return "", fmt.Errorf("不接受绝对路径：%s", rel)
	}
	// Windows 盘符形式（C:foo）虽然不是绝对路径，但会被当成盘符解析。
	if len(rel) >= 2 && rel[1] == ':' {
		return "", fmt.Errorf("不接受带盘符的路径：%s", rel)
	}
	var parts []string
	for _, seg := range strings.Split(rel, "/") {
		switch seg {
		case "", ".":
			// 空段是重复的 /，"." 是当前目录：直接跳过。
			continue
		case "..":
			return "", fmt.Errorf("路径超出可取范围：%s", rel)
		default:
			parts = append(parts, seg)
		}
	}
	if len(parts) == 0 {
		return "", fmt.Errorf("请求里没有指定文件：%s", rel)
	}
	absRoot, err := filepath.Abs(root)
	if err != nil {
		return "", err
	}
	absRoot, err = filepath.EvalSymlinks(absRoot)
	if err != nil {
		return "", fmt.Errorf("共享目录不可用：%w", err)
	}
	target := filepath.Join(append([]string{absRoot}, parts...)...)
	// 最后一道闸：结果必须仍在根目录之内。
	relCheck, err := filepath.Rel(absRoot, target)
	if err != nil || relCheck == ".." || strings.HasPrefix(relCheck, ".."+string(filepath.Separator)) {
		return "", fmt.Errorf("路径超出可取范围：%s", rel)
	}
	resolved := absRoot
	for i, part := range parts {
		candidate := filepath.Join(resolved, part)
		evaluated, evalErr := filepath.EvalSymlinks(candidate)
		if evalErr != nil {
			if os.IsNotExist(evalErr) {
				resolved = filepath.Join(append([]string{resolved}, parts[i:]...)...)
				break
			}
			return "", fmt.Errorf("找不到「%s」", rel)
		}
		resolved = evaluated
		relResolved, relErr := filepath.Rel(absRoot, resolved)
		if relErr != nil || relResolved == ".." || strings.HasPrefix(relResolved, ".."+string(filepath.Separator)) {
			return "", fmt.Errorf("路径超出可取范围：%s", rel)
		}
	}
	return resolved, nil
}

// shareEntry 是共享目录下的一个待取文件。
type shareEntry struct {
	// Name 是展示与落盘用的相对路径（用 / 分隔）。
	Name string
	// Path 是本机绝对路径。
	Path string
	// Size 是字节数。
	Size int64
}

// resolveShareEntries 把请求的路径列表解析成可发送的条目。
//
// 目录会被展开成它下面的文件（相对路径保留层级）——
// 「把整个文件夹给我」是常见请求，不该只拿到一个空目录。
func resolveShareEntries(root string, paths []string) ([]shareEntry, error) {
	var out []shareEntry
	for _, rel := range paths {
		abs, err := resolveSharePath(root, rel)
		if err != nil {
			return nil, err
		}
		info, err := os.Stat(abs)
		if err != nil {
			return nil, fmt.Errorf("找不到「%s」", rel)
		}
		if !info.IsDir() {
			out = append(out, shareEntry{Name: path.Clean(strings.ReplaceAll(rel, "\\", "/")), Path: abs, Size: info.Size()})
			continue
		}
		base, err := filepath.Rel(root, abs)
		if err != nil {
			return nil, err
		}
		err = filepath.Walk(abs, func(p string, fi os.FileInfo, walkErr error) error {
			if walkErr != nil {
				return nil // 读不到的单项跳过，不让整批失败
			}
			if fi.IsDir() {
				return nil
			}
			r, err := filepath.Rel(root, p)
			if err != nil {
				return nil
			}
			out = append(out, shareEntry{
				Name: filepath.ToSlash(r),
				Path: p,
				Size: fi.Size(),
			})
			return nil
		})
		if err != nil {
			return nil, err
		}
		_ = base
	}
	if len(out) == 0 {
		return nil, errors.New("这些路径里没有可取的文件")
	}
	return out, nil
}

/**
 * servePull 处理「对方来取文件」的请求。
 *
 * 站在被取方的立场：只开放 ShareRoot 下的东西，且只按相对路径取。
 * 对方报的名字一律经过 resolveSharePath 清洗——它给的路径只是「请求」，
 * 真正打开的文件由本机拼出来。
 */
func (c *Conn) servePull(ctx context.Context, ctrlStream *quic.Stream, ctrlReader *lineReader, req control, opts ReceiveOptions) (Result, error) {
	conn := c.conn
	started := time.Now()

	entries, err := resolveShareEntries(opts.ShareRoot, req.Paths)
	if err != nil {
		// 取不了就把原因说清楚再挂断：对方需要知道是「没开放」还是「没这个文件」。
		_ = writeControl(ctrlStream, control{Type: ctrlPullRes, Error: err.Error()})
		_ = ctrlStream.Close()
		select {
		case <-conn.Context().Done():
		case <-time.After(1200 * time.Millisecond):
		}
		return Result{}, err
	}

	files := make([]FileEntry, 0, len(entries))
	var total int64
	for _, e := range entries {
		files = append(files, FileEntry{Name: e.Name, Path: e.Path, Size: e.Size})
		total += e.Size
	}

	if err := writeControl(ctrlStream, control{Type: ctrlPullRes}); err != nil {
		return Result{}, fmt.Errorf("回传取件应答失败：%w", err)
	}
	if err := writeManifest(ctrlStream, files, total, req.From, nil, "", true); err != nil {
		return Result{}, fmt.Errorf("发送取件清单失败：%w", err)
	}

	// 等取件方的 resume 帧：它可能已经收过一半（以后支持续传时用得上）。
	// 现在只取偏移表，本轮一律从 0 开始发——先让通路跑通。
	//
	// 用的是**调用方传进来的 reader**：再 new 一个会各自缓冲，
	// 读到 resume 帧之前可能已经把后面的帧吞进自己的缓冲区。
	offsets := map[int]int64{}
	resumeTimer := time.NewTimer(5 * time.Second)
	defer resumeTimer.Stop()
waitResume:
	for {
		select {
		case <-ctx.Done():
			return Result{}, ctx.Err()
		case <-resumeTimer.C:
			break waitResume
		case <-conn.Context().Done():
			return Result{}, errors.New("取件方已断开")
		default:
			msg, err := readControl(ctrlReader)
			if err != nil {
				break waitResume
			}
			if msg.Type == ctrlResume {
				offsets = msg.Offsets
				break waitResume
			}
			// 协议外帧：忽略，继续等
		}
	}

	digests := make(map[int]string, len(files))
	for i, f := range files {
		startAt := offsets[i]
		if startAt < 0 || startAt > f.Size {
			startAt = 0
		}
		stream, err := conn.OpenStreamSync(ctx)
		if err != nil {
			return Result{}, fmt.Errorf("打开取件文件流 %d 失败：%w", i, err)
		}
		if err := writeControl(ctrlStream, control{Type: ctrlFileBegin, Index: i, Offset: startAt}); err != nil {
			return Result{}, fmt.Errorf("发送取件文件头 %d 失败：%w", i, err)
		}
		sum, _, err := sendFileFrom(ctx, stream, f.Path, startAt, 0, nil, nil)
		if err != nil {
			return Result{}, fmt.Errorf("发送取件文件「%s」失败：%w", f.Name, err)
		}
		digests[i] = sum
		if err := stream.Close(); err != nil {
			return Result{}, fmt.Errorf("关闭取件文件流 %d 失败：%w", i, err)
		}
		if err := writeControl(ctrlStream, control{Type: ctrlFileEnd, Index: i}); err != nil {
			return Result{}, fmt.Errorf("发送取件文件结束帧 %d 失败：%w", i, err)
		}
	}

	if err := writeControl(ctrlStream, control{Type: ctrlDigests, Digests: digests}); err != nil {
		return Result{}, fmt.Errorf("发送取件摘要失败：%w", err)
	}
	_ = ctrlStream.Close()
	select {
	case <-conn.Context().Done():
	case <-time.After(2 * time.Second):
	}

	return Result{
		FileCount:  len(files),
		TotalBytes: total,
		Duration:   time.Since(started),
		Verified:   true,
		SavedPaths: nil,
	}, nil
}

// PullOptions 是主动取件的选项。
type PullOptions struct {
	// ExpectedFingerprint 非空时校验对端证书指纹（不可伪造的判据）。
	ExpectedFingerprint string
	// FromName 是本机设备名，写进请求帧供对端展示。
	FromName string
	// DestDir 是落盘目录。
	DestDir string
	// ConflictPolicy 是同名文件的处理策略，默认改名保底。
	ConflictPolicy ConflictPolicy
	// BytesPerSecond > 0 时限速。
	BytesPerSecond int64
	// Gate 非空时支持暂停/继续。
	Gate *Gate
	// OnProgress 是进度回调。
	OnProgress func(Progress)
}

// Pull 从 addr 处的设备拉取 remotePaths 里的文件。
//
// remotePaths 是相对对方共享根目录的路径（可用 "/" 分隔）。
// 对方没有开放取件目录时返回明确的错误，不会静默卡住。
func Pull(ctx context.Context, addr string, remotePaths []string, opts PullOptions) (Result, error) {
	conn, err := dialPeer(ctx, addr, opts.ExpectedFingerprint)
	if err != nil {
		return Result{}, err
	}
	defer func() { _ = conn.CloseWithError(0, "") }()

	started := time.Now()
	peerFP := PeerFingerprint(conn.ConnectionState().TLS)

	ctrlStream, err := conn.OpenStreamSync(ctx)
	if err != nil {
		return Result{}, fmt.Errorf("打开控制流失败：%w", err)
	}
	ctrlReader := newLineReader(ctrlStream)

	if len(remotePaths) == 0 {
		return Result{}, errors.New("没说要取什么")
	}
	if err := writeControl(ctrlStream, control{Type: ctrlPullReq, Paths: remotePaths, From: opts.FromName}); err != nil {
		return Result{}, fmt.Errorf("发送取件请求失败：%w", err)
	}

	/**
	 * 控制帧**全程同步读**，不起后台读协程。
	 *
	 * 数据阶段的 file-begin / file-end 与文件流是严格交替的：
	 * 先读 file-begin，再读这条流的内容，再读 file-end。
	 * 若另起一个协程统一读控制帧，它会把 file-begin 抢先吞掉，
	 * 主流程读到的就是「下一个 JSON 对象的开头」——表现是
	 * 「invalid character '{' after top-level value」这种看不懂的解析错误。
	 * 发送端之所以能起读协程，是因为它不按顺序读控制帧；
	 * 这里必须按顺序，所以只能同步读。
	 */
	waitFrame := func(deadline time.Duration, want string) (control, error) {
		if deadline > 0 {
			_ = ctrlStream.SetReadDeadline(time.Now().Add(deadline))
		}
		msg, err := readControl(ctrlReader)
		// 读超时只在这一步有意义，之后由 ctx 控制。
		_ = ctrlStream.SetReadDeadline(time.Time{})
		if err != nil {
			return control{}, err
		}
		if want != "" && msg.Type != want {
			return msg, fmt.Errorf("协议错误：期望 %s，收到 %s", want, msg.Type)
		}
		return msg, nil
	}

	// 等 pull-res：对方能不能取。
	for {
		msg, err := waitFrame(30*time.Second, "")
		if err != nil {
			return Result{}, fmt.Errorf("对方没有回应取件请求（旧版本不支持这个功能）：%w", err)
		}
		switch msg.Type {
		case ctrlPullRes:
			if e := strings.TrimSpace(msg.Error); e != "" {
				return Result{}, errors.New(e)
			}
		case ctrlBusy:
			return Result{}, fmt.Errorf("%w（%s）", ErrPeerBusy, strings.TrimSpace(msg.Error))
		default:
			// 协议外帧：忽略，继续等
		}
		if msg.Type == ctrlPullRes {
			break
		}
	}

	// 等 manifest：对方要发哪些文件。
	var manifest control
	for {
		msg, err := waitFrame(30*time.Second, "")
		if err != nil {
			return Result{}, fmt.Errorf("读取取件清单失败：%w", err)
		}
		if msg.Type == ctrlManifest {
			manifest = msg
			// 分页清单：More=true 时后面还有同类型的续页帧。
			for manifest.More {
				page, err := waitFrame(30*time.Second, "")
				if err != nil {
					return Result{}, fmt.Errorf("读取取件清单续页失败：%w", err)
				}
				if page.Type != ctrlManifestMore {
					return Result{}, fmt.Errorf("协议错误：期望清单续页，收到 %s", page.Type)
				}
				manifest.Files = append(manifest.Files, page.Files...)
				manifest.More = page.More
			}
			break
		}
		// 协议外帧：忽略，继续等
	}

	if len(manifest.Files) == 0 {
		return Result{}, errors.New("对方没有可取的文件")
	}

	// 回 resume：本轮一律从 0 开始（对方也只会发 0）。
	if err := writeControl(ctrlStream, control{Type: ctrlResume, Offsets: map[int]int64{}}); err != nil {
		return Result{}, fmt.Errorf("回传取件偏移失败：%w", err)
	}

	// 落盘准备
	destDir := opts.DestDir
	if destDir == "" {
		destDir = "."
	}
	if err := os.MkdirAll(destDir, 0o755); err != nil {
		return Result{}, fmt.Errorf("创建目标目录失败：%w", err)
	}
	policy := normalizeConflictPolicy(opts.ConflictPolicy)
	names := safeNames(manifest.Files)
	plan := planConflict(destDir, names, policy)
	reserved := make(map[string]bool, len(names))
	savedPaths := make([]string, 0, len(names))
	digests := make(map[int]string, len(names))
	var total int64
	for _, f := range manifest.Files {
		total += f.Size
	}

	// 逐个收文件
	for i, meta := range manifest.Files {
		stream, err := conn.AcceptStream(ctx)
		if err != nil {
			return Result{}, fmt.Errorf("打开取件文件流 %d 失败：%w", i, err)
		}
		begin, err := readControl(ctrlReader)
		if err != nil {
			return Result{}, fmt.Errorf("读取取件文件头 %d 失败：%w", i, err)
		}
		if begin.Type != ctrlFileBegin || begin.Index != i {
			return Result{}, fmt.Errorf("协议错误：取件文件头顺序不符（期望 %d，收到 %s/%d）", i, begin.Type, begin.Index)
		}

		switch {
		case plan.skip[i]:
			written, sum, err := receiveToDiscard(stream, meta.Size, nil, nil)
			if err != nil {
				return Result{}, fmt.Errorf("接收「%s」（跳过保存）失败：%w", names[i], err)
			}
			digests[i] = sum
			total -= meta.Size - written
		case meta.Text:
			_, sum, err := receiveText(stream, meta.Size)
			if err != nil {
				return Result{}, fmt.Errorf("接收文本条目失败：%w", err)
			}
			digests[i] = sum
		default:
			pp := partPath(destDir, names[i])
			if err := os.MkdirAll(filepath.Dir(pp), 0o755); err != nil {
				return Result{}, fmt.Errorf("创建目录失败：%w", err)
			}
			written, sum, err := receiveIntoFile(stream, pp, meta.Size, begin.Offset, nil, func(done int64) {
				if opts.OnProgress != nil {
					opts.OnProgress(Progress{
						BytesDone:  done,
						BytesTotal: manifest.Total,
						FileName:   names[i],
					})
				}
			})
			if err != nil {
				return Result{}, fmt.Errorf("接收「%s」失败：%w", names[i], err)
			}
			if written != meta.Size {
				return Result{}, fmt.Errorf("「%s」大小不符：声明 %d，实收 %d", names[i], meta.Size, written)
			}
			digests[i] = sum
			final := finalTarget(destDir, names[i], policy, reserved)
			reserved[final] = true
			finalAbs := filepath.Join(destDir, filepath.FromSlash(final))
			if err := os.MkdirAll(filepath.Dir(finalAbs), 0o755); err != nil {
				return Result{}, fmt.Errorf("创建目录失败：%w", err)
			}
			if err := os.Rename(pp, finalAbs); err != nil {
				return Result{}, fmt.Errorf("落盘「%s」失败：%w", names[i], err)
			}
			_ = os.Remove(pp + partMetaSuffix)
			savedPaths = append(savedPaths, finalAbs)
		}

		end, err := readControl(ctrlReader)
		if err != nil {
			return Result{}, fmt.Errorf("读取取件文件结束帧 %d 失败：%w", i, err)
		}
		if end.Type != ctrlFileEnd || end.Index != i {
			return Result{}, fmt.Errorf("协议错误：取件文件结束帧不符（期望 %d）", i)
		}
	}

	// 等对方回摘要并核对。
	verified := false
	for {
		msg, err := waitFrame(2*time.Minute, "")
		if err != nil {
			break
		}
		if msg.Type == ctrlDigests {
			mismatch := false
			for i := range manifest.Files {
				if msg.Digests[i] != digests[i] {
					mismatch = true
					break
				}
			}
			verified = !mismatch
			break
		}
	}

	return Result{
		FileCount:       len(savedPaths),
		TotalBytes:      total,
		Duration:        time.Since(started),
		Verified:        verified,
		SavedPaths:      savedPaths,
		PeerFingerprint: peerFP,
	}, nil
}

// fileDigest 读文件算 sha256（给 CLI 汇报用）。
func fileDigest(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer func() { _ = f.Close() }()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}
