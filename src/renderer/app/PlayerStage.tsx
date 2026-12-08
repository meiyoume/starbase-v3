import { useState, type JSX } from 'react';
import type { LivePlayMeta, LiveQuality } from '../../shared/ipc-contract';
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
  /** 直播态元信息（央视/卫视/自定义）；点播时 undefined */
  readonly live?: LivePlayMeta | null;
  /** 直播切台/登录后回传新元信息（App 更新片名与状态） */
  readonly onLiveChange?: (meta: LivePlayMeta) => void;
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
  const live = props.live ?? null;
  const isLive = !!live;
  const pos = state?.positionSec ?? 0;
  const dur = state?.durationSec ?? 0;
  const pct = dur > 0 ? Math.min(100, (pos / dur) * 100) : 0;

  const curQuality = live?.qualities.find((q) => q.id === live.qualityId)
    ?? live?.qualities.find((q) => q.selected);

  if (isLive) {
    return (
      <div className="relative flex h-full w-full flex-col">
        {/* 直播视频区（央视内嵌视图 / mpv 原生窗口都会盖住这块） */}
        <div ref={props.stageRef} className="stage-surface min-h-0 flex-1 relative" />

        {/* 直播的窗口态控制条：频道名 / 上下台 / 音量 / 画质 / 全屏 */}
        <div
          className="app-chrome shrink-0 border-t px-4 py-2"
          style={{ borderColor: 'var(--line)', background: 'var(--surface)' }}
        >
          <div className="flex items-center gap-2">
            <span className="rounded px-1.5 py-0.5 text-[11px]"
              style={{ background: 'var(--brand-soft, #eef2ff)', color: 'var(--brand, #4f46e5)' }}>
              {live.kind === 'cctv' ? '央视内嵌' : live.kind === 'satellite' ? '精选卫视' : '自定义源'}
            </span>
            <span className="text-[13px] font-semibold">{live.channelName}</span>
            <span className="muted text-[11.5px] tabular-nums">
              {live.index + 1}/{live.total}
              {live.videoWidth > 0 ? ` · ${live.videoWidth}×${live.videoHeight}` : ''}
              {live.muted ? ' · 已静音' : ''}
            </span>
            <button className="btn h-8 px-2" title="上一台" onClick={() => void bridgeStepLive(-1)}>上一台</button>
            <button className="btn h-8 px-2" title="下一台" onClick={() => void bridgeStepLive(1)}>下一台</button>

            <div className="flex-1" />

            <input
              type="range" min={0} max={100} step={1}
              value={live.volume}
              className="w-24 accent-[var(--brand)]"
              onChange={(e) => void bridgeLiveVolume(Number(e.target.value))}
              aria-label="音量"
            />
            <span className="muted text-[11.5px] tabular-nums">{live.volume}</span>

            {live.kind === 'cctv' ? (
              <>
                {!live.loggedIn ? (
                  <button className="btn h-8 px-2" style={{ color: '#ad6800' }}
                    onClick={() => void bridgeCctvLogin()}>
                    🔒 登录解锁 1080P
                  </button>
                ) : null}
                <LiveQualityMenu live={live} current={curQuality} onToast={props.onToast} />
              </>
            ) : null}

            <button className="btn btn-primary h-8 px-3" onClick={() => void bridgeFullscreen(true)}>全屏</button>
          </div>
        </div>
      </div>
    );
  }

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

/* ---------------- 直播控制条 ---------------- */

/**
 * 画质菜单。
 *
 * 需要登录的档位（1080P/蓝光）在未登录时**标锁并点它直接唤起登录** ——
 * 这是"画质菜单里对需登录档位清晰标出小锁/登录解锁"的落地。
 */
function LiveQualityMenu(props: {
  live: LivePlayMeta;
  current?: LiveQuality | undefined;
  onToast: (text: string, kind?: 'info' | 'error') => void;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const [err, setErr] = useState('');
  const qs = props.live.qualities;

  const pick = async (q: LiveQuality): Promise<void> => {
    if (q.requiresLogin && !props.live.loggedIn) {
      setOpen(false);
      setErr('');
      await bridgeCctvLogin();
      return;
    }
    setErr('');
    const r = await bridgeCctvSetQuality(q.id);
    if (!r.ok) { setErr(r.error ?? '这一档切不了'); return; }
    setOpen(false);
    props.onToast(`已切到 ${r.label || q.label}`);
  };

  return (
    <div className="relative">
      <button className="btn h-8 px-2" onClick={() => setOpen((v) => !v)} title="画质">
        画质{props.current ? ` · ${props.current.label}` : ''}
      </button>
      {open ? (
        <div className="card absolute right-0 z-30 mb-1 w-60 p-1"
          style={{ bottom: '100%', background: 'var(--surface)' }}>
          {qs.length === 0 ? (
            <div className="muted px-2 py-1.5 text-[12px]">播放器还没给出清晰度列表</div>
          ) : qs.map((q) => {
            const locked = q.requiresLogin && !props.live.loggedIn;
            const checked = q.id === props.live.qualityId || q.selected;
            return (
              <button key={q.id}
                className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[12.5px]"
                style={{ background: checked ? 'var(--brand-soft, #eef2ff)' : 'transparent' }}
                onClick={() => void pick(q)}>
                <span className="min-w-0 flex-1 truncate">{q.label}</span>
                {locked ? <span className="shrink-0 text-[11px]" style={{ color: '#ad6800' }}>🔒 登录解锁</span> : null}
                {checked && !locked ? <span className="shrink-0">✓</span> : null}
              </button>
            );
          })}
          {err ? <div className="px-2 py-1 text-[11.5px]" style={{ color: '#b42318' }}>⚠ {err}</div> : null}
          {!props.live.loggedIn ? (
            <button className="mt-1 w-full rounded px-2 py-1.5 text-left text-[12px]"
              style={{ background: '#fff7e6', color: '#ad6800' }}
              onClick={() => { setOpen(false); void bridgeCctvLogin(); }}>
              登录央视解锁 1080P / 蓝光 →
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/* ---------------- 小工具（直接调桥，不引全局状态） ---------------- */

async function b() {
  const { bridge } = await import('./bridge');
  return bridge();
}

async function bridgeStepLive(delta: number): Promise<void> {
  const br = await b();
  // 直播切台后主进程已经把新频道播起来了；界面靠轮询拿到新元信息
  await br.invoke('live:stepChannel', delta);
}
async function bridgeLiveVolume(v: number): Promise<void> {
  const br = await b();
  await br.invoke('live:setVolume', v);
}
async function bridgeCctvLogin(): Promise<void> {
  const br = await b();
  await br.invoke('cctv:login');
}
async function bridgeCctvSetQuality(id: string): Promise<{ ok: boolean; label?: string; error?: string }> {
  const br = await b();
  return br.invoke('cctv:setQuality', id);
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
