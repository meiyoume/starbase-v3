import { memo, useEffect, useRef, useState } from 'react';
import type { PlaybackState } from '../../shared/types';
import { bridge } from './bridge';
import { ProgressBar, type ProgressBarApi } from './ProgressBar';
import { fmtClock } from './use-optimistic';
import { bumpRender } from './perf-probe';
import { isSilentMode } from './silent-mode';
import { playbackActions } from '../store/playback-store';

/**
 * **高频进度订阅条**（v4.2.0 性能核心，v4.2.7 零 React 重渲染）。
 *
 * 进度推进完全由 rAF 写 DOM：进度条走命令式 apiRef（transform: scaleX），
 * 时间数字每秒只改一次 textContent，Pause/Playing 期间不再 setState。
 * 只有父级离散状态（暂停/速率/时长/预览）变化时才重渲染。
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
  /** v5.1.1：夸克式单行内联进度条 [03:46] ─── [20:50] */
  readonly inline?: boolean;
  /** 切集/换片时变化的标识，变化立即清零残留的上一集缓冲条与锚点 */
  readonly resetKey?: string;
}

/** 外推安全上限：超过这么久没收到锚点就不再往前推（防暂停后飘走） */
const MAX_EXTRAPOLATE_MS = 1200;

function _LiveProgressStrip(props: LiveProgressStripProps): JSX.Element {
  bumpRender('LiveProgressStrip');
  const initialPos = Math.max(0, playbackActions.getLatestPositionSec());
  const anchorPos = useRef(initialPos);
  const anchorAt = useRef(performance.now());
  const bufferedSecRef = useRef(0);
  const shownRef = useRef(initialPos);
  const lastSec = useRef(-1);
  const barApi = useRef<ProgressBarApi | null>(null);
  const timeRef = useRef<HTMLSpanElement | null>(null);
  /** 拖动/悬停期间父级给的预览值优先，完全不外推 */
  const preview = props.previewSec ?? null;
  const dur = props.durationSec > 0 ? props.durationSec : 0;
  const cfg = useRef({ paused: props.paused, playing: props.playing, speed: props.speed ?? 1, dur, preview, inline: props.inline === true });
  cfg.current = { paused: props.paused, playing: props.playing, speed: props.speed ?? 1, dur, preview, inline: props.inline === true };

  const paint = (next: number, forceText = false): void => {
    const c = cfg.current;
    const clamped = c.dur > 0 ? Math.min(c.dur, Math.max(0, next)) : Math.max(0, next);
    shownRef.current = clamped;
    const r = c.dur > 0 ? Math.min(1, Math.max(0, clamped / c.dur)) : 0;
    barApi.current?.setRatio(r);
    const sec = Math.floor(clamped);
    /** 悬停/拖动预览期间由 React 预览值接管时间文本，paint 绝不覆写 DOM（治 4Hz 闪烁） */
    if (c.preview === null && timeRef.current && (forceText || sec !== lastSec.current)) {
      lastSec.current = sec;
      timeRef.current.textContent = c.inline
        ? fmtClock(clamped)
        : `${fmtClock(clamped)} / ${c.dur > 0 ? fmtClock(c.dur) : '--:--'}`;
    }
  };

  const paintBuffer = (sec: number): void => {
    const c = cfg.current;
    const clamped = c.dur > 0 ? Math.min(c.dur, Math.max(0, sec)) : Math.max(0, sec);
    bufferedSecRef.current = clamped;
    const br = c.dur > 0 ? Math.min(1, Math.max(0, clamped / c.dur)) : 0;
    barApi.current?.setBufferedRatio(br);
  };

  /* ---- 订阅 evt:state（positionSec + bufferedSec，全部命令式直写 DOM） ---- */
  useEffect(() => {
    const off = bridge().on('evt:state', (s: PlaybackState) => {
      const b = Number(s && s.bufferedSec);
      if (Number.isFinite(b) && b >= 0) {
        paintBuffer(b);
      }
      const p = Number(s && s.positionSec);
      if (!Number.isFinite(p) || p < 0) return;
      anchorPos.current = p;
      anchorAt.current = performance.now();
      const c = cfg.current;
      if (c.paused || !c.playing || c.preview !== null) paint(p, true);
    });
    return () => { try { off(); } catch { /* */ } };
  }, []);

  useEffect(() => {
    paintBuffer(bufferedSecRef.current);
  }, [dur]);

  useEffect(() => {
    if (props.resetKey === undefined) return;
    bufferedSecRef.current = 0;
    anchorPos.current = 0;
    anchorAt.current = performance.now();
    lastSec.current = -1;
    barApi.current?.setBufferedRatio(0);
    barApi.current?.setRatio(0);
  }, [props.resetKey]);

  /* ---- rAF 平滑外推（只写 DOM，不 setState；悬停预览不再中断进度条外推避免回跳） ---- */
  useEffect(() => {
    if (props.paused || !props.playing) {
      paint(anchorPos.current, true);
      return;
    }
    let raf = 0;
    let alive = true;
    const step = (): void => {
      const c = cfg.current;
      const dt = performance.now() - anchorAt.current;
      /** 太久没锚点（mpv 卡住/暂停事件丢了）就停在锚点，不要无限外推 */
      const extra = dt > MAX_EXTRAPOLATE_MS ? 0 : (dt / 1000) * c.speed;
      paint(anchorPos.current + Math.max(0, extra));
    };
    if (isSilentMode()) {
      /** 静默验收：隐藏窗激活帧源后 rAF 以 165Hz 空转抢 GPU，改用 4Hz 定时刷新 */
      const t = window.setInterval(step, 250);
      return () => { window.clearInterval(t); };
    }
    const tick = (): void => {
      if (!alive) return;
      step();
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => { alive = false; cancelAnimationFrame(raf); };
  }, [props.paused, props.playing, props.speed, props.durationSec]);

  useEffect(() => {
    if (preview === null) paint(shownRef.current, true);
  }, [preview]);

  /**
   * ⚠ 进度条本体**只能喂真实播放进度**（v4.2.5）。
   * 悬停预览只写左下角读数（pos），绝不写进比例。
   */
  const shown = shownRef.current;
  const pos = preview !== null ? preview : shown;

  if (props.inline && props.withBar !== false) {
    return (
      <div className="pbar-prog-row">
        <span
          ref={timeRef}
          className="pbar-time"
          data-role="player-time"
          data-preview={preview !== null}
          title={preview !== null ? '松开后跳到这个位置' : '当前播放进度'}
        >
          {fmtClock(pos)}
        </span>
        <div className="min-w-0 flex-1">
          <ProgressBar
            positionSec={shown}
            durationSec={dur}
            apiRef={barApi}
            onSeek={(sec) => void bridge().invoke('mpv:seek', sec)}
            onPreviewSec={props.onPreviewSec}
          />
        </div>
        <span className="pbar-time pbar-time--end" data-role="player-duration" title="总时长">
          {dur > 0 ? fmtClock(dur) : '--:--'}
        </span>
      </div>
    );
  }

  return (
    <>
      {props.withBar !== false ? (
        <ProgressBar
          positionSec={shown}
          durationSec={dur}
          apiRef={barApi}
          onSeek={(sec) => void bridge().invoke('mpv:seek', sec)}
          onPreviewSec={props.onPreviewSec}
        />
      ) : null}
      <span
        ref={timeRef}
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

/** `memo`：父级离散重渲染不牵动进度面。 */
export const LiveProgressStrip = memo(_LiveProgressStrip);

/**
 * 兼容旧调用：只在 evt:state（4Hz）更新，不在 rAF 里 setState。
 */
export function useSmoothPosition(opts: {
  readonly playing: boolean;
  readonly paused: boolean;
  readonly durationSec: number;
  readonly speed?: number;
}): number {
  const [pos, setPos] = useState(0);
  useEffect(() => {
    const off = bridge().on('evt:state', (s: PlaybackState) => {
      const p = Number(s && s.positionSec);
      if (!Number.isFinite(p) || p < 0) return;
      setPos(p);
    });
    return () => { try { off(); } catch { /* */ } };
  }, []);
  void opts;
  return pos;
}
