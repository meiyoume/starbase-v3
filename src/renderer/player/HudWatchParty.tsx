/**
 * **全屏 HUD 一起看状态徽标、退出按钮与居中缓冲/暂停浮层**。
 *
 * 独立订阅 `window.hud.onWatchParty` / `onWatchPartyEvent`，
 * 既保持 `Hud.tsx` 瘦身，又避免心跳刷新牵动全屏主控制条重渲染。
 */
import { useEffect, useRef, useState, type JSX } from 'react';
import type { PlaybackState } from '../../shared/types';
import type { WatchPartyRemoteEvent, WatchPartyState } from '../../shared/watch-party';

interface HudPartyApi {
  partyState?: () => Promise<WatchPartyState>;
  leaveParty?: () => Promise<WatchPartyState>;
  skipBarrier?: () => Promise<boolean>;
  onWatchParty?: (cb: (s: WatchPartyState) => void) => () => void;
  onWatchPartyEvent?: (cb: (ev: WatchPartyRemoteEvent) => void) => () => void;
}

function hudApi(): HudPartyApi {
  return (window as unknown as { hud?: HudPartyApi }).hud ?? {};
}

function usePartyState(): WatchPartyState | null {
  const [party, setParty] = useState<WatchPartyState | null>(null);
  useEffect(() => {
    let alive = true;
    const api = hudApi();
    void api.partyState?.().then((s) => { if (alive && s) setParty(s); }).catch(() => { /* */ });
    const off = api.onWatchParty?.((s) => { if (alive) setParty(s); }) ?? (() => { /* */ });
    return () => { alive = false; try { off(); } catch { /* */ } };
  }, []);
  return party;
}

export function HudWatchPartyBadge(): JSX.Element | null {
  const party = usePartyState();
  const [leaving, setLeaving] = useState(false);
  if (!party || party.status !== 'connected' || !party.roomCode) return null;

  const leave = async (): Promise<void> => {
    if (leaving) return;
    setLeaving(true);
    try {
      await hudApi().leaveParty?.();
      window.dispatchEvent(new CustomEvent('sbx-hud-party-toast', {
        detail: '已退出一起看，当前可单独观看',
      }));
    } catch { /* */ }
    setLeaving(false);
  };

  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
      <span
        data-role="hud-party-badge"
        className="hud-tag"
        style={{
          background: 'rgba(244, 63, 94, 0.22)',
          borderColor: 'rgba(244, 63, 94, 0.45)',
          color: '#fda4af',
        }}
      >
        💕 {party.roomCode} · {party.members.length}人
      </span>
      <button
        type="button"
        data-role="hud-party-leave-btn"
        className="hud-btn"
        disabled={leaving}
        onClick={(e) => { e.stopPropagation(); void leave(); }}
        title="退出一起看（保留房间记忆与当前播放）"
      >
        退出一起看
      </button>
    </span>
  );
}

/** 视频正中央状态浮层：只绘制在透明置顶 HudWindow 中，全屏/窗口态都不会被 mpv 盖住 */
export function HudCenterStatus(props: { readonly state: PlaybackState | null }): JSX.Element | null {
  const party = usePartyState();
  const [nowTick, setNowTick] = useState(() => Date.now());
  const connected = party?.status === 'connected';
  const barrierActive = connected && !!party?.barrier;
  useEffect(() => {
    if (!barrierActive) return;
    setNowTick(Date.now());
    const t = window.setInterval(() => setNowTick(Date.now()), 500);
    return () => window.clearInterval(t);
  }, [barrierActive]);
  const st = props.state;
  const switchingOrLate = connected && !!(party?.awaitingBarrierMedia || party?.lateJoining);
  if ((!st || !st.ready) && !switchingOrLate) return null;

  const waiting = connected && !!(party?.lateJoining || party?.barrier || party?.awaitingBarrierMedia);
  let mode: 'buffer' | 'wait' | 'pause' | null = null;
  let label = '';
  let remainSec = 0;
  if (connected && party?.awaitingBarrierMedia && !party?.barrier) {
    /* v4.6.6：正在拉起远端新片 —— 绝不能显示成可点 ▶ 的暂停态 */
    mode = 'buffer';
    label = '正在切换剧集…';
  } else if (connected && party?.lateJoining) {
    mode = 'buffer';
    label = '正在缓冲并同步至房间进度…';
  } else if (connected && party?.barrier) {
    const b = party.barrier;
    mode = 'wait';
    remainSec = Math.max(0, Math.ceil((b.timeoutAt - nowTick) / 1000));
    if (b.ready >= b.total) label = '对方已就绪，即将同步开播…';
    else if (b.selfReady) label = `等待对方就绪（${b.ready}/${b.total}）· 剩余 ${remainSec}s…`;
    else label = `正在缓冲并等待其他设备（${b.ready}/${b.total}）· 剩余 ${remainSec}s…`;
  } else if (st && (st.pausedForCache || st.fileLoaded === false)) {
    mode = 'buffer';
    label = '正在缓冲…';
  } else if (st && st.paused && !waiting) {
    const pausedByOther = connected && party?.playback && party.playback.paused && (
      party.playback.updatedById
        ? party.playback.updatedById !== party.clientId
        : (!!party.playback.updatedBy && party.playback.updatedBy !== party.nick)
    );
    /* v5.1.2：对齐夸克官方播放器，单人暂停保持画面纯净不压巨型贴纸；仅一起看对方暂停时展示提示与一键恢复 */
    if (pausedByOther) {
      mode = 'pause';
      label = '对方已暂停';
    }
  }

  const visible = mode !== null;
  const isPause = mode === 'pause';
  return (
    <div
      data-role="hud-center-status"
      data-mode={mode ?? 'hidden'}
      style={{
        position: 'absolute',
        inset: 0,
        display: 'grid',
        placeItems: 'center',
        pointerEvents: 'none',
        opacity: visible ? 1 : 0,
        transition: 'opacity .18s ease',
      }}
    >
      {isPause ? (
        <button
          type="button"
          data-role="hud-center-resume"
          onClick={(e) => { e.stopPropagation(); void window.hud.togglePause(); }}
          onDoubleClick={(e) => e.stopPropagation()}
          title={label}
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: 10,
            border: 0,
            background: 'transparent',
            color: '#fff',
            cursor: 'pointer',
            pointerEvents: 'auto',
          }}
        >
          <span style={{
            width: 78, height: 78, borderRadius: 39, display: 'grid', placeItems: 'center',
            background: 'rgba(12,14,18,.62)', border: '1px solid rgba(255,255,255,.18)',
            boxShadow: '0 10px 40px rgba(0,0,0,.45)', fontSize: 30, lineHeight: 1,
          }}>▶</span>
          <span style={{
            padding: '4px 12px', borderRadius: 999, background: 'rgba(12,14,18,.72)',
            border: '1px solid rgba(255,255,255,.14)', fontSize: 12.5, fontWeight: 500, color: '#f1f5f9',
          }}>{label}</span>
        </button>
      ) : (
        <div
          data-role={mode === 'wait' ? 'hud-center-wait' : 'hud-center-buffering'}
          style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10, pointerEvents: 'none' }}
        >
          <div
            className="hud-center-pill"
            style={{
              display: 'flex', alignItems: 'center', gap: 10,
              padding: '10px 18px', borderRadius: 999,
              background: 'rgba(12,14,18,.78)', border: '1px solid rgba(255,255,255,.14)',
              boxShadow: '0 10px 34px rgba(0,0,0,.45)', color: '#f8fafc', fontSize: 13,
            }}
          >
            <span className="hud-center-spinner" aria-hidden="true" />
            <span>{label}</span>
          </div>
          {mode === 'wait' && party?.barrier && party.barrier.ready < party.barrier.total ? (
            <button
              type="button"
              data-role="hud-center-skip"
              onClick={(e) => { e.stopPropagation(); void (hudApi().skipBarrier?.() ?? Promise.resolve(false)).catch(() => false); }}
              onDoubleClick={(e) => e.stopPropagation()}
              style={{
                pointerEvents: 'auto', cursor: 'pointer', border: '1px solid rgba(244,63,94,.55)',
                background: 'rgba(244,63,94,.22)', color: '#ffe4e6', borderRadius: 999,
                padding: '6px 16px', fontSize: 12.5, fontWeight: 500,
              }}
            >
              跳过等待，立即开播
            </button>
          ) : null}
        </div>
      )}
    </div>
  );
}

export function HudWatchPartyToast(): JSX.Element | null {
  const [text, setText] = useState('');
  const timer = useRef<number | null>(null);

  useEffect(() => {
    const show = (message: string): void => {
      if (!message) return;
      setText(message);
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => {
        timer.current = null;
        setText('');
      }, 3200);
    };
    const api = hudApi();
    const off = api.onWatchPartyEvent?.((ev) => {
      if (!ev?.message) return;
      show(ev.kind === 'chat' ? `💬 ${ev.message}` : ev.message);
    }) ?? (() => { /* */ });
    const onLocal = (e: Event): void => {
      const detail = (e as CustomEvent<string | { readonly message?: string }>).detail;
      const msg = typeof detail === 'string' ? detail : (detail?.message ?? '');
      if (msg) show(msg);
    };
    window.addEventListener('sbx-hud-party-toast', onLocal);
    return () => {
      window.removeEventListener('sbx-hud-party-toast', onLocal);
      try { off(); } catch { /* */ }
      if (timer.current !== null) window.clearTimeout(timer.current);
    };
  }, []);

  if (!text) return null;
  return (
    <div
      data-role="hud-party-toast"
      style={{
        position: 'absolute',
        top: 64,
        left: '50%',
        transform: 'translateX(-50%)',
        padding: '7px 16px',
        borderRadius: 999,
        background: 'rgba(15, 18, 26, 0.82)',
        border: '1px solid rgba(244, 63, 94, 0.42)',
        color: '#ffe4e6',
        fontSize: 12.5,
        fontWeight: 500,
        pointerEvents: 'none',
        boxShadow: '0 8px 28px rgba(0,0,0,.45)',
        maxWidth: '72vw',
        whiteSpace: 'nowrap',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
      }}
    >
      {text}
    </div>
  );
}
