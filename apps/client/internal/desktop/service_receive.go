// Package desktop —— 接收管线（监听/确认/落盘/冲突/取消）。
// 从 service.go 拆出（同包，纯代码搬移）。
package desktop

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/yankdrop/client/internal/crash"
	"github.com/yankdrop/client/internal/discovery"
	"github.com/yankdrop/client/internal/transfer"
)

// 与旧版的差别：accept 循环不再「收完一笔再 accept 下一笔」，而是每笔连接一个
// goroutine + 容量为 1 的信号量。第二台设备来的时候立刻回「我正忙」，
// 而不是让它排在 Accept 队列里干等——对端 5 秒拿不到 resume 就会退化成
// 「无续传、无确认」硬灌，大文件时看起来完全像卡死。
func (s *Service) StartReceive() error {
	s.mu.Lock()
	if s.receiving {
		s.mu.Unlock()
		return nil
	}
	ctx, cancel := context.WithCancel(s.ensureCtx())
	done := make(chan struct{})
	s.recvCancel = cancel
	s.recvDone = done
	s.receiving = true
	name := s.settings.DeviceName
	dest := s.settings.DestDir
	port := s.settings.ListenPort
	preferred := s.settings.PreferredInterface
	maxConc := s.settings.MaxConcurrentRecv
	// 三态随启动定格：隐身是否广播在下面分支里判断，勿扰在 receiveOptions
	// 里逐笔判断。改模式走 SetReceiveMode（会重启监听），改设置走 SetSettings
	// 的重启条件，两条路都保证「模式变了广播行为立刻跟着变」。
	mode := normalizeReceiveMode(s.settings.ReceiveMode)
	s.mu.Unlock()
	if maxConc < 1 {
		maxConc = 1 // 0/负值按「单笔」处理：保守默认，语义见 SettingsDTO.MaxConcurrentRecv
	}

	crash.Guard("receive-loop", func() {
		// done 最后关闭：StopReceive 靠它确认「监听已关、在途连接已收尾」，
		// 否则紧接着的 StartReceive 会撞 EADDRINUSE。
		defer close(done)

		addr := ":0"
		if port > 0 {
			addr = fmt.Sprintf(":%d", port)
		}
		server, err := listenWithRetry(addr, port > 0)
		if err != nil {
			slog.Error("接收监听失败", "port", port, "err", err)
			s.emit(EventToast, msg(s.currentLang(), "无法启动接收：", "Couldn't start the receiver: ")+err.Error())
			s.setReceiving(false)
			return
		}

		actualPort := portFromAddr(server.Addr())
		instance := fmt.Sprintf("%s-%d", sanitizeInstance(name), actualPort)
		// 广播时带上聊天端口（chat.go 里的常驻监听）：
		// 对端据此知道「这台设备支持聊天」以及往哪个端口发消息。
		s.mu.Lock()
		chatPort := s.chatPort
		s.mu.Unlock()
		/**
		 * 隐身态：监听照开，广播停掉。
		 *
		 * 「停止广播但自己还能发给别人」的关键是两件事不捆死：别人能不能
		 * 发现你（mDNS 广播）与别人能不能发你（QUIC 监听）本来就是两个独立
		 * 的能力。停广播后设备表里看不到你，但「复制连接信息」里那串
		 * IP:端口 仍然有效——地址簿里的老朋友、手动直连的同事不受影响。
		 */
		if mode == ReceiveModeInvisible {
			slog.Info("隐身接收：跳过 mDNS 广播", "port", actualPort)
		} else {
			adv, err := discovery.AdvertiseChat(instance, name, actualPort, chatPort, transfer.CertificateFingerprint())
			if err != nil {
				_ = server.Close()
				slog.Error("mDNS 广播失败", "port", actualPort, "err", err)
				s.emit(EventToast, msg(s.currentLang(), "无法广播自己：", "Couldn't announce this device: ")+err.Error())
				s.setReceiving(false)
				return
			}
			defer adv.Stop()
		}

		if err := os.MkdirAll(dest, 0o755); err != nil {
			_ = server.Close()
			slog.Error("接收目录不可用", "err", err)
			s.emit(EventToast, msg(s.currentLang(), "接收目录不可用：", "Receive folder is unusable: ")+err.Error())
			s.setReceiving(false)
			return
		}

		// 用默认路由法/用户指定网卡选 IP，避免 Docker/WSL/VPN 虚拟网卡
		// 让「复制连接信息」给出对方连不上的地址。
		ip, iface := selectLANIP(preferred)
		s.setRecvState(ReceiveStateDTO{
			Active: true, DeviceName: name, IP: ip, Port: actualPort, Dest: dest,
			InterfaceName: iface, Message: receiveStateMessage(mode, s.currentLang()), Mode: mode,
			Fingerprint: transfer.ShortFingerprint(transfer.CertificateFingerprint()),
		})
		slog.Info("接收端就绪", "port", actualPort, "maxConcurrent", maxConc)

		// 清掉上次中断留下的、已经不会再续传的临时文件（后台进行，不挡首屏）。
		crash.Guard("clean-stale-parts", func() { cleanStaleParts(dest) })

		var wg sync.WaitGroup
		// 并发接收的容量来自设置（默认 1）。满员时立刻回「忙」，
		// 对端 5 秒拿不到 resume 就会退化成硬灌——所以宁可拒，也不排队。
		busy := make(chan struct{}, maxConc)

		// done 关闭前必须等所有在途连接收尾；顺序见 defer 栈（LIFO）。
		defer wg.Wait()
		defer func() { _ = server.Close() }()

		for {
			conn, accErr := server.Accept(ctx)
			if accErr != nil {
				if ctx.Err() != nil {
					return
				}
				slog.Warn("接收 Accept 失败", "err", accErr)
				s.emit(EventToast, msg(s.currentLang(), "接收出错：", "Receive error: ")+accErr.Error())
				// Accept 在监听正常时不该失败；给它 100ms 避免错误路径空转。
				select {
				case <-ctx.Done():
					return
				case <-time.After(100 * time.Millisecond):
				}
				continue
			}

			select {
			case busy <- struct{}{}:
			default:
				/**
				 * 已有一笔在收：立刻告诉对端「我忙」，别让它干等。
				 *
				 * 同时在本机弹一条提示——旧版只有发送方知道被拒了，接收方
				 * 完全无感。用户事后问「他刚说发了，我怎么没收到」时，
				 * 界面上至少留下过一句「谁试过、被请去重试」。
				 */
				crash.Guard("reject-busy", func() {
					lang := s.currentLang()
					peer := conn.RejectBusy(ctx, msg(lang,
						"对方正在接收另一笔传输，请稍后再发",
						"This device is receiving another transfer — try again in a moment"))
					conn.Close()
					if peer == "" {
						peer = msg(lang, "有人", "Someone")
					}
					s.emit(EventToast, fmt.Sprintf(msg(lang,
						"「%s」想发东西给你，但你正在接收另一笔，已请对方稍后重试",
						"%s tried to send while you were receiving another transfer — asked them to retry"),
						peer))
				})
				continue
			}

			wg.Add(1)
			crash.Guard("receive-conn", func() {
				defer wg.Done()
				defer func() { <-busy }()
				defer conn.Close()
				s.handleReceiveConn(ctx, conn, dest)
			})
		}
	})
	return nil
}

/**
 * listenWithRetry 在固定端口被占用时短暂重试。
 *
 * 两种真实场景都会撞上同一个窗口：升级换版时新进程比旧进程晚一步释放监听；
 * 用户快速连点「接收」开关时，上一个监听还在内核里收尾。这些都不是「端口真被
 * 别的程序占了」，但用户看到的都是同一句 EADDRINUSE。
 *
 * 只在指定了固定端口时重试（addr=":0" 由系统分配，不存在占用）；
 * 累计等待约 1.2 秒，真的被占用时也不会让界面卡太久。
 */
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

// handleReceiveConn 处理一笔收到的传输：事件、通知、记录（成功与失败都记）。
// 失败也入历史是这一轮修的指标 bug：旧版只在成功时 appendHistory，
// 于是「成功率」只统计了发送失败，接收失败全被吞掉，数字永远偏高。
func (s *Service) handleReceiveConn(parent context.Context, conn *transfer.Conn, dest string) {
	taskID := s.nextTaskID()
	// 每笔接收单独一个 ctx：这样「取消这一笔」不会连接收端一起停掉。
	tctx, tcancel := context.WithCancel(parent)
	h := s.addActive(tcancel)
	defer s.dropActive(h)
	defer tcancel()

	opts := s.receiveOptions(dest)
	/**
	 * start 事件改由协议层在「清单校验通过」时回调。
	 *
	 * 好处有两个：任务行一出现就带着真实的文件数与总字节（不必先显示
	 * 「准备中…」再跳），以及探测连接（ctrlPing）根本走不到这一步——
	 * 界面上不会为一次「测试连接」闪出一条假任务。
	 */
	started := false
	// quotaRelease 在配额启用时由 OnStart 设置，收尾统一释放。
	var quotaRelease func()
	defer func() {
		if quotaRelease != nil {
			quotaRelease()
		}
	}()
	/**
	 * 哑连接看门狗：握手后不开流（也不发清单）的连接不能无限占住接收槽。
	 *
	 * QUIC 的 keepalive（20s）会让这种连接永远不过空闲超时，而接收槽
	 * 是从 Accept 一直握到 ReceiveWithOptions 返回的——一台故障设备
	 * （或蓄意的资源耗尽）就能让所有真实发送方被拒「对方忙」。
	 * 正常传输几百毫秒内就会读到清单并触发 OnStart，30 秒的余量
	 * 只会命中真正的哑连接。超时后取消这一笔，槽位随即释放。
	 */
	watchdog := time.AfterFunc(30*time.Second, func() { tcancel() })

	opts.OnStart = func(fileCount int, totalBytes int64) {
		started = true
		watchdog.Stop() // 清单到了：哑连接看门狗解除
		// 配额预留：这一批「已批准未落账」的字节从此计入判断，
		// 并发接收的第二笔会看到它，不再双读同一个旧值（TOCTOU）。
		if totalBytes > 0 {
			quotaRelease = s.reserveQuota(taskID, totalBytes)
		}
		s.emit(EventTransferStart, StartDTO{
			TaskID: taskID, Direction: "recv", FileCount: fileCount, TotalBytes: totalBytes,
		})
		s.trayTaskStarted(StartDTO{
			TaskID: taskID, Direction: "recv", FileCount: fileCount, TotalBytes: totalBytes,
		})
	}

	// 对端名要等 manifest 才拿得到，进度事件先不带；done 事件会补上。
	res, err := conn.ReceiveWithOptions(tctx, dest, opts,
		s.progressEmitter(taskID, "recv", "", 0))
	watchdog.Stop()

	// 探测连接：不写历史、不弹提示、不发事件。
	if errors.Is(err, transfer.ErrProbe) {
		return
	}

	if !started {
		/**
		 * 清单都没读到：哑连接（被看门狗取消）或发送方在握手后立刻消失。
		 *
		 * 这里绝不能发 done——start 从来没发过，事件流的约定是
		 * 「每个 start 有且只有一个收尾」，凭空发 done 会让前端闪出一条
		 * 没头没尾的「已取消」任务行。写一条 debug 级日志即可。
		 */
		slog.Debug("接收连接未进入传输阶段", "task", taskID, "err", err)
		return
	}

	if err != nil {
		if errors.Is(err, context.Canceled) {
			/**
			 * 取消有两种来源，但**都要发 done**。
			 *
			 * 用户点「取消」→ 只取消这一笔；用户关掉接收开关 → 连 parent 一起取消。
			 * 旧版在第二种情况下直接 return，前端那条任务行就永远停在「进行中」，
			 * 点「全部取消」还会提示「没有进行中的传输」——两个地方互相矛盾。
			 * 事件流的责任是「每个 start 都有且只有一个收尾」，这里不能例外。
			 */
			s.emit(EventTransferDone, ResultDTO{
				TaskID: taskID, OK: false, Direction: "recv",
				Error: errCode(ErrCodeCanceled).Error(), Dest: dest,
				PeerName: res.PeerName,
			})
			s.trayTaskFinished(taskID)
			return
		}
		if errors.Is(err, transfer.ErrRejected) {
			// 勿扰态（手动或定时时段生效中）的自动拒收：对端已拿到明确的拒绝
			// 结论，本机零打扰（不弹提示、不写记录）。逐条留痕反而毁掉「勿扰」
			// 这件事——开会时被人反复投递，界面会闪个不停。日志里留一行给排障用。
			mode := normalizeReceiveMode(s.settings.ReceiveMode)
			if mode == ReceiveModeDND || (mode == ReceiveModeOnline && s.quietActiveNow()) {
				slog.Info("勿扰：已自动拒收一次投递", "peer", peerLabel(res.PeerName, res.PeerFingerprint))
				return
			}
			// 用户点「拒绝」不是故障，不该弹错误提示，但要在历史里留痕，
			// 否则「拒过谁」这件事在界面上完全消失。
			s.emit(EventTransferDone, ResultDTO{
				TaskID: taskID, OK: false, Direction: "recv",
				Error: errCode(ErrCodePeerRejected).Error(), Dest: dest,
				PeerName: res.PeerName,
			})
			s.trayTaskFinished(taskID)
			s.emit(EventToast, msg(s.currentLang(), "已拒收这次投递", "Declined this drop"))
			_ = appendHistory(HistoryDTO{
				Time: time.Now().Unix(), Direction: "recv",
				Peer:     peerLabel(res.PeerName, res.PeerFingerprint),
				FileName: "已拒收", TotalBytes: res.TotalBytes,
				OK: false, Error: errCode(ErrCodePeerRejected).Error(),
				Dest: dest, PeerFingerprint: res.PeerFingerprint,
			})
			s.emit(EventRecordsChanged, nil)
			return
		}

		s.emit(EventTransferDone, ResultDTO{
			TaskID: taskID, OK: false, Direction: "recv",
			Error: localizeTransferErr(err).Error(), Dest: dest,
			PeerName: res.PeerName,
		})
		s.trayTaskFinished(taskID)
		s.emit(EventToast, msg(s.currentLang(), "这次没收成：", "Couldn't receive: ")+err.Error())
		_ = appendHistory(HistoryDTO{
			Time: time.Now().Unix(), Direction: "recv",
			Peer:     peerLabel(res.PeerName, res.PeerFingerprint),
			FileName: "接收失败", FileCount: res.FileCount, TotalBytes: res.TotalBytes,
			OK: false, Error: err.Error(),
			Dest: dest, PeerFingerprint: res.PeerFingerprint,
		})
		s.emit(EventRecordsChanged, nil)
		return
	}

	textOnly := len(res.SavedPaths) == 0 && len(res.Texts) > 0
	s.emit(EventTransferDone, ResultDTO{
		TaskID: taskID, OK: true, Mode: "lan", Direction: "recv", FileCount: res.FileCount,
		TotalBytes: res.TotalBytes, DurationMS: res.Duration.Milliseconds(),
		Verified: res.Verified, Texts: res.Texts, Dest: dest,
		PeerName: res.PeerName,
	})
	s.trayTaskFinished(taskID)
	s.notifyIncoming(res.FileCount, firstSavedName(res.SavedPaths), dest, res.PeerName, textOnly, res.Texts)

	// 「收完自动打开收件目录」：设置里打开后，到件即弹目录，省掉「去哪找」。
	if !textOnly && s.openFolderOnReceive() {
		openInFileManager(dest)
	}

	// 「收完复制校验值」：sha256 接收端本来就算了（Result.Digests），
	// 复制是零成本。对接「传完要登记 / 比对」的工作流。
	if !textOnly && res.Verified && s.copyHashOnReceive() && len(res.SavedPaths) > 0 && s.app != nil {
		hash := firstSavedDigest(res.SavedPaths, res.Digests)
		if hash != "" {
			s.app.Clipboard.SetText(hash)
			s.emit(EventToast, msg(s.currentLang(),
				"已复制首个文件的 sha256 校验值", "Copied the sha256 of the first file"))
		}
	}
	// 「收完执行命令」：异步、30 秒超时、失败只记日志——收件已成功，
	// 后处理（杀毒扫描 / 归档脚本）不该让它标红。路径经环境变量传递，
	// 避免空格 / 引号在命令行拼接里碎掉。
	if cmdLine := s.recvCommand(); cmdLine != "" && len(res.SavedPaths) > 0 {
		runRecvCommand(cmdLine, dest, res.SavedPaths, res.FileCount)
	}

	fileName := firstSavedName(res.SavedPaths)
	if textOnly {
		fileName = "剪贴板文本"
	} else if res.FileCount > 1 {
		fileName = fmt.Sprintf("%s 等 %d 个文件", fileName, res.FileCount)
	}
	_ = appendHistory(HistoryDTO{
		Time:            time.Now().Unix(),
		Direction:       "recv",
		Peer:            peerLabel(res.PeerName, res.PeerFingerprint),
		FileName:        fileName,
		FileCount:       res.FileCount,
		TotalBytes:      res.TotalBytes,
		DurationMS:      res.Duration.Milliseconds(),
		Verified:        res.Verified,
		OK:              true,
		Dest:            dest,
		Paths:           res.SavedPaths,
		PeerFingerprint: res.PeerFingerprint,
	})
	s.emit(EventRecordsChanged, nil)
	s.refreshTrayRecent()
}

// normalizeReceiveMode 把配置里的三态收敛成合法值：空串与未知值都按 online。
// 空串是常态——0.6 及更早的 settings.json 里没有这个键。
func normalizeReceiveMode(m string) string {
	switch m {
	case ReceiveModeDND, ReceiveModeInvisible:
		return m
	default:
		return ReceiveModeOnline
	}
}

// receiveStateMessage 是收件页状态行按三态给的说明（跟随界面语言）。
func receiveStateMessage(mode, lang string) string {
	switch mode {
	case ReceiveModeDND:
		return msg(lang, "勿扰中：投递会被自动拒收", "Do-not-disturb: incoming drops are declined")
	case ReceiveModeInvisible:
		return msg(lang, "隐身接收中：不对外广播，知道地址的设备仍可直连", "Invisible: not advertising, direct connects still work")
	default:
		return msg(lang, "正在等人投递", "Waiting for drops")
	}
}

// currentReceiveMode 返回归一后的当前三态（读设置的快照，勿扰/隐身的判断统一入口）。
func (s *Service) currentReceiveMode() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return normalizeReceiveMode(s.settings.ReceiveMode)
}

// SetReceiveMode 一键切换接收三态（托盘与收件页的「在线 / 勿扰 / 隐身」）。
//
// 与 SetSettings 的关系：它只是 ReceiveMode 一个键的便捷入口，但生效路径
// 必须独立——隐身/恢复广播要重建监听（广播挂在 StartReceive 里），
// 勿扰虽是逐笔判断也顺手重建，省掉「哪些行为重启才生效」的分支说明。
// 切换结果通过 receive:state 事件推送，收件页与设置页无需再拉一次。
func (s *Service) SetReceiveMode(mode string) error {
	mode = strings.ToLower(strings.TrimSpace(mode))
	if !validReceiveMode(mode) || mode == "" {
		return errCodeDetail(ErrCodeNameEmpty, "receive mode must be online / dnd / invisible")
	}

	s.mu.Lock()
	prev := normalizeReceiveMode(s.settings.ReceiveMode)
	s.settings.ReceiveMode = mode
	snapshot := s.settings
	receiving := s.receiving
	s.mu.Unlock()
	if prev == mode {
		return nil
	}

	// 手动切到勿扰以外的任何态：撤掉一键勿扰的到点恢复。显式选择永远
	// 压过一小时前的定时器（切回勿扰则保留布防，恢复点不变）。
	if mode != ReceiveModeDND {
		s.cancelDndSnooze()
	}

	if err := persistSettings(snapshot); err != nil {
		return fmt.Errorf("已切换，但写入配置文件失败：%w", err)
	}

	if receiving {
		// StopReceive 会等监听真正关闭，紧接着的 StartReceive 不会撞 EADDRINUSE。
		s.StopReceive()
		if err := s.StartReceive(); err != nil {
			s.emit(EventToast, msg(s.currentLang(), "切换接收状态失败：", "Couldn't apply the receive mode: ")+err.Error())
		}
	} else {
		// 没在接收也把状态推出去：设置页的三态选择器要立即反映新值。
		s.emit(EventReceiveState, s.GetReceiveState())
	}
	s.refreshTrayRecent()
	s.emit(EventToast, receiveModeToast(mode))
	return nil
}

// receiveModeToast 是切换三态后的确认提示（本机自己的操作，要有回声）。
func receiveModeToast(mode string) string {
	switch mode {
	case ReceiveModeDND:
		return msg("zh", "已切换到勿扰：投递会被自动拒收", "Do-not-disturb on: incoming drops will be declined")
	case ReceiveModeInvisible:
		return msg("zh", "已切换到隐身：不再广播，仍可主动发送", "Invisible: not advertising — sending still works")
	default:
		return msg("zh", "已切换到在线：正常接收投递", "Online: receiving as usual")
	}
}

// receiveOptions 按当前设置组装一次接收的配置（每笔都读，改设置立刻生效）。
// receiveDest 返回当前配置的收件目录（供空间检查等只读用途）。
func (s *Service) receiveDest() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.settings.DestDir
}

func (s *Service) receiveOptions(dest string) transfer.ReceiveOptions {
	s.mu.Lock()
	policy := s.settings.ConflictPolicy
	maxMB := s.settings.MaxReceiveMB
	requireConfirm := s.settings.RequireConfirm
	trustedOnly := s.settings.TrustedOnly
	quotaMB := s.settings.DailyQuotaMB
	perDeviceDir := s.settings.PerDeviceDir
	dedup := s.settings.DedupOnReceive
	passphrase := s.settings.TransferPassphrase
	rules := s.settings.AutoRules
	recvSpeedMB := s.settings.RecvSpeedLimitMBps
	mode := normalizeReceiveMode(s.settings.ReceiveMode)
	// 定时勿扰按「此刻」现算：时段到了自动拒收，不用等任何重启。
	quietOn := mode == ReceiveModeOnline && quietActive(s.settings.QuietHours, time.Now())
	lang := normalizeLanguage(s.settings.Language)
	s.mu.Unlock()

	limit := int64(maxMB) * 1024 * 1024
	reject := ""
	if quotaMB > 0 {
		/**
		 * 每日配额是「单批上限」的兜底：后者发 10 批就能绕过。
		 *
		 * 这里最容易写错的地方是「用尽」的表达：如果算出剩余 0 就把 MaxBytes
		 * 设成 0，而 0 在协议里的意思是「不限」，配额会瞬间变成永远不拦。
		 * 所以「用尽」必须走独立的 RejectReason，宁可多一个字段。
		 */
		// 预留也要减掉：并发接收时另一笔「已批准未落账」的字节同样占额度，
		// 否则两笔同时起，都按「历史里还没有记录」算，配额被并发绕过。
		remain := int64(quotaMB)*1024*1024 - receivedToday() - s.reservedQuotaBytes()
		switch {
		case remain <= 0:
			reject = msg(lang,
				"今天的接收额度已经用完了，明天再试，或在设置里调高「每日接收上限」",
				"Today's receive cap is used up — try again tomorrow or raise the daily cap in settings")
			// 同时把上限压到 1 字节：万一拒收帧没送到对端，也绝不会真的落盘。
			limit = 1
		case limit == 0 || remain < limit:
			limit = remain
		}
	}

	opts := transfer.ReceiveOptions{
		ConflictPolicy: transfer.ConflictPolicy(policy),
		MaxBytes:       limit,
		RejectReason:   reject,
		Dedup:          dedup,
		Passphrase:     passphrase,
		FreeSpace:      func() int64 { return freeSpace(dest) },
		// 接收限速：与发送限速同一语义（0 = 不限）。
		RateLimitBytes: int64(recvSpeedMB) * 1024 * 1024,
		OnText: func(text string) {
			// 文本直接进剪贴板：这是「发一句话给旁边同事」最自然的落点，
			// 比在收件目录里堆一堆 clip-xxx.txt 有用得多。
			if s.app != nil {
				s.app.Clipboard.SetText(text)
			}
			s.emit(EventToast, msg(lang, "收到一段文本，已放进剪贴板", "Got a text snippet — copied to your clipboard"))
		},
		/**
		 * 剪贴板取回：只对白名单设备放行。
		 *
		 * 剪贴板里可能躺着密码、验证码、没发出去的草稿——把它交给
		 * 「同网段任何一台设备」是过分慷慨的。指纹来自 TLS 层不可伪造，
		 * 白名单里的设备都是用户显式「记住」过的；不在名单里一律拒绝，
		 * 发起端会看到明确的「对方拒绝了这次取回」。
		 */
		OnClipRequest: func(peerFingerprint string) string {
			if !isTrusted(peerFingerprint) || s.app == nil {
				slog.Info("剪贴板取回被拒绝（对端不在白名单）", "fp", transfer.ShortFingerprint(peerFingerprint))
				return ""
			}
			text, ok := s.app.Clipboard.Text()
			if !ok || strings.TrimSpace(text) == "" {
				return ""
			}
			s.emit(EventToast, msg(lang, "已把剪贴板内容发给受信任的设备", "Clipboard shared with a trusted device"))
			return text
		},
		/**
		 * 增量同步的覆盖例外（sync.go）：同步批次（清单留言带同步标记）且
		 * 对端在白名单里，才允许把「内容变了的同名文件」覆盖掉上一份——
		 * 否则同步会把更新堆成 name (2) 副本，越同步越乱。
		 *
		 * 安全面刻意收窄：标记谁都能抄，白名单抄不了；两道闸缺一不可，
		 * 缺哪个都回落用户设置的冲突策略（返回空串 = 不覆写）。普通传输
		 * （没有标记）行为完全不变。
		 */
		ConflictPolicyFor: func(peerFP, from, note string) transfer.ConflictPolicy {
			if note == syncNote && isTrusted(peerFP) {
				return transfer.ConflictOverwrite
			}
			return ""
		},
	}

	/**
	 * 勿扰态：投递一律自动拒收，且优先级高于一切放行规则。
	 *
	 * 位置必须挂在 DecideFiles 的最前面（连 trustedOnly 都靠后）：白名单设备
	 * 自动放行是「常规时段」的便利，勿扰是「接下来一段时间谁都别发我」的
	 * 显式承诺——被记住的设备同样不该在这段时间里往我盘里写东西、弹窗。
	 *
	 * 定时勿扰在此与手动勿扰合流：时段生效中且处于「在线」态时走同一条
	 * 自动拒收路径（quietOn 在上面按此刻现算），语义逐字一致。
	 *
	 * 对端拿到的是协议层的「对方拒绝接收」（transfer.ErrRejected），发送端
	 * 现有文案（err.peer-rejected）直接可用，不需要协议加字段。
	 * 本机侧不弹 toast、不写历史（见 handleReceiveConn 的勿扰分支）：
	 * 开着会被人投递试探，结果弹窗闪个不停，勿扰就成了摆设。
	 */
	if mode == ReceiveModeDND || quietOn {
		opts.DecideFiles = func(context.Context, transfer.Offer) transfer.Decision {
			return transfer.Decision{Accept: false}
		}
		return opts
	}

	// 只在真的需要判断时才挂 Decide：挂上就意味着 resume 帧带 await=ask，
	// 发送端要多等一个来回。不需要确认时不该付这笔延迟。
	//
	// 规则（autoRules）也算「需要判断」：哪怕不弹窗，也要先算一遍
	// 「该不该自动接受」。挂上 DecideFiles 后，规则命中就立刻回，
	// 发送端只多等一个来回（毫秒级），换来的是「该问的才问」。
	rulesOn := rules.Enabled && (rules.TrustedAutoAccept || rules.BlockText ||
		strings.TrimSpace(rules.AutoAcceptExts) != "" || strings.TrimSpace(rules.AutoRejectExts) != "")
	if requireConfirm || trustedOnly || rulesOn {
		opts.DecideFiles = func(dctx context.Context, offer transfer.Offer) transfer.Decision {
			trusted := isTrusted(offer.PeerFingerprint)
			if trustedOnly && !trusted {
				s.emit(EventToast, fmt.Sprintf(msg(lang,
					"只接受已信任设备，已拒收来自「%s」的投递",
					"Only trusted devices are accepted — declined a drop from \"%s\""), offerName(offer)))
				return transfer.Decision{Accept: false}
			}
			// 规则判定：命中就自动决定，不弹窗。
			if rulesOn {
				if d, decided := evaluateAutoRules(rules, offer, trusted); decided {
					return d
				}
			}
			if !requireConfirm || trusted {
				return transfer.Decision{Accept: true}
			}
			return s.askIncoming(dctx, offer)
		}
	}

	// 按设备分目录：用 TLS 指纹短码（稳定、不可伪造）作主标识，附清洗后的
	// 自称名便于人读。整段再过一遍 safeDirName，杜绝 ../ 与盘符穿越。
	if perDeviceDir {
		opts.DestDir = func(peerFP, peerName string) string {
			code := transfer.ShortFingerprint(peerFP)
			if code == "" {
				code = "unknown"
			}
			name := safeDirName(peerName)
			if name != "" {
				return code + "_" + name
			}
			return code
		}
	}
	return opts
}

// safeDirName 把对端自称名清洗成可作单个目录名的安全字符串：
// 去掉路径分隔符与盘符、丢弃 . / .. 段、替换 Windows 非法字符、限长。
// 它只产出「一段」名字（不含路径分隔符），因此无法越出收件根目录。
func safeDirName(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	raw = strings.ReplaceAll(raw, "\\", "/")
	// 只取最后一段，顺带挡掉 ../ 之类的路径穿越
	if i := strings.LastIndex(raw, "/"); i >= 0 {
		raw = raw[i+1:]
	}
	b := []rune(raw)
	for i, r := range b {
		switch {
		case r < 0x20, r == '/' || r == '\\' || r == ':' || r == '*' || r == '?' || r == '"' || r == '<' || r == '>' || r == '|':
			b[i] = '_'
		}
	}
	out := strings.Trim(strings.TrimSpace(string(b)), ". ")
	if len([]rune(out)) > 40 {
		out = string([]rune(out)[:40])
	}
	return out
}

// offerName 给「谁发来的」一个兜底名字，避免提示里出现空引号。
func offerName(offer transfer.Offer) string {
	if strings.TrimSpace(offer.PeerName) != "" {
		return offer.PeerName
	}
	return transfer.ShortFingerprint(offer.PeerFingerprint)
}

func incomingFileDTOs(offer transfer.Offer) []IncomingFileDTO {
	entries := make([]IncomingFileDTO, 0, len(offer.Entries))
	for _, e := range offer.Entries {
		entries = append(entries, IncomingFileDTO{
			Index: e.Index, Name: e.Name, Size: e.Size,
			Text: offer.HasText && len(offer.Entries) == 1,
		})
	}
	return entries
}

// askIncoming 弹出「接不接」的确认，阻塞到用户决定或超时。
//
// 返回完整的决策：除了接不接，还带上「接哪几个」。
// 「我只要那个 PDF」是很常见的意图，凑不齐完整清单就做不到。
func (s *Service) askIncoming(ctx context.Context, offer transfer.Offer) transfer.Decision {
	id := newRecordID()
	ch := make(chan transfer.Decision, 1)

	s.mu.Lock()
	if s.pending != nil {
		/**
		 * 已有一个投递在等用户决定：明确拒掉这一个，而不是顶掉上一个。
		 *
		 * pending 是单槽。旧版直接覆盖会让前一个请求的 ch 永远等不到回答，
		 * 发送方干等 2 分钟后被静默拒收——两头都不知道发生过什么。
		 * 多槽排队会牵动前端弹层交互，先把「顶掉」改成「明确拒绝」：
		 * 本机弹一句提示，发送方得到拒收结论，可以稍后重发。
		 */
		s.mu.Unlock()
		s.emit(EventToast, msg(s.currentLang(),
			"已拒收来自「"+offerName(offer)+"」的投递：另一个投递请求正在等你确认",
			"Declined a drop from \""+offerName(offer)+"\": another request is waiting for your answer"))
		return transfer.Decision{Accept: false}
	}
	s.pending = &pendingIncoming{id: id, peerName: offer.PeerName, peerFP: offer.PeerFingerprint, ch: ch}
	base := s.ensureCtx() // ctx 由 ctxMu 保护，持 s.mu 时读它必须走这里
	s.mu.Unlock()

	defer func() {
		s.mu.Lock()
		if s.pending != nil && s.pending.id == id {
			s.pending = nil
		}
		s.mu.Unlock()
	}()

	name := offer.PeerName
	if name == "" {
		name = "一台设备"
	}
	entries := incomingFileDTOs(offer)
	s.emit(EventIncoming, IncomingDTO{
		ID: id, PeerName: name, PeerFingerprint: offer.PeerFingerprint,
		ShortCode: transfer.ShortFingerprint(offer.PeerFingerprint),
		FileCount: offer.FileCount, TotalBytes: offer.TotalBytes,
		Files: offer.Files, HasText: offer.HasText,
		ExpiresIn: int(incomingTimeout / time.Second),
		Entries:   entries,
		Note:      offer.Note,
		// 空间余量给界面：装不下时该在这里就说清楚，
		// 而不是等传到 90% 才在对方那边磁盘满。
		FreeBytes:   freeSpace(s.receiveDest()),
		PickCapable: offer.PickCapable,
	})

	timer := time.NewTimer(incomingTimeout)
	defer timer.Stop()

	select {
	case d := <-ch:
		return d
	case <-timer.C:
		s.emit(EventIncomingCanceled, id)
		s.emit(EventToast, msg(s.currentLang(), "投递请求超时，已自动拒收", "The send request timed out and was declined"))
		return transfer.Decision{Accept: false}
	case <-base.Done():
		s.emit(EventIncomingCanceled, id)
		return transfer.Decision{Accept: false}
	case <-ctx.Done():
		s.emit(EventIncomingCanceled, id)
		return transfer.Decision{Accept: false}
	}
}

/**
 * RespondIncoming 是前端的「接受 / 拒绝」按钮。
 *
 * remember 为 true 且接受时，把对端指纹写进白名单，之后同一台设备不再询问。
 *
 * picked 是用户勾选的文件序号（空 = 全要）。只在对方声明支持选择性接收时
 * 才有意义；对方是老版本时这一段会被忽略（协议层负责退回全收）。
 */
func (s *Service) RespondIncoming(id string, accept bool, remember bool, picked []int) error {
	s.mu.Lock()
	p := s.pending
	if p == nil || (id != "" && p.id != id) {
		s.mu.Unlock()
		return errCodeDetail(ErrCodeNotReady, "incoming expired")
	}
	s.pending = nil
	s.mu.Unlock()

	select {
	case p.ch <- transfer.Decision{Accept: accept, Picked: picked}:
	default:
		return errCodeDetail(ErrCodeBusy, "incoming already handled")
	}

	if accept && remember && p.peerFP != "" {
		if err := addTrusted(p.peerFP, p.peerName); err != nil {
			return fmt.Errorf("已接收，但记住设备失败：%w", err)
		}
		s.emit(EventToast, msg(s.currentLang(), "已记住这台设备，下次不再询问", "Device remembered — won't ask again"))
	}
	return nil
}

// StopReceive 停止接收。
//
// 与旧版的关键区别：**等监听真正关闭再返回**。旧版只 cancel 就返回，
// 上层紧接着 StartReceive（改端口、快速连点开关）会撞 EADDRINUSE，
// 靠 SetSettings 里的 sleep 120ms 兜着，属于赌时序。
func (s *Service) StopReceive() {
	s.mu.Lock()
	cancel := s.recvCancel
	done := s.recvDone
	s.recvCancel = nil
	s.recvDone = nil
	s.receiving = false
	s.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	s.setRecvState(ReceiveStateDTO{Active: false, Message: "已停止接收"})

	if done != nil {
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			// 兜底：某笔传输卡在不会响应的对端上。监听已由 cancel 触发关闭，
			// 这里不再阻塞调用方。
		}
	}
}

func (s *Service) setReceiving(v bool) {
	s.mu.Lock()
	s.receiving = v
	s.mu.Unlock()
}

// setRecvState 记住并广播接收状态。Mode 不由每个调用点操心：空着就按
// 当前设置补上，保证事件与快照里的三态永远是最新值。定时勿扰的生效态
// 同样在这里统一补——它叠加在三态之上，不该由调用点各自计算。
func (s *Service) setRecvState(st ReceiveStateDTO) {
	s.mu.Lock()
	if st.Mode == "" {
		st.Mode = normalizeReceiveMode(s.settings.ReceiveMode)
	}
	st.QuietActive = quietActive(s.settings.QuietHours, time.Now())
	s.lastRecv = st
	s.mu.Unlock()
	s.emit(EventReceiveState, st)
	s.syncTrayReceive(st.Active)
}

// GetReceiveState 返回当前接收状态快照（前端首屏主动拉取，弥补事件竞态）。
func (s *Service) GetReceiveState() ReceiveStateDTO {
	s.mu.Lock()
	defer s.mu.Unlock()
	st := s.lastRecv
	st.Mode = normalizeReceiveMode(s.settings.ReceiveMode)
	st.QuietActive = quietActive(s.settings.QuietHours, time.Now())
	return st
}

/* ───────────────────────── 传输控制 ───────────────────────── */

// addActive 登记一笔可取消的传输，返回句柄（用于结束时注销）。
func (s *Service) addActive(cancel context.CancelFunc) *transferHandle {
	h := &transferHandle{cancel: cancel}
	s.mu.Lock()
	if s.active == nil {
		s.active = make(map[*transferHandle]struct{})
	}
	s.active[h] = struct{}{}
	s.mu.Unlock()
	return h
}

// dropActive 注销句柄。只删自己，绝不清空别人的——这是并发下最容易出错的地方。
func (s *Service) dropActive(h *transferHandle) {
	if h == nil {
		return
	}
	s.mu.Lock()
	delete(s.active, h)
	s.mu.Unlock()
}

// CancelTransfer 取消当前所有进行中的传输（发送批次 / 接收中的这一笔）。
func (s *Service) CancelTransfer() error {
	s.mu.Lock()
	cancels := make([]context.CancelFunc, 0, len(s.active))
	for h := range s.active {
		cancels = append(cancels, h.cancel)
	}
	s.mu.Unlock()

	if len(cancels) == 0 {
		return errCode(ErrCodeNothing)
	}
	for _, c := range cancels {
		c()
	}
	return nil
}

/* ───────────────────────── 设置 ───────────────────────── */
