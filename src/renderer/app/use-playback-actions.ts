/**
 * 播放与导航编排 Hook（Phase 4 从 `App.tsx` 抽出）。
 *
 * 关键改进：
 *  - 全部读取 `uiStore` / `playbackStore` / `libraryStore` 最新快照，回调引用近乎永久稳定；
 *  - 所有起播 / 换源 / 切集 / 停播共享同一 `playbackActions.bumpPlaySession()` 取消令牌：
 *    退出播放或切换新片时，在途的 `startPanPlayback` 8 源重试循环、`resumeFromHistory`、`playLocal`、
 *    以及后台清理任务立即作废，绝不串联污染新会话；
 *  - 退出播放 / 切页仍坚持 0ms 同步隐藏 HUD + 切换 UI，停播/清缓存/退全屏走带令牌后台异步。
 */
import { useCallback } from 'react';
import type { ShareEpisode } from '../../shared/ipc-contract';
import { volume as mkVolume } from '../../shared/types';
import { isRealDeadShare, type PanResource } from '../../shared/discover';
import { decideResume, explainResumeFailure, formatClock, type FavoriteEntry, type HistoryEntry } from '../../shared/library';
import { normalizeShareKey, splitShareKeyEpisode } from '../../shared/share-link';
import { formatErrorMessage } from '../../shared/format-error';
import { bridge } from './bridge';
import type { NavKey } from './Sidebar';
import type { PlayPanRequest } from './DiscoverPage';
import { uiActions, uiStore } from '../store/ui-store';
import { playbackActions, playbackStore, type PlayOrigin } from '../store/playback-store';
import { libraryActions } from '../store/library-store';

export interface QuarkPlayedPayload {
  readonly title: string;
  readonly episodes: readonly ShareEpisode[];
  readonly index: number;
  readonly total: number;
  readonly resumeHint?: {
    readonly resume: boolean;
    readonly atSec: number;
    readonly percent: number;
    readonly currentTime: number;
    readonly duration: number;
    readonly reason: 'too-early' | 'finished' | 'invalid' | '';
  };
}

export interface PlaybackActionsDeps {
  readonly reportVideoRect: () => Promise<void>;
  readonly clearDiscoverSnap: () => void;
}

export function usePlaybackActions(deps: PlaybackActionsDeps) {
  const { reportVideoRect, clearDiscoverSnap } = deps;

  const scheduleRectSync = useCallback((seq: number, delays: readonly number[]) => {
    for (const ms of delays) {
      window.setTimeout(() => {
        if (seq === playbackActions.currentPlaySession()) {
          void reportVideoRect();
        }
      }, ms);
    }
  }, [reportVideoRect]);

  const nudgeVolume = useCallback(async (delta: number) => {
    const b = bridge();
    const st = await b.invoke('mpv:state');
    await b.invoke('mpv:setVolume', mkVolume(st.volume + delta));
  }, []);

  /**
   * 彻底停掉一切播放（点播 + 直播 + 原生窗口）。
   * 同步发送 `live:hideNow` + `stage:hideHud` 止血，并递增会话令牌作废任何旧起播/换源循环。
   */
  const stopEverything = useCallback(async (why: string) => {
    const seq = playbackActions.bumpPlaySession();
    const b = bridge();
    void b.invoke('live:hideNow').catch(() => { /* 主进程没就绪 */ });
    void b.invoke('stage:hideHud').catch(() => { /* */ });
    playbackActions.clearPlaybackUi();
    try { await b.invoke('mpv:stop'); } catch { /* */ }
    if (seq !== playbackActions.currentPlaySession()) return;
    try { await b.invoke('live:stop'); } catch { /* */ }
    if (seq !== playbackActions.currentPlaySession()) return;
    try { await b.invoke('quark:cleanLocal'); } catch { /* */ }
    if (seq !== playbackActions.currentPlaySession()) return;
    try { await b.invoke('stage:setFullscreen', false); } catch { /* */ }
    console.log('[app] 已停止全部播放（' + why + '）');
  }, []);

  /** 切页：无条件立刻改 nav，离开播放态时同步硬藏 HUD 并后台销毁媒体层 */
  const goto = useCallback((next: NavKey) => {
    const curNav = uiStore.getState().nav;
    const { playing, liveMeta } = playbackStore.getState();
    const leavingLive = curNav === 'live' && next !== 'live';
    const leavingPlayback = !(next === 'live' || (next === 'quark' && playing));
    const perf = (window as unknown as { __SBX_PERF__?: { navSwitchStart: number } }).__SBX_PERF__;
    if (perf) perf.navSwitchStart = performance.now();
    uiActions.setNav(next);
    uiActions.clearToasts();
    if (leavingPlayback) {
      void bridge().invoke('stage:hideHud').catch(() => { /* 主进程没就绪 */ });
    }
    if (leavingLive || (leavingPlayback && (playing || liveMeta))) {
      void stopEverything('切到 ' + next);
    }
  }, [stopEverything]);

  const playLocal = useCallback(async (filePath: string, name: string, startSec = 0) => {
    const shown = String(name || '').trim()
      || String(filePath || '').replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '');
    const seq = playbackActions.bumpPlaySession();
    try {
      uiActions.setNav('quark');
      playbackActions.setActiveVod({
        title: shown,
        episodes: [],
        index: 0,
        origin: 'quark',
      });
      const url = filePath.startsWith('file://') ? filePath : 'file:///' + filePath.replace(/\\/g, '/');
      const r = await bridge().invoke('mpv:load', startSec > 0
        ? { url, title: shown, startSec }
        : { url, title: shown });
      if (seq !== playbackActions.currentPlaySession()) return;
      if (!r.ok) throw new Error(r.error ?? '播放失败');
      scheduleRectSync(seq, [260, 700]);
    } catch (e) {
      if (seq !== playbackActions.currentPlaySession()) return;
      playbackActions.clearPlaybackUi();
      uiActions.pushToast(`打不开这个视频：${formatErrorMessage(e)}`, 'error');
    }
  }, [scheduleRectSync]);

  const openLocalVideo = useCallback(async () => {
    try {
      const picked = await bridge().invoke('ui:pickLocalVideo');
      if (picked.canceled || !picked.path) return;
      await playLocal(picked.path, picked.name ?? '');
    } catch (e) {
      uiActions.pushError(e);
    }
  }, [playLocal]);

  const onQuarkPlayed = useCallback((r: QuarkPlayedPayload) => {
    const seq = playbackActions.currentPlaySession();
    playbackActions.setActiveVod({
      title: r.title,
      episodes: r.episodes,
      index: r.index,
      origin: 'quark',
    });
    scheduleRectSync(seq, [260, 700]);
    const h = r.resumeHint;
    if (h && h.resume) {
      uiActions.pushToast(`已从 ${formatClock(h.atSec)} 继续播放`, 'info', { label: '从头播放', kind: 'resume-restart' });
      uiActions.setToastAction(() => { void bridge().invoke('mpv:seek', 0).catch(() => { /* */ }); });
    } else if (h && h.reason === 'finished') {
      uiActions.pushToast('上次已看完，这次从头开始');
    }
    libraryActions.bumpLibrary();
  }, [scheduleRectSync]);

  /** 0ms 进入舞台（点击即响应，不等网络） */
  const enterStagePending = useCallback((title: string) => {
    const seq = playbackActions.enterPending(title);
    scheduleRectSync(seq, [120]);
  }, [scheduleRectSync]);

  const leaveStagePending = useCallback(() => {
    playbackActions.leavePending();
  }, []);

  const settleStagePending = useCallback(() => {
    playbackActions.settlePending();
  }, []);

  /** 切集：0ms 响应，带切集序号 + 会话令牌双校验，失败回退 */
  const selectEpisode = useCallback(async (i: number) => {
    const mySeq = playbackActions.bumpEpSwitchSeq();
    const myPlaySeq = playbackActions.currentPlaySession();
    const prev = playbackStore.getState().epIndex;
    playbackActions.setEpisodeState({ epIndex: i, epPending: i });
    uiActions.pushToast(`正在切换至第 ${i + 1} 集…`);
    try {
      const r = await bridge().invoke('quark:selectEpisode', i);
      if (mySeq !== playbackActions.currentEpSwitchSeq() || myPlaySeq !== playbackActions.currentPlaySession()) return;
      if (!r.ok) {
        playbackActions.setEpisodeState({ epIndex: prev });
        uiActions.pushToast(r.error.message, 'error');
        return;
      }
      playbackActions.setEpisodeState({
        epIndex: r.data.index,
        title: r.data.title,
        episodes: r.data.episodes,
      });
      uiActions.pushToast(`已切到第 ${r.data.index + 1} 集`);
      scheduleRectSync(myPlaySeq, [300]);
    } catch (e) {
      if (mySeq !== playbackActions.currentEpSwitchSeq() || myPlaySeq !== playbackActions.currentPlaySession()) return;
      playbackActions.setEpisodeState({ epIndex: prev });
      uiActions.pushError(e);
    } finally {
      if (mySeq === playbackActions.currentEpSwitchSeq()) {
        playbackActions.setEpisodeState({ epPending: null });
      }
    }
  }, [scheduleRectSync]);

  /** 拉起夸克扫码登录 */
  const openQuarkLogin = useCallback(async () => {
    uiActions.clearToasts();
    try {
      const r = await bridge().invoke('quark:login');
      if (!r.ok) {
        uiActions.pushToast(r.error.message, 'error');
        return;
      }
      uiActions.pushToast(`已登录：${r.data.nickname || '夸克用户'}`);
      uiActions.bumpQuarkReload();
    } catch (e) {
      uiActions.pushError(e);
    }
  }, []);

  /** 顶栏命令条双模分流：夸克链接直接开播，普通片名进发现大厅双路搜索 */
  const runCommand = useCallback(async (text: string) => {
    const raw = text.trim();
    if (!raw) return;
    if (/pan\.quark\.cn\/s\//.test(raw) || /^https?:\/\//i.test(raw)) {
      const seq = playbackActions.enterPending('', 'discover');
      try {
        uiActions.setNav('quark');
        uiActions.clearToasts();
        scheduleRectSync(seq, [120, 260, 700]);
        const r = await bridge().invoke('quark:playShare', { rawText: raw });
        if (seq !== playbackActions.currentPlaySession()) return;
        if (!r.ok) {
          playbackActions.leavePending();
          uiActions.pushToast(r.error.message, 'error');
          return;
        }
        uiActions.setGlobalPaste('');
        playbackActions.settlePending();
        onQuarkPlayed({
          title: r.data.title,
          episodes: r.data.episodes,
          index: r.data.index,
          total: r.data.total,
        });
        uiActions.pushToast(r.data.total > 1 ? `共 ${r.data.total} 集，从第 ${r.data.index + 1} 集开始` : '开始播放');
      } catch (e) {
        if (seq !== playbackActions.currentPlaySession()) return;
        playbackActions.leavePending();
        uiActions.pushError(e);
      }
      return;
    }
    uiActions.clearToasts();
    uiActions.setGlobalPaste('');
    uiActions.pushDiscoverSearch(raw);
    uiActions.setNav('discover');
    uiActions.pushToast(`正在豆瓣搜索「${raw}」`);
  }, [onQuarkPlayed, scheduleRectSync]);

  /**
   * 发现页点「直接播放」→ 同步挂载 PlayerStage + 带取消令牌的 8 源自动换源循环。
   * 任何时候退出播放/切换新片，`playSessionSeq` 递增 → 循环立即终止，不再后台偷跑换源。
   */
  const startPanPlayback = useCallback(async (req: PlayPanRequest) => {
    const { item, pool, knownDead, mediaTitle } = req;
    const titleHint = String(mediaTitle || '').trim();
    const seq = playbackActions.enterPending(titleHint || item.title, 'discover');
    uiActions.setNav('quark');
    uiActions.clearToasts();
    scheduleRectSync(seq, [60, 200]);

    const MAX_TRIES = 8;
    const startAt = Math.max(0, pool.findIndex((x) => x.shareId === item.shareId));
    const order: PanResource[] = [];
    for (let k = 0; k < pool.length; k++) order.push(pool[(startAt + k) % pool.length]!);

    const tried: string[] = [];
    const dead: string[] = [];
    let lastErr = '';
    for (const cand of order) {
      if (seq !== playbackActions.currentPlaySession()) return;
      if (tried.length >= MAX_TRIES) break;
      if (tried.includes(cand.shareId)) continue;
      if (knownDead.includes(cand.shareId) && cand.shareId !== item.shareId) continue;
      tried.push(cand.shareId);
      if (tried.length > 1) uiActions.pushToast(`这条片源用不了，正在换第 ${tried.length} 条…`);
      try {
        const rawText = cand.password ? `${cand.url} 提取码：${cand.password}` : cand.url;
        const r = await bridge().invoke('quark:playShare', {
          rawText,
          fast: true,
          ...(titleHint ? { titleHint } : {}),
        });
        if (seq !== playbackActions.currentPlaySession()) {
          if (dead.length) libraryActions.markPanDead(dead);
          return;
        }
        if (r.ok) {
          playbackActions.setActiveVod({
            title: titleHint || r.data.title || cand.title,
            episodes: r.data.episodes,
            index: r.data.index,
            origin: 'discover',
          });
          scheduleRectSync(seq, [260, 700]);
          const rh = r.data.resumeHint;
          if (rh?.resume && rh.atSec > 0) {
            const mm = Math.floor(rh.atSec / 60);
            const ss = String(Math.floor(rh.atSec % 60)).padStart(2, '0');
            uiActions.pushToast(`已从 ${mm}:${ss} 继续播放（${rh.percent}%）`);
          } else {
            uiActions.pushToast('已开始播放');
          }
          libraryActions.bumpLibrary();
          libraryActions.markPanDead(dead);
          return;
        }
        /** 除 AUTH/离线外，单条片源失效/无流/file not found 均自动顺延尝试下一条候选 */
        if (r.error.code === 'AUTH') {
          lastErr = r.error.message;
          break;
        }
        lastErr = r.error.message;
        if (isRealDeadShare(r.error)) dead.push(cand.shareId);
      } catch (e) {
        if (seq !== playbackActions.currentPlaySession()) return;
        lastErr = formatErrorMessage(e);
        break;
      }
    }
    if (seq !== playbackActions.currentPlaySession()) return;
    playbackActions.clearPlaybackUi();
    uiActions.setNav('discover');
    libraryActions.markPanDead(dead);
    uiActions.pushToast(lastErr || `这 ${tried.length} 条片源都打不开，换个片名再搜一次`, 'error');
  }, [scheduleRectSync]);

  /**
   * 退出播放并回到来源页（0ms 同步切 UI，后台带令牌停播/清缓存/退全屏）。
   */
  const exitPlaybackToOrigin = useCallback(async () => {
    const origin = playbackStore.getState().playOrigin;
    const b = bridge();
    void b.invoke('stage:hideHud').catch(() => { /* */ });
    playbackActions.clearPlaybackUi();
    if (origin === 'discover') {
      uiActions.setNav('discover');
    } else if (origin === 'library') {
      uiActions.setNav('library');
    } else {
      uiActions.setNav('quark');
    }
    libraryActions.bumpLibrary();
    const seq = playbackActions.bumpPlaySession();
    void (async () => {
      try { await b.invoke('mpv:stop'); } catch { /* */ }
      if (seq !== playbackActions.currentPlaySession()) return;
      try { await b.invoke('quark:cleanLocal'); } catch { /* */ }
      if (seq !== playbackActions.currentPlaySession()) return;
      try { await b.invoke('stage:setFullscreen', false); } catch { /* */ }
    })();
  }, []);

  /** 回到首页（不保留搜索/抽屉上下文） */
  const goHomeFromPlayback = useCallback(() => {
    const b = bridge();
    void b.invoke('stage:hideHud').catch(() => { /* */ });
    playbackActions.clearPlaybackUi();
    clearDiscoverSnap();
    uiActions.bumpDiscoverReset();
    uiActions.setNav('discover');
    const seq = playbackActions.bumpPlaySession();
    void (async () => {
      try { await b.invoke('mpv:stop'); } catch { /* */ }
      if (seq !== playbackActions.currentPlaySession()) return;
      try { await b.invoke('quark:cleanLocal'); } catch { /* */ }
      if (seq !== playbackActions.currentPlaySession()) return;
      try { await b.invoke('stage:setFullscreen', false); } catch { /* */ }
    })();
  }, [clearDiscoverSnap]);

  const findInQuark = useCallback((titleMain: string) => {
    const t = titleMain.trim();
    if (!t) return;
    uiActions.clearToasts();
    uiActions.setNav('quark');
    uiActions.setQuarkSearchSeed(t);
    uiActions.pushToast(`正在网盘搜索「${t}」`);
  }, []);

  const askPasteLink = useCallback(() => {
    const el = document.querySelector<HTMLInputElement>('[data-role="command-bar"]');
    if (el) { el.focus(); el.select(); }
    uiActions.pushToast('把这部片的夸克分享链接粘贴到顶部命令条，回车即可播放');
  }, []);

  /** 从历史/继续观看一键续播（带会话令牌保护） */
  const resumeFromHistory = useCallback(async (
    h: HistoryEntry,
    from: PlayOrigin = 'library',
  ) => {
    uiActions.clearToasts();
    playbackActions.setPlayOrigin(from);
    const want = decideResume(h.currentTime, h.duration);
    const at = want.action === 'resume' ? want.atSec : 0;
    try {
      if (h.sourceType === 'local' && h.filePath) {
        await playLocal(h.filePath, h.title, at);
        playbackActions.setPlayOrigin(from);
        if (at > 0) {
          uiActions.pushToast(`已从 ${formatClock(at)} 继续播放`, 'info', { label: '从头播放', kind: 'resume-restart' });
          uiActions.setToastAction(() => { void bridge().invoke('mpv:seek', 0).catch(() => { /* */ }); });
        } else {
          uiActions.pushToast(`正在播放 ${h.title}`);
        }
        return;
      }
      uiActions.setNav('quark');
      const seq = playbackActions.enterPending(h.title, from);
      scheduleRectSync(seq, [120]);
      const parsedKey = h.shareKey ? splitShareKeyEpisode(h.shareKey) : { cleanKey: '', episodeIndex: undefined };
      const shareKey = parsedKey.cleanKey ? normalizeShareKey(parsedKey.cleanKey) : '';
      const useShare = h.sourceType === 'quark-share' && Boolean(shareKey);
      if (!useShare && !h.fid) {
        playbackActions.leavePending();
        uiActions.setNav(from === 'discover' ? 'discover' : from === 'quark' ? 'quark' : 'library');
        uiActions.pushToast(`「${h.title}」缺少播放信息，无法续播。可以点卡片右上角 × 清掉这条记录。`, 'error');
        return;
      }
      let r = useShare
        ? await bridge().invoke('quark:playShare', {
          rawText: shareKey,
          fast: true,
          ...(h.title ? { titleHint: h.title } : {}),
          ...(parsedKey.episodeIndex !== undefined ? { episodeIndex: parsedKey.episodeIndex } : {}),
        })
        : await bridge().invoke('quark:playFile', h.fid);
      if (seq !== playbackActions.currentPlaySession()) return;
      if (!r.ok && useShare && h.fid && !/41012|41031|41008|41010|41011/.test(`${r.error?.detail ?? ''} ${r.error?.message ?? ''}`)) {
        const viaOwn = await bridge().invoke('quark:playFile', h.fid).catch(() => null);
        if (seq !== playbackActions.currentPlaySession()) return;
        if (viaOwn && viaOwn.ok) {
          uiActions.pushToast('分享解析没成功，已用云盘里的同一份文件起播', 'info');
          r = viaOwn;
        }
      }
      if (!r.ok) {
        playbackActions.leavePending();
        uiActions.setNav(from === 'discover' ? 'discover' : from === 'quark' ? 'quark' : 'library');
        uiActions.pushToast(explainResumeFailure(r.error, h.title), 'error');
        return;
      }
      playbackActions.settlePending();
      onQuarkPlayed({
        title: h.title || r.data.title,
        episodes: r.data.episodes,
        index: r.data.index,
        total: r.data.total,
        ...(r.data.resumeHint ? { resumeHint: r.data.resumeHint } : {}),
      });
      playbackActions.setPlayOrigin(from);
    } catch (e) {
      playbackActions.leavePending();
      uiActions.pushError(e);
    }
  }, [onQuarkPlayed, playLocal, scheduleRectSync]);

  const resumeFromFavorite = useCallback(async (f: FavoriteEntry) => {
    if (f.fid || f.shareKey || f.filePath) {
      await resumeFromHistory({
        id: f.id, title: f.title, sourceType: f.sourceType,
        fid: f.fid, filePath: f.filePath, dirFid: f.dirFid, shareKey: f.shareKey,
        currentTime: 0, duration: 0, percent: 0, poster: f.poster, updatedAt: f.updatedAt,
      });
      return;
    }
    findInQuark(f.title);
  }, [resumeFromHistory, findInQuark]);

  const exitFullscreen = useCallback(async () => {
    try { await bridge().invoke('stage:setFullscreen', false); } catch { /* */ }
  }, []);

  return {
    nudgeVolume,
    stopEverything,
    goto,
    openLocalVideo,
    playLocal,
    onQuarkPlayed,
    enterStagePending,
    leaveStagePending,
    settleStagePending,
    selectEpisode,
    exitPlaybackToOrigin,
    goHomeFromPlayback,
    openQuarkLogin,
    runCommand,
    startPanPlayback,
    findInQuark,
    askPasteLink,
    resumeFromHistory,
    resumeFromFavorite,
    exitFullscreen,
  };
}
