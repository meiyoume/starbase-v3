/**
 * **全屏 HUD 进度条**（Phase 4 从 Hud.tsx 抽离）。
 * 保持 20px 热区 + PointerCapture + 0-re-render DOM 直写 + 左键限定 + 松手 click 去重 + 卸载清定时器。
 */
import { useCallback, useEffect, useRef, useState, type JSX } from 'react';

export interface HudProgressProps {
  readonly positionSec: number;
  readonly durationSec: number;
  readonly bufferedSec?: number;
  readonly onSeek: (sec: number) => void;
  readonly positionRef?: { current: number };
  readonly positionAtRef?: { current: number };
  readonly bufferedRef?: { current: number };
  readonly playing?: boolean;
  readonly paused?: boolean;
  /** v5.1.4：HUD 隐藏时完全停表，全屏观影期 0 CPU 空转 */
  readonly visible?: boolean;
  readonly speed?: number;
  readonly timeRef?: React.RefObject<HTMLSpanElement | null>;
  readonly apiRef?: React.MutableRefObject<{ sync: (sec: number) => void; setBuffered: (sec: number) => void } | null>;
}

function fmt(s: number): string {
  if (!Number.isFinite(s) || s < 0) return '00:00';
  const h = Math.floor(s / 3600);
  const p = (n: number): string => String(n).padStart(2, '0');
  const mm = Math.floor((s / 60) % 60);
  const ss = Math.floor(s % 60);
  return h > 0 ? `${h}:${p(mm)}:${p(ss)}` : `${p(mm)}:${p(ss)}`;
}

export function HudProgress(props: HudProgressProps): JSX.Element {
  const dur = props.durationSec > 0 ? props.durationSec : 0;
  const ref = useRef<HTMLDivElement | null>(null);
  const [drag, setDrag] = useState<number | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const dragging = useRef(false);
  const pending = useRef(0);
  const suppressClick = useRef(false);
  const suppressTimer = useRef(0);
  const dragResetTimer = useRef(0);
  const playedRef = useRef<HTMLDivElement | null>(null);
  const bufferedDomRef = useRef<HTMLDivElement | null>(null);
  const knobRef = useRef<HTMLDivElement | null>(null);
  const hoverTipRef = useRef<HTMLDivElement | null>(null);
  const trackW = useRef(0);
  const ratioRef = useRef(0);
  const buffRatioRef = useRef(0);
  const dragRef = useRef<number | null>(null);
  const lastSec = useRef(-1);
  const localPos = useRef(props.positionSec);
  const localAt = useRef(typeof performance !== 'undefined' ? performance.now() : 0);
  dragRef.current = drag;
  const posRef = props.positionRef ?? localPos;
  const atRef = props.positionAtRef ?? localAt;

  const setInteracting = useCallback((on: boolean): void => {
    try { (window.hud as unknown as { setInteracting?: (v: boolean) => void })?.setInteracting?.(on); } catch { /* */ }
  }, []);

  const updateHoverTipDom = useCallback((r: number | null): void => {
    const el = hoverTipRef.current;
    if (!el) return;
    if (r === null || dur <= 0) {
      el.style.display = 'none';
      return;
    }
    const w = trackW.current || ref.current?.getBoundingClientRect().width || 0;
    const clampedX = w > 52 ? Math.max(26, Math.min(w - 26, r * w)) : r * w;
    el.style.display = 'block';
    el.style.left = `${Math.round(clampedX)}px`;
    el.textContent = fmt(r * dur);
  }, [dur]);

  const ratioAt = (clientX: number): number => {
    const el = ref.current;
    if (!el) return 0;
    const r = el.getBoundingClientRect();
    if (r.width <= 0) return 0;
    return Math.min(1, Math.max(0, (clientX - r.left) / r.width));
  };

  const applyBufferDom = useCallback((br: number, pr: number): void => {
    const el = bufferedDomRef.current;
    if (!el) return;
    const clamped = Math.min(1, Math.max(0, br));
    el.style.transform = `scaleX(${Math.max(clamped, pr)})`;
    el.style.opacity = clamped > 0.001 ? '1' : '0';
  }, []);

  const applyDom = useCallback((r: number): void => {
    if (playedRef.current) playedRef.current.style.transform = `scaleX(${r})`;
    applyBufferDom(buffRatioRef.current, r);
    if (knobRef.current) knobRef.current.style.transform = `translate3d(${trackW.current * r}px,0,0)`;
  }, [applyBufferDom]);

  useEffect(() => () => {
    if (suppressTimer.current) window.clearTimeout(suppressTimer.current);
    if (dragResetTimer.current) window.clearTimeout(dragResetTimer.current);
    setInteracting(false);
  }, [setInteracting]);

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

  const writeTime = useCallback((pos: number, force: boolean): void => {
    const el = props.timeRef?.current;
    if (!el) return;
    const s = Math.floor(pos);
    if (!force && s === lastSec.current) return;
    lastSec.current = s;
    el.textContent = `${fmt(pos)} / ${dur > 0 ? fmt(dur) : '--:--'}`;
  }, [dur, props.timeRef]);

  useEffect(() => {
    const setBuffered = (sec: number): void => {
      const b = Math.max(0, Number(sec) || 0);
      const br = dur > 0 ? Math.min(1, Math.max(0, b / dur)) : 0;
      buffRatioRef.current = br;
      const curR = dragRef.current !== null ? dragRef.current : ratioRef.current;
      applyBufferDom(br, curR);
    };
    const sync = (sec: number, force = false): void => {
      const pos = Math.max(0, sec);
      const r = dur > 0 ? Math.min(1, Math.max(0, pos / dur)) : 0;
      ratioRef.current = r;
      if (dragRef.current === null) applyDom(r);
      writeTime(pos, force);
    };
    if (props.apiRef) {
      props.apiRef.current = {
        sync: (sec: number) => sync(sec, false),
        setBuffered,
      };
    }
    setBuffered(props.bufferedRef?.current ?? props.bufferedSec ?? 0);
    if (props.paused || !props.playing || props.visible === false) {
      if (props.visible !== false) sync(posRef.current, true);
      return () => { if (props.apiRef) props.apiRef.current = null; };
    }
    /* v5.1.4：全屏 HUD 可见期间使用 10Hz 低功耗定时（替代 165Hz rAF），隐藏即彻底停表 */
    const tick = (): void => {
      const dt = performance.now() - atRef.current;
      const extra = dt > 1200 ? 0 : (dt / 1000) * (props.speed ?? 1);
      sync(posRef.current + Math.max(0, extra));
    };
    tick();
    const timer = window.setInterval(tick, 100);
    return () => {
      window.clearInterval(timer);
      if (props.apiRef) props.apiRef.current = null;
    };
  }, [props.playing, props.paused, props.visible, props.speed, props.bufferedSec, dur, applyDom, applyBufferDom, writeTime, props.apiRef, props.bufferedRef, posRef, atRef]);

  useEffect(() => {
    if (drag !== null) applyDom(drag);
    else if (dragRef.current === null) applyDom(ratioRef.current);
  }, [drag, applyDom]);

  const onSeekRef = useRef(props.onSeek);
  onSeekRef.current = props.onSeek;

  const commitSeek = useCallback((): void => {
    setInteracting(false);
    if (dur > 0) onSeekRef.current(pending.current);
    if (dragResetTimer.current) window.clearTimeout(dragResetTimer.current);
    dragResetTimer.current = window.setTimeout(() => { setDrag(null); dragResetTimer.current = 0; }, 400);
    suppressClick.current = true;
    if (suppressTimer.current) window.clearTimeout(suppressTimer.current);
    suppressTimer.current = window.setTimeout(() => {
      suppressClick.current = false;
      suppressTimer.current = 0;
    }, 500);
  }, [dur, setInteracting]);

  useEffect(() => {
    const up = (): void => {
      if (!dragging.current) return;
      dragging.current = false;
      commitSeek();
    };
    const blur = (): void => {
      if (!dragging.current) return;
      dragging.current = false;
      setInteracting(false);
      setDrag(null);
      pending.current = 0;
    };
    window.addEventListener('pointerup', up, true);
    window.addEventListener('pointercancel', blur, true);
    window.addEventListener('blur', blur);
    return () => {
      window.removeEventListener('pointerup', up, true);
      window.removeEventListener('pointercancel', blur, true);
      window.removeEventListener('blur', blur);
    };
  }, [commitSeek, setInteracting]);

  /**
   * 悬停仅用布尔 state（hover !== null）切换加粗，气泡坐标与时间全部 DOM ref 直写，0 重渲染且贴边钳位防裁切。
   */
  const thick = drag !== null || hover !== null;
  const ratio = drag !== null ? drag : ratioRef.current;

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
        if (e.button !== 0) return;
        e.preventDefault();
        if (dragResetTimer.current) { window.clearTimeout(dragResetTimer.current); dragResetTimer.current = 0; }
        try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* */ }
        const r = ratioAt(e.clientX);
        dragging.current = true;
        setInteracting(true);
        setDrag(r);
        applyDom(r);
        pending.current = r * dur;
        updateHoverTipDom(r);
      }}
      onPointerMove={(e) => {
        const r = ratioAt(e.clientX);
        if (hover === null) setHover(1);
        updateHoverTipDom(r);
        if (dragging.current && (e.buttons & 1) === 0) {
          dragging.current = false;
          setInteracting(false);
          setDrag(null);
          pending.current = 0;
          return;
        }
        if (!dragging.current) return;
        dragRef.current = r;
        applyDom(r);
        pending.current = r * dur;
      }}
      onPointerUp={(e) => {
        if (!dragging.current) return;
        dragging.current = false;
        try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* */ }
        commitSeek();
      }}
      onPointerLeave={() => {
        if (!dragging.current) {
          setHover(null);
          updateHoverTipDom(null);
        }
      }}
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
          background: 'rgba(255,255,255,.16)', transition: 'height .15s, top .15s',
        }} />
        <div
          ref={bufferedDomRef}
          data-role="hud-progress-buffered"
          style={{
            position: 'absolute', left: 0, width: '100%', borderRadius: 999,
            transform: `scaleX(${Math.max(buffRatioRef.current, ratio)})`, transformOrigin: 'left center',
            opacity: buffRatioRef.current > 0.001 ? 1 : 0,
            height: thick ? 6 : 4, top: thick ? -1 : 0,
            background: 'rgba(255,255,255,.32)', transition: 'height .15s, top .15s',
            pointerEvents: 'none',
          }}
        />
        <div
          ref={playedRef}
          style={{
            position: 'absolute', left: 0, width: '100%', borderRadius: 999,
            transform: `scaleX(${ratio})`, transformOrigin: 'left center',
            height: thick ? 5 : 3, top: thick ? -0.5 : 0.5,
            background: '#ffffff',
            transition: 'height 140ms cubic-bezier(0.2, 0.85, 0.3, 1), top 140ms cubic-bezier(0.2, 0.85, 0.3, 1)',
          }}
        />
        <div
          ref={knobRef}
          style={{
            position: 'absolute', width: 11, height: 11, borderRadius: '50%',
            left: -5.5, top: -3.5,
            background: '#fff', boxShadow: '0 0 0 2px rgba(255,255,255,.32)',
            opacity: thick ? 1 : 0, transition: 'opacity 140ms cubic-bezier(0.2, 0.85, 0.3, 1)', pointerEvents: 'none',
          }}
        />
        <div
          ref={hoverTipRef}
          style={{
            display: 'none',
            position: 'absolute', left: 0, bottom: 15, transform: 'translateX(-50%)',
            padding: '2px 6px', borderRadius: 6, fontSize: 11,
            fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap',
            background: 'rgba(12,14,18,.92)', color: '#fff',
            border: '1px solid rgba(255,255,255,.16)',
            boxShadow: '0 4px 14px rgba(0,0,0,.5)', pointerEvents: 'none',
          }}
        />
      </div>
    </div>
  );
}
