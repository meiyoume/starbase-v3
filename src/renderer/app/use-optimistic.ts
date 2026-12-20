import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * **乐观更新 + 防回弹**（v3.2.0 操控顺滑度核心）。
 *
 * 真机反馈：「点了按钮半秒后图标才变」「拖音量滑块往回弹」。
 * 根因是界面状态完全依赖主进程 ~4Hz 的状态泵：
 * 每次点击都要等一个来回（IPC + mpv + 回推），最快也是 250ms 量级。
 *
 * 这里的做法：
 *  ① 用户操作的**那一刻**就改本地显示值（`optimistic`），肉眼 0ms；
 *  ② 在 `holdMs`（默认 350ms）内**忽略服务端推来的旧值**，
 *     等主进程真的追上来了再交还控制权 —— 这就是"防回弹锁"；
 *  ③ `holdMs` 之后自动以服务端值为准，不会永久发散。
 *
 * 关键点：**锁只锁被用户改过的那个字段**。播放进度这类高频变化的值
 * 不应该被锁住（否则拖动结束后进度条会僵几秒），所以对 `positionSec`
 * 这种要用 `useOptimisticNumber` 的"短锁"模式（80ms）单独处理。
 */
export interface OptimisticOptions {
  /** 服务端推来的权威值 */
  readonly server: number;
  /** 防回弹窗口（毫秒），窗口内的服务端推送被忽略 */
  readonly holdMs?: number;
}

export function useOptimisticNumber({ server, holdMs = 350 }: OptimisticOptions): {
  value: number;
  set: (next: number) => void;
  /** 立即释放锁（例如拖动结束、确认服务端已追上） */
  release: () => void;
} {
  const [local, setLocal] = useState(server);
  const lockUntil = useRef(0);
  const serverRef = useRef(server);
  serverRef.current = server;
  const holdTimer = useRef<number | null>(null);

  /**
   * 服务端更新：只有在**没锁**的时候才采纳。
   * ⚠ 不能用 `useEffect([server])` 里直接 setLocal —— 那会在锁期内覆盖乐观值。
   */
  useEffect(() => {
    if (Date.now() < lockUntil.current) return;
    setLocal(server);
  }, [server]);

  /** v4.6.6：锁到期主动对齐一次 —— 服务端那之后不再推送时，本地值不能永久停在乐观态 */
  const armHold = useCallback((ms: number): void => {
    if (holdTimer.current !== null) window.clearTimeout(holdTimer.current);
    holdTimer.current = window.setTimeout(() => {
      holdTimer.current = null;
      lockUntil.current = 0;
      setLocal(serverRef.current);
    }, ms);
  }, []);
  useEffect(() => () => {
    if (holdTimer.current !== null) window.clearTimeout(holdTimer.current);
  }, []);

  const set = useCallback((next: number): void => {
    lockUntil.current = Date.now() + holdMs;
    setLocal(next);
    armHold(holdMs);
  }, [holdMs, armHold]);

  const release = useCallback((): void => {
    lockUntil.current = 0;
    if (holdTimer.current !== null) { window.clearTimeout(holdTimer.current); holdTimer.current = null; }
    setLocal(serverRef.current);
  }, []);

  return { value: local, set, release };
}

/**
 * **布尔乐观更新**（播放/暂停、静音）。
 *
 * 与数字版同样的锁语义，但布尔值更简单：点击立刻翻转，
 * 锁期内不采纳服务端旧值；锁到期后自动对齐服务端。
 */
export function useOptimisticBool(server: boolean, holdMs = 350): {
  value: boolean;
  set: (next: boolean) => void;
  toggle: () => void;
} {
  const [local, setLocal] = useState(server);
  const lockUntil = useRef(0);
  const serverRef = useRef(server);
  serverRef.current = server;
  const holdTimer = useRef<number | null>(null);

  useEffect(() => {
    if (Date.now() < lockUntil.current) return;
    setLocal(server);
  }, [server]);

  /** v4.6.6：锁到期主动对齐一次，避免服务端停推后图标永久反相 */
  const armHold = useCallback((ms: number): void => {
    if (holdTimer.current !== null) window.clearTimeout(holdTimer.current);
    holdTimer.current = window.setTimeout(() => {
      holdTimer.current = null;
      lockUntil.current = 0;
      setLocal(serverRef.current);
    }, ms);
  }, []);
  useEffect(() => () => {
    if (holdTimer.current !== null) window.clearTimeout(holdTimer.current);
  }, []);

  const set = useCallback((next: boolean): void => {
    lockUntil.current = Date.now() + holdMs;
    setLocal(next);
    armHold(holdMs);
  }, [holdMs, armHold]);

  const toggle = useCallback((): void => {
    lockUntil.current = Date.now() + holdMs;
    setLocal((v) => !v);
    armHold(holdMs);
  }, [holdMs, armHold]);

  return { value: local, set, toggle };
}

/** 格式化秒 → `01:12:35` / `12:35` */
export function fmtClock(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '00:00';
  const s = Math.floor(sec % 60);
  const m = Math.floor((sec / 60) % 60);
  const h = Math.floor(sec / 3600);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}
