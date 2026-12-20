/**
 * **HUD 离散字段比较**（v4.6.7，从 `Hud.tsx` 抽离）。
 *
 * ## 为什么需要它
 *
 * `evt:state` 是 4Hz 推上来的。旧实现每次都 `JSON.stringify` 一个 11 元数组
 * 来判"要不要重渲染"——一秒 4 次，切集时连发；`JSON.stringify` 会把每个 number
 * 都走一遍格式化，高频分配 + GC 抖动，实测在切集瞬间可见掉帧。
 *
 * 这里改成逐字段 `!==` 比较：命中即提前返回，命中率极高的稳态下零分配。
 *
 * ## 为什么单独一个文件
 *
 * `Hud.tsx` 有严格的行数上限（见 `tests/phase4-ui-store.test.ts`），
 * 这段逻辑虽然短，但配着注释就超了；抽出来也更方便单测。
 */

/** 参与"是否需要重渲染"判断的字段（顺序固定） */
export interface HudDiscrete {
  readonly playing: unknown;
  readonly paused: unknown;
  readonly ready: unknown;
  readonly fileLoaded: unknown;
  readonly pausedForCache: unknown;
  readonly durationSec: unknown;
  readonly volume: unknown;
  readonly muted: unknown;
  readonly speed: unknown;
  readonly width: unknown;
  readonly height: unknown;
}

/** 空白初值：任何真实状态都与它不同（等价于旧的 `key = ''`） */
export const EMPTY_DISCRETE: readonly unknown[] = [
  undefined, undefined, undefined, undefined, undefined, undefined,
  undefined, undefined, undefined, undefined, undefined,
];

/**
 * 从播放状态里抽出参与比较的 11 个字段。
 *
 * ⚠ 刻意**不含** `positionSec` / 时间戳：位置是 4Hz 连续变化的，
 * 把它算进"离散字段"会让 HUD 每秒重渲染 4 次（进度条已经用 DOM 直写绕过 React）。
 */
export function discreteOf(s: Partial<HudDiscrete> | null | undefined): readonly unknown[] {
  const v = s ?? {};
  return [
    v.playing, v.paused, v.ready, v.fileLoaded, v.pausedForCache,
    v.durationSec, v.volume, v.muted, v.speed, v.width, v.height,
  ];
}

/**
 * 两组离散字段是否完全一致。
 *
 * 长度不同一律视为"不一致"（防御性地处理旧版本存下来的短数组）。
 */
export function sameDiscrete(a: readonly unknown[], b: readonly unknown[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}
