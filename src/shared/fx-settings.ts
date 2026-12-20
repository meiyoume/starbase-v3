/**
 * **补帧配置 ↔ mpv 属性映射**（纯函数，零 I/O、零网络）。
 *
 * v4.6.7 起产品只有一条补帧链路：**纯 CPU 多核 MVTools**
 * （VapourSynth `mv.Super` + `mv.Analyse` + `mv.FlowFPS`）。
 *
 * 已彻底移除：显卡 AI 补帧（RIFE）、GLSL 着色器（锐化/暖色/通透）、
 * 缩放器档位、去色带、色彩风格、HDR 映射开关。
 * 因此本文件只剩三件事：
 *  1. 片源尺寸/帧率 → 目标帧率（`targetFpsFor`）；
 *  2. 目标帧率 → `vf` 串（`vfFor`）；
 *  3. 补帧开关 → mpv 属性集合（`fxToProps`）。
 */

import { DEFAULT_FX_SETTINGS, FX_SCHEMA_VERSION, type FxSettings, type SmoothMotionMode } from './types';

/**
 * **高帧率片源阈值**（v3.5.1）。
 *
 * 补帧的唯一价值是把 24/25/30fps 电影/动画的 3:2 抖动抹平。
 * 片源本身就是 48fps 以上（50 / 60fps 的体育、动漫、高码流）时，
 * 人眼已经看不到抖动，任何补帧都是白烧 CPU —— 所以 `container-fps >= 48`
 * 时**无论开关如何都不插帧**。
 */
export const SMOOTH_MOTION_MAX_SOURCE_FPS = 48;

/** 该片源是否属于"已够滑、无需补帧"的高帧率片源 */
export function isHighFrameSource(sourceFps: number): boolean {
  return Number.isFinite(sourceFps) && sourceFps >= SMOOTH_MOTION_MAX_SOURCE_FPS;
}

/**
 * **补帧档 → 目标帧率**（纯 CPU 链路）。
 *
 * · `cinema2x`  → 2.0 倍（24→48）
 * · `fps60`     → 目标绝对 60fps（但不超过源帧率 3 倍）
 * · `adaptive`  → 0（由调用方按片源尺寸挑档）
 * · `off`       → 0
 */
export function targetFpsFor(mode: SmoothMotionMode, sourceFps: number): number {
  if (mode === 'off' || mode === 'adaptive') return 0;
  const src = Number.isFinite(sourceFps) && sourceFps > 0 ? sourceFps : 0;
  if (mode === 'cinema2x') {
    if (src <= 0) return 48;
    return Math.min(120, Math.round(src * 2));
  }
  if (src <= 0) return 60;
  const want = 60;
  const ratio = want / src;
  if (ratio > 3) return Math.round(src * 3);
  return want;
}

/** **4K / 高分辨率判定**：宽 ≥ 2560 或高 ≥ 1440 */
export function needsUhdDownscale(width: number, height: number): boolean {
  const w = Number.isFinite(width) ? width : 0;
  const h = Number.isFinite(height) ? height : 0;
  return w >= 2560 || h >= 1440;
}

/** 4K 锁 2× 的白话原因（界面状态卡与日志共用） */
export const UHD_LOCK_REASON = '4K 片源锁定 2× 影院档（48fps）：4K 跑 60 帧负载过高，切 1080P 画质可开 60 帧';

export interface EngineDecision {
  /** 是否真的插帧（目标帧率 > 0） */
  readonly smooth: boolean;
  readonly targetFps: number;
  readonly downgraded: boolean;
  readonly reason: string;
}

/**
 * **补帧决策**（纯函数，界面与主进程共用）。
 *
 * 规则（v4.6.7 起没有 GPU 分档，只剩片源条件）：
 *  ① 关闭 → 不插帧；
 *  ② 片源已是高帧率 → 不插帧，如实说明；
 *  ③ `adaptive`：1080P 级 2×，4K 锁 2×（不追 60）；
 *  ④ `cinema2x` / `fps60`：4K 上 `fps60` 自动锁 48 并说明原因；
 *  ⑤ 运行时缺失（`libmvtools.dll` 不在）→ 不插帧，提示运行时缺失。
 */
export function decideEngine(opts: {
  readonly mode: SmoothMotionMode;
  readonly sourceFps: number;
  readonly width: number;
  readonly height: number;
  /** `assets/vs`（VapourSynth + libmvtools）运行时是否真的可用 */
  readonly hasVs?: boolean;
}): EngineDecision {
  const { mode, sourceFps, width, height } = opts;
  const hasVs = opts.hasVs === true;

  if (mode === 'off') return { smooth: false, targetFps: 0, downgraded: false, reason: '关闭' };
  if (isHighFrameSource(sourceFps)) {
    return { smooth: false, targetFps: 0, downgraded: false, reason: '片源已是高帧率，无需补帧' };
  }
  if (!hasVs) {
    return {
      smooth: false,
      targetFps: 0,
      downgraded: true,
      reason: 'CPU 补帧运行时缺失（libmvtools.dll 不在安装目录），暂时无法补帧',
    };
  }

  const uhd = needsUhdDownscale(width, height);
  if (mode === 'adaptive') {
    /** 自适应：4K 锁 2×，1080P 级也走 2×（CPU 稳态），不追 60 */
    const fps = targetFpsFor('cinema2x', sourceFps);
    return { smooth: fps > 0, targetFps: fps, downgraded: false, reason: '自适应 · CPU 2×' };
  }

  const raw = targetFpsFor(mode, sourceFps);
  if (uhd && raw > 48) {
    return { smooth: true, targetFps: 48, downgraded: true, reason: UHD_LOCK_REASON };
  }
  return { smooth: raw > 0, targetFps: raw, downgraded: false, reason: '正常' };
}

/**
 * **拼装 `vf` 属性**。
 *
 * 返回 **null** 表示要清空 `vf`（`set_property vf ''`），否则返回完整串。
 *
 * 目标帧率写进脚本名（`starbase_mvtools_60.vpy`）——
 * mpv 只在 `vf` 字符串变化时重建滤镜链，只改旁挂配置不会生效。
 * `buffered-frames=8:concurrent-frames=4` 是 VapourSynth 滤镜自己的选项
 * （不是自定义 key），8/4 让多核并行一直有活干。
 */
export function vfFor(
  smooth: boolean,
  targetFps: number,
  opts: { readonly hasVs?: boolean } = {},
): string | null {
  if (!smooth) return null;
  if (!Number.isFinite(targetFps) || targetFps < 24) return null;
  if (opts.hasVs !== true) return null;
  return `vapoursynth=starbase_mvtools_${Math.round(targetFps)}.vpy:buffered-frames=8:concurrent-frames=4`;
}

/**
 * 把补帧配置翻译成一组 `mpv` 属性。
 *
 * 只碰四个属性：`vf` / `video-sync` / `interpolation` / `tscale`。
 */
export function fxToProps(
  fx: FxSettings,
  sourceFps = 0,
  decision: EngineDecision = { smooth: false, targetFps: 0, downgraded: false, reason: '' },
  runtime: { readonly hasVs?: boolean } = {},
): Record<string, unknown> {
  const out: Record<string, unknown> = {};

  const realInterp = decision.smooth && decision.targetFps > 0 && !isHighFrameSource(sourceFps);
  if (realInterp) {
    const vf = vfFor(true, decision.targetFps, runtime);
    if (vf) {
      /**
       * **真补帧**：`video-sync` 必须留在 `audio` 让 mpv 按音频节流。
       * ⚠ 实测：`--fps=` 覆盖或 `display-resample` 与插帧同时存在会让
       * mpv 起不来 / 大量丢帧，所以这里两条都不设。
       */
      out['vf'] = vf;
      out['video-sync'] = 'audio';
      out['interpolation'] = false;
      out['tscale'] = 'linear';
      return out;
    }
  }

  /**
   * 关闭或运行时不可用：清空 `vf`，原生直出。
   *
   * ⚠ 必须显式写 `vf: ''` —— `set_property` 会跳过没写的项，
   * 不写就会沿用上一条片子的滤镜串。
   */
  out['vf'] = '';
  out['video-sync'] = 'audio';
  out['interpolation'] = false;
  out['tscale'] = 'linear';

  /* 帧率浮标 */
  if (fx.fpsOsd) {
    out['osd-level'] = 1;
    out['osd-duration'] = 0;
    out['osd-align-x'] = 'left';
    out['osd-align-y'] = 'top';
    out['osd-font-size'] = 13;
    out['osd-scale-by-window'] = 'no';
    out['osd-color'] = '#E6FFFFFF';
    out['osd-border-size'] = 1.0;
    out['osd-border-color'] = '#99000000';
    out['osd-margin-x'] = 12;
    out['osd-margin-y'] = 46;
  } else {
    out['osd-level'] = 0;
    out['osd-msg1'] = '';
  }

  return out;
}

/** 热切换后要回读校验的属性名（真机验收用同一份清单） */
export const FX_VERIFY_PROPS: readonly string[] = ['vf', 'video-sync', 'interpolation', 'tscale'];

/** 帧率展示需要的属性（"原片 24fps → 补帧 60fps (+36) · 丢帧 0"） */
export const FX_FPS_PROPS: readonly string[] = [
  'estimated-vf-fps', 'container-fps', 'frame-drop-count', 'decoder-frame-drop-count',
];

/** 4 档中文名（界面 + 日志 + 断言共用一份） */
export const SMOOTH_MOTION_LABELS: Readonly<Record<SmoothMotionMode, string>> = {
  off: '关闭',
  cinema2x: '2× 影院',
  fps60: '60 帧',
  adaptive: '流畅自适应',
};

/** 4 档的效果/负载说明 */
export const SMOOTH_MOTION_HINTS: Readonly<Record<SmoothMotionMode, string>> = {
  off: '原片直出，最省电',
  cinema2x: '24 → 48 fps 真补帧，均衡省资源',
  fps60: '24 → 60 fps 真补帧，高刷屏级丝滑',
  adaptive: '按片源自动挑档，4K 锁 2× 保流畅',
};

/** 补帧是否属于"开着"（任何非 off 档） */
export function isSmoothOn(mode: SmoothMotionMode): boolean {
  return mode !== 'off';
}

/**
 * **丢帧熔断时的降档目标**（逐级降档）。
 *
 * ```
 * fps60    → cinema2x   60 帧太贵，先退 48（仍真补帧）
 * cinema2x → adaptive   48 也撑不住 → 退自适应
 * adaptive → off        连自适应都丢帧 → 关
 * off      → null       已经关了
 * ```
 */
export function nextSmoothDowngrade(mode: SmoothMotionMode): SmoothMotionMode | null {
  if (mode === 'fps60') return 'cinema2x';
  if (mode === 'cinema2x') return 'adaptive';
  if (mode === 'adaptive') return 'off';
  return null;
}

/**
 * **补帧的目标刷新率**（写进 `display-fps-override`）。
 *
 * 真补帧（`vf=vapoursynth`）时**不覆盖刷新率**（返回 0）：mpv 用
 * `video-sync=audio` 自己节流，改刷新率只会引入额外抖动。
 */
export function smoothMotionTargetFps(sourceFps: number, smoothOn = true, displayFps = 0): number {
  if (!smoothOn) return 0;
  if (!Number.isFinite(sourceFps) || sourceFps < 10) return 0;
  const disp = Number.isFinite(displayFps) && displayFps >= 24 ? displayFps : 0;
  if (disp <= 0) return 0;
  const minTarget = sourceFps * 2;
  let best = 0;
  for (let div = 1; div <= 6; div++) {
    const cand = disp / div;
    if (cand < minTarget) break;
    if (cand > 144) continue;
    const ratio = cand / sourceFps;
    if (Math.abs(ratio - Math.round(ratio)) > 0.005) continue;
    if (best === 0 || cand < best) best = cand;
  }
  return best > 0 ? Math.round(best) : 0;
}

/**
 * **补帧档位规整 + 旧值兼容**。
 *
 * 旧盘上可能的取值，逐个映射到语义最接近的新档：
 * ```
 * on       → cinema2x
 * light    → cinema2x
 * standard → fps60
 * smooth   → adaptive
 * ```
 */
export function asSmoothMode(v: unknown): SmoothMotionMode {
  const s = typeof v === 'string' ? v : '';
  if (s === 'on' || s === 'light') return 'cinema2x';
  if (s === 'standard') return 'fps60';
  if (s === 'smooth') return 'adaptive';
  if (s === 'cinema2x' || s === 'fps60' || s === 'adaptive' || s === 'off') return s;
  return DEFAULT_FX_SETTINGS.smoothMotion;
}

export function normalizeFx(raw: unknown): FxSettings {
  const o = (raw && typeof raw === 'object') ? raw as Record<string, unknown> : {};
  return {
    smoothMotion: asSmoothMode(o['smoothMotion']),
    fpsOsd: typeof o['fpsOsd'] === 'boolean' ? o['fpsOsd'] : DEFAULT_FX_SETTINGS.fpsOsd,
    schemaVersion: FX_SCHEMA_VERSION,
  };
}

/**
 * **读盘时的迁移入口**：带 schemaVersion 判定。
 *
 * 版本低于当前值时**保留补帧档位与帧率浮标**（用户的选择不该被重置），
 * 其余已删除的字段直接丢弃 —— 这正是 v5 → v6 的迁移语义。
 */
export function migrateFxFromDisk(raw: unknown): { settings: FxSettings; migrated: boolean } {
  const o = (raw && typeof raw === 'object') ? raw as Record<string, unknown> : {};
  const v = Number(o['schemaVersion']);
  const version = Number.isFinite(v) && v > 0 ? v : 1;
  const settings = normalizeFx(o);
  return { settings, migrated: version < FX_SCHEMA_VERSION };
}

/** 局部更新（只覆盖显式给出的字段，其余保持） */
export function patchFx(cur: FxSettings, patch: Partial<FxSettings>): FxSettings {
  return normalizeFx({ ...cur, ...patch });
}

/** `1.25` 这类速度去掉多余的 0 */
function fmt(v: number): string {
  return v.toFixed(1);
}

/**
 * **真实帧率白话文本**（只认片源与 mpv 实际输出帧率，绝不拿刷新率充数）。
 *
 * ```
 * 关闭：      原片 24.0 fps → 输出 24.0 fps（+0 帧 · 未补帧）· 丢帧 0
 * 真补帧：    原片 24.0 fps → 补帧 60.0 fps（+35.8 帧 · CPU 补帧）· 丢帧 1
 * 高帧率源：  原片 60.0 fps（已是高帧率，无需补帧）· 丢帧 0
 * ```
 */
export function describeFps(
  props: Readonly<Record<string, unknown>>,
  smoothOn = false,
  highFps = false,
  layout: 'full' | 'compact' = 'full',
): string {
  const num = (v: unknown): number => {
    const n = typeof v === 'number' ? v : Number(v);
    return Number.isFinite(n) ? n : NaN;
  };
  const src = num(props['container-fps']);
  const outFps = num(props['estimated-vf-fps']);
  /**
   * **丢帧口径统一取"本次新增"**：`frame-drop-count` 是 mpv 整个进程
   * 生命周期的累计值，主进程会算好增量并用 `droppedFrames` 字段塞进 props。
   */
  const dropsRaw = props['droppedFrames'];
  const drops = num(dropsRaw !== undefined ? dropsRaw : props['frame-drop-count']);
  /** **实时有效帧率**：主进程按 500ms 丢帧速率算出来塞进 `real-fps` */
  const realRaw = num(props['real-fps']);
  const hasReal = Number.isFinite(realRaw) && realRaw > 0;
  const paused = props['pause'] === true || String(props['pause']) === 'true';
  const effFps = hasReal ? realRaw : outFps;

  const hasSrc = Number.isFinite(src) && src > 0;
  const hasOut = Number.isFinite(effFps) && effFps > 0;
  const realEngine = smoothOn;

  if (layout === 'compact') {
    if (paused && hasSrc) return `实${(hasReal ? realRaw : src).toFixed(1)} fps · 暂停`;
    if (!hasSrc) return '';
    const s = src.toFixed(0);
    if (hasReal) {
      const d = effFps - src;
      const dropTxt = Number.isFinite(drops) ? ` · 丢${Math.round(drops)}` : '';
      if (d >= 2) return `${s} → 实${effFps.toFixed(1)} fps (+${d.toFixed(0)}${dropTxt})`;
      return `实${effFps.toFixed(1)} fps${dropTxt}`;
    }
    if (highFps) return `${s} fps · 高帧率`;
    if (hasOut && Math.abs(effFps - src) >= 2) {
      const d = effFps - src;
      return `${s} → ${effFps.toFixed(0)} fps (+${d.toFixed(0)})`;
    }
    if (realEngine) return `${s} fps · 补帧中`;
    return `${s} fps`;
  }

  const parts: string[] = [];
  if (paused && hasSrc) return `原片 ${fmt(src)} fps · 已暂停`;
  if (hasSrc) parts.push(`原片 ${fmt(src)} fps`);
  if (highFps) {
    parts.push('（已是高帧率，无需补帧）');
  } else if (hasOut && Math.abs(effFps - src) >= 2) {
    const d = effFps - src;
    const label = hasReal ? '实' : '补帧';
    parts.push(`→ ${label} ${fmt(effFps)} fps（+${fmt(d)} 帧${realEngine ? ' · CPU 补帧' : ''}）`);
  } else if (hasReal) {
    parts.push(`→ 实 ${fmt(effFps)} fps（+0 帧${realEngine ? ' · CPU 补帧' : ''}）`);
  } else if (realEngine) {
    parts.push('→ 补帧中（帧率待采样 · CPU 补帧）');
  } else if (hasOut) {
    parts.push(`→ 输出 ${fmt(effFps)} fps（+0 帧 · 未补帧）`);
  }
  if (Number.isFinite(drops) && drops >= 0) parts.push(`丢帧 ${Math.round(drops)}`);

  return parts.join(' · ').replace(' · （', '（');
}
