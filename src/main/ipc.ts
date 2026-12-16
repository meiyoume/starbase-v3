/**
 * **IPC 注册**：把 `IpcMap` 里每个通道都注册成 handler。
 *
 * 关键设计：`assertHandlers()` 在启动时检查"契约表里的每个通道是否都有 handler"，
 * 缺一个就**直接报错退出**。这样"界面调了没注册的方法"在启动期就爆，
 * 而不是等用户点下去才 `No handler registered`（旧项目的典型症状）。
 */
import { BrowserWindow, dialog, ipcMain, app, shell, webContents } from 'electron';
import { existsSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { IPC_CHANNELS, type IpcChannel, type HudSnapshot, type SharePlayResult, type HudMenuKind, type FxFpsInfo } from '../shared/ipc-contract';
import type { DipRect, FxSettings, PlaybackState, Result, ThemeMode, TrackType, Volume } from '../shared/types';
import { appError, fail, ok, dipRect as dipRectOf, volume as mkVolume } from '../shared/types';
import { MpvEngine } from './stage/mpv-engine';
import { StageCoordinator } from './stage/stage-coordinator';
import type { HudWindow } from './stage/hud-window';
import type { QuarkService } from './quark/service';
import type { LiveService } from './cctv/live-service';
import type { DiscoverService } from './discover/service';
import type { PanSearchService } from './discover/pan-search';
import type { LibraryStore } from './library/store';
import type { ProgressTracker } from './library/progress';
import { decideResume, formatClock } from '../shared/library';
import { historyId } from './library/store';
import { nativeStatus } from './win32/native-window';
import { rlog, runtimeLogPath } from './log/runtime-log';
import type { FxStore } from './stage/fx-store';
import type { UpdateService } from './updater/service';
import { INITIAL_UPDATE_STATE } from './updater/service';
import { decodeHtmlEntities } from '../shared/html-entities';
import {
  getDelay as getSubtitleDelay, mountOnline, prepareBundled, prepareLocalFile,
  resetLast as resetSubtitleLast, searchOnline, setDelay as setSubtitleDelay,
  stateOf as subtitleStateOf,
} from './subtitle/service';
import type { SubtitleMountResult } from '../shared/subtitle';
import { fxToProps, describeFps, isHighFrameSource, nextSmoothDowngrade, normalizeFx, smoothMotionTargetFps, decideEngine } from '../shared/fx-settings';
import { isRealInterpolation } from '../shared/gpu-detect';
import { detectGpu } from './stage/gpu-info';
import { ENGINE_LABELS, type FxEngineId } from '../shared/gpu-detect';
import { DEFAULT_FX_SETTINGS } from '../shared/types';

export interface IpcContext {
  readonly mainWindow: BrowserWindow;
  readonly mpv: MpvEngine;
  readonly stage: StageCoordinator;
  readonly hud: HudWindow;
  /** 夸克服务（阶段 2）。未注入时夸克通道返回白话错误而不是崩。 */
  readonly quark?: QuarkService;
  /** 直播服务（阶段 3）：央视 18 台 + 精选卫视 + 自定义源 */
  readonly live?: LiveService;
  /** 发现大厅（阶段 4）：豆瓣热门 + 搜索 + 海报代理 */
  readonly discover?: DiscoverService;
  /** 公共夸克搜盘（v3.1.0）：多源聚合 + 缓存 */
  readonly panSearch?: PanSearchService;
  /** 观看记录 / 我的收藏（阶段 4） */
  readonly library?: LibraryStore;
  /** 进度自动保存器（阶段 4） */
  readonly progress?: ProgressTracker;
  /** 画面增强配置（v3.3.0）：持久化 + 热应用到 mpv */
  readonly fx?: FxStore;
  /** 应用内更新（v3.5.0）。未注入时更新通道返回白话错误 */
  readonly updater?: UpdateService;
  readonly mpvExePath: string;
  readonly version: string;
  readonly log: (msg: string) => void;
  /**
   * **上报"用户正在输入框里打字"**（v4.0.0）。
   *
   * 渲染层调 `ui:typingFocus(true/false)`，这里转给 main.ts 的
   * `before-input-event`：为 `true` 时只放行 Escape，其余按键交页面 ——
   * 播放中在顶栏搜索框打 `f` / `m` / 空格不再触发全屏 / 静音 / 暂停。
   *
   * 可选：单测里没有 main.ts 的 `before-input-event`，不注入就只记录不转发。
   */
  readonly setTypingFocus?: (typing: boolean) => void;
  /**
   * **写 RIFE 目标帧率**（v4.0.1）：主进程把它落到 `userData/mpv/rife-config.json`，
   * VS 脚本初始化时读它。mpv 滤镜参数不能带自定义 key（会 fatal）。
   */
  readonly setRifeTargetFps?: (fps: number, srcFps?: number) => Promise<number> | number;
  /**
   * **渲染层首帧画完**（v4.0.2）：`index.html` 骨架 → React 挂载 →
   * 双 rAF → 这里回调 → main.ts 才 `win.show()`。窗口一出现就是完整界面，
   * 不再先亮一块纯白。
   */
  readonly onUiReady?: () => void;
  /**
   * **按需建 HUD**（v4.0.2 懒创建）：启动期不建，首屏后 2 秒或首次
   * 进入播放/直播前才建（HUD 是独立 renderer，启动期建它要抢 GPU）。
   */
  /**
   * **按需创建 HUD**（v4.0.3：启动不再等 HUD，任何要显示控制条的入口先确保它存在）。
   * 返回是否可用；创建失败返回 false（调用方不该因此中断播放）。
   */
  readonly ensureHud?: () => Promise<boolean>;
}

/**
 * **挑一个能给人看的片名**（v4.2.1）。
 *
 * 规则（按优先级）：
 *  ① 任何 `scheme://` 开头的字符串**一律丢弃** —— 那是流地址/文件地址，
 *     不是片名。`http://127.0.0.1:9365/s/<token>` 冒到 HUD 顶部与
 *     字幕搜索框里，用户根本没法拿它去搜字幕（真机截图就是这么来的）。
 *  ② 剥 HTML 实体（豆瓣来的 `J&#39;écris` → `J'écris`）。
 *  ③ 去首尾空白；全空就返回空串（界面自己决定显示"未命名"还是留白）。
 */
export function displayTitleOf(...cands: Array<string | null | undefined>): string {
  for (const c of cands) {
    const raw = String(c ?? '').trim();
    if (!raw) continue;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) continue;
    const dec = decodeHtmlEntities(raw).replace(/\s+/g, ' ').trim();
    if (dec) return dec;
  }
  return '';
}

/** 事件名（内联字符串常量，preload 也内联了一份，测试会比对） */
export function evtName(
  k: 'state' | 'fullscreen' | 'hudVisible' | 'openMenu' | 'closeMenu' | 'snapshot' | 'error' | 'quarkQuality' | 'fx' | 'panPartial',
): string {
  return 'evt:' + k;
}

/** 已注册通道集合（`assertHandlers` 用） */
const registered = new Set<IpcChannel>();

function handle<C extends IpcChannel>(
  channel: C,
  fn: (...args: import('../shared/ipc-contract').IpcArgs<C>) => Promise<import('../shared/ipc-contract').IpcRet<C>> | import('../shared/ipc-contract').IpcRet<C>,
): void {
  if (registered.has(channel)) throw new Error(`重复注册 IPC 通道：${channel}`);
  registered.add(channel);
  ipcMain.handle(channel, (_e, ...args) => fn(...(args as import('../shared/ipc-contract').IpcArgs<C>)));
}

/**
 * 启动后必须调用：确认契约表里的每个通道都注册了。
 * 少一个就抛 —— 宁可起不来，也不要带着断桥跑到用户面前。
 */
export function assertHandlers(): void {
  const missing = IPC_CHANNELS.filter((c) => !registered.has(c));
  if (missing.length) {
    throw new Error(`IPC 契约不完整，缺少 handler：${missing.join(', ')}`);
  }
}

export function registerIpc(ctx: IpcContext): void {
  const { mainWindow, mpv, stage, mpvExePath, version, log } = ctx;
  const { discover, library, progress, panSearch } = ctx;

  /**
   * **央视画面双击（主通道）**。
   *
   * `cctv-preload.ts` 在沙箱里用 `ipcRenderer.send('cctv:dblclick')` 上报，
   * 这里只注册**一次**（引擎会随切页反复 dispose/start，注册在引擎里会累积成
   * N 次触发）。`evt.sender` 与当前内嵌视图比对，防止别的 webContents 冒名。
   *
   * `ipcMain.on` 不是 invoke 通道，所以不进 `IPC_CHANNELS` 契约表 ——
   * 它只从 preload 单向发，渲染层没有对应 API。
   */
  ipcMain.on('cctv:dblclick', (evt) => {
    const emb = stage.embedEngine();
    const wc = emb?.webContents?.();
    /**
     * 拿不到 wc（视图还没建/已销毁）时**放行**：
     * 这时能发来这条消息的只可能是我们自己的 preload（渲染层没有这个 API）。
     */
    if (wc && evt.sender !== wc) return;
    rlog('stage', '央视画面双击 → 切换全屏');
    try { stage.actToggleFullscreen(); } catch { /* 已销毁 */ }
  });

  /* ---------------- 应用 ---------------- */
  handle('app:info', () => {
    const st = nativeStatus();
    return {
      version,
      electron: process.versions.electron ?? '',
      platform: process.platform,
      mpv: {
        ok: existsSync(mpvExePath),
        exe: mpvExePath,
        version: mpv.isReady() ? '' : '',
        ...(st.ok ? {} : { reason: st.reason ?? '' }),
      },
      /** 日志文件绝对路径（界面「打开日志」用；真机排障一眼定位） */
      logPath: runtimeLogPath() ?? '',
    };
  });

  handle('app:silent', () => process.env['STARBASE_HIDE_WINDOWS'] === '1');

  handle('app:theme', (mode: ThemeMode) => {
    try { mainWindow.webContents.send('evt:theme', mode); } catch { /* */ }
    /**
     * **同步切系统标题栏按钮的配色**。
     * 无边框窗口的 min/max/close 是系统画的，颜色必须由主进程给：
     * 深色用 `#0B0D12` / `#9CA3AF`，浅色用 `#FFFFFF` / `#4B5563`。
     * 少了这一步，切到浅色主题时右上角会出现三个"看不见的"按钮。
     */
    try {
      mainWindow.setTitleBarOverlay(
        mode === 'light'
          ? { color: '#FFFFFF', symbolColor: '#475569', height: 44 }
          : { color: '#0B0D12', symbolColor: '#9CA3AF', height: 44 },
      );
    } catch (e) {
      /** 老版本/非 Windows 可能不支持，不影响功能 */
      log('[ipc] setTitleBarOverlay 失败：' + (e instanceof Error ? e.message : String(e)));
    }
  });

  /* ---------------- 显示器 ---------------- */
  handle('display:list', () => stage.listDisplays());

  /**
   * **用系统浏览器打开 https 链接**（发现页「去全网搜夸克片源」用）。
   *
   * 白名单只放 https：`shell.openExternal` 是能执行任意协议处理器的口子，
   * 渲染层一旦能传 `file://` / `javascript:` / 自定义 scheme 就等于拿到本地执行权。
   * 这里在主进程侧硬校验，不依赖渲染层的自觉。
   */
  handle('app:openExternal', async (raw: string) => {
    const url = String(raw || '');
    let okUrl = false;
    try { okUrl = new URL(url).protocol === 'https:'; } catch { okUrl = false; }
    if (!okUrl) return fail(appError('BAD_INPUT', '只允许打开 https 链接'));
    try {
      await shell.openExternal(url);
      return ok(undefined);
    } catch (e) {
      return fail(appError('NATIVE', '打开浏览器失败：' + (e instanceof Error ? e.message : String(e))));
    }
  });
  /**
   * **退出应用**（v3.8.2）。
   *
   * 渲染层「关闭」按钮 / 验收脚本都用它。走 `app.quit()`，
   * 于是 `before-quit` 里的同步清理（隐藏 mpv → 强杀 → 解属主）一定执行，
   * 不会留下任务栏紫色的 mpv 图标。
   */
  handle('app:quit', () => {
    /**
     * 下一个 tick 再 quit：让这条 IPC 的 reply 有机会先回去。
     * 直接同步 quit 会让渲染层的 invoke promise 永远悬着（进程已没）。
     */
    setImmediate(() => { try { app.quit(); } catch { /* 退出路径不抛 */ } });
  });
  /* ---------------- 应用内更新（v3.5.0）---------------- */
  /**
   * 更新服务由 `main.ts` 注入。未注入时（单测 / 精简启动）返回白话错误，
   * 不抛异常穿过 IPC。
   */
  const updater = ctx.updater;
  handle('updater:state', () => (updater
    ? updater.getState()
    : { ...INITIAL_UPDATE_STATE, currentVersion: version }));
  handle('updater:check', async (silent: boolean) => {
    if (!updater) return fail(appError('ENGINE', '更新服务未就绪。'));
    return updater.check({ silent: !!silent });
  });
  handle('updater:download', async () => {
    if (!updater) return fail(appError('ENGINE', '更新服务未就绪。'));
    return updater.download();
  });
  handle('updater:cancel', () => {
    if (!updater) return fail(appError('ENGINE', '更新服务未就绪。'));
    updater.cancel();
    return ok(updater.getState());
  });
  handle('updater:install', async () => {
    if (!updater) return fail(appError('ENGINE', '更新服务未就绪。'));
    return updater.install();
  });

  /* ---------------- stage ---------------- */
  handle('stage:geometry', () => stage.getGeometry());

  handle('stage:setVideoRect', (rect: DipRect) => {
    // 防呆：宽高必须为正，否则 mpv 会被摆成 0x0 不可见
    if (!rect || rect.width < 2 || rect.height < 2) {
      return fail(appError('BAD_INPUT', '视频区尺寸无效（宽高必须大于 2px）'));
    }
    return stage.setVideoRect(rect).then((r) => (r ? ok(r) : fail(appError('NATIVE', '摆放视频窗口失败'))));
  });

  /**
   * 频道栏开/关。
   *
   * 折叠后舞台会变宽（`--rail-w` 那一条），内嵌视图必须跟着重摆；
   * 展开时视图**不许**侵入频道栏宽度。渲染层如实上报，主进程不做猜测。
   */
  handle('stage:setRailOpen', (open: boolean) => { stage.setRailOpen(!!open); });

  /**
   * **侧栏实时宽度上报**（v3.4.0）。
   *
   * 240px 常规 / 76px 折叠。渲染层用 ResizeObserver 盯着侧栏元素，
   * 一变就报。主进程的 `safeVideoDip()` / `clampEmbedRect` 都读这个值，
   * 保证"视频区左边 = 侧栏右边"在任何折叠态下都成立。
   */
  handle('stage:setSidebarWidth', (w: number) => {
    stage.setSidebarDip(Number(w));
    /** 宽度变了舞台矩形也变了，立刻对账一次（不等下一次 resize） */
    try { stage.syncMpvBounds('sidebar-width-changed'); } catch { /* */ }
  });

  /** 布局诊断（DIP）：内容区 / 频道栏 / 全屏 / 是否已有可信量测 */
  handle('stage:layoutSnapshot', () => stage.layoutSnapshot());

  handle('stage:setFullscreen', async (on: boolean) => {
    try {
      /** v4.0.3：进全屏前确保 HUD 已创建（否则全屏后动鼠标永远没有控制条） */
      if (on) await ctx.ensureHud?.().catch(() => false);
      const g = await stage.setFullscreen(!!on);
      return ok(g);
    } catch (e) {
      return fail(appError('NATIVE', `全屏切换失败：${e instanceof Error ? e.message : String(e)}`));
    }
  });

  handle('stage:setEngine', async (kind) => {
    try {
      const got = await stage.setEngine(kind);
      /** 解绑引擎（null）等于"不在播放"，HUD 必须立刻消失 */
      if (kind === null) {
        try { stage.hideHudForIdle('setEngine(null)'); } catch { /* */ }
      }
      if (kind === 'mpv' && got !== 'mpv') {
        return fail(appError('ENGINE', '播放内核没起来（mpv 启动失败）'));
      }
      return ok(got);
    } catch (e) {
      return fail(appError('ENGINE', `切换引擎失败：${e instanceof Error ? e.message : String(e)}`));
    }
  });

  /* ---------------- 启动就绪（v4.0.2） ---------------- */
  handle('ui:ready', () => {
    try { ctx.onUiReady?.(); } catch { /* 窗口可能已销毁 */ }
    return { ok: true };
  });

  /* ---------------- mpv ---------------- */
  handle('mpv:available', async () => {
    if (!existsSync(mpvExePath)) {
      return { ok: false, exe: mpvExePath, version: '', reason: `找不到 mpv.exe：${mpvExePath}` };
    }
    const r = await mpv.start();
    return { ok: r.ok, exe: mpvExePath, version: r.version, ...(r.reason ? { reason: r.reason } : {}) };
  });

  const fx = ctx.fx;

  /**
   * **高丢帧自动熔断**（v3.5.1）。
   *
   * 背景：用户播 `4K 60fps` + `165Hz` 屏并开着补帧，真机丢 2839 帧，
   * 且卡到连"关开关"都进不去。`fxToProps` 的 48fps 阈值已经堵住这条路，
   * 但**任何组合都可能踩坑**（8K、HDR、老显卡、双屏不同刷新率…）。
   * 所以再加一层保底：一旦补帧确实在跑且持续猛丢帧，**自动关掉**，
   * 让画面立刻回到流畅 —— 软件永远不该卡到关不掉。
   *
   * 判据：补帧属性确实生效（`interpolation === true`）时，
   * 每 3 秒采样一次 `frame-drop-count`，增量 ≥ 25 即熔断。
   * 熔断动作 = 落盘 `smoothMotion:'off'` + 极速通道关补帧 + 推中文 Toast。
   */
  const FX_DROP_WINDOW_MS = 3000;
  const FX_DROP_THRESHOLD = 25;
  let fxDropTimer: NodeJS.Timeout | null = null;
  /** 上一轮 readProps 未回来时不再叠新请求：补帧满载时 mpv 属性读可达数秒，1Hz 叠请求会堵住 mpv IPC 拖慢播放 */
  let fxDropBusy = false;
  let fxDropBase: number | null = null;
  let fxDropBaseAt = 0;
  /** 补帧链刚重建的前几秒会有一波 init 丢帧（实测 60 帧档约 1 秒量），不计入判定 */
  let fxDropArmAt = 0;
  /**
   * **最近一次成功读到的片源尺寸**（v3.8.1）。
   *
   * `width/height` 在 mpv 忙起来（`minterpolate` 占满主线程）时会读超时。
   * 读不到就用这个缓存，避免把 1080P 误判成 4K 降级；
   * `mpv:load` 等到真正首帧后会把它更新成新片源尺寸，所以换片会跟着走。
   */
  let lastKnownSize: { w: number; h: number } | null = null;
  /** 已经熔断过就不要连锁触发（等用户主动再开） */
  let fxBreakerTripped = false;
  /**
   * **播放进度锚点**（v4.2.5）：熔断必须同时看到"进度真的落后"。
   * 只靠 `frame-drop-count` 会在窗口不呈现（隐藏/离屏/最小化）时假阳性。
   */
  let fxProgressAt: number | null = null;
  let fxProgressWallAt = 0;
  /**
   * **最近一次真正下发的引擎决策**（v3.8.0）。
   *
   * `fx:hardware` / `fx:fps` 都要报"当前生效引擎"，但它不是配置里的
   * `engine`（那是**偏好**）—— 偏好 `auto` 时真实引擎由硬件 + 片源决定。
   * 所以把 `decideEngine` 的结果存下来，两个通道都读它。
   */
  let lastEngine: ReturnType<typeof decideEngine> | null = null;
  /**
   * **上一次真实写入 mpv 成功的属性**（v4.2.5）。
   *
   * `applyFxDiff` 的 diff 基线不能是"按 prev 配置重新算出来的 props"：
   * `fxWorker` 合并连点时 `prev` 记录的是**上一次调用 fx:set 时的配置**，
   * 不一定是 mpv 里真实生效的那份。快速点「显卡 AI → CPU → 显卡 AI」时，
   * 中间那次可能被合并丢弃，于是 diff 认为 `vf` 没变、漏写整条滤镜链。
   * 这里只记 `mpv.applyProps` 回报成功的项，diff 永远以真实状态为基线。
   * `null` = 还没写过（换片后 mpv 重置属性时也清空）。
   */
  let lastAppliedProps: Record<string, unknown> | null = null;

  /**
   * **把主进程改写后的配置推给渲染层**（v3.8.1）。
   *
   * 熔断自动降档、4K 硬保护把 `cpu-mci` 改成 `gpu-smooth` —— 这些改写
   * 必须让界面立刻跟上，否则会出现"实际跑轻量防抖，按钮却还死亮着 60 帧"。
   */
  const pushFxToUi = (): void => {
    try {
      if (!fx) return;
      const cur = fx.get();
      mainWindow.webContents.send(evtName('fx'), cur);
      /** HUD 是独立渲染进程，也要一份（全屏态的画质菜单在那边） */
      for (const w of webContents.getAllWebContents()) {
        if (w === mainWindow.webContents) continue;
        try { if (/hud\/index\.html/.test(w.getURL())) w.send(evtName('fx'), cur); } catch { /* */ }
      }
    } catch { /* 窗口可能已销毁 */ }
  };

  const tripFxBreaker = async (dropped: number): Promise<void> => {
    const cur = fx ? fx.get() : DEFAULT_FX_SETTINGS;
    /**
     * **智能逐级降档**（v3.8.0：目标帧率档）。
     *
     * 旧实现不管当前档位是多少，一熔断就直接关补帧 —— 用户在「60 帧」档上
     * 遇到一次负载尖峰，就永久丢掉补帧（还得手动再开）。
     *
     * 现在按档位分级（见 `nextSmoothDowngrade`）：
     *   `fps60`     → 先降到 `cinema2x`（48fps），**保留真补帧**；
     *   `cinema2x`  → 退 `adaptive`（轻量防抖，+0 帧）；
     *   `adaptive`  → 撑不住才关。
     * 只降一档就复位熔断标志，允许下次再触发（继续观察）。
     */
    const next = nextSmoothDowngrade(cur.smoothMotion);
    if (next === 'cinema2x') {
      rlog('fx', `⚠ 3 秒内新增丢帧 ${dropped} 帧 ≥ ${FX_DROP_THRESHOLD}：60 帧档负载过高 → 自动降为 2× 影院（48fps）`);
      try { fx?.set({ smoothMotion: 'cinema2x' }); } catch { /* */ }
      /**
       * **重算整条 vf 链**（v3.8.0）：降档改变的是目标帧率，
       * 必须重新拼 `vf=lavfi=[minterpolate=fps=48...]` 而不是只改 tscale。
       * 复用 `applyFxProps` 的完整链路，保证 vf / interpolation / 目标帧率一致。
       */
      try {
        await applyFxProps({ smoothMotion: 'cinema2x' });
      } catch { /* 降档失败也继续走 Toast */ }
      try {
        mainWindow.webContents.send(evtName('error'),
          '当前画面负载较高，已自动从 60 帧降为 2× 影院（48fps），真补帧保留');
      } catch { /* 窗口可能已销毁 */ }
      pushFxToUi();
      try { if (fx) mainWindow.webContents.send(evtName('state'), mpv.getState()); } catch { /* */ }
      fxBreakerTripped = false;
      fxDropBase = null;
      fxDropBaseAt = 0;
      return;
    }
    if (next === 'adaptive') {
      rlog('fx', `⚠ 3 秒内新增丢帧 ${dropped} 帧 ≥ ${FX_DROP_THRESHOLD}：48fps 也撑不住 → 退轻量防抖`);
      /**
       * **必须同时把引擎改成 `gpu-smooth`**（v4.2.5 熔断死循环根治）。
       *
       * 旧实现只写 `smoothMotion: 'adaptive'`，`engine` 还留着 `cpu-mci`
       * （用户手动选的）—— `decideEngine` 在 adaptive 分支发现引擎是
       * `cpu-mci` 就继续按真补帧算目标帧率（旧代码还是 60），于是
       * "降档"根本没降负载，3 秒后又触发一次熔断，最终关掉补帧。
       * 真机表现：点 2× 影院 → 十几秒后补帧自己没了。
       */
      try { fx?.set({ smoothMotion: 'adaptive', engine: 'gpu-smooth' }); } catch { /* */ }
      try { await applyFxProps({ smoothMotion: 'adaptive', engine: 'gpu-smooth' }); } catch { /* */ }
      try {
        mainWindow.webContents.send(evtName('error'),
          '当前片源补帧负载过高，已自动切换 GPU 防抖平滑（不再新增帧数）');
      } catch { /* 窗口可能已销毁 */ }
      pushFxToUi();
      try { if (fx) mainWindow.webContents.send(evtName('state'), mpv.getState()); } catch { /* */ }
      fxBreakerTripped = false;
      fxDropBase = null;
      fxDropBaseAt = 0;
      return;
    }
    if (next === null) {
      /** 已经在 off 了，无需动作 */
      fxBreakerTripped = false;
      return;
    }
    if (fxBreakerTripped) return;
    fxBreakerTripped = true;
    rlog('fx', `⚠ 3 秒内新增丢帧 ${dropped} 帧 ≥ ${FX_DROP_THRESHOLD}（当前 ${cur.smoothMotion}），自动关闭补帧`);
    /** ① 落盘关闭（下次起播也不会再开） */
    try { fx?.set({ smoothMotion: 'off' }); } catch { /* */ }
    /** ② 极速通道立刻撤插帧 */
    try { await fastDisableSmooth(); } catch { /* */ }
    /** ③ 中文 Toast（走主窗渲染层） */
    try {
      mainWindow.webContents.send(evtName('error'),
        cur.smoothMotion === 'adaptive'
          ? '当前画面负载过高，防抖平滑也撑不住，已自动关闭补帧'
          : '当前高帧/4K 画面开启补帧负载过高，已自动关闭以恢复流畅');
    } catch { /* 窗口可能已销毁 */ }
    pushFxToUi();
    /** ④ 通知渲染层 fx 状态变了（HUD 与设置页据此刷新开关） */
    try {
      if (fx) mainWindow.webContents.send(evtName('state'), mpv.getState());
    } catch { /* */ }
  };

  const stopFxDropWatch = (): void => {
    if (fxDropTimer) { clearInterval(fxDropTimer); fxDropTimer = null; }
    fxDropBase = null;
    fxDropBaseAt = 0;
    fxProgressAt = null;
    fxProgressWallAt = 0;
  };

  /**
   * 起监视（幂等）。只有"补帧确实生效"时才真正采样 ——
   * 补帧没开的时候多干活没有意义，还会白占 IPC。
   */
  const startFxDropWatch = (): void => {
    if (fxDropTimer) return;
    /** 诊断开关：`STARBASE_NO_DROPWATCH=1` 时不采样（A/B 排查用） */
    if (process.env['STARBASE_NO_DROPWATCH'] === '1') return;
    const tick = async (): Promise<void> => {
      if (fxDropBusy) return;
      fxDropBusy = true;
      try {
        if (!mpv.isReady()) { stopFxDropWatch(); return; }
        const p = await mpv.readProps(['interpolation', 'frame-drop-count', 'container-fps', 'vf', 'estimated-vf-fps', 'playback-time']);
        /** 播放进度锚点（熔断的"真卡"判据用；readProps 返回后立刻记，误差 < 1s） */
        {
          const pt = Number(p['playback-time']);
          if (Number.isFinite(pt)) { fxProgressAt = pt; fxProgressWallAt = Date.now(); }
        }
        const interpOn = p['interpolation'] === true || String(p['interpolation']) === 'true';
        /**
         * **RIFE / CPU 光流也要监控**（v4.0.2）。
         *
         * 旧判据只看 `interpolation`，而真插帧走的是 `vf=vapoursynth=…` /
         * `lavfi=[minterpolate…]`，`interpolation` 往往是 false —— 于是
         * 「1080P 开 RIFE 丢 95 帧」时熔断根本没在盯。现在只要 vf 非空也算在补帧。
         */
        const rawVf = p['vf'];
        const vfStr = typeof rawVf === 'string' ? rawVf : JSON.stringify(rawVf ?? '');
        const vfOn = !!vfStr && vfStr !== '""' && vfStr !== '[]' && vfStr !== 'null'
          && !/"error"/.test(vfStr);
        if (!interpOn && !vfOn) { fxDropBase = null; return; }
        const dropped = Number(p['frame-drop-count']);
        if (!Number.isFinite(dropped)) return;
        const now = Date.now();
        /** 预热期（8s）只重置基线、不判定：滤镜链重建那一秒的丢帧不是负载问题 */
        if (!fxDropArmAt || now - fxDropArmAt < 8000) { fxDropArmAt = fxDropArmAt || now; fxDropBase = null; return; }
        /**
         * **输出帧率还没追到目标 → 仍在爬坡，不算稳态丢帧**（v4.2.5）。
         *
         * RIFE 首帧建模型/NCNN 预热要 8~12 秒，前几秒真实输出只有 30fps 左右；
         * 这段时间累计的丢帧会在 8 秒预热刚结束时被当成"3 秒新丢 119 帧"
         * 直接熔断 —— 真机表现就是「显卡 AI 补帧开了十几秒自己降成防抖」。
         * 判据用 mpv 自己报的 `estimated-vf-fps`（实际输出），不靠猜。
         */
        const le = lastEngine;
        if (le && isRealInterpolation(le.engine) && le.targetFps > 0) {
          const outFps = Number(p['estimated-vf-fps']);
          if (!Number.isFinite(outFps) || outFps < le.targetFps * 0.92) {
            fxDropBase = null;
            return;
          }
        }
        if (fxDropBase === null) { fxDropBase = dropped; fxDropBaseAt = now; return; }
        /** 窗口还没走满 3 秒就继续攒（首次采样后 3 秒才判定） */
        if (now - fxDropBaseAt < FX_DROP_WINDOW_MS) return;
        const delta = dropped - fxDropBase;
        fxDropBase = dropped;
        fxDropBaseAt = now;
        if (delta >= FX_DROP_THRESHOLD) {
          /**
           * **丢帧计数必须与"画面真的没跟上"同时成立才熔断**（v4.2.5 真机）。
           *
           * 静默验收/最小化/窗口被摆到屏幕外的场景下，DWM 不呈现窗口，
           * gpu-next 会把**每一帧**都记进 `frame-drop-count`（实测 3 秒 118 帧），
           * 而实际播放进度一秒不差（`estimated-vf-fps` 稳定 48、时间正常推进）。
           * 旧实现只看计数 → 用户"开了显卡 AI 十几秒自己关掉"，验收也假红。
           *
           * 现在要求**播放进度也落后**：`playback-time` 的 3 秒增量 < 2.4 秒
           * （即实时率 < 0.8）才算真的撑不住。正常播放时这个值 ≈ 3.0。
           */
          const tNow = Number(p['playback-time']);
          const realBehind = Number.isFinite(tNow) && fxProgressAt !== null
            && (now - fxProgressWallAt) >= 2000
            && (tNow - fxProgressAt) < ((now - fxProgressWallAt) / 1000) * 0.8;
          if (!realBehind) {
            rlog('fx', `3 秒新增丢帧 ${delta} 帧但播放进度正常（${Number.isFinite(tNow) ? tNow.toFixed(2) : '?'}s）→ 判定为呈现层假丢帧，不熔断`);
            return;
          }
          await tripFxBreaker(delta);
          stopFxDropWatch();
        }
      } catch { /* 单轮失败不影响下一轮 */ } finally { fxDropBusy = false; }
    };
    fxDropTimer = setInterval(() => { void tick(); }, 1000);
    fxDropTimer.unref?.();
  };

  /** 补帧开启后启动监视（起播 / 用户开补帧两处都调） */
  const armFxDropWatch = (smoothOn: boolean): void => {
    fxBreakerTripped = false;
    if (smoothOn) { fxDropBase = null; fxDropArmAt = Date.now(); startFxDropWatch(); }
    else stopFxDropWatch();
  };

  /**
   * **按当前真实片源重算并补齐整条增强链**（v4.0.0 统一入口）。
   *
   * 为什么必须抽出来：v3.8.x 只把这段逻辑挂在 `mpv:load` 上，
   * 而夸克/分享播放走的是 `playPrepared()`、换画质走的是 `quark:setQuality()` ——
   * 两条路径**完全绕开**了它。真机后果：
   * ```
   * 4K 片源 → 自动降级成「GPU 防抖平滑（+0 帧）」
   * 用户把画质切成 1080P/超清 → 分辨率变了，但没人重算 → 仍然是防抖
   * 用户投诉："切 1080P 也不补帧"
   * 换片后锐化/暖色/着色器也可能丢（startupProps 只在进程首启读一次）
   * ```
   *
   * 现在三个入口（`mpv:load` / `playPrepared` / `quark:setQuality`）末尾
   * 全部调它，行为 100% 一致。
   *
   * ⚠ **必须异步跑**：这段要读十几个 `get_property`，而 mpv 在出首帧之前
   * 这些读会挂住 —— 真机实测直接导致「窗口认领守卫超时 15s」。
   * 所以它自己 `await` 内部，但调用方**不 await**（`void` 掉）。
   */
  const syncFxForCurrentMedia = async (): Promise<void> => {
    if (!mpv.isReady()) return;
    const cur0 = fx ? fx.get() : DEFAULT_FX_SETTINGS;
    let sFps = 0; let vw = 0; let vh = 0;
    /**
     * **必须等到新片源真的出帧，`width/height` 才是这一部的**（v3.8.1）。
     *
     * 真机复现：切到 4K 或从 4K 切回 1080P 后立刻读 `width/height`，
     * mpv 还没解出新首帧，读回的是**上一部**的尺寸 —— 于是引擎判错
     * （4K 上挂 CPU 软补帧 / 1080P 上不补帧）。
     *
     * 轮询等到尺寸变化或非零（最多 6 秒）。
     */
    const readSize = async (): Promise<void> => {
      const t0 = Date.now();
      while (Date.now() - t0 < 6000) {
        try {
          const p = await mpv.readProps(['container-fps', 'width', 'height'], 1500);
          const w = Number(p['width']); const h = Number(p['height']);
          if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
            sFps = Number(p['container-fps']) || 0;
            vw = w; vh = h;
            /** 换片后新尺寸就是最新事实，同步给 `applyFxDiff` 的兜底缓存 */
            lastKnownSize = { w, h };
            return;
          }
        } catch { /* 继续等 */ }
        await new Promise((r) => { const t = setTimeout(r, 350); (t as unknown as { unref?: () => void }).unref?.(); });
      }
    };
    await readSize();
    /**
     * **读不到尺寸时按"最高规格"处理**（v3.8.1 安全默认）。
     * 尺寸未知就当成 4K：宁可只给 GPU 防抖，也绝不在可能 4K 的片源上
     * 挂 CPU `minterpolate` —— 后者会直接把机器拖死。
     */
    const sizeKnown = vw > 0 && vh > 0;
    const effW = sizeKnown ? vw : 3840;
    const effH = sizeKnown ? vh : 2160;
    const hwI = await detectGpu();
    const dec = decideEngine({
      mode: cur0.smoothMotion, prefer: cur0.engine, tier: hwI.tier,
      sourceFps: sFps, width: effW, height: effH, drops: 0,
      hasRife: rifeRuntimeAvailable(),
      hasVs: mvtoolsRuntimeAvailable(),
    });
    lastEngine = dec;
    /** rife 档：**先 await 独显就绪**再写脚本/下发 vf（v4.2.5，见 main.ts 的 ensureRifeReady） */
    if (dec.engine === 'rife') {
      try { await ctx.setRifeTargetFps?.(dec.targetFps, sFps); } catch { /* 没注入就跳过 */ }
    } else if (dec.engine === 'cpu-mci' && dec.targetFps > 0) {
      /**
       * **CPU 档也要按帧率落脚本**（v4.0.3）：`starbase_mvtools_<fps>.vpy`
       * 文件名携带目标帧率；这里复用同一个写入器顺带补一份命名副本。
       */
      try { await ctx.setRifeTargetFps?.(dec.targetFps, sFps); } catch { /* */ }
    }
    const dir = resolveShaderDir();
    const want = fxToProps(cur0, sFps, dec.engine, dec.targetFps, { width: effW, height: effH }, dir, { hasVs: mvtoolsRuntimeAvailable() });
    /**
     * 只读**关键几项**做比较（不是全部 20+ 项）：
     * `vf` 决定滤镜链，`sharpen`/`scale`/`glsl-shaders` 决定观感，
     * 其余（contrast/saturation/gamma/deband/tone-mapping）直接无条件写
     * —— 它们写入代价极低，且换片时本来就该重建。
     */
    const now = await mpv.readProps(['vf', 'sharpen', 'scale', 'glsl-shaders']).catch(() => ({} as Record<string, unknown>));
    const patch: Record<string, unknown> = {};
    /** `vf` 排最前（挂滤镜会重建链，先挂后改标量只重建一次） */
    if ('vf' in want) {
      const curVf = now['vf'];
      const curVfStr = Array.isArray(curVf)
        ? (curVf as { enabled?: boolean; name?: string; params?: { graph?: string } }[])
          .filter((f) => f.enabled !== false).map((f) => `${f.name}:${f.params?.graph ?? ''}`).join(';')
        : String(curVf ?? '');
      const wantVf = String(want['vf'] ?? '');
      const wantGraph = wantVf.replace(/^lavfi=\[/, '').replace(/\]$/, '');
      const mismatch = wantVf === ''
        ? curVfStr !== ''
        : !(wantGraph && curVfStr.includes(wantGraph));
      if (mismatch) patch['vf'] = want['vf'];
    }
    for (const [k, v] of Object.entries(want)) {
      if (k === 'vf' || k === 'sharpen' || k === 'scale' || k === 'glsl-shaders') continue;
      patch[k] = v;
    }
    /** 这三项与读回值比对（写它们会重建链，能省则省） */
    const rawSharpen = Number(now['sharpen']);
    if (!Number.isFinite(rawSharpen) || Math.abs(rawSharpen - Number(want['sharpen'])) > 0.01) {
      patch['sharpen'] = want['sharpen'];
    }
    if (String(now['scale'] ?? '') !== String(want['scale'] ?? '')) patch['scale'] = want['scale'];
    if (String(now['glsl-shaders'] ?? '') !== String(want['glsl-shaders'] ?? '')) {
      patch['glsl-shaders'] = want['glsl-shaders'];
    }
    /** `vf` 必须排最前 */
    const ordered: Record<string, unknown> = {};
    if ('vf' in patch) ordered['vf'] = patch['vf'];
    for (const [k, v] of Object.entries(patch)) if (k !== 'vf') ordered[k] = v;
    let syncFailed = new Set<string>();
    if (Object.keys(ordered).length) {
      const pr = await mpv.applyProps(ordered);
      if (pr.failed.length) {
        syncFailed = new Set(pr.failed.map((f) => f.name));
        rlog('fx', `重算增强链失败：${pr.failed.map((f) => `${f.name}=${f.error}`).join(' / ')}`);
      } else {
        rlog('fx', `已按当前片源重算增强链（${effW}x${effH} · ${sFps.toFixed(1)}fps · ${dec.engine}）：${pr.applied.join(', ')}`);
      }
    }
    /**
     * **换片/切画质后重建 diff 基线**（v4.2.5）。
     *
     * mpv 的 `loadfile` 会重置大量属性；下一次用户点补帧开关时如果还拿
     * 上一部片的基线去 diff，就会漏写 `vf`（真机：切片后第一次开补帧没反应）。
     * 这里以"刚算出的目标属性"为准，失败的项剔除，留给下次重试。
     */
    lastAppliedProps = { ...want };
    for (const k of syncFailed) delete lastAppliedProps[k];
    /**
     * **补帧目标刷新率 + 丢帧监视基线一起重算**（v4.0.0）。
     *
     * 换画质/换片之后 `container-fps` 与分辨率都可能变，旧的覆盖值
     * 与旧丢帧基线都不再成立 —— 不重置就会"切到 1080P 还被 4K 时期的
     * 丢帧数拖着"（v3.8.1 那个 bug 的同类）。
     */
    await applySmoothMotionTarget();
    armFxDropWatch(cur0.smoothMotion !== 'off' && !isHighFrameSource(sFps));
    /** **推给界面**：面板状态卡要立刻反映"现在到底在跑什么引擎" */
    pushFxToUi();
    /** 帧率 OSD 开关也要跟上（换片后 mpv 属性被 loadfile 重置） */
    if (cur0.fpsOsd) startFpsOsd(); else stopFpsOsd();
  };

  /**
   * ⚠ 旧的 `applyFx()`（**每次全量下发 12 个属性**）已在 v3.5.1 删除。
   * 改一个补帧开关也重发 scaler/sharpen/tone-mapping，任何一条都会让 mpv
   * 重建视频输出链 —— 这是"4K 60fps 开补帧后卡到关不掉"的一半成因。
   * 现在统一走下面的 `applyFxDiff()`（只下发变更项 + 关补帧极速通道）。
   */

  /**
   * **补帧目标刷新率**（v3.3.1 重写）。
   *
   * v3.3.0 在这里把 24fps 片硬锁成 48Hz —— 这机器是 165Hz 屏，
   * 48 不是 165 的约数，DWM 每 8 个周期才凑齐一次，
   * 卡顿感比不补帧更明显（用户原话："别再硬锁 48Hz"）。
   *
   * 现在的口径（见 `smoothMotionTargetFps` 的注释）：
   *  · 补帧关 → `display-fps-override=0`（跟随真实刷新率）；
   *  · 补帧开但真实刷新率不是源帧率整数倍 → 也写 0（宁可不覆盖，
   *    靠 `tscale=linear` 吸收抖动，也不锁一个非约数）；
   *  · 只有能整除时才降到一个合理的整数倍。
   *
   * 三个播放入口都要调（本地/夸克/分享）—— 首轮只挂在 `mpv:load` 上，
   * 而夸克播放走的是 `playPrepared`，于是覆盖永远不生效（真机踩到）。
   */
  const applySmoothMotionTarget = async (): Promise<void> => {
    try {
      if (!mpv.isReady()) return;
      const st = fx ? fx.get() : DEFAULT_FX_SETTINGS;
      if (st.smoothMotion === 'off') {
        /** 关补帧时清掉覆盖，交回真实刷新率 */
        await mpv.applyProps({ 'display-fps-override': 0 });
        return;
      }
      /**
       * `container-fps` / `display-fps` 在 `file-loaded` 之后才有值；
       * `stage.play` 返回时可能还没就绪（真机实测返回 `{ error }`，
       * `Number()` 变 NaN，静默跳过 → 覆盖永远是 0）。重试 10 次 × 400ms。
       */
      let src = NaN;
      let disp = NaN;
      for (let i = 0; i < 10; i++) {
        const p = await mpv.readProps(['container-fps', 'display-fps']);
        const sv = p['container-fps'];
        const dv = p['display-fps'];
        src = typeof sv === 'number' ? sv : Number(sv);
        disp = typeof dv === 'number' ? dv : Number(dv);
        if (Number.isFinite(src) && src > 10 && Number.isFinite(disp) && disp > 10) break;
        await new Promise<void>((r) => setTimeout(r, 400));
      }
      const target = smoothMotionTargetFps(src, true, disp);
      rlog('fx', `补帧目标刷新率：片源 ${Number.isFinite(src) ? src.toFixed(2) : '?'}fps`
        + ` / 屏幕 ${Number.isFinite(disp) ? disp.toFixed(1) : '?'}Hz → ${target || '不覆盖（跟随真实刷新率）'}`);
      /** 0 也要写：清掉可能残留的旧值（v3.3.0 留下的 48） */
      const a = await mpv.applyProps({ 'display-fps-override': target });
      if (a.failed.length) {
        rlog('fx', `目标刷新率写入失败：${a.failed.map((f) => `${f.name}=${f.error}`).join(' / ')}`);
      }
    } catch (e) {
      rlog('fx', `补帧目标刷新率设置异常：${(e as Error).message}`);
    }
  };

  handle('mpv:load', async (opts) => {
    /** v4.0.3：起播前确保 HUD 已建（全屏/窗口态都要能立刻出控制条） */
    await ctx.ensureHud?.().catch(() => false);
    /**
     * **取消空闲回收 + 作废在途 stop**（v4.1.0，v4.2.2 补齐序号）。
     *
     * `mpvStopSeq++` 让"上一次 stop 尾部的那句 `armMpvIdleRecycle()`
     * （`mySeq === mpvStopSeq` 才挂）"直接失效 —— 否则 stop → load 的
     * 竞态里仍会挂上一只 2 分钟后的枪。
     */
    cancelMpvIdleRecycle();
    mpvStopSeq++;
    /**
     * **增强参数已经由 `MpvEngine.startupProps` 作为启动参数带给 mpv**
     * （`--sharpen= --scale=` 等，v3.3.0）。
     *
     * 这里**不能再** `applyFx`：起播后 `set_property` 改 scaler / sharpen /
     * deband 每一项都会让 mpv 重建视频输出链 —— 4K 原盘真机实测
     * 起播期掉 5 帧。启动参数在 `vo` 初始化时一次性生效，零重建。
     * 用户播放中改配置走 `fx:set`（那时是主动操作，重建链可接受）。
     */
    const r = await stage.play(opts);
    if (r.ok) {
      /**
       * **换片：先作废尺寸缓存**（v3.8.1）。
       *
       * 这是 4K 保护最关键的一步 —— 从 1080P 切到 4K 时，如果这台机器
       * 之前读过 1920×1080 并缓存着，而新首帧尺寸又恰好读超时，
       * `applyFxDiff` 就会拿 1080P 去判 `cpuOk`，把 CPU 软补帧挂到 4K 上。
       * 作废之后最坏情况退回"按 4K 兜底"，正是我们要的方向。
       */
      lastKnownSize = null;
      await afterLiveStarted();
      await applySmoothMotionTarget();
      /**
       * **起播后在后台补齐增强链**（v3.8.1 治本）。
       *
       * `startupProps` 只在 **mpv 进程第一次 spawn** 时读一次；而 mpv 是
       * `--idle=yes` 常驻的，之后每次 `loadfile` 都沿用老参数 ——
       * 真机复现：`锐化=强烈 / 影院暖色 / 影院超分` 全开着，换一部片之后
       * 画面变回原样（`sharpen=0 scale=spline36`），用户以为设置丢了。
       *
       * ⚠ **必须异步跑，绝不能 await 在 mpv:load 里**：这段要读几十个
       * `get_property`，而 mpv 在出首帧之前这些读请求会挂住 ——
       * 真机实测直接导致「窗口认领守卫超时 15s（mpv 迟迟不出首帧）」。
       */
      /** 按当前真实片源重算整条增强链（v4.0.0 统一入口） */
      void syncFxForCurrentMedia().catch((err: unknown) => {
        rlog('fx', `重算增强链异常：${err instanceof Error ? err.message : String(err)}`);
      });
      /**
       * 起播后挂上高丢帧监视。
       *
       * ⚠ **v4.0.0 起这件事由 `syncFxForCurrentMedia()` 内部完成**
       * （它在读完真实 `container-fps` 之后调 `armFxDropWatch`）。
       * 这里不再重复读一次 `container-fps` —— 旧写法要等 mpv 出帧才能返回，
       * 白白把 `mpv:load` 的应答拖长几百毫秒。
       */
    }
    return r;
  });

  /**
   * **mpv 热保活回收器**（v4.1.0）。
   *
   * 旧实现在 `mpv:stop` 里直接 `await mpv.dispose()`（内含 600ms 优雅退出），
   * 于是**每次关播都杀掉 mpv.exe**，下次看片又冷启动 ~2 秒（进程拉起 +
   * Vulkan 初始化 + 首帧解码）。用户体感就是"每次点片都卡两秒"。
   *
   * 现在改成热待命：`mpv:stop` 只做「窗口同步隐藏 + `stop` 命令 + 清空 vf」，
   * 进程留着（`--idle=yes`）。**只有三种情况真退出**：
   *   ① 空闲超 `MPV_IDLE_RECYCLE_MS`（2 分钟）自动回收，省内存/显存
   *   ② 切到央视内嵌引擎（互斥，见 `live:playChannel`）
   *   ③ 用户关闭整个软件（`disposeForExit` 同步强杀）
   */
  /**
   * 空闲回收超时（默认 2 分钟）。
   *
   * `STARBASE_MPV_IDLE_MS` 只给**静默验收**压缩时间用（`verify-full` 用 4000
   * 在几秒内复现"停止后又起播"的竞态），生产环境不设这个变量就是 2 分钟。
   */
  const MPV_IDLE_RECYCLE_MS = ((): number => {
    const raw = Number(process.env['STARBASE_MPV_IDLE_MS'] || 0);
    return Number.isFinite(raw) && raw >= 1000 ? Math.round(raw) : 2 * 60 * 1000;
  })();
  let mpvIdleTimer: NodeJS.Timeout | null = null;
  /** 停播序号：并发的两次 stop / 起播要能分清新旧（v4.1.0） */
  let mpvStopSeq = 0;

  const cancelMpvIdleRecycle = (): void => {
    if (mpvIdleTimer) { clearTimeout(mpvIdleTimer); mpvIdleTimer = null; }
  };

  /**
   * 真把 mpv 进程退掉（三条回收路径共用）；`why` 只用于日志。
   *
   * ⚠ **绝不允许在这里碰 `stage.setEngine(null)`**（v4.1.0 真机回归）。
   *
   * 这函数是 fire-and-forget 的异步 IIFE，里面 `await mpv.dispose()` 要等 600ms。
   * 如果尾部再 `await stage.setEngine(null)`，它会**在内嵌视图已经挂好之后**落地，
   * 把刚建好的央视视图拆掉——实测现象正是「点频道后 `embedDiag.mounted=false`
   * + `engineKind=null` + 整块黑屏」。更糟的是空闲回收定时器 2 分钟后才触发，
   * 那时用户可能正在看央视，一样会被误拆。
   *
   * 引擎切换是 `setEngine()` 的职责：切到 embed 时它自己会 `active.stop() + dispose()`；
   * 切到 mpv 时目标就是 mpv 本身。回收器只管**进程**。
   *
   * `sync` = 走 `disposeSync()`（微秒级 TerminateProcess，不等 600ms 优雅退出）。
   * 切央视互斥时必须用同步版：`setEngine('embed')` 紧接着就要创建视图，
   * 600ms 的异步退出会和它抢同一个 `proc` 字段，也可能留下一个瞬间的黑窗。
   */
  const reapMpvNow = (why: string, sync = false): void => {
    cancelMpvIdleRecycle();
    if (sync) {
      try { mpv.disposeSync(); } catch { /* 已退出 */ }
      rlog('mpv', `热保活回收（同步）：${why}`);
      try { stage.forgetMpvWindow(); } catch { /* */ }
      return;
    }
    void (async () => {
      try {
        /** 先释放补帧滤镜占用的内存/显存，再退进程 */
        try { await mpv.releaseFilters(); } catch { /* */ }
        await mpv.dispose();
        rlog('mpv', `热保活回收：${why}`);
        try { stage.forgetMpvWindow(); } catch { /* */ }
      } catch { /* 已退出 */ }
    })();
  };

  const armMpvIdleRecycle = (): void => {
    cancelMpvIdleRecycle();
    mpvIdleTimer = setTimeout(() => {
      mpvIdleTimer = null;
      /**
       * ⚠⚠ **硬守卫：播放中绝不回收**（v4.2.2 根治「播 2 分钟突然黑屏归零」）。
       *
       * 真机症状：看片到第 2 分钟整，画面突然消失、进度条跳回
       * `00:00 / --:--`，像"自己关了播放器"。
       *
       * 根因：`mpv:stop` 挂上 2 分钟回收计时器后，用户马上又点了另一部片
       * —— 那条路径走的是 `playPrepared` / `quark:setQuality` /
       * `live:playChannel`，**它们不会 `cancelMpvIdleRecycle()`**（只有
       * `mpv:load` 会）。于是计时器到点，`reapMpvNow` 把正在播放的
       * `mpv.exe` 直接 TerminateProcess —— 秒杀在播进程。
       *
       * 现在双保险：
       *  ① 四个起播入口全部 `cancelMpvIdleRecycle() + mpvStopSeq++`；
       *  ② 这里再加一道运行期守卫：**只要 mpv 真的在播（或有活跃 mpv 引擎），
       *     就什么都不做**，宁可让进程留着也不许杀掉正在放的东西。
       */
      let playing = false;
      try { playing = !!mpv.getState().playing; } catch { /* 引擎没起 */ }
      let mpvActive = false;
      try { mpvActive = stage.activeKind() === 'mpv'; } catch { /* 协调器未就绪 */ }
      if (playing || mpvActive) {
        rlog('mpv', `热保活：到期但 mpv 仍在播（playing=${playing} active=${mpvActive}）→ 放弃回收`);
        return;
      }
      rlog('mpv', `热保活：空闲超过 ${Math.round(MPV_IDLE_RECYCLE_MS / 1000)}s，回收 mpv.exe`);
      reapMpvNow('空闲超时');
    }, MPV_IDLE_RECYCLE_MS);
    mpvIdleTimer.unref?.();
  };

  /**
   * 停止播放。
   *
   * 顺序很重要：先停 mpv（它会关掉到本地流代理的 HTTP 连接），
   * **再通知夸克服务销毁会话**（abort 上游 + 删本地缓存 + 云端入队）。
   * 少了后面那半句，`mpv:stop` 只会让画面消失，本地缓存目录和云端转存
   * 都会留在原地 —— 实测就是这么漏的。
   */
  handle('mpv:stop', async () => {
    /** 本次停播的序号：并发的两次 stop/across-新片起播时要能分清新旧 */
    const mySeq = ++mpvStopSeq;
    const tStop0 = Date.now();
    /**
     * **停播第一步：先把 mpv 窗口同步 `SW_HIDE`**（v4.0.0 治「停播闪紫图标」）。
     * 现在是「隐藏 + 留着进程热待命」，无论如何都不会有可见窗口。
     */
    try { stage.hideMpvWindowNow('mpv:stop'); } catch { /* 窗口可能还没建 */ }
    const tHide = Date.now() - tStop0;
    try { stage.forgetMpvWindow(); } catch { /* */ }
    /**
     * ⚠ **不能调 `setEngine(null)`**（v4.1.0 真机实测）。
     *
     * `setEngine(null)` 的实现是 `active.stop() + active.dispose()`；
     * 当 active 就是 mpv 引擎时，`dispose()` 会 `quit` + `taskkill` 把进程杀掉
     * —— 热保活被这一行直接废掉（验收实测：`mpv:stop` 后 tasklist 里 0 个 mpv.exe）。
     * 停播只需要"协调器别再把它当活跃引擎"，进程要留着热待命。
     */
    try { stage.detachActiveEngine(); } catch { /* */ }
    /**
     * **HUD 隐藏扔到下一 tick**（v4.1.0）。
     *
     * `hud.hideHard()` 要过一次 Chromium 合成器，实测 100~200ms。
     * 停播的硬指标是"IPC 立刻返回"——界面在 `exitPlaybackToOrigin` 里
     * 早已 `setPlaying(false)` 切走，HUD 晚几十毫秒消失用户完全看不到
     * （它本来就是跟随播放页的浮层）。同理 `hideMpvWindowNow` 已经
     * 同步把 mpv 窗口 `SW_HIDE` 了，不会出现"紫图标闪一下"。
     */
    setImmediate(() => {
      try { stage.hideHudForIdle('mpv:stop'); } catch { /* */ }
    });

    /**
     * **热待命停播**（v4.1.0）：`stop` 命令 + 清空 `vf`（释放补帧滤镜占用的
     * 内存/显存），**不退进程**。下次起播 `load()` 走 `isReady()` 直接复用，
     * 省掉 ~2 秒冷启动（进程拉起 + Vulkan 初始化 + 首帧解码）。
     *
     * `--idle=yes` 让 mpv 停在 idle 态等 `loadfile`——这正是我们要的。
     *
     * ⚠ **`stop` 与 `releaseFilters` 都不等应答**（v4.1.0 实测）。
     *
     * 两条都是 mpv `set_property` 往返：滤镜链（RIFE/MVTools）正在拆时
     * mpv 主线程要几百毫秒才回包，`await` 它们会让 `mpv:stop` 从
     * 亚毫秒级变成 **611ms**（实测）。而这时：
     *   · 窗口已经在第 ① 步 `SW_HIDE` 了，用户看不到画面；
     *   · 渲染层早就切走页面了（`exitPlaybackToOrigin` 里 `setPlaying(false)` 在最前）；
     *   · 即便这两条晚几百毫秒落地，效果完全一样。
     * 所以发出去就走，绝不挡 IPC 返回。
     */
    void mpv.stop().catch(() => { /* 已停 */ });
    void mpv.releaseFilters().catch(() => { /* 没有滤镜也要紧 */ });

    /** 停播后销毁夸克会话（abort 上游 + 删本地缓存），但**不阻塞**本次 IPC */
    if (quark) {
      void quark.stopPlayback().catch(() => { /* */ });
    }

    /**
     * **空闲回收计时**：2 分钟内没有新的 `mpv:load` 就真退进程。
     * 序号变了说明用户又点了别的（`mpv:load` 会 `cancelMpvIdleRecycle`），
     * 这时不要重复挂表。
     */
    if (mySeq === mpvStopSeq) armMpvIdleRecycle();
    rlog('mpv', `mpv:stop 完成 ${Date.now() - tStop0}ms（隐窗 ${tHide}ms）`);
  });
  handle('mpv:setPaused', async (p: boolean) => { await mpv.setPaused(!!p); });
  handle('mpv:togglePause', () => mpv.togglePause());
  /**
   * ⚠ **每次 seek 都记一行**（v3.6.0）。
   *
   * 拖动进度条"只提交 1 次"是本版的核心承诺，必须有可被真机门禁
   * **独立核实**的证据 —— 渲染层 patch `window.star.invoke` 不可靠
   * （`contextBridge` 暴露的对象被冻结，赋值静默失败），
   * 所以由主进程自己记账，门禁读 runtime.log 数 `[seek]` 行数。
   */
  handle('mpv:seek', async (s: number) => {
    rlog('seek', `mpv:seek → ${Number(s).toFixed(2)}s`);
    await mpv.seek(s);
  });
  handle('mpv:seekBy', async (d: number) => { await mpv.seekBy(Number(d) || 0); });
  handle('mpv:setVolume', (v: Volume) => mpv.setVolume(mkVolume(Number(v))));
  handle('mpv:setMuted', (m: boolean) => mpv.setMuted(!!m));
  handle('mpv:setSpeed', (r: number) => mpv.setSpeed(Number(r)));
  handle('mpv:state', () => mpv.getState());
  handle('mpv:tracks', () => mpv.getTracks());
  handle('mpv:setTrack', async (type: TrackType, id: number) => {
    try { return ok(await mpv.setTrack(type, Number(id))); }
    catch (e) { return fail(appError('ENGINE', `切换轨道失败：${e instanceof Error ? e.message : String(e)}`)); }
  });
  handle('mpv:addSubtitle', async (filePath: string) => {
    try { await mpv.addSubtitle(filePath); return ok(undefined); }
    catch (e) { return fail(appError('ENGINE', `加载字幕失败：${e instanceof Error ? e.message : String(e)}`)); }
  });

  /* ============================================================
     v4.2.0：字幕系统
     ------------------------------------------------------------
     · 在线：OpenSubtitles legacy REST（本机实测唯一"零死链全自动"源）
     · 本地：文件选择 / zip 解包 / GBK·UTF-16→UTF-8
     · 两条路都走同一个 `addSubtitleAndSelect` 热挂载出口 + 自动选中
     ============================================================ */

  /**
   * **挂载本地路径并自动选中**（内部统一出口）。
   *
   * `sub-add ... select` 已经让 mpv 选中新轨，这里再把 `sid` 显式写一遍 ——
   * 某些情况下 `select` 标志会被"用户此前关闭过字幕"的偏好覆盖，显式写更稳。
   *
   * `label` = 字幕菜单里显示的**可读轨名**（v4.2.2）。不传就会显示
   * 内容哈希文件名 `36e180706f3edc27.srt`，用户分不清语言。
   */
  const addSubtitleAndSelect = async (filePath: string, label = ''): Promise<number> => {
    await mpv.addSubtitle(filePath, label);
    const tracks = await mpv.getTracks();
    const added = [...tracks].reverse().find((t) => t.type === 'sub' && t.external);
    if (!added) return 0;
    try { await mpv.setTrack('sub', added.id); } catch { /* 已选中就算了 */ }
    return added.id;
  };

  /** 挂载 + 回读延迟（返回给界面的就是 mpv 里的真值） */
  const applySubtitleMount = async (r: SubtitleMountResult): Promise<SubtitleMountResult> => {
    /**
     * 轨名优先级：`r.label`（调用方给的语言/来源）> 原始文件名 > 空。
     * 落盘路径是哈希名，所以拿它当兜底没意义 —— 为空就让 mpv 自己命名。
     */
    const label = String(r.label || '').trim();
    const trackId = await addSubtitleAndSelect(r.path, label);
    const delaySec = await getSubtitleDelay(mpv);
    return { ...r, trackId, delaySec };
  };

  handle('subtitle:search', async (keyword: string) => {
    const kw = String(keyword || '').trim();
    /**
     * 中文片名 → 英文原名（复用已有的豆瓣搜索，不为字幕再开一条外网链路）。
     *
     * `DiscoverItem` 里有 `title`（中文）与 `year`；没有英文原名字段，
     * 所以这里只用它补年份 —— 「片名 + 年份」比裸词准得多（实测
     * Interstellar+2014 是 14/14 年份吻合）。拿不到就原样检索。
     */
    const lookup = discover
      ? async (q: string) => {
        const r = await discover.search(q);
        if (!r.ok || !r.data.length) return null;
        /**
         * **必须把 `originalTitle` 一起交出去**（v4.2.1）。
         *
         * `resolveEnglishName()` 拿到外文原名后才会用它去检索 OpenSubtitles。
         * 旧实现只给了中文 `title`，于是 `resolveEnglishName` 判定
         * "没有原名" → 退回中文词检索 → OpenSubtitles 走全文模糊匹配 →
         * 返回完全无关的片（实测「肖申克的救赎」→ `The.Odyssey.2026`）。
         *
         * 挑哪一条：优先**有 originalTitle 的第一条**（中文名搜索时
         * 豆瓣第一条不一定带原名，往后翻几条往往就有）。
         */
        const withOrig = r.data.find((x) => !!x.originalTitle) ?? r.data[0]!;
        return {
          title: withOrig.title,
          ...(withOrig.year ? { year: withOrig.year } : {}),
          ...(withOrig.originalTitle ? { originalTitle: withOrig.originalTitle } : {}),
        };      }
      : null;
    return searchOnline(kw, { lookup });
  });

  handle('subtitle:mountOnline', async (id: string) => {
    try {
      const r = await mountOnline(String(id || ''));
      if ('error' in r) return fail(appError('BAD_INPUT', r.error));
      return ok(await applySubtitleMount(r));
    } catch (e) {
      return fail(appError('ENGINE', `挂载在线字幕失败：${e instanceof Error ? e.message : String(e)}`));
    }
  });

  handle('subtitle:pickLocal', async (videoStem?: string) => {
    const r = await dialog.showOpenDialog(mainWindow, {
      title: '选择字幕文件',
      properties: ['openFile'],
      filters: [
        { name: '字幕', extensions: ['srt', 'ass', 'ssa', 'vtt', 'zip'] },
        { name: '全部文件', extensions: ['*'] },
      ],
    });
    if (r.canceled || !r.filePaths.length) return fail(appError('BAD_INPUT', '没有选择文件'));
    try {
      const m = prepareLocalFile(r.filePaths[0] as string, String(videoStem || ''));
      if ('error' in m) return fail(appError('BAD_INPUT', m.error));
      return ok(await applySubtitleMount(m));
    } catch (e) {
      return fail(appError('ENGINE', `加载字幕失败：${e instanceof Error ? e.message : String(e)}`));
    }
  });

  handle('subtitle:mountPath', async (filePath: string, label?: string) => {
    try {
      const m = prepareLocalFile(String(filePath || ''), String(label || ''));
      if ('error' in m) return fail(appError('BAD_INPUT', m.error));
      return ok(await applySubtitleMount(m));
    } catch (e) {
      return fail(appError('ENGINE', `挂载字幕失败：${e instanceof Error ? e.message : String(e)}`));
    }
  });

  handle('subtitle:setDelay', async (sec: number) => {
    try { return ok(await setSubtitleDelay(mpv, Number(sec))); }
    catch (e) { return fail(appError('ENGINE', `设置字幕延迟失败：${e instanceof Error ? e.message : String(e)}`)); }
  });

  handle('subtitle:getDelay', async () => getSubtitleDelay(mpv));

  handle('subtitle:state', async () => subtitleStateOf(await getSubtitleDelay(mpv)));

  handle('subtitle:reset', async () => { resetSubtitleLast(); });

  /**
   * **HUD 临时可聚焦**（v4.2.1）。
   *
   * 全屏态字幕菜单在 HUD 上（`focusable: false` 的透明覆盖窗），
   * 点搜索框时前端调 `true`：`setFocusable(true)` + `focus()`，
   * 键盘与中文输入法才真正进得去。
   *
   * ⚠ 必须**成对**：提交搜索 / 关闭菜单 / 输入框失焦都要调 `false` 恢复，
   * 否则 HUD 会一直抢焦点（用户点别的软件都点不动）——这是原设计
   * `focusable: false` 的原因，不能丢。
   */
  handle('subtitle:hudFocus', (on: boolean) => {
    try { return ctx.hud.setTypingFocusable(!!on); } catch { return false; }
  });

  /* ---------------- 真机验收诊断（只读 mpv 自身状态） ---------------- */
  handle('mpv:diagProps', async (names: string[]) => mpv.diagGetProps(Array.isArray(names) ? names : []));
  handle('mpv:diagScreenshot', async (filePath: string) => {
    const r = await mpv.diagScreenshotToFile(String(filePath || ''));
    return r.ok
      ? ok({ path: String(filePath) })
      : fail(appError('ENGINE', `mpv 截图失败：${r.reason ?? '未知'}`));
  });

  /* ---------------- stage：真实 Win32 几何（验收用） ---------------- */
  handle('stage:win32Snapshot', () => stage.win32Snapshot());

  /* ============================================================
     v3.3.0：画面增强 / 丝滑补帧
     ============================================================ */

  /**
   * **补帧极速逃生通道**（v3.5.1）。
   *
   * 用户点「关补帧」时，最坏情况是 `mpv` 正被 `display-resample` 压得
   * IPC 管道都堵着 —— 此时**绝不能**再去等 `applySmoothMotionTarget()`
   * 里那个 `10 × 400ms` 的 `container-fps` 轮询（那正是"卡到关不掉"的直接成因）。
   *
   * 只发三条让渲染链立刻回到最轻的直出：并行、每条 1 秒超时、失败无所谓。
   * 顺序无关（三条都是独立属性），所以可以并行。
   */
  const fastDisableSmooth = async (): Promise<{ applied: string[]; failed: { name: string; error: string }[] }> => {
    if (!mpv.isReady()) return { applied: [], failed: [] };
    const props: Record<string, unknown> = {
      /**
       * **先撤 `vf`（v3.8.0 关键）**：真补帧是 `vf=lavfi=[minterpolate...]`，
       * 不清它的话"关补帧"只是关掉了 `interpolation`，滤镜链还在每帧做
       * 双向光流 —— 用户看到的是"关了补帧还是卡"。
       * 放在最前面：它一落地 mpv 立刻销毁整条 lavfi 链。
       */
      vf: '',
      /** 再撤时域重采样：这一条一落地 GPU 不再每帧重采样 */
      interpolation: false,
      'video-sync': 'audio',
      'display-fps-override': 0,
    };
    const entries = Object.entries(props);
    const results = await Promise.all(entries.map(async ([name, value]) => {
      try {
        await Promise.race([
          mpv.applyProps({ [name]: value }),
          new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), 1000)),
        ]);
        return { name, ok: true as const };
      } catch (e) {
        return { name, ok: false as const, error: (e as Error).message };
      }
    }));
    const applied = results.filter((x) => x.ok).map((x) => x.name);
    const failed = results.filter((x) => !x.ok).map((x) => ({ name: x.name, error: (x as { error: string }).error }));
    rlog('fx', `关补帧极速通道：${applied.length}/${entries.length} 条已下发`
      + (failed.length ? `（失败 ${failed.map((f) => f.name).join('/')}）` : ''));
    return { applied, failed };
  };

  /**
   * **只下发真正变化的属性**（v3.5.1 Diff Apply）。
   *
   * 旧实现每次 `fx:set` 都把全部 12 个属性串行写进 mpv —— 改一个补帧开关
   * 也会重发 `scale / cscale / dscale / sharpen / tone-mapping`，
   * 而其中任何一条都会让 mpv **重建视频输出链**。4K 片上一次重建就是
   * 几百毫秒的掉帧，改两下配置就积成"卡死"。
   *
   * 现在先算出新旧配置的属性差异，只写变化项。
   * 拿不到 mpv 当前真实值时（刚起播 / 读失败）保守地全量下发 —— 宁慢不错。
   */
  const applyFxDiff = async (
    next: ReturnType<typeof normalizeFx>,
    prev: ReturnType<typeof normalizeFx> | null,
  ): Promise<{ applied: string[]; failed: { name: string; error: string }[] }> => {
    if (!mpv.isReady()) return { applied: [], failed: [] };
    /** 读真实片源帧率与尺寸：≥48fps 跳过补帧；尺寸决定是否允许 CPU 光流 */
    let srcFps = 0;
    let vw = 0;
    let vh = 0;
    let dropsTotal = 0;
    /**
     * **先等尺寸，等不到才兜底**（v3.8.1）。
     *
     * 换片瞬间 mpv 还没解出新首帧，`width/height` 是旧的（甚至 0）。
     * 这里最多等 1.6 秒重读 —— 正常 1080P 片源 200ms 内就能读到真尺寸，
     * 只有真的 4K 或读不到时才会一直等满。
     *
     * 为什么不直接"读不到就当 4K"：⑧b 那种「关补帧 → 立刻点 60 帧」的
     * 快速连点会把还没稳定的窗口撞上，1080P 也被误判成 4K 降级，
     * `engine=gpu-smooth` 让用户"点了 60 帧却是防抖"。先等一会儿再判更准。
     */
    const readSizeOnce = async (): Promise<void> => {
      try {
        const p = await mpv.readProps(['container-fps', 'width', 'height', 'frame-drop-count'], 2000);
        const f = p['container-fps'];
        srcFps = typeof f === 'number' ? f : Number(f);
        vw = Number(p['width']) || 0;
        vh = Number(p['height']) || 0;
        dropsTotal = Number(p['frame-drop-count']) || 0;
      } catch { /* 读不到按 0 */ }
    };
    await readSizeOnce();
    if (vw <= 0 || vh <= 0) {
      const t0 = Date.now();
      while (Date.now() - t0 < 1600 && (vw <= 0 || vh <= 0)) {
        await new Promise((r) => { const t = setTimeout(r, 250); (t as unknown as { unref?: () => void }).unref?.(); });
        await readSizeOnce();
      }
    }
    /**
     * **完全读不到尺寸时：先复用上次成功读到的尺寸，实在没有才按 4K 兜底**
     * （v3.8.1）。
     *
     * 用户 v3.8.0 的头号缺陷：切到 4K 片源后立刻点「60 帧」，mpv 还没解出
     * 新首帧，`width/height` 读回**上一部 1080P 的 1920×1080** ——
     * `decideEngine` 判 `cpuOk=true`，把 `lavfi=[minterpolate...]` 挂到 4K 上，
     * RTX 4060 一点没用、纯 CPU 软算、丢 64 帧、IPC 全堵。
     *
     * 但反过来也不能"读不到就当 4K"：`minterpolate` 正跑着时读 `width`
     * 很容易超时，1080P 也会被误判成 4K 降级（⑧b 快速连点就撞上了）。
     *
     * 所以优先级：**本次读到 → 上次读到 → 3840×2160**。
     * 上一次的尺寸在 `mpv:load` 等到真正首帧后就会更新成新片源的
     * （`readSize` 会等到 `w>0 && h>0`），所以这个缓存跟随换片。
     */
    if (vw > 0 && vh > 0) {
      lastKnownSize = { w: vw, h: vh };
    } else if (lastKnownSize) {
      vw = lastKnownSize.w; vh = lastKnownSize.h;
      rlog('fx', `片源尺寸读超时 → 复用上次尺寸 ${vw}x${vh}`);
    }
    const sizeKnown = vw > 0 && vh > 0;
    const effW = sizeKnown ? vw : 3840;
    const effH = sizeKnown ? vh : 2160;
    if (!sizeKnown) rlog('fx', '片源尺寸从未读到过 → 按 4K 安全档处理，不挂 CPU 软补帧');
    /**
     * ⚠ **绝对不能用历史累计丢帧做引擎决策**（v3.8.1 治本修）。
     *
     * `frame-drop-count` 是 mpv 进程生命周期内的**累计值**：一次 4K 补帧跑崩过，
     * 它就永久停在 64 以上。旧实现把它直接喂给 `decideEngine`，于是
     * **之后用户每次手动点任何档位都会被立刻改判成轻量防抖** ——
     * 真机上表现就是"按钮点了半天没反应，选中态还死亮着 60 帧"。
     *
     * 现在只用"本次开关后的**新增**丢帧"（`fxDropBase` 由 `armFxDropWatch`
     * 在每次开关补帧时重置为当时的累计值）。用户手动切换时基线也会被重置，
     * 所以手动选择永远即时生效。
     */
    const drops = fxDropBase === null ? 0 : Math.max(0, dropsTotal - fxDropBase);
    /** 硬件分级（缓存，首次会等 Chromium 枚举完适配器） */
    const hw = await detectGpu();
    const hasRife = rifeRuntimeAvailable();
    const engine = decideEngine({
      mode: next.smoothMotion,
      prefer: next.engine,
      tier: hw.tier,
      sourceFps: srcFps,
      width: effW,
      height: effH,
      drops,
      hasRife,
      hasVs: mvtoolsRuntimeAvailable(),
    });
    /** 引擎偏好被保护规则改写时如实记一行（用户能对上界面提示） */
    if (engine.downgraded) rlog('fx', `引擎保护降级：${engine.reason}`);
    /**
     * **rife 档要先把目标帧率写给 VS 脚本**（v4.0.1）。
     * mpv 的 `vapoursynth` 滤镜不接受自定义参数（会把命令行解析成 fatal），
     * 所以帧率走脚本旁边的 `rife-config.json` —— 必须在 `vf` 下发/加载之前写。
     */
    if (engine.engine === 'rife') {
      try { await ctx.setRifeTargetFps?.(engine.targetFps, srcFps); } catch { /* 没注入就跳过 */ }
    }
    /**
     * **4K 硬保护 → 回写持久化配置，保证界面与实际不分裂**（v3.8.1）。
     *
     * 旧实现只把引擎算成 `gpu-smooth`，`smoothMotion` 仍是 `fps60` ——
     * 界面上「60 帧」胶囊死亮着，实际跑的是防抖。用户投诉的
     * "实际是轻量防抖，按钮却还死亮着 60 帧"就是这个。
     *
     * 现在把用户偏好一起改写成能真实跑的那套（`adaptive` + `gpu-smooth`），
     * 并推 `evt:fx` 让界面立刻跟上。锐化/色彩/超分等设置原样保留。
     */
    const wantReal = next.engine === 'auto' || isRealInterpolation(next.engine as Exclude<typeof next.engine, 'auto'>);
    if (wantReal && next.smoothMotion !== 'off' && engine.engine === 'gpu-smooth' && next.smoothMotion !== 'adaptive') {
      try {
        fx?.set({ smoothMotion: 'adaptive', engine: 'gpu-smooth' });
        pushFxToUi();
        rlog('fx', '4K 硬保护：已把配置落成 adaptive + gpu-smooth（界面与实际一致）');
      } catch { /* */ }
    } else if (next.engine === 'cpu-mci' && engine.engine === 'gpu-smooth') {
      /** 只改了引擎偏好（档位本来就是 adaptive）→ 只回写 engine */
      try {
        fx?.set({ engine: 'gpu-smooth' });
        pushFxToUi();
      } catch { /* */ }
    }
    lastEngine = engine;
    /** v4.0.3：CPU 档换帧率时也补一份 `starbase_mvtools_<fps>.vpy` */
    if (engine.engine === 'cpu-mci' && engine.targetFps > 0) {
      try { await ctx.setRifeTargetFps?.(engine.targetFps, srcFps); } catch { /* */ }
    }

    const shaderDir = resolveShaderDir();
    const nextProps = fxToProps(next, srcFps, engine.engine, engine.targetFps, { width: effW, height: effH }, shaderDir, { hasVs: mvtoolsRuntimeAvailable() });
    const prevProps = prev
      ? (() => {
        /** 上一轮用的也是同一套硬件/片源条件，diff 才有意义 */
        const pe = decideEngine({
          mode: prev.smoothMotion,
          prefer: prev.engine,
          tier: hw.tier,
          sourceFps: srcFps,
          width: effW,
          height: effH,
          drops,
          hasRife,
          hasVs: mvtoolsRuntimeAvailable(),
        });
        /** ⚠ 必须与 `nextProps` 用**同一套尺寸**，否则 diff 会算出假差异 */
        return fxToProps(prev, srcFps, pe.engine, pe.targetFps, { width: effW, height: effH }, shaderDir, { hasVs: mvtoolsRuntimeAvailable() });
      })()
      : null;
    /**
     * **diff 基线 = 真实写进 mpv 的属性**（v4.2.5）。
     * `prevProps` 只是按 `prev` 配置算出来的推测值，连点时它可能与
     * mpv 里的实际滤镜链不一致（中间那次被 fxWorker 合并丢弃）；
     * 用 `lastAppliedProps` 才不会漏写 `vf`。
     * 首次下发 / 换片后没有基线时才退回 `prevProps`。
     */
    const baseline = lastAppliedProps ?? prevProps;
    const diff: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(nextProps)) {
      if (!baseline || baseline[k] !== v) diff[k] = v;
    }
    /**
     * **降级到 `gpu-smooth` 时必须显式撤 `vf`**（v3.8.1 治本）。
     *
     * 真机复现的漏洞：`prev` 与 `next` 的 `smoothMotion/engine` 虽然不同，
     * 但两边都按 `effW=3840` 被 `decideEngine` 判成 `gpu-smooth`，
     * 于是 `prevProps.vf === nextProps.vf === ''` —— **diff 里没有 `vf`**。
     * 而 mpv 上那条 `lavfi=[minterpolate...]` 是上一轮真挂上的，
     * 它会一直留着重算光流：用户看到"4K 还在跑 CPU 软补帧、丢帧雪崩"。
     *
     * 只在**引擎真的降级了**（用户想要真补帧、结果落到防抖）时才强制，
     * 普通 `gpu-smooth` 选择不会每次点击都重建链。
     */
    const downgradedToSmooth = engine.downgraded
      || (engine.engine === 'gpu-smooth' && (next.smoothMotion === 'fps60' || next.smoothMotion === 'cinema2x'));
    if (downgradedToSmooth && 'vf' in nextProps) diff['vf'] = nextProps['vf'];
    const keys = Object.keys(diff);
    if (!keys.length) {
      rlog('fx', '配置无实际变化，不下发任何 mpv 属性');
      return { applied: [], failed: [] };
    }
    /**
     * **关补帧走极速通道**：这是"卡到关不掉"的逃生口，
     * 绝不能被 scaler 之类的大重建拖住。
     */
    if (prev && prev.smoothMotion !== 'off' && next.smoothMotion === 'off') {
      const r = await fastDisableSmooth();
      const rest: Record<string, unknown> = { ...diff };
      delete rest['interpolation'];
      delete rest['video-sync'];
      delete rest['display-fps-override'];
      delete rest['vf'];
      if (Object.keys(rest).length) {
        try { await mpv.applyProps(rest); } catch { /* 极速通道优先 */ }
      }
      /** 极速通道的 vf='' 是必写项；其余按实际成功项更新基线 */
      const nextBaseline: Record<string, unknown> = { ...(lastAppliedProps ?? {}) };
      nextBaseline['vf'] = '';
      for (const k of r.applied) nextBaseline[k] = nextProps[k];
      for (const k of Object.keys(rest)) nextBaseline[k] = rest[k];
      lastAppliedProps = nextBaseline;
      rlog('fx', `热应用（仅变更 ${keys.length} 项 · 关补帧极速通道）：${keys.join(', ')}`
        + ` · 片源 ${Number.isFinite(srcFps) ? srcFps.toFixed(1) : '?'}fps`);
      return r;
    }
    /**
     * ⚠ **`vf` 必须最先写**：`minterpolate` 一挂上，mpv 会重建整条滤镜链。
     * 若先写 `scale/cscale` 再写 `vf`，等于重建两次（4K 上一次几百毫秒）。
     * 顺序：vf → 其余标量属性。
     */
    const ordered: Record<string, unknown> = {};
    if ('vf' in diff) ordered['vf'] = diff['vf'];
    for (const [k, v] of Object.entries(diff)) {
      if (k !== 'vf') ordered[k] = v;
    }
    const r = await mpv.applyProps(ordered);
    /** 只把**真实成功**的项写进基线；失败的留给下次 diff 再试 */
    const nextBaseline: Record<string, unknown> = { ...(lastAppliedProps ?? {}) };
    const failedNames = new Set(r.failed.map((f) => f.name));
    for (const [k, v] of Object.entries(ordered)) {
      if (!failedNames.has(k)) nextBaseline[k] = v;
    }
    lastAppliedProps = nextBaseline;
    rlog('fx', `热应用（仅变更 ${keys.length}/${Object.keys(nextProps).length} 项 · 引擎=${engine.engine}`
      + ` 目标=${engine.targetFps}fps）：${keys.join(', ')}`
      + ` · 片源 ${Number.isFinite(srcFps) ? srcFps.toFixed(1) : '?'}fps`);
    if (r.failed.length) {
      rlog('fx', `部分属性写入失败：${r.failed.map((f) => `${f.name}=${f.error}`).join(' / ')}`);
    }
    return r;
  };

  /**
   * **按"新配置"整条链路重算并下发**（v3.8.0，熔断降档用）。
   *
   * 与 `applyFxDiff(settings, prev)` 的区别：这里 `prev` 传 `null`，
   * 等于**全量下发**。降档改变的是目标帧率（vf 串整个变了），
   * 用 diff 只会漏掉"看起来没变"的属性。
   */
  const applyFxProps = async (patch: Partial<ReturnType<typeof normalizeFx>>): Promise<void> => {
    const cur = fx ? fx.get() : DEFAULT_FX_SETTINGS;
    const next = normalizeFx({ ...cur, ...patch });
    const r = await applyFxDiff(next, null);
    if (r.failed.length) rlog('fx', `降档下发失败：${r.failed.map((f) => `${f.name}=${f.error}`).join(' / ')}`);
    await applySmoothMotionTarget();
  };

  /**
   * **VapourSynth + RIFE 运行时是否真的可用**（v3.8.1 起，v4.0.0 修正判据）。
   *
   * 判据是**三件套都齐**，不是"目录存在"也不是"某个 exe 存在"：
   *   ① `VSScript.dll` —— VapourSynth 的 C API（mpv 通过它加载滤镜）；
   *   ② `RIFE.dll` —— vs-rife 滤镜插件；
   *   ③ 模型目录 —— `models/` 或 `rife-v4.*`。
   * ⚠ 旧判据认的是 `rife-ncnn-vulkan.exe`（独立命令行工具），
   * 那玩意儿跟 mpv 的 VS 滤镜链毫无关系 —— 放了也会在起播时报错并静默不插帧。
   *
   * 当前发行包**不内置**这套运行时，所以本函数恒为 `false`，
   * `rife` 不会出现在引擎列表里（诚实：绝不发"有 RIFE"的假包）。
   * 用户自己把三件套放进 `assets/vs/` 后立刻可用（可插拔）。
   */
  let rifeCache: boolean | undefined;
  /**
   * **MVTools 运行时是否可用**（v4.0.3）：VS 核心 + `plugins/libmvtools.dll`。
   * 有它 CPU 档才走多线程 VapourSynth；没有就老实回退单线程 lavfi。
   */
  let mvtCache: boolean | undefined;
  const mvtoolsRuntimeAvailable = (): boolean => {
    if (mvtCache !== undefined) return mvtCache;
    /** 诊断/回退开关：`STARBASE_NO_MVTOOLS=1` 时走回单线程 lavfi */
    if (process.env['STARBASE_NO_MVTOOLS'] === '1') { mvtCache = false; return false; }
    const root = app.getAppPath();
    const dirs = [
      join(process.resourcesPath ?? '', 'vs'),
      join(root, 'assets', 'vs'),
      join(root, '..', 'assets', 'vs'),
    ];
    mvtCache = dirs.some((d) => {
      try {
        const hasVs = existsSync(join(d, 'VSScript.dll'))
          || existsSync(join(d, 'python', 'VSScript.dll'))
          || existsSync(join(d, 'python', 'Lib', 'site-packages', 'vapoursynth', 'VSScript.dll'));
        const hasMv = existsSync(join(d, 'plugins', 'libmvtools.dll'))
          || existsSync(join(d, 'libmvtools.dll'));
        return hasVs && hasMv;
      } catch { return false; }
    });
    return mvtCache;
  };
  /**
   * **模型目录真在**（v4.2.6）：不是"有个 models 文件夹"就算 —— 至少要有
   * 一个子目录同时含 `flownet.bin` + `flownet.param`。换模型只改目录名，
   * 本判据自动认（兼容模型放根目录的旧放法）。
   */
  const hasRifeModelIn = (d: string): boolean => {
    const md = join(d, 'models');
    if (existsSync(md)) {
      for (const name of readdirSync(md)) {
        if (existsSync(join(md, name, 'flownet.bin')) && existsSync(join(md, name, 'flownet.param'))) return true;
      }
    }
    return existsSync(join(d, 'rife-v4.6'))
      || existsSync(join(d, 'rife-v4.25'))
      || existsSync(join(d, 'rife-v4'));
  };
  const rifeRuntimeAvailable = (): boolean => {
    if (rifeCache !== undefined) return rifeCache;
    const root = app.getAppPath();
    const dirs = [
      join(process.resourcesPath ?? '', 'vs'),
      join(root, 'assets', 'vs'),
      join(root, '..', 'assets', 'vs'),
    ];
    rifeCache = dirs.some((d) => {
      try {
        /** VS 核心可能在根目录 / python / vapoursynth 包目录（见 main.ts `resolveVsDir`） */
        const hasVs = existsSync(join(d, 'VSScript.dll'))
          || existsSync(join(d, 'python', 'VSScript.dll'))
          || existsSync(join(d, 'python', 'Lib', 'site-packages', 'vapoursynth', 'VSScript.dll'));
        const hasPlugin = existsSync(join(d, 'RIFE.dll'))
          || existsSync(join(d, 'rife.dll'))
          || existsSync(join(d, 'librife.dll'));
        return hasVs && hasPlugin && hasRifeModelIn(d);
      } catch { return false; }
    });
    return rifeCache;
  };

  /**
   * **着色器目录**（v3.8.0）：开发期 `assets/shaders`，打包后 `resources/shaders`。
   * 目录不存在时返回 `null` —— 宁可不挂 shader，也不让 mpv 收到一个
   * 指向空路径的 `glsl-shaders`（那会报错并让整条链挂掉）。
   */
  let shaderDirCache: string | null | undefined;
  const resolveShaderDir = (): string | null => {
    if (shaderDirCache) return shaderDirCache;
    const root = app.getAppPath();
    const cands = [
      join(process.resourcesPath ?? '', 'shaders'),
      join(root, 'assets', 'shaders'),
      join(root, '..', 'assets', 'shaders'),
    ];
    const hit = cands.find((c) => c && existsSync(c)) ?? null;
    shaderDirCache = hit;
    return hit;
  };

  handle('fx:get', () => (fx ? fx.get() : DEFAULT_FX_SETTINGS));

  /**
   * **`fx:set` 的"合并最新请求"队列**（v3.8.1 治本修）。
   *
   * 旧实现每个 `fx:set` 都 `await applyFxDiff(...)` 才返回 —— 用户快速连点
   * 「锐化·强烈 → 暖色 → 60 帧」时，三次下发在 mpv IPC 上排成一条队，
   * 每一项 `set_property` 又要重建视频输出链，真机上界面会"点半天没反应"。
   *
   * 新语义：
   *  · 配置**立刻落盘**并**立刻返回**（界面 0ms 就能拿到新 settings 做乐观更新）；
   *  · 下发由一条**串行 worker** 负责，队列里**只保留最新一份**（中间态直接丢弃
   *    —— 用户连点 3 次只下发最后那次的结果，这正是他想要的）；
   *  · worker 里每次下发都有**单项超时**（见 `applyPropsWithTimeout`），
   *    某一项卡住不会拖死后面的按钮。
   */
  let fxWorkerRunning = false;
  let fxPending: { settings: FxSettings; prev: FxSettings | null } | null = null;
  let fxLastApplied: { applied: string[]; failed: { name: string; error: string }[] } = { applied: [], failed: [] };

  const fxWorker = async (): Promise<void> => {
    if (fxWorkerRunning) return;
    fxWorkerRunning = true;
    try {
      while (fxPending) {
        const job = fxPending;
        fxPending = null;
        try {
          fxLastApplied = await applyFxDiff(job.settings, job.prev);
        } catch (e) {
          rlog('fx', `下发异常：${(e as Error).message}`);
          fxLastApplied = { applied: [], failed: [{ name: '*', error: (e as Error).message }] };
        }
        /** 补帧开关变了 → 重挂丢帧监视（每次都重置基线，手动切换永不被旧丢帧拦住） */
        try {
          let srcFps = 0;
          try {
            const p = await mpv.readProps(['container-fps']);
            const v = p['container-fps'];
            srcFps = typeof v === 'number' ? v : Number(v);
          } catch { srcFps = 0; }
          armFxDropWatch(job.settings.smoothMotion !== 'off' && !isHighFrameSource(srcFps));
        } catch { /* 停播时忽略 */ }
        if (job.settings.smoothMotion !== 'off') {
          try { await applySmoothMotionTarget(); } catch { /* */ }
        }
      }
    } finally {
      fxWorkerRunning = false;
    }
  };

  handle('fx:set', async (patch) => {
    const prev = fx ? fx.get() : null;
    const settings = fx ? fx.set(patch ?? {}) : normalizeFx({ ...DEFAULT_FX_SETTINGS, ...patch });
    /**
     * **手动切换补帧 → 立刻重置丢帧基线**（v3.8.1 解除按钮死锁）。
     *
     * 用户点了按钮就是"我现在要看这个档"——历史累计丢帧一律不参与决策。
     * 基线清空后 `applyFxDiff` 里的 `drops` 就是 0，`decideEngine` 不会降级。
     */
    if (!prev || prev.smoothMotion !== settings.smoothMotion || prev.engine !== settings.engine) {
      fxDropBase = null;
      fxDropBaseAt = 0;
      /** 换档 = 重建滤镜链：重开 8s 预热窗口，别把用户刚点的档位立刻熔断 */
      fxDropArmAt = Date.now();
    }
    /** 合并最新：覆盖待处理任务（中间态丢弃），然后叫醒 worker */
    fxPending = { settings, prev };
    void fxWorker();
    /** 帧率浮标开关：立即响应（OBD 只是本地定时器，无需等 mpv） */
    if (settings.fpsOsd) startFpsOsd();
    else stopFpsOsd();
    /**
     * **立刻返回**：界面拿到 `settings` 就能 0ms 切高亮。
     * `applied`/`failed` 是上一次 worker 的结果（尽力而为），
     * 用于日志与验收断言；真实生效状态由 `fx:fps` / `mpv:diagProps` 回读。
     */
    return { settings, applied: fxLastApplied.applied, failed: fxLastApplied.failed };
  });

  handle('fx:reset', async () => {
    const prev = fx ? fx.get() : null;
    const settings = fx ? fx.reset() : DEFAULT_FX_SETTINGS;
    const r = await applyFxDiff(settings, prev);
    stopFpsOsd();
    return { settings, applied: r.applied };
  });

  /**
   * 实时帧率：`片源 24.0 fps → 显示 60.0 fps（补帧已开）· 丢帧 0`
   *
   * 读的是 mpv 自己的 `container-fps` / `estimated-vf-fps` / `display-fps` /
   * `frame-drop-count` —— 不是估算值，所以用户能看到开关的真实效果。
   */

  /**
   * **真实帧率 + 补帧增量**（v3.8.0 重写）。
   *
   * 旧版把 `display-fps`（显示器 165Hz）当成"显示 165 fps"——那是刷新率不是
   * 输出帧率，用户一眼看出是假的。现在报的每一项都有出处：
   *  · `sourceFps`   ← `container-fps`（片源声明帧率）
   *  · `outputFps`   ← `estimated-vf-fps`（mpv **实际**输出帧率，真补帧后才上升）
   *  · `deltaFrames` ← `outputFps - sourceFps`（补帧增量，界面 `+X 帧`）
   *  · `droppedFrames` ← `frame-drop-count`
   *  · `engine` / `engineLabel` ← 最近一次真实下发的决策
   */
  /**
   * **算一次真实帧率信息**（v3.8.0，`fx:fps` 与左上角 OSD 共用）。
   *
   * v4.0.2：`estimated-vf-fps` 只是**标称**输出帧率（卡顿时照样写 60.0）。
   * 这里按 500ms 采样 `frame-drop-count` 的增量算出**丢帧速率**，
   * `realFps = max(0, 标称 - 每秒丢帧)` —— 真卡了读数就掉，不再假死 60.0。
   */
  let fpsDropSample: { at: number; drops: number } | null = null;
  const readFpsInfo = async (): Promise<FxFpsInfo> => {
    const cur = fx ? fx.get() : DEFAULT_FX_SETTINGS;
    const p = mpv.isReady()
      ? await mpv.readProps(['container-fps', 'estimated-vf-fps', 'frame-drop-count', 'decoder-frame-drop-count', 'pause'])
      : {};
    const num = (v: unknown): number => {
      const n = typeof v === 'number' ? v : Number(v);
      return Number.isFinite(n) ? n : 0;
    };
    const sourceFps = num(p['container-fps']);
    /**
     * ⚠ `estimated-vf-fps` 在**片尾/停帧**时是 `unavailable`，`diagGetProps`
     * 会把它变成 `{ error }`，旧实现 `Number({})` = NaN，界面就显示 "NaN fps"。
     * 这里如实当成"当前无输出帧率"，并让 `describeFps` 走"片尾/暂停"分支。
     */
    const rawOut = p['estimated-vf-fps'];
    const outputFps = typeof rawOut === 'object' && rawOut !== null ? 0 : num(rawOut);
    const highFps = isHighFrameSource(sourceFps);
    /** 真实引擎：优先用最近一次下发结果，没有就按硬件/档位现算一次 */
    let engine: FxEngineId = 'off';
    if (lastEngine && cur.smoothMotion !== 'off') engine = lastEngine.engine;
    else if (cur.smoothMotion !== 'off') {
      const hw = await detectGpu();
      engine = decideEngine({
        mode: cur.smoothMotion, prefer: cur.engine, tier: hw.tier,
        sourceFps, width: 0, height: 0, drops: fxDropBase === null ? 0 : Math.max(0, num(p['frame-drop-count']) - fxDropBase),
        hasRife: rifeRuntimeAvailable(), hasVs: mvtoolsRuntimeAvailable(),
      }).engine;
    }
    const engineLabel = engine === 'off' ? null : ENGINE_LABELS[engine];
    /**
     * `deltaFrames` 只在**真补帧**时才算：`estimated-vf-fps` 与 `container-fps`
     * 相差 < 2 说明没插帧（`interpolation` 重采样不会改这个值）。
     */
    const delta = sourceFps > 0 && outputFps > 0 ? outputFps - sourceFps : 0;
    const realDelta = Math.abs(delta) >= 2 ? delta : 0;

    /* ---- 实时有效帧率（v4.0.2）：500ms 窗口的丢帧速率 ---- */
    const nowMs = Date.now();
    const droppedTotal = num(p['frame-drop-count']);
    const paused = p['pause'] === true || String(p['pause']) === 'true';
    let dropsPerSec = 0;
    if (fpsDropSample && nowMs - fpsDropSample.at >= 400) {
      const dtSec = (nowMs - fpsDropSample.at) / 1000;
      dropsPerSec = Math.max(0, (droppedTotal - fpsDropSample.drops) / dtSec);
      fpsDropSample = { at: nowMs, drops: droppedTotal };
    } else if (!fpsDropSample) {
      fpsDropSample = { at: nowMs, drops: droppedTotal };
    }
    /**
     * **窗口不可见时不扣呈现层丢帧**（v4.2.5）。
     *
     * gpu-next 对 `SW_HIDE`/屏幕外窗口不呈现，会把每帧都记进 `frame-drop-count`
     * （实测 48fps 输出却记 20/s）。这种情况下 `estimated-vf-fps` 才是管线真吞吐。
     * 判据用引擎侧 Win32 可见性（静默验收/最小化都命中），不靠环境变量猜。
     */
    let presenting = true;
    try { presenting = stage.isMpvPresenting(); } catch { presenting = true; }
    const effectiveDropsPerSec = presenting ? dropsPerSec : 0;
    /** 暂停时"实时帧率"无意义，如实给 0（界面显示「暂停」） */
    const realFps = !paused && outputFps > 0 ? Math.max(0, outputFps - effectiveDropsPerSec) : 0;
    /**
     * **把增量丢帧以 `droppedFrames` 的名字一起交给 `describeFps`**（v4.1.0）。
     *
     * `describeFps` 优先读 `droppedFrames`，回落 `frame-drop-count`。
     * 不塞这个字段的话，OSD 会一直显示进程累计的丢帧（历史遗留数字），
     * 与右侧面板的增量值对不上 —— 用户实测反馈的正是「两处数字不一致」。
     */
    const fxDropped = fxDropBase === null ? droppedTotal : Math.max(0, droppedTotal - fxDropBase);
    /**
     * **不呈现时呈现层丢帧一律归零**（v4.2.5）：`frame-drop-count` 此时不是负载证据，
     * 面板/OSD/验收读的都是这个数。不归零就会出现「realFps=48 满帧」却
     * 「丢帧 +37」的自相矛盾读数（安装版静默验收实测正是如此）。
     * 真过载另有硬证据：`playback-time` 推进变慢。
     */
    const effectiveDropped = presenting ? fxDropped : 0;
    const props = { ...p, 'real-fps': realFps, 'drops-per-sec': effectiveDropsPerSec, pause: paused, droppedFrames: effectiveDropped };

    return {
      sourceFps,
      outputFps,
      /** 实时有效帧率（v4.0.2；暂停为 0） */
      realFps,
      dropsPerSec,
      paused,
      /** 补帧增量（≥2 才算，否则 0）—— 界面 `+X 帧` 直接用它 */
      deltaFrames: realDelta,
      /** 补帧后的真实增量：以 realFps 为准，卡顿时随之变小 */
      realDeltaFrames: realFps > 0 && sourceFps > 0 ? Math.max(0, realFps - sourceFps) : 0,
      /**
       * **本次起播/本次切档后的新增丢帧**（v4.0.4）。
       *
       * 旧实现直接给进程累计值 `frame-drop-count`，面板上一直挂着历史
       * 149 帧吓人。这里优先用 `fxDropBase` 增量基线（切片/切档时清零），
       * 基线未建立（刚起播 8 秒预热期内）才回落到累计值。
       */
      droppedFrames: effectiveDropped,
      decoderDropped: num(p['decoder-frame-drop-count']),
      engine,
      engineLabel,
      /** 是否真的在补帧（真插帧引擎 + 未因高帧率跳过 + 帧率确实涨了） */
      smoothMotion: isRealInterpolation(engine) && !highFps && realDelta > 0,
      /** 是否处于防抖平滑模式（有引擎但 +0 帧） */
      lightMode: engine === 'gpu-smooth',
      smoothSkippedByHighFps: cur.smoothMotion !== 'off' && highFps,
      /** 保护降级原因（非空时界面顶部显示白话提示） */
      downgradeReason: lastEngine?.downgraded ? lastEngine.reason : '',
      text: describeFps(props, engineLabel, highFps, 'full', engine),
      /** 左上角 OSD 用的紧凑文案 */
      compact: describeFps(props, engineLabel, highFps, 'compact', engine),
    };
  };

  /**
   * **左上角帧率浮标刷新**（v3.8.0）。
   *
   * mpv 的 `osd-msg1` 不是"常驻文本"，`show-text` 写的消息会按
   * `osd-duration` 消失。所以这里每 2 秒重新 `show-text` 一次，
   * 内容用 `describeFps(compact)`（`24 → 60 fps (+36 · CPU 光流)`）。
   *
   * 只在 `fx.fpsOsd === true` 且 mpv 就绪时跑；`osd-duration=0` 让消息不淡出。
   */
  let osdTimer: NodeJS.Timeout | null = null;
  const stopFpsOsd = (): void => {
    if (osdTimer) { clearInterval(osdTimer); osdTimer = null; }
    /**
     * **关掉必须清空 msg1 与 osd-level**（v3.8.0 真机）。
     * 只停定时器的话，最后一条 `osd-msg1` 会一直挂在属性上
     * （关闭后读回来还有值，界面上残留一行灰字）。
     *
     * ⚠ **还要补一条空 `show-text`**（v3.8.1 真机复现）：
     * `osd-msg1` 只是"下一条消息的模板"。`show-text` 已经把内容画到屏幕上，
     * 光把模板属性清空**不会擦掉已经画出来的那一行** ——
     * 实测 `osd-level` 已是 0、`msg1` 属性也清了，但屏幕上仍留着
     * `24 → 48 fps (+24)`，验收读属性也能读到它（mpv 把它缓存在消息层）。
     * 发一条空串 `show-text` 才会真正把那一行刷掉。
     */
    if (mpv.isReady()) {
      void (async () => {
        try {
          await mpv.diagShowText('');
          await mpv.applyProps({ 'osd-msg1': '', 'osd-level': 0 });
        } catch { /* 已停播 */ }
      })();
    }
  };
  const startFpsOsd = (): void => {
    if (osdTimer) return;
    osdTimer = setInterval(() => {
      void (async () => {
        try {
          const cur = fx ? fx.get() : DEFAULT_FX_SETTINGS;
          if (!cur.fpsOsd || !mpv.isReady()) return;
          const info = await readFpsInfoCached();
          const text = info.compact || (info.sourceFps > 0 ? `${info.sourceFps.toFixed(0)} fps` : '');
          if (!text) return;
          await mpv.applyProps({ 'osd-msg1': text });
          /**
           * ⚠ **`osd-msg1` 只是"下一条消息的模板"，单独写它 mpv 什么都不会画**。
           * 必须再发一次 `show-text`（带 `osd-duration=0` = 不淡出）才真正上屏。
           * 这是 v3.8.0 真机实测出来的：属性读回来是对的，画面上却是空的。
           */
          await mpv.diagShowText(text);
        } catch { /* 播放停止时 mpv 不在，忽略 */ }
      })();
    }, 500);
    osdTimer.unref?.();
  };
  /** 启动时就按当前配置决定要不要跑（用户上次可能已打开） */
  if ((fx ? fx.get() : DEFAULT_FX_SETTINGS).fpsOsd) startFpsOsd();

  handle('fx:fps', async () => readFpsInfoCached());

  /**
   * **`fx:fps` 单飞 + 复用**（v3.8.1 防堆叠）。
   *
   * 面板 1.5 秒轮询一次、OSD 每 2 秒读一次、每次点按钮还会额外读一次 ——
   * mpv 挂着 `minterpolate` 时读一次要几百毫秒到几秒，这些调用会**在管道上叠加**，
   * 越跑越慢，最终拖到"点了没反应"。
   *
   * 策略：同一时刻只有一个在途；600ms 内的结果直接复用。
   * 帧率是给人看的趋势量，600ms 的新鲜度完全够，换来的是绝不堆叠。
   */
  let fpsInflight: Promise<FxFpsInfo> | null = null;
  let fpsCachedAt = 0;
  let fpsCached: FxFpsInfo | null = null;
  async function readFpsInfoCached(): Promise<FxFpsInfo> {
    const now = Date.now();
    /** v4.0.2：400ms 缓存 —— OSD 每 500ms 刷一次，必须每次都拿到新鲜采样 */
    if (fpsCached && now - fpsCachedAt < 400) return fpsCached;
    if (fpsInflight) return fpsInflight;
    fpsInflight = (async () => {
      try {
        const r = await readFpsInfo();
        fpsCached = r; fpsCachedAt = Date.now();
        return r;
      } finally { fpsInflight = null; }
    })();
    return fpsInflight;
  }

  /**
   * **硬件信息 + 引擎能力**（v3.8.0）。
   *
   * 增强面板顶部用它渲染两句话：
   *  · 独显：`检测到独显（NVIDIA ...）· 显卡光流补帧就绪`
   *  · 核显：`检测到核显模式 · 已自动启用 CPU 光流补帧（无需独显）`
   *
   * `availableEngines` 里 `rife` 只在 `assets/vs` 运行时真的存在时才出现 ——
   * 不存在的引擎不列出来，避免"选了没反应"。
   */
  handle('fx:hardware', async () => {
    const hw = await detectGpu();
    const hasRife = rifeRuntimeAvailable();
    /**
     * **只列真实可用的引擎**（v3.8.1 诚实版）。
     *
     * 旧实现：有独显就塞一个 `gpu-mci`（"显卡光流"）—— 它其实是同一份
     * CPU `minterpolate`，用户 RTX 4060 上 4K 丢 64 帧就是它干的。
     * 现在 `gpu-mci` 彻底不存在了：真显卡补帧只有 `rife`（要运行时），
     * 没有运行时就只有 `cpu-mci`（≤1080p 真插帧）+ `gpu-smooth`（防抖，+0 帧）。
     */
    const engines: FxEngineId[] = ['off', 'cpu-mci', 'gpu-smooth'];
    if (hasRife) engines.splice(1, 0, 'rife');
    const activeEngine = lastEngine?.engine ?? (hasRife ? 'rife' : 'cpu-mci');
    /**
     * **4K 也能 CPU 补帧了**（v4.0.4）：MVTools 运行时在位时流场降到 1280 宽
     * 算、直出 1280 让 GPU 放大上屏，无独显机器看 4K 也能稳 48fps。
     * 运行时缺失才回落到「4K 走 GPU 防抖」的老说法。
     */
    const hasVs = mvtoolsRuntimeAvailable();
    const cpuScope = hasVs ? '4K/1080P 都可跑 CPU 真补帧' : '1080P 可跑 CPU 真补帧，4K 走 GPU 防抖';
    const summary = hw.tier === 'discrete'
      ? (hasRife
        ? `检测到独显（${hw.gpuName}）· 显卡 AI 补帧就绪`
        : `检测到独显（${hw.gpuName}）· ${cpuScope}`)
      : `检测到核显（${hw.gpuName}）· ${cpuScope}`;
    return {
      tier: hw.tier,
      gpuName: hw.gpuName,
      cpuCores: hw.cpuCores,
      adapters: hw.adapters,
      /** 当前生效引擎（决策结果） */
      activeEngine,
      activeLabel: ENGINE_LABELS[activeEngine],
      availableEngines: engines,
      availableLabels: engines.map((e) => ENGINE_LABELS[e]),
      hasRife,
      /** 白话总结（面板第 2 行直接用，渲染层不再拼） */
      summary,
    };
  });

  /* ---------------- 主界面控制 ---------------- */
  handle('ui:pickLocalVideo', async () => {
    const r = await dialog.showOpenDialog(mainWindow, {
      title: '选择本地视频',
      properties: ['openFile'],
      filters: [
        { name: '视频', extensions: ['mp4', 'mkv', 'avi', 'mov', 'webm', 'ts', 'm2ts', 'flv', 'wmv', 'm4v'] },
        { name: '全部文件', extensions: ['*'] },
      ],
    });
    if (r.canceled || !r.filePaths.length) return { canceled: true };
    const p = r.filePaths[0] as string;
    return { canceled: false, path: p, name: basename(p) };
  });

  /**
   * 当前打开着的菜单类型（v3.6.0）。
   *
   * 主窗口与 HUD 双向同步都用它：
   *  · 主窗口点按钮 → 传 `kind`；与这里相同且 `toggleOff` → 关掉；
   *  · HUD 里自己切菜单 → `hud:menuChanged` 只报开/关，不再报类型，
   *    所以这里记的是"主窗口最后要求的那一个"。
   *
   * 为什么需要它：`HudMenuRequest` 里带上 `toggleOff` 只能解决"主窗口
   * 再点一次同一个按钮"，但**主窗口并不知道 HUD 里是不是已经关了**
   * （用户可能在 HUD 里点了别处）。所以主进程持一份，作为唯一真源。
   */
  let openMenuKind: HudMenuKind | null = null;

  handle('ui:openHudMenu', async (req) => {
    /** v4.0.3：菜单画在 HUD 上，先确保 HUD 存在（懒建后首次点菜单也能出） */
    await ctx.ensureHud?.().catch(() => false);
    /**
     * **同键 Toggle**（v3.6.0）：再点同一个按钮 = 立刻关闭。
     * 判定用两种来源，任一成立即可：
     *  ① 渲染层明确标了 `toggleOff`（它维护着自己的 activeMenu）；
     *  ② 主进程记录的 `openMenuKind` 与本次相同 —— 覆盖渲染层状态漂移。
     */
    const same = openMenuKind === req.kind;
    if (req.toggleOff || same) {
      openMenuKind = null;
      stage.setMenuOpen(false);
      ctx.hud.send(evtName('closeMenu'), null);
      return;
    }
    /**
     * 菜单**永远画在 HUD 上**，不能画在主窗口里：
     * mpv 是原生窗口，按 Airspace 规则永远盖在 HTML 之上，
     * 主窗口里弹的 HTML 菜单会被视频画面整块盖住、点都点不到。
     * 所以这里先把 HUD 浮出来（窗口态贴合视频区 / 全屏态整块屏），再把菜单请求转给它。
     */
    openMenuKind = req.kind;
    stage.setMenuOpen(true);
    /**
     * **坐标系换算**（v3.6.0 真机抓到的缺陷）。
     *
     * 主窗口传上来的 `anchorDip` 用的是**主窗内容区**坐标（按钮 `getBoundingClientRect()`
     * 的原点 = 内容区左上角）。但 HUD 是一个**只覆盖视频区**的小窗口 ——
     * 它的 `(0,0)` 在视频区左上角（窗口态 = 侧栏 240 + 顶栏 64 之后）。
     *
     * 不换算的话：按钮在主窗里明明在最右边（中心 1158），HUD 里却按 1158 去摆，
     * 而 HUD 只有 1120 宽 —— 菜单被夹到左边界，实测偏了 154px。
     *
     * 全屏态 HUD 铺满整屏，偏移为 0，原样通过。
     */
    const g = stage.getGeometry();
    const offX = g.fullscreen ? 0 : Math.round(g.videoDip.left);
    const offY = g.fullscreen ? 0 : Math.round(g.videoDip.top);
    const hudReq = {
      ...req,
      anchorDip: dipRectOf(
        req.anchorDip.left - offX,
        req.anchorDip.top - offY,
        req.anchorDip.width,
        req.anchorDip.height,
      ),
    };
    /**
     * ⚠ **先推快照，再发 openMenu**（v3.6.0 零闪烁）。
     *
     * 反过来的话 HUD 收到 `openMenu` 就立刻画菜单，而 `snap` 还是上一轮的
     * 旧数据（甚至 `tracks` 为空）—— 用户点开音轨/字幕会先闪一下"暂无"，
     * 几十毫秒后列表才跳出来。
     */
    const paint = (snap: HudSnapshot): void => {
      ctx.hud.send(evtName('snapshot'), snap);
      ctx.hud.send(evtName('state'), mpv.getState());
      ctx.hud.send(evtName('openMenu'), hudReq);
    };
    void snapshotHud().then(paint).catch(() => {
      /** 快照拿不到也要把菜单弹出来（不能因为轨道读失败就什么都不显示） */
      ctx.hud.send(evtName('openMenu'), hudReq);
    });
  });

  handle('ui:closeMenus', () => {
    openMenuKind = null;
    stage.setMenuOpen(false);
    ctx.hud.send(evtName('closeMenu'), null);
  });

  handle('ui:fullscreenState', () => stage.getFullscreenState());
  /**
   * **输入框焦点上报**（v4.0.0）。
   *
   * 渲染层在任意 `input / textarea / contenteditable` 获焦/失焦时调它。
   * 主进程把布尔转给自己的 `before-input-event`（`main.ts` 注入 setter），
   * 于是播放中在顶栏搜索框打 `f` / `m` / 空格 / 方向键 100% 正常输入。
   */
  handle('ui:typingFocus', (typing: boolean) => {
    try { ctx.setTypingFocus?.(!!typing); } catch { /* 不注入就只当没发生 */ }
  });

  /* ---------------- HUD ---------------- */
  handle('hud:attach', () => snapshot());
  handle('hud:state', () => snapshot());
  handle('hud:menuChanged', (open: boolean) => {
    if (!open) openMenuKind = null;
    stage.setMenuOpen(!!open);
    /**
     * **HUD 自己关掉的菜单 → 主窗口的高亮态也要落下**（v3.6.1 真机）。
     *
     * 用户是在 HUD 上选档位 / 点空白 / 按 Esc 把菜单关掉的，这条路径只经过
     * `hud:menuChanged(false)`，原来只通知主进程、不通知主窗口 ——
     * 底栏那颗按钮的 `data-on` 于是永远亮着，再点一次还得点两下才弹菜单。
     * 这里补发 `evt:closeMenu`，与 `ui:closeMenus` 保持同一语义。
     */
    if (!open) {
      try { ctx.mainWindow.webContents.send(evtName('closeMenu'), null); } catch { /* 窗口关了 */ }
    }
  });

  /* ---------------- 夸克网盘（阶段 2） ---------------- */
  /**
   * 所有夸克通道都拿 `ctx.quark`（QuarkService）。
   * 若服务没注入（理论上不该发生），给出白话错误而不是崩。
   */
  const quark = ctx.quark;
  const noQuark = () => fail(appError('UNKNOWN', '夸克模块没启动，请重启软件'));

  handle('quark:login', async () => {
    if (!quark) return noQuark();
    return quark.login(mainWindow);
  });

  handle('quark:status', async () => {
    if (!quark) return { loggedIn: false, nickname: '', vip: false, usedBytes: -1, totalBytes: -1, reason: '夸克模块没启动' };
    return quark.status();
  });

  handle('quark:logout', async () => { if (quark) await quark.logout(); });

  handle('quark:list', async (fid: string, opts?: { force?: boolean }) => {
    if (!quark) return noQuark();
    /**
     * `force:true` 跳过 30 秒内存热缓存（「刷新」按钮用）。
     * 不加这个参数时走缓存 —— 返回上级/来回切目录能瞬间出列表。
     */
    return quark.list(fid, opts ?? {});
  });

  handle('quark:search', async (kw: string) => {
    if (!quark) return noQuark();
    return quark.search(kw);
  });

  handle('quark:mkdir', async (parentFid: string, name: string) => {
    if (!quark) return noQuark();
    return quark.api.mkdir(parentFid, name);
  });

  handle('quark:resolveShare', async (rawText: string) => {
    if (!quark) return noQuark();
    return quark.resolve(rawText);
  });

  /**
   * 「粘贴即播」主入口：解析 + 转存 + 直链 + 流代理，然后**真的起播**。
   *
   * 注意：这里把"准备 URL"（quark.playShare）与"起播"（stage.play）串起来，
   * 但两者都在各自的模块里 —— ipc 只是接线，不掺业务逻辑。
   */
  handle('quark:playShare', async (req) => {
    if (!quark) return noQuark();
    log(`[play] 分享起播 → fast=${req.fast === true ? '是' : '否'}`);
    const prep = await quark.playShare(req.rawText, { fast: req.fast === true });
    if (!prep.ok) {
      /**
       * **detail 必须落盘**：真机上「分享起播准备失败：NETWORK/夸克接口返回 404」
       * 不带 detail 就完全看不出是哪一步（换 stoken / 列目录 / 转存）挂的。
       * 上一轮为此多花了一次完整真机复现。
       */
      log(`[play] 分享起播准备失败：${prep.error.code}/${prep.error.message}`
        + (prep.error.detail ? `（${prep.error.detail}）` : ''));
      return prep;
    }
    return playPrepared(prep.data);
  });

  handle('quark:playFile', async (fid: string) => {
    if (!quark) return noQuark();
    /**
     * **点播自有文件必须留痕**。
     *
     * 用户实测「点 02.mp4 播不了」时，日志里**一行相关记录都没有** ——
     * 整条链静默失败，只能靠猜。现在三个关键节点各打一条：
     * ① 收到请求（fid 前缀足够定位）；② 直链+代理准备结果；③ 起播结果。
     */
    log(`[play] 点播网盘文件 → fid=${String(fid).slice(0, 10)}…`);
    const prep = await quark.playOwnFile(fid);
    if (!prep.ok) {
      log(`[play] 直链准备失败：${prep.error.code}/${prep.error.message}`
        + (prep.error.detail ? `（${prep.error.detail}）` : ''));
      return prep;
    }
    log(`[play] 直链就绪：${prep.data.title}（${(prep.data.episodes[0]?.sizeBytes ?? 0)} B）`);
    const played = await playPrepared(prep.data);
    log(`[play] 起播${played.ok ? '成功' : '失败：' + played.error.message}`);
    return played;
  });

  handle('quark:selectEpisode', async (index: number) => {
    if (!quark) return noQuark();
    log(`[play] 请求切集 → index=${index}`);
    const prep = await quark.selectEpisode(Number(index) || 0);
    if (!prep.ok) {
      log(`[play] 切集失败：${prep.error.message}`);
      return prep;
    }
    log(`[play] 切集解析完成 → 实际 index=${prep.data.index}/${prep.data.total}`);
    return playPrepared(prep.data);
  });

  handle('quark:cacheStats', () => {
    if (!quark) {
      return { sessionBytes: 0, totalBytes: 0, maxBytes: 0, chunks: 0, pinnedChunks: 0, speedBps: 0, inflight: 0, hitBytes: 0, servedBytes: 0 };
    }
    return quark.cacheStats();
  });

  handle('quark:cacheConfig', () => {
    if (!quark) return { dir: '', maxBytes: 0, autoCleanCloud: true };
    return quark.cacheConfig();
  });

  handle('quark:setCacheConfig', async (patch) => {
    if (!quark) return { dir: '', maxBytes: 0, autoCleanCloud: true };
    return quark.setCacheConfig(patch);
  });

  handle('quark:cleanLocal', async () => {
    if (!quark) return noQuark();
    return quark.cleanLocal();
  });

  handle('quark:cleanCloud', async () => {
    if (!quark) return noQuark();
    return quark.cleanCloud();
  });

  /**
   * 切画质（原画 / 官方转码档）。
   *
   * 内部只换流会话的源 URL，**不重新转存**（不多一次云盘写，也不会多个云端文件）；
   * 返回新地址后这里直接让 mpv 重载同一个位置继续放。
   */
  handle('quark:setQuality', async (id: string) => {
    if (!quark) return noQuark();
    const pos = mpv.getState().positionSec;
    const r = quark.setQuality(id);
    if (!r.ok) return r;
    /**
     * **取消空闲回收 + 作废在途 stop**（v4.2.2）：换档也是"重新起播"，
     * 同样会被那只 2 分钟后的枪打到（见 `armMpvIdleRecycle` 的守卫注释）。
     */
    cancelMpvIdleRecycle();
    mpvStopSeq++;
    /**
     * ⚠ **`awaitSeek: true`**：换档后紧接着 `relayoutActive()` 与补帧重算，
     * 必须等 seek 真正落位；否则后台 seek 还没跑完，量到的仍是 `time-pos=0`，
     * 真机表现为"换档回到片头"（417.3s → 0.7s）。这条路径窗口早已存在，
     * 等一下不影响防闪跳。
     */
    const loaded = await stage.play({
      url: r.data.streamUrl,
      ...(pos > 0.5 ? { startSec: pos, awaitSeek: true } : {}),
    });
    if (!loaded.ok) return fail(appError('ENGINE', loaded.error ?? '换档后播放器起不来'));
    /**
     * **落位兜底**（v3.4.0 真机）：`awaitSeek` 只保证"尽力 seek 过"，
     * 返回 false 时播头仍在 0。转码档在慢 CDN 上偶发 seek 被 demuxer 丢弃
     * （真机：换档 423.7s → 1.0s）。这里**再核一次真实位置**，
     * 差得远就补一发 seek —— 用户换画质时绝不该被退回片头。
     */
    if (pos > 0.5) {
      try {
        const st = Number(mpv.getState().positionSec);
        if (Number.isFinite(st) && Math.abs(st - pos) > 5) {
          rlog('quark', `换档后位置落在 ${st.toFixed(1)}s（目标 ${pos.toFixed(1)}s），补一次 seek`);
          await mpv.seek(pos);
        }
      } catch { /* 补 seek 失败就按现状继续播 */ }
      /**
       * **换档后 2.5 秒复核**（v3.5.1 真机）。
       *
       * 上面那次核对只能看到"seek 刚落下"的瞬时值。实测还有一条更晚的支路：
       * 转码流的 seek 先正常落在 134.3s，0.8 秒后 mpv 自己把播放头推到
       * 6168.5s（≈ 片尾）并 `pause=true` —— 用户换完画质直接被扔到片尾。
       * 目标位置离片尾很远、播放头却贴到 ≥95% 时，补一发 seek 拉回来并解除暂停。
       */
      const guard = setTimeout(() => {
        void (async () => {
          try {
            const st = Number(mpv.getState().positionSec);
            const dur = Number(mpv.getState().durationSec);
            if (!Number.isFinite(st) || !Number.isFinite(dur) || dur <= 0) return;
            const nearEnd = (t: number): boolean => t >= dur * 0.95;
            if (nearEnd(pos) || !nearEnd(st)) return;
            rlog('quark', `换档后播放头跳到片尾（${st.toFixed(1)}s/${dur.toFixed(1)}s，目标 ${pos.toFixed(1)}s），拉回`);
            await mpv.seek(pos);
            await mpv.setPaused(false);
          } catch { /* 拉不回来就按现状继续播 */ }
        })();
      }, 2500);
      guard.unref?.();
    }
    await stage.relayoutActive();
    /** 换档后片源帧率/分辨率可能都变了，重算补帧目标刷新率 */
    await applySmoothMotionTarget();
    /**
     * **换画质后必须重算整条增强链**（v4.0.0 治本）。
     *
     * 真机投诉：「4K 片源自动降到 GPU 防抖，我把画质切成 1080P/超清，
     * 结果**还是不补帧**」。根因是这段逻辑原先只挂在 `mpv:load` 上，
     * 而换画质走的是 `quark:setQuality` → `stage.play` —— 绕开了它。
     *
     * 现在切成 1080P 会重新读到真实尺寸，`decideEngine` 判 `cpuOk=true`
     * → 自动挂上真 CPU 光流补帧，面板状态卡同步更新。
     */
    void syncFxForCurrentMedia().catch((err: unknown) => {
      rlog('fx', `换档后重算增强链异常：${err instanceof Error ? err.message : String(err)}`);
    });
    return ok({ quality: r.data.quality, positionSec: pos });
  });

  /** 当前夸克播放元信息（界面显示缓存/速度用；HUD 走 snapshot 里的 quark） */
  handle('quark:playMeta', () => (quark ? quark.playMeta() : null));

  /**
   * 诊断：当前会话的本地流地址（**只给真机验收用**）。
   *
   * 验收要"像 mpv 那样"直接打代理来验证 403 续签 / 并发上限；
   * 这些行为只在上游路径上体现，靠 mpv 自己撞不可控。
   * 地址是 127.0.0.1 + 高熵 token，本机外拿不到，不是凭据。
   */
  handle('quark:streamUrl', () => (quark ? quark.currentStreamUrl() : null));

  /**
   * 把"准备好 URL"的结果送给播放器，并返回带 streamUrl 的结果。
   *
   * **续播在这里统一处理**（不只是夸克网盘，分享视频也走这条）：
   *   起播前按 `historyId` 查记录 → `decideResume` 判定 → 带着 `startSec`
   *   交给 mpv（`stage.play` 内部走 `loadfile` + seek）→ 起播成功后
   *   立刻 `progress.begin()` 开始追踪。
   *
   * 为什么判定放主进程：渲染层要么拿不到 `duration`（还没起播），
   * 要么得自己再实现一遍阈值 —— 两边口径一旦不一致，就会出现
   * "提示已续播但实际从头播"的割裂。
   */
  async function playPrepared(prep: SharePlayResult): Promise<Result<SharePlayResult>> {
    if (!prep.streamUrl) {
      return fail(appError('NETWORK', '没拿到可播放的地址，请重试'));
    }
    /** v4.0.3：夸克/分享播放不走 mpv:load，这里也要确保 HUD 已建 */
    await ctx.ensureHud?.().catch(() => false);
    /**
     * **取消空闲回收 + 作废在途 stop**（v4.2.2，与 `mpv:load` 完全同口径）。
     *
     * 这条路径**不走 `mpv:load`**，所以旧版只有 `mpv:load` 里那句
     * `cancelMpvIdleRecycle()` 覆盖不到它 —— 真机症状就是
     * 「停一部片 → 立刻从网盘/发现页起播另一部 → 2 分钟后突然黑屏归零」。
     */
    cancelMpvIdleRecycle();
    mpvStopSeq++;
    const t0 = Date.now();
    /**
     * **续播判定**。分享视频用 `shareKey`（重新解析用），网盘文件用 `fid`。
     * `dirFid` 留空（夸克 PlayResult 里没有稳定的父目录 id）。
     */
    const sourceType = prep.shareKey ? 'quark-share' : 'quark';
    const hId = historyId({
      sourceType,
      fid: prep.fid, shareKey: prep.shareKey,
    });
    let startSec = 0;
    let resumeHint: { resume: boolean; atSec: number; percent: number; currentTime: number; duration: number; reason: 'too-early' | 'finished' | 'invalid' | '' } =
      { resume: false, atSec: 0, percent: 0, currentTime: 0, duration: 0, reason: '' };
    if (library) {
      const h = library.getHistory(hId);
      if (h) {
        const d = decideResume(h.currentTime, h.duration);
        resumeHint = {
          resume: d.action === 'resume',
          atSec: d.action === 'resume' ? d.atSec : 0,
          percent: h.percent,
          currentTime: h.currentTime,
          duration: h.duration,
          reason: d.action === 'resume' ? '' : d.reason,
        };
        if (d.action === 'resume') {
          startSec = d.atSec;
          log(`[play] 断点续播：${prep.title} 从 ${formatClock(d.atSec)} 继续（${h.percent}%）`);
        } else {
          log(`[play] 从头播放：${prep.title}（${d.reason}，上次 ${h.currentTime.toFixed(0)}s/${h.duration.toFixed(0)}s）`);
        }
      }
    }
    log(`[play] 交给 mpv：${prep.title}（第 ${prep.index + 1}/${prep.total} 集）${startSec > 0 ? ' seek=' + startSec.toFixed(1) + 's' : ''}`);
    /**
     * **必须显式传 `title`**（v4.2.1）：`prep.streamUrl` 是
     * `http://127.0.0.1:<port>/s/<token>`，mpv 侧拿不到任何片名，
     * 旧实现就把这条流地址原样进了 HUD 顶部和字幕搜索框（真机截图实锤）。
     */
    const r = await stage.play({
      url: prep.streamUrl,
      title: prep.title,
      ...(startSec > 0 ? { startSec } : {}),
    });
    log(`[play] mpv 起播${r.ok ? '完成' : '失败：' + (r.error ?? '')}（${Date.now() - t0}ms）`);
    if (!r.ok) {
      return fail(appError('ENGINE', r.error ?? '播放器起不来'));
    }
    /** 起播成功 → 开始追踪进度（切换播放会先 flush 上一条） */
    try {
      progress?.begin({
        title: prep.title,
        sourceType,
        fid: prep.fid,
        shareKey: prep.shareKey ?? '',
      });
    } catch { /* 追踪失败不影响播放 */ }
    // 重摆现有状态（**不重报矩形** —— 那会把猜测洗成真实量测）
    await stage.relayoutActive();
    /**
     * **补帧目标刷新率也必须在这里应用**（v3.3.0）。
     *
     * 夸克/分享播放**不走 `mpv:load`**，直接在这里 `stage.play` —— 只挂在
     * `mpv:load` 上的那份覆盖逻辑永远不会执行（真机实测
     * `display-fps-override` 恒为 0、8 秒仍丢 4 帧）。
     */
    await applySmoothMotionTarget();
    /**
     * **夸克/分享起播后也要补齐整条增强链**（v4.0.0 治本）。
     *
     * 这条路径完全绕开 `mpv:load`，所以 v3.8.x 的「换片补齐」在这里
     * 从来没执行过 —— 用户从夸克起播一部 1080P 电影，配置里
     * 锐化/超分/补帧全开着，画面却是原样。
     *
     * `syncFxForCurrentMedia()` 会等真实首帧尺寸、重算引擎、下发 vf /
     * 着色器 / 锐化 / 色彩，并重置丢帧基线 + 推 `evt:fx` 给面板。
     */
    void syncFxForCurrentMedia().catch((err: unknown) => {
      rlog('fx', `夸克起播后重算增强链异常：${err instanceof Error ? err.message : String(err)}`);
    });
    /**
     * **分享包内自带外挂字幕：后台静默挂载**（v4.2.0）。
     *
     * 字幕已经跟正片一起转存（见 `quark/service.ts` 的 `wantSubFid`），
     * 这里只做「取 fid → 下载字节 → 转 UTF-8 → sub-add」。
     *
     * ⚠ **必须 `void` 掉、不 await**：整条链要 200~800ms（取直链 + 下载 +
     * 转码 + mpv 起播），await 它会把首帧一起拖住 —— 那不叫优化叫倒退。
     * 字幕晚一步出现用户无感；画面晚一步出来用户会以为卡了。
     */
    if (quark) {
      const pending = quark.takeBundledSubtitle();
      if (pending) {
        void (async () => {
          try {
            const t1 = Date.now();
            const bytes = await quark.downloadOwnFile(pending.fid);
            if (!bytes) return;
            const m = prepareBundled(bytes);
            if ('error' in m) { rlog('subtitle', `分享包内字幕不可用：${m.error}`); return; }
            const trackId = await addSubtitleAndSelect(m.path);
            rlog('subtitle', `分享包内字幕已挂载：${pending.name} → 轨道 ${trackId}（${Date.now() - t1}ms，${m.encoding}${m.converted ? ' → UTF-8' : ''}）`);
          } catch (e) {
            rlog('subtitle', `分享包内字幕挂载失败：${e instanceof Error ? e.message : String(e)}`);
          }
        })();
      }
    }
    // 片名交给 mpv（HUD 顶部显示）+ 续播信息回传界面
    return ok({ ...prep, resumeHint });
  }

  /* ---------------- 直播（阶段 3） ---------------- */
  /**
   * 央视 18 台 + 精选卫视 + 自定义源。
   *
   * 三条链路在这里汇合：
   *   · `live:catalog` / `live:sources` —— 清单（自定义源 → 央视 → 卫视）；
   *   · `live:playChannel` / `live:stepChannel` —— 起播分流（央视→内嵌，其它→mpv）；
   *   · `cctv:*` —— 登录 / 画质（登录成功后 Service 会自动重载并升档）。
   */
  const live = ctx.live;
  const noLive = () => fail(appError('UNKNOWN', '直播模块没启动，请重启软件'));

  /**
   * **直播命令串行化**（真机竞态的事故点）。
   *
   * `live:playChannel` / `live:stepChannel` / `live:stop` 都是多步异步链：
   *   play:  setEngine(embed) → 建 WebContentsView → setBounds → load
   *   stop:  hideNow → mpv.stop → setEngine(null) → embed.dispose()
   * 两者一旦交错，就会出现这些半成品状态（真机日志实锤）：
   *   · 视图刚创建就被 `dispose()` → 下一次要靠"从已销毁状态重新启用"；
   *   · 视图刚 `setVisible(true)` 就被 `hideView()` → 画面区域一片黑，
   *     但 `videoWidth` 已经读到 1280×720（底栏有分辨率、画面不动）；
   *   · 自动起播的第 1 台被 3 秒后赶到的 `live:stop` 杀掉。
   *
   * 串行化后顺序由调用方决定，不再由调度巧合决定：
   * 先到的 stop 一定在 play 之前完成，后到的 stop 一定干净地停掉新播放。
   */
  let liveChain: Promise<unknown> = Promise.resolve();
  /**
   * **切台请求序号**（v4.1.0）：「最新点击抢占」。
   *
   * 旧实现纯串行：用户连点 A → B → C，`playChannel` 会把三个都**完整跑完**，
   * 最后才停在 C —— 用户等的是 A+B 两台的加载时间。
   * 现在每次点击先递增序号并 `abortPendingLoad()` 打断旧台加载，
   * 队列里的任务拿到序号后先比对，过期就直接跳过（只加载最后点的那台）。
   */
  let liveReqSeq = 0;
  function liveSerial<T>(fn: () => Promise<T>): Promise<T> {
    const run = liveChain.then(fn, fn);
    /** 链本身永远不 reject（否则后续命令全部跳过） */
    liveChain = run.catch(() => undefined);
    return run;
  }

  handle('live:catalog', () => (live ? live.catalog() : []));
  handle('live:playMeta', async () => (live ? live.playMeta() : null));

  handle('live:playChannel', async (id: string) => {
    if (!live) return noLive();
    /** v4.0.3：直播/央视频道也可能进全屏，先确保 HUD 已建 */
    await ctx.ensureHud?.().catch(() => false);
    /**
     * 直播起播必须留痕：**至少要能回答"点了之后走到哪一步"**。
     * 这条链上有 5 个可能失败的点（引擎互斥、视图创建、页面加载、
     * 隔离注入、播放器初始化），没有日志就只能看到"没反应"。
     */
    const t0 = Date.now();
    rlog('live', `起播请求：${id}`);
    /**
     * **取消空闲回收 + 作废在途 stop**（v4.2.2）：直播走 mpv 的分支同样是
     * "重新起播"，必须让旧计时器与旧 stop 序号一起失效。
     */
    cancelMpvIdleRecycle();
    mpvStopSeq++;
    /**
     * **最新点击抢占**（v4.1.0）：
     *  · 递增序号 → 之前排队的切台任务全部过期
     *  · `abortPendingLoad()` 立刻 `webContents.stop()` 打断正在加载的旧台
     *  · 若旧台正好在播央视，先把 mpv 真退掉（互斥），再进内嵌
     */
    const myReq = ++liveReqSeq;
    try { live?.abortPendingLoad(); } catch { /* */ }
    /** 央视内嵌和 mpv 互斥：切进直播前把热待命的 mpv **同步**杀掉，
     *  避免 600ms 异步退出与紧随其后的 `setEngine('embed')` 抢同一个 proc */
    if (live && live.channelKindOf(String(id || '')) === 'cctv') reapMpvNow('切央视内嵌互斥', true);
    return liveSerial(async () => {
      /** 过期就直接跳过（用户已经点了别的台） */
      if (myReq !== liveReqSeq) {
        rlog('live', `起播跳过（已被更新的点击抢占）：${id}`);
        return fail(appError('UNKNOWN', '已被更新的切台请求取代'));
      }
      try {
        const r = await live.playChannel(String(id || ''));
        if (myReq !== liveReqSeq) {
          rlog('live', `起播结果丢弃（期间又点了新台）：${id}`);
          return fail(appError('UNKNOWN', '已被更新的切台请求取代'));
        }
        if (r.ok) {
          rlog('live', `起播成功：${r.data.channelName}（${Date.now() - t0}ms，共 ${r.data.total} 台）`);
          await afterLiveStarted();
        } else {
          /** 失败必须既进日志、也弹给用户（绝不静默停在"未选择频道"） */
          rlog('live', `起播失败：${r.error.message}（${Date.now() - t0}ms）`);
          try { mainWindow.webContents.send('evt:error', `频道打不开：${r.error.message}`); } catch { /* */ }
        }
        return r;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        rlog('live', `起播异常：${msg}（${Date.now() - t0}ms）`);
        try { mainWindow.webContents.send('evt:error', `频道打不开：${msg}`); } catch { /* */ }
        return fail(appError('ENGINE', msg));
      }
    });
  });

  handle('live:stepChannel', async (delta: number) => {
    if (!live) return noLive();
    return liveSerial(async () => {
      const r = await live.stepChannel(Number(delta) || 1);
      if (r.ok) await afterLiveStarted();
      return r;
    });
  });

  handle('live:stop', async () => {
    /**
     * **同步的止血动作留在队列外**（不等前面的 play 跑完）。
     *
     * 硬藏 HUD / 立刻隐藏视图是"零成本的让位"，必须抢在一切之前；
     * 而真正的资源清理（停 mpv、销毁视图）进队列，保证它一定在
     * 正在进行的那次 play **之后**执行 —— 否则视图刚建好就被拆掉。
     */
    try { stage.hideHudForIdle('live:stop'); } catch { /* */ }
    try { stage.embedEngine()?.hideView?.(); } catch { /* */ }
    if (!live) return noLive();
    return liveSerial(async () => {
      const r = await live.stop();
      try { await mpv.stop(); } catch { /* */ }
      /** 关直播同样要真退进程（理由见 `mpv:stop` 的注释） */
      try { await mpv.dispose(); } catch { /* */ }
      try { stage.forgetMpvWindow(); } catch { /* 句柄已失效 */ }
      try { stage.hideHudForIdle('live:stop 收尾'); } catch { /* */ }
      return r;
    });
  });

  /**
   * **立刻隐藏**内嵌视图（不销毁）。
   *
   * 离开直播页时必须**先**走这一步：`live:stop` 内部要停 mpv、清缓存，
   * 那条链可能有几百毫秒 —— 这段时间里 `WebContentsView` 仍在原地拦截鼠标，
   * 用户看到的就是"侧边栏点了没反应"。隐藏是同步的、零成本的止血动作。
   */
  handle('live:hideNow', () => {
    try { stage.embedEngine()?.hideView?.(); } catch { /* */ }
  });

  /**
   * **硬隐藏透明 HUD**（与 `live:hideNow` 成对）。
   *
   * 切页那一帧里两个原生层都要让开：`WebContentsView`（直播/点播画面）
   * 与 `HudWindow`（透明浮层）。任何一层留着都会变成"能看见但点不到"的灰框。
   */
  handle('stage:hideHud', () => {
    try { stage.hideHudForIdle('stage:hideHud'); } catch { /* */ }
  });

  /**
   * **主动唤醒 HUD**（v4.2.2，静默验收专用）。
   *
   * 与真实用户路径（mpv `sb-mouse-move` → `actMouseMove()`）**同一条内部逻辑**，
   * 只是不移动任何光标 —— 验收红线严禁动鼠标。
   */
  handle('stage:wakeHud', (opts?: { force?: boolean; holdMs?: number }) => {
    try {
      if (opts?.force) return stage.forceWakeHudForVerify({ holdMs: opts.holdMs });
      stage.actMouseMove();
    } catch { /* */ }
    try { return stage.isHudVisible(); } catch { return false; }
  });
  /** 右侧「画面增强」面板开合（v4.0.4）→ actClick 才能"先收面板不暂停" */
  handle('stage:sidePanel', (open: boolean) => {
    try { stage.setSidePanelOpen(!!open); } catch { /* */ }
  });

  /**
   * **切换全屏**（四层输入共用出口）。
   *
   * 内部走 `actToggleFullscreen()` —— 与 mpv 双击、Esc、F 键
   * 完全相同的那一个方法。这样无论从哪一层触发，
   * 全屏状态机只被一个入口推动，不会出现两套状态。
   */
  handle('stage:toggleFullscreen', () => {
    try { stage.actToggleFullscreen(); } catch { /* */ }
  });

  /**
   * **画面单击**（v3.3.0）：与 mpv `MBTN_LEFT` 完全同一个入口。
   *
   * 全屏时 HUD 透明命中层盖在 mpv 之上，鼠标到不了 mpv —— HUD 转发到这里。
   * 所以"窗口态点 mpv 画面"与"全屏点 HUD 透明区"走的是同一份
   * 0ms 暂停 + 双击还原逻辑，行为不可能不一致。
   */
  handle('stage:click', (arg?: { at?: number }) => {
    try { stage.actClick(arg?.at); } catch { /* */ }
  });

  /**
   * **画面双击**（v3.3.0）：与 mpv `MBTN_LEFT_DBL` 同一个入口。
   *
   * HUD 命中层先转发单击（`stage:click` 已把暂停翻了一次），再转发双击到这里 ——
   * `actDoubleClick()` 把那一翻还原后只切全屏，净效果与 mpv 双击完全一致。
   */
  handle('stage:doubleClick', (arg?: { at?: number }) => {
    try { stage.actDoubleClick(arg?.at); } catch { /* */ }
  });

  /** Esc：主窗口与 HUD 两个渲染层共用这一个入口（两段语义只在主进程实现一次） */
  handle('stage:escape', () => {
    try { stage.actEscape(); } catch { /* */ }
  });

  /** 直播音量（0~100；央视内嵌与 mpv 统一入口） */
  handle('live:setVolume', (v: number) => {
    const n = Math.max(0, Math.min(100, Math.round(Number(v) || 0)));
    if (live) return live.setVolume(n);
    return Number(mpv.setVolume(mkVolume(n)));
  });

  /**
   * **直播暂停 / 继续 — 按活跃引擎分派**（v4.0.4）。
   *
   * 央视播的是 `WebContentsView` 里的真实 `<video>`，mpv 那条通道管不到它，
   * 所以旧版底栏暂停键点央视「按了没反应」。这里先问播放元信息：
   * `engine === 'embed'` 走 `EmbedEngine.togglePause()`，其余走 mpv。
   */
  handle('live:togglePause', async (): Promise<boolean | null> => {
    try {
      /** 央视走内嵌 `<video>`；其余（卫视/自定义）回落 mpv */
      const r = live ? await live.toggleEmbedPause() : null;
      if (r !== null) return r;
      return mpv.togglePause();
    } catch { return null; }
  });

  /**
   * 起播后把视频区重摆一次。
   *
   * ⚠ **这里绝不能再用 `stage.setVideoRect(stage.getGeometry().videoDip)`**。
   * `getGeometry()` 在"还没有可信量测"时返回的是 `safeVideoDip()` —— 一个**猜的**盒子
   * （内容区 - 侧栏 - 顶栏 - 底栏）。把它喂回 `setVideoRect` 会让
   * `videoRectValid` 变成 true，等于**把猜测洗成了真实量测**，
   * 之后所有几何校验全部失效（本轮"直播点不动"就是这条链）。
   * 现在只重摆现有状态，等渲染层自己上报真实矩形。
   */
  async function afterLiveStarted(): Promise<void> {
    try { await stage.relayoutActive(); } catch { /* */ }
  }

  handle('cctv:login', async () => {
    if (!live) return noLive();
    const r = await live.login();
    if (r.ok) await afterLiveStarted();
    return r;
  });
  handle('cctv:status', async () => (live ? live.status() : { loggedIn: false, nickname: '', reason: '直播模块没启动' }));
  /** 登录窗尺寸诊断（只读；窗口通常是 show:false，CDP 量不到） */
  handle('cctv:loginWindowBox', () => (live ? live.loginWindowBox() : null));
  handle('cctv:logout', async () => {
    if (live) {
      await live.logout();
      await afterLiveStarted();
    }
  });
  handle('cctv:qualities', async () => (live ? live.qualities() : []));
  handle('cctv:setQuality', async (id: string) => {
    if (!live) return { ok: false, qualityId: String(id || ''), label: '', error: '直播模块没启动' };
    return live.setQuality(String(id || ''));
  });

  handle('live:sources', () => (live ? live.sources() : []));
  handle('live:addSource', async (input) => (live ? live.addSource(input) : noLive()));
  handle('live:removeSource', (id: string) => (live ? live.removeSource(String(id || '')) : noLive()));
  handle('live:pickSourceFile', async () => {
    const r = await dialog.showOpenDialog(mainWindow, {
      title: '选择直播源文件',
      properties: ['openFile'],
      filters: [
        { name: '直播源', extensions: ['m3u', 'm3u8', 'txt'] },
        { name: '全部文件', extensions: ['*'] },
      ],
    });
    if (r.canceled || !r.filePaths.length) return { canceled: true };
    const p = r.filePaths[0] as string;
    return { canceled: false, path: p, name: basename(p) };
  });

  /* ---------------- 诊断（仅自动化验收用）---------------- */
  handle('live:captureFrame', async () => (live ? live.captureFrame() : noLive()));
  handle('live:embedDiag', () => (live
    ? live.embedDiag()
    : { mounted: false, pageUrl: '', engineKind: null, isolatorLoaded: false,
      hiddenSiblings: 0, hiddenOverlays: 0, hasVideo: false, currentChannel: '' }));

  /* ============================================================
     阶段 4：发现大厅（豆瓣）
     ============================================================ */
  const noDiscover = () => fail(appError('UNKNOWN', '发现大厅未启用。'));
  handle('discover:list', async (cat, sort, start, opts2) => (discover
    ? discover.list(cat, sort, Number(start) || 0, opts2 ?? {})
    : noDiscover()));
  handle('discover:search', async (q) => (discover ? discover.search(String(q || '')) : noDiscover()));
  handle('discover:detail', async (id, posterHint) => (discover
    ? discover.detail(String(id || ''), String(posterHint || ''))
    : noDiscover()));
  handle('discover:poster', async (u) => (discover ? discover.poster(String(u || '')) : noDiscover()));
  handle('discover:posters', async (urls) => (discover
    ? discover.posters(Array.isArray(urls) ? urls.map(String) : [])
    : {}));
  handle('discover:stats', () => (discover
    ? discover.stats()
    : { mem: 0, posters: 0, details: 0, diskDir: null }));

  /* ---- 公共夸克搜盘（v3.1.0）---- */
  handle('discover:panSearch', async (q, opts2) => {
    if (!panSearch) return fail(appError('UNKNOWN', '搜盘未启用。'));
    const searchId = Number(opts2?.searchId) || 0;
    /**
     * **流式增量推送**（v4.2.5）：每个通道一回来就推一包 `evt:panPartial`。
     * 推的是合并去重后的全量，前端整表替换 —— 不清空、不跳滚动条。
     */
    const onPartial = searchId > 0
      ? (p: { query: string; items: readonly import('../shared/discover').PanResource[]; sources: readonly import('../shared/discover').PanSourceStat[]; done: boolean; firstMs?: number; cached?: boolean; weak?: boolean }): void => {
        try { mainWindow.webContents.send(evtName('panPartial'), { searchId, ...p }); } catch { /* 窗口关了 */ }
      }
      : undefined;
    return ok(await panSearch.search(String(q || ''), { ...(opts2 ?? {}), onPartial }));
  });
  handle('discover:panSearchMore', async (q) => (panSearch
    ? ok(await panSearch.searchMore(String(q || '')))
    : fail(appError('UNKNOWN', '搜盘未启用。'))));
  handle('discover:panSources', () => (panSearch ? panSearch.listSources() : []));
  handle('discover:savePanSources', (list) => {
    if (!panSearch) return fail(appError('UNKNOWN', '搜盘未启用。'));
    /** 整体覆盖；主进程内部会剔除非法 URL、补回内置源 */
    return ok(panSearch.saveSources(Array.isArray(list) ? list : []));
  });

  /* ============================================================
     阶段 4：观看记录 / 我的收藏
     ============================================================ */
  const noLib = () => fail(appError('UNKNOWN', '观影记录未启用。'));
  handle('library:history', () => (library ? library.listHistory() : []));
  handle('library:upsertHistory', (input) => (library
    ? library.upsertHistory(input)
    : ({ ...input, id: input.id ?? '', percent: 0, updatedAt: 0 })));
  handle('library:removeHistory', (id) => (library ? library.removeHistory(String(id || '')) : false));
  handle('library:clearHistory', () => (library ? library.clearHistory() : 0));
  /**
   * 起播前的续播提示。
   *
   * 阈值判定在 `shared/library.ts` 的 `decideResume`（纯函数，已单测），
   * 这里只负责把记录翻出来。
   */
  handle('library:resumeHint', (id) => {
    const none = { resume: false, atSec: 0, percent: 0, currentTime: 0, duration: 0, reason: 'invalid' as const };
    if (!library) return none;
    const h = library.getHistory(String(id || ''));
    if (!h) return none;
    const d = decideResume(h.currentTime, h.duration);
    return {
      resume: d.action === 'resume',
      atSec: d.action === 'resume' ? d.atSec : 0,
      percent: h.percent,
      currentTime: h.currentTime,
      duration: h.duration,
      reason: d.action === 'resume' ? ('' as const) : d.reason,
    };
  });
  handle('library:favorites', () => (library ? library.listFavorites() : []));
  handle('library:addFavorite', (input) => (library
    ? library.addFavorite(input)
    : ({ ...input, id: input.id ?? '', updatedAt: 0 })));
  handle('library:removeFavorite', (id) => (library ? library.removeFavorite(String(id || '')) : false));
  handle('library:toggleFavorite', (input) => (library
    ? library.toggleFavorite(input)
    : { favorited: false, entry: null }));
  handle('library:stats', () => (library
    ? library.stats()
    : { history: 0, favorites: 0, dir: '' }));
  handle('library:trackingId', () => (progress ? progress.currentId() : null));

  function snapshot(): HudSnapshot {
    const g = stage.getGeometry();
    const st = mpv.getState();
    const meta = quark ? quark.playMeta() : null;
    /**
     * **片名必须是人看得懂的名字，绝不是流地址**（v4.2.1 真机根治）。
     *
     * 优先级：夸克会话片名 → mpv 记下的片名 → 空串。
     * 三者都用 `displayTitleOf()` 过一遍：
     *  · 剥 HTML 实体（豆瓣来的 `J&#39;écris` → `J'écris`）；
     *  · **任何 `scheme://` 开头的地址一律丢弃**（`http://127.0.0.1:.../s/<token>`
     *    与 `file:///...` 都不是片名 —— 旧实现就是这么把流地址冒到 HUD
     *    顶部和字幕搜索框里的）；
     *  · 只剩文件名时也接住（本地视频没有别的名字可用）。
     */
    const title = displayTitleOf(meta?.title, mpv.getTitle());
    return {
      state: st,
      tracks: [],
      title,
      fullscreen: g.fullscreen,
      menuOpen: stage.getFullscreenState().menuOpen,
      rect: g.displayPhysical,
      engine: stage.activeKind() ?? (st.ready ? 'mpv' : null),
      ...(meta ? { quark: meta } : {}),
    };
  }

/**
   *
   * 直播态（`engine === 'embed'`）要**额外**带上 `live` 元信息，
   * 否则 HUD 全屏时不知道频道名、上下台、画质档和登录态 —— 只能画一个空条。
   */
  function snapshotHud(): Promise<HudSnapshot> {
    return Promise.all([
      mpv.getTracks().catch(() => []),
      live ? live.playMeta().catch(() => null) : Promise.resolve(null),
    ]).then(([tracks, liveMeta]) => ({
      ...snapshot(),
      tracks,
      ...(liveMeta ? { live: liveMeta } : {}),
    })).catch(() => snapshot());
  }

  void snapshotHud;
  void log;
  void app;
}
/* ---------------- 事件推送（节流） ---------------- */

/**
 * 状态推送：4Hz。
 *
 * mpv 的 `time-pos` 事件密度很高（每帧都可能来），直接透传会把渲染进程淹掉。
 */
export function startStatePump(ctx: IpcContext): () => void {
  /**
   * **高频状态泵（v4.2.0：100ms → 250ms，且单一来源）**。
   *
   * v3.2.0 把节流从 250ms 调到 100ms 是为了治「进度条一卡一卡」——
   * 但那个卡顿的**真因是顶层 App 每次 positionSec 变化都全树重渲染**，
   * 10Hz 只是把卡顿换成了 10 倍的重绘开销。
   *
   * v4.2.0 把进度订阅拆成独立轻量组件（见 `LiveProgressStrip`），
   * 重绘成本降到 2 个节点，于是泵的节流可以安全回到 4Hz：
   *   · 真实观感由进度条组件的 rAF 外推补足（250ms 步进也连续推进）；
   *   · 主进程 → 渲染进程的 IPC 序列化量直接砍 60%。
   *
   * ⚠ **v4.2.0 修掉的双路径叠加**：
   * 旧实现有两条推送路径 —— `mpv.onEvent` 里一个「距上次 ≥ 节流」判断，
   * 外加一个独立的 `setInterval`。两者各自计自己的时间戳，
   * 结果实际频率是**节流值的一半**（250ms 节流跑出 ~8Hz，实测 5 秒 35 包）。
   * 现在只保留**定时器**这一个来源，`onEvent` 只负责记"有变化"标记。
   */
  const PUMP_THROTTLE_MS = 250;
  let lastKey = '';
  /** 只在"真的读到不同指纹"时才置真，省掉空转的 pushState */
  let dirty = false;
  const unsub = ctx.mpv.onEvent(() => { dirty = true; });
  const timer = setInterval(() => {
    if (!dirty) return;
    const k = currentKey(ctx);
    if (k === lastKey) { dirty = false; return; }
    lastKey = k;
    pushState(ctx);
  }, PUMP_THROTTLE_MS);
  timer.unref?.();
  return () => { unsub(); clearInterval(timer); };
}

/** 状态指纹：进度取整到 0.1s，其余字段原样 —— 用来判断"是否真的变了" */
function currentKey(ctx: IpcContext): string {
  try {
    const s = ctx.mpv.getState();
    return [
      s.playing ? 1 : 0, s.paused ? 1 : 0,
      Math.round((s.positionSec ?? 0) * 10),
      s.durationSec ?? 0, s.volume ?? 0, s.muted ? 1 : 0,
      s.speed ?? 1, s.ready ? 1 : 0, s.width ?? 0, s.height ?? 0,
    ].join('|');
  } catch { return ''; }
}

/**
 * 广播给主窗口与 HUD。
 *
 * HUD 是独立渲染进程，必须同时收到 —— 否则全屏时 HUD 上的进度/时间全是 0。
 *
 * ⚠ **但 `evt:state` 要对隐藏的 HUD 静默丢弃**（v4.2.0）。
 *
 * 窗口态下 HUD 常年 `show:false`（只在全屏鼠标移动 / 弹菜单时亮），
 * 之前每个状态包都往它那儿 `send` 一次：4Hz × 隐藏窗口 = 纯浪费的
 * IPC 序列化 + 一个看不见的渲染进程被唤醒做无意义重渲染。
 * 现在只在 `hud.isVisible()` 为真时发；唤醒那一刻由 `pushState` 补推
 * 一份最新快照（见 `HudWindow.setVisible` 里的 `onShown` 回调）。
 *
 * 其余事件（fullscreen / hudVisible / error / fx / quarkQuality）保持原样 ——
 * 它们本身就低频，且 HUD 隐藏时也需要知道"该不该亮"。
 */
function both(ctx: IpcContext, evt: string, payload: unknown): void {
  try { ctx.mainWindow.webContents.send(evt, payload); } catch { /* 窗口关了 */ }
  /**
   * `evt:state` 只发给可见的 HUD。
   * 拿不到 `isVisible()`（主进程早期/已销毁）时保守发送，宁可多一条也不让 HUD 显示旧数据。
   */
  if (evt === evtName('state')) {
    let visible = true;
    try { visible = ctx.hud.isVisible(); } catch { visible = true; }
    if (!visible) return;
  }
  try { ctx.hud.send(evt, payload); } catch { /* */ }
}

export function pushState(ctx: IpcContext): void {
  let s: PlaybackState;
  try { s = ctx.mpv.getState(); } catch { return; }
  /**
   * **进度自动保存的唯一注入点**。
   *
   * mpv 的状态本来就以 ~4Hz 经这里推给界面，进度保存挂在这里是零成本的；
   * 10 秒节流与"暂停立刻存"的判定都在 `ProgressTracker` 里（已单测）。
   * 放在 `both()` 之前 —— 界面刷新不该等落盘。
   */
  try { ctx.progress?.onState(s); } catch { /* 存进度失败不能影响播放 */ }
  both(ctx, evtName('state'), s);
}

export function pushFullscreen(ctx: IpcContext, hudVisible: boolean): void {
  const st = ctx.stage.getFullscreenState();
  both(ctx, evtName('fullscreen'), {
    fullscreen: st.fullscreen,
    hudVisible,
    menuOpen: st.menuOpen,
  });
}

export function pushHudVisible(ctx: IpcContext, visible: boolean): void {
  both(ctx, evtName('hudVisible'), visible);
}

/** 给渲染层用的错误推送 */
export function pushError(ctx: IpcContext, message: string): void {
  both(ctx, evtName('error'), message);
}

void ((): Result<void> | null => null);
