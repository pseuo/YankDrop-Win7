package webui

// 传输（发送 / 接收）在 ui 模式的落点。
//
// 传输（发送 / 接收）在 ui 模式的实现。接收端常驻，发送端串行化避免进度事件冲突；
// 成功和失败都会写入历史记录。

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/yankdrop/client/internal/config"
	"github.com/yankdrop/client/internal/crash"
	"github.com/yankdrop/client/internal/discovery"
	"github.com/yankdrop/client/internal/diskfree"
	"github.com/yankdrop/client/internal/transfer"
)

/* ── 接收 ── */

// StartReceive 打开 QUIC 监听 + mDNS 广播（带聊天端口），进入 accept 循环。
// 与 desktop.StartReceive 同构；固定端口被占时短暂重试（升级换版 /
// 快速开关的窗口期，不是真的被占用）。
func (s *Service) StartReceive() error {
	s.mu.Lock()
	if s.receiving {
		s.mu.Unlock()
		return nil
	}
	ctx, cancel := context.WithCancel(s.ctx)
	done := make(chan struct{})
	s.recvCancel = cancel
	s.recvDone = done
	s.receiving = true
	name := s.cfg.DeviceName
	dest := s.cfg.DestDir
	port := s.cfg.ListenPort
	s.mu.Unlock()

	crash.Guard("webui-receive-loop", func() {
		defer close(done)
		defer cancel()

		addr := ":0"
		if port > 0 {
			addr = fmt.Sprintf(":%d", port)
		}
		server, err := listenWithRetry(addr, port > 0)
		if err != nil {
			logf("接收监听失败（端口 %d）：%v", port, err)
			s.setReceiving(false)
			s.emitState()
			return
		}

		actualPort := portFromAddr(server.Addr())
		instance := fmt.Sprintf("%s-%d", sanitizeInstance(name), actualPort)
		// 隐身接收（receive.go）：跳过 mDNS 广播——设备列表里看不到这台
		// 机器，监听照开，知道地址的设备仍可直连；自己主动发送不受影响。
		var adv *discovery.Advertiser
		if normalizeReceiveMode(s.Cfg().ReceiveMode) != receiveModeInvisible {
			s.mu.Lock()
			chatPort := s.chatPort
			s.mu.Unlock()
			// 广播带上聊天端口：对端据此知道「这台设备支持聊天」以及往哪发消息。
			a, err := discovery.AdvertiseChat(instance, name, actualPort, chatPort, transfer.CertificateFingerprint())
			if err != nil {
				logf("mDNS 广播失败（端口 %d）：%v；保留单播发现与直连", actualPort, err)
			}
			adv = a
		}

		if err := os.MkdirAll(dest, 0o755); err != nil {
			if adv != nil {
				adv.Stop()
			}
			_ = server.Close()
			logf("接收目录不可用：%v", err)
			s.setReceiving(false)
			s.emitState()
			return
		}

		s.mu.Lock()
		if ctx.Err() != nil {
			s.mu.Unlock()
			if adv != nil {
				adv.Stop()
			}
			_ = server.Close()
			return
		}
		s.recvPort = actualPort
		chatPort := s.chatPort
		s.mu.Unlock()
		responder := s.startUnicastResponder(ctx, unicastListenAddr())
		if responder != nil {
			defer responder.Close()
		}
		logf("接收端就绪 port=%d chat=%d", actualPort, chatPort)
		s.emitState()

		// 清掉上次中断遗留、超过 7 天没续传的 .ydpart（后台，不挡启动）。
		crash.Guard("webui-clean-stale-parts", func() { cleanStaleParts(dest) })

		var wg sync.WaitGroup
		// 容量 1：第二笔立刻回「忙」，绝不排队。
		busy := make(chan struct{}, 1)

		defer wg.Wait()
		defer func() { _ = server.Close() }()
		if adv != nil {
			defer adv.Stop()
		}

		for {
			conn, accErr := server.Accept(ctx)
			if accErr != nil {
				if ctx.Err() != nil {
					return
				}
				logf("接收 Accept 失败：%v", accErr)
				select {
				case <-ctx.Done():
					return
				case <-time.After(time.Second):
				}
				continue
			}

			select {
			case busy <- struct{}{}:
			default:
				// 已有一笔在收：立刻告诉对端「我忙」，同时本机留一句提示。
				peer := conn.RejectBusy(ctx, "对方正在接收另一笔传输，请稍后再发")
				conn.Close()
				if peer == "" {
					peer = "有人"
				}
				s.hub.broadcast("toast", map[string]string{
					"text": fmt.Sprintf("「%s」想发东西给你，但你正在接收另一笔，已请对方稍后重试", peer),
				})
				continue
			}

			wg.Add(1)
			crash.Guard("webui-receive-conn", func() {
				defer wg.Done()
				defer func() { <-busy }()
				defer conn.Close()
				s.handleReceiveConn(ctx, conn, dest)
			})
		}
	})
	return nil
}

// listenWithRetry 固定端口被占时重试三次（约 1.2 秒），与 desktop 同语义。
func listenWithRetry(addr string, fixed bool) (*transfer.Server, error) {
	srv, err := transfer.Listen(addr)
	if err == nil || !fixed {
		return srv, err
	}
	for i := 1; i <= 3; i++ {
		time.Sleep(time.Duration(120*i) * time.Millisecond)
		if srv, err = transfer.Listen(addr); err == nil {
			return srv, nil
		}
	}
	return nil, err
}

// handleReceiveConn 处理一笔收到的传输：任务、进度、历史（成功与失败都记）。
func (s *Service) handleReceiveConn(parent context.Context, conn *transfer.Conn, dest string) {
	gate := transfer.NewGate()
	t := s.newControlledTask("recv", "", nil, gate)
	tctx, tcancel := context.WithCancel(parent)
	s.mu.Lock()
	t.cancel = tcancel
	// 暂停要等清单到达（OnStart）才有意义：之前那段是握手与确认，
	// 让用户在这期间点暂停只会造成「按了没反应」的错觉。
	t.dto.CanPause = false
	s.mu.Unlock()
	defer tcancel()

	started := false
	watchdog := time.AfterFunc(30*time.Second, func() { tcancel() })
	// 哑连接看门狗：握手后不开流的连接不能无限占住接收槽。
	// 正常传输几百毫秒内就会读到清单并触发 OnStart。

	// 接收状态的决策前置（receive.go）：勿扰 / 定时勿扰（只在 online
	// 时生效）一律自动拒收——本机不弹窗不留痕（连任务行都不会出现，
	// 清单没读过就不算「开始」），对端收到「对方拒收了这次投递」。
	// 其余按确认制走：免确认 / 记住的设备直接收，否则弹层等人。
	cfg := s.Cfg()
	mode := normalizeReceiveMode(cfg.ReceiveMode)
	quietOn := mode == receiveModeOnline && quietActive(cfg.QuietHours, time.Now())

	opts := transfer.ReceiveOptions{
		Limiter:        s.receiveLimiter,
		ConflictPolicy: conflictPolicyOf(cfg.ConflictPolicy),
		FreeSpace:      func() int64 { return diskfree.Free(dest) },
		// 接收侧暂停：与发送侧同一个 Gate 类型，挂在数据流的读循环上。
		Gate: t.gate,
		// 单批上限（MiB → 字节）。0 = 不限。上限在规划阶段就拒收，
		// 不会先写半个盘再报错。
		MaxBytes: cfg.MaxReceiveMB * 1 << 20,
		// 共享目录：非空时允许对端「取件」（pull 请求按 ShareRoot 解析）。
		ShareRoot: cfg.ShareRoot,
		OnStart: func(fileCount int, totalBytes int64) {
			started = true
			watchdog.Stop()
			s.mu.Lock()
			t.hidden = false
			t.dto.FileCount = fileCount
			t.dto.BytesTotal = totalBytes
			// 清单读到了：从此可以暂停（数据循环已经在跑）。
			t.dto.CanPause = true
			s.mu.Unlock()
			s.emitTasks()
		},
		OnText: func(text string) {
			// 文本条目：页面里展示全文 + 尽力放进剪贴板（clip.exe）。
			copyToClipboard(text)
			s.hub.broadcast("text", map[string]string{"text": text})
			s.appendHistory(HistoryItem{
				Time: time.Now().Unix(), Kind: "text", Direction: "recv",
				FileName: "文本", TotalBytes: int64(len(text)), OK: true,
			})
		},
	}
	switch {
	case mode == receiveModeDND || quietOn:
		opts.DecideFiles = func(ctx context.Context, offer transfer.Offer) transfer.Decision {
			return transfer.Decision{Accept: false}
		}
	default:
		opts.DecideFiles = s.confirmDecideFiles
	}

	res, err := conn.ReceiveWithOptions(tctx, dest, opts, func(p transfer.Progress) {
		s.mu.Lock()
		t.dto.BytesDone = p.BytesDone
		t.dto.BytesTotal = p.BytesTotal
		t.dto.Verifying = p.Verifying
		if p.FileName != "" {
			t.dto.FileName = p.FileName
		}
		s.mu.Unlock()
	})
	watchdog.Stop()

	// 探测连接（ctrlPing）：不写历史、不弹事件。
	if errors.Is(err, transfer.ErrProbe) {
		s.finishTask(t.dto.ID)
		return
	}
	if !started {
		// 清单都没读到（哑连接被看门狗取消 / 发送方握手后消失）：
		// start 从没发过，事件流的约定是「每个 start 有且只有一个收尾」，
		// 凭空补一条 done 会让页面闪出没头没尾的任务。
		s.finishTask(t.dto.ID)
		return
	}

	s.mu.Lock()
	t.dto.BytesDone = t.dto.BytesTotal
	t.dto.Verifying = false
	if res.PeerName != "" {
		t.dto.Peer = res.PeerName
	}
	s.mu.Unlock()

	if err != nil {
		state := "failed"
		msg := err.Error()
		if errors.Is(err, context.Canceled) {
			state = "canceled"
			msg = "已取消"
		}
		if errors.Is(err, transfer.ErrRejected) {
			state = "failed"
			msg = "已拒收"
		}
		s.endTask(t.dto.ID, state, msg, false)
		s.appendHistory(HistoryItem{
			Time: time.Now().Unix(), Kind: "transfer", Direction: "recv",
			Peer: res.PeerName, FileCount: res.FileCount, TotalBytes: res.TotalBytes,
			OK: false, Error: msg,
		})
		return
	}

	textOnly := len(res.SavedPaths) == 0 && len(res.Texts) > 0
	s.mu.Lock()
	t.dto.Verified = res.Verified
	t.dto.Texts = res.Texts
	t.dto.SavedPaths = res.SavedPaths
	s.mu.Unlock()
	s.endTask(t.dto.ID, "done", "", true)
	s.appendHistory(HistoryItem{
		Time: time.Now().Unix(), Kind: "transfer", Direction: "recv",
		Peer:      res.PeerName,
		FileName:  firstSavedName(res.SavedPaths, textOnly, res.FileCount),
		FileCount: res.FileCount, TotalBytes: res.TotalBytes,
		OK: true, Paths: res.SavedPaths,
	})
}

/* ── 任务表 ── */

// newTask 登记一笔任务并广播。返回指针直接被收发路径持有：
// 字段更新必须在持 s.mu 时进行。
func (s *Service) newTask(dir, peer string) *task {
	return s.newControlledTask(dir, peer, nil, nil)
}

func (s *Service) newSendTask(peer string) (*task, context.Context, context.CancelFunc) {
	s.mu.Lock()
	parent := s.ctx
	s.mu.Unlock()
	ctx, cancel := context.WithCancel(parent)
	t := s.newControlledTask("send", peer, cancel, transfer.NewGate())
	return t, ctx, cancel
}

func (s *Service) newControlledTask(dir, peer string, cancel context.CancelFunc, gate *transfer.Gate) *task {
	s.mu.Lock()
	defer s.mu.Unlock()
	id := fmt.Sprintf("t%d", s.nextTask)
	s.nextTask++
	// 接收侧的暂停要等清单到达才有意义（之前的握手/确认阶段没有数据在流），
	// 由 OnStart 打开；发送侧一创建就可以暂停。
	canPause := gate != nil && dir != "recv"
	t := &task{cancel: cancel, gate: gate, hidden: dir == "recv", dto: TaskDTO{
		ID: id, Dir: dir, State: "running", Peer: peer,
		StartedAt: time.Now().UnixMilli(), CanPause: canPause,
	}}
	s.tasks[id] = t
	s.taskIDs = append(s.taskIDs, id)
	// 只淘汰终态记录；暂停中的任务仍需保留取消和继续入口。
	if len(s.taskIDs) > 50 {
		ids := make([]string, 0, len(s.taskIDs))
		remove := len(s.taskIDs) - 50
		for _, old := range s.taskIDs {
			if previous := s.tasks[old]; remove > 0 && previous.dto.State != "running" {
				delete(s.tasks, old)
				remove--
				continue
			}
			ids = append(ids, old)
		}
		s.taskIDs = ids
	}
	return t
}

// emitTasks 广播任务表快照（调用方持有或不持锁皆可——这里统一拿锁）。
func (s *Service) emitTasks() {
	s.mu.Lock()
	dtos := make([]TaskDTO, 0, len(s.taskIDs))
	for _, id := range s.taskIDs {
		if t, ok := s.tasks[id]; ok && !t.hidden {
			dtos = append(dtos, t.dto)
		}
	}
	s.mu.Unlock()
	s.hub.broadcast("tasks", map[string]any{"tasks": dtos})
}

// endTask 定稿一笔任务（状态 + 广播 + 唤醒进度轮询）。
func (s *Service) endTask(id, state, errMsg string, broadcast bool) {
	s.mu.Lock()
	t, ok := s.tasks[id]
	if !ok {
		s.mu.Unlock()
		return
	}
	t.dto.State = state
	t.dto.Err = errMsg
	t.dto.Verifying = false
	t.dto.Paused = false
	t.dto.CanPause = false
	t.gate = nil
	t.cancel = nil
	t.dto.EndedAt = time.Now().UnixMilli()
	s.mu.Unlock()
	if broadcast {
		s.emitTasks()
	}
}

// finishTask 从任务表里摘掉一笔「从未开始」的连接（哑连接 / 探测），
// 页面上不会出现它的痕迹。
func (s *Service) finishTask(id string) {
	s.mu.Lock()
	delete(s.tasks, id)
	for i, x := range s.taskIDs {
		if x == id {
			s.taskIDs = append(s.taskIDs[:i], s.taskIDs[i+1:]...)
			break
		}
	}
	s.mu.Unlock()
	s.emitTasks()
}

// startTasksSweeper 每 300ms 推一次「还在跑」的任务快照：
// 进度回调改字段不直接广播（大文件时一秒几百次，SSE 扛不住），
// 由这里统一节流推送；全部结束后定时器空转的代价是每 300ms 一次
// 快照拼装，可忽略。
//
// 同一个节拍顺带算速度 / 剩余时间：采样点必须是「刚才那 300ms 里
// 实际走了多少字节」，所以只在 tick 里更新（进度回调里算会得到
// 抖动极大的瞬时值）。
func (s *Service) startTasksSweeper(ctx context.Context) {
	crash.Guard("webui-task-sweeper", func() {
		tk := time.NewTicker(300 * time.Millisecond)
		defer tk.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case now := <-tk.C:
				s.sampleTaskRates(now)
				s.emitTasks()
			}
		}
	})
}

// sampleTaskRates 更新每笔 running 任务的 BytesPerSec / EtaMs。
//
// EWMA（alpha=0.3）：真实的局域网吞吐会在 10–30MB/s 上下跳，
// 直接显示瞬时值会像坏了的秒表；三次采样平滑后既跟得上变化，
// 又不至于每一帧都变。
//
// 暂停中的任务速度按 0 计（它是真的停了），ETA 保留暂停前的值会让
// 人以为「暂停着也在走」——直接清空，页面显示「已暂停」。
func (s *Service) sampleTaskRates(now time.Time) {
	const alpha = 0.3
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, t := range s.tasks {
		if t.dto.State != "running" {
			t.rate = 0
			t.dto.BytesPerSec = 0
			t.dto.EtaMs = 0
			continue
		}
		if t.dto.Paused {
			t.rate = 0
			t.dto.BytesPerSec = 0
			t.dto.EtaMs = 0
			t.lastBytes = t.dto.BytesDone
			t.lastAt = now
			continue
		}
		if t.lastAt.IsZero() {
			t.lastBytes = t.dto.BytesDone
			t.lastAt = now
			continue
		}
		elapsed := now.Sub(t.lastAt).Seconds()
		if elapsed <= 0 {
			continue
		}
		// 字节数回退（换文件时进度基线重新计时）按 0 处理，不出负数。
		delta := t.dto.BytesDone - t.lastBytes
		if delta < 0 {
			delta = 0
		}
		inst := float64(delta) / elapsed
		if t.rate == 0 {
			t.rate = inst
		} else {
			t.rate = alpha*inst + (1-alpha)*t.rate
		}
		t.lastBytes = t.dto.BytesDone
		t.lastAt = now
		t.dto.BytesPerSec = int64(t.rate)
		if t.rate > 1 && t.dto.BytesTotal > t.dto.BytesDone {
			t.dto.EtaMs = int64(float64(t.dto.BytesTotal-t.dto.BytesDone) / t.rate * 1000)
		} else {
			t.dto.EtaMs = 0
		}
	}
}

/* ── 发送 ── */

// handleSend 接收页面 multipart 上传（浏览器 → 本机 localhost），
// 落到临时目录后按一笔任务发往对端。
//
// 为什么不走「浏览器直接喂 QUIC 流」：transfer.Send 的输入是磁盘文件
// （续传、逐文件 sha256 都依赖可重读的落盘文件）。浏览器先传给本机、
// 再从本机发给对端，两段都走流式，内存占用恒定。
func (s *Service) handleSend(w http.ResponseWriter, r *http.Request) {
	mr, err := r.MultipartReader()
	if err != nil {
		fail(w, http.StatusBadRequest, "请求不是 multipart："+err.Error())
		return
	}

	tmpDir, err := os.MkdirTemp("", "yankdrop-ui-send-*")
	if err != nil {
		fail(w, http.StatusInternalServerError, "创建临时目录失败："+err.Error())
		return
	}
	type staged struct {
		name string // 相对路径（/ 分隔，保留目录结构）
		path string // 本机临时文件路径
		size int64
	}
	files := make([]staged, 0, 4)
	total := int64(0)
	usedRel := make(map[string]bool, 4)
	pendingRel := ""
	var addr, fp string
	for {
		part, err := mr.NextPart()
		if err == io.EOF {
			break
		}
		if err != nil {
			s.cleanupTemp(tmpDir)
			fail(w, http.StatusBadRequest, "读取上传失败："+err.Error())
			return
		}
		if part.FileName() == "" {
			// 普通字段和文件共用流式解析，不能先调用 FormValue 消耗请求体。
			field := part.FormName()
			if field == "addr" || field == "fp" || field == "rel" {
				const maxFieldSize = 64 << 10
				value, err := io.ReadAll(io.LimitReader(part, maxFieldSize+1))
				if err != nil {
					s.cleanupTemp(tmpDir)
					fail(w, http.StatusBadRequest, "读取上传字段失败："+err.Error())
					return
				}
				if len(value) > maxFieldSize {
					s.cleanupTemp(tmpDir)
					fail(w, http.StatusBadRequest, "上传字段过长")
					return
				}
				switch field {
				case "addr":
					addr = strings.TrimSpace(string(value))
				case "fp":
					fp = strings.ToLower(strings.TrimSpace(string(value)))
				case "rel":
					// Go 的 Part.FileName() 会先跑一遍 filepath.Base，目录信息
					// 在解析阶段就被剥掉了——浏览器无法靠 filename 表达
					// 「a/b/c.txt」。所以前端把相对路径单独放进紧邻的 rel
					// 字段；这里暂存，交给随后的那个文件 part 使用。
					pendingRel = string(value)
				}
			}
			continue
		}
		name := ""
		if pendingRel != "" {
			name = sanitizeUploadRelPath(pendingRel)
			pendingRel = ""
		}
		if name == "" {
			// 普通文件（没有 rel 字段）走 base name 语义，与聊天附件一致。
			name = sanitizeUploadName(part.FileName())
		}
		if name == "" {
			continue
		}
		name = uniqueUploadRel(usedRel, name)
		dstPath := filepath.Join(tmpDir, filepath.FromSlash(name))
		// 纵深防御：sanitizeUploadRelPath 已经丢掉 .. 段，但落盘前再断言
		// 一次「结果一定在临时目录之内」——比相信上游更便宜。
		if !pathInside(tmpDir, dstPath) {
			s.cleanupTemp(tmpDir)
			fail(w, http.StatusBadRequest, "上传路径非法")
			return
		}
		if err := os.MkdirAll(filepath.Dir(dstPath), 0o700); err != nil {
			s.cleanupTemp(tmpDir)
			fail(w, http.StatusInternalServerError, "创建上传目录失败："+err.Error())
			return
		}
		dst, err := os.OpenFile(dstPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
		if err != nil {
			s.cleanupTemp(tmpDir)
			fail(w, http.StatusInternalServerError, "保存上传文件失败："+err.Error())
			return
		}
		n, copyErr := io.Copy(dst, part)
		closeErr := dst.Close()
		if copyErr != nil || closeErr != nil {
			s.cleanupTemp(tmpDir)
			fail(w, http.StatusInternalServerError, "保存上传文件失败："+errText(copyErr, closeErr))
			return
		}
		files = append(files, staged{name: name, path: dstPath, size: n})
		total += n
	}
	if addr == "" {
		s.cleanupTemp(tmpDir)
		fail(w, http.StatusBadRequest, "缺少目标地址")
		return
	}
	if len(files) == 0 {
		s.cleanupTemp(tmpDir)
		fail(w, http.StatusBadRequest, "没有收到文件")
		return
	}

	if err := s.beginSend(); err != nil {
		s.cleanupTemp(tmpDir)
		fail(w, http.StatusConflict, err.Error())
		return
	}

	entries := make([]transfer.FileEntry, 0, len(files))
	for _, f := range files {
		entries = append(entries, transfer.FileEntry{Name: f.name, Path: f.path, Size: f.size})
	}
	peerLabel := addr
	if p, ok := s.peerByFingerprint(fp); ok && fp != "" {
		peerLabel = p.Name
	}
	t, tctx, tcancel := s.newSendTask(peerLabel)
	s.mu.Lock()
	t.dto.BytesTotal = total
	if len(files) == 1 {
		t.dto.FileName = files[0].name
	}
	s.mu.Unlock()
	s.emitTasks()

	crash.Guard("webui-send", func() {
		defer s.endSend()
		defer tcancel()
		// 临时目录的清理挂在发送结束之后（成功失败都要清）。
		defer s.cleanupTemp(tmpDir)
		res, err := transfer.SendWithOptions(tctx, addr, entries, transfer.SendOptions{
			ExpectedFingerprint: fp,
			FromName:            s.Cfg().DeviceName,
			Gate:                t.gate,
			Limiter:             s.sendLimiter,
		}, func(p transfer.Progress) {
			s.mu.Lock()
			t.dto.BytesDone = p.BytesDone
			t.dto.BytesTotal = p.BytesTotal
			t.dto.Verifying = p.Verifying
			if p.FileName != "" {
				t.dto.FileName = p.FileName
			}
			s.mu.Unlock()
		})
		if err != nil {
			state := "failed"
			msg := err.Error()
			if errors.Is(err, context.Canceled) {
				state = "canceled"
				msg = "已取消"
			}
			s.endTask(t.dto.ID, state, msg, true)
			s.appendHistory(HistoryItem{
				Time: time.Now().Unix(), Kind: "transfer", Direction: "send",
				Peer: peerLabel, FileCount: len(files), TotalBytes: total,
				OK: false, Error: msg,
			})
			return
		}
		s.mu.Lock()
		t.dto.Verified = res.Verified
		s.mu.Unlock()
		s.endTask(t.dto.ID, "done", "", true)
		s.appendHistory(HistoryItem{
			Time: time.Now().Unix(), Kind: "transfer", Direction: "send",
			Peer: peerLabel, FileName: files[0].name,
			FileCount: len(files), TotalBytes: res.TotalBytes,
			OK: true,
		})
	})
	okJSON(w, map[string]any{"ok": true, "taskId": t.dto.ID})
}

// handleSendText 发一段文本（走传输的 Text 条目，对端进剪贴板）。
func (s *Service) handleSendText(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Addr string `json:"addr"`
		Fp   string `json:"fp"`
		Text string `json:"text"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 2<<20)).Decode(&in); err != nil {
		fail(w, http.StatusBadRequest, "请求格式无效")
		return
	}
	addr := strings.TrimSpace(in.Addr)
	text := strings.TrimRight(in.Text, "\n")
	if addr == "" {
		fail(w, http.StatusBadRequest, "缺少目标地址")
		return
	}
	if strings.TrimSpace(text) == "" {
		fail(w, http.StatusBadRequest, "文本不能为空")
		return
	}
	if len(text) > 1<<20 {
		fail(w, http.StatusBadRequest, "文本超过 1 MB 上限")
		return
	}
	if err := s.beginSend(); err != nil {
		fail(w, http.StatusConflict, err.Error())
		return
	}

	name := fmt.Sprintf("剪贴板-%s.txt", time.Now().Format("20060102-150405"))
	tmp := filepath.Join(os.TempDir(), "yankdrop-text-"+name)
	if err := os.WriteFile(tmp, []byte(text), 0o600); err != nil {
		s.endSend()
		fail(w, http.StatusInternalServerError, "准备文本失败："+err.Error())
		return
	}
	info, err := os.Stat(tmp)
	if err != nil {
		s.endSend()
		fail(w, http.StatusInternalServerError, "准备文本失败："+err.Error())
		return
	}

	peerLabel := addr
	if p, ok := s.peerByFingerprint(strings.ToLower(in.Fp)); ok && in.Fp != "" {
		peerLabel = p.Name
	}
	t, tctx, tcancel := s.newSendTask(peerLabel)
	s.mu.Lock()
	t.dto.FileName = name
	t.dto.BytesTotal = info.Size()
	s.mu.Unlock()
	s.emitTasks()

	crash.Guard("webui-send-text", func() {
		defer s.endSend()
		defer tcancel()
		// 临时文件的清理挂在发送结束之后。
		defer func() { _ = os.Remove(tmp) }()
		_, err := transfer.SendWithOptions(tctx, addr,
			[]transfer.FileEntry{{Name: name, Path: tmp, Size: info.Size(), Text: true}},
			transfer.SendOptions{ExpectedFingerprint: strings.ToLower(in.Fp), FromName: s.Cfg().DeviceName, Gate: t.gate, Limiter: s.sendLimiter},
			nil)
		if err != nil {
			state := "failed"
			msg := err.Error()
			if errors.Is(err, context.Canceled) {
				state = "canceled"
				msg = "已取消"
			}
			s.endTask(t.dto.ID, state, msg, true)
			s.appendHistory(HistoryItem{
				Time: time.Now().Unix(), Kind: "text", Direction: "send",
				Peer: peerLabel, TotalBytes: info.Size(), OK: false, Error: msg,
			})
			return
		}
		s.endTask(t.dto.ID, "done", "", true)
		s.appendHistory(HistoryItem{
			Time: time.Now().Unix(), Kind: "text", Direction: "send",
			Peer: peerLabel, FileName: name, TotalBytes: info.Size(), OK: true,
		})
	})
	okJSON(w, map[string]any{"ok": true, "taskId": t.dto.ID})
}

// handleCancel 取消一笔进行中的传输（发送 / 接收皆可）。
func (s *Service) handleCancel(w http.ResponseWriter, r *http.Request) {
	var in struct {
		TaskID string `json:"taskId"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4<<10)).Decode(&in); err != nil {
		fail(w, http.StatusBadRequest, "请求格式无效")
		return
	}
	s.mu.Lock()
	t, ok := s.tasks[in.TaskID]
	if !ok || t.dto.State != "running" || t.cancel == nil {
		s.mu.Unlock()
		fail(w, http.StatusNotFound, "任务不存在或已结束")
		return
	}
	cancel := t.cancel
	s.mu.Unlock()
	cancel()
	okJSON(w, nil)
}

// handlePause 显式设置目标状态，重复暂停／继续请求不会反转状态。
func (s *Service) handlePause(w http.ResponseWriter, r *http.Request) {
	var in struct {
		TaskID string `json:"taskId"`
		Paused *bool  `json:"paused"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4<<10)).Decode(&in); err != nil || in.Paused == nil {
		failCode(w, http.StatusBadRequest, errcodeBadReq, "请求格式无效")
		return
	}
	s.mu.Lock()
	t, ok := s.tasks[in.TaskID]
	if !ok || t.dto.State != "running" {
		s.mu.Unlock()
		fail(w, http.StatusNotFound, "任务不存在或已结束")
		return
	}
	if t.gate == nil || !t.dto.CanPause {
		s.mu.Unlock()
		// 收发两侧走同一个端点：发送侧在数据循环里等闸门，接收侧在
		// 读流时等闸门（transfer.ReceiveOptions.Gate），语义一致。
		fail(w, http.StatusConflict, "该任务不支持暂停")
		return
	}
	if *in.Paused {
		t.gate.Pause()
	} else {
		t.gate.Resume()
	}
	t.dto.Paused = *in.Paused
	s.mu.Unlock()
	s.emitTasks()
	okJSON(w, map[string]any{"ok": true})
}

// handleReceiveToggle 开关接收端。Stop 等监听真正关闭再返回，
// 紧接着的重开不会撞端口（与 desktop.StopReceive 同语义）。
func (s *Service) handleReceiveToggle(w http.ResponseWriter, r *http.Request) {
	var in struct {
		On bool `json:"on"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4<<10)).Decode(&in); err != nil {
		fail(w, http.StatusBadRequest, "请求格式无效")
		return
	}
	if in.On {
		if err := s.StartReceive(); err != nil {
			fail(w, http.StatusInternalServerError, err.Error())
			return
		}
	} else {
		s.StopReceive()
	}
	s.emitState()
	okJSON(w, nil)
}

// StopReceive 停止接收：cancel + 等监听真正关闭（上限 5 秒兜底）。
func (s *Service) StopReceive() {
	s.mu.Lock()
	cancel := s.recvCancel
	done := s.recvDone
	s.recvCancel = nil
	s.recvDone = nil
	s.receiving = false
	s.recvPort = 0
	s.discoveryReady = false
	s.discoveryError = ""
	s.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	if done != nil {
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			// 兜底：某笔传输卡在不响应的对端上。监听已由 cancel 关闭。
		}
	}
	s.emitState()
}

func (s *Service) setReceiving(v bool) {
	s.mu.Lock()
	s.receiving = v
	if !v {
		s.recvPort = 0
		s.discoveryReady = false
	}
	s.mu.Unlock()
}

// beginSend / endSend 是「同一时刻一笔发送」的闸（与 desktop.beginSend
// 同语义）：没有它，批次进行中再发文本会起第二笔并发传输。
func (s *Service) beginSend() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.sending {
		return errors.New("已有一笔传输正在进行，请等它结束或取消")
	}
	s.sending = true
	return nil
}

func (s *Service) endSend() {
	s.mu.Lock()
	s.sending = false
	s.mu.Unlock()
}

/* ── 历史 ── */

// historyFileName 是 ui 模式的传输记录落盘文件。
const historyFileName = "ui-history.jsonl"

// maxHistoryItems 是内存与落盘共同的上限：超过就重写成最近一份。
// 与 desktop 的 history.jsonl 同一套「有界」思路——记录文件无限增长
// 迟早变成启动负担。
const maxHistoryItems = 500

// loadHistory 启动时把历史读进内存（损坏行跳过，不因一行脏数据拒载）。
func (s *Service) loadHistory() {
	base, err := config.Dir()
	if err != nil {
		return
	}
	b, err := os.ReadFile(filepath.Join(base, historyFileName))
	if err != nil {
		return
	}
	items := make([]HistoryItem, 0, 64)
	for _, line := range strings.Split(string(b), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		var it HistoryItem
		if json.Unmarshal([]byte(line), &it) == nil {
			items = append(items, it)
		}
	}
	if len(items) > maxHistoryItems {
		items = items[len(items)-maxHistoryItems:]
	}
	s.histMu.Lock()
	s.hist = items
	s.histMu.Unlock()
}

// appendHistory 追加一条记录：内存（有界）+ 落盘（追加写）。
func (s *Service) appendHistory(it HistoryItem) {
	s.histMu.Lock()
	s.hist = append(s.hist, it)
	if len(s.hist) > maxHistoryItems {
		s.hist = append([]HistoryItem(nil), s.hist[len(s.hist)-maxHistoryItems:]...)
	}
	snapshot := append([]HistoryItem(nil), s.hist...)
	s.histMu.Unlock()

	s.hub.broadcast("history", map[string]any{"items": snapshot})

	if base, err := config.Dir(); err == nil {
		if b, err := json.Marshal(it); err == nil {
			f, err := os.OpenFile(filepath.Join(base, historyFileName),
				os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
			if err == nil {
				_, _ = f.Write(append(b, '\n'))
				_ = f.Close()
			}
		}
	}
}

// handleOpenInFolder 在文件管理器里定位一个已落盘的文件/目录
// （Windows：explorer /select 高亮该文件）。
//
// 入参优先按任务 ID 查（服务端自己记的 SavedPaths），其次才接受显式
// path——即便后者也要过「必须在接收目录或网盘目录之内」的断言。
// 页面拿不到任意路径执行文件管理器，是这个端点最重要的边界。
func (s *Service) handleOpenInFolder(w http.ResponseWriter, r *http.Request) {
	var in struct {
		TaskID string `json:"taskId"`
		Path   string `json:"path"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 16<<10)).Decode(&in); err != nil {
		failCode(w, http.StatusBadRequest, errcodeBadReq, "请求格式无效")
		return
	}
	target := strings.TrimSpace(in.Path)
	if id := strings.TrimSpace(in.TaskID); id != "" {
		s.mu.Lock()
		if t, ok := s.tasks[id]; ok && len(t.dto.SavedPaths) > 0 {
			target = t.dto.SavedPaths[0]
		}
		s.mu.Unlock()
	}
	if target == "" {
		failCode(w, http.StatusBadRequest, errcodeNotFound, "没有可打开的路径")
		return
	}
	cfg := s.Cfg()
	// 允许的根：接收目录 + 网盘目录。两者都可能被用户改过，现读。
	roots := []string{cfg.DestDir}
	if cfg.DriveDir != "" {
		roots = append(roots, cfg.DriveDir)
	}
	for _, root := range roots {
		if root == "" {
			continue
		}
		if err := revealInFolder(target, root); err == nil {
			okJSON(w, nil)
			return
		} else if !strings.Contains(err.Error(), "不在允许的目录内") {
			// 路径确实在根里，只是打不开（文件被删 / 无权限）——如实报。
			failCode(w, http.StatusInternalServerError, errcodeNotReady, err.Error())
			return
		}
	}
	failCode(w, http.StatusForbidden, errcodeBadReq, "路径不在允许的目录内")
}

// handleHistoryClear 清空传输记录（内存 + 落盘文件重写为空）。
// 与 desktop.ClearHistory 同语义：清的是记录不是文件——接收目录里
// 已经落盘的文件原封不动。
func (s *Service) handleHistoryClear(w http.ResponseWriter, r *http.Request) {
	s.histMu.Lock()
	s.hist = nil
	s.histMu.Unlock()
	if base, err := config.Dir(); err == nil {
		_ = os.WriteFile(filepath.Join(base, historyFileName), nil, 0o600)
	}
	s.hub.broadcast("history", map[string]any{"items": []HistoryItem{}})
	okJSON(w, nil)
}

// historyCSVHeader 与 GUI 的 historyCSV 同一列序：webui 的记录没有
// 时长 / 校验 / 目的地字段（那三列留空），保持表头一致——两边导出的
// CSV 可以用同一套表格工具打开。
const historyCSVHeader = "time,direction,peer,file,count,bytes,duration_ms,verified,ok,error,dest"

// handleHistoryExport 把记录导出成 CSV（GET 下载）。UTF-8 BOM +
// CRLF：Excel 直接双击打开不乱码，与 GUI 的导出文件完全同构。
// 支持与 GUI 滤器同义的查询参数（全部可选）：
// direction=send|recv、failOnly=1、peer=子串、since/until=Unix 秒。
func (s *Service) handleHistoryExport(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	direction := strings.TrimSpace(q.Get("direction"))
	failOnly := q.Get("failOnly") == "1"
	peer := strings.ToLower(strings.TrimSpace(q.Get("peer")))
	since, _ := strconv.ParseInt(q.Get("since"), 10, 64)
	until, _ := strconv.ParseInt(q.Get("until"), 10, 64)

	s.histMu.Lock()
	items := append([]HistoryItem(nil), s.hist...)
	s.histMu.Unlock()

	var b strings.Builder
	b.WriteString("\uFEFF")
	b.WriteString(historyCSVHeader)
	b.WriteString("\r\n")
	for _, it := range items {
		if direction != "" && it.Direction != direction {
			continue
		}
		if failOnly && it.OK {
			continue
		}
		if peer != "" && !strings.Contains(strings.ToLower(it.Peer), peer) {
			continue
		}
		if since > 0 && it.Time < since {
			continue
		}
		if until > 0 && it.Time > until {
			continue
		}
		name := it.FileName
		if name == "" && it.FileCount > 0 {
			name = fmt.Sprintf("%d 个文件", it.FileCount)
		}
		row := []string{
			time.Unix(it.Time, 0).Format("2006-01-02 15:04:05"),
			it.Direction,
			it.Peer,
			name,
			strconv.Itoa(it.FileCount),
			strconv.FormatInt(it.TotalBytes, 10),
			"", // duration_ms：ui 的记录没有时长字段
			"", // verified：同上（页面只区分「成功/失败」）
			strconv.FormatBool(it.OK),
			it.Error,
			"", // dest：ui 的记录没有目的地字段
		}
		for i, v := range row {
			if i > 0 {
				b.WriteByte(',')
			}
			b.WriteString(csvEscape(v))
		}
		b.WriteString("\r\n")
	}

	w.Header().Set("Content-Type", "text/csv; charset=utf-8")
	w.Header().Set("Content-Disposition",
		mime.FormatMediaType("attachment", map[string]string{"filename": "yankdrop-history.csv"}))
	_, _ = io.WriteString(w, b.String())
}

// csvEscape 与 GUI 的同名辅助同语义：含逗号 / 引号 / 换行的字段用
// 引号包起来并把内部引号翻倍。
func csvEscape(v string) string {
	if strings.ContainsAny(v, ",\"\n\r") {
		return `"` + strings.ReplaceAll(v, `"`, `""`) + `"`
	}
	return v
}

/* ── 杂项 ── */

// sanitizeUploadName 把浏览器报上来的文件名清成安全的单段名字。
// 浏览器通常只给 base name，但不能赌——multipart 的 filename 是客户端
// 说了算的，../ 必须挡在 OpenFile 之前。
//
// 语义刻意保持「只要 base name」：聊天附件、跨网附件都没有目录概念，
// 落到各自的临时目录就该是平铺的。发送页的目录上传走
// sanitizeUploadRelPath，别把两者混起来。
func sanitizeUploadName(raw string) string {
	raw = strings.TrimSpace(raw)
	raw = strings.ReplaceAll(raw, "\\", "/")
	if i := strings.LastIndex(raw, "/"); i >= 0 {
		raw = raw[i+1:]
	}
	raw = strings.TrimSpace(raw)
	if raw == "" || raw == "." || raw == ".." {
		return ""
	}
	if len(raw) > 180 {
		raw = raw[len(raw)-180:]
	}
	return raw
}

// sanitizeUploadRelPath 把浏览器的目录相对路径清成安全的相对路径。
//
// 输入是页面上报的 webkitRelativePath（如 `photos/2024/a.jpg`），
// 输出保留目录结构、返回 `/` 分隔的相对路径；整段不可用时返回空串。
//
// 规则**直接复用**接收端的 transfer.SanitizeRelPath：那边防的是
// 「对端在文件名里写 ../../.ssh/authorized_keys」，这边防的是
// 「页面（或伪造的 multipart）写同样的东西」——同一类攻击，同一道闸。
// 只有一处差异：不设长度上限之外的额外策略，太长的段由接收端同一套
// UTF-8 预算截断处理。
func sanitizeUploadRelPath(raw string) string {
	rel := transfer.SanitizeRelPath(raw)
	if rel == "" {
		return ""
	}
	// SanitizeRelPath 的深度上限是 16 段；这里再兜一层，防有人绕过
	// 未来重构换了实现。
	if len(strings.Split(rel, "/")) > 32 {
		return ""
	}
	return rel
}

// uniqueUploadRel 处理同一批里撞车的相对路径：`a/b.txt` 出现第二次时
// 改名成 `a/b (1).txt`（与接收端 safeNames 的改名形态一致）。
// 返回的路径同样保证是 `used` 里没出现过的。
func uniqueUploadRel(used map[string]bool, rel string) string {
	name := rel
	for n := 1; used[name]; n++ {
		ext := path.Ext(rel)
		stem := rel[:len(rel)-len(ext)]
		name = fmt.Sprintf("%s (%d)%s", stem, n, ext)
	}
	used[name] = true
	return name
}

// pathInside 报告 target 是否在 root 之内（root 自身也算）。
// 只用于纵深防御断言：调用方拿到的 root 已经是绝对路径的临时目录。
func pathInside(root, target string) bool {
	rel, err := filepath.Rel(root, target)
	if err != nil {
		return false
	}
	return rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)))
}

func (s *Service) cleanupTemp(dir string) {
	_ = os.RemoveAll(dir)
}

// firstSavedName 是历史里「传了什么」的一句话摘要。
func firstSavedName(paths []string, textOnly bool, fileCount int) string {
	if textOnly {
		return "剪贴板文本"
	}
	name := ""
	if len(paths) > 0 {
		name = filepath.Base(paths[0])
	}
	if fileCount > 1 {
		return fmt.Sprintf("%s 等 %d 个文件", name, fileCount)
	}
	return name
}

// errText 拼两段错误（copy/close 两个失败源）。
func errText(a, b error) string {
	switch {
	case a != nil && b != nil:
		return a.Error() + "；" + b.Error()
	case a != nil:
		return a.Error()
	case b != nil:
		return b.Error()
	default:
		return ""
	}
}

// sanitizeInstance 把设备名清成 mDNS 实例名的安全片段（与 CLI 同语义）。
func sanitizeInstance(s string) string {
	s = strings.TrimSpace(s)
	var b strings.Builder
	for _, r := range s {
		switch {
		case r < 0x20, r == '.' || r == ' ' || r == '\\' || r == '/' || r == ':' ||
			r == '*' || r == '?' || r == '"' || r == '<' || r == '>' || r == '|':
			b.WriteByte('-')
		default:
			b.WriteRune(r)
		}
	}
	out := strings.Trim(b.String(), "-")
	if out == "" {
		out = "yankdrop"
	}
	if len(out) > 40 {
		out = out[:40]
	}
	return out
}

// cleanStaleParts 清掉超过 7 天没动过的 .ydpart（与 GUI / CLI recv 同语义：
// 临时文件完成才改名，遗留的续传判据随时间失效）。
func cleanStaleParts(dest string) {
	entries, err := os.ReadDir(dest)
	if err != nil {
		return
	}
	cutoff := time.Now().Add(-7 * 24 * time.Hour)
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), transfer.PartSuffix()) {
			continue
		}
		info, err := e.Info()
		if err != nil || info.ModTime().After(cutoff) {
			continue
		}
		_ = os.Remove(filepath.Join(dest, e.Name()))
	}
}
