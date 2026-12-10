import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import type { FullscreenState, HudSnapshot, LivePlayMeta, LiveQuality } from '../../shared/ipc-contract';
import type { MediaTrack, PlaybackState } from '../../shared/types';
import { volume as mkVolume } from '../../shared/types';
import { HUD_HIT_LAYER_BG } from '../../shared/constants';

/**
 * **HUD 全屏进度条**（v3.2.0）。
 *
 * 与窗口态 `ProgressBar.tsx` 同一套手感，但这里是独立渲染进程、
 * 独立样式表（HUD 不加载 Tailwind），所以全部内联：
 *   · 热区 **20px**（原来 `hud-progress` 只有 3px，全屏时更难瞄）；
 *   · `setPointerCapture` 实时拖动，拖出条外也不断；
 *   · 悬停/拖动浮出深色时间气泡；
 *   · 松手才 seek，且 400ms 内保持显示松手位置（不回弹）。
 */
function HudProgress(props: {
  positionSec: number;
  durationSec: number;
  onSeek: (sec: number) => void;
}): JSX.Element {
  const dur = props.durationSec > 0 ? props.durationSec : 0;
  const ref = useRef<HTMLDivElement | null>(null);
  const [drag, setDrag] = useState<number | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const dragging = useRef(false);
  const pending = useRef(0);

  const ratioAt = (clientX: number): number => {
    const el = ref.current;
    if (!el) return 0;
    const r = el.getBoundingClientRect();
    if (r.width <= 0) return 0;
    return Math.min(1, Math.max(0, (clientX - r.left) / r.width));
  };

  const real = dur > 0 ? Math.min(1, Math.max(0, props.positionSec / dur)) : 0;
  const ratio = drag !== null ? drag : real;
  const fmt = (s: number): string => {
    if (!Number.isFinite(s) || s < 0) return '00:00';
    const h = Math.floor(s / 3600);
    const p = (n: number): string => String(n).padStart(2, '0');
    const mm = Math.floor((s / 60) % 60);
    const ss = Math.floor(s % 60);
    return h > 0 ? `${h}:${p(mm)}:${p(ss)}` : `${p(mm)}:${p(ss)}`;
  };
  const hoverSec = hover !== null ? hover * dur : null;
  const thick = drag !== null || hover !== null;

  return (
    <div
      data-role="hud-progress-hit"
      style={{
        position: 'relative', height: 20, width: '100%', cursor: 'pointer',
        display: 'flex', alignItems: 'center', marginBottom: 10,
        touchAction: 'none', userSelect: 'none',
      }}
      onPointerDown={(e) => {
        if (dur <= 0) return;
        e.preventDefault();
        try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* */ }
        const r = ratioAt(e.clientX);
        dragging.current = true;
        setDrag(r);
        pending.current = r * dur;
      }}
      onPointerMove={(e) => {
        const r = ratioAt(e.clientX);
        setHover(r);
        if (!dragging.current) return;
        setDrag(r);
        pending.current = r * dur;
      }}
      onPointerUp={(e) => {
        if (!dragging.current) return;
        dragging.current = false;
        try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* */ }
        if (dur > 0) props.onSeek(pending.current);
        window.setTimeout(() => setDrag(null), 400);
      }}
      onPointerLeave={() => { if (!dragging.current) setHover(null); }}
      onClick={(e) => {
        if (dragging.current || dur <= 0) return;
        props.onSeek(ratioAt(e.clientX) * dur);
      }}
    >
      <div ref={ref} style={{ position: 'relative', width: '100%', height: 4 }}>
        <div style={{
          position: 'absolute', left: 0, right: 0, borderRadius: 999,
          height: thick ? 6 : 4, top: thick ? -1 : 0,
          background: 'rgba(255,255,255,.24)', transition: 'height .15s, top .15s',
        }} />
        <div style={{
          position: 'absolute', left: 0, borderRadius: 999,
          width: `${ratio * 100}%`,
          height: thick ? 6 : 4, top: thick ? -1 : 0,
          background: '#5b9cff', boxShadow: '0 0 10px rgba(91,156,255,.65)',
          transition: 'height .15s, top .15s',
        }} />
        <div style={{
          position: 'absolute', width: 12, height: 12, borderRadius: '50%',
          left: `calc(${ratio * 100}% - 6px)`, top: -4,
          background: '#fff', boxShadow: '0 0 0 2px #5b9cff',
          opacity: thick ? 1 : 0, transition: 'opacity .15s', pointerEvents: 'none',
        }} />
        {hoverSec !== null ? (
          <div style={{
            position: 'absolute', left: `calc(${(hover ?? 0) * 100}% - 22px)`, bottom: 15,
            padding: '2px 6px', borderRadius: 6, fontSize: 11,
            fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap',
            background: 'rgba(12,14,18,.92)', color: '#fff',
            border: '1px solid rgba(255,255,255,.16)',
            boxShadow: '0 4px 14px rgba(0,0,0,.5)', pointerEvents: 'none',
          }}>{fmt(hoverSec)}</div>
        ) : null}
      </div>
    </div>
  );
}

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
  setTrack(type: 'video' | 'audio' | 'sub', id: number): Promise<{ ok: boolean }>;
  /** 切夸克画质档（原画 / 官方转码） */
  setQuality(id: string): Promise<{ ok: boolean; error?: { message: string } }>;
  /** 直播态（频道名/上下台/音量/画质/登录） */
  live(): Promise<LivePlayMeta | null>;
  stepLive(delta: number): Promise<{ ok: boolean; data?: LivePlayMeta; error?: { message: string } }>;
  liveVolume(v: number): Promise<number>;
  liveStop(): Promise<{ ok: boolean }>;
  cctvLogin(): Promise<{ ok: boolean; data?: { loggedIn: boolean; nickname: string }; error?: { message: string } }>;
  cctvQuality(id: string): Promise<{ ok: boolean; label: string; error?: string }>;
  cctvQualities(): Promise<readonly LiveQuality[]>;
  exitFullscreen(): Promise<FullscreenState>;
  /** Esc：交给主进程 `actEscape()`（菜单 → 全屏 → 关闭播放） */
  escape(): Promise<void>;
  openMenu(kind: 'speed' | 'quality' | 'audio' | 'subtitle'): Promise<void>;
  closeMenus(): Promise<void>;
  menuChanged(open: boolean): Promise<void>;
  onState(cb: (s: PlaybackState) => void): () => void;
  onFullscreen(cb: (f: FullscreenState) => void): () => void;
  onHudVisible(cb: (v: boolean) => void): () => void;
  onOpenMenu(cb: (r: { kind: MenuKind }) => void): () => void;
  onCloseMenu(cb: () => void): () => void;
  onSnapshot(cb: (s: HudSnapshot) => void): () => void;
}

declare global {
  interface Window {
    hud: HudBridge;
    /** HUD preload 暴露的全屏**切换**出口（语义是 toggle，不是 exit） */
    sbxToggleFullscreen?: () => void;
  }
}

type MenuKind = 'speed' | 'quality' | 'audio' | 'subtitle';

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];

/**
 * **命中层底色**：肉眼完全透明，但 alpha 必须非零。
 *
 * Windows 的 DWM 对 Electron 透明窗口做逐像素命中测试：`alpha === 0` 的像素
 * 直接判为「点不中」并把鼠标透给下层窗口。如果这里写 `transparent`，
 * 全屏时用户在画面区域双击，事件会穿过 HUD 落到下面的 mpv / 央视视图上，
 * HUD 里那个 `dblclick` 监听**永远收不到** —— 这就是"双击退不出全屏"。
 *
 * 0.005 alpha（≈1.3/255）在 8bit 合成里肉眼不可见，却足以让这块区域
 * 成为可命中的实心像素。与 `HUD_HIT_LAYER_ALPHA` 保持一致。
 */
const HIT_BG = HUD_HIT_LAYER_BG;

export function Hud(): JSX.Element {
  const [snap, setSnap] = useState<HudSnapshot | null>(null);
  const [state, setState] = useState<PlaybackState | null>(null);
  const [tracks, setTracks] = useState<readonly MediaTrack[]>([]);
  const [menu, setMenu] = useState<MenuKind | null>(null);
  const [visible, setVisible] = useState(true);
  /** 切画质失败时的白话提示（画在菜单里，不弹系统框） */
  const [qualityError, setQualityError] = useState('');
  /** 直播态（全屏控制条用；点播时为 null） */
  const [live, setLive] = useState<LivePlayMeta | null>(null);
  const menuAnchor = useRef<HTMLDivElement | null>(null);

  /* ---------------- 初始化 ---------------- */
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const s = await window.hud.snapshot();
        if (!alive) return;
        setSnap(s);
        setState(s.state);
        setTracks(s.tracks);
        setLive(s.live ?? null);
      } catch { /* 主进程还没就绪 */ }
    })();
    return () => { alive = false; };
  }, []);

  /* ---------------- 事件 ---------------- */
  useEffect(() => {
    const offState = window.hud.onState((s) => setState(s));
    const offFs = window.hud.onFullscreen((f) => {
      setVisible(f.hudVisible);
      setSnap((old) => (old ? { ...old, fullscreen: f.fullscreen, menuOpen: f.menuOpen } : old));
    });
    const offVis = window.hud.onHudVisible((v) => setVisible(v));
    // 主窗口控制条点了菜单按钮 → 这里弹菜单
    const offOpen = window.hud.onOpenMenu((r) => setMenu(r.kind));
    const offClose = window.hud.onCloseMenu(() => setMenu(null));
    // 补一份完整快照（轨道列表只在快照里）
    const offSnap = window.hud.onSnapshot((s) => {
      setSnap(s);
      setState(s.state);
      setTracks(s.tracks);
      setLive(s.live ?? null);
    });
    return () => { offState(); offFs(); offVis(); offOpen(); offClose(); offSnap(); };
  }, []);

  /* ---------------- 直播态轮询（HUD 可见时 1.5s 一次） ----------------
   * 为什么 HUD 自己要轮询：全屏时主窗口的 React 没有被节流但仍会渲染，
   * 可 HUD 是**独立渲染进程**，snapshot 只在刚显示时补一次；
   * 频道名/画质/登录态在播过程中会变（自动升档、登录成功），所以要持续取。
   */
  useEffect(() => {
    if (!visible) return;
    if (!snap?.live && live === null) {
      // 不是直播：不需要轮询（快照里没有 live 就说明是点播/本地视频）
      return;
    }
    let alive = true;
    const tick = async (): Promise<void> => {
      try {
        const m = await window.hud.live();
        if (alive) setLive(m);
      } catch { /* */ }
    };
    void tick();
    const timer = window.setInterval(() => { void tick(); }, 1500);
    return () => { alive = false; window.clearInterval(timer); };
  }, [visible, snap?.live, live === null]);

  /* ---------------- 菜单开关要通知主进程（阻止自动隐藏） ---------------- */
  useEffect(() => {
    void window.hud.menuChanged(menu !== null);
  }, [menu]);

  /* ---------------- 窗口态只画菜单，不画控制条 ----------------
   * 窗口态的底部控制条在主窗口里；HUD 在窗口态浮出来**只为承载菜单**，
   * 所以此时顶部片名条和底部控制条都不显示（否则会有一条压在视频上）。
   */
  const isFullscreen = snap?.fullscreen ?? false;

  /* ---------------- HUD 自己的热键 ----------------
   * 焦点在 HUD 上时（用户点了控制条）也必须有完整热键，
   * 与主窗口/mpv 窗口行为一致。
   */
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const k = e.key;
      if (k === ' ') { e.preventDefault(); void window.hud.togglePause(); return; }
      if (k === 'Escape') {
        e.preventDefault();
        /**
         * **Esc 只转给主进程**（`stage:escape` → `actEscape()`）。
         * 两段语义（菜单 → 全屏 → 关闭播放）只在主进程实现一次，
         * 这里不做任何本地方向判断 —— 否则同一个 Esc 会被判两遍。
         */
        void window.hud.escape();
        return;
      }
      /** `f` 是**切换**，不是"退出" */
      if (k === 'f' || k === 'F') { e.preventDefault(); window.sbxToggleFullscreen?.(); return; }
      if (k === 'm' || k === 'M') { e.preventDefault(); void window.hud.setMuted(!(state?.muted ?? false)); return; }
      if (k === 'ArrowLeft') { e.preventDefault(); void window.hud.seekBy(-5); return; }
      if (k === 'ArrowRight') { e.preventDefault(); void window.hud.seekBy(5); return; }
      if (k === 'ArrowUp') { e.preventDefault(); void nudge(5); return; }
      if (k === 'ArrowDown') { e.preventDefault(); void nudge(-5); return; }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [menu, snap, state]);

  const nudge = useCallback(async (delta: number) => {
    const cur = state?.volume ?? 100;
    await window.hud.setVolume(mkVolume(cur + delta));
  }, [state]);

  /* ---------------- 直播动作 ---------------- */
  const stepLive = useCallback(async (delta: number) => {
    try {
      const r = await window.hud.stepLive(delta);
      if (r.ok && r.data) setLive(r.data);
      else if (r.error) setQualityError(r.error.message);
    } catch { /* */ }
  }, []);

  /**
   * 登录央视。
   *
   * 登录成功后主进程会自动重载当前频道并升档；HUD 这边只要重新拉一次 playMeta
   * 就能看到新档位（否则用户会觉得"登录了但界面没变"）。
   */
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

  const pos = state?.positionSec ?? 0;
  const dur = state?.durationSec ?? 0;
  const pct = dur > 0 ? Math.min(100, (pos / dur) * 100) : 0;

  const videoTracks = tracks.filter((t) => t.type === 'video');
  const audioTracks = tracks.filter((t) => t.type === 'audio');
  const subTracks = tracks.filter((t) => t.type === 'sub');

  /** 夸克画质档（只有通过夸克播放时才有；本地视频为空 → 退回 mpv 内部视频轨） */
  const quarkQualityList = snap?.quark?.qualities ?? [];
  /** 画质菜单底部那行缓存/缓冲说明 */
  const quarkNote = (() => {
    const q = snap?.quark;
    if (!q) return '';
    const cap = q.cacheMaxBytes > 0 ? fmtBytes(q.cacheMaxBytes) : '—';
    const speed = q.speedBps > 0 ? `${fmtBytes(q.speedBps)}/s` : '—';
    const hit = q.servedBytes > 0 ? `${Math.round((q.hitBytes / q.servedBytes) * 100)}%` : '—';
    return `本地缓存 ${fmtBytes(q.cacheBytes)} / ${cap} · 速度 ${speed} · 缓存命中 ${hit} · 上游 ${q.inflight} 路`;
  })();

  const openMenu = (kind: MenuKind): void => {
    setMenu((cur) => (cur === kind ? null : kind));
  };

  /** 直播的当前档（`qualityId` 优先，退化为 selected 那一档） */
  const liveQuality = live
    ? (live.qualities.find((q) => q.id === live.qualityId) ?? live.qualities.find((q) => q.selected))
    : undefined;

  if (!visible) return <></>;

  /* ============================================================
     直播全屏：100% 纯画面 + 直播专用控制条
     ------------------------------------------------------------
     直播**没有**进度/时长/暂停/倍速/音轨/字幕 —— 这些按钮画出来只会
     让用户点了没反应（旧项目就有一排假控件）。所以整条换成直播那一套。
     ============================================================ */
  if (isFullscreen && live) {
    return (
      <div style={{ position: 'absolute', inset: 0, background: HIT_BG }}>
        {/* 顶部：频道名 + 真实分辨率 + 退出 */}
        <div className="hud-top" style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <div className="hud-title">{live.channelName}</div>
          <span className="hud-tag">{live.index + 1}/{live.total}</span>
          {live.videoWidth > 0 ? (
            <span className="hud-tag">{live.videoWidth}×{live.videoHeight}</span>
          ) : null}
          {liveQuality ? <span className="hud-tag">{liveQuality.label}</span> : null}
          {live.muted ? <span className="hud-tag" style={{ color: '#ffb4a2' }}>已静音</span> : null}
          <div style={{ flex: 1 }} />
          <button className="hud-btn" onClick={() => void window.hud.exitFullscreen()} title="退出全屏 (Esc)">
            退出全屏
          </button>
        </div>

        {/* 底部：频道切换 / 音量 / 画质 / 登录 / 退出 */}
        <div className="hud-bottom" data-open={menu !== null}>
          <div className="hud-bar" ref={menuAnchor}>
            <button className="hud-btn" onClick={() => void stepLive(-1)} title="上一台">◀ 上一台</button>
            <button className="hud-btn" onClick={() => void stepLive(1)} title="下一台">下一台 ▶</button>

            <span className="hud-time">{live.kind === 'cctv' ? '央视直播' : live.kind === 'satellite' ? '精选卫视' : '自定义源'}</span>

            <div style={{ flex: 1 }} />

            {/* 音量（0~100 直接传，主进程负责转成 0~1） */}
            <button className="hud-btn" disabled title="直播静音由音量拉到 0 实现">
              {live.volume === 0 ? '🔇' : '🔊'}
            </button>
            <input
              className="hud-vol"
              type="range" min={0} max={100} step={1}
              value={live.volume}
              onChange={(e) => void window.hud.liveVolume(Number(e.target.value))}
              aria-label="音量"
            />

            {/* 画质（央视才有档位） */}
            {live.kind === 'cctv' ? (
              <button
                className="hud-btn"
                data-on={menu === 'quality'}
                onClick={() => setMenu((cur) => (cur === 'quality' ? null : 'quality'))}
                title="画质"
              >
                画质{liveQuality ? ` · ${liveQuality.label}` : ''}
              </button>
            ) : null}

            {/* 登录入口（未登录时一直摆在条上，别让用户去翻菜单） */}
            {live.kind === 'cctv' && !live.loggedIn ? (
              <button
                className="hud-btn"
                style={{ color: '#ffd08a' }}
                onClick={() => void doCctvLogin()}
                title="登录央视解锁 1080P / 蓝光"
              >
                🔒 登录解锁 1080P
              </button>
            ) : null}

            <button className="hud-btn" onClick={() => void window.hud.exitFullscreen()} title="退出全屏 (Esc)">
              退出
            </button>
          </div>
        </div>

        {/* 画质菜单（直播版：带锁标记 + 登录解锁入口） */}
        {menu === 'quality' ? (
          <div className="hud-menu" data-fs={isFullscreen} style={{ right: 18 }}>
            {live.qualities.length === 0 ? (
              <button className="hud-menu__item" disabled>播放器还没给出清晰度列表</button>
            ) : (
              live.qualities.map((q) => {
                const locked = q.requiresLogin && !live.loggedIn;
                const checked = q.id === live.qualityId || q.selected;
                return (
                  <button
                    key={q.id}
                    className="hud-menu__item"
                    data-checked={checked}
                    onClick={() => void pickLiveQuality(q)}
                  >
                    <span>{q.label}</span>
                    {locked ? <span style={{ color: '#ffd08a' }}>🔒 登录解锁</span> : checked ? <span>✓</span> : null}
                  </button>
                );
              })
            )}
            {qualityError ? <div className="hud-menu__note">⚠ {qualityError}</div> : null}
            {!live.loggedIn ? (
              <button
                className="hud-menu__item"
                style={{ color: '#ffd08a' }}
                onClick={() => { setMenu(null); void doCctvLogin(); }}
              >
                <span>登录央视解锁 1080P / 蓝光</span>
                <span>→</span>
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div style={{ position: 'absolute', inset: 0, background: HIT_BG }}>
      {/* ---------- 顶部：片名 + 退出全屏（仅全屏态） ---------- */}
      {isFullscreen ? (
        <div className="hud-top" style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <div className="hud-title">{snap?.title ? shortTitle(snap.title) : '星幕影院'}</div>
          {state && state.height > 0 ? (
            <span className="hud-tag">{state.width}x{state.height}</span>
          ) : null}
          <div style={{ flex: 1 }} />
          <button className="hud-btn" onClick={() => void window.hud.exitFullscreen()} title="退出全屏 (Esc)">
            退出全屏
          </button>
        </div>
      ) : null}

      {/* ---------- 底部：控制条（仅全屏态；窗口态由主窗口承载） ---------- */}
      {isFullscreen ? (
        <div className="hud-bottom" data-open={menu !== null}>
        {/*
          **进度条**（v3.2.0 与窗口态同步升级）。
          HUD 是独立渲染进程、独立样式表，无法复用 `ProgressBar.tsx` 的
          Tailwind 类，所以这里内联同一套交互：20px 热区 + PointerCapture
          实时拖动 + 悬停时间气泡 + 松手前不回弹。
        */}
        <HudProgress
          positionSec={pos}
          durationSec={dur}
          onSeek={(sec) => void window.hud.seek(sec)}
        />

        <div className="hud-bar" ref={menuAnchor}>
          <button className="hud-btn" onClick={() => void window.hud.togglePause()} title="播放/暂停 (Space)">
            {state?.paused ? '▶' : '❚❚'}
          </button>
          <button className="hud-btn" onClick={() => void window.hud.seekBy(-5)} title="快退 5 秒">−5s</button>
          <button className="hud-btn" onClick={() => void window.hud.seekBy(5)} title="快进 5 秒">+5s</button>
          <span className="hud-time">{fmt(pos)} / {dur > 0 ? fmt(dur) : '--:--'}</span>

          <div style={{ flex: 1 }} />

          {/* 音量 */}
          <button className="hud-btn" onClick={() => void window.hud.setMuted(!(state?.muted ?? false))} title="静音 (M)">
            {state?.muted ? '🔇' : '🔊'}
          </button>
          <input
            className="hud-vol"
            type="range" min={0} max={100} step={1}
            value={state?.volume ?? 100}
            onChange={(e) => void window.hud.setVolume(mkVolume(Number(e.target.value)))}
            aria-label="音量"
          />

          {/* 倍速 / 画质 / 音轨 / 字幕 */}
          <button className="hud-btn" data-on={menu === 'speed'} onClick={() => openMenu('speed')} title="倍速">
            {fmtSpeed(state?.speed ?? 1)}
          </button>
          <button className="hud-btn" data-on={menu === 'quality'} onClick={() => openMenu('quality')} title="画质">
            {videoTracks.length > 1 ? '画质' : '画质·单档'}
          </button>
          <button className="hud-btn" data-on={menu === 'audio'} onClick={() => openMenu('audio')} title="音轨">
            音轨
          </button>
          <button className="hud-btn" data-on={menu === 'subtitle'} onClick={() => openMenu('subtitle')} title="字幕">
            字幕
          </button>

          <button className="hud-btn" onClick={() => void window.hud.exitFullscreen()} title="退出全屏 (Esc)">
            退出
          </button>
        </div>
        </div>
      ) : null}

      {/* ---------- 菜单 ----------
       * 全屏态贴着底栏浮起；窗口态 HUD 只承载这一个菜单浮层。
       * 两种情况下视频都在它背后继续播（HUD 是透明层，不遮画面）。
       */}
      {menu ? (
        <div className="hud-menu" data-fs={isFullscreen} style={{ right: 18 }}>
          {menu === 'speed'
            ? SPEEDS.map((s) => (
              <button
                key={s}
                className="hud-menu__item"
                data-checked={Math.abs((state?.speed ?? 1) - s) < 0.01}
                onClick={() => { void window.hud.setSpeed(s); setMenu(null); }}
              >
                <span>{s === 1 ? '正常' : `${s}×`}</span>
                {Math.abs((state?.speed ?? 1) - s) < 0.01 ? <span>✓</span> : null}
              </button>
            ))
            : menu === 'quality'
              ? quarkQualityList.length
                ? [
                  ...quarkQualityList.map((q) => (
                    <button
                      key={q.id}
                      className="hud-menu__item"
                      data-checked={q.id === (snap?.quark?.selectedQuality ?? 'original')}
                      onClick={() => {
                        setMenu(null);
                        void window.hud.setQuality(q.id).then((r) => {
                          if (r && r.ok === false) setQualityError(r.error?.message ?? '这一档暂时切不了');
                          else setQualityError('');
                        });
                      }}
                    >
                      <span>{q.label}</span>
                      {q.id === (snap?.quark?.selectedQuality ?? 'original') ? <span>✓</span> : null}
                    </button>
                  )),
                  <div key="__cache" className="hud-menu__note">
                    {qualityError ? `⚠ ${qualityError}` : quarkNote}
                  </div>,
                ]
                : videoTracks.length
                  ? videoTracks.map((t) => (
                    <button
                      key={t.id}
                      className="hud-menu__item"
                      data-checked={t.selected}
                      onClick={() => { void window.hud.setTrack('video', t.id); setMenu(null); }}
                    >
                      <span>{trackLabel(t)}</span>
                      {t.selected ? <span>✓</span> : null}
                    </button>
                  ))
                  : <button className="hud-menu__item" disabled>这条线路只有一档清晰度</button>
              : menu === 'audio'
                ? audioTracks.length
                  ? audioTracks.map((t) => (
                    <button
                      key={t.id}
                      className="hud-menu__item"
                      data-checked={t.selected}
                      onClick={() => { void window.hud.setTrack('audio', t.id); setMenu(null); }}
                    >
                      <span>{t.title || t.lang || `音轨 ${t.id}`}</span>
                      {t.selected ? <span>✓</span> : null}
                    </button>
                  ))
                  : <button className="hud-menu__item" disabled>没有可选音轨</button>
                : subTracks.length
                  ? [
                    ...subTracks.map((t) => (
                      <button
                        key={t.id}
                        className="hud-menu__item"
                        data-checked={t.selected}
                        onClick={() => { void window.hud.setTrack('sub', t.id); setMenu(null); }}
                      >
                        <span>{t.title || t.lang || `字幕 ${t.id}`}{t.external ? '（外挂）' : ''}</span>
                        {t.selected ? <span>✓</span> : null}
                      </button>
                    )),
                    <button
                      key="off"
                      className="hud-menu__item"
                      data-checked={!subTracks.some((t) => t.selected)}
                      onClick={() => { void window.hud.setTrack('sub', 0); setMenu(null); }}
                    >
                      <span>关闭字幕</span>
                      {!subTracks.some((t) => t.selected) ? <span>✓</span> : null}
                    </button>,
                  ]
                  : <button className="hud-menu__item" disabled>没有字幕轨</button>}
        </div>
      ) : null}
    </div>
  );
}

/* ---------------- 工具 ---------------- */

function fmt(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '00:00';
  const s = Math.floor(sec % 60);
  const m = Math.floor((sec / 60) % 60);
  const h = Math.floor(sec / 3600);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function fmtSpeed(r: number): string {
  return Math.abs(r - 1) < 0.01 ? '倍速' : `${r}×`;
}

function fmtBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${u[i]}`;
}

function trackLabel(t: MediaTrack): string {
  if (t.height > 0) return `${t.height}P${t.bitrate ? ` · ${(t.bitrate / 1e6).toFixed(1)}M` : ''}`;
  if (t.width > 0 && t.height > 0) return `${t.width}x${t.height}`;
  return t.title || t.codec || `轨 ${t.id}`;
}

function shortTitle(p: string): string {
  const base = p.replace(/^.*[\\/]/, '');
  return base.length > 68 ? base.slice(0, 66) + '…' : base;
}
