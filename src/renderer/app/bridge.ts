/** 渲染层用的类型化桥（`window.star` 由 preload 注入） */
import type { StarBridge } from '../../shared/ipc-contract';

declare global {
  interface Window {
    star: StarBridge;
  }
}

export function bridge(): StarBridge {
  if (!window.star) {
    throw new Error('IPC 桥未注入（preload 没加载）');
  }
  return window.star;
}

/** 把 Result 变体解成值或抛出可读错误（界面 catch 后直接显示 message） */
export async function unwrap<T>(p: Promise<{ ok: true; data: T } | { ok: false; error: { message: string } }>): Promise<T> {
  const r = await p;
  if (r.ok) return r.data;
  throw new Error(r.error.message);
}
