import { useCallback, useEffect, useRef, useState } from 'react';
import { bridge } from './bridge';
import { fmtClock } from './use-optimistic';

/**
 * **可拖拽进度条**（v3.2.0 彻底重做）。
 *
 * 真机反馈：「只有 3px 细线根本瞄不准」。
 *
 * 三条硬要求（都在这里落实）：
 *  ① **热区 20px 高**（`h-5`）。轨道只画 4px，但点击/拖动判定用的是整个
 *     20px 容器 —— 手抖几个像素也能点中。DOM 上是真实高度，
 *     `getBoundingClientRect().height >= 16` 可被真机断言验证；
 *  ② **Pointer Capture 实时拖动**：`setPointerCapture` 之后鼠标移出进度条
 *     也继续跟随（这是"丝滑拖动"的关键，否则一出界就断）；
 *  ③ **拖动中 0ms 跟随**：拖动时不发 IPC，只更新本地 `dragRatio`；
 *     松手才发一次 `mpv:seek`（外加 80ms 节流期间的预览提交，
 *     让用户拖到远处时画面能提前跟上）。
 *
 * 悬停时在光标上方浮出深色时间气泡（`01:12:35`）。
 */
export interface ProgressBarProps {
  readonly positionSec: number;
  readonly durationSec: number;
  /** 松手提交（外部负责调 `mpv:seek`） */
  readonly onSeek: (sec: number) => void;
  /** 拖动过程（80ms 节流）预览提交，可为空 */
  readonly onSeekPreview?: (sec: number) => void;
  /** 拖动开始/结束（外部可据此暂停状态泵覆盖） */
  readonly onDragStateChange?: (dragging: boolean) => void;
  /** 紧凑模式（HUD 底部用） */
  readonly compact?: boolean;
}

export function ProgressBar(props: ProgressBarProps): JSX.Element {
  const dur = props.durationSec > 0 ? props.durationSec : 0;
  const trackRef = useRef<HTMLDivElement | null>(null);
  const [dragging, setDragging] = useState(false);
  /** 拖动/悬停时的比例（null = 不在交互，显示真实进度） */
  const [dragRatio, setDragRatio] = useState<number | null>(null);
  const [hoverRatio, setHoverRatio] = useState<number | null>(null);
  const lastPreviewAt = useRef(0);
  /** 拖动中累积的最新目标秒数（松手时用它提交，避免拿到过期的 dragRatio 闭包） */
  const pendingSec = useRef(0);
  /**
   * **同步的拖动标记**（v3.2.0 真机空击根因）。
   *
   * `onPointerDown` 里调了 `e.preventDefault()` ——
   * 它会**抑制后续的兼容鼠标事件**（mousedown/mouseup/click），
   * 于是"松手提交"只剩 `finishDrag` 一条路。
   *
   * 而 `finishDrag` 原来读的是 React state `dragging`：
   * 同一帧内 press→release（快速单击、触摸板轻点、自动化派发）时
   * state 还没渲染，`dragging` 仍是 `false` → 函数第一行就 return，
   * **seek 永远发不出去**（真机表现：点进度条没反应，画面继续自然播放）。
   * 用 ref 同步标记才能覆盖这种极短按压。
   */
  const draggingRef = useRef(false);

  const realRatio = dur > 0 ? Math.min(1, Math.max(0, props.positionSec / dur)) : 0;
  const ratio = dragRatio !== null ? dragRatio : realRatio;

  const ratioFromEvent = useCallback((clientX: number): number => {
    const el = trackRef.current;
    if (!el) return 0;
    const r = el.getBoundingClientRect();
    if (r.width <= 0) return 0;
    return Math.min(1, Math.max(0, (clientX - r.left) / r.width));
  }, []);

  const onPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>): void => {
    if (dur <= 0) return;
    e.preventDefault();
    /** 关键：抓住指针，移出元素也继续收事件 */
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* 老浏览器 */ }
    const r = ratioFromEvent(e.clientX);
    draggingRef.current = true;
    setDragging(true);
    setDragRatio(r);
    pendingSec.current = r * dur;
    props.onDragStateChange?.(true);
  }, [dur, props, ratioFromEvent]);

  const onPointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>): void => {
    const r = ratioFromEvent(e.clientX);
    setHoverRatio(r);
    if (!draggingRef.current) return;
    setDragRatio(r);
    pendingSec.current = r * dur;
    /**
     * **80ms 节流预览提交**：拖到远处时让画面提前跟上来，
     * 但不能每一帧都发 IPC（会打爆 mpv 的 seek 队列）。
     */
    const now = Date.now();
    if (props.onSeekPreview && now - lastPreviewAt.current >= 80) {
      lastPreviewAt.current = now;
      props.onSeekPreview(r * dur);
    }
  }, [dur, props, ratioFromEvent]);

  const finishDrag = useCallback((e: React.PointerEvent<HTMLDivElement>): void => {
    /**
     * ⚠ **读 ref 而不是 state**（见 `draggingRef` 的注释）：
     * 同一帧内的 press→release 里 state 还是 false，用 state 判断会吞掉这次点击。
     */
    if (!draggingRef.current) return;
    draggingRef.current = false;
    try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* */ }
    setDragging(false);
    props.onDragStateChange?.(false);
    if (dur > 0) props.onSeek(pendingSec.current);
    /**
     * ⚠ **不要立刻清 `dragRatio`**：清掉会回弹到服务端旧进度（真机症状
     * 「松手瞬间跳回旧进度」）。留 400ms 让主进程的 time-pos 追上来，
     * 期间 `dragRatio` 继续显示用户松手的位置。
     */
    window.setTimeout(() => setDragRatio(null), 400);
  }, [dur, props]);

  /** 点击（不拖）：直接定位。`draggingRef` 已在 finishDrag 里清掉，不会重复提交 */
  const onClick = useCallback((e: React.MouseEvent<HTMLDivElement>): void => {
    if (dur <= 0) return;
    if (draggingRef.current) return;
    const r = ratioFromEvent(e.clientX);
    props.onSeek(r * dur);
  }, [dur, props, ratioFromEvent]);

  /** 键盘可达：左右箭头 ±5s（热区本身可聚焦） */
  const onKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>): void => {
    if (dur <= 0) return;
    if (e.key === 'ArrowLeft') { e.preventDefault(); props.onSeek(Math.max(0, props.positionSec - 5)); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); props.onSeek(Math.min(dur, props.positionSec + 5)); }
  }, [dur, props]);

  const hoverSec = hoverRatio !== null ? hoverRatio * dur : null;
  const trackH = props.compact ? 4 : 4;

  return (
    <div
      /**
       * ⚠ `h-5` = 20px 是**热区**，不是视觉高度。
       * 真机断言直接量这个元素的 `getBoundingClientRect().height`。
       */
      data-role="progress-hit"
      className="group relative flex h-5 w-full cursor-pointer items-center select-none"
      style={{ touchAction: 'none' }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={finishDrag}
      onPointerCancel={finishDrag}
      onPointerLeave={() => { if (!dragging) setHoverRatio(null); }}
      onClick={onClick}
      onKeyDown={onKeyDown}
      role="slider"
      tabIndex={0}
      aria-label="播放进度"
      aria-valuemin={0}
      aria-valuemax={Math.round(dur)}
      aria-valuenow={Math.round(ratio * dur)}
    >
      {/* 轨道容器：相对定位，气泡以它为锚 */}
      <div ref={trackRef} className="relative w-full" style={{ height: trackH }}>
        {/* 底轨 */}
        <div
          className="absolute inset-0 rounded-full transition-[height] duration-150"
          style={{
            background: 'var(--line-strong)',
            height: dragging || hoverRatio !== null ? 6 : trackH,
            top: dragging || hoverRatio !== null ? (trackH - 6) / 2 : 0,
          }}
        />
        {/* 已播放 */}
        <div
          className="absolute left-0 rounded-full transition-[height] duration-150"
          style={{
            width: `${ratio * 100}%`,
            background: 'var(--accent)',
            boxShadow: '0 0 8px var(--glow)',
            height: dragging || hoverRatio !== null ? 6 : trackH,
            top: dragging || hoverRatio !== null ? (trackH - 6) / 2 : 0,
          }}
        />
        {/* 圆形拖块（悬停/拖动时显现，12px） */}
        <div
          className="absolute rounded-full transition-opacity duration-150"
          style={{
            width: 12, height: 12,
            left: `calc(${ratio * 100}% - 6px)`,
            top: (trackH - 12) / 2,
            background: '#fff',
            boxShadow: '0 0 0 2px var(--accent), 0 1px 6px rgba(0,0,0,.45)',
            opacity: dragging || hoverRatio !== null ? 1 : 0,
            pointerEvents: 'none',
          }}
        />
        {/* 悬停/拖动时间气泡 */}
        {hoverSec !== null ? (
          <div
            data-role="progress-bubble"
            className="pointer-events-none absolute whitespace-nowrap rounded-md px-1.5 py-0.5 text-[11px] tabular-nums"
            style={{
              left: `calc(${(hoverRatio ?? 0) * 100}% - 22px)`,
              bottom: 16,
              background: 'rgba(12,14,18,.92)',
              color: '#fff',
              border: '1px solid rgba(255,255,255,.14)',
              boxShadow: '0 4px 14px rgba(0,0,0,.5)',
            }}
          >{fmtClock(hoverSec)}</div>
        ) : null}
      </div>
    </div>
  );
}

/**
 * **音量滑块**（30ms 节流 + 本地即时）。
 *
 * 原来是 `<input type=range>` 直接 `onChange → IPC`：
 * 每个像素移动都发一次 IPC，滑块和声音都跟手但主进程被打爆；
 * 现在本地状态立即跟随，30ms 节流发 `mpv:setVolume`。
 */
export function VolumeSlider(props: {
  readonly value: number;
  readonly onChange: (v: number) => void;
}): JSX.Element {
  const [local, setLocal] = useState(props.value);
  const lastSent = useRef(0);
  const lockUntil = useRef(0);
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    if (dragging || Date.now() < lockUntil.current) return;
    setLocal(props.value);
  }, [props.value, dragging]);

  const apply = useCallback((v: number): void => {
    const nv = Math.min(100, Math.max(0, Math.round(v)));
    setLocal(nv);
    lockUntil.current = Date.now() + 350;
    const now = Date.now();
    if (now - lastSent.current >= 30) { lastSent.current = now; props.onChange(nv); }
  }, [props]);

  return (
    <input
      type="range" min={0} max={100} step={1}
      value={local}
      className="w-20 accent-[var(--accent)]"
      aria-label="音量"
      data-role="volume-slider"
      onPointerDown={() => setDragging(true)}
      onPointerUp={() => { setDragging(false); props.onChange(local); }}
      onChange={(e) => apply(Number(e.target.value))}
    />
  );
}
