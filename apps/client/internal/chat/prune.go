package chat

// 消息保留期清理（「聊天消息保留期」设置的后端）。
//
// 聊天是常驻落盘的（会话 JSONL + 附件目录），与「传完即焚」的叙事分属
// 两个世界；保留期设置把数据足迹的最小化承诺补回到聊天上。清理纪律：
//
//   - 只删**超期**消息（TS < cutoff），并把不再被任何保留消息引用、
//     且自身也超期的附件文件一并移除；
//   - 附件只认 chat/files/ 子树里的文件。出站消息的 Path 指向的是
//     **用户的原件**（发的是自己文档里的文件），绝不在清理范围内——
//     路径一旦越出 files/ 子树直接跳过；
//   - 全局引用集：同一个附件文件可能被多条消息（甚至多个会话）引用，
//     「没人引用了」必须按全量保留消息判定，不能按单会话判定；
//   - 判定不出的不删（读不了 mtime、路径解析失败都跳过）。
//     清理是锦上添花，误删是事故。

import (
	"github.com/yankdrop/client/internal/logging"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// PruneBefore 删除 TS 早于 cutoff 的消息与不再被引用且超期的附件。
// 返回删除的消息条数与附件个数。err 只反映「整体没法做」的失败
// （配置目录读不了）；单个会话/文件的失败记日志后继续。
func PruneBefore(cutoff time.Time) (prunedMessages int, prunedFiles int, err error) {
	dir, err := chatDir()
	if err != nil {
		return 0, 0, err
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		// chat 目录还不存在 = 还没聊过天，无事可做
		if os.IsNotExist(err) {
			return 0, 0, nil
		}
		return 0, 0, err
	}

	// 1) 逐会话裁剪，同时收集「保留消息引用的附件」全集。
	referenced := map[string]bool{}
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		name := e.Name()
		// 会话文件命名见 threadPath：history-<key>.jsonl，key 已归一
		if !strings.HasPrefix(name, "history-") || !strings.HasSuffix(name, ".jsonl") {
			continue
		}
		key := strings.TrimSuffix(strings.TrimPrefix(name, "history-"), ".jsonl")
		if key == "" {
			continue
		}
		lock := threadLock(key)
		lock.Lock()
		all := loadThread(key)
		kept := make([]Message, 0, len(all))
		removed := 0
		for _, m := range all {
			if m.TS > 0 && m.TS < cutoff.UnixMilli() {
				removed++
				continue
			}
			kept = append(kept, m)
			if p := normalizeFileRef(m.Path); p != "" {
				referenced[p] = true
			}
		}
		if removed > 0 {
			sort.SliceStable(kept, func(i, j int) bool { return kept[i].TS < kept[j].TS })
			rewriteThread(key, kept)
			prunedMessages += removed
		}
		lock.Unlock()
	}

	// 2) 附件目录：不在引用集、且自身超期的才删。mtime 是第二道闸——
	//    大文件按需拉取的场景里，引用它的消息可能已超期、文件却是新落的，
	//    这类文件等它自己老化到 cutoff 之后的下一轮再删。
	filesRoot := filepath.Join(dir, "files")
	fEntries, err := os.ReadDir(filesRoot)
	if err != nil {
		if os.IsNotExist(err) {
			return prunedMessages, 0, nil
		}
		return prunedMessages, 0, err
	}
	for _, conv := range fEntries {
		convDir := filepath.Join(filesRoot, conv.Name())
		if !conv.IsDir() {
			// 散落在 files/ 根的文件不认识，跳过（正常布局是一层会话目录）
			continue
		}
		items, err := os.ReadDir(convDir)
		if err != nil {
			continue
		}
		for _, it := range items {
			if it.IsDir() {
				continue
			}
			p := filepath.Join(convDir, it.Name())
			// 引用集统一存小写绝对路径（Windows 路径大小写不敏感）
			if referenced[strings.ToLower(p)] {
				continue
			}
			info, err := it.Info()
			if err != nil || !info.ModTime().Before(cutoff) {
				continue
			}
			if rmErr := os.Remove(p); rmErr != nil {
				logging.Debug("附件清理失败", "err", rmErr)
				continue
			}
			prunedFiles++
		}
	}
	return prunedMessages, prunedFiles, nil
}

// normalizeFileRef 把消息里的附件路径归一成可比较的绝对路径。
// 只有落在 chat 数据目录（files/ 子树）里的路径才参与引用判定；
// 出站消息指向用户原件的路径返回空串——它们永远不是清理对象。
func normalizeFileRef(p string) string {
	p = strings.TrimSpace(p)
	if p == "" {
		return ""
	}
	abs, err := filepath.Abs(p)
	if err != nil {
		return ""
	}
	root, err := chatDir()
	if err != nil {
		return ""
	}
	if !strings.HasPrefix(strings.ToLower(abs), strings.ToLower(root)+string(filepath.Separator)) {
		return ""
	}
	return strings.ToLower(abs)
}
