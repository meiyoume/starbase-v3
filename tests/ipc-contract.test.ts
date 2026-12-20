/**
 * L1 单测：**IPC 契约一致性**。
 *
 * 这组测试要挡住的是旧项目最经典的断桥 bug：
 * 界面调了 `star.call('pickLiveFile')`，而那个方法不在白名单/没桥接
 * → 点了毫无反应、控制台干净。现在编译期 + 这一组运行时断言双保险。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { IPC_CHANNELS, IPC_EVENTS } from '../src/shared/ipc-contract';

const ROOT = join(__dirname, '..');

describe('IPC 契约', () => {
  it('通道名唯一（没有重复注册的隐患）', () => {
    const set = new Set(IPC_CHANNELS);
    expect(set.size).toBe(IPC_CHANNELS.length);
  });

  it('通道名都带命名空间前缀（app:/stage:/mpv:/ui:/hud:/display:/quark:/live:/cctv:/discover:/library:/fx:/updater:/subtitle:/party:）', () => {
    /** 通道名的字母段允许带数字（如 `stage:win32Snapshot`） */
    const bad = IPC_CHANNELS.filter((c) => !/^(app|display|stage|mpv|ui|hud|quark|live|cctv|discover|library|fx|updater|subtitle|party):[a-zA-Z0-9]+$/.test(c));
    expect(bad).toEqual([]);
  });

  it('事件名都以 evt: 开头', () => {
    expect(IPC_EVENTS.every((e) => e.startsWith('evt:'))).toBe(true);
  });

  it('main/ipc.ts 注册了契约表里的**每一个**通道', () => {
    const src = readFileSync(join(ROOT, 'src', 'main', 'ipc.ts'), 'utf8');
    const missing: string[] = [];
    for (const ch of IPC_CHANNELS) {
      // handle('xxx:yyy', ...) 形式
      if (!src.includes(`handle('${ch}'`)) missing.push(ch);
    }
    expect(missing).toEqual([]);
  });

  it('main/ipc.ts 里有 assertHandlers 且在 main.ts 启动时调用', () => {
    const ipcSrc = readFileSync(join(ROOT, 'src', 'main', 'ipc.ts'), 'utf8');
    const mainSrc = readFileSync(join(ROOT, 'src', 'main', 'main.ts'), 'utf8');
    expect(ipcSrc).toContain('export function assertHandlers');
    expect(mainSrc).toContain('assertHandlers()');
    // 不完整要直接退出，不能带着断桥跑
    expect(mainSrc).toMatch(/catch[\s\S]{0,200}app\.exit\(1\)/);
  });

  it('preload 只转发契约表里的通道（有白名单校验）', () => {
    const src = readFileSync(join(ROOT, 'src', 'preload', 'index.ts'), 'utf8');
    expect(src).toContain('IPC_CHANNELS');
    expect(src).toMatch(/CHANNEL_SET\.has\(channel\)/);
    expect(src).toMatch(/未知 IPC 通道/);
    // 主 preload 的 EVENTS 白名单必须与 IPC_EVENTS 双向一致（防止 evt:quarkQuality 等事件被静默丢弃）
    for (const evt of IPC_EVENTS) {
      expect(src, `主 preload 缺少事件 ${evt}`).toContain(`'${evt}'`);
    }
  });

  it('HUD preload 用最小权限白名单（不是全通道开放）', () => {
    const src = readFileSync(join(ROOT, 'src', 'preload', 'hud-preload.ts'), 'utf8');
    expect(src).toContain('ALLOWED');
    expect(src).toMatch(/HUD 不允许调用/);
    // HUD 不该能直接拿 mpv:load / stage:setEngine 之类的高危通道
    expect(src).not.toMatch(/ALLOWED[\s\S]{0,400}'mpv:load'/);
  });

  it('渲染层的桥在缺失时给出人话错误（不是 undefined is not a function）', () => {
    const src = readFileSync(join(ROOT, 'src', 'renderer', 'app', 'bridge.ts'), 'utf8');
    expect(src).toMatch(/IPC 桥未注入/);
  });

  it('HUD 收到全部事件（状态/全屏/显隐/菜单/快照），不是只有主窗口收', () => {
    const hudPreload = readFileSync(join(ROOT, 'src', 'preload', 'hud-preload.ts'), 'utf8');
    for (const evt of IPC_EVENTS) {
      /**
       * 四条**只给主窗口**的事件，HUD 不收：
       *  · `evt:error` —— HUD 不弹错误 toast（它是透明浮层，弹了就糊在画面上）；
       *  · `evt:closePlayback` —— 窗口态 Esc 请求关闭播放，只有主窗口有
       *    "回文件列表"的界面状态要复位（HUD 那时本就不可见）。
       *  · `evt:updateState` —— 应用更新只跟主窗口的设置页有关（v3.5.0），
       *    HUD 是播放期浮层，不该收更新进度。
       *  · `evt:panPartial` —— 搜盘流式首包只服务发现页（v4.2.5），HUD 没有列表。
       */
      if (evt === 'evt:error' || evt === 'evt:closePlayback' || evt === 'evt:updateState' || evt === 'evt:panPartial') continue;
      expect(hudPreload).toContain(`'${evt}'`);
    }
    // 主进程推事件必须同时发给主窗口与 HUD
    const ipcSrc = readFileSync(join(ROOT, 'src', 'main', 'ipc.ts'), 'utf8');
    /**
     * v4.2.0：`both()` 里多了一层「HUD 不可见就丢掉 evt:state」的裁剪，
     * 所以 `mainWindow.send` 与 `hud.send` 之间会插入一段可见性判断 ——
     * 窗口从 200 放宽到 900，但**顺序断言不变**（先主窗、后 HUD）。
     */
    expect(ipcSrc).toMatch(/function both\([\s\S]{0,300}mainWindow\.webContents\.send[\s\S]{0,900}hud\.send/);
    for (const fn of ['pushState', 'pushFullscreen', 'pushHudVisible', 'pushError']) {
      /** 窗口放宽到 700：`pushState` 里加了进度保存的注入点，还在 both() 之前 */
      expect(ipcSrc).toMatch(new RegExp(`export function ${fn}\\([^)]*\\)[\\s\\S]{0,700}both\\(ctx,`));
    }
  });

  it('窗口态菜单走 HUD：openHudMenu 必须先显 HUD 再转发菜单请求', () => {
    const ipcSrc = readFileSync(join(ROOT, 'src', 'main', 'ipc.ts'), 'utf8');
    const at = ipcSrc.indexOf("handle('ui:openHudMenu'");
    expect(at).toBeGreaterThan(-1);
    const body = ipcSrc.slice(at, at + 900);
    // 必须先让 HUD 可见（否则菜单被 mpv 原生层盖住）
    expect(body).toMatch(/stage\.setMenuOpen\(true\)/);
    expect(body).toMatch(/hud\.send\(/);
    // 不能再只发给主窗口（那等于画面里弹了个被盖住的菜单）
    expect(body).not.toMatch(/mainWindow\.webContents\.send\('evt:menu'/);
  });

  it('协调器在窗口态弹菜单时也让 HUD 浮出来（不是"只有全屏才显示"）', () => {
    const src = readFileSync(join(ROOT, 'src', 'main', 'stage', 'stage-coordinator.ts'), 'utf8');
    const at = src.indexOf('setMenuOpen(open: boolean)');
    expect(at).toBeGreaterThan(-1);
    const body = src.slice(at, at + 1400);
    expect(body).toMatch(/this\.menuOpen = !!open/);
    // 开菜单：layoutHud + showNoActivate + setVisible(true) —— 三种条件都不能带 fullscreen
    expect(body).toMatch(/this\.layoutHud\(\)/);
    expect(body).toMatch(/this\.hud\.showNoActivate\(\)/);
    // 关键：开菜单的那一支里不许出现 `if (this.fullscreen)` 门禁
    const openBranch = body.slice(0, body.indexOf('} else if (this.fullscreen)'));
    expect(openBranch).not.toMatch(/if \(this\.fullscreen\)/);
  });

  it('主窗口控制条有倍速/画质/音轨/字幕四个入口，且都走 ui:openHudMenu', () => {
    const src = readFileSync(join(ROOT, 'src', 'renderer', 'app', 'PlayerStage.tsx'), 'utf8');
    /**
     * v3.6.0：入口统一走 `toggleMenu('xxx', e.currentTarget)`（同键 Toggle），
     * 不再用 `openMenu(...)` —— 后者无法带按钮锚点。
     *
     * v4.2.1：**字幕入口改成原生右侧抽屉**（HUD 是 `focusable: false`，
     * 全屏态才走 HUD 浮层）。所以 `subtitle` 走 `toggleSubtitle(...)`，
     * 但 `data-menu-btn="subtitle"` 仍然只在全屏态出现（逻辑分支里）。
     */
    for (const kind of ['speed', 'quality', 'audio']) {
      expect(new RegExp(`toggleMenu\\('${kind}'`).test(src)).toBe(true);
      expect(new RegExp(`data-menu-btn="${kind}"`).test(src)).toBe(true);
    }
    expect(src).toMatch(/toggleSubtitle\(/);
    expect(src).toMatch(/data-menu-btn=\{props\.fullscreen \? 'subtitle' : undefined\}/);
    expect(src).toMatch(/invoke\('ui:openHudMenu'/);
  });

  it('HUD 在窗口态只渲染菜单，不渲染顶部/底部常驻栏', () => {
    const src = readFileSync(join(ROOT, 'src', 'renderer', 'hud', 'Hud.tsx'), 'utf8');
    /**
     * `isFullscreen` 门禁必须包住 hud-top 与 hud-bottom。
     *
     * v3.7.2 起这两个容器多了 `data-menu-keep` / `onClick` / `onDoubleClick`
     * （拦冒泡，防点按钮顺带暂停），`className` 后面不再紧跟 `>` ——
     * 匹配放宽到"门禁之后 300 字内出现该 className"。
     */
    expect(src).toMatch(/\{isFullscreen \? \(\s*<div[\s\S]{0,300}?className="hud-top"/);
    expect(src).toMatch(/\{isFullscreen \? \(\s*<div[\s\S]{0,300}?className="hud-bottom"/);
    /**
     * 菜单本身不受 fullscreen 门禁（窗口态也要能弹）。
     * v3.6.0 起多了 `ref` / `data-role` / `data-menu-keep` / `style` 四个属性；
     * v4.2.1 起 `style` 变成条件表达式（字幕菜单固定 360 宽），
     * 匹配只要求「className="hud-menu" 之后出现 menuStyle」。
     */
    expect(src).toMatch(/\{menu \? \(\s*<div\s+ref=\{menuEl\}\s+className="hud-menu"[\s\S]{0,400}?menuStyle/);
  });

  /* ============================================================
     阶段 3：直播 / 央视
     ============================================================ */

  it('preload 的内联白名单与 IPC_CHANNELS 逐项一致（阶段 3 新增通道不能漏桥）', () => {
    const src = readFileSync(join(ROOT, 'src', 'preload', 'index.ts'), 'utf8');
    // 取出 CHANNELS 数组里的所有 'xxx:yyy' 字面量
    const at = src.indexOf('const CHANNELS');
    expect(at).toBeGreaterThan(-1);
    const end = src.indexOf('];', at);
    const block = src.slice(at, end);
    const inlined = [...block.matchAll(/'([a-z]+:[a-zA-Z0-9]+)'/g)].map((m) => m[1] as string);
    expect(inlined.length).toBeGreaterThan(0);
    expect(new Set(inlined).size).toBe(inlined.length);
    // 双向比对：白名单不能多、不能少
    const missing = IPC_CHANNELS.filter((c) => !inlined.includes(c));
    const extra = inlined.filter((c) => !(IPC_CHANNELS as readonly string[]).includes(c));
    expect(missing).toEqual([]);
    expect(extra).toEqual([]);
  });

  it('HUD preload 也把直播通道放进了白名单（全屏控制条要能切台/切画质/登录）', () => {
    const src = readFileSync(join(ROOT, 'src', 'preload', 'hud-preload.ts'), 'utf8');
    for (const ch of ['live:playMeta', 'live:stepChannel', 'live:setVolume', 'cctv:login', 'cctv:setQuality']) {
      expect(src).toContain(`'${ch}'`);
    }
  });

  it('直播通道全部有 handler（assertHandlers 覆不到的空洞会被这条挡住）', () => {
    const src = readFileSync(join(ROOT, 'src', 'main', 'ipc.ts'), 'utf8');
    const liveChannels = IPC_CHANNELS.filter((c) => c.startsWith('live:') || c.startsWith('cctv:'));
    expect(liveChannels.length).toBeGreaterThanOrEqual(15);
    const missing = liveChannels.filter((c) => !src.includes(`handle('${c}'`));
    expect(missing).toEqual([]);
  });

  it('HUD 快照带 live 元信息（否则全屏只显示空控制条）', () => {
    const src = readFileSync(join(ROOT, 'src', 'main', 'playback', 'playback-controller.ts'), 'utf8');
    const at = src.indexOf('snapshotHud():');
    expect(at).toBeGreaterThan(-1);
    const body = src.slice(at, at + 900);
    expect(body).toMatch(/live\.playMeta|liveMeta/);
    expect(body).toMatch(/live: liveMeta/);
  });

  it('stage-coordinator 暴露 handleKey（全屏时焦点在内嵌视图，Esc 必须能出去）', () => {
    const src = readFileSync(join(ROOT, 'src', 'main', 'stage', 'stage-coordinator.ts'), 'utf8');
    expect(src).toMatch(/handleKey\(input: \{ key: string; type: string \}\)/);
    const at = src.indexOf('handleKey(');
    const body = src.slice(at, at + 1600);
    expect(body).toMatch(/type !== 'keyDown'/);
    expect(body).toMatch(/k === 'Escape'/);
    /** Esc 的具体语义收在 `actEscape()` 里（两段语义 + 跨层去重），这里只验委托 */
    expect(body).toMatch(/actEscape\(\)/);
  });

  it('main.ts 把 EmbedEngine 注入 StageCoordinator，并把 keys 转给 handleKey', () => {
    const src = readFileSync(join(ROOT, 'src', 'main', 'main.ts'), 'utf8');
    expect(src).toMatch(/new EmbedEngine\(/);
    expect(src).toMatch(/onKey:[\s\S]{0,120}handleKey/);
    expect(src).toMatch(/embed: new EmbedEngine/);
  });

  it('main.ts 建了 LiveService 并注入 IPC（否则直播通道全是白话拒错）', () => {
    const src = readFileSync(join(ROOT, 'src', 'main', 'main.ts'), 'utf8');
    expect(src).toMatch(/new LiveService\(/);
    expect(src).toMatch(/live\.start\(\)/);
    expect(src).toMatch(/\.\.\.\(live \? \{ live \} : \{\}\)/);
  });

  it('离线验收地址只在 STARBASE_OFFLINE=1 + 回环地址时生效（央视两层）', () => {
    const src = readFileSync(join(ROOT, 'src', 'main', 'main.ts'), 'utf8');
    const at = src.indexOf('function testCctvUrls');
    expect(at).toBeGreaterThan(-1);
    const body = src.slice(at, at + 1200);
    expect(body).toMatch(/OFFLINE_ENV_KEY\] !== '1'/);
    expect(body).toMatch(/isLoopback\(/);
    expect(body).toMatch(/忽略非回环的央视测试地址/);
  });
});
