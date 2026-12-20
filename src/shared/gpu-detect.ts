/**
 * **补帧引擎能力（v4.6.7 精简版）**。
 *
 * v4.6.7 起产品只保留**纯 CPU 多核补帧**（VapourSynth + MVTools）。
 * 原文件里的显卡分档（`GpuTier`）、RIFE 探测、引擎自动路由、着色器决策
 * 全部删除 —— 那些代码服务的引擎已经不存在了。
 *
 * 现在只剩两件事：
 *  · `mciFilter`：VapourSynth 运行时缺失时的兜底 FFmpeg 滤镜串（不常用）；
 *  · `EngineKind`：界面/日志里描述"当前补帧走的是 CPU"。
 */

/** 补帧引擎标识（只剩 CPU 一条路；保留类型方便日志与界面统一措辞） */
export type FxEngineId = 'cpu-mvtools' | 'off';

export const ENGINE_LABELS = {
  'cpu-mvtools': 'CPU 多核补帧',
  off: '关闭',
} as const;

/** 是否会真的新增帧数 */
export function isRealInterpolation(engine: FxEngineId): boolean {
  return engine === 'cpu-mvtools';
}

/**
 * `minterpolate` 的**轻快参数串**（VapourSynth 运行时缺失时的兜底）。
 *
 * ```
 * mi_mode=mci    运动补偿插帧
 * mc_mode=obmc   重叠块补偿（aobmc 自适应版更贵）
 * me_mode=bilat  双向对称搜索
 * me=epzs        EPZS 快速搜索（默认 esa 是全搜索，慢一个数量级）
 * mb_size=16     宏块 16×16
 * scd=fdiff      场景切换检测，避免转场鬼影
 * ```
 *
 * 说明：单线程 `minterpolate` 在 1080P 只有十几帧，正常产品路径不会走到这里 ——
 * 只有 `libmvtools.dll` 缺失时才会用它兜底（不再出现"开了比不开还卡"的
 * 唯一办法是把运行时补全，而不是靠这个滤镜）。
 */
export function mciFilter(targetFps: number): string {
  const fps = Math.max(24, Math.min(120, Math.round(targetFps)));
  const parts = [
    `fps=${fps}`,
    'mi_mode=mci',
    'mc_mode=obmc',
    'me_mode=bilat',
    'me=epzs',
    'mb_size=16',
    'scd=fdiff',
  ];
  return `lavfi=[minterpolate=${parts.join(':')}]`;
}
