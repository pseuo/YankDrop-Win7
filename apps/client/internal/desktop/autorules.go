package desktop

import (
	"path"
	"strings"
	"unicode"

	"github.com/yankdrop/client/internal/transfer"
)

/**
 * 自动接收规则。
 *
 * 现有的四个开关都是**整体**的：TrustedOnly（全信任或全不信任）、
 * RequireConfirm（全问或全不问）、MaxReceiveMB、DailyQuotaMB。
 * 它们没法表达共享办公区里最常见的两种诉求：
 *
 *  1. 「同事那台机器我知道是谁，发来的一律自动收」——不想每次都点接受；
 *  2. 「别人发来的 exe / bat 一律别收」——可执行文件不该靠人眼拦。
 *
 * 规则命中时**不弹窗**：直接决定。命中不了就交回界面问用户。
 */

// evaluateAutoRules 按规则判断这次投递要不要自动决定。
//
// 返回 (decision, decided)：decided 为 false 表示「规则没结论」，
// 该交给界面问用户。
//
// 判定顺序是有讲究的：**拒绝优先于接受**。
// 一批文件里既有该自动收的 .pdf 又有该挡的 .exe 时，整批挡掉——
// 「部分接受」在这里反而危险：用户以为那个 .exe 被挡了，其实它躺在硬盘上。
func evaluateAutoRules(rules AutoRulesDTO, offer transfer.Offer, trusted bool) (transfer.Decision, bool) {
	if !rules.Enabled || !validAutoRules(rules) {
		return transfer.Decision{}, false
	}

	// ① 文本条目会直接进本机剪贴板，默认挡掉。
	if rules.BlockText && offer.HasText {
		return transfer.Decision{Accept: false}, true
	}

	rejectExts := parseExtList(rules.AutoRejectExts)
	acceptExts := parseExtList(rules.AutoAcceptExts)

	// ② 命中拒绝扩展名 → 整批拒。
	if len(rejectExts) > 0 {
		for _, e := range offer.Entries {
			if _, bad := rejectExts[extOf(e.Name)]; bad {
				return transfer.Decision{Accept: false}, true
			}
		}
	}

	// 文本条目没有可匹配的扩展名，混合批次不能仅凭文件扩展名自动接受。
	// ③ 整批都是「自动接受」的扩展名 → 自动收。
	if len(acceptExts) > 0 && len(offer.Entries) > 0 && !offer.HasText &&
		(offer.FileCount == 0 || offer.FileCount == len(offer.Entries)) {
		all := true
		for _, e := range offer.Entries {
			if _, ok := acceptExts[extOf(e.Name)]; !ok {
				all = false
				break
			}
		}
		if all {
			return transfer.Decision{Accept: true}, true
		}
	}

	// ④ 白名单里的设备自动接受。
	if rules.TrustedAutoAccept && trusted {
		return transfer.Decision{Accept: true}, true
	}

	return transfer.Decision{}, false
}

// validAutoRules 限制规则长度和扩展名格式，防止无效规则静默扩大自动接收范围。
func validAutoRules(rules AutoRulesDTO) bool {
	return validExtList(rules.AutoAcceptExts) && validExtList(rules.AutoRejectExts)
}

func validExtList(raw string) bool {
	if len(raw) > 4096 {
		return false
	}
	seen := make(map[string]bool)
	for _, seg := range strings.FieldsFunc(raw, func(r rune) bool {
		return r == ',' || r == '，' || r == ';' || r == '；' || unicode.IsSpace(r)
	}) {
		seg = strings.TrimPrefix(strings.ToLower(strings.TrimSpace(seg)), ".")
		if seg == "" || len(seg) > 32 {
			return false
		}
		for _, r := range seg {
			if !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '_' || r == '-') {
				return false
			}
		}
		seen[seg] = true
		if len(seen) > 128 {
			return false
		}
	}
	return true
}

func parseExtList(raw string) map[string]bool {
	out := map[string]bool{}
	for _, seg := range strings.FieldsFunc(raw, func(r rune) bool {
		return r == ',' || r == '，' || r == ';' || r == '；' || unicode.IsSpace(r)
	}) {
		seg = strings.TrimSpace(strings.ToLower(seg))
		if seg == "" {
			continue
		}
		if strings.HasPrefix(seg, ".") {
			seg = strings.TrimPrefix(seg, ".")
		}
		if seg == "" || len(seg) > 32 {
			continue
		}
		valid := true
		for _, r := range seg {
			if !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '_' || r == '-') {
				valid = false
				break
			}
		}
		if valid {
			out["."+seg] = true
		}
	}
	return out
}

// extOf 取文件名的小写扩展名（".pdf"）。
func extOf(name string) string {
	return strings.ToLower(path.Ext(name))
}
