/**
 * **内嵌视图几何护栏**（纯函数，可单测，不碰 Electron）。
 *
 * 为什么单独成模块：这是「侧边栏 / 顶栏 / 频道栏被 `WebContentsView` 物理盖住、
 * 点不到」那个线上事故的根因所在，必须能被 `npm test` 穷举，
 * 而不是只能靠真机截图看。
 *
 * 三条硬规则（全部是 **DIP 逻辑像素**，**任何地方都不许乘 scaleFactor**）：
 *   ① 窗口态 `left` 不得小于左侧导航栏宽度（常规 240 / 折叠 76）；
 *   ② 窗口态 `top` 不得小于顶栏高度（64）；
 *   ③ 窗口态 `right` 不得侵入右侧频道栏（展开时 280，折叠后才可以）；
 *   ④ 窗口态 `bottom` 不得盖住底部控制条（56）。
 *
 * 只要测出来的矩形越界，就**在允许盒子里裁**，而不是"照单全收"——
 * 照单全收的后果就是视图压住导航、用户点不动。
 */

import { dipRect, type DipRect } from '../../shared/types';

/**
 * 主界面各区域尺寸（DIP）。**必须与 `src/renderer/styles.css` 的 CSS 变量一致**：
 *   `--sidebar-w: 240px`（`--sidebar-w-collapsed: 76px`）/ `--topbar-h: 64px`
 *   / `--rail-w: 280px` / `--bottombar-h: 56px`
 *
 * 单测会比对这几处常量，改一处忘另一处会直接红。
 *
 * ⚠ **侧栏宽度是动态的**（v3.4.0）：窗口宽 ≤980px 时折叠为 `sidebarWCollapsed`。
 * 所以 `clampEmbedRect` / `allowedStageBox` 都接受一个**可选的实时宽度**，
 * 由渲染层上报（`StageCoordinator.setSidebarDip`）。不传就用 `sidebarW`。
 */
export const CHROME_DIP = {
  sidebarW: 240,
  sidebarWCollapsed: 76,
  topbarH: 64,
  /** 设计稿的频道面板 340px（v3.4.0 从 280 加宽） */
  railW: 340,
  /**
   * 底部控制栏高度（DIP）。
   *
   * v3.6.0 从 56 提到 **72**：56px 里塞一行进度条 + 一行控件，
   * 上下只剩 4px 呼吸，视觉上被"压扁"。72 给进度条独占一行（20px 热区）
   * 之后仍有余量，图标也不再贴着上下沿。
   *
   * ⚠ 改这里必须同步：`styles.css` 的 `--bottombar-h`、
   * `PlayerStage` 的底栏容器、以及 `tests/embed-geometry.test.ts` 的护栏。
   */
  bottomBarH: 72,
} as const;

/**
 * **播放页标题栏高度（DIP）** —— v3.5.0。
 *
 * 顶栏 64px 之下还有一条「← 返回 / 片名 / × 关闭」的 44px 栏。
 * mpv 的兜底摆位（渲染层还没量到舞台时）必须再让开这一条，
 * 否则窗口正好压在返回/关闭上 —— 用户点不到出口。
 *
 * 与 `styles.css` 的 `.pl-topbar { height: 44px }` 一致，单测会比对。
 */
export const PLAYER_TITLEBAR_DIP = 44;

/** 侧栏折叠断点（与 styles.css 的 `@media (max-width: 980px)` 一致） */
export const SIDEBAR_COLLAPSE_BREAKPOINT = 980;

/** 允许的最小可播区域（再小就没意义了，宁可先不摆视图） */
const MIN_SIDE = 2;

/**
 * 取一个"可信的"侧栏宽度：非数字 / 负数 / 过大的都退回默认值。
 * 上界给 400 —— 比任何合理布局都宽的量测一定是拿错了元素。
 */
function sidebarOf(reported: number | undefined): number {
  const v = Number(reported);
  if (!Number.isFinite(v) || v < 0 || v > 400) return CHROME_DIP.sidebarW;
  return Math.round(v);
}

export interface EmbedClampInput {
  /** 渲染层量出来的舞台矩形（DIP，主窗口内容区坐标） */
  readonly rect: DipRect;
  /** 主窗口内容区尺寸（DIP）—— `mainWindow.getContentSize()`，不是 getBounds */
  readonly contentWidth: number;
  readonly contentHeight: number;
  /** 右侧频道栏是否展开（折叠后舞台才允许占满右半边） */
  readonly railOpen: boolean;
  readonly fullscreen: boolean;
  /**
   * 渲染层实时上报的侧栏宽度（DIP）。不传 = `CHROME_DIP.sidebarW`。
   * 折叠态（76）必须靠这个传进来，否则视图会压在侧栏上。
   */
  readonly sidebarWidth?: number;
  /** v5.1.0：可选顶栏高度（默认 `CHROME_DIP.topbarH`；纯黑沉浸播放壳隐藏全局白顶栏时传 `0`） */
  readonly topbarHeight?: number;
}

export interface EmbedClampResult {
  /** 裁完的矩形；没有可用空间时为 null（调用方应保持视图隐藏，绝不回退成整窗） */
  readonly rect: DipRect | null;
  /** 是否发生了裁剪（诊断/日志用） */
  readonly clamped: boolean;
  /** 人话原因（`''` 表示原样通过） */
  readonly reason: string;
}

/**
 * 把舞台矩形裁进"允许播放的盒子"。
 *
 * ⚠ 这里**没有 scaleFactor 参数，也不接收物理像素**。
 * 少一个参数就少一条"乘错缩放"的路径 —— 旧项目就是把 DIP 当物理喂进去，
 * 全屏后画面缩在左上角一小块。
 */
export function clampEmbedRect(input: EmbedClampInput): EmbedClampResult {
  const cw = Math.max(0, Math.round(input.contentWidth));
  const ch = Math.max(0, Math.round(input.contentHeight));

  // 全屏：整块内容区，别的一律不信（渲染层此时可能还没重新排版）
  if (input.fullscreen) {
    if (cw < MIN_SIDE || ch < MIN_SIDE) {
      return { rect: null, clamped: false, reason: '内容区尺寸无效' };
    }
    const want = input.rect;
    const exact = want.left === 0 && want.top === 0 && want.width === cw && want.height === ch;
    return { rect: dipRect(0, 0, cw, ch), clamped: !exact, reason: exact ? '' : '全屏强制铺满内容区' };
  }

  const minX = sidebarOf(input.sidebarWidth);
  const minY = typeof input.topbarHeight === 'number' && Number.isFinite(input.topbarHeight) && input.topbarHeight >= 0 && input.topbarHeight <= 200
    ? Math.round(input.topbarHeight)
    : CHROME_DIP.topbarH;
  const maxRight = cw - (input.railOpen ? CHROME_DIP.railW : 0);
  const maxBottom = ch - CHROME_DIP.bottomBarH;

  const r = input.rect;
  let left = Math.round(r.left);
  let top = Math.round(r.top);
  let width = Math.round(r.width);
  let height = Math.round(r.height);

  const reasons: string[] = [];
  let clamped = false;

  if (!Number.isFinite(left) || !Number.isFinite(top) || !Number.isFinite(width) || !Number.isFinite(height)) {
    return { rect: null, clamped: false, reason: '矩形含非法数值' };
  }

  if (left < minX) { left = minX; clamped = true; reasons.push(`left<${minX}`); }
  if (top < minY) { top = minY; clamped = true; reasons.push(`top<${minY}`); }

  if (left + width > maxRight) {
    width = maxRight - left;
    clamped = true;
    reasons.push(`right>${maxRight}`);
  }
  if (top + height > maxBottom) {
    height = maxBottom - top;
    clamped = true;
    reasons.push(`bottom>${maxBottom}`);
  }

  if (width < MIN_SIDE || height < MIN_SIDE) {
    return { rect: null, clamped, reason: (reasons.join(',') || '空间不足') };
  }
  return { rect: dipRect(left, top, width, height), clamped, reason: reasons.join(',') };
}

/**
 * 判断一个"量出来的"矩形是否可信。
 *
 * 用来挡另一种翻车：舞台 DOM 还没排版完成（`getBoundingClientRect()` 全 0 或
 * 等于整窗），却被当成真实舞台喂给 `setBounds` —— 于是视图铺在 `(0,0)` 整窗大小，
 * 盖住全部界面。
 */
export function isPlausibleStageRect(
  rect: DipRect,
  contentWidth: number,
  contentHeight: number,
): { ok: boolean; reason: string } {
  if (rect.width < MIN_SIDE || rect.height < MIN_SIDE) return { ok: false, reason: '舞台尺寸过小（还没排版完）' };
  if (rect.left < 0 || rect.top < 0) return { ok: false, reason: '舞台坐标越界（负值）' };
  // 等于/超过整窗：几乎一定是拿到了 body/#root 的矩形，不是舞台
  if (rect.left === 0 && rect.top === 0
    && rect.width >= contentWidth - 1 && rect.height >= contentHeight - 1) {
    return { ok: false, reason: '舞台矩形等于整窗（测量对象错了）' };
  }
  return { ok: true, reason: '' };
}

/** 诊断：当前允许播放的盒子（便于日志对照） */
export function allowedStageBox(
  contentWidth: number, contentHeight: number, railOpen: boolean, sidebarWidth?: number,
): { left: number; top: number; width: number; height: number } {
  const left = sidebarOf(sidebarWidth);
  const top = CHROME_DIP.topbarH;
  return {
    left,
    top,
    width: Math.max(0, contentWidth - left - (railOpen ? CHROME_DIP.railW : 0)),
    height: Math.max(0, contentHeight - top - CHROME_DIP.bottomBarH),
  };
}
