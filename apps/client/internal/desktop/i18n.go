package desktop

// 界面语言的承载与后端侧文案。
//
// 语言本身不是「前端偏好」：托盘菜单、系统通知、窗口标题都由 Go 侧创建，
// 前端切了语言而托盘还是中文，看起来就像没切成功。所以语言存在 SettingsDTO
// 里（跟着配置文件重启保留），后端在 SetSettings 时按它重建这些原生 UI。
//
// 为什么不引一套 key→多语言的表：后端只在 20 来个位置说话，写
// msg(lang, "中文", "English") 比维护一份 JSON 更直观，也不会漏 key。

import "strings"

const (
	// LangZH 是默认语言：产品的主要用户群在中文环境里。
	LangZH = "zh"
	// LangEN 是英文界面。
	LangEN = "en"
)

// normalizeLanguage 把任意输入收敛成受支持的语言码，未知值一律回落到中文。
func normalizeLanguage(v string) string {
	if strings.EqualFold(strings.TrimSpace(v), LangEN) {
		return LangEN
	}
	return LangZH
}

// validLanguage 判断磁盘上的值是否是我们认识的语言。
func validLanguage(v string) bool {
	return v == LangZH || v == LangEN
}

// msg 按语言二选一。第一个参数是语言码，第二个中文，第三个英文。
func msg(lang, zh, en string) string {
	if normalizeLanguage(lang) == LangEN {
		return en
	}
	return zh
}

// currentLang 读当前界面语言（设置可能被 SetSettings 并发改写）。
func (s *Service) currentLang() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return normalizeLanguage(s.settings.Language)
}

// WindowTitle 供入口在创建窗口时按语言取标题（窗口还没建，拿不到 runtime）。
func WindowTitle(lang string) string {
	return msg(lang, "拽一下 YankDrop", "YankDrop")
}
