/**
 * **星幕一起看（Watch Party）渲染层 Store**（v4.5.0）。
 *
 * 独立于 `App` 与海报墙：连接心跳、成员变化、互动消息只更新 `WatchPartyPill`
 * 与 `WatchPartyModal`，绝不触发 `App` 或列表页重渲染。
 */
import { INITIAL_WATCH_PARTY_STATE, type WatchPartyState } from '../../shared/watch-party';
import { createStore } from './create-store';

export interface WatchPartyChatItem {
  readonly id: number;
  readonly actorNick: string;
  readonly text: string;
  readonly at: number;
}

export interface WatchPartyStoreState {
  readonly open: boolean;
  readonly state: WatchPartyState;
  readonly chatLog: readonly WatchPartyChatItem[];
}

export const watchPartyStore = createStore<WatchPartyStoreState>({
  open: false,
  state: INITIAL_WATCH_PARTY_STATE,
  chatLog: [],
});

let chatSeq = 0;
let syncRunner: (() => void) | null = null;

export const watchPartyActions = {
  open(): void {
    watchPartyStore.setState({ open: true });
  },

  close(): void {
    watchPartyStore.setState({ open: false });
  },

  toggle(): void {
    watchPartyStore.setState((prev) => ({ open: !prev.open }));
  },

  setState(state: WatchPartyState): void {
    watchPartyStore.setState({ state });
  },

  registerSyncRunner(fn: (() => void) | null): void {
    syncRunner = fn;
  },

  triggerSyncCurrentMedia(): void {
    try { syncRunner?.(); } catch { /* */ }
  },

  appendChat(actorNick: string, text: string, at: number): void {
    const id = ++chatSeq;
    watchPartyStore.setState((prev) => ({
      chatLog: [...prev.chatLog.slice(-29), { id, actorNick, text, at }],
    }));
  },

  clearChat(): void {
    watchPartyStore.setState({ chatLog: [] });
  },

  resetAllForTest(): void {
    chatSeq = 0;
    syncRunner = null;
    watchPartyStore.reset();
  },
};
