/**
 * Phase 3 回归测试：StageCoordinator FSM + 串行点击/双击手势去竞态 +
 * 退全屏窗口还原 + onMenuClosedByClick 回调 + 混 DPI 多屏几何 + mpv Job Object。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { dipRect, physicalRect } from '../src/shared/types';
import { pickDisplayForPhysical } from '../src/main/win32/geometry';

const ROOT = join(__dirname, '..');
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8');

function fakeMainWindow(opts: { maximized?: boolean } = {}) {
  const hwnd = 0xaaaa0n;
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64LE(hwnd, 0);
  let fs = false;
  let maximized = !!opts.maximized;
  const maximize = vi.fn(() => { maximized = true; });
  return {
    getBounds: () => ({ x: 0, y: 0, width: 1360, height: 860 }),
    getContentSize: () => [1360, 820] as [number, number],
    getNativeWindowHandle: () => buf,
    webContents: { send: vi.fn() },
    setFullScreen: vi.fn((v: boolean) => { fs = v; }),
    isFullScreen: () => fs,
    isMaximized: () => maximized,
    maximize,
    moveTop: vi.fn(),
    on: vi.fn(),
    isDestroyed: () => false,
    contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
  };
}

function fakeHud() {
  let visible = false;
  return {
    setOwnerTo: vi.fn(),
    place: vi.fn(),
    showNoActivate: vi.fn(() => { visible = true; }),
    setVisible: vi.fn((v: boolean) => { visible = v; }),
    hideHard: vi.fn(() => { visible = false; }),
    isVisible: () => visible,
    getHwnd: () => 0x2222n,
    dispose: vi.fn(),
    send: vi.fn(),
  };
}

function makeSlowMpv(toggleDelayMs = 25) {
  let paused = false;
  const toggleCalls: boolean[] = [];
  const state = () => ({
    playing: true,
    paused,
    positionSec: 10,
    durationSec: 100,
    volume: 100 as never,
    muted: false,
    speed: 1,
    width: 1920,
    height: 1080,
    ready: true,
  });
  return {
    kind: 'mpv' as const,
    start: async () => ({ ok: true, version: 'mpv-test' }),
    load: async () => ({ ok: true }),
    stop: async () => { /* */ },
    dispose: async () => { /* */ },
    getState: state,
    resolveNativeWindow: () => 0x1111n,
    getPid: () => 4321,
    getTitle: () => 'Test',
    getTracks: async () => [],
    setVolume: (v: number) => v as never,
    setMuted: async (m: boolean) => m,
    togglePause: async () => {
      await new Promise((r) => setTimeout(r, toggleDelayMs));
      paused = !paused;
      toggleCalls.push(paused);
      return paused;
    },
    onEvent: () => () => { /* */ },
    _isPaused: () => paused,
    _toggleCalls: () => toggleCalls,
  };
}

describe('Phase 3 · StageCoordinator 串行手势、FSM 与退全屏恢复', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  async function loadStage() {
    const placed: Array<{ x: number; y: number; width: number; height: number }> = [];
    vi.doMock('../src/main/win32/native-window', () => ({
      HIDE_WINDOWS: false,
      configureVideoWindow: vi.fn(),
      findWindowByPid: () => 0x1111n,
      getClientBounds: () => ({ x: 0, y: 0, width: 1360, height: 820 }),
      getCursorPos: () => ({ x: 0, y: 0 }),
      getForegroundWindow: () => 0n,
      getOwner: () => 0xaaaa0n,
      getRoot: () => 0n,
      getExStyle: () => 0x80,
      getStyle: () => 0,
      hasExStyle: () => false,
      isWindowVisible: () => true,
      placeWindow: (_h: bigint, r: { x: number; y: number; width: number; height: number }) => {
        placed.push(r);
        return r;
      },
      raiseWindowAbove: vi.fn(),
      setOwner: vi.fn(),
      setWindowVisible: vi.fn(),
      stripResizableFrame: () => true,
      getVisibleBounds: () => ({ x: 0, y: 0, width: 1000, height: 600 }),
      WS_EX_TOPMOST: 0x08,
      WS_EX_TOOLWINDOW: 0x80,
      WS_THICKFRAME: 0x40000,
      WS_CAPTION: 0xc00000,
      WS_MAXIMIZEBOX: 0x10000,
    }));
    vi.doMock('../src/main/win32/geometry', () => ({
      displayPhysical: () => ({ x: 0, y: 0, width: 2560, height: 1440 }),
      fullscreenVideoPhysical: () => ({ x: 0, y: 0, width: 2560, height: 1440 }),
      pickDisplayForDip: () => ({ id: 1 }),
      physicalToDip: (r: { x: number; y: number; width: number; height: number }) => ({ left: r.x, top: r.y, width: r.width, height: r.height }),
    }));
    vi.doMock('electron', () => ({
      app: { getPath: () => 'C:/tmp' },
      BrowserWindow: class { /* */ },
      screen: {
        getAllDisplays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 1707, height: 960 }, scaleFactor: 1.5 }],
        getPrimaryDisplay: () => ({ id: 1, bounds: { x: 0, y: 0, width: 1707, height: 960 }, scaleFactor: 1.5 }),
      },
    }));
    const mod = await import('../src/main/stage/stage-coordinator');
    return { StageCoordinator: mod.StageCoordinator, placed };
  }

  it('HUD 慢速双击（click #1 → click #2 尚未完成 → dblclick 到达）绝不再误暂停', async () => {
    const { StageCoordinator } = await loadStage();
    const mpv = makeSlowMpv(30);
    const sc = new StageCoordinator({
      mainWindow: fakeMainWindow() as never,
      mpv: mpv as never,
      hud: fakeHud() as never,
    });
    await sc.setEngine('mpv');
    expect(sc.getStageMode()).toBe('mpv-windowed');

    const t0 = Date.now();
    // 模拟 HUD 透明层派发 click #1 → click #2 → dblclick（此时两次 togglePause 仍在异步队列中）
    sc.actClick(t0);
    sc.actClick(t0 + 40);
    sc.actDoubleClick(t0 + 45);

    // 等串行队列全部落位
    await new Promise((r) => setTimeout(r, 150));
    expect(mpv._toggleCalls()).toEqual([true, false]);
    expect(mpv._isPaused()).toBe(false);
  });

  it('mpv 墙面双击（仅 1 次 click + dblclick + 尾随 click）精准补翻 1 次回到播放态', async () => {
    const { StageCoordinator } = await loadStage();
    const mpv = makeSlowMpv(20);
    const sc = new StageCoordinator({
      mainWindow: fakeMainWindow() as never,
      mpv: mpv as never,
      hud: fakeHud() as never,
    });
    await sc.setEngine('mpv');

    const t0 = Date.now();
    sc.actClick(t0);
    sc.actDoubleClick(t0 + 50);
    // 模拟 mpv 尾随的第三次 MBTN_LEFT，必须被吞掉
    sc.actClick(t0 + 80);

    await new Promise((r) => setTimeout(r, 120));
    expect(mpv._toggleCalls()).toEqual([true, false]);
    expect(mpv._isPaused()).toBe(false);
  });

  it('陈年单击（> 800ms 前）不会污染后续 mpv 双击的奇偶判定', async () => {
    const { StageCoordinator } = await loadStage();
    const mpv = makeSlowMpv(10);
    const sc = new StageCoordinator({
      mainWindow: fakeMainWindow() as never,
      mpv: mpv as never,
      hud: fakeHud() as never,
    });
    await sc.setEngine('mpv');

    // 先单击暂停
    sc.actClick(1000);
    await new Promise((r) => setTimeout(r, 40));
    expect(mpv._isPaused()).toBe(true);

    // 5 秒后双击全屏（mpv 发 1 次 click + dblclick），应恢复到双击前的 paused=true
    sc.actClick(6000);
    sc.actDoubleClick(6050);
    await new Promise((r) => setTimeout(r, 80));
    expect(mpv._isPaused()).toBe(true);
  });

  it('点视频收起右侧面板时必须触发 onMenuClosedByClick 回调且不暂停', async () => {
    const { StageCoordinator } = await loadStage();
    const mpv = makeSlowMpv(10);
    const onMenuClosedByClick = vi.fn();
    const sc = new StageCoordinator({
      mainWindow: fakeMainWindow() as never,
      mpv: mpv as never,
      hud: fakeHud() as never,
      onMenuClosedByClick,
    });
    await sc.setEngine('mpv');
    sc.setSidePanelOpen(true);

    sc.actClick(Date.now());
    await new Promise((r) => setTimeout(r, 40));
    expect(onMenuClosedByClick).toHaveBeenCalledTimes(1);
    expect(mpv._toggleCalls()).toEqual([]);
  });

  it('进出全屏保留 windowedVideoDip 并恢复原本最大化状态（无窄条闪烁）', async () => {
    const { StageCoordinator } = await loadStage();
    const main = fakeMainWindow({ maximized: true });
    const sc = new StageCoordinator({
      mainWindow: main as never,
      mpv: makeSlowMpv(5) as never,
      hud: fakeHud() as never,
    });
    await sc.setEngine('mpv');

    sc.setRailOpen(false);
    const winRect = dipRect(240, 100, 1000, 620);
    await sc.setVideoRect(winRect);
    const beforeFs = sc.getGeometry().videoDip;
    expect(beforeFs.width).toBe(1000);
    await sc.setFullscreen(true);
    expect(sc.getStageMode()).toBe('mpv-fullscreen');

    // 模拟全屏态渲染层上报了整屏矩形，退出全屏时必须立刻还原回 windowedVideoDip
    await sc.setVideoRect(dipRect(0, 0, 1707, 960));
    await sc.setFullscreen(false);
    expect(sc.getStageMode()).toBe('mpv-windowed');
    expect(main.maximize).toHaveBeenCalled();
    expect(sc.getGeometry().videoDip.width).toBe(beforeFs.width);
    expect(sc.getGeometry().videoDip.height).toBe(beforeFs.height);
  });

  it('退全屏期间并发触发 play()/scheduleBoundsCheck 绝不中断退全屏回调与 HUD 隐藏', async () => {
    const { StageCoordinator } = await loadStage();
    const onFullscreen = vi.fn();
    const hud = fakeHud();
    const sc = new StageCoordinator({
      mainWindow: fakeMainWindow() as never,
      mpv: makeSlowMpv(5) as never,
      hud: hud as never,
      onFullscreen,
    });
    await sc.setEngine('mpv');
    await sc.setFullscreen(true);
    expect(hud.isVisible()).toBe(true);
    onFullscreen.mockClear();

    // 发起退全屏，在 220ms 过渡中途立刻并发起播另一部片（会调用 scheduleBoundsCheck → bumpEpoch）
    const exitP = sc.setFullscreen(false);
    // 立刻就应该把 fullscreen=false 通知给渲染层，避免渲染层滞留在旧全屏态
    expect(onFullscreen).toHaveBeenCalledWith(false, expect.any(Boolean));
    await new Promise((r) => setTimeout(r, 40));
    await sc.play({ source: 'file:///b.mp4' } as never);
    await exitP;

    expect(sc.getStageMode()).toBe('mpv-windowed');
    expect(hud.isVisible()).toBe(false);
    // 最终 HUD 收起后的状态也必须送达渲染层
    expect(onFullscreen).toHaveBeenLastCalledWith(false, false);
  });
});

describe('Phase 3 · 混 DPI 多屏几何、Job Object 与 mpv/HUD 修复', () => {
  it('pickDisplayForPhysical 正确识别 150% 主屏 + 100% 右侧副屏上的物理矩形', () => {
    const displays = [
      { id: 1, bounds: { x: 0, y: 0, width: 1707, height: 960 }, scaleFactor: 1.5 }, // 物理 0..2560
      { id: 2, bounds: { x: 2560, y: 0, width: 1920, height: 1080 }, scaleFactor: 1.0 },
    ];
    const onMain = pickDisplayForPhysical(physicalRect(200, 100, 1280, 720), displays);
    const onSub = pickDisplayForPhysical(physicalRect(2700, 100, 1280, 720), displays);
    expect(onMain?.id).toBe(1);
    expect(onSub?.id).toBe(2);
  });

  it('native-window 暴露 KILL_ON_JOB_CLOSE 且 mpv-engine 在 spawn 后绑定', () => {
    const nat = read('src/main/win32/native-window.ts');
    expect(nat).toContain('JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE');
    expect(nat).toContain('CreateJobObjectW');
    expect(nat).toContain('SetInformationJobObject');
    expect(nat).toContain('AssignProcessToJobObject');
    expect(nat).toContain('export function assignProcessToKillOnCloseJob');

    const mpv = read('src/main/stage/mpv-engine.ts');
    expect(mpv).toContain('assignProcessToKillOnCloseJob(proc.pid)');
    expect(mpv).toContain('startInflight');
    expect(mpv).toContain("this.command(['seek', d, 'relative'])");
    expect(mpv).toContain('if (this.proc !== proc) return;');
    expect(mpv).not.toContain("setProp('cache-pause', 'no')");
  });

  it('hud-window 隔离字幕输入框键盘、排除 hud-hit-layer 重复双击、唤醒时触发 onShown', () => {
    const hud = read('src/main/stage/hud-window.ts');
    expect(hud).toContain("if (this.typingFocusable && norm !== 'Escape') return;");
    expect(hud).toContain('e.preventDefault();');
    expect(hud).toContain('[data-role="hud-hit-layer"]');
    expect(hud).toContain('if (!wasVisible)');
    expect(hud).toContain('screen.screenToDipRect');
  });
});
