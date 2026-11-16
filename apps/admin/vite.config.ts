import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath, URL } from 'node:url';

/**
 * 解析挂载路径。
 *
 * 为什么需要这个函数：在 Windows 的 Git Bash 里直接 `ADMIN_BASE=/admin vite build`，
 * MSYS 会把看起来像 Unix 绝对路径的值**改写成 Windows 路径**
 * （实测 /admin → D:/Git/admin）。结果是打包产物里资源引用变成
 * `/WorkBuddy/.../admin/assets/index-xxx.js`，部署上去必然白屏，
 * 而且构建过程一声不响——这是最贵的失败方式。
 *
 * 所以这里不做「尽力猜测」，而是**遇到不可信的值直接抛错**：
 * 一个立刻可见的构建失败，远比一个线上白屏便宜。
 */
function resolveBase(): string {
  const raw = process.env.ADMIN_BASE?.trim();
  if (!raw) return '/';

  // 反斜杠统一成斜杠，便于下面统一判断
  const normalized = raw.replace(/\\/g, '/');

  const looksLikeWindowsPath = /^[a-zA-Z]:\//.test(normalized);
  const looksMangled = normalized === '/' || normalized.endsWith('/Git/admin') || looksLikeWindowsPath;

  if (!normalized.startsWith('/') || looksMangled) {
    throw new Error(
      [
        `ADMIN_BASE 的值不可信：收到 "${raw}"，期望形如 "/admin"。`,
        '在 Windows 的 Git Bash / MSYS 环境下，环境变量里的 "/admin" 会被自动转成 Windows 路径。',
        '请改用：',
        '  MSYS_NO_PATHCONV=1 ADMIN_BASE=/admin npx vite build',
        '（Linux / Docker 里没有这个问题，直接传 /admin 即可）',
      ].join('\n'),
    );
  }

  // 去掉尾斜杠：vite 的 base 语义里 '/admin/' 与 '/admin' 等价，但拼 URL 时前者会双斜杠
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : '/';
}

/**
 * 后台管理端是独立应用，不是前台的子路由：
 * - 独立端口（5174），生产挂在 /admin 下（ADMIN_BASE 可覆盖）
 * - 不带 Tailwind：样式全部由 antd 的 Design Token 承担，
 *   两套原子类体系混在一起迟早会互相踩（尤其是 reset 与 body 背景）
 */
export default defineConfig({
  base: resolveBase(),
  plugins: [react()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
      '@yankdrop/shared': fileURLToPath(
        new URL('../../packages/shared/src/index.ts', import.meta.url),
      ),
    },
  },
  server: {
    port: 5174,
    strictPort: false,
    host: true,
    proxy: {
      // 与前台同样走代理：避免 CORS，也让后台接口的 requestId 日志对得上
      // target 可覆盖：跑截图/联调时常与默认 8787 端口上的实例并行
      '/api': {
        target: process.env.ADMIN_API_TARGET ?? 'http://localhost:8787',
        changeOrigin: true,
        xfwd: true,
      },
    },
  },
  build: {
    target: 'es2022',
    sourcemap: true,
    /**
     * antd 打进单独一块会有 ~1.1 MB（gzip 后 ~352 KB）。
     * 这个量级对后台是可接受的：只有运维会进入、进站后长期停留、
     * 且这块内容在发版前会被浏览器一直缓存。
     * 把告警阈值调到实际大小之上，是为了让**新出现的**超限能被看见——
     * 常年挂着一条已知的超限警告，等于训练所有人忽略这个信号。
     */
    chunkSizeWarningLimit: 1200,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined;
          // antd 与 rc-* 单独切块：与业务代码分开后，改业务逻辑不会让这 1 MB 失效重下
          if (/[\\/](react|react-dom|react-router-dom|scheduler)[\\/]/.test(id)) return 'react';
          if (/[\\/](antd|@ant-design|@rc-component|rc-)/.test(id)) return 'antd';
          return undefined;
        },
      },
    },
  },
});
