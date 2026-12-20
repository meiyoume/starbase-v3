/**
 * **一起看（Watch Party）状态入口胶囊按钮**（v4.5.0）。
 *
 * 独立订阅 `watchPartyStore`，挂载在应用顶栏右侧与播放器深色顶栏中，
 * 状态刷新（心跳/在线人数/重连）绝不触发 `App` 或 `PlayerStage` 重渲染。
 */
import { memo } from 'react';
import { useStore } from '../store/create-store';
import { watchPartyActions, watchPartyStore } from '../store/watch-party-store';

export interface WatchPartyPillProps {
  /** 播放器深色顶栏紧凑样式 */
  readonly compact?: boolean;
}

export const WatchPartyPill = memo(function WatchPartyPill(props: WatchPartyPillProps): JSX.Element {
  const status = useStore(watchPartyStore, (s) => s.state.status);
  const roomCode = useStore(watchPartyStore, (s) => s.state.roomCode);
  const memberCount = useStore(watchPartyStore, (s) => s.state.members.length);
  const lastRoomCode = useStore(watchPartyStore, (s) => s.state.lastRoomCode);

  const connected = status === 'connected' && !!roomCode;
  const connecting = status === 'connecting' || status === 'reconnecting';

  if (props.compact) {
    return (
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
          ? `正在一起看 · 房间 ${roomCode}（${memberCount} 人在线）— 点击管理`
          : lastRoomCode
            ? `一起看（上次专属房 ${lastRoomCode}，点击一键重回）`
            : '远程双人一起看电视 / 同步播放'}
        onClick={() => watchPartyActions.open()}
      >
        <span
          className="inline-block h-1.5 w-1.5 rounded-full"
          style={{
            background: connected ? '#fb7185' : connecting ? '#fbbf24' : '#7fb2ff',
          }}
        />
        <span>{connected ? `${roomCode} · ${memberCount}人` : connecting ? '连接中…' : '一起看'}</span>
      </button>
    );
  }

  return (
    <div className="app-no-drag flex items-center justify-end">
      <button
        type="button"
        data-role="watch-party-entry"
        data-connected={connected ? '1' : '0'}
        className="inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-[12px] font-medium transition-colors"
        style={connected ? {
          background: 'rgba(244, 63, 94, 0.14)',
          color: '#e11d48',
          border: '1px solid rgba(244, 63, 94, 0.36)',
        } : {
          background: 'var(--surface-2)',
          color: 'var(--ink)',
          border: '1px solid var(--line)',
        }}
        title={connected
          ? `已连接一起看房间 ${roomCode}（${memberCount} 人在线）`
          : lastRoomCode
            ? `远程双人一起看（已记住房间 ${lastRoomCode}，点此一键重回）`
            : '远程双人一起看电视 / 同步暂停与进度'}
        onClick={() => watchPartyActions.open()}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z" />
        </svg>
        {connected ? (
          <>
            <span className="font-mono font-semibold tracking-wider">{roomCode}</span>
            <span className="text-[11px] opacity-80">{memberCount}人</span>
          </>
        ) : connecting ? (
          <span>重连中…</span>
        ) : (
          <span>一起看</span>
        )}
      </button>
    </div>
  );
});
