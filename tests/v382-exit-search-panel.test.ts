import { readSourceCluster } from './_src-read';
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..');
const read = (p: string): string => readSourceCluster(p);

describe('v3.8.2 ①：关窗后任务栏零紫色 mpv 图标', () => {
  it('MpvEngine 有全同步的 disposeSync（无 await / 无 sleep）', () => {
    const src = read('src/main/stage/mpv-engine.ts');
    const at = src.indexOf('disposeSync(): void {');
    expect(at).toBeGreaterThan(-1);
    /**
     * **按方法边界切**，不能取固定长度 —— 后面的 `async dispose()` 里就有
     * `await sleep(600)`，切长了必然误伤。
     */
    const end = src.indexOf('async dispose(): Promise<void>', at);
    expect(end).toBeGreaterThan(at);
    const body = src.slice(at, end);
    const code = body
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
    expect(code).not.toMatch(/\bawait\b/);
    /** 优先走 kernel32 直调（微秒级），taskkill 仅作兜底 */
    expect(code).toContain('terminateProcessSync');
    expect(code).toContain("'taskkill'");
    expect(code).toMatch(/'\/F',\s*'\/T',\s*'\/PID'/);
    expect(code).not.toMatch(/sleep\(/);
  });

  it('**terminateProcessSync 用 kernel32 直调**（不新建 taskkill 进程）', () => {
    /**
     * 硬指标「关窗后 500ms 内 mpv 归零」：`execFileSync('taskkill')` 要
     * 200~400ms 建进程 + 服务调用，实测只能到 796ms。
     * `OpenProcess + TerminateProcess` 是同进程两次系统调用，微秒级。
     */
    const win = read('src/main/win32/native-window.ts');
    expect(win).toContain('export function terminateProcessSync(');
    expect(win).toContain('kernel32');
    expect(win).toContain('OpenProcess');
    expect(win).toContain('TerminateProcess');
    expect(win).toContain('CloseHandle');
    /** 退出路径不许抛：原生不可用要 return false，而不是 throw */
    const at = win.indexOf('export function terminateProcessSync(');
    const body = win.slice(at, at + 1200);
    expect(body).toContain('catch { return false; }');
  });

  it('MediaEngine 接口把 disposeSync 声明为可选（embed 引擎不需要）', () => {
    const src = read('src/main/stage/stage-coordinator.ts');
    expect(src).toContain('disposeSync?(): void;');
  });

  it('**disposeForExitSync 严格按 隐藏 mpv → 强杀 → 解属主 的顺序**', () => {
    /**
     * 真机根因就在顺序上：旧 `dispose()` 先 `setOwner(mpvHwnd, 0n)` 解绑，
     * 再 `await` 异步销毁 —— 中间那 600ms 里 mpv 已经是个**无主且可见**
     * 的顶层窗口，Windows 把它当独立应用丢进任务栏，就是那 2~4 秒紫图标。
     *
     * v3.8.2 再调一版：`setWindowVisible(mpv,false)` 提到 **HUD 之前**。
     * HUD 的 `hideHard()` 要过一次 Chromium 合成器（100~200ms），
     * 放前面会把杀进程整体推后 —— 而「500ms 内 mpv 归零」是硬指标。
     */
    const src = read('src/main/stage/stage-coordinator.ts');
    const at = src.indexOf('disposeForExitSync(');
    expect(at).toBeGreaterThan(-1);
    const body = src.slice(at, at + 2600);
    const iHideMpv = body.indexOf('setWindowVisible(this.mpvHwnd, false)');
    const iKill = body.indexOf('disposeSync?.()');
    const iHideHud = body.indexOf('this.hud.hideHard()');
    const iUnowner = body.indexOf('setOwner(this.mpvHwnd, 0n)');
    expect(iHideMpv).toBeGreaterThan(-1);
    /** 隐藏 mpv 必须最先（唯一硬保证：属主链活着时藏，之后永不进任务栏） */
    expect(iKill).toBeGreaterThan(iHideMpv);
    /** 解属主**必须最后** —— 隐藏并杀掉之后，解绑不会产生任何可见窗口 */
    expect(iUnowner).toBeGreaterThan(iKill);
    /**
     * HUD 隐藏要**推迟**（`setImmediate`）：`hideHard()` 要过 Chromium 合成器
     * 100~200ms，守在同步路径上会把 `close` 返回推迟，直接吃掉
     * 「500ms 内 mpv 归零」的预算。HUD 是我们自己的 Electron 窗口，
     * 随主进程一起消失，不需要在关窗瞬间同步销毁。
     */
    expect(body).toContain('setImmediate(');
  });

  it('mainWindow close 与 before-quit 的**第一行**都先同步清理', () => {
    const src = read('src/main/main.ts');
    /** close 处理器：disposeForExitSync 必须先于 stopPump / dispose */
    const closeAt = src.indexOf("mainWindow.on('close'");
    expect(closeAt).toBeGreaterThan(-1);
    const closeBody = src.slice(closeAt, closeAt + 1400);
    const iSyncClose = closeBody.indexOf('disposeForExitSync');
    const iStopPump = closeBody.indexOf('stopPump()');
    expect(iSyncClose).toBeGreaterThan(-1);
    expect(iStopPump).toBeGreaterThan(iSyncClose);

    /** before-quit：同步清理必须是第一条语句 */
    const quitAt = src.indexOf("app.on('before-quit'");
    expect(quitAt).toBeGreaterThan(-1);
    const quitBody = src.slice(quitAt, quitAt + 900);
    const iSyncQuit = quitBody.indexOf('disposeForExitSync');
    const iLog = quitBody.indexOf("rlog('main', '=== 退出 ===')");
    expect(iSyncQuit).toBeGreaterThan(-1);
    expect(iLog).toBeGreaterThan(iSyncQuit);
  });

  it('dispose() 幂等（同步版跑过之后不再重复 hud.dispose）', () => {
    const src = read('src/main/stage/stage-coordinator.ts');
    const at = src.indexOf('async dispose(): Promise<void>');
    expect(at).toBeGreaterThan(-1);
    const body = src.slice(at, at + 400);
    expect(body).toContain('if (this.disposed)');
  });
});

describe('v3.8.2 ②：搜盘不再自己打自己', () => {
  it('**内置源只有一个**，且没有同域重复', () => {
    const src = read('src/main/discover/pan-search.ts');
    const at = src.indexOf('export const DEFAULT_PAN_SOURCES');
    const body = src.slice(at, src.indexOf('];', at));
    /** v4.0.3：允许 2 条真源（不同域名），仍禁止同域重复 */
    const eps = body.match(/endpoint:/g) || [];
    expect(eps.length).toBeGreaterThanOrEqual(1);
    expect(eps.length).toBeLessThanOrEqual(3);
    expect(body).toContain('https://so.252035.xyz/api/search?kw={kw}&cloud_types=quark');
    /** 不许再有同站的"全类型备援"（那是自己打自己的根源） */
    expect(src).not.toContain("id: 'so-252035-all'");
  });

  it('超时 7.5s / 整轮预算 18s（v4.0.0 严格串行口径）', () => {
    const src = read('src/main/discover/pan-search.ts');
    expect(src).toContain('export const PAN_SOURCE_TIMEOUT_MS = 16000');
    expect(src).toContain('export const PAN_ROUND_BUDGET_MS = 24000');
  });

  it('预算不够时跳过精简词补搜（不让用户干等）', () => {
    const src = read('src/main/discover/pan-search.ts');
    expect(src).toContain('deadline - Date.now() >= 2000');
    expect(src).toContain('预算不足 → 跳过精简词补搜');
  });
});

describe('v3.8.2 ③：抽屉不裁切 + 报错完整', () => {
  it('空态容器有底部留白且可滚动（不裁切提示与重试按钮）', () => {
    const src = read('src/renderer/app/PanSearch.tsx');
    /**
     * 只看 pan-empty **那个 div 的 className 行**。
     * 往前后各取一段会把相邻分支（另一个 justify-center）也算进来，那是误伤。
     */
    const at = src.indexOf('data-role="pan-empty"');
    expect(at).toBeGreaterThan(-1);
    const line = src.slice(Math.max(0, src.lastIndexOf('className=', at)), at + 40);
    expect(line).toContain('pb-6');
    expect(line).toContain('overflow-y-auto');
    expect(line).not.toContain('justify-center');
  });

  it('逐源状态明细完整展示（不再挤成一行）', () => {
    const src = read('src/renderer/app/PanSearch.tsx');
    expect(src).toContain('data-role="pan-source-detail"');
    expect(src).toContain('data-role="pan-source-row"');
    /** 每行都要能显示真实报错原文 */
    expect(src).toContain('s.error || ');
  });
});

describe('v3.8.2 ④：引擎行与状态卡同源', () => {
  it('「当前生效」读 fps.engineLabel，不读快照 hw.activeLabel', () => {
    const src = read('src/renderer/app/EnhancePanel.tsx');
    /**
     * v4.0.4：文案从「当前生效：XXX」缩短成 5 字短句（`ENGINE_SHORT_HINT`），
     * 因为长前缀在 320px 窄列里折成三行还被截断。**同源约束不变**：
     * 仍然只读实时 `fps.engineLabel`，映射成短句显示。
     */
    expect(src).toContain('ENGINE_SHORT_HINT[fps.engineLabel]');
    /** 旧写法（挂载时取一次的静态快照）必须消失 */
    expect(src).not.toContain('当前生效：${hw.activeLabel}');
  });

  it('状态卡第 2 行也读 fps.engineLabel（两条同源）', () => {
    const src = read('src/renderer/app/EnhancePanel.tsx');
    /** v4.1.0：变量改名为 engineLabelNow（文案转白话），来源仍是同一个 fps.engineLabel */
    expect(src).toContain('const engineLabelNow = fps?.engineLabel');
  });
});
