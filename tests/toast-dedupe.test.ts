/**
 * L1 单测：**Toast 去重 / 限量 / 切页清空**（纯函数，`toast-store.ts`）。
 *
 * 用户实锤：「屏幕中央连续叠加 6 条『夸克接口返回 400，请稍后再试』，
 * 切到直播页仍残留遮挡底栏」。
 *
 * 这一组把四条硬规则钉死：
 *  ① 同一句话 5 秒内重复 → 只加计数，**可见条数严格 === 1**；
 *  ② 同时最多 1 条（新文案顶掉旧的，不是排队）；
 *  ③ 3.5 秒到期（只移除指定 id，不误删刚推的新条）；
 *  ④ 切页清空。
 */
import { describe, it, expect } from 'vitest';
import {
  EMPTY_TOAST_STATE, TOAST_DEDUPE_WINDOW_MS, TOAST_TTL_MS,
  clearToasts, expireToast, pushToast, type ToastState,
} from '../src/renderer/app/toast-store';

const T0 = 1_700_000_000_000;

function pushMany(state: ToastState, text: string, n: number, gapMs = 120): ToastState {
  let s = state;
  for (let i = 0; i < n; i++) s = pushToast(s, text, 'error', T0 + i * gapMs);
  return s;
}

describe('同一句话去重（6 条 400 只能显示 1 条）', () => {
  it('连续 6 条同文案 → active count 严格 === 1，计数 === 6', () => {
    const s = pushMany(EMPTY_TOAST_STATE, '夸克接口返回 400，请稍后再试', 6);
    expect(s.items).toHaveLength(1);
    expect(s.items[0]!.count).toBe(6);
    expect(s.items[0]!.text).toContain('400');
  });

  it('100 条同文案也不会长出第二条', () => {
    const s = pushMany(EMPTY_TOAST_STATE, '网络开小差了', 100, 10);
    expect(s.items).toHaveLength(1);
    expect(s.items[0]!.count).toBe(100);
  });

  it('第 5 秒边界内仍算同一句（< 5000ms）', () => {
    let s = pushToast(EMPTY_TOAST_STATE, '同一条', 'info', T0);
    s = pushToast(s, '同一条', 'info', T0 + TOAST_DEDUPE_WINDOW_MS - 1);
    expect(s.items).toHaveLength(1);
    expect(s.items[0]!.count).toBe(2);
  });

  it('超过 5 秒窗口 → 视作新的一条（不是永远粘在一起）', () => {
    let s = pushToast(EMPTY_TOAST_STATE, '同一条', 'info', T0);
    s = pushToast(s, '同一条', 'info', T0 + TOAST_DEDUPE_WINDOW_MS + 1);
    expect(s.items).toHaveLength(1);      // 仍然最多一条
    expect(s.items[0]!.count).toBe(1);    // 但计数重新从 1 开始
    expect(s.items[0]!.id).not.toBe(1);   // id 是新的
  });

  it('不同文案 → 新的顶掉旧的（不是排队堆叠）', () => {
    let s = pushToast(EMPTY_TOAST_STATE, '第一条', 'info', T0);
    s = pushToast(s, '第二条', 'error', T0 + 100);
    expect(s.items).toHaveLength(1);
    expect(s.items[0]!.text).toBe('第二条');
    expect(s.items[0]!.kind).toBe('error');
  });
});

describe('同时最多 1 条（绝不变成日志墙）', () => {
  it('交替推 20 条不同文案 → 始终 === 1', () => {
    let s = EMPTY_TOAST_STATE;
    for (let i = 0; i < 20; i++) {
      s = pushToast(s, `消息 ${i}`, i % 2 ? 'error' : 'info', T0 + i * 300);
      expect(s.items).toHaveLength(1);
    }
  });

  it('id 单调递增（React key 稳定）', () => {
    let s = pushToast(EMPTY_TOAST_STATE, 'a', 'info', T0);
    const id1 = s.items[0]!.id;
    s = pushToast(s, 'b', 'info', T0 + 10);
    expect(s.items[0]!.id).toBeGreaterThan(id1);
    expect(s.seq).toBeGreaterThan(id1);
  });
});

describe('到期移除', () => {
  it('只移除指定 id：被新条顶掉后，旧定时器不会误删新条', () => {
    let s = pushToast(EMPTY_TOAST_STATE, '旧', 'info', T0);
    const oldId = s.items[0]!.id;
    s = pushToast(s, '新', 'info', T0 + 100);
    const newId = s.items[0]!.id;
    // 旧条的定时器到期
    s = expireToast(s, oldId);
    expect(s.items).toHaveLength(1);
    expect(s.items[0]!.id).toBe(newId);
    expect(s.items[0]!.text).toBe('新');
  });

  it('到期后 seen 清空 → 下一句同文案重新计数', () => {
    let s = pushToast(EMPTY_TOAST_STATE, '超时了', 'error', T0);
    const id = s.items[0]!.id;
    s = expireToast(s, id);
    expect(s.items).toHaveLength(0);
    expect(s.seen).toBeNull();
    s = pushToast(s, '超时了', 'error', T0 + 200);
    expect(s.items[0]!.count).toBe(1);
  });

  it('TTL 常量是 3.5 秒（界面文案与单测同源）', () => {
    expect(TOAST_TTL_MS).toBe(3500);
    expect(TOAST_DEDUPE_WINDOW_MS).toBe(5000);
  });
});

describe('切页清空', () => {
  it('clearToasts() 返回空状态（items 空、seen 空）', () => {
    let s = pushMany(EMPTY_TOAST_STATE, '400', 3);
    s = clearToasts();
    expect(s.items).toHaveLength(0);
    expect(s.seen).toBeNull();
  });

  it('清空后再推同文案 → 计数从 1 开始（不继承旧窗口）', () => {
    let s = pushMany(EMPTY_TOAST_STATE, '400', 3);
    s = clearToasts();
    s = pushToast(s, '400', 'error', T0 + 100);
    expect(s.items[0]!.count).toBe(1);
  });
});

describe('App 接线（源码级，防回退）', () => {
  it('App 用的是 toast-store 的纯函数，不再自己写一套 Map/数组', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const src = readFileSync(join(__dirname, '..', 'src', 'renderer', 'app', 'App.tsx'), 'utf8');
    expect(src).toMatch(/from '\.\/toast-store'/);
    expect(src).toMatch(/pushToastState\(/);
    expect(src).toMatch(/expireToast\(/);
    expect(src).toMatch(/clearToastState\(/);
    // 旧写法（无限追加）必须消失
    expect(src).not.toMatch(/setToasts\(\(t\) => \[\.\.\.t,/);
  });

  it('切页（goto）会清空 Toast', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const src = readFileSync(join(__dirname, '..', 'src', 'renderer', 'app', 'App.tsx'), 'utf8');
    const at = src.indexOf('const goto = useCallback');
    expect(at).toBeGreaterThan(-1);
    const body = src.slice(at, at + 900);
    expect(body).toMatch(/clearToasts\(\)/);
  });

  it('Toast 在 .toast-wrap 里：顶部居中、顶栏下方（不是屏幕中央的 fixed bottom）', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const app = readFileSync(join(__dirname, '..', 'src', 'renderer', 'app', 'App.tsx'), 'utf8');
    expect(app).toMatch(/className="toast-wrap"/);
    expect(app).not.toMatch(/fixed bottom-6 left-1\/2/);
    const css = readFileSync(join(__dirname, '..', 'src', 'renderer', 'styles.css'), 'utf8');
    const at = css.indexOf('.toast-wrap');
    const block = css.slice(at, css.indexOf('}', at));
    /**
     * 位置必须是**顶部居中**：顶栏下方 12px，水平居中。
     * 不能贴右上角 —— 那里是夸克状态栏的操作按钮区，压住就点不到（用户实测）。
     */
    expect(block).toMatch(/top:\s*calc\(var\(--titlebar-h\)\s*\+\s*var\(--topbar-h\)\s*\+\s*12px\)/);
    expect(block).toMatch(/left:\s*50%/);
    expect(block).toMatch(/transform:\s*translateX\(-50%\)/);
    expect(block).not.toMatch(/right:\s*\d/);
  });
});
