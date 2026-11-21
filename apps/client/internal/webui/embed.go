package webui

import _ "embed"

// pageHTML 是本地界面的完整单页应用（HTML + CSS + JS，零外部依赖——
// Win7 上的浏览器没有别的资源可加载，全部资源必须随 exe 走）。
//
//go:embed page.html
var pageHTML []byte
