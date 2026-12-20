/**
 * **全屏 HUD 一起看状态徽标与悬浮提示**（v4.5.0）。
 *
 * 独立订阅 `window.hud.onWatchParty` / `onWatchPartyEvent`，
 * 既保持 `Hud.tsx` 瘦身（< 720 行），又避免心跳刷新牵动全屏主控制条重渲染。
 */
import { useEffect, useRef, useState, type JSX } from 'react';
import type { WatchPartyRemoteEvent, WatchPartyState } from '../../shared/watch-party';

interface HudPartyApi {
  partyState?: () => Promise<WatchPartyState>;
  onWatchParty?: (cb: (s: WatchPartyState) => void) => () => void;
  onWatchPartyEvent?: (cb: (ev: WatchPartyRemoteEvent) => void) => () => void;
}

function hudApi(): HudPartyApi {
  return (window as unknown as { hud?: HudPartyApi }).hud ?? {};
}

export function HudWatchPartyBadge(): JSX.Element | null {
  const [party, setParty] = useState<WatchPartyState | null>(null);

  useEffect(() => {
    let alive = true;
    const api = hudApi();
    void api.partyState?.().then((s) => { if (alive && s) setParty(s); }).catch(() => { /* */ });
    const off = api.onWatchParty?.((s) => { if (alive) setParty(s); }) ?? (() => { /* */ });
    return () => { alive = false; try { off(); } catch { /* */ } };
  }, []);

  if (!party || party.status !== 'connected' || !party.roomCode) return null;
  return (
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
  );
}

export function HudWatchPartyToast(props: { readonly isFullscreen: boolean }): JSX.Element | null {
  const [text, setText] = useState('');
  const timer = useRef<number | null>(null);

  useEffect(() => {
    const api = hudApi();
    const off = api.onWatchPartyEvent?.((ev) => {
      if (!ev?.message) return;
      setText(ev.kind === 'chat' ? `💬 ${ev.message}` : ev.message);
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => {
        timer.current = null;
        setText('');
      }, 3200);
    }) ?? (() => { /* */ });
    return () => {
      try { off(); } catch { /* */ }
      if (timer.current !== null) window.clearTimeout(timer.current);
    };
  }, []);

  if (!text || !props.isFullscreen) return null;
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
