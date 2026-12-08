import type { JSX } from 'react';
import type { PlaybackState } from '../../shared/types';
import type { NavKey } from './Sidebar';

export interface PlayerStageProps {
  readonly stageRef: React.RefObject<HTMLDivElement>;
  readonly state: PlaybackState | null;
  readonly title: string;
  readonly fullscreen: boolean;
  readonly rightOpen: boolean;
  readonly onToggleRight: () => void;
  readonly onExitFullscreen: () => void;
  readonly onToast: (text: string, kind?: 'info' | 'error') => void;
}

/**
 * 播放舞台。
 *
 * **这块黑区是给 mpv 原生窗口"让位"的**：mpv 会浮在这个矩形上，
 * 所以这里只画一个黑色占位 + 一层贴在底部的控制条（窗口态）。
 *
 * 全屏时：这块区域被隐藏（`body[data-fullscreen=1] .app-chrome`），
 * 画面由 mpv 铺满整块显示器，控制条交给透明 HUD。
 */
export function PlayerStage(props: PlayerStageProps): JSX.Element {
  const { state } = props;
  const pos = state?.positionSec ?? 0;
  const dur = state?.durationSec ?? 0;
  const pct = dur > 0 ? Math.min(100, (pos / dur) * 100) : 0;

  return (
    <div className="relative flex h-full w-full flex-col">
      {/* 视频区：mpv 原生窗口会精确盖住这块 */}
      <div ref={props.stageRef} className="stage-surface min-h-0 flex-1 relative">
        {/* 这层只用于"没有视频时"的提示，mpv 一起来就被盖住 */}
        <div className="pointer-events-none absolute inset-0 grid place-items-center">
          <div className="text-center text-[13px]" style={{ color: 'rgba(255,255,255,.45)' }}>
            {state?.ready ? '' : '正在准备播放…'}
          </div>
        </div>
      </div>

      {/* 窗口态控制条（全屏时隐藏，交给 HUD） */}
      <div
        className="app-chrome shrink-0 border-t px-4 py-2"
        style={{ borderColor: 'var(--line)', background: 'var(--surface)' }}
      >
        {/* 进度条 */}
        <div className="mb-2 h-1 w-full overflow-hidden rounded-full" style={{ background: 'var(--line)' }}>
          <div className="h-full rounded-full transition-[width] duration-200"
            style={{ width: `${pct}%`, background: 'var(--brand)' }} />
        </div>

        <div className="flex items-center gap-2">
          <button className="btn h-8 px-3" onClick={() => void bridgeTogglePause()}>
            {state?.paused ? '▶' : '❚❚'}
          </button>
          <button className="btn h-8 px-3" onClick={() => void bridgeSeekBy(-5)}>−5s</button>
          <button className="btn h-8 px-3" onClick={() => void bridgeSeekBy(5)}>+5s</button>

          <span className="ml-1 text-[12px] tabular-nums muted">
            {fmt(pos)} / {dur > 0 ? fmt(dur) : '--:--'}
          </span>

          <div className="flex-1" />

          {/* 音量 */}
          <input
            type="range" min={0} max={100} step={1}
            value={state?.volume ?? 100}
            className="w-24 accent-[var(--brand)]"
            onChange={(e) => void bridgeSetVolume(Number(e.target.value))}
            aria-label="音量"
          />
          <button className="btn h-8 px-2" title="静音" onClick={() => void bridgeToggleMute()}>
            {state?.muted ? '🔇' : '🔊'}
          </button>

          {/* 倍速 / 画质 / 音轨 / 字幕
           * 这四个菜单**必须画在透明 HUD 上**：mpv 是原生窗口，会盖住主窗口 HTML，
           * 在主窗口里弹菜单会被视频整块压住、点不到（Airspace 规则）。
           * 所以这里只发一个请求，由主进程把 HUD 浮出来并转给 HUD 渲染菜单。
           */}
          <button className="btn h-8 px-2" title="倍速" onClick={() => void bridgeOpenMenu('speed')}>
            {fmtSpeed(state?.speed ?? 1)}
          </button>
          <button className="btn h-8 px-2" title="画质" onClick={() => void bridgeOpenMenu('quality')}>
            画质
          </button>
          <button className="btn h-8 px-2" title="音轨" onClick={() => void bridgeOpenMenu('audio')}>
            音轨
          </button>
          <button className="btn h-8 px-2" title="字幕" onClick={() => void bridgeOpenMenu('subtitle')}>
            字幕
          </button>

          <button className="btn h-8 px-3" onClick={props.onToggleRight}>
            {props.rightOpen ? '收起列表' : '展开列表'}
          </button>
          <button className="btn btn-primary h-8 px-3" onClick={() => void bridgeFullscreen(true)}>
            全屏
          </button>
        </div>
      </div>
    </div>
  );
}

/* ---------------- 小工具（直接调桥，不引全局状态） ---------------- */

async function b() {
  const { bridge } = await import('./bridge');
  return bridge();
}

async function bridgeTogglePause(): Promise<void> {
  const br = await b();
  await br.invoke('mpv:togglePause');
}
async function bridgeSeekBy(d: number): Promise<void> {
  const br = await b();
  const st = await br.invoke('mpv:state');
  await br.invoke('mpv:seek', Math.max(0, st.positionSec + d));
}
async function bridgeSetVolume(v: number): Promise<void> {
  const br = await b();
  const { volume } = await import('../../shared/types');
  await br.invoke('mpv:setVolume', volume(v));
}
async function bridgeToggleMute(): Promise<void> {
  const br = await b();
  const st = await br.invoke('mpv:state');
  await br.invoke('mpv:setMuted', !st.muted);
}
async function bridgeFullscreen(on: boolean): Promise<void> {
  const br = await b();
  await br.invoke('stage:setFullscreen', on);
}
async function bridgeOpenMenu(kind: 'speed' | 'quality' | 'audio' | 'subtitle'): Promise<void> {
  const br = await b();
  // anchorDip 由 HUD 自己按版式定位，这里给零矩形即可
  await br.invoke('ui:openHudMenu', { kind, anchorDip: { left: 0, top: 0, width: 0, height: 0 } as never });
}

function fmtSpeed(r: number): string {
  return Math.abs(r - 1) < 0.01 ? '倍速' : `${r}×`;
}

function fmt(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '00:00';
  const s = Math.floor(sec % 60);
  const m = Math.floor((sec / 60) % 60);
  const h = Math.floor(sec / 3600);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

void ((): NavKey | null => null);
