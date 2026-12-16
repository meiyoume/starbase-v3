import { readSourceCluster } from './_src-read';
/**
 * **v3.6.1 单测**：HUD 按钮点不动的根治（z 序 + 增强面板宽度）+ 画质菜单去「推荐」。
 *
 * 真机根因：HUD 与 mpv 同为 mainHwnd 的 owned window → 兄弟关系 → mpv 起播后
 * 建窗压在上面 → `WindowFromPoint` 在 fx-opt 按钮中心命中 mpv，HUD 零 DOM 事件。
 * 所以这里断言"属主链重绑 + 非 topmost 置顶"三处链路都在，且不再有静默吞错。
 *
 * 全部离线、零网络。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '..');
const read = (p: string): string => readSourceCluster(p);

export {};

/** 去注释，只对代码断言 */
function codeOnly(src: string): string {
  return src
    .split('\n')
    .filter((l) => {
      const t = l.trim();
      return !t.startsWith('*') && !t.startsWith('//') && !t.startsWith('/*');
    })
    .join('\n');
}

const nat = (): string => codeOnly(read('src/main/win32/native-window.ts'));
const co = (): string => codeOnly(read('src/main/stage/stage-coordinator.ts'));
const hud = (): string => codeOnly(read('src/renderer/hud/Hud.tsx'));
const css = (): string => codeOnly(read('src/renderer/hud/hud.css'));

describe('① Win32：raiseWindowAbove 是非 topmost 的插入式置顶', () => {
  it('导出 raiseWindowAbove，且方向正确（aboveIs 排到 hwnd 后面）', () => {
    const s = nat();
    expect(s).toContain('export function raiseWindowAbove(');
    const i = s.indexOf('export function raiseWindowAbove(');
    const body = s.slice(i, i + 600);
    expect(body).toContain('SetWindowPos(');
    /**
     * ⚠ `hWndInsertAfter` 是"排在这个窗口**前面**"：写成 `SetWindowPos(hwnd, aboveIs)`
     * 反而把 HUD 压到 mpv 下面（v3.6.1 真机 16/16 命中 mpv 就是这么来的）。
     * 正确写法必须是 `SetWindowPos(aboveIs, hwnd, ...)`。
     */
    expect(body).toContain('aboveIs, hwnd');
    expect(body).not.toContain('hwnd, aboveIs');
    expect(body).toContain('SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE');
    expect(body).not.toContain('TOPMOST');
  });
});

describe('② 舞台协调器：HUD 属主链重绑 + 弹菜单前后各抬一次', () => {
  it('claimMpvWindowIfNeeded 在"新句柄"上把 HUD owner 绑到 mpvHwnd', () => {
    const s = co();
    const at = s.indexOf('private claimMpvWindowIfNeeded(');
    expect(at).toBeGreaterThan(-1);
    const body = s.slice(at, at + 6000);
    expect(body).toContain('if (fresh && this.mpvHwnd) {');
    expect(body).toContain('this.hud.setOwnerTo(this.mpvHwnd)');
  });

  it('setMenuOpen(true) 先绑 owner + raiseWindowAbove，再 layout/show，再抬一次', () => {
    const s = co();
    const at = s.indexOf('setMenuOpen(open: boolean): void {');
    expect(at).toBeGreaterThan(-1);
    const body = s.slice(at, at + 2600);
    const iOwner = body.indexOf('this.hud.setOwnerTo(this.mpvHwnd)');
    const iRaise1 = body.indexOf('raiseWindowAbove(hudHwnd, this.mpvHwnd)');
    const iLayout = body.indexOf('this.layoutHud()');
    const iShow = body.indexOf('this.hud.showNoActivate()');
    const iRaise2 = body.lastIndexOf('raiseWindowAbove(hudHwnd, this.mpvHwnd)');
    expect(iOwner).toBeGreaterThan(-1);
    expect(iRaise1).toBeGreaterThan(-1);
    expect(iLayout).toBeGreaterThan(iRaise1);
    expect(iShow).toBeGreaterThan(iLayout);
    expect(iRaise2).toBeGreaterThan(iShow);
    /** 非 topmost：不能出现 TOPMOST/SWP_NOZORDER 的组合去当 topmost 用 */
    expect(body).not.toContain('raiseWindowAbove(hudHwnd, this.mainHwnd)');
  });

  /**
   * **菜单开着期间必须持续守住 z 序**（v3.6.1 真机第二轮）：
   * 点第一项 → `fx:set` → mpv 重建视频链 → 它自己顶回前台，HUD 又被压住，
   * 第 2/3 个按钮全部点不动。所以菜单开着时要有 250ms 的幂等守卫。
   */
  it('菜单开着时挂 250ms 的 z 序守卫，关闭即停', () => {
    const s = co();
    expect(s).toContain('private armMenuZGuard(): void {');
    expect(s).toContain('private disarmMenuZGuard(): void {');
    const at = s.indexOf('private armMenuZGuard(): void {');
    const body = s.slice(at, at + 700);
    expect(body).toContain('}, 250);');
    expect(body).toContain('raiseWindowAbove(hudHwnd, this.mpvHwnd)');
    expect(body).toContain('this.menuOpen');
    /** 开菜单时挂、关菜单时撤、dispose 时清 */
    const menuIdx = s.indexOf('setMenuOpen(open: boolean): void {');
    const menuBody = s.slice(menuIdx, menuIdx + 2600);
    expect(menuBody).toContain('this.armMenuZGuard()');
    expect(menuBody).toContain('this.disarmMenuZGuard()');
    const disposeIdx = s.indexOf('async dispose(): Promise<void> {');
    expect(s.slice(disposeIdx, disposeIdx + 260)).toContain('this.disarmMenuZGuard()');
  });
});

describe('③ 增强面板：不溢出 + 失败不静默', () => {
  it('面板宽度自适应，box-sizing 收进 padding', () => {
    const s = hud();
    expect(s).toContain("maxWidth: '100%'");
    expect(s).toContain("boxSizing: 'border-box'");
    const c = css();
    expect(c).toContain('max-width: min(400px, calc(100vw - 24px))');
    expect(c).toContain('box-sizing: border-box');
  });

  it('fxSet / fxReset 失败会打日志并露给用户（不再 .catch(() => {})）', () => {
    const s = hud();
    expect(s).toContain('data-role="fx-error"');
    expect(s).toContain('setFxError(');
    expect(s).toContain("console.warn('[fx] fxSet 失败:'");
    expect(s).toContain("console.warn('[fx] fxReset 失败:'");
    /** 旧写法：吞掉异常 */
    const silent = /fxSet\([^)]*\)\.catch\(\s*\(\s*\)\s*=>\s*\{\s*\}\s*\)/;
    expect(silent.test(s)).toBe(false);
    const silent2 = /fxReset\(\)\.catch\(\s*\(\s*\)\s*=>\s*\{\s*\}\s*\)/;
    expect(silent2.test(s)).toBe(false);
  });

  it('「恢复默认」同步打防覆盖锁，防轮询把旧值回写', () => {
    const s = hud();
    const at = s.indexOf('const reset = useCallback');
    expect(at).toBeGreaterThan(-1);
    const body = s.slice(at, at + 400);
    expect(body).toContain('optimisticUntil.current = Date.now() + 3000');
    expect(body).toContain('api.fxReset()');
  });

  it('缩放质量真实读自 fx.scaleQuality（不再 cinema 兜底写错档）', () => {
    const s = hud();
    expect(s).toContain('on={fx.scaleQuality === lv}');
    expect(s).not.toContain("scaleQuality ?? 'cinema'");
  });
});

describe('④ 画质菜单：只有真实档位，没有「推荐」', () => {
  it('Hud.tsx 里没有 quality-suggest / 推荐 / 切流畅档', () => {
    const s = hud();
    expect(s).not.toContain('quality-suggest');
    expect(s).not.toContain('推荐');
    expect(s).not.toContain('__smooth');
    expect(s).not.toContain('切到 ${pick.label} 流畅档');
  });

  it('真实档位列表仍在，且点一下直连 setQuality', () => {
    const s = hud();
    const at = s.indexOf('quarkQualityList.map((q) => (');
    expect(at).toBeGreaterThan(-1);
    const body = s.slice(at, at + 900);
    expect(body).toContain('window.hud.setQuality(q.id)');
    /** `HudQualityMenu` 档位列表之前不能有任何推荐按钮 */
    const fnAt = s.lastIndexOf('export function HudQualityMenu', at);
    expect(fnAt).toBeGreaterThan(-1);
    const before = s.slice(fnAt, at);
    expect(before).not.toContain('hud-menu__item');
    expect(before).not.toContain('data-role=');
  });
});

describe('⑤ HUD 自己关菜单 → 主窗口高亮态跟着落下', () => {
  it('hud:menuChanged(false) 补发 evt:closeMenu 给主窗口', () => {
    const s = codeOnly(read('src/main/ipc.ts'));
    const at = s.indexOf("handle('hud:menuChanged'");
    expect(at).toBeGreaterThan(-1);
    const body = s.slice(at, at + 900);
    expect(body).toContain("ctx.mainWindow.webContents.send(evtName('closeMenu')");
  });
});
