/**
 * **直播服务层**：把「央视内嵌 + 精选卫视 + 自定义源」组装成 IPC 可直接调用的对象。
 *
 * 三条职责：
 *  ① **频道清单**：自定义源 → 央视 18 台（默认首选）→ 精选卫视。
 *  ② **起播分流**：央视走 `EmbedEngine`（要 CDM 和登录态），卫视/自定义走 `MpvEngine`。
 *  ③ **登录联动**：央视登录成功后 → 正在播的频道**刷新并自动升档**，
 *     这是"登录即解锁 1080P"的用户可见结果。
 *
 * ⚠ 严格互斥：任何一次起播都先 `stage.setEngine(...)`，它会 stop + dispose 另一种引擎。
 * 自己不要额外去"顺手停一下另一个"，那样两处停/起交错会打架（阶段 2 踩过）。
 */
import type { BrowserWindow } from 'electron';
import type {
  CctvAccountStatus, LiveChannel, LiveEmbedDiag, LivePlayMeta, LiveQuality, LiveQualitySwitchResult,
  AddLiveSourceInput, LiveSourceRecord, LiveSourceKind,
} from '../../shared/ipc-contract';
import type { Result } from '../../shared/types';
import { appError, fail, ok, volume } from '../../shared/types';
import { CCTV_LIVE_URL_TEMPLATE, OFFLINE_ENV_KEY } from '../../shared/constants';
import type { StageCoordinator } from '../stage/stage-coordinator';
import type { MpvEngine } from '../stage/mpv-engine';
import { CctvAuth } from './auth';
import { cctvChannels, cctvLiveUrl, satelliteChannels } from './channels';
import type { EmbedEngine } from './embed-engine';
import { CustomLiveStore, guessSourceName } from '../catalog/custom-live';
import { isLoopback, type RateLimitedHttpClient } from '../net/http-client';
import { installCctvNetworkFilter } from './network-filter';

export interface LiveServiceOptions {
  readonly userDataDir: string;
  readonly stage: StageCoordinator;
  readonly mpv: MpvEngine;
  readonly embed: EmbedEngine;
  readonly mainWindow: BrowserWindow;
  readonly client?: RateLimitedHttpClient;
  readonly log?: (msg: string) => void;
  /** **仅离线验收**：央视登录页指向本地 mock（主进程校验回环 + 离线） */
  readonly loginUrl?: string;
  /** **仅离线验收**：央视频道页 URL 变换（指向本地 mock 页） */
  readonly liveUrlFor?: (slug: string) => string;
  /** **仅自动化验收**：相关窗口一律不 show（零弹窗零抢焦点） */
  readonly hideWindows?: boolean;
  /**
   * 央视频道被重定向离开直播页时的回调（真实落点 URL）。
   * 界面据此给出白话提示，而不是让用户对着门户首页发呆。
   */
  readonly onCctvRedirected?: (landedUrl: string) => void;
}

export class LiveService {
  readonly auth: CctvAuth;
  readonly store: CustomLiveStore;
  private readonly opts: LiveServiceOptions;
  private readonly log: (m: string) => void;
  /** 网络层拦截的 disposer */
  private disposeNetFilter: (() => void) | null = null;
  /** 当前频道 + 全量清单（上/下一台要用） */
  private current: { channel: LiveChannel; list: LiveChannel[]; index: number } | null = null;
  /** 央视登录后自动升档代次令牌：切台或停播递增，立即作废旧频道的升档循环 */
  private upgradeSeq = 0;
  /** 切台竞态代次令牌：快速连续切台时丢弃过期 await 后的写回 */
  private playSeq = 0;
  /** 最近一次隔离统计（诊断/验收用；由 embed 的 onReady 回调回填） */
  private lastIsolateStats = {
    hiddenSiblings: 0, hiddenOverlays: 0, hasVideo: false, softKept: 0,
    restricted: false, restrictionText: '',
  };

  private resetIsolateStats(): void {
    this.lastIsolateStats = {
      hiddenSiblings: 0, hiddenOverlays: 0, hasVideo: false, softKept: 0,
      restricted: false, restrictionText: '',
    };
  }

  constructor(opts: LiveServiceOptions) {
    this.opts = opts;
    this.log = opts.log ?? (() => { /* silent */ });
    this.auth = new CctvAuth({
      log: this.log,
      ...(opts.loginUrl ? { loginUrl: opts.loginUrl } : {}),
      ...(opts.hideWindows ? { hideWindow: true } : {}),
    });
    this.store = new CustomLiveStore(opts.userDataDir, this.log);
    /**
     * 把「央视被重定向离开直播页」的事件从 EmbedEngine 接到上层。
     * 这是用户可见的白话提示来源（"央视把这个频道跳到了首页"）。
     */
    if (opts.onCctvRedirected) {
      opts.embed.setRedirectHandler((landedUrl) => {
        this.log('[live] 央视把频道页重定向到了：' + landedUrl.slice(0, 140));
        try { opts.onCctvRedirected?.(landedUrl); } catch { /* */ }
      });
    }
  }

  /**
   * **幂等启动**（v4.0.4）。
   *
   * `main.ts` 把 `live.start()` 推迟到首屏之后（v4.0.2 启动重排）。
   * 用户若开机就直连直播页、或把「直播」设为首页，`catalog()` /
   * `playChannel()` 会先于 `start()` 跑到 —— 那时自定义源还没 rehydrate、
   * 网络拦截还没装，表现是"刚开机进直播频道列表少一半"。
   * 用 `started` 标志保证：重复调用无副作用，但调用方一定能拿到已启动状态。
   */
  private started = false;

  private ensureStarted(): void {
    if (this.started) return;
    this.start();
  }

  /** 启动（严格幂等）：重解析本地文件源 + 装上网络层拦截 */
  start(): void {
    if (this.started) return;
    this.started = true;
    try { this.store.rehydrate(); } catch (e) {
      this.log('[live] 重解析本地源失败：' + (e instanceof Error ? e.message : String(e)));
    }
    try {
      this.disposeNetFilter = installCctvNetworkFilter(this.auth.ses(), this.log);
      this.log('[live] 央视分区网络拦截已装');
    } catch (e) {
      this.log('[live] 装网络拦截失败：' + (e instanceof Error ? e.message : String(e)));
    }
  }

  /** 退出清理：卸掉网络拦截 */
  dispose(): void {
    try { this.disposeNetFilter?.(); } catch { /* */ }
    this.disposeNetFilter = null;
  }

  /* ============================================================
     频道清单
     ============================================================ */

  /**
   * 全量清单。
   *
   * 顺序是产品要求：**自定义源 → 央视 18 台 → 精选卫视**。
   * 自定义源排最前，是因为用户自己贴的东西优先级最高；
   * 央视排第二（它是默认首选，界面默认选中 CCTV-1）。
   */
  catalog(): LiveChannel[] {
    this.ensureStarted();
    const custom = this.store.allChannels();
    const cctv = cctvChannels();
    const sat = satelliteChannels();
    // 自定义源里如果有央视同名的，标注一下（避免用户以为重复）
    return [...custom, ...cctv, ...sat];
  }

  /* ============================================================
     起播 / 切台
     ============================================================ */

  async playChannel(id: string): Promise<Result<LivePlayMeta>> {
    const list = this.catalog();
    const idx = list.findIndex((c) => c.id === id);
    if (idx < 0) return fail(appError('BAD_INPUT', '没找到这个频道'));
    const ch = list[idx];
    if (!ch) return fail(appError('BAD_INPUT', '没找到这个频道'));

    if (ch.kind === 'cctv') return this.playCctv(ch, list, idx);
    return this.playByMpv(ch, list, idx);
  }

  /** 上/下一台（按 catalog 顺序循环） */
  async stepChannel(delta: number): Promise<Result<LivePlayMeta>> {
    const list = this.catalog();
    if (!list.length) return fail(appError('BAD_INPUT', '没有可用频道'));
    const n = Number(delta) || 1;
    const base = this.current ? this.current.index : 0;
    const next = ((base + (n >= 0 ? 1 : -1)) % list.length + list.length) % list.length;
    const ch = list[next];
    if (!ch) return fail(appError('BAD_INPUT', '频道下标越界'));
    return this.playChannel(ch.id);
  }

  /**
   * 央视频道：走内嵌引擎。
   *
   * 顺序很关键：**先起引擎（= 视图铺好）再 load URL**。
   * 反过来的话播放器会按默认尺寸初始化，之后 resize 容易锁死（官网播放器有这个毛病）。
   */
  private async playCctv(ch: LiveChannel, list: LiveChannel[], index: number): Promise<Result<LivePlayMeta>> {
    const slug = ch.slug;
    if (!slug) return fail(appError('BAD_INPUT', '这个央视频道缺少 slug'));
    const myPlaySeq = ++this.playSeq;
    this.upgradeSeq++;
    this.resetIsolateStats();
    const url = this.opts.liveUrlFor
      ? this.opts.liveUrlFor(slug)
      : cctvLiveUrl(slug, CCTV_LIVE_URL_TEMPLATE);

    const r = await this.opts.stage.playEmbed({ url, isLive: true });
    if (myPlaySeq !== this.playSeq) return fail(appError('BAD_INPUT', '切台已取消'));
    if (!r.ok) return fail(appError('ENGINE', r.error ?? '央视页面打不开'));

    this.current = { channel: ch, list, index };
    // 开播后升档（登录态决定能到哪一档）
    void this.autoUpgradeAfterPlay();
    return ok(await this.buildMeta(ch, list, index));
  }

  /** 卫视 / 自定义源：走 mpv（支持逐台请求头 headers） */
  private async playByMpv(ch: LiveChannel, list: LiveChannel[], index: number): Promise<Result<LivePlayMeta>> {
    const url = String(ch.url || '').trim();
    if (!url) return fail(appError('BAD_INPUT', '这个频道没有可播放地址'));

    if (process.env[OFFLINE_ENV_KEY] === '1') {
      let host = '';
      try { host = new URL(url).hostname; } catch { host = ''; }
      if (!isLoopback(host)) {
        return fail(appError('OFFLINE_BLOCKED',
          `离线模式不允许播放外部地址（${host || url.slice(0, 40)}）。`,
          `${OFFLINE_ENV_KEY}=1 时只允许 127.0.0.1 / localhost。`));
      }
    }

    const myPlaySeq = ++this.playSeq;
    this.upgradeSeq++;
    this.resetIsolateStats();
    const r = await this.opts.stage.play({
      url,
      isLive: true,
      ...(ch.headers ? { headers: ch.headers } : {}),
    });
    if (myPlaySeq !== this.playSeq) return fail(appError('BAD_INPUT', '切台已取消'));
    if (!r.ok) return fail(appError('ENGINE', r.error ?? '播放器起不来'));
    this.current = { channel: ch, list, index };
    return ok(await this.buildMeta(ch, list, index));
  }

  async stop(): Promise<Result<void>> {
    this.playSeq++;
    this.upgradeSeq++;
    this.resetIsolateStats();
    const cur = this.current;
    this.current = null;
    // 两种引擎都清一遍（幂等）
    try { await this.opts.mpv.stop(); } catch { /* */ }
    try { await this.opts.stage.setEngine(null); } catch { /* */ }
    /**
     * **兜底强制销毁内嵌视图**。
     *
     * `setEngine(null)` 只在 `active` 非空时才 stop+dispose；如果状态机因为
     * 任何原因已经认为"没有活跃引擎"，而内嵌视图其实还挂在主窗口上，
     * 它就会留在那里 —— 那正是用户实测的"切页后侧栏点不动"（视图在拦截鼠标）。
     * 所以这里无条件再 dispose 一次（`dispose()` 是幂等的）。
     */
    try { await this.opts.embed.dispose(); } catch { /* */ }
    this.log('[live] 已停止' + (cur ? `（${cur.channel.name}）` : ''));
    return ok(undefined);
  }

  /* ============================================================
     播放态
     ============================================================ */

  private async buildMeta(ch: LiveChannel, list: LiveChannel[], index: number): Promise<LivePlayMeta> {
    const isCctv = ch.kind === 'cctv';
    const st = await this.auth.status();
    let qualities: LiveQuality[] = [];
    let realW = 0;
    let realH = 0;
    let muted = false;
    let vol = 100;
    let qualityId = '';
    let paused = false;
    if (isCctv) {
      /** v4.2.7：清晰度 + 分辨率 + 音量合并为一次 executeJavaScript（snapshot） */
      const snap = await this.opts.embed.snapshot();
      if (snap) {
        qualities = Array.isArray(snap.qualities) ? snap.qualities : [];
        realW = snap.videoWidth ?? 0; realH = snap.videoHeight ?? 0;
        muted = !!snap.muted; vol = snap.volume ?? 100; qualityId = snap.qualityId || '';
        paused = !!snap.paused;
      }
    } else {
      const s = this.opts.mpv.getState();
      realW = s.width; realH = s.height;
      vol = s.volume;
      muted = s.muted;
      paused = !!s.paused;
    }
    return {
      channelId: ch.id,
      channelName: ch.name,
      kind: ch.kind,
      index,
      total: list.length,
      qualities,
      qualityId,
      loggedIn: st.loggedIn,
      videoWidth: realW,
      videoHeight: realH,
      muted,
      volume: vol,
      paused,
    };
  }

  /** 当前播放态（HUD/界面轮询） */
  async playMeta(): Promise<LivePlayMeta | null> {
    const cur = this.current;
    if (!cur) return null;
    return this.buildMeta(cur.channel, cur.list, cur.index);
  }

  /* ============================================================
     央视登录 / 画质
     ============================================================ */

  /**
   * 打开央视登录窗。
   *
   * 登录成功后**立刻做三件事**（少一件用户就看到"登录了但没变 1080P"）：
   *  ① 刷新当前央视频道页面（让登录 Cookie 生效）；
   *  ② 重新自动升档（这次带上"已登录"，能选 VIP 档）；
   *  ③ 回传新的 playMeta（HUD/界面立刻显示 1080P）。
   */
  async login(): Promise<Result<CctvAccountStatus>> {
    const st = await this.auth.openLoginWindow(this.opts.mainWindow);
    if (!st) return fail(appError('AUTH', '登录没有完成（窗口被关闭或超时），请重试'));
    await this.afterLogin();
    return ok(st);
  }

  /** 登录成功后的联动（也供验收直接调用） */
  async afterLogin(): Promise<void> {
    const cur = this.current;
    if (!cur || cur.channel.kind !== 'cctv') {
      this.log('[live] 登录成功；当前不在央视频道，只更新账号态');
      return;
    }
    this.log('[live] 登录成功 → 刷新央视频道并升档');
    await this.reloadCurrentAndUpgrade();
  }

  /**
   * 重载当前央视页 + 升档。
   *
   * 为什么必须 **重载** 而不是只升档：很多档位的**地址本身**是登录后才下发的，
   * 不换页面拿不到新地址（只点档位会失败或者黑屏）。
   */
  private async reloadCurrentAndUpgrade(): Promise<void> {
    const cur = this.current;
    if (!cur || cur.channel.kind !== 'cctv' || !cur.channel.slug) return;
    const slug = cur.channel.slug;
    const url = this.opts.liveUrlFor
      ? this.opts.liveUrlFor(slug)
      : cctvLiveUrl(slug, CCTV_LIVE_URL_TEMPLATE);
    const r = await this.opts.stage.playEmbed({ url, isLive: true });
    if (!r.ok) {
      this.log('[live] 重载央视频道失败：' + (r.error ?? ''));
      return;
    }
    await this.autoUpgradeAfterPlay();
  }

  /**
   * 开播后自动升档（带 `upgradeSeq` 代次取消令牌：切台立即作废旧台升档循环并启动新台升档）。
   */
  private async autoUpgradeAfterPlay(): Promise<void> {
    const seq = ++this.upgradeSeq;
    const stale = (): boolean => seq !== this.upgradeSeq || !this.current || this.current.channel.kind !== 'cctv';
    const st = await this.auth.status();
    if (stale()) return;
    for (let i = 0; i < 8; i++) {
      if (stale()) return;
      let qs = await this.opts.embed.qualities();
      if (stale()) return;
      if (qs.length === 0) {
        if (i < 4) await this.opts.embed.openQualityMenu();
        if (stale()) return;
        await sleep(600);
        if (stale()) return;
        qs = await this.opts.embed.qualities();
        if (stale()) return;
      }
      if (qs.length > 0) {
        let prevId = '';
        for (const q of qs) { if (q.selected) { prevId = q.id; break; } }
        const r = await this.opts.embed.autoUpgradeQuality(st.loggedIn);
        if (stale()) return;
        this.log(`[live] 自动升档：${r.ok ? r.label : (r.error ?? '失败')}（登录=${st.loggedIn ? 'Y' : 'n'}）`);
        if (r.ok && !st.loggedIn && r.qualityId && r.qualityId !== prevId) {
          let snap = null;
          for (let k = 0; k < 4; k++) {
            await sleep(800);
            if (stale()) return;
            snap = await this.opts.embed.snapshot();
            if (stale()) return;
            if (snap && snap.playing && !snap.loginMask) break;
          }
          if (!stale() && snap && (snap.loginMask || !snap.playing)) {
            this.log('[live] 未登录升档后出现登录罩/暂停 → 拉黑该档并回退 ' + (prevId || '(≤720P 安全档)'));
            await this.opts.embed.markQualityFailed(r.qualityId).catch(() => { /* */ });
            if (prevId) { await this.opts.embed.setQuality(prevId); }
            else { await this.opts.embed.fallbackSafeQuality(720); }
          }
        }
        return;
      }
      await sleep(600);
    }
    if (!stale()) {
      this.log('[live] 一直没读到清晰度列表（播放器可能没起来）');
    }
  }

  async status(): Promise<CctvAccountStatus> {
    return this.auth.status();
  }

  /** 登录窗尺寸诊断（只读；窗口是 show:false，验收靠它断言尺寸） */
  loginWindowBox(): { width: number; height: number; x: number; y: number } | null {
    return this.auth.loginWindowBox();
  }

  async logout(): Promise<void> {
    await this.auth.logout();
    // 登出后当前央视页的"已登录才有的档位"会失效 → 降回免登录最高清
    const cur = this.current;
    if (cur && cur.channel.kind === 'cctv') {
      await this.reloadCurrentAndUpgrade();
    }
  }

  /** 清晰度列表（央视；其它源返回空） */
  async qualities(): Promise<LiveQuality[]> {
    const cur = this.current;
    if (!cur || cur.channel.kind !== 'cctv') return [];
    return this.opts.embed.qualities();
  }

  /**
   * **按 id 查频道类型**（v4.1.0）：`live:playChannel` 需要在起播前就知道
   * 目标是不是央视 —— 是的话必须先把热待命的 mpv 真退掉（互斥，避免抢音频）。
   * 查不到返回 `null`（走默认路径）。
   */
  channelKindOf(id: string): LiveSourceKind | null {
    this.ensureStarted();
    const ch = this.catalog().find((c) => c.id === id);
    return ch ? ch.kind : null;
  }

  /**
   * **打断正在进行的切台加载**（v4.1.0）。
   *
   * 用户连点 A → B → C 时，A 的门户页可能还在拉外链广告。
   * 这里 `webContents.stop()` 立刻掐断，把带宽和渲染留给最后点的那台。
   */
  abortPendingLoad(): void {
    try { this.opts.embed.abortPendingLoad(); } catch { /* 没在加载 */ }
  }

  /**
   * **央视内嵌播放器暂停 / 继续**（v4.0.4）。
   *
   * 只有当前台是央视时才操作内嵌 `<video>`；其它（卫视/自定义）返回 null
   * 让上层落到 mpv 通道。返回切换后是否暂停。
   */
  async toggleEmbedPause(): Promise<boolean | null> {
    const cur = this.current;
    if (!cur || cur.channel.kind !== 'cctv') return null;
    return this.opts.embed.togglePause();
  }

  /** v4.6.6：按目标态显式暂停/继续内嵌直播（一起看同步不反相） */
  async setEmbedPaused(paused: boolean): Promise<boolean | null> {
    const cur = this.current;
    if (!cur || cur.channel.kind !== 'cctv') return null;
    return this.opts.embed.setPaused(!!paused);
  }

  /**
   * 切清晰度。
   *
   * **需要登录却未登录时直接给白话错误**，不去点（点了也没用，还容易把播放器搞黑）。
   */
  async setQuality(id: string): Promise<LiveQualitySwitchResult> {
    const cur = this.current;
    if (!cur || cur.channel.kind !== 'cctv') {
      return { ok: false, qualityId: id, label: '', error: '当前不是央视频道' };
    }
    const qs = await this.opts.embed.qualities();
    const q = qs.find((x) => x.id === id);
    if (!q) return { ok: false, qualityId: id, label: '', error: '没找到这一档清晰度' };
    if (q.requiresLogin) {
      const st = await this.auth.status();
      if (!st.loggedIn) {
        return {
          ok: false, qualityId: id, label: q.label,
          error: '这一档需要登录央视才能看，点「登录央视解锁 1080P」',
        };
      }
    }
    const r = await this.opts.embed.setQuality(id);
    if (!r.ok) return { ok: false, qualityId: id, label: q.label, error: r.error ?? '切换失败' };
    return { ok: true, qualityId: r.qualityId, label: r.label };
  }

  /* ============================================================
     自定义源
     ============================================================ */

  sources(): LiveSourceRecord[] { this.ensureStarted(); return this.store.list(); }

  /**
   * 添加源。
   *
   * 本地文件：直接读+解析（离线可用）。
   * 网络地址：**必须联网拉取**，而离线验收要求 0 外连 ——
   * 所以这里在 `STARBASE_OFFLINE=1` 时直接拒绝网络源（而不是偷偷去连）。
   */
  async addSource(input: AddLiveSourceInput): Promise<Result<LiveSourceRecord>> {
    const url = String(input.url || '').trim();
    if (!url) {
      return this.store.add({
        ...(input.filePath ? { filePath: input.filePath } : {}),
        ...(input.name ? { name: input.name } : {}),
      });
    }
    if (process.env[OFFLINE_ENV_KEY] === '1') {
      return fail(appError('OFFLINE_BLOCKED', '离线模式下不能添加网络源（只支持本地文件）'));
    }
    const text = await this.fetchSourceText(url);
    if (!text.ok) return text;
    return this.store.addFromText({
      url,
      ...(input.name ? { name: input.name } : { name: guessSourceName(url) }),
      text: text.data,
    });
  }

  /** 拉取网络源文本（带 64MB 上限；仅在在线模式被调） */
  private async fetchSourceText(url: string): Promise<Result<string>> {
    const client = this.opts.client;
    if (!client) return fail(appError('NETWORK', '网络客户端没就绪'));
    const r = await client.request(url, { method: 'GET' });
    if (!r.ok) return r;
    if (r.data.status < 200 || r.data.status >= 300) {
      return fail(appError('NETWORK', `拉取源失败：HTTP ${r.data.status}`));
    }
    if (r.data.bytes > 64 * 1024 * 1024) {
      return fail(appError('BAD_INPUT', '源文件太大（超过 64MB）'));
    }
    return ok(r.data.text);
  }

  removeSource(id: string): Result<void> {
    return this.store.remove(id);
  }

  /**
   * 直播音量（0~100）。
   *
   * 央视内嵌与 mpv 都在这里统一入口：
   * 界面/HUD 不需要判当前是哪种引擎 —— 多一条分支就多一个"调音量没反应"的坑。
   */
  setVolume(v100: number): number {
    const cur = this.current;
    if (cur && cur.channel.kind === 'cctv') {
      return this.opts.stage.setEmbedVolume(Number(v100));
    }
    const n = Math.max(0, Math.min(100, Math.round(Number(v100) || 0)));
    void this.opts.mpv.setVolume(volume(n));
    return n;
  }

  /** 诊断：当前频道 id */
  currentChannelId(): string | null { return this.current?.channel.id ?? null; }

  /* ============================================================
     诊断（仅自动化验收用）
     ============================================================ */

  /**
   * 截内嵌视图画面（`webContents.capturePage`，**不碰桌面**）。
   *
   * 为什么需要它：`show:false` 下 CDP 的 `Page.captureScreenshot` 拿不到帧（实测超时），
   * 而验收要证明"最后屏幕上确实是视频而不是一块黑 + 一个二维码"。
   */
  async captureFrame(): Promise<Result<{ pngBase64: string; width: number; height: number }>> {
    const cur = this.current;
    if (!cur || cur.channel.kind !== 'cctv') {
      return fail(appError('BAD_INPUT', '当前不是在播央视频道，没有内嵌画面可截'));
    }
    const r = await this.opts.embed.capturePng();
    if (!r) return fail(appError('ENGINE', '截不到画面（内嵌视图可能已销毁）'));
    return ok(r);
  }

  /**
   * 记录隔离统计（由 EmbedEngine 的 `onReady` 回调注入）。
   *
   * ⚠ **`restricted` 只在显式传入时才覆盖**（v3.2.0）。
   *
   * 这个方法会被两个来源调用：
   *  · `injectAll` 的结构性快照（每轮导航，**不带** restricted）；
   *  · `startStatsWatch` 的 1.5s 轮询（带 restricted + 跨文档粘滞）。
   * 如果每次整体替换，后者的判定会被前者的 `undefined` 冲掉 ——
   * 真机症状就是"6 秒时状态卡正确出现，12 秒后消失"。
   */
  noteIsolateStats(s: {
    hiddenSiblings: number; hiddenOverlays: number; hasVideo: boolean; softKept?: number;
    restricted?: boolean; restrictionText?: string;
  }): void {
    this.lastIsolateStats = {
      hiddenSiblings: s.hiddenSiblings,
      hiddenOverlays: s.hiddenOverlays,
      hasVideo: s.hasVideo,
      softKept: s.softKept ?? 0,
      restricted: typeof s.restricted === 'boolean' ? s.restricted : this.lastIsolateStats.restricted,
      restrictionText: s.restrictionText ?? this.lastIsolateStats.restrictionText,
    };
  }

  /** 诊断：内嵌引擎状态 */
  embedDiag(): LiveEmbedDiag {
    const cur = this.current;
    /** 内嵌引擎的可选诊断方法（用类型守卫取，避免 LiveService 硬依赖 EmbedEngine 实现） */
    const e = this.opts.embed as unknown as {
      isViewVisible?(): boolean;
      viewBounds?(): { x: number; y: number; width: number; height: number } | null;
      blackoutCount?(): number;
    };
    const bounds = e.viewBounds?.() ?? null;
    return {
      mounted: this.opts.embed.isMounted?.() ?? false,
      pageUrl: this.opts.embed.currentPageUrl(),
      engineKind: this.opts.stage.activeKind(),
      isolatorLoaded: this.opts.embed.isolatorLoaded(),
      hiddenSiblings: this.lastIsolateStats.hiddenSiblings,
      hiddenOverlays: this.lastIsolateStats.hiddenOverlays,
      hasVideo: this.lastIsolateStats.hasVideo,
      currentChannel: cur?.channel.id ?? '',
      viewVisible: e.isViewVisible?.() ?? false,
      ...(bounds ? { viewBounds: bounds } : {}),
      softKept: this.lastIsolateStats.softKept ?? 0,
      /** 黑底护罩残留层数（v4.0.4，正常出画后必须 0） */
      blackoutCount: e.blackoutCount?.() ?? 0,
      restricted: !!this.lastIsolateStats.restricted,
      ...(this.lastIsolateStats.restrictionText && this.lastIsolateStats.restricted
        ? { restrictionText: this.lastIsolateStats.restrictionText } : {}),
    } as LiveEmbedDiag;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
