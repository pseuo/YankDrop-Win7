// Package transfer —— 落盘路径安全清洗。
// 从 quic.go 拆出（同包，纯代码搬移）：safeNames 保留目录结构、
// 盘符/../ 保留名/非法字符/UTF-8 截断 全覆盖（zip-slip 防线）。
package transfer

import (
	"fmt"
	"path"
	"strings"
	"unicode/utf8"
)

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

// SanitizeRelPath 是 sanitizeRelPath 的导出版本，供 webui 的 multipart
// 上传路径复用同一套规则。
//
// 为什么要共用：接收端靠 safeNames 防「../ 写出接收目录」；发送端把
// 浏览器给的目录相对路径落进本地临时目录时，面对的是同一类恶意输入
// （multipart 的 filename 完全由客户端说了算）。清洗规则只留一份，
// 两端才不会慢慢漂移出「一边挡得住、另一边挡不住」的缝。
func SanitizeRelPath(raw string) string { return sanitizeRelPath(raw) }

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

// windowsReservedNames 是 Windows 的保留设备名（不区分大小写）。
// 「CON.txt」这类「保留名 + 扩展名」在 Windows 上同样是保留的。
var windowsReservedNames = map[string]bool{
	"con": true, "prn": true, "aux": true, "nul": true,
	"com1": true, "com2": true, "com3": true, "com4": true, "com5": true,
	"com6": true, "com7": true, "com8": true, "com9": true,
	"lpt1": true, "lpt2": true, "lpt3": true, "lpt4": true, "lpt5": true,
	"lpt6": true, "lpt7": true, "lpt8": true, "lpt9": true,
}

func sanitizeFilename(s string) string {
	bad := []string{"<", ">", ":", `"`, "|", "?", "*", "\x00"}
	for _, b := range bad {
		s = replaceAll(s, b, "_")
	}
	if len(s) > 200 {
		// 截断按字节预算、逐 rune 累加（与 netguard.SanitizeName 同一套口径）：
		// 按字节直接切会把一个汉字劈成两半，落盘后就是一个非法 UTF-8 的名字，
		// Windows 与手机上都显示成方框。
		s = truncateUTF8Budget(s, 200)
	}
	// Windows 会把尾随的点与空格剥掉：`report. ` 存盘变成 `report`，
	// 续传判据、冲突改名、去重比对都会跟着错位，还可能被用来构造
	// 「看起来不同、实际同名」的路径。统一剥掉，让两端判定一致。
	s = strings.TrimRight(s, ". ")
	// 保留设备名（CON / NUL / COM1 …）不能直接落盘：Windows 上 os.OpenFile
	// 会把它们解析成设备而不是文件，写入的内容凭空消失。前缀一个下划线
	// 让它变成普通文件名；同目录下与「_CON」的冲突由改名机制兜底。
	if stem := strings.ToLower(s); windowsReservedNames[stem] {
		s = "_" + s
	} else if i := strings.LastIndex(s, "."); i > 0 && windowsReservedNames[strings.ToLower(s[:i])] {
		s = "_" + s
	}
	if s == "" {
		s = "file"
	}
	return s
}

// truncateUTF8Budget 在字节预算内按 rune 边界截断，绝不产出非法 UTF-8。
func truncateUTF8Budget(s string, budget int) string {
	if len(s) <= budget {
		return s
	}
	var b strings.Builder
	for _, r := range s {
		if b.Len()+utf8.RuneLen(r) > budget {
			break
		}
		b.WriteRune(r)
	}
	return b.String()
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
