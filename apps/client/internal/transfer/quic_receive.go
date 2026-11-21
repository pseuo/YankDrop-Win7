// Package transfer —— 接收引擎。
// 从 quic.go 拆出（同包，纯代码搬移）：Server/Conn、ReceiveWithOptions、
// 选择性接收、限速与落盘 IO、skip 策略的 discard 校验。
package transfer

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/quic-go/quic-go"
)

// receiveToDiscard 接收完整文件流并算 sha256，但不落盘（skip 策略）。
// 仍做尺寸与摘要校验，让发送方知道数据完整到达、只是被跳过保存。
// lim 非 nil 时按接收限速节流（与落盘路径同一口径）。
func receiveToDiscard(r io.Reader, expected int64, lim *rateLimiter, onChunk func(int64)) (int64, string, error) {
	hasher := sha256.New()
	var received int64
	buf := make([]byte, ChunkSize)
	for {
		n, readErr := r.Read(buf)
		if n > 0 {
			chunk := buf[:n]
			_, _ = hasher.Write(chunk)
			lim.wait(int64(n))
			received += int64(n)
			if onChunk != nil {
				onChunk(received)
			}
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			return received, "", fmt.Errorf("读取流失败：%w", readErr)
		}
	}
	if expected > 0 && received != expected {
		return received, "", fmt.Errorf("大小不符：声明 %d，实收 %d", expected, received)
	}
	return received, hex.EncodeToString(hasher.Sum(nil)), nil
}

// Server 是接收端。监听一个端口，来一个连接就收一次文件。
type Server struct {
	listener *quic.Listener
	addr     string
}

// Listen 开始监听。
func Listen(addr string) (*Server, error) {
	tlsConf := &tls.Config{
		// 局域网直连用自签证书：QUIC 强制 TLS，但这里没有 PKI 可用。
		// 安全边界是「同一片局域网」而不是「公网可验证身份」，
		// 与 mDNS 的发现范围一致。InsecureSkipVerify 在接收端不起作用
		// （接收端是服务方，不需要验证自己），对端在客户端侧配置。
		Certificates: []tls.Certificate{selfSignedCert()},
		NextProtos:   []string{ALPN},
		MinVersion:   tls.VersionTLS13,
	}

	ln, err := quic.ListenAddr(addr, tlsConf, &quic.Config{
		// 大文件传输可能很久，空闲超时给足
		MaxIdleTimeout:  10 * time.Minute,
		KeepAlivePeriod: 20 * time.Second,
		// 流控窗口：单流给 32 MiB，够让「发送端灌满」而不被窗口卡住。
		// 这两个值决定了「带宽时延积」的上限：窗口太小会让高速网络上的吞吐
		// 被 RTT 锁死（窗口 / RTT = 最大吞吐），和浏览器版背压水位是同一个道理。
		MaxStreamReceiveWindow:     32 * 1024 * 1024,
		MaxConnectionReceiveWindow: 64 * 1024 * 1024,
	})
	if err != nil {
		return nil, fmt.Errorf("监听 %s 失败：%w", addr, err)
	}
	return &Server{listener: ln, addr: ln.Addr().String()}, nil
}

// Addr 返回实际监听地址（端口为 0 时是系统分配的）。
func (s *Server) Addr() string { return s.addr }

// Close 关闭监听。
func (s *Server) Close() error {
	if s == nil || s.listener == nil {
		return nil
	}
	return s.listener.Close()
}

// ReceiveWithOptions 接受一个连接并把文件收到 destDir，支持同名冲突策略、
// 接收确认、总量限制与文本条目。
//
// 这里是「单笔」语义：Accept 之后立刻收。并发服务多笔连接请用 Accept +
// Conn.ReceiveWithOptions——GUI 需要它来做「忙时立刻拒收」，而不是让第二台
// 设备卡在 Accept 队列里干等（对端 5 秒拿不到 resume 就会退化成无续传、无确认）。
func (s *Server) ReceiveWithOptions(ctx context.Context, destDir string, opts ReceiveOptions, onProgress func(Progress)) (Result, error) {
	c, err := s.Accept(ctx)
	if err != nil {
		return Result{}, err
	}
	defer c.Close()
	return c.ReceiveWithOptions(ctx, destDir, opts, onProgress)
}

// Conn 是一笔已经完成 QUIC 握手的连接。
type Conn struct {
	conn *quic.Conn
}

// Accept 取下一笔连接。调用方负责 Close。
func (s *Server) Accept(ctx context.Context) (*Conn, error) {
	conn, err := s.listener.Accept(ctx)
	if err != nil {
		return nil, fmt.Errorf("接受连接失败：%w", err)
	}
	return &Conn{conn: conn}, nil
}

// Close 关闭连接（正常关闭，不重置）。
func (c *Conn) Close() {
	if c == nil || c.conn == nil {
		return
	}
	_ = c.conn.CloseWithError(0, "")
}

/**
 * RejectBusy 读掉对端清单后回一个 error 帧，告诉它「我现在正忙」。
 *
 * 为什么必须先把 manifest 读掉：发送方发完清单就阻塞等 resume（最多 5 秒），
 * 这里若不读清单直接挂断，对端只会看到连接被重置，报「连接失败」而不是
 * 「对方正在接收另一笔」——文案差了十万八千里，用户会以为是网络坏了。
 *
 * 读完之后像正常拒收一样「把话说完再挂」：先关流、等对端读完并主动断开，
 * 最多等 1.5 秒，避免 decision 帧还躺在发送缓冲里就被 CloseWithError 重置掉。
 */
func (c *Conn) RejectBusy(ctx context.Context, reason string) string {
	if c == nil || c.conn == nil {
		return ""
	}
	ctrl, err := c.conn.AcceptStream(ctx)
	if err != nil {
		return ""
	}
	reader := newLineReader(ctrl)
	manifest, _ := readControl(reader) // 主要是为了拿 from：提示里要有「谁」
	if reason == "" {
		reason = "对方正在接收另一笔传输"
	}
	_ = writeControl(ctrl, control{Type: ctrlBusy, Error: reason})
	_ = ctrl.Close()
	select {
	case <-c.conn.Context().Done():
	case <-time.After(1500 * time.Millisecond):
	}
	return strings.TrimSpace(manifest.From)
}

// ReceiveWithOptions 在已有连接上收一笔文件。
func (c *Conn) ReceiveWithOptions(ctx context.Context, destDir string, opts ReceiveOptions, onProgress func(Progress)) (Result, error) {
	conn := c.conn
	if conn == nil {
		return Result{}, errors.New("连接已关闭")
	}
	/**
	 * 关闭码由失败路径设置：正常结束 0；中途失败用 1 + 人话原因。
	 *
	 * 只写 error 帧还不够——发送端在灌数据时根本不读控制流，等它写完文件
	 * 才会来读。若这时连接是被 CloseWithError(0) 关掉的，写侧只会看到
	 * 「对端正常断开」，后面的文件继续写、继续失败，最后报一句莫名其妙的
	 * "Application error 0x0"。非零关闭码让 QUIC 层就给出「这不是正常结束」，
	 * error 帧则把**为什么**说清楚，两层各管各的。
	 */
	closeCode, closeReason := quic.ApplicationErrorCode(0), ""
	defer func() { _ = conn.CloseWithError(closeCode, closeReason) }()

	started := time.Now()
	policy := normalizeConflictPolicy(opts.ConflictPolicy)

	// 对端身份直接取自 TLS 层：这是本次连接唯一不可伪造的信息，
	// 「记住这台设备」与设备白名单都靠它。
	peerFP := PeerFingerprint(conn.ConnectionState().TLS)

	// 控制流由发起方打开（第一条流）
	ctrlStream, err := conn.AcceptStream(ctx)
	if err != nil {
		return Result{}, fmt.Errorf("打开控制流失败：%w", err)
	}
	ctrlReader := newLineReader(ctrlStream)

	manifest, err := readManifest(ctrlReader)
	if err != nil {
		return Result{}, fmt.Errorf("读取清单失败：%w", err)
	}
	// 探测连接：回一个 pong 就散伙，不进任何传输流程。
	if manifest.Type == ctrlPing {
		_ = writeControl(ctrlStream, control{Type: ctrlPong})
		_ = ctrlStream.Close()
		select {
		case <-conn.Context().Done():
		case <-time.After(500 * time.Millisecond):
		}
		return Result{}, ErrProbe
	}
	/**
	 * 剪贴板取回：请求方只发一个 clip-req 就等着。
	 *
	 * 是否交出剪贴板由 opts.OnClipRequest 决定（桌面层只对白名单设备放行）；
	 * 回答之后按探测连接处理——不写历史、不留记录。空文本即「拒绝或没有
	 * 文本」，用 Error 字段把原因捎回去，发起端能给出人话提示。
	 */
	if manifest.Type == ctrlClipReq {
		text := ""
		reason := "对方拒绝了这次取回 / Clipboard pull declined"
		if opts.OnClipRequest != nil {
			text = opts.OnClipRequest(peerFP)
		}
		if text != "" {
			reason = ""
		}
		_ = writeControl(ctrlStream, control{Type: ctrlClipRes, Clip: text, Error: reason})
		_ = ctrlStream.Close()
		select {
		case <-conn.Context().Done():
		case <-time.After(500 * time.Millisecond):
		}
		return Result{}, ErrClipHandled
	}
	if manifest.Type == ctrlPullReq {
		/**
		 * 「对方来取文件」：方向反过来了，本机是**被取方**。
		 *
		 * 这条路只在开放了取件目录时才有意义（opts.ShareRoot 非空），
		 * 否则回一句「没有开放取件目录」让对方知道原因，而不是让它干等超时。
		 */
		return c.servePull(ctx, ctrlStream, ctrlReader, manifest, opts)
	}
	if manifest.Type != ctrlManifest {
		return Result{}, fmt.Errorf("协议错误：期望 %s，收到 %s", ctrlManifest, manifest.Type)
	}

	/**
	 * 传输口令：对方 manifest 带了证明，就必须核对。
	 *
	 * 在开数据流之前拒绝，一个字节都不用发过去；拒收理由原样回给发送端，
	 * 它界面上显示的就是「口令不匹配」而不是一句协议黑话。
	 */
	if manifest.Auth != nil && !authProofValid(manifest.Auth, opts.Passphrase, manifest.Files) {
		reason := "传输口令不匹配"
		if strings.TrimSpace(opts.Passphrase) == "" {
			reason = "对方要求传输口令，本机没有设置"
		}
		return Result{}, rejectAndWait(conn, ctrlStream, reason)
	}

	// 声明的总量与逐项之和必须一致，否则「限制总量」就成了摆设。
	var declared int64
	hasText := false
	for _, f := range manifest.Files {
		if f.Size < 0 {
			return Result{}, fmt.Errorf("协议错误：文件大小不能为负")
		}
		declared += f.Size
		if f.Text {
			hasText = true
		}
	}
	if declared != manifest.Total {
		return Result{}, fmt.Errorf("协议错误：清单总量 %d 与逐项之和 %d 不一致", manifest.Total, declared)
	}

	// 按连接重定冲突策略：默认策略在连接建立时已定死（opts.ConflictPolicy），
	// 但「同步批次要覆盖上一份」这类例外只有在读到清单（留言/自称名）之后
	// 才能判断。回调返回空串则维持默认策略不动——例外的裁量权始终在接收方。
	if opts.ConflictPolicyFor != nil {
		if p := opts.ConflictPolicyFor(peerFP, manifest.From, manifest.Note); p != "" {
			policy = normalizeConflictPolicy(p)
		}
	}

	if opts.OnStart != nil {
		opts.OnStart(len(manifest.Files), declared)
	}

	if opts.RejectReason != "" {
		return Result{}, rejectAndWait(conn, ctrlStream, opts.RejectReason)
	}

	if opts.MaxBytes > 0 && declared > opts.MaxBytes {
		return Result{}, rejectAndWait(conn, ctrlStream,
			fmt.Sprintf("这批文件共 %d 字节，超过本机单次接收上限 %d 字节", declared, opts.MaxBytes))
	}
	// 磁盘空间检查放在**算完续传偏移之后**：要写进磁盘的是「还没收到的部分」，
	// 已落盘的前缀早就占着空间了。用整份大小去比，会把「续传一个已传 90% 的
	// 大文件」误判成空间不够——而实际只需要那 10%。检查挪到下面做。

	// 按设备分目录收件：拿到对端身份（TLS 指纹不可伪造 + 自称名）后才可能决定子目录。
	// 回调返回相对名，拼到根目录下——所有下游（planConflict/partPath/MkdirAll）自动生效。
	// 老调用方不设此回调，destDir 原样不变，行为与旧版一致。
	if opts.DestDir != nil {
		if sub := strings.TrimSpace(opts.DestDir(peerFP, manifest.From)); sub != "" {
			destDir = filepath.Join(destDir, filepath.FromSlash(sub))
		}
	}

	if err := os.MkdirAll(destDir, 0o755); err != nil {
		return Result{}, fmt.Errorf("创建目标目录失败：%w", err)
	}

	names := safeNames(manifest.Files)
	digests := make(map[int]string, len(manifest.Files))
	plan := planConflict(destDir, names, policy)
	var pickedSet map[int]bool
	savedPaths := make([]string, 0, len(names))
	// savedDigests 与 savedPaths 一一对应（见 Result.Digests）。
	savedDigests := make([]string, 0, len(names))
	// 接收限速：整个连接共享一个 schedule 型限速器（跨文件累计平均，
	// 与发送侧 SendOptions.BytesPerSecond 同一套实现）。
	lim := newRateLimiter(opts.RateLimitBytes)
	var texts []string
	dedupHits := 0 // 内容去重命中的文件数（内容已存在，本次不重复落盘）

	/**
	 * total 只记「此前的文件已完整收下的字节」，**不预置续传偏移**。
	 *
	 * 为什么不能预置：进度回调里的 done 已经是「本文件累计落盘字节」（含偏移），
	 * 若 total 再预置一份偏移，续传时进度会直接虚高到接近 100%，
	 * 用户看到「一上来就 90% 然后不动了」，比不做续传更让人困惑。
	 */
	total := int64(0)

	/**
	 * diskTotal 是「落盘总量」：所有文件在磁盘上的最终字节数，**含**续传已存在的前缀。
	 *
	 * 和 total（进度基数）刻意分开：它才是 Result.TotalBytes 的口径，
	 * 必须与发送端报的「整份文件大小」对得上。
	 */
	diskTotal := int64(0)

	/**
	 * 断点续传：判据是 **.ydpart 的长度 + 内容指纹**，与同名策略无关。
	 *
	 * 上一版用「目标文件长度」做判据，在默认的改名策略下永远命不中：
	 * 中断重来时会算成 report (2).pdf，于是从 0 重传，还白留一个残缺文件。
	 * 换成 .ydpart 之后，改名策略与续传彻底解耦。
	 *
	 * 但「只看长度」有个真实的损坏路径：上次传 A.pdf 断了，这次有人发另一份
	 * 内容不同、恰好也叫 A.pdf 且更小的文件——残件会被当成续传起点，
	 * 拼出一个「前半是旧内容、后半是新内容」的错位文件，还照样 rename
	 * 落盘、接收端自报成功。所以续传前必须做**内容校验**：
	 * receiveIntoFile 在写入过程中把「已写入字节数 + 这部分的 sha256」
	 * 持久化在 .ydmeta sidecar 里；校验对得上才允许续传，
	 * 对不上就删残件从零重来（宁可重传，绝不拼坏文件）。
	 * 没有 sidecar 的残件（老版本留下的）一律视为不可信，同样从零重来。
	 */
	resumeOffsets := make(map[int]int64, len(manifest.Files))
	for i, meta := range manifest.Files {
		if meta.Text || plan.skip[i] {
			continue
		}
		pp := partPath(destDir, names[i])
		info, statErr := os.Stat(pp)
		if statErr != nil || info.IsDir() {
			continue
		}
		switch {
		case info.Size() > meta.Size:
			// 比声明更大说明不是同一份内容（或上次写坏了），删掉重来。
			_ = os.Remove(pp)
			_ = os.Remove(pp + partMetaSuffix)
		case info.Size() > 0:
			if ok, _ := verifyPartPrefix(pp, info.Size()); ok {
				resumeOffsets[i] = info.Size()
			} else {
				// 内容对不上：同名异容的旧残件，续传会拼出错位文件
				_ = os.Remove(pp)
				_ = os.Remove(pp + partMetaSuffix)
			}
		}
	}

	/**
	 * 磁盘空间：真正要写进磁盘的是「还没收到的部分」。
	 *
	 * 续传时已落盘的前缀早就占着空间了，用整份大小去比会把
	 * 「续传一个已传 90% 的大文件」误判成空间不够。
	 * 需要 = Σ(声明大小 - 已落盘偏移)。
	 */
	free := int64(0)
	if opts.FreeSpace != nil {
		free = opts.FreeSpace()
	}
	var need int64
	var discard []int
	for i, meta := range manifest.Files {
		if meta.Text || plan.skip[i] {
			discard = append(discard, i)
			continue
		}
		need += meta.Size - resumeOffsets[i]
	}

	needsDecision := opts.Decide != nil || opts.DecideFiles != nil
	/**
	 * 没有确认环节时（CLI、自动化）空间不够就直接拒收——没人能替你挑。
	 *
	 * 有确认环节时**不在这里拒**：把可用空间报给发送端，让界面显示
	 * 「对方只剩 2 GB」，由用户挑几个装得下的文件——这正是选择性接收
	 * 最实在的用处。挑完再按子集复核一次（见下面的 pickedNeed 检查）。
	 */
	if !needsDecision && free > 0 && need > free {
		return Result{}, rejectAndWait(conn, ctrlStream,
			fmt.Sprintf("磁盘空间不足：还需要写入 %d 字节，可用 %d 字节", need, free))
	}

	// resume 帧总是发（哪怕 Offsets 为空）：发送方只保留「等 resume」一条路径。
	//
	// Free 一并回传：发送端据此在开流之前就告诉用户「对方只剩 2 GB，
	// 装不下这 20 GB」，而不是等传到 90% 才在对方那边磁盘满。
	resumeFrame := control{Type: ctrlResume, Offsets: resumeOffsets, Free: free, Discard: discard}
	if needsDecision {
		resumeFrame.Await = awaitAsk
	}
	if err := writeControl(ctrlStream, resumeFrame); err != nil {
		return resultOf(manifest, pickedSet, diskTotal, started, false, savedPaths, savedDigests, texts, peerFP),
			fmt.Errorf("回传续传偏移失败：%w", err)
	}

	/**
	 * pickedSet 是「接收端选中的文件序号」集合。
	 *
	 * 为 nil 表示全收。子集只在**对端声明支持**时才生效：
	 * 老发送端不认识 Picked，会把全部文件都发过来；接收端若按子集跳过，
	 * 文件流的序号就与对端错位（一号流对二号文件），必然报错。
	 * 所以这里宁可不生效，也不能错位。
	 */

	// 需要确认时，先让用户决定再接数据流。
	// 顺序很关键：resume 已经发出（发送方据此知道要等），decision 必须在开流之前写。
	if needsDecision {
		offer := Offer{
			PeerFingerprint: peerFP,
			PeerName:        manifest.From,
			FileCount:       len(manifest.Files),
			TotalBytes:      declared,
			HasText:         hasText,
			Note:            manifest.Note,
			PickCapable:     manifest.PickCapable,
		}
		for i, n := range names {
			if i >= 8 {
				break
			}
			offer.Files = append(offer.Files, n)
		}
		for i, n := range names {
			size := int64(0)
			if i < len(manifest.Files) {
				size = manifest.Files[i].Size
			}
			offer.Entries = append(offer.Entries, OfferFile{Index: i, Name: n, Size: size})
		}

		var decision Decision
		if opts.DecideFiles != nil {
			decision = opts.DecideFiles(ctx, offer)
		} else {
			decision = Decision{Accept: opts.Decide(ctx, offer)}
		}
		/**
		 * 子集只在「对端声明支持」且「确实挑了东西」时生效。
		 *
		 * 空 Picked 的语义是「全收」——想一个都不收，实现方应该给
		 * Accept=false（那是明确的拒绝，与「没挑」不是一回事）。
		 */
		if decision.Accept && manifest.PickCapable && len(decision.Picked) > 0 {
			pickedSet = make(map[int]bool, len(decision.Picked))
			for _, idx := range decision.Picked {
				if idx >= 0 && idx < len(manifest.Files) {
					pickedSet[idx] = true
				}
			}
			// 全是越界序号 = 实际上什么都没挑：当成全拒，
			// 否则会传完全部却一个都不落盘。
			if len(pickedSet) == 0 {
				decision.Accept = false
				pickedSet = nil
			}
		}
		decisionFrame := control{Type: ctrlDecision, Accept: decision.Accept}
		if pickedSet != nil {
			picked := make([]int, 0, len(pickedSet))
			for i := range manifest.Files {
				if pickedSet[i] {
					picked = append(picked, i)
				}
			}
			decisionFrame.Picked = picked
		}
		if err := writeControl(ctrlStream, decisionFrame); err != nil {
			return resultOf(manifest, pickedSet, diskTotal, started, false, savedPaths, savedDigests, texts, peerFP),
				fmt.Errorf("回传接收决定失败：%w", err)
		}
		if !decision.Accept {
			/**
			 * 拒绝也要「把话说完」再挂断。
			 *
			 * 直接 return 会走到函数末尾的 CloseWithError，那是**重置**连接：
			 * decision 帧还在发送缓冲里就被丢掉，对方只会看到连接被重置，
			 * 报「读取对方决定失败」而不是「对方拒收」——文案差了十万八千里。
			 * 所以这里先关流、等对端读完并主动断开，最多等 2 秒。
			 */
			_ = ctrlStream.Close()
			select {
			case <-conn.Context().Done():
			case <-time.After(2 * time.Second):
			}
			return resultOf(manifest, pickedSet, diskTotal, started, false, savedPaths, savedDigests, texts, peerFP), ErrRejected
		}
		/**
		 * 空间复核：按**最终要收的集合**再算一次。
		 *
		 * 前面没有硬拒是有意的——界面上有「只挑装得下的几个」这条路。
		 * 但用户要是「全都要」，而全都要确实装不下，这里必须拦下来，
		 * 并把「需要多少、还剩多少」说清楚。
		 */
		{
			var finalNeed int64
			for i, meta := range manifest.Files {
				if (pickedSet != nil && !pickedSet[i]) || meta.Text || plan.skip[i] {
					continue
				}
				finalNeed += meta.Size - resumeOffsets[i]
			}
			if finalNeed < 0 {
				finalNeed = 0
			}
			if free > 0 && finalNeed > free {
				scope := "这批文件"
				if pickedSet != nil {
					scope = "选中的文件"
				}
				return Result{}, rejectAndWait(conn, ctrlStream,
					fmt.Sprintf("磁盘空间不足：%s还需要写入 %d 字节，可用 %d 字节", scope, finalNeed, free))
			}
		}
		/**
		 * 子集确定后，进度与总量口径跟着子集走。
		 *
		 * 两端报的总字节必须都是「实际在传的那几个」：发送端只发子集，
		 * 接收端也只收子集，若接收端还按整批算，两边的 TotalBytes 就对不上，
		 * 记录里会出现「发了 20 GB 收了 3 MB」这种看不懂的记录。
		 */
		if pickedSet != nil {
			var pickedTotal int64
			for i := range manifest.Files {
				if pickedSet[i] {
					pickedTotal += manifest.Files[i].Size
				}
			}
			declared = pickedTotal
		}
	}

	// reserved 跨整个批次有效：同一批里两个文件可能改成同一个名字。
	reserved := make(map[string]bool, len(names))

	/**
	 * failWith 把「传输中途失败」的原因回给对端，再返回错误。
	 *
	 * 0.6.1 修了「拒收理由」（清单阶段走 rejectAndWait），但数据阶段的失败
	 * ——磁盘满、写盘失败、大小不符、协议错乱——此前只是返回错误，对端
	 * 看到的只有 QUIC 关闭码 0x0（正常关闭的语义）。错误原因永远到不了
	 * 发送方的界面上。这里先发 error 帧、再用非零码关连接（见函数开头的
	 * defer），双保险把「为什么失败」送回去。
	 */
	failWith := func(format string, args ...any) (Result, error) {
		reason := fmt.Sprintf(format, args...)
		failControl(ctrlStream, reason)
		closeCode, closeReason = 1, reason
		return resultOf(manifest, pickedSet, diskTotal, started, false, savedPaths, savedDigests, texts, peerFP),
			errors.New(reason)
	}

	for i, meta := range manifest.Files {
		/**
		 * 没被选中的文件：发送端根本不会为它开流，直接跳过。
		 *
		 * 这里**不能**照样 AcceptStream：那样接到的会是下一个（被选中的）
		 * 文件的流，序号就错位了（一号流对二号文件），
		 * 表现为「文件头顺序不符」的协议错误。
		 */
		if pickedSet != nil && !pickedSet[i] {
			continue
		}
		// 每个文件一条独立流，接收方按开启顺序 Accept
		stream, err := conn.AcceptStream(ctx)
		if err != nil {
			return failWith("打开文件流 %d 失败：%v", i, err)
		}

		begin, err := readControl(ctrlReader)
		if err != nil {
			return failWith("读取文件头 %d 失败：%v", i, err)
		}
		if begin.Type != ctrlFileBegin || begin.Index != i {
			return failWith("协议错误：文件头顺序不符（期望 %d，收到 %s/%d）", i, begin.Type, begin.Index)
		}

		// 核对对端实际起点与我们要求的偏移一致，避免拼出错位文件
		wantOffset := resumeOffsets[i]
		if begin.Offset != wantOffset {
			return failWith("「%s」续传起点不一致：本机要求从 %d 开始，对端从 %d 开始",
				names[i], wantOffset, begin.Offset)
		}

		switch {
		case plan.skip[i]:
			// skip：照收并校验，但不落盘、不覆盖已有文件。
			written, sum, err := receiveToDiscard(stream, meta.Size, lim, func(done int64) {
				if onProgress != nil {
					onProgress(Progress{
						BytesDone:  total + done,
						BytesTotal: declared,
						FileName:   names[i],
					})
				}
			})
			if err != nil {
				return failWith("接收「%s」（跳过保存）失败：%v", names[i], err)
			}
			digests[i] = sum
			total += written
			diskTotal += written

		case meta.Text:
			content, sum, err := receiveText(stream, meta.Size)
			if err != nil {
				return failWith("接收文本条目失败：%v", err)
			}
			digests[i] = sum
			texts = append(texts, content)
			if opts.OnText != nil {
				opts.OnText(content)
			}
			total += meta.Size
			diskTotal += meta.Size

		default:
			pp := partPath(destDir, names[i])
			if err := os.MkdirAll(filepath.Dir(pp), 0o755); err != nil {
				return failWith("创建目录失败：%v", err)
			}

			written, sum, err := receiveIntoFile(stream, pp, meta.Size, wantOffset, lim, func(done int64) {
				if onProgress != nil {
					onProgress(Progress{
						BytesDone:  total + done,
						BytesTotal: declared,
						FileName:   names[i],
					})
				}
			})
			if err != nil {
				return failWith("接收「%s」失败：%v", names[i], err)
			}
			if written != meta.Size {
				return failWith("「%s」大小不符：声明 %d，实收 %d", names[i], meta.Size, written)
			}

			digests[i] = sum

			// 内容级去重：摘要算出来后，先看收件目录里是否已有内容完全相同的文件。
			// 命中就丢弃本次 .ydpart，savedPaths 指向已有那份——磁盘不重复占空间，
			// 但摘要照常回传比对、进度照常推进，对发送方完全透明。
			dup := ""
			if opts.Dedup {
				dup = findDuplicateByContent(destDir, pp, meta.Size, sum)
			}
			if dup != "" {
				_ = os.Remove(pp)
				_ = os.Remove(pp + partMetaSuffix)
				dedupHits++
				savedPaths = append(savedPaths, dup)
				savedDigests = append(savedDigests, sum)
				total += written - wantOffset
				diskTotal += written
			} else {
				// 完成才改名：收件目录里出现的文件一定是完整的。
				final := finalTarget(destDir, names[i], policy, reserved)
				reserved[final] = true
				finalAbs := filepath.Join(destDir, filepath.FromSlash(final))
				if err := os.MkdirAll(filepath.Dir(finalAbs), 0o755); err != nil {
					return failWith("创建目录失败：%v", err)
				}
				if err := os.Rename(pp, finalAbs); err != nil {
					return failWith("落盘「%s」失败：%v", names[i], err)
				}
				// 残件指纹小文件跟着转正一起消失：它只属于传输中间态。
				_ = os.Remove(pp + partMetaSuffix)
				savedPaths = append(savedPaths, finalAbs)
				savedDigests = append(savedDigests, sum)
				total += written - wantOffset
				diskTotal += written
			}
		}

		end, err := readControl(ctrlReader)
		if err != nil {
			return failWith("读取文件结束帧 %d 失败：%v", i, err)
		}
		if end.Type != ctrlFileEnd || end.Index != i {
			return failWith("协议错误：文件结束帧不符（期望 %d）", i)
		}
	}

	done, err := readControl(ctrlReader)
	if err != nil {
		return failWith("读取整单结束帧失败：%v", err)
	}
	if done.Type != ctrlTransferEnd {
		return failWith("协议错误：期望整单结束，收到 %s", done.Type)
	}

	// 回传逐文件摘要，由发送方比对。
	// 这一步不能省：发送方据此判断「你收到的」是不是「我发出的」，
	// 而字节数一致并不能证明内容一致。
	if err := writeControl(ctrlStream, control{Type: ctrlDigests, Digests: digests}); err != nil {
		// 回传失败不致命：文件已在磁盘上，只是这次没法交叉验证
		return resultOf(manifest, pickedSet, diskTotal, started, false, savedPaths, savedDigests, texts, peerFP), nil
	}

	/**
	 * 必须显式关闭控制流，并等对端先断开，然后再返回。
	 *
	 * 两个坑叠在一起：
	 * 1. 直接 return 会让函数末尾的 `conn.CloseWithError(0, "")` 立刻生效，
	 *    它**重置**整条连接，丢掉还在发送缓冲里的摘要帧 —— 发送端收不到 Digest，
	 *    只能超时并按「未校验」处理（校验明明成功了却报成没做成）。
	 * 2. 光 Close() 流还不够：Close 只是把 FIN 排进队列，数据可能还在飞。
	 *    必须等对端消费完并主动断开（发送端读完摘要就会关连接），
	 *    否则仍然会踩到同一个竞态。
	 *
	 * 等对端断开而不是 sleep 固定时长：既没有多余延迟，也不依赖时序假设。
	 * 上限 5 秒兜底，防止对端异常不退导致接收端卡死。
	 */
	_ = ctrlStream.Close()

	select {
	case <-conn.Context().Done():
		// 对端读完了摘要并主动关闭，正常路径
	case <-time.After(5 * time.Second):
		// 对端没断（旧版本客户端/异常退出）：这里直接返回，
		// 外层 defer 会关掉连接。数据早已 Flush，不影响已落盘的文件。
	}

	res := resultOf(manifest, pickedSet, diskTotal, started, true, savedPaths, savedDigests, texts, peerFP)
	res.Skipped = 0
	for i, s := range plan.skip {
		if s && (pickedSet == nil || pickedSet[i]) {
			res.Skipped++
		}
	}
	res.Deduped = dedupHits
	return res, nil
}

// failControl 尽量把失败原因回给对端，让发送方看到「为什么没成」。
func failControl(w io.Writer, reason string) {
	_ = writeControl(w, control{Type: ctrlError, Error: reason})
}

/**
 * rejectAndWait 把拒收理由「说完整再挂」，然后返回给调用方一个错误。
 *
 * 为什么不能写完就 close：failControl 只是把帧放进流的发送缓冲，紧接着
 * CloseWithError(0) 会重置连接、把还没送出去的帧一起丢掉。对端这时已经在等
 * resume 帧，看到的是 "Application error 0x0 (remote)"——一句纯技术黑话，
 * 而真实原因（「今天的接收额度用完了」）永远到不了用户眼前。
 *
 * 所以这里先关控制流（对端读到 EOF/错误帧），再等对端主动断开，最多 1.2 秒。
 * 与 RejectBusy 是同一个套路，只是那边等的是「对方读完再挂」。
 */
func rejectAndWait(conn *quic.Conn, w io.WriteCloser, reason string) error {
	failControl(w, reason)
	_ = w.Close()
	if conn != nil {
		select {
		case <-conn.Context().Done():
		case <-time.After(1200 * time.Millisecond):
		}
	}
	return fmt.Errorf("%s", reason)
}

// receiveText 把文本条目读进内存（上限 1 MiB，超出即失败）。
func receiveText(r io.Reader, expected int64) (string, string, error) {
	const maxText = 1 << 20
	if expected > maxText {
		return "", "", fmt.Errorf("文本条目过大：%d 字节", expected)
	}
	hasher := sha256.New()
	buf := make([]byte, 0, expected)
	tmp := make([]byte, 32*1024)
	var got int64
	for {
		n, readErr := r.Read(tmp)
		if n > 0 {
			got += int64(n)
			if got > maxText {
				return "", "", fmt.Errorf("文本条目过大")
			}
			hasher.Write(tmp[:n])
			buf = append(buf, tmp[:n]...)
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			return "", "", readErr
		}
	}
	if expected > 0 && got != expected {
		return "", "", fmt.Errorf("文本条目大小不符：声明 %d，实收 %d", expected, got)
	}
	return string(buf), hex.EncodeToString(hasher.Sum(nil)), nil
}

func resultOf(manifest control, picked map[int]bool, total int64, started time.Time, verified bool, savedPaths, savedDigests, texts []string, peerFP string) Result {
	fileCount := len(manifest.Files)
	if picked != nil {
		fileCount = len(picked)
	}
	return Result{
		FileCount:       fileCount,
		TotalBytes:      total,
		Duration:        time.Since(started),
		Verified:        verified,
		SavedPaths:      savedPaths,
		Digests:         savedDigests,
		Texts:           texts,
		PeerFingerprint: peerFP,
		PeerName:        manifest.From,
	}
}

// Receive 接受一个连接并把文件收到 destDir。
//
// 默认策略是**改名保底**（report.pdf → report (2).pdf），与 GUI 完全一致。
//
// 旧版本这里写死的是覆盖语义。CLI 直接用了它，于是「同一个文件收到两次」
// 会静默把用户的第一份冲掉——而 GUI 走 ReceiveWithOptions 传的是改名策略，
// 同一件事在两个入口有两种结果，CLI 那条还恰好是最不可接受的那种
// （同名覆盖会静默丢失用户数据）。默认值必须指向安全的那一侧：
// 要覆盖的调用方自己显式传 ReceiveOptions。
func (s *Server) Receive(ctx context.Context, destDir string, onProgress func(Progress)) (Result, error) {
	return s.ReceiveWithOptions(ctx, destDir, ReceiveOptions{ConflictPolicy: ConflictRename}, onProgress)
}

type rateLimiter struct {
	bps     int64
	start   time.Time
	written int64
}

// skipWaitUnder 是「不值得睡一次定时器」的等待时长下限。
// Windows 上 time.Sleep 的实际粒度约 15.6ms，睡 2ms 实际睡 15ms+，
// 反而把速率压低一个数量级；跳过它，差额由下一次一起还。
const skipWaitUnder = 2 * time.Millisecond

func newRateLimiter(bps int64) *rateLimiter {
	if bps <= 0 {
		return nil
	}
	return &rateLimiter{bps: bps, start: time.Now()}
}

func (r *rateLimiter) wait(n int64) {
	if r == nil || r.bps <= 0 || n <= 0 {
		return
	}
	r.written += n
	want := time.Duration(float64(r.written) / float64(r.bps) * float64(time.Second))
	if ahead := want - time.Since(r.start); ahead >= skipWaitUnder {
		time.Sleep(ahead)
	}
}

// limiterBufSize 按限速档位选择数据分片大小。
//
// 低速档：每片 ~330ms 的数据量，单次睡眠长，定时器粒度误差 ≤ ~3%
// （旧版 100ms 一片时误差 ~15%）；下限 32 KiB 保证极低速（<96 KB/s）不至于
// 一片塞太久。高速档：8 MiB 一片，减少睡眠次数，配合容忍带让
// 10240 MB/s 的档位真正跑得起来。
func limiterBufSize(bps int64) int {
	if bps <= 0 {
		return ChunkSize
	}
	switch {
	case bps >= 512<<20:
		return 8 << 20
	case bps >= 100<<20:
		return ChunkSize
	default:
		n := int(bps / 3)
		if n < 32<<10 {
			n = 32 << 10
		}
		if n > ChunkSize {
			n = ChunkSize
		}
		return n
	}
}

// writeStreamToFile 接收一条流并落盘，同时算 sha256。
//
// 保留这个函数是为了兼容「从头接收」的简单场景（测试直接用）。
// 断点续传走 receiveIntoFile。
func writeStreamToFile(r io.Reader, path string, expected int64, onChunk func(int64)) (int64, string, error) {
	return receiveIntoFile(r, path, expected, 0, nil, onChunk)
}

/**
 * receiveIntoFile 按偏移把流落到目标文件，并返回**整份文件**的 sha256。
 *
 * 断点续传的正确性全在这三个细节上：
 *
 * 1. **前缀必须先喂给 hasher**。摘要要对整份文件算，只对本次新增的部分算，
 *    结果一定与发送方不一致，用户会看到「内容不一致，建议重传」——
 *    而实际上文件是好的。所以这里把已落盘的前缀读一遍再继续累积。
 *    代价是续传时要多读一次磁盘，换来的是校验语义不变。
 *
 * 2. **追加而不是截断**。offset > 0 时**不加 O_TRUNC**，而是 Seek 到 offset 再写。
 *    如果这里用了 O_TRUNC（或 os.Create），续传就变成「把已传的部分删了重来」，
 *    比不做续传更糟：进度条会先回退到 0。
 *    注意这里没有用 O_APPEND：O_APPEND 会强制每次写都回到文件末尾，
 *    而我们需要先读前缀算摘要、再定位写，混用会写错位置。
 *
 * 3. **分段 Sync + sidecar 指纹**。每 32 MiB fsync 一次，把「已落盘但还在页缓存」
 *    的窗口压小；同时在 .ydmeta sidecar 里记下「已写入字节数 + 这部分的 sha256」。
 *    不做 Sync 的话，进程被 kill 后文件长度可能是 0 或短于实际写入量，
 *    下次续传就会从一个偏小的偏移重新要数据（无害但白传）；做了 Sync，
 *    最坏情况是重传最近 32 MiB。sidecar 则让下一次续传能**校验内容**，
 *    同名异容的残件不会被误当成续传起点（见 verifyPartPrefix）。
 */
func receiveIntoFile(
	r io.Reader,
	path string,
	expected int64,
	offset int64,
	lim *rateLimiter,
	onChunk func(int64),
) (int64, string, error) {
	// offset > 0 时保留已有内容（续传）；否则截断旧文件（上次失败留下的残缺文件）
	//
	// 续传必须用 O_RDWR 而不是 O_WRONLY：下面第 ① 步要把已落盘的前缀读出来喂给
	// hasher（摘要要对整份文件算），而 O_WRONLY 打开的句柄读不了——
	// 在 Windows 上直接报 `Access is denied`，在类 Unix 上是 EBADF。
	// 这是个只在「offset > 0」时才暴露的坑，所以从头传的用例永远是绿的。
	flags := os.O_CREATE | os.O_WRONLY
	if offset > 0 {
		flags = os.O_CREATE | os.O_RDWR
	} else {
		flags |= os.O_TRUNC
	}

	f, err := os.OpenFile(path, flags, 0o644)
	if err != nil {
		return 0, "", fmt.Errorf("创建文件失败：%w", err)
	}
	defer func() { _ = f.Close() }()

	hasher := sha256.New()

	if offset > 0 {
		// ① 先补齐前缀摘要：摘要必须覆盖整份文件
		if _, err := f.Seek(0, io.SeekStart); err != nil {
			return 0, "", fmt.Errorf("定位到文件开头失败：%w", err)
		}
		if _, err := io.CopyN(hasher, f, offset); err != nil {
			return 0, "", fmt.Errorf("读取已落盘部分失败：%w", err)
		}
		// ② 定位到断点，准备追加
		if _, err := f.Seek(offset, io.SeekStart); err != nil {
			return 0, "", fmt.Errorf("定位到断点失败：%w", err)
		}
	}

	var received int64 = offset
	var sinceSync int64
	buf := make([]byte, ChunkSize)

	const syncEvery = 32 * 1024 * 1024

	for {
		n, readErr := r.Read(buf)
		if n > 0 {
			chunk := buf[:n]
			if _, err := hasher.Write(chunk); err != nil {
				return received, "", fmt.Errorf("计算摘要失败：%w", err)
			}
			lim.wait(int64(n))
			if _, err := f.Write(chunk); err != nil {
				return received, "", fmt.Errorf("写入文件失败：%w", err)
			}
			received += int64(n)
			sinceSync += int64(n)
			if onChunk != nil {
				onChunk(received)
			}
			if sinceSync >= syncEvery {
				if err := f.Sync(); err != nil {
					return received, "", fmt.Errorf("落盘失败：%w", err)
				}
				// Sync 落定后同步更新 sidecar：此刻 hasher 的状态恰好覆盖
				// [0, received)，Sum() 拿到的就是这部分内容的 sha256。
				writePartMeta(path, partMeta{Size: received, Digest: hex.EncodeToString(hasher.Sum(nil))})
				sinceSync = 0
			}
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			return received, "", fmt.Errorf("读取流失败：%w", readErr)
		}
	}

	if err := f.Sync(); err != nil {
		return received, "", fmt.Errorf("落盘失败：%w", err)
	}
	// 收尾时也写一份 sidecar：进程若在「已收完、还没改名」的窗口里挂掉，
	// 下次启动仍能凭指纹确认这份残件是完整的，直接按 offset==expected 续传
	// （实收 0 字节）后照常转正，而不是把已经传完的 GB 级文件整个删掉重来。
	writePartMeta(path, partMeta{Size: received, Digest: hex.EncodeToString(hasher.Sum(nil))})

	// 尺寸校验放在这里而不是调用方：调用方拿到 received 之后还要判断，
	// 但两者不一致时错误信息需要带上 expected，只有这里同时知道两个值。
	if expected > 0 && received != expected {
		return received, "", fmt.Errorf("大小不符：声明 %d，实收 %d", expected, received)
	}

	return received, hex.EncodeToString(hasher.Sum(nil)), nil
}
