import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import type { HudSnapshot, FullscreenState } from '../../shared/ipc-contract';
import type { MediaTrack, PlaybackState } from '../../shared/types';
import { volume as mkVolume } from '../../shared/types';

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
  exitFullscreen(): Promise<FullscreenState>;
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
  interface Window { hud: HudBridge }
}

type MenuKind = 'speed' | 'quality' | 'audio' | 'subtitle';

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];

export function Hud(): JSX.Element {
  const [snap, setSnap] = useState<HudSnapshot | null>(null);
  const [state, setState] = useState<PlaybackState | null>(null);
  const [tracks, setTracks] = useState<readonly MediaTrack[]>([]);
  const [menu, setMenu] = useState<MenuKind | null>(null);
  const [visible, setVisible] = useState(true);
  /** 切画质失败时的白话提示（画在菜单里，不弹系统框） */
  const [qualityError, setQualityError] = useState('');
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
    });
    return () => { offState(); offFs(); offVis(); offOpen(); offClose(); offSnap(); };
  }, []);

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
        if (menu) { setMenu(null); return; }
        if (snap?.fullscreen) void window.hud.exitFullscreen();
        return;
      }
      if (k === 'f' || k === 'F') { e.preventDefault(); void window.hud.exitFullscreen(); return; }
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

  if (!visible) return <></>;

  return (
    <div style={{ position: 'absolute', inset: 0, background: 'transparent' }}>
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
        {/* 进度条 */}
        <div
          className="hud-progress"
          style={{ marginBottom: 10 }}
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            const ratio = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
            if (dur > 0) void window.hud.seek(ratio * dur);
          }}
        >
          <div className="hud-progress__fill" style={{ width: `${pct}%` }} />
          <div className="hud-progress__dot" style={{ left: `${pct}%` }} />
        </div>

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
