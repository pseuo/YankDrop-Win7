package webui

// 传输（发送 / 接收）在 ui 模式的落点。
//
// 形态与 internal/desktop 的 send/receive 同构：
//   - 接收端常驻（accept 循环 + 容量 1 的「忙」信号量——第二笔立刻收到
//     明确的「对方忙」，而不是排在 Accept 队列里让发送方干等 5 秒超时）；
//   - 发送一笔一笔来（sending 闸）：并发发送会让进度事件互相覆盖，
//     且 ui 页面的任务列表语义就是「批次」；
//   - 成功与失败都写历史（ui-history.jsonl）——失败不留痕的话，
//     「成功率」永远虚高，这是 desktop 侧修过的指标 bug，这里不再犯。
//
// 与 GUI 的差异：没有「投递前确认」弹层（浏览器页面可以问，但 ui 模式
// 的定位是「常驻可收」，默认全部接收；冲突策略固定 rename 保底）。

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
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
		s.mu.Lock()
		chatPort := s.chatPort
		s.mu.Unlock()
		// 广播带上聊天端口：对端据此知道「这台设备支持聊天」以及往哪发消息。
		adv, err := discovery.AdvertiseChat(instance, name, actualPort, chatPort, transfer.CertificateFingerprint())
		if err != nil {
			_ = server.Close()
			logf("mDNS 广播失败（端口 %d）：%v", actualPort, err)
			s.setReceiving(false)
			s.emitState()
			return
		}

		if err := os.MkdirAll(dest, 0o755); err != nil {
			adv.Stop()
			_ = server.Close()
			logf("接收目录不可用：%v", err)
			s.setReceiving(false)
			s.emitState()
			return
		}

		s.mu.Lock()
		s.recvPort = actualPort
		s.mu.Unlock()
		logf("接收端就绪 port=%d dest=%s chat=%d", actualPort, dest, chatPort)
		s.emitState()

		// 清掉上次中断遗留、超过 7 天没续传的 .ydpart（后台，不挡启动）。
		crash.Guard("webui-clean-stale-parts", func() { cleanStaleParts(dest) })

		var wg sync.WaitGroup
		// 容量 1：第二笔立刻回「忙」，绝不排队。
		busy := make(chan struct{}, 1)

		defer wg.Wait()
		defer func() { _ = server.Close() }()
		defer adv.Stop()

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
	t := s.newTask("recv", "")
	tctx, tcancel := context.WithCancel(parent)
	s.mu.Lock()
	t.cancel = tcancel
	s.mu.Unlock()
	defer tcancel()

	started := false
	watchdog := time.AfterFunc(30*time.Second, func() { tcancel() })
	// 哑连接看门狗：握手后不开流的连接不能无限占住接收槽。
	// 正常传输几百毫秒内就会读到清单并触发 OnStart。

	opts := transfer.ReceiveOptions{
		ConflictPolicy: transfer.ConflictRename,
		FreeSpace:      func() int64 { return diskfree.Free(dest) },
		OnStart: func(fileCount int, totalBytes int64) {
			started = true
			watchdog.Stop()
			s.mu.Lock()
			t.dto.FileCount = fileCount
			t.dto.BytesTotal = totalBytes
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
	s.mu.Lock()
	defer s.mu.Unlock()
	id := fmt.Sprintf("t%d", s.nextTask)
	s.nextTask++
	t := &task{dto: TaskDTO{
		ID: id, Dir: dir, State: "running", Peer: peer,
		StartedAt: time.Now().UnixMilli(),
	}}
	s.tasks[id] = t
	s.taskIDs = append(s.taskIDs, id)
	// 只保留最近 50 条（页面滚动够看，内存也有限）。
	if len(s.taskIDs) > 50 {
		for _, old := range s.taskIDs[:len(s.taskIDs)-50] {
			delete(s.tasks, old)
		}
		s.taskIDs = append([]string(nil), s.taskIDs[len(s.taskIDs)-50:]...)
	}
	return t
}

// emitTasks 广播任务表快照（调用方持有或不持锁皆可——这里统一拿锁）。
func (s *Service) emitTasks() {
	s.mu.Lock()
	dtos := make([]TaskDTO, 0, len(s.taskIDs))
	for _, id := range s.taskIDs {
		if t, ok := s.tasks[id]; ok {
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
func (s *Service) startTasksSweeper(ctx context.Context) {
	crash.Guard("webui-task-sweeper", func() {
		tk := time.NewTicker(300 * time.Millisecond)
		defer tk.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-tk.C:
				s.emitTasks()
			}
		}
	})
}

/* ── 发送 ── */

// handleSend 接收页面 multipart 上传（浏览器 → 本机 localhost），
// 落到临时目录后按一笔任务发往对端。
//
// 为什么不走「浏览器直接喂 QUIC 流」：transfer.Send 的输入是磁盘文件
// （续传、逐文件 sha256 都依赖可重读的落盘文件）。浏览器先传给本机、
// 再从本机发给对端，两段都走流式，内存占用恒定。
func (s *Service) handleSend(w http.ResponseWriter, r *http.Request) {
	addr := strings.TrimSpace(r.FormValue("addr"))
	fp := strings.ToLower(strings.TrimSpace(r.FormValue("fp")))
	if addr == "" {
		fail(w, http.StatusBadRequest, "缺少目标地址")
		return
	}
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
		name string
		path string
		size int64
	}
	files := make([]staged, 0, 4)
	total := int64(0)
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
			continue // 普通字段（addr/fp 已由 FormValue 缓存，跳过）
		}
		name := sanitizeUploadName(part.FileName())
		if name == "" {
			continue
		}
		dst, err := os.OpenFile(filepath.Join(tmpDir, name), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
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
		files = append(files, staged{name: name, path: filepath.Join(tmpDir, name), size: n})
		total += n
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
	t := s.newTask("send", peerLabel)
	s.mu.Lock()
	t.dto.BytesTotal = total
	if len(files) == 1 {
		t.dto.FileName = files[0].name
	}
	s.mu.Unlock()
	s.emitTasks()

	tctx, tcancel := context.WithCancel(s.ctx)
	s.mu.Lock()
	t.cancel = tcancel
	s.mu.Unlock()
	s.emitTasks()

	crash.Guard("webui-send", func() {
		defer s.endSend()
		// 临时目录的清理挂在发送结束之后（成功失败都要清）。
		defer s.cleanupTemp(tmpDir)
		res, err := transfer.SendWithOptions(tctx, addr, entries, transfer.SendOptions{
			ExpectedFingerprint: fp,
			FromName:            s.Cfg().DeviceName,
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
	t := s.newTask("send", peerLabel)
	s.mu.Lock()
	t.dto.FileName = name
	t.dto.BytesTotal = info.Size()
	s.mu.Unlock()
	s.emitTasks()

	tctx, tcancel := context.WithCancel(s.ctx)
	s.mu.Lock()
	t.cancel = tcancel
	s.mu.Unlock()
	s.emitTasks()

	crash.Guard("webui-send-text", func() {
		defer s.endSend()
		// 临时文件的清理挂在发送结束之后。
		defer func() { _ = os.Remove(tmp) }()
		_, err := transfer.SendWithOptions(tctx, addr,
			[]transfer.FileEntry{{Name: name, Path: tmp, Size: info.Size(), Text: true}},
			transfer.SendOptions{ExpectedFingerprint: strings.ToLower(in.Fp), FromName: s.Cfg().DeviceName},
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
	cancel := t.cancel
	s.mu.Unlock()
	if !ok || t.dto.State != "running" || cancel == nil {
		fail(w, http.StatusNotFound, "任务不存在或已结束")
		return
	}
	cancel()
	okJSON(w, nil)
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

/* ── 杂项 ── */

// sanitizeUploadName 把浏览器报上来的文件名清成安全的单段名字。
// 浏览器通常只给 base name，但不能赌——multipart 的 filename 是客户端
// 说了算的，../ 必须挡在 OpenFile 之前。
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
