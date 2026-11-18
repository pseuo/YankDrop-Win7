package desktop

// 文件名落盘前的统一清洗。
//
// 为什么要有这一层：Windows 的文件名规则比别的系统严得多——
// 「\ / : * ? " < > |」一律非法，结尾的点和空格会被系统悄悄剥掉，
// CON / NUL 这类名字还会被解析成设备而不是文件（写进去的内容凭空消失）。
//
// 代价是：名字里只要混进一个冒号，os.Create 就会返回
// “The filename, directory name, or volume label syntax is incorrect”，
// 整个功能直接不可用，而不是「某个字符非法」这种能自解释的提示。
// 本地化的时间串（zh-CN 的「11/18 14:33:32」）就正好带冒号，
// 截图与粘贴两条链路都栽过在这里。
//
// 所以这里把规则收敛成一处：不管名字来自系统时间、前端拼接还是用户改名，
// 落盘前一律走同一套清洗，谁也别自己拼字符串。

import (
	"strings"
)

// windowsReservedNames 是 Windows 的保留设备名：
// 拿它们当文件名，写入的内容会进黑洞。
var windowsReservedNames = map[string]bool{
	"con": true, "prn": true, "aux": true, "nul": true,
	"com1": true, "com2": true, "com3": true, "com4": true, "com5": true,
	"com6": true, "com7": true, "com8": true, "com9": true,
	"lpt1": true, "lpt2": true, "lpt3": true, "lpt4": true, "lpt5": true,
	"lpt6": true, "lpt7": true, "lpt8": true, "lpt9": true,
}

// safeFileNameExt 把任意来源的名字洗成一个可以安全落盘的文件名。
//
// 规则（顺序有讲究）：
//  1. 只保留最后一段，顺带挡掉 ../ 之类的路径穿越；
//  2. Windows 非法字符与控制字符换成 _；
//  3. 去掉结尾的点和空格——Windows 会自己剥掉，留着会让两端的判断不一致；
//  4. 保留设备名加前缀 _，避免被当成设备；
//  5. 名字与扩展名分开截断，超长时只砍主干、不砍扩展名。
//
// fallback 为空时，清洗完没剩下东西就返回空串（由调用方决定兜底名）。
func safeFileNameExt(raw, fallback string) string {
	raw = strings.TrimSpace(raw)
	raw = strings.ReplaceAll(raw, "\\", "/")
	if i := strings.LastIndex(raw, "/"); i >= 0 {
		raw = raw[i+1:]
	}
	b := make([]rune, 0, len(raw))
	for _, r := range raw {
		switch {
		case r < 0x20, r == '/' || r == '\\' || r == ':' || r == '*' || r == '?' ||
			r == '"' || r == '<' || r == '>' || r == '|':
			b = append(b, '_')
		default:
			b = append(b, r)
		}
	}
	out := strings.Trim(strings.TrimSpace(string(b)), ". ")
	if out == "" {
		return fallback
	}

	// 扩展名与主干分开处理：主干超长时只砍主干，
	// 砍到扩展名没了，接收端就只能靠内容猜类型了。
	stem, ext := out, ""
	if i := strings.LastIndex(out, "."); i > 0 {
		stem, ext = out[:i], out[i:]
	}
	if len([]rune(stem)) > 100 {
		stem = string([]rune(stem)[:100])
	}
	out = stem + ext

	if windowsReservedNames[strings.ToLower(stem)] {
		out = "_" + out
	}
	return out
}
