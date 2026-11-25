package chat

// 聊天发送端：一条消息 = 一次拨号 + 一次握手 + 一条流 + 一个 ack。
//
// 为什么不保持长连接：见 chat.go 的包注释。局域网 RTT 亚毫秒，
// 握手成本可忽略；换来的是零会话状态——没有任何「断线重连」要处理，
// 失败天然收敛到单条消息的 failed 状态，界面给一个重发按钮即可。

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"time"

	"github.com/quic-go/quic-go"
	"github.com/yankdrop/client/internal/transfer"
)

// Send 把一条消息发到 addr，等待对端 ack，返回**已定稿**的 out 消息
// （State = ok / failed，失败时 Err 说明原因）。
//
// 调用方（desktop 层）负责把返回值落库与推事件——chat 包只管上线。
// peerName 是给这条消息标注的对端名（展示用）。
func Send(ctx context.Context, addr, expectedFingerprint, fromName, peerName string, out Outgoing) (Message, error) {
	if err := out.Validate(); err != nil {
		return failMessage(out, peerName, err.Error()), nil
	}

	conn, err := dialChat(ctx, addr, expectedFingerprint)
	if err != nil {
		return failMessage(out, peerName, fmt.Sprintf("连接 %s 失败（对方可能不在线）：%v", addr, err)), nil
	}
	defer func() { _ = conn.CloseWithError(0, "") }()

	stream, err := conn.OpenStreamSync(ctx)
	if err != nil {
		return failMessage(out, peerName, "打开发送流失败："+err.Error()), nil
	}
	defer func() { _ = stream.Close() }()

	kind := "msg"
	if out.Room != "" {
		kind = "gmsg" // 群消息走群帧型：主机按房间编序后扇出。
	}
	msg := Frame{Type: kind, ID: out.ID, Kind: out.Kind, Name: out.Name, Mime: out.Mime, Size: 0, Text: out.Text, Room: out.Room}

	// 附件：先探大小。普通附件超限直接本地失败（不必让对方来做这道闸）；
	// 大文件卡片（bigfile）不随帧传字节，只登记真实大小，超 2 GB 的防呆闸。
	var payloadFile *os.File
	if out.Kind == KindBigFile {
		info, statErr := os.Stat(out.PayloadPath)
		if statErr != nil {
			return failMessage(out, peerName, "读取附件失败："+statErr.Error()), nil
		}
		if info.Size() > MaxBigFileBytes {
			return failMessage(out, peerName, fmt.Sprintf("「%s」超过大文件上限（2 GB）", out.Name)), nil
		}
		msg.RefSize = info.Size()
	} else if out.Kind != KindText {
		info, statErr := os.Stat(out.PayloadPath)
		if statErr != nil {
			return failMessage(out, peerName, "读取附件失败："+statErr.Error()), nil
		}
		if info.Size() > MaxAttachmentBytes {
			return failMessage(out, peerName, fmt.Sprintf("「%s」超过聊天附件上限（20 MB），已自动改用大文件卡片", out.Name)), nil
		}
		msg.Size = info.Size()
		payloadFile, err = os.Open(out.PayloadPath)
		if err != nil {
			return failMessage(out, peerName, "打开附件失败："+err.Error()), nil
		}
		defer func() { _ = payloadFile.Close() }()
	}

	if err := writeFrame(stream, Frame{Type: "hello", From: fromName}); err != nil {
		return failMessage(out, peerName, "发送握手失败："+err.Error()), nil
	}
	if err := writeFrame(stream, msg); err != nil {
		return failMessage(out, peerName, "发送消息失败："+err.Error()), nil
	}
	if payloadFile != nil {
		if err := copyWithProgress(stream, payloadFile, msg.Size, out.Progress); err != nil {
			return failMessage(out, peerName, "发送附件失败："+err.Error()), nil
		}
	}

	// 读端只用来收 ack：给个上限，对面卡死也不至于挂着。
	ackCtx, ackCancel := context.WithTimeout(ctx, ackTimeout)
	defer ackCancel()
	done := make(chan Frame, 1)
	errCh := make(chan error, 1)
	go func() {
		f, err := readFrame(newAckLineReader(stream))
		if err != nil {
			errCh <- err
			return
		}
		done <- f
	}()

	select {
	case <-ackCtx.Done():
		return failMessage(out, peerName, "对方没有确认（可能已退出）"), nil
	case err := <-errCh:
		return failMessage(out, peerName, "读取回执失败："+err.Error()), nil
	case f := <-done:
		if f.Type != "ack" || !f.OK {
			reason := f.Err
			if reason == "" {
				reason = "对方拒收"
			}
			return failMessage(out, peerName, reason), nil
		}
		m := deliveredMessage(out, peerName)
		// 群消息的 ack 带回主机分配的序号，发送方把自己那份对齐到同一时间线。
		if out.Room != "" {
			m.Room = out.Room
			m.Seq = f.Seq
		}
		return m, nil
	}
}

// dialChat 建一条聊天 QUIC 连接（TLS 配置与超时统一在这里）。
func dialChat(ctx context.Context, addr, expectedFingerprint string) (*quic.Conn, error) {
	dialCtx, cancel := context.WithTimeout(ctx, dialTimeout)
	defer cancel()
	return quic.DialAddr(dialCtx, addr, transfer.ClientTLSConfig(expectedFingerprint, []string{ALPN}), &quic.Config{
		MaxIdleTimeout: 60 * time.Second,
		// 握手超时显式给 5 秒：QUIC 对不可达地址不会立刻失败，
		// 而是一直重传 Initial 直到超时——不给上限用户会盯着「正在发送」干等。
		HandshakeIdleTimeout: dialTimeout,
	})
}

// ProbeAddress 从聊天 QUIC/TLS 握手取得对端实际指纹。首次连接可不传
// expectedFingerprint；已有身份时沿用消息发送的指纹校验，不另开探测连接。
func ProbeAddress(ctx context.Context, addr, expectedFingerprint string) (string, error) {
	conn, err := dialChat(ctx, addr, expectedFingerprint)
	if err != nil {
		return "", err
	}
	defer func() { _ = conn.CloseWithError(0, "") }()
	fp := transfer.PeerFingerprint(conn.ConnectionState().TLS)
	if fp == "" {
		return "", errors.New("对端没有出示设备证书")
	}
	return fp, nil
}

// VerifyAddress 保留原有只校验地址的接口。
func VerifyAddress(ctx context.Context, addr, expectedFingerprint string) error {
	_, err := ProbeAddress(ctx, addr, expectedFingerprint)
	return err
}

// runExchange 完成一次「hello → frame → (payload) → 读响应」的小会话，
// 返回读到的第一帧。控制帧（invite/gleave/gbye）与 gpull 的发起都用它。
func runExchange(ctx context.Context, conn *quic.Conn, fromName string, f Frame, payload []byte, readDeadline time.Duration) (Frame, error) {
	stream, err := conn.OpenStreamSync(ctx)
	if err != nil {
		return Frame{}, fmt.Errorf("打开发送流失败：%w", err)
	}
	defer func() { _ = stream.Close() }()

	if err := writeFrame(stream, Frame{Type: "hello", From: fromName}); err != nil {
		return Frame{}, fmt.Errorf("发送握手失败：%w", err)
	}
	if err := writeFrame(stream, f); err != nil {
		return Frame{}, fmt.Errorf("发送 %s 帧失败：%w", f.Type, err)
	}
	if len(payload) > 0 {
		if _, err := stream.Write(payload); err != nil {
			return Frame{}, fmt.Errorf("发送附件失败：%w", err)
		}
	}

	// 读端收响应：给个上限，对面卡死也不至于挂着。
	ackCtx, ackCancel := context.WithTimeout(ctx, readDeadline)
	defer ackCancel()
	type result struct {
		f   Frame
		err error
	}
	ch := make(chan result, 1)
	go func() {
		lr := newAckLineReader(stream)
		frame, rErr := readFrame(lr)
		ch <- result{frame, rErr}
	}()
	select {
	case <-ackCtx.Done():
		return Frame{}, errors.New("对方没有确认（可能已退出）")
	case r := <-ch:
		if r.err != nil {
			return Frame{}, fmt.Errorf("读取回执失败：%w", r.err)
		}
		return r.f, nil
	}
}

// SendControl 发一帧控制帧（invite / gleave / gbye / react / recall / edit /
// typing / read / gkick / gowner），等待 ack。
// 失败返回带原因的 error：控制帧没有「落库标红」的 UX，直接把结果报给调用方。
// react / recall / edit / typing / read 允许不带房间号（1 对 1 会话直发）；
// 群控制帧必须带。
func SendControl(ctx context.Context, addr, expectedFingerprint, fromName string, f Frame) error {
	if f.Room == "" && !roomlessControl(f.Type) {
		return errors.New("群控制帧缺少房间号")
	}
	conn, err := dialChat(ctx, addr, expectedFingerprint)
	if err != nil {
		return fmt.Errorf("连接 %s 失败：%w", addr, err)
	}
	defer func() { _ = conn.CloseWithError(0, "") }()
	resp, err := runExchange(ctx, conn, fromName, f, nil, ackTimeout)
	if err != nil {
		return err
	}
	if resp.Type != "ack" || !resp.OK {
		if resp.Err != "" {
			return errors.New(resp.Err)
		}
		return errors.New("对方拒收")
	}
	return nil
}

// roomlessControl 报告一类控制帧是否允许不带房间号（1 对 1 直发）。
// react / recall / edit / typing / read 都有 1 对 1 场景；群内走主机转发。
func roomlessControl(typ string) bool {
	switch typ {
	case "react", "recall", "edit", "typing", "read":
		return true
	}
	return false
}

// Forward 是主机把一条帧推给一位成员（一发一连，等 ack）。
// 支持 gmsg（已编序的群消息）与 react（表情回应转发，不需要序号），
// 以及 recall / edit / gowner / gkick（管理帧的转发，同样不需要序号）。
// payloadPath 是附件在本机的路径（文本 / 控制帧传空串）。
// 单个成员失败只影响它自己——它回来后用 gpull 补，不阻塞其他成员的扇出。
func Forward(ctx context.Context, addr, expectedFingerprint, fromName string, f Frame, payloadPath string) error {
	if f.Room == "" {
		return errors.New("扇出帧必须带房间号")
	}
	switch f.Type {
	case "gmsg":
		if f.Seq <= 0 {
			return errors.New("扇出消息必须带序号")
		}
	case "react", "recall", "edit", "gkick", "gowner":
	default:
		return errors.New("扇出只支持 gmsg / react / recall / edit / gkick / gowner 帧")
	}
	conn, err := dialChat(ctx, addr, expectedFingerprint)
	if err != nil {
		return fmt.Errorf("连接 %s 失败：%w", addr, err)
	}
	defer func() { _ = conn.CloseWithError(0, "") }()

	var payload []byte
	if payloadPath != "" {
		if f.Size > MaxAttachmentBytes {
			return fmt.Errorf("附件超过大小上限")
		}
		data, rErr := os.ReadFile(payloadPath)
		if rErr != nil {
			return fmt.Errorf("读取附件失败：%w", rErr)
		}
		if int64(len(data)) != f.Size {
			// 以实际读到的为准：文件在转发间隙被改动比发错字节更糟。
			f.Size = int64(len(data))
		}
		payload = data
	}
	resp, err := runExchange(ctx, conn, fromName, f, payload, ackTimeout)
	if err != nil {
		return err
	}
	if resp.Type != "ack" || !resp.OK {
		if resp.Err != "" {
			return errors.New(resp.Err)
		}
		return errors.New("成员拒收")
	}
	return nil
}

// Pull 是成员向主机补拉房间消息（Seq > after 的部分）。
// 主机逐帧回放（gmsg，可带附件字节），最后回 ack 收尾；
// sink 依次收到每一条重放消息。调用方负责把消息落库 / 去重。
// 整体时长由 ctx 控制（建议给 60 秒以上：重放可能含多个附件）。
func Pull(ctx context.Context, addr, expectedFingerprint, fromName, roomID string, after int64, sink func(Frame, []byte) error) error {
	if roomID == "" {
		return errors.New("补拉缺少房间号")
	}
	conn, err := dialChat(ctx, addr, expectedFingerprint)
	if err != nil {
		return fmt.Errorf("连接主机 %s 失败：%w", addr, err)
	}
	defer func() { _ = conn.CloseWithError(0, "") }()

	stream, err := conn.OpenStreamSync(ctx)
	if err != nil {
		return fmt.Errorf("打开发送流失败：%w", err)
	}
	defer func() { _ = stream.Close() }()

	if err := writeFrame(stream, Frame{Type: "hello", From: fromName}); err != nil {
		return fmt.Errorf("发送握手失败：%w", err)
	}
	if err := writeFrame(stream, Frame{Type: "gpull", Room: roomID, After: after}); err != nil {
		return fmt.Errorf("发送补拉请求失败：%w", err)
	}

	// 读端：帧与重放附件必须走同一个 bufio（与接收端同一条铁律）。
	br := bufio.NewReaderSize(stream, 32*1024)
	lr := &lineReader{r: br}
	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		f, rErr := readFrame(lr)
		if rErr != nil {
			return fmt.Errorf("读取重放失败：%w", rErr)
		}
		if f.Type == "ack" {
			if !f.OK {
				if f.Err != "" {
					return errors.New(f.Err)
				}
				return errors.New("主机拒绝补拉")
			}
			return nil
		}
		var payload []byte
		if f.Size > 0 {
			if f.Size > MaxAttachmentBytes {
				return fmt.Errorf("重放附件超过大小上限")
			}
			payload = make([]byte, f.Size)
			if _, err := io.ReadFull(br, payload); err != nil {
				return fmt.Errorf("读取重放附件失败：%w", err)
			}
		}
		if err := sink(f, payload); err != nil {
			return err
		}
	}
}

// PullFile 按 fget 协议从对端拉取一张大文件卡片指向的文件本体。
//
// 协议：hello → fget(消息 ID) → 对端回 fdata(元数据) + Size 个字节 → ack。
// 对端文件不存在 / 已丢失时直接回 ack err，不会有 fdata 帧。
// sink 在收到 fdata 后被调用：从 r 读**恰好 total** 字节并落盘——
// 落盘路径与重名避让是调用方（desktop 层）的事，本函数只管搬运。
// 大小上限 MaxBigFileBytes 在两侧都拦（客户端读、服务端发）。
func PullFile(ctx context.Context, addr, expectedFingerprint, fromName, msgID string, sink func(r io.Reader, total int64) error) error {
	if strings.TrimSpace(msgID) == "" {
		return errors.New("拉取请求缺少消息 ID")
	}
	conn, err := dialChat(ctx, addr, expectedFingerprint)
	if err != nil {
		return fmt.Errorf("连接 %s 失败（对方可能不在线）：%w", addr, err)
	}
	defer func() { _ = conn.CloseWithError(0, "") }()

	stream, err := conn.OpenStreamSync(ctx)
	if err != nil {
		return fmt.Errorf("打开发送流失败：%w", err)
	}
	defer func() { _ = stream.Close() }()

	if err := writeFrame(stream, Frame{Type: "hello", From: fromName}); err != nil {
		return fmt.Errorf("发送握手失败：%w", err)
	}
	if err := writeFrame(stream, Frame{Type: "fget", ID: msgID}); err != nil {
		return fmt.Errorf("发送拉取请求失败：%w", err)
	}

	// 帧与文件字节走同一个 bufio（与接收端同一条铁律）。
	br := bufio.NewReaderSize(stream, 32*1024)
	lr := &lineReader{r: br}

	// 第一帧：fdata（开始传文件）或 ack（拒绝）。
	type result struct {
		f   Frame
		err error
	}
	ch := make(chan result, 1)
	go func() {
		f, rErr := readFrame(lr)
		ch <- result{f, rErr}
	}()
	var first Frame
	select {
	case <-ctx.Done():
		return ctx.Err()
	case r := <-ch:
		if r.err != nil {
			return fmt.Errorf("读取应答失败：%w", r.err)
		}
		first = r.f
	}
	if first.Type == "ack" {
		if first.Err != "" {
			return errors.New(first.Err)
		}
		return errors.New("对方拒绝提供文件")
	}
	if first.Type != "fdata" {
		return fmt.Errorf("协议错误：期望 fdata，得到 %q", first.Type)
	}
	if first.Size < 0 || first.Size > MaxBigFileBytes {
		return fmt.Errorf("文件大小异常（%d 字节）", first.Size)
	}

	if err := sink(br, first.Size); err != nil {
		return fmt.Errorf("接收文件失败：%w", err)
	}

	// 收完等最终 ack（对端已把整份文件写完，ack 只差一个到达）。
	ackCtx, ackCancel := context.WithTimeout(ctx, ackTimeout)
	defer ackCancel()
	ch2 := make(chan result, 1)
	go func() {
		f, rErr := readFrame(lr)
		ch2 <- result{f, rErr}
	}()
	select {
	case <-ackCtx.Done():
		return errors.New("文件已接收，但对方没有确认完成")
	case r := <-ch2:
		if r.err != nil {
			return fmt.Errorf("读取完成回执失败：%w", r.err)
		}
		if r.f.Type != "ack" || !r.f.OK {
			if r.f.Err != "" {
				return errors.New(r.f.Err)
			}
			return errors.New("对方未确认传输完成")
		}
		return nil
	}
}

// CopyWithProgress 从 r 精确拷 n 字节到 w，每 64 KiB 回报一次进度。
// 大文件拉取落盘用（发送侧的分块拷贝见 copyWithProgress）。
func CopyWithProgress(w io.Writer, r io.Reader, n int64, progress func(sent, total int64)) error {
	buf := make([]byte, 64<<10)
	var sent int64
	for sent < n {
		want := int64(len(buf))
		if remain := n - sent; remain < want {
			want = remain
		}
		nr, rErr := io.ReadFull(r, buf[:want])
		if nr > 0 {
			if _, wErr := w.Write(buf[:nr]); wErr != nil {
				return wErr
			}
			sent += int64(nr)
			if progress != nil {
				progress(sent, n)
			}
		}
		if rErr != nil {
			return rErr
		}
	}
	return nil
}

// copyWithProgress 分块拷贝并回报进度：io.Copy 内部缓冲不透明，
// 聊天附件最大 20 MB，一次拷完会让进度条从 0 直接跳 100%——
// 用户想要的是「在传了」的实感。64 KiB 一块在局域网里也就毫秒级。
func copyWithProgress(w io.Writer, r *os.File, total int64, progress func(sent, total int64)) error {
	buf := make([]byte, 64<<10)
	var sent int64
	for {
		n, rErr := r.Read(buf)
		if n > 0 {
			if _, wErr := w.Write(buf[:n]); wErr != nil {
				return wErr
			}
			sent += int64(n)
			if progress != nil {
				progress(sent, total)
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

func failMessage(out Outgoing, peerName, reason string) Message {
	return Message{
		ID: out.ID, Dir: "out", Kind: out.Kind, Name: out.Name, Mime: out.Mime,
		Text: out.Text, PeerName: peerName,
		TS: time.Now().UnixMilli(), State: "failed", Err: reason,
	}
}

func deliveredMessage(out Outgoing, peerName string) Message {
	return Message{
		ID: out.ID, Dir: "out", Kind: out.Kind, Name: out.Name, Mime: out.Mime,
		Size: attachmentSize(out), Text: out.Text, Path: out.PayloadPath,
		PeerName: peerName, TS: time.Now().UnixMilli(), State: "ok",
	}
}

func attachmentSize(out Outgoing) int64 {
	if out.Kind == KindText {
		return 0
	}
	if info, err := os.Stat(out.PayloadPath); err == nil {
		return info.Size()
	}
	return 0
}

// ackReader 让 readFrame 的行读取器直接吃 QUIC 流（复用同一套行解析）。
type ackReader struct {
	r io.Reader
}

func (ar *ackReader) Read(p []byte) (int, error) { return ar.r.Read(p) }

func newAckLineReader(r io.Reader) *lineReader {
	return &lineReader{r: bufio.NewReaderSize(r, 4*1024)}
}
