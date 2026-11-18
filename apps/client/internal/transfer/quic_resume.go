// Package transfer —— 断点续传 / 同名冲突 / 落盘规划。
// 从 quic.go 拆出（同包，纯代码搬移）：.ydpart/.ydmeta 临时件、
// 冲突改名策略、去重与唯一路径。协议语义见 quic.go。
package transfer

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"
)

// partSuffix 是传输中文件的临时后缀。
//
// 为什么必须用临时文件而不是直接写最终路径：
//   - 半截文件对外可见会被下载器索引、播放器打开、备份软件抓走，用户拿到的是坏文件；
//   - 只有「完成即改名」才能保证「出现在收件目录里的文件一定是完整的」；
//   - 更关键的是它让**断点续传与同名策略解耦**：续传判据是 .ydpart 的长度，
//     与最终叫 report.pdf 还是 report (2).pdf 无关。此前用目标文件长度做判据，
//     在默认的改名策略下永远命不中（目标名每次都变），续传等于没做。
const partSuffix = ".ydpart"

// PartSuffix 暴露临时后缀给上层（收件清理与记录过滤要认它）。
func PartSuffix() string { return partSuffix }

// partMetaSuffix 是 .ydpart 的内容指纹 sidecar 后缀：`X.ydpart.ydmeta`。
//
// 里面记录「已写入字节数 + 这部分内容的 sha256」。续传判据必须是内容而不只是
// 长度：同名异容的残件按长度续传会拼出错位坏文件且照样落盘（见
// ReceiveWithOptions 里 resumeOffsets 的注释）。sidecar 是纯接收端机制，
// 不改协议、不要求对端配合；随 Sync 周期更新，转正/丢弃时一并删除。
const partMetaSuffix = ".ydmeta"

// PartMetaSuffix 暴露 sidecar 后缀给上层（孤儿清扫要认它）。
func PartMetaSuffix() string { return partMetaSuffix }

// partMeta 是 .ydmeta sidecar 的落盘结构。
type partMeta struct {
	Size   int64  `json:"size"`   // 已写入的字节数
	Digest string `json:"digest"` // 这部分内容的 sha256（小写 hex）
}

// writePartMeta 把当前写入进度与摘要原子落盘。
// hasher.Sum() 只读当前状态、不推进它，可以安全地在写入中途调用。
// 失败不致命：sidecar 缺失或过旧只会让下次续传退化成「从零重来」，
// 不会写出坏文件——这正是 fail-safe 的方向。
func writePartMeta(path string, m partMeta) {
	raw, err := json.Marshal(m)
	if err != nil {
		return
	}
	metaPath := path + partMetaSuffix
	tmp := metaPath + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return
	}
	if err := os.Rename(tmp, metaPath); err != nil {
		_ = os.Remove(tmp)
		_ = os.WriteFile(metaPath, raw, 0o600)
	}
}

// verifyPartPrefix 校验 .ydpart 的前 size 字节与 sidecar 记录的 sha256 一致。
//
// 以下情况都返回 false（不可信）：
//   - sidecar 不存在 / 解析失败 / 记录的 size 与残件实际长度不一致；
//   - 残件实际内容算出的 sha256 与记录不一致（被别的传输写过、或写坏了）；
//   - 文件读不满 size 字节（被并发截短）。
//
// sidecar 记录的是「本机上次自己写进去的内容」，它防的是「拿别的传输的
// 残件冒充续传起点」；对端文件在两次传输之间被改动这种更刁钻的情况，
// 由收尾时的逐文件摘要比对兜底。
func verifyPartPrefix(pp string, size int64) (bool, error) {
	raw, err := os.ReadFile(pp + partMetaSuffix)
	if err != nil {
		return false, err
	}
	var m partMeta
	if err := json.Unmarshal(raw, &m); err != nil || m.Digest == "" {
		return false, fmt.Errorf("残件指纹文件不可读")
	}
	if m.Size != size {
		return false, fmt.Errorf("残件长度与指纹记录不一致（%d vs %d）", size, m.Size)
	}
	f, err := os.Open(pp)
	if err != nil {
		return false, err
	}
	defer func() { _ = f.Close() }()
	h := sha256.New()
	if _, err := io.CopyN(h, f, size); err != nil {
		return false, fmt.Errorf("读取残件前缀失败：%w", err)
	}
	return hex.EncodeToString(h.Sum(nil)) == strings.ToLower(m.Digest), nil
}

// conflictPlan 是接收前的落盘计划。
//
// 注意它只决定「要不要跳过」，不再提前决定最终文件名：最终名在文件收完、
// 拿到完整 .ydpart 之后再定，避免「先算好一个名字，中途名字被别人占了」。
type conflictPlan struct {
	skip []bool // skip 策略下目标已存在 → 收完即丢
}

// planConflict 算出「哪些文件收完直接丢」。
//
// 真正的改名/覆盖在 finalTarget 里做，因为最终名字要等文件完整落盘时才能确定。
func planConflict(destDir string, names []string, policy ConflictPolicy) conflictPlan {
	policy = normalizeConflictPolicy(policy)
	plan := conflictPlan{skip: make([]bool, len(names))}
	if policy != ConflictSkip {
		return plan
	}
	for i, rel := range names {
		abs := filepath.Join(destDir, filepath.FromSlash(rel))
		if _, err := os.Lstat(abs); err == nil {
			plan.skip[i] = true
		}
	}
	return plan
}

// finalTarget 决定一个文件最终落到哪个相对路径。
// reserved 收集本批次已分配的名字，避免两个文件改到同一个名字。
func finalTarget(destDir, rel string, policy ConflictPolicy, reserved map[string]bool) string {
	switch normalizeConflictPolicy(policy) {
	case ConflictOverwrite:
		return rel
	case ConflictSkip:
		return rel
	default:
		abs := filepath.Join(destDir, filepath.FromSlash(rel))
		if _, err := os.Lstat(abs); err == nil || reserved[rel] {
			return uniqueRelPath(destDir, rel, reserved)
		}
		return rel
	}
}

// partPath 返回某个相对路径对应的传输中临时文件。
func partPath(destDir, rel string) string {
	return filepath.Join(destDir, filepath.FromSlash(rel)) + partSuffix
}

// uniqueRelPath 在 destDir 下为 rel 找一个不存在且未被本次占用的名字：
// report.pdf → report (2).pdf → report (3).pdf …
func uniqueRelPath(destDir, rel string, reserved map[string]bool) string {
	dir, base := path.Split(rel)
	ext := path.Ext(base)
	stem := strings.TrimSuffix(base, ext)
	for n := 2; ; n++ {
		candidate := fmt.Sprintf("%s (%d)%s", stem, n, ext)
		full := dir + candidate
		if reserved[full] {
			continue
		}
		if _, err := os.Lstat(filepath.Join(destDir, filepath.FromSlash(full))); err != nil {
			return full
		}
	}
}

// findDuplicateByContent 在 destDir 下找一份与 size+sha256 都匹配的已落盘文件，
// 返回其绝对路径；没有则空串。跳过 .ydpart 临时文件与本次目标路径本身。
//
// 先按 size 过滤再算摘要：同一批收件目录里等大小的文件是少数，避免对每个文件
// 都读一遍全量算 sha256。只扫顶层（不递归）：内容去重针对「收进来的文件」，
// 它们的落盘位置就是 destDir / 子目录的顶层，不去翻历史子目录。
func findDuplicateByContent(destDir, excludeAbs string, size int64, sum string) string {
	if sum == "" {
		return ""
	}
	entries, err := os.ReadDir(destDir)
	if err != nil {
		return ""
	}
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		name := e.Name()
		if strings.HasSuffix(name, partSuffix) || strings.HasSuffix(name, partMetaSuffix) {
			// .ydpart 与它的指纹 sidecar 都是传输中间态，不参与内容去重
			continue
		}
		abs := filepath.Join(destDir, name)
		if abs == excludeAbs {
			continue
		}
		info, err := e.Info()
		if err != nil || info.Size() != size {
			continue
		}
		f, err := os.Open(abs)
		if err != nil {
			continue
		}
		h := sha256.New()
		_, copyErr := io.Copy(h, f)
		_ = f.Close()
		if copyErr == nil && hex.EncodeToString(h.Sum(nil)) == sum {
			return abs
		}
	}
	return ""
}
