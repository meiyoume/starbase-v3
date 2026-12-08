/**
 * L1 单测：**HUD 2.5 秒自动隐显状态机**。
 *
 * 这组用**可控时钟**测状态机逻辑（真机验收另有 `verify-stage1.mjs`）。
 * 要挡住的三类错误：
 *  ① 有菜单时把 HUD 隐藏了（用户菜单突然消失）
 *  ② 鼠标一动就无限重置计时器 → 永远不隐藏
 *  ③ 窗口态下 HUD 常驻（应该只在弹菜单时浮出）
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HUD_BOTTOM_BAR_DIP, HUD_CURSOR_JITTER_PX, HUD_CURSOR_POLL_MS, HUD_IDLE_HIDE_MS } from '../src/shared/constants';

/* ============================================================
   把协调器里的 HUD 时序逻辑抽成可测的状态机（与实现同构）
   ============================================================ */

interface HudState {
  fullscreen: boolean;
  menuOpen: boolean;
  visible: boolean;
  idleDeadline: number | null;
  lastCursor: { x: number; y: number };
}

class HudMachine {
  s: HudState = {
    fullscreen: false, menuOpen: false, visible: false,
    idleDeadline: null, lastCursor: { x: 0, y: 0 },
  };

  readonly hides: number[] = [];
  private now: () => number;

  constructor(now: () => number) {
    this.now = now;
  }

  show(cursor: { x: number; y: number }): void {
    if (!this.s.fullscreen) return;
    this.s.visible = true;
    this.s.lastCursor = cursor;
    this.armIdle();
  }

  setMenu(open: boolean): void {
    this.s.menuOpen = open;
    if (open) {
      this.s.idleDeadline = null;      // 菜单开着绝不隐藏
      // **两种模式都要显示 HUD**：全屏是控制条，窗口态是浮出的菜单层
      this.s.visible = true;
    } else if (this.s.fullscreen) {
      this.armIdle();
    } else {
      this.s.visible = false;          // 窗口态关菜单就收
    }
  }

  enterFullscreen(cursor: { x: number; y: number }): void {
    this.s.fullscreen = true;
    this.show(cursor);
  }

  exitFullscreen(): void {
    this.s.fullscreen = false;
    this.s.idleDeadline = null;
    this.s.visible = this.s.menuOpen;
  }

  /** 每 80ms 调一次；返回是否唤醒 */
  tickCursor(cur: { x: number; y: number }, appForeground: boolean): boolean {
    const dx = cur.x - this.s.lastCursor.x;
    const dy = cur.y - this.s.lastCursor.y;
    const moved = Math.abs(dx) > HUD_CURSOR_JITTER_PX || Math.abs(dy) > HUD_CURSOR_JITTER_PX;
    if (!moved) return false;
    this.s.lastCursor = cur;
    if (!this.s.fullscreen) return false;
    if (!appForeground) return false;
    if (!this.s.visible) {
      this.s.visible = true;
      this.hides.push(-1);             // -1 表示"显示"
    }
    this.armIdle();
    return true;
  }

  /** 每 tick 检查是否该隐藏 */
  tickIdle(): boolean {
    if (!this.s.fullscreen) return false;
    if (this.s.menuOpen) return false;
    if (this.s.idleDeadline === null) return false;
    if (this.now() < this.s.idleDeadline) return false;
    this.s.visible = false;
    this.s.idleDeadline = null;
    this.hides.push(this.now());
    return true;
  }

  private armIdle(): void {
    if (this.s.menuOpen) return;
    this.s.idleDeadline = this.now() + HUD_IDLE_HIDE_MS;
  }
}

/* ============================================================
   测试
   ============================================================ */

describe('常量', () => {
  it('HUD_IDLE_HIDE_MS = 2500', () => expect(HUD_IDLE_HIDE_MS).toBe(2500));
  it('轮询 80ms', () => expect(HUD_CURSOR_POLL_MS).toBe(80));
  it('抖动阈值 4px', () => expect(HUD_CURSOR_JITTER_PX).toBe(4));
  it('底部条 48px（验收断言这块无残条）', () => expect(HUD_BOTTOM_BAR_DIP).toBe(48));
});

describe('HUD 自动隐藏状态机', () => {
  let t = 0;
  let m: HudMachine;

  beforeEach(() => {
    t = 1_000_000;
    m = new HudMachine(() => t);
  });

  it('进全屏 → HUD 可见 + 起了 2.5s 计时', () => {
    m.enterFullscreen({ x: 100, y: 100 });
    expect(m.s.visible).toBe(true);
    expect(m.s.idleDeadline).toBe(t + 2500);
  });

  it('静止 2.5s 后隐藏', () => {
    m.enterFullscreen({ x: 100, y: 100 });
    t += 2400;
    expect(m.tickIdle()).toBe(false);
    expect(m.s.visible).toBe(true);
    t += 200;                 // 2600ms
    expect(m.tickIdle()).toBe(true);
    expect(m.s.visible).toBe(false);
  });

  it('**鼠标移动唤醒**（> 4px 且前台）', () => {
    m.enterFullscreen({ x: 100, y: 100 });
    t += 3000;
    m.tickIdle();                       // 已隐藏
    expect(m.s.visible).toBe(false);
    const woke = m.tickCursor({ x: 110, y: 100 }, true);
    expect(woke).toBe(true);
    expect(m.s.visible).toBe(true);
  });

  it('**抖动 < 4px 不算移动**（不会误唤醒）', () => {
    m.enterFullscreen({ x: 100, y: 100 });
    t += 3000;
    m.tickIdle();
    expect(m.s.visible).toBe(false);
    expect(m.tickCursor({ x: 102, y: 101 }, true)).toBe(false);
    expect(m.s.visible).toBe(false);
  });

  it('**本应用不在前台时鼠标移动不唤醒**（不盖别人窗口）', () => {
    m.enterFullscreen({ x: 100, y: 100 });
    t += 3000;
    m.tickIdle();
    expect(m.s.visible).toBe(false);
    expect(m.tickCursor({ x: 200, y: 200 }, false)).toBe(false);
    expect(m.s.visible).toBe(false);
  });

  it('**菜单开着时绝不隐藏**（时间过去很久也不隐藏）', () => {
    m.enterFullscreen({ x: 100, y: 100 });
    m.setMenu(true);
    t += 60_000;
    expect(m.tickIdle()).toBe(false);
    expect(m.s.visible).toBe(true);
  });

  it('关菜单后重新计时，2.5s 才隐藏', () => {
    m.enterFullscreen({ x: 100, y: 100 });
    m.setMenu(true);
    t += 10_000;
    m.setMenu(false);
    expect(m.s.idleDeadline).toBe(t + 2500);
    t += 2000;
    expect(m.tickIdle()).toBe(false);
    t += 600;
    expect(m.tickIdle()).toBe(true);
  });

  it('鼠标持续移动会不断续期（但一旦停下 2.5s 就隐藏）', () => {
    m.enterFullscreen({ x: 0, y: 0 });
    for (let i = 1; i <= 20; i++) {
      t += 200;
      m.tickCursor({ x: i * 20, y: 0 }, true);
      m.tickIdle();
    }
    // 一直在动 → 一直可见
    expect(m.s.visible).toBe(true);
    // 停下
    t += 2600;
    expect(m.tickIdle()).toBe(true);
    expect(m.s.visible).toBe(false);
  });

  it('退全屏后 HUD 立即收起（除非有菜单）', () => {
    m.enterFullscreen({ x: 0, y: 0 });
    expect(m.s.visible).toBe(true);
    m.exitFullscreen();
    expect(m.s.visible).toBe(false);
  });

  it('退全屏时若有菜单则保持可见（窗口态菜单浮出）', () => {
    m.enterFullscreen({ x: 0, y: 0 });
    m.setMenu(true);
    m.exitFullscreen();
    expect(m.s.visible).toBe(true);
  });

  it('**窗口态下 HUD 默认不可见**', () => {
    expect(m.s.fullscreen).toBe(false);
    expect(m.s.visible).toBe(false);
    // 窗口态的鼠标移动不唤醒 HUD
    expect(m.tickCursor({ x: 500, y: 500 }, true)).toBe(false);
    expect(m.s.visible).toBe(false);
  });

  it('窗口态弹菜单 → HUD 浮出；关菜单 → 收起', () => {
    m.setMenu(true);
    expect(m.s.visible).toBe(true);
    m.setMenu(false);
    expect(m.s.visible).toBe(false);
  });
});

describe('协调器实现与状态机同构（源码守卫）', () => {
  const src = readFileSync(join(__dirname, '..', 'src', 'main', 'stage', 'stage-coordinator.ts'), 'utf8');

  it('用 HUD_IDLE_HIDE_MS 起计时（不是硬编码 2500）', () => {
    expect(src).toContain('HUD_IDLE_HIDE_MS');
    expect(src).toMatch(/setTimeout\([\s\S]{0,200}HUD_IDLE_HIDE_MS/);
  });

  it('计时器回调里**先检查 menuOpen 再隐藏**', () => {
    expect(src).toMatch(/hudTimer[\s\S]{0,300}if \(this\.menuOpen\) return/);
    expect(src).toMatch(/if \(!this\.fullscreen\) return/);
  });

  it('setMenuOpen(true) 会取消隐藏计时', () => {
    expect(src).toMatch(/setMenuOpen\(open: boolean\)[\s\S]{0,400}clearIdleTimer\(\)/);
  });

  it('光标轮询用 HUD_CURSOR_POLL_MS 且带前台判断', () => {
    expect(src).toContain('HUD_CURSOR_POLL_MS');
    expect(src).toMatch(/appInForeground\(\)/);
    expect(src).toMatch(/HUD_CURSOR_JITTER_PX/);
  });

  it('隐藏走 hideHudHard → SW_HIDE', () => {
    expect(src).toMatch(/hideHudHard\(\)[\s\S]{0,200}this\.hud\.hideHard\(\)/);
  });

  it('退出全屏时停掉计时器与轮询', () => {
    expect(src).toMatch(/stopAutoHide[\s\S]{0,200}clearIdleTimer\(\)[\s\S]{0,200}stopCursorWatch\(\)/);
  });

  it('全屏时主窗口常驻栏被隐藏（CSS 守卫在 styles.css）', () => {
    const css = readFileSync(join(__dirname, '..', 'src', 'renderer', 'styles.css'), 'utf8');
    expect(css).toMatch(/body\[data-fullscreen='1'\] \.app-chrome[\s\S]{0,60}display:\s*none/);
  });

  it('渲染层收到全屏事件后设置 body[data-fullscreen]', () => {
    const app = readFileSync(join(__dirname, '..', 'src', 'renderer', 'app', 'App.tsx'), 'utf8');
    expect(app).toMatch(/document\.body\.dataset\.fullscreen\s*=\s*f\.fullscreen/);
  });
});

afterEach(() => { vi.restoreAllMocks(); });
