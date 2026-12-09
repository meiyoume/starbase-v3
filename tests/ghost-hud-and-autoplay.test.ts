/**
 * L1 单测：**本轮三个真机故障的回归钉**。
 *
 * 用户实测（附截图实锤）：
 *  ① 从「直播」切到「网盘」后，视频区原位置留着一个**带 Win11 圆角灰边框与投影的
 *     透明大矩形**，能透出底下的网盘内容，但框内所有元素完全点不动；
 *  ② 点进「直播」页还要手动点一次右侧列表才有画面；
 *  ③ 视觉与设计稿 `StarbaseV3UI.jsx` 不一致（骨架尺寸 72 / 52 / 280）。
 *
 * 这一组把三件事钉死，防止回流。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..');
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8');

function codeOnly(src: string): string {
  return src.split('\n')
    .filter((l) => {
      const t = l.trim();
      return !t.startsWith('*') && !t.startsWith('//') && !t.startsWith('/*');
    })
    .join('\n');
}

/* ============================================================
   ① 幽灵透明灰框：切页必须把 HUD 硬藏掉
   ============================================================ */

describe('切页 / 停播必须无条件硬隐藏 HUD（幽灵灰框根治）', () => {
  const stage = read('src/main/stage/stage-coordinator.ts');
  const ipc = codeOnly(read('src/main/ipc.ts'));
  const app = codeOnly(read('src/renderer/app/App.tsx'));

  it('StageCoordinator 提供 hideHudForIdle()：hideHard + 清菜单 + 停光标监听', () => {
    expect(stage).toMatch(/hideHudForIdle\s*\(\s*why\s*=\s*''\s*\)\s*:\s*void/);
    const at = stage.indexOf('hideHudForIdle(why');
    expect(at).toBeGreaterThan(-1);
    const body = stage.slice(at, at + 900);
    /**
     * 四件事缺一不可：
     *  · `menuOpen = false` —— 否则下次 `setMenuOpen(false)` 之外的路径会重新浮出；
     *  · `clearIdleTimer()` —— 否则全屏计时器到点又把它 show 回来；
     *  · `stopCursorWatch()` —— **最关键的复吸路径**：光标轮询 80ms 一次，
     *    发现鼠标动就 `showNoActivate()`，会把刚 hideHard 的窗重新弹出来；
     *  · `hud.hideHard()` —— SW_HIDE 真实隐藏。
     */
    expect(body).toMatch(/this\.menuOpen\s*=\s*false/);
    expect(body).toMatch(/clearIdleTimer\(\)/);
    expect(body).toMatch(/stopCursorWatch\(\)/);
    expect(body).toMatch(/hud\.hideHard\(\)/);
  });

  it('hideHudForIdle 不走 setHudVisible（那条被 JS 缓存短路）', () => {
    const at = stage.indexOf('hideHudForIdle(why');
    const body = stage.slice(at, at + 900);
    /**
     * `setHudVisible()` 第一行是 `if (this.hud.isVisible() === v) return`，
     * 而 `hud.isVisible()` 是 JS 侧缓存 —— 与 Win32 真实可见性脱钩后，
     * 这里会直接 return、真正的 SW_HIDE 永远不执行。幽灵框就是这么留下的。
     */
    expect(body).not.toMatch(/this\.setHudVisible\(/);
  });

  it('live:stop / mpv:stop / setEngine(null) 三处都调 hideHudForIdle', () => {
    for (const ch of ["handle('live:stop'", "handle('mpv:stop'", "handle('stage:setEngine'"]) {
      const at = ipc.indexOf(ch);
      expect(at, `找不到 ${ch}`).toBeGreaterThan(-1);
      const body = ipc.slice(at, at + 900);
      expect(body, `${ch} 里没硬藏 HUD`).toMatch(/hideHudForIdle\(/);
    }
  });

  it('独立 IPC 通道 stage:hideHud 存在，且契约/预加载/主进程三处都有', () => {
    const contract = read('src/shared/ipc-contract.ts');
    const preload = read('src/preload/index.ts');
    expect(contract).toMatch(/'stage:hideHud'/);
    expect(preload).toMatch(/'stage:hideHud'/);
    expect(ipc).toMatch(/handle\('stage:hideHud'/);
    // 白名单里必须有（否则 preload 的 invoke 会被直接拒）
    expect(contract).toMatch(/'stage:hideHud',/);
    expect(preload).toMatch(/'stage:hideHud',/);
  });

  it('App.goto() 离开播放态时无条件发 stage:hideHud（不依赖 playing/liveMeta）', () => {
    const at = app.indexOf('const goto = useCallback');
    expect(at).toBeGreaterThan(-1);
    const body = app.slice(at, app.indexOf('}, [clearToasts', at));
    expect(body).toMatch(/stage:hideHud/);
    /**
     * 关键：这条发送必须在 `if (leavingPlayback)` 里、**独立于** `stopEverything`。
     * 旧版只在 `stopEverything()` 里发，而那条分支的条件是 `playing || liveMeta` ——
     * "直播页看完切网盘、此时 playing 已 false" 恰好不满足，HUD 就留下了。
     */
    expect(body).toMatch(/if \(leavingPlayback\)\s*\{[\s\S]{0,200}stage:hideHud/);
  });

  it('stopEverything() 里 live:hideNow 与 stage:hideHud 并行发（谁都不等谁）', () => {
    const at = app.indexOf('const stopEverything');
    const body = app.slice(at, app.indexOf('}, []);', at));
    expect(body).toMatch(/live:hideNow/);
    expect(body).toMatch(/stage:hideHud/);
  });
});

/* ============================================================
   ② Win11 DWM：透明 HUD 不许被系统描边
   ============================================================ */

describe('Win11 DWM：透明 HUD 无圆角、无边框、无投影', () => {
  const native = read('src/main/win32/native-window.ts');
  const hud = read('src/main/stage/hud-window.ts');

  it('DWMWCP_DONOTROUND 必须是 1（不是 2）', () => {
    /**
     * **这是幽灵灰框的直接根因之一**。
     * dwmapi.h 的真实枚举：
     *   DWMWCP_DEFAULT = 0 / DWMWCP_DONOTROUND = 1 / DWMWCP_ROUND = 2 / DWMWCP_ROUNDSMALL = 3
     * 旧代码写 `DWMWCP_DONOTROUND = 2` 并传给 `DwmSetWindowAttribute` ——
     * 语义上等于**主动要求圆角**，系统就真的给透明 HUD 描了一圈圆角灰边。
     */
    expect(native).toMatch(/export const DWMWCP_DONOTROUND = 1;/);
    expect(native).not.toMatch(/DWMWCP_DONOTROUND = 2;/);
  });

  it('定义了 DWMWA_BORDER_COLOR = 34 与 DWMWA_COLOR_NONE = 0xFFFFFFFE', () => {
    expect(native).toMatch(/DWMWA_BORDER_COLOR = 34/);
    expect(native).toMatch(/DWMWA_COLOR_NONE = 0xfffffffe/i);
  });

  it('stripDwmChrome() 同时清理圆角 / 边框色 / 标题色，且逐个容错', () => {
    const at = native.indexOf('export function stripDwmChrome');
    expect(at).toBeGreaterThan(-1);
    const body = native.slice(at, at + 1400);
    expect(body).toMatch(/DWMWA_WINDOW_CORNER_PREFERENCE/);
    expect(body).toMatch(/DWMWA_BORDER_COLOR/);
    expect(body).toMatch(/DWMWA_CAPTION_COLOR/);
    /**
     * 每个属性单独 try/ catch —— Win10 上这些属性不存在，
     * `DwmSetWindowAttribute` 会返回非 0；不能因为第一个失败就跳过后面。
     */
    expect(body).toMatch(/try\s*\{[\s\S]{0,200}DwmSetWindowAttribute[\s\S]{0,80}\}\s*catch/);
  });

  it('configureVideoWindow 会调 stripDwmChrome（mpv/HUD 都受益）', () => {
    const at = native.indexOf('export function configureVideoWindow');
    const body = native.slice(at, at + 700);
    expect(body).toMatch(/stripDwmChrome\(hwnd\)/);
  });

  it('HUD 浏览器窗口显式关掉 hasShadow / roundedCorners / thickFrame / 透明底', () => {
    const at = hud.indexOf('new BrowserWindow(');
    expect(at).toBeGreaterThan(-1);
    const body = hud.slice(at, at + 1400);
    expect(body).toMatch(/hasShadow:\s*false/);
    expect(body).toMatch(/roundedCorners:\s*false/);
    expect(body).toMatch(/thickFrame:\s*false/);
    expect(body).toMatch(/backgroundColor:\s*'#00000000'/);
    expect(body).toMatch(/transparent:\s*true/);
  });

  it('创建后与每次 showNoActivate 前都会补一次 stripDwmChrome', () => {
    /**
     * Win11 在窗口**首次真正显示**时会重算非客户区 ——
     * 只在创建后设一遍，某些机器上仍会描出圆角边。
     */
    const createAt = hud.indexOf('this.resolveHudHwnd()');
    expect(createAt).toBeGreaterThan(-1);
    expect(hud.slice(createAt, createAt + 700)).toMatch(/stripDwmChrome\(this\.hwnd\)/);

    const showAt = hud.indexOf('showNoActivate(): void');
    expect(showAt).toBeGreaterThan(-1);
    expect(hud.slice(showAt, showAt + 700)).toMatch(/stripDwmChrome\(this\.hwnd\)/);
  });
});

/* ============================================================
   ③ 进直播页自动起播第 1 台
   ============================================================ */

describe('进入直播页自动起播第 1 个频道', () => {
  const live = codeOnly(read('src/renderer/app/LivePage.tsx'));

  it('有自动起播 effect：清单到货后挑第一个可用频道播放', () => {
    expect(live).toMatch(/autoStartedRef/);
    expect(live).toMatch(/catalog\.length/);
    const at = live.indexOf('if (autoStartedRef.current) return;');
    expect(at).toBeGreaterThan(-1);
    const body = live.slice(at, at + 1400);
    // 只放行一次
    expect(body).toMatch(/autoStartedRef\.current = true/);
    /**
     * 阶段 4 起，自动起播改走 `autoPlayWithFallback`（内部自己挑
     * `available` 的台，并在央视限播时顺延到下一台），
     * 所以断言的是"交给它 + 它内部确实挑了 available 的台"。
     */
    expect(body).toMatch(/autoPlayWithFallback\(list\)/);
    const fallbackAt = live.indexOf('const autoPlayWithFallback');
    expect(fallbackAt).toBeGreaterThan(-1);
    expect(live.slice(fallbackAt, fallbackAt + 800)).toMatch(/filter\(\(c\) => c\.available\)/);
    expect(live).toMatch(/playRef\.current/);
  });

  it('已有画面或正在起播时不自动播（不打断用户手动切台）', () => {
    const at = live.indexOf('if (autoStartedRef.current) return;');
    const body = live.slice(at, at + 1000);
    expect(body).toMatch(/busyRef\.current\) return/);
  });

  it('等一帧再播（舞台量测就绪），且帧内再确认一次', () => {
    const at = live.indexOf('if (autoStartedRef.current) return;');
    const body = live.slice(at, at + 1000);
    expect(body).toMatch(/requestAnimationFrame/);
    // rAF 回调里二次确认
    expect(body).toMatch(/if \(!alive\) return;[\s\S]{0,120}if \(busyRef\.current\) return;/);
  });

  it('切页能中止：alive 标志 + cancelAnimationFrame', () => {
    const at = live.indexOf('if (autoStartedRef.current) return;');
    const body = live.slice(at, at + 1000);
    expect(body).toMatch(/alive = false/);
    expect(body).toMatch(/cancelAnimationFrame/);
  });

  it('自动起播 effect 不依赖 liveMeta / pendingChannel（否则会 cancel 自己）', () => {
    const at = live.indexOf('if (autoStartedRef.current) return;');
    const body = live.slice(at, at + 1000);
    const dep = /\},\s*\[([^\]]*)\]\);/.exec(body);
    expect(dep, '找不到依赖数组').toBeTruthy();
    const deps = dep![1]!;
    expect(deps).toMatch(/catalog\.length/);
    expect(deps).not.toMatch(/liveMeta/);
    expect(deps).not.toMatch(/pendingChannel/);
  });

  it('手动点击频道的行为完全保留（play 仍由 onClick 调用）', () => {
    expect(live).toMatch(/onClick=\{\(\) => void play\(c\)\}/);
  });
});
