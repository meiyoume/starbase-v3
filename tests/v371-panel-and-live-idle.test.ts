import { readSourceCluster } from './_src-read';
/**
 * **v3.7.1 单测**：两件真机事故的回归钉。
 *
 *  ① 窗口态「画面增强」迁回主窗口**原生右侧抽屉**（不再弹透明 HUD 浮窗），
 *     mpv 让位宽度与抽屉宽度同一口径 → 零遮挡、100% 可点；
 *     同时 `placeWindow` 默认**不再改 z 序**（禁 `HWND_TOP` 越过可见 HUD）。
 *  ② 直播页**进页不再自动起播 CCTV-1**，改为"未选台空闲舞台 + 手动点台"。
 *
 * 全是源码/契约级断言（不起 Electron），真机链路另由 `verify:real` /
 * `verify:packaged` 覆盖。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CHROME_DIP } from '../src/main/cctv/embed-geometry';

const ROOT = join(__dirname, '..');
const read = (p: string): string => readSourceCluster(p);

/** 去掉注释，只留代码（避免把"注释里提到旧方案"当成实现） */
function codeOnly(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

const stage = codeOnly(read('src/renderer/app/PlayerStage.tsx'));
const app = codeOnly(read('src/renderer/app/App.tsx'));
const panel = codeOnly(read('src/renderer/app/EnhancePanel.tsx'));
const native = codeOnly(read('src/main/win32/native-window.ts'));
const live = codeOnly(read('src/renderer/app/LivePage.tsx'));
const styles = read('src/renderer/styles.css');

/* ============================================================
   ① 窗口态原生增强抽屉
   ============================================================ */

describe('窗口态「画面增强」原生右侧抽屉（v3.7.1）', () => {
  it('PlayerStage 暴露互斥三态 rightPanel，并导出类型', () => {
    expect(stage).toContain("export type PlayerRightPanel = 'none' | 'episodes' | 'enhance'");
    expect(stage).toMatch(/readonly rightPanel: PlayerRightPanel/);
    expect(stage).toMatch(/readonly onSetRightPanel: \(p: PlayerRightPanel\) => void/);
    /** 旧的布尔开关必须彻底消失（留着就说明还有两条真源） */
    expect(stage).not.toMatch(/props\.rightOpen/);
    expect(stage).not.toMatch(/props\.onToggleRight/);
  });

  it('选集与增强共用同一个 panel 变量，天然互斥', () => {
    expect(stage).toMatch(/const showRail = panel === 'episodes'/);
    expect(stage).toMatch(/panel === 'enhance'/);
    /** 两个抽屉不可能同时渲染：它们都挂在同一个 `panel` 上 */
    const a = stage.indexOf('data-panel="episodes"');
    const b = stage.indexOf('data-panel="enhance"');
    expect(a).toBeGreaterThan(-1);
    expect(b).toBeGreaterThan(-1);
  });

  it('增强抽屉在窗口态渲染、全屏态不渲染（全屏还是 HUD）', () => {
    expect(stage).toMatch(/!props\.fullscreen && panel === 'enhance'/);
    /** 全屏时点增强仍走 HUD 菜单那一路 */
    expect(stage).toMatch(/if \(props\.fullscreen\) \{\s*toggleMenu\('enhance', el\);/);
  });

  it('增强抽屉宽度 == --rail-w（主进程裁 mpv 用的同一个常量）', () => {
    const at = stage.indexOf('data-panel="enhance"');
    const body = stage.slice(at, at + 900);
    expect(body).toContain("width: 'var(--rail-w)'");
    /**
     * 两边必须同宽：CSS `--rail-w` 与 `CHROME_DIP.railW`（主进程 `clampForMpv`
     * 按它裁 mpv 右边界）不一致就会留缝或被遮挡。
     */
    const m = /--rail-w:\s*(\d+)px/.exec(styles);
    expect(m, 'styles.css 里找不到 --rail-w').toBeTruthy();
    expect(Number(m![1])).toBe(CHROME_DIP.railW);
  });

  it('EnhancePanel 宽度跟随父容器（写死宽度会溢出 340 抽屉）', () => {
    expect(panel).toContain("isHud ? 'hud-enhance-panel' : 'enhance-panel'");
    expect(panel).toContain("width: '100%'");
    expect(panel).not.toContain('w-[380px]');
  });

  it('增强抽屉占位状态上报给 StageCoordinator（mpv 让位）', () => {
    const at = app.indexOf('const railOccupies');
    expect(at).toBeGreaterThan(-1);
    const line = app.slice(at, at + 300);
    expect(line).toContain("rightPanel === 'enhance'");
    /** 上报走既有通道，主进程据此重排 mpv */
    expect(app).toContain("void bridge().invoke('stage:setRailOpen', railOccupies)");
  });

  it('App 用单一 rightPanel 状态（不再有 rightRailOpen）', () => {
    expect(app).toContain('rightPanel: PlayerRightPanel');
    expect(app).toContain('const rightPanel = useStore(uiStore');
    expect(app).not.toContain('rightRailOpen');
  });

  it('增强按钮：窗口态切抽屉、全屏态走 HUD，且不再是无条件 toggleMenu', () => {
    /** v4.0.3：选择器字面量在点外收起的 useEffect 里也出现过，取最后一次（真正的按钮） */
    const at = stage.lastIndexOf('data-role="enhance-btn"');
    expect(at).toBeGreaterThan(-1);
    /** v4.0.3：点击外面收起面板的 useEffect 插在按钮之前，窗口放宽 */
    const body = stage.slice(at - 400, at + 1600);
    expect(body).toContain('toggleEnhance');
    expect(body).not.toContain("toggleMenu('enhance', e.currentTarget)");
    /** 抽屉打开时按钮高亮 */
    expect(body).toContain("props.fullscreen ? activeMenu === 'enhance' : panel === 'enhance'");
  });
});

/* ============================================================
   ①-b placeWindow 默认不改 z 序
   ============================================================ */

describe('placeWindow 默认 SWP_NOZORDER（v3.7.1）', () => {
  it('没传 insertAfterHwnd 且没开 changeZOrder → 带 SWP_NOZORDER', () => {
    expect(native).toMatch(/insertAfterHwnd === undefined && opts\.changeZOrder !== true \? SWP_NOZORDER : 0/);
  });

  it('PlaceOptions 里解释了为什么默认不动 z 序', () => {
    const at = native.indexOf('readonly changeZOrder?: boolean');
    expect(at).toBeGreaterThan(-1);
    /** 默认值必须是"不改"，显式 true 才改 */
    expect(native).toMatch(/changeZOrder\?: boolean/);
  });

  it('HUD 摆位显式走 show:false（不会每次 layout 把 HUD 显出来）', () => {
    const hud = codeOnly(read('src/main/stage/hud-window.ts'));
    expect(hud).toMatch(/asClientArea: true, show: false/);
  });

  it('菜单 z 序仍由 raiseWindowAbove 负责（非 topmost）', () => {
    const coord = codeOnly(read('src/main/stage/stage-coordinator.ts'));
    expect(coord).toContain('raiseWindowAbove(hudHwnd, this.mpvHwnd)');
    expect(coord).toMatch(/private armMenuZGuard\(\): void/);
    /** 静态守卫：源代码里绝不允许 HWND_TOPMOST */
    expect(coord).not.toMatch(/HWND_TOPMOST/);
  });
});

/* ============================================================
   ② 直播页进页不自动起播
   ============================================================ */

describe('直播页：进页不自动起播（v3.7.1）', () => {
  it('自动起播的三个特征符号一个不剩', () => {
    expect(live).not.toMatch(/autoStartedRef/);
    expect(live).not.toMatch(/busyRef/);
    expect(live).not.toMatch(/catalogRef/);
    expect(live).not.toMatch(/autoPlayWithFallback/);
  });

  it('没有以 catalog.length 为依赖的 effect', () => {
    expect(live).not.toMatch(/\},\s*\[\s*catalog\.length\s*\]\s*\)/);
  });

  it('没有在 effect 里加载视频流的调用', () => {
    expect(live).not.toMatch(/useEffect\([\s\S]{0,400}live:playChannel/);
    expect(live).not.toMatch(/useEffect\([\s\S]{0,400}void play\(/);
  });

  it('有待选空闲舞台 + 引导文案 + 真实可点的快捷胶囊', () => {
    expect(live).toMatch(/data-role="live-idle"/);
    expect(live).toContain('请选择右侧频道开始观看');
    expect(live).toMatch(/function pickQuickChannels/);
    expect(live).toMatch(/pickQuickChannels\(catalog\)/);
    const at = live.indexOf('data-role="live-quick"');
    expect(at).toBeGreaterThan(-1);
    const block = live.slice(at - 500, at + 1200);
    expect(block).toMatch(/onClick=\{\(\) => void play\(qc\)\}/);
  });

  it('快捷胶囊只从真实清单里挑（不写死不存在的频道）', () => {
    expect(live).not.toMatch(/cctv:hunan/);
    /** 偏好列表里必须有用户点名的那三台 */
    expect(live).toContain("id: 'cctv:cctv2'");
    expect(live).toContain("id: 'cctv:cctv6'");
    expect(live).toContain("id: 'cctv:cctv13'");
    /** 不足 4 个时用其它央视台补齐，绝不留空胶囊 */
    expect(live).toMatch(/if \(out\.length >= 4\) break;/);
  });

  it('待选态可点、连接中不拦鼠标（快捷按钮能真正收到点击）', () => {
    const at = live.indexOf('data-role="live-idle"');
    const body = live.slice(at, at + 600);
    /** 连接中才 pointer-events-none，空闲时必须可交互 */
    expect(body).toMatch(/pendingChannel \|\| busy \? 'pointer-events-none absolute inset-0 grid place-items-center'/);
  });

  it('限播状态卡与「切换下一台」原样保留', () => {
    expect(live).toMatch(/data-role="live-restricted"/);
    expect(live).toMatch(/data-role="live-restricted-next"/);
    /** v4.1.0：文案从「一键切到下一可播频道」压成白话单行「切换下一台」 */
    expect(live).toContain('切换下一台');
  });

  it('手动点台仍走 play（频道行 onClick）', () => {
    expect(live).toMatch(/onClick=\{\(\) => void play\(c\)\}/);
  });
});
