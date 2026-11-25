// Package transfer —— 发送引擎。
// 从 quic.go 拆出（同包，纯代码搬移）：Send/SendWithOptions、dialPeer、
// Probe、PullClipboard、sendFileFrom（含断点续传的前缀复用）。
package transfer

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"time"

	"github.com/quic-go/quic-go"
)

// Send 以默认选项发送（不校验指纹、不等待确认）。
//
// 保留这个签名是为了 CLI 与既有测试；GUI 走 SendWithOptions 以启用指纹校验。
func Send(ctx context.Context, addr string, files []FileEntry, onProgress func(Progress)) (Result, error) {
	return SendWithOptions(ctx, addr, files, SendOptions{}, onProgress)
}

// SendWithOptions 把文件发到 addr，可指定期望的对端指纹与确认超时。
/**
 * dialPeer 建立到对方的 QUIC 连接，并在 TLS 层核对证书指纹。
 *
 * 抽出来给两处用：正常发送，以及「测试连接」的探测。两边的安全边界必须完全一致
 * ——探测如果放松了校验，用户就会看到「测试通过、发送失败」这种自相矛盾的结论。
 */
func dialPeer(ctx context.Context, addr, expectedFingerprint string) (*quic.Conn, error) {
	tlsConf := &tls.Config{
		// 自签证书，无法用 PKI 验证；见 Listen 里的说明。
		// 这里必须显式跳过系统校验，改为下面的指纹校验。
		InsecureSkipVerify: true,
		// 接收端请求客户端证书时出示本机长期身份；旧接收端不请求则不发送。
		Certificates: []tls.Certificate{selfSignedCert()},
		NextProtos:   []string{ALPN},
		MinVersion:   tls.VersionTLS13,
		VerifyPeerCertificate: func(rawCerts [][]byte, _ [][]*x509.Certificate) error {
			want := strings.TrimSpace(expectedFingerprint)
			if want == "" {
				return nil
			}
			if len(rawCerts) == 0 {
				return errors.New("对端没有出示证书")
			}
			got := FingerprintOfDER(rawCerts[0])
			if !strings.EqualFold(got, want) {
				return fmt.Errorf("对端证书指纹与广播不一致（可能是冒充）：广播 %s，实际 %s", want, got)
			}
			return nil
		},
	}

	conn, err := quic.DialAddr(ctx, addr, tlsConf, &quic.Config{
		MaxIdleTimeout:  10 * time.Minute,
		KeepAlivePeriod: 20 * time.Second,
		// 握手超时显式给 5 秒（默认也是 5 秒，写出来是为了让人知道有这回事）。
		// 对端离线或防火墙挡了 UDP 时，QUIC 不会像 TCP 那样立刻 RST，
		// 而是一直重传 Initial 直到超时——不给上限用户就会盯着「正在连接」干等。
		HandshakeIdleTimeout:       5 * time.Second,
		MaxStreamReceiveWindow:     32 * 1024 * 1024,
		MaxConnectionReceiveWindow: 64 * 1024 * 1024,
	})
	if err != nil {
		return nil, fmt.Errorf("连接 %s 失败（对方可能已退出，或防火墙挡了 UDP）：%w", addr, err)
	}
	return conn, nil
}

/**
 * Probe 测一次「现在能不能连上这台设备」，返回握手 + 一问一答的耗时。
 *
 * 为什么不是「只做握手」：端口被别的程序占着时握手也会成功（只要它说 QUIC），
 * 而 ping/pong 证明的是「对面真的是 YankDrop，而且应用层在正常处理连接」。
 * 手动填地址的场景里，这个区别决定了用户是「等 5 秒后看到超时」还是
 * 「1 秒内知道地址打错了」。
 */
func Probe(ctx context.Context, addr, expectedFingerprint string) (time.Duration, error) {
	started := time.Now()
	conn, err := dialPeer(ctx, addr, expectedFingerprint)
	if err != nil {
		return 0, err
	}
	defer func() { _ = conn.CloseWithError(0, "") }()

	pctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()

	stream, err := conn.OpenStreamSync(pctx)
	if err != nil {
		return 0, fmt.Errorf("打开探测流失败：%w", err)
	}
	if err := writeControl(stream, control{Type: ctrlPing}); err != nil {
		return 0, fmt.Errorf("发送探测帧失败：%w", err)
	}
	msg, err := readControl(newLineReader(stream))
	if err != nil {
		// 老版本接收端不认识 ping，会按「协议错误」直接挂断——连接本身是通的，
		// 但对端不会回 pong。这里要把可能性说出来，别让用户以为地址填错了。
		return 0, fmt.Errorf("对方没有回应探测（0.6.1 及更早的版本不支持测试连接）：%w", err)
	}
	if msg.Type == ctrlBusy {
		// 能连上、但对方正在接收另一笔——这是「路通了、人忙」，不是故障。
		return time.Since(started), ErrPeerBusy
	}
	if msg.Type != ctrlPong {
		return 0, fmt.Errorf("对方回应异常：%s", msg.Type)
	}
	return time.Since(started), nil
}

/**
 * PullClipboard 取回对方的剪贴板内容。
 *
 * 请求方只发一个 clip-req 帧；接收方决定是否交出（桌面层只对白名单设备
 * 放行——剪贴板里可能躺着密码与验证码）。整条通道走与文件传输相同的
 * TLS + 指纹校验，取回的内容本身就是「对方发的文本」，后续校验天然成立。
 *
 * 等应答最多 6 秒：正常情况是一来一回的毫秒级，超时基本等于「对面是旧版
 * 客户端（不认识这个帧，按协议错误挂断）」或「对面卡死了」。
 */
func PullClipboard(ctx context.Context, addr, expectedFingerprint string) (string, error) {
	conn, err := dialPeer(ctx, addr, expectedFingerprint)
	if err != nil {
		return "", err
	}
	defer func() { _ = conn.CloseWithError(0, "") }()

	pctx, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()

	stream, err := conn.OpenStreamSync(pctx)
	if err != nil {
		return "", fmt.Errorf("打开取回流失败：%w", err)
	}
	if err := writeControl(stream, control{Type: ctrlClipReq}); err != nil {
		return "", fmt.Errorf("发送取回请求失败：%w", err)
	}
	msg, err := readControl(newLineReader(stream))
	if err != nil {
		return "", fmt.Errorf("对方没有回应取回请求（旧版本不支持这个功能）：%w", err)
	}
	if msg.Type == ctrlBusy {
		return "", fmt.Errorf("%w（%s）", ErrPeerBusy, strings.TrimSpace(msg.Error))
	}
	if msg.Type != ctrlClipRes {
		return "", fmt.Errorf("对方回应异常：%s", msg.Type)
	}
	if text := strings.TrimRight(msg.Clip, "\n"); strings.TrimSpace(text) != "" {
		return text, nil
	}
	if msg.Error != "" {
		return "", errors.New(msg.Error)
	}
	return "", errors.New("对方剪贴板没有文本")
}

func SendWithOptions(ctx context.Context, addr string, files []FileEntry, opts SendOptions, onProgress func(Progress)) (Result, error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	conn, err := dialPeer(ctx, addr, opts.ExpectedFingerprint)
	if err != nil {
		return Result{}, err
	}
	defer func() { _ = conn.CloseWithError(0, "") }()
	defer watchTransferContext(ctx, conn)()

	// 兼容数字参数，但一笔传输的多个文件不再各自新建限速器。
	lim := opts.Limiter
	if lim == nil {
		lim = newRateLimiter(opts.BytesPerSecond)
	}

	started := time.Now()
	// 对端身份同样取自 TLS 层：手动直连第一次没有可信来源，
	// 上层可以把它记下来，第二次起就有了「是不是同一台机器」的判据。
	peerFP := PeerFingerprint(conn.ConnectionState().TLS)

	ctrlStream, err := conn.OpenStreamSync(ctx)
	if err != nil {
		return Result{}, fmt.Errorf("打开控制流失败：%w", err)
	}
	ctrlReader := newLineReader(ctrlStream)

	/**
	 * 控制帧统一由**一个**读 goroutine 拾取，再按阶段分发到 ctrlCh。
	 *
	 * 为什么不能每个阶段各开一个 goroutine 直接读 ctrlReader：resume 等待
	 * 超时的兼容路径（对端是旧版本、根本不发 resume）会让那个 goroutine 继续
	 * 挂在 readControl 上，之后「等摘要」的 goroutine 就和它**并发读同一个
	 * lineReader**——数据竞争、帧被劈成两半，-race 必报。
	 * 单读者 + 带缓冲通道把竞态连根拔掉：早到的帧不丢，只是等到对应阶段再消费；
	 * 会话结束时 conn 关闭，读 goroutine 读到错误后自行退出，不泄漏。
	 */
	type ctrlMsg struct {
		msg control
		err error
	}
	ctrlCh := make(chan ctrlMsg, 8)
	ctrlDone := make(chan struct{})
	defer func() {
		cancel()
		_ = conn.CloseWithError(0, "")
		<-ctrlDone
	}()
	go func() {
		defer close(ctrlDone)
		for {
			msg, err := readControl(ctrlReader)
			if err != nil {
				select {
				case ctrlCh <- ctrlMsg{err: err}:
				default:
				}
				return
			}
			select {
			case ctrlCh <- ctrlMsg{msg: msg}:
			case <-ctx.Done():
				return
			}
		}
	}()

	var total int64
	for _, f := range files {
		total += f.Size
	}

	/**
	 * 传输口令：设置了口令就生成一张证明放进 manifest。
	 *
	 * 每次发送换新盐；证明覆盖文件清单（见 computeAuthProof）。
	 * 接收端没有口令或口令不对时会在开流之前拒收，
	 * 发送端从「对方拒绝接收：传输口令不匹配」里得到人话原因。
	 */
	var auth *authProof
	if strings.TrimSpace(opts.Passphrase) != "" {
		salt := newAuthSalt()
		auth = &authProof{Salt: salt, Proof: computeAuthProof(salt, opts.Passphrase, files)}
	}

	if err := writeManifest(ctrlStream, files, total, opts.FromName, auth,
		truncateNote(opts.Note), true); err != nil {
		return Result{}, fmt.Errorf("发送清单失败：%w", err)
	}

	sent := int64(0)
	localDigests := make(map[int]string, len(files))

	/**
	 * 发完 manifest 后等接收方的 resume 帧。
	 *
	 * 这里**必须等**，而不是「发完就传」：接收方要先把已落盘的字节数算出来，
	 * 发送方才知道每个文件从哪个偏移开始。
	 *
	 * 等不到时按「全部从 0 开始」处理，这是与旧版接收端的兼容路径：
	 * 旧版收到 manifest 后会直接 AcceptStream 等文件流，不会回 resume，
	 * 所以这里超时后继续发，旧版照样能收（只是少了续传能力）。
	 *
	 * 超时取 5 秒而不是 30 秒，是权衡后的结果：
	 * - 正常情况接收端 stat 几个文件是毫秒级，5 秒足够宽松；
	 * - 而「新旧混用」时这 5 秒是**纯等待**，取 30 秒会让每次传输都白等半分钟，
	 *   用户会以为客户端卡死。宁可把兼容代价压到 5 秒。
	 */
	resumeOffsets := map[int]int64{}
	var discard map[int]bool
	awaitConfirm := false
	peerFree := int64(0)
	{
		resumeTimer := time.NewTimer(5 * time.Second)
		defer resumeTimer.Stop()
	waitResume:
		for {
			select {
			case <-ctx.Done():
				break waitResume
			case <-resumeTimer.C:
				// 对端是旧版本（不发 resume）：按全量传输处理
				break waitResume
			case r := <-ctrlCh:
				if r.err != nil {
					break waitResume
				}
				switch r.msg.Type {
				case ctrlBusy:
					// 对方正忙：这是可重试的，交一个单独的哨兵给上层决定要不要退避。
					return Result{}, fmt.Errorf("%w（%s）", ErrPeerBusy, strings.TrimSpace(r.msg.Error))
				case ctrlError:
					// 接收端在开始接数据前就拒了（超限 / 空间不足 / 路径不可用）
					return Result{}, fmt.Errorf("对方拒绝接收：%s", r.msg.Error)
				case ctrlResume:
					resumeOffsets = r.msg.Offsets
					awaitConfirm = r.msg.Await == awaitAsk
					peerFree = r.msg.Free
					discard = make(map[int]bool, len(r.msg.Discard))
					for _, i := range r.msg.Discard {
						if i >= 0 && i < len(files) {
							discard[i] = true
						}
					}
					for i, off := range resumeOffsets {
						// 防御：对端给的偏移超出声明尺寸说明协议错乱，按 0 处理重新传
						if i < 0 || i >= len(files) || off < 0 || off > files[i].Size {
							delete(resumeOffsets, i)
							continue
						}
					}
					break waitResume
				default:
					// 协议外帧：忽略，继续等 resume
				}
			}
		}
	}

	/**
	 * 对方磁盘空间预检。
	 *
	 * 接收端在 resume 帧里回传了它的可用空间（Free）。装不下就该在开流之前
	 * 说清楚——「对方只剩 2 GB」比传到 90% 才在对方那边磁盘满友好得多。
	 *
	 * 需要算「还没传过去的部分」：续传时已落盘的前缀不占新空间。
	 *
	 * 对方在等确认（Await="ask"）时**不在这里失败**：那种情况下对方界面上
	 * 有「只挑装得下的几个」的选择，由它决定。让它先选完再说。
	 */
	if !awaitConfirm && peerFree > 0 {
		var need int64
		for i, f := range files {
			if f.Text || discard[i] {
				continue
			}
			need += f.Size - resumeOffsets[i]
		}
		if need > peerFree {
			return Result{}, fmt.Errorf("对方磁盘空间不足：本次还需要 %d 字节，对方只剩 %d 字节",
				need, peerFree)
		}
	}

	/**
	 * 对方要求「先确认再接」时，在这里等决定，**不要**先开数据流。
	 *
	 * 为什么值得多等这一下：不确认就开流的话，对方一旦点「拒绝」，
	 * 我已经白白往网络里灌了几十 MB。等待是有上限的（默认 3 分钟，
	 * 可被调用方的 ctx 提前打断），超时按「对方没响应」报错，不静默继续。
	 */
	/**
	 * picked 是接收端选中的文件序号集合（nil = 全要）。
	 *
	 * 只有新接收端 + 对方声明支持时才会有子集。旧接收端不会给子集，
	 * 这里自然按全发处理——不需要额外的兼容分支。
	 */
	var picked map[int]bool
	if awaitConfirm {
		timeout := opts.DecisionTimeout
		if timeout <= 0 {
			timeout = 3 * time.Minute
		}
		decisionTimer := time.NewTimer(timeout)
		defer decisionTimer.Stop()
	waitDecision:
		for {
			select {
			case <-ctx.Done():
				return Result{}, fmt.Errorf("等待对方确认接收超时")
			case <-decisionTimer.C:
				return Result{}, fmt.Errorf("等待对方确认接收超时")
			case d := <-ctrlCh:
				if d.err != nil {
					return Result{}, fmt.Errorf("读取对方决定失败：%w", d.err)
				}
				if d.msg.Type != ctrlDecision {
					// 协议外帧：忽略，继续等决定
					continue waitDecision
				}
				if !d.msg.Accept {
					return Result{}, ErrRejected
				}
				if len(d.msg.Picked) > 0 {
					picked = make(map[int]bool, len(d.msg.Picked))
					for _, idx := range d.msg.Picked {
						if idx >= 0 && idx < len(files) {
							picked[idx] = true
						}
					}
					if len(picked) == 0 {
						// 对方说「一个都不收」但又点了接受：按全拒处理，
						// 否则会传完全部却一个都不落盘。
						return Result{}, ErrRejected
					}
				}
				break waitDecision
			}
		}
	}
	if awaitConfirm && peerFree > 0 {
		var need int64
		for i, f := range files {
			if (picked != nil && !picked[i]) || f.Text || discard[i] {
				continue
			}
			off := resumeOffsets[i]
			if off < 0 || off > f.Size {
				off = 0
			}
			need += f.Size - off
		}
		if need > peerFree {
			return Result{}, fmt.Errorf("对方磁盘空间不足：选中的文件还需要 %d 字节，对方只剩 %d 字节",
				need, peerFree)
		}
	}

	/**
	 * sendIdx 是「实际要发的文件序号」，progressTotal 是它们的总字节。
	 *
	 * 两者的口径必须与接收端一致（接收端按子集算 declared）：
	 * 否则进度条的百分比会失真（基数是整批、分子是子集，永远到不了 100%），
	 * 两端报的 TotalBytes 也会对不上。
	 */
	sendIdx := make([]int, 0, len(files))
	var progressTotal int64
	for i := range files {
		if picked != nil && !picked[i] {
			continue
		}
		sendIdx = append(sendIdx, i)
		progressTotal += files[i].Size
		sent += resumeOffsets[i]
	}

	var priorBytes int64
	for _, i := range sendIdx {
		f := files[i]
		startAt := resumeOffsets[i]

		stream, err := conn.OpenStreamSync(ctx)
		if err != nil {
			return Result{}, fmt.Errorf("打开文件流 %d 失败：%w", i, err)
		}

		// 把偏移写进 file-begin：接收方据此核对，避免两边算法不一致时拼出错位文件
		if err := writeControl(ctrlStream, control{Type: ctrlFileBegin, Index: i, Offset: startAt}); err != nil {
			return Result{}, fmt.Errorf("发送文件头 %d 失败：%w", i, err)
		}

		/**
		 * 从 startAt 开始发，但摘要要对**整份文件**算。
		 *
		 * sendFileFrom 内部先把 [0, startAt) 读进 hasher（不发送），
		 * 再从 startAt 开始边发边累积。这样接收方拿到的 sha256 与本地一致，
		 * 校验才有意义——否则每次续传都会报「内容不一致」。
		 */
		/*
		 * 进度的基数是此前已发送文件的完整大小，不含本文件续传偏移。
		 * done 已经包含本文件偏移，未选文件的偏移也不应进入基数。
		 */
		sum, written, err := sendFileFromWithLimiter(ctx, stream, f.Path, startAt, lim, opts.Gate, func(done int64, verifying bool) {
			if onProgress != nil {
				onProgress(Progress{
					BytesDone:  priorBytes + done,
					BytesTotal: progressTotal,
					FileName:   f.Name,
					Verifying:  verifying,
				})
			}
		})
		if err != nil {
			return Result{}, fmt.Errorf("发送「%s」失败：%w", f.Name, err)
		}
		if written != f.Size {
			return Result{}, fmt.Errorf("「%s」实际大小与声明不符：%d vs %d", f.Name, written, f.Size)
		}
		localDigests[i] = sum
		sent += written - startAt
		priorBytes += f.Size

		// 关闭写方向，让对端读到 EOF。
		// 注意是 Close 而不是 CancelWrite：后者会重置流并丢弃未送达的数据。
		if err := stream.Close(); err != nil {
			return Result{}, fmt.Errorf("关闭文件流 %d 失败：%w", i, err)
		}

		if err := writeControl(ctrlStream, control{Type: ctrlFileEnd, Index: i}); err != nil {
			return Result{}, fmt.Errorf("发送文件结束帧 %d 失败：%w", i, err)
		}
	}

	if err := writeControl(ctrlStream, control{Type: ctrlTransferEnd}); err != nil {
		return Result{}, fmt.Errorf("发送整单结束帧失败：%w", err)
	}

	// 等对端回摘要。给 2 分钟：GB 级文件算 sha256 也要一会儿。
	// 期间到达的 error 帧说明接收端**中途失败**（磁盘满、写盘失败、大小不符）：
	// 必须把真实原因带回给发送方，而不是让它看到一句 "Application error 0x0"。
	digestTimer := time.NewTimer(2 * time.Minute)
	defer digestTimer.Stop()

	// SendDigests 随 res 一起初始化：发送循环结束时 localDigests 已经填满，
	// 之后的等待摘要 / 中途取消等每条退出路径都带着它走——取消的那几笔
	// 也该能在报告里看到「已送达哪些文件的校验值」。
	res := Result{FileCount: len(sendIdx), TotalBytes: sent, PeerFingerprint: peerFP, SendDigests: localDigests}

	var gotDigests control
waitDigest:
	for {
		select {
		case <-ctx.Done():
			digestTimer.Stop()
			res.Duration = time.Since(started)
			return res, nil
		case <-digestTimer.C:
			// 对端没回摘要（可能算得慢或已退出）：字节已送达，但一致性未证实
			res.Duration = time.Since(started)
			return res, nil
		case r := <-ctrlCh:
			if r.err != nil {
				res.Duration = time.Since(started)
				return res, nil
			}
			switch r.msg.Type {
			case ctrlDigests:
				gotDigests = r.msg
				break waitDigest
			case ctrlError:
				// 接收端中途失败：继续等一拍看有没有摘要是没意义的（它已经不收了），
				// 直接把原因报给发送方。错误帧比 QUIC 关闭码先到是常态，
				// 先到后到都拦得住（统一读者不丢帧）。
				return Result{}, fmt.Errorf("对方接收失败：%s", r.msg.Error)
			default:
				// 协议外帧：忽略，继续等摘要
			}
		}
	}
	res.Duration = time.Since(started)
	{
		var mismatches []int
		// 只比**实际发过的**文件：接收端只收子集时，没发的那几个自然没有摘要，
		// 拿它们去比会把「对方没要这几个」误报成「内容不一致」。
		for _, i := range sendIdx {
			theirs, ok := gotDigests.Digests[i]
			if !ok || theirs != localDigests[i] {
				mismatches = append(mismatches, i)
			}
		}
		res.Verified = len(mismatches) == 0
		res.Mismatches = mismatches
	}
	return res, nil
}

/**
 * sendFileFrom 从 startAt 偏移开始发送，但摘要覆盖**整份文件**。
 *
 * 为什么不复用 sendFile：续传时若只对剩余部分算摘要，接收方（对整份文件算）
 * 一定与之不等，每次续传都会被报成「内容不一致」。
 *
 * 前缀不发送但仍要读：hasher 必须看到完整字节序列。
 * 这段读取是纯磁盘 IO，不占网络，通常远快于重新传输。
 */
func sendFileFrom(ctx context.Context, w io.Writer, path string, startAt int64, bps int64, gate *Gate, onChunk func(done int64, verifying bool)) (string, int64, error) {
	return sendFileFromWithLimiter(ctx, w, path, startAt, newRateLimiter(bps), gate, onChunk)
}

func sendFileFromWithLimiter(ctx context.Context, w io.Writer, path string, startAt int64, lim *BandwidthLimiter, gate *Gate, onChunk func(done int64, verifying bool)) (string, int64, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", 0, fmt.Errorf("打开文件失败：%w", err)
	}
	defer func() { _ = f.Close() }()

	/*
	 * 严格按「打开时的实际尺寸」判断：文件在传输过程中被改动（比如日志文件
	 * 被另一个进程持续追加）时，声明尺寸与真实尺寸会不一致。
	 * 这里以真实文件为准，让上层的「written != f.Size」检查去发现并报错。
	 */
	info, statErr := f.Stat()
	if statErr != nil {
		return "", 0, fmt.Errorf("读取文件信息失败：%w", statErr)
	}
	realSize := info.Size()

	if startAt < 0 || startAt > realSize {
		return "", 0, fmt.Errorf("续传偏移越界：%d 不在 [0, %d] 内", startAt, realSize)
	}

	hasher := sha256.New()

	/**
	 * ① 前缀只进摘要、不上网。
	 *
	 * 必须分段读并检查 ctx：整段 io.CopyN 在 GB 级续传时是一口气跑完的，
	 * 期间既不能取消（用户点了取消要等到读完才响应），也不报进度
	 * （界面停在「92%」纹丝不动）。分段之后两件事都能做。
	 */
	if startAt > 0 {
		prefixBuf := make([]byte, 1<<20)
		var hashed int64
		for hashed < startAt {
			if err := ctx.Err(); err != nil {
				return "", startAt, err
			}
			// 暂停门禁必须接进这个循环：GB 级文件的续传校验是一段纯磁盘 IO，
			// 不接入的话用户点「暂停」后界面会无响应几十秒（闸门只拦数据循环）。
			// gate.Wait 同时覆盖取消：ctx 结束时立即返回。
			if err := gate.Wait(ctx); err != nil {
				return "", startAt, err
			}
			want := int64(len(prefixBuf))
			if remain := startAt - hashed; remain < want {
				want = remain
			}
			n, readErr := io.ReadFull(f, prefixBuf[:want])
			if n > 0 {
				if _, err := hasher.Write(prefixBuf[:n]); err != nil {
					return "", startAt, fmt.Errorf("计算摘要失败：%w", err)
				}
				hashed += int64(n)
				if onChunk != nil {
					onChunk(hashed, true)
				}
			}
			if readErr != nil {
				return "", startAt, fmt.Errorf("读取续传前缀失败：%w", readErr)
			}
		}
	}

	var sent = startAt
	// 预留常规分片空间，避免从极低速调到不限速后仍然逐字节读写。
	// 每轮按当前速率缩小实际分片；续传前缀不消费网络额度。
	bufSize := limiterBufSize(lim.Rate())
	if bufSize < ChunkSize {
		bufSize = ChunkSize
	}
	buf := make([]byte, bufSize)

	for {
		// 暂停点放在「读盘之前」：已经读进内存的那一片会照常发完，
		// 对端不会看到半个分片，恢复时也不用回头补。
		if err := gate.Wait(ctx); err != nil {
			return "", sent, err
		}
		want := limiterBufSize(lim.Rate())
		if want > len(buf) {
			want = len(buf)
		}
		n, readErr := f.Read(buf[:want])
		if n > 0 {
			chunk := buf[:n]
			if _, err := hasher.Write(chunk); err != nil {
				return "", sent, fmt.Errorf("计算摘要失败：%w", err)
			}
			if err := lim.Wait(ctx, int64(n)); err != nil {
				return "", sent, err
			}
			// 限速期间也可能被暂停；写网络之前再检查一次闸门。
			if err := gate.Wait(ctx); err != nil {
				return "", sent, err
			}
			if _, err := w.Write(chunk); err != nil {
				return "", sent, fmt.Errorf("写入流失败：%w", err)
			}
			sent += int64(n)
			if onChunk != nil {
				onChunk(sent, false)
			}
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			return "", sent, fmt.Errorf("读取文件失败：%w", readErr)
		}
	}

	return hex.EncodeToString(hasher.Sum(nil)), sent, nil
}
