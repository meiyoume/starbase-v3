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
import { app, BrowserWindow, screen, type BrowserWindow as BW } from 'electron';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type DipRect, type DisplayInfo, type EngineKind, type PhysicalRect,
  type PlaybackState, type StageGeometry, dipRect, physicalRect } from '../../shared/types';
import { CENTER_OVERLAY_WINDOWED_DELAY_MS, CLICK_DELAY_MS, CLICK_SWALLOW_MS, DOUBLE_CLICK_COOLDOWN_MS, DOUBLE_CLICK_WINDOW_MS, HUD_BOTTOM_BAR_DIP, HUD_CURSOR_JITTER_PX,
  HUD_CURSOR_POLL_MS, HUD_IDLE_HIDE_MS } from '../../shared/constants';
import { HudWindow, readHwndFromBuffer } from './hud-window';
import { MpvEngine } from './mpv-engine';
import {
  HIDE_WINDOWS,
  configureVideoWindow,
  findWindowByPid, getClientBounds, getCursorPos, getForegroundWindow, getOwner, getRoot,
  getExStyle, getStyle, hasExStyle, isWindowVisible, placeWindow, raiseWindowAbove, setOwner, setWindowVisible,
  stripResizableFrame, getVisibleBounds, WS_EX_TOPMOST, WS_EX_TOOLWINDOW, WS_THICKFRAME, WS_CAPTION, WS_MAXIMIZEBOX,
} from '../win32/native-window';
import { displayPhysical, fullscreenVideoPhysical, pickDisplayForDip, physicalToDip } from '../win32/geometry';
import { CHROME_DIP, PLAYER_TITLEBAR_DIP, clampEmbedRect, isPlausibleStageRect } from '../cctv/embed-geometry';

/** 舞台显式有限状态（Phase 3 FSM：收拢 active + fullscreen 的组合态） */
export type StageMode =
  | 'idle'
  | 'mpv-windowed'
  | 'mpv-fullscreen'
  | 'embed-windowed'
  | 'embed-fullscreen';

/** 媒体源统一接口（阶段 3 的 EmbedEngine 实现它即可接入） */
export interface MediaEngine {
  readonly kind: EngineKind;
  start(): Promise<{ ok: boolean; version: string; reason?: string }>;
  load(opts: import('../../shared/types').LoadOptions): Promise<import('../../shared/types').LoadResult>;
  stop(): Promise<void>;
  getState(): PlaybackState;
  dispose(): Promise<void>;
  /**
   * **同步强杀**（v3.8.2）。应用退出路径必须用它 —— 异步 `dispose()` 里那句
   * `await sleep(600)` 会让 Electron 先退出、留下孤儿 `mpv.exe`，
   * 它的窗口就成了任务栏上那个紫色图标。
   *
   * 可选：`embed` 引擎（WebContentsView）没有独立进程，不实现。
   */
  disposeSync?(): void;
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
  /**
   * **画面被点了一下 → 通知界面浮出中央「播放/暂停」瞬态图标**（v3.3.0）。
   *
   * 只做视觉反馈，不参与任何状态判断：暂停/播放已经在 `actClick` 里
   * 0ms 生效了；这里只是让用户"看得见点中了"。
   */
  readonly onTogglePauseVisual?: () => void;
  /**
   * **点视频画面把菜单/增强面板收起了**（v4.0.3）。
   * `main.ts` 接到后广播 `evt:closeMenu`，渲染层据此收起窗口态的「画面增强」面板。
   */
  readonly onMenuClosedByClick?: () => void;
  /** 键位透传（来自内嵌视图的 before-input-event） */
  readonly onKey?: (input: { key: string; type: string }) => void;
  /**
   * **窗口态 Esc → 请求关闭播放**。
   *
   * 关闭播放要停播 + 清本地/云端缓存 + 切回网盘目录 —— 那是主进程服务层
   * 与渲染层共同的事，协调器不自己干。这里只发一个"用户想关掉"的意图，
   * 由 `ipc.ts` 接到 `stopPlayback + 通知渲染层切页` 的既有闭环上。
   *
   * 注意：**全屏态不会走这里**（Esc 在全屏时只退全屏，见 `actEscape`）。
   */
  /** 窗口态 Esc → 请求关闭播放 */
  readonly onRequestClose?: () => void;
  /** 央视内嵌直播按空格暂停/继续时走上层收口（同步广播给一起看） */
  readonly onEmbedTogglePause?: () => void;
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
  /** 只隐藏不改 bounds（离开直播页时立刻让出鼠标） */
  hideView?(): void;
  /**
   * 当前内嵌视图的 `webContents`（可能为 null）。
   *
   * 用途：校验 `cctv:dblclick` 是不是这个视图发来的（preload 单向 IPC），
   * 避免别的 webContents 冒名触发全屏切换。
   */
  webContents?(): import('electron').WebContents | null;
  /** 摆位前告知布局上下文（内容区尺寸 / 频道栏 / 全屏态）——**全部 DIP** */
  setLayoutContext?(ctx: {
    readonly contentWidth: number;
    readonly contentHeight: number;
    readonly railOpen: boolean;
    readonly fullscreen: boolean;
    readonly sidebarWidth?: number;
  }): void;
  /** 央视内嵌播放/暂停切换（Phase 3/5 键盘收口用） */
  togglePause?(): Promise<boolean | null>;
  /** 央视内嵌静音切换（Phase 3/5 键盘收口用） */
  toggleMute?(): Promise<boolean | null>;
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
  /** v3.3.0：画面单击的视觉反馈（中央瞬态图标），不参与状态判断 */
  private readonly onTogglePauseVisual?: () => void;
  /**
   * **点视频画面把菜单/增强面板收起了**（v4.0.3）。
   * `ipc.ts` 接到后广播 `evt:closeMenu`，渲染层据此收起窗口态的「画面增强」面板。
   */
  private readonly onMenuClosedByClick?: () => void;
  private readonly onRequestClose?: () => void;
  private readonly onEmbedTogglePause?: () => void;

  /** 当前活跃的媒体引擎（互斥） */
  private active: MediaEngine | null = null;
  private mpvHwnd: bigint | null = null;
  /** v5.1.2/v5.1.3：记录上次成功摆位的 mpv 句柄与目标/实际物理矩形，目标相同时跳过冗余 SetWindowPos（含全屏 2561→2560 裁剪去重） */
  private lastPlacedMpv: {
    hwnd: bigint;
    tx: number; ty: number; tw: number; th: number;
    x: number; y: number; w: number; h: number;
  } | null = null;
  /**
   * **已经配过视频窗样式的句柄**（v3.4.0）。
   *
   * `claimMpvWindowIfNeeded()` 会在每次 resize/move（16ms 防抖）时被调用。
   * 真机实测：对同一个窗口反复跑 `SetWindowLong` + `SWP_FRAMECHANGED`
   * 会让 mpv 的鼠标输入层失效 —— `verify:v330` 的真实 SendInput
   * 单击/双击全部打不进去（`WindowFromPoint` 命中 mpv 但 `sb-click` 数为 0）。
   * 所以样式只在**新句柄**上配一次。
   */
  private styledHwnd: bigint | null = null;
  private mainHwnd: bigint | null = null;

  /**
   * **渲染层实时上报的侧栏宽度（DIP）**（v3.4.0）。
   *
   * 侧栏在 240px（常规）与 76px（≤980px 折叠）之间切换，
   * 几何护栏不能写死 72 —— 否则折叠态下 mpv 会往右压掉 164px 画面，
   * 常规态下又会盖住侧栏右半边。渲染层每次布局变化都会报上来。
   */
  private sidebarDip: number = CHROME_DIP.sidebarW;
  /** v5.1.0：纯黑沉浸播放壳开关（隐藏全局白顶栏与左侧栏时允许舞台顶到 top=0 / left=0） */
  private cinemaChrome = false;
  /** v5.1.0：画中画置顶小窗态 */
  private pipActive = false;
  private prePipBounds: Electron.Rectangle | null = null;
  private prePipMaximized = false;
  private prePipMinSize: [number, number] | null = null;

  /**
   * **mpv 首帧建窗时用的目标矩形**（v3.4.0）。
   *
   * `setEngine('mpv')` 在 `mpv.start()` 之前算好并存在这里，
   * 引擎通过 `initialGeometry()` 回调读走，作为 `--geometry` 传给 spawn。
   */
  private pendingInitialGeometry: PhysicalRect | null = null;

  /**
   * **窗口认领守卫的定时器**（v3.5.0）。
   *
   * `--force-window=no` 下 mpv 要解出第一帧才建窗口 —— 真机 4K 片长到 4~8 秒，
   * 而旧版只在起播后 80/220/500ms 对账三次，窗口还没出生就已经超时收工，
   * 于是 mpv 永远停在它自己按视频原分辨率建的默认大窗上 —— 就是用户看到的
   * "独立大窗、还压在别的软件上"。
   *
   * 现在改成**持续到 15 秒**的轻量守卫：每 100ms 复查一次，四项全部满足才停。
   */
  private claimGuardTimer: NodeJS.Timeout | null = null;
  /** 守卫起始时刻（用来算 15s 上限） */
  private claimGuardStartAt = 0;

  private fullscreen = false;
  private menuOpen = false;
  /**
   * **右侧「画面增强」面板是否打开**（v4.0.4）。
   *
   * 这个面板是渲染层 state（`rightPanel === 'enhance'`），主进程原本不知道，
   * 于是窗口态点视频区时：面板还在、但 mpv 照样暂停了 —— 用户只想关面板。
   * 渲染层在开关变化时同步过来，`actClick()` 就能像处理 HUD 菜单一样
   * 「先收面板、吞掉本次暂停」。
   */
  private sidePanelOpen = false;

  /**
   * **菜单开着期间的 z 序守卫**（v3.6.1 真机第二轮根因）。
   *
   * 只"弹菜单前抬一次"不够：用户在增强面板里点第一项 → `fx:set` 写
   * `sharpen/scale` 等属性 → mpv **重建视频输出链**，它自己会把窗口顶回
   * 前台/重新激活，HUD 又被压到下面。真机实测：第 1 个按钮点了生效，
   * 第 2、3 个就点不动了（`WindowFromPoint` 再次命中 mpv）。
   *
   * 所以菜单开着时每 250ms 复查一次 z 序（一次 `SetWindowPos`，不带
   * SWP_NOZORDER，非 topmost）。菜单一关就停，不常驻。
   */
  private menuZTimer: NodeJS.Timeout | null = null;
  /** v4.6.6：窗口态居中浮层延迟弹出（避开双击窗口，否则第二下会被新 HWND 吞掉） */
  private centerOverlayTimer: NodeJS.Timeout | null = null;
  /** v5.0.3：用户经由画面单击/空格/方向键触发暂停或快进时 0ms 直报一起看同步（绕过 250ms 泵延迟并记 noteLocalSeek） */
  private playbackSyncHooks: {
    readonly onUserPause?: (paused: boolean) => void;
    readonly onUserSeek?: (targetSec: number) => void;
  } | null = null;

  setPlaybackSyncHooks(hooks: {
    readonly onUserPause?: (paused: boolean) => void;
    readonly onUserSeek?: (targetSec: number) => void;
  } | null): void {
    this.playbackSyncHooks = hooks;
  }
  private centerOverlayActive = false;

  /** HUD 自动隐藏计时 */
  private hudTimer: NodeJS.Timeout | null = null;
  private cursorTimer: NodeJS.Timeout | null = null;
  private lastCursor = { x: 0, y: 0 };
  private cursorTracked = false;
  private lastMoveAt = 0;
  /** 最近一次主动隐藏全屏 HUD 的时刻（防 SW_HIDE 触发 Windows 合成 WM_MOUSEMOVE → 死循环呼出） */
  private lastHudHideAt = 0;
  private disposed = false;

  /** 主窗生命周期跟随是否已绑定（幂等） */
  private trackingBound = false;
  /** resize/move 防抖计时（拖动过程高频触发） */
  private syncTimer: NodeJS.Timeout | null = null;
  /** 进全屏前主窗是否最大化（退全屏时据此恢复） */
  private wasMaximized = false;
  /** 进全屏前的窗口态有效舞台矩形（退全屏时瞬间还原，根治 360x1236 窄条闪烁） */
  private windowedVideoDip: DipRect | null = null;
  /** 是否因为主窗最小化而藏起了 mpv（恢复时要按坐标重新显示） */
  private mpvHiddenByMinimize = false;
  /** 是否因渲染层全屏弹窗（如「一起看」房间管理弹窗）临时让位视频层（防 Airspace 遮挡弹窗） */
  private modalHidden = false;
  /** 模态弹窗引用计数：多个弹窗交错开关时仅归零才恢复原生视频层 */
  private modalCount = 0;
  /** 全屏 HUD 正在拖拽进度条/按住控件期间暂停自动隐藏 */
  private hudInteracting = false;
  /** 状态切换代次：切引擎 / 进退全屏 / 停播时自增，作废一切过期延迟摆位回调 */
  private transitionEpoch = 0;
  /** 全屏切换专用代次：只由 setFullscreen / dispose 自增，防止 play() / scheduleBoundsCheck() 误中止进行中的退全屏 */
  private fsEpoch = 0;
  private readonly layoutTimers = new Set<NodeJS.Timeout>();

  /* ---------------- 双击 / 单击手势串行状态机（Phase 3） ---------------- */
  /**
   * 手势内真实翻转次数与起点时间 —— **读写全部收拢进 `pauseChain` 串行队列**，
   * 彻底消除 `actDoubleClick` 在第 2 下 click 尚未完成时读到奇数 `flips=1` 导致误暂停的竞态。
   */
  private gestureFlips = 0;
  private gestureStartedAt = 0;
  private lastGestureClickAt = 0;
  /** 最近一次 toggle 的权威结果（仅在串行链内写入） */
  private lastTogglePaused: boolean | null = null;
  private lastClickAt = 0;
  /**
   * **暂停指令串行链**（v4.2.5 / Phase 3）。
   * 单击翻转与双击奇偶判定/还原全部进入同一串行链，最终状态完全确定。
   */
  private pauseChain: Promise<unknown> = Promise.resolve();

  private queuePause(fn: () => Promise<unknown>): void {
    this.pauseChain = this.pauseChain.then(fn, fn).catch(() => { /* 单条失败不阻断后续 */ });
  }

  private bumpEpoch(): number {
    this.clearLayoutTimers();
    return ++this.transitionEpoch;
  }

  private clearLayoutTimers(): void {
    for (const t of this.layoutTimers) clearTimeout(t);
    this.layoutTimers.clear();
  }

  private scheduleLayoutTimer(delayMs: number, epoch: number, fn: () => void): void {
    const t = setTimeout(() => {
      this.layoutTimers.delete(t);
      if (this.disposed || this.transitionEpoch !== epoch) return;
      try { fn(); } catch { /* */ }
    }, delayMs);
    t.unref?.();
    this.layoutTimers.add(t);
  }
  /**
   * **双击后吞单击的截止时间戳**（毫秒）。
   *
   * mpv 一次物理双击会发 `MBTN_LEFT` → `MBTN_LEFT_DBL` → `MBTN_LEFT` 三次事件
   * （真机日志实测）。尾随的第三下如果被当成单击，就会把播放又暂停一次 ——
   * 用户感知为"双击进全屏后视频自己停了"。这个时间戳在双击判定窗口内
   * 直接吞掉单击。
   */
  private swallowClicksUntil = 0;
  /**
   * **全局双击冷却**（跨输入层去重）。
   *
   * 真机日志实锤：`06:02:21.829 全屏 → 开` 之后 3.4 秒就出现
   * `全屏 → 关（缓存=false 实际=true）` —— 一次双击被 **两个** 输入层
   * 同时执行了一遍（HUD 透明区命中 + 渲染层 onDoubleClick 各一次），
   * 进全屏的立刻被第二次退出掉。用户看到的就是「双击完全没反应」。
   *
   * 现在所有层都先过这一道：`DOUBLE_CLICK_COOLDOWN_MS` 内的
   * 第二次 `actToggleFullscreen` 直接丢弃。
   */
  private lastToggleAt = 0;
  /** Esc 跨层去重时间戳（与 `lastToggleAt` 同理） */
  private lastEscapeAt = 0;

  /** 窗口态视频区（DIP，主窗口内容区坐标）。**只有渲染层真的量过才有效** */
  private videoDip: DipRect = dipRect(0, 0, 1, 1);
  /**
   * `videoDip` 是否来自一次**可信的量测**。
   *
   * ⚠ 这是本轮线上事故的根因之一：以前 `videoDip` 的初始值写死成
   * `dipRect(0, 0, 1280, 720)` —— 渲染层还没量出舞台，内嵌视图就已经按
   * `(0,0,1280,720)` 摆好，物理盖住左侧 76px 导航、顶部 56px 顶栏和右侧频道栏，
   * 于是「侧边栏、顶栏、频道栏全部点不到」。
   * 现在没有可信量测就**摆都不摆**（引擎会把视图藏起来）。
   */
  private videoRectValid = false;
  /** 右侧频道栏是否展开（由渲染层如实上报；折叠后才允许舞台占满右半边） */
  private railOpen = true;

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
    this.onTogglePauseVisual = opts.onTogglePauseVisual;
    this.onMenuClosedByClick = opts.onMenuClosedByClick;
    this.onRequestClose = opts.onRequestClose;
    this.onEmbedTogglePause = opts.onEmbedTogglePause;

    this.mainHwnd = readHwndFromBuffer(this.main);
    if (this.mainHwnd) this.log('[stage] main hwnd=' + String(this.mainHwnd));

    this.mpv.onEvent((e) => {
      /**
       * **`video-reconfig` / `file-loaded` 必须立刻把 mpv 钉回舞台矩形。**
       *
       * 真机事故：3840×1608 宽屏片起播后 mpv 窗口左右冲出软件边界。
       * 即使关掉了 `--auto-window-resize` / `--keepaspect-window`，
       * mpv 在 reconfig 那一刻仍可能短暂按视频宽高比改一次窗口；
       * 而渲染层下一次上报舞台矩形要等 ResizeObserver 触发，中间这段空窗期
       * 用户看到的就是"视频撑破窗口盖住桌面"。
       *
       * 所以在这个事件上**主动重算一次**（`syncMpvBounds`），不等渲染层。
       */
      if (e.kind === 'video-reconfig' || e.kind === 'file-loaded') {
        /** 停播 / 切央视 / 最小化 / 弹窗期间忽略残留 mpv 的 video-reconfig，避免误摆或弹回桌面 */
        if (this.active?.kind === 'mpv' && !this.mpvHiddenByMinimize && !this.modalHidden) {
          this.syncMpvBounds(e.kind);
        }
        if (e.kind === 'file-loaded') void this.mpv.getTracks().catch(() => { /* 轨道可选 */ });
      }
      if (e.kind === 'shutdown') {
        if (this.active?.kind === 'mpv') {
          this.stopClaimGuard();
          this.mpvHwnd = null;
          this.styledHwnd = null;
          this.active = null;
          this.hideHudForIdle('mpv-shutdown');
        }
      }
      if (e.kind === 'script-message') this.handleScriptMessage(e.args);
      this.onState?.(this.mpv.getState());
    });
  }

  /* ============================================================
     几何
     ============================================================ */

  /** 混 DPI 多显示器下优先经 Electron `dipToScreenRect` 获取真实物理矩形，单测/降级时回退 `displayPhysical` */
  private displayPhysicalRect(d: { readonly id: number; readonly bounds: { x: number; y: number; width: number; height: number }; readonly scaleFactor: number }): PhysicalRect {
    try {
      const dipToScreen = (screen as unknown as { dipToScreenRect?: (win: BrowserWindow | null, rect: { x: number; y: number; width: number; height: number }) => { x: number; y: number; width: number; height: number } }).dipToScreenRect;
      if (typeof dipToScreen === 'function') {
        const sr = dipToScreen(null, d.bounds);
        if (sr && Number.isFinite(sr.width) && Number.isFinite(sr.height) && sr.width > 0 && sr.height > 0) {
          return physicalRect(Math.round(sr.x), Math.round(sr.y), Math.round(sr.width), Math.round(sr.height));
        }
      }
    } catch { /* fallback */ }
    return displayPhysical({ id: d.id, bounds: d.bounds, scaleFactor: d.scaleFactor });
  }

  getGeometry(): StageGeometry {
    const d = this.currentDisplay();
    return {
      /** 没量过就报"允许播放的盒子"，别把那个假的 1280x720 递出去 */
      videoDip: this.videoRectValid ? this.videoDip : this.safeVideoDip(),
      displayPhysical: this.displayPhysicalRect(d),
      scaleFactor: d.scaleFactor,
      fullscreen: this.fullscreen,
    };
  }

  /**
   * 允许播放的安全盒子（DIP）：从内容区减去左侧栏 / 顶栏 / 频道栏 / 底栏。
   *
   * 点播（mpv）模式还要再让开 **44px 播放标题栏**（v3.5.0）：
   * 播放页顶部有「← 返回 / 片名 / × 关闭」那条 44px 的栏。
   * 兜底估算要是从 `topbarH` 就开始，mpv 窗口会正好压在这条栏上，
   * 用户点不到返回和关闭 —— 这不是"画面小一圈"，是**直接失去出口**。
   */
  private safeVideoDip(): DipRect {
    const base = this.safeBoxDip();
    return base;
  }

  /**
   * **点播（mpv）专用的兜底盒子**：在通用安全区上再让开 44px 播放标题栏。
   *
   * 播放页顶部那条「← 返回 / 片名 / × 关闭」的栏高 44 DIP。兜底估算
   * （渲染层还没量过舞台时）如果从 `topbarH` 就开始摆 mpv，
   * 窗口会正好压在这条栏上 —— 用户点不到返回和关闭，等于没有出口。
   *
   * 内嵌（央视）不走这里：它在页面里自己排版，不需要额外让位。
   */
  private safeMpvDip(): DipRect {
    const base = this.safeBoxDip();
    const top = base.top + PLAYER_TITLEBAR_DIP;
    return dipRect(base.left, top, base.width, Math.max(1, base.height - PLAYER_TITLEBAR_DIP));
  }

  /** 内容区减侧栏/顶栏/频道栏/底栏的通用安全盒子（不含 44px 标题栏） */
  private safeBoxDip(): DipRect {
    const size = this.main.getContentSize();
    const cw = Number(size[0]) || 0;
    const ch = Number(size[1]) || 0;
    const left = this.cinemaChrome
      ? Math.max(0, this.sidebarDip)
      : (this.sidebarDip > 0 ? this.sidebarDip : CHROME_DIP.sidebarW);
    const top = this.cinemaChrome ? 0 : CHROME_DIP.topbarH;
    const w = Math.max(1, cw - left - (this.railOpen ? CHROME_DIP.railW : 0));
    const h = Math.max(1, ch - top - CHROME_DIP.bottomBarH);
    return dipRect(left, top, w, h);
  }

  /**
   * **当前应当摆 mpv 的物理矩形**（v3.4.0）。
   *
   * 三种来源按可信度级联：
   *  ① 全屏 → `fullscreenPhysical()`（整屏）；
   *  ② 渲染层量过舞台 → 裁进安全区后换算物理；
   *  ③ 还没量过 → `safeVideoDip()`（内容区减侧栏/顶栏/频道栏/底栏）。
   *
   * 与 `syncMpvBounds` 的口径**完全一致** —— 这点很关键：
   * 初始 `--geometry` 与后续 `SetWindowPos` 用同一套算法，
   * 起播瞬间不会有"先摆到大窗再缩回小窗"的跳变。
   */
  private targetStagePhysical(): PhysicalRect | null {
    if (this.fullscreen) return this.fullscreenPhysical();
    /**
     * 兜底走 `safeMpvDip()`（v3.5.0）：渲染层没量过舞台时，
     * 必须再让开 44px 播放标题栏，否则 mpv 会盖住「← 返回 / × 关闭」。
     */
    const safe = this.videoRectValid ? this.clampForMpv(this.videoDip) : this.safeMpvDip();
    if (!safe) return null;
    try { return this.videoPhysicalOf(safe); } catch { return null; }
  }

  /**
   * **mpv 建窗时要用的初始物理矩形**（`MpvEngine.initialGeometry` 的取值口）。
   *
   * 优先级：`setEngine` 预置的 `pendingInitialGeometry` > 现算一次。
   * 后者兜住"直接 `mpv.load()` 没走 `setEngine`"的路径（单测 / 外部调用）。
   */
  initialGeometry(): PhysicalRect | null {
    if (this.pendingInitialGeometry) return this.pendingInitialGeometry;
    return this.targetStagePhysical();
  }

  /**
   * **渲染层实时上报侧栏宽度**（v3.4.0）。
   *
   * 侧栏 240px（常规）↔ 76px（窗口 ≤980px 折叠）。写死 72 的那套在
   * 240px 侧栏下会把视频区左边算出 -168px —— 起播瞬间 mpv 窗口就会
   * 压住整个侧栏。所以必须让渲染层把**真实**宽度报上来。
   */
  setSidebarDip(dip: number): void {
    const v = Math.round(Number(dip));
    if (!Number.isFinite(v) || v < 0 || v > 400) return;
    if (v === this.sidebarDip) return;
    this.sidebarDip = v;
    this.log(`[stage] 侧栏宽度上报 → ${v}px`);
  }

  /** v5.1.0：切换纯黑沉浸播放壳几何模式（同时同步系统窗口标题栏覆盖色） */
  setCinemaChrome(on: boolean): void {
    const next = !!on;
    if (next === this.cinemaChrome) return;
    this.cinemaChrome = next;
    if (!next && this.pipActive) {
      try { this.setPip(false); } catch { /* */ }
    }
    this.log(`[stage] 沉浸播放壳 → ${next ? '开' : '关'}`);
    if (this.active?.kind === 'mpv' && !this.fullscreen) {
      try { this.syncMpvBounds('cinema-chrome'); } catch { /* */ }
    }
  }

  /** v5.1.0：画中画置顶小窗（可恢复原窗口尺寸与最大化态；静默模式不触碰原生窗口置顶） */
  setPip(on: boolean): { readonly pip: boolean } {
    const next = !!on;
    if (next === this.pipActive) return { pip: this.pipActive };
    if (next) {
      if (this.fullscreen) {
        try { void this.setFullscreen(false); } catch { /* */ }
      }
      try {
        this.prePipMaximized = typeof this.main.isMaximized === 'function' ? this.main.isMaximized() : false;
        const normal = typeof this.main.getNormalBounds === 'function' ? this.main.getNormalBounds() : this.main.getBounds();
        this.prePipBounds = { x: normal.x, y: normal.y, width: normal.width, height: normal.height };
        if (typeof this.main.getMinimumSize === 'function') {
          const min = this.main.getMinimumSize();
          if (Array.isArray(min) && min.length >= 2) this.prePipMinSize = [min[0]!, min[1]!];
        }
        if (!HIDE_WINDOWS) {
          if (this.prePipMaximized && typeof this.main.unmaximize === 'function') this.main.unmaximize();
          this.main.setMinimumSize?.(360, 220);
          const disp = this.currentDisplay();
          const wa = disp.workArea ?? disp.bounds;
          const pipW = Math.min(560, Math.max(380, Math.round(wa.width * 0.36)));
          const pipH = Math.min(340, Math.max(240, Math.round(pipW * 9 / 16) + 56));
          const x = Math.round(wa.x + wa.width - pipW - 24);
          const y = Math.round(wa.y + wa.height - pipH - 24);
          this.main.setBounds?.({ x, y, width: pipW, height: pipH });
          this.main.setAlwaysOnTop?.(true, 'floating');
        }
      } catch (e) {
        this.log('[stage] 进入画中画异常：' + (e instanceof Error ? e.message : String(e)));
      }
      this.pipActive = true;
      this.log('[stage] 画中画小窗 → 开');
    } else {
      try {
        if (!HIDE_WINDOWS) {
          this.main.setAlwaysOnTop?.(false);
          const [mw, mh] = this.prePipMinSize ?? [960, 620];
          this.main.setMinimumSize?.(mw, mh);
          if (this.prePipBounds) {
            this.main.setBounds?.(this.prePipBounds);
          }
          if (this.prePipMaximized) {
            this.main.maximize?.();
          }
        }
      } catch (e) {
        this.log('[stage] 退出画中画异常：' + (e instanceof Error ? e.message : String(e)));
      }
      this.pipActive = false;
      this.prePipBounds = null;
      this.prePipMaximized = false;
      this.prePipMinSize = null;
      this.log('[stage] 画中画小窗 → 关');
    }
    if (this.active?.kind === 'mpv' && !this.fullscreen) {
      const epoch = this.transitionEpoch;
      for (const delay of [30, 140]) {
        this.scheduleLayoutTimer(delay, epoch, () => {
          if (this.active?.kind === 'mpv' && !this.fullscreen) {
            this.syncMpvBounds(next ? 'pip-enter' : 'pip-exit');
          }
        });
      }
    }
    return { pip: this.pipActive };
  }

  isPipActive(): boolean {
    return this.pipActive;
  }

  listDisplays(): DisplayInfo[] {
    return screen.getAllDisplays().map((d) => ({
      id: d.id,
      physical: this.displayPhysicalRect(d),
      scaleFactor: d.scaleFactor,
      primary: d.id === screen.getPrimaryDisplay().id,
    }));
  }

  /** 与主窗口重叠面积最大的显示器 */
  private currentDisplay() {
    const mb = this.main.getBounds();
    const want = dipRect(mb.x, mb.y, mb.width, mb.height);
    /*
      v4.6.7：只取一次 `getAllDisplays()`。
      旧实现让 pickDisplayForDip 拿一份映射，再用返回的 id **再查一遍**屏幕列表 ——
      每次调用两趟 IPC 到主进程（同步、约 0.3–1ms），而这个方法在
      每帧跟随/每 100ms 心跳的路径上被调了 8 处。
      这里只取一趟，且优先用**对象引用**（Electron 返回同一批 Display 实例），
      id 比对降级为兜底。
    */
    const displays = screen.getAllDisplays();
    const picked = pickDisplayForDip(want, displays.map((d) => ({
      id: d.id, bounds: d.bounds, scaleFactor: d.scaleFactor,
    })));
    if (picked) {
      const real = displays.find((d) => d.id === picked.id);
      if (real) return real;
    }
    return displays[0] ?? screen.getPrimaryDisplay();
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
    return this.videoPhysicalOf(this.videoDip);
  }

  /** 同上，但接受一个显式的 DIP（用于"先裁再换算"的路径） */
  private videoPhysicalOf(dip: DipRect): PhysicalRect {
    const d = this.currentDisplay();
    const s = Number.isFinite(d.scaleFactor) && d.scaleFactor > 0 ? d.scaleFactor : 1;
    const mb = this.main.getBounds();
    const client = this.mainHwnd ? getClientBounds(this.mainHwnd) : null;
    // 客户区原点（物理像素）。拿不到就退化为窗口 DIP × scale
    const ox = client ? client.x : Math.round(mb.x * s);
    const oy = client ? client.y : Math.round(mb.y * s);
    return physicalRect(
      Math.round(ox + dip.left * s),
      Math.round(oy + dip.top * s),
      Math.round(dip.width * s),
      Math.round(dip.height * s),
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
    const epoch = this.bumpEpoch();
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
    if (this.disposed || this.transitionEpoch !== epoch) return null;
    /** 切引擎时旧的守卫必须立刻作废，否则它会继续摆一个已经不存在的窗口 */
    this.stopClaimGuard();
    this.mpvHwnd = null;
    this.lastPlacedMpv = null;
    this.styledHwnd = null;

    if (kind === 'mpv') {
      /**
       * **把目标舞台矩形预置给 mpv**（v3.4.0 防闪跳）。
       *
       * 这一步必须在 `mpv.start()` 之前算好：mpv 是 `--force-window=no`，
       * 解出首帧才建窗，而建窗瞬间用的是它自己的默认几何（按视频原始
       * 分辨率、屏幕居中）—— 4K 片就是屏幕中间炸开一个 2560×1072。
       * 我们只能靠 `SetWindowPos` 事后纠正，中间那一帧到一秒已经发生在用户眼前。
       *
       * 现在把矩形作为 `--geometry` 传到 spawn 参数里，**建窗那一刻就是舞台尺寸**。
       * 口径与 `syncMpvBounds` 完全一致（同一套 `clampForMpv` / `videoPhysicalOf`），
       * 所以不会出现"初始几何和后续摆位对不上"的抖动。
       */
      const target = this.targetStagePhysical();
      if (target) {
        this.pendingInitialGeometry = target;
        this.log(`[stage] 预置 mpv 初始几何 → ${target.x},${target.y} ${target.width}x${target.height}`);
      }
      const r = await this.mpv.start();
      /* v5.0.3：await mpv.start() 期间若已停播或切走引擎，绝不写回 active 或把 mpv 窗弹回发现页 */
      if (this.disposed || this.transitionEpoch !== epoch) {
        this.hideMpvWindowNow('setEngine-aborted');
        return null;
      }
      if (!r.ok) {
        this.log('[stage] mpv 起不来: ' + (r.reason ?? ''));
        return null;
      }
      this.active = this.mpv as unknown as MediaEngine;
      await this.applyLayerOrder({ claimWindow: 'quick' });
      return this.active?.kind ?? null;
    }

    if (kind === 'embed') {
      if (!this.embed) {
        this.log('[stage] 没有内嵌引擎（未注入 embed），无法切到央视内嵌');
        return null;
      }
      const r = await this.embed.start();
      if (this.disposed || this.transitionEpoch !== epoch) return null;
      if (!r.ok) {
        this.log('[stage] 内嵌引擎起不来: ' + (r.reason ?? ''));
        return null;
      }
      this.active = this.embed;
      // 视图刚创建 → 立刻按当前模式摆好（窗口态=视频区 / 全屏=整屏）
      this.applyEmbedBounds();
      await this.applyLayerOrder();
      return this.active?.kind ?? null;
    }
    return null;
  }

  /** 当前活跃引擎种类（诊断/互斥断言用） */
  activeKind(): EngineKind | null { return this.active?.kind ?? null; }

  /** 当前舞台 FSM 模式（单一推导源，杜绝活跃引擎与全屏标志分裂） */
  getStageMode(): StageMode {
    const k = this.active?.kind ?? null;
    if (k === 'mpv') return this.fullscreen ? 'mpv-fullscreen' : 'mpv-windowed';
    if (k === 'embed') return this.fullscreen ? 'embed-fullscreen' : 'embed-windowed';
    return 'idle';
  }

  /** 内嵌引擎（直播页用；没注入就是 undefined） */
  embedEngine(): EmbedLike | undefined { return this.embed; }

  /** 起播（同时保证引擎就绪 + 层级正确） */
  async play(opts: import('../../shared/types').LoadOptions): Promise<import('../../shared/types').LoadResult> {
    if (this.modalCount === 0) this.modalHidden = false;
    if (!this.active || this.active.kind !== 'mpv') {
      const k = await this.setEngine('mpv');
      if (k !== 'mpv') return { ok: false, error: '播放内核启动失败' };
    }
    /**
     * ⚠ **每次 `load()` 之前都实时重算初始几何**（v3.5.0）。
     *
     * `pendingInitialGeometry` 是 `setEngine` 时算的缓存值。但同一个 mpv 进程
     * 会连着播好几部片：中途用户可能移动窗口、最大化、拖到别的显示器，
     * 或者切了片集/开了频道栏。沿用上一次的矩形，第二部片的 `--geometry`
     * 就会指向**旧舞台** —— 真机表现是"第二部起播偏到一边/出了安全区"。
     * 这里无条件重算，保证每次 `loadfile` 用的都是此刻的舞台。
     */
    {
      const fresh = this.targetStagePhysical();
      if (fresh) {
        this.pendingInitialGeometry = fresh;
        this.log(`[stage] 起播前刷新窗口几何 → ${fresh.x},${fresh.y} ${fresh.width}x${fresh.height}`);
      }
    }
    /** 切播时先作废旧守卫，起播成功后再重新挂 */
    this.stopClaimGuard();
    const r = await this.mpv.load(opts);
    /**
     * `load()` 现在**发完 `loadfile` 就返回**（v3.4.0）；续播 seek 在后台跑。
     * 所以这里必须立刻认领并摆窗口，把 mpv 自己建的默认几何按住。
     */
    if (r.ok) {
      this.claimMpvWindowIfNeeded();
      await this.applyLayerOrder({ claimWindow: 'quick' });
      /**
       * 第一帧解码完成前 mpv 可能还在挪窗，**补两次短延迟对账**
       * （不做长轮询：真的窗口没起来时，`video-reconfig` 会兜住）。
       */
      this.scheduleBoundsCheck();
    }
    return r;
  }

  /**
   * **起播后 80/220/500ms 三次对账**（v3.4.0）。
   *
   * 不靠 `await`（会把 `stage.play()` 拖成秒级），只排队；
   * 每次都是幂等的 `syncMpvBounds`，多跑几次没有代价。
   */
  private scheduleBoundsCheck(): void {
    const epoch = this.bumpEpoch();
    for (const delay of [80, 220, 500]) {
      this.scheduleLayoutTimer(delay, epoch, () => {
        if (this.active?.kind !== 'mpv') return;
        this.syncMpvBounds(`起播后 ${delay}ms`);
      });
    }
    this.startClaimGuard();
  }

  /* ============================================================
     窗口认领守卫（v3.5.0）
     ============================================================ */

  /** 守卫上限：真机 4K 首帧最久 8 秒，留一手到 15 秒 */
  private static readonly CLAIM_GUARD_MS = 15000;
  /** 守卫轮询间隔：100ms（比 16ms 的 resize 防抖重得多，几乎不占 CPU） */
  private static readonly CLAIM_GUARD_GAP_MS = 100;

  /**
   * **持续到 15 秒的 mpv 窗口认领守卫**（v3.5.0）。
   *
   * 为什么必须有它：`--force-window=no` 下 mpv **解出第一帧才建窗口**，
   * 真机 4K 片首帧要 4~8 秒。旧版只对账 80/220/500ms 三次，
   * 那时窗口根本还没出生 —— 等它终于出现时早已无人接管，
   * 于是保持 mpv 自己的默认几何（视频原分辨率、居中、可能置顶），
   * 表现为"点播放后蹦出一个独立大窗，压在软件甚至别的应用上"。
   *
   * 四项条件**同时满足**才停：
   *   ① 拿到 `mpvHwnd` 且宽高 ≥ 60px（排除 mpv 的 1x1 占位窗）；
   *   ② `getOwner(mpvHwnd) === mainHwnd`（属主链生效 —— 这条决定了
   *      "切去 Chrome 时 mpv 会随主窗沉下去"）；
   *   ③ 已去掉 `WS_THICKFRAME / WS_CAPTION / WS_MAXIMIZEBOX`，且无 `WS_EX_TOPMOST`；
   *   ④ `GetWindowRect` 命中目标舞台矩形，误差 ≤ 2px。
   */
  private startClaimGuard(): void {
    this.stopClaimGuard();
    if (this.active?.kind !== 'mpv') return;
    this.claimGuardStartAt = Date.now();
    const tick = (): void => {
      if (this.disposed) { this.claimGuardTimer = null; return; }
      /** 引擎切走了（换央视 / 停播）就立刻收工 */
      if (this.active?.kind !== 'mpv') { this.claimGuardTimer = null; return; }
      let done = false;
      try { done = this.claimGuardOnce(); } catch { /* 单轮异常不终止守卫 */ }
      if (done) {
        this.claimGuardTimer = null;
        this.log('[stage] 窗口认领完成（几何 / 属主 / 样式 / topmost 全部达标）');
        return;
      }
      if (Date.now() - this.claimGuardStartAt >= StageCoordinator.CLAIM_GUARD_MS) {
        this.claimGuardTimer = null;
        this.log('[stage] 窗口认领守卫超时 15s（mpv 迟迟不出首帧）');
        return;
      }
      const t = setTimeout(tick, StageCoordinator.CLAIM_GUARD_GAP_MS);
      t.unref?.();
      this.claimGuardTimer = t;
    };
    const t = setTimeout(tick, StageCoordinator.CLAIM_GUARD_GAP_MS);
    t.unref?.();
    this.claimGuardTimer = t;
  }

  /** 立刻取消守卫（停播 / 切播 / 切引擎时调用） */
  stopClaimGuard(): void {
    if (this.claimGuardTimer) {
      clearTimeout(this.claimGuardTimer);
      this.claimGuardTimer = null;
    }
  }

  /**
   * 守卫单轮：不满足就**顺手修一次**（认领 + 配样式 + 摆位），返回是否已全部达标。
   *
   * 幂等，可以被任意次数调用。
   */
  private claimGuardOnce(): boolean {
    if (this.active?.kind !== 'mpv') return true;
    const pid = (() => { try { return this.mpv.getPid(); } catch { return null; } })();
    if (pid === null) return false;

    /** ① 拿到一个"能装画面"的句柄 */
    let h = this.mpvHwnd;
    let size: { width: number; height: number } | null = null;
    if (h) { try { size = getVisibleBounds(h); } catch { size = null; } }
    if (!h || !size || size.width < 60 || size.height < 60) {
      let found: bigint | null = null;
      try { found = findWindowByPid(pid); } catch { found = null; }
      if (!found) return false;                 // 窗口还没出生，等下一轮
      /**
       * v4.6.9：mpv 迟迟不出画面时，占位窗每轮都小于 60px，于是每轮都会重新
       * 认领同一个窗口 —— 旧实现在这里每 110ms 刷一行日志，15 秒能刷近百行。
       * 现在只在句柄真的换了窗口时才记。
       */
      if (found !== this.mpvHwnd) this.log('[stage] 守卫认领 mpv 窗口 ' + String(found));
      h = found;
      this.mpvHwnd = found;
      try { size = getVisibleBounds(found); } catch { size = null; }
      if (!size || size.width < 60 || size.height < 60) return false;  // 占位窗，继续等
    }

    /** ③ 样式（新句柄只配一次，避免反复 FRAMECHANGED 打坏输入层） */
    const needStyle = this.styledHwnd !== h;
    if (needStyle) {
      configureVideoWindow(h);
      if (process.env['STARBASE_NO_FRAMECHANGE'] !== '1') stripResizableFrame(h);
      this.styledHwnd = h;
    }

    /** ② 属主链：切去别的软件时 mpv 必须随主窗沉下去 */
    let ownerOk = false;
    if (this.mainHwnd) {
      try {
        if (getOwner(h) !== this.mainHwnd) {
          if (process.env['STARBASE_NO_OWNER'] !== '1' && !HIDE_WINDOWS) setOwner(h, this.mainHwnd);
        }
        ownerOk = getOwner(h) === this.mainHwnd;
      } catch { ownerOk = false; }
    }

    /** ④ 摆到目标舞台，并核对误差 ≤ 2px（模态弹窗打开或最小化期间绝不把隐藏窗弹回屏幕；晚到新生窗立即 SW_HIDE 防遮挡） */
    if (this.modalHidden || this.mpvHiddenByMinimize || (typeof this.main.isMinimized === 'function' && this.main.isMinimized())) {
      try { setWindowVisible(h, false); } catch { /* */ }
      return false;
    }
    const want = this.targetStagePhysical();
    let geometryOk = false;
    if (want) {
      let got: PhysicalRect | null = null;
      try { got = placeWindow(h, want); } catch { got = null; }
      if (got) {
        geometryOk = Math.abs(got.x - want.x) <= 2
          && Math.abs(got.y - want.y) <= 2
          && Math.abs(got.width - want.width) <= 2
          && Math.abs(got.height - want.height) <= 2;
      }
    }

    /** ③-b 无 topmost（这是"压在别的软件上"的直接来源） */
    let topmostOk = false;
    try { topmostOk = (getExStyle(h) & WS_EX_TOPMOST) === 0; } catch { topmostOk = true; }

    /** 样式满足性：位已清干净 */
    let frameOk = true;
    if (!needStyle) {
      try {
        const st = getStyle(h);
        frameOk = (st & (WS_THICKFRAME | WS_CAPTION | WS_MAXIMIZEBOX)) === 0;
      } catch { frameOk = true; }
    } else {
      frameOk = false;   // 刚配完，下一轮复核
    }

    return ownerOk && geometryOk && topmostOk && frameOk;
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
   *
   * 三级优先：
   *   ① 全屏 → 整块内容区；
   *   ② 渲染层量过 → 用它给的**真实**矩形（最精确）；
   *   ③ 还没量过 → 用 `safeVideoDip()`（**内容区减侧栏/顶栏/频道栏/底栏**）。
   *
   * ⚠ 为什么第 ③ 级可以用估算值：
   *   它算出来的是 **(76, 56, 内容区-76-300, 内容区-56-52)** —— 天然落在安全区内，
   *   **不可能**盖住导航/顶栏/频道栏/底栏。这与旧 bug 的 `(0,0,1280,720)`
   *   有本质区别：那个是从 (0,0) 开始、比舞台还大。
   *
   *   早期版本在这里选了"没量过就 hideView"，结果在"直接调用起播、
   *   还没进直播页"的路径上画面全黑（验收抓到的真问题）——
   *   用户看到的是"点了频道，黑着，什么都没有"。
   *   估算 + 硬裁剪才是既安全又不黑屏的解。
   */
  private applyEmbedBounds(): void {
    if (!this.embed) return;
    if (this.active?.kind !== 'embed') return;
    const size = this.main.getContentSize();
    let cw = Number(size[0]) || 0;
    let ch = Number(size[1]) || 0;
    /**
     * **全屏时不要信 `getContentSize()`。**
     *
     * `main.setFullScreen(true)` 之后渲染层尺寸要过一两百毫秒才跟上，
     * 这段时间 `getContentSize()` 仍返回**窗口态**的内容尺寸（真机实测：
     * 已全屏却量到窗口舞台的 1008×752），于是央视视图被死死钉在窗口矩形上，
     * 全屏后画面只占左上角一小块。
     *
     * 全屏的"铺满"是确定事实（就是这块显示器），直接用 `screen` 的 DIP 界限，
     * 同步可得、零时序依赖。
     */
    const inFs = this.fullscreen || this.main.isFullScreen();
    if (inFs) {
      try {
        const d = this.currentDisplay();
        const b = d.bounds;
        if (b && b.width > 0 && b.height > 0) {
          cw = Math.max(cw, Math.round(b.width));
          ch = Math.max(ch, Math.round(b.height));
        }
      } catch { /* 拿不到显示器就退回内容尺寸 */ }
    }
    /** 每次摆位都把布局上下文同步给引擎（引擎据此做越界裁剪） */
    this.embed.setLayoutContext?.({
      contentWidth: cw, contentHeight: ch, railOpen: this.railOpen, fullscreen: inFs,
      sidebarWidth: this.sidebarDip,
    });
    if (inFs) {
      this.embed.setBounds(dipRect(0, 0, Math.max(1, cw), Math.max(1, ch)));
      return;
    }
    if (this.videoRectValid) {
      this.embed.setBounds(this.videoDip);
      return;
    }
    const fallback = this.safeVideoDip();
    this.log(`[stage] 还没有可信量测，用安全区估算摆位：`
      + `${fallback.left},${fallback.top} ${fallback.width}x${fallback.height}`
      + `（内容区 ${cw}x${ch}，频道栏${this.railOpen ? '展开' : '折叠'}）`);
    this.embed.setBounds(fallback);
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
  async applyLayerOrder(opts: { claimWindow?: 'quick' | 'wait' } = {}): Promise<void> {
    /* v5.0.3：抓拍进入代次，任何 await 苏醒后若已退播/切走或弹窗打开，绝不再调用 SWP_SHOWWINDOW 把 mpv 弹回发现页！ */
    const epoch = this.transitionEpoch;
    if (this.active?.kind === 'mpv') {
      const pid = this.mpv.getPid();
      if (pid !== null) {
        const quick = opts.claimWindow === 'quick';
        const rounds = quick ? 3 : 25;
        const gapMs = quick ? 60 : 120;
        const usable = (h: bigint | null): boolean => {
          if (!h) return false;
          try {
            const b = getVisibleBounds(h);
            if (!b) return false;
            return b.width >= 60 && b.height >= 60;
          } catch {
            return true;
          }
        };
        for (let i = 0; i < rounds && !usable(this.mpvHwnd); i++) {
          if (this.disposed || this.transitionEpoch !== epoch || this.active?.kind !== 'mpv') return;
          const found = findWindowByPid(pid);
          if (found) this.mpvHwnd = found;
          if (usable(this.mpvHwnd)) break;
          if (i === rounds - 1) break;
          await sleep(gapMs);
          if (this.disposed || this.transitionEpoch !== epoch || this.active?.kind !== 'mpv') return;
        }
      }
      if (this.disposed || this.transitionEpoch !== epoch || this.active?.kind !== 'mpv') return;
      if (this.mpvHwnd && !this.modalHidden && !this.mpvHiddenByMinimize) {
        /**
         * **必须每次重排都配一遍样式**：mpv 在某些情况下会重建自己的窗口
         * （起播切换 vo、`--keep-open` 重置等），重建后 exStyle 回到默认，
         * TOOLWINDOW/NOACTIVATE 就丢了 —— 表现为"全屏一次之后 mpv 跑进 Alt+Tab 了"。
         * `configureVideoWindow` 是幂等的（按位或再清 APPWINDOW），重复调用无害。
         */
        configureVideoWindow(this.mpvHwnd);
        /**
         * **再剥一次"可撑大"的样式位**：`WS_THICKFRAME` 让窗口具备可改变尺寸的
         * 边框语义，宽屏片 reconfig 时 mpv 会据此重算客户区、把窗口拉宽。
         * 幂等，重复调用无害。
         *
         * ⚠ 诊断开关 `STARBASE_NO_FRAMECHANGE=1`：跳过这次样式强改，
         * 用来判定 `SWP_FRAMECHANGED` 是否打坏了 DXGI swapchain（黑屏排查用）。
         */
        if (process.env['STARBASE_NO_FRAMECHANGE'] !== '1') stripResizableFrame(this.mpvHwnd);
        /**
         * ⚠ 诊断开关 `STARBASE_NO_OWNER=1`：不绑 owner 链，
         * 用来判定“被主窗压住”这条假设（黑屏排查用）。
         */
        if (process.env['STARBASE_NO_OWNER'] !== '1' && !HIDE_WINDOWS && this.mainHwnd) setOwner(this.mpvHwnd, this.mainHwnd);

        /**
         * **窗口刚出现时必须立刻摆位**（`--force-window=no` 的配套）。
         *
         * 改成 `--force-window=no` 后，mpv 是"解出第一帧才建窗口"，
         * 建窗口那一刻它按视频原始尺寸（4K → 2560x1072）铺开，
         * 而我们下一次 `syncMpvBounds` 可能还没排到 —— 真机实测能差一整帧以上，
         * 表现为"刚起播时画面比视频区大一圈、随后才缩回去"。
         * 这里在**发现新窗口的第一时间**就按当前模式摆一次，不等下一个事件。
         */
        /**
         * ⚠ 用 **已裁剪** 的目标矩形（v3.5.0 修正）。
         *
         * `videoPhysical()` 是**未裁剪**的 `this.videoDip` 换算结果；
         * 渲染层某一帧上报 `left=0, top=0, 宽=内容区-1` 这种"几乎整窗"的矩形时，
         * 它会把 mpv 摆成盖住整个侧栏 + 顶栏 + 标题栏的大窗。
         * `targetStagePhysical()` 内部走 `clampForMpv` + `safeMpvDip()`，
         * 与 `syncMpvBounds` 完全同口径 —— 首帧摆位与后续对齐。
         */
        const want = this.fullscreen ? this.fullscreenPhysical() : (this.targetStagePhysical() ?? this.videoPhysical());
        try {
          const got = placeWindow(this.mpvHwnd, want);
          if (got && (got.width !== want.width || got.height !== want.height)) {
            /** 摆位没命中（典型是视频尺寸刚变），补一次 */
            placeWindow(this.mpvHwnd, want);
          }
          /**
           * ⚠ **摆完必须复核**（v3.1.0 真机）。
           *
           * `--force-window=no` 下 mpv 建窗是异步多阶段的：我们可能先抓到
           * 一个 `1x1/15x15` 的过渡窗并摆了位，几毫秒后 mpv 真正建好视频窗
           * （或被它自己缩回默认尺寸），结果**真窗口从未被摆位**。
           * 真机实测：`win32Snapshot.mpv = {2x2}`、窗口停在默认 `173,26`，
           * 而日志里"同步 mpv → 368,117 1512x1128"看起来一切正常。
           *
           * 复核策略：摆完 250ms 再量一次真实矩形；明显不符就重新按 PID 选题
           * 并再摆一次（最多 2 轮，绝不无限循环）。
           */
          for (let k = 0; k < 2; k++) {
            await new Promise((r) => setTimeout(r, 180));
            /* v5.0.3：180ms 复核苏醒后必须严格核验代次、活跃引擎与隐藏态，彻底杜绝退回首页后 mpv 窗弹回盖住发现页！ */
            if (this.disposed || this.transitionEpoch !== epoch || this.active?.kind !== 'mpv' || this.modalHidden || this.mpvHiddenByMinimize) {
              break;
            }
            const pid2 = this.mpv.getPid();
            if (pid2 === null) break;
            const fresh = findWindowByPid(pid2);
            if (fresh && fresh !== this.mpvHwnd) this.mpvHwnd = fresh;
            let actual: { width: number; height: number } | null = null;
            try { actual = this.mpvHwnd ? getVisibleBounds(this.mpvHwnd) : null; } catch { actual = null; }
            if (!actual) break;
            const off = Math.abs(actual.width - want.width) > 40
              || Math.abs(actual.height - want.height) > 40;
            if (!off) break;
            if (this.mpvHwnd) {
              configureVideoWindow(this.mpvHwnd);
              placeWindow(this.mpvHwnd, want);
            }
          }
        } catch { /* 摆位失败留给后续 syncMpvBounds */ }
      }
    } else if (this.mpvHwnd) {
      // 非 mpv 模式：把残留的 mpv 窗口藏起来并解绑（不 hide 的话它会压住内嵌画面）
      try { setWindowVisible(this.mpvHwnd, false); } catch { /* */ }
      this.mpvHwnd = null;
      this.styledHwnd = null;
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
    /** v4.2.2：静默模式下绝不动原生窗口层级（会把隐藏窗拽上屏成白板） */
    if (!this.fullscreen && !HIDE_WINDOWS) {
      try { this.main.moveTop(); } catch { /* */ }
    }
  }

  private mpvVisible(): boolean {
    return !!this.mpvHwnd && isWindowVisible(this.mpvHwnd);
  }

  /**
   * **视频窗当前是否真在屏幕上呈现**（v4.2.5）。
   *
   * 静默验收/最小化时 gpu-next 会把每帧都记进 `frame-drop-count` ——
   * 那是**呈现层假丢帧**，不是管线撑不住。
   *
   * ⚠ **不能只看 `IsWindowVisible`**：静默模式把 mpv 摆在 `-32000,-32000`
   * （`WS_VISIBLE` 仍为真，实测 realFps 被扣成 27）。必须同时要求
   * 窗口**在虚拟桌面范围内**（坐标不是那个 -32000 哨兵值）。
   */
  isMpvPresenting(): boolean {
    if (this.active?.kind !== 'mpv') return true;
    if (!this.mpvVisible()) return false;
    try {
      const b = this.mpvHwnd ? getVisibleBounds(this.mpvHwnd) : null;
      if (!b) return false;
      /** -32000 是 Win32 的"摆到屏幕外"约定值；宽高 < 60 是占位窗 */
      return b.x > -30000 && b.y > -30000 && b.width >= 60 && b.height >= 60;
    } catch { return false; }
  }

  /**
   * 主窗口报告视频区变化（窗口态）。
   *
   * 入参是**渲染层 `getBoundingClientRect()` 量出来的 DIP**。这里要挡两种假量测：
   *   ① 舞台还没排版（宽高 0/1）—— 摆上去就是一片缩在角落的黑块；
   *   ② 量到的是整窗（`(0,0)` + 内容区尺寸）—— 摆上去就盖住导航与频道栏。
   * 两种都**丢弃**并保留上一次的有效值，绝不"照单全收"。
   */
  async setVideoRect(rect: DipRect, opts: { railOpen?: boolean } = {}): Promise<PhysicalRect | null> {
    if (typeof opts.railOpen === 'boolean') this.railOpen = opts.railOpen;
    const size = this.main.getContentSize();
    const cw = Number(size[0]) || 0;
    const ch = Number(size[1]) || 0;
    const plaus = isPlausibleStageRect(rect, cw, ch);
    if (!plaus.ok) {
      this.videoRectValid = false;
      this.log('[stage] 丢弃不可信的视频区量测：' + plaus.reason);
      /**
       * 不可信 → 立刻把内嵌视图藏起来。
       * 这一步是"用户点了侧边栏没反应"的止血点：宁可黑一下，
       * 也不能让视图留在旧位置继续拦截鼠标。
       */
      if (this.active?.kind === 'embed') this.applyEmbedBounds();
      return null;
    }
    this.videoDip = rect;
    this.videoRectValid = true;
    /**
     * **窗口态必须立刻把矩形裁进安全区再存**。
     *
     * 真机事故：渲染层上报了一个 `left=0, top=0`、宽高接近整窗的矩形
     * （播放页切换那一帧的中间态），`isPlausibleStageRect` 只否"恰好等于整窗"，
     * 略小一点的就放行了 —— 于是 `videoDip` 被污染成整窗，
     * `videoPhysical()` 算出 `0,0 2561x1440`，mpv 一把盖住左侧导航栏。
     *
     * 在**存入之前**裁剪（而不是只在使用处裁），是为了让
     * `videoDip` / `videoPhysical()` / `layoutHud()` 三处**永远共用同一个可信值**，
     * 不会出现"mpv 被裁了、HUD 没裁"这种半修状态。
     */
    if (!this.fullscreen) {
      const clamped = this.clampForMpv(rect);
      if (clamped) {
        this.videoDip = clamped;
      } else {
        this.videoDip = rect;     // 极端窄窗口：至少保留原值，下面的使用处仍会再裁一次
      }
      /** 记下窗口态最后一次有效舞台矩形，进出全屏时无损恢复（消除 360x1236 窄条闪烁） */
      this.windowedVideoDip = this.videoDip;
    } else {
      /** 全屏时只更新逻辑 videoDip，绝不覆写 windowedVideoDip */
      this.videoDip = rect;
    }
    /**
     * 内嵌模式：只改 `view.setBounds`（DIP），**绝不做物理换算**。
     * mpv 模式：走 `placeWindow`（物理像素，koffi）。
     * 两条路分开，就是为了不让"物理 vs DIP"混进同一个函数（旧项目那个 bug 的根因）。
     */
    if (this.modalHidden || this.mpvHiddenByMinimize || (typeof this.main.isMinimized === 'function' && this.main.isMinimized())) {
      return this.fullscreen ? this.fullscreenPhysical() : this.videoPhysical();
    }
    if (this.active?.kind === 'embed') {
      this.applyEmbedBounds();
      this.layoutHud();
      return this.fullscreen ? this.fullscreenPhysical() : this.videoPhysical();
    }
    let target: PhysicalRect;
    if (this.fullscreen) {
      target = this.fullscreenPhysical();
    } else {
      const safe = this.clampForMpv(this.videoDip);
      target = safe ? this.videoPhysicalOf(safe) : this.videoPhysical();
    }
    if (this.active?.kind === 'mpv' && this.mpvHwnd) {
      const got = this.placeMpvIfChanged(this.mpvHwnd, target);
      if (got) this.log(`[stage] mpv → ${got.x},${got.y} ${got.width}x${got.height}`);
    }
    this.hud.place(target);
    return target;
  }

  /**
   * **把 mpv 的物理目标矩形再套一层与内嵌同等强度的边界护栏**。
   *
   * 真机事故（日志实锤）：`[stage] mpv → 0,0 2561x1440` ——
   * mpv 铺满了整个内容区，把左侧 72px 导航栏完全盖住，用户点不到任何入口。
   *
   * 为什么 `isPlausibleStageRect` 没挡住：
   * 它只否掉「负坐标」和「**恰好等于**整窗」两种。
   * 而渲染层在播放页切换的某一帧上报了 `left=0, top=0, width=内容区-1` 这种
   * "几乎整窗"的矩形 —— 尺寸比内容区略小，就不算"等于整窗"，于是被放行。
   *
   * 正确做法：**窗口态一律走 `clampEmbedRect`**（内嵌视图用的是同一套），
   * 不管渲染层报什么，结果一定落在
   *   x ≥ 72 / y ≥ 52 / right ≤ 内容区−频道栏 / bottom ≤ 内容区−底栏
   * 的盒子里。全屏态才铺满（那是用户明确要的）。
   */
  private clampForMpv(rect: DipRect): DipRect | null {
    if (this.fullscreen) return rect;      // 全屏由 fullscreenPhysical() 负责，不在此裁
    const size = this.main.getContentSize();
    const cw = Number(size[0]) || 0;
    const ch = Number(size[1]) || 0;
    const r = clampEmbedRect({
      rect,
      contentWidth: cw,
      contentHeight: ch,
      railOpen: this.railOpen,
      fullscreen: false,
      sidebarWidth: this.sidebarDip,
      topbarHeight: this.cinemaChrome ? 0 : CHROME_DIP.topbarH,
    });
    if (!r.rect) {
      this.log('[stage] mpv 目标矩形被裁成空（空间不足）：' + r.reason);
      return null;
    }
    if (r.clamped) {
      this.log(`[stage] mpv 舞台矩形已裁进安全区（${r.reason}）`
        + ` → ${r.rect.left},${r.rect.top} ${r.rect.width}x${r.rect.height}`);
    }
    return r.rect;
  }

  /**
   * **认领 mpv 的视频窗口并立刻配样式 + 摆位**（幂等，可以随便调）。
   *
   * 触发时机：
   *  · `video-reconfig` / `file-loaded`（窗口刚被 mpv 建出来）
   *  · `syncMpvBounds` 入口
   *  · `win32Snapshot` 自愈
   *
   * 句柄"有效"的判据是**两个**：活着 + 宽高都 ≥ 60px。
   * 只判存活会锁死在 mpv 的 `1x1` 占位窗上（v3.1.0 真机踩过）。
   *
   * @returns 认领成功后返回句柄，否则 `null`
   */
  private claimMpvWindowIfNeeded(): bigint | null {
    if (this.active?.kind !== 'mpv') return null;
    const pid = (() => { try { return this.mpv.getPid(); } catch { return null; } })();
    if (pid === null) return null;

    const sane = (h: bigint | null): boolean => {
      if (!h) return false;
      try {
        const b = getVisibleBounds(h);
        return !!b && b.width >= 60 && b.height >= 60;
      } catch {
        /** 量不到（原生层不可用 / 单测替身）按可用处理，别无限重找 */
        return true;
      }
    };

    if (!sane(this.mpvHwnd)) {
      let found: bigint | null = null;
      try { found = findWindowByPid(pid); } catch { found = null; }
      if (found) {
        this.mpvHwnd = found;
        this.log('[stage] 认领 mpv 窗口 ' + String(found));
      }
    }
    if (!this.mpvHwnd) return null;

    /**
     * **样式只在"新认领到句柄"那一次配**（v3.4.0 真机定案）。
     *
     * 这个方法是幂等的，但它被 `syncMpvBounds` 在**每次 resize/move（16ms 防抖）**
     * 时调用。真机实测：每次都对同一个窗口再跑一遍
     * `configureVideoWindow`（SetWindowLong 改 exStyle）+ `stripResizableFrame`
     * （SWP_FRAMECHANGED），会让 mpv 的鼠标输入层失效 ——
     * `verify:v330` 的真实 SendInput 单击/双击全部打不进去
     * （`WindowFromPoint` 命中 mpv，但 `sb-click` 事件数 = 0）。
     *
     * 现在：**新句柄**才配样式（窗口重建后 exStyle 回到默认，那时必须重配）；
     * 老句柄只做摆位。`applyLayerOrder` 里另有它自己的幂等重配，覆盖"窗口被
     * mpv 重建"的路径。
     */
    const fresh = this.mpvHwnd !== this.styledHwnd;
    if (fresh) {
      try { configureVideoWindow(this.mpvHwnd); } catch { /* */ }
      if (process.env['STARBASE_NO_FRAMECHANGE'] !== '1') {
        try { stripResizableFrame(this.mpvHwnd); } catch { /* */ }
      }
      if (process.env['STARBASE_NO_OWNER'] !== '1' && !HIDE_WINDOWS && this.mainHwnd) {
        try { setOwner(this.mpvHwnd, this.mainHwnd); } catch { /* */ }
      }
      this.styledHwnd = this.mpvHwnd;
      this.log('[stage] 已为新句柄配置视频窗样式 ' + String(this.mpvHwnd));
    } else {
      /**
       * **老句柄也不能假设样式还在**（v4.2.5 真机）。
       *
       * mpv 的 vo 重建 / `--keep-open` 复位会把 exStyle 打回默认，
       * 而 `styledHwnd` 仍等于同一个句柄 → 上一分支跳过 → **视频窗丢 TOOLWINDOW**，
       * 任务栏多出第二个图标（S9 实测 `ex=0x100`）。
       * 这里只做 `GetWindowLong` 读校验（零副作用，不触发 FRAMECHANGED），
       * 缺位才补写一次 exStyle —— 不碰 GWL_STYLE，不会打坏 mpv 输入层。
       */
      try {
        if ((getExStyle(this.mpvHwnd) & WS_EX_TOOLWINDOW) === 0) {
          configureVideoWindow(this.mpvHwnd);
          this.log('[stage] 视频窗样式被 mpv 重置 → 已补回 TOOLWINDOW');
        }
      } catch { /* 原生层不可用时忽略 */ }
    }

    /**
     * **HUD 必须绑在 mpv 之下（owner = mpvHwnd）**（v3.6.1 真机根因）。
     *
     * HUD 与 mpv 都是 mainHwnd 的 owned window 时，两者是**兄弟关系**：
     * owned window 只保证"浮在自己的 owner 之上"，兄弟之间按 z 序决定。
     * mpv 晚于 HUD 建窗（起播才建），于是它压在 HUD 上 ——
     * 真机 `WindowFromPoint` 在每个 fx-opt 按钮中心都命中 `mpv`，
     * HUD 的 DOM 事件数为 0，用户点「画面增强」里的按钮毫无反应。
     *
     * 把 HUD 的 owner 改成 mpvHwnd 之后，HUD 就**必然**浮在 mpv 之上
     * （owned window 的硬保证），且随 mpv 一起沉底，不需要 topmost。
     *
     * ⚠ 与样式配置同理，只在**新句柄**上绑一次：这个方法被 resize/move
     * （16ms 防抖）反复调用，每次都对 HUD 跑 SetWindowLongPtr 会打乱 z 序。
     */
    if (fresh && this.mpvHwnd) {
      try { this.hud.setOwnerTo(this.mpvHwnd); } catch { /* 单测替身 */ }
      this.log('[stage] HUD 属主链已绑到 mpv ' + String(this.mpvHwnd));
    }
    /**
     * ⚠ **摆放必须用"裁剪后"的目标矩形**，不能直接用 `videoPhysical()`。
     *
     * 真机事故（v3.4.0 首轮）：全屏 → 窗口态切换的那一帧，
     * `videoDip` 还是全屏时量到的大矩形（`2560×1440` 内容区），
     * 未裁剪的 `videoPhysical()` 于是算出 `360,96 360x1260` ——
     * mpv 被摆成一个又窄又高的怪窗，`verify:v330` 的
     * 「HUD 双击退全屏」直接判失败。
     *
     * 口径与 `syncMpvBounds` **完全一致**：全屏用整屏，窗口态先 `clampForMpv`。
     */
    const want = this.fullscreen ? this.fullscreenPhysical() : this.targetStagePhysical();
    if (!want) return this.mpvHwnd;
    try {
      const got = placeWindow(this.mpvHwnd, want);
      if (got && (got.width !== want.width || got.height !== want.height)) {
        placeWindow(this.mpvHwnd, want);
      }
    } catch { /* 摆位失败留给后续 syncMpvBounds */ }
    return this.mpvHwnd;
  }

  /**
   * **把 mpv 窗口强行钉回舞台矩形**（不依赖渲染层上报）。
   *
   * 与 `relayoutActive()` 的区别：
   *  · `relayoutActive` 是"用现有状态再摆一次"，给起播后那一帧用；
   *  · `syncMpvBounds(why)` 是**带对账的强制同步**：算出来的物理矩形会与
   *    主窗客户区做一次溢出检查并写日志，用于 `video-reconfig` / 主窗
   *    move/resize/maximize/restore 这些"必须立刻对齐"的时刻。
   */
  /** 渲染层高层弹窗打开/关闭时临时让位原生视频层（引用计数支持多弹窗交错开关） */
  setModalOpen(open: boolean): void {
    const prev = this.modalHidden;
    if (open) {
      this.modalCount++;
    } else {
      this.modalCount = Math.max(0, this.modalCount - 1);
    }
    const next = this.modalCount > 0;
    if (next === prev) return;
    if (next) {
      this.modalHidden = true;
      this.lastPlacedMpv = null;
      if (this.menuOpen) {
        this.menuOpen = false;
        this.disarmMenuZGuard();
        try { this.onMenuClosedByClick?.(); } catch { /* */ }
      }
      try { this.hud.hideHard(); } catch { /* */ }
      if (this.mpvHwnd && this.active?.kind === 'mpv') {
        try { setWindowVisible(this.mpvHwnd, false); } catch { /* */ }
      }
      if (this.active?.kind === 'embed') {
        try { this.embed?.hideView?.(); } catch { /* */ }
      }
    } else {
      this.modalHidden = false;
      if (!this.mpvHiddenByMinimize) {
        if (this.active?.kind === 'mpv') {
          this.syncMpvBounds('modal-close');
          if (this.mpvHwnd) {
            try { setWindowVisible(this.mpvHwnd, true); } catch { /* */ }
          }
          if (this.centerOverlayActive) {
            this.presentHudAboveVideo();
            this.onHudVisible?.(true);
          }
        } else if (this.active?.kind === 'embed') {
          this.applyEmbedBounds();
          this.layoutHud();
        }
      }
    }
  }

  /** v4.6.6：渲染层高层弹窗是否打开（Esc 要放行给弹窗，不能直接关播放） */
  isModalOpen(): boolean {
    return this.modalHidden;
  }

  /** 按当前活跃引擎分流同步几何（mpv / embed 各走各路，空闲与最小化静默跳过） */
  private syncActiveBounds(why = ''): void {
    if (this.disposed || this.mpvHiddenByMinimize || this.modalHidden) return;
    try { if (typeof this.main.isMinimized === 'function' && this.main.isMinimized()) return; } catch { /* */ }
    if (this.active?.kind === 'embed') {
      this.applyEmbedBounds();
      this.layoutHud();
      return;
    }
    if (this.active?.kind === 'mpv') {
      this.syncMpvBounds(why);
    }
  }

  syncMpvBounds(why = ''): void {
    /** 停播 / 切到内嵌 / 主窗最小化 / 模态弹窗打开时绝不触发 SetWindowPos */
    if (this.active?.kind !== 'mpv' || this.mpvHiddenByMinimize || this.modalHidden) return;
    try { if (typeof this.main.isMinimized === 'function' && this.main.isMinimized()) return; } catch { /* */ }
    this.claimMpvWindowIfNeeded();
    if (this.fullscreen) {
      const target = this.fullscreenPhysical();
      this.placeHudAndMpv(target);
      if (why) this.log(`[stage] 同步 mpv（全屏 · ${why}）→ ${target.x},${target.y} ${target.width}x${target.height}`);
      return;
    }
    /**
     * 窗口态：先用**裁剪后**的 DIP 算物理矩形。
     * `videoDip` 在 `setVideoRect` 里已经裁过，这里再裁一次是幂等兜底
     * （`relayoutActive` / `video-reconfig` 可能在 setVideoRect 之前就触发）。
     */
    const safeDip = this.videoRectValid ? this.clampForMpv(this.videoDip) : this.safeMpvDip();
    if (!safeDip) {
      this.log('[stage] syncMpvBounds 放弃：没有可用的安全矩形');
      return;
    }
    const target = this.videoPhysicalOf(safeDip);
    this.placeHudAndMpv(target);
    if (why) {
      /**
       * 对账日志：把**算出来的**与主窗客户区宽度一起打出来。
       * 一旦出现 `right > 客户区右边界`，日志里立刻能看出来（不用等用户截图）。
       */
      const client = this.mainHwnd ? getClientBounds(this.mainHwnd) : null;
      const over = client && (target.x + target.width > client.x + client.width + 1 || target.x < client.x - 1);
      this.log(`[stage] 同步 mpv（窗口态 · ${why}）→ ${target.x},${target.y} ${target.width}x${target.height}`
        + (client ? ` · 客户区 x=${client.x} w=${client.width}` : '')
        + (over ? ' ⚠ 越界！' : ''));
    }
  }

  /** v5.1.2/v5.1.3：若句柄与目标物理矩形完全一致（含全屏 +1px FSO 裁剪等价）且窗口已可见，跳过冗余 SetWindowPos */
  private placeMpvIfChanged(hwnd: bigint, target: PhysicalRect, force = false): PhysicalRect | null {
    const prev = this.lastPlacedMpv;
    if (
      !force
      && prev
      && prev.hwnd === hwnd
      && (
        (prev.tx === target.x && prev.ty === target.y && prev.tw === target.width && prev.th === target.height)
        || (prev.x === target.x && prev.y === target.y && prev.w === target.width && prev.h === target.height)
      )
      && isWindowVisible(hwnd)
    ) {
      return null;
    }
    const got = placeWindow(hwnd, target);
    if (got) {
      this.lastPlacedMpv = {
        hwnd,
        tx: target.x, ty: target.y, tw: target.width, th: target.height,
        x: got.x, y: got.y, w: got.width, h: got.height,
      };
    }
    return got;
  }

  /** 同时摆 mpv 与 HUD（两者必须用同一个矩形，否则 HUD 菜单会对不上画面） */
  private placeHudAndMpv(target: PhysicalRect): void {
    if (this.mpvHwnd) {
      const got = this.placeMpvIfChanged(this.mpvHwnd, target);
      if (got) this.log(`[stage] mpv → ${got.x},${got.y} ${got.width}x${got.height}`);
    }
    this.layoutHud();
  }

  /**
   * **主窗口全生命周期跟随**（move / resize / maximize / restore / minimize）。
   *
   * 真机事故：拖动或缩放主窗后 mpv 不跟，画面停在旧位置（左右露出一条桌面）。
   * Electron 的 `resize` 事件在拖动过程中会高频触发，所以这里做 60ms 防抖，
   * 否则每次鼠标移动都 `SetWindowPos` 一次会把 mpv 抖成幻灯片。
   */
  bindMainWindowTracking(): void {
    if (this.trackingBound) return;
    this.trackingBound = true;
    const syncSoon = (why: string): void => {
      if (this.syncTimer) clearTimeout(this.syncTimer);
      /**
       * **16ms = 一帧**（v3.2.0 从 60ms 降下来）。
       *
       * 60ms 拖窗时代价是肉眼可见的"视频画面落后主窗半个身位"——
       * 用户拖动窗口时能看到视频区边缘露出一条背景色。
       * 16ms 在 60Hz 屏上正好一帧，拖动时视频紧贴窗框。
       * 仍然保留防抖（同一帧内多次 resize 只摆一次），
       * 避免每次鼠标移动都 `SetWindowPos` 把 mpv 抖成幻灯片。
       */
      this.syncTimer = setTimeout(() => {
        this.syncTimer = null;
        try { this.syncActiveBounds(why); } catch { /* 窗口正在销毁时忽略 */ }
      }, 16);
    };

    const onResize = (): void => { syncSoon('resize'); };
    const onMove = (): void => { syncSoon('move'); };
    const onMaximize = (): void => { this.wasMaximized = true; syncSoon('maximize'); };
    const onUnmaximize = (): void => { this.wasMaximized = false; syncSoon('unmaximize'); };
    const onRestore = (): void => { syncSoon('restore'); };

    /**
     * **最小化必须把 mpv/HUD 一起藏掉**。
     * mpv 是独立顶层窗口，主窗最小化时它不会自动跟着最小化 ——
     * 结果是"主程序缩到任务栏了，画面还浮在桌面上"。
     */
    const onMinimize = (): void => {
      try { this.hud.hideHard(); } catch { /* */ }
      if (this.mpvHwnd) { try { setWindowVisible(this.mpvHwnd, false); } catch { /* */ } }
      this.lastPlacedMpv = null;
      this.mpvHiddenByMinimize = true;
    };
    /**
     * 恢复：按最新坐标重新显示。
     * 注意顺序 —— **先摆位再显示**，否则会看到窗口从旧位置"跳"到新位置。
     */
    const onRestoreFromMin = (): void => {
      if (!this.mpvHiddenByMinimize) return;
      this.mpvHiddenByMinimize = false;
      if (this.modalHidden) return;
      this.syncMpvBounds('restore-from-minimize');
      if (this.mpvHwnd && this.active?.kind === 'mpv') {
        try { setWindowVisible(this.mpvHwnd, true); } catch { /* */ }
      }
      if (this.fullscreen) {
        try { this.showHud(); } catch { /* */ }
      } else if (this.centerOverlayActive && this.active?.kind === 'mpv') {
        this.presentHudAboveVideo();
        this.onHudVisible?.(true);
      }
    };

    this.main.on('resize', onResize);
    this.main.on('move', onMove);
    this.main.on('maximize', onMaximize);
    this.main.on('unmaximize', onUnmaximize);
    this.main.on('restore', () => { onRestore(); onRestoreFromMin(); });
    this.main.on('minimize', onMinimize);

    /**
     * 主窗自己进出全屏（用户按 F11 / 系统手势）时也要跟随：
     * 这是"Electron 侧全屏了但我们不知道"的唯一入口，必须收口。
     */
    this.main.on('enter-full-screen', () => {
      if (!this.fullscreen) { this.fullscreen = true; }
      this.syncActiveBounds('main-enter-full-screen');
    });
    this.main.on('leave-full-screen', () => {
      if (this.fullscreen) { this.fullscreen = false; }
      this.stopAutoHide();
      if (this.windowedVideoDip) {
        this.videoDip = this.windowedVideoDip;
        this.videoRectValid = true;
      }
      /**
       * 若主窗刚离开全屏但 Windows 尚未把客户区缩回普通窗口尺寸（client.width 仍等于整屏宽），
       * 此时摆位会把 mpv 错放到 client.x=0 坐标闪一帧 → 留给紧随的 move/resize 与退全屏补刷摆正。
       */
      const client = this.mainHwnd ? getClientBounds(this.mainHwnd) : null;
      const fs = this.fullscreenPhysical();
      const stillFullClient = client && client.width >= fs.width - 2;
      if (!stillFullClient) this.syncActiveBounds('main-leave-full-screen');
      const keepCenter = this.centerOverlayActive && !this.modalHidden && !this.mpvHiddenByMinimize && this.active?.kind === 'mpv';
      if (keepCenter) {
        this.presentHudAboveVideo();
      } else {
        this.setHudVisible(this.menuOpen);
      }
      this.onFullscreen?.(false, this.hud.isVisible());
    });
  }

  async relayoutActive(): Promise<void> {
    if (this.modalHidden || this.mpvHiddenByMinimize || (typeof this.main.isMinimized === 'function' && this.main.isMinimized())) {
      return;
    }
    if (this.active?.kind === 'embed') {
      this.applyEmbedBounds();
    } else if (this.active?.kind === 'mpv' && this.mpvHwnd) {
      /**
       * 窗口态走**裁剪后**的 DIP（`clampForMpv`），与 `syncMpvBounds` 同一口径 ——
       * 两处若用不同口径，`video-reconfig` 与"起播后重摆"会打架。
       */
      if (this.fullscreen) {
        placeWindow(this.mpvHwnd, this.fullscreenPhysical());
      } else {
        /**
         * 与 `syncMpvBounds` 统一走 `safeMpvDip()`（含 44px 标题栏让位），
         * 避免渲染层尚未上报时把 mpv 压到顶部返回/关闭栏上。
         */
        const base = this.videoRectValid ? this.videoDip : this.safeMpvDip();
        const safe = this.clampForMpv(base);
        placeWindow(this.mpvHwnd, safe ? this.videoPhysicalOf(safe) : this.videoPhysicalOf(base));
      }
    }
    this.layoutHud();
  }

  /** 诊断：是否已拿到可信的视频区量测（起播前置检查用） */
  hasValidVideoRect(): boolean { return this.videoRectValid; }

  /**
   * 右侧频道栏开/关（渲染层如实上报）。
   *
   * 频道栏一关，舞台就变宽 —— 内嵌视图必须跟着重摆，否则会留下一条黑边
   * （或者反过来，频道栏展开后视图还压在上面）。
   */
  setRailOpen(open: boolean): void {
    if (this.railOpen === open) return;
    this.railOpen = open;
    if (this.active?.kind === 'embed') this.applyEmbedBounds();
    /**
     * **`mpv` 也必须立刻重摆**（v3.2.0 修 420px 黑边）。
     *
     * 原来只重排 `embed`，`mpv` 要等下一次 `setVideoRect`/窗口事件才更新 ——
     * 而播放页切到单集时（右侧选集栏消失）没有任何窗口事件，
     * 于是 `mpv` 一直停在"扣了 280px"的旧宽度上，右边留一条大黑边。
     * 这里用已存的 `videoDip` 重算一次物理矩形并摆位。
     */
    if (this.active?.kind === 'mpv' && this.videoRectValid) {
      void this.relayoutActive();
    }
  }

  /** 诊断：当前布局上下文（DIP） */
  layoutSnapshot(): {
    contentWidth: number; contentHeight: number; railOpen: boolean;
    fullscreen: boolean; videoRectValid: boolean;
    videoDip: { left: number; top: number; width: number; height: number };
  } {
    const size = this.main.getContentSize();
    return {
      contentWidth: Number(size[0]) || 0,
      contentHeight: Number(size[1]) || 0,
      railOpen: this.railOpen,
      fullscreen: this.fullscreen,
      videoRectValid: this.videoRectValid,
      videoDip: {
        left: this.videoDip.left, top: this.videoDip.top,
        width: this.videoDip.width, height: this.videoDip.height,
      },
    };
  }

  /* ============================================================
     全屏
     ============================================================ */

  /**
   * **真实 Win32 几何快照**（物理像素）——真机验收的唯一可信来源。
   *
   * 全部用 `GetWindowRect` / `GetClientRect` + `ClientToScreen` 读**真实窗口**，
   * 不用任何 JS 侧缓存：
   *  · `mpv` 是否真的压进了底栏/侧栏 —— 必须和客户区矩形逐像素比；
   *  · `hud` 是否真的不可见 —— 必须 `IsWindowVisible`，JS 缓存会脱钩
   *    （`setVisible(false)` 之后被外部 ShowWindow 唤醒过，缓存仍是 false）。
   */
  /**
   * **忘掉缓存的 mpv 窗口句柄**。
   *
   * 必须在 `mpv:stop` 里 `mpv.dispose()` **之后**调用。原因：
   * `dispose()` 把 mpv 进程整个退掉，但协调器里的 `mpvHwnd` 还指着
   * **那个已死的窗口**。下一次 `applyLayerOrder()` 看到 `mpvHwnd` 非空
   * 就跳过 `findWindowByPid()`，于是**新起的 mpv 窗口永远不会被摆位、
   * 也不会被配上 TOOLWINDOW/NOACTIVATE 样式** —— 真机表现为
   * "关了再续播，画面跑到别处 / 诊断接口回 `mpv: null`"。
   */
  forgetMpvWindow(): void {
    /** 关播就立刻停守卫与过期摆位定时，别让它继续摆一个已死的窗口 */
    this.bumpEpoch();
    this.stopClaimGuard();
    this.mpvHwnd = null;
    this.lastPlacedMpv = null;
    this.styledHwnd = null;
    this.pendingInitialGeometry = null;
  }

  detachActiveEngine(): void {
    this.bumpEpoch();
    this.active = null;
  }

  win32Snapshot(): import('../../shared/ipc-contract').StageWin32Snapshot {
    /**
     * **自愈：句柄丢了或已经死了就现找一个。**
     *
     * `mpvHwnd` 平时由 `applyLayerOrder()` 在重排时填充。但"关播 → 再起播"
     * 这条路径上窗口是**新建的**：如果缓存里还留着上一个进程的句柄，
     * 光判 `!this.mpvHwnd` 是不够的（非空但已死）。这里用
     * `getVisibleBounds()` 做一次存活探测，失败就按 PID 重找。
     */
    if (this.active?.kind === 'mpv') {
      const alive = this.mpvHwnd
        ? (() => { try { return getVisibleBounds(this.mpvHwnd!) !== null; } catch { return false; } })()
        : false;
      /**
       * **"活着"还不够，还得"像个视频窗口"**（v3.1.0 真机）。
       *
       * mpv 起播瞬间会建出多个 HWND，`applyLayerOrder()` 可能先缓存到一个
       * 2x2 的辅助窗口；它一直存活，于是旧判据（只看 `getVisibleBounds` 非 null）
       * 永远不会自愈 —— 诊断接口回报 `mpv=260,39 2x2`，
       * 验收看到"mpv 压侧栏 / 宽度不对"，实际画面几何（日志里的
       * `368,117 1512x1128`）完全正确。
       *
       * 判据：宽度 < 60px 或高度 < 60px 的句柄一律不认，按 PID 重挑面积最大的。
       */
      const sane = (() => {
        if (!this.mpvHwnd) return false;
        try {
          const b = getVisibleBounds(this.mpvHwnd!);
          if (!b) return false;
          return b.width >= 60 && b.height >= 60;
        } catch { return false; }
      })();
      if (!alive || !sane) {
        try {
          const pid = this.mpv.getPid();
          if (pid !== null) {
            const found = findWindowByPid(pid);
            if (found) this.mpvHwnd = found;
          }
        } catch { /* 拿不到就保持 null */ }
      }
    }
    const rectOf = (h: bigint | null): { x: number; y: number; width: number; height: number } | null => {
      if (!h) return null;
      try {
        const r = getVisibleBounds(h);
        return r ? { x: r.x, y: r.y, width: r.width, height: r.height } : null;
      } catch { return null; }
    };
    const hudHwnd = (() => { try { return this.hud.getHwnd(); } catch { return null; } })();
    const d = this.currentDisplay();
    /** 引擎 PID：验收用它做 `WindowFromPoint === mpv` 的锚点，避免拿错实例 */
    const enginePid = (() => {
      if (this.active?.kind !== 'mpv') return null;
      try { return this.mpv.getPid(); } catch { return null; }
    })();
    return {
      ok: !!this.mainHwnd,
      client: (() => {
        if (!this.mainHwnd) return null;
        try {
          const c = getClientBounds(this.mainHwnd);
          return c ? { x: c.x, y: c.y, width: c.width, height: c.height } : null;
        } catch { return null; }
      })(),
      mainWindow: rectOf(this.mainHwnd),
      /** v4.2.2：静默门禁要断言"桌面上恒无窗口"，必须能读到主窗真实可见性 */
      mainVisible: !!this.mainHwnd && (() => { try { return isWindowVisible(this.mainHwnd!); } catch { return false; } })(),
      mpv: rectOf(this.mpvHwnd),
      mpvVisible: !!this.mpvHwnd && (() => { try { return isWindowVisible(this.mpvHwnd!); } catch { return false; } })(),
      mpvPid: enginePid,
      hud: rectOf(hudHwnd),
      hudVisible: !!hudHwnd && (() => { try { return isWindowVisible(hudHwnd!); } catch { return false; } })(),
      /**
       * **HUD 的逻辑可见态 + 菜单/全屏态**（v4.0.3）。
       *
       * `hudVisible` 读的是 Win32 `IsWindowVisible`，静默验收（主窗从不 show）
       * 下 owned window 天然为 false —— 那时只能看这几个逻辑字段判断代码路径
       * 有没有真的执行。真机前台跑时两者一致。
       */
      hudState: (() => {
        try { return this.getFullscreenState(); } catch { return null; }
      })(),
      scaleFactor: Number(d.scaleFactor) || 1,
      fullscreen: this.fullscreen,
      engine: this.active?.kind ?? null,
    };
  }

  private fullscreenPhysical(): PhysicalRect {
    const d = this.currentDisplay();
    try {
      const dipToScreen = (screen as unknown as { dipToScreenRect?: (win: BrowserWindow | null, rect: { x: number; y: number; width: number; height: number }) => { x: number; y: number; width: number; height: number } }).dipToScreenRect;
      if (typeof dipToScreen === 'function') {
        const sr = dipToScreen(null, d.bounds);
        if (sr && Number.isFinite(sr.width) && Number.isFinite(sr.height) && sr.width > 0 && sr.height > 0) {
          return physicalRect(Math.round(sr.x), Math.round(sr.y), Math.round(sr.width), Math.round(sr.height));
        }
      }
    } catch { /* fallback */ }
    return fullscreenVideoPhysical({ id: d.id, bounds: d.bounds, scaleFactor: d.scaleFactor });
  }

  async setFullscreen(on: boolean): Promise<StageGeometry> {
    if (on) { this.modalCount = 0; this.modalHidden = false; }
    /**
     * **绝不短路——这是"进全屏退不出来"的核心修复点之一。**
     *
     * 旧写法 `if (this.fullscreen === on) return`。问题在于 `this.fullscreen`
     * 只是个缓存：主窗可能已被系统/用户手势切到全屏（`enter-full-screen`），
     * 而缓存仍是 false；此时按 Esc 调 `setFullscreen(false)`，缓存判定"本来就没全屏"
     * 直接 return —— **主窗仍停留在全屏**，而 Esc 也再没有别的出口。
     * 用户看到的就是"按 Esc、双击都退不出来"。
     *
     * 现在的判据是**双源**：缓存 or `main.isFullScreen()`，任一为真就执行完整退出流程。
     */
    const actual = this.main.isFullScreen();
    if (on && this.fullscreen && actual) {
      // 真·已经全屏：仍然重摆一次（幂等，防 HUD/引擎坐标漂移）
      this.syncMpvBounds('setFullscreen(true) 幂等重摆');
      return this.getGeometry();
    }
    if (!on && !this.fullscreen && !actual) {
      // 真·已经不在全屏：不做无用功
      return this.getGeometry();
    }

    const epoch = this.bumpEpoch();
    const myFsEpoch = ++this.fsEpoch;
    const prevFs = this.fullscreen;
    this.fullscreen = on;
    if (on) {
      /**
       * 记录进入前的最大化状态与窗口态舞台矩形：退全屏时无损恢复成"用户原来的样子"，
       * 既不会把原本最大化的主窗缩成小窗，也不会拿全屏 2560x1440 去裁成 360x1236 窄条。
       */
      if (this.videoRectValid) this.windowedVideoDip = this.videoDip;
      if (this.pipActive) this.setPip(false);
      try { this.wasMaximized = this.main.isMaximized(); } catch { this.wasMaximized = false; }
      this.log(`[stage] 全屏 → 开（进入前${this.wasMaximized ? '已最大化' : '普通窗口'}）`);
    } else {
      if (this.windowedVideoDip) {
        this.videoDip = this.windowedVideoDip;
        this.videoRectValid = true;
      }
      this.log(`[stage] 全屏 → 关（缓存=${prevFs} 实际=${actual}）`);
    }
    /** 立刻同步全屏标志给渲染层，避免异步动画/层级重排窗口期内渲染层滞留在旧全屏态 */
    this.onFullscreen?.(this.fullscreen, this.hud.isVisible());

    /**
     * v4.2.2：**静默模式不调系统 `setFullScreen`**。
     *
     * 实测：在 `STARBASE_HIDE_WINDOWS=1` 下（窗口从未 show 过）调它，
     * 系统会把隐藏主窗强行拽到屏幕上，显示成 1360×860 的纯白空板。
     * 全屏状态机、离屏几何与 HUD 逻辑照常走，只是不碰那个原生 API。
     */
    if (HIDE_WINDOWS) {
      this.log(`[stage] 静默模式跳过 setFullScreen(${on})`);
    } else {
      try { this.main.setFullScreen(on); } catch (e) { this.log('[stage] setFullScreen 失败: ' + (e as Error).message); }
      if (!on && this.wasMaximized) {
        try { this.main.maximize?.(); } catch { /* */ }
      }
    }

    // 等 Electron 把窗口尺寸真正切过去（全屏是异步的）
    await sleep(on ? 320 : 220);
    if (this.disposed || this.fsEpoch !== myFsEpoch) return this.getGeometry();

    /**
     * 两种引擎分别摆位：
     *   · 内嵌（央视）：视图铺满**主窗口内容区**（全屏时内容区=整屏）——纯 DIP，不换算；
     *   · mpv：铺满当前显示器的整块物理矩形。
     * 另外**全屏时也要重排一次层级**（HUD 属主/尺寸都变了）。
     */
    if (this.active?.kind === 'embed') {
      this.applyEmbedBounds();
      for (const delay of [60, 200, 420]) {
        this.scheduleLayoutTimer(delay, epoch, () => {
          if (this.active?.kind !== 'embed') return;
          this.applyEmbedBounds();
        });
      }
    } else if (this.fullscreen) {
      if (this.mpvHwnd) placeWindow(this.mpvHwnd, this.fullscreenPhysical());
    } else {
      const safe = this.clampForMpv(this.videoDip);
      if (this.mpvHwnd) {
        placeWindow(this.mpvHwnd, safe ? this.videoPhysicalOf(safe) : this.videoPhysicalOf(this.safeMpvDip()));
      }
    }
    await this.applyLayerOrder(HIDE_WINDOWS ? { claimWindow: 'quick' } : {});
    if (this.disposed || this.fsEpoch !== myFsEpoch) return this.getGeometry();
    this.layoutHud();

    if (on) {
      this.showHud();
    } else {
      this.stopAutoHide();
      // 退全屏：菜单打开或暂停居中浮层激活时保持 HUD 可见，避免暂停图标被吞
      const keepCenter = this.centerOverlayActive && !this.modalHidden && !this.mpvHiddenByMinimize && this.active?.kind === 'mpv';
      if (keepCenter) this.presentHudAboveVideo();
      else this.setHudVisible(this.menuOpen);
      /**
       * **退全屏必须补刷两次**：Windows 退全屏有 200~400ms 的动画，
       * 动画期间 `getClientBounds` 拿到的还是全屏尺寸，我们按它算的矩形是错的。
       * 50ms / 150ms 各补一次，等动画收尾后把 mpv 精确钉回窗口态舞台。
       */
      for (const delay of [50, 150]) {
        this.scheduleLayoutTimer(delay, epoch, () => {
          if (this.disposed || this.fullscreen) return;
          this.syncMpvBounds(`退全屏补刷 ${delay}ms`);
        });
      }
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
    if (k === 'Escape') { this.actEscape(); return; }
    if (k === 'f' || k === 'F') { this.actToggleFullscreen(); return; }
    if (k === ' ') { this.actTogglePause(); return; }
    if (k === 'm' || k === 'M') { this.actToggleMute(); return; }
    if (k === 'ArrowUp') { this.actVolume(5); return; }
    if (k === 'ArrowDown') { this.actVolume(-5); return; }
    if (k === 'ArrowLeft') { this.actSeek(-10); return; }
    if (k === 'ArrowRight') { this.actSeek(10); return; }
  }

  /* ============================================================
     **四层统一的动作方法**（mpv IPC / HUD / 主窗 / 央视视图 全部调这里）
     ============================================================ */

  /**
   * `sb-escape` / Esc：**两段语义，绝不误关视频**。
   *
   *  ① 菜单开着 → 先关菜单（用户最可能想关的是菜单）；
   *  ② 在全屏（缓存 or 主窗实际）→ **无条件退全屏**，回到窗口态；
   *  ③ 窗口态且在播放 → 关闭播放并清缓存、回文件列表。
   *
   * 第 ③ 步要交给上层（渲染层有"回网盘目录"的完整闭环：停播 + 清缓存 +
   * 硬藏 HUD + 恢复浏览位置），所以这里用回调而不是直接 stop。
   */
  actEscape(): void {
    /**
     * **跨层去重（与双击同一类 bug）**：mpv 的 `ESC` 绑定与主窗
     * `before-input-event` 会各报一次同一个物理按键。第一下退全屏、
     * 第二下就落到"关闭播放"分支 —— 用户按一次 Esc 结果视频被关掉。
     * 冷却窗口与全屏切换共用，语义天然一致（都是"一次物理动作"）。
     */
    const now = Date.now();
    if (now - this.lastEscapeAt < DOUBLE_CLICK_COOLDOWN_MS) {
      this.log(`[stage] 忽略重复的 Esc（距上次 ${now - this.lastEscapeAt}ms，跨层去重）`);
      return;
    }
    this.lastEscapeAt = now;
    if (this.menuOpen) {
      this.setMenuOpen(false);
      try { this.onMenuClosedByClick?.(); } catch { /* */ }
      return;
    }
    if (this.sidePanelOpen) {
      this.sidePanelOpen = false;
      try { this.onMenuClosedByClick?.(); } catch { /* */ }
      return;
    }
    const actual = this.main.isFullScreen();
    if (this.fullscreen || actual) {
      void this.setFullscreen(false);
      return;
    }
    /** 窗口态：通知上层"请求关闭播放"（上层负责停播 + 清缓存 + 切页） */
    this.onRequestClose?.();
  }

  /**
   * `sb-toggle-fullscreen` / f / F / 双击：进入或退出全屏（统一真源）。
   *
   * **跨输入层去重**：全屏是「切换」语义，两层同时触发就会自己抵消掉
   * （真机日志：`全屏 → 开` 340ms 后紧接着 `全屏 → 关`）。
   * 冷却窗口比 mpv 的双击判定窗口（350ms）略宽，保证「同一个双击事件
   * 被两层各报一次」能被吃掉，同时又不会吞掉用户真正的第二次双击
   * （人手最快连点也在 400ms 以上）。
   */
  actToggleFullscreen(): void {
    const now = Date.now();
    if (now - this.lastToggleAt < DOUBLE_CLICK_COOLDOWN_MS) {
      this.log(`[stage] 忽略重复的全屏切换（距上次 ${now - this.lastToggleAt}ms，跨层去重）`);
      return;
    }
    this.lastToggleAt = now;
    const next = !(this.fullscreen || this.main.isFullScreen());
    this.log(`[stage] 切换全屏 → ${next ? '进' : '退'}（来源已收口）`);
    void this.setFullscreen(next);
  }

  /**
   * 画面单击 → **0ms 立刻播放/暂停**（v3.3.0）。
   *
   * 上一版延后 `CLICK_DELAY_MS` 给双击让路（210ms），用户体感"慢半拍"。
   * 现在立刻执行，双击时由 `actDoubleClick` 把这一下**还原回去**：
   *  · 单击：`pendingClickPaused` 记下翻之前的值，`DOUBLE_CLICK_WINDOW_MS`
   *    内没有第二下就自然作废（用户看到的就是暂停/播放生效）；
   *  · 双击：`actDoubleClick` 看到它还新鲜 → 把暂停状态翻回去 → 再切全屏。
   *    净效果 = 只切了全屏，播放状态不变。
   *
   * 仍需吞掉双击尾随的第三下 `MBTN_LEFT`（见 `swallowClicksUntil`）。
   */
  actClick(at?: number): void {
    /**
     * **渲染层时间戳**（v4.2.5）：HUD 的 `invoke` 可能被 IPC 排队拖到几秒后
     * 才进主进程；手势分组必须用"用户真正点击的那一刻"，不能用处理时刻。
     */
    const nowClick = typeof at === 'number' && Number.isFinite(at) ? at : Date.now();
    if (this.swallowClicksUntil > nowClick) {
      this.log('[stage] 忽略双击尾随的单击（吞单击窗口内）');
      return;
    }
    if (this.active?.kind !== 'mpv') {
      /** 内嵌态没有 mpv 的 pause 属性：交给页面自己处理（HUD 已可见） */
      return;
    }
    /**
     * **点视频 = 先收起打开的菜单，这一下不暂停**（v4.0.3）。
     *
     * 窗口态打开「画面增强」面板 / HUD 菜单后，用户点视频区想看画面，
     * 旧实现会同时执行「关菜单 + 暂停」两件事 —— 用户只想关面板。
     * 现在：菜单开着时只关菜单（并广播 `evt:closeMenu` 让渲染层收面板），
     * 吞掉本次暂停；菜单本来就关着才走正常的暂停切换。
     */
    if (this.menuOpen || this.sidePanelOpen) {
      const hadSide = this.sidePanelOpen;
      this.menuOpen = false;
      this.sidePanelOpen = false;
      this.disarmMenuZGuard();
      if (this.fullscreen) this.armIdleTimer();
      else if (this.centerOverlayActive && !this.modalHidden && !this.mpvHiddenByMinimize) this.presentHudAboveVideo();
      else this.setHudVisible(false);
      try { this.onMenuClosedByClick?.(); } catch { /* */ }
      this.log('[stage] 点视频 → 收起' + (hadSide ? '增强面板' : '菜单') + '并吞掉本次暂停');
      return;
    }
    /* v5.1.3：手势窗从 700ms 收紧为 DOUBLE_CLICK_WINDOW_MS+100 (340ms) 且按相邻两次点击间隔判别，
       彻底修复「500ms 前单击过、紧接着双击进全屏却被算成偶数翻留在暂停态」的真机顽疾 */
    const gestureWindowMs = DOUBLE_CLICK_WINDOW_MS + 100;
    this.lastClickAt = nowClick;
    this.queuePause(async () => {
      if (
        this.gestureFlips === 0
        || (this.lastGestureClickAt > 0 && nowClick - this.lastGestureClickAt > gestureWindowMs)
        || nowClick - this.gestureStartedAt > gestureWindowMs * 2
      ) {
        this.gestureFlips = 0;
        this.gestureStartedAt = nowClick;
      }
      const r = await this.mpv.togglePause();
      this.gestureFlips += 1;
      this.lastGestureClickAt = nowClick;
      this.lastTogglePaused = r;
      try { this.playbackSyncHooks?.onUserPause?.(r); } catch { /* */ }
      this.log(`[stage] click toggle done → ${r ? 'P' : 'N'}（本手势第 ${this.gestureFlips} 翻）`);
      return r;
    });
    /** 通知界面浮出中央瞬态图标（450ms 自动淡出，不拦截点击） */
    try { this.onTogglePauseVisual?.(); } catch { /* 界面没挂 */ }
  }

  /** 画面双击：在串行链内按真实翻转奇偶抵消单击暂停，再切换全屏 */
  actDoubleClick(at?: number): void {
    const nowDbl = typeof at === 'number' && Number.isFinite(at) ? at : Date.now();
    const gestureWindowMs = DOUBLE_CLICK_WINDOW_MS + 100;
    /** 吞掉双击判定窗口内随后补发的尾随单击（见 `actClick` 注释） */
    this.swallowClicksUntil = Math.max(Date.now(), nowDbl) + CLICK_SWALLOW_MS;
    this.lastClickAt = 0;
    this.queuePause(async () => {
      const refAt = this.lastGestureClickAt || this.gestureStartedAt;
      const fresh = this.gestureFlips > 0 && (nowDbl - refAt <= gestureWindowMs + 80);
      const flips = fresh ? this.gestureFlips : 0;
      this.gestureFlips = 0;
      this.gestureStartedAt = 0;
      this.lastGestureClickAt = 0;
      const needFlip = flips > 0 && (flips % 2) === 1;
      if (needFlip && this.active?.kind === 'mpv') {
        const r = await this.mpv.togglePause();
        this.lastTogglePaused = r;
        try { this.playbackSyncHooks?.onUserPause?.(r); } catch { /* */ }
        this.log(`[stage] 双击补翻一次抵消（本手势共 ${flips} 翻）→ ${r ? 'P' : 'N'}`);
        return r;
      }
      if (flips > 0) {
        this.log(`[stage] 双击：手势内翻了 ${flips} 次（偶数）→ 状态已回到点击前，无需补翻`);
      }
      return this.lastTogglePaused;
    });
    this.actToggleFullscreen();
  }

  actTogglePause(): void {
    if (this.active?.kind === 'mpv') {
      this.queuePause(async () => {
        const r = await this.mpv.togglePause();
        try { this.playbackSyncHooks?.onUserPause?.(r); } catch { /* */ }
        return r;
      });
    } else if (this.active?.kind === 'embed') {
      if (this.onEmbedTogglePause) this.onEmbedTogglePause();
      else if (this.embed?.togglePause) void this.embed.togglePause().catch(() => null);
    } else if (this.fullscreen) this.showHud();
  }

  actToggleMute(): void {
    if (this.active?.kind === 'mpv') void this.mpv.setMuted(!this.mpv.getState().muted);
    else if (this.active?.kind === 'embed' && this.embed?.toggleMute) {
      void this.embed.toggleMute().catch(() => null);
    }
  }

  actVolume(delta: number): void {
    if (this.active?.kind === 'mpv') {
      void this.mpv.setVolume(adjustVolume(this.mpv.getState().volume, delta));
    } else if (this.active?.kind === 'embed' && this.embed) {
      this.setEmbedVolume(this.embedVolume() + delta);
    }
  }

  actSeek(delta: number): void {
    if (this.active?.kind !== 'mpv') return;
    const st = this.mpv.getState();
    const cur = Number(st.positionSec) || 0;
    const dur = Number(st.durationSec) || 0;
    const target = Math.max(0, dur > 0 ? Math.min(dur, cur + delta) : cur + delta);
    void this.mpv.seekBy(delta).then(() => {
      try { this.playbackSyncHooks?.onUserSeek?.(target); } catch { /* */ }
    }).catch(() => { /* */ });
  }

  /**
   * `sb-mouse-move`：鼠标在 mpv 画面上移动。
   * 全屏时把已隐藏的 HUD 立刻叫回来（mpv 是独立窗口，主窗收不到鼠标事件，
   * 这条 IPC 是**唯一**能在全屏 mpv 上唤醒 HUD 的信号）。
   *
   * ⚠ **防合成 WM_MOUSEMOVE 死循环**（v4.5.0）：
   * HUD 执行 `SW_HIDE` 瞬间，Windows 会向底下露出的 mpv 窗合成一条坐标未变的 `WM_MOUSEMOVE`，
   * mpv 随之发出 `sb-mouse-move`。现在先核对物理光标相对 `lastCursor` 是否真实移动超过抖动阈值，
   * 静止或隐藏后 450ms 内微抖一律忽略，彻底根治全屏进度条每 2.5 秒反复弹出的问题。
   */
  private cursorMovedEnough(cur: { x: number; y: number }): boolean {
    const dx = Math.abs(cur.x - this.lastCursor.x);
    const dy = Math.abs(cur.y - this.lastCursor.y);
    const moved = dx > HUD_CURSOR_JITTER_PX || dy > HUD_CURSOR_JITTER_PX;
    if (this.cursorTracked && !moved) return false;
    if (Date.now() - this.lastHudHideAt < 450 && dx <= HUD_CURSOR_JITTER_PX * 2 && dy <= HUD_CURSOR_JITTER_PX * 2) return false;
    return true;
  }

  actMouseMove(): void {
    if (!this.fullscreen) return;
    if (!this.hudWakeAllowed()) return;
    const cur = getCursorPos();
    if (!this.cursorMovedEnough(cur)) return;
    this.lastCursor = cur;
    this.cursorTracked = true;
    this.lastMoveAt = Date.now();
    if (!this.hud.isVisible()) {
      this.presentHudAboveVideo();
      this.onHudVisible?.(true);
    }
    this.armIdleTimer();
  }

  /**
   * **验收专用：强制唤醒 HUD**（v4.2.2）。
   *
   * 与 `actMouseMove()` 的唯一差别是**跳过 `hudWakeAllowed()`**。
   *
   * 为什么必须跳过：那条守卫的语义是"用户无意划过时，别把 HUD 弹到
   * 别人的窗口上"——静默验收里主窗口从不 `show()`，前台是用户的编辑器，
   * 守卫正确地判成"被遮挡 → 不弹"（这是**产品正确行为**，不能为验收改掉）。
   * 但门禁要验的是"HUD 的显隐状态机对不对"，所以给一条只做唤醒动作的入口。
   *
   * ⚠ **静默模式（`STARBASE_HIDE_WINDOWS=1`）下 `setWindowVisible` 会把
   * `SW_SHOWNOACTIVATE` 降级成 `SW_HIDE`**（见 `native-window.ts`），这是
   * 红线要求（验收期间绝不上屏）。所以这里返回的可见性是
   * **逻辑可见性**（`HudWindow.isVisible()`，即显隐状态机），不是 Win32
   * 物理可见性 —— 后者在静默验收里必然是 false，那是设计而非缺陷。
   */
  forceWakeHudForVerify(opts: { holdMs?: number } = {}): { visible: boolean; physical: boolean; silent: boolean } {
    const silent = process.env['STARBASE_HIDE_WINDOWS'] === '1';
    if (!this.fullscreen) {
      this.log('[stage] forceWakeHud 跳过：当前不在全屏');
      return { visible: this.hud.isVisible(), physical: this.isHudVisible(), silent };
    }
    this.hud.activateSilentFrames();
    this.presentHudAboveVideo();
    this.onHudVisible?.(true);
    /**
     * **`holdMs`：验收期间按住不走 2.5s 自动隐藏**（v4.2.5）。
     *
     * 静默验收的 CDP 查询在重负载机上可能耗时 3~5 秒，正好跨过默认
     * 2.5 秒的静止隐藏 —— 命中层刚查到就被 `hideHudHard` 卸掉，
     * 断言会假失败。真实用户路径不传这个参数，行为完全不变。
     */
    const hold = Math.max(0, Number(opts.holdMs) || 0);
    if (hold > 0) {
      this.clearIdleTimer();
      this.hudTimer = setTimeout(() => {
        if (this.menuOpen || !this.fullscreen) return;
        this.hideHudHard();
      }, hold);
      this.hudTimer.unref?.();
    } else {
      this.armIdleTimer();
    }
    const visible = this.hud.isVisible();
    const physical = this.isHudVisible();
    this.log(`[stage] forceWakeHud → 逻辑可见=${visible} · Win32 可见=${physical} · 静默=${silent}${hold ? ` · hold=${hold}ms` : ''}`);
    return { visible, physical, silent };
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
    /** HUD 必须与 mpv 严丝合缝地重合，所以同样走裁剪后的目标矩形（v3.5.0） */
    const rect = this.fullscreen
      ? this.fullscreenPhysical()
      : (this.targetStagePhysical() ?? this.videoPhysical());
    this.hud.place(rect);
  }

  /** 全屏下显示 HUD 并重置静止计时 */
  showHud(): void {
    if (!this.fullscreen) {
      this.log('[stage] showHud 跳过：当前不在全屏');
      return;
    }
    this.presentHudAboveVideo();
    this.log(`[stage] showHud → hud.isVisible=${this.hud.isVisible()}`);
    this.onHudVisible?.(true);
    this.armIdleTimer();
    this.startCursorWatch();
  }

  /**
   * **把 HUD 摆到视频之上**（v4.0.3 统一入口）。
   *
   * 真机问题：「全屏动鼠标不出控制条」—— HUD 明明 show 了，却被 mpv 顶回下面
   * （mpv 是原生窗口，`SW_SHOWNOACTIVATE` 会重排 z 序）。所有唤醒路径
   * （`showHud` / `actMouseMove` / `startCursorWatch`）必须走这里：
   *   ① 属主绑到 mpv（同 owner 兄弟窗，避免被主窗的 z 序拖走）；
   *   ② 按当前全屏/窗口态重新布局（全屏物理矩形）；
   *   ③ `showNoActivate` + `setVisible(true)`；
   *   ④ 显示后立刻 `raiseWindowAbove(hud, mpv)`。
   * 全程非 topmost：不会压住别的软件。
   */
  presentHudAboveVideo(): void {
    if (this.active?.kind === 'mpv' && this.mpvHwnd) {
      try { this.hud.setOwnerTo(this.mpvHwnd); } catch { /* 单测替身 */ }
    }
    this.layoutHud();
    this.hud.showNoActivate();
    if (!this.hud.isVisible()) this.hud.setVisible(true);
    const hudHwnd = this.hud.getHwnd();
    if (hudHwnd && this.mpvHwnd && this.active?.kind === 'mpv') {
      try { raiseWindowAbove(hudHwnd, this.mpvHwnd); } catch { /* */ }
    }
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
  /**
   * **右侧「画面增强」面板开合同步**（v4.0.4）。
   * 渲染层开关变化时调用；`actClick()` 据此决定"先收面板不暂停"。
   */
  setHudInteracting(on: boolean): void {
    this.hudInteracting = !!on;
    if (this.hudInteracting) {
      this.clearIdleTimer();
    } else if (this.fullscreen && this.hud.isVisible()) {
      this.lastMoveAt = Date.now();
      this.armIdleTimer();
    }
  }

  setSidePanelOpen(open: boolean): void {
    this.sidePanelOpen = !!open;
  }

  setMenuOpen(open: boolean): void {    this.menuOpen = !!open;
    if (this.menuOpen) {
      // 菜单开着 → 取消隐藏计时，并且无论窗口态/全屏态都要可见
      this.clearIdleTimer();
      /**
       * **弹菜单前必须确保 HUD 真的在 mpv 之上**（v3.6.1 真机根因）。
       *
       * ① 属主链再绑一次：`claimMpvWindowIfNeeded` 只在"新句柄"时绑，
       *    但用户可能在 mpv 早已认领之后才第一次点菜单 —— 那些路径
       *    （`applyLayerOrder` 的 HUD owner 段只在解析层活跃时跑）覆盖不到。
       * ② 显式 `SetWindowPos(mpv, hud, ..., SWP_NOACTIVATE|SWP_NOMOVE|
       *    SWP_NOSIZE)`：把 mpv 摆到 HUD 后面（`hWndInsertAfter` 是"排在谁
       *    前面"，反过来写会把 HUD 压到 mpv 下面 —— 真机踩过）。
       *
       * 两者都用 **非 topmost**：HUD 随主窗一起沉底，不会压住别的软件。
       */
      const hudHwnd = this.hud.getHwnd();
      if (hudHwnd && this.mpvHwnd && this.active?.kind === 'mpv') {
        try { this.hud.setOwnerTo(this.mpvHwnd); } catch { /* */ }
        try { raiseWindowAbove(hudHwnd, this.mpvHwnd); } catch { /* */ }
      }
      this.layoutHud();                 // 贴合当前视频区（窗口态=视频区，全屏=整块屏）
      this.hud.showNoActivate();
      if (!this.hud.isVisible()) {
        this.hud.setVisible(true);
      }
      /** 显示之后再抬一次：SW_SHOWNOACTIVATE 会重排 z 序 */
      if (hudHwnd && this.mpvHwnd && this.active?.kind === 'mpv') {
        try { raiseWindowAbove(hudHwnd, this.mpvHwnd); } catch { /* */ }
      }
      /** 菜单开着期间持续守卫：mpv 重建视频链时会自己把窗口顶回去 */
      this.armMenuZGuard();
      this.onHudVisible?.(true);
    } else {
      this.disarmMenuZGuard();
      if (this.fullscreen) {
        this.armIdleTimer();
      } else if (this.centerOverlayActive && !this.modalHidden && !this.mpvHiddenByMinimize && this.active?.kind === 'mpv') {
        this.presentHudAboveVideo();
      } else {
        // 窗口态：菜单关掉就收 HUD（避免常驻一条压在视频上的栏）
        this.setHudVisible(false);
      }
    }
  }

  /** 菜单开着时每 250ms 复查一次 z 序（幂等、非 topmost） */
  private armMenuZGuard(): void {
    if (this.menuZTimer || this.disposed) return;
    this.menuZTimer = setInterval(() => {
      if (!this.menuOpen) { this.disarmMenuZGuard(); return; }
      const hudHwnd = this.hud.getHwnd();
      if (hudHwnd && this.mpvHwnd && this.active?.kind === 'mpv' && this.hud.isVisible()) {
        try { raiseWindowAbove(hudHwnd, this.mpvHwnd); } catch { /* */ }
      }
    }, 250);
    this.menuZTimer.unref?.();
  }

  private disarmMenuZGuard(): void {
    if (this.menuZTimer) { clearInterval(this.menuZTimer); this.menuZTimer = null; }
  }

  /**
   * 正在全屏输入框打字或鼠标**刚移动并停留在**顶/底控制栏区域时短暂推迟 HUD 自动隐藏。
   * v4.5.0：鼠标在控制栏上完全静止超过 5 秒后同样自动隐藏（例如刚点完「全屏」按钮松手），
   * 不再因为指针留在底部就永久挡住进度条。
   */
  private shouldDeferHudHide(): boolean {
    try {
      if (this.centerOverlayActive || this.hudInteracting) return true;
      const typing = typeof (this.hud as unknown as { isTypingFocusable?: () => boolean }).isTypingFocusable === 'function'
        && (this.hud as unknown as { isTypingFocusable: () => boolean }).isTypingFocusable();
      if (typing) return true;
      if (Date.now() - this.lastMoveAt >= HUD_IDLE_HIDE_MS * 2) return false;
      const cur = getCursorPos();
      const fs = this.fullscreenPhysical();
      const scale = Math.max(1, Number(this.currentDisplay().scaleFactor) || 1);
      const inTopBar = cur.x >= fs.x && cur.x <= fs.x + fs.width && cur.y >= fs.y && cur.y <= fs.y + Math.round(72 * scale);
      const inBottomBar = cur.x >= fs.x && cur.x <= fs.x + fs.width && cur.y >= fs.y + fs.height - Math.round(115 * scale) && cur.y <= fs.y + fs.height;
      return inTopBar || inBottomBar;
    } catch { return false; }
  }

  private armIdleTimer(): void {
    this.clearIdleTimer();
    if (this.centerOverlayActive) return;
    this.hudTimer = setTimeout(() => {
      if (this.menuOpen) return;
      if (!this.fullscreen) return;
      if (this.shouldDeferHudHide()) { this.armIdleTimer(); return; }
      this.hideHudHard();
    }, HUD_IDLE_HIDE_MS);
  }

  /** 居中缓冲/暂停状态常驻时保持 HUD 可见（窗口态与全屏都压在 mpv 之上） */
  setCenterOverlayActive(active: boolean): void {
    const want = !!active;
    if (this.centerOverlayActive === want) {
      if (want && this.active?.kind === 'mpv' && !this.hud.isVisible() && !this.modalHidden && !this.mpvHiddenByMinimize) {
        this.presentHudAboveVideo();
        this.onHudVisible?.(true);
      }
      return;
    }
    this.centerOverlayActive = want;
    if (want) {
      if (this.active?.kind !== 'mpv') { this.centerOverlayActive = false; return; }
      this.clearIdleTimer();
      if (this.modalHidden || this.mpvHiddenByMinimize) return;
      /**
       * v4.6.6：**窗口态弹出必须延迟 ~260ms（大于双击窗口）**。
       * 否则单击暂停后 HUD 窗口立刻浮出，第二下点击落在另一个 HWND 上被吞，
       * 双击永远进不去全屏。全屏态不受影响（HUD 本来就在）。
       */
      if (!this.fullscreen) {
        if (this.centerOverlayTimer) { clearTimeout(this.centerOverlayTimer); this.centerOverlayTimer = null; }
        this.centerOverlayTimer = setTimeout(() => {
          this.centerOverlayTimer = null;
          if (!this.centerOverlayActive || this.fullscreen) return;
          if (this.modalHidden || this.mpvHiddenByMinimize) return;
          this.presentHudAboveVideo();
          this.onHudVisible?.(true);
        }, CENTER_OVERLAY_WINDOWED_DELAY_MS);
        this.centerOverlayTimer.unref?.();
        return;
      }
      this.presentHudAboveVideo();
      this.onHudVisible?.(true);
    } else {
      if (this.centerOverlayTimer) { clearTimeout(this.centerOverlayTimer); this.centerOverlayTimer = null; }
      if (!this.menuOpen) {
        if (!this.fullscreen) this.setHudVisible(false);
        else if (this.hud.isVisible()) this.armIdleTimer();
      }
    }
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
    this.lastHudHideAt = Date.now();
    this.lastCursor = getCursorPos();
    this.cursorTracked = true;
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
    this.cursorTracked = true;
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
      if (!this.hudWakeAllowed()) return;

      if (!this.hud.isVisible()) {
        this.presentHudAboveVideo();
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

  /**
   * **全屏下允许唤醒 HUD 的判据**（v4.0.3）。
   *
   * 旧判据只有 `appInForeground()`：HUD 被 `SW_HIDE` 之后，前台常常已经
   * 不是我们（用户切了一次别的窗口再切回来），于是鼠标划过全屏画面
   * 永远叫不出控制条 —— 真机「全屏动鼠标不出现底部菜单和进度条」。
   *
   * 放宽到：全屏态 + 光标在当前全屏显示器内 + 没有被别人的**置顶窗口**
   * 或大面积遮挡窗口压着，就允许唤醒。HUD 仍是 `SW_SHOWNOACTIVATE`（不抢焦点）。
   */
  private hudWakeAllowed(): boolean {
    if (this.appInForeground()) return true;
    /**
     * **以我们自己的 `fullscreen` 为准**（v4.0.3 真机+静默双场景）。
     *
     * 旧写法还要求 `main.isFullScreen()` —— 但静默验收里主窗口从未 `show()`，
     * Electron 对隐藏窗不报全屏，判据永远为假，HUD 再也叫不出来。
     * `this.fullscreen` 只在 `setFullscreen()` 里改，是权威状态。
     */
    if (!this.fullscreen) return false;
    const cur = getCursorPos();
    const d = this.currentDisplay();
    const whole = displayPhysical({ id: d.id, bounds: d.bounds, scaleFactor: d.scaleFactor });
    const inside = cur.x >= whole.x && cur.x < whole.x + whole.width
      && cur.y >= whole.y && cur.y < whole.y + whole.height;
    if (!inside) return false;
    const fg = getForegroundWindow();
    if (!fg) return true;
    const root = getRoot(fg);
    const ids = [this.mainHwnd, this.mpvHwnd, this.hud.getHwnd()].filter((x): x is bigint => !!x);
    if (ids.some((h) => h === fg || h === root)) return true;
    /** 别人的置顶窗（游戏/直播/录屏）压在全屏上 → 不弹 */
    if (hasExStyle(fg, WS_EX_TOPMOST)) return false;
    /** 前台窗口把我们全屏区域遮住一大半 → 也不弹 */
    const fb = getVisibleBounds(fg);
    if (fb) {
      const w = Math.max(0, Math.min(whole.x + whole.width, fb.x + fb.width) - Math.max(whole.x, fb.x));
      const h = Math.max(0, Math.min(whole.y + whole.height, fb.y + fb.height) - Math.max(whole.y, fb.y));
      if (w * h > whole.width * whole.height * 0.5) return false;
    }
    return true;
  }

  /* ============================================================
     mpv 窗口上的鼠标（input.conf → script-message）
     ============================================================ */

  private handleScriptMessage(args: string[]): void {
    const cmd = args[0] ?? '';
    /**
     * **所有键鼠动作都收口到这一张表**。
     *
     * 前缀 `sb-` 是新的统一命名（`sbx-` 是旧名，保留兼容防历史 input.conf 残留）。
     * 每个分支都只是"调一个动作方法"，真正的语义写在 `actXxx()` 里 ——
     * 这样 mpv / HUD / 主窗 / 央视视图四层输入走的是**同一份逻辑**，
     * 不会出现"按 Esc 在主窗里管用、在 mpv 画面上不管用"这种分裂。
     */
    switch (cmd) {
      case 'sb-escape':
      case 'sbx-escape':
        this.actEscape();
        break;
      case 'sb-toggle-fullscreen':
      case 'sbx-dbl-click':
        this.actToggleFullscreen();
        break;
      /**
       * **单击 / 双击必须分开**（真机事故）。
       *
       * mpv 在双击的第一下**也会**发 `MBTN_LEFT`。旧绑定把单击直接接到暂停，
       * 于是"双击进全屏"实际执行的是「暂停 + 进全屏」，退出时再暂停一次。
       * 现在单击延迟 320ms 执行，双击一到就取消它。
       */
      case 'sb-click':
        this.actClick();
        break;
      case 'sb-dbl-click':
        this.actDoubleClick();
        break;
      case 'sb-toggle-pause':
        this.actTogglePause();
        break;
      case 'sb-toggle-mute':
        this.actToggleMute();
        break;
      /* 旧命名兼容（上一版 input.conf 里用过） */
      case 'sbx-left-click':
        this.actClick();
        break;
      case 'sb-seek': {
        const d = Number(args[1]);
        if (Number.isFinite(d)) this.actSeek(d);
        break;
      }
      case 'sb-vol': {
        const d = Number(args[1]);
        if (Number.isFinite(d)) this.actVolume(d);
        break;
      }
      case 'sb-mouse-move':
        this.actMouseMove();
        break;
      /* 旧命名兼容（上一版 input.conf 里用过） */
      case 'sbx-wheel-up':
        this.actVolume(5);
        break;
      case 'sbx-wheel-down':
        this.actVolume(-5);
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
    const whole = this.displayPhysicalRect(d);
    const h = Math.round(HUD_BOTTOM_BAR_DIP * d.scaleFactor);
    return physicalRect(whole.x, whole.y + whole.height - h, whole.width, h);
  }

  /** 当前 HUD 是否在屏幕底部留下可见像素（用 HWND 可见性判断，不截屏） */
  isHudVisible(): boolean {
    const h = this.hud.getHwnd();
    if (!h) return this.hud.isVisible();
    return isWindowVisible(h);
  }

  /**
   * **离开播放态时的硬止血：无条件把 HUD 彻底藏掉**。
   *
   * 用户实锤：从「直播」切到「网盘」后，视频区原位置留着一个**带 Win11 圆角的
   * 半透明大矩形**，能透出底下的网盘内容，但框内什么都点不到 —— 那就是
   * `HudWindow` 没被藏起来。
   *
   * 为什么以前会漏：
   *   · `setEngine(null)` / `live:stop` / `mpv:stop` 三条路各自只停引擎，
   *     **没有一条负责 HUD** —— HUD 只在 `setMenuOpen(false)` 时被收；
   *   · 窗口态下 `setMenuOpen(false)` 走 `setHudVisible(false)`，
   *     而 `setHudVisible()` 第一行是 `if (this.hud.isVisible() === v) return` ——
   *     `this.hud.isVisible()` 是 **JS 侧缓存**，和 Win32 真实可见性可能已经脱钩
   *     （被外部 `ShowWindow`、被属主切换、被 DWM 重算打断过），
   *     一旦脱钩成 `false`，这里就直接 return，**真正的 SW_HIDE 永远不执行**。
   *
   * 所以这里不走 `setHudVisible`（它会被缓存短路），而是
   * **无条件 `hideHard()` + 清菜单态 + 停光标监听**，可重复调用、幂等。
   */
  hideHudForIdle(why = ''): void {
    this.menuOpen = false;
    this.sidePanelOpen = false;
    this.hudInteracting = false;
    this.centerOverlayActive = false;
    if (this.centerOverlayTimer) { clearTimeout(this.centerOverlayTimer); this.centerOverlayTimer = null; }
    this.clearIdleTimer();
    /**
     * ⚠ 这里**必须**停光标监听：光标轮询的唯一职责是把全屏 HUD 叫回来，
     * 而"已经在非播放页了"的时候它会把那块透明窗重新 show 出来 ——
     * 那正是幽灵框复吸的路径（hideHard 之后 80ms 又被唤醒）。
     */
    this.stopCursorWatch();
    this.hud.hideHard();
    this.onHudVisible?.(false);
    if (why) this.log(`[stage] 已硬隐藏 HUD（${why}）`);
  }

  /**
   * **立刻隐藏 mpv 窗口**（v4.0.0）。
   *
   * 停播/关播时先调它：`mpv.dispose()` 里有 `await sleep(600)` 让 mpv 优雅退出，
   * 那 600ms 里窗口仍然可见 —— 任务栏会冒出紫色 mpv 图标。
   * 在**属主链还活着**的时候 `SW_HIDE`，之后无论等多久都不会有可见窗口。
   *
   * 幂等：窗口没建（`mpvHwnd` 为空）或已销毁都直接返回。
   */
  hideMpvWindowNow(reason: string): void {
    /* v5.0.3：先自增代次作废一切在途 applyLayerOrder 复核；若 mpvHwnd 尚未认领则按 PID 兜底查找并隐藏 */
    this.bumpEpoch();
    this.lastPlacedMpv = null;
    const targets = new Set<bigint>();
    if (this.mpvHwnd) targets.add(this.mpvHwnd);
    const pid = this.mpv.getPid();
    if (pid !== null) {
      try {
        const found = findWindowByPid(pid);
        if (found) targets.add(found);
      } catch { /* */ }
    }
    if (targets.size === 0) return;
    for (const h of targets) {
      try { setWindowVisible(h, false); } catch { /* 窗口可能已销毁 */ }
    }
    this.log(`[stage] 已隐藏 mpv 窗口（${reason}，共 ${targets.size} 个句柄）`);
  }

  /** 诊断：HUD 的 Win32 真实可见性（不走 JS 缓存） */
  isHudReallyVisible(): boolean { return this.isHudVisible(); }

  /**
   * **应用退出时的同步清理**（v3.8.2，治「关软件后任务栏闪出紫色 mpv 图标」）。
   *
   * 严格按这个顺序，**每一步都同步**：
   * ```
   * ① hud.hideHard()          HUD 先藏（它是 mpv 的属主链受益者）
   * ② setWindowVisible(mpv,false)  mpv 窗口 SW_HIDE
   * ③ engine.disposeSync()    同步 taskkill /F /T
   * ④ 最后才解属主（此时窗口已隐藏，解绑不会让它上任务栏）
   * ```
   *
   * ⚠ **顺序是这条修复的全部要点**。旧的 `dispose()` 反着来：
   * 先 `setOwner(mpvHwnd, 0n)` 解绑，再 `await` 异步销毁 ——
   * 中间那 600ms 里 mpv 已经是个**无主且可见**的顶层窗口，
   * Windows 就把它当独立应用丢进任务栏，那 2~4 秒紫图标正是它。
   *
   * 只在 `mainWindow.on('close')` / `app.on('before-quit')` 调用。
   */
  disposeForExitSync(reason: string): void {
    const t0 = Date.now();
    this.disposed = true;
    if (this.pipActive) {
      try { this.main.setAlwaysOnTop?.(false); } catch { /* */ }
      this.pipActive = false;
    }
    this.fsEpoch++;
    this.bumpEpoch();
    if (this.syncTimer) { clearTimeout(this.syncTimer); this.syncTimer = null; }
    if (this.centerOverlayTimer) { clearTimeout(this.centerOverlayTimer); this.centerOverlayTimer = null; }
    try { this.stopClaimGuard(); } catch { /* */ }
    try { this.disarmMenuZGuard(); } catch { /* */ }
    try { this.stopAutoHide(); } catch { /* */ }

    /**
     * **① 先 `SW_HIDE` mpv 窗口**（v3.8.2 调序）。
     *
     * 这一步是"任务栏绝不出现紫图标"的**唯一硬保证**：
     * 只要窗口在属主链还活着时被隐藏，之后任何时候解属主都不会让它上任务栏。
     * 而验收指标「关窗后 500ms 内 mpv.exe 归零」也依赖它尽快执行 ——
     * HUD 的 `hideHard()` 要过一次 Chromium 合成器，实测 100~200ms，
     * 放前面会把杀进程的时机整体推后。
     */
    if (this.mpvHwnd) {
      try { setWindowVisible(this.mpvHwnd, false); } catch { /* 窗口可能已销毁 */ }
    }

    /**
     * ② 同步强杀进程（`TerminateProcess` 直调，微秒级）。
     *
     * ⚠ **不能再只看 `this.active`**（v4.1.0）：热保活后 `mpv:stop` 会
     * `setEngine(null)`（让协调器忘掉窗口），但 mpv.exe 进程还活着待命。
     * 若退出时只杀 `active`，那个热进程就永远漏在后台（任务栏紫色图标 +
     * 显存不释放）。所以直接对两个引擎都发一遍同步强杀 ——
     * `disposeSync` 对已退出的进程是幂等的。
     */
    try { this.active?.disposeSync?.(); } catch { /* */ }
    try { this.mpv.disposeSync?.(); } catch { /* 热待命进程也要杀掉 */ }
    try { this.embed?.disposeSync?.(); } catch { /* 内嵌视图随主进程 */ }
    this.active = null;
    const tKill = Date.now() - t0;

    /** ③ 藏 HUD（它没有独立进程，跟着主进程走，**不能挡杀进程的时机**） */
    /**
     * ⚠ **HUD 隐藏推迟到下一个 tick**（v3.8.2 实测）。
     *
     * `hud.hideHard()` 要过一次 Chromium 合成器（实测 100~200ms）。
     * 它虽然不影响"任务栏有没有紫图标"（mpv 已在第 ① 步隐藏、第 ② 步杀掉），
     * 但守在同步路径上会推迟整个 `close` 处理器的返回 ——
     * 而验收指标「关窗后 500ms 内 mpv.exe 归零」正是从用户点关闭那一刻开始计时。
     * 扔给 `setImmediate` 后，`close` 立刻返回，Electron 立刻开始退出。
     */
    try { setImmediate(() => { try { this.hud.hideHard(); } catch { /* */ } }); } catch { /* */ }

    /**
     * ④ **最后**才解属主。走到这里窗口已经 `SW_HIDE` 且进程已死，
     * 解绑不会产生任何可见窗口 —— 任务栏 0ms 闪现、零紫图标。
     */
    if (this.mpvHwnd && this.mainHwnd) {
      try { setOwner(this.mpvHwnd, 0n); } catch { /* */ }
    }
    this.mpvHwnd = null;
    const tTotal = Date.now() - t0;
    this.log(`[stage] 退出清理（${reason}）：隐藏+强杀 ${tKill}ms，总计 ${tTotal}ms`);
    /*
      v4.6.7：**删掉退出路径上的同步 writeFileSync**。
      旧实现为了"把这行计时留在磁盘上"做了一次同步 append —— 但这是**关窗瞬间**
      的主线程写盘（要 mkdir + open + write + close），实测偶发 20–60ms 卡顿，
      而这正是用户能感知到"窗口关得慢"的那一段。计时本身已由上面的
      `this.log(...)` 进运行时日志（异步缓冲），磁盘副本只用于事后排查，
      不值得让每次退出都付这个代价。
    */
    /**
     * ⚠ **`hud.dispose()` 不在这里做**（v3.8.2 实测）。
     *
     * 它会销毁 HUD 的 `BrowserWindow`，内部要等 Chromium 的 teardown ——
     * 实测把「mpv 归零」从 650ms 拖到 796ms。而 HUD 是**我们自己的**
     * Electron 窗口，进程随主进程一起消失，不需要在关窗瞬间同步销毁。
     * 真正要抢时间的是 `mpv.exe`（外部进程，会留在任务栏）。
     *
     * 所以这里只做 `hideHard()`，资源销毁交给 `before-quit` 的异步 `dispose()`。
     */
  }

  async dispose(): Promise<void> {
    /**
     * **幂等**：`disposeForExitSync()` 已经跑过就别再来一遍。
     * 退出路径里 `close` 会先调同步版、再调这个（兜底异步清理），
     * 没有这道闸，`hud.dispose()` 会被重复调用。
     */
    if (this.disposed) {
      try { this.hud.dispose(); } catch { /* */ }
      return;
    }
    this.disposed = true;
    this.fsEpoch++;
    this.bumpEpoch();
    this.stopClaimGuard();
    this.disarmMenuZGuard();
    if (this.pipActive) { try { this.main.setAlwaysOnTop?.(false); } catch { /* */ } this.pipActive = false; }
    this.stopAutoHide();
    if (this.syncTimer) { clearTimeout(this.syncTimer); this.syncTimer = null; }
    if (this.centerOverlayTimer) { clearTimeout(this.centerOverlayTimer); this.centerOverlayTimer = null; }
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
