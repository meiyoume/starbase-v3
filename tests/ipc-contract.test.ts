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

  it('通道名都带命名空间前缀（app:/stage:/mpv:/ui:/hud:/display:/quark:）', () => {
    const bad = IPC_CHANNELS.filter((c) => !/^(app|display|stage|mpv|ui|hud|quark):[a-zA-Z]+$/.test(c));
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
      if (evt === 'evt:error') continue; // HUD 不弹错误 toast
      expect(hudPreload).toContain(`'${evt}'`);
    }
    // 主进程推事件必须同时发给主窗口与 HUD
    const ipcSrc = readFileSync(join(ROOT, 'src', 'main', 'ipc.ts'), 'utf8');
    expect(ipcSrc).toMatch(/function both\([\s\S]{0,300}mainWindow\.webContents\.send[\s\S]{0,200}hud\.send/);
    for (const fn of ['pushState', 'pushFullscreen', 'pushHudVisible', 'pushError']) {
      expect(ipcSrc).toMatch(new RegExp(`export function ${fn}\\([^)]*\\)[\\s\\S]{0,220}both\\(ctx,`));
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
    for (const kind of ['speed', 'quality', 'audio', 'subtitle']) {
      expect(src).toContain(`bridgeOpenMenu('${kind}')`);
    }
    expect(src).toMatch(/invoke\('ui:openHudMenu'/);
  });

  it('HUD 在窗口态只渲染菜单，不渲染顶部/底部常驻栏', () => {
    const src = readFileSync(join(ROOT, 'src', 'renderer', 'hud', 'Hud.tsx'), 'utf8');
    // isFullscreen 门禁必须包住 hud-top 与 hud-bottom
    expect(src).toMatch(/\{isFullscreen \? \(\s*<div className="hud-top"/);
    expect(src).toMatch(/\{isFullscreen \? \(\s*<div className="hud-bottom"/);
    // 菜单本身不受 fullscreen 门禁（窗口态也要能弹）
    expect(src).toMatch(/\{menu \? \(\s*<div className="hud-menu"/);
  });
});
