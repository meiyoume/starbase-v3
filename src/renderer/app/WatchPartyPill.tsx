/**
 * **一起看（Watch Party）状态入口胶囊按钮 + 首页醒目快捷条**（v4.6.2）。
 *
 * 独立订阅 `watchPartyStore`，挂载在应用顶栏右侧与播放器深色顶栏中；
 * 默认不随启动自动连入，已记住房间时一键加入，已连接时可随时退出且不打断本地播放。
 */
import { memo, useState } from 'react';
import type { WatchPartyState } from '../../shared/watch-party';
import { bridge as appBridge } from './bridge';
import { useStore } from '../store/create-store';
import { uiActions } from '../store/ui-store';
import { watchPartyActions, watchPartyStore } from '../store/watch-party-store';

export interface WatchPartyPillProps {
  /** 播放器深色顶栏紧凑样式 */
  readonly compact?: boolean;
}

function rememberedRoomCode(s: WatchPartyState): string {
  const rooms = s?.savedRooms ?? [];
  return rooms.find((r) => r.pinned)?.code || s?.lastRoomCode || rooms[0]?.code || '';
}

async function invokeJoinRemembered(): Promise<void> {
  try {
    const r = await appBridge().invoke('party:joinRemembered');
    if (r.ok) {
      watchPartyActions.setState(r.data);
      uiActions.pushToast(`已加入一起看房间 #${r.data.roomCode}`);
    } else {
      uiActions.pushToast(r.error.message, 'error');
    }
  } catch (e) {
    uiActions.pushToast(e instanceof Error ? e.message : '加入一起看失败', 'error');
  }
}

let leaveInFlight = false;
async function invokeLeaveParty(): Promise<void> {
  if (leaveInFlight) return;
  leaveInFlight = true;
  try {
    const next = await appBridge().invoke('party:leave');
    watchPartyActions.setState(next);
    watchPartyActions.clearChat();
    uiActions.pushToast('已退出一起看，当前可单独观看');
  } catch (e) {
    uiActions.pushToast(e instanceof Error ? e.message : '退出一起看失败', 'error');
  } finally {
    leaveInFlight = false;
  }
}

export const WatchPartyPill = memo(function WatchPartyPill(props: WatchPartyPillProps): JSX.Element {
  const status = useStore(watchPartyStore, (s) => s.state.status);
  const roomCode = useStore(watchPartyStore, (s) => s.state.roomCode);
  const memberCount = useStore(watchPartyStore, (s) => (s.state?.members ?? []).length);
  const lastRoomCode = useStore(watchPartyStore, (s) => rememberedRoomCode(s.state));
  const [busy, setBusy] = useState(false);

  const connected = status === 'connected' && !!roomCode;
  const connecting = status === 'connecting' || status === 'reconnecting';

  const join = async (): Promise<void> => {
    if (busy || connecting) return;
    setBusy(true);
    try { await invokeJoinRemembered(); } finally { setBusy(false); }
  };

  if (props.compact) {
    return (
      <span className="inline-flex flex-nowrap items-center gap-1.5 whitespace-nowrap">
        <button
          type="button"
          data-role="stage-watch-party-btn"
          data-connected={connected ? '1' : '0'}
          className="pt-btn"
          style={connected ? {
            background: 'rgba(244, 63, 94, 0.18)',
            borderColor: 'rgba(244, 63, 94, 0.42)',
            color: '#fda4af',
          } : undefined}
          title={connected
            ? `一起看中 · ${memberCount} 台在线（点击管理）`
            : lastRoomCode
              ? `一键加入一起看（已记住房间 ${lastRoomCode}）`
              : '绑定一起看'}
          onClick={() => { if (connected || !lastRoomCode) watchPartyActions.open(); else void join(); }}
        >
          <span
            className="inline-block h-1.5 w-1.5 rounded-full"
            style={{ background: connected ? '#fb7185' : connecting ? '#fbbf24' : '#7fb2ff' }}
          />
          <span>{connected ? `一起看 · ${memberCount}台` : connecting ? '连接中…' : lastRoomCode ? '一键加入' : '一起看'}</span>
        </button>
        {connected ? (
          <button
            type="button"
            data-role="stage-watch-party-leave"
            className="pt-btn whitespace-nowrap"
            style={{ color: '#fda4af' }}
            title="退出一起看（不停止当前播放）"
            onClick={() => void invokeLeaveParty()}
          >
            退出
          </button>
        ) : null}
      </span>
    );
  }

  return (
    <div className="app-no-drag flex flex-nowrap items-center justify-end gap-1.5 whitespace-nowrap" style={{ minWidth: 0 }}>
      <button
        type="button"
        data-role={connected || !lastRoomCode ? 'watch-party-entry' : 'watch-party-oneclick-join'}
        data-connected={connected ? '1' : '0'}
        className="inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-3 text-[12px] font-medium leading-none transition-colors"
        style={connected ? {
          background: 'rgba(244, 63, 94, 0.14)',
          color: '#f43f5e',
          border: '1px solid rgba(244, 63, 94, 0.38)',
        } : {
          background: lastRoomCode ? 'rgba(244, 63, 94, 0.12)' : 'var(--surface-2)',
          color: lastRoomCode ? '#f43f5e' : 'var(--ink)',
          border: '1px solid ' + (lastRoomCode ? 'rgba(244, 63, 94, 0.34)' : 'var(--line)'),
        }}
        disabled={busy || connecting}
        title={connected
          ? `一起看中 · 房间 ${roomCode}（${memberCount} 台在线）— 点击管理`
          : lastRoomCode
            ? `一键加入已记住的专属房间 ${lastRoomCode}`
            : '绑定一起看（粘贴专属口令）'}
        onClick={() => { if (connected || !lastRoomCode) watchPartyActions.open(); else void join(); }}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="shrink-0">
          <path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z" />
        </svg>
        {connected ? (
          <span className="whitespace-nowrap">一起看 · {memberCount}台</span>
        ) : connecting ? (
          <span className="whitespace-nowrap">连接中…</span>
        ) : lastRoomCode ? (
          <span className="whitespace-nowrap">一键加入一起看</span>
        ) : (
          <span className="whitespace-nowrap">绑定一起看</span>
        )}
      </button>
      {connected ? (
        <button
          type="button"
          data-role="watch-party-topbar-leave"
          className="inline-flex h-8 shrink-0 items-center whitespace-nowrap rounded-full px-2.5 text-[12px] font-medium leading-none transition-colors"
          style={{ background: 'var(--surface-2)', color: 'var(--ink-soft)', border: '1px solid var(--line)' }}
          title="退出一起看（不停止当前播放，保留房间记忆）"
          onClick={() => void invokeLeaveParty()}
        >
          退出
        </button>
      ) : null}
    </div>
  );
});

/** 主页面醒目快捷条（DiscoverPage 顶部） */
export const WatchPartyHomeBanner = memo(function WatchPartyHomeBanner(): JSX.Element {
  const status = useStore(watchPartyStore, (s) => s.state.status);
  const roomCode = useStore(watchPartyStore, (s) => s.state.roomCode);
  const memberCount = useStore(watchPartyStore, (s) => (s.state?.members ?? []).length);
  const lastRoomCode = useStore(watchPartyStore, (s) => rememberedRoomCode(s.state));
  const [busy, setBusy] = useState(false);
  const connected = status === 'connected' && !!roomCode;
  const connecting = status === 'connecting' || status === 'reconnecting';

  const join = async (): Promise<void> => {
    if (busy || connecting) return;
    setBusy(true);
    try { await invokeJoinRemembered(); } finally { setBusy(false); }
  };

  return (
    <div
      data-role="watch-party-home-banner"
      data-connected={connected ? '1' : '0'}
      className="mb-4 flex flex-wrap items-center gap-3 rounded-2xl px-4 py-3"
      style={{
        background: connected
          ? 'linear-gradient(110deg, rgba(244,63,94,.16), rgba(244,63,94,.03))'
          : lastRoomCode
            ? 'linear-gradient(110deg, rgba(244,63,94,.10), transparent 70%)'
            : 'var(--surface-2)',
        border: `1px solid ${connected || lastRoomCode ? 'rgba(244,63,94,.30)' : 'var(--line)'}`,
      }}
    >
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 text-[13px] font-semibold" style={{ color: connected ? '#e11d48' : 'var(--ink)' }}>
          <span>💕 一起看</span>
          {connected ? <span data-role="watch-party-home-status">一起看中 · {memberCount} 台在线</span> : null}
        </div>
        <div className="mt-0.5 truncate text-[11.5px]" style={{ color: 'var(--ink-mute)' }}>
          {connected
            ? `房间 ${roomCode} · 暂停、播放、进度与选集实时同步`
            : lastRoomCode
              ? `已记住专属房间 ${lastRoomCode}，点一下直接连入；若对方正在看会自动预缓冲无缝跟上`
              : '支持手机 + 电脑最多 8 台设备同房，粘贴一次专属口令即可永久记住'}
        </div>
      </div>
      {connected ? (
        <>
          <button
            type="button"
            data-role="watch-party-home-manage"
            className="rounded-xl px-3 py-1.5 text-[12px] font-medium"
            style={{ background: 'var(--surface)', border: '1px solid var(--line)', color: 'var(--ink)' }}
            onClick={() => watchPartyActions.open()}
          >
            管理房间
          </button>
          <button
            type="button"
            data-role="watch-party-home-leave"
            className="rounded-xl px-3 py-1.5 text-[12px] font-semibold text-white"
            style={{ background: '#e11d48' }}
            onClick={() => void invokeLeaveParty()}
          >
            退出一起看
          </button>
        </>
      ) : lastRoomCode ? (
        <>
          <button
            type="button"
            data-role="watch-party-home-join"
            disabled={busy || connecting}
            className="rounded-xl px-4 py-1.5 text-[12px] font-semibold text-white disabled:opacity-60"
            style={{ background: '#e11d48' }}
            onClick={() => void join()}
          >
            {busy || connecting ? '连接中…' : '一键加入一起看'}
          </button>
          <button
            type="button"
            data-role="watch-party-home-open"
            className="rounded-xl px-3 py-1.5 text-[12px] font-medium"
            style={{ background: 'var(--surface)', border: '1px solid var(--line)', color: 'var(--ink-soft)' }}
            onClick={() => watchPartyActions.open()}
          >
            管理
          </button>
        </>
      ) : (
        <button
          type="button"
          data-role="watch-party-home-bind"
          className="rounded-xl px-4 py-1.5 text-[12px] font-semibold text-white"
          style={{ background: '#e11d48' }}
          onClick={() => watchPartyActions.open()}
        >
          绑定一起看
        </button>
      )}
    </div>
  );
});
