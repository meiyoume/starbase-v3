/**
 * UI 状态 Store：导航、主题（持久化深色/浅色）、右侧面板、Toast、搜索/刷新信号。
 *
 * 关键修复（Phase 4）：
 *  - `theme` 惰性读取 `localStorage.getItem('starbase.theme')`，修复每次重启都被重置回 `light` 的缺陷；
 *  - Toast 计时器脱离 `setState` 副作用，纯数据更新 + 单一计时器防重入。
 */
import type { ThemeMode } from '../../shared/types';
import { formatErrorMessage, isAuthError } from '../../shared/format-error';
import type { NavKey } from '../app/Sidebar';
import type { PlayerRightPanel } from '../app/PlayerStage';
import {
  EMPTY_TOAST_STATE, TOAST_TTL_MS,
  clearToasts as clearToastState, expireToast, pushToast as pushToastState,
  type ToastItem, type ToastState,
} from '../app/toast-store';
import { createStore } from './create-store';

export type HomeTab = 'discover' | 'quark' | 'live';

function readSavedHome(): HomeTab {
  try {
    const v = typeof window !== 'undefined' ? window.localStorage.getItem('starbase.home') : null;
    if (v === 'quark' || v === 'live' || v === 'discover') return v;
  } catch { /* 隐私模式回落默认 */ }
  return 'discover';
}

function readSavedTheme(): ThemeMode {
  try {
    const v = typeof window !== 'undefined' ? window.localStorage.getItem('starbase.theme') : null;
    if (v === 'dark' || v === 'light') return v;
  } catch { /* 回落浅色 */ }
  return 'light';
}

export interface UiStoreState {
  readonly home: HomeTab;
  readonly nav: NavKey;
  readonly theme: ThemeMode;
  readonly updateReady: boolean;
  readonly rightPanel: PlayerRightPanel;
  readonly globalPaste: string;
  readonly quarkSearchSeed: string;
  readonly quarkReloadSeed: number;
  readonly discoverSearchSeed: { readonly kw: string; readonly seq: number };
  readonly openSourcesSignal: number;
  readonly discoverResetSignal: number;
  readonly toasts: ToastState;
}

const initialHome = readSavedHome();

export const uiStore = createStore<UiStoreState>({
  home: initialHome,
  nav: initialHome,
  theme: readSavedTheme(),
  updateReady: false,
  rightPanel: 'episodes',
  globalPaste: '',
  quarkSearchSeed: '',
  quarkReloadSeed: 0,
  discoverSearchSeed: { kw: '', seq: 0 },
  openSourcesSignal: 0,
  discoverResetSignal: 0,
  toasts: EMPTY_TOAST_STATE,
});

let toastTimer: number | null = null;
let toastActionHandler: (() => void) | null = null;

export const uiActions = {
  setHome(h: HomeTab): void {
    uiStore.setState({ home: h });
    try { window.localStorage.setItem('starbase.home', h); } catch { /* */ }
  },

  setNav(nav: NavKey): void {
    uiStore.setState({ nav });
  },

  setTheme(theme: ThemeMode): void {
    uiStore.setState({ theme });
  },

  setUpdateReady(updateReady: boolean): void {
    uiStore.setState({ updateReady });
  },

  setRightPanel(rightPanel: PlayerRightPanel): void {
    uiStore.setState({ rightPanel });
  },

  setGlobalPaste(globalPaste: string): void {
    uiStore.setState({ globalPaste });
  },

  setQuarkSearchSeed(quarkSearchSeed: string): void {
    uiStore.setState({ quarkSearchSeed });
  },

  bumpQuarkReload(): void {
    uiStore.setState((s) => ({ quarkReloadSeed: s.quarkReloadSeed + 1 }));
  },

  pushDiscoverSearch(kw: string): void {
    const k = String(kw || '').trim();
    if (!k) return;
    uiStore.setState((s) => ({
      discoverSearchSeed: { kw: k, seq: s.discoverSearchSeed.seq + 1 },
    }));
  },

  consumeDiscoverSearch(): void {
    uiStore.setState((s) => ({
      discoverSearchSeed: { kw: '', seq: s.discoverSearchSeed.seq },
    }));
  },

  bumpOpenSources(): void {
    uiStore.setState((s) => ({ openSourcesSignal: s.openSourcesSignal + 1 }));
  },

  bumpDiscoverReset(): void {
    uiStore.setState((s) => ({ discoverResetSignal: s.discoverResetSignal + 1 }));
  },

  clearToasts(): void {
    if (toastTimer !== null) {
      window.clearTimeout(toastTimer);
      toastTimer = null;
    }
    toastActionHandler = null;
    uiStore.setState({ toasts: clearToastState() });
  },

  pushToast(
    text: string,
    kind: 'info' | 'error' = 'info',
    action?: ToastItem['action'],
  ): void {
    if (!action) toastActionHandler = null;
    const prev = uiStore.getState().toasts;
    const next = pushToastState(prev, text, kind, Date.now(), action);
    const aliveId = next.items[0]!.id;
    uiStore.setState({ toasts: next });
    if (toastTimer !== null) window.clearTimeout(toastTimer);
    if (typeof window !== 'undefined') {
      toastTimer = window.setTimeout(() => {
        toastTimer = null;
        uiStore.setState((s) => ({ toasts: expireToast(s.toasts, aliveId) }));
      }, TOAST_TTL_MS);
    }
  },

  pushError(err: unknown, extra?: string): void {
    const msg = formatErrorMessage(err);
    if (isAuthError(err, msg)) {
      uiActions.pushToast(extra ?? '夸克登录已失效，请重新扫码', 'error', { label: '立即扫码登录', kind: 'quark-login' });
      return;
    }
    uiActions.pushToast(msg, 'error');
  },

  setToastAction(fn: (() => void) | null): void {
    toastActionHandler = fn;
  },

  runToastAction(): void {
    try { toastActionHandler?.(); } catch { /* */ }
  },
};
