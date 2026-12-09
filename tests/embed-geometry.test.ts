/**
 * L1 单测：**内嵌视图几何护栏**（`embed-geometry.ts`）。
 *
 * 这组测的是真机事故的直接成因，不是理论：
 *
 *  · **事故现场**：`WebContentsView` 被摆到 `(0, 0)` 且比舞台大，
 *    物理盖住左侧 76px 导航栏、顶部 56px 顶栏和右侧 300px 频道栏，
 *    用户点遍了侧边栏、顶栏和频道列表 —— **全部点不到**，只能看到左下角「设置」。
 *
 *  · **根因**：`videoDip` 的初始值写死成 `(0,0,1280,720)`，渲染层还没量出舞台，
 *    内嵌视图就已经按那个假矩形摆好；而且 `setBounds` 之前没有任何越界校验。
 *
 *  · **护栏**：`clampEmbedRect` 用纯函数把矩形裁进"允许播放的盒子"，
 *    `isPlausibleStageRect` 挡掉"量到整窗 / 还没排版"这两种假量测。
 *
 * 另一个必须钉死的点：**任何地方都不许乘 scaleFactor**。
 * 210% 缩放的机器上，一旦乘错，画面会比舞台大 2.1 倍 —— 那正好会盖住整个右栏。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CHROME_DIP, allowedStageBox, clampEmbedRect, isPlausibleStageRect,
} from '../src/main/cctv/embed-geometry';
import { dipRect } from '../src/shared/types';

const ROOT = join(__dirname, '..');

/** 一个典型窗口：1360×820 内容区，频道栏展开 */
const CONTENT = { w: 1360, h: 820, railOpen: true };

describe('几何常量与 CSS 变量一致', () => {
  it('CHROME_DIP 与 styles.css 的 --sidebar-w / --topbar-h / --rail-w 完全对齐', () => {
    const css = readFileSync(join(ROOT, 'src', 'renderer', 'styles.css'), 'utf8');
    const grab = (name: string): number => {
      const m = new RegExp(`--${name}\\s*:\\s*(\\d+)px`).exec(css);
      expect(m, `styles.css 里找不到 --${name}`).toBeTruthy();
      return Number(m![1]);
    };
    /**
     * 这四条一旦漂移，"护栏裁出来的盒子"和"真实布局"就会错位：
     * 少算了就是视图压住界面，多算了就是画面右边/底下空一条。
     */
    expect(grab('sidebar-w')).toBe(CHROME_DIP.sidebarW);
    expect(grab('topbar-h')).toBe(CHROME_DIP.topbarH);
    expect(grab('rail-w')).toBe(CHROME_DIP.railW);
    expect(grab('bottombar-h')).toBe(CHROME_DIP.bottomBarH);
  });

  it('LivePage 的底部控制条高度与 CHROME_DIP.bottomBarH 一致', () => {
    const src = readFileSync(join(ROOT, 'src', 'renderer', 'app', 'LivePage.tsx'), 'utf8');
    /**
     * 控制条现在**用 CSS 变量取高度**（`height: 'var(--bottombar-h)'`），
     * 不再写死数字 —— 少一处"改了 CSS 忘了改组件"的漂移点。
     * 这里断言它确实绑的是那个变量，且变量值等于 CHROME_DIP.bottomBarH。
     */
    expect(src).toMatch(/height:\s*'var\(--bottombar-h\)'/);
    const css = readFileSync(join(ROOT, 'src', 'renderer', 'styles.css'), 'utf8');
    const m = /--bottombar-h\s*:\s*(\d+)px/.exec(css);
    expect(m).toBeTruthy();
    expect(Number(m![1])).toBe(CHROME_DIP.bottomBarH);
  });
});

describe('窗口态边界硬校验（绝不盖住导航 / 顶栏 / 频道栏 / 底栏）', () => {
  it('(0,0) 整窗矩形被裁进安全区：left≥76, top≥56, 右侧不侵入 300, 底部不盖 52', () => {
    /** 这就是事故现场的那个矩形：`(0,0)` + 比内容区还大 */
    const bad = dipRect(0, 0, 1400, 860);
    const r = clampEmbedRect({
      rect: bad, contentWidth: CONTENT.w, contentHeight: CONTENT.h, railOpen: CONTENT.railOpen, fullscreen: false,
    });
    expect(r.rect).toBeTruthy();
    expect(r.clamped).toBe(true);
    const box = r.rect!;
    // ① 不压左侧导航
    expect(box.left).toBeGreaterThanOrEqual(CHROME_DIP.sidebarW);
    // ② 不压顶栏
    expect(box.top).toBeGreaterThanOrEqual(CHROME_DIP.topbarH);
    // ③ 不侵入右侧频道栏
    expect(box.left + box.width).toBeLessThanOrEqual(CONTENT.w - CHROME_DIP.railW);
    // ④ 不盖底部控制条
    expect(box.top + box.height).toBeLessThanOrEqual(CONTENT.h - CHROME_DIP.bottomBarH);
  });

  it('左侧溢出（负 left）被推回到 76', () => {
    const r = clampEmbedRect({
      rect: dipRect(-40, 80, 900, 500), contentWidth: CONTENT.w, contentHeight: CONTENT.h,
      railOpen: false, fullscreen: false,
    });
    expect(r.rect!.left).toBe(CHROME_DIP.sidebarW);
    expect(r.clamped).toBe(true);
  });

  it('顶部溢出（top < 56）被推回到 56', () => {
    const r = clampEmbedRect({
      rect: dipRect(100, 4, 900, 500), contentWidth: CONTENT.w, contentHeight: CONTENT.h,
      railOpen: false, fullscreen: false,
    });
    expect(r.rect!.top).toBe(CHROME_DIP.topbarH);
  });

  it('频道栏展开时右边界是 1360-270=1090；折叠后放宽到 1360', () => {
    const wide = dipRect(100, 80, 2000, 500);
    const open = clampEmbedRect({
      rect: wide, contentWidth: CONTENT.w, contentHeight: CONTENT.h, railOpen: true, fullscreen: false,
    });
    expect(open.rect!.left + open.rect!.width).toBeLessThanOrEqual(1360 - CHROME_DIP.railW);
    expect(open.rect!.left + open.rect!.width).toBe(1360 - CHROME_DIP.railW);

    const closed = clampEmbedRect({
      rect: wide, contentWidth: CONTENT.w, contentHeight: CONTENT.h, railOpen: false, fullscreen: false,
    });
    expect(closed.rect!.left + closed.rect!.width).toBe(1360);
  });

  it('底部越界被裁到 contentHeight - bottomBarH', () => {
    const r = clampEmbedRect({
      rect: dipRect(100, 80, 800, 5000), contentWidth: CONTENT.w, contentHeight: CONTENT.h,
      railOpen: false, fullscreen: false,
    });
    expect(r.rect!.top + r.rect!.height).toBe(CONTENT.h - CHROME_DIP.bottomBarH);
  });

  it('合法的舞台矩形原样通过（不误伤正常值）', () => {
    const box = allowedStageBox(CONTENT.w, CONTENT.h, true);
    const good = dipRect(box.left, box.top, box.width, box.height);
    const r = clampEmbedRect({
      rect: good, contentWidth: CONTENT.w, contentHeight: CONTENT.h, railOpen: true, fullscreen: false,
    });
    expect(r.clamped).toBe(false);
    expect(r.rect).toEqual(good);
  });

  it('压力：任意"野"矩形裁完之后，四个边界一条都不许破', () => {
    const rects = [
      dipRect(0, 0, 1920, 1080),
      dipRect(-500, -500, 4000, 4000),
      dipRect(1200, 700, 900, 500),
      dipRect(0, 48, 1360, 772),
      dipRect(68, 48, 1292, 716),
    ];
    for (const rect of rects) {
      for (const railOpen of [true, false]) {
        const r = clampEmbedRect({
          rect, contentWidth: CONTENT.w, contentHeight: CONTENT.h, railOpen, fullscreen: false,
        });
        if (!r.rect) continue;          // 裁完没空间也是合法结果（视图会隐藏）
        const b = r.rect;
        expect(b.left).toBeGreaterThanOrEqual(CHROME_DIP.sidebarW);
        expect(b.top).toBeGreaterThanOrEqual(CHROME_DIP.topbarH);
        expect(b.left + b.width).toBeLessThanOrEqual(CONTENT.w - (railOpen ? CHROME_DIP.railW : 0));
        expect(b.top + b.height).toBeLessThanOrEqual(CONTENT.h - CHROME_DIP.bottomBarH);
      }
    }
  });

  it('空间不足时返回 null（调用方必须隐藏视图，绝不回退成整窗）', () => {
    /** 内容区比侧栏+底栏还小（极端窄窗）：不许"凑一个"出来 */
    const r = clampEmbedRect({
      rect: dipRect(100, 60, 10, 10), contentWidth: 90, contentHeight: 100, railOpen: true, fullscreen: false,
    });
    expect(r.rect).toBeNull();
  });

  it('全屏：强制铺满内容区，且不受"频道栏 / 底栏"影响', () => {
    const r = clampEmbedRect({
      rect: dipRect(80, 60, 900, 500), contentWidth: 1920, contentHeight: 1080,
      railOpen: true, fullscreen: true,
    });
    expect(r.rect).toEqual(dipRect(0, 0, 1920, 1080));
    expect(r.clamped).toBe(true);
  });

  it('全屏且已经是整屏时不算裁剪（避免日志刷屏）', () => {
    const r = clampEmbedRect({
      rect: dipRect(0, 0, 1920, 1080), contentWidth: 1920, contentHeight: 1080,
      railOpen: true, fullscreen: true,
    });
    expect(r.clamped).toBe(false);
  });

  it('NaN / Infinity 一律拒绝（返回 null，不去猜）', () => {
    /**
     * 注意：正常链路上 `dipRect()` 会把非有限值 round 成 0，
     * 所以这里**故意绕开品牌构造器**，直接塞一个脏对象 —— 测的是护栏自身的兜底。
     */
    const dirty = { left: Number.NaN, top: 60, width: 900, height: 500 } as unknown as ReturnType<typeof dipRect>;
    const r = clampEmbedRect({
      rect: dirty, contentWidth: CONTENT.w, contentHeight: CONTENT.h,
      railOpen: true, fullscreen: false,
    });
    expect(r.rect).toBeNull();
    expect(r.reason).toMatch(/非法数值/);
  });
});

describe('假量测识别（还没排版 / 量到整窗）', () => {
  it('宽高为 0/1 视为还没排版', () => {
    expect(isPlausibleStageRect(dipRect(80, 60, 0, 0), 1360, 820).ok).toBe(false);
    expect(isPlausibleStageRect(dipRect(80, 60, 1, 1), 1360, 820).ok).toBe(false);
  });

  it('(0,0) + 整窗尺寸视为"测量对象错了"', () => {
    const r = isPlausibleStageRect(dipRect(0, 0, 1360, 820), 1360, 820);
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/整窗/);
  });

  it('负坐标视为越界', () => {
    expect(isPlausibleStageRect(dipRect(-10, 60, 900, 500), 1360, 820).ok).toBe(false);
  });

  it('正常舞台矩形通过', () => {
    const box = allowedStageBox(1360, 820, true);
    expect(isPlausibleStageRect(dipRect(box.left, box.top, box.width, box.height), 1360, 820).ok).toBe(true);
  });
});

describe('绝不乘 scaleFactor（210% 缩放的机器上乘一次就盖住整屏）', () => {
  it('clampEmbedRect 的实现体里没有 scale / dpr 换算', () => {
    const src = readFileSync(join(ROOT, 'src', 'main', 'cctv', 'embed-geometry.ts'), 'utf8');
    /**
     * 只查**实现体**，不查文档注释 —— 注释里写"绝不乘 scaleFactor"是在解释约束，
     * 整文件 grep 会把说明文字当违规。
     */
    const at = src.indexOf('export function clampEmbedRect');
    const end = src.indexOf('export function isPlausibleStageRect');
    expect(at).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(at);
    const impl = src.slice(at, end);
    expect(impl).not.toMatch(/scaleFactor/);
    expect(impl).not.toMatch(/devicePixelRatio/);
    expect(impl).not.toMatch(/\bdpr\b/);
  });

  it('embed-engine 里 setBounds 之前没有乘缩放', () => {
    const src = readFileSync(join(ROOT, 'src', 'main', 'cctv', 'embed-engine.ts'), 'utf8');
    const at = src.indexOf('setBounds(rect: DipRect)');
    expect(at).toBeGreaterThan(-1);
    const body = src.slice(at, at + 2600);
    // 只允许把 DIP 直接交给 setBounds —— 不许出现 × scale / devicePixelRatio
    expect(body).not.toMatch(/scaleFactor/);
    expect(body).not.toMatch(/devicePixelRatio/);
    expect(body).toMatch(/v\.setBounds\(\{/);
    // 也不许悄悄加屏幕偏移（DIP 的原点是内容区，不是虚拟桌面）
    expect(body).not.toMatch(/screen\.getPrimaryDisplay/);
  });

  it('embed-geometry 内置的允许盒子里，宽度 = 内容区 - 侧栏 - (频道栏)', () => {
    expect(allowedStageBox(1360, 820, true)).toEqual({
      left: CHROME_DIP.sidebarW, top: CHROME_DIP.topbarH,
      width: 1360 - CHROME_DIP.sidebarW - CHROME_DIP.railW,
      height: 820 - CHROME_DIP.topbarH - CHROME_DIP.bottomBarH,
    });
    expect(allowedStageBox(1360, 820, false)).toEqual({
      left: CHROME_DIP.sidebarW, top: CHROME_DIP.topbarH,
      width: 1360 - CHROME_DIP.sidebarW,
      height: 820 - CHROME_DIP.topbarH - CHROME_DIP.bottomBarH,
    });
  });
});
