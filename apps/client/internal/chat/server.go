package chat

// 聊天服务端：常驻 QUIC 监听，收消息、回调、回 ack。
//
// 「一发一连」的服务端形态：Accept 一条 QUIC 连接 = 处理一条消息。
// 顺序由到达顺序决定（谁先握手完成谁先落库），无需会话状态；
// 单条消息处理失败只影响这一条，连接上的任何异常都不会污染下一条。

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"github.com/yankdrop/client/internal/logging"
	"net"
	"os"
	"time"

	"github.com/quic-go/quic-go"
	"github.com/yankdrop/client/internal/transfer"
)

// Reply 是消息处理器向对端**追加**回帧的通道（gpull 重放 / fget 拉取用）：
// 在最终 ack 之前，可以写任意多帧（每帧可带附件字节），或流式发送一个文件。
type Reply interface {
	// SendFrame 追加一帧。payload 非空时紧跟在帧后写 Size 个字节。
	SendFrame(f Frame, payload []byte) error
	// SendFile 追加一帧并把 path 指向的文件流式写在帧后（f.Size = 文件大小）。
	// 大文件（bigfile 卡片的 fget 应答）专用：不把文件读进内存，
	// 64 KiB 一块边读边发，progress 可选（nil = 不回报）。
	SendFile(f Frame, path string, progress func(sent, total int64)) error
}

// Handler 是收到一条完整帧后的回调。
// 返回的 seq 只对「主机收到成员 gmsg」有意义：随 ack 帧回给发送方，
// 让发送方把自己那份消息标上主机分配的序号。
// 返回 error 会作为 ack 的 Err 原样回给发送方（该消息在对方那里标成失败）。
// fp 是发送方证书指纹（小写 hex），fromName 是 hello 帧里的自报显示名。
type Handler func(fp, fromName string, msg Frame, payload []byte, reply Reply) (seq int64, err error)

// Server 是聊天监听器。
type Server struct {
	listener *quic.Listener
	addr     string
}

// Listen 开始监听聊天端口。addr 形如 ":0"（系统分配）或 ":56789"。
func Listen(addr string, onMsg Handler) (*Server, error) {
	if onMsg == nil {
		return nil, errors.New("聊天服务缺少消息回调")
	}
	ln, err := quic.ListenAddr(addr, transfer.ServerTLSConfig([]string{ALPN}), &quic.Config{
		// 聊天连接的生命周期只有「一条消息」，空闲超时不必像文件传输那样给 10 分钟。
		MaxIdleTimeout:  60 * time.Second,
		KeepAlivePeriod: 15 * time.Second,
	})
	if err != nil {
		return nil, fmt.Errorf("聊天监听 %s 失败：%w", addr, err)
	}
	s := &Server{listener: ln, addr: ln.Addr().String()}
	go s.acceptLoop(onMsg)
	return s, nil
}

// Addr 返回实际监听地址（端口为 0 时是系统分配的）。
func (s *Server) Addr() string { return s.addr }

// Port 返回实际监听端口；异常时为 0。
func (s *Server) Port() int {
	_, port, err := net.SplitHostPort(s.addr)
	if err != nil {
		return 0
	}
	var p int
	if _, err := fmt.Sscanf(port, "%d", &p); err != nil {
		return 0
	}
	return p
}

// Close 关闭监听。在途连接由各自的处理 goroutine 自行收尾。
func (s *Server) Close() error {
	if s == nil || s.listener == nil {
		return nil
	}
	return s.listener.Close()
}

// acceptLoop 是服务端主循环。进程退出前一直 Accept；
// 临时性错误记日志继续，监听器关闭后退出。
func (s *Server) acceptLoop(onMsg Handler) {
	for {
		conn, err := s.listener.Accept(context.Background())
		if err != nil {
			if errors.Is(err, quic.ErrServerClosed) || errors.Is(err, context.Canceled) {
				return
			}
			// 其余错误记日志后继续：一个坏连接不该拖垮整个聊天服务。
			logging.Warn("聊天接受连接失败", "err", err)
			continue
		}
		go handleConn(conn, onMsg)
	}
}

// handleConn 处理一条连接 = 处理一条消息。
// 全程有超时：卡死的连接最多占用它自己的超时窗口，不会积累。
func handleConn(conn *quic.Conn, onMsg Handler) {
	// 注意：这里**不能**立刻关连接。ack 写入流后若马上 CloseWithError，
	// 未确认的 ack 包会被连接关闭丢弃，发送方看到的是
	// 「Application error 0x0」而不是回执。收尾统一走 gracefulClose：
	// 先给 ack 一小段送达宽限，再真正关闭。
	defer gracefulClose(conn)
	// 消息回调里的 panic 只能炸掉这个 goroutine；
	// 兜住它，聊天服务不能因为一条坏消息而漏回 ack。
	defer func() {
		if r := recover(); r != nil {
			logging.Error("聊天消息处理 panic", "recover", r)
		}
	}()

	ctx, cancel := context.WithTimeout(context.Background(), ackTimeout+5*time.Second)
	defer cancel()

	stream, err := conn.AcceptStream(ctx)
	if err != nil {
		logging.Debug("聊天打开流失败", "err", err)
		return
	}
	defer func() { _ = stream.Close() }()

	// 帧与附件字节必须走**同一个** bufio 读取器：
	// bufio 会把流里超过帧行结束的字节（即附件开头）预读进缓冲，
	// 若附件直接从 stream 读，开头那一段就永远丢在缓冲里，双方互相干等。
	br := bufio.NewReaderSize(stream, 32*1024)
	reader := &lineReader{r: br}

	hello, err := readFrame(reader)
	if err != nil {
		return
	}
	if hello.Type != "hello" {
		_ = writeFrame(stream, Frame{Type: "ack", OK: false, Err: "协议错误：期望 hello"})
		return
	}

	msg, err := readFrame(reader)
	if err != nil {
		return
	}
	switch msg.Type {
	case "msg", "gmsg", "invite", "gpull", "gleave", "gbye", "react", "fget",
		"recall", "edit", "typing", "read", "gkick", "gowner":
	default:
		_ = writeFrame(stream, Frame{Type: "ack", OK: false, Err: "协议错误：期望消息帧"})
		return
	}

	// 附件字节。大小上限在此硬性拦截：超限整条拒绝、不读入内存
	//（否则「声明 20 MB、实际灌 2 GB」就能打爆内存）。
	var payload []byte
	if msg.Size > 0 {
		if msg.Size > MaxAttachmentBytes {
			_ = writeFrame(stream, Frame{Type: "ack", OK: false, Err: "附件超过大小上限"})
			return
		}
		payload = make([]byte, msg.Size)
		if _, err := io.ReadFull(br, payload); err != nil {
			return
		}
	}

	// 身份认证书指纹：TLS 层已校验过自签证书，
	// PeerFingerprint 取到的就是发送方的长期身份。
	fp := transfer.PeerFingerprint(conn.ConnectionState().TLS)
	if fp == "" {
		_ = writeFrame(stream, Frame{Type: "ack", OK: false, Err: "无法确认发送方身份"})
		return
	}

	// 超长文本在这里拦截而不是只靠发送端自律。
	if (msg.Kind == KindText) && len(msg.Text) > MaxTextBytes {
		_ = writeFrame(stream, Frame{Type: "ack", OK: false, Err: "文本超过长度上限"})
		return
	}

	// 群帧必须有房间号；群消息大小限制与 1 对 1 相同（读入前已拦）。
	switch msg.Type {
	case "msg", "gmsg", "react", "typing":
	case "invite", "gpull", "gleave", "gbye", "gkick", "gowner":
		if msg.Room == "" {
			_ = writeFrame(stream, Frame{Type: "ack", OK: false, Err: "群帧缺少房间号"})
			return
		}
		if (msg.Type == "gkick" || msg.Type == "gowner") && msg.Target == "" {
			_ = writeFrame(stream, Frame{Type: "ack", OK: false, Err: "群管理帧缺少目标成员"})
			return
		}
	case "recall", "edit":
		// 撤回 / 编辑按消息 ID 定位；群内可有房间号（走主机转发），1 对 1 无。
		if msg.ID == "" {
			_ = writeFrame(stream, Frame{Type: "ack", OK: false, Err: "撤回帧缺少消息 ID"})
			return
		}
	case "read":
		// 已读回执批量携带；空的批次没有意义。
		if len(msg.IDs) == 0 {
			_ = writeFrame(stream, Frame{Type: "ack", OK: false, Err: "回执帧缺少消息 ID"})
			return
		}
		if len(msg.IDs) > 256 {
			_ = writeFrame(stream, Frame{Type: "ack", OK: false, Err: "回执批次超上限"})
			return
		}
	case "fget":
		// 拉取请求只带消息 ID，不携带任何字节；身份在校验后由 handler 处理。
		if msg.ID == "" {
			_ = writeFrame(stream, Frame{Type: "ack", OK: false, Err: "拉取请求缺少消息 ID"})
			return
		}
	default:
		_ = writeFrame(stream, Frame{Type: "ack", OK: false, Err: "协议错误：未知帧型 " + msg.Type})
		return
	}

	rw := &streamReply{w: stream}
	seq, err := onMsg(fp, hello.From, msg, payload, rw)
	if err == nil {
		_ = writeFrame(stream, Frame{Type: "ack", OK: true, ID: msg.ID, Seq: seq})
	} else {
		_ = writeFrame(stream, Frame{Type: "ack", OK: false, ID: msg.ID, Err: err.Error()})
	}

	// 只关流（FIN），不关连接：ack 包必须先被确认送达。
	// 客户端收到 ack 后会关连接；最终由 defer gracefulClose 兜底。
	_ = stream.Close()
}

// gracefulClose 等客户端先关连接（对端确认收到回执的正常路径）；
// 客户端迟迟不关就主动收掉，避免坏连接占用 goroutine。
func gracefulClose(conn *quic.Conn) {
	select {
	case <-conn.Context().Done():
		return
	case <-time.After(2 * time.Second):
	}
	_ = conn.CloseWithError(0, "")
}

// streamReply 是 Reply 的 QUIC 流实现：帧与附件字节写在同一条流上，
// 顺序与 gpull 的读端约定一致（帧、payload、……、最终 ack 由外层写）。
type streamReply struct {
	w io.Writer
}

func (r *streamReply) SendFrame(f Frame, payload []byte) error {
	if len(payload) > MaxAttachmentBytes {
		return errors.New("重放附件超过大小上限")
	}
	f.Size = int64(len(payload))
	if err := writeFrame(r.w, f); err != nil {
		return err
	}
	if len(payload) > 0 {
		if _, err := r.w.Write(payload); err != nil {
			return err
		}
	}
	return nil
}

// SendFile 把一个文件流式写在帧后（fget 拉取的应答路径）。
// 文件不读进内存：64 KiB 一块边读边发，进度回调（可选）随块触发。
func (r *streamReply) SendFile(f Frame, path string, progress func(sent, total int64)) error {
	info, err := os.Stat(path)
	if err != nil {
		return fmt.Errorf("文件已不在本机：%w", err)
	}
	if info.Size() > MaxBigFileBytes {
		return fmt.Errorf("文件超过大小上限")
	}
	f.Size = info.Size()
	if err := writeFrame(r.w, f); err != nil {
		return err
	}
	file, err := os.Open(path)
	if err != nil {
		return fmt.Errorf("打开文件失败：%w", err)
	}
	defer func() { _ = file.Close() }()
	buf := make([]byte, 64<<10)
	var sent int64
	for {
		n, rErr := file.Read(buf)
		if n > 0 {
			if _, wErr := r.w.Write(buf[:n]); wErr != nil {
				return wErr
			}
			sent += int64(n)
			if progress != nil {
				progress(sent, f.Size)
			}
		}
		if rErr == io.EOF {
			return nil
		}
		if rErr != nil {
			return rErr
		}
	}
}

/* ── 帧编解码 ── */

// writeFrame 写一行 JSON 帧。
func writeFrame(w io.Writer, f Frame) error {
	data, err := json.Marshal(f)
	if err != nil {
		return err
	}
	_, err = w.Write(append(data, '\n'))
	return err
}

// readFrame 读一行 JSON 帧。
func readFrame(r *lineReader) (Frame, error) {
	line, err := r.readLine()
	if err != nil {
		return Frame{}, err
	}
	var f Frame
	if err := json.Unmarshal(line, &f); err != nil {
		return Frame{}, fmt.Errorf("帧解析失败：%w", err)
	}
	return f, nil
}

// maxFrameBytes 是单帧（JSON 行）的读取上限。
// 帧里最长的字段是文本消息（16 KiB），给 4 倍余量足够。
const maxFrameBytes = 64 << 10

// lineReader 是带行长上限的按行读取器。
// 不用 bufio.Scanner：它撞上限后 Scan 永久失败，且默认 64 KiB 上限
// 是「静默丢行」语义；这里显式返回错误，调用方按协议错误处理。
type lineReader struct {
	r *bufio.Reader
}

func (lr *lineReader) readLine() ([]byte, error) {
	var out []byte
	for {
		chunk, err := lr.r.ReadSlice('\n')
		out = append(out, chunk...)
		if len(out) > maxFrameBytes {
			return nil, errors.New("帧超过长度上限")
		}
		if err == nil {
			break
		}
		if errors.Is(err, bufio.ErrBufferFull) {
			continue
		}
		return nil, err
	}
	// 去掉行尾换行。
	n := len(out)
	for n > 0 && (out[n-1] == '\n' || out[n-1] == '\r') {
		n--
	}
	return out[:n], nil
}
