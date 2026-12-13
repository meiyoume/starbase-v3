import React from 'react';
import { createRoot } from 'react-dom/client';
import '../styles.css';
import { App } from './App';

/**
 * 主题必须在**首帧之前**落到 `<html data-theme>`。
 * 否则会先闪一帧另一套配色（浅色很亮，深色很暗，闪一下非常明显）。
 *
 * 缺省 **light（白天白）** —— 与 App.tsx 的 useState 初值保持一致。
 * 只有用户**显式选过深色**（localStorage 里存的是 `'dark'`）才进深色。
 */
try {
  const saved = window.localStorage.getItem('starbase.theme');
  document.documentElement.dataset.theme = saved === 'dark' ? 'dark' : 'light';
} catch { /* 拿不到 localStorage 时用默认浅色 */ }

const el = document.getElementById('root');
if (!el) throw new Error('找不到 #root');
createRoot(el).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);

/**
 * **首帧就绪 → 撤骨架 → 通知主进程显示窗口**（v4.0.2）。
 *
 * 双 `requestAnimationFrame`：第一帧用于 React 提交 DOM，第二帧确保
 * 浏览器已经把它画到屏幕上。撤掉启动骨架后，窗口才被 show —— 用户
 * 看到的永远是完整的发现大厅。
 */
const splash = document.getElementById('boot-splash');
requestAnimationFrame(() => {
  requestAnimationFrame(() => {
    /** 验收探针（`performance.getEntriesByName('sbx:firstframe')`） */
    try { performance.mark('sbx:firstframe'); } catch { /* */ }
    if (splash) {
      splash.dataset.gone = 'true';
      setTimeout(() => { try { splash.remove(); } catch { /* */ } }, 220);
    }
    try {
      performance.mark('sbx:uiready');
      void window.star?.invoke?.('ui:ready');
    } catch { /* 主进程没起来时静默（1.2s 兜底会亮窗） */ }
  });
});
