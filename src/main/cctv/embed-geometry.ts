/**
 * **内嵌视图几何护栏**（纯函数，可单测，不碰 Electron）。
 *
 * 为什么单独成模块：这是「侧边栏 / 顶栏 / 频道栏被 `WebContentsView` 物理盖住、
 * 点不到」那个线上事故的根因所在，必须能被 `npm test` 穷举，
 * 而不是只能靠真机截图看。
 *
 * 三条硬规则（全部是 **DIP 逻辑像素**，**任何地方都不许乘 scaleFactor**）：
 *   ① 窗口态 `left` 不得小于左侧导航栏宽度（76）；
 *   ② 窗口态 `top` 不得小于顶栏高度（56）；
 *   ③ 窗口态 `right` 不得侵入右侧频道栏（展开时 300，折叠后才可以）；
 *   ④ 窗口态 `bottom` 不得盖住底部控制条（52）。
 *
 * 只要测出来的矩形越界，就**在允许盒子里裁**，而不是"照单全收"——
 * 照单全收的后果就是视图压住导航、用户点不动。
 */

import { dipRect, type DipRect } from '../../shared/types';

/**
 * 主界面各区域尺寸（DIP）。**必须与 `src/renderer/styles.css` 的 CSS 变量一致**：
 *   `--sidebar-w: 72px` / `--topbar-h: 52px` / `--rail-w: 280px` / `--bottombar-h: 56px`
 *
 * 单测会比对这几处常量，改一处忘另一处会直接红。
 */
export const CHROME_DIP = {
  sidebarW: 72,
  topbarH: 52,
  railW: 280,
  bottomBarH: 56,
} as const;

/** 允许的最小可播区域（再小就没意义了，宁可先不摆视图） */
const MIN_SIDE = 2;

export interface EmbedClampInput {
  /** 渲染层量出来的舞台矩形（DIP，主窗口内容区坐标） */
  readonly rect: DipRect;
  /** 主窗口内容区尺寸（DIP）—— `mainWindow.getContentSize()`，不是 getBounds */
  readonly contentWidth: number;
  readonly contentHeight: number;
  /** 右侧频道栏是否展开（折叠后舞台才允许占满右半边） */
  readonly railOpen: boolean;
  readonly fullscreen: boolean;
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

  const minX = CHROME_DIP.sidebarW;
  const minY = CHROME_DIP.topbarH;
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
  contentWidth: number, contentHeight: number, railOpen: boolean,
): { left: number; top: number; width: number; height: number } {
  const left = CHROME_DIP.sidebarW;
  const top = CHROME_DIP.topbarH;
  return {
    left,
    top,
    width: Math.max(0, contentWidth - left - (railOpen ? CHROME_DIP.railW : 0)),
    height: Math.max(0, contentHeight - top - CHROME_DIP.bottomBarH),
  };
}
