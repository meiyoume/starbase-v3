/**
 * **播放与生命周期调度控制器**（从 `ipc.ts` 独立拆出）。
 *
 * 集中管理：
 *  1. `mpv` 热保活与 2 分钟空闲回收（带播放态双保险与 `playbackSessionSeq` 代次）；
 *  2. 本地视频 / 夸克网盘 / 夸克分享 / 画质切换的统一播放编排（含 2.5s 跳尾纠偏代次校验与分享包字幕后台挂载）；
 *  3. 直播串行队列与最新点击抢占（`playChannel` / `stepChannel` / `stop` 口径完全对齐）；
 *  4. HUD 快照组装（`snapshot` / `snapshotHud`）。
 */
import type { BrowserWindow } from 'electron';
import type { HudSnapshot, IpcRet, SharePlayResult } from '../../shared/ipc-contract';
import type { LoadOptions, LoadResult, Result } from '../../shared/types';
import { appError, fail, ok } from '../../shared/types';
import type { SubtitleMountResult } from '../../shared/subtitle';
import { decideResume, formatClock } from '../../shared/library';
import { decodeHtmlEntities } from '../../shared/html-entities';
import type { MpvEngine } from '../stage/mpv-engine';
import type { StageCoordinator } from '../stage/stage-coordinator';
import type { QuarkService } from '../quark/service';
import type { LiveService } from '../cctv/live-service';
import type { LibraryStore } from '../library/store';
import { historyId } from '../library/store';
import type { ProgressTracker } from '../library/progress';
import { getDelay as getSubtitleDelay, prepareBundled, resetLast as resetSubtitleLast } from '../subtitle/service';
import type { HudWindow } from '../stage/hud-window';
import type { FxController } from '../fx/fx-controller';
import type { WatchPartyService } from '../watch-party/service';
import type { WatchPartyPlayback } from '../../shared/watch-party';
import { parseShareText } from '../quark/share-parser';
import { rlog } from '../log/runtime-log';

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

export interface PlaybackControllerOptions {
  readonly mainWindow: BrowserWindow;
  readonly mpv: MpvEngine;
  readonly stage: StageCoordinator;
  readonly fxController: FxController;
  readonly quark?: QuarkService;
  readonly live?: LiveService;
  readonly library?: LibraryStore;
  readonly progress?: ProgressTracker;
  readonly hud?: HudWindow;
  readonly ensureHud?: () => Promise<boolean>;
  readonly watchParty?: WatchPartyService;
  readonly log: (msg: string) => void;
}

export class PlaybackController {
  private readonly mainWindow: BrowserWindow;
  private readonly mpv: MpvEngine;
  private readonly stage: StageCoordinator;
  private readonly fxController: FxController;
  private readonly quark?: QuarkService;
  private readonly live?: LiveService;
  private readonly library?: LibraryStore;
  private readonly progress?: ProgressTracker;
  private readonly hud?: HudWindow;
  private readonly ensureHud?: () => Promise<boolean>;
  private readonly watchParty?: WatchPartyService;
  private readonly log: (msg: string) => void;

  private readonly mpvIdleRecycleMs: number;
  private mpvIdleTimer: NodeJS.Timeout | null = null;
  private mpvStopSeq = 0;
  /** 全局播放会话代次：任何起播/停播/切台均递增，防止换档 2.5s 纠偏、后台字幕挂载或取消加载后偷跑起播 */
  private playbackSessionSeq = 0;
  /** 最近一次主动停播时的会话代次（用于区分「用户主动退出」与「被新片抢占」） */
  private lastStoppedSessionSeq = 0;

  private liveChain: Promise<unknown> = Promise.resolve();
  private liveReqSeq = 0;

  /** 一起看本地播放状态差分追踪（自动捕获点击画面暂停、空格、倍速、拖动与 5s 心跳） */
  private lastWpPaused: boolean | null = null;
  private lastWpSpeed = 1;
  private lastWpPos = 0;
  private lastWpAt = 0;
  private pendingWpAlign = false;

  constructor(opts: PlaybackControllerOptions) {
    this.mainWindow = opts.mainWindow;
    this.mpv = opts.mpv;
    this.stage = opts.stage;
    this.fxController = opts.fxController;
    this.quark = opts.quark;
    this.live = opts.live;
    this.library = opts.library;
    this.progress = opts.progress;
    this.hud = opts.hud;
    this.ensureHud = opts.ensureHud;
    this.watchParty = opts.watchParty;
    this.log = opts.log;

    const raw = Number(process.env['STARBASE_MPV_IDLE_MS'] || 0);
    this.mpvIdleRecycleMs = Number.isFinite(raw) && raw >= 1000 ? Math.round(raw) : 2 * 60 * 1000;

    /** file-loaded 到达后主动补推一次完整 HUD 快照，确保内封音轨/字幕轨与真实片名立刻送达全屏 HUD */
    if (typeof this.mpv.onEvent === 'function') {
      this.mpv.onEvent((ev) => {
        if (ev.kind !== 'file-loaded') return;
        const t = setTimeout(() => { this.pushHudSnapshot(); }, 180);
        t.unref?.();
      });
    }
  }

  /** 向全屏 HUD 推送最新权威快照（换片 / 停播 / 切台 / 切画质 / 挂字幕后必须调用） */
  pushHudSnapshot(): void {
    if (!this.hud) return;
    void this.snapshotHud()
      .then((snap) => { this.hud?.send('evt:snapshot', snap); })
      .catch(() => { /* HUD 未创建或已销毁 */ });
  }

  get currentSessionSeq(): number {
    return this.playbackSessionSeq;
  }

  /**
   * 开启一次待播放会话（用于解析夸克分享/转存/拿直链等前置异步阶段）。
   * 若期间用户点退出 / 按 Esc（`stopMpv` / `stopLive`）或发起更新的起播，
   * `isSessionCurrent(seq)` 会立即变 false，彻底杜绝退出后后台继续拉起 mpv 放音。
   */
  beginPendingSession(): number {
    this.cancelMpvIdleRecycle();
    this.mpvStopSeq++;
    return ++this.playbackSessionSeq;
  }

  isSessionCurrent(seq: number): boolean {
    return this.playbackSessionSeq === seq;
  }

  /** 若本次会话已因用户主动退出而作废，立刻清理可能刚建起来的 mpv 窗口与声音 */
  private cleanupIfStopped(sessionSeq: number): void {
    if (this.playbackSessionSeq === sessionSeq) return;
    if (this.playbackSessionSeq !== this.lastStoppedSessionSeq) return;
    try { this.stage.hideMpvWindowNow('cancelled'); } catch { /* */ }
    try { this.stage.forgetMpvWindow(); } catch { /* */ }
    try { this.stage.detachActiveEngine(); } catch { /* */ }
    void (async () => {
      if (this.playbackSessionSeq !== this.lastStoppedSessionSeq) return;
      try { await this.mpv.stop(); } catch { /* */ }
      if (this.playbackSessionSeq !== this.lastStoppedSessionSeq) return;
      try { await this.mpv.releaseFilters(); } catch { /* */ }
    })();
    if (this.quark) {
      void this.quark.stopPlayback().catch(() => { /* */ });
    }
  }

  cancelMpvIdleRecycle(): void {
    if (this.mpvIdleTimer) {
      clearTimeout(this.mpvIdleTimer);
      this.mpvIdleTimer = null;
    }
  }

  reapMpvNow(why: string, sync = false): void {
    this.cancelMpvIdleRecycle();
    this.fxController.stopAllWatches();
    if (sync) {
      try { this.mpv.disposeSync(); } catch { /* 已退出 */ }
      rlog('mpv', `热保活回收（同步）：${why}`);
      try { this.stage.forgetMpvWindow(); } catch { /* */ }
      return;
    }
    void (async () => {
      try {
        try { await this.mpv.releaseFilters(); } catch { /* */ }
        await this.mpv.dispose();
        rlog('mpv', `热保活回收：${why}`);
        try { this.stage.forgetMpvWindow(); } catch { /* */ }
      } catch { /* 已退出 */ }
    })();
  }

  armMpvIdleRecycle(): void {
    this.cancelMpvIdleRecycle();
    this.mpvIdleTimer = setTimeout(() => {
      this.mpvIdleTimer = null;
      let playing = false;
      try { playing = !!this.mpv.getState().playing; } catch { /* */ }
      let mpvActive = false;
      try { mpvActive = this.stage.activeKind() === 'mpv'; } catch { /* */ }
      if (playing || mpvActive) {
        rlog('mpv', `热保活：到期但 mpv 仍在播（playing=${playing} active=${mpvActive}）→ 放弃回收`);
        return;
      }
      rlog('mpv', `热保活：空闲超过 ${Math.round(this.mpvIdleRecycleMs / 1000)}s，回收 mpv.exe`);
      this.reapMpvNow('空闲超时');
    }, this.mpvIdleRecycleMs);
    this.mpvIdleTimer.unref?.();
  }

  /* ============================================================
     mpv 点播起播与热待命停播
     ============================================================ */

  private trackLocalStart(opts: LoadOptions): void {
    const u = String(opts.url || '').trim();
    const isLocal = /^file:\/\//i.test(u) || /^[a-z]:[\\/]/i.test(u);
    if (!isLocal) return;
    try {
      const fp = /^file:\/\//i.test(u) ? decodeURIComponent(u.replace(/^file:\/\/\/?/i, '')).replace(/\//g, '\\') : u;
      const title = displayTitleOf(opts.title, fp.replace(/^.*[\\/]/, ''));
      this.progress?.begin({ title: title || '本地视频', sourceType: 'local', filePath: fp });
      this.watchParty?.notifyLocalMedia({ kind: 'local', title: title || '本地视频' }, { positionSec: opts.startSec ?? 0, paused: false });
    } catch { /* */ }
  }

  async loadMpv(opts: LoadOptions): Promise<LoadResult> {
    this.cancelMpvIdleRecycle();
    this.mpvStopSeq++;
    this.lastWpPaused = null;
    this.lastWpAt = 0;
    const sessionSeq = ++this.playbackSessionSeq;
    await this.ensureHud?.().catch(() => false);
    if (!this.isSessionCurrent(sessionSeq)) return { ok: false, error: '已取消本次播放' };
    resetSubtitleLast();
    const r = await this.stage.play(opts);
    if (!this.isSessionCurrent(sessionSeq)) {
      this.cleanupIfStopped(sessionSeq);
      return { ok: false, error: '已取消本次播放' };
    }
    if (r.ok) {
      this.fxController.resetMediaSizeCache();
      this.trackLocalStart(opts);
      await this.afterLiveStarted();
      if (!this.isSessionCurrent(sessionSeq)) {
        this.cleanupIfStopped(sessionSeq);
        return { ok: false, error: '已取消本次播放' };
      }
      this.pushHudSnapshot();
      void this.fxController.syncForCurrentMedia().catch((err: unknown) => {
        rlog('fx', `重算增强链异常：${err instanceof Error ? err.message : String(err)}`);
      });
    }
    return r;
  }

  async stopMpv(): Promise<void> {
    const mySeq = ++this.mpvStopSeq;
    const mySession = ++this.playbackSessionSeq;
    this.lastStoppedSessionSeq = mySession;
    this.lastWpPaused = null;
    this.lastWpAt = 0;
    const tStop0 = Date.now();

    /** 第一行同步作废一切在途的夸克分享转存/直链解析，彻底杜绝退出后后台偷播 */
    try { this.quark?.cancelPendingPlay(); } catch { /* */ }

    /** 停播前同步 flush 并结束当前进度追踪，避免丢失最后 10 秒进度 */
    try { this.progress?.stop('停止播放'); } catch { /* */ }
    resetSubtitleLast();

    // 停播即停掉补帧丢帧监视与 OSD 定时器，杜绝热待命期间每秒 14+ 次 IPC 空转
    this.fxController.stopAllWatches();

    try { this.stage.hideMpvWindowNow('mpv:stop'); } catch { /* */ }
    const tHide = Date.now() - tStop0;
    try { this.stage.forgetMpvWindow(); } catch { /* */ }
    try { this.stage.detachActiveEngine(); } catch { /* */ }

    setImmediate(() => {
      if (this.playbackSessionSeq !== mySession) return;
      try { this.stage.hideHudForIdle('mpv:stop'); } catch { /* */ }
    });

    // 异步停止与清滤镜前先校验代次，防止紧随的新片起播被旧停播误清空
    void (async () => {
      if (this.playbackSessionSeq !== mySession) return;
      try { await this.mpv.stop(); } catch { /* */ }
      if (this.playbackSessionSeq !== mySession) return;
      try { await this.mpv.releaseFilters(); } catch { /* */ }
    })();

    if (this.quark) {
      void this.quark.stopPlayback().catch(() => { /* */ });
    }

    if (mySeq === this.mpvStopSeq) this.armMpvIdleRecycle();
    this.pushHudSnapshot();
    rlog('mpv', `mpv:stop 完成 ${Date.now() - tStop0}ms（隐窗 ${tHide}ms）`);
  }

  /* ============================================================
     字幕挂载复用
     ============================================================ */

  async addSubtitleAndSelect(filePath: string, label = ''): Promise<number> {
    await this.mpv.addSubtitle(filePath, label);
    const tracks = await this.mpv.getTracks();
    const added = [...tracks].reverse().find((t) => t.type === 'sub' && t.external);
    if (!added) return 0;
    try { await this.mpv.setTrack('sub', added.id); } catch { /* */ }
    return added.id;
  }

  async applySubtitleMount(r: SubtitleMountResult): Promise<SubtitleMountResult> {
    const label = String(r.label || '').trim();
    const trackId = await this.addSubtitleAndSelect(r.path, label);
    const delaySec = await getSubtitleDelay(this.mpv);
    this.pushHudSnapshot();
    return { ...r, trackId, delaySec };
  }

  /* ============================================================
     夸克起播与换画质
     ============================================================ */

  async setQuarkQuality(id: string): Promise<Result<{ quality: string; positionSec: number }>> {
    if (!this.quark) return fail(appError('UNKNOWN', '夸克模块没启动，请重启软件'));
    const pos = this.mpv.getState().positionSec;
    const r = this.quark.setQuality(id);
    if (!r.ok) return r;
    this.cancelMpvIdleRecycle();
    this.mpvStopSeq++;
    this.lastWpPaused = null;
    this.lastWpAt = 0;
    const sessionSeq = ++this.playbackSessionSeq;

    const loaded = await this.stage.play({
      url: r.data.streamUrl,
      ...(pos > 0.5 ? { startSec: pos, awaitSeek: true } : {}),
    });
    if (!this.isSessionCurrent(sessionSeq)) {
      this.cleanupIfStopped(sessionSeq);
      return fail(appError('BAD_INPUT', '已取消本次播放'));
    }
    if (!loaded.ok) return fail(appError('ENGINE', loaded.error ?? '换档后播放器起不来'));

    if (pos > 0.5) {
      try {
        const st = Number(this.mpv.getState().positionSec);
        if (Number.isFinite(st) && Math.abs(st - pos) > 5) {
          rlog('quark', `换档后位置落在 ${st.toFixed(1)}s（目标 ${pos.toFixed(1)}s），补一次 seek`);
          await this.mpv.seek(pos);
        }
      } catch { /* */ }

      const guard = setTimeout(() => {
        if (this.playbackSessionSeq !== sessionSeq) return;
        void (async () => {
          try {
            if (this.playbackSessionSeq !== sessionSeq) return;
            const st = Number(this.mpv.getState().positionSec);
            const dur = Number(this.mpv.getState().durationSec);
            if (!Number.isFinite(st) || !Number.isFinite(dur) || dur <= 0) return;
            const nearEnd = (t: number): boolean => t >= dur * 0.95;
            if (nearEnd(pos) || !nearEnd(st)) return;
            rlog('quark', `换档后播放头跳到片尾（${st.toFixed(1)}s/${dur.toFixed(1)}s，目标 ${pos.toFixed(1)}s），拉回`);
            await this.mpv.seek(pos);
            await this.mpv.setPaused(false);
          } catch { /* */ }
        })();
      }, 2500);
      guard.unref?.();
    }

    await this.stage.relayoutActive();
    this.fxController.resetMediaSizeCache();
    this.pushHudSnapshot();
    void this.fxController.syncForCurrentMedia().catch((err: unknown) => {
      rlog('fx', `换档后重算增强链异常：${err instanceof Error ? err.message : String(err)}`);
    });
    return ok({ quality: r.data.quality, positionSec: pos });
  }

  /** 若本次会话已因用户主动退出或切新片作废，清理残留并返回取消错误 */
  private abortIfCancelled(sessionSeq: number): Result<never> | null {
    if (this.isSessionCurrent(sessionSeq)) return null;
    this.cleanupIfStopped(sessionSeq);
    return fail(appError('BAD_INPUT', '已取消本次播放'));
  }

  async playPrepared(prep: SharePlayResult, expectedSession?: number): Promise<Result<SharePlayResult>> {
    if (!prep.streamUrl) return fail(appError('NETWORK', '没拿到可播放的地址，请重试'));
    if (expectedSession !== undefined) { const c = this.abortIfCancelled(expectedSession); if (c) return c; }
    this.cancelMpvIdleRecycle();
    this.mpvStopSeq++;
    const sessionSeq = expectedSession !== undefined ? expectedSession : ++this.playbackSessionSeq;
    await this.ensureHud?.().catch(() => false);
    const c1 = this.abortIfCancelled(sessionSeq);
    if (c1) return c1;
    resetSubtitleLast();
    const t0 = Date.now();
    const sourceType = prep.shareKey ? 'quark-share' : 'quark';
    const shareKeyForHistory = prep.shareKey ? (prep.total > 1 ? `${prep.shareKey}#ep=${prep.index}` : prep.shareKey) : undefined;
    const hId = historyId({ sourceType, fid: prep.fid, shareKey: shareKeyForHistory });
    let startSec = 0;
    let resumeHint: {
      resume: boolean; atSec: number; percent: number; currentTime: number; duration: number;
      reason: 'too-early' | 'finished' | 'invalid' | '';
    } = { resume: false, atSec: 0, percent: 0, currentTime: 0, duration: 0, reason: '' };

    if (this.library && !this.watchParty?.isApplyingRemoteMedia()) {
      const h = this.library.getHistory(hId);
      if (h) {
        const d = decideResume(h.currentTime, h.duration);
        resumeHint = {
          resume: d.action === 'resume', atSec: d.action === 'resume' ? d.atSec : 0,
          percent: h.percent, currentTime: h.currentTime, duration: h.duration,
          reason: d.action === 'resume' ? '' : d.reason,
        };
        if (d.action === 'resume') {
          startSec = d.atSec;
          this.log(`[play] 断点续播：${prep.title} 从 ${formatClock(d.atSec)} 继续（${h.percent}%）`);
        } else {
          this.log(`[play] 从头播放：${prep.title}（${d.reason}，上次 ${h.currentTime.toFixed(0)}s/${h.duration.toFixed(0)}s）`);
        }
      }
    }

    this.log(`[play] 交给 mpv：${prep.title}（第 ${prep.index + 1}/${prep.total} 集）${startSec > 0 ? ' seek=' + startSec.toFixed(1) + 's' : ''}`);
    const r = await this.stage.play({ url: prep.streamUrl, title: prep.title, ...(startSec > 0 ? { startSec } : {}) });
    const c2 = this.abortIfCancelled(sessionSeq);
    if (c2) return c2;
    this.log(`[play] mpv 起播${r.ok ? '完成' : '失败：' + (r.error ?? '')}（${Date.now() - t0}ms）`);
    if (!r.ok) return fail(appError('ENGINE', r.error ?? '播放器起不来'));

    try {
      this.progress?.begin({ title: prep.title, sourceType, fid: prep.fid, shareKey: shareKeyForHistory ?? '' });
    } catch { /* */ }
    this.resetWatchPartyTrack();
    if (this.watchParty?.isApplyingRemoteMedia()) {
      this.pendingWpAlign = true;
    }
    this.emitWatchPartyShareMedia(prep, startSec);

    await this.stage.relayoutActive();
    if (!this.isSessionCurrent(sessionSeq)) {
      this.cleanupIfStopped(sessionSeq);
      return fail(appError('BAD_INPUT', '已取消本次播放'));
    }
    this.fxController.resetMediaSizeCache();
    this.pushHudSnapshot();
    void this.fxController.syncForCurrentMedia().catch((err: unknown) => {
      rlog('fx', `夸克起播后重算增强链异常：${err instanceof Error ? err.message : String(err)}`);
    });

    if (this.quark) {
      const pending = this.quark.takeBundledSubtitle();
      if (pending) {
        void (async () => {
          try {
            const t1 = Date.now();
            const bytes = await this.quark!.downloadOwnFile(pending.fid);
            if (!bytes || this.playbackSessionSeq !== sessionSeq) return;
            const m = prepareBundled(bytes);
            if ('error' in m) { rlog('subtitle', `分享包内字幕不可用：${m.error}`); return; }
            if (this.playbackSessionSeq !== sessionSeq) return;
            const mounted = await this.applySubtitleMount(m);
            rlog('subtitle', `分享包内字幕已挂载：${pending.name} → 轨道 ${mounted.trackId}（${Date.now() - t1}ms，${m.encoding}${m.converted ? ' → UTF-8' : ''}）`);
          } catch (e) {
            rlog('subtitle', `分享包内字幕挂载失败：${e instanceof Error ? e.message : String(e)}`);
          }
        })();
      }
    }

    return ok({ ...prep, resumeHint });
  }

  /* ============================================================
     直播串行队列与最新点击抢占
     ============================================================ */

  private liveSerial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.liveChain.then(fn, fn);
    this.liveChain = run.catch(() => undefined);
    return run;
  }

  async afterLiveStarted(): Promise<void> {
    try { await this.stage.relayoutActive(); } catch { /* */ }
  }

  async playLiveChannel(id: string): Promise<IpcRet<'live:playChannel'>> {
    if (!this.live) return fail(appError('UNKNOWN', '直播模块没启动，请重启软件'));
    await this.ensureHud?.().catch(() => false);
    const t0 = Date.now();
    rlog('live', `起播请求：${id}`);
    this.cancelMpvIdleRecycle();
    this.mpvStopSeq++;
    this.playbackSessionSeq++;
    const myReq = ++this.liveReqSeq;
    try { this.live.abortPendingLoad(); } catch { /* */ }
    if (this.live.channelKindOf(String(id || '')) === 'cctv') {
      /** 仅当 mpv 仍在跑或为当前活跃引擎时才执行回收，避免 CCTV 内部切台误清空 embed 布局代次 */
      if (this.mpv.getPid() !== null || this.stage.activeKind() === 'mpv') {
        this.reapMpvNow('切央视内嵌互斥', true);
      }
    }
    return this.liveSerial(async () => {
      if (myReq !== this.liveReqSeq) {
        rlog('live', `起播跳过（已被更新的点击抢占）：${id}`);
        return fail(appError('UNKNOWN', '已被更新的切台请求取代'));
      }
      try {
        const r = await this.live!.playChannel(String(id || ''));
        if (myReq !== this.liveReqSeq) {
          rlog('live', `起播结果丢弃（期间又点了新台）：${id}`);
          return fail(appError('UNKNOWN', '已被更新的切台请求取代'));
        }
        if (r.ok) {
          rlog('live', `起播成功：${r.data.channelName}（${Date.now() - t0}ms，共 ${r.data.total} 台）`);
          await this.afterLiveStarted();
          this.pushHudSnapshot();
          this.watchParty?.notifyLocalMedia({ kind: 'live', title: r.data.channelName, channelId: r.data.channelId }, { paused: false, positionSec: 0 });
        } else {
          rlog('live', `起播失败：${r.error.message}（${Date.now() - t0}ms）`);
          try { this.mainWindow.webContents.send('evt:error', `频道打不开：${r.error.message}`); } catch { /* */ }
        }
        return r;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        rlog('live', `起播异常：${msg}（${Date.now() - t0}ms）`);
        try { this.mainWindow.webContents.send('evt:error', `频道打不开：${msg}`); } catch { /* */ }
        return fail(appError('ENGINE', msg));
      }
    });
  }

  async stepLiveChannel(delta: number): Promise<IpcRet<'live:stepChannel'>> {
    if (!this.live) return fail(appError('UNKNOWN', '直播模块没启动，请重启软件'));
    await this.ensureHud?.().catch(() => false);
    this.cancelMpvIdleRecycle();
    this.mpvStopSeq++;
    this.playbackSessionSeq++;
    const myReq = ++this.liveReqSeq;
    try { this.live.abortPendingLoad(); } catch { /* */ }
    return this.liveSerial(async () => {
      if (myReq !== this.liveReqSeq) {
        return fail(appError('UNKNOWN', '已被更新的切台请求取代'));
      }
      const r = await this.live!.stepChannel(Number(delta) || 1);
      if (r.ok) {
        await this.afterLiveStarted();
        this.pushHudSnapshot();
        this.watchParty?.notifyLocalMedia({ kind: 'live', title: r.data.channelName, channelId: r.data.channelId }, { paused: false, positionSec: 0 });
      }
      return r;
    });
  }

  async stopLive(): Promise<Result<void>> {
    this.liveReqSeq++;
    const mySession = ++this.playbackSessionSeq;
    this.lastStoppedSessionSeq = mySession;
    try { this.quark?.cancelPendingPlay(); } catch { /* */ }
    this.fxController.stopAllWatches();
    try { this.stage.hideHudForIdle('live:stop'); } catch { /* */ }
    try { this.stage.embedEngine()?.hideView?.(); } catch { /* */ }
    try { this.live?.abortPendingLoad(); } catch { /* */ }
    if (!this.live) return fail(appError('UNKNOWN', '直播模块没启动，请重启软件'));
    return this.liveSerial(async () => {
      const r = await this.live!.stop();
      if (this.mpv.isReady()) {
        try { this.stage.hideMpvWindowNow('live:stop'); } catch { /* */ }
        try { await this.mpv.stop(); } catch { /* */ }
        try { await this.mpv.releaseFilters(); } catch { /* */ }
        this.armMpvIdleRecycle();
      }
      try { this.stage.forgetMpvWindow(); } catch { /* */ }
      try { this.stage.hideHudForIdle('live:stop 收尾'); } catch { /* */ }
      this.pushHudSnapshot();
      return r;
    });
  }

  /* ============================================================
     一起看（Watch Party）双向播放同步桥接
     ============================================================ */

  private resetWatchPartyTrack(): void {
    this.lastWpPaused = null;
    this.lastWpSpeed = 1;
    this.lastWpPos = 0;
    this.lastWpAt = 0;
  }

  /** 收到远端媒体后对齐进度：若 mpv 已出帧立即对齐，未出帧则挂起等待首帧就绪瞬间自动对齐 */
  syncWatchPartyWhenReady(): void {
    if (!this.watchParty?.isConnected()) return;
    if (this.mpv.getState().ready) {
      this.pendingWpAlign = false;
      this.watchParty.syncAfterRemoteMediaReady();
    } else {
      this.pendingWpAlign = true;
    }
  }

  private emitWatchPartyShareMedia(prep: SharePlayResult, startSec: number): void {
    if (!this.watchParty) return;
    const ctx = prep.browseContext;
    const ep = prep.episodes[prep.index];
    if (ctx?.shareId) {
      this.watchParty.notifyLocalMedia({
        kind: 'quark-share',
        title: prep.title,
        shareId: ctx.shareId,
        passcode: ctx.passcode || '',
        pdirFid: ctx.pdirFid || '0',
        crumbs: ctx.crumbs,
        episodeIndex: prep.index,
        ...(ep?.fid ? { episodeFid: ep.fid } : {}),
        ...(ep?.name ? { episodeName: ep.name } : {}),
      }, { positionSec: startSec, paused: false, speed: 1 });
      return;
    }
    if (prep.shareKey) {
      const parsed = parseShareText(prep.shareKey);
      if (parsed?.shareId) {
        this.watchParty.notifyLocalMedia({
          kind: 'quark-share',
          title: prep.title,
          shareId: parsed.shareId,
          passcode: parsed.passcode || '',
          episodeIndex: prep.index,
          ...(ep?.fid ? { episodeFid: ep.fid } : {}),
          ...(ep?.name ? { episodeName: ep.name } : {}),
        }, { positionSec: startSec, paused: false, speed: 1 });
        return;
      }
    }
    this.watchParty.notifyLocalMedia({ kind: 'local', title: prep.title }, { positionSec: startSec, paused: false, speed: 1 });
  }

  /** 显式 seek 上报（进度条拖动、方向键快进/快退立即同步给对方） */
  notifyWatchPartySeek(targetSec?: number): void {
    if (!this.watchParty?.isConnected() || this.watchParty.isApplyingRemoteControl()) return;
    const st = this.mpv.getState();
    const pos = typeof targetSec === 'number' && Number.isFinite(targetSec) ? Math.max(0, targetSec) : (st.positionSec ?? 0);
    this.lastWpPos = pos;
    this.lastWpAt = Date.now();
    this.watchParty.notifyLocalControl('seek', { positionSec: pos, paused: !!st.paused, speed: st.speed || 1 });
  }

  /** 4Hz 状态泵回调：自动感知画面单击暂停、空格暂停、倍速变更与心跳纠偏 */
  onMpvStateTick(s: import('../../shared/types').PlaybackState): void {
    if (!this.watchParty?.isConnected() || !s.ready) return;
    if (this.pendingWpAlign) {
      this.pendingWpAlign = false;
      this.watchParty.syncAfterRemoteMediaReady();
      return;
    }
    const now = Date.now();
    const pos = Number(s.positionSec) || 0;
    const speed = Number(s.speed) || 1;
    const paused = !!s.paused;

    if (this.watchParty.isApplyingRemoteControl()) {
      this.lastWpPaused = paused;
      this.lastWpSpeed = speed;
      this.lastWpPos = pos;
      this.lastWpAt = now;
      return;
    }

    if (this.lastWpPaused === null) {
      this.lastWpPaused = paused;
      this.lastWpSpeed = speed;
      this.lastWpPos = pos;
      this.lastWpAt = now;
      return;
    }

    if (paused !== this.lastWpPaused) {
      this.lastWpPaused = paused;
      this.lastWpPos = pos;
      this.lastWpAt = now;
      this.watchParty.notifyLocalControl(paused ? 'pause' : 'play', { positionSec: pos, paused, speed });
      return;
    }

    if (Math.abs(speed - this.lastWpSpeed) > 0.01) {
      this.lastWpSpeed = speed;
      this.lastWpPos = pos;
      this.lastWpAt = now;
      this.watchParty.notifyLocalControl('speed', { positionSec: pos, paused, speed });
      return;
    }

    if (this.lastWpAt > 0) {
      const dt = (now - this.lastWpAt) / 1000;
      const expected = paused ? this.lastWpPos : this.lastWpPos + dt * speed;
      if (Math.abs(pos - expected) > 2.6) {
        this.lastWpPos = pos;
        this.lastWpAt = now;
        this.watchParty.notifyLocalControl('seek', { positionSec: pos, paused, speed });
        return;
      }
    }

    this.lastWpPos = pos;
    this.lastWpAt = now;
    if (!paused) {
      this.watchParty.notifyLocalControl('heartbeat', { positionSec: pos, paused, speed });
    }
  }

  /** 执行来自对方的远端控制指令（带防回声与平滑漂移阈值） */
  applyWatchPartyControl(opts: {
    readonly action: 'play' | 'pause' | 'seek' | 'speed' | 'heartbeat';
    readonly playback: WatchPartyPlayback;
    readonly targetPositionSec: number;
  }): void {
    const kind = this.stage.activeKind();
    if (kind === 'embed') {
      if (opts.action === 'pause' || opts.action === 'play') {
        void this.live?.toggleEmbedPause().catch(() => { /* */ });
      }
      return;
    }
    const st = this.mpv.getState();
    if (!st.ready) return;
    const curPos = Number(st.positionSec) || 0;
    const drift = Math.abs(curPos - opts.targetPositionSec);
    this.lastWpPaused = opts.playback.paused;
    this.lastWpSpeed = opts.playback.speed;
    this.lastWpPos = opts.targetPositionSec;
    this.lastWpAt = Date.now();

    void (async () => {
      try {
        if (Math.abs((st.speed || 1) - opts.playback.speed) > 0.01) {
          await this.mpv.setSpeed(opts.playback.speed);
        }
        if (opts.action === 'pause') {
          await this.mpv.setPaused(true);
          if (drift > 0.6) await this.mpv.seek(opts.targetPositionSec);
        } else if (opts.action === 'play') {
          if (drift > 0.8) await this.mpv.seek(opts.targetPositionSec);
          await this.mpv.setPaused(false);
        } else if (opts.action === 'seek') {
          if (drift > 0.5) await this.mpv.seek(opts.targetPositionSec);
          if (st.paused !== opts.playback.paused) await this.mpv.setPaused(opts.playback.paused);
        } else if (opts.action === 'heartbeat') {
          if (st.paused !== opts.playback.paused) await this.mpv.setPaused(opts.playback.paused);
          if (!opts.playback.paused && drift > 2.2) await this.mpv.seek(opts.targetPositionSec);
        }
      } catch { /* mpv 尚未就绪或已退播 */ }
    })();
  }

  /* ============================================================
     HUD 快照
     ============================================================ */

  snapshot(): HudSnapshot {
    const g = this.stage.getGeometry();
    const st = this.mpv.getState();
    const meta = this.quark ? this.quark.playMeta() : null;
    const title = displayTitleOf(meta?.title, this.mpv.getTitle());
    return {
      state: st,
      tracks: [],
      title,
      fullscreen: g.fullscreen,
      menuOpen: this.stage.getFullscreenState().menuOpen,
      rect: g.displayPhysical,
      engine: this.stage.activeKind() ?? (st.ready ? 'mpv' : null),
      ...(meta ? { quark: meta } : {}),
    };
  }

  snapshotHud(): Promise<HudSnapshot> {
    return Promise.all([
      this.mpv.getTracks().catch(() => []),
      this.live ? this.live.playMeta().catch(() => null) : Promise.resolve(null),
    ]).then(([tracks, liveMeta]) => ({
      ...this.snapshot(),
      tracks,
      ...(liveMeta ? { live: liveMeta } : {}),
    })).catch(() => this.snapshot());
  }
}
