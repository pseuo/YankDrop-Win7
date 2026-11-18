package desktop

// 收件清理：只删「本客户端记录过、且确实落在收件目录内」的文件。
//
// 为什么这么保守：收件目录默认是「下载」文件夹，里面绝大多数文件与本产品无关。
// 任何"按目录递归删除"的实现都可能删掉用户自己的东西，所以这里的清理范围
// 严格等于 history.jsonl 里 recv 记录的 paths——没记录过的一律不碰。
//
// 另外还负责清扫 .ydpart：传输中断留下的临时文件不会自己消失，
// 它们对用户完全不可见（不以真实名出现），但会一直占地方。

import (
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/yankdrop/client/internal/transfer"
)

// partFileTTL 是 .ydpart 的保留期：超过这个时间还没被续传接上，就认为
// 那次传输不会再来了（续传本来就该在小时级内完成）。
const partFileTTL = 7 * 24 * time.Hour

type cleanupCandidate struct {
	path  string
	bytes int64
}

// withinDir 判断 p 是否在 root 之内（防止历史记录被改坏后删到目录外）。
func withinDir(root, p string) bool {
	if root == "" || p == "" {
		return false
	}
	absRoot, err := filepath.Abs(root)
	if err != nil {
		return false
	}
	absP, err := filepath.Abs(p)
	if err != nil {
		return false
	}
	rel, err := filepath.Rel(absRoot, absP)
	if err != nil {
		return false
	}
	// rel == "." 表示 p 就是 root 本身，不是「root 里的文件」。
	return rel != "." && rel != ".." && !strings.HasPrefix(rel, ".."+string(os.PathSeparator))
}

// cleanupCandidates 收集「早于 days 天、由本机接收、位于收件目录内」的文件。
func cleanupCandidates(days int, destDir string) []cleanupCandidate {
	if days <= 0 {
		return nil
	}
	cutoff := time.Now().Add(-time.Duration(days) * 24 * time.Hour).Unix()
	seen := make(map[string]bool)
	var out []cleanupCandidate

	for _, rec := range loadHistory() {
		if rec.Direction != "recv" || rec.Time > cutoff {
			continue
		}
		root := rec.Dest
		if root == "" {
			root = destDir
		}
		for _, p := range rec.Paths {
			if seen[p] || !withinDir(root, p) {
				continue
			}
			info, err := os.Lstat(p)
			if err != nil || info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
				continue
			}
			if strings.HasSuffix(strings.ToLower(p), transfer.PartSuffix()) {
				continue // 临时文件由 cleanStaleParts 负责
			}
			seen[p] = true
			out = append(out, cleanupCandidate{path: p, bytes: info.Size()})
		}
	}
	return out
}

// CleanupPreview 只统计、不删除，供界面在动手前显示「将清理 12 个文件 / 3.4 GB」。
func (s *Service) CleanupPreview(days int) CleanupStatDTO {
	s.mu.Lock()
	dest := s.settings.DestDir
	s.mu.Unlock()
	var stat CleanupStatDTO
	for _, c := range cleanupCandidates(days, dest) {
		stat.Count++
		stat.Bytes += c.bytes
	}
	return stat
}

/**
 * CleanupReceived 执行清理，返回实际删除的数量与字节。
 *
 * 注意它**不会**递归删目录、不会跟随符号链接、只删历史记录里的具体文件。
 * 这是刻意为之：宁可少清，不可误删。
 */
func (s *Service) CleanupReceived(days int) (CleanupStatDTO, error) {
	s.mu.Lock()
	dest := s.settings.DestDir
	s.mu.Unlock()

	var stat CleanupStatDTO
	for _, c := range cleanupCandidates(days, dest) {
		if err := os.Remove(c.path); err != nil {
			continue // 单个失败不影响其余（可能正被别的程序占用）
		}
		stat.Count++
		stat.Bytes += c.bytes
	}
	return stat, nil
}

/**
 * cleanStaleParts 清理逾期未续传的 .ydpart。
 *
 * 只扫收件目录，且限制遍历条目数：默认收件目录是「下载」，
 * 里面可能有几万个文件，不能为了几个临时文件把启动拖住。
 */
func cleanStaleParts(destDir string) {
	if destDir == "" {
		return
	}
	cutoff := time.Now().Add(-partFileTTL)
	visited := 0
	_ = filepath.WalkDir(destDir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil // 权限不足的目录直接跳过
		}
		visited++
		if visited > 20000 {
			return fs.SkipAll
		}
		if d.IsDir() {
			return nil
		}
		lname := strings.ToLower(d.Name())
		isPart := strings.HasSuffix(lname, transfer.PartSuffix())
		isMeta := strings.HasSuffix(lname, transfer.PartMetaSuffix())
		if !isPart && !isMeta {
			return nil
		}
		info, err := d.Info()
		if err != nil || info.ModTime().After(cutoff) {
			return nil
		}
		_ = os.Remove(p)
		if isPart {
			// 残件删了，内容指纹 sidecar 一起删：没有残件它就是孤儿
			_ = os.Remove(p + transfer.PartMetaSuffix())
		}
		return nil
	})
}
