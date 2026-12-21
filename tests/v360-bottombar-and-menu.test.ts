import { readSourceCluster } from './_src-read';
/**
 * **v3.6.0 单测**：72px 深色底栏重构 + 菜单 Toggle/对齐 + 拖动单次 seek。
 *
 * 全部离线、零网络。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CHROME_DIP } from '../src/main/cctv/embed-geometry';
import {
  MENU_EST_WIDTH, MENU_FALLBACK_RIGHT, MENU_SAFE_PAD,
  menuBottomFor, menuLeftFor,
} from '../src/shared/hud-menu-anchor';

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

const ps = (): string => read('src/renderer/app/PlayerStage.tsx');
const css = (): string => read('src/renderer/styles.css');
const bar = (): string => read('src/renderer/app/ProgressBar.tsx');

/* ============================================================
   ① 72px 底栏几何护栏（三处必须同步）
   ============================================================ */

describe('① 底栏高度 72：常量 / CSS 变量 / 组件三处同步', () => {
  it('CHROME_DIP.bottomBarH === 72', () => {
    expect(CHROME_DIP.bottomBarH).toBe(72);
  });

  it('styles.css 的 --bottombar-h === 72px', () => {
    const m = /--bottombar-h\s*:\s*(\d+)px/.exec(css());
    expect(m, 'styles.css 里找不到 --bottombar-h').toBeTruthy();
    expect(Number(m![1])).toBe(CHROME_DIP.bottomBarH);
  });

  it('底部控制栏容器绑的是 --bottombar-h（不再写死数字）', () => {
    expect(css()).toMatch(/\.pbar\s*\{[^}]*height:\s*var\(--bottombar-h\)/);
  });

  it('播放页底栏带专属结构（不是旧的 app-chrome 渐变条）', () => {
    const s = codeOnly(ps());
    expect(s).toContain('data-role="player-bottombar"');
    expect(s).toContain('className="pbar shrink-0"');
    /** 旧实现的浅色渐变必须消失 */
    expect(s).not.toContain('linear-gradient(180deg, var(--surface)');
  });

  it('顶栏与底栏同一套深色影院材质（#111318）', () => {
    const c = css();
    expect(c).toMatch(/\.pbar\s*\{[^}]*background:\s*#111318/);
    expect(c).toMatch(/\.pbar-top\s*\{[^}]*background:\s*#111318/);
  });

  it('mpv 让开的底栏高度同步跟着 CHROME_DIP 走（不是另写一份）', () => {
    const stage = read('src/main/stage/stage-coordinator.ts');
    expect(stage).toContain('CHROME_DIP.bottomBarH');
  });
});

/* ============================================================
   ② 控件精简：单喇叭 / 单集隐藏选集 / 切流畅档收进菜单
   ============================================================ */

describe('② 控件分组与冗余清理', () => {
  it('音量区只有一个「静音/音量」图标按钮（不再有装饰喇叭）', () => {
    const s = codeOnly(ps());
    const body = s.slice(s.indexOf('data-role="player-bottombar"'));
    /** 只允许一个 data-role="mute-btn" */
    expect((body.match(/data-role="mute-btn"/g) ?? []).length).toBe(1);
    /** 旧实现里那个纯装饰的 <svg>…（stroke="var(--ink-mute)"）必须消失 */
    expect(body).not.toContain('stroke="var(--ink-mute)"');
  });

  it('音量滑块 84px 且支持滚轮微调', () => {
    expect(bar()).toContain('onWheel=');
    /* v4.6.7：滚轮读 localRef（回调身份恒定，不再随父组件重渲染重建） */
    expect(bar()).toContain("apply(localRef.current + (e.deltaY < 0 ? 5 : -5))");
    const c = css();
    expect(c).toMatch(/\.pbar-vol\s*\{[^}]*width:\s*84px/);
  });

  it('单集电影严格隐藏选集按钮（只有多集才渲染）', () => {
    const s = codeOnly(ps());
    /** 底栏的选集按钮：v3.7.1 起门禁是 `canEpisodes`（= episodes.length > 1） */
    const at = s.indexOf('data-role="episodes-btn"');
    expect(at).toBeGreaterThan(-1);
    const before = s.slice(Math.max(0, at - 220), at);
    expect(before).toContain('canEpisodes ?');
    /** 顶栏的选集按钮同样带门禁 */
    const topAt = s.indexOf('data-role="stage-topbar"');
    const topBlock = s.slice(topAt, topAt + 4200);
    expect(topBlock).toContain('episodes.length > 1 ?');
    /** 门禁来源：单集时 `canEpisodes === false` */
    expect(s).toMatch(/const canEpisodes = episodes\.length > 1/);
  });

  it('底栏与画质菜单都没有「切流畅档 / 推荐」项（v3.6.1 全删）', () => {
    const s = codeOnly(ps());
    expect(s).not.toContain('data-role="quality-suggest"');
    expect(s).not.toContain('推荐');
    const hud = codeOnly(read('src/renderer/hud/Hud.tsx'));
    expect(hud).not.toContain('data-role="quality-suggest"');
    expect(hud).not.toContain('推荐');
  });

  it('胶囊菜单键都带 data-menu-btn 与 data-on 高亮态', () => {
    const s = codeOnly(ps());
    /**
     * v4.2.1：`subtitle` 也改成「窗口态原生抽屉 / 全屏态 HUD 浮层」，
     * 所以它和 `enhance` 一样只在全屏态挂 `data-menu-btn`。
     * 恒弹 HUD 菜单的只剩 `speed` / `quality` / `audio` 三个。
     */
    for (const k of ['speed', 'quality', 'audio']) {
      expect(s).toContain(`data-menu-btn="${k}"`);
    }
    expect(s).toContain("data-on={activeMenu === 'speed'}");
    expect(s).toContain("data-on={activeMenu === 'quality'}");
    /**
     * 增强键（v3.7.1）：窗口态它是**原生右侧抽屉**的开关，不弹 HUD 菜单，
     * 所以 `data-menu-btn` 只在全屏态挂上 —— 窗口态高亮读 `panel === 'enhance'`。
     */
    expect(s).toContain("data-menu-btn={props.fullscreen ? 'enhance' : undefined}");
    expect(s).toContain("props.fullscreen ? activeMenu === 'enhance' : panel === 'enhance'");
    expect(s).toContain('data-role="enhance-btn"');
    /** 字幕键（v4.2.1）：同口径 —— 窗口态走原生抽屉，可聚焦可打中文 */
    expect(s).toContain("data-menu-btn={props.fullscreen ? 'subtitle' : undefined}");
    expect(s).toContain("props.fullscreen ? activeMenu === 'subtitle' : panel === 'subtitle'");
    expect(s).toContain('data-role="subtitle-btn"');
  });

  it('补帧按钮仅在补帧开启时带小蓝点（去掉已移除的 sharpen 残留）', () => {
    const s = codeOnly(ps());
    expect(s).toContain('data-role="enhance-dot"');
    expect(s).toContain("s.smoothMotion && s.smoothMotion !== 'off'");
    expect(css()).toMatch(/\.pbtn-dot\s*\{/);
  });

  it('全屏按钮 36×34、主播放按钮 38×34', () => {
    const s = codeOnly(ps());
    const fsAt = s.indexOf('data-role="fullscreen-btn"');
    expect(s.slice(fsAt, fsAt + 260)).toContain('width: 36');
    const playAt = s.indexOf('data-role="play-pause-btn"');
    expect(s.slice(playAt, playAt + 260)).toContain('width: 38');
  });
});

/* ============================================================
   ③ 拖动网络进度条：只松手 seek 1 次
   ============================================================ */

describe('③ 拖动进度条零 IPC，松手只提交 1 次', () => {
  it('onPointerMove 里没有任何 IPC / onSeekPreview 调用', () => {
    const body = codeOnly(bar().slice(bar().indexOf('const onPointerMove'), bar().indexOf('const finishDrag')));
    expect(body).not.toContain('onSeekPreview');
    expect(body).not.toContain("invoke('mpv:");
    expect(body).not.toContain('mpv:seek');
  });

  it('组件根本不再暴露 onSeekPreview 这个入口', () => {
    const src = codeOnly(bar());
    expect(src).not.toContain('onSeekPreview?:');
  });

  it('拖动提交只有一处 onSeek(target)（元素级与 window 级共用 commitDrag）', () => {
    const src = bar();
    const body = codeOnly(src.slice(src.indexOf('const commitDrag'), src.indexOf('const onClick')));
    expect((body.match(/props\.onSeek\(/g) ?? []).length).toBe(1);
  });

  it('PlayerStage 不再把 mpv:seek 接到拖动预览上', () => {
    const s = codeOnly(ps());
    /** v4.2.0：进度条本体在 LiveProgressStrip，PlayerStage 只往下传 preview 与 setter */
    const at = s.indexOf('<LiveProgressStrip');
    expect(at).toBeGreaterThan(-1);
    const block = s.slice(at, at + 500);
    expect(block).not.toContain('onSeekPreview');
    expect(block).toContain('onPreviewSec={setPreviewSec}');
    /** 拖动预览绝不能直接打 mpv:seek：组件里 onSeek 才走 seek */
    expect(block).not.toContain("invoke('mpv:seek'");
  });

  it('主进程给每次 mpv:seek 记一行账（可真机独立核实次数）', () => {
    const ipc = codeOnly(read('src/main/ipc.ts'));
    const at = ipc.indexOf("handle('mpv:seek'");
    expect(at).toBeGreaterThan(-1);
    const body = ipc.slice(at, at + 400);
    expect(body).toContain("rlog('seek'");
    /** 银行必须发生在真正 seek 之前（否则失败时漏账） */
    const logAt = body.indexOf("rlog('seek'");
    const seekAt = body.indexOf('await mpv.seek(');
    expect(logAt).toBeLessThan(seekAt);
  });

  it('悬停预览时间显示在底栏时间区（不越出底栏上沿）', () => {
    /** v4.2.0：时间区在 LiveProgressStrip（独立订阅 evt:state 的轻量组件）里 */
    const strip = codeOnly(read('src/renderer/app/LiveProgressStrip.tsx'));
    expect(strip).toContain('data-role="player-time"');
    expect(strip).toContain('data-preview={preview !== null}');
    /** 进度条里不再画气泡 */
    expect(bar()).not.toContain('data-role="progress-bubble"');
  });
});

/* ============================================================
   ④ 菜单 Toggle 与 anchorDip 对齐
   ============================================================ */

describe('④ 同键 Toggle 与按钮锚点对齐', () => {
  it('主窗口 toggleMenu 用同一个 kind 再点一次会关闭', () => {
    const s = codeOnly(ps());
    const at = s.indexOf('const toggleMenu = ');
    const body = s.slice(at, at + 900);
    expect(body).toContain('const isOpen = activeMenu === kind;');
    expect(body).toContain("void bridge().invoke('ui:closeMenus')");
  });

  it('主进程也持一份 openMenuKind，toggleOff 或同名都关', () => {
    const ipc = codeOnly(read('src/main/ipc.ts'));
    expect(ipc).toContain('let openMenuKind: HudMenuKind | null = null;');
    expect(ipc).toContain('const same = openMenuKind === req.kind;');
    expect(ipc).toContain('if (req.toggleOff || same) {');
  });

  it('打开菜单前先推快照（避免先闪"暂无"）', () => {
    const ipc = codeOnly(read('src/main/ipc.ts'));
    const at = ipc.indexOf("handle('ui:openHudMenu'");
    const body = ipc.slice(at, at + 2000);
    const snapAt = body.indexOf("evtName('snapshot')");
    const openAt = body.indexOf("evtName('openMenu')");
    expect(snapAt).toBeGreaterThan(-1);
    expect(openAt).toBeGreaterThan(-1);
    expect(snapAt).toBeLessThan(openAt);
  });

  it('菜单关闭时同步清掉主进程的 activeMenu 记录', () => {
    const ipc = codeOnly(read('src/main/ipc.ts'));
    const at = ipc.indexOf("handle('ui:closeMenus'");
    expect(ipc.slice(at, at + 260)).toContain('openMenuKind = null;');
    const hudAt = ipc.indexOf("handle('hud:menuChanged'");
    expect(ipc.slice(hudAt, hudAt + 260)).toContain('openMenuKind = null;');
  });

  it('点任意外部区域秒关（document 捕获阶段 + data-menu-btn 豁免）', () => {
    const s = codeOnly(ps());
    expect(s).toContain("document.addEventListener('pointerdown', onDown, true)");
    expect(s).toContain("t.closest('[data-menu-btn]')");
  });

  it('HUD 透明背景 pointerdown 立即关菜单（data-menu-keep 豁免）', () => {
    const hud = codeOnly(read('src/renderer/hud/Hud.tsx'));
    expect(hud).toContain('onPointerDownCapture');
    expect(hud).toContain("t.closest('[data-menu-keep]')");
    expect(hud).toContain("void window.hud.closeMenus()");
    expect(hud).toContain('data-menu-keep="1"');
  });

  it('HUD 用 anchorDip 定位，不再写死 right:18', () => {
    const hud = codeOnly(read('src/renderer/hud/Hud.tsx'));
    expect(hud).toContain('menuLeftFor(anchor, vw, menuW)');
    expect(hud).toContain('style={menuStyle}');
    expect(hud).not.toMatch(/className="hud-menu"[^>]*style=\{\{\s*right:\s*18/);
  });

  it('主进程把锚点从主窗坐标系换算到 HUD 坐标系', () => {
    /**
     * 真机缺陷（v3.6.0 首跑）：主窗按钮原点含 240 侧栏，HUD 原点在视频区，
     * 不换算会让菜单凭空偏 240px。必须减掉 `videoDip.left/top`。
     */
    const ipc = codeOnly(read('src/main/ipc.ts'));
    const at = ipc.indexOf("handle('ui:openHudMenu'");
    const body = ipc.slice(at, at + 2600);
    expect(body).toContain('const offX = g.fullscreen ? 0 : Math.round(g.videoDip.left);');
    expect(body).toContain('req.anchorDip.left - offX');
    expect(body).toContain('req.anchorDip.top - offY');
    /** 发给 HUD 的必须是换算后的 hudReq，不是原始 req */
    expect(body).toContain("evtName('openMenu'), hudReq");
  });

  it('menuLeftFor 支持传入实测菜单宽度（估算会偏）', () => {
    /** 画质菜单带缓存说明行实际 232px，按 220 估算会整体偏左 */
    expect(menuLeftFor({ left: 1100, top: 0, width: 41, height: 34 }, 1120, 232).left)
      .not.toBe(menuLeftFor({ left: 1100, top: 0, width: 41, height: 34 }, 1120).left);
  });
});

/* ============================================================
   ⑤ menuLeftFor 纯函数：穷举边界
   ============================================================ */

describe('⑤ menuLeftFor 对齐算法', () => {
  const VW = 1680;

  it('按钮居中 → 菜单也居中于按钮', () => {
    const anchor = { left: 800, top: 900, width: 60, height: 34 };
    const r = menuLeftFor(anchor, VW);
    const btnCenter = 800 + 30;
    expect(r.left).toBe(Math.round(btnCenter - MENU_EST_WIDTH / 2));
    expect(r.fallbackRight).toBe(false);
  });

  it('最左边按钮 → 夹到安全边距（不越出屏幕）', () => {
    const r = menuLeftFor({ left: 4, top: 0, width: 40, height: 34 }, VW);
    expect(r.left).toBe(MENU_SAFE_PAD);
  });

  it('最右边按钮 → 夹到右安全边界内', () => {
    const r = menuLeftFor({ left: VW - 40, top: 0, width: 40, height: 34 }, VW);
    expect(r.left).toBe(VW - MENU_EST_WIDTH - MENU_SAFE_PAD);
    expect(r.left! + MENU_EST_WIDTH).toBeLessThanOrEqual(VW - MENU_SAFE_PAD);
  });

  it('没有锚点 / 宽度 0 → 退回右侧贴边', () => {
    expect(menuLeftFor(null, VW)).toEqual({ left: null, fallbackRight: true });
    expect(menuLeftFor({ left: 10, top: 0, width: 0, height: 0 }, VW).fallbackRight).toBe(true);
    expect(MENU_FALLBACK_RIGHT).toBe(18);
  });

  it('任何合法锚点算出的菜单都完整落在舞台内', () => {
    for (const vw of [640, 900, 1280, 1680, 2560]) {
      for (const left of [-20, 0, 6, 40, 200, 700, vw / 2, vw - 60, vw + 40]) {
        const r = menuLeftFor({ left, top: 0, width: 44, height: 34 }, vw);
        expect(r.left).not.toBeNull();
        expect(r.left!).toBeGreaterThanOrEqual(MENU_SAFE_PAD);
        /** 舞台太窄时允许右侧超出，但左边绝不越界 */
        if (vw >= MENU_EST_WIDTH + MENU_SAFE_PAD * 2) {
          expect(r.left! + MENU_EST_WIDTH).toBeLessThanOrEqual(vw - MENU_SAFE_PAD);
        }
      }
    }
  });

  it('非法视口宽度 → 退回右侧贴边（不抛）', () => {
    expect(menuLeftFor({ left: 100, top: 0, width: 40, height: 34 }, Number.NaN).fallbackRight).toBe(true);
    expect(menuLeftFor({ left: 100, top: 0, width: 40, height: 34 }, 0).fallbackRight).toBe(true);
  });

  it('menuBottomFor 跟着底栏高度走（72 → 84）', () => {
    expect(menuBottomFor(CHROME_DIP.bottomBarH)).toBe(84);
    expect(menuBottomFor(56)).toBe(68);
    expect(menuBottomFor(Number.NaN)).toBe(84);
  });

  it('hud.css 用 CSS 变量接住 menuBottomFor 的口径', () => {
    const hudCss = read('src/renderer/hud/hud.css');
    expect(hudCss).toMatch(/\.hud-menu\s*\{[^}]*bottom:\s*var\(--hud-menu-bottom,\s*84px\)/);
  });
});
