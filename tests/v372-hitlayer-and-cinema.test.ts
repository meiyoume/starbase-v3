import { readSourceCluster } from './_src-read';
/**
 * **v3.7.2 单测**：两件真机体验问题的回归钉。
 *
 *  ① 全屏 HUD 命中层**不再把控件点击当成"点画面"** —— 旧实现
 *     `onClick={hitClicks.onClick}` 挂在整块 `[data-role="hud-hit-layer"]` 上，
 *     `.hud-top` / `.hud-bottom` / `.hud-menu` 全在里面，于是点底栏任何按钮
 *     都会冒泡触发 `sbxClick()`（暂停）。真机表现为"点倍速视频停了"。
 *  ② 窗口态右侧抽屉（增强 / 选集）**强制影院暗色**，不再随主软件主题
 *     在白天模式下变纯白；全屏 HUD 底栏同时升级成与窗口态同一套图标/文案。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '..');
const read = (p: string): string => readSourceCluster(p);
const codeOnly = (src: string): string => src
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:])\/\/[^\n]*/g, '$1');

const hud = read('src/renderer/hud/Hud.tsx');
const hudCode = codeOnly(hud);
const hudCss = read('src/renderer/hud/hud.css');
const stylesCss = read('src/renderer/styles.css');
const player = codeOnly(read('src/renderer/app/PlayerStage.tsx'));
const panel = read('src/renderer/app/EnhancePanel.tsx');
const preload = codeOnly(read('src/preload/hud-preload.ts'));

/* ============================================================
   ① 命中层点击：控件必须被拦掉
   ============================================================ */

describe('全屏命中层不再误触发播放/暂停（v3.7.2）', () => {
  it('useHitLayerClicks 接收真实事件并做目标硬过滤', () => {
    /** 签名必须带事件参数（旧版是 `onClick: () => void`，根本拿不到 target） */
    expect(hudCode).toMatch(/onClick: \(e: React\.MouseEvent\) => void/);
    expect(hudCode).toMatch(/onDoubleClick: \(e: React\.MouseEvent\) => void/);
    /** 第一行就判控件，命中直接 return，绝不转发 sbxClick */
    expect(hudCode).toContain('if (isHudControl(e.target)) return;');
  });

  it('过滤名单覆盖控制条 / 菜单 / 所有原生控件', () => {
    const at = hudCode.indexOf('const HUD_CONTROL_SELECTOR');
    expect(at).toBeGreaterThan(-1);
    const block = hudCode.slice(at, at + 420);
    for (const sel of [
      "'.hud-top'", "'.hud-bottom'", "'.hud-menu'",
      "'[data-menu-keep]'",
      "'button'", "'input'", "'select'", "'textarea'",
      "'[role=\"button\"]'", "'[role=\"slider\"]'",
    ]) {
      expect(block, `过滤名单缺少 ${sel}`).toContain(sel);
    }
  });

  it('isHudControl 用 closest 判祖先（点按钮里的 span 也算控件）', () => {
    expect(hudCode).toMatch(/function isHudControl\(target: EventTarget \| null\): boolean/);
    const at = hudCode.indexOf('function isHudControl');
    const body = hudCode.slice(at, at + 400);
    expect(body).toContain('closest(HUD_CONTROL_SELECTOR)');
  });

  it('三个容器都带 stopPropagation（双保险，事件到不了命中层）', () => {
    /**
     * ⚠ 用**原始源码**判断属性存在，不用 `codeOnly`：
     * 后者会把 JSX 里 `//` 注释、以及含 `//` 的属性值一起削掉，
     * 导致"明明写了却查不到"的假红（本轮就踩了一次）。
     *
     * ⚠ 每个类名都可能有**多处**（点播分支 + 直播分支）：只查第一处会让
     * 直播那条控制条漏网 —— 真机上点「上一台」照样暂停。全部遍历。
     */
    for (const cls of ['hud-top', 'hud-bottom', 'hud-menu']) {
      const starts: number[] = [];
      for (let at = hud.indexOf(`className="${cls}"`); at > -1; at = hud.indexOf(`className="${cls}"`, at + 1)) {
        starts.push(at);
      }
      expect(starts.length, `找不到 .${cls}`).toBeGreaterThan(0);
      starts.forEach((at, i) => {
        /** 属性可以写在 className 前后（多行缩进），取一个足够宽的窗口 */
        const block = hud.slice(Math.max(0, at - 500), at + 800);
        expect(block, `.${cls} 第 ${i + 1} 处缺 onClick stopPropagation`).toContain('onClick={(e) => e.stopPropagation()}');
        expect(block, `.${cls} 第 ${i + 1} 处缺 onDoubleClick stopPropagation`).toContain('onDoubleClick={(e) => e.stopPropagation()}');
      });
    }
  });

  it('.hud-top 与 .hud-bottom 都标了 data-menu-keep（菜单不被误关）', () => {
    for (const cls of ['hud-top', 'hud-bottom']) {
      const starts: number[] = [];
      for (let at = hud.indexOf(`className="${cls}"`); at > -1; at = hud.indexOf(`className="${cls}"`, at + 1)) {
        starts.push(at);
      }
      expect(starts.length, `找不到 .${cls}`).toBeGreaterThan(0);
      starts.forEach((at, i) => {
        const block = hud.slice(Math.max(0, at - 500), at + 800);
        expect(block, `.${cls} 第 ${i + 1} 处缺 data-menu-keep`).toContain('data-menu-keep="1"');
      });
    }
  });

  it('射出的 sbxClick / sbxDoubleClick 只在过滤之后调用', () => {
    /** 过滤 return 必须出现在 sbxClick 之前（v4.2.5 起带上事件时间戳参数） */
    const clickAt = hudCode.indexOf('.sbxClick?.(eventAt(e))');
    const filterAt = hudCode.indexOf('if (isHudControl(e.target)) return;');
    expect(filterAt).toBeGreaterThan(-1);
    expect(clickAt).toBeGreaterThan(filterAt);
    const dblAt = hudCode.indexOf('.sbxDoubleClick?.(eventAt(e))');
    expect(dblAt).toBeGreaterThan(clickAt);
  });
});

/* ============================================================
   ①-b 全屏底栏：与窗口态同款图标/文案
   ============================================================ */

describe('全屏 HUD 底栏与窗口态统一（v3.7.2）', () => {
  it('播放/暂停 与 ±10s 都是 SVG 图标键（不再是 ▶/❚❚/−5s 文字）', () => {
    expect(hudCode).toContain('data-role="hud-play-pause"');
    expect(hudCode).toContain('data-role="hud-seek-back"');
    expect(hudCode).toContain('data-role="hud-seek-fwd"');
    /** 走 10 秒（与窗口态一致），不再是 5 秒 */
    expect(hudCode).toContain('window.hud.seekBy(-10)');
    expect(hudCode).toContain('window.hud.seekBy(10)');
    expect(hudCode).not.toContain('−5s');
    expect(hudCode).not.toContain('+5s');
    /** 图标是 svg path，不是字符 */
    const at = hudCode.indexOf('data-role="hud-play-pause"');
    expect(hudCode.slice(at, at + 500)).toContain('<svg');
  });

  it('静音按钮用 SVG 喇叭（删掉 🔊/🔇 emoji）', () => {
    expect(hudCode).toContain('data-role="hud-mute"');
    expect(hudCode).not.toContain('🔊');
    expect(hudCode).not.toContain('🔇');
    const at = hudCode.indexOf('data-role="hud-mute"');
    const block = hudCode.slice(at, at + 800);
    expect(block).toContain('<svg');
    /** 与窗口态同一条路径（喇叭锥体 + 静音叉） */
    expect(block).toContain('M11 5L6.5 9H3v6h3.5L11 19z');
  });

  it('画质按钮优先显示夸克真实档位名（不再永远「画质·单档」）', () => {
    expect(hudCode).toContain('const quarkQualityLabel');
    expect(hudCode).toContain('const qualityBtnText');
    /** 读取快照里的夸克档位与当前选中档 */
    expect(hudCode).toContain('snap?.quark?.qualities');
    expect(hudCode).toContain('snap?.quark?.selectedQuality');
    /** 只有非夸克且单轨才显示「画质·单档」 */
    const at = hudCode.indexOf('const qualityBtnText');
    const block = hudCode.slice(at, at + 260);
    expect(block).toContain("'画质·单档'");
    expect(block).toContain("quarkQualityLabel");
    /** 按钮渲染用 qualityBtnText，而不是旧的 videoTracks 三元 */
    expect(hudCode).toContain('{qualityBtnText}');
  });

  it('画质档名去掉「（会员直链）」后缀（与窗口态同一规则）', () => {
    const at = hudCode.indexOf('const quarkQualityLabel');
    expect(hudCode.slice(at, at + 620)).toContain("replace(/（.*?）/g, '')");
  });

  it('增强按钮改用小蓝点，不再拼「·补帧」', () => {
    expect(hudCode).toContain('const fxActive');
    expect(hudCode).toContain('data-role="hud-enhance-dot"');
    expect(hudCode).not.toContain("'·补帧'");
    /** 点亮条件是"补帧非关 或 锐化非关"，与窗口态同口径 */
    const at = hudCode.indexOf('const fxActive');
    const block = hudCode.slice(at, at + 200);
    expect(block).toContain("fxState.smoothMotion !== 'off'");
    expect(block).toContain("fxState.sharpen !== 'off'");
  });

  it('全部菜单按钮都带 data-role（门禁能精确定位）', () => {
    for (const r of ['hud-speed-btn', 'hud-quality-btn', 'hud-enhance-btn', 'hud-audio-btn', 'hud-subtitle-btn', 'hud-exit-fs']) {
      expect(hudCode, `缺少 data-role="${r}"`).toContain(`data-role="${r}"`);
    }
  });

  it('hud.css 补了图标键与小蓝点样式', () => {
    expect(hudCss).toContain('.hud-btn--icon');
    expect(hudCss).toContain('.hud-btn-dot');
    /** 蓝点必须与窗口态 .pbtn-dot 同色 */
    expect(hudCss).toMatch(/\.hud-btn-dot\s*\{[^}]*background:\s*#5b9cff/);
  });

  it('hud-preload 的 seekBy 走原生 mpv:seekBy（不再先查 state 再绝对 seek）', () => {
    expect(preload).toContain("seekBy: async (d: number) => { await call<void>('mpv:seekBy', d); }");
    expect(preload).not.toMatch(/seekBy: async \(d: number\) => \{\s*const snap = await call<HudSnapshot>\('hud:state'\)/);
    /** 白名单也必须放行这个通道，否则 IPC 会被拦 */
    expect(preload).toContain("'mpv:seekBy'");
  });
});

/* ============================================================
   ② 窗口态抽屉：强制影院暗色
   ============================================================ */

describe('窗口态右侧抽屉强制影院暗色（v3.7.2）', () => {
  it('两个抽屉都挂 cinema-drawer，且不再吃 --surface / --line', () => {
    expect(player).toContain('cinema-drawer');
    /** 两个抽屉各一处 */
    expect((player.match(/cinema-drawer/g) || []).length).toBeGreaterThanOrEqual(2);
    /** 旧的"吃主题变量"写法必须消失 */
    expect(player).not.toContain("background: 'var(--surface)'");
    expect(player).not.toContain("borderLeft: '1px solid var(--line)'");
  });

  it('styles.css 定义了 .cinema-drawer 的影院底色与分割线', () => {
    expect(stylesCss).toContain('.cinema-drawer {');
    const at = stylesCss.indexOf('.cinema-drawer {');
    const block = stylesCss.slice(at, at + 260);
    expect(block).toContain('background: #14171e');
    expect(block).toContain('rgba(255, 255, 255, .08)');
    expect(block).toContain('color: #eef2f8');
  });

  it('抽屉内胶囊配色与全屏 HUD 菜单同口径', () => {
    const at = stylesCss.indexOf(".cinema-drawer [data-role='fx-opt']");
    expect(at).toBeGreaterThan(-1);
    const block = stylesCss.slice(at, at + 700);
    expect(block).toContain('rgba(255, 255, 255, .08)');
    expect(block).toContain('rgba(255, 255, 255, .12)');
    /** 选中态蓝 */
    expect(stylesCss).toMatch(/\.cinema-drawer \[data-role='fx-opt'\]\[data-on='true'\]\s*\{[^}]*#3b6cf6/);
  });

  it('EnhancePanel 用硬编码影院色，不再引用主题变量', () => {
    const code = codeOnly(panel);
    expect(code).toContain('const CINEMA = {');
    /** 色值与 .cinema-drawer / hud.css 对齐 */
    expect(code).toContain("ink: '#eef2f8'");
    expect(code).toContain("inkSoft: '#9aa4b5'");
    expect(code).toContain("line: 'rgba(255,255,255,.08)'");
    expect(code).toContain("pillOff: 'rgba(255,255,255,.08)'");
    expect(code).toContain("pillLine: 'rgba(255,255,255,.12)'");
    expect(code).toContain("pillOn: '#3b6cf6'");
    /** 面板里任何地方都不许再吃主题变量（否则白天模式又变白） */
    expect(code).not.toMatch(/var\(--ink/);
    expect(code).not.toMatch(/var\(--surface/);
    expect(code).not.toMatch(/var\(--accent/);
    expect(code).not.toMatch(/var\(--line/);
  });

  it('增强面板的胶囊仍带 data-role/data-k/data-on（门禁与视觉同时靠它）', () => {
    expect(codeOnly(panel)).toContain('data-role="fx-opt"');
    expect(codeOnly(panel)).toContain('data-k={p.k}');
    /**
     * ⚠ v3.8.1 起必须写成**显式字符串**：React 对 `data-on={false}`
     * 会整条省略属性，验收里 `getAttribute('data-on')` 读回 null → 误判没生效。
     */
    expect(codeOnly(panel)).toContain("data-on={p.on ? 'true' : 'false'}");
  });

  it('**Pill / Row 必须是模块级组件**（写在组件体里会让 DOM 每帧整棵重建）', () => {
    /**
     * v3.8.1 真机根因：`const Pill = (p) => (<button .../>)` 定义在
     * `EnhancePanel` 函数体内部 → **每次渲染都是新组件类型** →
     * React 卸载重建整棵子树，胶囊的真实 DOM 节点每次点击都被替换。
     * 表现：点击响应 4ms 很快，但验收拿到的旧节点已成孤儿，
     * `getAttribute('data-on')` 永远读回点击前的 'false'（假红）；
     * 视觉上 transition 每帧重来、悬停态丢失。
     */
    const src = panel;
    /** 模块级定义：缩进 0 的 `function Pill(` / `function Row(` */
    expect(src).toMatch(/^function Pill\(/m);
    expect(src).toMatch(/^function Row\(/m);
    /** 组件体内不得再有 `const Pill =` / `const Row =` */
    expect(src).not.toMatch(/^\s{2}const Pill =/m);
    expect(src).not.toMatch(/^\s{2}const Row =/m);
  });
});
