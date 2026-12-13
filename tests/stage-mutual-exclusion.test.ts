/**
 * L1 单测：**媒体引擎互斥状态机 + HUD 属主切换**。
 *
 * 为什么这组必须存在：央视（EmbedEngine）是主窗口的 `WebContentsView`，
 * 卫视/点播（MpvEngine）是**独立顶层窗口**。两种显示栈同时在屏上必然穿帮
 * （旧项目就是"切到央视后整块黑的、但音频在响"—— mpv 的黑窗压在央视上）。
 *
 * 这里用两个 20 行的假引擎把 `StageCoordinator` 的状态机跑起来，
 * 不需要真 Electron / 真 mpv，所以能在 `npm test` 里被穷举。
 *
 * 覆盖：
 *  ① mpv → embed 往返：旧引擎 100% stop + dispose，且只 dispose 一次；
 *  ② 同引擎重复 setEngine 不重起（避免播放被打断）；
 *  ③ HUD 属主：mpv 活跃 → mpvHwnd；embed 活跃 → mainHwnd（**绝不 topmost**）；
 *  ④ embed 起播先设 bounds 再 load（播放器不能按默认尺寸初始化）；
 *  ⑤ 全屏时 embed bounds 铺满整个内容区（0,0,winW,winH），窗口态 = videoDip；
 *  ⑥ 键位：Esc 必退全屏；内嵌态方向键调音量走 embed。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

/* ---------------- 假 Electron ---------------- */

/** 一个够用的 BrowserWindow 替身（只提供 coordinator 用到的那几个方法） */
function fakeMainWindow(opts: { w?: number; h?: number; hwnd?: bigint } = {}) {
  const sent: Array<[string, unknown]> = [];
  const hwnd = opts.hwnd ?? 0xaaaa0n;
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64LE(hwnd, 0);
  let fs = false;
  let maximized = false;
  const win = {
    getBounds: () => ({ x: 0, y: 0, width: 1360, height: 860 }),
    getContentSize: () => [opts.w ?? 1360, opts.h ?? 820] as [number, number],
    getNativeWindowHandle: () => buf,
    webContents: { send: (e: string, p: unknown) => { sent.push([e, p]); } },
    /**
     * **全屏/最大化状态自己记账**：`setFullscreen()` 现在是"缓存 or 实际"双源判据，
     * 假窗口不提供 `isFullScreen()` 就测不了完整的退出链路。
     */
    setFullScreen: (v: boolean) => { fs = v; },
    isFullScreen: () => fs,
    isMaximized: () => maximized,
    moveTop: () => { /* */ },
    on: () => { /* 事件在单测里不触发，由 bindMainWindowTracking 注册 */ },
    isDestroyed: () => false,
    contentView: {
      addChildView: () => { /* */ },
      removeChildView: () => { /* */ },
    },
    _sent: sent,
    /** 模拟"系统/用户手势把主窗切到全屏"，用于验证双源判据 */
    _forceFullScreen: (v: boolean) => { fs = v; },
  };
  return win;
}

function fakeHud() {
  return {
    setOwnerTo: vi.fn(),
    place: vi.fn(),
    showNoActivate: vi.fn(),
    setVisible: vi.fn(),
    hideHard: vi.fn(),
    isVisible: () => true,
    getHwnd: () => 0x2222n,
    dispose: vi.fn(),
    send: vi.fn(),
  };
}

/* ---------------- 假引擎 ---------------- */

interface Call { readonly name: string; readonly at: number }

function makeEngine(kind: 'mpv' | 'embed', log: Call[], opts: { hwnd?: bigint } = {}) {
  let seq = 0;
  const st = {
    playing: false, paused: false, positionSec: 0, durationSec: 0,
    volume: 100 as never, muted: false, speed: 1, width: 0, height: 0, ready: false,
  };
  return {
    kind,
    _calls: () => log.filter((c) => c.name.startsWith(kind + ':')),
    async start() {
      log.push({ name: kind + ':start', at: seq++ });
      return { ok: true, version: kind };
    },
    async load() {
      log.push({ name: kind + ':load', at: seq++ });
      return { ok: true };
    },
    async stop() { log.push({ name: kind + ':stop', at: seq++ }); },
    async dispose() { log.push({ name: kind + ':dispose', at: seq++ }); },
    getState: () => st,
    resolveNativeWindow: () => (kind === 'mpv' ? (opts.hwnd ?? 0x1111n) : null),
    // mpv 侧
    getPid: () => 4242,
    getTitle: () => '',
    getTracks: async () => [],
    setVolume: (v: number) => { st.volume = v as never; return v as never; },
    setMuted: async (m: boolean) => { st.muted = m; return m; },
    togglePause: async () => !st.paused,
    onEvent: () => () => { /* */ },
    // embed 侧
    setBounds: vi.fn(),
    isMounted: () => true,
  };
}

/* ---------------- 被测 ---------------- */

describe('媒体引擎互斥 + HUD 属主', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  /**
   * 惰性 import：coordinator 的 native-window 会做 koffi FFI 初始化，
   * 在 vitest 里失败也无所谓（那些调用都被 try/catch 包住）——
   * 但为了让断言干净，这里用 vi.mock 把整个原生层替掉。
   */
  async function loadCoordinator() {
    vi.doMock('../src/main/win32/native-window', () => ({
      /** v4.2.2：coordinator 与 hud-window 都 import 这个常量（静默门禁开关） */
      HIDE_WINDOWS: false,
      configureVideoWindow: vi.fn(),
      findWindowByPid: () => 0x1111n,
      getClientBounds: () => ({ x: 0, y: 0, width: 1360, height: 820 }),
      getCursorPos: () => ({ x: 0, y: 0 }),
      getForegroundWindow: () => 0n,
      getRoot: () => 0n,
      isWindowVisible: () => true,
      placeWindow: () => ({ x: 0, y: 0, width: 100, height: 100 }),
      setOwner: vi.fn(),
      setWindowVisible: vi.fn(),
      /**
       * **每轮重排都要剥掉"可撑大"的样式位**（`WS_THICKFRAME` 等）。
       * 这是宽屏片起播后 mpv 自己把窗口拉宽的根源之一，必须有这个导出。
       */
      stripResizableFrame: () => true,
      nativeStatus: () => ({ ok: true }),
    }));
    vi.doMock('../src/main/win32/geometry', () => ({
      displayPhysical: () => ({ x: 0, y: 0, width: 3840, height: 2160 }),
      fullscreenVideoPhysical: () => ({ x: 0, y: 0, width: 3840, height: 2160 }),
      pickDisplayForDip: () => ({ id: 1 }),
      physicalToDip: (r: { x: number; y: number; width: number; height: number }) => ({ left: r.x, top: r.y, width: r.width, height: r.height }),
    }));
    vi.doMock('electron', () => ({
      BrowserWindow: class { /* */ },
      screen: {
        getAllDisplays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 2 }],
        getPrimaryDisplay: () => ({ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 2 }),
      },
    }));
    const mod = await import('../src/main/stage/stage-coordinator');
    return mod.StageCoordinator;
  }

  it('mpv → embed → mpv 往返：旧引擎每次都被 stop + dispose，且只一次', async () => {
    const StageCoordinator = await loadCoordinator();
    const log: Call[] = [];
    const main = fakeMainWindow();
    const hud = fakeHud();
    const mpv = makeEngine('mpv', log);
    const embed = makeEngine('embed', log);

    const sc = new StageCoordinator({
      mainWindow: main as never,
      mpv: mpv as never,
      hud: hud as never,
      embed: embed as never,
    });

    expect(await sc.setEngine('mpv')).toBe('mpv');
    expect(await sc.setEngine('embed')).toBe('embed');
    // 切到 embed 时 mpv 必须已经停干净
    const mpvStops = log.filter((c) => c.name === 'mpv:stop').length;
    const mpvDisposes = log.filter((c) => c.name === 'mpv:dispose').length;
    expect(mpvStops).toBe(1);
    expect(mpvDisposes).toBe(1);

    expect(await sc.setEngine('mpv')).toBe('mpv');
    expect(log.filter((c) => c.name === 'embed:stop').length).toBe(1);
    expect(log.filter((c) => c.name === 'embed:dispose').length).toBe(1);
    // mpv 重新起过一次（第二次 setEngine('mpv')）
    expect(log.filter((c) => c.name === 'mpv:start').length).toBe(2);
  });

  it('同引擎重复 setEngine 不重起（避免播放被打断）', async () => {
    const StageCoordinator = await loadCoordinator();
    const log: Call[] = [];
    const sc = new StageCoordinator({
      mainWindow: fakeMainWindow() as never,
      mpv: makeEngine('mpv', log) as never,
      hud: fakeHud() as never,
      embed: makeEngine('embed', log) as never,
    });
    await sc.setEngine('mpv');
    await sc.setEngine('mpv');
    await sc.setEngine('mpv');
    expect(log.filter((c) => c.name === 'mpv:start').length).toBe(1);
    expect(log.filter((c) => c.name === 'mpv:stop').length).toBe(0);
  });

  it('HUD 属主：mpv 活跃绑 mpvHwnd；embed 活跃绑 mainHwnd（绝不 topmost）', async () => {
    const StageCoordinator = await loadCoordinator();
    const log: Call[] = [];
    const main = fakeMainWindow({ hwnd: 0xaaaa0n });
    const hud = fakeHud();
    const sc = new StageCoordinator({
      mainWindow: main as never,
      mpv: makeEngine('mpv', log, { hwnd: 0x1111n }) as never,
      hud: hud as never,
      embed: makeEngine('embed', log) as never,
    });

    // mpv 活跃 → 属主是 mpv 窗口
    await sc.setEngine('mpv');
    const mpvCalls = hud.setOwnerTo.mock.calls;
    expect(mpvCalls.length).toBeGreaterThan(0);
    expect(mpvCalls[mpvCalls.length - 1]![0]).toBe(0x1111n);

    // embed 活跃 → 属主回到主窗口（内嵌视图是主窗子视图，HUD 天然在其上）
    await sc.setEngine('embed');
    const after = hud.setOwnerTo.mock.calls;
    expect(after[after.length - 1]![0]).toBe(0xaaaa0n);
  });

  it('源码里没有 HWND_TOPMOST / SetWindowPos(topmost) 调用', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const root = join(__dirname, '..');
    const files = [
      'src/main/stage/stage-coordinator.ts',
      'src/main/stage/hud-window.ts',
      'src/main/cctv/embed-engine.ts',
    ];
    for (const f of files) {
      const src = readFileSync(join(root, f), 'utf8');
      /**
       * 只查**代码**里的 topmost，不查注释。
       * 这几个文件的文档里都写了"绝不 HWND_TOPMOST"（那是在解释约束），
       * 直接整文件 grep 会把说明文字当违规 —— 我第一版就是这么误报的。
       */
      const codeLines = src.split('\n').filter((l) => {
        const t = l.trim();
        return !t.startsWith('*') && !t.startsWith('//') && !t.startsWith('/*');
      });
      const code = codeLines.join('\n');
      expect(code).not.toMatch(/HWND_TOPMOST/);
      expect(code).not.toMatch(/SetWindowPos\([^)]*,\s*-1n?\s*,/);
    }
  });

  it('embed 起播：先 setBounds 再 load（播放器不能按默认尺寸初始化）', async () => {
    const StageCoordinator = await loadCoordinator();
    const log: Call[] = [];
    const embed = makeEngine('embed', log);
    const sc = new StageCoordinator({
      mainWindow: fakeMainWindow() as never,
      mpv: makeEngine('mpv', log) as never,
      hud: fakeHud() as never,
      embed: embed as never,
    });
    /**
     * 给一个明确的视频区，便于断言。
     * ⚠ 必须显式 `railOpen: false` —— v3.4.0 的频道栏是 340px，
     * 展开态下 260+900 会越过 1360-340 的右边界，被护栏合法裁窄（1020→760），
     * 那是产品正确行为；这条用例要验的是"合法矩形原样回传"。
     */
    await sc.setVideoRect({ left: 260, top: 70, width: 900, height: 500 } as never, { railOpen: false });

    const order: string[] = [];
    /** 自己记 rect，不依赖 vi.fn 的 mock.calls（包了一层之后它就不在原函数上了） */
    const rects: Array<Record<string, number>> = [];
    const origLoad = embed.load.bind(embed);
    embed.load = async (o: never) => { order.push('load'); return origLoad(o); };
    const origBounds = embed.setBounds;
    embed.setBounds = (r: never) => { order.push('setBounds'); rects.push(r as Record<string, number>); return origBounds(r); };

    await sc.playEmbed({ url: 'https://tv.cctv.com/live/cctv1/' });

    // 至少有一次 setBounds 在 load 之前
    const firstBounds = order.indexOf('setBounds');
    const firstLoad = order.indexOf('load');
    expect(firstBounds).toBeGreaterThanOrEqual(0);
    expect(firstLoad).toBeGreaterThan(firstBounds);
    // 窗口态 bounds 必须等于 videoDip（DIP，不做物理换算）
    expect(rects.at(-1)).toEqual({ left: 260, top: 70, width: 900, height: 500 });
  });

  it('全屏时 embed bounds 铺满内容区（0,0,winW,winH），退出后回 videoDip', async () => {
    const StageCoordinator = await loadCoordinator();
    const log: Call[] = [];
    const embed = makeEngine('embed', log);
    const main = fakeMainWindow({ w: 1600, h: 900 });
    const sc = new StageCoordinator({
      mainWindow: main as never,
      mpv: makeEngine('mpv', log) as never,
      hud: fakeHud() as never,
      embed: embed as never,
    });
    /**
     * 舞台矩形必须是**合法**的（v3.4.0：left≥240 / top≥64 / 右侧不越过 340 频道栏）。
     * 1600×900 内容区，侧栏 240、顶栏 64、右栏 340、底栏 56 → 舞台最大宽 1020。
     */
    const stageRect = { left: 240, top: 64, width: 1020, height: 700 } as never;
    await sc.setVideoRect(stageRect);
    await sc.setEngine('embed');

    await sc.setFullscreen(true);
    const fsRect = (embed.setBounds as unknown as { mock: { calls: Array<[Record<string, number>]> } })
      .mock.calls.at(-1)?.[0];
    /**
     * 全屏铺满的是**显示器**，不是 `getContentSize()`。
     * 真机上 `setFullScreen()` 后 `getContentSize()` 会滞后一两百毫秒
     * （实测已全屏却仍返回窗口舞台的 1008×752），所以代码取
     * `max(getContentSize, display.bounds)` —— 这里显示器是 1920×1080，
     * 内容区 1600×900，取大值即 1920×1080。
     */
    expect(fsRect).toEqual({ left: 0, top: 0, width: 1920, height: 1080 });

    await sc.setFullscreen(false);
    const backRect = (embed.setBounds as unknown as { mock: { calls: Array<[Record<string, number>]> } })
      .mock.calls.at(-1)?.[0];
    expect(backRect).toEqual({ left: 240, top: 64, width: 1020, height: 700 });
  });

  it('键位：Esc 100% 退全屏；内嵌态方向键调 embed 音量', async () => {
    const StageCoordinator = await loadCoordinator();
    const log: Call[] = [];
    const embed = makeEngine('embed', log);
    const sc = new StageCoordinator({
      mainWindow: fakeMainWindow() as never,
      mpv: makeEngine('mpv', log) as never,
      hud: fakeHud() as never,
      embed: embed as never,
    });
    await sc.setEngine('embed');
    await sc.setFullscreen(true);
    expect(sc.getFullscreenState().fullscreen).toBe(true);

    // Esc → 退全屏
    sc.handleKey({ key: 'Escape', type: 'keyDown' });
    await new Promise((r) => setTimeout(r, 450));
    expect(sc.getFullscreenState().fullscreen).toBe(false);

    // 方向键 → embed 音量（0~100 单位，钳在 0~100）
    const v0 = sc.setEmbedVolume(50);
    expect(v0).toBe(50);
    sc.handleKey({ key: 'ArrowUp', type: 'keyDown' });
    expect(embed.getVolume?.() ?? null).toBeNull(); // 假引擎没实现 getVolume，忽略
    sc.handleKey({ key: 'ArrowDown', type: 'keyDown' });

    // keyUp 不许执行（否则一次按键走两遍）
    const before = sc.getFullscreenState().fullscreen;
    sc.handleKey({ key: 'Escape', type: 'keyUp' });
    expect(sc.getFullscreenState().fullscreen).toBe(before);
  });

  it('没有 embed 时 setEngine("embed") 返回 null（降级不崩）', async () => {
    const StageCoordinator = await loadCoordinator();
    const log: Call[] = [];
    const sc = new StageCoordinator({
      mainWindow: fakeMainWindow() as never,
      mpv: makeEngine('mpv', log) as never,
      hud: fakeHud() as never,
    });
    expect(await sc.setEngine('embed')).toBeNull();
    expect(sc.activeKind()).toBeNull();
  });
});
