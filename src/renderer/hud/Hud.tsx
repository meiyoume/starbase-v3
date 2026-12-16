import { useCallback, useEffect, useLayoutEffect, useRef, useState, type JSX } from 'react';
import type {
  FullscreenState, FxFpsInfo, FxHardwareInfo, HudMenuKind, HudSnapshot, LivePlayMeta, LiveQuality,
} from '../../shared/ipc-contract';
import type { FxEngine, FxSettings, MediaTrack, PlaybackState } from '../../shared/types';
import type { SubtitleCandidate } from '../../shared/subtitle';
import { volume as mkVolume } from '../../shared/types';
import {
  COLOR_LABELS, SCALE_HINTS, SCALE_LABELS, SHARPEN_LABELS,
  SMOOTH_MOTION_HINTS, SMOOTH_MOTION_LABELS, describeFps,
} from '../../shared/fx-settings';
import { shortGpuName, tierLabel } from '../../shared/gpu-detect';
import { HUD_HIT_LAYER_BG, DOUBLE_CLICK_WINDOW_MS, DOUBLE_CLICK_COOLDOWN_MS } from '../../shared/constants';
import { menuLeftFor, MENU_FALLBACK_RIGHT } from '../../shared/hud-menu-anchor';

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
  positionRef?: { current: number };
  positionAtRef?: { current: number };
  playing?: boolean;
  paused?: boolean;
  speed?: number;
  timeRef?: React.RefObject<HTMLSpanElement | null>;
  apiRef?: React.MutableRefObject<{ sync: (sec: number) => void } | null>;
}): JSX.Element {
  const dur = props.durationSec > 0 ? props.durationSec : 0;
  const ref = useRef<HTMLDivElement | null>(null);
  const [drag, setDrag] = useState<number | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const dragging = useRef(false);
  const pending = useRef(0);
  /** 松手后紧跟的兼容 click 已被 pointerup 提交过，必须吞掉（v4.2.5：双击发两次 seek） */
  const suppressClick = useRef(false);
  const suppressTimer = useRef(0);
  /** v4.2.7：DOM 直写引用，播放中 0 React setState */
  const playedRef = useRef<HTMLDivElement | null>(null);
  const knobRef = useRef<HTMLDivElement | null>(null);
  const trackW = useRef(0);
  const ratioRef = useRef(0);
  const dragRef = useRef<number | null>(null);
  const lastSec = useRef(-1);
  const localPos = useRef(props.positionSec);
  const localAt = useRef(typeof performance !== 'undefined' ? performance.now() : 0);
  dragRef.current = drag;
  const posRef = props.positionRef ?? localPos;
  const atRef = props.positionAtRef ?? localAt;

  const ratioAt = (clientX: number): number => {
    const el = ref.current;
    if (!el) return 0;
    const r = el.getBoundingClientRect();
    if (r.width <= 0) return 0;
    return Math.min(1, Math.max(0, (clientX - r.left) / r.width));
  };

  const fmt = (s: number): string => {
    if (!Number.isFinite(s) || s < 0) return '00:00';
    const h = Math.floor(s / 3600);
    const p = (n: number): string => String(n).padStart(2, '0');
    const mm = Math.floor((s / 60) % 60);
    const ss = Math.floor(s % 60);
    return h > 0 ? `${h}:${p(mm)}:${p(ss)}` : `${p(mm)}:${p(ss)}`;
  };

  /** 只写 transform / textContent（不进 React 状态） */
  const applyDom = useCallback((r: number): void => {
    if (playedRef.current) playedRef.current.style.transform = `scaleX(${r})`;
    if (knobRef.current) knobRef.current.style.transform = `translate3d(${trackW.current * r}px,0,0)`;
  }, []);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = (): void => {
      const w = el.getBoundingClientRect().width;
      if (w > 0) trackW.current = w;
      if (dragRef.current === null) applyDom(ratioRef.current);
    };
    measure();
    let ro: ResizeObserver | null = null;
    try { ro = new ResizeObserver(measure); ro.observe(el); } catch { /* 老环境 */ }
    window.addEventListener('resize', measure);
    return () => { window.removeEventListener('resize', measure); ro?.disconnect(); };
  }, [applyDom]);

  const writeTime = (pos: number, force: boolean): void => {
    const el = props.timeRef?.current;
    if (!el) return;
    const s = Math.floor(pos);
    if (!force && s === lastSec.current) return;
    lastSec.current = s;
    el.textContent = `${fmt(pos)} / ${dur > 0 ? fmt(dur) : '--:--'}`;
  };

  useEffect(() => {
    const sync = (sec: number, force = false): void => {
      const pos = Math.max(0, sec);
      const r = dur > 0 ? Math.min(1, Math.max(0, pos / dur)) : 0;
      ratioRef.current = r;
      if (dragRef.current === null) applyDom(r);
      writeTime(pos, force);
    };
    if (props.apiRef) props.apiRef.current = { sync: (sec: number) => sync(sec, false) };
    if (props.paused || !props.playing) {
      sync(posRef.current, true);
      return () => { if (props.apiRef) props.apiRef.current = null; };
    }
    let raf = 0;
    let alive = true;
    const tick = (): void => {
      if (!alive) return;
      const dt = performance.now() - atRef.current;
      const extra = dt > 1200 ? 0 : (dt / 1000) * (props.speed ?? 1);
      sync(posRef.current + Math.max(0, extra));
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      alive = false;
      cancelAnimationFrame(raf);
      if (props.apiRef) props.apiRef.current = null;
    };
  }, [props.playing, props.paused, props.speed, dur, applyDom]);

  useEffect(() => {
    if (drag !== null) applyDom(drag);
    else if (dragRef.current === null) applyDom(ratioRef.current);
  }, [drag, applyDom]);

  const hoverSec = hover !== null ? hover * dur : null;
  const thick = drag !== null || hover !== null;
  const ratio = drag !== null ? drag : ratioRef.current;

  /** window 级兜底：松手落在热区外也要收口（只提交一次，与窗口态同一修法） */
  useEffect(() => {
    const up = (): void => {
      if (!dragging.current) return;
      dragging.current = false;
      if (dur > 0) props.onSeek(pending.current);
      window.setTimeout(() => setDrag(null), 400);
      suppressClick.current = true;
      if (suppressTimer.current) window.clearTimeout(suppressTimer.current);
      suppressTimer.current = window.setTimeout(() => {
        suppressClick.current = false;
        suppressTimer.current = 0;
      }, 500);
    };
    /** 窗口失焦 → 静默取消拖动（mpv 原生窗口常吞掉 pointerup） */
    const blur = (): void => {
      if (!dragging.current) return;
      dragging.current = false;
      setDrag(null);
      pending.current = 0;
    };
    window.addEventListener('pointerup', up, true);
    window.addEventListener('pointercancel', up, true);
    window.addEventListener('blur', blur);
    return () => {
      window.removeEventListener('pointerup', up, true);
      window.removeEventListener('pointercancel', up, true);
      window.removeEventListener('blur', blur);
    };
  }, [dur, props]);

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
        /** 只认鼠标左键（v4.2.5） */
        if (e.button !== 0) return;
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
        /**
         * **物理级防自动拖**（v4.2.5）：左键没按着就绝不可能是拖动。
         * 原生 mpv 区域吞掉 pointerup 后会残留拖动态，这里一挪就静默放弃、不发 seek。
         */
        if (dragging.current && (e.buttons & 1) === 0) {
          dragging.current = false;
          setDrag(null);
          pending.current = 0;
          return;
        }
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
        /** 同一次松手只提交一次 seek：吞掉紧随的 click（v4.2.5） */
        suppressClick.current = true;
        if (suppressTimer.current) window.clearTimeout(suppressTimer.current);
        suppressTimer.current = window.setTimeout(() => {
          suppressClick.current = false;
          suppressTimer.current = 0;
        }, 500);
      }}
      onPointerLeave={() => { if (!dragging.current) setHover(null); }}
      onClick={(e) => {
        if (suppressClick.current) {
          suppressClick.current = false;
          if (suppressTimer.current) { window.clearTimeout(suppressTimer.current); suppressTimer.current = 0; }
          return;
        }
        if (dragging.current || dur <= 0 || e.button !== 0) return;
        props.onSeek(ratioAt(e.clientX) * dur);
      }}
    >
      <div ref={ref} style={{ position: 'relative', width: '100%', height: 4 }}>
        <div style={{
          position: 'absolute', left: 0, right: 0, borderRadius: 999,
          height: thick ? 6 : 4, top: thick ? -1 : 0,
          background: 'rgba(255,255,255,.24)', transition: 'height .15s, top .15s',
        }} />
        <div
          ref={playedRef}
          style={{
            position: 'absolute', left: 0, width: '100%', borderRadius: 999,
            transform: `scaleX(${ratio})`, transformOrigin: 'left center',
            height: thick ? 6 : 4, top: thick ? -1 : 0,
            background: '#5b9cff', boxShadow: '0 0 10px rgba(91,156,255,.65)',
            transition: 'height .15s, top .15s',
          }}
        />
        <div
          ref={knobRef}
          style={{
            position: 'absolute', width: 12, height: 12, borderRadius: '50%',
            left: -6, top: -4,
            background: '#fff', boxShadow: '0 0 0 2px #5b9cff',
            opacity: thick ? 1 : 0, transition: 'opacity .15s', pointerEvents: 'none',
          }}
        />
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

/**
 * **HUD 里的增强项一行**（v3.3.0）。
 *
 * 与窗口态的 `EnhancePanel` 用同一套档位与文案，但 HUD 是独立渲染进程、
 * 独立样式表（没有 Tailwind），所以这里用内联样式重画一份 ——
 * 两边共用 `SHARPEN_LABELS` / `SCALE_LABELS` / `COLOR_LABELS`，
 * 文案与档位只有一处定义。
 */
function HudFxRow(props: {
  title: string;
  hint?: string;
  options: readonly { k: string; label: string }[];
  cur: string;
  onPick: (k: string) => void;
}): JSX.Element {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '4px 0' }}>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 12 }}>{props.title}</div>
        {props.hint ? <div style={{ fontSize: 10.5, opacity: .6 }}>{props.hint}</div> : null}
      </div>
      <div style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
        {props.options.map((o) => {
          const on = o.k === props.cur;
          return (
            <button
              key={o.k}
              data-role="fx-opt"
              data-k={o.k}
              /** ⚠ 显式字符串：React 对 `data-*={false}` 会整条省略（验收读回 null 误判） */
              data-on={on ? 'true' : 'false'}
              onClick={() => props.onPick(o.k)}
              style={{
                fontSize: 11, padding: '3px 8px', borderRadius: 7, cursor: 'pointer',
                background: on ? '#5b9cff' : 'rgba(255,255,255,.10)',
                color: on ? '#fff' : 'rgba(255,255,255,.82)',
                border: '1px solid ' + (on ? '#5b9cff' : 'rgba(255,255,255,.14)'),
              }}
            >{o.label}</button>
          );
        })}
      </div>
    </div>
  );
}

/**
 * **引擎偏好中文名**（v4.0.0，与窗口态 `EnhancePanel` 完全一致）。
 * 没有"显卡光流"这种假档：`rife` 只有在运行时存在时才会出现。
 */
const HUD_ENGINE_LABELS: Readonly<Record<FxEngine, string>> = {
  auto: '自动选择',
  'cpu-mci': 'CPU 补帧',
  'gpu-smooth': 'GPU 防抖',
  rife: '显卡 AI',
};

/* HUD preload 注入的桥（最小权限） */interface HudBridge {  snapshot(): Promise<HudSnapshot>;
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
  /* ---- v3.3.0 画面增强 / 丝滑补帧 ---- */
  fxGet(): Promise<FxSettings>;
  fxSet(patch: Partial<FxSettings>): Promise<{
    settings: FxSettings; applied: string[]; failed: { name: string; error: string }[];
  }>;
  fxReset(): Promise<{ settings: FxSettings; applied: string[] }>;
  fxFps(): Promise<import('../../shared/ipc-contract').FxFpsInfo>;
  /** 硬件检测 + 引擎能力（v4.0.0：全屏面板要显示显卡与可用引擎） */
  fxHardware(): Promise<import('../../shared/ipc-contract').FxHardwareInfo>;
  /* ---- v4.2.0 字幕 ---- */
  subtitleSearch(kw: string): Promise<import('../../shared/subtitle').SubtitleSearchResult>;
  subtitleMountOnline(id: string): Promise<import('../../shared/types').Result<import('../../shared/subtitle').SubtitleMountResult>>;
  subtitlePickLocal(stem?: string): Promise<import('../../shared/types').Result<import('../../shared/subtitle').SubtitleMountResult>>;
  subtitleSetDelay(sec: number): Promise<import('../../shared/types').Result<number>>;
  subtitleGetDelay(): Promise<number>;
  subtitleState(): Promise<import('../../shared/subtitle').SubtitleState>;
  /**
   * **HUD 临时可聚焦**（v4.2.1）：点字幕搜索框时 `true`、提交/失焦/关闭时 `false`。
   *
   * HUD 平时 `focusable: false`（点它不夺焦点），但那样键盘与中文输入法
   * 一个键都进不去；这里按需临时切换，用完立刻恢复。
   */
  hudTypingFocus(on: boolean): Promise<boolean>;
  exitFullscreen(): Promise<FullscreenState>;
  /** Esc：交给主进程 `actEscape()`（菜单 → 全屏 → 关闭播放） */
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
  /** 转码档异步补拉完成（画质菜单当场多出 4K/1080P/720P 档） */
  onQuarkQuality(cb: (u: { qualities: readonly { id: string; label: string }[]; selectedQuality: string }) => void): () => void;
  /** 主进程改写补帧/画质配置（v3.8.1：熔断降档 / 4K 硬保护） */
  onFx(cb: (s: FxSettings) => void): () => void;
}

declare global {
  interface Window {
    hud: HudBridge;
    /** HUD preload 暴露的全屏**切换**出口（语义是 toggle，不是 exit） */
    sbxToggleFullscreen?: () => void;
    /** v3.3.0：HUD preload 暴露的「点画面」出口（0ms 暂停，与 mpv MBTN_LEFT 同一逻辑） */
    sbxClick?: () => void;
    /** v3.3.0：HUD preload 暴露的「双击画面」出口（还原单击的暂停 + 切全屏） */
    sbxDoubleClick?: () => void;
  }
}

type MenuKind = HudMenuKind;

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

/**
 * **命中层上"点画面"的判定**（v3.3.0 引入，v3.7.2 修掉冒泡误停）。
 *
 * 真机 bug（v3.7.1 手测）：全屏时点底栏任何按钮（倍速/画质/增强/音轨/
 * 字幕/静音/+10s…）都会**顺带把视频暂停**，点「播放」有时又翻回上一态。
 * 根因：`.hud-top` / `.hud-bottom` / `.hud-menu` 全都画在这个
 * `[data-role="hud-hit-layer"]` 里，而命中层上挂着 `onClick → sbxClick()`
 * —— DOM 事件冒泡把所有控件点击都当成了"点了画面"。
 *
 * 双保险：
 *  ① **事件目标硬过滤**（这里）：`e.target` 命中任何控件/控制条/菜单就
 *    直接返回，绝不转发；
 *  ② **控件层拦截冒泡**（`.hud-top/.hud-bottom/.hud-menu` 上的
 *     `stopPropagation`）：连到不了命中层，连上面的过滤都不必跑。
 *
 * 只放行"真正点在半透明画面上"的那些点击 —— 那才是切换播放/暂停的语义。
 */
const HUD_CONTROL_SELECTOR = [
  '.hud-top', '.hud-bottom', '.hud-menu',
  '[data-menu-keep]',
  'button', 'input', 'select', 'textarea',
  '[role="button"]', '[role="slider"]',
].join(', ');

/** 事件目标是否落在 HUD 的控件上（是 → 不是"点画面"） */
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
  /**
   * **用 DOM 事件时间戳**（v4.2.5）：HUD 渲染进程被全屏重排/隐藏窗节流时，
   * `click` 的**处理时刻**可能比物理点击晚几秒；把处理时刻当手势时间会把
   * 一次双击拆成两次独立单击，双击还原因此失败（真机：退全屏后视频停住）。
   */
  const eventAt = (e: React.MouseEvent): number =>
    Math.round(performance.timeOrigin + Number(e.timeStamp || 0));
  return {
    onClick: (e) => {
      if (!enabled) return;
      /** ① 硬过滤：控件上的点击绝不转发（否则按钮点了会顺带暂停） */
      if (isHudControl(e.target)) return;
      /** 立即转发（0ms）；双击由 `actDoubleClick` 显式恢复到点击前的 paused */
      (window as unknown as { sbxClick?: (at?: number) => void }).sbxClick?.(eventAt(e));
    },
    onDoubleClick: (e) => {
      if (!enabled) return;
      if (isHudControl(e.target)) return;
      const now = Date.now();
      if (now - lastDbl.current < DOUBLE_CLICK_COOLDOWN_MS) return;
      lastDbl.current = now;
      (window as unknown as { sbxDoubleClick?: (at?: number) => void }).sbxDoubleClick?.(eventAt(e));
    },
  };
}

export function Hud(): JSX.Element {
  const [snap, setSnap] = useState<HudSnapshot | null>(null);
  /**
   * **全屏态兜底**（v4.0.3）。
   *
   * 旧实现把全屏状态只合进 `snap`：`snap === null`（HUD 刚建、快照还没回来）
   * 时收到 `fullscreen: true` 会被直接丢掉 —— 用户进全屏后 HUD 一直以为
   * 自己在窗口态，只画菜单、不画控制条。现在独立存一份，永不丢信号。
   */
  const [fsState, setFsState] = useState<{ fullscreen: boolean; menuOpen: boolean } | null>(null);
  const [state, setState] = useState<PlaybackState | null>(null);
  /** v4.2.7：进度锚点只进 ref，进度条/时间由 rAF 直写 DOM，HUD 不再 4Hz 重渲染 */
  const posRef = useRef(0);
  const posAtRef = useRef(0);
  const hudTimeRef = useRef<HTMLSpanElement | null>(null);
  const hudProgressApiRef = useRef<{ sync: (sec: number) => void } | null>(null);
  const hudDiscreteKey = useRef('');
  const [tracks, setTracks] = useState<readonly MediaTrack[]>([]);
  const [menu, setMenu] = useState<MenuKind | null>(null);
  const [visible, setVisible] = useState(true);
  /** 挂载探针：脚本已 import 但 React 渲染抛错时，验收能一眼分辨（v4.2.5） */
  useEffect(() => { (window as unknown as { __hudMount?: number }).__hudMount = 1; }, []);
  /** 切画质失败时的白话提示（画在菜单里，不弹系统框） */
  const [qualityError, setQualityError] = useState('');
  /** v3.3.0：画面增强配置（补帧/锐化/超分/去色带/色彩/HDR） */
  const [fxState, setFxState] = useState<FxSettings | null>(null);
  /** v3.3.0：实时帧率白话文案（"片源 24 → 显示 60（补帧已开）· 丢帧 0"） */
  const [fxFps, setFxFps] = useState('');
  /** v4.0.0：帧率全量信息（状态卡要读原片/输出/+X 帧/实际引擎） */
  const [fxInfo, setFxInfo] = useState<FxFpsInfo | null>(null);
  /** v4.0.0：硬件与可用引擎（引擎切换行） */
  const [fxHw, setFxHw] = useState<FxHardwareInfo | null>(null);
  /** v4.0.0：正在应用的项（底部提示） */
  const [fxBusy, setFxBusy] = useState('');
  /** v4.0.0：按住对比原画 */
  const [fxComparing, setFxComparing] = useState(false);
  const fxSavedRef = useRef<Partial<FxSettings> | null>(null);
  /** v3.6.1：增强设置的失败提示（不再静默吞异常） */
  const [fxError, setFxError] = useState('');
  /**
   * **中央瞬态「播放/暂停」图标**（v3.3.0）。
   *
   * `paused` 是"点完之后应该显示什么"（暂停图标 or 播放图标），
   * 由主进程 `onTogglePauseVisual` 推送；`on` 控制淡入淡出。
   * 450ms 后自动淡出，**pointerEvents: none** 所以不拦任何点击。
   */
  const [flash, setFlash] = useState<{ paused: boolean; on: boolean } | null>(null);
  const flashTimers = useRef<number[]>([]);
  /** 直播态（全屏控制条用；点播时为 null） */
  const [live, setLive] = useState<LivePlayMeta | null>(null);
  const menuAnchor = useRef<HTMLDivElement | null>(null);
  /**
   * **菜单锚点**（v3.6.0）：主窗口点底栏按钮时随请求一起传进来。
   * 全零 = 没有锚点（HUD 内部自己点开的菜单），退回默认右侧贴边。
   */
  const [anchor, setAnchor] = useState<{ left: number; top: number; width: number; height: number } | null>(null);

  /* ---------------- 初始化 ---------------- */
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        /**
         * **挂载即拉一次权威全屏/可见态**（v4.2.5）。
         *
         * 只靠 `evt:fullscreen` / `evt:hudVisible` 不够：HUD 是在全屏那一瞬
         * 才创建/加载的，事件可能早于 preload 订阅而丢失，此后没人再发 ——
         * 真机表现就是「进了全屏，控制条再也不出来」。拉取与事件丢失无关。
         */
        const f = await window.hud.fullscreen();
        if (alive && f) {
          setVisible(!!f.hudVisible);
          setFsState({ fullscreen: !!f.fullscreen, menuOpen: !!f.menuOpen });
        }
      } catch { /* 主进程还没就绪 */ }
      try {
        const s = await window.hud.snapshot();
        if (!alive) return;
        setSnap(s);
        if (s.state) { posRef.current = s.state.positionSec; posAtRef.current = performance.now(); }
        setState(s.state);
        setTracks(s.tracks);
        setLive(s.live ?? null);
      } catch { /* 主进程还没就绪 */ }
    })();
    return () => { alive = false; };
  }, []);

  /* ---------------- v3.3.0：画面增强配置 + 实时帧率 ---------------- */
  /**
   * **本地改动的"新鲜期"内，禁止 2 秒轮询回写 `fxState`**（v3.5.1）。
   *
   * 真机缺陷：用户点「关补帧」，`applyFx` 乐观翻转 → `fxSet` 在 mpv 那边
   * 要等几百毫秒（4K 时更久）→ 这期间 2 秒轮询恰好回来一次，把刚翻过的
   * 开关**弹回旧值**。用户看到的就是"点了没用 / 又自己开了"。
   *
   * 用一个时间戳做防覆盖锁：本地改动后 3 秒内，轮询**不写** `fxState`
   * （只更新帧率文案），3 秒后恢复正常同步。
   */
  const fxLocalEditAt = useRef(0);
  /**
   * **按需轮询（v4.2.0）**：只有 `visible && menu === 'enhance'` 才跑 1000ms 定时器。
   *
   * 旧实现是挂载即 `setInterval(1000)` 永不停 —— 而 HUD 在窗口态常年隐藏
   * （`show:false`），等于让一个看不见的渲染进程每秒敲两次 `fx:get` + `fx:fps`
   * 去问 mpv。真机待机时这两个 IPC 就是白白唤醒 mpv 主线程。
   *
   * 现在：
   *   · HUD 隐藏 → 定时器停（`evt:state` 也不再发给它，见 ipc.ts 的 `both()`）；
   *   · 增强菜单关着 → 定时器停（用户看不到帧率读数，没必要采）；
   *   · 一旦可见且菜单打开 → 立刻补一次，然后 1Hz 跟进。
   * 非帧率的静态信息（`fxHardware` / `fxGet`）仍在挂载时各取一次。
   */
  useEffect(() => {
    let alive = true;
    /** 静态信息：挂载取一次就够 */
    void window.hud.fxHardware().then((h) => { if (alive) setFxHw(h); }).catch(() => { /* 按核显处理 */ });
    void window.hud.fxGet().then((s) => { if (alive && s) setFxState(s); }).catch(() => { /* */ });
    return () => { alive = false; };
  }, []);
  useEffect(() => {
    /**
     * 只有"看得见 + 正开着增强菜单"才需要实时帧率。
     * 其余情况一条 IPC 都不发（这是 v4.2.0 的硬指标之一：隐藏态 fx:fps 调用 = 0）。
     */
    if (!visible || menu !== 'enhance') return;
    let alive = true;
    const tick = async (): Promise<void> => {
      try {
        const [s, f] = await Promise.all([
          window.hud.fxGet().catch(() => null),
          window.hud.fxFps().catch(() => null),
        ]);
        if (!alive) return;
        /** 本地刚改过就别拿远端旧值覆盖（3 秒新鲜期） */
        const fresh = Date.now() - fxLocalEditAt.current < 3000;
        if (s && !fresh) setFxState(s);
        if (f) { setFxFps(f.text); setFxInfo(f); }
      } catch { /* */ }
    };
    /** 菜单刚打开：立刻补一次，别让用户等满 1 秒 */
    void tick();
    const t = window.setInterval(() => { void tick(); }, 1000);
    return () => { alive = false; window.clearInterval(t); };
  }, [visible, menu]);

  /** 增强项热应用：0ms 本地翻转（乐观）+ IPC 后台跑 */
  const applyFx = (patch: Partial<FxSettings>, label = ''): void => {
    /** 打上"刚改过"的时间戳，挡住轮询回写（保持 3 秒窗口，见下方 tick） */
    fxLocalEditAt.current = Date.now();
    setFxBusy(label);
    setFxState((old) => (old ? { ...old, ...patch } : old));
    void window.hud.fxSet(patch).then((r) => {
      if (r && r.settings) {
        /**
         * ⚠ **不在这里 `setFxState(r.settings)`**（v3.8.1）。
         *
         * `fx:set` 是"合并最新 + 立刻返回"，返回的 `settings` 是主进程此刻的
         * 配置；快速连点时它可能还是上一版（worker 还没跑完）——
         * 拿它覆盖就会把刚点亮的胶囊又灭掉，用户看到"点了没反应"。
         * 真正被改写（4K 硬保护 / 熔断降级）时主进程会推 `evt:fx`，
         * 那条通道才写权威值（见下方 `onFx`）。
         */
        /**
         * **逐条报失败**（v3.6.1）。
         *
         * 旧实现把 `applied` / `failed` 全丢了：mpv 拒写某个属性时
         * 界面照样显示"已生效"，用户以为设置了但画面没变。
         * 现在把失败项写进面板提示，不再静默。
         */
        const bad = r.failed ?? [];
        if (bad.length) {
          setFxError(`有 ${bad.length} 项没生效：${bad.map((f) => f.name).join(' / ')}`);
        } else {
          setFxError('');
        }
      }
    }).catch((e) => {
      /**
       * ⚠ **不许再用 `.catch(() => {})`**（v3.6.1）。
       * HUD preload 未就绪 / IPC 通道被拒时，静默 catch 会让按钮"点了没反应"
       * 而控制台一片安静 —— 这正是用户报的"点了半天点不动"里最难查的一类。
       */
      const msg = e instanceof Error ? e.message : String(e);
      setFxError(`设置没送出去：${msg}`);
      console.warn('[hud] fxSet 失败：', msg);
    }).finally(() => { setFxBusy(''); });
  };

  /** **按住对比原画**（v4.0.0：与窗口态面板同一套行为，原值现取主进程） */
  const startCompare = (): void => {
    if (fxComparing) return;
    void (async () => {
      let base = fxState;
      try { base = await window.hud.fxGet(); } catch { /* 取不到就用本地态 */ }
      if (!base) return;
      fxSavedRef.current = {
        sharpen: base.sharpen, colorStyle: base.colorStyle, scaleQuality: base.scaleQuality,
        deband: base.deband, smoothMotion: base.smoothMotion,
      };
      setFxComparing(true);
      try {
        await window.hud.fxSet({
          sharpen: 'off', colorStyle: 'natural', scaleQuality: 'eco',
          deband: false, smoothMotion: 'off',
        });
      } catch { /* 对比失败就当没按 */ }
    })();
  };

  const endCompare = (): void => {
    if (!fxComparing) return;
    setFxComparing(false);
    const saved = fxSavedRef.current;
    fxSavedRef.current = null;
    if (!saved) return;
    void window.hud.fxSet(saved).catch(() => { /* 恢复失败由轮询兜底 */ });
  };

  /* ---------------- 事件 ---------------- */
  useEffect(() => {
    const offState = window.hud.onState((s) => {
      const p = Number(s && s.positionSec);
      if (Number.isFinite(p) && p >= 0) { posRef.current = p; posAtRef.current = performance.now(); }
      const key = JSON.stringify([
        s.playing, s.paused, s.ready, s.durationSec, s.volume, s.muted, s.speed, s.width, s.height,
      ]);
      if (key === hudDiscreteKey.current) {
        if (!s.playing || s.paused) hudProgressApiRef.current?.sync(posRef.current);
        return;
      }
      hudDiscreteKey.current = key;
      setState(s);
    });
    const offFs = window.hud.onFullscreen((f) => {
      setVisible(f.hudVisible);
      /** 独立兜底：snap 还没回来也不能丢全屏信号（v4.0.3） */
      setFsState({ fullscreen: f.fullscreen, menuOpen: f.menuOpen });
      setSnap((old) => (old ? { ...old, fullscreen: f.fullscreen, menuOpen: f.menuOpen } : old));
      /**
       * 收到全屏信号但还没有快照 → 立刻补拉一次。否则轨道/片名/画质档
       * 会一直空着，全屏控制条看起来"少了一半信息"。
       */
      if (f.fullscreen && !snap) {
        void window.hud.snapshot().then((s) => {
          if (!s) return;
          setSnap(s);
          if (s.state) { posRef.current = s.state.positionSec; posAtRef.current = performance.now(); }
        setState(s.state);
          setTracks(s.tracks);
          setLive(s.live ?? null);
        }).catch(() => { /* 主进程还没就绪 */ });
      }
    });
    const offVis = window.hud.onHudVisible((v) => {
      setVisible(v);
      /**
       * **亮起来时重拉权威全屏态**（v4.2.5）：HUD 创建与全屏信号并发时，
       * `evt:fullscreen` 可能早于订阅而丢失，只信旧快照会让 `isFullscreen`
       * 永远为 false —— 命中层在，但单击/双击被 `enabled=false` 丢掉。
       */
      if (v) {
        void window.hud.fullscreen().then((f) => {
          if (f) setFsState({ fullscreen: !!f.fullscreen, menuOpen: !!f.menuOpen });
        }).catch(() => { /* 主进程忙 */ });
      }
    });
    // 主窗口控制条点了菜单按钮 → 这里弹菜单
    const offOpen = window.hud.onOpenMenu((r) => {
      setAnchor(r.anchorDip && r.anchorDip.width > 0 ? r.anchorDip : null);
      setMenu(r.kind);
    });
    const offClose = window.hud.onCloseMenu(() => { setMenu(null); setAnchor(null); });
    // 补一份完整快照（轨道列表只在快照里）
    const offSnap = window.hud.onSnapshot((s) => {
      setSnap(s);
      setState(s.state);
      setTracks(s.tracks);
      setLive(s.live ?? null);
    });
    /**
     * **转码档异步补拉完成**（v3.3.0）：`file/download` 成功后主进程
     * 后台去拿 `file/v2/play` 的 4K/1080P/720P 档，拿到就推一条这个。
     * 不接的话：全屏画质菜单永远只有「原画」一项（用户核心抱怨）。
     */
    const offQ = window.hud.onQuarkQuality((u) => {
      setSnap((old) => (old && old.quark
        ? { ...old, quark: { ...old.quark, qualities: u.qualities, selectedQuality: u.selectedQuality } }
        : old));
    });
    /**
     * **主进程改写配置 → 立刻采纳**（v3.8.1）。
     *
     * 熔断降档、4K 硬保护把 `cpu-mci` 改成 `gpu-smooth`，都会推这条。
     * 这是权威值，必须无条件覆盖本地乐观态 + 解开防回写锁。
     */
    const offFx = window.hud.onFx((s) => {
      fxLocalEditAt.current = 0;
      setFxState(s);
    });
    return () => { offState(); offFs(); offVis(); offOpen(); offClose(); offSnap(); offQ(); offFx(); };
  }, []);

  /**
   * **夸克画质档兜底自愈**（v3.8.0）。
   *
   * 真机构成的偶发：HUD 全屏那一刻主进程的 `quark.playMeta()` 还没就绪
   * （转码档探测是异步的），快照里 `quark` 缺失 → 底栏画质按钮显示
   * 「画质·单档」，而菜单里明明有 5 档。用户看到的就是"偶尔显示单档"。
   *
   * 这里在可见且**还没拿到夸克档**时主动补拉一次完整快照，
   * 拉到就合并（不覆盖其它字段）。
   */
  useEffect(() => {
    if (!visible) return;
    if (snap?.quark) return;
    if (live) return;               // 直播走自己的轮询
    if (!state?.ready) return;      // 没在播不用拉
    let alive = true;
    void (async () => {
      try {
        const s = await window.hud.snapshot();
        if (alive && s?.quark) {
          setSnap((old) => (old ? { ...old, quark: s.quark } : s));
        }
      } catch { /* 拉不到就算了，下次可见再试 */ }
    })();
    return () => { alive = false; };
  }, [visible, snap?.quark, state?.ready, live]);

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
  const isFullscreen = fsState?.fullscreen ?? snap?.fullscreen ?? false;

  /**
   * **点画面 → 暂停/播放**（v3.3.0）。
   *
   * 只在全屏态接管：窗口态的画面区由 mpv 自己的 `MBTN_LEFT` 处理，
   * HUD 此时只承载菜单（`isFullscreen === false` 时命中层不该抢事件）。
   */
  const hitClicks = useHitLayerClicks(isFullscreen && !menu);

  /**
   * 每当 `state.paused` 真的变了（无论来自点画面、空格、还是底栏按钮），
   * 都浮一次中央图标 —— 用户要求"每次切换播放/暂停都有视觉反馈"。
   */
  useEffect(() => {
    if (!isFullscreen) return;
    const paused = !!state?.paused;
    setFlash({ paused, on: true });
    const t1 = window.setTimeout(() => setFlash((f) => (f ? { ...f, on: false } : f)), 320);
    const t2 = window.setTimeout(() => setFlash(null), 520);
    flashTimers.current.push(t1, t2);
    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state?.paused, isFullscreen]);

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
      if (k === 'ArrowLeft') { e.preventDefault(); void window.hud.seekBy(-10); return; }
      if (k === 'ArrowRight') { e.preventDefault(); void window.hud.seekBy(10); return; }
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

  /* ============================================================
     v4.2.0 字幕菜单状态（全屏态）
     ============================================================ */
  const [subSearchOpen, setSubSearchOpen] = useState(false);
  const [subKeyword, setSubKeyword] = useState('');
  const [subSearching, setSubSearching] = useState(false);
  const [subResults, setSubResults] = useState<readonly SubtitleCandidate[]>([]);
  const [subSearchMsg, setSubSearchMsg] = useState('');
  const [subMountingId, setSubMountingId] = useState('');
  const [subDelay, setSubDelay] = useState(0);
  const [subLastLabel, setSubLastLabel] = useState('');
  /** 英文原声兜底说明（v4.2.2）：非空时结果列表上方挂醒目提示 */
  const [subFallback, setSubFallback] = useState('');

  /**
   * 打开字幕菜单时把**关键词预填成片名**、把延迟读回来。
   *
   * 预填很关键：用户点「🔍 在线搜字幕」时最想搜的就是"正在看的这部"，
   * 让他自己再打一遍片名是多余的一步。`snap.title` 是主进程给的当前片名
   * （夸克是文件名，本地是文件名），交给主进程的 `cleanKeyword` 去洗。
   */
  useEffect(() => {
    if (menu !== 'subtitle') {
      /** 菜单关了 / 换别的菜单 → 立刻把 HUD 恢复成"点了不夺焦点"（v4.2.1） */
      if (!menu) void window.hud.hudTypingFocus(false).catch(() => { /* */ });
      return;
    }
    let alive = true;
    void window.hud.subtitleState()
      .then((s) => { if (alive) { setSubDelay(s.delaySec); setSubLastLabel(s.lastLabel); } })
      .catch(() => { /* 读不到就保持 0 */ });
    return () => { alive = false; };
  }, [menu]);

  /** 卸载（HUD 隐藏/销毁）时也要把可聚焦态收回去，避免残留抢焦点 */
  useEffect(() => () => { void window.hud.hudTypingFocus(false).catch(() => { /* */ }); }, []);

  const runSubSearch = async (): Promise<void> => {
    let kw = subKeyword.trim() || (snap?.title ?? '').trim();
    /**
     * **快照没回来也要能搜**（v4.2.5）：HUD 刚建/事件丢失时 `snap` 可能为 null，
     * 旧实现直接报「先填一个片名」—— 用户点了一键搜却什么都没发生。
     * 这里现拉一次快照，拿到片名再搜。
     */
    if (!kw) {
      try { kw = String((await window.hud.snapshot())?.title ?? '').trim(); } catch { /* 主进程忙 */ }
    }
    if (!kw) { setSubSearchMsg('先填一个片名'); return; }
    if (!subKeyword.trim()) setSubKeyword(kw);
    setSubSearching(true);
    setSubSearchMsg('');
    try {
      const r = await window.hud.subtitleSearch(kw);
      setSubResults(r.items);
      setSubFallback(String(r.fallbackNote || ''));
      if (r.offlineBlocked) {
        setSubSearchMsg('离线模式（STARBASE_OFFLINE=1）下不能联网搜字幕');
      } else if (!r.items.length) {
        const why = r.stats.find((s) => s.error)?.error ?? '没有搜到可用字幕，换个片名再试';
        setSubSearchMsg(why);
      } else {
        /** v4.2.1：降级到英文原声时界面必须说清楚，否则用户以为拿到的是中文 */
        const note = r.fallbackNote ? ` · ${r.fallbackNote}` : '';
        setSubSearchMsg(`「${r.query}」命中 ${r.items.length} 条${note}`);
      }
    } catch (e) {
      setSubSearchMsg(e instanceof Error ? e.message : '搜索失败');
    } finally { setSubSearching(false); }
  };

  const mountSub = async (c: SubtitleCandidate): Promise<void> => {
    setSubMountingId(c.id);
    setSubSearchMsg('');
    try {
      const r = await window.hud.subtitleMountOnline(c.id);
      if (!r.ok) { setSubSearchMsg(r.error.message); return; }
      setSubDelay(r.data.delaySec);
      setSubLastLabel(`在线 · ${c.lang} ${c.format}`);
      setSubSearchMsg('已挂载并选中');
      /** 轨道列表由主进程重推：这里重拉一次快照即可（不行就等 evt:state 后再开菜单） */
      setMenu(null);
    } catch (e) {
      setSubSearchMsg(e instanceof Error ? e.message : '挂载失败');
    } finally { setSubMountingId(''); }
  };

  const pickLocalSubtitle = async (): Promise<void> => {
    setSubSearchMsg('');
    try {
      const r = await window.hud.subtitlePickLocal(snap?.title ?? '');
      if (!r.ok) { setSubSearchMsg(r.error.message); return; }
      setSubDelay(r.data.delaySec);
      setSubLastLabel(`本地 · ${r.data.ext}${r.data.converted ? `（${r.data.encoding}→UTF-8）` : ''}`);
      setMenu(null);
    } catch (e) {
      setSubSearchMsg(e instanceof Error ? e.message : '加载失败');
    }
  };

  const adjustSubDelay = async (delta: number): Promise<void> => {
    try {
      const r = await window.hud.subtitleSetDelay(subDelay + delta);
      if (r.ok) setSubDelay(r.data);
    } catch { /* 延迟调不了不影响播放 */ }
  };

  /** 夸克画质档（只有通过夸克播放时才有；本地视频为空 → 退回 mpv 内部视频轨） */
  const quarkQualityList = snap?.quark?.qualities ?? [];

  /**
   * **当前画质档的按钮文案**（v3.7.2）。
   *
   * 旧实现只看 `videoTracks.length > 1` —— 夸克播放时 mpv 只有一条视频轨，
   * 于是底栏永远显示「画质·单档」，哪怕画质菜单里明明列着
   * 原画 / 4K / 超清 / 高清 / 流畅 五档（真机截图实锤）。
   *
   * 现在与窗口态 `PlayerStage` 同口径：
   *  ① 有夸克档位 → 直接显示**当前真实档位名**（「原画（会员直链）」→「原画」）；
   *  ② 非夸克且多轨 → 「画质」；
   *  ③ 非夸克且单轨 → 「画质·单档」。
   */
  const quarkQualityLabel = (() => {
    if (!quarkQualityList.length) return '';
    const sel = snap?.quark?.selectedQuality ?? 'original';
    const hit = quarkQualityList.find((q) => q.id === sel);
    if (!hit) return '原画';
    /** 「原画（会员直链）」太长，底栏只留「原画」 */
    return hit.label.replace(/（.*?）/g, '');
  })();
  const qualityBtnText = quarkQualityLabel
    ? quarkQualityLabel
    : (videoTracks.length > 1 ? '画质' : '画质·单档');

  /**
   * **增强按钮的小蓝点**（v3.7.2）。
   * 旧实现把「·补帧」拼进按钮文字，宽度一跳一跳、还跟窗口态不一致；
   * 现在与 `PlayerStage` 一样：文字固定「增强」，开着补帧或锐化时挂一颗点。
   */
  const fxActive = !!(fxState && (fxState.smoothMotion !== 'off' || fxState.sharpen !== 'off'));

  /** 画质菜单底部那行缓存/缓冲说明 */
  const quarkNote = (() => {
    const q = snap?.quark;
    if (!q) return '';
    const cap = q.cacheMaxBytes > 0 ? fmtBytes(q.cacheMaxBytes) : '—';
    const speed = q.speedBps > 0 ? `${fmtBytes(q.speedBps)}/s` : '—';
    const hit = q.servedBytes > 0 ? `${Math.round((q.hitBytes / q.servedBytes) * 100)}%` : '—';
    /**
     * **真实上游路数**（v3.3.0）：显示**有效并发上限**而不是"此刻在飞几条"。
     *
     * 原来写 `q.inflight` —— 那一瞬间可能只有 1 路在飞（预读间隙），
     * 用户看到「上游 1 路」就以为并发没生效。现在明确给「上游 4 路」，
     * 限流降级时如实标出「上游 2 路 · 限流中」。
     */
    const lanes = q.upstreamLanes > 0 ? q.upstreamLanes : q.inflight;
    const laneText = q.throttled ? `上游 ${lanes} 路 · 限流降速中` : `上游 ${lanes} 路`;
    return `本地缓存 ${fmtBytes(q.cacheBytes)} / ${cap} · 速度 ${speed} · 缓存命中 ${hit} · ${laneText}`;
  })();

  const openMenu = (kind: MenuKind): void => {
    /**
     * HUD 里自己点开（全屏控制条）时没有主窗口传来的锚点，
     * 就用**该按钮自身的矩形**当锚点 —— 同样能对齐到按钮上方。
     */
    const btn = document.activeElement as HTMLElement | null;
    const r = btn && btn !== document.body ? btn.getBoundingClientRect() : null;
    setAnchor(r && r.width > 0
      ? { left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) }
      : null);
    setMenu((cur) => (cur === kind ? null : kind));
  };

  /**
   * **菜单定位**（v3.6.0）：按锚点横向居中于被点按钮，
   * 并夹在舞台左右安全边界内（算法在 `shared/hud-menu-anchor.ts`，可单测）。
   *
   * ⚠ **必须用菜单实测宽度**（`menuEl.offsetWidth`）：画质菜单带缓存说明行时
   * 实际 232px，按 220 估算会把菜单整体往左推，真机量到偏 154px。
   * 首帧还没量到宽度时先用估算值，等 `useLayoutEffect` 量完再校正一次。
   */
  const menuEl = useRef<HTMLDivElement | null>(null);
  const [menuW, setMenuW] = useState(0);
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
        <div
          className="hud-top"
          data-menu-keep="1"
          style={{ display: 'flex', alignItems: 'center', gap: 12 }}
          /** 直播控制条同样要拦冒泡（v3.7.2）—— 命中层会把点击当"点画面" */
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
        >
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
        <div
          className="hud-bottom"
          data-open={menu !== null}
          data-menu-keep="1"
          /** 直播底栏同样吃掉冒泡（v3.7.2） */
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          <div className="hud-bar" ref={menuAnchor} data-menu-keep="1">
            <button className="hud-btn" onClick={() => void stepLive(-1)} title="上一台">◀ 上一台</button>
            <button className="hud-btn" onClick={() => void stepLive(1)} title="下一台">下一台 ▶</button>

            <span className="hud-time">{live.kind === 'cctv' ? '央视直播' : live.kind === 'satellite' ? '精选卫视' : '自定义源'}</span>

            <div style={{ flex: 1 }} />

            {/* 音量（0~100 直接传，主进程负责转成 0~1）—— SVG 喇叭，与点播底栏同款 */}
            <button
              className="hud-btn hud-btn--icon"
              data-role="hud-live-mute"
              disabled
              title="直播静音由音量拉到 0 实现"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none"
                stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                <path d="M11 5L6.5 9H3v6h3.5L11 19z" />
                {live.volume === 0 ? (
                  <path d="M16 9.5l5 5M21 9.5l-5 5" />
                ) : (
                  <>
                    <path d="M15.5 8.8a4.5 4.5 0 0 1 0 6.4" />
                    <path d="M18.4 6.4a8.5 8.5 0 0 1 0 11.2" />
                  </>
                )}
              </svg>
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

        {/* 画质菜单（直播版：带锁标记 + 登录解锁入口；位置同样走 anchorDip） */}
        {menu === 'quality' ? (
          <div
            className="hud-menu"
            data-fs={isFullscreen}
            data-role="hud-menu"
            data-menu-keep="1"
            style={menuStyle}
            /** 直播画质菜单也吃掉冒泡（v3.7.2） */
            onClick={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
          >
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

  /* ---- 画面增强状态卡（v4.0.0：与窗口态 EnhancePanel 同一口径） ---- */
  const fSrc = fxInfo?.sourceFps ?? 0;
  const fOut = fxInfo?.outputFps ?? 0;
  const fDlt = fxInfo?.deltaFrames ?? 0;
  const fDrp = fxInfo?.droppedFrames ?? 0;
  const fxRealSmooth = !!fxInfo && fxInfo.smoothMotion && fDlt >= 2;
  /**
   * **「补帧已开、但首帧率还没采出来」**（v4.2.1，与窗口态 EnhancePanel 同口径）。
   *
   * `estimated-vf-fps` 要等 mpv 真出几帧才有值，那一两秒里 `dlt` 恒为 0。
   * 旧实现会落到"GPU 防抖平滑（不新增帧数）"分支 —— 用户点了补帧却看到
   * "不新增帧数"，以为功能坏了（真机截图）。
   */
  const fxEngineIsReal = fxInfo?.engine === 'rife' || fxInfo?.engine === 'cpu-mci';
  const fxWarmingUp = !!fxState && fxState.smoothMotion !== 'off' && fxEngineIsReal && !fxRealSmooth && fDlt < 2;
  const fxLightMode = !!fxState && fxState.smoothMotion !== 'off' && !fxRealSmooth && !fxWarmingUp;
  let fxDot = '#7b848f';
  let fxLine1 = fSrc > 0
    ? `未开启 · 原片 ${fSrc.toFixed(1)} fps · 丢帧 ${Math.round(fDrp)}`
    : '未开启 · 起播后显示实时帧率';
  if (fxInfo?.downgradeReason) {
    fxDot = '#ffc45e';
    fxLine1 = `已保护降级 · ${fxInfo.downgradeReason}`;
  } else if (fxRealSmooth) {
    fxDot = '#3ddc84';
    fxLine1 = `真补帧生效 · ${fSrc.toFixed(1)} → ${fOut.toFixed(1)} fps (+${Math.round(fDlt)}) · 丢帧 ${Math.round(fDrp)}`;
  } else if (fxWarmingUp) {
    fxDot = '#5b9cff';
    const what = fxInfo?.engine === 'cpu-mci' ? 'CPU 补帧' : '显卡 AI 补帧';
    fxLine1 = fSrc > 0
      ? `正在启动${what}（采样中）… · 原片 ${fSrc.toFixed(1)} fps`
      : `正在启动${what}（采样中）…`;
  } else if (fxLightMode) {
    fxDot = '#5b9cff';
    fxLine1 = fSrc > 0
      ? `GPU 防抖平滑 · 原片 ${fSrc.toFixed(1)} fps（不新增帧数）· 丢帧 ${Math.round(fDrp)}`
      : 'GPU 防抖平滑（不新增帧数）· 起播后显示帧率';
  }
  const fxEngineText = fxInfo?.engineLabel
    || (fxState && fxState.smoothMotion !== 'off'
      ? (HUD_ENGINE_LABELS[fxState.engine] ?? fxState.engine)
      : '未启用');
  const fxHwText = fxHw ? `${shortGpuName(fxHw.gpuName)}（${tierLabel(fxHw.tier)}）` : '检测中…';

  return (
    <div
      style={{ position: 'absolute', inset: 0, background: HIT_BG }}
      data-role="hud-hit-layer"
      /**
       * **菜单开着时，点透明背景 0ms 秒关**（v3.6.0）。
       *
       * 用一个独立的捕获阶段 pointerdown：比 click 更早，用户感觉是"按下就没了"。
       * 菜单本体与底栏控制条都带 `data-menu-keep`，点在它们上面不关。
       */
      onPointerDownCapture={(e) => {
        if (!menu) return;
        const t = e.target as HTMLElement | null;
        if (t && t.closest('[data-menu-keep]')) return;
        setMenu(null);
        setAnchor(null);
        void window.hud.closeMenus();
      }}
      onClick={hitClicks.onClick}
      onDoubleClick={hitClicks.onDoubleClick}
    >
      {/* ---------- 中央瞬态「播放/暂停」图标（v3.3.0，450ms 自动淡出，不拦点击） ---------- */}
      {flash ? (
        <div
          data-role="hud-pause-flash"
          style={{
            position: 'absolute', inset: 0, display: 'grid', placeItems: 'center',
            pointerEvents: 'none',
          }}
        >
          <div style={{
            width: 84, height: 84, borderRadius: 42,
            display: 'grid', placeItems: 'center',
            background: 'rgba(12,14,18,.62)',
            border: '1px solid rgba(255,255,255,.16)',
            boxShadow: '0 10px 40px rgba(0,0,0,.45)',
            color: '#fff', fontSize: 34, lineHeight: 1,
            opacity: flash.on ? 1 : 0,
            transform: flash.on ? 'scale(1)' : 'scale(.86)',
            transition: 'opacity .18s ease, transform .18s ease',
          }}>
            {flash.paused ? '❚❚' : '▶'}
          </div>
        </div>
      ) : null}

      {/* ---------- 顶部：片名 + 退出全屏（仅全屏态） ---------- */}
      {isFullscreen ? (
        <div
          className="hud-top"
          data-menu-keep="1"
          style={{ display: 'flex', alignItems: 'center', gap: 12 }}
          /**
           * **控制条自己吃掉冒泡**（v3.7.2）：命中层上挂着
           * `onClick → sbxClick()`（点画面暂停），不拦的话点「退出全屏」
           * 会顺带把视频暂停一次。
           */
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
        >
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
        <div
          className="hud-bottom"
          data-open={menu !== null}
          data-menu-keep="1"
          /** 底部控制条整块吃掉冒泡（v3.7.2）—— 点进度条/按钮都不许暂停 */
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
        >
        {/*
          **进度条**（v3.2.0 与窗口态同步升级）。
          HUD 是独立渲染进程、独立样式表，无法复用 `ProgressBar.tsx` 的
          Tailwind 类，所以这里内联同一套交互：20px 热区 + PointerCapture
          实时拖动 + 悬停时间气泡 + 松手前不回弹。
        */}
        <HudProgress
          positionSec={pos}
          positionRef={posRef}
          positionAtRef={posAtRef}
          playing={!!state?.playing}
          paused={!!state?.paused}
          speed={state?.speed ?? 1}
          timeRef={hudTimeRef}
          apiRef={hudProgressApiRef}
          durationSec={dur}
          onSeek={(sec) => void window.hud.seek(sec)}
        />

        <div className="hud-bar" ref={menuAnchor} data-menu-keep="1">
          {/*
            **左组：与窗口态底栏同款的 SVG 图标键**（v3.7.2）。
            旧版是 `▶` / `❚❚` / `−5s` / `+5s` 这类文字符号 —— 全屏和窗口
            两套观感完全割裂，且 ±5s 与窗口态 ±10s 不一致。
          */}
          <button
            className="hud-btn hud-btn--icon"
            data-role="hud-play-pause"
            onClick={() => void window.hud.togglePause()}
            title="播放/暂停 (Space)"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
              {state?.paused ? <path d="M8 5l11 7-11 7z" /> : <path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" />}
            </svg>
          </button>
          <button
            className="hud-btn hud-btn--icon"
            data-role="hud-seek-back"
            onClick={() => void window.hud.seekBy(-10)}
            title="后退 10 秒 (←)"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none"
              stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
              <path d="M11 12a7 7 0 1 0 2.1-5" />
              <path d="M11 4.5V9h-4.5" />
            </svg>
            <span style={{ fontSize: 10 }}>10</span>
          </button>
          <button
            className="hud-btn hud-btn--icon"
            data-role="hud-seek-fwd"
            onClick={() => void window.hud.seekBy(10)}
            title="前进 10 秒 (→)"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none"
              stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
              <path d="M13 12a7 7 0 1 1-2.1-5" />
              <path d="M13 4.5V9h4.5" />
            </svg>
            <span style={{ fontSize: 10 }}>10</span>
          </button>
          <span className="hud-time" ref={hudTimeRef}>{fmt(pos)} / {dur > 0 ? fmt(dur) : '--:--'}</span>

          <div style={{ flex: 1 }} />

          {/* 音量：与窗口态同款精致喇叭 SVG（不再用 emoji） */}
          <button
            className="hud-btn hud-btn--icon"
            data-role="hud-mute"
            data-muted={!!(state?.muted || (state?.volume ?? 100) === 0)}
            onClick={() => void window.hud.setMuted(!(state?.muted ?? false))}
            title={state?.muted ? '取消静音 (M)' : '静音 (M)'}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none"
              stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
              <path d="M11 5L6.5 9H3v6h3.5L11 19z" />
              {state?.muted ? (
                <path d="M16 9.5l5 5M21 9.5l-5 5" />
              ) : (
                <>
                  <path d="M15.5 8.8a4.5 4.5 0 0 1 0 6.4" />
                  <path d="M18.4 6.4a8.5 8.5 0 0 1 0 11.2" />
                </>
              )}
            </svg>
          </button>
          <input
            className="hud-vol"
            type="range" min={0} max={100} step={1}
            value={state?.volume ?? 100}
            onChange={(e) => void window.hud.setVolume(mkVolume(Number(e.target.value)))}
            aria-label="音量"
          />

          {/* 倍速 / 画质 / 增强 / 音轨 / 字幕 */}
          <button
            className="hud-btn"
            data-role="hud-speed-btn"
            data-on={menu === 'speed'}
            onClick={() => openMenu('speed')}
            title="倍速"
          >
            {fmtSpeed(state?.speed ?? 1)}
          </button>
          <button
            className="hud-btn"
            data-role="hud-quality-btn"
            data-on={menu === 'quality'}
            onClick={() => openMenu('quality')}
            title={quarkQualityLabel
              ? `当前 ${quarkQualityLabel}（共 ${quarkQualityList.length} 档）`
              : '画质'}
          >
            {qualityBtnText}
          </button>
          {/* 画面增强（补帧/锐化/超分/去色带/色彩/HDR）—— 开着时挂小蓝点，不再拼「·补帧」 */}
          <button
            className="hud-btn"
            data-on={menu === 'enhance'}
            data-role="hud-enhance-btn"
            onClick={() => openMenu('enhance')}
            title="画面增强（补帧 / 锐化 / 超分 / 去色带 / 色彩）"
          >
            增强
            {fxActive ? <span className="hud-btn-dot" data-role="hud-enhance-dot" /> : null}
          </button>
          <button
            className="hud-btn"
            data-role="hud-audio-btn"
            data-on={menu === 'audio'}
            onClick={() => openMenu('audio')}
            title="音轨"
          >
            音轨
          </button>
          <button
            className="hud-btn"
            data-role="hud-subtitle-btn"
            data-on={menu === 'subtitle'}
            onClick={() => openMenu('subtitle')}
            title="字幕"
          >
            字幕
          </button>

          <button
            className="hud-btn"
            data-role="hud-exit-fs"
            onClick={() => void window.hud.exitFullscreen()}
            title="退出全屏 (Esc)"
          >
            退出
          </button>
        </div>
        </div>
      ) : null}

      {/* ---------- 菜单 ----------
       * 全屏态贴着底栏浮起；窗口态 HUD 只承载这一个菜单浮层。
       * 两种情况下视频都在它背后继续播（HUD 是透明层，不遮画面）。
       *
       * v3.6.0：位置由 `anchorDip` 决定 —— 对齐到被点的那个底栏按钮
       * 正上方（横向居中于按钮），并夹在舞台左右安全边界内。
       * 之前所有菜单都写死 `right: 18`，点左边「倍速」菜单却跑到最右边。
       */}
      {menu ? (
        <div
          ref={menuEl}
          className="hud-menu"
          data-fs={isFullscreen}
          data-role="hud-menu"
          data-menu-keep="1"
          style={
            /** v4.2.1：字幕菜单固定 360 宽（340 时「加载本地」会折行） */
            menu === 'subtitle'
              ? { ...menuStyle, width: 360, minWidth: 360, maxWidth: 'calc(100vw - 24px)' }
              : menuStyle
          }
          /** 菜单本体吃掉冒泡（v3.7.2）—— 点菜单项不许暂停 */
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          {menu === 'enhance'
            ? (
              <div
                data-role="hud-enhance-panel"
                /**
                 * **宽度必须自适应 + `border-box`**（v3.6.1 真机）。
                 *
                 * 旧值 `width: 360` 是内容宽度，加上 `padding: 6px 8px` 后
                 * 实际占 376 —— 超过 `.hud-menu` 给它的 360 可用宽度，
                 * 右侧「增强」按钮被裁掉一截、贴着菜单边缘，点不中也点不准。
                 *
                 * 现在：`width` 由容器决定（100%），`box-sizing: border-box`
                 * 让 padding 算在内部；`maxWidth: 100%` 防止窄舞台时溢出。
                 */
                style={{
                  padding: '6px 8px',
                  width: '100%',
                  maxWidth: '100%',
                  boxSizing: 'border-box',
                }}
              >
                <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>画面增强</div>
                {/* ===== 统一状态卡两行（v4.0.0，与窗口态面板同一口径） ===== */}
                <div
                  data-role="fx-status-card"
                  data-state={fxDot === '#3ddc84' ? 'ok' : fxDot === '#5b9cff' ? 'light' : fxDot === '#ffc45e' ? 'warn' : 'off'}
                  style={{
                    background: 'rgba(255,255,255,.06)',
                    border: '1px solid ' + (fxDot === '#7b848f' ? 'rgba(255,255,255,.12)' : fxDot + '55'),
                    borderRadius: 8, padding: '6px 9px', marginBottom: 8,
                    fontSize: 11.5, lineHeight: 1.5,
                  }}
                >
                  <div data-role="fx-status-line1" style={{ display: 'flex', alignItems: 'flex-start', gap: 6 }}>
                    <span
                      data-role="fx-status-dot"
                      aria-hidden="true"
                      style={{
                        flex: '0 0 auto', width: 7, height: 7, borderRadius: 999,
                        marginTop: 5, background: fxDot,
                      }}
                    />
                    <span
                      data-role="fx-status-summary"
                      style={{ fontVariantNumeric: 'tabular-nums', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}
                    >{fxLine1}</span>
                  </div>
                  <div
                    data-role="fx-status-line2"
                    style={{ marginTop: 2, opacity: .78, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}
                  >{`引擎：${fxEngineText} · 硬件：${fxHwText}`}</div>
                </div>
                {/*
                  **不再重复显示帧率行**（v4.0.4）：`fxLine1`（fx-status-line1）
                  里已经完整给了「原片 → 实 X fps（+N 帧 · 引擎）· 丢 N」，
                  这里再挂一行 `data-role="fx-fps"` 纯属重复。
                */}
                {/*
                  **4 档真补帧**（v3.8.0：目标帧率档）。
                  兜底值必须是 `'off'`：状态没读到时默认显示"关"，
                  免得用户一点反而先开了一下（4K 上那一下就够把显卡打爆）。
                */}
                <HudFxRow
                  title="真补帧"
                  hint={SMOOTH_MOTION_HINTS[fxState?.smoothMotion ?? 'off']}
                  options={(['off', 'cinema2x', 'fps60', 'adaptive'] as const).map((k) => ({ k, label: SMOOTH_MOTION_LABELS[k] }))}
                  cur={fxState?.smoothMotion ?? 'off'}
                  onPick={(k) => applyFx({ smoothMotion: k as never }, `补帧·${SMOOTH_MOTION_LABELS[k as 'off']}`)}
                />
                {/* 引擎偏好（v4.0.0）：只列真实可用的引擎；「当前生效」读 fx:fps 的实时值 */}
                <HudFxRow
                  title="引擎"
                  hint={fxInfo?.engineLabel
                    ? `当前生效：${fxInfo.engineLabel}`
                    : (fxState?.smoothMotion === 'off' ? '补帧已关闭' : '自动按显卡能力选择')}
                  options={(['auto', ...((fxHw?.availableEngines ?? ['cpu-mci', 'gpu-smooth']).filter((e) => e !== 'off'))] as FxEngine[])
                    .map((e) => ({ k: e, label: HUD_ENGINE_LABELS[e] ?? e }))}
                  cur={fxState?.engine ?? 'auto'}
                  onPick={(k) => applyFx({ engine: k as never }, `引擎·${HUD_ENGINE_LABELS[k as FxEngine] ?? k}`)}
                />
                {/* 左上角帧率浮标（v3.8.0） */}
                <HudFxRow
                  title="左上角帧率"
                  hint="小角标：`24 → 60 fps (+36)` / `24 fps · 防抖`"
                  options={[{ k: 'off', label: '关' }, { k: 'on', label: '开' }] as const}
                  cur={fxState?.fpsOsd ? 'on' : 'off'}
                  onPick={(k) => applyFx({ fpsOsd: k === 'on' }, k === 'on' ? '开启帧率浮标' : '关闭帧率浮标')}
                />
                <HudFxRow
                  title="清晰度锐化"
                  hint="CAS 着色器，毛发/文字/轮廓清晰度立竿见影"
                  options={(['off', 'light', 'standard', 'strong'] as const).map((k) => ({ k, label: SHARPEN_LABELS[k] }))}
                  cur={fxState?.sharpen ?? 'off'}
                  onPick={(k) => applyFx({ sharpen: k as never }, `锐化·${SHARPEN_LABELS[k as 'off']}`)}
                />
                <HudFxRow
                  title="画质超分"
                  hint={fxState ? SCALE_HINTS[fxState.scaleQuality] : ''}
                  options={(['eco', 'cinema', 'extreme'] as const).map((k) => ({ k, label: SCALE_LABELS[k] }))}
                  cur={fxState?.scaleQuality ?? 'eco'}
                  onPick={(k) => applyFx({ scaleQuality: k as never }, SCALE_LABELS[k as 'eco'])}
                />
                <HudFxRow
                  title="暗部去色带"
                  hint="消除暗场渐变里的块状噪点"
                  options={[{ k: 'off', label: '关' }, { k: 'on', label: '开' }]}
                  cur={fxState?.deband ? 'on' : 'off'}
                  onPick={(k) => applyFx({ deband: k === 'on' }, k === 'on' ? '开启去色带' : '关闭去色带')}
                />
                <HudFxRow
                  title="色彩风格"
                  hint={fxState?.colorStyle === 'warm' ? '色温矩阵 + 高光暖化（R−B 明显上升）' : undefined}
                  options={(['natural', 'vivid', 'warm'] as const).map((k) => ({ k, label: COLOR_LABELS[k] }))}
                  cur={fxState?.colorStyle ?? 'natural'}
                  onPick={(k) => applyFx({ colorStyle: k as never }, COLOR_LABELS[k as 'natural'])}
                />
                <HudFxRow
                  title="HDR 自动防发灰"
                  /* v4.0.4：必须看 hdrAuto 本身，否则关着也显示「生效中」 */
                  hint={!fxState?.hdrAuto
                    ? '已关闭（使用标准色调映射）'
                    : (fxInfo && fxInfo.sourceFps > 0
                      ? '防发灰生效中（tone-mapping=bt.2446a）'
                      : '已开启 · 播 HDR 影片时自动生效')}
                  options={[{ k: 'off', label: '关' }, { k: 'on', label: '开' }]}
                  cur={fxState?.hdrAuto ? 'on' : 'off'}
                  onPick={(k) => applyFx({ hdrAuto: k === 'on' }, k === 'on' ? '开启 HDR 优化' : '关闭 HDR 优化')}
                />
                {/*
                  **失败提示**（v3.6.1）：`applyFx` 不再静默吞异常，
                  mpv 拒写某个属性或 IPC 没通时在这里如实显示。
                */}
                {fxError ? (
                  <div
                    data-role="fx-error"
                    style={{ fontSize: 11, color: '#ffb4a2', marginTop: 4, lineHeight: 1.4 }}
                  >⚠ {fxError}</div>
                ) : null}
                <div
                  style={{
                    display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                    gap: 8, marginTop: 6, paddingTop: 6,
                    borderTop: '1px solid rgba(255,255,255,.08)',
                  }}
                >
                  <span style={{ fontSize: 10.5, opacity: .55, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {fxBusy ? `正在应用「${fxBusy}」…` : (fxComparing ? '原画对比中（松手恢复）' : '改动立刻生效，不用重新起播')}
                  </span>
                  <span style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                    <button
                      className="hud-btn"
                      data-role="fx-compare"
                      style={fxComparing ? { borderColor: '#5b9cff', color: '#5b9cff' } : undefined}
                      onPointerDown={startCompare}
                      onPointerUp={endCompare}
                      onPointerLeave={endCompare}
                      onPointerCancel={endCompare}
                    >按住对比原画</button>
                    <button
                      className="hud-btn"
                      data-role="fx-reset"
                      onClick={() => {
                        /** 恢复默认也要打防覆盖锁，免得 2 秒轮询把刚归零的开关弹回去 */
                        fxLocalEditAt.current = Date.now();
                        setFxBusy('恢复默认');
                        void window.hud.fxReset().then((r) => {
                          if (r && r.settings) {
                            fxLocalEditAt.current = 0;
                            setFxState(r.settings);
                            setFxError('');
                          }
                        }).catch((e) => {
                          const msg = e instanceof Error ? e.message : String(e);
                          setFxError(`恢复默认失败：${msg}`);
                          console.warn('[hud] fxReset 失败：', msg);
                        }).finally(() => { setFxBusy(''); });
                      }}
                    >恢复默认</button>
                  </span>
                </div>
              </div>
            )
            : menu === 'speed'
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
                  /**
                   * **只有真实档位列表，没有「推荐」置顶项**（v3.6.1）。
                   *
                   * v3.6.0 曾在顶部加过一条「切到 超清 流畅档 · 推荐」。用户真机
                   * 手测指出：下面已经把原画/4K/超清/高清/流畅列全了，多出来那条
                   * 既重复又抢注意力。整段逻辑已删除，只留真实档位 + 缓存说明。
                   */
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
                : (
                  /* ============================================================
                     v4.2.0 字幕菜单（全屏态与窗口态 100% 统一）
                     ------------------------------------------------------------
                     四段：
                      ① 已加载字幕轨（内封 + 外挂）与"关闭字幕"
                      ② 快捷操作：在线搜字幕（内嵌紧凑搜索区）/ 加载本地字幕
                      ③ 搜索结果列表（点一下立刻下载并热挂载）
                      ④ 同步微调：−0.5s / 当前延迟点击归零 / +0.5s
                     ============================================================ */
                  <>
                    {subTracks.length ? (
                      subTracks.map((t) => (
                        <button
                          key={t.id}
                          className="hud-menu__item"
                          data-checked={t.selected}
                          data-role="sub-track"
                          onClick={() => { void window.hud.setTrack('sub', t.id); setMenu(null); }}
                        >
                          <span>{t.title || t.lang || `字幕 ${t.id}`}{t.external ? '（外挂）' : ''}</span>
                          {t.selected ? <span>✓</span> : null}
                        </button>
                      ))
                    ) : (
                      <button className="hud-menu__item" disabled>这条视频没有内封字幕</button>
                    )}
                    {subTracks.length ? (
                      <button
                        className="hud-menu__item"
                        data-checked={!subTracks.some((t) => t.selected)}
                        data-role="sub-off"
                        onClick={() => { void window.hud.setTrack('sub', 0); setMenu(null); }}
                      >
                        <span>关闭字幕</span>
                        {!subTracks.some((t) => t.selected) ? <span>✓</span> : null}
                      </button>
                    ) : null}

                    {/* ---- ② 快捷操作 ---- */}
                    <div className="hud-menu__note" style={{ display: 'flex', gap: 6, marginTop: 6 }}>
                      <button
                        className="hud-btn"
                        data-role="sub-search-toggle"
                        style={{
                          flex: 1, fontSize: 11.5, whiteSpace: 'nowrap',
                          ...(subSearchOpen || subSearching ? { borderColor: '#5b9cff', color: '#5b9cff' } : {}),
                        }}
                        /**
                         * **一键搜字幕**（v4.2.5）：点一下 = 展开搜索区 + 立刻按当前片名搜。
                         * 旧实现只展开输入框，用户还得再点一次「搜索」，真机上是两步。
                         */
                        onClick={() => {
                          setSubSearchOpen(true);
                          if (!subKeyword.trim()) setSubKeyword(snap?.title ?? '');
                          void runSubSearch();
                        }}
                      >{subSearching ? '搜索中…' : '🔍 一键搜字幕'}</button>
                      <button
                        className="hud-btn"
                        data-role="sub-pick-local"
                        style={{ flex: 1, fontSize: 11.5, whiteSpace: 'nowrap' }}
                        onClick={pickLocalSubtitle}
                      >📂 加载本地</button>
                    </div>

                    {/* ---- ②a 内嵌紧凑搜索区 ---- */}
                    {subSearchOpen ? (
                      <div data-role="sub-search-box" style={{ marginTop: 6 }}>
                        <div style={{ display: 'flex', gap: 6 }}>
                          <input
                            data-role="sub-search-input"
                            className="hud-sub-input"
                            placeholder="片名（中文也行，会自动换英文原名）"
                            value={subKeyword}
                            spellCheck={false}
                            autoComplete="off"
                            onChange={(e) => setSubKeyword(e.currentTarget.value)}
                            /**
                             * **点进输入框 → 让 HUD 临时可聚焦**（v4.2.1）。
                             *
                             * HUD 是 `focusable: false` 的透明窗：鼠标能点进去，
                             * 但键盘（含中文输入法）一个键也进不去 —— 真机症状
                             * 就是"搜索框点开了打不了字"。这里在聚焦瞬间请主进程
                             * 摘掉 NOACTIVATE 并 focus，失焦/提交/关闭再恢复。
                             */
                            onFocus={() => { void window.hud.hudTypingFocus(true); }}
                            onBlur={() => { void window.hud.hudTypingFocus(false); }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                                e.preventDefault();
                                void runSubSearch();
                                /** 提交后立刻交还焦点，HUD 回到"点了不夺焦点" */
                                void window.hud.hudTypingFocus(false);
                              }
                              if (e.key === 'Escape') {
                                e.stopPropagation();
                                setSubSearchOpen(false);
                                void window.hud.hudTypingFocus(false);
                              }
                            }}
                            style={{
                              flex: 1, minWidth: 0, height: 28, borderRadius: 7, padding: '0 8px',
                              background: 'rgba(255,255,255,.08)', border: '1px solid rgba(255,255,255,.12)',
                              color: '#fff', fontSize: 11.5, outline: 'none',
                            }}
                          />
                          <button
                            className="hud-btn"
                            data-role="sub-search-go"
                            style={{ flexShrink: 0, fontSize: 11.5, whiteSpace: 'nowrap' }}
                            disabled={subSearching}
                            onClick={() => {
                              void runSubSearch();
                              void window.hud.hudTypingFocus(false);
                            }}
                          >{subSearching ? '搜索中…' : '搜索'}</button>
                        </div>
                        {subSearchMsg ? (
                          <div
                            data-role="sub-search-msg"
                            style={{ marginTop: 5, fontSize: 10.5, lineHeight: 1.45, opacity: .78 }}
                          >{subSearchMsg}</div>
                        ) : null}
                        {subResults.length ? (
                          <div style={{ marginTop: 5 }}>
                            {subFallback ? (
                              <div
                                data-role="sub-fallback"
                                style={{
                                  marginBottom: 4, padding: '4px 7px', borderRadius: 6,
                                  background: 'rgba(251,191,36,.16)', border: '1px solid rgba(251,191,36,.36)',
                                  color: '#fbd38d', fontSize: 10, lineHeight: 1.45,
                                }}
                              >⚠ {subFallback}</div>
                            ) : null}
                            <div style={{ maxHeight: 132, overflowY: 'auto' }}>
                              {subResults.map((c) => (
                                <button
                                  key={c.id}
                                  className="hud-menu__item"
                                  data-role="sub-result"
                                  data-sub-id={c.id}
                                  disabled={subMountingId === c.id}
                                  onClick={() => void mountSub(c)}
                                  title={c.title}
                                >
                                  <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                    {subMountingId === c.id ? '正在下载…' : c.title}
                                  </span>
                                  <span style={{ flexShrink: 0, fontSize: 10, opacity: .7 }}>
                                    {c.lang} · {c.format}
                                  </span>
                                </button>
                              ))}
                            </div>
                          </div>
                        ) : null}
                      </div>
                    ) : null}

                    {/* ---- ④ 同步微调 ---- */}
                    <div
                      className="hud-menu__note"
                      data-role="sub-delay-row"
                      style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 8, paddingTop: 6, borderTop: '1px solid rgba(255,255,255,.08)' }}
                    >
                      <button
                        className="hud-btn"
                        data-role="sub-delay-minus"
                        style={{ flex: 'none', minWidth: 46, fontSize: 11, whiteSpace: 'nowrap' }}
                        onClick={() => void adjustSubDelay(-0.5)}
                      >−0.5s</button>
                      <button
                        className="hud-btn"
                        data-role="sub-delay-reset"
                        title="点一下把字幕延迟归零"
                        style={{
                          flex: 1, fontSize: 11.5, whiteSpace: 'nowrap',
                          ...(Math.abs(subDelay) > 0.001 ? { borderColor: '#5b9cff', color: '#5b9cff' } : {}),
                        }}
                        onClick={() => void adjustSubDelay(-subDelay)}
                      >{subDelay === 0 ? '同步 0.0s' : `${subDelay > 0 ? '+' : ''}${subDelay.toFixed(1)}s`}</button>
                      <button
                        className="hud-btn"
                        data-role="sub-delay-plus"
                        style={{ flex: 'none', minWidth: 46, fontSize: 11, whiteSpace: 'nowrap' }}
                        onClick={() => void adjustSubDelay(0.5)}
                      >+0.5s</button>
                    </div>
                    {subLastLabel ? (
                      <div style={{ marginTop: 4, fontSize: 10, opacity: .5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        当前：{subLastLabel}
                      </div>
                    ) : null}
                  </>
                )}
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
