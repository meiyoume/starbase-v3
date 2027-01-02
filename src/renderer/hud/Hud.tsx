/**
 * **透明全屏 HUD 容器**（Phase 4 模块化瘦身版）。
 * 职责：透明命中层、中央瞬态暂停图标、全屏顶/底栏与菜单锚点；面板/字幕/菜单均已拆分为独立组件。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type JSX } from 'react';
import type {
  FullscreenState, FxFpsInfo, HudMenuKind, HudSnapshot, LivePlayMeta, LiveQuality,
  ShareBrowsePage, ShareBrowseRequest,
} from '../../shared/ipc-contract';
import type { FxSettings, MediaTrack, PlaybackState, Result } from '../../shared/types';
import { volume as mkVolume } from '../../shared/types';
import { HUD_HIT_LAYER_BG, DOUBLE_CLICK_COOLDOWN_MS } from '../../shared/constants';
import { shouldAllowHudHitClicks } from '../../shared/hud-hit-policy';
import { menuLeftFor, MENU_FALLBACK_RIGHT } from '../../shared/hud-menu-anchor';
import { createHudFxBridge } from '../player/player-bridge';
import { SharedEnhancePanel } from '../player/SharedEnhancePanel';
import { SharedSubtitleMenu } from '../player/SharedSubtitleMenu';
import { HudProgress } from '../player/HudProgress';
import { EMPTY_DISCRETE, discreteOf, sameDiscrete } from './hud-discrete';
import { HudLiveView } from '../player/HudLiveView';
import { HudAudioMenu, HudQualityMenu, HudSpeedMenu } from '../player/HudMenus';
import { HudCenterStatus, HudWatchPartyBadge, HudWatchPartyToast } from '../player/HudWatchParty';
import { HudEpisodesPanel } from '../player/HudEpisodesMenu';
import { useHudEpisodesDir } from '../player/use-hud-episodes-dir';

/* HUD preload 注入的桥（最小权限） */
interface HudBridge {
  snapshot(): Promise<HudSnapshot>;
  fullscreen(): Promise<FullscreenState>;
  setPaused(p: boolean): Promise<void>;
  togglePause(): Promise<boolean>;
  seek(sec: number): Promise<void>;
  seekBy(d: number): Promise<void>;
  setVolume(v: number): Promise<number>;
  setMuted(m: boolean): Promise<boolean>;
  setSpeed(r: number): Promise<number>;
  screenshot?(titleHint?: string): Promise<unknown>;
  setTrack(type: 'video' | 'audio' | 'sub', id: number): Promise<{ ok: boolean }>;
  setQuality(id: string): Promise<{ ok: boolean; error?: { message: string } }>;
  live(): Promise<LivePlayMeta | null>;
  stepLive(delta: number): Promise<{ ok: boolean; data?: LivePlayMeta; error?: { message: string } }>;
  liveTogglePause(): Promise<boolean | null>;
  liveVolume(v: number): Promise<number>;
  liveStop(): Promise<{ ok: boolean }>;
  cctvLogin(): Promise<{ ok: boolean; data?: { loggedIn: boolean; nickname: string }; error?: { message: string } }>;
  cctvQuality(id: string): Promise<{ ok: boolean; label: string; error?: string }>;
  cctvQualities(): Promise<readonly LiveQuality[]>;
  fxGet(): Promise<FxSettings>;
  fxSet(patch: Partial<FxSettings>): Promise<{
    settings: FxSettings; applied: string[]; failed: { name: string; error: string }[];
  }>;
  fxReset(): Promise<{ settings: FxSettings; applied: string[] }>;
  fxFps(): Promise<FxFpsInfo>;
  subtitleSearch(kw: string): Promise<import('../../shared/subtitle').SubtitleSearchResult>;
  subtitleMountOnline(id: string): Promise<import('../../shared/types').Result<import('../../shared/subtitle').SubtitleMountResult>>;
  subtitlePickLocal(stem?: string): Promise<import('../../shared/types').Result<import('../../shared/subtitle').SubtitleMountResult>>;
  subtitleSetDelay(sec: number): Promise<import('../../shared/types').Result<number>>;
  subtitleGetDelay(): Promise<number>;
  subtitleState(): Promise<import('../../shared/subtitle').SubtitleState>;
  hudTypingFocus(on: boolean): Promise<boolean>;
  exitFullscreen(): Promise<FullscreenState>;
  escape(): Promise<void>;
  openMenu(kind: 'speed' | 'quality' | 'audio' | 'subtitle'): Promise<void>;
  closeMenus(): Promise<void>;
  menuChanged(open: boolean): Promise<void>;
  onState(cb: (s: PlaybackState) => void): () => void;
  onFullscreen(cb: (f: FullscreenState) => void): () => void;
  onHudVisible(cb: (v: boolean) => void): () => void;
  onOpenMenu(cb: (r: { kind: MenuKind; anchorDip?: { left: number; top: number; width: number; height: number } }) => void): () => void;
  onCloseMenu(cb: () => void): () => void;
  onSnapshot(cb: (s: HudSnapshot) => void): () => void;
  onQuarkQuality(cb: (u: { qualities: readonly { id: string; label: string }[]; selectedQuality: string }) => void): () => void;
  onFx(cb: (s: FxSettings) => void): () => void;
  /* ---- v4.6.6 全屏选集 / 切目录 / 上下集 ---- */
  selectEpisode(index: number): Promise<Result<unknown>>;
  stepEpisode(delta: number): Promise<Result<unknown>>;
  playBrowsedEpisode(index: number): Promise<Result<unknown>>;
  setInteracting?(on: boolean): void;
  browseShare(req: ShareBrowseRequest): Promise<Result<ShareBrowsePage>>;
}

declare global {
  interface Window {
    hud: HudBridge;
    sbxToggleFullscreen?: () => void;
    sbxClick?: () => void;
    sbxDoubleClick?: () => void;
  }
}

type MenuKind = HudMenuKind;
const HIT_BG = HUD_HIT_LAYER_BG;

const HUD_CONTROL_SELECTOR = [
  '.hud-top', '.hud-bottom', '.hud-menu',
  '[data-menu-keep]',
  'button', 'input', 'select', 'textarea',
  '[role="button"]', '[role="slider"]',
].join(', ');

function isHudControl(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || typeof el.closest !== 'function') return false;
  try { return !!el.closest(HUD_CONTROL_SELECTOR); } catch { return false; }
}

function useHitLayerClicks(enabled: boolean): {
  onClick: (e: React.MouseEvent) => void;
  onDoubleClick: (e: React.MouseEvent) => void;
} {
  const lastDbl = useRef(0);
  const eventAt = (e: React.MouseEvent): number =>
    Math.round(performance.timeOrigin + Number(e.timeStamp || 0));
  return {
    onClick: (e) => {
      if (isHudControl(e.target)) return;
      if (!enabled) return;
      (window as unknown as { sbxClick?: (at?: number) => void }).sbxClick?.(eventAt(e));
    },
    onDoubleClick: (e) => {
      if (isHudControl(e.target)) return;
      if (!enabled) return;
      const now = Date.now();
      if (now - lastDbl.current < DOUBLE_CLICK_COOLDOWN_MS) return;
      lastDbl.current = now;
      (window as unknown as { sbxDoubleClick?: (at?: number) => void }).sbxDoubleClick?.(eventAt(e));
    },
  };
}

export function Hud(): JSX.Element {
  const [snap, setSnap] = useState<HudSnapshot | null>(null);
  const snapRef = useRef<HudSnapshot | null>(null);
  snapRef.current = snap;

  const [fsState, setFsState] = useState<{ fullscreen: boolean; menuOpen: boolean } | null>(null);
  const [state, setState] = useState<PlaybackState | null>(null);
  const posRef = useRef(0);
  const posAtRef = useRef(0);
  const buffSecRef = useRef(0);
  const hudTimeRef = useRef<HTMLSpanElement | null>(null);
  const hudProgressApiRef = useRef<{ sync: (sec: number) => void; setBuffered: (sec: number) => void } | null>(null);
  /** 离散字段上一次取值（v4.6.7：替代 `hudDiscreteKey` 的 JSON 串） */
  const hudDiscreteRef = useRef<readonly unknown[]>(EMPTY_DISCRETE);

  const [tracks, setTracks] = useState<readonly MediaTrack[]>([]);
  const [menu, setMenu] = useState<MenuKind | null>(null);
  const [visible, setVisible] = useState(true);
  const [qualityError, setQualityError] = useState('');
  const [fxState, setFxState] = useState<FxSettings | null>(null);
  const [flash, setFlash] = useState<{ paused: boolean; on: boolean } | null>(null);
  const flashTimers = useRef<number[]>([]);
  const [live, setLive] = useState<LivePlayMeta | null>(null);
  const [anchor, setAnchor] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  const menuAnchor = useRef<HTMLDivElement | null>(null);
  const menuEl = useRef<HTMLDivElement | null>(null);
  const [menuW, setMenuW] = useState(0);
  /** v4.6.6：点画面关菜单时吞掉紧随的那一次 click */
  const swallowNextClickRef = useRef(false);
  const swallowClickUntilRef = useRef(0);
  /** v4.6.6/v4.6.15：全屏选集面板（完整目录浏览态与窗口右侧抽屉统一） */
  const episodeRows = snap?.episodes ?? [];
  const { browsePage, dirVideos, dirLoading, dirError, switchDir } = useHudEpisodesDir(menu === 'episodes', snap?.shareBrowse, snap?.title);

  /** 本地乐观音量 + 30ms 节流 + 非零音量记忆 */
  const [localVol, setLocalVol] = useState<number>(100);
  const localVolRef = useRef(100);
  const lastNonZeroVolRef = useRef(100);
  const hudVolRef = useRef<HTMLInputElement | null>(null);
  const lastVolSend = useRef(0);
  const volLockUntil = useRef(0);
  const volTimer = useRef<number | null>(null);
  const mutedRef = useRef(false);
  mutedRef.current = !!state?.muted;
  useEffect(() => {
    if (Date.now() < volLockUntil.current) return;
    if (typeof state?.volume === 'number') {
      setLocalVol(state.volume);
      localVolRef.current = state.volume;
      if (state.volume > 0) lastNonZeroVolRef.current = state.volume;
    }
  }, [state?.volume]);
  useEffect(() => () => {
    if (volTimer.current !== null) window.clearTimeout(volTimer.current);
  }, []);

  const changeVodVolume = useCallback((v: number): void => {
    const clamped = Math.max(0, Math.min(100, Math.round(v)));
    volLockUntil.current = Date.now() + 350;
    setLocalVol(clamped);
    localVolRef.current = clamped;
    if (clamped > 0) {
      lastNonZeroVolRef.current = clamped;
      if (mutedRef.current) void window.hud.setMuted(false);
    }
    const now = Date.now();
    if (now - lastVolSend.current >= 30) {
      lastVolSend.current = now;
      void window.hud.setVolume(mkVolume(clamped));
    } else {
      if (volTimer.current !== null) window.clearTimeout(volTimer.current);
      volTimer.current = window.setTimeout(() => {
        volTimer.current = null;
        lastVolSend.current = Date.now();
        void window.hud.setVolume(mkVolume(clamped));
      }, 30);
    }
  }, []);

  useEffect(() => {
    const el = hudVolRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent): void => {
      e.preventDefault();
      changeVodVolume(localVolRef.current + (e.deltaY < 0 ? 5 : -5));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => { el.removeEventListener('wheel', onWheel); };
  }, [changeVodVolume, fsState?.fullscreen, visible, live !== null]);

  const fxApi = useMemo(() => createHudFxBridge(), []);

  /** v4.6.6：把一份快照落进所有显示态（初始化/重拉/推送三处共用） */
  const applySnapshot = useCallback((s: HudSnapshot): void => {
    if (snapRef.current && (snapRef.current.title !== s.title || snapRef.current.epIndex !== s.epIndex)) {
      setQualityError('');
    }
    setSnap(s);
    if (s.state) {
      posRef.current = Number(s.state.positionSec) || 0;
      posAtRef.current = performance.now();
      buffSecRef.current = Math.max(0, Number(s.state.bufferedSec) || 0);
      hudProgressApiRef.current?.setBuffered(buffSecRef.current);
    }
    setState(s.state);
    setTracks(s.tracks);
    setLive(s.live ?? null);
  }, []);

  useEffect(() => { (window as unknown as { __hudMount?: number }).__hudMount = 1; }, []);

  /* ---------------- 初始化 ---------------- */
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const f = await window.hud.fullscreen();
        if (alive && f) {
          setVisible(!!f.hudVisible);
          setFsState({ fullscreen: !!f.fullscreen, menuOpen: !!f.menuOpen });
        }
      } catch { /* */ }
      try {
        const s = await window.hud.snapshot();
        if (alive && s) applySnapshot(s);
      } catch { /* */ }
      try {
        const fx = await window.hud.fxGet();
        if (alive && fx) setFxState(fx);
      } catch { /* */ }
    })();
    return () => { alive = false; };
  }, [applySnapshot]);

  const pullFreshSnapshot = useCallback((): void => {
    void window.hud.snapshot().then((s) => { if (s) applySnapshot(s); }).catch(() => { /* */ });
  }, [applySnapshot]);

  /* ---------------- 事件订阅 ---------------- */
  useEffect(() => {
    const offState = window.hud.onState((s) => {
      const p = Number(s && s.positionSec);
      if (Number.isFinite(p) && p >= 0) { posRef.current = p; posAtRef.current = performance.now(); }
      const b = Number(s && s.bufferedSec);
      if (Number.isFinite(b) && b >= 0) {
        buffSecRef.current = b;
        hudProgressApiRef.current?.setBuffered(b);
      }
      /* v4.6.7：逐字段比较替代 JSON.stringify（4Hz × 11 字段的字符串分配） */
      const next = discreteOf(s);
      if (sameDiscrete(hudDiscreteRef.current, next)) {
        if (!s.playing || s.paused) hudProgressApiRef.current?.sync(posRef.current);
        return;
      }
      hudDiscreteRef.current = next;
      setState(s);
    });
    const offFs = window.hud.onFullscreen((f) => {
      setVisible(f.hudVisible);
      setFsState({ fullscreen: f.fullscreen, menuOpen: f.menuOpen });
      setSnap((old) => (old ? { ...old, fullscreen: f.fullscreen, menuOpen: f.menuOpen } : old));
      if (f.fullscreen && !snapRef.current) pullFreshSnapshot(); else if (f.fullscreen) pullFreshSnapshot();
    });
    const offVis = window.hud.onHudVisible((v) => {
      setVisible(v);
      if (v) {
        pullFreshSnapshot();
        void window.hud.fullscreen().then((f) => { if (f) setFsState({ fullscreen: !!f.fullscreen, menuOpen: !!f.menuOpen }); }).catch(() => { /* */ });
      }
    });
    const offOpen = window.hud.onOpenMenu((r) => { setAnchor(r.anchorDip && r.anchorDip.width > 0 ? r.anchorDip : null); setMenu(r.kind); });
    const offClose = window.hud.onCloseMenu(() => { setMenu(null); setAnchor(null); });
    const offSnap = window.hud.onSnapshot((s) => { applySnapshot(s); hudDiscreteRef.current = EMPTY_DISCRETE; });
    const offQ = window.hud.onQuarkQuality((u) => {
      setSnap((old) => (old && old.quark
        ? { ...old, quark: { ...old.quark, qualities: u.qualities, selectedQuality: u.selectedQuality } }
        : old));
    });
    const offFx = window.hud.onFx((s) => { setFxState(s); });
    return () => { offState(); offFs(); offVis(); offOpen(); offClose(); offSnap(); offQ(); offFx(); };
  }, [pullFreshSnapshot]);

  /** 夸克画质档兜底自愈 */
  useEffect(() => {
    if (!visible || snap?.quark || live || !state?.ready) return;
    let alive = true;
    void window.hud.snapshot().then((s) => {
      if (alive && s?.quark) setSnap((old) => (old ? { ...old, quark: s.quark } : s));
    }).catch(() => { /* */ });
    return () => { alive = false; };
  }, [visible, snap?.quark, state?.ready, live]);

  /** 直播态按需拉一次权威元数据（v5.0.0：主进程切台/暂停已主动推 evt:snapshot，取消 1.5s 盲轮询） */
  useEffect(() => {
    if (!visible || (!snap?.live && live === null)) return;
    let alive = true;
    void window.hud.live().then((m) => { if (alive) setLive(m); }).catch(() => { /* */ });
    return () => { alive = false; };
  }, [visible, snap?.live, live === null]);

  useEffect(() => {
    void window.hud.menuChanged(menu !== null);
    if (menu !== 'subtitle' && menu !== 'episodes') { void window.hud.hudTypingFocus(false).catch(() => { /* */ }); }
  }, [menu]);

  useEffect(() => () => { void window.hud.hudTypingFocus(false).catch(() => { /* */ }); }, []);

  const isFullscreen = fsState?.fullscreen ?? snap?.fullscreen ?? false;
  /* 窗口态：HUD 只在居中缓冲/暂停浮层（或菜单）期间浮出，此时必须放行命中层点击（v4.6.4） */
  const hitClicks = useHitLayerClicks(shouldAllowHudHitClicks({ isFullscreen, menuOpen: menu !== null, windowCenterOverlay: !isFullscreen && visible && !menu }));

  /** 中央瞬态播放/暂停图标：只在 paused 真实变化时闪烁（进全屏或初始挂载不误闪） */
  const prevPausedRef = useRef<boolean | null>(null);
  useEffect(() => {
    const paused = !!state?.paused;
    const prev = prevPausedRef.current;
    prevPausedRef.current = paused;
    if (!isFullscreen || prev === null || prev === paused) return;
    for (const id of flashTimers.current) window.clearTimeout(id);
    flashTimers.current = [];
    setFlash({ paused, on: true });
    const t1 = window.setTimeout(() => setFlash((f) => (f ? { ...f, on: false } : f)), 320);
    const t2 = window.setTimeout(() => setFlash(null), 520);
    flashTimers.current = [t1, t2];
    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
      flashTimers.current = [];
    };
  }, [state?.paused, isFullscreen]);

  /** HUD 键盘兜底：正在输入框内打字时绝对不劫持按键；直播态按 live 分发 */
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const el = e.target as HTMLElement | null;
      const tag = el?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el?.isContentEditable) return;
      const k = e.key;
      const inLive = isFullscreen && !!live;
      if (k === 'Escape') { e.preventDefault(); void window.hud.escape(); return; }
      if (k === 'f' || k === 'F') { e.preventDefault(); window.sbxToggleFullscreen?.(); return; }
      if (inLive) {
        const setLiveVol = (v: number): void => {
          void window.hud.liveVolume(v).then((r) => {
            const vol = typeof r === 'number' ? r : v;
            setLive((old) => (old ? { ...old, volume: vol, muted: vol === 0 } : old));
          }).catch(() => {});
        };
        if (k === ' ') { e.preventDefault(); void window.hud.liveTogglePause().then((p) => { if (typeof p === 'boolean') setLive((o) => (o ? { ...o, paused: p } : o)); }).catch(() => {}); return; }
        if (k === 'm' || k === 'M') { e.preventDefault(); setLiveVol((live?.volume ?? 70) === 0 ? 70 : 0); return; }
        if (k === 'ArrowUp' || k === 'ArrowDown') { e.preventDefault(); setLiveVol(Math.max(0, Math.min(100, (live?.volume ?? 70) + (k === 'ArrowUp' ? 5 : -5)))); return; }
        return;
      }
      if (k === ' ') { e.preventDefault(); void window.hud.togglePause(); return; }
      if (k === 'm' || k === 'M') { e.preventDefault(); void window.hud.setMuted(!(state?.muted ?? false)); return; }
      if (k === 'ArrowLeft') { e.preventDefault(); void window.hud.seekBy(-10); return; }
      if (k === 'ArrowRight') { e.preventDefault(); void window.hud.seekBy(10); return; }
      if (k === 'ArrowUp') { e.preventDefault(); changeVodVolume(localVolRef.current + 5); return; }
      if (k === 'ArrowDown') { e.preventDefault(); changeVodVolume(localVolRef.current - 5); return; }
      if ((k === 's' || k === 'S') && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); void window.hud.screenshot?.(snapRef.current?.title || ''); return; }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [state?.muted, state?.volume, changeVodVolume, isFullscreen, live]);

  /* ---------------- 直播动作 ---------------- */
  const stepLive = useCallback(async (delta: number) => {
    try {
      const r = await window.hud.stepLive(delta);
      if (r.ok && r.data) setLive(r.data);
      else if (r.error) setQualityError(r.error.message);
    } catch { /* */ }
  }, []);

  const doCctvLogin = useCallback(async () => {
    try {
      const r = await window.hud.cctvLogin();
      if (!r.ok) { setQualityError(r.error?.message ?? '登录没有完成'); return; }
      setQualityError('');
      const m = await window.hud.live();
      if (m) setLive(m);
    } catch (e) {
      setQualityError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  const pickLiveQuality = useCallback(async (q: LiveQuality) => {
    if (q.requiresLogin && !live?.loggedIn) {
      setMenu(null);
      await doCctvLogin();
      return;
    }
    const r = await window.hud.cctvQuality(q.id);
    if (!r.ok) { setQualityError(r.error ?? '这一档切不了'); return; }
    setQualityError('');
    setMenu(null);
    try {
      const m = await window.hud.live();
      if (m) setLive(m);
    } catch { /* */ }
  }, [doCctvLogin, live]);

  useLayoutEffect(() => {
    if (!menu || !menuEl.current) return;
    const w = menuEl.current.offsetWidth;
    if (w > 0 && w !== menuW) setMenuW(w);
  }, [menu, menuW, anchor]);

  const menuStyle: React.CSSProperties = (() => {
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
    const box = menuLeftFor(anchor, vw, menuW);
    if (box.left === null) return { right: MENU_FALLBACK_RIGHT };
    return { left: box.left, right: 'auto' };
  })();

  const openMenu = (kind: MenuKind, triggerEl?: HTMLElement | null): void => {
    const btn = triggerEl ?? (document.activeElement as HTMLElement | null);
    const r = btn && btn !== document.body ? btn.getBoundingClientRect() : null;
    setAnchor(r && r.width > 0
      ? { left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) }
      : null);
    setMenu((cur) => {
      const next = cur === kind ? null : kind;
      if (next) pullFreshSnapshot();
      return next;
    });
  };

  if (!visible) return <></>;

  if (isFullscreen && live) {
    return (
      <HudLiveView
        live={live}
        menu={menu}
        isFullscreen={isFullscreen}
        menuStyle={menuStyle}
        menuAnchor={menuAnchor}
        menuEl={menuEl}
        qualityError={qualityError}
        onStepLive={(d) => void stepLive(d)}
        onToggleQualityMenu={(el) => openMenu('quality', el)}
        onDoCctvLogin={() => void doCctvLogin()}
        onPickLiveQuality={(q) => void pickLiveQuality(q)}
        onCloseMenu={() => { setMenu(null); setAnchor(null); }}
      />
    );
  }

  const pos = state?.positionSec ?? 0;
  const dur = state?.durationSec ?? 0;
  const videoTracks = tracks.filter((t) => t.type === 'video');
  const audioTracks = tracks.filter((t) => t.type === 'audio');
  const subTracks = tracks.filter((t) => t.type === 'sub');
  const quarkQualityList = snap?.quark?.qualities ?? [];

  const quarkQualityLabel = (() => {
    if (!quarkQualityList.length) return '';
    const sel = snap?.quark?.selectedQuality ?? 'original';
    const hit = quarkQualityList.find((q) => q.id === sel);
    return hit ? hit.label.replace(/（.*?）/g, '') : '原画';
  })();
  const qualityBtnText = quarkQualityLabel || (videoTracks.length > 1 ? '画质' : '画质·单档');
  const fxActive = !!(fxState && fxState.smoothMotion !== 'off');

  const quarkNote = (() => {
    const q = snap?.quark;
    if (!q) return '';
    if (q.selectedQuality !== 'original' && q.cacheBytes === 0 && q.servedBytes === 0) {
      return '夸克官方流畅流 · 低网速秒开 · 随时可切「原画（会员直链）」';
    }
    const cap = q.cacheMaxBytes > 0 ? fmtBytes(q.cacheMaxBytes) : '—';
    const speed = q.speedBps > 0 ? `${fmtBytes(q.speedBps)}/s` : '—';
    const hit = q.servedBytes > 0 ? `${Math.round((q.hitBytes / q.servedBytes) * 100)}%` : '—';
    const lanes = q.upstreamLanes > 0 ? q.upstreamLanes : q.inflight;
    const laneText = q.throttled ? `上游 ${lanes} 路 · 限流降速中` : `上游 ${lanes} 路`;
    return `本地缓存 ${fmtBytes(q.cacheBytes)} / ${cap} · 速度 ${speed} · 缓存命中 ${hit} · ${laneText}`;
  })();

  return (
    <div
      style={{ position: 'absolute', inset: 0, background: HIT_BG }}
      data-role="hud-hit-layer"
      onPointerDownCapture={(e) => {
        if (!menu) return;
        const t = e.target as HTMLElement | null;
        if (t && t.closest('[data-menu-keep]')) return;
        /* v4.6.6：关菜单的这一下不能再触发暂停 */
        swallowNextClickRef.current = true; swallowClickUntilRef.current = Date.now() + 600;
        setMenu(null); setAnchor(null);
        void window.hud.closeMenus();
      }}
      onClick={(e) => {
        /* v4.6.6：刚点画面关掉菜单的那一下不能再触发暂停 */
        if (swallowNextClickRef.current || Date.now() < swallowClickUntilRef.current) {
          swallowNextClickRef.current = false; swallowClickUntilRef.current = 0; return;
        }
        hitClicks.onClick(e);
      }}
      onDoubleClick={hitClicks.onDoubleClick}
    >
      {flash ? (
        <div data-role="hud-pause-flash" style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', pointerEvents: 'none' }}>
          <div style={{
            width: 84, height: 84, borderRadius: 42, display: 'grid', placeItems: 'center',
            background: 'rgba(12,14,18,.62)', border: '1px solid rgba(255,255,255,.16)',
            boxShadow: '0 10px 40px rgba(0,0,0,.45)', color: '#fff', fontSize: 34, lineHeight: 1,
            opacity: flash.on ? 1 : 0, transform: flash.on ? 'scale(1)' : 'scale(.86)',
            transition: 'opacity .18s ease, transform .18s ease',
          }}>
            {flash.paused ? '❚❚' : '▶'}
          </div>
        </div>
      ) : null}

      <HudWatchPartyToast />
      <HudCenterStatus state={state} />

      {isFullscreen ? (
        <div
          className="hud-top"
          data-menu-keep="1"
          style={{ display: 'flex', alignItems: 'center', gap: 12 }}
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          <div className="hud-title">{snap?.title ? shortTitle(snap.title) : '星幕影院'}</div>
          {state && state.height > 0 ? <span className="hud-tag">{state.width}x{state.height}</span> : null}
          <HudWatchPartyBadge />
          <div style={{ flex: 1 }} />
          <button className="hud-btn" onClick={() => void window.hud.exitFullscreen()} title="退出全屏 (Esc)">
            退出全屏
          </button>
        </div>
      ) : null}

      {isFullscreen ? (
        <div
          className="hud-bottom"
          data-open={menu !== null}
          data-menu-keep="1"
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          <HudProgress
            positionSec={pos}
            positionRef={posRef}
            positionAtRef={posAtRef}
            bufferedSec={state?.bufferedSec ?? 0}
            bufferedRef={buffSecRef}
            playing={!!state?.playing}
            paused={!!state?.paused}
            visible={visible && isFullscreen}
            speed={state?.speed ?? 1}
            timeRef={hudTimeRef}
            apiRef={hudProgressApiRef}
            durationSec={dur}
            onSeek={(sec) => void window.hud.seek(sec)}
          />

          <div className="hud-bar" ref={menuAnchor} data-menu-keep="1">
            <button className="hud-btn hud-btn--icon" data-role="hud-play-pause" onClick={() => void window.hud.togglePause()} title="播放/暂停 (Space)">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                {state?.paused ? <path d="M8 5l11 7-11 7z" /> : <path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" />}
              </svg>
            </button>
            <button className="hud-btn hud-btn--icon" data-role="hud-seek-back" onClick={() => void window.hud.seekBy(-10)} title="后退 10 秒 (←)">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                <path d="M11 12a7 7 0 1 0 2.1-5" /><path d="M11 4.5V9h-4.5" />
              </svg>
              <span style={{ fontSize: 10 }}>10</span>
            </button>
            <button className="hud-btn hud-btn--icon" data-role="hud-seek-fwd" onClick={() => void window.hud.seekBy(10)} title="前进 10 秒 (→)">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                <path d="M13 12a7 7 0 1 1-2.1-5" /><path d="M13 4.5V9h4.5" />
              </svg>
              <span style={{ fontSize: 10 }}>10</span>
            </button>
            {episodeRows.length > 1 ? (
              <>
                <button className="hud-btn hud-btn--icon" data-role="hud-prev-ep" disabled={(snap?.epIndex ?? 0) <= 0} onClick={() => void window.hud.stepEpisode(-1)} title="上一集">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M6 6h2v12H6zm3.5 6l8.5 6V6z" /></svg>
                </button>
                <button className="hud-btn hud-btn--icon" data-role="hud-next-ep" disabled={(snap?.epIndex ?? 0) >= episodeRows.length - 1} onClick={() => void window.hud.stepEpisode(1)} title="下一集">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z" /></svg>
                </button>
              </>
            ) : null}
            <span className="hud-time" ref={hudTimeRef}>{fmt(pos)} / {dur > 0 ? fmt(dur) : '--:--'}</span>

            <div style={{ flex: 1 }} />

            <button
              className="hud-btn hud-btn--icon" data-role="hud-mute" data-muted={!!(state?.muted || localVol === 0)}
              onClick={() => {
                if (state?.muted || localVol === 0) {
                  void window.hud.setMuted(false);
                  if (localVol === 0) changeVodVolume(lastNonZeroVolRef.current || 50);
                } else { void window.hud.setMuted(true); }
              }}
              title={state?.muted || localVol === 0 ? '取消静音 (M)' : '静音 (M)'}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                <path d="M11 5L6.5 9H3v6h3.5L11 19z" />
                {state?.muted || localVol === 0 ? <path d="M16 9.5l5 5M21 9.5l-5 5" /> : <><path d="M15.5 8.8a4.5 4.5 0 0 1 0 6.4" /><path d="M18.4 6.4a8.5 8.5 0 0 1 0 11.2" /></>}
              </svg>
            </button>
            <input
              ref={hudVolRef}
              className="hud-vol"
              style={{ '--vol-p': `${localVol}%` } as React.CSSProperties}
              type="range" min={0} max={100} step={1} value={localVol}
              onChange={(e) => changeVodVolume(Number(e.target.value))}
              aria-label="音量"
            />

            <button className="hud-btn" data-role="hud-speed-btn" data-on={menu === 'speed'} onClick={(e) => openMenu('speed', e.currentTarget)} title="倍速">{fmtSpeed(state?.speed ?? 1)}</button>
            <button className="hud-btn" data-role="hud-quality-btn" data-on={menu === 'quality'} onClick={(e) => openMenu('quality', e.currentTarget)} title={quarkQualityLabel ? `当前 ${quarkQualityLabel}（共 ${quarkQualityList.length} 档）` : '画质'}>{qualityBtnText}</button>
            <button className="hud-btn" data-on={menu === 'enhance'} data-role="hud-enhance-btn" onClick={(e) => openMenu('enhance', e.currentTarget)} title="补帧（CPU 多核补帧 / 实时帧率）">
              补帧{fxActive ? <span className="hud-btn-dot" data-role="hud-enhance-dot" /> : null}
            </button>
            <button className="hud-btn" data-role="hud-audio-btn" data-on={menu === 'audio'} onClick={(e) => openMenu('audio', e.currentTarget)} title="音轨">音轨</button>
            {episodeRows.length > 1 || (snap?.shareBrowse?.folders.length ?? 0) > 0 || (snap?.shareBrowse?.crumbs.length ?? 0) > 1 ? (
              <button className="hud-btn" data-role="hud-episodes-btn" data-on={menu === 'episodes'} onClick={(e) => openMenu('episodes', e.currentTarget)} title="选集 / 切目录">选集</button>
            ) : null}
            <button className="hud-btn" data-role="hud-subtitle-btn" data-on={menu === 'subtitle'} onClick={(e) => openMenu('subtitle', e.currentTarget)} title="字幕">字幕</button>
            <button className="hud-btn" data-role="hud-exit-fs" onClick={() => void window.hud.exitFullscreen()} title="退出全屏 (Esc)">退出</button>
          </div>
        </div>
      ) : null}

      {menu ? (
        <div
          ref={menuEl} className="hud-menu" data-fs={isFullscreen} data-role="hud-menu" data-menu-keep="1"
          style={menu === 'subtitle' ? { ...menuStyle, width: 360, minWidth: 360, maxWidth: 'calc(100vw - 24px)' } : menu === 'episodes' ? { ...menuStyle, width: 392, minWidth: 340, maxWidth: 'calc(100vw - 24px)' } : menu === 'enhance' ? { ...menuStyle, width: 376, minWidth: 340, maxWidth: 'calc(100vw - 24px)' } : menuStyle}
          onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}
        >
          {menu === 'enhance' ? (
            <SharedEnhancePanel variant="hud" api={fxApi} active={visible && menu === 'enhance'} onFxChange={setFxState} />
          ) : menu === 'speed' ? (
            <HudSpeedMenu state={state} onClose={() => setMenu(null)} />
          ) : menu === 'quality' ? (
            <HudQualityMenu snap={snap} videoTracks={videoTracks} qualityError={qualityError} quarkNote={quarkNote} onQualityError={setQualityError} onClose={() => setMenu(null)} />
          ) : menu === 'audio' ? (
            <HudAudioMenu audioTracks={audioTracks} onClose={() => setMenu(null)} />
          ) : menu === 'episodes' ? (
            <HudEpisodesPanel episodes={episodeRows} epIndex={snap?.epIndex ?? 0} browse={snap?.shareBrowse ?? null} browsePage={browsePage}
              dirVideos={dirVideos} dirLoading={dirLoading} dirError={dirError} onClose={() => setMenu(null)} onSwitchDir={switchDir} />
          ) : (
            <SharedSubtitleMenu subTracks={subTracks} title={snap?.title ?? ''} onCloseMenu={() => setMenu(null)} />
          )}
        </div>
      ) : null}
    </div>
  );
}

function fmt(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '00:00';
  const s = Math.floor(sec % 60);
  const m = Math.floor((sec / 60) % 60);
  const h = Math.floor(sec / 3600);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}
function fmtSpeed(r: number): string {
  const clean = Math.round((Number(r) || 1) * 100) / 100;
  return Math.abs(clean - 1) < 0.01 ? '倍速' : `${clean}×`;
}
function fmtBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0; let v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${u[i]}`;
}
function shortTitle(p: string): string {
  const base = p.replace(/^.*[\\/]/, '');
  return base.length > 68 ? base.slice(0, 66) + '…' : base;
}
