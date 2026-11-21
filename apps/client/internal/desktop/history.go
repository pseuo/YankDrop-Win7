package desktop

// 传输记录持久化：一条记录一行 JSON（JSONL），追加写、不经服务器。
// 与 settings.json 放在同一用户配置目录：
//   Windows: %AppData%/yankdrop/history.jsonl
//   macOS:   ~/Library/Application Support/yankdrop/history.jsonl
//   Linux:   $XDG_CONFIG_HOME/yankdrop/history.jsonl
//
// 为什么是 JSONL 而不是整份 JSON 重写：
//   - 传输是追加语义，JSONL 一次 O_APPEND 写完一行，崩溃最多丢最后一行，
//     不会像整文件重写那样把已有记录全写坏；
//   - 读取时逐行解析，坏行跳过，不牵连其他记录。
//
// 隐私承诺：全部落在本机，永不上报。

import (
	"bufio"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/yankdrop/client/internal/config"
)

const historyFileName = "history.jsonl"

// maxHistoryLines 是保留上限：防止文件无限增长拖慢首屏。
const maxHistoryLines = 2000

/**
 * historyMu 串行化「追加 / 压缩 / 清空」三件事。
 *
 * 为什么必须有：多台设备并发发送时，每台一个 goroutine 在结束时 appendHistory；
 * 其中任何一个撞上体积阈值就会触发压缩。压缩做的是「读全部 → 写 .tmp →
 * rename」，如果在读完之后、rename 之前别的 goroutine 追加了一条，那条记录
 * 会随着 rename 一起消失——不报错、界面上也看不出来，只是「传过的东西没了」。
 *
 * 用一把进程内互斥锁比 flock 简单，而且这个文件本来就只属于当前进程。
 */
var historyMu sync.Mutex

func historyPath() (string, error) {
	base, err := config.Dir()
	if err != nil {
		return "", err
	}
	return filepath.Join(base, historyFileName), nil
}

func newRecordID() string {
	b := make([]byte, 8)
	if _, err := rand.Read(b); err == nil {
		return hex.EncodeToString(b)
	}
	// rand 不可用时的兜底（仅影响 ID 唯一性，不影响功能）。
	return "r"
}

// appendHistory 追加一条记录（原子：单行 Write 到 O_APPEND 文件）。
func appendHistory(rec HistoryDTO) error {
	historyMu.Lock()
	defer historyMu.Unlock()

	if rec.ID == "" {
		rec.ID = newRecordID()
	}
	p, err := historyPath()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return err
	}
	f, err := os.OpenFile(p, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	defer func() { _ = f.Close() }()

	line, err := json.Marshal(rec)
	if err != nil {
		return err
	}
	line = append(line, '\n')
	if _, err = f.Write(line); err != nil {
		return err
	}
	// 顺手维护体积：只有超过阈值才真的重写，平时只是一次 stat。
	if info, statErr := f.Stat(); statErr == nil && info.Size() > compactBytes {
		// 已经持有 historyMu，必须走不加锁的版本，否则自锁。
		compactHistoryLocked()
	}
	return nil
}

// compactBytes 是「按字节算」的压缩阈值，避免每次追加都数行。
// 一行记录约 200~400 字节，4×2000 行 ≈ 3 MB 留足余量。
const compactBytes = 3 << 20

/**
 * compactHistory 把文件重写成「最近 maxHistoryLines 条」。
 *
 * 先写 .tmp 再 rename：压缩期间进程被杀，最多丢掉这次压缩，
 * 不会留下一个被截断的历史文件（那比不压缩更糟）。
 */
func compactHistory() {
	historyMu.Lock()
	defer historyMu.Unlock()
	compactHistoryLocked()
}

// compactHistoryLocked 的调用方必须已持有 historyMu。
func compactHistoryLocked() {
	p, err := historyPath()
	if err != nil {
		return
	}
	all := loadHistory() // 已按 maxHistoryLines 截断
	if len(all) == 0 {
		return
	}
	tmp := p + ".tmp"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return
	}
	w := bufio.NewWriter(f)
	for _, rec := range all {
		b, mErr := json.Marshal(rec)
		if mErr != nil {
			continue
		}
		if _, wErr := w.Write(append(b, '\n')); wErr != nil {
			_ = f.Close()
			_ = os.Remove(tmp)
			return
		}
	}
	if err := w.Flush(); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmp)
		return
	}
	if err := os.Rename(tmp, p); err != nil {
		_ = os.Remove(tmp)
	}
}

// receivedToday 返回「本机今天已接收的字节数」，供每日配额判断。
//
// 以历史文件为准而不是内存计数：重启后配额不该清零——
// 「重启一下就绕过了」等于没有配额。
func receivedToday() int64 {
	now := time.Now()
	dayStart := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, now.Location()).Unix()
	var sum int64
	for _, rec := range loadHistory() {
		if rec.Direction != "recv" || !rec.OK || rec.Time < dayStart {
			continue
		}
		sum += rec.TotalBytes
	}
	return sum
}

// csvEscape 按 RFC 4180 转义一个 CSV 字段。
//
// 除常规转义（含逗号/引号/换行就加引号并双写引号）外，还做 CSV 注入防护，
// 与 web 端的 csvCell（apps/api/src/lib/http-format.ts）同一套口径：
// Excel 会把以 = + - @ \t \r 开头的单元格当公式执行——一个叫
// `=cmd|'/c calc'!A1` 的文件名，在别人机器上打开导出文件就可能被执行。
// 在值前补一个单引号，让 Excel 当文本处理。
func csvEscape(s string) string {
	if s == "" {
		return s
	}
	if s[0] == '=' || s[0] == '+' || s[0] == '-' || s[0] == '@' || s[0] == '\t' || s[0] == '\r' {
		s = "'" + s
	}
	need := false
	for _, r := range s {
		if r == ',' || r == '"' || r == '\n' || r == '\r' {
			need = true
			break
		}
	}
	if !need {
		return s
	}
	out := make([]rune, 0, len(s)+2)
	out = append(out, '"')
	for _, r := range s {
		if r == '"' {
			out = append(out, '"')
		}
		out = append(out, r)
	}
	out = append(out, '"')
	return string(out)
}

// maxHistoryLineBytes 是单行记录的读取上限（32 MB）。
//
// 为什么不能像 bufio.Scanner 那样给 1 MB：一次「接收数千个文件」的记录里
// paths 数组就能超过 1 MB。Scanner 撞上行长上限后 Scan() 直接返回 false，
// **后面所有行都读不到了**——不仅界面少记录，compactHistory 还会拿这个
// 残缺的结果整文件重写，把上限之后的所有历史物理删除，全程无报错。
// 32 MB 的上限只为防住「文件被写坏后一行膨胀到吃内存」这种病态情况。
const maxHistoryLineBytes = 32 << 20

// loadHistory 读取全部记录，跳过坏行，只保留最新的 maxHistoryLines 条（按文件顺序）。
func loadHistory() []HistoryDTO {
	p, err := historyPath()
	if err != nil {
		return []HistoryDTO{}
	}
	f, err := os.Open(p)
	if err != nil {
		return []HistoryDTO{}
	}
	defer func() { _ = f.Close() }()

	all := make([]HistoryDTO, 0)
	// 不用 bufio.Scanner：它的 1MB 行长上限会让「超长行之后的所有记录」
	// 静默消失（见 maxHistoryLineBytes 注释）。bufio.Reader.ReadBytes 没有
	// 行长限制，超限行只丢弃该行本身，不牵连其他记录。
	r := bufio.NewReaderSize(f, 64*1024)
	for {
		line, readErr := r.ReadBytes('\n')
		trimmed := trimLineBreak(line)
		if len(trimmed) > maxHistoryLineBytes {
			trimmed = nil // 病态行：跳过，不解析
		}
		if len(trimmed) > 0 {
			var rec HistoryDTO
			if err := json.Unmarshal(trimmed, &rec); err == nil {
				all = append(all, rec)
			}
		}
		if readErr != nil {
			// EOF 或读错误：读到多少算多少，与 Scanner 的语义一致
			break
		}
	}
	if len(all) > maxHistoryLines {
		all = all[len(all)-maxHistoryLines:]
	}
	return all
}

// trimLineBreak 去掉行尾的 \n 与 \r\n（ReadBytes 会把分隔符带回来）。
func trimLineBreak(line []byte) []byte {
	n := len(line)
	for n > 0 && (line[n-1] == '\n' || line[n-1] == '\r') {
		n--
	}
	return line[:n]
}

// clearHistory 清空记录（删除文件；下次 append 会重建）。
func clearHistory() error {
	// 与追加/压缩互斥：否则「清空」和「压缩 rename」交错时，
	// 会出现「点了清空，记录又冒回来」的诡异现象。
	historyMu.Lock()
	defer historyMu.Unlock()

	p, err := historyPath()
	if err != nil {
		return err
	}
	if err := os.Remove(p); err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}
