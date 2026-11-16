import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { fileURLToPath, URL } from 'node:url';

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
    port: 5173,
    strictPort: false,
    // 局域网房间的前提：手机等其它设备必须能访问到本机开发服务器，
    // 默认只监听 localhost 会让二维码里的内网地址完全打不开。
    host: true,
    // 允许通过内网 IP / 自定义隧道域名访问（WebRTC 需要安全上下文或 localhost）
    allowedHosts: true,
    proxy: {
      // 开发期走代理，避免 CORS / Cookie 跨站问题
      // xfwd: 让代理带上 X-Forwarded-For，否则 API 会把所有访客都看成 127.0.0.1，
      // 局域网房间的同网判定在开发环境就直接失效了。
      '/api': { target: 'http://localhost:8787', changeOrigin: true, xfwd: true },
      '/ws': { target: 'ws://localhost:8787', ws: true, xfwd: true },
    },
  },
  build: {
    target: 'es2022',
    sourcemap: true,
    rollupOptions: {
      output: {
        // Vite 8 / rolldown 只接受函数式 manualChunks（对象式已被移除）
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined;
          if (/[\\/](react|react-dom|react-router-dom|scheduler)[\\/]/.test(id)) return 'react';
          if (id.includes('@tanstack/react-query')) return 'query';
          return undefined;
        },
      },
    },
  },
});
