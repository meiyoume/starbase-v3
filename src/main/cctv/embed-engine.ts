/**
 * **央视直播内嵌引擎**（`MediaEngine` 的第二个实现，与 `MpvEngine` 严格互斥）。
 *
 * 为什么必须内嵌网页而不是拿 m3u8 丢给 mpv：
 *   · 央视高清档是 **DRM 保护**的，直链要经过 Widevine/CDM 解密，mpv 没有 CDM；
 *   · 「登录解锁 1080P」这个能力本身就住在播放器 JS 里，脱离页面就没有了。
 *
 * 硬约束（每条都对应一个真机上翻过车的点）：
 *
 *  ① **坐标必须是 `DipRect`，且必须过边界护栏**：`WebContentsView.setBounds()` 只收
 *     主窗口逻辑像素。旧项目把它当物理像素喂（乘了 scaleFactor、加了屏幕原点），
 *     全屏后画面缩在左上角。
 *     ⚠ 本轮线上事故的**真根因**是另一条：`videoDip` 的初始值是 `(0,0,1280,720)`，
 *     在渲染层还没量出舞台之前就起播 → 视图直接铺在 `(0,0)` 且比舞台大，
 *     物理盖住左侧 76px 导航、顶部 56px 顶栏和右侧 300px 频道栏，用户点不到任何东西。
 *     现在：**没有可信矩形就一直 `setVisible(false)`**，绝不回退成整窗。
 *
 *  ② **改完尺寸必须通知页面**：官网播放器会把尺寸缓存起来，`setBounds` 之后
 *     它还以为自己是旧尺寸 → 画面被拉伸/留黑边。所以立即 + 双 rAF + 250ms 兜底各发一次 `resize`。
 *
 *  ③ **黑底护罩必须在导航之后注入**：`loadURL()` 之前调 `insertCSS` 会在页面提交导航
 *     的瞬间被 Chromium 清空（实测：完全不起作用）。现在挂在
 *     `did-start-navigation` / `dom-ready` / `did-finish-load` 三处，且**每个文档重注一次**。
 *
 *  ④ **音频**：`--autoplay-policy=no-user-gesture-required`（main.ts 已设）+ 开播前 8 秒
 *     持续把 `video.muted` 掰回 false（官网 JS 会自动改回 true，实测）。
 *     音量全工程统一 0~100，**只在这里**除 100。
 *
 *  ⑤ **键位透传**：`before-input-event` 抓 Esc/Space/F/M/方向键交给 StageCoordinator，
 *     否则全屏时按 Esc 退不出来（焦点在 WebContentsView 里）。
 *
 *  ⑥ **彻底释放**：静音 → `stop()` → 从主窗移除视图 → `webContents.close()`。
 *     只 `removeChildView` 不 destroy 会让央视页面继续在后台解码（CPU 烧一个核 + 一直有声音）。
 */
import { WebContentsView, type BrowserWindow, type WebFrameMain } from 'electron';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  CCTV_CHROME_UA, CCTV_LIVE_PATH_RE, CCTV_PARTITION, CCTV_UNMUTE_GUARD_MS, CCTV_UNMUTE_GUARD_POLL_MS,
} from '../../shared/constants';
import type { DipRect, LoadOptions, LoadResult, PlaybackState } from '../../shared/types';
import { volume as mkVolume } from '../../shared/types';
import type { LiveQuality } from '../../shared/ipc-contract';
import type { MediaEngine } from '../stage/stage-coordinator';
import { clampEmbedRect, CHROME_DIP } from './embed-geometry';

export interface EmbedSnapshot {
  videoWidth: number; videoHeight: number;
  muted: boolean; volume: number; qualityId: string; hasVideo: boolean;
  qualities: LiveQuality[];
  playing: boolean; paused: boolean; currentTime: number; readyState: number; videoCount: number;
  loginMask: boolean;
  hiddenSiblings: number; hiddenOverlays: number; softKept: number; pinned: boolean;
  restricted: boolean; restrictionText: string;
  calls: number;
}

/** 选主 <video> 的统一口径（v4.2.7）：优先正在解码推进的，再看面积 */
const PLAY_ACTIVE_VIDEO_JS = `(function(){try{var vs=document.querySelectorAll('video');`
  + `var e=null,bs=-1,ba=-1;for(var i=0;i<vs.length;i++){var v=vs[i];`
  + `var sc=(v.readyState>=2&&v.videoWidth>0&&!v.paused)?2:((v.readyState>=2||v.videoWidth>0)?1:0);`
  + `var r=v.getBoundingClientRect();var a=r.width*r.height||v.videoWidth*v.videoHeight||1;`
  + `if(sc>bs||(sc===bs&&a>ba)){bs=sc;ba=a;e=v;}}`
  + `if(!e)return false;var p=e.play();if(p&&p.catch)p.catch(function(){});return true;}catch(err){return false;}})()`;

/** 隔离脚本在页面里暴露的 API（对应 page-isolator.ts 的 `window.__SBX__`） */
interface IsolatorApi {
  isolate(): unknown;
  stats(): { hiddenSiblings: number; hiddenOverlays: number; pinned: boolean; hasVideo: boolean };
  qualities(): LiveQuality[];
  chooseQuality(list: Array<{ id: string; height: number; requiresLogin: boolean }>, loggedIn: boolean): { id: string } | null;
  autoUpgrade(loggedIn: boolean): { ok: boolean; qualityId: string; label: string; error?: string };
  setQuality(id: string): { ok: boolean; qualityId: string; label: string; error?: string };
  openQualityMenu(): boolean;
  status(): { videoWidth: number; videoHeight: number; muted: boolean; volume: number; qualityId: string; hasVideo: boolean };
  setVolume(v: number): number;
  unmute(): boolean;
}

/**
 * 主进程侧认定的"允许播放的布局上下文"。
 *
 * **全部是 DIP**。刻意不包含 scaleFactor —— 少一个参数就少一条乘错的路径。
 */
export interface EmbedLayoutContext {
  readonly contentWidth: number;
  readonly contentHeight: number;
  /** 右侧频道栏是否展开（展开时视图不许侵入它） */
  readonly railOpen: boolean;
  readonly fullscreen: boolean;
  /** 渲染层实时上报的侧栏宽度（DIP，240 或 76） */
  readonly sidebarWidth?: number;
}

export interface EmbedEngineOptions {
  readonly mainWindow: BrowserWindow;
  /** 隔离脚本编译产物路径（默认 dist/cctv/page-isolator.js） */
  readonly isolatorScriptPath?: string;
  /**
   * 双击专用 preload 路径（默认 `dist/preload/cctv-preload.js`）。
   * 与隔离脚本分开：隔离脚本是**页面里跑的** DOM 手术，preload 是
   * 沙箱里跑的 IPC 出口，两者生命周期与信任级别不同。
   */
  readonly preloadPath?: string;
  readonly log?: (msg: string) => void;
  /** 键位回调（由 StageCoordinator 注入） */
  readonly onKey?: (input: { key: string; type: string }) => void;
  /**
   * 画面双击回调（第四层输入收口）。来源有两条：
   *  · **主通道**：独立 preload 的 `ipcRenderer.send('cctv:dblclick')`；
   *  · **兜底**：隔离脚本的 console 哨兵。
   * 两者都转给 `StageCoordinator.actToggleFullscreen()`，重复由冷却吃掉。
   */
  readonly onDoubleClick?: () => void;
  /** 隔离脚本就绪回调（验收用；拿到完整 stats） */
  readonly onReady?: (info: {
    hasVideo: boolean; hiddenOverlays: number; hiddenSiblings: number; softKept: number;
    /** 央视服务端限播（时段/版权）；只报告事实，不做任何绕过 */
    restricted?: boolean;
    restrictionText?: string;
  }) => void;
  /**
   * 被重定向离开直播页时回调（真实落点 URL）。
   * 界面据此提示"央视把这个频道跳到了首页，请重试"——不再让用户对着首页发呆。
   */
  readonly onRedirected?: (landedUrl: string) => void;
}

export class EmbedEngine implements MediaEngine {
  readonly kind = 'embed' as const;

  private readonly main: BrowserWindow;
  private readonly log: (m: string) => void;
  private readonly opts: EmbedEngineOptions;
  /** 双击 preload 的绝对路径（构造时解析一次） */
  private readonly preloadPath: string;
  private view: WebContentsView | null = null;
  private loaded = false;
  private state: PlaybackState = {
    playing: false, paused: false, positionSec: 0, durationSec: 0,
    volume: mkVolume(100), muted: false, speed: 1,
    width: 0, height: 0, ready: false,
  };
  /** 当前频道 slug / 页面地址（切台/重载用） */
  private currentUrl = '';
  /** 音量（0~100 全工程统一） */
  private volume100 = 100;
  /** 静音盯防定时器 */
  private guardTimer: NodeJS.Timeout | null = null;
  private guardUntil = 0;
  /** 隔离脚本源码（只读一次盘） */
  private isolatorSource: string | null = null;
  /**
   * **当前文档的注入标记**。
   *
   * ⚠ 以前用 `webContents.id` 去重 —— 同一个 webContents 里 302 纠正后加载的
   * **第二个文档**永远不会再注入（id 没变），表现为"第一屏是干净的，纠正后就露出整张网页"。
   * 现在按"文档序号"递增，每次主框架提交导航都重置。
   */
  private docSeq = 0;
  private injectedDocSeq = -1;
  /** 黑底 CSS 注入过的文档序号（`&&` 语义：同一个文档只注一次） */
  private blackoutDocSeq = -1;
  /**
   * **黑底护罩 CSS key 集合**（`insertCSS` 的返回值）。
   *
   * ⚠⚠ 这是"央视有流（1280×720）却纯黑一片"的**真根因**：
   * 旧代码只 `insertCSS(...)` 没保存返回值，也**从没调过 `removeInsertedCSS`** ——
   * 那层 `body * { visibility: hidden !important }` 就一直留在文档里，
   * 把已经解码出画面的 `<video>` 也一起按死了。
   * 底部能读出 1280×720 恰恰证明流是好的、只是被 CSS 盖住。
   *
   * 还有第二个隐蔽点：`insertCSS` 的 `cssOrigin: 'user'` 产生的是**用户级**样式，
   * 而用户在 CSS 层叠里的优先级**高于页面内联样式** ——
   * 也就是说隔离脚本写的 `video{visibility:visible !important}` **赢不了它**。
   * 所以必须显式移除，光靠隔离脚本覆盖是没用的。
   *
   * **为什么要用 Set 而不是单个 key**（v4.0.4）：`insertCSS` 是**异步**的。
   * `liftBlackout()` 若在 promise 落地前跑完，`blackoutCssKey` 还是 null，
   * 老的实现直接 `return` 什么都不删；随后 promise resolve 又把这个 key
   * 写回去 → 护罩永久残留。现在**所有**世代都进 Set，
   * 异步回调里发现"已撤 / 文档已换代"就自己把自己 remove 掉。
   */
  private readonly blackoutKeys = new Set<string>();
  /** 这一代文档的护罩是否已撤（防重复 remove） */
  private blackoutRemoved = false;
  /** 保险丝定时器：等到视频有画面就强制撤护罩 */
  private blackoutFuse: NodeJS.Timeout | null = null;
  /** 起播时刻（ms）：用来判「10 秒仍无解码帧」（v4.1.0） */
  private loadedAtMs = 0;
  /** 上一轮读到的主 video currentTime：判进度是否停滞（v4.1.0 踢活用） */
  private lastCurTime: number | null = null;
  /** 已经上报过"无帧不可播"，避免每 1.5s 重复弹卡（v4.1.0） */
  private noFrameReported = false;
  /** 用户通过底栏暂停键主动暂停（v4.2.7）：此时绝不自动踢活/恢复 */
  private userPaused = false;
  /** 连续采样到纯黑帧的次数（v4.2.7 黑帧巡检） */
  private blackStreak = 0;
  /** 本代文档已尝试过恢复的次数 / 已弹过恢复失败卡 */
  private recoverTried = 0;
  private recoverCardShown = false;
  private disposed = false;
  /**
   * 主世界 Flash 伪装（CDP `addScriptToEvaluateOnNewDocument`）的注册 Promise。
   * `load()` 在 `loadURL` 之前必须 `await` 它，否则脚本会晚于文档提交送达，
   * 被 Chromium 静默丢弃（v3.2.0 真机实测）。
   */
  private flashKillReady: Promise<void> = Promise.resolve();
  /** 页面内隔离状态的低频同步定时器（见 `startStatsWatch`） */
  private statsTimer: NodeJS.Timeout | null = null;
  /**
   * **限播卡死的跨文档粘滞文本**（v3.2.0）。
   *
   * 为什么放在实例上而不是 `startStatsWatch` 的局部变量：
   * `injectAll` 在注入完那一刻**已经抓到**页面的限播文案
   * （日志实测 `限播=由于播出安排变更，暂不支持播放该时段内容`），
   * 但后续 1.5s 轮询可能正撞上页面自导航、返回 null/旧快照 → 判定丢失。
   * 让两条来源共用一个粘滞变量，证据不丢。
   * 只有"真的解码出画"才清（见 `startStatsWatch`）。
   */
  private restrictedLatch = '';
  /** 本次想加载的直播页地址（用于识别"被 302 踢出直播页"） */
  private expectedLiveUrl = '';
  /** 实际落点（诊断/界面提示用） */
  private lastLandedUrl = '';
  /** 已做过的跳转纠正次数（只纠一次，防无限循环） */
  private redirectRetries = 0;
  /** 被重定向回调（运行期注入，见 setRedirectHandler） */
  private redirectHandler: ((landedUrl: string) => void) | null = null;

  /** 布局上下文（由 StageCoordinator 每次摆位前更新） */
  private layoutCtx: EmbedLayoutContext = {
    contentWidth: 1280, contentHeight: 800, railOpen: true, fullscreen: false,
  };
  /** 当前是否已有一个"可信"的矩形（没有就把视图藏起来） */
  private hasValidRect = false;
  /** 视图最后一次设置的可见性（`WebContentsView` 没有 getter，只能自己记账） */
  private viewVisible = false;
  /** 上次因为"没有可信矩形"而隐藏的日志只打一次（避免刷屏） */
  private warnedNoRect = false;

  constructor(opts: EmbedEngineOptions) {
    this.opts = opts;
    this.main = opts.mainWindow;
    this.log = opts.log ?? (() => { /* silent */ });
    /**
     * preload 路径默认值：`dist/main/cctv/` → `dist/preload/cctv-preload.js`。
     * 与 `hud-window.ts` 用的是同一套相对路径口径（`__dirname/../../preload`）。
     */
    this.preloadPath = opts.preloadPath ?? join(__dirname, '..', '..', 'preload', 'cctv-preload.js');
  }

  /* ============================================================
     生命周期
     ============================================================ */

  async start(): Promise<{ ok: boolean; version: string; reason?: string }> {
    /**
     * ⚠ **这里绝不能因为 `disposed` 就永久拒绝启动**。
     *
     * `dispose()` 是"这一轮播放结束、把视图彻底销毁"，不是"引擎报废"。
     * 用户从直播页切到别的页面会触发 `live:stop → setEngine(null) → dispose()`，
     * 再切回直播页点频道时必须能重新建视图 ——
     * 早期版本在这里写了 `if (this.disposed) return {ok:false}`，
     * 结果是"切走一次就再也出不了画面"（只有重启软件才行）。
     * 现在把 `disposed` 复位，表示"重新武装"。
     */
    if (this.disposed) {
      this.disposed = false;
      this.log('[embed] 引擎从已销毁状态重新启用');
    }
    if (this.view && !this.view.webContents.isDestroyed()) {
      return { ok: true, version: 'embed' };
    }
    const v = new WebContentsView({
      webPreferences: {
        partition: CCTV_PARTITION,
        /**
         * ⚠ **`contextIsolation` 必须是 `false`**（v3.2.0 真机实锤）。
         *
         * 央视把 `window.isFlashPlayer` 判成 true 就走 Flash 分支、永不初始化
         * MSE（`readyState=0 / videoWidth=0`，m3u8 200 但分片不拉），
         * 界面显示「由于播出安排变更，暂不支持播放该时段内容」。
         * 唯一办法是在**页面任何脚本之前**把它改成 false。
         *
         * 逐条排除过的方案：
         *  · `contextIsolation: true` 下的 preload → 改的是**隔离世界**的
         *    `globalThis`，页面脚本读到的仍是 true（实测 `isFlashPlayer:true`
         *    而 preload 里的 `__sbxFlashKilled` 在页面世界根本看不到）；
         *  · `webContents.debugger` + `Page.addScriptToEvaluateOnNewDocument`
         *    → 注册返回成功、日志也打出来了，但脚本**从不执行**
         *    （`__CDP_TEST__` 在页面里始终 undefined，本机 Electron 33 实测）；
         *  · 主进程 `executeJavaScript` → 时机太晚，分支早已选完。
         *
         * 所以关掉隔离，让 preload 与页面共享同一个 `window`。
         * 安全性上可接受：这个视图只加载 `tv.cctv.com`（`nodeIntegration:false`
         * + `sandbox:true` 仍然生效），preload 只用 `ipcRenderer` 发双击事件，
         * 不向页面暴露任何 Node 能力（`__dirname`/`require` 都不挂到 window）。
         */
        contextIsolation: false,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,       // 不能被后台节流（会影响播放器时钟）
        autoplayPolicy: 'no-user-gesture-required',
        /**
         * **独立 preload 专管双击 + Flash 伪装**（见 `cctv-preload.ts` 顶部说明）。
         *
         * 不能靠注入脚本里的 `console.log` 哨兵：官网脚本会重写 console、
         * 吞 dblclick，且播放器对 mousedown 调 preventDefault 时
         * Chromium 根本不合成 dblclick —— 三条都实测过。
         * preload 里的 `ipcRenderer` 页面脚本拿不到，最稳。
         */
        preload: this.preloadPath,
      },
    });
    v.setBackgroundColor('#000000');
    /**
     * **先藏起来**：新视图的默认 bounds 是 (0,0,0,0)，但这不代表安全 ——
     * 一旦有人（或某次 resize 回调）用旧矩形 `setBounds` 一次，它就会盖住界面。
     * 只有拿到"可信的舞台矩形"才 `setVisible(true)`。
     */
    this.setViewVisible(v, false);
    this.view = v;
    this.main.contentView.addChildView(v);

    const wc = v.webContents;
    /**
     * **必须覆盖 UA**：央视看到 `Electron/33.x` 就不挂播放器并把 `/live/xxx/`
     * 302 到门户首页（用户实测：看到的是《乌蒙深处》Banner 和网站导航栏）。
     * 设成同版本的干净桌面 Chrome UA 后，官网会正常走直播页分支。
     */
    try {
      wc.setUserAgent(CCTV_CHROME_UA);
      this.log('[embed] UA 已设为桌面 Chrome（去掉 Electron 特征）');
    } catch (e) {
      this.log('[embed] 设 UA 失败：' + (e instanceof Error ? e.message : String(e)));
    }
    wc.setAudioMuted(false);
    /**
     * **Flash 探测禁用：preload 的版本在 `contextIsolation` 下无效**（v3.2.0 真机实测）。
     *
     * 现场证据（`tmp/probe32/report.json`）：
     * ```
     * isFlashPlayer: true      ← 页面脚本看到的仍是 true
     * flashKilled: false       ← preload 里写的哨兵，页面世界看不到
     * readyState: 0  networkState: 0  videoWidth: 0
     * m3u8 → 200，但所有 .ts 分片状态 0（分片在下、播放器不解）
     * ```
     *
     * 根因：`contextIsolation: true` 时 preload 跑在**隔离世界**，
     * 它改的 `globalThis.isFlashPlayer` 只在隔离世界里是 false，
     * 页面自己的脚本读到的还是 `true` → 走 Flash 分支 → 永不初始化 MSE。
     *
     * 唯一能在**主世界、且早于页面任何脚本**生效的通道是 CDP：
     * `Page.addScriptToEvaluateOnNewDocument`。这里在首次 `loadURL` 之前注册，
     * 每次新文档都会先跑这段再跑页面 JS。
     */
    this.installMainWorldFlashKill(wc);

    /* ---------------- 文档序号：每次主框架提交导航就换一"代" ---------------- */
    wc.on('did-start-navigation', (details) => {
      if (!details.isMainFrame || details.isSameDocument) return;
      this.docSeq++;
      this.injectedDocSeq = -1;
      this.blackoutDocSeq = -1;
      this.loadedAtMs = 0;
      this.lastCurTime = null;
      this.noFrameReported = false;
      this.blackStreak = 0;
      this.recoverTried = 0;
      this.recoverCardShown = false;
      this.userPaused = false;
      /**
       * 这一代文档刚起步：先把手上的黑底 CSS 打进去。
       * Chromium 会在提交时清掉旧文档的 `insertCSS`，所以真正的兜底在下面
       * `dom-ready` / `did-finish-load` 两处，这里只是把"最早能黑"的窗口抓住。
       */
      this.injectBlackoutCss('did-start-navigation');
    });

    // 键位透传（全屏时焦点在视图里，Esc 必须能出去）
    wc.on('before-input-event', (event, input) => {
      const key = input.key;
      const interesting = key === 'Escape' || key === ' ' || key === 'f' || key === 'F'
        || key === 'm' || key === 'M' || key.startsWith('Arrow');
      if (!interesting) return;
      // 不 preventDefault：让页面也能收到（某些播放器自己处理空格暂停）
      try { this.opts.onKey?.({ key, type: input.type }); } catch { /* */ }
      event.preventDefault?.();
    });

    /**
     * **画面双击 → 全屏**（第四层输入收口）。
     *
     * 主通道是独立 preload（`cctv-preload.ts`）里的 `ipcRenderer.send('cctv:dblclick')`：
     * preload 与页面脚本隔离，官网重写 `console`、吞 `dblclick`、
     * 对 `mousedown` 调 `preventDefault` 都影响不到它。
     *
     * ⚠ `ipcMain.on` 在**构造函数里只注册一次**（这里不注册）：
     * 引擎会随切页反复 `dispose()` / `start()`，每次 start 都注册一遍
     * 会让一次双击触发 N 次。
     *
     * 下面保留 console 哨兵作为**最后兜底**：万一 preload 因路径问题没挂载
     * （打包布局变化），隔离脚本的哨兵仍能救回双击。两者都指向同一个
     * `actToggleFullscreen()`，重复触发由主进程的跨层冷却吃掉。
     */
    wc.on('console-message', (_e, _level, message) => {
      if (message !== '__SBX_DBLCLICK__') return;
      try { this.opts.onDoubleClick?.(); } catch { /* */ }
    });

    /**
     * **注入时机（本轮事故的关键修复点）**。
     *
     * `dom-ready`：DOM 建好，隔离脚本可以跑（也才能拿到 `<video>`）。
     * `did-finish-load`：播放器/浮层常在 load 之后才插入 → 必须再跑一遍 `isolate()`。
     * `did-frame-finish-load`：真实央视页把 `<video>` 放在 iframe 里的情况，
     *   主框架注入碰不到子帧，必须逐帧注入。
     */
    wc.on('dom-ready', () => { void this.injectAll('dom-ready', { includeFrames: false }); });
    wc.on('did-finish-load', () => { void this.injectAll('did-finish-load', { includeFrames: true }); });
    wc.on('did-frame-finish-load', (_e, isMainFrame) => {
      if (isMainFrame) return;             // 主框架由上面两处覆盖
      void this.injectAll('did-frame-finish-load', { includeFrames: true });
    });

    /**
     * **黑底先行**：即便隔离脚本因为任何原因没跑起来，用户最多看到一块纯黑 ——
     * **绝不会露出整张网页**。三处都注，是因为 `insertCSS` 的生命周期跟着文档走。
     */
    wc.on('did-start-loading', () => { this.injectBlackoutCss('did-start-loading'); });

    /**
     * **跳转纠正**：监听所有导航类事件。
     *
     * 央视一旦把 `/live/cctv1/` 302 到门户首页（`https://tv.cctv.com/`），
     * 这里就能立刻发现，并把"真实落点"记进日志 + 回调出去（界面可提示），
     * 同时**重新加载原始直播页**（一次为限，防止无限循环）。
     */
    const onNavigated = (why: string, url: string): void => {
      if (!url || !/^https?:/i.test(url)) return;
      this.lastLandedUrl = url;
      const want = this.expectedLiveUrl;
      if (!want) return;
      // 只有"本想看直播页，却落到了别的路径"才算被踢
      const wantedLive = CCTV_LIVE_PATH_RE.test(want);
      if (!wantedLive) return;
      if (CCTV_LIVE_PATH_RE.test(url)) return;
      this.log(`[embed] ⚠ 被重定向离开直播页（${why}）：${url.slice(0, 140)}`);
      if (this.redirectRetries >= 1) {
        this.log('[embed] 已经纠正过一次，不再重试（避免无限循环）');
        try { this.opts.onRedirected?.(url); } catch { /* */ }
        try { this.redirectHandler?.(url); } catch { /* */ }
        return;
      }
      this.redirectRetries++;
      this.log('[embed] 自动纠正：重新加载原始直播页（新文档会重新注入护罩与隔离脚本）');
      try { void wc.loadURL(want); } catch { /* */ }
    };
    wc.on('did-navigate', (_e, url) => onNavigated('did-navigate', url));
    wc.on('did-redirect-navigation', (_e, url) => onNavigated('did-redirect-navigation', url));
    wc.on('did-navigate-in-page', (_e, url) => onNavigated('did-navigate-in-page', url));

    this.log('[embed] WebContentsView 已创建（初始不可见，等可信矩形）');
    return { ok: true, version: 'embed' };
  }

  /** 加载一个频道页面 */
  async load(opts: LoadOptions): Promise<LoadResult> {
    const s = await this.start();
    if (!s.ok) return { ok: false, error: s.reason ?? '内嵌引擎起不来' };
    const v = this.view;
    if (!v) return { ok: false, error: '内嵌视图不存在' };
    const url = String(opts.url || '').trim();
    if (!/^https?:\/\//i.test(url)) return { ok: false, error: `不支持的地址：${url.slice(0, 60)}` };

    this.currentUrl = url;
    this.loaded = false;
    /** 重置「无帧告警 / 停滞踢活」的计时基线（v4.1.0，换台必须重来） */
    this.loadedAtMs = 0;
    this.lastCurTime = null;
    this.noFrameReported = false;
    this.blackStreak = 0;
    this.recoverTried = 0;
    this.recoverCardShown = false;
    this.userPaused = false;
    /** 重置跳转纠正计数（换台是新的加载，允许重新纠正一次） */
    this.expectedLiveUrl = url;
    this.lastLandedUrl = '';
    this.redirectRetries = 0;
    this.injectedDocSeq = -1;
    this.blackoutDocSeq = -1;
    /**
     * **换台必须清粘滞**：`restrictedLatch` 是"当前这个文档不可播"的证据，
     * 留着会让下一个台（比如能播的 CCTV-2）一上来就被判成限播 ——
     * 顺延逻辑会误以为它也播不了，继续往后跳。
     */
    this.restrictedLatch = '';
    /**
     * **不再在这里注入黑底**（v4.0.4）。
     *
     * 旧实现会 `injectBlackoutCss('before-load')`，但目标文档马上要被
     * `loadURL` 换掉，这份异步 `insertCSS` 的 key 会悬在**旧文档**上：
     * resolve 时 `this.view` 没变、`blackoutRemoved` 已被新一轮重置为 false，
     * 于是被写进 Set —— 变成了删不掉的孤儿护罩（正是"有流却纯黑"的帮凶）。
     * 统一只在 `did-start-navigation` 注一次即可（Chromium 在文档提交时
     * 会自动清掉旧文档的 insertCSS）。这里只需把代数重置 + 清空 key 集合。
     */
    const oldView = this.view;
    if (oldView && !oldView.webContents.isDestroyed()) {
      const stale = [...this.blackoutKeys];
      this.blackoutKeys.clear();
      for (const k of stale) {
        void oldView.webContents.removeInsertedCSS(k).catch(() => { /* 旧文档已卸载 */ });
      }
    }
    /**
     * **等主世界 Flash 伪装注册完成再导航**（v3.2.0 关键顺序）。
     * 抢跑一次的代价是：脚本被静默丢弃 → 页面走 Flash 分支 → CCTV 永久黑屏。
     * 最多等 1.5 秒（正常情况下 enable 在 10ms 级完成），绝不把起播卡死。
     */
    try { await Promise.race([this.flashKillReady, new Promise<void>((r) => setTimeout(r, 1500))]); } catch { /* */ }
    /**
     * **先中止上一轮导航**（v3.2.0 真机日志里的监听器泄漏）。
     *
     * 换台时会复用同一个 `WebContentsView`。直播页长时间停在 loading 态，
     * `loadURL()` 内部挂的 `did-stop-loading` 监听（返回 Promise 用的）
     * 迟迟等不到事件 → 每换一台就积一个。实测连换 11 次后
     * `MaxListenersExceededWarning` 就出现在日志里。
     * 先 `stop()` 让上一轮导航正常收尾（触发 did-stop-loading），监听随即释放。
     */
    try { v.webContents.stop(); } catch { /* 没有在途导航 */ }
    try {
      /**
       * **不再死等整张门户页**（v4.1.0 切台提速）。
       *
       * 旧实现 `await loadURL()` —— 那要等**所有外链广告**都 `did-finish-load`
       * 才 resolve，央视首页几十个广告位，实测能拖 3~8 秒。用户连点三台时
       * 每台都要走满这段，体感就是"点了没反应"。
       *
       * 现在：`loadURL` 照常发起（不 await），竞速等三种信号任一个：
       *   · `did-commit-navigation`（文档提交，页面骨架已在）
       *   · `dom-ready`（DOM 可操作）
       *   · 1.5 秒兜底超时
       * 谁先到就立刻返回 `ok`，让 UI 切台并显示缓冲态；隔离脚本、
       * 黑罩与出画继续在后台事件流里完成（它们本来就不依赖这个返回值）。
       */
      const committed = new Promise<void>((resolve) => {
        const wc2 = v.webContents;
        let done = false;
        const finish = (): void => {
          if (done) return;
          done = true;
          /** `did-frame-finish-load` 带 isMainFrame 判定 = 主框架文档已就绪 */
          try { wc2.off('dom-ready', finish as never); } catch { /* */ }
          try { wc2.off('did-navigate', finish as never); } catch { /* */ }
          resolve();
        };
        wc2.once('did-navigate', finish);
        wc2.once('dom-ready', finish);
        setTimeout(finish, 1500).unref?.();
      });
      /** 导航失败要能感知：单独挂一个 error 监听给 loadURL 的 promise */
      const navPromise = v.webContents.loadURL(url).catch(() => undefined);
      await Promise.race([committed, navPromise]);
      this.loaded = true;
      this.state = {
        ...this.state, playing: true, ready: true, paused: false,
        positionSec: 0, durationSec: 0, // 直播没有时长
      };
      this.applyVolume();
      this.startUnmuteGuard();
      // 导航后立刻再注一次（事件偶发早于 listener 注册）
      void this.injectAll('after-load', { includeFrames: true });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: `央视页面加载失败：${e instanceof Error ? e.message : String(e)}` };
    }
  }

  /** 停止（静音 → stop → 隐藏并移除视图；不 destroy，留给 dispose） */
  async stop(): Promise<void> {
    this.stopUnmuteGuard();
    this.stopBlackoutFuse();
    this.state = { ...this.state, playing: false, ready: false, positionSec: 0, durationSec: 0 };
    const v = this.view;
    if (!v) return;
    try { v.webContents.setAudioMuted(true); } catch { /* */ }
    try { v.webContents.stop(); } catch { /* */ }
    /** 先藏再摘：只 remove 不隐藏，某些合成路径下还会留下一帧残影 */
    this.setViewVisible(v, false);
    this.hasValidRect = false;
    try { this.main.contentView.removeChildView(v); } catch { /* */ }
  }

  /**
   * 彻底释放。
   *
   * **必须 close（destroy）**：只 removeChildView 的话，央视页面还在后台跑解码和动画，
   * 任务管理器里能看到一个核被吃掉、还有声音。
   */
  async dispose(): Promise<void> {
    this.disposed = true;
    this.stopUnmuteGuard();
    if (this.statsTimer) { clearInterval(this.statsTimer); this.statsTimer = null; }
    const v = this.view;
    this.view = null;
    this.hasValidRect = false;
    this.warnedNoRect = false;
    if (!v) return;
    this.setViewVisible(v, false);
    try { v.webContents.setAudioMuted(true); } catch { /* */ }
    /**
     * **必须先 detach debugger**（v3.2.0）：CDP 附挂是进程级独占的，
     * 不 detach 就销毁 webContents，下一轮 `start()` 建新视图后
     * 再 `attach()` 会报 "Another debugger is already attached"，
     * Flash 伪装静默失效 → CCTV 又变黑屏（正是本轮要根治的症状）。
     */
    try { if (v.webContents.debugger.isAttached()) v.webContents.debugger.detach(); } catch { /* */ }
    try { v.webContents.stop(); } catch { /* */ }
    try { this.main.contentView.removeChildView(v); } catch { /* */ }
    try { if (!v.webContents.isDestroyed()) v.webContents.close(); } catch { /* */ }
  }

  /* ============================================================
     几何（DipRect → 边界护栏 → view.setBounds）
     ============================================================ */

  /** 由 StageCoordinator 在每次摆位前更新（内容区尺寸 / 频道栏 / 全屏态） */
  setLayoutContext(ctx: EmbedLayoutContext): void {
    this.layoutCtx = ctx;
  }

  /**
   * 设置视图矩形。
   *
   * ⚠ 入参是 **`DipRect`**（主窗口内容区逻辑像素），**绝不做任何 scaleFactor 换算**
   * —— 换算就是旧项目那个"全屏后画面缩在左上角"的 bug。
   *
   * 但"不做换算"不等于"照单全收"：本轮事故里渲染层给出的矩形是 `(0,0)` 整窗，
   * 于是视图把左侧导航、顶栏、右侧频道栏全盖住了。这里用 `clampEmbedRect`
   * 做**最后一道硬防御**：越界就裁，裁不出可用空间就隐藏视图。
   */
  setBounds(rect: DipRect): void {
    const v = this.view;
    if (!v) return;
    const ctx = this.layoutCtx;
    const r = clampEmbedRect({
      rect,
      contentWidth: ctx.contentWidth,
      contentHeight: ctx.contentHeight,
      railOpen: ctx.railOpen,
      fullscreen: ctx.fullscreen,
      sidebarWidth: ctx.sidebarWidth,
    });
    if (!r.rect) {
      /**
       * 拿不到可用矩形 → **藏起来**，而不是退回整窗。
       * 恢复成整窗正是"侧边栏点不动"的直接成因。
       */
      this.hasValidRect = false;
      this.setViewVisible(v, false);
      if (!this.warnedNoRect) {
        this.warnedNoRect = true;
        this.log(`[embed] 舞台矩形不可用（${r.reason}），视图保持隐藏：`
          + `${Math.round(rect.left)},${Math.round(rect.top)} `
          + `${Math.round(rect.width)}x${Math.round(rect.height)}`);
      }
      return;
    }
    if (r.clamped) {
      // 只在"确实发生了裁剪"时打日志；正常 resize 不该刷屏
      this.log(`[embed] 舞台矩形已被裁进安全区（${r.reason}）→ `
        + `${r.rect.left},${r.rect.top} ${r.rect.width}x${r.rect.height}`);
    }
    try {
      v.setBounds({
        x: Math.round(r.rect.left),
        y: Math.round(r.rect.top),
        width: Math.max(1, Math.round(r.rect.width)),
        height: Math.max(1, Math.round(r.rect.height)),
      });
      if (!this.hasValidRect) {
        this.hasValidRect = true;
        this.warnedNoRect = false;
        this.log(`[embed] 视图就位：${r.rect.left},${r.rect.top} ${r.rect.width}x${r.rect.height}`
          + `（侧栏 ${CHROME_DIP.sidebarW} / 顶栏 ${CHROME_DIP.topbarH} / 底栏 ${CHROME_DIP.bottomBarH}）`);
      }
      this.setViewVisible(v, true);
    } catch (e) {
      this.log('[embed] setBounds 失败：' + (e instanceof Error ? e.message : String(e)));
      return;
    }
    this.notifyResize();
  }

  /** 只隐藏，不改 bounds（离开直播页时用：立刻让出鼠标，避免残留拦截） */
  hideView(): void {
    const v = this.view;
    if (!v) return;
    this.setViewVisible(v, false);
    this.hasValidRect = false;
  }

  /**
   * 当前内嵌视图的 `webContents`（没有视图时 null）。
   *
   * `cctv:dblclick` 的发送方校验用：只认这个视图发来的 IPC。
   */
  webContents(): Electron.WebContents | null {
    const v = this.view;
    if (!v || v.webContents.isDestroyed()) return null;
    return v.webContents;
  }

  /** 诊断：视图当前是否真的可见（真机排查"点了没反应"要能区分"盖住了"和"没挂载"） */
  isViewVisible(): boolean {
    /**
     * `WebContentsView` 在 Electron 33 的类型里只有 `setVisible`，没有 `getVisible`，
     * 所以可见性以"我们最后一次设的值"为准（`viewVisible`）。
     */
    return !!this.view && this.viewVisible && !this.view.webContents.isDestroyed();
  }

  /**
   * 诊断：视图**实际生效**的矩形（DIP）。
   *
   * 这是"点不到侧边栏"这类问题的唯一硬证据来源：验收断言
   * `left ≥ 76` / `top ≥ 56` / `right ≤ 内容区-频道栏` / `bottom ≤ 内容区-底栏`。
   * 没有它就只能靠截图肉眼看，而肉眼看不住 76px 这种小偏差。
   */
  viewBounds(): { x: number; y: number; width: number; height: number } | null {
    const v = this.view;
    if (!v) return null;
    try {
      const b = v.getBounds();
      return { x: b.x, y: b.y, width: b.width, height: b.height };
    } catch {
      return null;
    }
  }

  /**
   * 统一的可见性设置点（顺便记账）。
   *
   * `WebContentsView` 只有 `setVisible`、没有 `getVisible`，所以要自己记住最后的值 ——
   * 诊断接口 `isViewVisible()` 依赖它来区分"视图把界面盖住了"和"视图压根没挂载"。
   */
  private setViewVisible(v: WebContentsView, visible: boolean): void {
    this.viewVisible = visible;
    try { v.setVisible(visible); } catch { /* 老版本/异常时只保留记账，便于排障 */ }
  }

  /**
   * 尺寸变更后通知页面（官网播放器会锁死旧尺寸）。
   *
   * 三次触发：立即、双 rAF、250ms 兜底。
   * 只发一次不够 —— 实测播放器在拿到第一次 resize 时还没重新布局完，
   * 读到的仍是旧尺寸；双 rAF 让它在布局后重新读一次，250ms 兜住慢路径。
   */
  private notifyResize(): void {
    const v = this.view;
    if (!v || v.webContents.isDestroyed()) return;
    const js = 'try{window.dispatchEvent(new Event("resize"));}catch(e){}';
    void v.webContents.executeJavaScript(js, true).catch(() => { /* */ });
    void v.webContents.executeJavaScript(
      'requestAnimationFrame(()=>requestAnimationFrame(()=>{try{window.dispatchEvent(new Event("resize"))}catch(e){}}))', true,
    ).catch(() => { /* */ });
    setTimeout(() => {
      const vv = this.view;
      if (!vv || vv.webContents.isDestroyed()) return;
      void vv.webContents.executeJavaScript(js, true).catch(() => { /* */ });
    }, 250);
  }

  /* ============================================================
     隔离脚本 / 黑底护罩 注入
     ============================================================ */

  /**
   * 注入"只许黑底"的 CSS（每个文档一次）。
   *
   * ⚠ **保存返回值**（`blackoutCssKey`）—— 这是能撤掉护罩的前提。
   * 也**不能用 `cssOrigin: 'user'`**：用户级样式在层叠里压过页面内联样式，
   * 隔离脚本那些 `visibility:visible !important` 会输给它，
   * 结果就是"隔离成功、画面全黑"。用默认的 `author` 级即可，
   * 反正我们会显式移除它。
   */
  /**
   * **在主世界、文档最早期禁用 Flash 探测**（v3.2.0）。
   *
   * 为什么必须走 CDP：`contextIsolation: true` 时 preload 改的 `globalThis`
   * 只在隔离世界可见；`executeJavaScript` 又太晚（页面分支已选完）。
   * `debugger` 附上后 `Page.addScriptToEvaluateOnNewDocument` 能让这段
   * 代码在**每个新文档的页面脚本之前**、在**主世界**执行。
   *
   * 内容与 preload 里那段保持一致（那边保留作双保险：某些 Chromium 版本
   * 对沙箱 preload 的隔离世界仍有旧行为），但真正的效果来自这里。
   */
  private installMainWorldFlashKill(wc: Electron.WebContents): void {
    const SRC = `(() => {
      try {
        try {
          Object.defineProperty(navigator, 'mimeTypes', {
            get: function () { return { length: 0, item: function () { return null; }, namedItem: function () { return null; } }; },
            configurable: true
          });
        } catch (e) {}
        try {
          Object.defineProperty(navigator, 'plugins', {
            get: function () { return { length: 0, item: function () { return null; }, namedItem: function () { return null; } }; },
            configurable: true
          });
        } catch (e) {}
        var names = ['isFlashPlayer', 'isFlashPlayerForLive', 'hasFlashPlayer', 'hasFlash'];
        for (var i = 0; i < names.length; i++) {
          try {
            Object.defineProperty(window, names[i], {
              get: function () { return false; },
              set: function () {},
              configurable: true
            });
          } catch (e) {}
        }
        window.__sbxFlashKilled = true;
        window.__SBX_FLASH_GUARD__ = true;
      } catch (e) {}
    })();`;
    try {
      const dbg = wc.debugger;
      if (!dbg.isAttached()) dbg.attach('1.3');
      /**
       * ⚠ **必须严格串行 await**（v3.2.0 真机踩到）。
       *
       * 第一版写成 `void sendCommand('Page.enable')` + `void sendCommand('addScript…')`
       * 并发发出，日志显示"已注册"但页面里 `__sbxFlashKilled` 始终不存在 ——
       * `addScriptToEvaluateOnNewDocument` 在 `Page.enable` 生效前送达时
       * Chromium 会**静默丢弃**（仍返回成功），脚本永远不执行。
       * 现在先 await enable，再 await addScript；并把 Promise 存起来，
       * 让 `load()` 在 `loadURL` 前 `await` 它，绝不抢跑。
       */
      this.flashKillReady = (async () => {
        try {
          await dbg.sendCommand('Page.enable');
          await dbg.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: SRC });
          this.log('[embed] 主世界 Flash 伪装已注册（CDP，Page.enable 已确认）');
        } catch (e) {
          this.log('[embed] 主世界 Flash 伪装注册失败：' + (e instanceof Error ? e.message : String(e)));
        }
      })();
    } catch (e) {
      this.log('[embed] debugger 附挂失败（Flash 伪装退化到 preload）：' + (e instanceof Error ? e.message : String(e)));
      this.flashKillReady = Promise.resolve();
    }
  }

  /**
   * **低频同步页面内的隔离状态**（v3.2.0）。
   *
   * 为什么必须：`injectAll` 只在导航/复检时跑；页面里的 "静默卡死/限播"
   * 判定由它自己的 2.5s 心跳更新到 `lastStats`，不主动读就永远拿不到。
   * 真机症状：页面内 `__SBX__.stats().restricted === true`，而主进程
   * `live:embedDiag().restricted === false` —— 状态卡永远不出现。
   */
  private startStatsWatch(): void {
    if (this.statsTimer) return;
    let lastKey = '';
    /**
     * **每次轮询都从实例变量起算**（v3.2.0）。
     *
     * `injectAll` 会写 `this.restrictedLatch`，而这里原来用局部副本
     * `latchedText`，两边不同步 → 注入时抓到的证据对轮询不可见。
     * 现在只把 `restrictedLatch` 当唯一真值，`latchedText` 只是本轮读到的快照。
     *
     * 真机症状（v3.2.0 复测）：页面内 `__SBX__.stats().restricted === true`
     * 连续 40 秒，而 `live:embedDiag().restricted` 全程 false ——
     * 轮询恰好每次都撞在旧/空快照上，限播判定整段丢失，
     * 自动顺延与状态卡都不触发，用户对着黑屏。
     */
    this.statsTimer = setInterval(() => {
      const v = this.view;
      if (!v || v.webContents.isDestroyed()) return;
      /** ⚠ 记下代次：换台后旧文档的在途回调不能把粘滞写回来 */
      const seq = this.docSeq;
      void this.callIsolator<{
        hiddenSiblings: number; hiddenOverlays: number; softKept: number; pinned: boolean; hasVideo: boolean;
        restricted?: boolean; restrictionText?: string;
        videoWidth: number; paused: boolean; currentTime: number; readyState: number; loginMask: boolean;
      }>('snapshot').then(async (s) => {
        if (!s) return;
        if (seq !== this.docSeq) return;
        if (s.restricted && s.restrictionText) {
          this.restrictedLatch = s.restrictionText;
        }
        /**
         * **只有"真的在播"才清锁**（v3.2.0 最终口径）。
         *
         * 之前用"连续两次 hasVideo && !restricted"清锁是错的：
         * 央视页面二次导航后隔离脚本的新文档里 `restricted` 立刻是 false、
         * `hasVideo` 是 true（video 元素在，只是没数据），两轮就清锁了 ——
         * 于是 `restricted` 又是 false。必须要求**有解码数据**。
         */
        if (this.restrictedLatch) {
          const st = s.hasVideo && s.videoWidth > 0 && (s.readyState>=2) && s.currentTime > 0.5;
          if (st === true) this.restrictedLatch = '';
        }
        const latchedText = this.restrictedLatch;
        const restricted = !!s.restricted || !!latchedText;
        const text = s.restrictionText || latchedText;
        const key = [
          s.hiddenSiblings, s.hiddenOverlays, s.softKept, s.hasVideo ? 1 : 0,
          restricted ? 1 : 0, text ?? '',
        ].join('|');
        if (key !== lastKey) {
          lastKey = key;
          this.opts.onReady?.({
            hasVideo: !!s.hasVideo,
            hiddenOverlays: s.hiddenOverlays ?? 0,
            hiddenSiblings: s.hiddenSiblings ?? 0,
            softKept: s.softKept ?? 0,
            restricted,
            ...(text ? { restrictionText: text } : {}),
          });
        }

        /**
         * **卡死踢活 + 黑帧巡检**（v4.2.7：彻底移出 lastKey 早退之外，每 1.5s 必跑）。
         * 旧版放在 `if (key === lastKey) return;` 后面，状态不变时整段是死代码。
         */
        if (!this.loadedAtMs) this.loadedAtMs = Date.now();
        try {
          const prevCur = this.lastCurTime;
          const advancing = prevCur !== null && s.currentTime > prevCur + 0.05;
          /** ① 踢活：只有不是用户主动暂停时才自动 play() */
          if (s.hasVideo && s.videoWidth > 0) {
            const stuck = !!s.paused || (prevCur !== null && Math.abs(s.currentTime - prevCur) < 0.05);
            if (!this.userPaused && stuck) {
              const v2 = this.view;
              if (v2 && !v2.webContents.isDestroyed()) {
                await v2.webContents.executeJavaScript(PLAY_ACTIVE_VIDEO_JS, true).catch(() => { /* */ });
                this.log('[embed] 踢活：检测到暂停/进度停滞，已重新 play()');
              }
            }
            this.lastCurTime = s.currentTime;
          }
          /** ② 黑帧采样：连续 3 轮纯黑且进度不推进 → 视为画面异常 */
          const fr = s.hasVideo && s.videoWidth > 0
            ? await this.callIsolator<{ ok: boolean; nonBlackRatio: number }>('probeFrame')
            : null;
          if (fr && fr.ok) {
            if (fr.nonBlackRatio < 0.01) this.blackStreak++;
            else this.blackStreak = 0;
          }
          const ms = Date.now() - this.loadedAtMs;
          const zeroStuck = s.hasVideo && s.videoWidth > 0 && !s.paused && s.currentTime < 0.05 && ms > 8000 && !advancing;
          const blackStuck = this.blackStreak >= 3 && !advancing;
          if (s.hasVideo && s.videoWidth > 0 && advancing && this.blackStreak === 0) {
            this.recoverTried = 0;
            this.recoverCardShown = false;
          }
          if (!this.userPaused && (zeroStuck || blackStuck)) {
            if (this.recoverTried < 1) {
              this.recoverTried++;
              this.blackStreak = 0;
              this.log(`[embed] 画面异常（${zeroStuck ? '8s 进度停在 0' : '连续纯黑帧'}）→ 切回免登录画质并重播`);
              await this.autoUpgradeQuality(false).catch(() => null);
              const v3 = this.view;
              if (v3 && !v3.webContents.isDestroyed()) {
                await v3.webContents.executeJavaScript(PLAY_ACTIVE_VIDEO_JS, true).catch(() => { /* */ });
              }
            } else if (!this.recoverCardShown) {
              this.recoverCardShown = true;
              this.log('[embed] 画面仍未恢复 → 弹出状态卡');
              this.opts.onReady?.({
                hasVideo: true,
                hiddenOverlays: s.hiddenOverlays ?? 0,
                hiddenSiblings: s.hiddenSiblings ?? 0,
                softKept: s.softKept ?? 0,
                restricted: true,
                restrictionText: '当前频道画面无法恢复（持续黑屏或进度停滞），请切台重试或登录央视账号',
              });
            }
          }
          /** ③ 10 秒仍无解码帧 → 白话状态卡 */
          if (!s.hasVideo && ms > 10000 && !this.noFrameReported) {
            this.noFrameReported = true;
            this.log(`[embed] ${Math.round(ms / 1000)}s 仍无解码帧 → 上报不可播`);
            this.opts.onReady?.({
              hasVideo: false,
              hiddenOverlays: s.hiddenOverlays ?? 0,
              hiddenSiblings: s.hiddenSiblings ?? 0,
              softKept: s.softKept ?? 0,
              restricted: true,
              restrictionText: '当前频道需要登录央视账号，或这个时段暂不可播',
            });
          }
        } catch { /* 导航中 */ }
      }).catch(() => { /* 视图正在销毁 */ });
      /**
       * **状态守卫兜底**（v4.0.4）—— 每轮只在需要时才发请求。
       *
       * 只要 video 已经有解码数据（`videoWidth > 0 || readyState >= 2`），
       * 而这一代还没撤干净（`!blackoutRemoved || blackoutKeys.size > 0`），
       * 立刻强制撤护罩 —— 不依赖隔离脚本上报、不依赖保险丝还在跑。
       * **护罩已撤时这一轮直接早退，不产生任何 IPC 往返**（v4.1.0 降开销）。
       */
      if (!this.blackoutRemoved || this.blackoutKeys.size > 0) {
        void (async () => {
          const v1 = this.view;
          if (!v1 || v1.webContents.isDestroyed()) return;
          try {
            const live = await v1.webContents.executeJavaScript(
              `(function(){try{var vs=document.querySelectorAll('video');`
              + `for(var i=0;i<vs.length;i++){var e=vs[i];`
              + `if(e.videoWidth>0||e.readyState>=2)return true;}`
              + `}catch(err){}return false;})()`,
              true,
            ) as boolean;
            if (live === true) {
              this.log('[embed] 状态守卫：视频已解码但护罩仍在（removed=' + this.blackoutRemoved
                + '，keys=' + this.blackoutKeys.size + '）→ 强制撤除');
              void this.liftBlackout('状态守卫兜底');
            }
          } catch { /* 导航中 */ }
        })();
      }
    }, 1500);
    this.statsTimer.unref?.();
  }

  private injectBlackoutCss(why: string): void {
    const v = this.view;
    if (!v || v.webContents.isDestroyed()) return;
    if (this.blackoutDocSeq === this.docSeq) return;
    /**
     * 这层 CSS 只在"还没确认播放器就绪"阶段有意义；
     * 它不隐藏 video（隔离脚本会负责把 video 放行），只负责把**网页其它内容**按住。
     * 用 `insertCSS` 而不是 executeJavaScript：它不需要等 DOM（`document.head` 可能还不存在）。
     *
     * ⚠ Chromium 在文档提交导航时会清空上一个文档的 `insertCSS`，
     * 所以**必须**在 `did-start-navigation` / `dom-ready` / `did-finish-load` 各注一次。
     * 每次注入都换新 key，旧的（如果还在）先移除。
     */
    const css = [
      'html,body{background:#000 !important;overflow:hidden !important;margin:0 !important;padding:0 !important;}',
      'body *{visibility:hidden !important;}',
      /** video 不在这里按死 —— 交给隔离脚本判断"该不该露"（避免护罩和放行互相打架） */
    ].join('\n');
    const wc = v.webContents;
    this.blackoutDocSeq = this.docSeq;
    this.blackoutRemoved = false;
    /** 记下本次注入对应的文档世代：异步回调要用它判"是不是已经过期" */
    const mySeq = this.docSeq;
    /**
     * 先把上一代的 key 全部卸掉（导航后它们其实已随文档失效，但保险起见）。
     * 用副本遍历再清空，避免边遍历边改。
     */
    const stale = [...this.blackoutKeys];
    this.blackoutKeys.clear();
    for (const old of stale) {
      void wc.removeInsertedCSS(old).catch(() => { /* 旧文档已卸载，忽略 */ });
    }
    void wc.insertCSS(css).then((key) => {
      /**
       * **异步回调必须自检**（v4.0.4 治本）：
       * 1. `this.view !== v` → 视图被换掉（切台/离开直播页）
       * 2. `this.blackoutRemoved` → 这代文档的护罩已经撤了
       * 3. `mySeq !== this.docSeq` → 文档已经换代
       *
       * 任意一条成立就**自己把这个 key 删掉**，绝不写回 Set ——
       * 这就是"有流却纯黑"的根因：旧实现只判 `view`，同一视图下
       * lift 之后再 resolve 会把 key 又写回去，护罩永久残留。
       */
      if (this.view !== v || this.blackoutRemoved || mySeq !== this.docSeq) {
        void wc.removeInsertedCSS(key).catch(() => { /* */ });
        this.log('[embed] 黑底护罩 CSS 迟到已丢弃（' + why + '，doc#' + mySeq + '）');
        return;
      }
      this.blackoutKeys.add(key);
      this.log('[embed] 黑底护罩 CSS 已注入（' + why + '，doc#' + mySeq + '，key=' + key.slice(0, 12) + '…，共 ' + this.blackoutKeys.size + ' 层）');
    }).catch((e: unknown) => {
      this.log('[embed] 黑底 CSS 插入失败：' + (e instanceof Error ? e.message : String(e)));
    });
    this.startBlackoutFuse();
  }

  /**
   * **撤掉黑底护罩**（唯一出口）。
   *
   * 调用时机：
   *   ① 隔离脚本确认 `hasVideo === true`（正常路径）；
   *   ② 检测到 `videoWidth > 0` / `readyState >= 2`（保险丝路径）。
   *
   * 幂等：同一代文档只真正 remove 一次。
   */
  private async liftBlackout(why: string): Promise<void> {
    const v = this.view;
    if (!v || v.webContents.isDestroyed()) return;
    if (this.blackoutRemoved) return;
    this.blackoutRemoved = true;
    /**
     * **移除所有世代的 key**（v4.0.4）：哪怕某个 insertCSS 还在路上，
     * 它 resolve 时看到 `blackoutRemoved === true` 会自己删自己
     * （见 `injectBlackoutCss` 的异步自检），双保险。
     */
    const keys = [...this.blackoutKeys];
    this.blackoutKeys.clear();
    try {
      for (const key of keys) {
        await v.webContents.removeInsertedCSS(key).catch(() => { /* 单个失败不影响其它 */ });
      }
      /**
       * 双保险：万一某个 key 失效（文档已被替换 / removeInsertedCSS 抛错），
       * 再用内联样式把 video 及其祖先**强制**掰亮 —— 注意必须写入
       * `!important`，否则赢不了残留的用户级样式表。
       *
       * **祖先要一路走到 `document.documentElement`**（v4.1.0）。
       * 旧版硬限 `n < 6`，而央视播放器页面的 video 嵌套常达 10~15 层
       * （`.player-box > .video-wrap > .prism-player > ...`），
       * 超过 6 层那个 ancestor 仍是 `visibility:hidden` → **有分辨率却纯黑**。
       * 上限放到 64 只是防死循环（真实 DOM 远不到）。
       */
      await v.webContents.executeJavaScript(
        'try{'
        + 'var d=document.documentElement,b=document.body;'
        + 'if(d)d.style.setProperty("visibility","visible","important");'
        + 'if(b){b.style.setProperty("visibility","visible","important");b.style.setProperty("background","#000","important");}'
        + 'var vs=document.querySelectorAll("video");'
        + 'for(var i=0;i<vs.length;i++){'
        + 'var e=vs[i];'
        + 'e.style.setProperty("visibility","visible","important");'
        + 'e.style.setProperty("opacity","1","important");'
        + 'e.style.setProperty("display","block","important");'
        + 'var p=e.parentElement,n=0;'
        + 'while(p&&n<64){'
        + 'p.style.setProperty("visibility","visible","important");'
        + 'p.style.setProperty("opacity","1","important");'
        + 'var cs=getComputedStyle(p);'
        + 'if(cs.display==="none")p.style.setProperty("display","block","important");'
        + 'p=p.parentElement;n++;'
        + '}'
        + '}'
        + '}catch(e){}', true,
      ).catch(() => { /* */ });
      this.log('[embed] 黑底护罩已撤除（' + why + '，移除 ' + keys.length + ' 层）');
    } catch (e) {
      this.log('[embed] 撤除黑底护罩失败：' + (e instanceof Error ? e.message : String(e)));
    }
  }

  /**
   * **防卡黑保险丝**：只要视频真的有画面，无条件撤护罩。
   *
   * 为什么需要它：隔离脚本要在页面里扫 DOM、清祖先、处理画质，
   * 任何一步在真实央视页上出问题（结构变了、异常、时序错），
   * 都不能让用户对着纯黑等 —— **有流就必须出画**是第一优先级。
   *
   * 探针只看两件事：`readyState >= 2`（有当前帧）或 `videoWidth > 0`（解出尺寸）。
   * **守护 15 秒**（v4.0.4，原为 3 秒）：真实央视页在弱网/首帧缓冲时
   * 3 秒内可能还没解出尺寸，旧值会在真正出画前就放弃退出。
   */
  private startBlackoutFuse(): void {
    this.stopBlackoutFuse();
    const started = Date.now();
    const FUSE_MS = 15000;
    const tick = (): void => {
      this.blackoutFuse = null;
      if (this.disposed || !this.view || this.blackoutRemoved) return;
      const v = this.view;
      if (v.webContents.isDestroyed()) return;
      void v.webContents.executeJavaScript(`(function(){
        try{
          var vs=document.querySelectorAll('video');
          for(var i=0;i<vs.length;i++){
            var e=vs[i];
            if((e.videoWidth>0)||(e.readyState>=2)) return true;
          }
        }catch(err){}
        return false;
      })()`, true).then((hit: unknown) => {
        if (hit === true) {
          void this.liftBlackout('保险丝：检测到视频已出画面');
          return;
        }
        if (Date.now() - started < FUSE_MS) {
          const t = setTimeout(tick, 400);
          t.unref?.();
          this.blackoutFuse = t;
        }
      }).catch(() => {
        if (Date.now() - started < FUSE_MS) {
          const t = setTimeout(tick, 400);
          t.unref?.();
          this.blackoutFuse = t;
        }
      });
    };
    const t = setTimeout(tick, 400);
    t.unref?.();
    this.blackoutFuse = t;
  }

  private stopBlackoutFuse(): void {
    if (this.blackoutFuse) { clearTimeout(this.blackoutFuse); this.blackoutFuse = null; }
  }

  private loadIsolatorSource(): string {
    if (this.isolatorSource !== null) return this.isolatorSource;
    /**
     * ⚠ 路径不能想当然写。
     *
     * 本文件编译后在 `dist/main/cctv/embed-engine.js`，所以 `__dirname`
     * 是 `dist/main/cctv` —— 而隔离脚本是 `tsconfig.isolator.json` 单独编译到
     * **`dist/cctv/page-isolator.js`**（`rootDir: src/main/cctv` → `outDir: dist/cctv`）。
     *
     * 曾经写成 `join(__dirname, '..', 'cctv', ...)` —— 那只退了一级，
     * 得到的 `dist/main/cctv/page-isolator.js` 不存在，注入静默失败，
     * 表现为「`window.__SBX__` 不存在 → 二维码没清、画质读不到」，而且**不会报错**。
     * 所以这里列多个候选并逐一试，日志里打出实际用的那个。
     */
    const candidates = this.opts.isolatorScriptPath
      ? [this.opts.isolatorScriptPath]
      : [
        join(__dirname, '..', '..', 'cctv', 'page-isolator.js'),   // dist/main/cctv → dist/cctv
        join(__dirname, '..', 'cctv', 'page-isolator.js'),        // 兼容旧的布局
        join(process.resourcesPath ?? '', 'app', 'dist', 'cctv', 'page-isolator.js'),
      ];
    for (const p of candidates) {
      try {
        if (!p || !existsSync(p)) continue;
        this.isolatorSource = readFileSync(p, 'utf8');
        this.log(`[embed] 隔离脚本已载入（${this.isolatorSource.length} 字节）← ${p}`);
        return this.isolatorSource;
      } catch (e) {
        this.log('[embed] 读取隔离脚本失败：' + p + ' · ' + (e instanceof Error ? e.message : String(e)));
      }
    }
    this.isolatorSource = '';
    this.log('[embed] 找不到隔离脚本，试过：' + candidates.join(' | '));
    return this.isolatorSource;
  }

  /**
   * 注入隔离脚本到主框架（以及可选的子框架），然后跑一次 `isolate()`。
   *
   * 去重规则：**同一个文档只装一次脚本**，但 `isolate()` 每次都要跑 ——
   * `dom-ready` 时 DOM 刚建好，`did-finish-load` 时播放器可能才插入，
   * 两次都得重新隔离一遍才能把后来出现的浮层按下去。
   */
  private async injectAll(why: string, o: { includeFrames: boolean }): Promise<void> {
    const v = this.view;
    if (!v || v.webContents.isDestroyed()) return;
    /**
     * **诊断逃生舱**：`STARBASE_CCTV_NO_ISOLATE=1` 时完全不注入 DOM 手术。
     *
     * 用于区分"播放器被我们的隔离脚本搞坏"与"官网自己起不来"：
     * 关掉后如果画面正常出，就说明问题在隔离逻辑（黑屏时可这样排除）；
     * 如果照样黑，那是网络/播放器本身，与隔离无关。
     * 只在排障时用，绝不默认开启。
     */
    if (process.env['STARBASE_CCTV_NO_ISOLATE'] === '1') return;
    const src = this.loadIsolatorSource();
    if (!src) return;

    const fresh = this.injectedDocSeq !== this.docSeq;
    try {
      if (fresh) {
        await v.webContents.executeJavaScript(src, true);
        this.injectedDocSeq = this.docSeq;
      }
      // 脚本已在（或刚装好）：立刻隔离一次，别等下个事件
      const st = await this.callIsolator<{ hiddenSiblings: number; hiddenOverlays: number; pinned: boolean; hasVideo: boolean }>('stats');
      if (fresh || !st?.hasVideo) {
        await this.callIsolator('isolate');
      }
      const after = await this.callIsolator<{
        hiddenSiblings: number; hiddenOverlays: number; softKept: number; pinned: boolean; hasVideo: boolean;
        restricted?: boolean; restrictionText?: string;
      }>('stats');
      this.log(`[embed] 隔离脚本注入完成（${why}，doc#${this.docSeq}${fresh ? ' 首次' : ' 复检'}）：`
        + `video=${after?.hasVideo ? 'Y' : 'n'} 隐藏兄弟=${after?.hiddenSiblings ?? '?'} `
        + `浮层=${after?.hiddenOverlays ?? '?'} 软保留=${after?.softKept ?? '?'}`
        + (after?.restricted ? ` 限播=${after.restrictionText ?? 'Y'}` : ''));
      /**
       * ⚠ **这里仍然可以上报 `restricted` —— 但只能"只增不减"**（v3.2.0）。
       *
       * `injectAll` 在每次导航/复检都会跑，拿到的是一次性快照：
       * 央视页面加载后**自己再导航一次**，第二次快照里可能还没有限播判定，
       * 直接把 `restricted:false` 上报就会覆盖掉正确判定
       * （实测：6s/9s 正确，12s 起被覆盖成 false 直到超时）。
       *
       * 所以口径是：**快照里有限播 → 立刻写入粘滞并上报 true**；
       * 快照里没有 → **什么也不说**（不覆盖），交给 1.5s 轮询与粘滞决定。
       * 真机事故：只依赖轮询时，轮询正撞上页面自导航就整段丢失，
       * 40 秒里一次都没判出限播（顺延与状态卡都不触发）。
       */
      if (after?.restricted && after.restrictionText) {
        this.restrictedLatch = after.restrictionText;
      }
      this.opts.onReady?.({
        hasVideo: !!after?.hasVideo,
        hiddenOverlays: after?.hiddenOverlays ?? 0,
        hiddenSiblings: after?.hiddenSiblings ?? 0,
        softKept: after?.softKept ?? 0,
        ...(after?.restricted ? { restricted: true } : {}),
        ...(after?.restricted && after.restrictionText ? { restrictionText: after.restrictionText } : {}),
      });
      /**
       * **页面内的隔离脚本状态会随时间变化**（v3.2.0 真机实锤）。
       *
       * `injectAll` 只在导航/复检时跑几次，但页面里的 `startHealWatch`
       * 每 2.5 秒会重新判定"静默卡死 / 限播"，把结果写进它的 `lastStats`。
       * 那份最新状态**只有主动去读**才拿得到 —— 不读的话 `live:embedDiag`
       * 永远停在这几帧的旧快照上（实测：页面内 `restricted=true`，
       * 主进程 `embedDiag.restricted` 却是 false）。
       *
       * 这里起一个低频影子轮询（1.5s），把最新 stats 同步给 `onReady`。
       * 只在"值真的变了"时回调，避免刷屏。
       */
      this.startStatsWatch();
      /**
       * **隔离脚本确认有 video → 立刻撤黑底护罩**。
       * 这是"有流却纯黑"的主修复点：护罩撤不掉，画面永远是黑的。
       */
      if (after?.hasVideo) {
        void this.liftBlackout(`隔离脚本确认有 video（${why}）`);
      }
    } catch (e) {
      /** ⚠ **绝不静默吞错**：注入失败必须留在主进程日志里，否则只有"黑屏"没有线索 */
      this.log('[embed] 注入隔离脚本失败（' + why + '）：' + (e instanceof Error ? e.message : String(e)));
    }

    if (!o.includeFrames) return;
    /** 子帧：真实央视页把 `<video>` 放进 iframe 的情况必须有这一条 */
    let frames: WebFrameMain[] = [];
    try { frames = v.webContents.mainFrame.framesInSubtree ?? []; } catch { frames = []; }
    for (const f of frames) {
      if (!f || f === v.webContents.mainFrame) continue;
      try {
        await f.executeJavaScript(src, true);
        await f.executeJavaScript('try{window.__SBX__&&window.__SBX__.isolate()}catch(e){}', true);
        this.log('[embed] 子帧隔离完成：' + String(f.url).slice(0, 120));
      } catch (e) {
        this.log('[embed] 子帧隔离失败：' + (e instanceof Error ? e.message : String(e)));
      }
    }
  }

  /** 调页面里的 `window.__SBX__.xxx(...)`（异常要留痕，不能装死） */
  private async callIsolator<T>(method: string, ...args: unknown[]): Promise<T | null> {
    const v = this.view;
    if (!v || v.webContents.isDestroyed()) return null;
    const argSrc = args.map((a) => JSON.stringify(a)).join(',');
    const js = `(function(){try{var s=window.__SBX__;if(!s)return null;return s.${method}(${argSrc});}catch(e){return null;}})()`;
    try {
      const r = await v.webContents.executeJavaScript(js, true) as T | null;
      return r ?? null;
    } catch (e) {
      this.log(`[embed] 调隔离脚本 ${method}() 失败：` + (e instanceof Error ? e.message : String(e)));
      return null;
    }
  }

  /* ============================================================
     画质
     ============================================================ */

  /** 读播放器给的清晰度列表 */
  async qualities(): Promise<LiveQuality[]> {
    const r = await this.callIsolator<LiveQuality[]>('qualities');
    return Array.isArray(r) ? r : [];
  }

  /**
   * 点开"画质/清晰度"开关。
   *
   * 真实播放器里档位菜单经常是**展开后才渲染**的，所以第一次 `qualities()` 会是空；
   * 升档前先调一次这个，然后等一小会儿再读。
   */
  async openQualityMenu(): Promise<boolean> {
    const r = await this.callIsolator<boolean>('openQualityMenu');
    return r === true;
  }

  /**
   * 按登录态自动升档（已登录→最高清；未登录→跳过需登录档取最高免登录档）。
   * 返回实际切到的档 label，供 HUD 显示。
   */
  async autoUpgradeQuality(loggedIn: boolean): Promise<{ ok: boolean; qualityId: string; label: string; error?: string }> {
    const r = await this.callIsolator<{ ok: boolean; qualityId: string; label: string; error?: string }>('autoUpgrade', loggedIn);
    if (!r) return { ok: false, qualityId: '', label: '', error: '播放器还没准备好（隔离脚本没注入）' };
    if (r.ok) this.log(`[embed] 自动升档 → ${r.label}（${loggedIn ? '已登录' : '未登录'}）`);
    return r;
  }

  /** 切到指定档 */
  async setQuality(id: string): Promise<{ ok: boolean; qualityId: string; label: string; error?: string }> {
    const r = await this.callIsolator<{ ok: boolean; qualityId: string; label: string; error?: string }>('setQuality', id);
    return r ?? { ok: false, qualityId: id, label: '', error: '播放器还没准备好' };
  }

  /** 真实画面尺寸（`<video>.videoWidth/Height`） */
  async realVideoSize(): Promise<{ width: number; height: number }> {
    const st = await this.callIsolator<{ videoWidth: number; videoHeight: number }>('status');
    return { width: st?.videoWidth ?? 0, height: st?.videoHeight ?? 0 };
  }

  /** 页面侧状态（含 muted / volume） */
  async pageStatus(): Promise<{ muted: boolean; volume: number; qualityId: string; hasVideo: boolean } | null> {
    return this.callIsolator<{ muted: boolean; volume: number; qualityId: string; hasVideo: boolean }>('status');
  }

  /** 手动跑一次隔离（诊断/验收用） */
  async forceIsolate(): Promise<{ hiddenSiblings: number; hiddenOverlays: number; hasVideo: boolean } | null> {
    return this.callIsolator('stats');
  }

  /** 合并快照（v4.2.7）：一次 executeJavaScript 拿全清晰度/分辨率/音量/播放推进 */
  async snapshot(): Promise<EmbedSnapshot | null> {
    return this.callIsolator<EmbedSnapshot>('snapshot');
  }

  /**
   * **暂停 / 继续播放页面里的主 video**（v4.0.4）。
   *
   * 直播底栏的暂停键此前只对 mpv（本地/卫视）生效，点央视时按了没反应 ——
   * 央视是 `WebContentsView` 里的真实 `<video>`，mpv 那条通道管不到它。
   *
   * 返回**切换之后**是否处于暂停态（`true` = 现在暂停了），
   * 调用方据此更新按钮图标；页面里没有 video 时返回 null。
   */
  async togglePause(): Promise<boolean | null> {
    const v = this.view;
    if (!v || v.webContents.isDestroyed()) return null;
    try {
      const r = await v.webContents.executeJavaScript(
        `(function(){
          try{
            var vs=document.querySelectorAll('video');var e=null,bs=-1,ba=-1;
            for(var i=0;i<vs.length;i++){var x=vs[i];
              var sc=(x.readyState>=2&&x.videoWidth>0&&!x.paused)?2:((x.readyState>=2||x.videoWidth>0)?1:0);
              var rc=x.getBoundingClientRect();var a=rc.width*rc.height||x.videoWidth*x.videoHeight||1;
              if(sc>bs||(sc===bs&&a>ba)){bs=sc;ba=a;e=x;}}
            if(!e) return null;
            if(e.paused){ var p=e.play(); if(p&&p.catch) p.catch(function(){}); return false; }
            e.pause(); return true;
          }catch(err){ return null; }
        })()`, true,
      ) as boolean | null;
      if (r === true || r === false) {
        this.userPaused = r;
        void this.callIsolator('setUserPaused', r).catch(() => { /* */ });
        this.log('[embed] 暂停键：' + (r ? '已暂停' : '已继续'));
      }
      return r ?? null;
    } catch (e) {
      this.log('[embed] 切换暂停失败：' + (e instanceof Error ? e.message : String(e)));
      return null;
    }
  }

  /** 当前是否处于暂停态（底栏按钮图标初始化用） */
  async isPaused(): Promise<boolean | null> {
    const v = this.view;
    if (!v || v.webContents.isDestroyed()) return null;
    try {
      return await v.webContents.executeJavaScript(
        `(function(){try{var vs=document.querySelectorAll('video');var e=null,bs=-1,ba=-1;`
        + `for(var i=0;i<vs.length;i++){var x=vs[i];`
        + `var sc=(x.readyState>=2&&x.videoWidth>0&&!x.paused)?2:((x.readyState>=2||x.videoWidth>0)?1:0);`
        + `var r=x.getBoundingClientRect();var a=r.width*r.height||x.videoWidth*x.videoHeight||1;`
        + `if(sc>bs||(sc===bs&&a>ba)){bs=sc;ba=a;e=x;}}`
        + `return e?!!e.paused:null;}catch(err){return null;}})()`,
        true,
      ) as boolean | null;
    } catch { return null; }
  }

  /* ============================================================
     音频
     ============================================================ */

  /**
   * 应用音量（0~100 → 页面 video.volume 的 0~1）。
   *
   * **只在这里除 100**：旧项目踩过 `(0.9 || 80) / 100 = 0.009`（几乎静音）。
   */
  private applyVolume(): void {
    const v = this.view;
    if (!v) return;
    try { v.webContents.setAudioMuted(false); } catch { /* */ }
    void this.callIsolator<number>('setVolume', this.volume100).catch(() => { /* */ });
  }

  setVolume(v100: number): number {
    const n = Math.max(0, Math.min(100, Math.round(Number(v100) || 0)));
    this.volume100 = n;
    this.state = { ...this.state, volume: mkVolume(n) };
    this.applyVolume();
    return n;
  }

  getVolume(): number { return this.volume100; }

  /**
   * 开播前 8 秒持续盯防官网把 `video.muted` 改回 true。
   *
   * 为什么必须盯：央视播放器在拿到"用户未交互"信号后会自动静音（浏览器的
   * autoplay 策略），我们在主进程侧设了 `autoplay-policy=no-user-gesture-required`，
   * 但页面 JS 仍会自己调 `video.muted = true`（实测必现，表现为"有画面没声音"）。
   */
  private startUnmuteGuard(): void {
    this.stopUnmuteGuard();
    this.guardUntil = Date.now() + CCTV_UNMUTE_GUARD_MS;
    const tick = (): void => {
      if (this.disposed || !this.view) return;
      if (Date.now() > this.guardUntil) { this.guardTimer = null; return; }
      void this.callIsolator<boolean>('unmute').catch(() => { /* */ });
      this.guardTimer = setTimeout(tick, CCTV_UNMUTE_GUARD_POLL_MS);
      this.guardTimer.unref?.();
    };
    this.guardTimer = setTimeout(tick, CCTV_UNMUTE_GUARD_POLL_MS);
    this.guardTimer.unref?.();
  }

  private stopUnmuteGuard(): void {
    if (this.guardTimer) { clearTimeout(this.guardTimer); this.guardTimer = null; }
    this.guardUntil = 0;
  }

  /* ============================================================
     MediaEngine 其余成员
     ============================================================ */

  getState(): PlaybackState { return this.state; }

  /** 内嵌视图没有独立原生窗口（它是主窗的子视图），所以返回 null */
  resolveNativeWindow(): bigint | null { return null; }

  /** 诊断：视图是否已挂载 */
  isMounted(): boolean {
    return !!this.view && !this.view.webContents.isDestroyed();
  }

  /** 诊断：当前页面地址 */
  currentPageUrl(): string { return this.currentUrl; }

  /**
   * 截当前画面（**`capturePage`，不是桌面截屏**）。
   *
   * `show:false` 的窗口 Chromium 不做光栅合成，CDP 的 `Page.captureScreenshot` 会
   * 一直等不到帧（实测超时）；而 `webContents.capturePage()` 会主动要求一帧，
   * 所以它在不可见窗口下也能拿到真实画面。全程不碰桌面、不上屏。
   *
   * ⚠ **主窗口完全不 `show()` 时 `capturePage()` 也会返回空图**（v4.2.2 实测：
   * `img.isEmpty()` 为真）。这时退回**页面内抓 `<video>` 当前帧**
   * （`drawImage` → `canvas.toDataURL`）—— 它读的是解码器输出，
   * 与窗口是否合成无关，因此静默验收下依然能拿到真实像素。
   */
  async capturePng(): Promise<{ pngBase64: string; width: number; height: number } | null> {
    const v = this.view;
    if (!v || v.webContents.isDestroyed()) return null;
    try {
      const img = await v.webContents.capturePage();
      if (img && !img.isEmpty()) {
        const size = img.getSize();
        return { pngBase64: img.toPNG().toString('base64'), width: size.width, height: size.height };
      }
    } catch (e) {
      this.log('[embed] capturePage 失败：' + (e instanceof Error ? e.message : String(e)));
    }
    /** 退路：页面内抓视频帧（不可见窗口也拿得到解码器输出） */
    try {
      const raw = await v.webContents.executeJavaScript(`
        (() => {
          const vs = [...document.querySelectorAll('video')].filter((x) => x.readyState >= 2 && x.videoWidth > 0);
          if (!vs.length) return null;
          const vd = vs.sort((a, b) => (b.videoWidth * b.videoHeight) - (a.videoWidth * a.videoHeight))[0];
          const c = document.createElement('canvas');
          c.width = vd.videoWidth; c.height = vd.videoHeight;
          c.getContext('2d').drawImage(vd, 0, 0, c.width, c.height);
          try { return { url: c.toDataURL('image/png'), w: c.width, h: c.height }; }
          catch (e) { return { err: String(e) }; }
        })()
      `, true).catch(() => null);
      if (raw && raw.url) {
        const b64 = String(raw.url).replace(/^data:image\/png;base64,/, '');
        this.log(`[embed] capturePage 空图 → 已从 <video> 抓帧 ${raw.w}x${raw.h}`);
        return { pngBase64: b64, width: Number(raw.w), height: Number(raw.h) };
      }
      if (raw && raw.err) this.log('[embed] 页面内抓帧失败：' + raw.err);
    } catch (e) {
      this.log('[embed] 页面内抓帧异常：' + (e instanceof Error ? e.message : String(e)));
    }
    return null;
  }

  /** 诊断：隔离脚本是否成功注入（用来排"二维码没清掉"这类问题） */
  isolatorLoaded(): boolean { return this.isolatorSource !== '' && this.injectedDocSeq >= 0; }

  /** 黑底护罩残留层数（验收断言用：正常出画后必须为 0） */
  blackoutCount(): number { return this.blackoutKeys.size; }

  /**
   * **打断正在进行的加载**（v4.1.0「最新点击抢占」）。
   *
   * 用户连点 A → B → C 时，A 的央视门户页可能还在拉几十个外链广告。
   * `webContents.stop()` 立刻掐断当前导航，把带宽/渲染资源让给最后点的那台。
   * 不抛异常（没在加载时调用也是安全的）。
   */
  abortPendingLoad(): void {
    const v = this.view;
    if (!v || v.webContents.isDestroyed()) return;
    try {
      v.webContents.stop();
      this.log('[embed] 已打断进行中的加载（切台抢占）');
    } catch { /* 没在加载 */ }
  }

  /** 诊断：实际落点（被重定向后是门户首页的 URL） */
  landedUrl(): string { return this.lastLandedUrl || this.currentPageUrl(); }

  /** 诊断：是否被踢出过直播页 */
  wasRedirectedAway(): boolean {
    const want = this.expectedLiveUrl;
    const got = this.lastLandedUrl;
    if (!want || !got) return false;
    return CCTV_LIVE_PATH_RE.test(want) && !CCTV_LIVE_PATH_RE.test(got);
  }

  /** 运行期注入"被重定向"回调（main.ts 先建 embed、后建 LiveService，用 setter 接线） */
  setRedirectHandler(fn: (landedUrl: string) => void): void {
    this.redirectHandler = fn;
  }
}

/** 供调试：未使用的类型引用（隔离脚本 API 形状的静态说明） */
export type { IsolatorApi };
