/**
 * **HUD 菜单锚点定位**（纯函数，可被单测穷举，不碰 DOM）。
 *
 * 背景（v3.6.0）：旧实现把菜单写死 `right: 18` —— 用户点底栏最左边的
 * 「倍速」，菜单却从最右边弹出来，手指要跨半个屏幕去够，非常反直觉。
 *
 * 现在主窗口把被点按钮的 `getBoundingClientRect()` 当 `anchorDip` 传过来，
 * HUD 按**按钮中心对齐**放菜单，并夹在舞台左右安全边界内。
 *
 * ⚠ 这里的数值全是 **DIP（CSS 像素）**，没有任何缩放换算 ——
 * `getBoundingClientRect()` 与 `window.innerWidth` 本来就是同一套坐标系。
 */

export interface MenuAnchor {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export interface MenuBox {
  /** 菜单左边距（DIP）；`null` 表示改用右侧贴边 */
  readonly left: number | null;
  /** 是否退回了右侧贴边（没有锚点） */
  readonly fallbackRight: boolean;
}

/** 菜单宽度估算值（DIP）。真实宽度由 CSS 的 min-width 决定，这里保守算。 */
export const MENU_EST_WIDTH = 220;
/** 舞台左右安全边距（DIP），菜单绝不贴到屏幕边缘 */
export const MENU_SAFE_PAD = 12;
/** 没有锚点时的右侧贴边距离（沿用旧行为的 18） */
export const MENU_FALLBACK_RIGHT = 18;

/**
 * 算菜单的横向位置。
 *
 * @param anchor 被点按钮的矩形；`null` / 宽度 ≤ 0 视为"没有锚点"
 * @param viewportWidth 舞台（HUD 窗口）宽度，DIP
 * @param menuWidth 菜单**实测**宽度（`offsetWidth`）。
 *   不传才退回 `MENU_EST_WIDTH` 估算 —— 真机踩过：画质菜单带缓存说明行，
 *   实际 232px，按 220 估算夹边会让菜单整体偏左，与按钮中心差 154px。
 */
export function menuLeftFor(
  anchor: MenuAnchor | null | undefined,
  viewportWidth: number,
  menuWidth?: number,
): MenuBox {
  const vw = Number(viewportWidth);
  if (!Number.isFinite(vw) || vw <= 0) return { left: null, fallbackRight: true };
  if (!anchor || !Number.isFinite(anchor.width) || anchor.width <= 0) {
    return { left: null, fallbackRight: true };
  }

  const w = Number.isFinite(Number(menuWidth)) && Number(menuWidth) > 0
    ? Number(menuWidth)
    : MENU_EST_WIDTH;

  const center = anchor.left + anchor.width / 2;
  let left = center - w / 2;

  /** 右边界：菜单整体不能越过 `vw - PAD` */
  const maxLeft = vw - w - MENU_SAFE_PAD;
  /**
   * 舞台比菜单还窄的极端情况（比如折叠侧栏 + 小窗）：
   * `maxLeft` 会小于 `MENU_SAFE_PAD`，此时直接取 `MENU_SAFE_PAD`，
   * 宁可右边被裁一点也不让左边跑到屏幕外。
   */
  if (maxLeft < MENU_SAFE_PAD) left = MENU_SAFE_PAD;
  else left = Math.max(MENU_SAFE_PAD, Math.min(left, maxLeft));

  return { left: Math.round(left), fallbackRight: false };
}

/**
 * 菜单的纵向位置：始终贴着舞台底部的控制条上方。
 *
 * 返回 `bottom`（距舞台底部的距离，DIP）。底栏 72 + 间距 12。
 * 抽成纯函数是为了让"改了底栏高度忘了改菜单"这种漂移能被单测抓住。
 */
export function menuBottomFor(bottomBarH: number, gap = 12): number {
  const h = Number(bottomBarH);
  if (!Number.isFinite(h) || h <= 0) return 84;
  return Math.round(h + gap);
}
