// Package transfer —— 控制帧读写（wire format）。
// 从 quic.go 拆出（同包，纯代码搬移）：manifest 分页、口令 HMAC、
// writeControl/readControl/writeManifest/readManifest、lineReader。
package transfer

import (
	"bufio"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
	"time"
)

/* ─────────────── 控制帧读写 ─────────────── */

// manifestPageFiles 是 manifest 分页的每页文件数。
//
// 512 个文件的 JSON（含路径）约 50~100 KB，远小于任何一层的缓冲与协议上限；
// 而常规批次（≤512 个文件）永远走单帧路径，与旧版完全兼容。
// 「几万个小文件的单批 manifest 直接超限报错」从此只存在于历史记录里。
const manifestPageFiles = 512

// authKey 由口令与盐派生 HMAC 密钥。域分隔符防止不同用途的派生互相串线。
func authKey(saltHex, passphrase string) []byte {
	h := sha256.Sum256([]byte("yankdrop-pw-v1|" + saltHex + "|" + passphrase))
	return h[:]
}

// computeAuthProof 计算传输口令的握手证明。
//
// 证明覆盖 salt 与整个文件清单（名字 + 声明大小）：改一个文件名、换一批
// 文件，证明就对不上。中间的 0x1f 分隔符避免「a.txt + 12b」与「a.tx + t12b」
// 这类拼接歧义。
func computeAuthProof(saltHex, passphrase string, files []FileEntry) string {
	mac := hmac.New(sha256.New, authKey(saltHex, passphrase))
	_, _ = mac.Write([]byte(saltHex))
	for _, f := range files {
		_, _ = mac.Write([]byte(f.Name))
		_, _ = mac.Write([]byte{0})
		_, _ = mac.Write([]byte(strconv.FormatInt(f.Size, 10)))
		_, _ = mac.Write([]byte{0x1f})
	}
	return hex.EncodeToString(mac.Sum(nil))
}

// authProofValid 用接收方的口令核对发送方的证明。常量时间比较。
func authProofValid(proof *authProof, passphrase string, files []FileEntry) bool {
	if proof == nil || proof.Salt == "" || proof.Proof == "" || passphrase == "" {
		return false
	}
	want := computeAuthProof(proof.Salt, passphrase, files)
	return subtle.ConstantTimeCompare([]byte(want), []byte(strings.ToLower(proof.Proof))) == 1
}

// newAuthSalt 生成 16 字节随机盐的 hex。rand 失败时退化为时间戳：
// 口令握手在没有系统熵的环境里退化为「防错不防敌」，比直接失败可用。
func newAuthSalt() string {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		return fmt.Sprintf("%x", time.Now().UnixNano())
	}
	return hex.EncodeToString(b)
}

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

/**
 * writeManifest 把（可能很大的）文件清单发给对端。
 *
 * ≤ manifestPageFiles 时与旧版完全一致：单帧 manifest。
 * 超过时分页：首帧 More=true + 第一页，续页帧 ctrlManifestMore，
 * 最后一页 More=false。接收端在回 resume 之前会把所有页读完，
 * 因此发送端发完所有页才进入「等 resume」——时序没有第二种。
 */
func writeManifest(w io.Writer, files []FileEntry, total int64, from string, auth *authProof, note string, pickCapable bool) error {
	if len(files) <= manifestPageFiles {
		return writeControl(w, control{
			Type: ctrlManifest, Files: files, Total: total, From: from,
			Auth: auth, Note: note, PickCapable: pickCapable,
		})
	}
	for start := 0; start < len(files); start += manifestPageFiles {
		end := start + manifestPageFiles
		if end > len(files) {
			end = len(files)
		}
		page := files[start:end]
		more := end < len(files)
		var err error
		if start == 0 {
			err = writeControl(w, control{
				Type: ctrlManifest, Files: page, Total: total, From: from,
				Auth: auth, Note: note, PickCapable: pickCapable, More: more,
			})
		} else {
			err = writeControl(w, control{Type: ctrlManifestMore, Files: page, More: more})
		}
		if err != nil {
			return err
		}
	}
	return nil
}

/**
 * readManifest 读完整份清单：manifest 帧之后，只要 More=true 就继续收
 * 同类型续页帧。旧版发送端永远单帧，这个循环一次都不会转。
 */
func readManifest(r *lineReader) (control, error) {
	first, err := readControl(r)
	if err != nil {
		return control{}, err
	}
	if first.Type != ctrlManifest {
		return first, nil // 交给调用方按「期望 manifest」报错（探测/忙/错误帧都在这条路上）
	}
	files := first.Files
	for first.More {
		page, err := readControl(r)
		if err != nil {
			return control{}, fmt.Errorf("读取清单续页失败：%w", err)
		}
		if page.Type != ctrlManifestMore {
			return control{}, fmt.Errorf("协议错误：期望清单续页，收到 %s", page.Type)
		}
		files = append(files, page.Files...)
		first.More = page.More
	}
	first.Files = files
	return first, nil
}

// lineReader 按行读控制帧。
//
// 旧实现逐字节 Read：1 MB 的 manifest 就是 100 万次小读取，每次都穿过
// QUIC 流的接收路径，纯开销。现在用 bufio.Reader 批量预读（32 KB 一批），
// 热路径只在缓冲耗尽时真正碰流；行拼接仍在我们自己的缓冲里做，
// 因为不用 bufio.Scanner——它有 64KB 行上限，且把换行策略藏在内部。
type lineReader struct {
	br  *bufio.Reader
	buf []byte
}

// maxControlFrame 是单帧读取上限：防御对端异常或恶意输入把内存吃穿。
// 16 MiB 约够 19 万个文件的摘要帧；再大的清单应当分页（见 writeManifest）。
const maxControlFrame = 16 << 20

func newLineReader(r io.Reader) *lineReader {
	return &lineReader{br: bufio.NewReaderSize(r, 32*1024), buf: make([]byte, 0, 512)}
}

func (l *lineReader) ReadLine() ([]byte, error) {
	l.buf = l.buf[:0]
	for {
		chunk, err := l.br.ReadSlice('\n')
		if len(chunk) > 0 {
			if len(l.buf)+len(chunk) > maxControlFrame {
				return nil, errors.New("控制帧过大，协议可能已错乱")
			}
			l.buf = append(l.buf, chunk...)
		}
		switch {
		case err == nil:
			// ReadSlice 返回 nil 错误时 chunk 以 '\n' 结尾：去掉行尾换行（容忍 \r\n）
			line := l.buf
			if n := len(line); n > 0 && line[n-1] == '\n' {
				line = line[:n-1]
			}
			if n := len(line); n > 0 && line[n-1] == '\r' {
				line = line[:n-1]
			}
			out := make([]byte, len(line))
			copy(out, line)
			return out, nil
		case errors.Is(err, bufio.ErrBufferFull):
			continue // 行比缓冲长：继续累积，直到见换行或超限
		case errors.Is(err, io.EOF):
			if len(l.buf) > 0 {
				out := make([]byte, len(l.buf))
				copy(out, l.buf)
				return out, nil
			}
			return nil, io.EOF
		default:
			return nil, err
		}
	}
}
