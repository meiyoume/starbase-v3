/**
 * **央视内嵌视图的独立 preload**（极简、只做一件事：把双击送出来）。
 *
 * 为什么不用注入脚本里的 `console.log` 哨兵（上一轮的做法，真机证明不可靠）：
 *  ① 真实官网脚本会重写 `console.log`（统计/埋点库很常见），哨兵直接消失；
 *  ② 页面可以 `stopPropagation()` 掉 `dblclick`，注入脚本的监听就收不到；
 *  ③ 央视播放器对 `mousedown` 调 `preventDefault()` 时，Chromium
 *     **根本不会合成 `dblclick`** —— 这一条最致命，实测必现。
 *
 * 所以这里改走**三通道**：
 *  · 通道一：捕获阶段听 `dblclick`（正常情况）；
 *  · 通道二：自己判定「两次 `pointerdown` 间隔 ≤ 350ms 且位移 ≤ 10px」；
 *  · 通道三：同规则判定 `mouseup`。
 * 后两条不依赖浏览器是否合成 `dblclick`，兜住 `preventDefault` 的情况。
 *
 * 三条都用 `ipcRenderer.send('cctv:dblclick')` 直送主进程 ——
 * 沙箱里 preload 仍有 `ipcRenderer`，而页面脚本拿不到，不受任何页面代码影响。
 *
 * ⚠ 这个文件必须保持**零本地 import**：sandbox preload 只能 require `electron`。
 * ⚠ 主进程的 tsconfig 没有 DOM 库，这里用最小本地类型，不改全局 lib
 *   （给 main 加 DOM 会把 `setTimeout` 的返回类型从 `Timeout` 变成 `number`，
 *   波及整个主进程已有代码）。
 */
import { ipcRenderer } from 'electron';

/**
 * **Flash 探测禁用**（真正在 `document_start` 时机执行）。
 *
 * 真机根因（`npm run verify:real` 的央视出画断言实测）：央视直播页把
 * `window.isFlashPlayer` 判成 `true`（Electron 不带 Flash），于是走 Flash 分支，
 * **不初始化 MSE** —— `video` 永远 `readyState=0 / networkState=0 / videoWidth=0`，
 * 而 m3u8 与 `.ts` 请求全是 200（分片在下、播放器不解），
 * 页面上还会显示「由于播出安排变更，暂不支持播放该时段内容」。
 *
 * ⚠ 事后从主进程改 `window.isFlashPlayer` **无效**（分支早已选完）。
 * preload 在**页面任何脚本之前**运行，这里改才是真的改在前面。
 */
(() => {
  try {
    /** 传统 Flash 探测三件套伪装成"没有" */
    try {
      Object.defineProperty(navigator, 'mimeTypes', {
        get: () => ({ length: 0, item: () => null, namedItem: () => null }),
        configurable: true,
      });
    } catch { /* */ }
    try {
      Object.defineProperty(navigator, 'plugins', {
        get: () => ({ length: 0, item: () => null, namedItem: () => null }),
        configurable: true,
      });
    } catch { /* */ }
    /**
     * 页面自己读的全局变量：getter 恒返回 false + setter 吞掉写入。
     *
     * ⚠ **不能用 `value: false, writable: true`**（v3.2.0 真机实锤）：
     * 那样页面脚本一句 `window.isFlashPlayer = true` 就改回去了 ——
     * 实测 `__sbxFlashKilled === true`（preload 确实执行了）
     * 但 `isFlashPlayer === true`（被页面覆盖），于是照样走 Flash 分支。
     * getter + 空 setter 才真的改不动。
     */
    for (const name of ['isFlashPlayer', 'isFlashPlayerForLive', 'hasFlashPlayer', 'hasFlash']) {
      try {
        Object.defineProperty(globalThis, name, {
          get: () => false,
          set: () => { /* 吞掉页面写入，绝不让它变回 true */ },
          configurable: true,
        });
      } catch { /* */ }
    }
    (globalThis as unknown as { __sbxFlashKilled?: boolean }).__sbxFlashKilled = true;
  } catch { /* 忽略 */ }
})();

const WINDOW_MS = 350;
const MOVE_TOLERANCE_PX = 10;

/** 只声明真正用到的 DOM 形状 */
interface MinimalMouseEvent {
  readonly target: unknown;
  readonly button: number;
  readonly pointerType?: string;
  readonly clientX: number;
  readonly clientY: number;
}
interface MinimalEventTarget {
  addEventListener(type: string, cb: (e: MinimalMouseEvent) => void, capture?: boolean): void;
}

const g = globalThis as unknown as MinimalEventTarget;

let lastDownAt = 0;
let lastDownX = 0;
let lastDownY = 0;
let lastUpAt = 0;
let lastUpX = 0;
let lastUpY = 0;
/** 已经合成过一次，抑制随后同一次物理双击的其它通道重复上报 */
let suppressUntil = 0;

function emitDouble(): void {
  try { ipcRenderer.send('cctv:dblclick'); } catch { /* 主进程可能正在退出 */ }
}

function isControlTarget(t: unknown): boolean {
  const el = t as { closest?: (sel: string) => unknown } | null;
  if (!el || typeof el.closest !== 'function') return false;
  try {
    /** 播放器自己的按钮/输入框上的双击不抢（画质菜单、音量条等） */
    return !!el.closest('button,a,input,select,textarea,[role="button"],[contenteditable="true"]');
  } catch {
    return false;
  }
}

function near(ax: number, ay: number, bx: number, by: number): boolean {
  const dx = ax - bx;
  const dy = ay - by;
  return dx * dx + dy * dy <= MOVE_TOLERANCE_PX * MOVE_TOLERANCE_PX;
}

/* ---------------- 通道一：原生 dblclick ---------------- */
g.addEventListener('dblclick', (e) => {
  if (isControlTarget(e.target)) return;
  const now = Date.now();
  if (now < suppressUntil) return;        // 其它通道已经报过
  suppressUntil = now + WINDOW_MS;
  emitDouble();
}, true);

/* ---------------- 通道二：两次 pointerdown 自行合成 ---------------- */
g.addEventListener('pointerdown', (e) => {
  /** 只认主键；右键菜单与中键不该触发全屏切换 */
  if (e.button !== 0 && e.pointerType === 'mouse') return;
  if (isControlTarget(e.target)) { lastDownAt = 0; return; }

  const now = Date.now();
  if (lastDownAt > 0 && now - lastDownAt <= WINDOW_MS
      && near(e.clientX, e.clientY, lastDownX, lastDownY)) {
    lastDownAt = 0;
    suppressUntil = now + WINDOW_MS;
    emitDouble();
    return;
  }
  lastDownAt = now;
  lastDownX = e.clientX;
  lastDownY = e.clientY;
}, true);

/* ---------------- 通道三：两次 mouseup 自行合成（最后兜底） ---------------- */
g.addEventListener('mouseup', (e) => {
  if (e.button !== 0) return;
  if (isControlTarget(e.target)) { lastUpAt = 0; return; }
  const now = Date.now();
  if (now < suppressUntil) return;
  if (lastUpAt > 0 && now - lastUpAt <= WINDOW_MS
      && near(e.clientX, e.clientY, lastUpX, lastUpY)) {
    lastUpAt = 0;
    suppressUntil = now + WINDOW_MS;
    emitDouble();
    return;
  }
  lastUpAt = now;
  lastUpX = e.clientX;
  lastUpY = e.clientY;
}, true);
