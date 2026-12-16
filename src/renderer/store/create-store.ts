/**
 * 零外部依赖轻量外部状态容器（基于 React 18 内置 `useSyncExternalStore`）。
 *
 * 特点：
 *  - 支持细粒度 selector 订阅（仅当选中分片变化时触发组件重渲染）；
 *  - 支持在 React 组件树外（事件回调 / 异步编排 / 单测）同步读写；
 *  - 零第三方包依赖，离线环境 100% 稳定。
 */
import { useSyncExternalStore } from 'react';

export type SetStateInput<T> = Partial<T> | ((prev: T) => Partial<T> | T);

export interface ExternalStore<T> {
  getState: () => T;
  setState: (input: SetStateInput<T>) => void;
  subscribe: (listener: () => void) => () => void;
  reset: () => void;
}

export function createStore<T extends object>(initial: T): ExternalStore<T> {
  let state = initial;
  const listeners = new Set<() => void>();

  const getState = (): T => state;

  const setState = (input: SetStateInput<T>): void => {
    const patch = typeof input === 'function' ? input(state) : input;
    if (!patch || Object.is(patch, state)) return;
    let changed = false;
    const next = { ...state } as T;
    for (const key of Object.keys(patch) as Array<keyof T>) {
      if (!Object.is(state[key], (patch as Partial<T>)[key])) {
        next[key] = (patch as Partial<T>)[key] as T[keyof T];
        changed = true;
      }
    }
    if (!changed) return;
    state = next;
    for (const fn of listeners) fn();
  };

  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };

  const reset = (): void => {
    state = initial;
    for (const fn of listeners) fn();
  };

  return { getState, setState, subscribe, reset };
}

export function useStore<T extends object, S>(
  store: ExternalStore<T>,
  selector: (state: T) => S,
): S {
  return useSyncExternalStore(
    store.subscribe,
    () => selector(store.getState()),
    () => selector(store.getState()),
  );
}
