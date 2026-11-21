// Package desktop —— 发送管线（文件选择/队列/直传/发文本/发安装包/进度）。
// 从 service.go 拆出（同包，纯代码搬移）。
package desktop

import (
	"archive/zip"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/yankdrop/client/internal/crash"
	"github.com/yankdrop/client/internal/transfer"
)

/* ───────────────────────── 文件选择 ───────────────────────── */

// PickFiles 打开原生文件选择对话框，返回用户选中的文件（含路径）。
func (s *Service) PickFiles() ([]FileDTO, error) {
	if s.app == nil {
		return nil, errCode(ErrCodeNotReady)
	}
	sel, err := s.app.Dialog.OpenFile().
		SetTitle(msg(s.currentLang(), "选择要拽过去的文件", "Choose files to send")).
		CanChooseFiles(true).
		CanChooseDirectories(true).
		PromptForMultipleSelection()
	if err != nil {
		return nil, err
	}
	files, skipped, err := expandPaths(sel)
	s.warnSkipped(skipped)
	return files, err
}

// PickFolderArchive packages a selected directory into a ZIP next to the source.
func (s *Service) PickFolderArchive() (*FileDTO, error) {
	if s.app == nil {
		return nil, errCode(ErrCodeNotReady)
	}
	dir, err := s.app.Dialog.OpenFile().
		SetTitle(msg(s.currentLang(), "选择要打包的文件夹", "Choose a folder to archive")).
		CanChooseDirectories(true).
		CanChooseFiles(false).
		PromptForSingleSelection()
	if err != nil || strings.TrimSpace(dir) == "" {
		return nil, err
	}
	return createFolderArchive(dir)
}

func createFolderArchive(dir string) (*FileDTO, error) {
	info, err := os.Stat(dir)
	if err != nil {
		return nil, err
	}
	if !info.IsDir() {
		return nil, fmt.Errorf("not a directory")
	}
	parent := filepath.Dir(filepath.Clean(dir))
	base := filepath.Base(filepath.Clean(dir))
	if base == "." || base == string(filepath.Separator) || base == "" {
		return nil, fmt.Errorf("invalid directory name")
	}
	out, err := os.CreateTemp(parent, ".yankdrop-archive-*.tmp")
	if err != nil {
		return nil, err
	}
	tmpPath := out.Name()
	committed := false
	defer func() {
		if !committed {
			_ = os.Remove(tmpPath)
		}
	}()
	zw := zip.NewWriter(out)
	count := 0
	err = filepath.Walk(dir, func(path string, fi os.FileInfo, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if path == dir {
			return nil
		}
		if fi.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("symbolic links are not archived: %s", path)
		}
		if fi.IsDir() {
			return nil
		}
		if !fi.Mode().IsRegular() {
			return fmt.Errorf("non-regular file is not archived: %s", path)
		}
		rel, err := filepath.Rel(dir, path)
		if err != nil {
			return err
		}
		name := filepath.ToSlash(rel)
		if name == "" || strings.HasPrefix(name, "/") || strings.Contains(name, "../") {
			return fmt.Errorf("invalid archive path: %s", name)
		}
		src, err := os.Open(path)
		if err != nil {
			return err
		}
		hdr, err := zip.FileInfoHeader(fi)
		if err == nil {
			hdr.Name = name
			hdr.Method = zip.Deflate
			var dst io.Writer
			dst, err = zw.CreateHeader(hdr)
			if err == nil {
				_, err = io.Copy(dst, src)
			}
		}
		closeErr := src.Close()
		if err != nil {
			return err
		}
		if closeErr != nil {
			return closeErr
		}
		count++
		return nil
	})
	zipErr := zw.Close()
	fileErr := out.Close()
	if err != nil {
		return nil, err
	}
	if zipErr != nil {
		return nil, zipErr
	}
	if fileErr != nil {
		return nil, fileErr
	}
	if count == 0 {
		return nil, errCode(ErrCodeNoFiles)
	}
	archiveName := base + ".zip"
	for n := 0; ; n++ {
		name := archiveName
		if n > 0 {
			name = fmt.Sprintf("%s (%d).zip", base, n)
		}
		dst := filepath.Join(parent, name)
		if _, err := os.Lstat(dst); err == nil {
			continue
		} else if !os.IsNotExist(err) {
			return nil, err
		}
		if err := os.Link(tmpPath, dst); err != nil {
			if os.IsExist(err) {
				continue
			}
			return nil, err
		}
		if err := os.Remove(tmpPath); err != nil {
			_ = os.Remove(dst)
			return nil, err
		}
		committed = true
		fi, err := os.Stat(dst)
		if err != nil {
			return nil, err
		}
		return &FileDTO{Name: name, Path: dst, Size: fi.Size()}, nil
	}
}

/**
 * DescribePaths 把一组绝对路径展开成待传清单。
 *
 * 这是原生拖放的落点：Wails 的 WindowFilesDropped 事件给的是**路径**，
 * 而 WebView2 里的 HTML5 drop 事件拿不到真实路径（File.path 是 Electron 专有），
 * 所以前端必须把路径回传给后端来 stat / 递归展开。
 */
func (s *Service) DescribePaths(paths []string) ([]FileDTO, error) {
	if len(paths) == 0 {
		return nil, errCode(ErrCodeNoFiles)
	}
	files, skipped, err := expandPaths(paths)
	s.warnSkipped(skipped)
	return files, err
}

/**
 * QueueFiles 把一组路径塞进「待传清单」，供前端启动时或第二次启动时取走。
 *
 * 场景：资源管理器右键「用 YankDrop 发送」→ 第二个进程把 --send 参数转给
 * 已在运行的实例 → 这里展开成 FileDTO 并推事件，主窗口被叫到前台时
 * 清单里已经躺着那些文件，用户只需要选一台设备。
 */
func (s *Service) QueueFiles(paths []string) (int, error) {
	files, skipped, err := expandPaths(paths)
	s.warnSkipped(skipped)
	if err != nil {
		return 0, err
	}
	s.mu.Lock()
	s.queued = files
	s.mu.Unlock()
	s.emit(EventOpenFiles, files)
	return len(files), nil
}

// TakeQueuedFiles 取走待传清单（取走即清空，避免重复入队）。
func (s *Service) TakeQueuedFiles() []FileDTO {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := s.queued
	s.queued = nil
	if out == nil {
		return []FileDTO{}
	}
	return out
}

// ShowMainWindow 把主窗口叫到前台（单实例被二次启动时用）。
func (s *Service) ShowMainWindow() {
	r := s.runtime
	if r == nil {
		return
	}
	r.mu.Lock()
	w := r.window
	r.mu.Unlock()
	if w != nil {
		w.Show().Focus()
	}
}

// expandPaths 把文件与目录（递归）展开成 FileDTO 列表，目录保留相对结构。
//
// 返回的 skipped 是「为什么没进去」的逐文件汇报。旧版对 Stat 失败的文件
// 静默 continue、对 Walk 中途出错却整批失败——两个口径互相矛盾，而且
// 用户永远不知道「我明明拖了 5 个文件，怎么只进来 4 个」。现在统一成
// 「能传的照传、进不去的说清楚为什么」，与 CLI 的 collectFiles 同一口径。
func expandPaths(paths []string) ([]FileDTO, []skippedFile, error) {
	out := make([]FileDTO, 0, len(paths))
	var skipped []skippedFile
	for _, p := range paths {
		info, err := os.Stat(p)
		if err != nil {
			skipped = append(skipped, skippedFile{Path: p, Reason: err.Error()})
			continue
		}
		if !info.IsDir() {
			out = append(out, FileDTO{Name: info.Name(), Path: p, Size: info.Size()})
			continue
		}
		// 目录递归展开，保留相对结构（与 CLI collectFiles 一致）。
		// 单个子项读不了（权限/被占用）只汇报该项，不让整批失败。
		err = filepath.Walk(p, func(path string, fi os.FileInfo, walkErr error) error {
			if walkErr != nil {
				skipped = append(skipped, skippedFile{Path: path, Reason: walkErr.Error()})
				return nil
			}
			if fi.IsDir() {
				return nil
			}
			rel, e := filepath.Rel(filepath.Dir(p), path)
			if e != nil {
				rel = fi.Name()
			}
			out = append(out, FileDTO{Name: filepath.ToSlash(rel), Path: path, Size: fi.Size()})
			return nil
		})
		if err != nil {
			return nil, skipped, err
		}
	}
	if len(out) == 0 {
		if len(skipped) > 0 {
			return nil, skipped, errCodeDetail(ErrCodeNoFiles, skipped[0].Path+": "+skipped[0].Reason)
		}
		return nil, skipped, errCode(ErrCodeNoFiles)
	}
	return out, skipped, nil
}

// skippedFile 是「一个没进待传清单的路径 + 原因」。
// 汇总成 toast 给用户：宁可一句话交代，也不让人对着少了一半的清单猜。
type skippedFile struct {
	Path   string `json:"path"`
	Reason string `json:"reason"`
}

// warnSkipped 把 skipped 汇总成一条 toast（最多点名 3 个，其余报总数）。
func (s *Service) warnSkipped(skipped []skippedFile) {
	if len(skipped) == 0 {
		return
	}
	lang := s.currentLang()
	const maxNamed = 3
	parts := make([]string, 0, maxNamed)
	for i, sf := range skipped {
		if i >= maxNamed {
			break
		}
		parts = append(parts, filepath.Base(sf.Path))
	}
	detail := strings.Join(parts, "、")
	if len(skipped) > maxNamed {
		detail = fmt.Sprintf(msg(lang, "%s 等 %d 个", "%s and %d more"), detail, len(skipped))
	}
	s.emit(EventToast, fmt.Sprintf(msg(lang,
		"有 %d 个路径没能加入待传清单：%s（可在日志中查看原因）",
		"%d path(s) couldn't join the queue: %s (see logs for details)"),
		len(skipped), detail))
	for _, sf := range skipped {
		slog.Warn("路径未加入待传清单", "path", sf.Path, "reason", sf.Reason)
	}
}

/* ───────────────────────── 发送 ───────────────────────── */

// SendFiles 向指定设备发送文件。进度通过 transfer:progress 事件推送，
// 完成后推 transfer:done。方法本身立即返回，传输在后台执行。
//
// fingerprint 来自对端 mDNS 广播；非空时会在 TLS 握手阶段校验对端身份，
// 空值（手动输入 IP:端口）表示不做校验。
func (s *Service) SendFiles(addr string, files []FileDTO, fingerprint string, note string) error {
	return s.sendTo([]string{addr}, files, map[string]string{addr: fingerprint}, note)
}

// SendFilesMany 把同一批文件依次发给多台设备（一次选多台）。
// 指纹从当前已知设备里查：只要广播过 fp，群发也一样会校验对端身份。
func (s *Service) SendFilesMany(addrs []string, files []FileDTO, note string) error {
	s.mu.Lock()
	fps := make(map[string]string, len(addrs))
	for _, a := range addrs {
		if p, ok := s.peers[a]; ok {
			fps[a] = p.Fingerprint
		}
	}
	s.mu.Unlock()
	return s.sendTo(addrs, files, fps, note)
}

// sendTo 是发送的唯一实现：单台、多台、安装包都走这里。
//
// 与旧版的三个区别：
//  1. **并发**：多台设备各起一个 goroutine，而不是排队一台一台发。
//     3 台设备发同一份 1 GB，串行要 3 倍时间，而这本来就是「同一份数据，
//     不同目的地」，没有任何必须串行的理由。
//  2. **任务号**：每台设备一个 TaskID，start/progress/done 三个事件都带上它，
//     前端按 id 维护任务行；旧版只有一张卡，群发时会在「已完成」和
//     「正在传」之间来回跳。
//  3. **忙碌门禁**：批次进行中再点一次发送会直接返回 busy，而不是悄悄起第二笔。
func (s *Service) sendTo(addrs []string, files []FileDTO, fingerprints map[string]string, note string) error {
	return s.sendToContext(s.ensureCtx(), addrs, files, fingerprints, note)
}

func (s *Service) sendToContext(parent context.Context, addrs []string, files []FileDTO, fingerprints map[string]string, note string) error {
	if err := parent.Err(); err != nil {
		return err
	}
	clean := make([]string, 0, len(addrs))
	for _, a := range addrs {
		if a = strings.TrimSpace(a); a != "" {
			clean = append(clean, a)
		}
	}
	if len(clean) == 0 {
		return errCode(ErrCodeNoTarget)
	}
	if len(files) == 0 {
		return errCode(ErrCodeNoFiles)
	}

	entries := make([]transfer.FileEntry, 0, len(files))
	var totalBytes int64
	for _, f := range files {
		entries = append(entries, transfer.FileEntry{Name: f.Name, Path: f.Path, Size: f.Size})
		totalBytes += f.Size
	}

	s.mu.Lock()
	name := s.settings.DeviceName
	speedMB := s.settings.SpeedLimitMBps
	passphrase := s.settings.TransferPassphrase
	base := parent
	s.mu.Unlock()

	if !s.beginSend() {
		return errCode(ErrCodeBusy)
	}
	// 记住最后一个目标：全局热键「发剪贴板」默认发给它。
	s.mu.Lock()
	s.lastPeer = clean[len(clean)-1]
	s.mu.Unlock()

	ctx, cancel := context.WithCancel(base)
	h := s.addActive(cancel)

	// crash.Guard 是异步起 goroutine 的；把批次结束信号挂在 lastBatchDone
	// 上，需要真实成败的调用方（fireScheduled）等它关闭再读结果槽。
	batchDone := make(chan struct{})
	s.mu.Lock()
	s.lastBatchDone = batchDone
	s.mu.Unlock()

	crash.Guard("send-batch", func() {
		defer s.dropActive(h)
		defer cancel()
		defer s.endSend()

		var wg sync.WaitGroup
		var mu sync.Mutex
		failed := 0
		okCount := 0
		// lastDigests 留下最后成功那台的逐文件摘要，随批量结果槽上报
		// （增量同步的清单回写要用；见 sendBatchOutcome.digests）。
		var lastDigests map[int]string

		for _, addr := range clean {
			wg.Add(1)
			peer := s.peerDisplayName(addr)
			crash.Guard("send-peer", func() {
				defer wg.Done()
				if ctx.Err() != nil {
					return
				}
				taskID := s.nextTaskID()
				start := StartDTO{
					TaskID: taskID, Direction: "send", Peer: addr, PeerName: peer,
					FileCount: len(files), TotalBytes: totalBytes,
				}
				s.emit(EventTransferStart, start)
				s.trayTaskStarted(start)

				// 手动直连的地址没有 mDNS 广播的指纹，退化为「地址簿里记住的那个」：
				// 第一次连没有可信来源（用户自己粘的地址），之后每次都能核对身份。
				expectFP := fingerprints[addr]
				manual := expectFP == ""
				if manual {
					expectFP = peekBookmarkFingerprint(addr)
				}

				gate := transfer.NewGate()
				s.registerGate(taskID, gate)
				defer s.unregisterGate(taskID)

				res, err := s.sendWithRetry(ctx, addr, entries, transfer.SendOptions{
					ExpectedFingerprint: expectFP,
					FromName:            name,
					BytesPerSecond:      int64(speedMB) * 1024 * 1024,
					Gate:                gate,
					Passphrase:          passphrase,
					// 留言：对方在接收弹层与记录里都能看到。
					Note: note,
				}, s.progressEmitter(taskID, "send", peer, len(files)))

				// 手动直连成功后把对端指纹记下来（TOFU）：下次连不上真身就握手失败。
				// 写盘失败必须让用户知道：否则下一次直连会**静默退化为不校验**
				// （地址簿里没有指纹 = 无从核对），防冒充的承诺悄悄失效。
				if err == nil && manual && res.PeerFingerprint != "" {
					if bmErr := s.BookmarkAddr(addr, "", res.PeerFingerprint); bmErr != nil {
						s.emit(EventToast, msg(s.currentLang(),
							"警告：设备指纹未能写入地址簿，下次直连将无法校验这台设备：",
							"Warning: couldn't save the peer fingerprint — identity checks for this address will be skipped next time: ")+bmErr.Error())
					}
				}

				dto := ResultDTO{
					TaskID: taskID, OK: err == nil, Mode: "lan", Direction: "send",
					FileCount: res.FileCount, TotalBytes: res.TotalBytes,
					DurationMS: res.Duration.Milliseconds(), Verified: res.Verified,
					PeerName: peer,
				}
				// 逐文件 sha256：发送时本来就为校验算过（res.SendDigests），
				// 带给前端供「传输报告一键复制」。失败/取消时 res 为零值，
				// 循环体自然不会执行。
				for idx, sum := range res.SendDigests {
					if idx >= 0 && idx < len(files) {
						dto.Digests = append(dto.Digests, FileDigestDTO{Name: files[idx].Name, Sha256: sum})
					}
				}
				for _, idx := range res.Mismatches {
					if idx >= 0 && idx < len(files) {
						dto.Mismatches = append(dto.Mismatches, files[idx].Name)
					}
				}
				if err != nil {
					// 报给前端的是码，前端按当前语言翻译；技术细节留在 detail 里。
					dto.Error = localizeTransferErr(err).Error()
				}
				s.emit(EventTransferDone, dto)
				s.trayTaskFinished(dto.TaskID)

				mu.Lock()
				if err == nil {
					okCount++
					lastDigests = res.SendDigests
				} else if !errors.Is(err, context.Canceled) {
					failed++
				}
				mu.Unlock()

				paths := make([]string, 0, len(files))
				for _, f := range files {
					paths = append(paths, f.Path)
				}
				fileName := ""
				if len(files) > 0 {
					fileName = files[0].Name
					if len(files) > 1 {
						fileName = fmt.Sprintf("%s (+%d)", files[0].Name, len(files)-1)
					}
				}
				_ = appendHistory(HistoryDTO{
					Time:       time.Now().Unix(),
					Direction:  "send",
					Peer:       peer,
					FileName:   fileName,
					FileCount:  res.FileCount,
					TotalBytes: res.TotalBytes,
					DurationMS: res.Duration.Milliseconds(),
					Verified:   res.Verified,
					OK:         err == nil,
					Error:      dto.Error,
					Paths:      paths,
					PeerAddr:   addr,
					Digests:    dto.Digests,
				})
				s.emit(EventRecordsChanged, nil)
				// 托盘里的「发给 <上次那台>」标签要跟着更新。
				s.refreshTrayRecent()
			})
		}

		wg.Wait()
		s.endSendBatch(okCount, failed, len(clean))
		// 批量结果单槽上报：定时发送（fireScheduled）需要知道真实成败，
		// 而 sendToContext 的返回值恒为 nil（失败走事件与 toast）。
		s.setSendBatchOutcome(sendBatchOutcome{ok: okCount, failed: failed, digests: lastDigests})
		close(batchDone)
	})
	return nil
}

// beginSend 抢占发送权；已有批次在跑时返回 false。
func (s *Service) beginSend() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.sendActive > 0 {
		return false
	}
	s.sendActive++
	return true
}

func (s *Service) endSend() {
	s.mu.Lock()
	if s.sendActive > 0 {
		s.sendActive--
	}
	s.mu.Unlock()
}

// endSendBatch 在整批结束后给一句总结（单台时不打扰）。
func (s *Service) endSendBatch(okCount, failed, total int) {
	if total <= 1 {
		return
	}
	lang := s.currentLang()
	if failed == 0 {
		s.emit(EventToast, fmt.Sprintf(msg(lang, "已发给全部 %d 台设备", "Sent to all %d devices"), total))
		return
	}
	s.emit(EventToast, fmt.Sprintf(msg(lang, "%d 台成功，%d 台失败", "%d succeeded, %d failed"), okCount, failed))
}

// nextTaskID 生成一个进程内唯一的传输任务号。
func (s *Service) nextTaskID() string {
	return fmt.Sprintf("t%d", s.taskSeq.Add(1))
}

// peerDisplayName 把地址翻成设备名；手动直连的地址没有名字就原样返回。
// 内部自带加锁：调用方绝不能在持有 s.mu 时调用——Mutex 不可重入，
// 再 Lock 会当场死锁且外层 Unlock 永远执行不到（clipboard.go 踩过）。
func (s *Service) peerDisplayName(addr string) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if p, ok := s.peers[addr]; ok && p.Name != "" {
		return p.Name
	}
	return addr
}

/**
 * SendText 把一段文本（或剪贴板内容）发给对方。
 *
 * 实现上仍然走文件通道：内容写进临时文件，标记 Text=true，
 * 接收端读到后会投进剪贴板而不是落盘。这样不必为「发一段话」再造一条协议，
 * 而且断点续传、校验、进度全部自动复用。
 */
func (s *Service) SendText(addr, text, fingerprint string) error {
	text = strings.TrimRight(text, "\n")
	if strings.TrimSpace(text) == "" {
		return errCode(ErrCodeTextEmpty)
	}
	if len(text) > 1<<20 {
		return errCode(ErrCodeTextTooLong)
	}
	// 忙碌门禁：与 sendTo 同一套 beginSend/endSend。没有它，批次传输进行中
	// 点「发文本」或按热键会起第二笔并发传输，进度事件互相覆盖——
	// 正是 sendTo 当年修掉的那个 bug 从另一条路径又漏了进来。
	if !s.beginSend() {
		return errCode(ErrCodeBusy)
	}
	name := fmt.Sprintf("剪贴板-%s.txt", time.Now().Format("20060102-150405"))
	tmp := filepath.Join(os.TempDir(), "yankdrop-text-"+newRecordID()+".txt")
	if err := os.WriteFile(tmp, []byte(text), 0o600); err != nil {
		return fmt.Errorf("准备文本失败：%w", err)
	}

	// 临时文件延时清理：只用于喂数据流，没有保留价值。
	crash.Guard("text-tmp-cleanup", func() {
		time.Sleep(10 * time.Minute)
		_ = os.Remove(tmp)
	})

	info, err := os.Stat(tmp)
	if err != nil {
		return err
	}
	entries := []transfer.FileEntry{{Name: name, Path: tmp, Size: info.Size(), Text: true}}

	s.mu.Lock()
	self := s.settings.DeviceName
	passphrase := s.settings.TransferPassphrase
	base := s.ensureCtx()
	s.lastPeer = addr
	s.mu.Unlock()

	// 手动直连的地址没有 mDNS 广播的指纹时，退化为「地址簿里记住的那个」：
	// 与 sendTo 完全同一套 TOFU 语义——第一次连没有可信来源，之后每次都核对。
	manual := fingerprint == ""
	if manual {
		fingerprint = peekBookmarkFingerprint(addr)
	}

	ctx, cancel := context.WithCancel(base)
	h := s.addActive(cancel)
	taskID := s.nextTaskID()
	peer := s.peerDisplayName(addr)

	crash.Guard("send-text", func() {
		defer s.endSend()
		defer s.dropActive(h)
		defer cancel()
		s.emit(EventTransferStart, StartDTO{
			TaskID: taskID, Direction: "send", Peer: addr, PeerName: peer,
			FileCount: 1, TotalBytes: int64(len(text)), Text: true,
		})
		s.trayTaskStarted(StartDTO{
			TaskID: taskID, Direction: "send", Peer: addr, PeerName: peer,
			FileCount: 1, TotalBytes: int64(len(text)), Text: true,
		})
		res, err := transfer.SendWithOptions(ctx, addr, entries, transfer.SendOptions{
			ExpectedFingerprint: fingerprint, FromName: self, Passphrase: passphrase,
		}, s.progressEmitter(taskID, "send", peer, 1))

		// TOFU：手动直连成功后记住对端指纹，写盘失败要告警（见 sendTo 同路径）。
		if err == nil && manual && res.PeerFingerprint != "" {
			if bmErr := s.BookmarkAddr(addr, "", res.PeerFingerprint); bmErr != nil {
				s.emit(EventToast, msg(s.currentLang(),
					"警告：设备指纹未能写入地址簿，下次直连将无法校验这台设备：",
					"Warning: couldn't save the peer fingerprint — identity checks for this address will be skipped next time: ")+bmErr.Error())
			}
		}

		dto := ResultDTO{
			TaskID: taskID, OK: err == nil, Mode: "lan", Direction: "send", FileCount: 1,
			TotalBytes: res.TotalBytes, DurationMS: res.Duration.Milliseconds(),
			Verified: res.Verified, PeerName: peer,
		}
		if err != nil {
			dto.Error = localizeTransferErr(err).Error()
		}
		s.emit(EventTransferDone, dto)
		s.trayTaskFinished(dto.TaskID)
		_ = appendHistory(HistoryDTO{
			Time: time.Now().Unix(), Direction: "send", Peer: peer,
			FileName: "文本 · " + name, FileCount: 1, TotalBytes: int64(len(text)),
			Verified: res.Verified, OK: err == nil, Error: dto.Error, Paths: []string{tmp},
		})
		s.emit(EventRecordsChanged, nil)
	})
	return nil
}

/**
 * SendClipboardToLastPeer 把剪贴板内容发给「上次那台设备」。
 *
 * 全局热键（默认 CmdOrCtrl+Shift+V）的落点：复制一段配置、一个链接、
 * 一个验证码 → 按一次组合键就到了对方剪贴板里。没有上次目标时把主窗口
 * 叫到前台，让用户先选一台，而不是静默失败。
 */
func (s *Service) SendClipboardToLastPeer() error {
	if s.app == nil {
		return errCode(ErrCodeNotReady)
	}
	s.mu.Lock()
	peer := s.lastPeer
	s.mu.Unlock()
	if peer == "" {
		s.ShowMainWindow()
		s.emit(EventToast, msg(s.currentLang(), "先选一台设备，之后热键会记住它", "Pick a device first — the shortcut remembers it"))
		return errCode(ErrCodeNoTarget)
	}
	return s.sendClipboardTo(peer)
}

/**
 * sendClipboardTo 把剪贴板内容发给指定设备（托盘「发送剪贴板到…」的落点）。
 *
 * 与热键路径共用同一套语义：剪贴板里没文本如实说，指纹按已知设备补齐
 * （没广播过的老设备退化为不校验，与 SendText 的入参约定一致）。
 */
func (s *Service) sendClipboardTo(addr string) error {
	if s.app == nil {
		return errCode(ErrCodeNotReady)
	}
	text, ok := s.app.Clipboard.Text()
	if !ok || strings.TrimSpace(text) == "" {
		s.emit(EventToast, msg(s.currentLang(), "剪贴板里没有文本", "Your clipboard has no text"))
		return errCode(ErrCodeTextEmpty)
	}
	if strings.TrimSpace(addr) == "" {
		return errCode(ErrCodeNoTarget)
	}
	s.mu.Lock()
	fp := ""
	if p, ok := s.peers[addr]; ok {
		fp = p.Fingerprint
	}
	s.mu.Unlock()
	return s.SendText(addr, text, fp)
}

// SendInstaller 把本机的安装包 zip 直传给指定设备（「发他新版 / 邀请同事」的离线路径）。
func (s *Service) SendInstaller(addr string) error {
	if addr == "" {
		return errCode(ErrCodeNoTarget)
	}
	installer, err := s.FindInstaller()
	if err != nil {
		return err
	}
	// 版本守卫：本地包和本机版本不一致（典型是 Downloads 里躺着一份旧 zip）
	// 时拒绝直传——发旧版出去，版本碎片治理就变成碎片制造机。
	// 前端把 installer-stale 翻译出来，引导用下载页。
	if !installer.VersionMatch {
		return errCodeDetail(ErrCodeInstallerStale, fmt.Sprintf(
			"local installer is v%s, current is v%s; use the download page instead",
			installer.Version, CurrentVersion))
	}
	s.emit(EventToast, msg(s.currentLang(), "正在把安装包发给对方：", "Sending the installer: ")+installer.Name)
	// 与普通发送完全同一条路径（含 start 事件 / 进度 / 历史）。
	// 旧版这里自己复制了一遍节流逻辑，结果是进度卡片不出现、速率显示 NaN。
	return s.sendTo([]string{addr}, []FileDTO{{
		Name: installer.Name, Path: installer.Path, Size: installer.Size,
	}}, nil, "")
}

/**
 * SendInstallerToAll 把安装包直传给所有版本落后的设备。
 *
 * 「发他新版」本来是**逐台**触发的：设备卡上点一下，推给那一台。
 * 但版本碎片治理的真实场景是「这一层楼里有十几台都在旧版本」——
 * 逐台点十几次没人愿意做，于是这项治理实际上没落地。
 *
 * 谁该被推：协议不兼容的（Compatible=false）一定要推；协议兼容但
 * app 版本落后的也推——老版本可能缺少某些能力（比如不支持选择性接收）。
 *
 * 返回成功入队的台数；实际传输结果通过 transfer:start/progress/done 事件推送。
 */
func (s *Service) SendInstallerToAll() (InstallerBatchDTO, error) {
	installer, err := s.FindInstaller()
	if err != nil {
		return InstallerBatchDTO{}, err
	}
	// 与 SendInstaller 同一条版本守卫：批量往十几台设备推旧包，危害更大。
	if !installer.VersionMatch {
		return InstallerBatchDTO{}, errCodeDetail(ErrCodeInstallerStale, fmt.Sprintf(
			"local installer is v%s, current is v%s; use the download page instead",
			installer.Version, CurrentVersion))
	}
	self := CurrentVersion

	s.mu.Lock()
	peers := make([]PeerDTO, 0, len(s.peers))
	for _, p := range s.peers {
		peers = append(peers, p)
	}
	s.mu.Unlock()

	targets := installerTargets(peers, self)
	if len(targets) == 0 {
		return InstallerBatchDTO{}, errCode(ErrCodeNothing)
	}

	files := []FileDTO{{Name: installer.Name, Path: installer.Path, Size: installer.Size}}
	addrs := make([]string, 0, len(targets))
	fps := make(map[string]string, len(targets))
	for _, p := range targets {
		addrs = append(addrs, p.Addr)
		if p.Fingerprint != "" {
			fps[p.Addr] = p.Fingerprint
		}
	}
	if err := s.sendTo(addrs, files, fps, ""); err != nil {
		return InstallerBatchDTO{}, err
	}
	return InstallerBatchDTO{Queued: len(addrs)}, nil
}

func installerTargets(peers []PeerDTO, self string) []PeerDTO {
	targets := make([]PeerDTO, 0, len(peers))
	seen := make(map[string]struct{}, len(peers))
	for _, p := range peers {
		addr := strings.TrimSpace(p.Addr)
		if addr == "" {
			addr = strings.TrimSpace(p.ID)
		}
		if addr == "" {
			continue
		}
		if _, ok := seen[addr]; ok {
			continue
		}
		seen[addr] = struct{}{}
		p.Addr = addr
		if !p.Compatible || (p.AppVersion != "" && compareVersion(p.AppVersion, self) < 0) {
			targets = append(targets, p)
		}
	}
	return targets
}

/**
 * progressEmitter 生成一个「同一条传输共用」的进度节流器。
 *
 * 抽出来的原因：原先 SendFiles / SendInstaller 各自抄了一份 120ms 节流 + 速率计算，
 * 其中一份漏了 rate 字段，前端就显示 NaN B/s。现在只有一份实现。
 */
func (s *Service) progressEmitter(taskID, direction, peerName string, fileCount int) func(transfer.Progress) {
	var lastEmit time.Time
	var lastBytes int64
	return func(p transfer.Progress) {
		now := time.Now()
		if now.Sub(lastEmit) < 120*time.Millisecond && p.BytesDone != p.BytesTotal {
			return
		}
		rate := 0.0
		if dt := now.Sub(lastEmit).Seconds(); dt > 0 && !lastEmit.IsZero() {
			rate = float64(p.BytesDone-lastBytes) / dt
		}
		lastEmit, lastBytes = now, p.BytesDone
		pct := 0.0
		if p.BytesTotal > 0 {
			pct = float64(p.BytesDone) / float64(p.BytesTotal) * 100
		}
		if pct > 100 {
			pct = 100
		}
		s.submitProgress(ProgressDTO{
			TaskID: taskID, PeerName: peerName, Verifying: p.Verifying,
			FileName: p.FileName, BytesDone: p.BytesDone, BytesTotal: p.BytesTotal,
			Percent: pct, Rate: rate, Direction: direction, FileCount: fileCount,
		})
	}
}

/* ───────────────────────── 接收 ───────────────────────── */

// StartReceive 启动接收端：在后台监听 QUIC + 广播 mDNS，状态通过 receive:state 事件推送。
