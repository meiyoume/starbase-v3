import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { bumpRender } from './perf-probe';
import type { DipRect, ThemeMode } from '../../shared/types';
import { dipRect } from '../../shared/types';
import type { LivePlayMeta } from '../../shared/ipc-contract';
import { bridge } from './bridge';
import { Sidebar, type NavKey } from './Sidebar';
import { CmdBar } from './CmdBar';
import { PlayerStage } from './PlayerStage';
import { SettingsPanel } from './SettingsPanel';
import { Placeholder } from './Placeholder';
import { QuarkPageMemo as QuarkPage } from './QuarkPage';
import { LivePageMemo as LivePage } from './LivePage';
import { DiscoverPageMemo as DiscoverPage, type DiscoverPageSnapshot, type PlayPanRequest } from './DiscoverPage';
import { HistoryPageMemo as HistoryPage } from './HistoryPage';
import { ShareBrowserModal } from './ShareBrowserModal';
import { WatchPartyModal } from './WatchPartyModal';
import { WatchPartyPill } from './WatchPartyPill';
import { useWatchPartySync } from './use-watch-party-sync';
import type { HistoryEntry, FavoriteEntry } from '../../shared/library';
import type { ToastItem } from './toast-store';
import { useStore } from '../store/create-store';
import { uiActions, uiStore } from '../store/ui-store';
import { playbackActions, playbackStore } from '../store/playback-store';
import { libraryActions, libraryStore } from '../store/library-store';
import { watchPartyStore } from '../store/watch-party-store';
import { shareBrowserStore } from '../store/share-browser-store';
import { usePlaybackActions } from './use-playback-actions';

export type Toast = ToastItem;

export interface AppState {
  readonly nav: NavKey;
  readonly theme: ThemeMode;
  readonly playing: boolean;
  readonly title: string;
}

const NAV_TITLE: Record<NavKey, string> = {
  discover: '发现', quark: '网盘', live: '直播', library: '记录', settings: '设置',
};

const NAV_SUBTITLE: Record<NavKey, string> = {
  discover: '豆瓣热门 · 海报墙', quark: '夸克网盘 · 原画直连', live: '央视频道 · 卫视直播',
  library: '继续观看 · 我的收藏', settings: '外观 · 播放 · 缓存',
};

export function App(): JSX.Element {
  bumpRender('App');

  /* ---- UI Store ---- */
  const home = useStore(uiStore, (s) => s.home);
  const nav = useStore(uiStore, (s) => s.nav);
  const theme = useStore(uiStore, (s) => s.theme);
  const updateReady = useStore(uiStore, (s) => s.updateReady);
  const rightPanel = useStore(uiStore, (s) => s.rightPanel);
  const globalPaste = useStore(uiStore, (s) => s.globalPaste);
  const quarkSearchSeed = useStore(uiStore, (s) => s.quarkSearchSeed);
  const quarkReloadSeed = useStore(uiStore, (s) => s.quarkReloadSeed);
  const discoverSearchSeed = useStore(uiStore, (s) => s.discoverSearchSeed);
  const openSourcesSignal = useStore(uiStore, (s) => s.openSourcesSignal);
  const discoverResetSignal = useStore(uiStore, (s) => s.discoverResetSignal);
  const toasts = useStore(uiStore, (s) => s.toasts);

  /* ---- Playback Store ---- */
  const playing = useStore(playbackStore, (s) => s.playing);
  const parsing = useStore(playbackStore, (s) => s.parsing);
  const title = useStore(playbackStore, (s) => s.title);
  const fullscreen = useStore(playbackStore, (s) => s.fullscreen);
  const playOrigin = useStore(playbackStore, (s) => s.playOrigin);
  const mpvState = useStore(playbackStore, (s) => s.mpvState);
  const episodes = useStore(playbackStore, (s) => s.episodes);
  const epIndex = useStore(playbackStore, (s) => s.epIndex);
  const epPending = useStore(playbackStore, (s) => s.epPending);
  const shareBrowse = useStore(playbackStore, (s) => s.shareBrowse);
  const liveMeta = useStore(playbackStore, (s) => s.liveMeta);

  /* ---- Library Store ---- */
  const librarySeed = useStore(libraryStore, (s) => s.librarySeed);
  const favoriteIds = useStore(libraryStore, (s) => s.favoriteIds);
  const resumeEntry = useStore(libraryStore, (s) => s.resumeEntry);
  const resumeList = useStore(libraryStore, (s) => s.resumeList);
  const panDead = useStore(libraryStore, (s) => s.panDead);

  const [discoverSnap, setDiscoverSnap] = useState<DiscoverPageSnapshot | null>(null);
  const clearDiscoverSnap = useCallback(() => { setDiscoverSnap(null); }, []);

  const [visitedTabs, setVisitedTabs] = useState<ReadonlySet<NavKey>>(() => new Set([nav]));
  useEffect(() => {
    setVisitedTabs((prev) => (prev.has(nav) ? prev : new Set([...prev, nav])));
  }, [nav]);
  const hasVisited = (tab: NavKey): boolean => tab === nav || visitedTabs.has(tab);

  /** 量化 Tab 切换渲染耗时（verify:human 指标 <25ms） */
  const navRenderedRef = useRef<NavKey>(nav);
  useLayoutEffect(() => {
    if (navRenderedRef.current === nav) return;
    navRenderedRef.current = nav;
    const p = (window as unknown as { __SBX_PERF__?: { navSwitchStart: number; lastNavRenderMs: number } }).__SBX_PERF__;
    if (p) p.lastNavRenderMs = p.navSwitchStart > 0 ? Math.max(0, performance.now() - p.navSwitchStart) : -1;
  }, [nav]);

  const cmdInputRef = useRef<HTMLInputElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const liveStageRef = useRef<HTMLDivElement | null>(null);
  const discoverActiveRef = useRef(nav === 'discover');
  discoverActiveRef.current = nav === 'discover';
  const closePlaybackRef = useRef<() => void>(() => { /* 待挂载后填 */ });
  const openCctvLoginRef = useRef<() => Promise<void>>(async () => { /* 待挂载 */ });

  /* ---------------- 视频区上报 ---------------- */
  const reportVideoRect = useCallback(async () => {
    const curNav = uiStore.getState().nav;
    const el = curNav === 'live' ? liveStageRef.current : stageRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return;
    const cw = window.innerWidth;
    const ch = window.innerHeight;
    if (r.left <= 0.5 && r.top <= 0.5 && r.width >= cw - 2 && r.height >= ch - 2) {
      console.warn('[app] 视频区量测等于整窗，已丢弃（测量对象不对）');
      return;
    }
    const rect: DipRect = dipRect(r.left, r.top, r.width, r.height);
    try {
      await bridge().invoke('stage:setVideoRect', rect);
    } catch { /* 主进程还没就绪时忽略 */ }
  }, []);

  const actions = usePlaybackActions({ reportVideoRect, clearDiscoverSnap });
  const {
    nudgeVolume, goto, openLocalVideo, playLocal, onQuarkPlayed,
    enterStagePending, leaveStagePending, settleStagePending,
    selectEpisode, playBrowsedEpisode, exitPlaybackToOrigin, goHomeFromPlayback,
    openQuarkLogin, runCommand, startPanPlayback,
    findInQuark, askPasteLink, resumeFromHistory, resumeFromFavorite, exitFullscreen,
  } = actions;
  useWatchPartySync({ playBrowsedEpisode, onQuarkPlayed });

  closePlaybackRef.current = () => { void exitPlaybackToOrigin(); };
  openCctvLoginRef.current = async () => {
    try {
      const r = await bridge().invoke('cctv:login');
      if (!r.ok) { uiActions.pushToast(r.error.message, 'error'); return; }
      uiActions.pushToast(`已登录央视：${r.data.nickname || '已登录'}，正在刷新画质`);
      const m = await bridge().invoke('live:playMeta').catch(() => null);
      if (m) playbackActions.setLiveMeta(m);
    } catch (e) {
      uiActions.pushError(e);
    }
  };

  /* ---------------- 主题同步 ---------------- */
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try { window.localStorage.setItem('starbase.theme', theme); } catch { /* */ }
    void bridge().invoke('app:theme', theme).catch(() => { /* 主进程没就绪 */ });
  }, [theme]);

  /* ---------------- 主进程事件订阅 ---------------- */
  useEffect(() => {
    const b = bridge();
    const offState = b.on('evt:state', (s) => { playbackActions.applyMpvEvent(s); });
    const offSnap = b.on('evt:snapshot', (snap) => { playbackActions.syncFromHudSnapshot(snap); });
    const offFs = b.on('evt:fullscreen', (f) => {
      playbackActions.setFullscreen(f.fullscreen);
      document.body.dataset.fullscreen = f.fullscreen ? '1' : '0';
    });
    const offErr = b.on('evt:error', (m) => {
      if (/登录状态已失效|重新扫码登录|还没登录夸克/.test(m)) {
        uiActions.pushToast('夸克登录已失效，请重新扫码', 'error', { label: '立即扫码登录', kind: 'quark-login' });
        return;
      }
      uiActions.pushToast(m, 'error');
    });
    const offClose = b.on('evt:closePlayback', () => { closePlaybackRef.current(); });
    const offUpd = b.on('evt:updateState', (s) => {
      uiActions.setUpdateReady(s.phase === 'available' || s.phase === 'downloaded');
    });
    void b.invoke('updater:state')
      .then((s) => uiActions.setUpdateReady(s.phase === 'available' || s.phase === 'downloaded'))
      .catch(() => { /* 更新服务未就绪 */ });
    return () => { offState(); offSnap(); offFs(); offErr(); offClose(); offUpd(); };
  }, []);

  /* ---------------- 舞台几何上报 ---------------- */
  const cinemaMode = nav === 'quark' && playing;
  const showingStage = nav === 'live' || cinemaMode;
  const hasStageFolders = Boolean(shareBrowse && (shareBrowse.folders.length > 0 || shareBrowse.crumbs.length > 1));
  const railOccupies = nav === 'live' ? false : rightPanel === 'episodes' ? (episodes.length > 1 || hasStageFolders) : rightPanel === 'enhance' || rightPanel === 'subtitle' || rightPanel === 'settings';
  const lastNormalSidebarRef = useRef<number>(240);
  useEffect(() => {
    void bridge().invoke('stage:setCinemaChrome', cinemaMode).catch(() => {});
    void bridge().invoke('stage:setSidebarWidth', cinemaMode ? 0 : lastNormalSidebarRef.current).catch(() => {});
  }, [cinemaMode]);

  useEffect(() => {
    if (!showingStage) return;
    let alive = true;
    let settleTimer: number | null = null;
    if (nav === 'quark') {
      try { void bridge().invoke('stage:setRailOpen', railOccupies).catch(() => { /* */ }); } catch { /* */ }
    }
    const report = (): void => { if (alive) void reportVideoRect(); };
    const raf = window.requestAnimationFrame(() => {
      report();
      settleTimer = window.setTimeout(report, 160);
    });
    const onResize = (): void => { report(); };
    window.addEventListener('resize', onResize);
    const ro = new ResizeObserver(() => { report(); });
    const targetEl = nav === 'live' ? liveStageRef.current : stageRef.current;
    if (targetEl) ro.observe(targetEl);
    return () => {
      alive = false;
      window.cancelAnimationFrame(raf);
      if (settleTimer !== null) window.clearTimeout(settleTimer);
      window.removeEventListener('resize', onResize);
      ro.disconnect();
    };
  }, [reportVideoRect, nav, playing, fullscreen, rightPanel, showingStage, railOccupies]);

  /* ---------------- 输入焦点同步 ---------------- */
  useEffect(() => {
    const isEditable = (t: EventTarget | null): boolean => {
      const el = t as HTMLElement | null;
      if (!el || !el.tagName) return false;
      const tag = el.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
      return el.isContentEditable === true;
    };
    let last = false;
    const report = (typing: boolean): void => {
      if (typing === last) return;
      last = typing;
      void bridge().invoke('ui:typingFocus', typing).catch(() => { /* */ });
    };
    const onIn = (e: FocusEvent): void => report(isEditable(e.target));
    const onOut = (e: FocusEvent): void => report(isEditable(e.relatedTarget));
    document.addEventListener('focusin', onIn, true);
    document.addEventListener('focusout', onOut, true);
    return () => {
      document.removeEventListener('focusin', onIn, true);
      document.removeEventListener('focusout', onOut, true);
    };
  }, []);

  /* ---------------- 全局热键（非播放态不抢占空格与方向键） ---------------- */
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const el = e.target as HTMLElement | null;
      const tag = el?.tagName;
      const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el?.isContentEditable === true;

      if ((e.ctrlKey || e.metaKey) && (e.key === 'k' || e.key === 'K')) {
        e.preventDefault();
        cmdInputRef.current?.focus();
        cmdInputRef.current?.select();
        return;
      }
      if (e.altKey && !typing && !fullscreen) {
        const map: Record<string, NavKey> = { '1': 'discover', '2': 'quark', '3': 'live', '4': 'library' };
        const target = map[e.key];
        if (target) { e.preventDefault(); goto(target); return; }
      }
      if (typing) return;
      if (watchPartyStore.getState().open || shareBrowserStore.getState().open || document.querySelector('[data-role="pan-sources-dialog"]')) return;
      const inPlayback = playing || fullscreen || nav === 'live';
      if (!inPlayback) return;

      const b = bridge();
      const k = e.key;
      if (k === 'Escape') {
        e.preventDefault();
        if (playing && !fullscreen && playbackStore.getState().parsing) { void exitPlaybackToOrigin(); return; }
        void b.invoke('stage:escape');
        return;
      }
      if (k === 'f' || k === 'F') { e.preventDefault(); void b.invoke('stage:setFullscreen', !fullscreen); return; }
      if (nav === 'live' && !playing) {
        const setLiveVol = (v: number): void => {
          void b.invoke('live:setVolume', v).then((r) => {
            const cur = playbackStore.getState().liveMeta;
            const vol = typeof r === 'number' ? r : v;
            if (cur) playbackActions.setLiveMeta({ ...cur, volume: vol, muted: vol === 0 });
          }).catch(() => {});
        };
        if (k === ' ') { e.preventDefault(); void b.invoke('live:togglePause').then((p) => { const lm = playbackStore.getState().liveMeta; if (lm && typeof p === 'boolean') playbackActions.setLiveMeta({ ...lm, paused: p }); }).catch(() => {}); return; }
        if (k === 'm' || k === 'M') { e.preventDefault(); const lm = playbackStore.getState().liveMeta; setLiveVol((lm?.muted || (lm?.volume ?? 100) === 0) ? 100 : 0); return; }
        if (k === 'ArrowUp' || k === 'ArrowDown') { e.preventDefault(); setLiveVol(Math.max(0, Math.min(100, (playbackStore.getState().liveMeta?.volume ?? 100) + (k === 'ArrowUp' ? 5 : -5)))); return; }
        return;
      }
      if (k === ' ') { e.preventDefault(); void b.invoke('mpv:togglePause'); return; }
      if (k === 'm' || k === 'M') { e.preventDefault(); void b.invoke('mpv:setMuted', !(playbackStore.getState().mpvState?.muted ?? false)); return; }
      if (k === 's' || k === 'S') {
        e.preventDefault();
        void b.invoke('mpv:screenshot', playbackStore.getState().title).then((r) => {
          uiActions.pushToast(r.ok ? (r.data.copied ? '截图已保存到「图片/星幕截图」并复制到剪贴板' : `截图已保存：${r.data.path}`) : r.error.message, r.ok ? 'info' : 'error');
        }).catch(() => {});
        return;
      }
      if (k === 'ArrowLeft') { e.preventDefault(); void b.invoke('mpv:seekBy', -10); return; }
      if (k === 'ArrowRight') { e.preventDefault(); void b.invoke('mpv:seekBy', 10); return; }
      if (k === 'ArrowUp') { e.preventDefault(); void nudgeVolume(5); return; }
      if (k === 'ArrowDown') { e.preventDefault(); void nudgeVolume(-5); return; }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [fullscreen, playing, nav, goto, nudgeVolume, exitPlaybackToOrigin]);

  /* ---------------- 自动化入口 + 拖拽播放 ---------------- */
  useEffect(() => {
    (window as unknown as { __sbxPlayLocal?: (p: string, n: string) => Promise<void> }).__sbxPlayLocal = playLocal;
    return () => {
      try { delete (window as unknown as { __sbxPlayLocal?: unknown }).__sbxPlayLocal; } catch { /* */ }
    };
  }, [playLocal]);

  useEffect(() => {
    const onDrop = (e: DragEvent): void => {
      e.preventDefault();
      const f = e.dataTransfer?.files?.[0];
      if (!f) return;
      /** 拖入字幕文件由播放舞台挂载处理，绝不当成本地视频覆盖当前播放 */
      if (/\.(srt|ass|ssa|vtt|zip)$/i.test(f.name)) return;
      const p = bridge().pathForFile(f) || (f as File & { path?: string }).path || '';
      if (!p) {
        uiActions.pushToast('拖进来的文件拿不到路径，请改用「选择本地视频」按钮', 'error');
        return;
      }
      void playLocal(p, f.name);
    };
    const onOver = (e: DragEvent): void => { e.preventDefault(); };
    window.addEventListener('drop', onDrop);
    window.addEventListener('dragover', onOver);
    return () => {
      window.removeEventListener('drop', onDrop);
      window.removeEventListener('dragover', onOver);
    };
  }, [playLocal]);

  /* ---------------- 媒体库同步 ---------------- */
  useEffect(() => {
    void libraryActions.refreshHistory();
    void libraryActions.refreshFavorites();
  }, [librarySeed]);

  /* ---------------- 剪贴板分享链接自动识别 ---------------- */
  const lastClipboardRef = useRef<string>('');
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onFocus = (): void => {
      if (playbackStore.getState().playing) return;
      void (async () => {
        try {
          const text = await navigator.clipboard.readText();
          if (!text || !/pan\.quark\.cn\/s\//.test(text)) return;
          const m = text.match(/(?:https?:\/\/)?pan\.quark\.cn\/s\/[^\s"'，。<>()【】]+/i);
          if (!m) return;
          const link = /^https?:\/\//i.test(m[0]) ? m[0] : `https://${m[0]}`;
          const pwdM = text.match(/(?:提取码|提取碼|密码|密碼|访问码|口令)\s*[:：=]?\s*([0-9a-zA-Z]{4})(?![0-9a-zA-Z])/);
          const payload = pwdM ? `${link} 提取码：${pwdM[1]}` : link;
          if (payload === lastClipboardRef.current) return;
          lastClipboardRef.current = payload;
          uiActions.pushToast('检测到夸克分享链接', 'info', {
            label: '立即播放',
            kind: 'resume-restart',
          });
          uiActions.setToastAction(() => { void runCommand(payload); });
        } catch { /* 无权限时静默 */ }
      })();
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [runCommand]);

  const resumeBar = useMemo(() => (resumeEntry
    ? { title: resumeEntry.title, atSec: resumeEntry.currentTime, durationSec: resumeEntry.duration }
    : null), [resumeEntry]);

  /* ---------------- 稳定回调（确保 memo 子页面零无谓重渲染） ---------------- */
  const cbOpenLocal = useCallback(() => { void openLocalVideo(); }, [openLocalVideo]);
  const cbPanManage = useCallback(() => {
    goto('discover');
    uiActions.bumpOpenSources();
  }, [goto]);
  const cinemaModeRef = useRef(cinemaMode);
  cinemaModeRef.current = cinemaMode;
  const cbSidebarWidth = useCallback((w: number) => {
    if (w > 0) lastNormalSidebarRef.current = w;
    if (!cinemaModeRef.current) void bridge().invoke('stage:setSidebarWidth', w).catch(() => {});
  }, []);
  const cbCmdSubmit = useCallback((t: string) => { void runCommand(t); }, [runCommand]);
  const cbCmdSearch = useCallback((q: string) => {
    uiActions.pushDiscoverSearch(q);
    goto('discover');
  }, [goto]);
  const cbCmdPanDirect = useCallback((q: string) => {
    uiActions.pushDiscoverSearch(q);
    goto('discover');
    uiActions.pushToast(`正在全网搜「${q}」的夸克片源`);
  }, [goto]);
  const cbLiveState = useCallback((m: LivePlayMeta | null) => { playbackActions.setLiveMeta(m); }, []);
  const cbRequestFullscreen = useCallback(() => { void bridge().invoke('stage:setFullscreen', true); }, []);
  const cbQuarkSeedUsed = useCallback(() => { uiActions.setQuarkSearchSeed(''); }, []);
  const cbOpenQuarkLogin = useCallback(() => { void openQuarkLogin(); }, [openQuarkLogin]);
  const cbSearchSeedUsed = useCallback(() => { uiActions.consumeDiscoverSearch(); }, []);
  const cbFavoritesChanged = useCallback(() => { libraryActions.bumpLibrary(); void libraryActions.refreshFavorites(); }, []);
  const cbResumeEntry = useCallback((h: HistoryEntry) => { void resumeFromHistory(h, 'discover'); }, [resumeFromHistory]);
  const cbRemoveResumeEntry = useCallback((h: HistoryEntry) => { libraryActions.removeResumeEntry(h); }, []);
  const cbResume = useCallback(() => { const cur = libraryStore.getState().resumeEntry; if (cur) void resumeFromHistory(cur, 'discover'); }, [resumeFromHistory]);
  const cbResumeDismiss = useCallback(() => { libraryActions.dismissResumeEntry(); }, []);
  const cbPlayPan = useCallback((req: PlayPanRequest) => { void startPanPlayback(req); }, [startPanPlayback]);
  const cbPlayBrowsed = useCallback((opts: Parameters<typeof playBrowsedEpisode>[0]) => { void playBrowsedEpisode(opts); }, [playBrowsedEpisode]);
  const cbHistoryResume = useCallback((h: HistoryEntry) => { void resumeFromHistory(h); }, [resumeFromHistory]);
  const cbHistoryResumeFav = useCallback((f: FavoriteEntry) => { void resumeFromFavorite(f); }, [resumeFromFavorite]);

  return (
    <div className="app-shell" data-cinema={cinemaMode ? '1' : '0'} style={{ background: cinemaMode ? '#0b0d12' : 'var(--bg)' }}>
      <Sidebar
        nav={nav} onNav={goto} theme={theme} onTheme={uiActions.setTheme}
        onOpenLocal={cbOpenLocal} onPanManage={cbPanManage}
        onWidthChange={cbSidebarWidth} updateReady={updateReady}
      />

      <main className="flex min-w-0 min-h-0 flex-1 flex-col overflow-hidden" style={{ background: 'var(--bg)' }}>
        <header className="app-chrome app-drag top" style={{ paddingRight: 150 }}>
          <div className="top-title">
            <b>{NAV_TITLE[nav]}</b>
            <span>{NAV_SUBTITLE[nav]}</span>
          </div>

          <CmdBar
            value={globalPaste} onChange={uiActions.setGlobalPaste}
            onSubmit={cbCmdSubmit} onSearch={cbCmdSearch}
            onPanDirect={cbCmdPanDirect} inputRef={cmdInputRef}
          />

          <WatchPartyPill />
        </header>

        <div className="flex min-h-0 flex-1">
          <section className="h-full min-h-0 min-w-0 flex-1 overflow-hidden">
            {hasVisited('live') ? (
              <div data-keep-alive="live" style={{ display: nav === 'live' ? 'block' : 'none', height: '100%' }}>
                <LivePage
                  stageRef={liveStageRef}
                  onToast={uiActions.pushToast}
                  onRequestFullscreen={cbRequestFullscreen}
                  fullscreen={fullscreen}
                  onState={cbLiveState}
                  liveMeta={liveMeta}
                  playback={nav === 'live' ? mpvState : null}
                  visible={nav === 'live'}
                />
              </div>
            ) : null}
            {hasVisited('quark') ? (
              <div data-keep-alive="quark" style={{ display: nav === 'quark' && !playing ? 'block' : 'none', height: '100%' }}>
                <QuarkPage
                  onPlayed={onQuarkPlayed}
                  onOpening={enterStagePending}
                  onOpenFailed={leaveStagePending}
                  onOpenSettled={settleStagePending}
                  onToast={uiActions.pushToast}
                  onError={uiActions.pushError}
                  searchSeed={quarkSearchSeed}
                  onSearchSeedUsed={cbQuarkSeedUsed}
                  reloadSeed={quarkReloadSeed}
                  onLoginClick={cbOpenQuarkLogin}
                />
              </div>
            ) : null}
            {nav === 'quark' && playing ? (
              <PlayerStage
                stageRef={stageRef}
                state={mpvState}
                title={title}
                fullscreen={fullscreen}
                rightPanel={rightPanel}
                onSetRightPanel={uiActions.setRightPanel}
                onExitFullscreen={() => void exitFullscreen()}
                onToast={uiActions.pushToast}
                onOpenLocal={() => void openLocalVideo()}
                onBack={() => void exitPlaybackToOrigin()}
                onGoHome={goHomeFromPlayback}
                onClose={() => void exitPlaybackToOrigin()}
                origin={playOrigin}
                local={episodes.length === 0}
                episodes={episodes}
                epIndex={epIndex}
                epPending={epPending}
                shareBrowse={shareBrowse}
                onSelectEpisode={(i) => void selectEpisode(i)}
                onPlayBrowsedEpisode={cbPlayBrowsed}
                parsing={parsing}
              />
            ) : null}
            {hasVisited('discover') ? (
              <div data-keep-alive="discover" style={{ display: nav === 'discover' ? 'block' : 'none', height: '100%' }}>
                <DiscoverPage
                  onToast={uiActions.pushToast}
                  onFindInQuark={findInQuark}
                  onAskPasteLink={askPasteLink}
                  searchSeed={discoverSearchSeed}
                  openSourcesSignal={openSourcesSignal}
                  onSearchSeedUsed={cbSearchSeedUsed}
                  favoriteIds={favoriteIds}
                  onFavoritesChanged={cbFavoritesChanged}
                  resume={resumeBar}
                  resumeList={resumeList}
                  onResumeEntry={cbResumeEntry}
                  onRemoveResumeEntry={cbRemoveResumeEntry}
                  onResume={cbResume}
                  onResumeDismiss={cbResumeDismiss}
                  onPlayPan={cbPlayPan}
                  knownDead={panDead}
                  onPanDead={libraryActions.markPanDead}
                  snapshot={discoverSnap}
                  onSnapshot={setDiscoverSnap}
                  resetSignal={discoverResetSignal}
                  activeRef={discoverActiveRef}
                />
              </div>
            ) : null}
            {hasVisited('library') ? (
              <div data-keep-alive="library" style={{ display: nav === 'library' ? 'block' : 'none', height: '100%' }}>
                <HistoryPage
                  onToast={uiActions.pushToast}
                  reloadSeed={librarySeed}
                  onResume={cbHistoryResume}
                  onResumeFavorite={cbHistoryResumeFav}
                  onFindInQuark={findInQuark}
                />
              </div>
            ) : null}
            {nav === 'settings' ? (
              <SettingsPanel
                theme={theme}
                onTheme={uiActions.setTheme}
                onToast={uiActions.pushToast}
                onOpenLocal={() => void openLocalVideo()}
                home={home}
                onHome={(h) => {
                  uiActions.setHome(h);
                  uiActions.pushToast(`启动默认首页已设为「${h === 'discover' ? '发现大厅' : h === 'quark' ? '夸克网盘' : '电视台直播'}」`);
                }}
              />
            ) : nav !== 'live' && nav !== 'quark' && nav !== 'discover' && nav !== 'library' ? (
              <Placeholder
                nav={nav} onOpenLocal={() => void openLocalVideo()}
                onGoLive={() => goto('live')} onGoQuark={() => goto('quark')}
              />
            ) : null}
          </section>
        </div>
      </main>

      {/* 选集/文件夹浏览器弹窗（v4.4.0，对齐安卓版） */}
      <ShareBrowserModal onPlayEpisode={cbPlayBrowsed} />
      {/* 异地双人一起看房间弹窗（v4.5.0） */}
      <WatchPartyModal />
      {/* Toast：顶部居中，同时最多一条，3.5 秒淡出 */}
      <div className="toast-wrap" data-role="toast">
        {toasts.items.map((t) => (
          <div key={t.id} className="toast-item" data-role="toast" data-kind={t.kind}>
            <span>{t.text}</span>
            {t.count > 1 ? (
              <span className="text-[10.5px] tabular-nums" style={{ color: 'var(--ink-mute)' }}>
                ×{t.count}
              </span>
            ) : null}
            {t.action ? (
              <button
                className="toast-action"
                data-action-kind={t.action.kind}
                onClick={() => {
                  if (t.action!.kind === 'quark-login') { void openQuarkLogin(); return; }
                  if (t.action!.kind === 'cctv-login') { void openCctvLoginRef.current(); return; }
                  uiActions.runToastAction();
                  uiActions.clearToasts();
                }}
              >
                {t.action.label}
              </button>
            ) : null}
          </div>
        ))}
      </div>
    </div>
  );
}
