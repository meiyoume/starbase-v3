import { memo, useEffect, useRef, useState } from 'react';
import type { PlaybackState } from '../../shared/types';
import { bridge } from './bridge';
import { ProgressBar } from './ProgressBar';
import { fmtClock } from './use-optimistic';

/**
 * **高频进度订阅条**（v4.2.0 性能核心）。
 *
 * ## 为什么要单独拆一个组件
 *
 * v4.2.0 之前，`evt:state` 直接把整包塞进 `App` 的顶层 state：
 * `positionSec` 每 250ms（更早是 100ms）变一次 → **整棵 App 树每秒重渲染
 * 4~10 次**。Sidebar / CmdBar / 选集抽屉 / 增强面板 / 海报墙全在每次重渲染里
 * 被 React diff 一遍，真机表现是"播放时鼠标发飘、滚动掉帧"。
 *
 * 现在顶层 `App` 只保留**离散字段**（playing / paused / 尺寸 / 音量 / 时长），
 * 进度由这个组件**自己订阅 `evt:state`**，并且：
 *   · state 更新只影响它自己（重绘范围 = 进度条 + 时间数字 2 个节点）；
 *   · 用 `requestAnimationFrame` 做**平滑插值**，250ms 一次的数据也能
 *     画出 60fps 顺滑推进（而不是每 250ms 跳一格）。
 *
 * ## 平滑推进的实现要点
 *
 * 服务器（mpv）每 250ms 给我们一个锚点 `(wallClockAt, positionSec)`。
 * 组件用 rAF 按 `anchor + (now - anchorAt)/1000 * speed` 外推 ——
 * 下一个锚点到达时重新校准。这样：
 *   · 推进是连续的（每帧都画）；
 *   · 拖动/暂停/seek 造成的跳变会在下一锚点立刻纠正；
 *   · 拖拽期间完全不外推（交给 ProgressBar 自己的 localRatio）。
 *
 * ⚠ **只订阅自己需要的字段**：`positionSec` 存本地 state，其余一概忽略 ——
 * 音量/暂停这类离散变化由父级 `PlayerStage` 从 props 传下来。
 */
export interface LiveProgressStripProps {
  readonly durationSec: number;
  readonly paused: boolean;
  readonly playing: boolean;
  /** 播放速率（mpv `speed`），外推时按它折算 */
  readonly speed?: number;
  /** 父级悬停预览秒数（拖动/悬停时由父级接管显示） */
  readonly previewSec?: number | null;
  readonly onPreviewSec?: (sec: number | null) => void;
  /** 是否渲染进度条本体（直播页不需要） */
  readonly withBar?: boolean;
}

/** 外推安全上限：超过这么久没收到锚点就不再往前推（防暂停后飘走） */
const MAX_EXTRAPOLATE_MS = 1200;

function _LiveProgressStrip(props: LiveProgressStripProps): JSX.Element {
  /**
   * 本地进度：只在 `evt:state` 到达时更新。
   * 用 ref 存锚点，用 state 存"显示值"（每帧 rAF 写它，触发本组件重渲染）。
   */
  const anchorPos = useRef(0);
  const anchorAt = useRef(0);
  const [shown, setShown] = useState(0);
  /** 拖动/悬停期间父级给的预览值优先，完全不外推 */
  const preview = props.previewSec ?? null;

  /* ---- 订阅 evt:state（只关心 positionSec） ---- */
  useEffect(() => {
    const off = bridge().on('evt:state', (s: PlaybackState) => {
      const p = Number(s && s.positionSec);
      if (!Number.isFinite(p) || p < 0) return;
      /**
       * **反向跳变要立刻生效**（seek / 重播 / 切集）。
       * 只更新锚点而不动 `shown`，会让 rAF 从新锚点重新外推 —— 那一帧就会跳到位。
       */
      anchorPos.current = p;
      anchorAt.current = performance.now();
    });
    return () => { try { off(); } catch { /* */ } };
  }, []);

  /* ---- rAF 平滑外推 ---- */
  useEffect(() => {
    /**
     * 暂停 / 悬停预览 / 不在播放：完全不外推，把锚点原样显示出来就够。
     * 这里提前 return 可以省掉一整条 rAF 循环（暂停时 CPU 归零）。
     */
    if (props.paused || !props.playing || preview !== null) {
      setShown(anchorPos.current);
      return;
    }
    let raf = 0;
    let alive = true;
    const tick = (): void => {
      if (!alive) return;
      const dt = performance.now() - anchorAt.current;
      /** 太久没锚点（mpv 卡住/暂停事件丢了）就停在锚点，不要无限外推 */
      const extra = dt > MAX_EXTRAPOLATE_MS ? 0 : (dt / 1000) * (props.speed ?? 1);
      const next = anchorPos.current + Math.max(0, extra);
      const dur = props.durationSec;
      setShown(dur > 0 ? Math.min(dur, next) : next);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => { alive = false; cancelAnimationFrame(raf); };
  }, [props.paused, props.playing, props.speed, props.durationSec, preview]);

  const pos = preview !== null ? preview : shown;
  const dur = props.durationSec > 0 ? props.durationSec : 0;

  return (
    <>
      {props.withBar !== false ? (
        <ProgressBar
          positionSec={pos}
          durationSec={dur}
          onSeek={(sec) => void bridge().invoke('mpv:seek', sec)}
          onPreviewSec={props.onPreviewSec}
        />
      ) : null}
      <span
        className="pbar-time"
        data-role="player-time"
        data-preview={preview !== null}
        title={preview !== null ? '松开后跳到这个位置' : '当前位置 / 总时长'}
      >
        {`${fmtClock(pos)} / ${dur > 0 ? fmtClock(dur) : '--:--'}`}
      </span>
    </>
  );
}

/**
 * `memo`：父级（PlayerStage）因为离散状态重渲染时，
 * 只要 duration/暂停/速度/预览没变，这条进度面**一次都不会重算**。
 */
export const LiveProgressStrip = memo(_LiveProgressStrip);

/**
 * **只要时间数字、不要进度条**的轻量版（HUD 用）。
 *
 * HUD 已经有自己的进度条实现（更窄更暗），只需要把"当前位置"从 250ms 的
 * 离散值换成平滑值。复用同一套外推逻辑，避免两处口径不一致。
 */
export function useSmoothPosition(opts: {
  readonly playing: boolean;
  readonly paused: boolean;
  readonly durationSec: number;
  readonly speed?: number;
}): number {
  const anchorPos = useRef(0);
  const anchorAt = useRef(0);
  const [shown, setShown] = useState(0);

  useEffect(() => {
    const off = bridge().on('evt:state', (s: PlaybackState) => {
      const p = Number(s && s.positionSec);
      if (!Number.isFinite(p) || p < 0) return;
      anchorPos.current = p;
      anchorAt.current = performance.now();
    });
    return () => { try { off(); } catch { /* */ } };
  }, []);

  useEffect(() => {
    if (opts.paused || !opts.playing) { setShown(anchorPos.current); return; }
    let raf = 0;
    let alive = true;
    const tick = (): void => {
      if (!alive) return;
      const dt = performance.now() - anchorAt.current;
      const extra = dt > MAX_EXTRAPOLATE_MS ? 0 : (dt / 1000) * (opts.speed ?? 1);
      const next = anchorPos.current + Math.max(0, extra);
      setShown(opts.durationSec > 0 ? Math.min(opts.durationSec, next) : next);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => { alive = false; cancelAnimationFrame(raf); };
  }, [opts.paused, opts.playing, opts.speed, opts.durationSec]);

  return shown;
}
