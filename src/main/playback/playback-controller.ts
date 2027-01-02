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
import { formatEpisodeLabel, isWeakTitle, pickRealTitle } from '../../shared/episode-titles';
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
import { DriftController } from '../watch-party/drift-controller';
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

  /** 一起看本地播放状态差分追踪（自动捕获点击画面暂停、空格、倍速、拖动与 2s 单源时钟心跳） */
  private lastWpPaused: boolean | null = null;
  private lastWpSpeed = 1;
  private lastWpPos = 0;
  private lastWpAt = 0;
  private pendingWpAlign = false;
  /** 逻辑倍速（与微变速追赶分离，防止临时 ±4~12% 追帧被误判成用户改倍速） */
  private wpNominalSpeed = 1;
  private wpRateNudging = false;
  private wpRateResetTimer: NodeJS.Timeout | null = null;
  private wpSpeedSuppressUntil = 0;
  private wpRecheckTimer: NodeJS.Timeout | null = null;
  private wpRecheckTimer2: NodeJS.Timeout | null = null;
  /** v5.0.0：确定性追帧控制器（集中管理四级纠偏、起播保护窗、硬跳冷却与 seek 提前量） */
  private readonly drift = new DriftController();
  /** v4.6.11 / v5.0.3：屏障稳定窗口 + 到期主动复查定时器（避免 paused=true 停泵后永久卡 12s/25s 超时） */
  private wpBarrierKey = '';
  private wpBarrierSettleUntil = 0;
  private wpBarrierSettleTimer: NodeJS.Timeout | null = null;
  private wpControlSeq = 0;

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

    /* v5.0.3：挂接画面单击/空格/方向键 0ms 直报一起看同步（屏障中也可立即响应并记 noteLocalSeek） */
    try {
      (this.stage as unknown as {
        setPlaybackSyncHooks?: (h: { onUserPause?: (p: boolean) => void; onUserSeek?: (t: number) => void } | null) => void;
      }).setPlaybackSyncHooks?.({
        onUserPause: (paused) => { this.notifyWatchPartyPause(paused); },
        onUserSeek: (targetSec) => { this.notifyWatchPartySeek(targetSec); },
      });
    } catch { /* 单测替身 */ }

    /** file-loaded 到达后主动补推一次完整 HUD 快照，确保内封音轨/字幕轨与真实片名立刻送达全屏 HUD */
    if (typeof this.mpv.onEvent === 'function') {
      this.mpv.onEvent((ev) => {
        if (ev.kind === 'playback-restart') {
          this.scheduleWpRecheck(350);
          this.scheduleWpRecheck2(1_200);
          const tReady = setTimeout(() => { try { this.onMpvStateTick(this.mpv.getState()); } catch { /* */ } }, 30);
          tReady.unref?.();
          return;
        }
        if (ev.kind !== 'file-loaded') return;
        const t = setTimeout(() => { this.pushHudSnapshot(); }, 180);
        t.unref?.();
        const t2 = setTimeout(() => { try { this.onMpvStateTick(this.mpv.getState()); } catch { /* */ } }, 120);
        t2.unref?.();
      });
    }
  }

  private isAwaitingBarrierMedia(): boolean {
    try { return this.watchParty?.getState().awaitingBarrierMedia === true; } catch { return false; }
  }

  private isWatchPartyWaiting(): boolean {
    const p = this.watchParty?.getState();
    return !!p && p.status === 'connected' && !!(p.barrier || p.lateJoining || p.awaitingBarrierMedia);
  }

  /** 居中缓冲/暂停浮层是否显示（v5.1.2：单人暂停不压巨型贴纸，仅缓冲与一起看等待/对方暂停时浮出，消除点击延迟与画面遮挡） */
  syncCenterOverlay(s?: import('../../shared/types').PlaybackState): void {
    let st: import('../../shared/types').PlaybackState;
    try { st = s ?? this.mpv.getState(); } catch { return; }
    const party = this.watchParty?.getState();
    const connected = !!party && party.status === 'connected';
    const waiting = connected && !!(party.barrier || party.lateJoining || party.awaitingBarrierMedia);
    const buffering = !!st.ready && (st.fileLoaded === false || st.pausedForCache === true);
    const pausedByOther = connected && !!st.ready && !buffering && !!st.paused && !waiting && !!party.playback?.paused && (
      party.playback.updatedById
        ? party.playback.updatedById !== party.clientId
        : (!!party.playback.updatedBy && party.playback.updatedBy !== party.nick)
    );
    const active = !!st.ready && (waiting || buffering || pausedByOther);
    try {
      (this.stage as unknown as { setCenterOverlayActive?: (a: boolean) => void }).setCenterOverlayActive?.(active);
    } catch { /* 单测替身 */ }
  }

  /** 向全屏 HUD 与主窗口同时推送最新权威快照（全屏切集/切目录后主窗口选集态立刻同步，防退出全屏蹦回旧集） */
  pushHudSnapshot(): void {
    void this.snapshotHud()
      .then((snap) => {
        try { this.hud?.send('evt:snapshot', snap); } catch { /* HUD 未创建或已销毁 */ }
        try {
          if (!this.mainWindow.isDestroyed()) {
            this.mainWindow.webContents.send('evt:snapshot', snap);
          }
        } catch { /* 主窗口已销毁 */ }
      })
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
    this.resetWatchPartyTrack();
    const sessionSeq = ++this.playbackSessionSeq;
    await this.ensureHud?.().catch(() => false);
    /* v5.0.3：本地视频起播前同样清理直播态，防从央视台切本地片后全屏 HUD 变直播条 */
    await this.clearLiveBeforeVod();
    if (!this.isSessionCurrent(sessionSeq)) return { ok: false, error: '已取消本次播放' };
    resetSubtitleLast();
    const r = await this.stage.play(opts);
    if (!this.isSessionCurrent(sessionSeq)) {
      this.cleanupIfStopped(sessionSeq);
      return { ok: false, error: '已取消本次播放' };
    }
    if (r.ok && this.isWatchPartyWaiting()) {
      try { await this.mpv.setPaused(true); } catch { /* */ }
      try { this.onMpvStateTick(this.mpv.getState()); } catch { /* */ }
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

  async stopMpv(opts?: { readonly silentWatchParty?: boolean }): Promise<void> {
    const mySeq = ++this.mpvStopSeq;
    const mySession = ++this.playbackSessionSeq;
    this.lastStoppedSessionSeq = mySession;
    this.resetWatchPartyTrack();
    if (!opts?.silentWatchParty) { try { this.watchParty?.notifyPlaybackStopped(); } catch { /* */ } }
    const tStop0 = Date.now();
    try { this.quark?.cancelPendingPlay(); } catch { /* */ }
    try { this.progress?.stop('停止播放'); } catch { /* */ }
    resetSubtitleLast();
    this.fxController.stopAllWatches();
    try { this.stage.hideMpvWindowNow('mpv:stop'); } catch { /* */ }
    const tHide = Date.now() - tStop0;
    setImmediate(() => { if (this.playbackSessionSeq === mySession) { try { this.stage.hideHudForIdle('mpv:stop'); } catch { /* */ } } });
    try { this.stage.forgetMpvWindow(); } catch { /* */ }
    try { this.stage.detachActiveEngine(); } catch { /* */ }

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
    const curState = this.mpv.getState();
    const pos = Number(curState.positionSec) || 0;
    rlog('quark', `请求切换画质 → ${id}（当前位置 ${pos.toFixed(1)}s）`);
    let r = await this.quark.setQuality(id);
    if (!r.ok) {
      rlog('quark', `切换画质失败（${id}）：${r.error.message}`);
      try { this.mainWindow.webContents.send('evt:error', `切换画质失败：${r.error.message}`); } catch { /* */ }
      return r;
    }
    this.cancelMpvIdleRecycle();
    this.mpvStopSeq++;
    this.resetWatchPartyTrack();
    /* v4.6.6：换画质重载期间挂起漂移心跳与本地 seek 上报，避免把房间拽回中途位置 */
    this.watchParty?.suspendDrift(8_000);
    const sessionSeq = ++this.playbackSessionSeq;
    /* v5.0.8：先立即推一次 HUD 快照，让按钮与勾选状态秒级反馈，不再卡到 seek 结束后才变 */
    this.pushHudSnapshot();

    /* v5.1.6/v5.1.9：去掉阻塞式 seek 等待；转码档使用 12s 温和预读，原画保持 30s */
    const readaheadSecs = r.data.quality !== 'original' ? 12 : undefined;
    let loaded = await this.stage.play({
      url: r.data.streamUrl,
      ...(r.data.streamHeaders ? { headers: r.data.streamHeaders } : {}),
      ...(pos > 0.5 ? { startSec: pos } : {}),
      ...(readaheadSecs ? { readaheadSecs } : {}),
    });
    if (!this.isSessionCurrent(sessionSeq)) {
      this.cleanupIfStopped(sessionSeq);
      return fail(appError('BAD_INPUT', '已取消本次播放'));
    }
    if (!loaded.ok) {
      rlog('quark', `切档 ${id} 首次起播失败（${loaded.error ?? '未知'}），强制续签重试一次`);
      const retryQ = await this.quark.setQuality(id, { forceRefresh: true });
      if (!this.isSessionCurrent(sessionSeq)) {
        this.cleanupIfStopped(sessionSeq);
        return fail(appError('BAD_INPUT', '已取消本次播放'));
      }
      if (retryQ.ok) {
        r = retryQ;
        loaded = await this.stage.play({
          url: r.data.streamUrl,
          ...(r.data.streamHeaders ? { headers: r.data.streamHeaders } : {}),
          ...(pos > 0.5 ? { startSec: pos } : {}),
          ...(r.data.quality !== 'original' ? { readaheadSecs: 12 } : {}),
        });
        if (!this.isSessionCurrent(sessionSeq)) {
          this.cleanupIfStopped(sessionSeq);
          return fail(appError('BAD_INPUT', '已取消本次播放'));
        }
      }
    }
    if (!loaded.ok) {
      const msg = loaded.error ?? '换档后播放器起不来';
      try { this.mainWindow.webContents.send('evt:error', `切换画质失败：${msg}`); } catch { /* */ }
      return fail(appError('ENGINE', msg));
    }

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

  /**
   * **点播起播前清掉直播残留**（v4.6.6）。
   *
   * 央视内嵌页是独立 WebContentsView，若不清会把点播全屏变成直播控制条、
   * 空格/方向键全部失效。所有点播入口（搜盘/选集/本地/历史/一起看同步）都走
   * `playPrepared`，所以收口到这里最稳。
   */
  private async clearLiveBeforeVod(): Promise<void> {
    try {
      const hasLive = this.stage.activeKind() === 'embed' || Boolean(this.live?.currentChannelId?.());
      if (!hasLive) return;
      await this.liveSerial(async () => {
        const r = this.live ? await this.live.stop() : null;
        try { this.stage.embedEngine()?.hideView?.(); } catch { /* */ }
        this.log(`[play] 点播起播前清理直播态${r && !r.ok ? `（失败：${r.error.message}）` : ''}`);
        /* 直播停掉后若 mpv 还挂着直播壳，一并停掉，避免旧壳顶掉新片 */
        if (this.mpv.isReady()) { try { await this.mpv.stop(); } catch { /* */ } }
      });
    } catch { /* */ }
  }

  async playPrepared(
    prep: SharePlayResult,
    expectedSession?: number,
    opts?: { readonly episodeSwitch?: boolean },
  ): Promise<Result<SharePlayResult>> {
    if (!prep.streamUrl) return fail(appError('NETWORK', '没拿到可播放的地址，请重试'));
    if (expectedSession !== undefined) { const c = this.abortIfCancelled(expectedSession); if (c) return c; }
    this.cancelMpvIdleRecycle();
    this.mpvStopSeq++;
    const sessionSeq = expectedSession !== undefined ? expectedSession : ++this.playbackSessionSeq;
    await this.ensureHud?.().catch(() => false);
    await this.clearLiveBeforeVod();
    const c1 = this.abortIfCancelled(sessionSeq);
    if (c1) return c1;
    resetSubtitleLast();
    const t0 = Date.now();
    const sourceType = prep.shareKey ? 'quark-share' : 'quark';
    const ep = prep.episodes[prep.index];
    const ctx = prep.browseContext;
    const pwdId = ctx?.shareId
      || (prep.shareKey ? (parseShareText(prep.shareKey)?.shareId ?? '') : '');
    const preferredTitle = !isWeakTitle(prep.title) ? prep.title : (ctx?.shareTitle || prep.title);
    const realTitle = pickRealTitle({
      shareTitle: preferredTitle,
      crumbs: (ctx?.crumbs ?? []).map((c) => c.name),
      fileName: ep?.name,
      fallback: sourceType === 'quark' ? '夸克网盘' : '夸克分享',
    });
    const shareKeyForHistory = prep.shareKey ?? undefined;
    const hId = historyId({ sourceType, fid: prep.fid, shareKey: shareKeyForHistory });
    const isSeries = prep.episodes.length > 1 || Boolean(ctx && (ctx.folders.length > 0 || ctx.crumbs.length > 1));
    const epLabel = isSeries ? formatEpisodeLabel(ep?.name, prep.index) : '';
    /** 集元信息：随进度一起写入，续播才能回到正确的集与子目录 */
    const effectivePdirFid = ctx?.pdirFid || (prep.driveContext?.pdirFid && prep.driveContext.pdirFid !== '0' ? prep.driveContext.pdirFid : '');
    const epMeta = {
      episodeIndex: prep.index,
      ...(epLabel ? { episodeLabel: epLabel } : {}),
      ...(ep?.name ? { episodeName: ep.name } : {}),
      ...(ep?.fid ? { episodeFid: ep.fid } : {}),
      ...(effectivePdirFid ? { pdirFid: effectivePdirFid } : {}),
      ...(pwdId ? { pwdId } : {}),
    };
    let startSec = 0;
    let resumeHint: {
      resume: boolean; atSec: number; percent: number; currentTime: number; duration: number;
      reason: 'too-early' | 'finished' | 'invalid' | '';
    } = { resume: false, atSec: 0, percent: 0, currentTime: 0, duration: 0, reason: '' };

    /* v4.6.17：一起看期间本机主动切集与安卓端保持一致，禁用本地历史断点续播，确保双端统一从 00:00 零偏差对齐 */
    const skipResumeForSyncSwitch = opts?.episodeSwitch === true && this.watchParty?.isConnected() === true;
    if (this.library && !this.watchParty?.isApplyingRemoteMedia() && !skipResumeForSyncSwitch) {
      const h = this.library.getHistory(hId);
      if (h) {
        const sameEpisode = sourceType !== 'quark-share'
          || (!!ep?.fid && !!h.episodeFid && h.episodeFid === ep.fid)
          || (!h.episodeFid && typeof h.episodeIndex === 'number' && h.episodeIndex === prep.index
            && (!h.pdirFid || !ctx?.pdirFid || h.pdirFid === ctx.pdirFid))
          || (!h.episodeFid && typeof h.episodeIndex !== 'number' && prep.episodes.length <= 1);
        if (sameEpisode) {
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
        } else {
          this.log(`[play] 从头播放：${prep.title}（切换到新集，不复用上一集进度）`);
        }
      }
    }

    this.log(`[play] 交给 mpv：${prep.title}（第 ${prep.index + 1}/${prep.total} 集）${startSec > 0 ? ' seek=' + startSec.toFixed(1) + 's' : ''}`);
    this.resetWatchPartyTrack();
    const isTranscodePlay = (this.quark?.playMeta()?.selectedQuality ?? 'original') !== 'original';
    const r = await this.stage.play({
      url: prep.streamUrl,
      title: prep.title,
      ...(prep.streamHeaders ? { headers: prep.streamHeaders } : {}),
      ...(startSec > 0 ? { startSec } : {}),
      ...(isTranscodePlay ? { readaheadSecs: 12 } : {}),
    });
    const c2 = this.abortIfCancelled(sessionSeq);
    if (c2) return c2;
    this.log(`[play] mpv 起播${r.ok ? '完成' : '失败：' + (r.error ?? '')}（${Date.now() - t0}ms）`);
    if (!r.ok) return fail(appError('ENGINE', r.error ?? '播放器起不来'));
    try {
      this.progress?.begin({
        title: realTitle,
        sourceType,
        fid: prep.fid,
        shareKey: shareKeyForHistory ?? '',
        ...(startSec > 5 ? { resumeTargetSec: startSec } : {}),
        ...epMeta,
      });
    } catch { /* */ }
    this.resetWatchPartyTrack();
    this.emitWatchPartyShareMedia(prep, startSec);
    if (this.watchParty?.isApplyingRemoteMedia()) {
      this.pendingWpAlign = true;
    }
    if (this.isWatchPartyWaiting()) {
      try { await this.mpv.setPaused(true); } catch { /* */ }
      const stAfter = this.mpv.getState();
      if (stAfter.fileLoaded === true && !stAfter.pausedForCache) {
        try { this.watchParty?.notifyLocalPlayerReady(); } catch { /* */ }
      }
    }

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
    if (!this.watchParty?.isApplyingRemoteMedia()) {
      this.watchParty?.beginLocalMediaSwitch();
    }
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
          this.resetWatchPartyTrack();
          this.watchParty?.notifyLocalMedia({ kind: 'live', title: r.data.channelName, channelId: r.data.channelId }, { paused: false, positionSec: 0 });
          this.notifyWpLiveReady();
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
    if (!this.watchParty?.isApplyingRemoteMedia()) {
      this.watchParty?.beginLocalMediaSwitch();
    }
    this.cancelMpvIdleRecycle();
    this.mpvStopSeq++;
    this.playbackSessionSeq++;
    const myReq = ++this.liveReqSeq;
    try { this.live.abortPendingLoad(); } catch { /* */ }
    return this.liveSerial(async () => {
      if (myReq !== this.liveReqSeq) {
        return fail(appError('UNKNOWN', '已被更新的切台请求取代'));
      }
      try {
        const r = await this.live!.stepChannel(Number(delta) || 1);
        if (myReq !== this.liveReqSeq) {
          return fail(appError('UNKNOWN', '已被更新的切台请求取代'));
        }
        if (r.ok) {
          if (r.data.kind === 'cctv' && (this.mpv.getPid() !== null || this.stage.activeKind() === 'mpv')) {
            this.reapMpvNow('步进切央视内嵌互斥', true);
          }
          await this.afterLiveStarted();
          this.pushHudSnapshot();
          this.resetWatchPartyTrack();
          this.watchParty?.notifyLocalMedia({ kind: 'live', title: r.data.channelName, channelId: r.data.channelId }, { paused: false, positionSec: 0 });
          this.notifyWpLiveReady();
        } else {
          try { this.mainWindow.webContents.send('evt:error', `频道打不开：${r.error.message}`); } catch { /* */ }
        }
        return r;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        try { this.mainWindow.webContents.send('evt:error', `频道打不开：${msg}`); } catch { /* */ }
        return fail(appError('ENGINE', msg));
      }
    });
  }

  async stopLive(): Promise<Result<void>> {
    this.liveReqSeq++;
    const mySession = ++this.playbackSessionSeq;
    this.lastStoppedSessionSeq = mySession;
    try { this.watchParty?.notifyPlaybackStopped(); } catch { /* */ }
    try { this.quark?.cancelPendingPlay(); } catch { /* */ }
    this.fxController.stopAllWatches();
    try { this.stage.hideHudForIdle('live:stop'); } catch { /* */ }
    try { this.stage.embedEngine()?.hideView?.(); } catch { /* */ }
    try { this.live?.abortPendingLoad(); } catch { /* */ }
    if (!this.live) return fail(appError('UNKNOWN', '直播模块没启动，请重启软件'));
    return this.liveSerial(async () => {
      if (this.playbackSessionSeq !== mySession) return ok(undefined);
      const r = await this.live!.stop();
      if (this.playbackSessionSeq !== mySession) return ok(undefined);
      if (this.mpv.isReady()) {
        try { this.stage.hideMpvWindowNow('live:stop'); } catch { /* */ }
        try { await this.mpv.stop(); } catch { /* */ }
        if (this.playbackSessionSeq !== mySession) return ok(undefined);
        try { await this.mpv.releaseFilters(); } catch { /* */ }
        this.armMpvIdleRecycle();
      }
      if (this.playbackSessionSeq !== mySession) return ok(undefined);
      try { this.stage.forgetMpvWindow(); } catch { /* */ }
      try { this.stage.hideHudForIdle('live:stop 收尾'); } catch { /* */ }
      this.pushHudSnapshot();
      return r;
    });
  }

  /**
   * **直播暂停/继续**（v4.6.6 收口）。
   *
   * 央视走内嵌页显式 setEmbedPaused，卫视/自定义走 mpv；两条路径都显式
   * `force: true` 上报一起看，服务端不再被防回声窗吞掉导致房间状态分裂。
   */
  async toggleLivePause(): Promise<boolean | null> {
    try {
      const embedPaused = this.live ? await this.live.toggleEmbedPause() : null;
      if (embedPaused !== null) {
        this.watchParty?.notifyLocalControl(
          embedPaused ? 'pause' : 'play',
          { positionSec: 0, paused: embedPaused, speed: 1 },
          { force: true },
        );
        this.pushHudSnapshot();
        return embedPaused;
      }
      const paused = await this.mpv.togglePause();
      try {
        const st = this.mpv.getState();
        this.watchParty?.notifyLocalControl(paused ? 'pause' : 'play', {
          positionSec: Math.max(0, Number(st.positionSec) || 0),
          paused,
          speed: this.wpNominalSpeed,
        }, { force: true });
      } catch { /* */ }
      return paused;
    } catch { return null; }
  }

  /* ============================================================
     一起看（Watch Party）双向播放同步桥接
     ============================================================ */

  private notifyWpLiveReady(): void {
    const party = this.watchParty?.getState();
    if (party && party.status === 'connected' && (party.barrier || party.lateJoining || party.awaitingBarrierMedia)) {
      try { this.watchParty?.notifyLocalPlayerReady(); } catch { /* */ }
    }
  }

  /** v5.0.7：清洗房间/旧端传来的非标准追帧残留倍速（0.85~1.18 之间不等于 1 的一律归正为 1.0） */
  private sanitizeNominalSpeed(raw: unknown): number {
    const clean = Math.round(Math.max(0.25, Math.min(4, Number(raw) || 1)) * 100) / 100;
    if (clean > 0.85 && clean < 1.18 && clean !== 1) return 1;
    return clean;
  }

  /** v5.0.7：获取毫秒级实时播放位置（优先采用 MpvEngine 单调时钟外推值，消除 IPC 采样滞后） */
  private liveMpvPosSec(st?: import('../../shared/types').PlaybackState): number {
    if (typeof this.mpv.getLivePositionSec === 'function') {
      return this.mpv.getLivePositionSec();
    }
    const s = st ?? this.mpv.getState();
    return Math.max(0, Number(s.positionSec) || 0);
  }

  /** v5.0.7：执行精确 seek 并实测从发出到稳定出画的真实耗时，回灌 DriftController 自适应 4K 落位时延 */
  private async seekExactAndMeasure(targetSec: number, ctrlSeq: number): Promise<void> {
    const t0 = performance.now();
    await this.mpv.seek(targetSec, { exact: true });
    if (ctrlSeq !== this.wpControlSeq) return;
    const deadline = t0 + 1_800;
    while (performance.now() < deadline) {
      if (ctrlSeq !== this.wpControlSeq) return;
      const cur = this.mpv.getState();
      if (!cur.ready) return;
      if (!cur.seeking && !cur.pausedForCache) break;
      await new Promise<void>((r) => { const t = setTimeout(r, 40); t.unref?.(); });
    }
    const elapsed = performance.now() - t0;
    if (elapsed >= 25) this.drift.recordSeekLatency(elapsed);
  }

  private clearWpRateNudge(restoreSpeed = false): void {
    if (this.wpRateResetTimer) { clearTimeout(this.wpRateResetTimer); this.wpRateResetTimer = null; }
    const wasNudging = this.wpRateNudging;
    this.wpRateNudging = false;
    if (restoreSpeed) {
      this.lastWpSpeed = this.wpNominalSpeed;
      this.wpSpeedSuppressUntil = Date.now() + 1_500;
      if (wasNudging && this.mpv.getState().ready) {
        const restore = typeof this.mpv.restoreNominalSpeed === 'function'
          ? this.mpv.restoreNominalSpeed()
          : this.mpv.setSpeed(this.wpNominalSpeed);
        void restore.catch(() => { /* */ });
      }
    }
  }

  /** v5.0.6：退出一起看或连接断开时立即清除软追帧并复位 mpv 到标称倍速 */
  onWatchPartyDisconnected(): void {
    this.clearWpRateNudge(true);
  }

  /**
   * **设置一次速率微调**（v4.6.7 / v5.0.6：走瞬时追帧通道，绝不污染 UI/HUD 与房间标称倍速）。
   *
   * @param baseSpeed 房间标称速率（1.0 或用户设的倍速）
   * @param factor    1.05 / 0.95 / 1.12 / 0.85 之类的倍率
   */
  private nudgeWpRate(baseSpeed: number, factor: number): void {
    const nudged = Number(Math.max(0.5, Math.min(2.5, baseSpeed * factor)).toFixed(3));
    this.wpRateNudging = true;
    this.wpSpeedSuppressUntil = Date.now() + 4_500;
    if (this.wpRateResetTimer) clearTimeout(this.wpRateResetTimer);
    this.wpRateResetTimer = setTimeout(() => { this.clearWpRateNudge(true); }, 3600);
    this.wpRateResetTimer.unref?.();
    const apply = typeof this.mpv.setTransientSpeed === 'function'
      ? this.mpv.setTransientSpeed(nudged)
      : this.mpv.setSpeed(nudged);
    void apply.catch(() => { /* */ });
  }

  /**
   * **硬跳的动态补偿量**（秒，v4.6.7）。
   *
   * `targetPositionSec` 已经是"按本地时钟外推的此刻应在位置"，
   * 固定再叠 `0.20 × speed` 就是**双重提前** —— 实测每次硬跳过冲 200ms，
   * 刚对齐就反向纠偏，形成 1Hz 抖动。
   *
   * 这里按心跳间隔估补偿：间隔稳定在 1s 附近说明链路好，只需补播放器
   * 本身的 seek→出画延迟（约 0.10s）；间隔拉长说明网络抖，多补一点（上限 0.18s）。
   */
  private mpvSeekLeadSec(baseSpeed: number): number {
    return this.drift.computeSeekLeadSec(baseSpeed);
  }

  private resetWatchPartyTrack(): void {
    this.wpControlSeq++;
    const wasNudging = this.wpRateNudging;
    /* v5.0.6：切集/重载必须先恢复软追帧并保留标称倍速，绝不把 1.05x 写进 wpNominalSpeed */
    this.clearWpRateNudge(true);
    if (this.wpRecheckTimer) { clearTimeout(this.wpRecheckTimer); this.wpRecheckTimer = null; }
    if (this.wpRecheckTimer2) { clearTimeout(this.wpRecheckTimer2); this.wpRecheckTimer2 = null; }
    if (this.wpBarrierSettleTimer) { clearTimeout(this.wpBarrierSettleTimer); this.wpBarrierSettleTimer = null; }
    this.wpBarrierKey = '';
    this.wpBarrierSettleUntil = 0;
    this.pendingWpAlign = false;
    this.lastWpPaused = null;
    const rawStateSpeed = this.sanitizeNominalSpeed(this.mpv.getState().speed);
    const curSpeed = wasNudging ? this.wpNominalSpeed : rawStateSpeed;
    this.lastWpSpeed = curSpeed;
    this.wpNominalSpeed = curSpeed;
    this.lastWpPos = 0;
    this.lastWpAt = 0;
    this.drift.reset(Date.now());
  }

  private scheduleWpRecheck(delayMs = 350): void {
    if (this.wpRecheckTimer) { clearTimeout(this.wpRecheckTimer); this.wpRecheckTimer = null; }
    if (!this.watchParty?.isConnected()) return;
    this.wpRecheckTimer = setTimeout(() => {
      this.wpRecheckTimer = null;
      this.runWpRecheck();
    }, Math.max(0, delayMs));
    this.wpRecheckTimer.unref?.();
  }

  private scheduleWpRecheck2(delayMs: number): void {
    if (this.wpRecheckTimer2) { clearTimeout(this.wpRecheckTimer2); this.wpRecheckTimer2 = null; }
    if (!this.watchParty?.isConnected()) return;
    this.wpRecheckTimer2 = setTimeout(() => {
      this.wpRecheckTimer2 = null;
      this.runWpRecheck();
    }, Math.max(0, delayMs));
    this.wpRecheckTimer2.unref?.();
  }

  private runWpRecheck(): void {
    if (!this.watchParty?.isConnected()) return;
    const party = this.watchParty.getState();
    if (!party.playback || party.playback.paused || party.barrier || party.lateJoining || party.awaitingBarrierMedia) return;
    const target = this.watchParty.getDriftTargetSec();
    if (target === null) return;
    let st: import('../../shared/types').PlaybackState;
    try { st = this.mpv.getState(); } catch { return; }
    if (!st.ready) { this.scheduleWpRecheck(250); return; }
    if (st.fileLoaded === false || st.pausedForCache || st.seeking) { this.scheduleWpRecheck(250); return; }
    if (st.paused) return;
    this.applyWatchPartyControl({ action: 'heartbeat', playback: party.playback, targetPositionSec: target });
  }

  /** 收到远端媒体后对齐进度：若 mpv 已出帧立即对齐，未出帧则挂起等待首帧就绪瞬间自动对齐 */
  syncWatchPartyWhenReady(): void {
    if (!this.watchParty?.isConnected()) return;
    const s = this.mpv.getState();
    if (s.ready && s.fileLoaded !== false && !s.pausedForCache) {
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
    /* v5.0.6：广播新片源一律带标称倍速，杜绝软追帧临时速度外泄污染房间 */
    const curSpeed = this.sanitizeNominalSpeed(this.wpNominalSpeed);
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
      }, { positionSec: startSec, paused: false, speed: curSpeed });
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
        }, { positionSec: startSec, paused: false, speed: curSpeed });
        return;
      }
    }
    if (prep.driveContext?.fid || prep.fid) {
      const dc = prep.driveContext;
      const driveFid = dc?.fid || prep.fid || '';
      const drivePdirFid = dc?.pdirFid && dc.pdirFid !== '0' ? dc.pdirFid : '';
      const ownerTag = dc?.ownerTag || this.quark?.ownerTag() || '';
      const epName = dc?.fileName || ep?.name || prep.title;
      if (dc?.syncShareId) {
        this.watchParty.notifyLocalMedia({
          kind: 'quark-share',
          title: prep.title,
          shareId: dc.syncShareId,
          passcode: dc.syncPasscode || '',
          episodeIndex: typeof dc.syncBatchIndex === 'number' && dc.syncBatchIndex >= 0 ? dc.syncBatchIndex : prep.index,
          episodeFid: driveFid,
          episodeName: epName,
          driveFid,
          ...(drivePdirFid ? { drivePdirFid } : {}),
          ...(ownerTag ? { ownerTag } : {}),
        }, { positionSec: startSec, paused: false, speed: curSpeed });
        return;
      }
      this.watchParty.notifyLocalMedia({
        kind: 'quark-drive',
        title: prep.title,
        driveFid,
        ...(drivePdirFid ? { drivePdirFid } : {}),
        episodeIndex: prep.index,
        episodeName: epName,
        ...(ownerTag ? { ownerTag } : {}),
      }, { positionSec: startSec, paused: false, speed: curSpeed });
      return;
    }
    this.watchParty.notifyLocalMedia({ kind: 'local', title: prep.title }, { positionSec: startSec, paused: false, speed: curSpeed });
  }

  /** v4.6.4 / v5.0.7：一起看权威进度采样（用单调时钟实时外推值，消除 100~400ms IPC 采样滞后） */
  sampleReportPosition(): { positionSec: number; paused: boolean; speed: number } | null {
    try {
      const s = this.mpv.getState();
      /* v4.6.6：上报名义倍速，绝不把微变速追帧污染成房间倍速 */
      return s.ready
        ? { positionSec: this.liveMpvPosSec(s), paused: !!s.paused, speed: this.sanitizeNominalSpeed(this.wpNominalSpeed) }
        : null;
    } catch { return null; }
  }

  /** 0ms 立即上报本地暂停/恢复（不等 250ms 状态泵），用户显式动作不受防回声窗误吞 */
  notifyWatchPartyPause(paused: boolean): void {
    if (!this.watchParty?.isConnected()) return;
    const now = Date.now();
    /* v4.6.13：mpv 属性变更回调可能早于 ipc 返回触发 onMpvStateTick，350ms 内同态不重复上报 */
    if (this.lastWpPaused === !!paused && now - this.lastWpAt < 350) return;
    this.clearWpRateNudge(true);
    const st = this.mpv.getState();
    const pos = this.liveMpvPosSec(st);
    this.lastWpPaused = !!paused;
    this.lastWpPos = pos;
    this.lastWpAt = now;
    this.watchParty.notifyLocalControl(paused ? 'pause' : 'play', {
      positionSec: pos,
      paused: !!paused,
      speed: this.wpNominalSpeed,
    }, { force: true });
  }

  /** 0ms 立即上报本地倍速变更 */
  notifyWatchPartySpeed(rate: number): void {
    const r = Math.round(Math.max(0.25, Math.min(4, Number(rate) || 1)) * 100) / 100;
    this.wpNominalSpeed = r;
    this.lastWpSpeed = r;
    this.clearWpRateNudge(false);
    if (!this.watchParty?.isConnected()) return;
    const st = this.mpv.getState();
    const pos = Math.max(0, Number(st.positionSec) || 0);
    this.lastWpPos = pos;
    this.lastWpAt = Date.now();
    this.watchParty.notifyLocalControl('speed', { positionSec: pos, paused: !!st.paused, speed: r }, { force: true });
  }

  /** 显式 seek 上报（进度条拖动、方向键快进/快退立即同步给对方） */
  notifyWatchPartySeek(targetSec?: number): void {
    if (!this.watchParty?.isConnected()) return;
    this.clearWpRateNudge(true);
    const st = this.mpv.getState();
    const pos = typeof targetSec === 'number' && Number.isFinite(targetSec) ? Math.max(0, targetSec) : (st.positionSec ?? 0);
    this.lastWpPos = pos;
    this.lastWpAt = Date.now();
    this.drift.noteLocalSeek(pos, this.lastWpAt);
    this.watchParty.notifyLocalControl('seek', { positionSec: pos, paused: !!st.paused, speed: this.wpNominalSpeed }, { force: true });
  }

  /** 4Hz 状态泵回调：自动感知画面单击暂停、空格暂停、倍速变更与单房主 2s 时钟心跳 */
  onMpvStateTick(s: import('../../shared/types').PlaybackState): void {
    this.syncCenterOverlay(s);
    if (!this.watchParty || !s.ready) return;
    const now = Date.now();
    const pos = Number(s.positionSec) || 0;
    const speed = Number(s.speed) || 1;
    const paused = !!s.paused;
    if (!this.watchParty.isConnected()) {
      /** 未入房也持续刷新本机进度，供“先播片再入房 / 手动推送”带出真实秒数 */
      if (this.wpRateNudging) this.clearWpRateNudge(true);
      this.watchParty.noteLocalPlaybackFromTick({ positionSec: pos, paused, speed: this.wpNominalSpeed });
      return;
    }
    const partyNow = this.watchParty.getState();
    if (partyNow.barrier || partyNow.lateJoining || partyNow.awaitingBarrierMedia) {
      if (!s.paused) {
        this.clearWpRateNudge(false);
        void this.mpv.setPaused(true).catch(() => { /* */ });
      }
      if (partyNow.barrier) {
        const targetSec = Math.max(0, Number(partyNow.playback?.positionSec) || 0);
        const bKey = `${partyNow.barrier.id}:${Math.round(targetSec * 10)}`;
        if (bKey !== this.wpBarrierKey) {
          this.wpBarrierKey = bKey;
          /* v5.1.6：屏障稳定窗收紧至 180ms（与安卓对齐），快进/换集同步起播更干脆 */
          this.wpBarrierSettleUntil = now + 180;
          const justSeekedSame = this.drift.isRecentSameLocalSeek(targetSec, now);
          if (!partyNow.awaitingBarrierMedia && !justSeekedSame && Math.abs(pos - targetSec) > 0.20) {
            void this.mpv.seek(targetSec, { exact: true }).catch(() => { /* */ });
          }
        }
        const landed = Math.abs(pos - targetSec) <= 0.35 || now >= this.wpBarrierSettleUntil + 3_000;
        if (!partyNow.awaitingBarrierMedia && s.fileLoaded === true && !s.seeking && !s.pausedForCache
          && now >= this.wpBarrierSettleUntil && landed) {
          if (this.wpBarrierSettleTimer) { clearTimeout(this.wpBarrierSettleTimer); this.wpBarrierSettleTimer = null; }
          this.watchParty.notifyLocalPlayerReady();
        } else if (!partyNow.awaitingBarrierMedia && !this.wpBarrierSettleTimer) {
          /* v5.0.3：startStatePump 在 paused=true 时会停泵，必须安排到期复查定时，彻底消灭缓存命中后白等 12s/25s 超时！ */
          const waitMs = now < this.wpBarrierSettleUntil
            ? Math.max(30, this.wpBarrierSettleUntil - now + 25)
            : 200;
          this.wpBarrierSettleTimer = setTimeout(() => {
            this.wpBarrierSettleTimer = null;
            try { this.onMpvStateTick(this.mpv.getState()); } catch { /* */ }
          }, waitMs);
          this.wpBarrierSettleTimer.unref?.();
        }
      } else if (s.fileLoaded === true && !s.seeking && !s.pausedForCache) {
        if (this.wpBarrierSettleTimer) { clearTimeout(this.wpBarrierSettleTimer); this.wpBarrierSettleTimer = null; }
        this.wpBarrierKey = '';
        this.watchParty.notifyLocalPlayerReady();
      }
      this.lastWpPaused = true;
      this.lastWpSpeed = this.wpNominalSpeed;
      this.lastWpPos = partyNow.awaitingBarrierMedia
        ? (Number(partyNow.playback?.positionSec) || 0)
        : pos;
      this.lastWpAt = now;
      return;
    }
    if (this.wpBarrierSettleTimer) { clearTimeout(this.wpBarrierSettleTimer); this.wpBarrierSettleTimer = null; }
    this.wpBarrierKey = '';
    this.wpBarrierSettleUntil = 0;
    if (!paused) {
      this.watchParty.notifyLocalBuffering(s.pausedForCache === true);
    } else {
      this.watchParty.notifyLocalBuffering(false);
    }
    if (this.pendingWpAlign) {
      this.pendingWpAlign = false;
      this.watchParty.syncAfterRemoteMediaReady();
      return;
    }

    if (this.watchParty.isApplyingRemoteControl()) {
      this.lastWpPaused = paused;
      if (!this.wpRateNudging) this.lastWpSpeed = speed;
      this.lastWpPos = pos;
      this.lastWpAt = now;
      return;
    }

    if (this.lastWpPaused === null) {
      this.lastWpPaused = paused;
      this.lastWpSpeed = this.wpRateNudging ? this.wpNominalSpeed : speed;
      if (!this.wpRateNudging) this.wpNominalSpeed = speed;
      this.lastWpPos = pos;
      this.lastWpAt = now;
      return;
    }

    if (paused !== this.lastWpPaused) {
      /* v5.0.0：起播保护统一由 DriftController 判定 */
      const startupPauseGlitch = this.drift.isStartupPauseGlitch({
        nowMs: now,
        posSec: pos,
        paused,
        fileLoaded: s.fileLoaded !== false,
        seeking: s.seeking === true,
        pausedForCache: s.pausedForCache === true,
      });
      if (startupPauseGlitch) {
        this.lastWpPaused = paused;
        this.lastWpPos = pos;
        this.lastWpAt = now;
        return;
      }
      this.clearWpRateNudge(true);
      this.lastWpPaused = paused;
      this.lastWpPos = pos;
      this.lastWpAt = now;
      this.watchParty.notifyLocalControl(paused ? 'pause' : 'play', { positionSec: pos, paused, speed: this.wpNominalSpeed });
      return;
    }

    if (!this.wpRateNudging && now >= this.wpSpeedSuppressUntil && Math.abs(speed - this.lastWpSpeed) > 0.01) {
      this.lastWpSpeed = speed;
      this.wpNominalSpeed = speed;
      this.lastWpPos = pos;
      this.lastWpAt = now;
      this.watchParty.notifyLocalControl('speed', { positionSec: pos, paused, speed });
      return;
    }

    if (this.lastWpAt > 0) {
      const dt = (now - this.lastWpAt) / 1000;
      const expected = paused ? this.lastWpPos : this.lastWpPos + dt * speed;
      /*
        v4.6.13：起播瞬间（fileLoaded=false / seeking / 起播保护窗内 pos<1.5s）mpv 会先吐一次 0.0s，
        绝不能把它当成用户手动拖回 00:00 广播到房间！
      */
      const startupZeroGlitch = this.drift.isStartupSeekGlitch({
        nowMs: now,
        posSec: pos,
        paused,
        fileLoaded: s.fileLoaded !== false,
        seeking: s.seeking === true,
        pausedForCache: s.pausedForCache === true,
      });
      if (!startupZeroGlitch && Math.abs(pos - expected) > 1.8) {
        this.clearWpRateNudge(true);
        this.lastWpPos = pos;
        this.lastWpAt = now;
        this.watchParty.notifyLocalControl('seek', { positionSec: pos, paused, speed: this.wpNominalSpeed });
        return;
      }
    }

    this.lastWpPos = pos;
    this.lastWpAt = now;
    /** starbase-sync 下所有本机观影端都刷新位置缓存（heartbeat 本身不会上行），旧协议仍只由房主广播心跳 */
    if (!paused && (this.watchParty.isHost() || this.watchParty.getState().protocol === 'starbase-sync')) {
      this.watchParty.notifyLocalControl('heartbeat', { positionSec: pos, paused, speed: this.wpNominalSpeed });
    }
  }

  /**
   * 执行来自对方的远端控制指令（v4.6.3 亚秒级分级锁帧引擎）：
   *  - 显式 pause/play/seek → 帧级精准定位（absolute+exact，阈值 0.20~0.30s + 播放态 0.18s 解码前置补偿）；
   *  - 1s 心跳：|drift|<100ms 不动；100~300ms ±4%；300~650ms ±10%；>650ms 帧级精准跳转。
   */
  applyWatchPartyControl(opts: {
    readonly action: 'play' | 'pause' | 'seek' | 'speed' | 'heartbeat';
    readonly playback: WatchPartyPlayback;
    readonly targetPositionSec: number;
  }): void {
    if (this.isAwaitingBarrierMedia()) {
      try { if (!this.mpv.getState().paused) void this.mpv.setPaused(true).catch(() => { /* */ }); } catch { /* */ }
      this.resetWatchPartyTrack();
      return;
    }
    const kind = this.stage.activeKind();
    if (kind === 'embed') {
      /* v4.6.6/v5.0.0：内嵌直播按指令显式设暂停态并同步推送快照，绝不盲目反相切换 */
      if (opts.action === 'pause' || opts.action === 'play') {
        void this.live?.setEmbedPaused(opts.action === 'pause').then(() => { this.pushHudSnapshot(); }).catch(() => { /* */ });
      }
      return;
    }
    if (opts.action !== 'heartbeat') this.pendingWpAlign = false;
    const st = this.mpv.getState();
    if (!st.ready) return;
    const curPos = this.liveMpvPosSec(st);
    const baseSpeed = this.sanitizeNominalSpeed(opts.playback.speed);
    const actualSpeed = typeof this.mpv.getActualSpeed === 'function' ? this.mpv.getActualSpeed() : (st.speed || 1);
    const signedErr = opts.targetPositionSec - curPos;
    const driftMs = Math.abs(signedErr) * 1000;
    this.wpNominalSpeed = baseSpeed;
    this.lastWpPaused = opts.playback.paused;
    this.lastWpSpeed = baseSpeed;
    this.lastWpPos = opts.targetPositionSec;
    /* 仅真实心跳才记心跳间隔（供 DriftController 估算动态硬跳提前量，避免显式控制污染采样） */
    const nowMs = Date.now();
    if (opts.action === 'heartbeat') {
      this.drift.recordHeartbeatSample(nowMs);
    }
    this.lastWpAt = nowMs;

    /**
     * v4.6.6 / v5.0.3 / v5.0.7：整条异步链在引用计数闸门 + 递增代次内执行，并实测 4K seek 耗时动态补齐时延。
     */
    const ctrlSeq = ++this.wpControlSeq;
    this.watchParty?.beginRemoteControl();
    void (async () => {
      try {
        if (ctrlSeq !== this.wpControlSeq) return;
        if (opts.action === 'pause') {
          this.clearWpRateNudge(false);
          if (Math.abs(actualSpeed - baseSpeed) > 0.01) await this.mpv.setSpeed(baseSpeed);
          await this.mpv.setPaused(true);
          if (driftMs > 150) await this.mpv.seek(opts.targetPositionSec, { exact: true });
        } else if (opts.action === 'play') {
          this.clearWpRateNudge(false);
          if (Math.abs(actualSpeed - baseSpeed) > 0.01) await this.mpv.setSpeed(baseSpeed);
          /* v5.1.6：屏障放行 <=1050ms 绝不重 seek 冲刷 HLS 预缓冲，交由平滑变速无感收进 <220ms，彻底杜绝开播抽搐 */
          if (driftMs > 1_050) {
            await this.seekExactAndMeasure(opts.targetPositionSec + this.mpvSeekLeadSec(baseSpeed), ctrlSeq);
          }
          await this.mpv.setPaused(false);
          this.drift.noteFastSync(Date.now());
          this.scheduleWpRecheck(600);
          this.scheduleWpRecheck2(1_600);
        } else if (opts.action === 'seek') {
          this.clearWpRateNudge(false);
          if (Math.abs(actualSpeed - baseSpeed) > 0.01) await this.mpv.setSpeed(baseSpeed);
          const lead = opts.playback.paused ? 0 : this.mpvSeekLeadSec(baseSpeed);
          if (driftMs > 160) {
            if (opts.playback.paused) await this.mpv.seek(opts.targetPositionSec, { exact: true });
            else await this.seekExactAndMeasure(opts.targetPositionSec + lead, ctrlSeq);
          }
          if (st.paused !== opts.playback.paused) await this.mpv.setPaused(opts.playback.paused);
          if (!opts.playback.paused) {
            this.drift.noteFastSync(Date.now());
            this.scheduleWpRecheck(600);
            this.scheduleWpRecheck2(1_600);
          }
        } else if (opts.action === 'speed') {
          this.clearWpRateNudge(false);
          await this.mpv.setSpeed(baseSpeed);
        } else if (opts.action === 'heartbeat') {
          const decision = this.drift.evaluateHeartbeat({
            nowMs: Date.now(),
            localPosSec: curPos,
            localPaused: !!st.paused,
            localSpeed: actualSpeed,
            targetPosSec: opts.targetPositionSec,
            roomPaused: !!opts.playback.paused,
            roomSpeed: baseSpeed,
            isRateNudging: this.wpRateNudging,
          });
          if (decision.kind === 'set_paused') {
            if (decision.paused) {
              await this.mpv.setPaused(true);
              this.clearWpRateNudge(true);
            } else {
              this.clearWpRateNudge(false);
              await this.mpv.setPaused(false);
            }
          } else if (decision.kind === 'hard_seek') {
            this.clearWpRateNudge(false);
            if (decision.resetSpeed) await this.mpv.setSpeed(decision.speed);
            rlog('watch-party', `硬跳对齐 drift=${Math.round(signedErr * 1000)}ms seekLead=${Math.round(this.mpvSeekLeadSec(baseSpeed) * 1000)}ms`);
            await this.seekExactAndMeasure(decision.targetSec, ctrlSeq);
            this.scheduleWpRecheck(550);
            this.scheduleWpRecheck2(1_600);
          } else if (decision.kind === 'nudge_speed') {
            this.nudgeWpRate(baseSpeed, decision.factor);
          } else if (decision.kind === 'restore_speed') {
            if (this.wpRateNudging) this.clearWpRateNudge(true);
            else await this.mpv.setSpeed(decision.speed);
          }
        }
      } catch { /* mpv 尚未就绪或已退播 */ } finally {
        this.watchParty?.endRemoteControl();
      }
    })();
  }

  skipWatchPartyBarrier(): boolean {
    if (!this.watchParty?.isConnected()) return false;
    const party = this.watchParty.getState();
    if (!party.barrier) return false;
    const pos = Math.max(0, Number(party.playback?.positionSec) || 0);
    this.watchParty.notifyLocalControl('play', { positionSec: pos, paused: false, speed: this.wpNominalSpeed }, { force: true });
    return true;
  }

  /* ============================================================
     HUD 快照
     ============================================================ */

  snapshot(): HudSnapshot {
    const g = this.stage.getGeometry();
    const st = this.mpv.getState();
    const meta = this.quark ? this.quark.playMeta() : null;
    const title = displayTitleOf(meta?.title, this.mpv.getTitle());
    /** v4.6.6：全屏选集面板数据（直播/本地为空数组，HUD 自动隐藏按钮） */
    const eps = this.quark ? this.quark.hudEpisodes() : null;
    const cachedTracks = typeof (this.mpv as unknown as { getCachedTracks?: () => readonly import('../../shared/types').MediaTrack[] }).getCachedTracks === 'function'
      ? [...(this.mpv as unknown as { getCachedTracks: () => readonly import('../../shared/types').MediaTrack[] }).getCachedTracks()]
      : [];
    return {
      state: st,
      tracks: cachedTracks,
      title,
      fullscreen: g.fullscreen,
      menuOpen: this.stage.getFullscreenState().menuOpen,
      rect: g.displayPhysical,
      engine: this.stage.activeKind() ?? (st.ready ? 'mpv' : null),
      ...(meta ? { quark: meta } : {}),
      ...(eps && eps.episodes.length > 0 ? { episodes: eps.episodes, epIndex: eps.epIndex } : {}),
      ...(eps?.browseContext ? { shareBrowse: eps.browseContext } : {}),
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
