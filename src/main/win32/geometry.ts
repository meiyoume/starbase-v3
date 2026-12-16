/**
 * **几何换算：DIP ↔ 物理像素**。
 *
 * 这两个单位的边界只在这里跨越，别的地方一律只拿已经换算好的值。
 * 旧项目就是因为"哪里都能顺手乘一下 scaleFactor"，最后全屏缩水查了整整一轮。
 *
 * 关键概念：
 *  · Electron 的 `screen.getDisplayMatching()` / `getBounds()` 给的是 **DIP**；
 *  · Win32 的 `SetWindowPos` / `DwmGetWindowAttribute` 要 **物理像素**；
 *  · 多屏时物理坐标**可以是负数**（左侧/上方副屏），换算不能假设 >= 0。
 */
import { type DipRect, type PhysicalRect, dipRect, physicalRect } from '../../shared/types';

export interface DisplayLike {
  /** Electron Display.id */
  readonly id: number;
  /** DIP 矩形（Electron 口径） */
  readonly bounds: { x: number; y: number; width: number; height: number };
  readonly scaleFactor: number;
}

/**
 * DIP 矩形（主窗口内容区坐标）→ 物理像素矩形（虚拟桌面坐标）。
 *
 * @param rect      主窗口内容区内的 DIP 矩形
 * @param winDip    主窗口在**屏幕**上的 DIP 位置（`win.getBounds()` 的 x/y）
 * @param scale     该显示器 scaleFactor
 */
export function dipToPhysical(rect: DipRect, winDip: { x: number; y: number }, scale: number): PhysicalRect {
  const s = Number.isFinite(scale) && scale > 0 ? scale : 1;
  // 先算"屏幕 DIP 坐标"，再整体乘缩放
  const screenX = winDip.x + rect.left;
  const screenY = winDip.y + rect.top;
  return physicalRect(
    Math.round(screenX * s),
    Math.round(screenY * s),
    Math.round(rect.width * s),
    Math.round(rect.height * s),
  );
}

/** 物理像素 → DIP（反向，验收脚本/诊断用） */
export function physicalToDip(rect: PhysicalRect, scale: number): DipRect {
  const s = Number.isFinite(scale) && scale > 0 ? scale : 1;
  return dipRect(rect.x / s, rect.y / s, rect.width / s, rect.height / s);
}

/** 消除 150%/125% DPI 下 1707*1.5=2560.5→2561 这类 1px 奇数舍入溢出（避免 DWM 钳回 2560 引发反复重摆） */
function snapEvenPhysical(px: number, scale: number): number {
  const r = Math.round(px);
  if (scale !== 1 && r > 100 && r % 2 === 1 && Math.abs(px - (r - 1)) <= 0.55) return r - 1;
  return r;
}

/** 显示器的物理矩形（整块屏，用于真全屏铺满） */
export function displayPhysical(d: DisplayLike): PhysicalRect {
  const s = Number.isFinite(d.scaleFactor) && d.scaleFactor > 0 ? d.scaleFactor : 1;
  return physicalRect(
    Math.round(d.bounds.x * s),
    Math.round(d.bounds.y * s),
    snapEvenPhysical(d.bounds.width * s, s),
    snapEvenPhysical(d.bounds.height * s, s),
  );
}

/**
 * 从一组显示器里找出"和给定 DIP 矩形重叠面积最大"的那块。
 * 全屏时用它决定铺满哪块屏（`screen.getDisplayMatching` 的纯函数版本，
 * 便于单测覆盖多屏负坐标的场景）。
 */
export function pickDisplayForDip<T extends DisplayLike>(rect: DipRect, displays: readonly T[]): T | null {
  if (!displays.length) return null;
  let best: T | null = null;
  let bestArea = 0;
  for (const d of displays) {
    const ox = Math.max(rect.left, d.bounds.x);
    const oy = Math.max(rect.top, d.bounds.y);
    const ox2 = Math.min(rect.left + rect.width, d.bounds.x + d.bounds.width);
    const oy2 = Math.min(rect.top + rect.height, d.bounds.y + d.bounds.height);
    const area = Math.max(0, ox2 - ox) * Math.max(0, oy2 - oy);
    if (area > bestArea) { bestArea = area; best = d; }
  }
  // 完全不相交也要给一块（默认主屏/第一块）—— 全屏不能因为算不出就不铺
  return best ?? (displays[0] as T);
}

/**
 * 从一组显示器里找出"和给定物理矩形重叠面积最大"的那块（混 DPI 多屏专用）。
 * 避免把物理像素坐标错传给只收 DIP 的 `screen.getDisplayNearestPoint`。
 */
export function pickDisplayForPhysical<T extends DisplayLike>(rect: PhysicalRect, displays: readonly T[]): T | null {
  if (!displays.length) return null;
  let best: T | null = null;
  let bestArea = 0;
  for (const d of displays) {
    const p = displayPhysical(d);
    const ox = Math.max(rect.x, p.x);
    const oy = Math.max(rect.y, p.y);
    const ox2 = Math.min(rect.x + rect.width, p.x + p.width);
    const oy2 = Math.min(rect.y + rect.height, p.y + p.height);
    const area = Math.max(0, ox2 - ox) * Math.max(0, oy2 - oy);
    if (area > bestArea) { bestArea = area; best = d; }
  }
  return best ?? (displays[0] as T);
}

/**
 * 全屏时视频区该铺到哪：**当前显示器的整块物理矩形**。
 * 注意这里不做"减去任务栏"之类的操作 —— 真全屏必须 100% 铺满，
 * 否则用户会看到一条黑边（旧项目报的"四周大黑边"就是这个）。
 */
export function fullscreenVideoPhysical(d: DisplayLike): PhysicalRect {
  return displayPhysical(d);
}
