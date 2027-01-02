import { useCallback, useEffect, useRef, useState } from 'react';
import { fmtClock } from './use-optimistic';

/**
 * **可拖拽进度条**（v3.6.0 重做：网络片源拖动不再打爆 seek 队列）。
 *
 * v3.2.0 的实现在拖动中每 80ms 发一次 `onSeekPreview → mpv:seek`。
 * 夸克/分享流是 4 路并发代理，每次 seek 都会让 mpv 丢弃读缓冲、
 * 代理侧 4 路连接跟着全部重建 —— 一秒十几次，真机手感就是"发涩、卡住"。
 *
 * v3.6.0 的硬规则：
 *  ① **拖动过程零 IPC**：滑块与时间读数只在本地 state 里跟手（0ms）；
 *  ② **松手只提交 1 次**精准 `onSeek`；
 *  ③ 点击（不拖）也只提交 1 次。
 *
 * 视觉（仍是 v3.2.0 的规格）：20px 透明热区 / 4px 轨道 / 悬停与拖动时
 * 加粗到 6px + 12px 白色圆点；带缓冲条轨道。
 *
 * ⚠ **悬停时间不再画气泡**：气泡会向上伸出底栏、钻进 mpv 原生窗口区域，
 * 被视频画面整块盖住（用户看不到）。改成通过 `onPreviewSec` 抛给底栏，
 * 由底栏左下角的时间读数原地显示 —— 永远在底栏内部。
 */
export interface ProgressBarApi {
  /** 每帧只写 DOM transform（scaleX / translate3d），不走 React state */
  setRatio: (ratio: number) => void;
  setBufferedRatio: (ratio: number) => void;
}

export interface ProgressBarProps {
  readonly positionSec: number;
  readonly durationSec: number;
  /** 松手（或单击）提交，外部负责调 `mpv:seek` —— **每次拖动只会调一次** */
  readonly onSeek: (sec: number) => void;
  /**
   * 悬停/拖动时的目标秒数（`null` = 离开进度条）。
   * 父级用它把左下角时间读数换成预览时间，不越出底栏。
   */
  readonly onPreviewSec?: (sec: number | null) => void;
  /** 已缓冲到的秒数（0 = 不画缓冲条） */
  readonly bufferedSec?: number;
  readonly compact?: boolean;
  /** 高频进度驱动的命令式入口（v4.2.7：0 React 重渲染） */
  readonly apiRef?: React.MutableRefObject<ProgressBarApi | null>;
}

export function ProgressBar(props: ProgressBarProps): JSX.Element {
  const dur = props.durationSec > 0 ? props.durationSec : 0;
  const trackRef = useRef<HTMLDivElement | null>(null);
  const [dragging, setDragging] = useState(false);
  /** 拖动/悬停时的比例（null = 不在交互，显示真实进度）；悬停仅用布尔态，0 像素级重渲染 */
  const [localRatio, setLocalRatio] = useState<number | null>(null);
  const [hovering, setHovering] = useState(false);
  /** 拖动中累积的最新目标秒数（松手时用它提交） */
  const pendingSec = useRef(0);
  /**
   * **同步的拖动标记**：`onPointerDown` 里 `preventDefault()` 会抑制兼容鼠标
   * 事件，同一帧内 press→release（快速单击/自动化派发）时 React state 还没
   * 渲染，用 state 判断会吞掉这次 seek。必须用 ref。
   */
  const draggingRef = useRef(false);
  /** 松手后短暂锁定显示位置，防"跳回旧进度" */
  const [holdRatio, setHoldRatio] = useState<number | null>(null);
  const holdTimer = useRef(0);
  /**
   * **吞掉松手后紧跟的那次 `click`**（v4.2.5）。
   *
   * `pointerdown(preventDefault)` → `pointerup` 仍会派发一次兼容 `click`。
   * 旧实现 `finishDrag` 已经把 `draggingRef` 置回 false，于是 `onClick`
   * 认为这是一次"纯点击"，又提交一次 `mpv:seek` —— 用户单击/拖一次
   * 实际发两次 seek（网络片源上就是明显的一顿）。
   */
  const suppressClickRef = useRef(false);
  const suppressTimer = useRef(0);
  /** DOM 直写引用（v4.2.7：播放中 0 React 重渲染） */
  const playedRef = useRef<HTMLDivElement | null>(null);
  const bufferedRef = useRef<HTMLDivElement | null>(null);
  const knobRef = useRef<HTMLDivElement | null>(null);
  const hitRef = useRef<HTMLDivElement | null>(null);
  const durRef = useRef(0);
  durRef.current = dur;
  const trackW = useRef(0);
  const ratioRef = useRef(0);
  const buffRef = useRef(0);
  const lastDomRef = useRef({ r: -1, b: -1, sec: -1 });
  const liveRatioRef = useRef(false);
  const lastPropRatio = useRef(-1);

  const realRatio = dur > 0 ? Math.min(1, Math.max(0, props.positionSec / dur)) : 0;
  const buffRatio = props.bufferedSec && dur > 0
    ? Math.min(1, Math.max(0, props.bufferedSec / dur))
    : 0;

  /** 只碰 transform / text，跳过亚像素级无变化写盘，降低渲染进程 CPU */
  const applyDom = useCallback((r: number, buff: number): void => {
    const clampedBuff = Math.min(1, Math.max(0, buff));
    const prev = lastDomRef.current;
    const rChanged = Math.abs(r - prev.r) >= 0.00025;
    const bChanged = Math.abs(clampedBuff - prev.b) >= 0.0005;
    if (rChanged) {
      prev.r = r;
      const pr = playedRef.current;
      if (pr) pr.style.transform = `scaleX(${r})`;
      const kn = knobRef.current;
      if (kn) kn.style.transform = `translate3d(${trackW.current * r}px,0,0)`;
      const sec = Math.round(r * durRef.current);
      if (sec !== prev.sec) {
        prev.sec = sec;
        if (hitRef.current) hitRef.current.setAttribute('aria-valuenow', String(sec));
      }
    }
    if (rChanged || bChanged) {
      prev.b = clampedBuff;
      const br = bufferedRef.current;
      if (br) {
        br.style.transform = `scaleX(${Math.max(clampedBuff, r)})`;
        br.style.opacity = clampedBuff > 0.001 ? '1' : '0';
      }
    }
  }, []);

  useEffect(() => {
    const el = trackRef.current;
    if (!el) return;
    const measure = (): void => {
      const w = el.getBoundingClientRect().width;
      if (w > 0) trackW.current = w;
      applyDom(ratioRef.current, buffRef.current);
    };
    measure();
    let ro: ResizeObserver | null = null;
    try { ro = new ResizeObserver(measure); ro.observe(el); } catch { /* 老环境 */ }
    window.addEventListener('resize', measure);
    return () => { window.removeEventListener('resize', measure); ro?.disconnect(); };
  }, [applyDom]);

  useEffect(() => {
    const ref = props.apiRef;
    if (!ref) return;
    ref.current = {
      setRatio: (r: number): void => {
        ratioRef.current = r;
        if (!liveRatioRef.current) applyDom(r, buffRef.current);
      },
      setBufferedRatio: (b: number): void => {
        buffRef.current = b;
        if (!liveRatioRef.current) applyDom(ratioRef.current, b);
      },
    };
    return () => { if (ref) ref.current = null; };
  }, [props.apiRef, applyDom]);

  useEffect(() => {
    /** 父级离散重渲染时才把 prop 当权威；播放中的高频更新不走这里 */
    if (realRatio !== lastPropRatio.current) {
      lastPropRatio.current = realRatio;
      ratioRef.current = realRatio;
    }
    if (props.bufferedSec !== undefined) {
      buffRef.current = buffRatio;
    }
    liveRatioRef.current = localRatio !== null || holdRatio !== null || dragging;
    /* v5.0.3：无论是否拖动/松手锁定，始终用真实显示比例 + buffRef 同步更新白点与缓冲条，杜绝白点冻结不动与缓冲条被擦除 */
    const activeRatio = localRatio !== null ? localRatio : (holdRatio !== null ? holdRatio : ratioRef.current);
    applyDom(activeRatio, buffRef.current);
  }, [realRatio, buffRatio, props.bufferedSec, localRatio, holdRatio, dragging, applyDom]);

  const ratio = localRatio !== null ? localRatio : (holdRatio !== null ? holdRatio : ratioRef.current);

  const ratioFromEvent = useCallback((clientX: number): number => {
    const el = trackRef.current;
    if (!el) return 0;
    const r = el.getBoundingClientRect();
    if (r.width <= 0) return 0;
    return Math.min(1, Math.max(0, (clientX - r.left) / r.width));
  }, []);

  const reportPreview = useCallback((sec: number | null): void => {
    try { props.onPreviewSec?.(sec); } catch { /* 父级不在意 */ }
  }, [props]);

  useEffect(() => () => {
    if (holdTimer.current) window.clearTimeout(holdTimer.current);
    if (suppressTimer.current) window.clearTimeout(suppressTimer.current);
  }, []);

  const onPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>): void => {
    if (dur <= 0) return;
    /** 只认鼠标左键（v4.2.5）：右键/中键不该拖进度。 */
    if (e.button !== 0) return;
    e.preventDefault();
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* 老浏览器 */ }
    if (holdTimer.current) { window.clearTimeout(holdTimer.current); holdTimer.current = 0; }
    setHoldRatio(null);
    const r = ratioFromEvent(e.clientX);
    draggingRef.current = true;
    setDragging(true);
    setLocalRatio(r);
    pendingSec.current = r * dur;
    /** **不发 IPC**：拖动过程只有本地状态 */
    reportPreview(pendingSec.current);
  }, [dur, ratioFromEvent, reportPreview]);

  const onPointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>): void => {
    const r = ratioFromEvent(e.clientX);
    if (!hovering) setHovering(true);
    /**
     * **物理级防自动拖**（v4.2.5）：拖动态下左键必须真的按着。
     * 原生 mpv 窗口吞掉 `pointerup` 时 buttons 会变 0 但 draggingRef 还挂着，
     * 这时鼠标一挪就会“没按键也在拖”——立刻静默放弃，绝不发 seek。
     */
    if (draggingRef.current && (e.buttons & 1) === 0) {
      draggingRef.current = false;
      setDragging(false);
      setLocalRatio(null);
      reportPreview(null);
      return;
    }
    if (!draggingRef.current) {
      /** 仅悬停：只更新预览时间，不动画面 */
      if (dur > 0) reportPreview(r * dur);
      return;
    }
    setLocalRatio(r);
    pendingSec.current = r * dur;
    /**
     * ⚠ **这里绝不调 `mpv:seek`**（v3.6.0 核心修复）。
     * 旧实现每 80ms 提交一次预览，4 路并发代理每秒被中断重连十几次。
     */
    reportPreview(pendingSec.current);
  }, [dur, hovering, ratioFromEvent, reportPreview]);

  /**
   * **提交拖动**（唯一出口）。不依赖 PointerEvent —— 真机上用户常把光标
   * 拖出窗口/热区后松手，`pointerup` 可能落在别的元素上，元素级 handler
   * 收不到；此时由 window 级兜底调用这里，保证"一次拖动只提交 1 次 seek"。
   */
  const commitDrag = useCallback((): void => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    setDragging(false);
    const target = pendingSec.current;
    /** **唯一的一次提交** */
    if (dur > 0) props.onSeek(target);
    /**
     * 松手后 400ms 内继续显示松手位置：主进程的 `time-pos` 要几百毫秒
     * 才追上来，立刻回落到旧值会让用户看到「松手瞬间跳回」。
     */
    setHoldRatio(dur > 0 ? Math.min(1, Math.max(0, target / dur)) : null);
    if (holdTimer.current) window.clearTimeout(holdTimer.current);
    holdTimer.current = window.setTimeout(() => { setHoldRatio(null); holdTimer.current = 0; }, 400);
    setLocalRatio(null);
    reportPreview(null);
    /**
     * 标记"这次松手已经提交过 seek"：紧随其后的 `click` 必须被吞掉。
     * 同时挂一个 500ms 兜底清除 —— 拖出热区/系统吞掉 click 时，
     * 不能让下一次真正的单击被误吞。
     */
    suppressClickRef.current = true;
    if (suppressTimer.current) window.clearTimeout(suppressTimer.current);
    suppressTimer.current = window.setTimeout(() => {
      suppressClickRef.current = false;
      suppressTimer.current = 0;
    }, 500);
  }, [dur, props, reportPreview]);

  const finishDrag = useCallback((e: React.PointerEvent<HTMLDivElement>): void => {
    if (!draggingRef.current) return;
    try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* 老浏览器 */ }
    commitDrag();
  }, [commitDrag]);

  /** window 级兜底：pointerup 落在热区外/别处也能收口（只提交一次） */
  useEffect(() => {
    if (!dragging) return;
    const onWindowUp = (): void => { commitDrag(); };
    /**
     * **窗口失焦 = 静默取消**（v4.2.5）：mpv 原生窗口会抢走 pointerup，
     * 拖动状态卡死后鼠标一挪就自动跳。失焦立刻放弃姿态，不提交 seek。
     */
    const cancelDrag = (): void => {
      if (!draggingRef.current) return;
      draggingRef.current = false;
      setDragging(false);
      setLocalRatio(null);
      reportPreview(null);
    };
    window.addEventListener('pointerup', onWindowUp, true);
    window.addEventListener('pointercancel', cancelDrag, true);
    window.addEventListener('blur', cancelDrag);
    return () => {
      window.removeEventListener('pointerup', onWindowUp, true);
      window.removeEventListener('pointercancel', cancelDrag, true);
      window.removeEventListener('blur', cancelDrag);
    };
  }, [dragging, commitDrag, reportPreview]);

  /** 点击（不拖）：直接定位，同样只提交 1 次 */
  const onClick = useCallback((e: React.MouseEvent<HTMLDivElement>): void => {
    if (dur <= 0) return;
    if (e.button !== 0) return;
    /** 松手后紧跟的兼容 click → 已在 `finishDrag` 提交过，吞掉 */
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      if (suppressTimer.current) { window.clearTimeout(suppressTimer.current); suppressTimer.current = 0; }
      return;
    }
    if (draggingRef.current) return;
    const r = ratioFromEvent(e.clientX);
    props.onSeek(r * dur);
  }, [dur, props, ratioFromEvent]);

  const onKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>): void => {
    if (dur <= 0) return;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      e.stopPropagation();
      /* v5.2.0：始终使用实时命令式 ratioRef.current * dur，避免 props.positionSec 陈旧导致把进度拉回几分钟前 */
      const curSec = ratioRef.current * dur;
      const delta = e.key === 'ArrowLeft' ? -5 : 5;
      props.onSeek(Math.max(0, Math.min(dur, curSec + delta)));
    }
  }, [dur, props]);

  const thick = dragging || hovering;
  const trackH = props.compact ? 4 : 4;

  return (
    <div
      /**
       * ⚠ `h-5` = 20px 是**热区**，不是视觉高度。
       * 真机断言直接量这个元素的 `getBoundingClientRect().height`。
       */
      ref={hitRef}
      data-role="progress-hit"
      className="group relative flex h-5 w-full cursor-pointer select-none items-center"
      style={{ touchAction: 'none' }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={finishDrag}
      onPointerCancel={() => {
        if (!draggingRef.current) return;
        draggingRef.current = false;
        setDragging(false);
        setLocalRatio(null);
        reportPreview(null);
      }}
      onPointerLeave={() => {
        setHovering(false);
        if (!draggingRef.current) reportPreview(null);
      }}
      onClick={onClick}
      onKeyDown={onKeyDown}
      role="slider"
      tabIndex={0}
      aria-label="播放进度"
      aria-valuemin={0}
      aria-valuemax={Math.round(dur)}
      aria-valuenow={Math.round(ratio * dur)}
    >
      {/* 轨道容器：相对定位，白点与缓冲条以它为锚 */}
      <div ref={trackRef} className="relative w-full" style={{ height: trackH }}>
        {/* 底轨 */}
        <div
          className="absolute inset-0 rounded-full transition-[height] duration-150"
          style={{
            background: 'rgba(255,255,255,.14)',
            height: thick ? 6 : trackH,
            top: thick ? (trackH - 6) / 2 : 0,
          }}
        />
        {/* 缓冲条（网络片源的已缓存区间；常驻挂载以便 apiRef 命令式 0 重渲染推进） */}
        <div
          className="absolute left-0 rounded-full transition-[height] duration-150"
          data-role="progress-buffered"
          ref={bufferedRef}
          style={{
            width: '100%',
            transform: `scaleX(${Math.max(buffRef.current, ratio)})`,
            transformOrigin: 'left center',
            opacity: buffRef.current > 0.001 ? 1 : 0,
            background: 'rgba(255,255,255,.30)',
            height: thick ? 6 : trackH,
            top: thick ? (trackH - 6) / 2 : 0,
            pointerEvents: 'none',
          }}
        />
        {/* 已播放（1:1 夸克极简纯白进度条） */}
        <div
          className="absolute left-0 rounded-full transition-[height] duration-150"
          data-role="progress-played"
          ref={playedRef}
          style={{
            width: '100%',
            transform: `scaleX(${ratio})`,
            transformOrigin: 'left center',
            background: '#ffffff',
            boxShadow: '0 0 6px rgba(255,255,255,.35)',
            height: thick ? 5 : 3,
            top: thick ? (trackH - 5) / 2 : (trackH - 3) / 2,
          }}
        />
        {/* 圆形拖块（悬停/拖动时显现，12px 白色圆点） */}
        <div
          className="absolute rounded-full transition-opacity duration-150"
          data-role="progress-knob"
          ref={knobRef}
          style={{
            width: 12, height: 12,
            left: -6,
            transform: `translate3d(${trackW.current * ratio}px,0,0)`,
            top: (trackH - 12) / 2,
            background: '#fff',
            boxShadow: '0 1px 6px rgba(0,0,0,.55)',
            opacity: thick || holdRatio !== null ? 1 : 0,
            pointerEvents: 'none',
          }}
        />
      </div>
    </div>
  );
}

/**
 * **音量滑块**（v3.6.0：84px 宽 + 支持滚轮微调）。
 *
 * 本地状态即时跟随，30ms 节流发 `mpv:setVolume`；滚轮每次 ±5。
 */
export function VolumeSlider(props: {
  readonly value: number;
  readonly onChange: (v: number) => void;
}): JSX.Element {
  const [local, setLocal] = useState(props.value);
  const lastSent = useRef(0);
  const lockUntil = useRef(0);
  const [dragging, setDragging] = useState(false);
  /*
    v4.6.7：`apply` 的依赖从 `[props]` 改成恒定的两个 ref。
    `props` 每次父组件重渲染都是新对象，旧写法的 `apply` 因此每次重建 ——
    滚轮/拖动回调身份不停变，React 只能每次重新挂事件。
    同时补一个**尾随发送**：30ms 节流会把快速滑动过程中的最后一个值丢掉，
    松手时滑块停在 62% 而 mpv 还在 58%，要等下一次状态泵才对齐。
  */
  const onChangeRef = useRef(props.onChange);
  onChangeRef.current = props.onChange;
  const localRef = useRef(props.value);
  const flushTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (dragging || Date.now() < lockUntil.current) return;
    setLocal(props.value);
    localRef.current = props.value;
  }, [props.value, dragging]);

  useEffect(() => () => { if (flushTimer.current) clearTimeout(flushTimer.current); }, []);

  const apply = useCallback((v: number): void => {
    const nv = Math.min(100, Math.max(0, Math.round(v)));
    setLocal(nv);
    localRef.current = nv;
    lockUntil.current = Date.now() + 350;
    const now = Date.now();
    if (now - lastSent.current >= 30) {
      lastSent.current = now;
      onChangeRef.current(nv);
      if (flushTimer.current) { clearTimeout(flushTimer.current); flushTimer.current = null; }
    } else if (!flushTimer.current) {
      /* 尾随：节流窗口结束时补发最后一值，保证松手后滑块与 mpv 一致 */
      flushTimer.current = setTimeout(() => {
        flushTimer.current = null;
        lastSent.current = Date.now();
        onChangeRef.current(localRef.current);
      }, 30);
    }
  }, []);

  const volInputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    const el = volInputRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent): void => {
      e.preventDefault();
      apply(localRef.current + (e.deltaY < 0 ? 5 : -5));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => { el.removeEventListener('wheel', onWheel); };
  }, [apply]);

  return (
    <input
      ref={volInputRef}
      type="range" min={0} max={100} step={1}
      value={local}
      className="pbar-vol"
      style={{ '--vol-p': `${local}%` } as React.CSSProperties}
      aria-label="音量"
      data-role="volume-slider"
      onPointerDown={() => setDragging(true)}
      onPointerUp={() => { setDragging(false); onChangeRef.current(localRef.current); }}
      onWheel={(e) => { if (!e.defaultPrevented) apply(localRef.current + (e.deltaY < 0 ? 5 : -5)); }}
      onChange={(e) => apply(Number(e.target.value))}
    />
  );
}
