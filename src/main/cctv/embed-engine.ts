/**
 * **央视直播内嵌引擎**（`MediaEngine` 的第二个实现，与 `MpvEngine` 严格互斥）。
 *
 * 为什么必须内嵌网页而不是拿 m3u8 丢给 mpv：
 *   · 央视高清档是 **DRM 保护**的，直链要经过 Widevine/CDM 解密，mpv 没有 CDM；
 *   · 「登录解锁 1080P」这个能力本身就住在播放器 JS 里，脱离页面就没有了。
 *
 * 五条硬约束（每条都对应一个真机上会翻车的点）：
 *
 *  ① **坐标必须是 `DipRect`**：`WebContentsView.setBounds()` 只收主窗口逻辑像素。
 *     旧项目把它当物理像素喂（乘了 scaleFactor、加了屏幕原点），全屏后画面缩在左上角。
 *     这里由品牌类型在编译期锁死。
 *
 *  ② **改完尺寸必须通知页面**：官网播放器会把尺寸缓存起来，`setBounds` 之后
 *     它还以为自己是旧尺寸 → 画面被拉伸/留黑边。所以立即 + 双 rAF + 250ms 兜底各发一次 `resize`。
 *
 *  ③ **音频**：`--autoplay-policy=no-user-gesture-required`（main.ts 已设）+ 开播前 8 秒
 *     持续把 `video.muted` 掰回 false（官网 JS 会自动改回 true，实测）。
 *     音量全工程统一 0~100，**只在这里**除 100。
 *
 *  ④ **键位透传**：`before-input-event` 抓 Esc/Space/F/M/方向键交给 StageCoordinator，
 *     否则全屏时按 Esc 退不出来（焦点在 WebContentsView 里）。
 *
 *  ⑤ **彻底释放**：静音 → `stop()` → 从主窗移除视图 → `webContents.destroy()`。
 *     只 `removeChildView` 不 destroy 会让央视页面继续在后台解码（CPU 烧一个核 + 一直有声音）。
 */
import { WebContentsView, type BrowserWindow } from 'electron';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { CCTV_PARTITION, CCTV_UNMUTE_GUARD_MS, CCTV_UNMUTE_GUARD_POLL_MS } from '../../shared/constants';
import type { DipRect, LoadOptions, LoadResult, PlaybackState } from '../../shared/types';
import { volume as mkVolume } from '../../shared/types';
import type { LiveQuality } from '../../shared/ipc-contract';
import type { MediaEngine } from '../stage/stage-coordinator';

/** 隔离脚本在页面里暴露的 API（对应 page-isolator.ts 的 `window.__SBX__`） */
interface IsolatorApi {
  isolate(): unknown;
  stats(): { hiddenSiblings: number; hiddenOverlays: number; pinned: boolean; hasVideo: boolean };
  qualities(): LiveQuality[];
  chooseQuality(list: Array<{ id: string; height: number; requiresLogin: boolean }>, loggedIn: boolean): { id: string } | null;
  autoUpgrade(loggedIn: boolean): { ok: boolean; qualityId: string; label: string; error?: string };
  setQuality(id: string): { ok: boolean; qualityId: string; label: string; error?: string };
  /** 点开"画质/清晰度"开关（档位菜单展开后才渲染） */
  openQualityMenu(): boolean;
  status(): { videoWidth: number; videoHeight: number; muted: boolean; volume: number; qualityId: string; hasVideo: boolean };
  setVolume(v: number): number;
  unmute(): boolean;
}

export interface EmbedEngineOptions {
  readonly mainWindow: BrowserWindow;
  /** 隔离脚本编译产物路径（默认 dist/cctv/page-isolator.js） */
  readonly isolatorScriptPath?: string;
  readonly log?: (msg: string) => void;
  /** 键位回调（由 StageCoordinator 注入） */
  readonly onKey?: (input: { key: string; type: string }) => void;
  /** 隔离脚本就绪回调（验收用；拿到 stats/qualities） */
  readonly onReady?: (info: { hasVideo: boolean; hiddenOverlays: number }) => void;
}

export class EmbedEngine implements MediaEngine {
  readonly kind = 'embed' as const;

  private readonly main: BrowserWindow;
  private readonly log: (m: string) => void;
  private readonly opts: EmbedEngineOptions;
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
  /** 已注入的 webContents id（导航后要重注） */
  private injectedFor = -1;
  private disposed = false;

  constructor(opts: EmbedEngineOptions) {
    this.opts = opts;
    this.main = opts.mainWindow;
    this.log = opts.log ?? (() => { /* silent */ });
  }

  /* ============================================================
     生命周期
     ============================================================ */

  async start(): Promise<{ ok: boolean; version: string; reason?: string }> {
    if (this.disposed) return { ok: false, version: '', reason: '引擎已销毁' };
    if (this.view && !this.view.webContents.isDestroyed()) {
      return { ok: true, version: 'embed' };
    }
    const v = new WebContentsView({
      webPreferences: {
        partition: CCTV_PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,       // 不能被后台节流（会影响播放器时钟）
        autoplayPolicy: 'no-user-gesture-required',
      },
    });
    v.setBackgroundColor('#000000');
    this.view = v;
    this.main.contentView.addChildView(v);

    const wc = v.webContents;
    wc.setAudioMuted(false);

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

    // 导航完成 → 注入隔离脚本（必须在 DOM 就绪时，越早越好）
    wc.on('dom-ready', () => { void this.injectIsolator('dom-ready'); });
    wc.on('did-finish-load', () => { void this.injectIsolator('did-finish-load'); });

    this.log('[embed] WebContentsView 已创建');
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
    this.injectedFor = -1;
    try {
      await v.webContents.loadURL(url);
      this.loaded = true;
      this.state = {
        ...this.state, playing: true, ready: true, paused: false,
        positionSec: 0, durationSec: 0, // 直播没有时长
      };
      this.applyVolume();
      this.startUnmuteGuard();
      // 导航后立刻再注一次（dom-ready 事件偶发早于我们的 listener 注册）
      void this.injectIsolator('after-load');
      return { ok: true };
    } catch (e) {
      return { ok: false, error: `央视页面加载失败：${e instanceof Error ? e.message : String(e)}` };
    }
  }

  /** 停止（静音 → stop → 移除视图；不 destroy，留给 dispose） */
  async stop(): Promise<void> {
    this.stopUnmuteGuard();
    this.state = { ...this.state, playing: false, ready: false, positionSec: 0, durationSec: 0 };
    const v = this.view;
    if (!v) return;
    try { v.webContents.setAudioMuted(true); } catch { /* */ }
    try { v.webContents.stop(); } catch { /* */ }
    try { this.main.contentView.removeChildView(v); } catch { /* */ }
  }

  /**
   * 彻底释放。
   *
   * **必须 destroy**：只 removeChildView 的话，央视页面还在后台跑解码和动画，
   * 任务管理器里能看到一个核被吃掉、还有声音。
   */
  async dispose(): Promise<void> {
    this.disposed = true;
    this.stopUnmuteGuard();
    const v = this.view;
    this.view = null;
    if (!v) return;
    try { v.webContents.setAudioMuted(true); } catch { /* */ }
    try { v.webContents.stop(); } catch { /* */ }
    try { this.main.contentView.removeChildView(v); } catch { /* */ }
    try { if (!v.webContents.isDestroyed()) v.webContents.close(); } catch { /* */ }
  }

  /* ============================================================
     几何（DipRect → view.setBounds）
     ============================================================ */

  /**
   * 设置视图矩形。
   *
   * ⚠ 入参是 **`DipRect`**（主窗口内容区逻辑像素），直接交给 `setBounds`。
   * 这里**绝不做任何 scaleFactor 换算** —— 换算就是旧项目那个"全屏后画面缩在左上角"的 bug。
   */
  setBounds(rect: DipRect): void {
    const v = this.view;
    if (!v) return;
    try {
      v.setBounds({
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        width: Math.max(1, Math.round(rect.width)),
        height: Math.max(1, Math.round(rect.height)),
      });
    } catch (e) {
      this.log('[embed] setBounds 失败：' + (e instanceof Error ? e.message : String(e)));
      return;
    }
    this.notifyResize();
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
     隔离脚本注入
     ============================================================ */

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

  /** 注入隔离脚本（幂等；每次导航后需要重注） */
  private async injectIsolator(why: string): Promise<void> {
    const v = this.view;
    if (!v || v.webContents.isDestroyed()) return;
    if (this.injectedFor === v.webContents.id) return;
    const src = this.loadIsolatorSource();
    if (!src) return;
    try {
      await v.webContents.executeJavaScript(src, true);
      this.injectedFor = v.webContents.id;
      const st = await this.callIsolator<{ hiddenSiblings: number; hiddenOverlays: number; pinned: boolean; hasVideo: boolean }>('stats');
      this.log(`[embed] 隔离脚本注入完成（${why}）：video=${st?.hasVideo ? 'Y' : 'n'} `
        + `隐藏兄弟=${st?.hiddenSiblings ?? '?'} 浮层=${st?.hiddenOverlays ?? '?'}`);
      this.opts.onReady?.({ hasVideo: !!st?.hasVideo, hiddenOverlays: st?.hiddenOverlays ?? 0 });
    } catch (e) {
      this.log('[embed] 注入隔离脚本失败：' + (e instanceof Error ? e.message : String(e)));
    }
  }

  /** 调页面里的 `window.__SBX__.xxx(...)` */
  private async callIsolator<T>(method: string, ...args: unknown[]): Promise<T | null> {
    const v = this.view;
    if (!v || v.webContents.isDestroyed()) return null;
    const argSrc = args.map((a) => JSON.stringify(a)).join(',');
    const js = `(function(){try{var s=window.__SBX__;if(!s)return null;return s.${method}(${argSrc});}catch(e){return null;}})()`;
    try {
      const r = await v.webContents.executeJavaScript(js, true) as T | null;
      return r ?? null;
    } catch { return null; }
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
   */
  async capturePng(): Promise<{ pngBase64: string; width: number; height: number } | null> {
    const v = this.view;
    if (!v || v.webContents.isDestroyed()) return null;
    try {
      const img = await v.webContents.capturePage();
      if (!img || img.isEmpty()) return null;
      const size = img.getSize();
      return { pngBase64: img.toPNG().toString('base64'), width: size.width, height: size.height };
    } catch (e) {
      this.log('[embed] capturePage 失败：' + (e instanceof Error ? e.message : String(e)));
      return null;
    }
  }

  /** 诊断：隔离脚本是否成功注入（用来排"二维码没清掉"这类问题） */
  isolatorLoaded(): boolean { return this.isolatorSource !== '' && this.injectedFor >= 0; }
}
