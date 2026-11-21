package netguard

// 局域网页面共用的工具箱：文件名清洗、独占落盘、图片类型、JSON 响应。
// 原件长在 internal/lanshare，网盘（internal/drive）上线时上移到这里——
// 「上传半截文件绝不出现在最终名单里」这类语义必须只有一份。

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"
)

// WriteJSON 写一个 200 的 JSON 响应。
func WriteJSON(w http.ResponseWriter, v any) {
	WriteJSONStatus(w, http.StatusOK, v)
}

// WriteJSONStatus 写一个指定状态码的 JSON 响应。
// 错误响应也走 JSON：页面的上传逻辑要按状态码 + error 字段区分重试策略。
func WriteJSONStatus(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

// IsRasterImage 判断是否可安全内联预览的位图。
// svg 有意排除：直接在浏览器打开 SVG 文档时脚本是活的，不给它预览通道。
func IsRasterImage(p string) bool {
	switch strings.ToLower(filepath.Ext(p)) {
	case ".jpg", ".jpeg", ".png", ".apng", ".gif", ".webp", ".bmp", ".heic", ".heif", ".avif":
		return true
	}
	return false
}

// ImageMime 是预览响应的 Content-Type（自带映射，不依赖系统 mime 数据库）。
func ImageMime(ext string) string {
	switch ext {
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".png", ".apng":
		return "image/png"
	case ".gif":
		return "image/gif"
	case ".webp":
		return "image/webp"
	case ".bmp":
		return "image/bmp"
	case ".heic":
		return "image/heic"
	case ".avif":
		return "image/avif"
	}
	return ""
}

// URLEncode 是 Content-Disposition 里 RFC 5987 的百分号编码（只留 ASCII 安全字符）。
func URLEncode(s string) string {
	var b strings.Builder
	for _, c := range []byte(s) {
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') ||
			c == '-' || c == '_' || c == '.' || c == '~' {
			b.WriteByte(c)
			continue
		}
		b.WriteString(fmt.Sprintf("%%%02X", c))
	}
	return b.String()
}

// SanitizeName 把上传文件名压成一个安全的单段文件名。
//
// 手机上常见的名字里带 `/`、`..`、NUL、Windows 非法字符；这里的策略是
// 「取基名 + 替换非法字符」，而不是拒绝——用户没法改手机上的文件名。
func SanitizeName(raw string) string {
	raw = strings.ReplaceAll(raw, "\\", "/")
	raw = strings.TrimSpace(raw)
	if i := strings.LastIndex(raw, "/"); i >= 0 {
		raw = raw[i+1:]
	}
	raw = strings.Map(func(r rune) rune {
		switch r {
		case '<', '>', ':', '"', '|', '?', '*', 0:
			return '_'
		}
		if r < 0x20 {
			return -1
		}
		return r
	}, raw)
	raw = strings.Trim(raw, " .")
	if raw == "" || raw == "." || raw == ".." {
		return ""
	}
	// Windows 保留设备名（CON/NUL/COM1…，含「保留名 + 扩展名」组合）：
	// 直接落盘时 os.OpenFile 会把它解析成设备而不是文件，写入的内容凭空消失。
	// 前缀一个下划线让它变成普通文件名。
	stem := raw
	if i := strings.LastIndex(stem, "."); i > 0 {
		stem = stem[:i]
	}
	switch strings.ToLower(stem) {
	case "con", "prn", "aux", "nul",
		"com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
		"lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9":
		raw = "_" + raw
	}
	/**
	 * 截断要按字节预算、按 rune 边界切。
	 *
	 * 两个坑：按字节直接切会把一个汉字劈成两半，得到非法 UTF-8 的文件名
	 * （Windows 与手机上都显示成方框）；而「按字符数限制」又不够——
	 * 汉字 3 字节，120 个字符就是 360 字节，早就超过文件系统的单段上限了。
	 * 所以按字节算预算，逐个 rune 累加。
	 */
	if len(raw) > MaxNameBytes {
		ext := filepath.Ext(raw)
		if len(ext) > 20 {
			ext = ""
		}
		base := strings.TrimSuffix(raw, ext)
		budget := MaxNameBytes - len(ext)
		var b strings.Builder
		for _, r := range base {
			if b.Len()+utf8.RuneLen(r) > budget {
				break
			}
			b.WriteRune(r)
		}
		raw = b.String() + ext
	}
	return raw
}

/**
 * MaxNameBytes 是压缩后的单段文件名上限。
 *
 * 取 200 而不是 255：上传时还要拼 `.ydpart`（7 字节），冲突改名时还会加
 * ` (12)`，留出余量才能保证中间态也不越界。
 */
const MaxNameBytes = 200

/**
 * ReservePart 在 dest 下抢一个独占的 `.ydpart` 并打开它。
 *
 * 为什么不能用「先查空 → 再 O_CREATE」：这两步之间是竞态窗口，两台手机
 * 同时传 `IMG_0001.jpg` 时会算出同一个候选名，然后同时用 O_TRUNC 打开
 * 同一个 .ydpart，两条流交错写入，最后落盘的是一个两半拼起来的坏图
 * ——而且两台手机都显示「已送达」。
 *
 * 还有一层容易漏的：只查「最终文件在不在」不够——并发上传期间磁盘上
 * 只有 `X.ydpart`、还没有 `X`。所以候选必须同时避开「最终名已存在」和
 * 「有人在写这个前缀」，否则会一直撞同一个名字。
 *
 * O_EXCL 是最终裁决：检查与创建在同一个系统调用里，输的一方换下一个候选。
 */
func ReservePart(dest, name string) (string, string, *os.File, error) {
	ext := filepath.Ext(name)
	stem := strings.TrimSuffix(name, ext)

	candidate := func(i int) string {
		if i == 1 {
			return filepath.Join(dest, name)
		}
		return filepath.Join(dest, fmt.Sprintf("%s (%d)%s", stem, i, ext))
	}

	for i := 1; i <= 9999; i++ {
		final := candidate(i)
		if _, err := os.Lstat(final); err == nil {
			continue
		}
		part := final + ".ydpart"
		if _, err := os.Lstat(part); err == nil {
			continue
		}
		f, err := os.OpenFile(part, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
		if err == nil {
			return final, part, f, nil
		}
		if errors.Is(err, os.ErrExist) {
			continue
		}
		return "", "", nil, err
	}

	// 兜底：名字冲突到 9999 个候选都被占（病态但可能），用时间戳破局。
	final := filepath.Join(dest, fmt.Sprintf("%s-%d%s", stem, time.Now().UnixNano(), ext))
	part := final + ".ydpart"
	f, err := os.OpenFile(part, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return "", "", nil, err
	}
	return final, part, f, nil
}
