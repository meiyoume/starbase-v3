import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';

/**
 * 双入口构建：主界面（app）与透明 HUD（hud）。
 *
 * HUD 是独立的 HTML 入口 —— 它必须能单独加载（透明背景、无框架 UI），
 * 不能挂在主界面里当路由，否则主窗口一刷新 HUD 就白了。
 */
export default defineConfig({
  root: resolve(__dirname, 'src/renderer'),
  base: './',
  plugins: [react()],
  resolve: {
    alias: {
      '@shared': resolve(__dirname, 'src/shared'),
    },
  },
  build: {
    outDir: resolve(__dirname, 'dist/renderer'),
    emptyOutDir: true,
    rollupOptions: {
      input: {
        app: resolve(__dirname, 'src/renderer/app/index.html'),
        hud: resolve(__dirname, 'src/renderer/hud/index.html'),
      },
    },
  },
  server: { port: 5199, strictPort: true },
});
