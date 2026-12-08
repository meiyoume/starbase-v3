/**
 * **三层窗口栈协调器**。
 *
 * ```
 *   Layer 2  HudWindow      透明浮层（全屏控制条 / 窗口态浮出菜单）
 *   Layer 1  MpvWindow      互斥媒体层（mpv 独立顶层窗口）
 *   Layer 0  MainWindow     React 主界面
 * ```
 *
 * 三条必须是**结构保证**而不是"调对了顺序"：
 *  ① 任意时刻**只有 1 个媒体源活跃**（互斥状态机；阶段 3 加 EmbedEngine 时改这张表）；
 *  ② 层级靠 **Win32 属主链**（`SetWindowLongPtrW(GWLP_HWNDPARENT)`）——
 *     绝不用 `HWND_TOPMOST`；
 *  ③ **全屏 = 真 100% 铺满**（`screen.getDisplayMatching` → 整块物理矩形），
 *     并隐藏主窗口的所有常驻控制栏；HUD 静止 2.5s 后 `SW_HIDE`。
 */
import { BrowserWindow, screen, type BrowserWindow as BW } from 'electron';
import { type DipRect, type DisplayInfo, type EngineKind, type PhysicalRect,
  type PlaybackState, type StageGeometry, dipRect, physicalRect } from '../../shared/types';
import { HUD_BOTTOM_BAR_DIP, HUD_CURSOR_JITTER_PX, HUD_CURSOR_POLL_MS, HUD_IDLE_HIDE_MS } from '../../shared/constants';
import { HudWindow, readHwndFromBuffer } from './hud-window';
import { MpvEngine } from './mpv-engine';
import {
  configureVideoWindow,
  findWindowByPid, getClientBounds, getCursorPos, getForegroundWindow, getRoot,
  isWindowVisible, placeWindow, setOwner, setWindowVisible,
} from '../win32/native-window';
import { displayPhysical, fullscreenVideoPhysical, pickDisplayForDip, physicalToDip } from '../win32/geometry';

/** 媒体源统一接口（阶段 3 的 EmbedEngine 实现它即可接入） */
export interface MediaEngine {
  readonly kind: EngineKind;
  start(): Promise<{ ok: boolean; version: string; reason?: string }>;
  load(opts: import('../../shared/types').LoadOptions): Promise<import('../../shared/types').LoadResult>;
  stop(): Promise<void>;
  getState(): PlaybackState;
  dispose(): Promise<void>;
  /** 该引擎产生的原生窗口（mpv 给自身 HWND；embed 给 WebContentsView 无 HWND → null） */
  resolveNativeWindow(): bigint | null;
}

export interface StageCoordinatorOptions {
  readonly mainWindow: BW;
  readonly mpv: MpvEngine;
  readonly hud: HudWindow;
  /**
   * **央视内嵌引擎**（可选）。给了就能 `setEngine('embed')`；
   * 它是主窗口的子 `WebContentsView`，没有独立原生窗口 ——
   * 这也是"为什么它天然在 HUD 之下、且能整块铺满"的原因。
   */
  readonly embed?: EmbedLike;
  readonly log?: (msg: string) => void;
  readonly onState?: (s: PlaybackState) => void;
  readonly onFullscreen?: (fullscreen: boolean, hudVisible: boolean) => void;
  readonly onHudVisible?: (visible: boolean) => void;
  /** 键位透传（来自内嵌视图的 before-input-event） */
  readonly onKey?: (input: { key: string; type: string }) => void;
}

/**
 * 内嵌引擎需要 StageCoordinator 用到的能力（结构化类型，避免循环依赖）。
 *
 * 刻意**不**把 `EmbedEngine` 类直接 import 进来：这样单测可以用一个
 * 20 行的假对象验证互斥状态机，不需要真的起 Electron。
 */
export interface EmbedLike extends MediaEngine {
  setBounds(rect: DipRect): void;
  setVolume(v100: number): number;
  isMounted?(): boolean;
}

export class StageCoordinator {
  private readonly main: BW;
  private readonly mpv: MpvEngine;
  private readonly hud: HudWindow;
  private readonly embed?: EmbedLike;
  private readonly log: (m: string) => void;
  private readonly onState?: (s: PlaybackState) => void;
  private readonly onFullscreen?: (f: boolean, h: boolean) => void;
  private readonly onHudVisible?: (v: boolean) => void;

  /** 当前活跃的媒体引擎（互斥） */
  private active: MediaEngine | null = null;
  private mpvHwnd: bigint | null = null;
  private mainHwnd: bigint | null = null;

  private fullscreen = false;
  private menuOpen = false;

  /** HUD 自动隐藏计时 */
  private hudTimer: NodeJS.Timeout | null = null;
  private cursorTimer: NodeJS.Timeout | null = null;
  private lastCursor = { x: 0, y: 0 };
  private lastMoveAt = 0;
  private disposed = false;

  /** 窗口态视频区（DIP，主窗口内容区坐标） */
  private videoDip: DipRect = dipRect(0, 0, 1280, 720);

  /** 内嵌引擎音量（0~100；全工程统一单位） */
  private embedVolume100 = 100;

  constructor(opts: StageCoordinatorOptions) {
    this.main = opts.mainWindow;
    this.mpv = opts.mpv;
    this.hud = opts.hud;
    this.embed = opts.embed;
    this.log = opts.log ?? (() => { /* silent */ });
    this.onState = opts.onState;
    this.onFullscreen = opts.onFullscreen;
    this.onHudVisible = opts.onHudVisible;

    this.mainHwnd = readHwndFromBuffer(this.main);
    if (this.mainHwnd) this.log('[stage] main hwnd=' + String(this.mainHwnd));

    this.mpv.onEvent((e) => {
      if (e.kind === 'script-message') this.handleScriptMessage(e.args);
      this.onState?.(this.mpv.getState());
    });
  }

  /* ============================================================
     几何
     ============================================================ */

  getGeometry(): StageGeometry {
    const d = this.currentDisplay();
    return {
      videoDip: this.videoDip,
      displayPhysical: displayPhysical({ id: d.id, bounds: d.bounds, scaleFactor: d.scaleFactor }),
      scaleFactor: d.scaleFactor,
      fullscreen: this.fullscreen,
    };
  }

  listDisplays(): DisplayInfo[] {
    return screen.getAllDisplays().map((d) => ({
      id: d.id,
      physical: physicalRect(
        Math.round(d.bounds.x * d.scaleFactor),
        Math.round(d.bounds.y * d.scaleFactor),
        Math.round(d.bounds.width * d.scaleFactor),
        Math.round(d.bounds.height * d.scaleFactor),
      ),
      scaleFactor: d.scaleFactor,
      primary: d.id === screen.getPrimaryDisplay().id,
    }));
  }

  /** 与主窗口重叠面积最大的显示器 */
  private currentDisplay() {
    const mb = this.main.getBounds();
    const want = dipRect(mb.x, mb.y, mb.width, mb.height);
    const picked = pickDisplayForDip(want, screen.getAllDisplays().map((d) => ({
      id: d.id, bounds: d.bounds, scaleFactor: d.scaleFactor,
    })));
    if (picked) {
      const real = screen.getAllDisplays().find((d) => d.id === picked.id);
      if (real) return real;
    }
    return screen.getPrimaryDisplay();
  }

  /**
   * 窗口态：视频区的物理矩形。
   *
   * ⚠ **基准必须是客户区原点的物理坐标，且不能再乘一次缩放。**
   *
   * `videoDip` 是渲染层 `el.getBoundingClientRect()` 的结果 —— **相对视口**的 DIP。
   * 视口原点的**物理**坐标就是 `ClientToScreen(hwnd, {0,0})`（`getClientBounds` 的 x/y）。
   * 所以正确换算是：
   *     物理 x = 客户区物理 x + videoDip.left × scale
   *
   * 踩过的两个坑：
   *  ① 用 `main.getBounds()`（窗口外框 DIP）当基准 —— 差一圈标题栏/边框（实测 11/45 物理像素）；
   *  ② 把客户区物理坐标再送进 `dipToPhysical`（它内部还会再乘一次 scale）——
   *     实测 mpv 偏了 136px（503 vs 367），而且比例刚好是 scale，极易误判成"缩放算错"。
   */
  private videoPhysical(): PhysicalRect {
    const d = this.currentDisplay();
    const s = Number.isFinite(d.scaleFactor) && d.scaleFactor > 0 ? d.scaleFactor : 1;
    const mb = this.main.getBounds();
    const client = this.mainHwnd ? getClientBounds(this.mainHwnd) : null;
    // 客户区原点（物理像素）。拿不到就退化为窗口 DIP × scale
    const ox = client ? client.x : Math.round(mb.x * s);
    const oy = client ? client.y : Math.round(mb.y * s);
    return physicalRect(
      Math.round(ox + this.videoDip.left * s),
      Math.round(oy + this.videoDip.top * s),
      Math.round(this.videoDip.width * s),
      Math.round(this.videoDip.height * s),
    );
  }

  /* ============================================================
     媒体层
     ============================================================ */

  /**
   * 切换活跃引擎（互斥）。
   * 切之前把旧引擎停掉并隐藏它的原生窗口 —— 两套原生显示栈同时可见必然穿帮。
   */
  async setEngine(kind: EngineKind | null): Promise<EngineKind | null> {
    if (kind === (this.active?.kind ?? null)) return this.active?.kind ?? null;
    /**
     * **切换前先把旧引擎彻底停掉并 dispose**。
     * 两个原生显示栈同时可见必然穿帮：
     *   · mpv 是独立顶层窗口（Layer 1），embed 是主窗子视图；
     *   · 如果只 stop 不 dispose，mpv 窗口还在（`--keep-open` 会留一个黑窗压在上面）。
     * 这里的顺序（stop → dispose → 清 hwnd）就是阶段 1 验过的那条。
     */
    if (this.active) {
      try { await this.active.stop(); } catch { /* */ }
      try { await this.active.dispose(); } catch { /* */ }
      this.active = null;
    }
    this.mpvHwnd = null;

    if (kind === 'mpv') {
      const r = await this.mpv.start();
      if (!r.ok) {
        this.log('[stage] mpv 起不来: ' + (r.reason ?? ''));
        return null;
      }
      this.active = this.mpv as unknown as MediaEngine;
      await this.applyLayerOrder();
      return this.active.kind;
    }

    if (kind === 'embed') {
      if (!this.embed) {
        this.log('[stage] 没有内嵌引擎（未注入 embed），无法切到央视内嵌');
        return null;
      }
      const r = await this.embed.start();
      if (!r.ok) {
        this.log('[stage] 内嵌引擎起不来: ' + (r.reason ?? ''));
        return null;
      }
      this.active = this.embed;
      // 视图刚创建 → 立刻按当前模式摆好（窗口态=视频区 / 全屏=整屏）
      this.applyEmbedBounds();
      await this.applyLayerOrder();
      return this.active.kind;
    }
    return null;
  }

  /** 当前活跃引擎种类（诊断/互斥断言用） */
  activeKind(): EngineKind | null { return this.active?.kind ?? null; }

  /** 内嵌引擎（直播页用；没注入就是 undefined） */
  embedEngine(): EmbedLike | undefined { return this.embed; }

  /** 起播（同时保证引擎就绪 + 层级正确） */
  async play(opts: import('../../shared/types').LoadOptions): Promise<import('../../shared/types').LoadResult> {
    if (!this.active || this.active.kind !== 'mpv') {
      const k = await this.setEngine('mpv');
      if (k !== 'mpv') return { ok: false, error: '播放内核启动失败' };
    }
    const r = await this.mpv.load(opts);
    if (r.ok) await this.applyLayerOrder();
    return r;
  }

  /**
   * **内嵌引擎起播**（央视频道）。
   *
   * 与 `play()` 分开：内嵌要是的"整个视图铺到视频区/整屏"，
   * 不需要 mpv 那套 Win32 摆窗口；而且它必须**在 load 之前**先摆好尺寸，
   * 否则播放器会按默认尺寸初始化，之后再 resize 容易锁死。
   */
  async playEmbed(opts: import('../../shared/types').LoadOptions): Promise<import('../../shared/types').LoadResult> {
    if (!this.embed) return { ok: false, error: '没有内嵌引擎' };
    if (this.active?.kind !== 'embed') {
      const k = await this.setEngine('embed');
      if (k !== 'embed') return { ok: false, error: '内嵌播放器启动失败' };
    }
    // 先摆好尺寸再 load（让播放器一开始就是正确大小）
    this.applyEmbedBounds();
    const r = await this.embed.load(opts);
    if (r.ok) {
      this.applyEmbedBounds();
      await this.applyLayerOrder();
    }
    return r;
  }

  /**
   * 把内嵌视图摆到当前模式该在的位置。
   *
   * 窗口态：视频区（DIP，主窗口内容区坐标）。
   * 全屏：**整块主窗口内容区**（`0,0,winW,winH`）——主窗口本身已被铺到整屏，
   *       所以"内容区 = 整屏"，不需要再算物理坐标。
   */
  private applyEmbedBounds(): void {
    if (!this.embed) return;
    if (this.active?.kind !== 'embed') return;
    if (this.fullscreen) {
      const size = this.main.getContentSize();
      const w = size[0] ?? 1280;
      const h = size[1] ?? 720;
      this.embed.setBounds(dipRect(0, 0, w, h));
    } else {
      this.embed.setBounds(this.videoDip);
    }
  }

  /* ============================================================
     **层级编排**（唯一入口）
     ============================================================ */

  /**
   * 重排三层：mpv 归主窗口所有；HUD 归 mpv 所有（mpv 活跃时）否则归主窗口。
   *
   * `owner` 语义：owned window 永远在 owner 之上、随 owner 沉底、不进 Alt+Tab。
   * 所以 owner 链 = "谁压在谁上面"的声明式表达，不需要任何 topmost。
   */
  async applyLayerOrder(): Promise<void> {
    /**
     * 1) mpv 窗口：**只在 mpv 是活跃引擎时才找它**。
     *
     * 内嵌（央视）模式下 mpv 是停掉的，它的窗口可能还残留一小会儿（`--keep-open`）。
     * 这时如果还去 `configureVideoWindow` + `setOwner`，会得到一个**压在央视画面上方的
     * 黑窗口**（实测就是这样："切到央视后整块黑的，但音频在响"）。
     * 所以这里按引擎类型分支：不是 mpv 就把 hwnd 清掉并跳过。
     */
    if (this.active?.kind === 'mpv') {
      const pid = this.mpv.getPid();
      if (pid !== null) {
        // mpv 刚起来时窗口要等一会儿才有
        for (let i = 0; i < 12 && !this.mpvHwnd; i++) {
          this.mpvHwnd = findWindowByPid(pid);
          if (!this.mpvHwnd) await sleep(120);
        }
      }
      if (this.mpvHwnd) {
        /**
         * **必须每次重排都配一遍样式**：mpv 在某些情况下会重建自己的窗口
         * （起播切换 vo、`--keep-open` 重置等），重建后 exStyle 回到默认，
         * TOOLWINDOW/NOACTIVATE 就丢了 —— 表现为"全屏一次之后 mpv 跑进 Alt+Tab 了"。
         * `configureVideoWindow` 是幂等的（按位或再清 APPWINDOW），重复调用无害。
         */
        configureVideoWindow(this.mpvHwnd);
        if (this.mainHwnd) setOwner(this.mpvHwnd, this.mainHwnd);
      }
    } else if (this.mpvHwnd) {
      // 非 mpv 模式：把残留的 mpv 窗口藏起来并解绑（不 hide 的话它会压住内嵌画面）
      try { setWindowVisible(this.mpvHwnd, false); } catch { /* */ }
      this.mpvHwnd = null;
    }

    /**
     * 2) HUD 的 owner。
     *
     * 三种情况，规则不同但语义一致（"HUD 要浮在画面上方"）：
     *   · **mpv 活跃且可见** → owner = mpvHwnd（mpv 是独立顶层窗口，HUD 必须压在它上面）；
     *   · **央视内嵌活跃** → owner = **mainHwnd**（内嵌是主窗的子视图，天生在 mainHwnd 之内，
     *     HUD 作为 mainHwnd 的 owned window 自然浮在视图之上；**绝不能 topmost**）；
     *   · 其它（无播放）→ owner = mainHwnd。
     */
    const embedActive = this.active?.kind === 'embed';
    const hudOwner = (!embedActive && this.mpvHwnd && this.mpvVisible())
      ? this.mpvHwnd
      : this.mainHwnd;
    if (hudOwner) this.hud.setOwnerTo(hudOwner);

    // 3) HUD 尺寸/位置跟随当前模式
    this.layoutHud();

    // 4) 让主窗口保持在前台层（不是 topmost，只是"激活"）
    if (!this.fullscreen) {
      try { this.main.moveTop(); } catch { /* */ }
    }
  }

  private mpvVisible(): boolean {
    return !!this.mpvHwnd && isWindowVisible(this.mpvHwnd);
  }

  /** 主窗口报告视频区变化（窗口态） */
  async setVideoRect(rect: DipRect): Promise<PhysicalRect | null> {
    this.videoDip = rect;
    /**
     * 内嵌模式：只改 `view.setBounds`（DIP），**绝不做物理换算**。
     * mpv 模式：走 `placeWindow`（物理像素，koffi）。
     * 两条路分开，就是为了不让"物理 vs DIP"混进同一个函数（旧项目那个 bug 的根因）。
     */
    if (this.active?.kind === 'embed') {
      this.applyEmbedBounds();
      this.layoutHud();
      return this.fullscreen ? this.fullscreenPhysical() : this.videoPhysical();
    }
    const target = this.fullscreen ? this.fullscreenPhysical() : this.videoPhysical();
    if (this.mpvHwnd) {
      const got = placeWindow(this.mpvHwnd, target);
      if (got) this.log(`[stage] mpv → ${got.x},${got.y} ${got.width}x${got.height}`);
    }
    this.layoutHud();
    return target;
  }

  /* ============================================================
     全屏
     ============================================================ */

  private fullscreenPhysical(): PhysicalRect {
    const d = this.currentDisplay();
    return fullscreenVideoPhysical({ id: d.id, bounds: d.bounds, scaleFactor: d.scaleFactor });
  }

  /**
   * 进/退全屏。
   *
   * 进入时：
   *  · 主窗口 `setFullScreen(true)`（Electron 会自己处理窗口样式）
   *  · mpv **严格铺满当前显示器的整块物理矩形**（不减任务栏、不减边框）
   *  · HUD 覆盖同一块矩形，顶部/底部分别是片名条与控制条
   *  · 主窗口的常驻控制栏由渲染层隐藏（`evt:fullscreen` 事件）
   *  · 启动 2.5s 静止计时器 + 80ms 光标轮询
   */
  async setFullscreen(on: boolean): Promise<StageGeometry> {
    if (this.fullscreen === on) return this.getGeometry();
    this.fullscreen = on;

    try { this.main.setFullScreen(on); } catch (e) { this.log('[stage] setFullScreen 失败: ' + (e as Error).message); }

    // 等 Electron 把窗口尺寸真正切过去（全屏是异步的）
    await sleep(on ? 320 : 220);

    /**
     * 两种引擎分别摆位：
     *   · 内嵌（央视）：视图铺满**主窗口内容区**（全屏时内容区=整屏）——纯 DIP，不换算；
     *   · mpv：铺满当前显示器的整块物理矩形。
     * 另外**全屏时也要重排一次层级**（HUD 属主/尺寸都变了）。
     */
    if (this.active?.kind === 'embed') {
      this.applyEmbedBounds();
    } else {
      const target = on ? this.fullscreenPhysical() : this.videoPhysical();
      if (this.mpvHwnd) placeWindow(this.mpvHwnd, target);
    }
    await this.applyLayerOrder();
    this.layoutHud();

    if (on) {
      this.showHud();
    } else {
      this.stopAutoHide();
      // 退全屏：HUD 只在有菜单时可见
      this.setHudVisible(this.menuOpen);
    }

    this.onFullscreen?.(this.fullscreen, this.hud.isVisible());
    return this.getGeometry();
  }

  /* ============================================================
     键位（来自内嵌视图的 before-input-event）
     ============================================================ */

  /**
   * 统一热键入口。
   *
   * **为什么必须在这里做**：全屏时焦点落在央视 `WebContentsView` 里，
   * 主窗口的 `window.addEventListener('keydown')` 收不到事件 ——
   * 不接管就会"按 Esc 退不出全屏"（旧项目真机上就是这样，只能 Alt+F4）。
   *
   * 只处理 `keyDown`：keyUp 也处理会导致一次按键执行两遍。
   */
  handleKey(input: { key: string; type: string }): void {
    if (input.type !== 'keyDown') return;
    const k = input.key;
    if (k === 'Escape') {
      if (this.menuOpen) { this.setMenuOpen(false); return; }
      if (this.fullscreen) void this.setFullscreen(false);
      return;
    }
    if (k === 'f' || k === 'F') { void this.setFullscreen(!this.fullscreen); return; }
    if (this.active?.kind === 'mpv') {
      if (k === ' ') { void this.mpv.togglePause(); return; }
      if (k === 'm' || k === 'M') {
        void this.mpv.setMuted(!this.mpv.getState().muted);
        return;
      }
      if (k === 'ArrowUp') { void this.mpv.setVolume(adjustVolume(this.mpv.getState().volume, 5)); return; }
      if (k === 'ArrowDown') { void this.mpv.setVolume(adjustVolume(this.mpv.getState().volume, -5)); return; }
    }
    // 内嵌（央视）：音量交给 EmbedEngine（它自己持 0~100）
    if (this.active?.kind === 'embed' && this.embed) {
      if (k === 'ArrowUp') { this.embed.setVolume(this.embedVolume() + 5); return; }
      if (k === 'ArrowDown') { this.embed.setVolume(this.embedVolume() - 5); return; }
    }
    // Space 在内嵌态交给页面（官网播放器自己会暂停/继续）
    if (this.fullscreen && (k === ' ')) this.showHud();
  }

  private embedVolume(): number {
    return this.embedVolume100;
  }

  /** 记住内嵌音量（`setVolume` 的返回值就是钳过的值） */
  setEmbedVolume(v100: number): number {
    const got = this.embed ? this.embed.setVolume(v100) : v100;
    this.embedVolume100 = got;
    return got;
  }

  /* ============================================================
     HUD 自动隐藏
     ============================================================ */

  /** HUD 布局：全屏=整块屏；窗口态=视频区（仅菜单打开时可见） */
  private layoutHud(): void {
    const rect = this.fullscreen ? this.fullscreenPhysical() : this.videoPhysical();
    this.hud.place(rect);
  }

  /** 全屏下显示 HUD 并重置静止计时 */
  showHud(): void {
    if (!this.fullscreen) {
      this.log('[stage] showHud 跳过：当前不在全屏');
      return;
    }
    this.hud.showNoActivate();
    this.hud.setVisible(true);
    this.log(`[stage] showHud → hud.isVisible=${this.hud.isVisible()}`);
    this.onHudVisible?.(true);
    this.armIdleTimer();
    this.startCursorWatch();
  }

  /**
   * 菜单开关。
   *
   * **窗口态也必须让 HUD 浮出来**（关键，别退化成"只有全屏才显示"）：
   * mpv 是原生窗口、永远盖在 HTML 之上（Airspace 规则），主窗口里用 HTML
   * 画的菜单会被视频画面整块盖住、点都点不到。所以窗口态点「倍速/画质/
   * 音轨/字幕」时，必须让**透明的 HUD 层**贴着视频区浮出，菜单画在 HUD 上，
   * 视频在背后继续播 —— 既不隐藏也不变黑。
   */
  setMenuOpen(open: boolean): void {
    this.menuOpen = !!open;
    if (this.menuOpen) {
      // 菜单开着 → 取消隐藏计时，并且无论窗口态/全屏态都要可见
      this.clearIdleTimer();
      this.layoutHud();                 // 贴合当前视频区（窗口态=视频区，全屏=整块屏）
      this.hud.showNoActivate();
      if (!this.hud.isVisible()) {
        this.hud.setVisible(true);
      }
      this.onHudVisible?.(true);
    } else if (this.fullscreen) {
      this.armIdleTimer();
    } else {
      // 窗口态：菜单关掉就收 HUD（避免常驻一条压在视频上的栏）
      this.setHudVisible(false);
    }
  }

  private armIdleTimer(): void {
    this.clearIdleTimer();
    this.hudTimer = setTimeout(() => {
      if (this.menuOpen) return;          // 有菜单绝不隐藏
      if (!this.fullscreen) return;
      this.hideHudHard();
    }, HUD_IDLE_HIDE_MS);
  }

  private clearIdleTimer(): void {
    if (this.hudTimer) { clearTimeout(this.hudTimer); this.hudTimer = null; }
  }

  private setHudVisible(v: boolean): void {
    if (this.hud.isVisible() === v) return;
    this.hud.setVisible(v);
    this.onHudVisible?.(v);
  }

  /**
   * **彻底隐藏 HUD**：`SW_HIDE`（不是透明、不是移出屏幕）。
   * 验收会断言底部 48px 区域没有任何常驻控制栏残条。
   *
   * ⚠ **这里绝对不能停光标轮询**。
   * 曾经写成 `stopCursorWatch()` + `hideHard()`：HUD 一隐藏，轮询也停了，
   * 于是**再也没人能发现鼠标动了** —— 表现为"全屏 2.5 秒后控制条再也不出来"，
   * 要 Alt+Tab 一下或点窗口才行。轮询必须一直跑：它的职责就是"把 HUD 叫回来"。
   */
  private hideHudHard(): void {
    this.hud.hideHard();
    this.onHudVisible?.(false);
    // 继续盯着光标：用户一动就立刻 show 回来
    this.startCursorWatch();
  }

  /**
   * 光标轮询：移动 > 4px **且本应用在前台**时唤醒 HUD。
   *
   * 「本应用在前台」这一条不能省：用户 Alt+Tab 去浏览器后，鼠标划过我们的
   * 全屏区域不应该把 HUD 弹出来（那会盖在别人的窗口上，虽然 SW_HIDE 隐藏了，
   * 但重新 show 之后就会浮起来）。
   */
  private startCursorWatch(): void {
    if (this.cursorTimer) return;
    this.lastCursor = getCursorPos();
    this.lastMoveAt = Date.now();
    this.cursorTimer = setInterval(() => {
      if (this.disposed) return;
      const cur = getCursorPos();
      const dx = cur.x - this.lastCursor.x;
      const dy = cur.y - this.lastCursor.y;
      const moved = Math.abs(dx) > HUD_CURSOR_JITTER_PX || Math.abs(dy) > HUD_CURSOR_JITTER_PX;
      if (!moved) return;
      this.lastCursor = cur;
      this.lastMoveAt = Date.now();

      if (!this.fullscreen) return;
      if (!this.appInForeground()) return;

      if (!this.hud.isVisible()) {
        this.hud.showNoActivate();
        this.onHudVisible?.(true);
      }
      this.armIdleTimer();
    }, HUD_CURSOR_POLL_MS);
    this.cursorTimer.unref?.();
  }

  private stopCursorWatch(): void {
    if (this.cursorTimer) { clearInterval(this.cursorTimer); this.cursorTimer = null; }
  }

  private stopAutoHide(): void {
    this.clearIdleTimer();
    this.stopCursorWatch();
  }

  /**
   * 本应用是否在前台。
   * 判据：前台窗口的 root owner 是我们的主窗口或 mpv/HUD。
   */
  appInForeground(): boolean {
    const fg = getForegroundWindow();
    if (!fg) return false;
    const root = getRoot(fg);
    const ids = [this.mainHwnd, this.mpvHwnd, this.hud.getHwnd()].filter((x): x is bigint => !!x);
    return ids.some((h) => h === fg || h === root);
  }

  /* ============================================================
     mpv 窗口上的鼠标（input.conf → script-message）
     ============================================================ */

  private handleScriptMessage(args: string[]): void {
    const cmd = args[0] ?? '';
    switch (cmd) {
      case 'sbx-left-click':
        void this.mpv.togglePause();
        // 点击视频也算"用户在场"
        if (this.fullscreen) this.showHud();
        break;
      case 'sbx-dbl-click':
        void this.setFullscreen(!this.fullscreen);
        break;
      case 'sbx-wheel-up':
        void this.mpv.setVolume(adjustVolume(this.mpv.getState().volume, 5));
        break;
      case 'sbx-wheel-down':
        void this.mpv.setVolume(adjustVolume(this.mpv.getState().volume, -5));
        break;
      default:
        break;
    }
    this.onState?.(this.mpv.getState());
  }

  /* ============================================================
     状态 / 清理
     ============================================================ */

  getFullscreenState(): { fullscreen: boolean; hudVisible: boolean; menuOpen: boolean } {
    return {
      fullscreen: this.fullscreen,
      hudVisible: this.hud.isVisible(),
      menuOpen: this.menuOpen,
    };
  }

  /** 底部控制条区域（物理像素）——验收断言"无残条"用 */
  bottomBarPhysical(): PhysicalRect {
    const d = this.currentDisplay();
    const whole = displayPhysical({ id: d.id, bounds: d.bounds, scaleFactor: d.scaleFactor });
    const h = Math.round(HUD_BOTTOM_BAR_DIP * d.scaleFactor);
    return physicalRect(whole.x, whole.y + whole.height - h, whole.width, h);
  }

  /** 当前 HUD 是否在屏幕底部留下可见像素（用 HWND 可见性判断，不截屏） */
  isHudVisible(): boolean {
    const h = this.hud.getHwnd();
    if (!h) return this.hud.isVisible();
    return isWindowVisible(h);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.stopAutoHide();
    if (this.active) {
      try { await this.active.dispose(); } catch { /* */ }
      this.active = null;
    }
    if (this.mpvHwnd && this.mainHwnd) {
      // 解掉属主链再销毁，避免残留 owned window
      try { setOwner(this.mpvHwnd, 0n); } catch { /* */ }
    }
    this.hud.dispose();
  }
}

/* ---------------- 工具 ---------------- */

function adjustVolume(cur: number, delta: number): import('../../shared/types').Volume {
  const { volume } = require('../../shared/types') as typeof import('../../shared/types');
  return volume(cur + delta);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** 把物理矩形换回 DIP（给 HUD 渲染层排版用） */
export function physicalRectToDip(r: PhysicalRect, scale: number): DipRect {
  return physicalToDip(r, scale);
}
