import React from 'react';
import { createRoot } from 'react-dom/client';
import '../styles.css';
import { ErrorBoundary } from '../common/ErrorBoundary';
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
    <ErrorBoundary scope="app">
      <App />
    </ErrorBoundary>
  </React.StrictMode>,
);

/**
 * **首帧就绪 → 撤骨架 → 通知主进程显示窗口**（v4.0.2；v4.2.1 加兜底）。
 *
 * 双 `requestAnimationFrame`：第一帧用于 React 提交 DOM，第二帧确保
 * 浏览器已经把它画到屏幕上。撤掉启动骨架后，窗口才被 show —— 用户
 * 看到的永远是完整的发现大厅。
 *
 * ⚠ **不能只靠 rAF**（v4.2.1，真机烟雾抓到）：窗口在
 * `STARBASE_HIDE_WINDOWS=1` 下从未 `show()`，Chromium 不会为不可见窗口
 * 提交合成帧 → **rAF 回调永远不触发**，于是骨架一直盖在大厅上
 * （DOM 已经渲染了 690 个节点，但用户/验收看到的是那块白底骨架）。
 * 同一个原因还会让 `ui:ready` 发不出去，主进程只能靠 1200ms 兜底亮窗。
 *
 * 所以这里两条路：rAF 正常路径 + **200ms 定时器兜底**（只跑一次）。
 */
const splash = document.getElementById('boot-splash');
let firstFrameDone = false;
function markFirstFrame(): void {
  if (firstFrameDone) return;
  firstFrameDone = true;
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
}
requestAnimationFrame(() => {
  requestAnimationFrame(markFirstFrame);
});
/** 不可见窗口没有合成帧 → rAF 不会被调；这条保证骨架一定会撤 */
setTimeout(markFirstFrame, 200);
