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
import { APP_SCHEME } from '../../shared/app-paths';
import {
  HIDE_WINDOWS,
  SW_HIDE, SW_SHOWNOACTIVATE,
  configureVideoWindow, findWindowsByPid, isWindowVisible, setNoActivate, setOwner, setWindowVisible, stripDwmChrome,
} from '../win32/native-window';
import { pickDisplayForPhysical } from '../win32/geometry';

export interface HudWindowOptions {
  /** dist/renderer 目录 */
  readonly rendererDir: string;
  /** 开发期用 dev server；生产用本地文件 */
  readonly devServerUrl?: string;
  readonly log?: (msg: string) => void;
  /**
   * **HUD 层的键盘输入出口**（第二层输入收口）。
   *
   * 全屏时鼠标焦点可能落在 HUD 的底部控制条上（它要可点），
   * 这时按 Esc 的事件**只有 HUD 的 webContents 收得到**。
   * 不接这一层，用户在 HUD 上按 Esc 就一点反应都没有。
   */
  readonly onKey?: (input: { key: string; type: string }) => void;
  /** HUD 上双击画面 → 切换全屏 */
  readonly onToggleFullscreen?: () => void;
}

export class HudWindow {
  private win: BW | null = null;
  private hwnd: bigint | null = null;
  private visible = false;
  private typingFocusable = false;
  private readonly opts: HudWindowOptions;
  private readonly log: (m: string) => void;

  constructor(opts: HudWindowOptions) {
    this.opts = opts;
    this.log = opts.log ?? (() => { /* silent */ });
  }

  isVisible(): boolean {
    return this.visible;
  }

  private silentActivating = false;
  /** 帧源只需激活一次；重复 showInactive/hide 会在验收点击中途打断输入（双击被拉开成两次单击） */
  private silentActivated = false;

  /** 静默验收：从未 show 过的隐藏窗 Chromium 不激活帧源；透明窗离屏空激活 120ms 后藏回 */
  activateSilentFrames(): void {
    if (!HIDE_WINDOWS || !this.win || this.win.isDestroyed() || this.silentActivating || this.silentActivated) return;
    const win = this.win;
    this.silentActivating = true;
    void (async () => {
      try {
        win.setOpacity(0);
        win.showInactive();
        await new Promise((r) => setTimeout(r, 120));
        win.hide();
        win.setOpacity(1);
        this.silentActivated = true;
      } catch { /* 忽略 */ }
      finally { this.silentActivating = false; }
    })();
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
      /**
       * ⚠ **静默验收模式绝不设 parent**（v4.2.2 真机白框根因）。
       *
       * `new BrowserWindow({ parent })` 会走 `SetWindowLongPtr(GWLP_HWNDPARENT)`
       * 建立 owner 链。而 Win32 的语义是：**owner 未显示时，系统会在子窗
       * 第一次被创建/激活时把 owner 一起亮出来**。静默模式里主窗是
       * `show:false` 且从未 show 过，于是建 HUD 这一下就把
       * 1360×860 的纯白主窗拽上了屏（用户实测截图）。
       *
       * 静默模式只验逻辑显隐状态机与离屏几何，不需要真实 owner 链。
       */
      ...(HIDE_WINDOWS ? {} : { parent }),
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
      /**
       * **Win11 会给无边框透明窗强加一圈系统外框**（圆角 + 1px 边 + 投影）。
       * 对不透明窗口那是"精致"，对整块透明 HUD 就是**浮在视频上的灰框**。
       * Electron 侧能关的都关掉，剩下的圆角/边框色由 `stripDwmChrome()` 走 DWM 关。
       */
      roundedCorners: false,
      thickFrame: false,
      webPreferences: {
        preload: join(__dirname, '..', '..', 'preload', 'hud-preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    });
    this.win = win;

    /**
     * **HUD 层的键盘输入收口**（主进程侧，比渲染层 DOM 更稳）。
     *
     * 为什么必须在主进程听：HUD 底部控制条上有按钮，焦点可能在按钮上；
     * 渲染层的 `keydown` 会被按钮的默认行为/焦点停靠吃掉。
     * `before-input-event` 在**事件到达页面之前**触发，收得到全部按键。
     */
    win.webContents.on('before-input-event', (e, input) => {
      if (input.type !== 'keyDown') return;
      const key = input.key;
      /** Alt/Ctrl 组合键不拦（留给系统快捷键） */
      if (input.alt || input.control || input.meta) return;
      const norm = key === 'Esc' ? 'Escape' : key;
      /** 正在字幕搜索框内输入时放行除 Escape 外的全部按键，防止空格/f/m/方向键被快捷键劫持 */
      if (this.typingFocusable && norm !== 'Escape') return;
      const interesting = ['Escape', 'f', 'F', ' ', 'm', 'M',
        'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'];
      if (!interesting.includes(norm)) return;
      e.preventDefault();
      try { this.opts.onKey?.({ key: norm, type: 'keyDown' }); } catch { /* */ }
    });
    /**
     * HUD 上的双击 → 切换全屏。
     *
     * 全屏时 HUD 覆盖整块屏（除底部控制条外都是透明的），
     * 用户在画面上双击时事件其实落在 HUD 上 —— 这是"双击退不出全屏"的
     * 另一半原因：mpv 在 HUD 之下，收不到这次双击。
     *
     * 实现：注入一段**只绑一次**的监听，双击非控制条区域时调 preload 暴露的
     * `sbxToggleFullscreen()`（HUD preload 里通过 IPC 回到主进程）。
     * 用 `did-finish-load` 而不是在 create 时同步执行，是因为此时页面还没文档。
     */
    win.webContents.on('did-finish-load', () => {
      /** 先按当前权威状态补推一次可见性/全屏/状态（见 onLoaded 注释） */
      try { this.onLoaded?.(); } catch { /* 补偿失败不影响加载 */ }
      void win.webContents.executeJavaScript(`
        (() => {
          if (window.__sbxDblBound) return;
          window.__sbxDblBound = true;
          document.addEventListener('dblclick', function (e) {
            var t = e.target;
            /**
             * 控制条与控件上的双击不算画面双击：
             * HUD 的可见部分是 .hud-top（顶栏）/ .hud-bottom（底部控制条）
             * 和 .hud-menu（弹出菜单），其余全是透明区域 = 视频画面。
             * 排除它们，避免用户双击「退出全屏」按钮时又被切回全屏（抖动）。
             */
            if (t && t.closest && t.closest('.hud-top, .hud-bottom, .hud-menu, [data-role="hud-hit-layer"], button, input, select, textarea, [role="button"]')) return;
            try { window.sbxToggleFullscreen && window.sbxToggleFullscreen(); } catch (_) {}
          }, true);
        })();
      `, true).catch(() => { /* HUD 可能还没准备好 */ });
    });

    if (this.opts.devServerUrl) {
      await win.loadURL(this.opts.devServerUrl + '/hud/index.html');
    } else {
      /**
       * **生产态也走 `star://` 自定义协议**（v4.2.5 真机修复）。
       *
       * 旧实现 `loadFile()` 走 `file://`，而 Vite 产物是
       * `<script type="module" crossorigin>` —— Chromium 对 `file://` 的
       * ES module 按 CORS 规则拒绝执行，页面只剩一个空的 `<div id=root>`；
       * 全屏 HUD 的点击层/控制条全部消失（真机：全屏后点画面没反应）。
       * 主窗本来就走 `star://app/...`，HUD 用同一个协议即可正常执行模块脚本。
       */
      await win.loadURL(`${APP_SCHEME}://hud/hud/index.html`);
    }

    // 拿 HWND 并配置成"工具窗口 + 不抢焦点"
    this.hwnd = this.resolveHudHwnd();
    if (this.hwnd) {
      configureVideoWindow(this.hwnd);
      /**
       * **再补一次 DWM 剥离**（并且每次显示前都会补，见 `showNoActivate`）。
       * Win11 在窗口**首次真正显示**时会重新计算一次非客户区，
       * 只在创建后设一遍，某些机器上仍会描出圆角边。
       */
      stripDwmChrome(this.hwnd);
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
      // Electron 侧也要同步（HUD 内容按 CSS 布局，优先走 screenToDipRect 精确处理混 DPI 多屏）
      const { screen } = require('electron') as typeof import('electron');
      let dipBounds: { x: number; y: number; width: number; height: number } | null = null;
      if (typeof screen?.screenToDipRect === 'function') {
        try {
          dipBounds = screen.screenToDipRect(this.win, {
            x: Math.round(p.x),
            y: Math.round(p.y),
            width: Math.max(1, Math.round(p.width)),
            height: Math.max(1, Math.round(p.height)),
          });
        } catch { dipBounds = null; }
      }
      if (dipBounds && dipBounds.width > 0 && dipBounds.height > 0) {
        this.win.setBounds(dipBounds);
      } else {
        const scale = this.currentScale(rect);
        this.win.setBounds({
          x: Math.round(p.x / scale),
          y: Math.round(p.y / scale),
          width: Math.max(1, Math.round(p.width / scale)),
          height: Math.max(1, Math.round(p.height / scale)),
        });
      }
    } catch { /* 某些时机 setBounds 会抛，忽略 */ }
    if (this.hwnd) {
      const { placeWindow } = require('../win32/native-window') as typeof import('../win32/native-window');
      /**
       * HUD 是 **Electron 自己的窗口** → 用 `asClientArea: true`。
       * 实测：Electron frame:false 窗口上 `SetWindowPos(w,h)` 的尺寸会被当成客户区，
       * 读 `GetClientRect` 正好等于请求值（一轮 0px 命中）；用窗口矩形口径会恒差一圈边框。
       *
       * **`show: false` 是硬要求**（见 `PlaceOptions.show` 的说明）：
       * `place()` 会在每次 `layoutHud()` 时被调用，带 `SWP_SHOWWINDOW` 就等于
       * "每次重排都把 HUD 显示出来"，窗口态会出现一整块不透明黑块压住视频区与底栏。
       * 可见性只由 `setVisible()` / `hideHard()` / `showNoActivate()` 控制。
       */
      placeWindow(this.hwnd, rect, undefined, { asClientArea: true, show: false });
    }
    return true;
  }

  private currentScale(rect: PhysicalRect): number {
    try {
      const { screen } = require('electron') as typeof import('electron');
      const all = typeof screen?.getAllDisplays === 'function' ? screen.getAllDisplays() : [];
      const picked = pickDisplayForPhysical(rect, all.map((d) => ({
        id: d.id, bounds: d.bounds, scaleFactor: d.scaleFactor,
      })));
      if (picked && picked.scaleFactor > 0) return picked.scaleFactor;
      const primary = screen?.getPrimaryDisplay?.();
      return primary && primary.scaleFactor > 0 ? primary.scaleFactor : 1;
    } catch { return 1; }
  }

  /**
   * **唤醒补偿回调**（v4.2.0）。
   *
   * `evt:state` 现在只发给可见的 HUD（见 `ipc.ts` 的 `both()`）——
   * 隐藏期间一条都不发，省掉 4Hz × 隐藏窗口的 IPC 序列化与重渲染。
   * 代价是 HUD 刚亮起来的那一帧还挂着旧状态，所以显示瞬间要**补推一份**。
   * 由 `main.ts` 接线到 `pushState(ctx)`。
   */
  onShown: (() => void) | null = null;
  /**
   * **页面加载完成补偿**（v4.2.5）：HUD 窗口创建/导航比全屏信号晚时，
   * 早期 `evt:hudVisible/fullscreen` 会落在 preload 订阅之前而丢失，
   * HUD 就永远以为自己不可见（真机：全屏后控制条整块不出来）。
   * 加载完成时由主进程按**当前权威状态**补推一次。
   */
  onLoaded: (() => void) | null = null;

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
      // 状态没变也要保证原生侧一致（但正在输入打字且已可见时绝不再发 SW_SHOWNOACTIVATE 打断输入法焦点）
      if (want) {
        try {
          const wasEL = this.win.isVisible();
          if (this.typingFocusable && wasEL) return;
          /** v4.2.2：静默验收**绝不**调 showInactive（会把隐藏窗硬拽上屏成白板） */
          if (!wasEL && !HIDE_WINDOWS) this.win.showInactive();
          const elAfter = this.win.isVisible();
          if (this.hwnd && !HIDE_WINDOWS) setWindowVisible(this.hwnd, true);
          const winVis = this.hwnd ? isWindowVisible(this.hwnd) : null;
          if (wasEL !== elAfter || !winVis) {
            this.log(`[hud] setVisible(keep,true) electron ${wasEL}→${elAfter} win32Visible=${winVis}`);
          }
        } catch (e) { this.log('[hud] setVisible(keep) 失败: ' + (e as Error).message); }
      } else if (this.hwnd) setWindowVisible(this.hwnd, want);
      return;
    }
    this.visible = want;
    try {
      if (want) {
        /**
         * Electron 侧先显示（让 Chromium 开始提交帧），再用 SW_SHOWNOACTIVATE 亮出来。
         *
         * v4.2.2：**静默模式跳过 `showInactive`**。那个调用会让系统把
         * `show: false` 创建的隐藏窗真正上屏（用户实测看到 1360×860 纯白空窗）。
         * 静默验收只验逻辑可见态与离屏布局，不需要真的合成上屏。
         */
        const wasEL = this.win.isVisible();
        if (!HIDE_WINDOWS) this.win.showInactive();
        const elAfter = this.win.isVisible();
        if (this.hwnd && !HIDE_WINDOWS) setWindowVisible(this.hwnd, true);
        const winVis = this.hwnd ? isWindowVisible(this.hwnd) : null;
        this.log(`[hud] setVisible(true) electron ${wasEL}→${elAfter} win32Visible=${winVis} silent=${HIDE_WINDOWS}`);
        /** 亮起来立刻补推最新状态（隐藏期间 `evt:state` 是被丢弃的） */
        try { this.onShown?.(); } catch { /* 补偿失败不影响显示 */ }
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
    const wasVisible = this.visible;
    if (!this.win || this.win.isDestroyed()) {
      this.visible = true;
      return;
    }
    /** v4.2.2：静默模式下只更新逻辑可见态，绝不向屏幕闪出 HUD */
    if (HIDE_WINDOWS) {
      this.visible = true;
      try { this.onShown?.(); } catch { /* */ }
      return;
    }
    try {
      if (!this.win.isVisible()) this.win.showInactive();
    } catch { /* */ }
    if (this.hwnd) {
      /** 显示时再剥一次：Win11 在窗口首次真正显示时会重算非客户区 */
      stripDwmChrome(this.hwnd);
      setWindowVisible(this.hwnd, true);
    }
    this.visible = true;
    /** 隐藏→显示瞬时补推权威状态（避免 showNoActivate 绕过 setVisible 导致旧画面停留） */
    if (!wasVisible) {
      try { this.onShown?.(); } catch { /* 补偿失败不影响显示 */ }
    }
  }

  /** 把 HUD 的属主绑到 owner（mpv 或主窗口） */
  setOwnerTo(ownerHwnd: bigint): boolean {
    if (!this.hwnd) return false;
    /**
     * ⚠ 静默验收跳过（v4.2.2）：Win32 的 owner 链会在 owner 可见时连带
     * 显示 owner 自身。静默模式主窗从不 show，也不该为验收去建这条链。
     */
    if (HIDE_WINDOWS) return true;
    const okSet = setOwner(this.hwnd, ownerHwnd);
    if (!okSet) this.log('[hud] setOwner 失败');
    return okSet;
  }

  /**
   * **临时把 HUD 变成可聚焦窗口**（v4.2.1）。
   *
   * 全屏态的字幕搜索框画在 HUD 上，而 HUD 平时是 `focusable: false` +
   * `WS_EX_NOACTIVATE` —— 鼠标点得进，键盘（含中文输入法）一个键也进不去。
   *
   * `on = true`  → `setFocusable(true)` + `focus()` + 去掉 NOACTIVATE
   * `on = false` → 立刻恢复 `focusable: false` + 重新补 NOACTIVATE
   *
   * ⚠ 恢复这一步**不能省**：HUD 一旦长期可聚焦，就会抢走用户点其他软件的
   * 点击（"点哪都没反应"），这正是它当初被设成不可聚焦的原因。
   *
   * 返回 HUD 当前是否处于可聚焦态（验收可断言）。
   */
  isTypingFocusable(): boolean {
    return this.typingFocusable;
  }

  setTypingFocusable(on: boolean): boolean {
    if (!this.win || this.win.isDestroyed()) return false;
    const want = !!on;
    /** 幂等守卫：已是目标状态时直接返回，根治 typingFocus=off 双发刷屏与多余 blur() */
    if (this.typingFocusable === want) return want;
    const hwnd = this.hwnd;
    try {
      this.typingFocusable = want;
      /**
       * **顺序不能反**：开启时先摘 `WS_EX_NOACTIVATE` → 再 `setFocusable(true)` → 最后 `focus()`，
       * 不调 `setWindowVisible(hwnd, true)`（SW_SHOWNOACTIVATE 会抑制激活导致打不了字）。
       */
      if (want && hwnd) { try { setNoActivate(hwnd, false); } catch { /* */ } }
      this.win.setFocusable(!!on);
      if (want) {
        /** v4.2.2：静默模式不亮窗、不 focus（会把隐藏窗拽上屏并抢前台） */
        if (!HIDE_WINDOWS) {
          try { if (!this.win.isVisible()) this.win.show(); } catch { /* */ }
          try { this.win.focus(); } catch { /* */ }
          try { this.win.webContents.focus(); } catch { /* */ }
        }
      } else {
        try { this.win.blur(); } catch { /* */ }
        if (hwnd) { try { setNoActivate(hwnd, true); } catch { /* */ } }
      }
      this.log(`[hud] typingFocus=${want ? 'on' : 'off'}`);
      return want;
    } catch { return false; }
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
