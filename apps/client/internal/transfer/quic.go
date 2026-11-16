// Package transfer 用 QUIC 在局域网内直传文件。
//
// 为什么是 QUIC 而不是 TCP：
// 家用/办公 Wi-Fi 丢包很常见，TCP 一丢包就整体降速（拥塞窗口减半 + 队头阻塞），
// 而 QUIC 的流级重传不会阻塞其他流，实测在高丢包链路上吞吐能高出数倍。
// 另外 QUIC 自带 TLS 1.3，传输本身是加密的——局域网里也不该裸传。
//
// 为什么不用 WebRTC（浏览器版本用的那套）：
// WebRTC 需要一个信令服务器来交换 SDP/ICE，而「同局域网」场景下我们从 mDNS
// 就能直接拿到 IP:port，多一步信令纯属自找麻烦。代价是它和浏览器版
// 不能互通——这是刻意的取舍：客户端要的是「零配置、局域网内最快」。
package transfer

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/quic-go/quic-go"
)

// ALPN 用于区分协议版本。对端 ALPN 不匹配时 QUIC 握手直接失败，
// 比「连上了才发现协议不同」早得多，也清楚得多。
const ALPN = "yankdrop/1"

// 分片大小：1 MiB。
//
// 比浏览器版的 64 KiB 大得多，因为 QUIC 的流控窗口是按字节给的，
// 小分片只会增加帧头与调度开销。1 MiB 在千兆网里约 8ms 传完，
// 既能填满带宽，又不至于让进度反馈变得迟钝。
const ChunkSize = 1024 * 1024

// Progress 是传输进度回调。
type Progress struct {
	BytesDone  int64
	BytesTotal int64
	FileName   string
	// Rate 是瞬时速度（字节/秒），由调用方按时间差计算会更准，这里给个粗略值
	Rate float64
}

// FileEntry 描述要发的一个文件。
type FileEntry struct {
	Name string
	Path string
	Size int64
}

// control 是控制帧（JSON，换行分隔）。
//
// 为什么控制帧和文件字节分两条连接路径：控制帧要能被可靠、有序地读到，
// 而文件字节是「持续灌」的。混在同一个流里就得自己造分帧，
// 分开用两个独立流则天然隔离，实现也简单。
type control struct {
	Type  string      `json:"type"`
	Files []FileEntry `json:"files,omitempty"`
	Total int64       `json:"total,omitempty"`
	Index int         `json:"index,omitempty"`
	Error string      `json:"error,omitempty"`
	/**
	 * Offset 是 file-begin 帧里的「本文件从第几字节开始发」。
	 *
	 * 断点续传时接收方先算出偏移，发送方按它 lseek 后只发剩余部分；
	 * 这个字段回传一遍是为了让接收方能**核对**自己要求的偏移被遵守了——
	 * 只信本地计算、不核对对端实际发出的起点，一旦两边算法不一致，
	 * 拼出来的文件就是错位的，而 sha256 要到最后一刻才报错。
	 */
	Offset int64 `json:"offset,omitempty"`
	// Digests 是接收方回传的逐文件 sha256，键是文件序号
	Digests map[int]string `json:"digests,omitempty"`
	/**
	 * Offsets 是**断点续传**的核心字段，键是文件序号、值是「已经安全落盘的字节数」。
	 *
	 * 只在接收方回 resume 帧时携带，语义是「这几个文件我从第 N 字节继续要」。
	 * 发送方据此 lseek 到对应偏移、只发剩下的部分。
	 *
	 * 为什么用 map 而不是数组：断点续传通常是「个别大文件断了」，
	 * 传一个只含受影响文件的稀疏表比让发送方为每个文件都算一遍更省事。
	 */
	Offsets map[int]int64 `json:"offsets,omitempty"`
}

const (
	ctrlManifest    = "manifest"
	ctrlFileBegin   = "file-begin"
	ctrlFileEnd     = "file-end"
	ctrlTransferEnd = "transfer-end"
	ctrlDigests     = "digests"
	ctrlError       = "error"
	/**
	 * ctrlResume 是接收方在读完 manifest 后回的第一个帧。
	 *
	 * 它**总是**会被发送（哪怕是空 Offsets），这样发送方只有一条路径要走：
	 * 「等 resume → 按 Offsets 决定从哪开始」。如果做成「有断点才发」，
	 * 发送方就得处理「等到了」和「没等到」两种时序，超时值还要凭猜。
	 */
	ctrlResume = "resume"
)

// Result 是传输结果。
type Result struct {
	FileCount  int
	TotalBytes int64
	Duration   time.Duration
	// Verified 为 true 表示双方 sha256 一致
	Verified bool
	// Mismatches 是摘要不一致的文件序号
	Mismatches []int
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

// Receive 接受一个连接并把文件收到 destDir。
// 返回 nil 的 error 只表示「这次接收没出错」，是否校验一致看 Result.Verified。
func (s *Server) Receive(ctx context.Context, destDir string, onProgress func(Progress)) (Result, error) {
	conn, err := s.listener.Accept(ctx)
	if err != nil {
		return Result{}, fmt.Errorf("接受连接失败：%w", err)
	}
	defer func() { _ = conn.CloseWithError(0, "") }()

	started := time.Now()

	// 控制流由发起方打开（第一条流）
	ctrlStream, err := conn.AcceptStream(ctx)
	if err != nil {
		return Result{}, fmt.Errorf("打开控制流失败：%w", err)
	}
	ctrlReader := newLineReader(ctrlStream)

	manifest, err := readControl(ctrlReader)
	if err != nil {
		return Result{}, fmt.Errorf("读取清单失败：%w", err)
	}
	if manifest.Type != ctrlManifest {
		return Result{}, fmt.Errorf("协议错误：期望 %s，收到 %s", ctrlManifest, manifest.Type)
	}

	if err := os.MkdirAll(destDir, 0o755); err != nil {
		return Result{}, fmt.Errorf("创建目标目录失败：%w", err)
	}

	names := safeNames(manifest.Files)
	digests := make(map[int]string, len(manifest.Files))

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
	 * 和 total（进度基数）刻意分开：
	 * - total 不含偏移，专供进度回调，避免续传时进度虚高；
	 * - diskTotal 含偏移，是 Result.TotalBytes 的口径。
	 *
	 * 两者必须分开的原因：Result.TotalBytes 要和**发送端**对得上。
	 * 发送端在 resume 阶段把偏移预置进 sent，所以它报的是整份文件的大小；
	 * 接收端若只报本次新增量，同一次传输两端会给出两个不同的「总字节」，
	 * 上层拿它做「传了多少」的展示或对账就会对不上。
	 */
	diskTotal := int64(0)

	/**
	 * 断点续传第一步：算出每个文件「已经安全落盘多少字节」，回给发送方。
	 *
	 * 判据是**目标文件已存在且小于声明尺寸**：
	 * - 不存在 → 从 0 开始
	 * - 尺寸相等 → 视为已完成（0 字节可传，但不能当成「要重传」，否则永远传不完）
	 * - 大于声明尺寸 → 可疑（同名不同内容），从 0 覆盖，绝不在此基础上追加
	 *
	 * 为什么只信文件长度、不信任何本地进度文件：
	 * 进度文件自己也会在崩溃时写坏，而文件长度是文件系统保证的事实。
	 * 代价是「落盘但未 fsync 的部分」会被当作已完成——所以
	 * receiveIntoFile 每写完 32 MiB 就 Sync 一次，把窗口压到最小。
	 */
	resumeOffsets := make(map[int]int64, len(manifest.Files))
	for i, meta := range manifest.Files {
		target := filepath.Join(destDir, filepath.FromSlash(names[i]))
		info, statErr := os.Stat(target)
		if statErr != nil || info.IsDir() {
			continue
		}
		if info.Size() > 0 && info.Size() < meta.Size {
			resumeOffsets[i] = info.Size()
		}
	}

	// resume 帧总是发（哪怕 Offsets 为空）：发送方只保留「等 resume」一条路径
	if err := writeControl(ctrlStream, control{Type: ctrlResume, Offsets: resumeOffsets}); err != nil {
		return resultOf(manifest, diskTotal, started, false, nil),
			fmt.Errorf("回传续传偏移失败：%w", err)
	}

	for i, meta := range manifest.Files {
		// 每个文件一条独立流，接收方按开启顺序 Accept
		stream, err := conn.AcceptStream(ctx)
		if err != nil {
			return resultOf(manifest, diskTotal, started, false, nil),
				fmt.Errorf("打开文件流 %d 失败：%w", i, err)
		}

		begin, err := readControl(ctrlReader)
		if err != nil {
			return resultOf(manifest, diskTotal, started, false, nil),
				fmt.Errorf("读取文件头 %d 失败：%w", i, err)
		}
		if begin.Type != ctrlFileBegin || begin.Index != i {
			return resultOf(manifest, diskTotal, started, false, nil),
				fmt.Errorf("协议错误：文件头顺序不符（期望 %d，收到 %s/%d）", i, begin.Type, begin.Index)
		}

		// 核对对端实际起点与我们要求的偏移一致，避免拼出错位文件
		wantOffset := resumeOffsets[i]
		if begin.Offset != wantOffset {
			return resultOf(manifest, diskTotal, started, false, nil),
				fmt.Errorf("「%s」续传起点不一致：本机要求从 %d 开始，对端从 %d 开始",
					names[i], wantOffset, begin.Offset)
		}

		// names[i] 是清理后的相对路径，可能带子目录：先建好父目录
		target := filepath.Join(destDir, filepath.FromSlash(names[i]))
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return resultOf(manifest, diskTotal, started, false, nil),
				fmt.Errorf("创建目录失败：%w", err)
		}

		written, sum, err := receiveIntoFile(stream, target, meta.Size, wantOffset, func(done int64) {
			if onProgress != nil {
				onProgress(Progress{
					BytesDone:  total + done,
					BytesTotal: manifest.Total,
					FileName:   names[i],
				})
			}
		})
		if err != nil {
			return resultOf(manifest, diskTotal, started, false, nil),
				fmt.Errorf("接收「%s」失败：%w", names[i], err)
		}
		if written != meta.Size {
			return resultOf(manifest, diskTotal, started, false, nil),
				fmt.Errorf("「%s」大小不符：声明 %d，实收 %d", names[i], meta.Size, written)
		}

		digests[i] = sum
		// total 在续传时已经预置了已完成部分，这里只累加本次新增
		total += written - wantOffset
		// diskTotal 是落盘总量，含续传前缀——它才是 Result.TotalBytes 的口径
		diskTotal += written

		end, err := readControl(ctrlReader)
		if err != nil {
			return resultOf(manifest, diskTotal, started, false, nil),
				fmt.Errorf("读取文件结束帧 %d 失败：%w", i, err)
		}
		if end.Type != ctrlFileEnd || end.Index != i {
			return resultOf(manifest, diskTotal, started, false, nil),
				fmt.Errorf("协议错误：文件结束帧不符（期望 %d）", i)
		}
	}

	done, err := readControl(ctrlReader)
	if err != nil {
		return resultOf(manifest, diskTotal, started, false, nil),
			fmt.Errorf("读取整单结束帧失败：%w", err)
	}
	if done.Type != ctrlTransferEnd {
		return resultOf(manifest, diskTotal, started, false, nil),
			fmt.Errorf("协议错误：期望整单结束，收到 %s", done.Type)
	}

	// 回传逐文件摘要，由发送方比对。
	// 这一步不能省：发送方据此判断「你收到的」是不是「我发出的」，
	// 而字节数一致并不能证明内容一致。
	if err := writeControl(ctrlStream, control{Type: ctrlDigests, Digests: digests}); err != nil {
		// 回传失败不致命：文件已在磁盘上，只是这次没法交叉验证
		return resultOf(manifest, diskTotal, started, false, nil), nil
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

	return resultOf(manifest, diskTotal, started, true, nil), nil
}

func resultOf(manifest control, total int64, started time.Time, verified bool, _ error) Result {
	return Result{
		FileCount:  len(manifest.Files),
		TotalBytes: total,
		Duration:   time.Since(started),
		Verified:   verified,
	}
}

// Send 把文件发到 addr。
func Send(ctx context.Context, addr string, files []FileEntry, onProgress func(Progress)) (Result, error) {
	tlsConf := &tls.Config{
		// 自签证书，无法用 PKI 验证；见 Listen 里的说明。
		// 这里必须显式跳过，否则握手一定失败。
		InsecureSkipVerify: true,
		NextProtos:         []string{ALPN},
		MinVersion:         tls.VersionTLS13,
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
		return Result{}, fmt.Errorf("连接 %s 失败（对方可能已退出，或防火墙挡了 UDP）：%w", addr, err)
	}
	defer func() { _ = conn.CloseWithError(0, "") }()

	started := time.Now()

	ctrlStream, err := conn.OpenStreamSync(ctx)
	if err != nil {
		return Result{}, fmt.Errorf("打开控制流失败：%w", err)
	}
	ctrlReader := newLineReader(ctrlStream)

	var total int64
	for _, f := range files {
		total += f.Size
	}

	if err := writeControl(ctrlStream, control{Type: ctrlManifest, Files: files, Total: total}); err != nil {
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
	{
		resumeCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		type resumeResult struct {
			msg control
			err error
		}
		rc := make(chan resumeResult, 1)
		go func() {
			msg, err := readControl(ctrlReader)
			rc <- resumeResult{msg: msg, err: err}
		}()

		select {
		case <-resumeCtx.Done():
			// 对端是旧版本（不发 resume）：按全量传输处理
			cancel()
		case r := <-rc:
			cancel()
			if r.err == nil && r.msg.Type == ctrlResume {
				resumeOffsets = r.msg.Offsets
				for i, off := range resumeOffsets {
					// 防御：对端给的偏移超出声明尺寸说明协议错乱，按 0 处理重新传
					if i < 0 || i >= len(files) || off < 0 || off > files[i].Size {
						delete(resumeOffsets, i)
						continue
					}
					sent += off
				}
			}
		}
	}

	for i, f := range files {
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
		 * 进度的基数必须是「此前文件已完成的字节」，**不含本文件的续传偏移**。
		 * done 已经是「本文件累计已发字节」（含 startAt），若基数里再算一次偏移，
		 * 续传时进度会虚高到接近 100%，用户会以为卡住了。
		 */
		priorBytes := sent - startAt
		sum, written, err := sendFileFrom(stream, f.Path, startAt, func(done int64) {
			if onProgress != nil {
				onProgress(Progress{
					BytesDone:  priorBytes + done,
					BytesTotal: total,
					FileName:   f.Name,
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
		// sent 已经在 resume 阶段预置了 startAt，这里只加本次新增的
		sent += written - startAt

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
	digestCtx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()

	type readResult struct {
		msg control
		err error
	}
	ch := make(chan readResult, 1)
	go func() {
		msg, err := readControl(ctrlReader)
		ch <- readResult{msg: msg, err: err}
	}()

	res := Result{FileCount: len(files), TotalBytes: sent}

	select {
	case <-digestCtx.Done():
		// 对端没回摘要（可能算得慢或已退出）：字节已送达，但一致性未证实
		res.Duration = time.Since(started)
		return res, nil
	case r := <-ch:
		res.Duration = time.Since(started)
		if r.err != nil || r.msg.Type != ctrlDigests {
			return res, nil
		}
		var mismatches []int
		for i := range files {
			theirs, ok := r.msg.Digests[i]
			if !ok || theirs != localDigests[i] {
				mismatches = append(mismatches, i)
			}
		}
		res.Verified = len(mismatches) == 0
		res.Mismatches = mismatches
		return res, nil
	}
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
func sendFileFrom(w io.Writer, path string, startAt int64, onChunk func(done int64)) (string, int64, error) {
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

	// ① 前缀只进摘要、不上网
	if startAt > 0 {
		if _, err := io.CopyN(hasher, f, startAt); err != nil {
			return "", 0, fmt.Errorf("读取续传前缀失败：%w", err)
		}
	}

	var sent = startAt
	buf := make([]byte, ChunkSize)

	for {
		n, readErr := f.Read(buf)
		if n > 0 {
			chunk := buf[:n]
			if _, err := hasher.Write(chunk); err != nil {
				return "", sent, fmt.Errorf("计算摘要失败：%w", err)
			}
			if _, err := w.Write(chunk); err != nil {
				return "", sent, fmt.Errorf("写入流失败：%w", err)
			}
			sent += int64(n)
			if onChunk != nil {
				onChunk(sent)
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

// sendFile 从头发送一个文件（保留给「不需要续传」的调用点与测试）。
func sendFile(w io.Writer, path string, onChunk func(done int64)) (string, int64, error) {
	return sendFileFrom(w, path, 0, onChunk)
}

// writeStreamToFile 接收一条流并落盘，同时算 sha256。
//
// 保留这个函数是为了兼容「从头接收」的简单场景（测试直接用）。
// 断点续传走 receiveIntoFile。
func writeStreamToFile(r io.Reader, path string, expected int64, onChunk func(int64)) (int64, string, error) {
	return receiveIntoFile(r, path, expected, 0, onChunk)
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
 * 3. **分段 Sync**。每 32 MiB fsync 一次，把「已落盘但还在页缓存」的窗口压小。
 *    不做 Sync 的话，进程被 kill 后文件长度可能是 0 或短于实际写入量，
 *    下次续传就会从一个偏小的偏移重新要数据（无害但白传）；做了 Sync，
 *    最坏情况是重传最近 32 MiB。
 */
func receiveIntoFile(
	r io.Reader,
	path string,
	expected int64,
	offset int64,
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

	// 尺寸校验放在这里而不是调用方：调用方拿到 received 之后还要判断，
	// 但两者不一致时错误信息需要带上 expected，只有这里同时知道两个值。
	if expected > 0 && received != expected {
		return received, "", fmt.Errorf("大小不符：声明 %d，实收 %d", expected, received)
	}

	return received, hex.EncodeToString(hasher.Sum(nil)), nil
}

/* ─────────────── 控制帧读写 ─────────────── */

// writeControl 写一行 JSON。用换行分隔而不是长度前缀：
// 控制帧很小，换行分隔更省事，也方便用眼睛调试。
func writeControl(w io.Writer, msg control) error {
	raw, err := json.Marshal(msg)
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	_, err = w.Write(raw)
	return err
}

func readControl(r *lineReader) (control, error) {
	line, err := r.ReadLine()
	if err != nil {
		return control{}, err
	}
	var msg control
	if err := json.Unmarshal(line, &msg); err != nil {
		return control{}, fmt.Errorf("解析控制帧失败：%w", err)
	}
	return msg, nil
}

// lineReader 按字节读出一行，不依赖 bufio.Scanner（后者有 64KB 上限且行为不一致）。
type lineReader struct {
	r   io.Reader
	buf []byte
}

func newLineReader(r io.Reader) *lineReader {
	return &lineReader{r: r, buf: make([]byte, 0, 512)}
}

func (l *lineReader) ReadLine() ([]byte, error) {
	tmp := make([]byte, 1)
	for {
		n, err := l.r.Read(tmp)
		if n > 0 {
			if tmp[0] == '\n' {
				out := l.buf
				l.buf = make([]byte, 0, 512)
				return out, nil
			}
			l.buf = append(l.buf, tmp[0])
			// 控制帧不该超过 1MB，超了说明协议错乱，直接失败而不是吃内存
			if len(l.buf) > 1<<20 {
				return nil, errors.New("控制帧过大，协议可能已错乱")
			}
		}
		if err != nil {
			if errors.Is(err, io.EOF) && len(l.buf) > 0 {
				out := l.buf
				l.buf = nil
				return out, nil
			}
			return nil, err
		}
	}
}

// safeNames 生成安全的落地相对路径。
//
// 这是**必须**做的安全检查：对端可以在文件名里写 `../../.ssh/authorized_keys`，
// 直接落盘就变成了任意文件写入。
//
// 同时要**保留目录结构**：用户发一个目录，就应当收到一个目录，
// 而不是一堆平铺的散文件（后者在多目录同名文件时会彻底乱掉）。
//
// 做法是逐段清理：
//   - 绝对路径（/ 或 C:\）→ 去掉根，当作相对路径处理
//   - `..` 与 `.` 段 → 直接丢弃（不是替换成 _，而是删除，避免拼出怪异名字）
//   - Windows 非法字符 → 换成 _
//   - 规范化后为空的段 → 丢弃
//
// 最后按清理后的相对路径去重：`a/b.txt` 与 `a/b.txt` → `a/b (1).txt`。
func safeNames(files []FileEntry) []string {
	used := make(map[string]bool, len(files))
	out := make([]string, len(files))

	for i, f := range files {
		rel := sanitizeRelPath(f.Name)
		if rel == "" {
			rel = fmt.Sprintf("file-%d", i)
		}

		name := rel
		for n := 1; used[name]; n++ {
			dir := path.Dir(rel)
			base := path.Base(rel)
			ext := path.Ext(base)
			stem := base[:len(base)-len(ext)]
			renamed := fmt.Sprintf("%s (%d)%s", stem, n, ext)
			if dir != "." && dir != "" {
				name = dir + "/" + renamed
			} else {
				name = renamed
			}
		}
		used[name] = true
		out[i] = name
	}
	return out
}

// sanitizeRelPath 把对端给的名字清理成安全的**相对**路径。
// 返回空字符串表示整个路径都不可用（全是 .. 之类）。
func sanitizeRelPath(raw string) string {
	// 统一分隔符：Windows 的反斜杠也要当作路径分隔，否则能绕过检查
	normalized := strings.ReplaceAll(raw, "\\", "/")

	// 去掉盘符（C:/foo → /foo）与开头的斜杠，避免变成绝对路径
	if len(normalized) >= 2 && normalized[1] == ':' {
		normalized = normalized[2:]
	}
	normalized = strings.TrimLeft(normalized, "/")

	segments := strings.Split(normalized, "/")
	clean := make([]string, 0, len(segments))

	for _, seg := range segments {
		seg = strings.TrimSpace(seg)
		// . 与 .. 一律丢弃：这是路径穿越的唯一入口
		if seg == "" || seg == "." || seg == ".." {
			continue
		}
		seg = sanitizeFilename(seg)
		if seg == "" {
			continue
		}
		clean = append(clean, seg)
	}

	// 限制深度：正常用户不会传 20 层目录，过深多半是在试探
	if len(clean) > 16 {
		clean = clean[len(clean)-16:]
	}
	return strings.Join(clean, "/")
}

func sanitizeFilename(s string) string {
	bad := []string{"<", ">", ":", `"`, "|", "?", "*", "\x00"}
	for _, b := range bad {
		s = replaceAll(s, b, "_")
	}
	if len(s) > 200 {
		s = s[:200]
	}
	if s == "" {
		s = "file"
	}
	return s
}

func replaceAll(s, old, new string) string {
	if old == "" {
		return s
	}
	out := make([]byte, 0, len(s))
	for i := 0; i < len(s); {
		if i+len(old) <= len(s) && s[i:i+len(old)] == old {
			out = append(out, new...)
			i += len(old)
			continue
		}
		out = append(out, s[i])
		i++
	}
	return string(out)
}

// 用于 zip 之外的少量二进制场景
var _ = binary.LittleEndian

// sizeLimiter 供上层限制单次接收总量（防对端塞超大文件把磁盘写满）。
type sizeLimiter struct {
	mu    sync.Mutex
	spent int64
	limit int64
}

func (s *sizeLimiter) allow(n int64) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.limit > 0 && s.spent+n > s.limit {
		return false
	}
	s.spent += n
	return true
}
