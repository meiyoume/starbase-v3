/**
 * **透明悬浮 HUD**（Layer 2）。
 *
 * 它是一块**独立的、透明的、无边框**BrowserWindow，
 * 覆盖在视频层之上，承载全屏态的顶部片名条与底部控制条。
 *
 * 三条硬要求（对应旧项目的三个真机 bug）：
 *  ① **窗口态平时隐藏**：只在弹出菜单（倍速/画质/音轨/字幕）时瞬间贴合视频区浮出，
 *     所以窗口态永远不会有一条"压在视频上的栏"；
 *  ② **全屏态鼠标静止 2.5 秒后 `SW_HIDE` 彻底隐藏**：不是透明度变 0、不是移到屏幕外，
 *     是真的 ShowWindow(SW_HIDE) —— 0 遮罩、0 残条（验收会断言底部 48px 无残条）；
 *  ③ **进 HUD 不出现在 Alt+Tab**：`skipTaskbar` + Win32 侧补 TOOLWINDOW/NOACTIVATE。
 *
 * HUD 必须有**自己的**渲染进程（独立 html 入口），不能挂主界面的路由：
 * 主界面刷新/切页时 HUD 不能跟着白一下。
 */
import { BrowserWindow, type BrowserWindow as BW } from 'electron';
import { join } from 'node:path';
import type { PhysicalRect } from '../../shared/types';
import { physicalToPlain } from '../../shared/types';
import {
  SW_HIDE, SW_SHOWNOACTIVATE,
  configureVideoWindow, findWindowsByPid, setOwner, setWindowVisible,
} from '../win32/native-window';

export interface HudWindowOptions {
  /** dist/renderer 目录 */
  readonly rendererDir: string;
  /** 开发期用 dev server；生产用本地文件 */
  readonly devServerUrl?: string;
  readonly log?: (msg: string) => void;
}

export class HudWindow {
  private win: BW | null = null;
  private hwnd: bigint | null = null;
  private visible = false;
  private readonly opts: HudWindowOptions;
  private readonly log: (m: string) => void;

  constructor(opts: HudWindowOptions) {
    this.opts = opts;
    this.log = opts.log ?? (() => { /* silent */ });
  }

  isVisible(): boolean {
    return this.visible;
  }

  getHwnd(): bigint | null {
    return this.hwnd;
  }

  getWindow(): BW | null {
    return this.win;
  }

  /** 创建（不显示）。只创建一次。 */
  async create(parent: BW): Promise<boolean> {
    if (this.win && !this.win.isDestroyed()) return true;

    const win = new BrowserWindow({
      parent,
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      hasShadow: false,
      skipTaskbar: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      focusable: false,
      // HUD 不需要 DWM 阴影与圆角
      roundedCorners: false,
      webPreferences: {
        preload: join(__dirname, '..', '..', 'preload', 'hud-preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    });
    this.win = win;

    if (this.opts.devServerUrl) {
      await win.loadURL(this.opts.devServerUrl + '/hud/index.html');
    } else {
      await win.loadFile(join(this.opts.rendererDir, 'hud', 'index.html'));
    }

    // 拿 HWND 并配置成"工具窗口 + 不抢焦点"
    this.hwnd = this.resolveHudHwnd();
    if (this.hwnd) {
      configureVideoWindow(this.hwnd);
      this.log('[hud] hwnd=' + String(this.hwnd));
    } else {
      this.log('[hud] ⚠ 拿不到 HWND，HUD 的 SW_HIDE 会退化为 Electron hide()');
    }
    return true;
  }

  /**
   * 找到 HUD 自己的 HWND。
   *
   * 做法：枚举本进程所有顶层窗口，排除主窗口（和 mpv 不属于我们进程），
   * 取**面积最小且可见**的那个 —— HUD 是全屏大小的透明窗，但它刚创建时
   * 尺寸是初始值；更可靠的判据是**类名/标题**，这里用"排除法 + 尺寸接近 1x1 或
   * 与主窗口不同"来挑。若拿不准就返回 null（调用方退化到 Electron API）。
   */
  /**
   * 拿 HUD 自己的 HWND。
   *
   * **直接用 `win.getNativeWindowHandle()`**，不要靠"枚举本进程窗口再排除主窗口"去猜：
   *  · 枚举默认口径只含可见窗口，而 HUD 是 `show:false` 创建的 → 永远找不到；
   *  · 放开可见性后 Electron 自己还有若干隐藏的辅助顶层窗口，
   *    "挑最后一个"会挑错（实测拿到过 Chromium 的内部窗口）。
   * `getNativeWindowHandle()` 对隐藏窗口同样返回真实 HWND，精确无误。
   */
  private resolveHudHwnd(): bigint | null {
    if (!this.win || this.win.isDestroyed()) return null;
    return readHwndFromBuffer(this.win);
  }

  /** 把 HUD 摆到物理矩形（全屏整块屏 / 窗口态视频区） */
  place(rect: PhysicalRect): boolean {
    if (!this.win || this.win.isDestroyed()) return false;
    const p = physicalToPlain(rect);
    try {
      // Electron 侧也要同步（HUD 内容按 CSS 布局，需要正确的 DIP 尺寸）
      const scale = this.currentScale(rect);
      this.win.setBounds({
        x: Math.round(p.x / scale),
        y: Math.round(p.y / scale),
        width: Math.max(1, Math.round(p.width / scale)),
        height: Math.max(1, Math.round(p.height / scale)),
      });
    } catch { /* 某些时机 setBounds 会抛，忽略 */ }
    if (this.hwnd) {
      const { placeWindow } = require('../win32/native-window') as typeof import('../win32/native-window');
      /**
       * HUD 是 **Electron 自己的窗口** → 用 `asClientArea: true`。
       * 实测：Electron frame:false 窗口上 `SetWindowPos(w,h)` 的尺寸会被当成客户区，
       * 读 `GetClientRect` 正好等于请求值（一轮 0px 命中）；用窗口矩形口径会恒差一圈边框。
       */
      placeWindow(this.hwnd, rect, undefined, { asClientArea: true });
    }
    return true;
  }

  private currentScale(rect: PhysicalRect): number {
    try {
      const { screen } = require('electron') as typeof import('electron');
      const d = screen.getDisplayNearestPoint({ x: Math.round((rect.x + rect.width / 2) / 1), y: Math.round((rect.y + rect.height / 2) / 1) });
      return d && d.scaleFactor > 0 ? d.scaleFactor : 1;
    } catch { return 1; }
  }

  /**
   * 显隐。
   *
   * **隐藏必须用 `SW_HIDE`**：Electron 的 `win.hide()` 在透明窗口上偶尔留一帧残影，
   * 而验收要求"底部 48px 无任何常驻控制栏"，必须 0 残留。
   */
  setVisible(visible: boolean, opts: { activate?: boolean } = {}): void {
    if (!this.win || this.win.isDestroyed()) {
      this.visible = !!visible;
      return;
    }
    const want = !!visible;
    if (this.visible === want) {
      // 状态没变也要保证原生侧一致（可能被外部改过）
      if (want) { try { if (!this.win.isVisible()) this.win.showInactive(); } catch { /* */ } }
      if (this.hwnd) setWindowVisible(this.hwnd, want);
      return;
    }
    this.visible = want;
    try {
      if (want) {
        // Electron 侧先显示（让 Chromium 开始提交帧），再用 SW_SHOWNOACTIVATE 亮出来
        this.win.showInactive();
        if (this.hwnd) setWindowVisible(this.hwnd, true);
        void opts;
      } else {
        if (this.hwnd) setWindowVisible(this.hwnd, false);
        // 双保险：SW_HIDE 之后 Electron 也让它隐藏（保持两边状态一致）
        try { this.win.hide(); } catch { /* */ }
      }
    } catch (e) {
      this.log('[hud] setVisible 失败: ' + (e as Error).message);
    }
  }

  /**
   * 彻底隐藏（全屏 HUD 自动隐藏走这个）。
   *
   * 用 `SW_HIDE` 保证 0 像素残留；同时**要让 Electron 侧也认为它隐藏了**，
   * 否则下次 `showNoActivate()` 里 `isVisible()` 会是 true、跳过 `showInactive()`，
   * 窗口就再也显示不出来。
   */
  hideHard(): void {
    if (this.hwnd) setWindowVisible(this.hwnd, false);
    if (this.win && !this.win.isDestroyed()) {
      try { if (this.win.isVisible()) this.win.hide(); } catch { /* */ }
    }
    this.visible = false;
  }

  /**
   * 立刻显示但不抢焦点。
   *
   * ⚠ **必须先走 Electron 的 `showInactive()`，再补 `SW_SHOWNOACTIVATE`**。
   * 只调 Win32 的 `SW_SHOWNOACTIVATE` 不够：HUD 是以 `show: false` 创建的，
   * Electron/Chromium 侧仍认为窗口"没显示过"，合成器没为它提交帧 ——
   * 实测此时 `isWindowVisible()` 立刻返回 true，**但屏幕上什么都没有**
   * （表象是"全屏后控制条一直不出来"，而窗口状态却是可见的，极难定位）。
   * `showInactive()` 让 Chromium 走"显示但不激活"流程，之后 Win32 侧再兜一次。
   */
  showNoActivate(): void {
    if (!this.win || this.win.isDestroyed()) {
      this.visible = true;
      return;
    }
    try {
      if (!this.win.isVisible()) this.win.showInactive();
    } catch { /* */ }
    if (this.hwnd) setWindowVisible(this.hwnd, true);
    this.visible = true;
  }

  /** 把 HUD 的属主绑到 owner（mpv 或主窗口） */
  setOwnerTo(ownerHwnd: bigint): boolean {
    if (!this.hwnd) return false;
    const okSet = setOwner(this.hwnd, ownerHwnd);
    if (!okSet) this.log('[hud] setOwner 失败');
    return okSet;
  }

  /** 给 HUD 的渲染进程推消息 */
  send(channel: string, payload: unknown): void {
    if (!this.win || this.win.isDestroyed()) return;
    try { this.win.webContents.send(channel, payload); } catch { /* */ }
  }

  dispose(): void {
    if (this.hwnd) { try { setWindowVisible(this.hwnd, false); } catch { /* */ } }
    this.hwnd = null;
    if (this.win && !this.win.isDestroyed()) {
      try { this.win.destroy(); } catch { /* */ }
    }
    this.win = null;
    this.visible = false;
    void SW_SHOWNOACTIVATE;
    void SW_HIDE;
  }
}

/* ---------------- 工具 ---------------- */

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * 从 BrowserWindow 上读 HWND。
 *
 * Electron 33 提供 `win.getNativeWindowHandle()`（返回 Buffer）。
 * 64 位 Windows 上是 little-endian 8 字节指针。
 */
export function readHwndFromBuffer(win: BW): bigint | null {
  try {
    const buf = win.getNativeWindowHandle();
    if (!buf || buf.length < 4) return null;
    if (buf.length >= 8) return buf.readBigUInt64LE(0);
    return BigInt(buf.readUInt32LE(0));
  } catch { return null; }
}
