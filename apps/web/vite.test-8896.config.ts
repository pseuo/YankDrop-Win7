/**
 * 临时 vite 配置：把 /api 与 /ws 代理指到测试用的 API 实例（8896）。
 *
 * 为什么需要它：`lib/relay-uploader.ts` 的 `putPart` 必须用裸 `fetch` 发
 * `Uint8Array`（api 封装只发 JSON），因此它走的是**同源 + vite 代理**，
 * 不受 `VITE_API_BASE_URL` 影响。主配置里的代理硬编码 8787（用户自己的开发服务），
 * 不覆盖就会把请求送到别的实例上，表现为「注册成功但立刻登录 401」
 * 或「建单成功、传第一片 404」。
 *
 * ⚠️ 不要用 `mergeConfig` 覆盖 proxy：它对嵌套对象做的是**浅合并**，
 *     基础配置里的 `proxy` 整个键会把这里的覆盖掉（实测代理仍指向 8787）。
 *     所以这里独立声明全部字段，不继承 base 的 server 段。
 *
 * 这个文件不参与构建，只给 scripts/public-lock-prompt-ui.mjs 用。
 */
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { fileURLToPath, URL } from 'node:url';

const API_TARGET = process.env.YD_TEST_API ?? 'http://127.0.0.1:8896';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
      '@yankdrop/shared': fileURLToPath(
        new URL('../../packages/shared/src/index.ts', import.meta.url),
      ),
    },
  },
  server: {
    port: 5199,
    strictPort: true,
    host: true,
    allowedHosts: true,
    proxy: {
      '/api': { target: API_TARGET, changeOrigin: true, xfwd: true },
      '/ws': {
        target: API_TARGET.replace(/^http/, 'ws'),
        ws: true,
        xfwd: true,
      },
    },
  },
  build: {
    target: 'es2022',
    sourcemap: true,
  },
});
