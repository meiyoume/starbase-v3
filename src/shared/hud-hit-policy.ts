/**
 * **HUD 透明命中层点击策略**（v4.6.4）。
 *
 * 窗口态暂停时 `HudWindow` 会浮出并绘制居中「▶ 已暂停」浮层；旧实现只在全屏
 * 才启用命中转发的点击，导致窗口态点视频画面/居中按钮全被透明层吞掉。
 * 这里把"该不该转发单击/双击"抽成纯函数，便于单测锁定。
 */
export interface HudHitPolicyInput {
  /** 当前是否全屏 */
  readonly isFullscreen: boolean;
  /** 菜单是否展开（菜单展开时点击只用于关菜单） */
  readonly menuOpen: boolean;
  /** 窗口态居中缓冲/暂停浮层是否正在显示（此时 HUD 只在浮层期间可见） */
  readonly windowCenterOverlay: boolean;
}

export function shouldAllowHudHitClicks(input: HudHitPolicyInput): boolean {
  if (input.menuOpen) return false;
  return input.isFullscreen || input.windowCenterOverlay;
}
