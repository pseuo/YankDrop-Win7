import { defineConfig } from 'vite';

// Wails 生产构建把前端产物嵌入 Go 二进制；dev 时走 wails.yaml 里的 dev server。
// base 用相对路径，保证 embed 后从 / 提供资源也能正确加载。
export default defineConfig({
  base: '/',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    // 单文件资源，便于 embed
    assetsInlineLimit: 100000000,
    cssCodeSplit: false,
    rollupOptions: {
      output: {
        entryFileNames: 'app.js',
        assetFileNames: (info) => info.name?.endsWith('.css') ? 'style.css' : 'assets/[name][extname]',
      },
    },
  },
  server: {
    port: 5173,
    strictPort: false,
  },
});
