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
import type { Result } from '../../shared/types';
import { volume as mkVolume } from '../../shared/types';
import type { ShareBrowseContext, ShareBrowsePage, ShareEpisode, SharePlayResult, StarBridge } from '../../shared/ipc-contract';
import { isRealDeadShare, type PanResource } from '../../shared/discover';
import { decideResume, explainResumeFailure, formatClock, type FavoriteEntry, type HistoryEntry } from '../../shared/library';
import { normalizeShareKey, passcodeOf, shareIdOf, splitShareKeyEpisode } from '../../shared/share-link';
import { decideSharePageMatch } from '../../shared/share-sync-match';
import { formatErrorMessage } from '../../shared/format-error';
import { parseWatchPartyInvite } from '../../shared/watch-party';
import { watchPartyActions } from '../store/watch-party-store';
import { bridge } from './bridge';
import type { NavKey } from './Sidebar';
import type { PlayPanRequest } from './DiscoverPage';
import { uiActions, uiStore } from '../store/ui-store';
import { playbackActions, playbackStore, type PlayOrigin } from '../store/playback-store';
import { libraryActions } from '../store/library-store';
import { shareBrowserActions } from '../store/share-browser-store';

export interface QuarkPlayedPayload {
  readonly title: string;
  readonly episodes: readonly ShareEpisode[];
  readonly index: number;
  readonly total: number;
  readonly browseContext?: ShareBrowseContext | null;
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

/**
 * **历史续播的单目录快路**（v4.6.9）：记录里带着 `pdirFid` 时，只取这一个目录并精确
 * 命中上次那一集，不再为每一集递归遍历整棵分享树（大合集会卡死或撞频控）。
 * 没命中、没 `pdirFid`、或任何一步出错都返回 `null`，由调用方回退完整解析。
 */
export async function resumeViaBrowseDir(
  h: HistoryEntry,
  invoke: StarBridge['invoke'],
): Promise<Result<SharePlayResult> | null> {
  const pdirFid = String(h.pdirFid ?? '').trim();
  if (h.sourceType !== 'quark-share' || !pdirFid || pdirFid === '0') return null;
  const shareId = shareIdOf(h.shareKey);
  if (!shareId) return null;
  try {
    const page = await invoke('quark:browseShare', {
      shareId,
      passcode: passcodeOf(h.shareKey),
      pdirFid,
      ...(pdirFid !== '0' ? { noAutoUnwrap: true } : {}),
    });
    if (!page.ok) return null;
    const match = decideSharePageMatch(page.data, {
      episodeFid: h.episodeFid,
      episodeName: h.episodeName,
      episodeIndex: typeof h.episodeIndex === 'number' ? h.episodeIndex : 0,
    });
    if (!match.exact) return null;
    return await invoke('quark:playShareFile', {
      shareId: page.data.shareId,
      passcode: page.data.passcode,
      stoken: page.data.stoken,
      shareTitle: page.data.shareTitle,
      author: page.data.author,
      pdirFid: page.data.pdirFid,
      crumbs: page.data.crumbs,
      folders: page.data.folders,
      videos: page.data.videos,
      index: match.index,
      resumeHistory: true,
      ...(h.title ? { titleHint: h.title } : {}),
    });
  } catch {
    return null;
  }
}

/** 命令条识别「STARBASE-SYNC://」手机/电脑通用口令与「星幕一起看 #XXXXXX / 房间码 / 分享码 / 口令」（不误伤《2012》《1917》等纯数字电影名） */
async function tryHandleWatchPartyInvite(raw: string): Promise<boolean> {
  if (!/(?:STARBASE-SYNC:\/\/|星幕一起看|房间码|分享码|口令|#\s*[A-Za-z0-9]{4,12})/i.test(raw)) return false;
  const invite = parseWatchPartyInvite(raw);
  if (!invite) return false;
  uiActions.clearToasts();
  uiActions.setGlobalPaste('');
  uiActions.pushToast(`正在加入一起看房间 #${invite.code}…`);
  try {
    const r = await bridge().invoke('party:connect', {
      create: false,
      code: invite.code,
      ...(invite.serverUrl ? { serverUrl: invite.serverUrl } : {}),
      ...(invite.serverToken ? { serverToken: invite.serverToken } : {}),
      ...(invite.protocol ? { protocol: invite.protocol } : {}),
    });
    if (!r.ok) {
      uiActions.pushToast(r.error.message, 'error');
      watchPartyActions.open();
      return true;
    }
    watchPartyActions.setState(r.data);
    uiActions.pushToast(`已加入一起看房间 #${r.data.roomCode}（已自动记住，下次免输入）`);
  } catch (e) {
    uiActions.pushError(e);
  }
  return true;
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
    shareBrowserActions.close();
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
    shareBrowserActions.close();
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
    if (uiStore.getState().nav !== 'quark') uiActions.setNav('quark');
    playbackActions.setActiveVod({
      title: r.title,
      episodes: r.episodes,
      index: r.index,
      origin: 'quark',
      shareBrowse: r.browseContext ?? null,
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

  /** 0ms 进入舞台（点击即响应，不等网络）；强制切到 quark 路由确保 PlayerStage 挂载、mpv 绝不盖住发现页 */
  const enterStagePending = useCallback((title: string) => {
    if (uiStore.getState().nav !== 'quark') uiActions.setNav('quark');
    const seq = playbackActions.enterPending(title);
    scheduleRectSync(seq, [120]);
  }, [scheduleRectSync]);

  const leaveStagePending = useCallback(() => {
    playbackActions.bumpPlaySession();
    playbackActions.leavePending();
    /* 防止超时的异步 quark:playFile 稍后完成把孤儿 mpv 窗口弹到当前页上 */
    void bridge().invoke('mpv:stop').catch(() => { /* */ });
  }, []);

  const settleStagePending = useCallback(() => {
    playbackActions.settlePending();
  }, []);

  /** 切集：0ms 响应，带切集序号 + 会话令牌双校验 + 同集防连点，失败回退 */
  const selectEpisode = useCallback(async (i: number) => {
    if (playbackStore.getState().epPending === i) return;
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
        ...(r.data.browseContext ? { shareBrowse: r.data.browseContext } : {}),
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

  /**
   * 从选集/文件夹浏览器或播放页右侧文件夹抽屉直接起播指定一集（v4.4.0）。
   * 同步作废弹窗、进入舞台并带上完整 `browseContext`，切集/进子文件夹无缝衔接。
   */
  const playBrowsedEpisode = useCallback(async (opts: {
    readonly page: ShareBrowsePage;
    readonly index: number;
    readonly mediaTitle?: string;
    readonly origin?: PlayOrigin;
  }) => {
    const { page, index } = opts;
    const origin = opts.origin ?? playbackStore.getState().playOrigin;
    const chosen = page.videos[index];
    const epTitle = String(opts.mediaTitle || page.shareTitle || chosen?.name || '夸克分享').trim();
    shareBrowserActions.close();
    const seq = playbackActions.enterPending(epTitle, origin);
    uiActions.setNav('quark');
    uiActions.clearToasts();
    scheduleRectSync(seq, [60, 200]);
    try {
      const r = await bridge().invoke('quark:playShareFile', {
        shareId: page.shareId,
        passcode: page.passcode,
        stoken: page.stoken,
        shareTitle: page.shareTitle,
        author: page.author,
        pdirFid: page.pdirFid,
        crumbs: page.crumbs,
        folders: page.folders,
        videos: page.videos,
        index,
        titleHint: epTitle,
      });
      if (seq !== playbackActions.currentPlaySession()) return false;
      if (!r.ok) {
        /* v5.0.3：退回大厅清播放 UI 时必须同步停掉 mpv，防止旧视频窗口继续盖住发现页 */
        playbackActions.clearPlaybackUi();
        void bridge().invoke('mpv:stop').catch(() => { /* */ });
        uiActions.setNav(origin === 'discover' ? 'discover' : origin === 'library' ? 'library' : 'quark');
        uiActions.pushToast(r.error.message || '起播失败，请重试', 'error');
        return false;
      }
      playbackActions.setActiveVod({
        title: epTitle || r.data.title,
        episodes: r.data.episodes,
        index: r.data.index,
        origin,
        shareBrowse: r.data.browseContext ?? null,
      });
      scheduleRectSync(seq, [260, 700]);
      const rh = r.data.resumeHint;
      if (rh?.resume && rh.atSec > 0) {
        uiActions.pushToast(`已从 ${formatClock(rh.atSec)} 继续播放（${rh.percent}%）`, 'info', { label: '从头播放', kind: 'resume-restart' });
        uiActions.setToastAction(() => { void bridge().invoke('mpv:seek', 0).catch(() => { /* */ }); });
      } else {
        uiActions.pushToast(r.data.total > 1 ? `正在播放第 ${r.data.index + 1}/${r.data.total} 集` : '已开始播放');
      }
      libraryActions.bumpLibrary();
      return true;
    } catch (e) {
      if (seq !== playbackActions.currentPlaySession()) return false;
      playbackActions.clearPlaybackUi();
      void bridge().invoke('mpv:stop').catch(() => { /* */ });
      uiActions.setNav(origin === 'discover' ? 'discover' : origin === 'library' ? 'library' : 'quark');
      uiActions.pushError(e);
      return false;
    }
  }, [scheduleRectSync]);

  /** 顶栏命令条双模分流：夸克分享链接先读目录（单集直播/多集选集），普通片名进发现大厅双路搜索 */
  const runCommand = useCallback(async (text: string) => {
    const raw = text.trim();
    if (!raw) return;
    if (await tryHandleWatchPartyInvite(raw)) return;
    if (/pan\.quark\.cn\/s\//.test(raw) || /^https?:\/\//i.test(raw)) {
      uiActions.clearToasts();
      const origin: PlayOrigin = uiStore.getState().nav === 'quark' ? 'quark' : 'discover';
      const browseSeq = shareBrowserActions.openShare({ rawText: raw, title: '夸克分享', origin });
      try {
        const r = await bridge().invoke('quark:browseShare', { rawText: raw });
        if (!shareBrowserActions.isCurrent(browseSeq)) return;
        if (!r.ok) {
          shareBrowserActions.setError(browseSeq, r.error.message);
          if (r.error.code === 'AUTH') {
            uiActions.pushToast('请先扫码登录夸克网盘', 'error', { label: '立即扫码登录', kind: 'quark-login' });
          }
          return;
        }
        uiActions.setGlobalPaste('');
        const page = r.data;
        if (page.folders.length === 0 && page.videos.length === 1) {
          await playBrowsedEpisode({ page, index: 0, mediaTitle: page.shareTitle, origin });
          return;
        }
        if (page.folders.length === 0 && page.videos.length === 0) {
          shareBrowserActions.setError(browseSeq, '这条分享里没有可播放的视频');
          return;
        }
        shareBrowserActions.setPage(browseSeq, page);
      } catch (e) {
        if (!shareBrowserActions.isCurrent(browseSeq)) return;
        shareBrowserActions.setError(browseSeq, formatErrorMessage(e));
      }
      return;
    }
    uiActions.clearToasts();
    uiActions.setGlobalPaste('');
    uiActions.pushDiscoverSearch(raw);
    goto('discover');
    uiActions.pushToast(`正在搜索「${raw}」…`);
  }, [goto, playBrowsedEpisode]);

  /**
   * 发现页点「打开播放 / 选集」（v4.4.0 对齐安卓版选集体验，彻底移除后台静默 8 源乱切）。
   *  - 先只读浏览目录（~300ms，零转存、弹窗内随时点 × 或 Esc 0ms 取消）；
   *  - 多文件夹（如 `001-176`）或多集剧集 → 留在选集弹窗里任选文件夹与集数；
   *  - 单集电影且未强制浏览 → 直接进入 PlayerStage 起播，零多余点击。
   */
  const startPanPlayback = useCallback(async (req: PlayPanRequest) => {
    const { item, pool, knownDead, mediaTitle, mode } = req;
    const titleHint = String(mediaTitle || '').trim();
    const rawText = item.password ? `${item.url} 提取码：${item.password}` : item.url;

    const startAt = Math.max(0, pool.findIndex((x) => x.shareId === item.shareId));
    const ordered: PanResource[] = [];
    for (let k = 0; k < pool.length; k++) {
      const cand = pool[(startAt + k) % pool.length]!;
      if (!ordered.some((x) => x.shareId === cand.shareId)) ordered.push(cand);
    }

    const browseSeq = shareBrowserActions.openShare({
      rawText,
      title: item.title,
      mediaTitle: titleHint,
      origin: 'discover',
      candidates: ordered,
      candidateIndex: 0,
      knownDead,
    });

    const dead: string[] = [];
    let page: ShareBrowsePage | null = null;
    try {
      const br = await bridge().invoke('quark:browseShare', { rawText });
      if (!shareBrowserActions.isCurrent(browseSeq)) return;
      if (!br.ok) {
        if (isRealDeadShare(br.error)) {
          dead.push(item.shareId);
          libraryActions.markPanDead(dead);
        }
        shareBrowserActions.setError(browseSeq, br.error.message);
        if (br.error.code === 'AUTH') {
          uiActions.pushToast('请先扫码登录夸克网盘', 'error', { label: '立即扫码登录', kind: 'quark-login' });
        }
        return;
      }
      page = br.data;
    } catch (e) {
      if (!shareBrowserActions.isCurrent(browseSeq)) return;
      shareBrowserActions.setError(browseSeq, formatErrorMessage(e));
      return;
    }

    if (page.folders.length === 0 && page.videos.length === 0) {
      dead.push(item.shareId);
      libraryActions.markPanDead(dead);
      shareBrowserActions.setError(browseSeq, '这条分享里没有可播放的视频');
      return;
    }

    /** 含子文件夹（如 001-176）或多集资源，或用户主动点「选集」→ 留弹窗自由选集 */
    if (mode === 'browse' || page.folders.length > 0 || page.videos.length > 1) {
      shareBrowserActions.setPage(browseSeq, page);
      return;
    }

    /** 单集电影：关闭选集弹窗，直接同步进入 PlayerStage 播放（零多余点击） */
    shareBrowserActions.close();
    const seq = playbackActions.enterPending(titleHint || item.title, 'discover');
    uiActions.setNav('quark');
    uiActions.clearToasts();
    scheduleRectSync(seq, [60, 200]);

    let lastErr = '';
    try {
      const r = await bridge().invoke('quark:playShareFile', {
        shareId: page.shareId,
        passcode: page.passcode,
        stoken: page.stoken,
        shareTitle: page.shareTitle,
        author: page.author,
        pdirFid: page.pdirFid,
        crumbs: page.crumbs,
        folders: page.folders,
        videos: page.videos,
        index: 0,
        titleHint: titleHint || page.shareTitle || item.title,
      });
      if (seq !== playbackActions.currentPlaySession()) return;
      if (r.ok) {
        playbackActions.setActiveVod({
          title: titleHint || r.data.title || item.title,
          episodes: r.data.episodes,
          index: r.data.index,
          origin: 'discover',
          shareBrowse: r.data.browseContext ?? null,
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
        return;
      }
      lastErr = r.error.message;
      if (isRealDeadShare(r.error)) dead.push(item.shareId);
    } catch (e) {
      if (seq !== playbackActions.currentPlaySession()) return;
      lastErr = formatErrorMessage(e);
    }
    if (seq !== playbackActions.currentPlaySession()) return;
    playbackActions.clearPlaybackUi();
    void bridge().invoke('mpv:stop').catch(() => { /* */ });
    uiActions.setNav('discover');
    libraryActions.markPanDead(dead);
    uiActions.pushToast(lastErr || '这条片源打不开，可以换一条源再试', 'error');
  }, [scheduleRectSync]);

  /**
   * 退出播放并回到来源页（0ms 同步递增令牌 + 立刻隐藏 mpv 保留热待命进程；仅直播态才调 live:stop，彻底消灭 1065ms 退出冻结与重复冷启 mpv）。
   */
  const exitPlaybackToOrigin = useCallback(async () => {
    const seq = playbackActions.bumpPlaySession();
    shareBrowserActions.close();
    const st = playbackStore.getState();
    const origin = st.playOrigin;
    const wasLive = st.liveMeta !== null;
    const b = bridge();
    void b.invoke('stage:hideHud').catch(() => { /* */ });
    if (wasLive) void b.invoke('live:hideNow').catch(() => { /* */ });
    playbackActions.clearPlaybackUi();
    if (origin === 'discover') {
      uiActions.setNav('discover');
    } else if (origin === 'library') {
      uiActions.setNav('library');
    } else {
      uiActions.setNav('quark');
    }
    libraryActions.bumpLibrary();
    /* v5.1.2：在 React 提交 useEffect 之前同步触发 mpv:stop（1ms 隐窗并保活热进程），仅直播态才调 live:stop */
    void (async () => {
      try { await b.invoke('mpv:stop'); } catch { /* */ }
      if (seq !== playbackActions.currentPlaySession()) return;
      if (wasLive) {
        try { await b.invoke('live:stop'); } catch { /* */ }
        if (seq !== playbackActions.currentPlaySession()) return;
      }
      try { await b.invoke('quark:cleanLocal'); } catch { /* */ }
      if (seq !== playbackActions.currentPlaySession()) return;
      try { await b.invoke('stage:setFullscreen', false); } catch { /* */ }
    })();
  }, []);

  /** 回到首页（不保留搜索/抽屉上下文） */
  const goHomeFromPlayback = useCallback(() => {
    const seq = playbackActions.bumpPlaySession();
    shareBrowserActions.close();
    const wasLive = playbackStore.getState().liveMeta !== null;
    const b = bridge();
    void b.invoke('stage:hideHud').catch(() => { /* */ });
    if (wasLive) void b.invoke('live:hideNow').catch(() => { /* */ });
    playbackActions.clearPlaybackUi();
    clearDiscoverSnap();
    uiActions.bumpDiscoverReset();
    uiActions.setNav('discover');
    void (async () => {
      try { await b.invoke('mpv:stop'); } catch { /* */ }
      if (seq !== playbackActions.currentPlaySession()) return;
      if (wasLive) {
        try { await b.invoke('live:stop'); } catch { /* */ }
        if (seq !== playbackActions.currentPlaySession()) return;
      }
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
    let seq = playbackActions.currentPlaySession();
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
      seq = playbackActions.enterPending(h.title, from);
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
      /** v4.6.7：续播优先按 fid/规范化文件名直达上次那一集，其次才是下标 */
      const epIndex = typeof h.episodeIndex === 'number' ? h.episodeIndex : parsedKey.episodeIndex;
      const epMatch = {
        ...(typeof epIndex === 'number' ? { episodeIndex: epIndex } : {}),
        ...(h.episodeFid ? { episodeFid: h.episodeFid } : {}),
        ...(h.episodeName ? { episodeName: h.episodeName } : {}),
      };
      let r = await resumeViaBrowseDir(h, (c, ...a) => bridge().invoke(c, ...a));
      if (seq !== playbackActions.currentPlaySession()) return;
      if (!r) {
        const ownPdir = String(h.pdirFid || h.dirFid || '').trim();
        r = useShare
          ? await bridge().invoke('quark:playShare', {
            rawText: shareKey,
            /** 已知具体集就必须完整解析，快速模式只会返回第一个视频 */
            fast: Object.keys(epMatch).length === 0,
            ...(h.title ? { titleHint: h.title } : {}),
            ...epMatch,
          })
          : await bridge().invoke('quark:playFile', {
            fid: h.fid,
            ...(ownPdir && ownPdir !== '0' ? { pdirFid: ownPdir } : {}),
            ...(h.episodeName ? { fileName: h.episodeName } : {}),
            ...(h.title ? { dirName: h.title } : {}),
          });
      }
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
        void bridge().invoke('mpv:stop').catch(() => { /* */ });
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
        browseContext: r.data.browseContext ?? null,
        ...(r.data.resumeHint ? { resumeHint: r.data.resumeHint } : {}),
      });
      playbackActions.setPlayOrigin(from);
    } catch (e) {
      if (seq !== playbackActions.currentPlaySession()) return;
      playbackActions.leavePending();
      void bridge().invoke('mpv:stop').catch(() => { /* */ });
      uiActions.setNav(from === 'discover' ? 'discover' : from === 'quark' ? 'quark' : 'library');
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
    playBrowsedEpisode,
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
