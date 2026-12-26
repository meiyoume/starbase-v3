/**
 * 播放状态 Store：集中管理点播/直播播放态、选集、全屏、离散状态指纹去重与会话取消令牌。
 *
 * 关键修复（Phase 4）：
 *  - `mpvState` 与 `liveMeta` 均做指纹去重，杜绝 4Hz 播放态与 3s 直播轮询牵动顶层 `App` 重渲染；
 *  - 统一 `playSessionSeq` 取消令牌：所有起播/切集/换源/停播入口共享同一代次，
 *    退出播放或切换新片时，旧异步换源循环与后台清理立刻作废。
 */
import type { PlaybackState } from '../../shared/types';
import type { HudSnapshot, LivePlayMeta, ShareBrowseContext, ShareEpisode } from '../../shared/ipc-contract';
import { createStore } from './create-store';

export type PlayOrigin = 'quark' | 'discover' | 'library';

export interface PlaybackStoreState {
  readonly playing: boolean;
  readonly parsing: boolean;
  readonly title: string;
  readonly fullscreen: boolean;
  readonly playOrigin: PlayOrigin;
  readonly mpvState: PlaybackState | null;
  readonly episodes: readonly ShareEpisode[];
  readonly epIndex: number;
  readonly epPending: number | null;
  readonly shareBrowse: ShareBrowseContext | null;
  /** 无 shareBrowse 时的活跃分享 ID（供一起看「对齐进度」校验 sameEpisode，防误重载） */
  readonly activeShareId: string;
  readonly liveMeta: LivePlayMeta | null;
}

export const playbackStore = createStore<PlaybackStoreState>({
  playing: false,
  parsing: false,
  title: '',
  fullscreen: false,
  playOrigin: 'quark',
  mpvState: null,
  episodes: [],
  epIndex: 0,
  epPending: null,
  shareBrowse: null,
  activeShareId: '',
  liveMeta: null,
});

let latestPositionSec = 0;
let lastDiscreteKey = '';
let lastLiveFingerprint = '';
let playSessionSeq = 0;
let epSwitchSeq = 0;

export function liveMetaFingerprint(m: LivePlayMeta | null): string {
  if (!m) return 'null';
  const qs = m.qualities.map((q) => `${q.id}:${q.selected ? 1 : 0}:${q.requiresLogin ? 1 : 0}`).join(',');
  return [
    m.channelId, m.channelName, m.kind, m.index, m.total,
    m.qualityId, m.volume, m.muted ? 1 : 0, m.paused ? 1 : 0, m.loggedIn ? 1 : 0,
    m.videoWidth, m.videoHeight, qs,
  ].join('|');
}

export const playbackActions = {
  /** 递增并返回最新播放会话序号（任何新起播 / 切页 / 退播都调用） */
  bumpPlaySession(): number {
    return ++playSessionSeq;
  },

  currentPlaySession(): number {
    return playSessionSeq;
  },

  bumpEpSwitchSeq(): number {
    return ++epSwitchSeq;
  },

  currentEpSwitchSeq(): number {
    return epSwitchSeq;
  },

  getLatestPositionSec(): number {
    return latestPositionSec;
  },

  /** 接收 `evt:state`：高频 `positionSec` 仅写内存变量，仅离散字段变化时更新 Store */
  applyMpvEvent(s: PlaybackState): void {
    latestPositionSec = s.positionSec ?? 0;
    const key = [
      s.playing ? 1 : 0, s.paused ? 1 : 0, s.ready ? 1 : 0,
      s.fileLoaded ? 1 : 0, s.pausedForCache ? 1 : 0, s.seeking ? 1 : 0,
      Math.round(s.durationSec ?? 0),
      s.width ?? 0, s.height ?? 0,
      s.volume ?? 0, s.muted ? 1 : 0, s.speed ?? 1,
    ].join('|');
    if (key === lastDiscreteKey) return;
    lastDiscreteKey = key;
    playbackStore.setState({ mpvState: { ...s } });
  },

  /** 接收 `live:playMeta`：字段未变时直接跳过，避免 3s 轮询反复触发 App 重渲染 */
  setLiveMeta(m: LivePlayMeta | null): void {
    const fp = liveMetaFingerprint(m);
    if (fp === lastLiveFingerprint) return;
    lastLiveFingerprint = fp;
    playbackStore.setState({ liveMeta: m });
  },

  setFullscreen(fullscreen: boolean): void {
    playbackStore.setState({ fullscreen });
  },

  setPlayOrigin(playOrigin: PlayOrigin): void {
    playbackStore.setState({ playOrigin });
  },

  enterPending(title: string, origin?: PlayOrigin): number {
    const seq = ++playSessionSeq;
    lastLiveFingerprint = 'null';
    lastDiscreteKey = '';
    latestPositionSec = 0;
    playbackStore.setState((prev) => ({
      playOrigin: origin ?? prev.playOrigin,
      playing: true,
      parsing: true,
      title,
      mpvState: null,
      episodes: [],
      epIndex: 0,
      epPending: null,
      shareBrowse: null,
      activeShareId: '',
      liveMeta: null,
    }));
    return seq;
  },

  leavePending(): void {
    lastDiscreteKey = '';
    latestPositionSec = 0;
    playbackStore.setState({
      parsing: false,
      playing: false,
      mpvState: null,
      episodes: [],
      epIndex: 0,
      epPending: null,
      shareBrowse: null,
      activeShareId: '',
    });
  },

  settlePending(): void {
    playbackStore.setState({ parsing: false });
  },

  setActiveVod(opts: {
    readonly title: string;
    readonly episodes: readonly ShareEpisode[];
    readonly index: number;
    readonly origin?: PlayOrigin;
    readonly shareBrowse?: ShareBrowseContext | null;
    readonly shareId?: string;
  }): void {
    lastLiveFingerprint = 'null';
    playbackStore.setState((prev) => {
      const nextBrowse = opts.shareBrowse !== undefined ? opts.shareBrowse : prev.shareBrowse;
      return {
        playOrigin: opts.origin ?? prev.playOrigin,
        playing: true,
        parsing: false,
        title: opts.title,
        episodes: opts.episodes,
        epIndex: opts.index,
        epPending: null,
        shareBrowse: nextBrowse,
        activeShareId: opts.shareId ?? nextBrowse?.shareId ?? '',
        liveMeta: null,
      };
    });
  },

  setEpisodeState(patch: {
    readonly epIndex?: number;
    readonly epPending?: number | null;
    readonly title?: string;
    readonly episodes?: readonly ShareEpisode[];
    readonly shareBrowse?: ShareBrowseContext | null;
  }): void {
    playbackStore.setState(patch);
  },

  /**
   * v4.6.15：接收主进程权威 `evt:snapshot`，把全屏 HUD 切集/切目录后的最新选集状态
   * 实时同步回主窗口 `playbackStore` —— 彻底消除退出全屏后点选集蹦回旧集的顽疾。
   */
  syncFromHudSnapshot(snap: HudSnapshot | null | undefined): void {
    if (!snap) return;
    const cur = playbackStore.getState();
    if (!cur.playing || cur.liveMeta) return;
    const nextEpisodes = Array.isArray(snap.episodes) && snap.episodes.length > 0 ? snap.episodes : null;
    const nextIndex = typeof snap.epIndex === 'number' && Number.isFinite(snap.epIndex) ? snap.epIndex : null;
    const nextBrowse = snap.shareBrowse !== undefined ? (snap.shareBrowse ?? null) : undefined;
    const nextTitle = typeof snap.title === 'string' && snap.title.trim() ? snap.title.trim() : null;

    const patch: { -readonly [K in keyof PlaybackStoreState]?: PlaybackStoreState[K] } = {};
    if (nextEpisodes) {
      const sameList = nextEpisodes.length === cur.episodes.length
        && nextEpisodes.every((e, idx) => e.fid === cur.episodes[idx]?.fid && e.name === cur.episodes[idx]?.name);
      if (!sameList) patch.episodes = nextEpisodes;
    }
    /* v5.0.3：本地正在切集等待（epPending!==null）期间，拒绝用主进程仍停留在旧集的快照把选集高亮弹回旧集 */
    if (cur.epPending !== null) {
      if (nextIndex !== null && nextIndex === cur.epPending) {
        patch.epIndex = nextIndex;
        patch.epPending = null;
      }
    } else if (nextIndex !== null && nextIndex !== cur.epIndex) {
      ++epSwitchSeq;
      patch.epIndex = nextIndex;
      patch.epPending = null;
    }
    if (nextBrowse !== undefined) {
      const sameBrowse = (cur.shareBrowse?.shareId ?? '') === (nextBrowse?.shareId ?? '')
        && (cur.shareBrowse?.pdirFid ?? '') === (nextBrowse?.pdirFid ?? '')
        && (cur.shareBrowse?.stoken ?? '') === (nextBrowse?.stoken ?? '')
        && (cur.shareBrowse?.crumbs.length ?? 0) === (nextBrowse?.crumbs.length ?? 0)
        && (cur.shareBrowse?.folders.length ?? 0) === (nextBrowse?.folders.length ?? 0);
      if (!sameBrowse) {
        patch.shareBrowse = nextBrowse;
        if (nextBrowse?.shareId) patch.activeShareId = nextBrowse.shareId;
      }
    }
    if (nextTitle && nextTitle !== cur.title && (patch.epIndex !== undefined || patch.episodes !== undefined)) {
      patch.title = nextTitle;
    }
    if (Object.keys(patch).length > 0) {
      playbackStore.setState(patch);
    }
  },

  clearPlaybackUi(): void {
    lastLiveFingerprint = 'null';
    lastDiscreteKey = '';
    latestPositionSec = 0;
    playbackStore.setState({
      playing: false,
      parsing: false,
      mpvState: null,
      episodes: [],
      epIndex: 0,
      epPending: null,
      shareBrowse: null,
      activeShareId: '',
      liveMeta: null,
    });
  },

  resetAllForTest(): void {
    latestPositionSec = 0;
    lastDiscreteKey = '';
    lastLiveFingerprint = '';
    playSessionSeq = 0;
    epSwitchSeq = 0;
    playbackStore.reset();
  },
};
