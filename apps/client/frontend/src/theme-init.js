// 首帧主题：设置是从 Go 侧异步取的，等它回来再上色会先闪一下深色。
// 默认 'auto'，所以先按系统配色走，与后端 IsDarkMode 的结论一致。
//
// 单独一个文件而不是内联 <script>：CSP 里就能彻底去掉 'unsafe-inline'，
// 对一个承诺「文件不出局域网、不发起外连」的产品，这层收紧是有意义的。
try {
  var light = matchMedia('(prefers-color-scheme: light)').matches;
  document.documentElement.dataset.theme = light ? 'light' : 'dark';
} catch (e) { /* 极端环境下保留默认深色 */ }
