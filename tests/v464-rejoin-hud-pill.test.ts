import { readSourceCluster } from './_src-read';
/**
 * **v4.6.4 单测**：窗口态暂停点视频/居中 ▶ 无反应的根治 + 顶栏一起看胶囊折行裁切。
 *
 * 真机根因：窗口态 `HudWindow` 会浮出透明命中层绘制居中「▶ 已暂停」，
 * 但旧实现 `useHitLayerClicks(isFullscreen && !menu)` 只在全屏放行点击，
 * 窗口态单击/双击全被 `hud-hit-layer` 吞掉。这里锁死三件事：
 * ① 命中策略纯函数；② Hud.tsx 真的走策略；③ 居中 ▶ 调 togglePause + 胶囊 nowrap。
 */
import { describe, expect, it, vi } from 'vitest';
import { shouldAllowHudHitClicks } from '../src/shared/hud-hit-policy';

const ROOT_READ = (p: string): string => readSourceCluster(p);

function codeOnly(src: string): string {
  return src
    .split('\n')
    .filter((l) => {
      const t = l.trim();
      return !t.startsWith('*') && !t.startsWith('//') && !t.startsWith('/*');
    })
    .join('\n');
}

describe('v4.6.4 ① 命中策略：全屏或窗口态居中浮层都放行点击，菜单展开时只用于关菜单', () => {
  it('窗口态居中浮层显示 → 放行单击/双击', () => {
    expect(shouldAllowHudHitClicks({ isFullscreen: false, menuOpen: false, windowCenterOverlay: true })).toBe(true);
  });

  it('全屏 → 放行；窗口态无浮层 → 不放行（HUD 本就不显示）', () => {
    expect(shouldAllowHudHitClicks({ isFullscreen: true, menuOpen: false, windowCenterOverlay: false })).toBe(true);
    expect(shouldAllowHudHitClicks({ isFullscreen: false, menuOpen: false, windowCenterOverlay: false })).toBe(false);
  });

  it('菜单展开时任何形态都不转发（点击只关菜单）', () => {
    expect(shouldAllowHudHitClicks({ isFullscreen: true, menuOpen: true, windowCenterOverlay: false })).toBe(false);
    expect(shouldAllowHudHitClicks({ isFullscreen: false, menuOpen: true, windowCenterOverlay: true })).toBe(false);
  });
});

describe('v4.6.4 ② Hud.tsx 不再用 isFullscreen 单条件锁命中层', () => {
  const hud = (): string => codeOnly(ROOT_READ('src/renderer/hud/Hud.tsx'));

  it('命中层走 shouldAllowHudHitClicks，且窗口态浮层参与判定', () => {
    const s = hud();
    expect(s).toContain('shouldAllowHudHitClicks({');
    expect(s).toContain('windowCenterOverlay');
    expect(s).not.toContain('useHitLayerClicks(isFullscreen && !menu)');
  });

  it('单击转发 sbxClick、双击转发 sbxDoubleClick（0ms 切换暂停 / 全屏）', () => {
    const s = hud();
    expect(s).toContain('sbxClick?.(eventAt(e))');
    expect(s).toContain('sbxDoubleClick?.(eventAt(e))');
    expect(s).toContain('data-role="hud-hit-layer"');
    /* v4.6.6：命中层在转发前先判断"刚关菜单吞掉这一下"，因此字面量换成 hitClicks.onClick(e) */
    expect(s).toContain('hitClicks.onClick(e)');
    expect(s).toContain('onDoubleClick={hitClicks.onDoubleClick}');
  });

  it('居中 ▶ 按钮调用 togglePause 且双击不冒泡（不误触全屏）', () => {
    const wp = codeOnly(ROOT_READ('src/renderer/player/HudWatchParty.tsx'));
    expect(wp).toContain('data-role="hud-center-resume"');
    expect(wp).toContain('window.hud.togglePause()');
    expect(wp).toContain('e.stopPropagation()');
    expect(wp).toContain('onDoubleClick={(e) => e.stopPropagation()}');
  });
});

describe('v4.6.4 ③ 顶栏一起看胶囊单行不折行', () => {
  const pill = (): string => codeOnly(ROOT_READ('src/renderer/app/WatchPartyPill.tsx'));

  it('主顶栏容器/按钮/文案/退出键全部 nowrap + shrink-0', () => {
    const s = pill();
    expect(s).toContain('flex flex-nowrap items-center justify-end gap-1.5 whitespace-nowrap');
    expect((s.match(/whitespace-nowrap/g) || []).length).toBeGreaterThanOrEqual(6);
    expect(s).toContain('h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full');
    expect(s).toContain('h-8 shrink-0 items-center whitespace-nowrap rounded-full');
    /** 精简文案：一起看 · N台 / 退出（不再是长句折两行） */
    expect(s).toContain('一起看 · {memberCount}台');
    expect(s).not.toContain('>退出一起看<');
  });

  it('播放器紧凑样式同样 nowrap', () => {
    const s = pill();
    expect(s).toContain('inline-flex flex-nowrap items-center gap-1.5 whitespace-nowrap');
    expect(s).toContain('className="pt-btn whitespace-nowrap"');
  });
});

/* ------------------------------------------------------------------ */

describe('v4.6.4 ④ 窗口态点击确实走到 mpv togglePause（不是被吞）', () => {
  const fakeMainWindow = (): Record<string, unknown> => {
    const buf = Buffer.alloc(8);
    buf.writeBigUInt64LE(0xaaaa0n, 0);
    return {
      getBounds: () => ({ x: 0, y: 0, width: 1360, height: 860 }),
      getContentSize: () => [1360, 820],
      getNativeWindowHandle: () => buf,
      webContents: { send: () => { /* */ } },
      setFullScreen: () => { /* */ },
      isFullScreen: () => false,
      isMaximized: () => false,
      maximize: () => { /* */ },
      moveTop: () => { /* */ },
      on: () => { /* */ },
      isDestroyed: () => false,
      contentView: { addChildView: () => { /* */ }, removeChildView: () => { /* */ } },
    };
  };
  const fakeHud = (): Record<string, unknown> => ({
    setOwnerTo: () => { /* */ },
    place: () => { /* */ },
    showNoActivate: () => { /* */ },
    setVisible: () => { /* */ },
    hideHard: () => { /* */ },
    isVisible: () => false,
    getHwnd: () => 0x2222n,
    dispose: () => { /* */ },
    send: () => { /* */ },
  });

  it('窗口态 actClick（透明命中层单击）→ 直接 togglePause；actTogglePause（居中 ▶）→ 同样生效', async () => {
    vi.resetModules();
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
      isWindowVisible: () => false,
      placeWindow: (_h: bigint, r: unknown) => r,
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

    let paused = true; /* 窗口态已暂停 → HUD 显示居中 ▶ */
    const toggles: boolean[] = [];
    const mpv = {
      kind: 'mpv' as const,
      start: async () => ({ ok: true, version: 'mpv-test' }),
      load: async () => ({ ok: true }),
      stop: async () => { /* */ },
      dispose: async () => { /* */ },
      getState: () => ({
        playing: !paused, paused, positionSec: 42, durationSec: 100, volume: 100, muted: false,
        speed: 1, width: 1920, height: 1080, ready: true,
      }),
      resolveNativeWindow: () => 0x1111n,
      getPid: () => 4321,
      getTitle: () => 'Test',
      getTracks: async () => [],
      setVolume: (v: number) => v,
      setMuted: async (m: boolean) => m,
      togglePause: async () => {
        paused = !paused;
        toggles.push(paused);
        return paused;
      },
      onEvent: () => () => { /* */ },
    };

    const mod = await import('../src/main/stage/stage-coordinator');
    const sc = new mod.StageCoordinator({
      mainWindow: fakeMainWindow() as never,
      mpv: mpv as never,
      hud: fakeHud() as never,
    });
    await sc.setEngine('mpv');
    expect(sc.getStageMode()).toBe('mpv-windowed');

    /* ① 命中层单击（Hud.tsx sbxClick → ipc hud:hitClick → stage.actClick） */
    sc.actClick(Date.now());
    await new Promise((r) => setTimeout(r, 80));
    expect(toggles).toEqual([false]);
    expect(paused).toBe(false);

    /* ② 居中 ▶（HudWatchParty → window.hud.togglePause → stage.actTogglePause）：再次暂停 */
    sc.actTogglePause();
    await new Promise((r) => setTimeout(r, 80));
    expect(toggles).toEqual([false, true]);
    expect(paused).toBe(true);
    sc.dispose();
  });
});
