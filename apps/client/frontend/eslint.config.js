import js from '@eslint/js';

// 客户端前端 ESLint（flat config）。
//
// 定位是**兜底护栏**而不是风格警察：格式交给 Prettier（暂未引入），
// 这里只拦会真出事的——未定义变量、未使用变量、误用 ==、丢 await 等。
// main.js 已按域拆分（2026-11-20），存量警告为 35 条 no-unused-vars/no-useless-assignment 类，规则仍刻意保守，逐步收紧。

// 浏览器全局（Wails WebView2 环境 + Web API）。不引入 globals 包，
// 按本项目实际用到的列，少一个再补一个。
const browserGlobals = {
  document: 'readonly', window: 'readonly', navigator: 'readonly',
  location: 'readonly', history: 'readonly', localStorage: 'readonly',
  console: 'readonly', alert: 'readonly', confirm: 'readonly',
  fetch: 'readonly', URL: 'readonly', URLSearchParams: 'readonly',
  FormData: 'readonly', Blob: 'readonly', File: 'readonly', Image: 'readonly', MediaRecorder: 'readonly',
  Event: 'readonly', CustomEvent: 'readonly', HTMLElement: 'readonly',
  Element: 'readonly', MutationObserver: 'readonly', ResizeObserver: 'readonly',
  IntersectionObserver: 'readonly', matchMedia: 'readonly',
  requestAnimationFrame: 'readonly', cancelAnimationFrame: 'readonly',
  getComputedStyle: 'readonly', crypto: 'readonly', performance: 'readonly',
  screen: 'readonly', WebSocket: 'readonly', AbortController: 'readonly',
  setTimeout: 'readonly', setInterval: 'readonly',
  clearTimeout: 'readonly', clearInterval: 'readonly',
  queueMicrotask: 'readonly', structuredClone: 'readonly',
  CSS: 'readonly', Option: 'readonly', FileReader: 'readonly',
  atob: 'readonly', btoa: 'readonly',
};

export default [
  // bindings/ 是 wails3 generate 的产物（还带着 TS 插件的 eslint 指令），
  // 与 dist 一样是生成物，不参与人工 lint。
  { ignores: ['dist/**', 'node_modules/**', 'src/bindings/**'] },
  js.configs.recommended,
  {
    files: ['src/**/*.js', '*.config.js'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: browserGlobals,
    },
    rules: {
      // 等号比较：存量代码 == 用得多，先 warn 不挡 CI，新代码慢慢收
      eqeqeq: 'warn',
      // 未使用变量大概率是删漏了一行逻辑，值得看一眼
      'no-unused-vars': ['warn', { args: 'none', caughtErrors: 'none' }],
      // async 回调里丢 await 是静默失败的重灾区
      'no-async-promise-executor': 'error',
      'require-atomic-updates': 'warn',
      // while(true) 是事件循环的合法写法（默认连 if 里的常量条件一起报）；
      // 其余「永真条件」类问题交给 review
      'no-constant-condition': ['error', { checkLoops: false }],
      // 存量代码有 4 处赋值后未读，改语义有风险，先暴露不阻断
      'no-useless-assignment': 'warn',
    },
  },
  // 测试文件允许更长断言链，其余同上
  {
    files: ['src/**/*.test.js'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: browserGlobals,
    },
  },
];
