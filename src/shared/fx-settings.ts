/**
 * **画面增强 / 补帧配置 ↔ mpv 属性映射**（纯函数，零 I/O、零网络）。
 *
 * 为什么单独拆出来：这层是"用户点一下 → mpv 收到什么属性"的唯一真相，
 * 错了就是"开关点了没反应"。拆成纯函数后单测可以把每个档位的映射逐条钉死。
 *
 * v3.8.0 起补帧不再只是 `interpolation` 重采样 —— 真补帧走
 * **mpv 内建 `minterpolate=mci`**（真运动补偿光流），`estimated-vf-fps`
 * 会真的上升。`adaptive` 档才是旧的时域重采样（+0 帧）。
 */
import {
  COLOR_STYLE_PARAMS,
  DEFAULT_FX_SETTINGS,
  FX_SCHEMA_VERSION,
  SCALE_KERNELS,
  SHARPEN_VALUE,
  type ColorStyle,
  type FxEngine,
  type FxSettings,
  type ScaleQuality,
  type SharpenLevel,
  type SmoothMotionMode,
} from './types';
import { type FxEngineId, type GpuTier, allowsCpuMci, isRealInterpolation, mciFilter, needsUhdDownscale, pickEngine } from './gpu-detect';

/** 档位 → 中文标签（界面直接用，避免两处各写一套） */
export const SHARPEN_LABELS: Readonly<Record<SharpenLevel, string>> = {
  off: '关闭',
  light: '轻度',
  standard: '标准',
  strong: '强烈',
};

export const SCALE_LABELS: Readonly<Record<ScaleQuality, string>> = {
  eco: '标准省电',
  cinema: '影院高清',
  extreme: '极致画质',
};

export const SCALE_HINTS: Readonly<Record<ScaleQuality, string>> = {
  eco: '低功耗笔记本适用，最省 GPU',
  cinema: '画质清晰又兼顾 4K 流畅（推荐）',
  extreme: '最强抗锯齿与边缘重建，GPU 占用最高',
};

export const COLOR_LABELS: Readonly<Record<ColorStyle, string>> = {
  natural: '原色',
  vivid: '鲜明通透',
  warm: '影院暖色',
};

/**
 * **高帧率片源阈值**（v3.5.1）。
 *
 * 补帧的唯一价值是把 24/25/30fps 电影/动画的 3:2 抖动抹平。
 * 片源本身就是 48fps 以上（50 / 60fps 的体育、动漫、高码流）时，
 * 人眼已经看不到抖动，而任何补帧都会白烧算力 —— 4K 60fps 在 165Hz 屏上
 * 实测直接打爆显卡（3 秒丢 2839 帧）。
 * 所以 `container-fps >= 48` 时**无论开关如何都不插帧**。
 */
export const SMOOTH_MOTION_MAX_SOURCE_FPS = 48;

/** 该片源是否属于"已够滑、无需补帧"的高帧率片源 */
export function isHighFrameSource(sourceFps: number): boolean {
  return Number.isFinite(sourceFps) && sourceFps >= SMOOTH_MOTION_MAX_SOURCE_FPS;
}

/**
 * **补帧档 → 目标帧率倍数**（v3.8.0）。
 *
 * · `cinema2x`  → 2.0（24→48）
 * · `fps60`     → 目标绝对 60fps（`60 / 24 = 2.5`，由 `targetFpsFor` 算）
 * · `adaptive`  → 0（走时域重采样，不插帧，返回 0 表示"非真补帧"）
 * · `off`       → 0
 */
export function targetFpsFor(mode: SmoothMotionMode, sourceFps: number): number {
  if (mode === 'off' || mode === 'adaptive') return 0;
  const src = Number.isFinite(sourceFps) && sourceFps > 0 ? sourceFps : 0;
  if (mode === 'cinema2x') {
    if (src <= 0) return 48;
    return Math.min(120, Math.round(src * 2));
  }
  /** fps60：直接对齐 60，但不超过源帧率的 3 倍（24→72 太夸张，24→60 正好） */
  if (src <= 0) return 60;
  const want = 60;
  const ratio = want / src;
  if (ratio > 3) return Math.round(src * 3);
  return want;
}

/**
 * **引擎自动路由 + 4K 硬保护**（纯函数，界面与主进程共用）。
 *
 * 输入：用户偏好、硬件分级、片源尺寸/帧率、**自上次开关后的新增丢帧**。
 * 输出：实际要用的引擎 id 与目标帧率、是否发生保护降级、以及一句人话原因。
 *
 * ⚠ **v3.8.1 三条硬规则（不再有"显卡光流"这种假档）**：
 *  ① **4K / 1440p 绝不挂 CPU `minterpolate`** —— 这不是性能调优，是硬性禁止
 *     （用户实测 RTX 4060 + 4K 纯 CPU 丢 64 帧并把 mpv IPC 堵死）。
 *     自动退 `gpu-smooth`（+0 帧，GPU 合成器做平滑，4K 零卡顿）。
 *  ② `cpu-mci` 只在 ≤1200p 且片源 < 48fps 时可用。
 *  ③ 有 RIFE 运行时（`assets/vs` 存在）+ 独显 → `rife`；否则不列出假选项。
 *
 * **丢帧只影响"熔断降档"，绝不拦截用户手动选择**（那个 bug 已删）。
 */
export const DROP_BUDGET = 30;

export interface EngineDecision {
  readonly engine: FxEngineId;
  readonly targetFps: number;
  /** 是否因为保护规则而降级（界面据此显示白话提示） */
  readonly downgraded: boolean;
  readonly reason: string;
}

export function decideEngine(opts: {
  readonly mode: SmoothMotionMode;
  readonly prefer: FxEngine;
  readonly tier: GpuTier;
  readonly sourceFps: number;
  readonly width: number;
  readonly height: number;
  /** 自上次开关补帧以来的**新增**丢帧（不是历史累计值） */
  readonly drops: number;
  /** `assets/vs`（VapourSynth + RIFE）运行时是否真的可用 */
  readonly hasRife?: boolean;
}): EngineDecision {
  const { mode, prefer, tier, sourceFps, width, height, drops } = opts;
  const hasRife = opts.hasRife === true;

  if (mode === 'off') {
    return { engine: 'off', targetFps: 0, downgraded: false, reason: '关闭' };
  }
  /** 高帧率片源：不动，如实说明 */
  if (isHighFrameSource(sourceFps)) {
    return { engine: 'off', targetFps: 0, downgraded: false, reason: '片源已是高帧率，无需补帧' };
  }

  /**
   * **4K / 1440p 硬保护**：任何"想真插帧"的档位都退 `gpu-smooth`。
   *
   * 只有 RIFE 例外（它是真 GPU Vulkan 计算，不是 CPU 光流）。
   */
  const uhd = needsUhdDownscale(width, height);
  if (uhd && !hasRife) {
    const wantReal = mode !== 'adaptive';
    return {
      engine: 'gpu-smooth',
      targetFps: 0,
      downgraded: wantReal,
      reason: '4K 片源不跑 CPU 软补帧（切 1080P 画质档可开启真 60 帧）',
    };
  }

  /** `adaptive`：按硬件挑，但 4K 已在上面拦掉 */
  if (mode === 'adaptive') {
    const base = pickEngine(tier, sourceFps, width, prefer, hasRife);
    if (!isRealInterpolation(base)) {
      return { engine: base === 'off' ? 'gpu-smooth' : base, targetFps: 0, downgraded: false, reason: '自适应 · 平滑' };
    }
    const fps = targetFpsFor(tier === 'discrete' ? 'fps60' : 'cinema2x', sourceFps);
    return { engine: base, targetFps: fps, downgraded: false, reason: '自适应' };
  }

  /** `cinema2x` / `fps60` */
  let engine = pickEngine(tier, sourceFps, width, prefer, hasRife);
  /** 用户偏好落到了不可用引擎上 → 如实退到能用的那个 */
  if (!isRealInterpolation(engine)) {
    return {
      engine: 'gpu-smooth',
      targetFps: 0,
      downgraded: true,
      reason: allowsCpuMci(width, height)
        ? '当前硬件无可用真补帧引擎，已切 GPU 防抖平滑（不新增帧数）'
        : '4K 片源不跑 CPU 软补帧（切 1080P 画质档可开启真 60 帧）',
    };
  }

  let mode2: SmoothMotionMode = mode;
  let downgraded = false;
  let reason = '正常';
  /** `fps60` + 核显 → 退 48fps（算力差一半）；RIFE/独显不降 */
  if (mode === 'fps60' && tier !== 'discrete' && engine === 'cpu-mci') {
    mode2 = 'cinema2x';
    downgraded = true;
    reason = '核显跑 60 帧吃力，已降为 2× 影院档（48fps）保流畅';
  }
  /**
   * **熔断**：只按"本次开关后的新增丢帧"判，且不改变用户的持久化选择
   * （由 `ipc.ts` 的 `tripFxBreaker` 负责同步落盘 + 通知界面）。
   */
  if (drops > DROP_BUDGET) {
    return {
      engine: 'gpu-smooth',
      targetFps: 0,
      downgraded: true,
      reason: `新增丢帧 ${Math.round(drops)} 已超阈值，自动切换 GPU 防抖平滑`,
    };
  }

  return { engine, targetFps: targetFpsFor(mode2, sourceFps), downgraded, reason };
}

/**
 * **拼装 `vf` 属性**（v3.8.1 关键函数）。
 *
 * `minterpolate` 通过 `vf` 下发，格式为 `lavfi=[...]`。返回 **null** 表示
 * 要清空 `vf`（`set_property vf ''`），否则返回完整串。
 *
 * **硬边界**：只有 `rife` / `cpu-mci` 会真的插帧，且 `cpu-mci` 在
 * 4K/1440p 上**直接返回 null**（第二道闸，防止任何调用方绕过 `decideEngine`）。
 * `gpu-smooth` 与 `off` 返回 null（走 `interpolation` 那条链路）。
 *
 * `rife` 需要 `assets/vs` 运行时；运行时不在时由 `decideEngine` 先降级，
 * 这里若仍收到 `rife` 会拼 VS 脚本路径（运行时缺失时 mpv 会报一条错并
 * 静默不插帧 —— 不会卡死，因为 `assets/vs` 不存在时根本不该走到这里）。
 */
export function vfFor(
  engine: FxEngineId,
  targetFps: number,
  width: number,
  height: number,
): string | null {
  if (!isRealInterpolation(engine)) return null;
  if (!Number.isFinite(targetFps) || targetFps < 24) return null;
  /** ⚠ 4K / 1440p 的硬闸：CPU 光流一律不许（防止绕过 decideEngine 的调用方） */
  if (engine === 'cpu-mci' && !allowsCpuMci(width, height)) return null;
  if (engine === 'rife') {
    /** 真 GPU AI 补帧：VS 脚本 + rife-ncnn-vulkan 模型，4K 走 uhd 半分辨率流场 */
    const uhd = needsUhdDownscale(width, height);
    return `vapoursynth=starbase_rife.vpy:rifeFps=${Math.round(targetFps)}:uhd=${uhd ? 1 : 0}`;
  }
  return mciFilter(targetFps);
}

/**
 * **GLSL 着色器列表**（v3.8.0）。
 *
 * 三组互不冲突的着色器，各自独立开关：
 *  · 锐化：CAS 三档（`cas-light/std/strong.glsl`）
 *  · 色彩：`warm-cinema.glsl`（只在 `warm` 档挂）
 *  · 通透：`clarity-upscale.glsl`（`cinema`/`extreme` 超分档挂）
 *
 * 返回的路径由调用方补绝对前缀（`assets/shaders/`）。
 * 顺序有意义：先锐化、再暖色、最后通透（通透要基于已锐化的细节做局部对比）。
 */
export function shaderFilesFor(fx: FxSettings): string[] {
  const out: string[] = [];
  if (fx.sharpen === 'light') out.push('cas-light.glsl');
  else if (fx.sharpen === 'standard') out.push('cas-std.glsl');
  else if (fx.sharpen === 'strong') out.push('cas-strong.glsl');
  if (fx.colorStyle === 'warm') out.push('warm-cinema.glsl');
  if (fx.scaleQuality === 'cinema' || fx.scaleQuality === 'extreme') out.push('clarity-upscale.glsl');
  return out;
}

/**
 * 把增强配置翻译成一组 `mpv` 属性。
 *
 * **每一项都对应一个真实存在的 mpv 属性**（不是装饰）：
 *  · 补帧：`vf`（真插帧）或 `video-sync`+`interpolation`（轻量重采样）
 *  · 锐化：`sharpen`（0 / 0.35 / 0.7 / 1.1）+ CAS 着色器
 *  · 超分：`scale` / `cscale` / `dscale` + clarity 着色器
 *  · 去色带：`deband`
 *  · 色彩：`contrast` / `saturation` / `gamma` + warm 着色器
 *  · HDR 防发灰：`tone-mapping` / `hdr-compute-peak` / `target-colorspace-hint`
 *  · 帧率浮标：`osd-msg1`（mpv 原生 OSD，随 `osd-level` 显示）
 *
 * @param sourceFps 当前片源帧率（mpv `container-fps`），未知传 0。
 * @param engine    实际生效的引擎（由 `decideEngine` 算出）
 * @param targetFps 目标帧率（0 = 非真补帧）
 * @param size      片源宽高（决定 uhd 降采样）
 * @param shaderDir 着色器绝对目录（null = 不挂 shader）
 */
export function fxToProps(
  fx: FxSettings,
  sourceFps = 0,
  engine: FxEngineId = 'off',
  targetFps = 0,
  size: { width: number; height: number } = { width: 0, height: 0 },
  shaderDir: string | null = null,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};

  /* ---- ① 补帧 ---- */
  const realInterp = isRealInterpolation(engine) && targetFps > 0 && !isHighFrameSource(sourceFps);
  if (realInterp) {
    /**
     * **真补帧**：`vf` 走 minterpolate，`video-sync` 必须留在 `audio`
     * 让 mpv 自己按帧数节流。⚠ 实测：`--fps=` 覆盖或
     * `--video-sync=display-resample` 与 minterpolate 同时存在会让 mpv
     * 起不来 / 大量丢帧（4K blend 档丢 169 帧），所以这里**两条都不设**。
     */
    const vf = vfFor(engine, targetFps, size.width, size.height);
    if (vf) {
      out['vf'] = vf;
      out['video-sync'] = 'audio';
      out['interpolation'] = false;
      out['tscale'] = 'linear';
    } else {
      /**
       * ⚠ **`vfFor` 拒了就必须退到平滑**（v3.8.1 第二道闸）。
       *
       * 4K 上 `vfFor('cpu-mci', ...)` 返回 null —— 若这里什么都不写，
       * mpv 会沿用**上一条片子的 mci 串**（`set_property` 只跳过没写的项），
       * 于是 4K 又跑上了 CPU 光流。必须显式退到 `gpu-smooth` 链路。
       */
      out['vf'] = '';
      out['video-sync'] = 'display-resample';
      out['interpolation'] = true;
      out['tscale'] = 'linear';
    }
  } else if (!isHighFrameSource(sourceFps) && (fx.smoothMotion === 'adaptive' || engine === 'gpu-smooth')) {
    /**
     * **GPU 防抖平滑**：mpv 原生时域重采样（+0 帧，如实标注）。
     * 由 GPU 合成器做帧混合/重复，4K 也零卡顿 —— 这是 4K 片源的默认档。
     * 旧名 `cpu-smooth` 是错的（它不跑 CPU 光流），v3.8.1 已更名。
     *
     * ⚠ 4K 时 **必须** 确保 `vf=''`：否则上一层 `vfFor` 若因历史配置
     * 残留了 mci 串，这里会被覆盖成空 —— 这是第二道保险。
     */
    out['vf'] = '';
    out['video-sync'] = 'display-resample';
    out['interpolation'] = true;
    out['tscale'] = 'linear';
  } else {
    /** 关闭：清掉 vf，回到原生直出 */
    out['vf'] = '';
    out['video-sync'] = 'audio';
    out['interpolation'] = false;
    out['tscale'] = 'linear';
  }

  /* ---- ② 清晰度锐化 ---- */
  out['sharpen'] = SHARPEN_VALUE[fx.sharpen];

  /* ---- ③ 超分 / 缩放器 ---- */
  const k = SCALE_KERNELS[fx.scaleQuality];
  out['scale'] = k.scale;
  out['cscale'] = k.cscale;
  out['dscale'] = k.dscale;

  /* ---- ④ 暗部去色带 ---- */
  out['deband'] = fx.deband ? 'yes' : 'no';

  /* ---- ⑤ 色彩风格 ---- */
  const c = COLOR_STYLE_PARAMS[fx.colorStyle];
  out['contrast'] = c.contrast;
  out['saturation'] = c.saturation;
  out['gamma'] = c.gamma;

  /* ---- ⑥ GLSL 着色器 ---- */
  /**
   * `glsl-shaders` 是**列表属性**，mpv 里用 `;` 或 `:` 分隔的字符串下发。
   * 清空用空串（不能省略 —— 省略就等于"保持不变"，切回原色时 shader 会留着）。
   */
  if (shaderDir) {
    const files = shaderFilesFor(fx);
    out['glsl-shaders'] = files.length
      ? files.map((f) => `${shaderDir}/${f}`).join(';')
      : '';
  }

  /* ---- ⑦ HDR 自动防发灰 ---- */
  /**
   * **`target-colorspace-hint` 一律 `no`**（v3.3.1）。
   *
   * 这是「4K DV 片屏纯黑」的根因修复。旧配置在 `vo=gpu-next` + `gpu-api=d3d11`
   * 下把 `target-colorspace-hint` 设成 `yes`，等于要求系统按内容色彩空间
   * 切到 HDR 交换链；这台机器是 SDR 桌面，Windows 会给 D3D11 flip model
   * 挂一层硬件覆盖层承载 HDR 帧 —— 桌面合成看不到它，
   * **用户看到的就是纯黑**（`CopyFromScreen` 也是纯黑，不是抓不到，是真的没画）。
   */
  out['tone-mapping'] = fx.hdrAuto ? 'bt.2446a' : 'spline';
  out['hdr-compute-peak'] = 'no';
  out['target-colorspace-hint'] = 'no';

  /* ---- ⑧ 左上角帧率浮标（v3.8.1 改小改精致） ---- */
  /**
   * `osd-msg1` 是 mpv 的第一条 OSD，但**它只在有消息时显示**。
   * 所以产品用主进程定时 `show-text` 刷新（内容由 `describeFps(compact)` 生成），
   * 这里只负责开关与样式。
   *
   * ⚠ **字号 26 → 13**（v3.8.1 用户实测）：26 号在 1080p 窗口上是一个
   * 半屏高的大黑底块，直接盖住画面左上角。13 号在 1080p 上约 14~16px 高，
   * 是一个不挡画面的小角标。
   * · `osd-scale-by-window=no`：mpv 默认会按窗口尺寸缩 OSD，
   *   4K 全屏时 13 号会被放大回 26 号 —— 关掉它才能保持同一视觉大小。
   * · 边框 1.0 + 半透明黑底，白字可读但不刺眼。
   *
   * 关掉时必须把 `osd-level` 归 0 —— 只清 msg1 不清 level，
   * mpv 会继续显示一个空的 OSD 框（真机上就是左上角一块灰底）。
   */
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
    out['osd-margin-y'] = 10;
  } else {
    /**
     * **关掉时必须把 `osd-msg1` 也写空**（v3.8.1 真机复现）。
     * 只写 `osd-level=0` 的话，属性层里上一次 `show-text` 的内容还在 ——
     * 验收/重启/再次开启时都会读到那条陈旧帧率（用户看到「关了又自己回来」）。
     */
    out['osd-level'] = 0;
    out['osd-msg1'] = '';
  }

  return out;
}

/** 热切换后要回读校验的属性名（真机验收用同一份清单） */
export const FX_VERIFY_PROPS: readonly string[] = [
  'vf', 'video-sync', 'interpolation', 'tscale', 'sharpen',
  'scale', 'cscale', 'dscale', 'deband',
  'contrast', 'saturation', 'gamma', 'tone-mapping', 'hdr-compute-peak',
  'glsl-shaders',
];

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
  fps60: '24 → 60 fps 真补帧，高刷电视级丝滑',
  adaptive: '4K/低配自动走零掉帧防抖平滑',
};

/** 补帧是否属于"开着"（任何非 off 档） */
export function isSmoothOn(mode: SmoothMotionMode): boolean {
  return mode !== 'off';
}

/**
 * **丢帧熔断时的降档目标**（v3.8.0 逐级降档）。
 *
 * ```
 * fps60    → cinema2x   60 帧太贵，先退 48（仍真补帧）
 * cinema2x → adaptive   48 也撑不住 → 退轻量防抖（+0 帧）
 * adaptive → off        轻量都丢帧 → 关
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
 * 真补帧（`vf=minterpolate`）时**不覆盖刷新率**（返回 0）：mpv 用
 * `video-sync=audio` 自己节流，改刷新率只会引入额外抖动。
 * 只有轻量防抖（`interpolation`）时才需要考虑刷新率整除。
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
 * **补帧档位规整 + 旧值兼容**（v3.8.0）。
 *
 * 旧盘上可能的取值，逐个映射到语义最接近的新档：
 * ```
 * on       → cinema2x   （最轻的真补帧，当年 interpolation 的语义）
 * light    → cinema2x   （旧"柔和"= 最轻）
 * standard → fps60      （旧"标准" = 影院 60）
 * smooth   → adaptive   （旧"强力" = 最重，交给自适应保护）
 * ```
 * **不重置用户配置**：用户主动选的档位语义被保留，只是换了更直观的命名。
 */
export function asSmoothMode(v: unknown): SmoothMotionMode {
  const s = typeof v === 'string' ? v : '';
  if (s === 'on' || s === 'light') return 'cinema2x';
  if (s === 'standard') return 'fps60';
  if (s === 'smooth') return 'adaptive';
  if (s === 'cinema2x' || s === 'fps60' || s === 'adaptive' || s === 'off') return s;
  return DEFAULT_FX_SETTINGS.smoothMotion;
}

/**
 * **引擎偏好规整 + 旧值平滑迁移**（v3.8.1）。
 *
 * ```
 * gpu-mci    → cpu-mci     它本来就是 CPU minterpolate，别再假称"显卡"
 * cpu-smooth → gpu-smooth  它本来就是 GPU 合成器做平滑，不是 CPU 光流
 * ```
 *
 * 迁移**不重置**其它设置（锐化/色彩保持原样）—— 用户只是被错误命名误导过。
 */
export function asEngine(v: unknown): FxEngine {
  const s = typeof v === 'string' ? v : '';
  if (s === 'gpu-mci') return 'cpu-mci';
  if (s === 'cpu-smooth') return 'gpu-smooth';
  if (s === 'auto' || s === 'rife' || s === 'cpu-mci' || s === 'gpu-smooth') return s;
  return DEFAULT_FX_SETTINGS.engine;
}

export function normalizeFx(raw: unknown): FxSettings {
  const o = (raw && typeof raw === 'object') ? raw as Record<string, unknown> : {};
  const pick = <T extends string>(v: unknown, allowed: readonly T[], dflt: T): T =>
    (typeof v === 'string' && (allowed as readonly string[]).includes(v) ? v as T : dflt);

  return {
    smoothMotion: asSmoothMode(o['smoothMotion']),
    engine: asEngine(o['engine']),
    sharpen: pick(o['sharpen'], ['off', 'light', 'standard', 'strong'] as const, DEFAULT_FX_SETTINGS.sharpen),
    scaleQuality: pick(o['scaleQuality'], ['eco', 'cinema', 'extreme'] as const, DEFAULT_FX_SETTINGS.scaleQuality),
    deband: typeof o['deband'] === 'boolean' ? o['deband'] : DEFAULT_FX_SETTINGS.deband,
    colorStyle: pick(o['colorStyle'], ['natural', 'vivid', 'warm'] as const, DEFAULT_FX_SETTINGS.colorStyle),
    hdrAuto: typeof o['hdrAuto'] === 'boolean' ? o['hdrAuto'] : DEFAULT_FX_SETTINGS.hdrAuto,
    fpsOsd: typeof o['fpsOsd'] === 'boolean' ? o['fpsOsd'] : DEFAULT_FX_SETTINGS.fpsOsd,
    schemaVersion: FX_SCHEMA_VERSION,
  };
}

/**
 * **读盘时的迁移入口**：带 schemaVersion 判定，老配置整份重置。
 *
 * 与 `normalizeFx` 的分工：
 *  · `normalizeFx` 只管"字段值合法不合法"，用于**运行时局部更新**（`patchFx`）；
 *  · `migrateFxFromDisk` 管**版本**，只有读 `fx-settings.json` 时用 ——
 *    因为只有那里才可能是老版本留下的重载默认。
 *
 * ⚠ v3.8.0 **保持 schemaVersion = 3**：`asSmoothMode` 已经把旧档位
 * 映射到新档，不需要重置（重置会把用户辛苦调的锐化/色彩一起清掉）。
 */
export function migrateFxFromDisk(raw: unknown): { settings: FxSettings; migrated: boolean } {
  const o = (raw && typeof raw === 'object') ? raw as Record<string, unknown> : {};
  const v = Number(o['schemaVersion']);
  const version = Number.isFinite(v) && v > 0 ? v : 1;
  if (version >= FX_SCHEMA_VERSION) return { settings: normalizeFx(o), migrated: false };
  return { settings: DEFAULT_FX_SETTINGS, migrated: true };
}

/** 局部更新（只覆盖显式给出的字段，其余保持） */
export function patchFx(cur: FxSettings, patch: Partial<FxSettings>): FxSettings {
  return normalizeFx({ ...cur, ...patch });
}

/**
 * **真实帧率白话文本**（v3.8.0 重写，彻底删掉"用显示器刷新率充数"）。
 *
 * 旧版把 `display-fps`（显示器 165Hz）当成"显示 165 fps"显示 —— 那是
 * 刷新率不是输出帧率，用户一眼看出是假的。现在只认
 * `container-fps`（片源）与 `estimated-vf-fps`（mpv 实际输出帧率）：
 *
 * ```
 * 关闭：      原片 24.0 fps → 输出 24.0 fps（+0 帧 · 未补帧）· 丢帧 0
 * 真补帧：    原片 24.0 fps → 补帧 60.0 fps（+35.8 帧 · CPU 光流）· 丢帧 1
 * 独显补帧：  原片 24.0 fps → 补帧 60.0 fps（+35.8 帧 · 显卡光流）· 丢帧 1
 * 轻量防抖：  原片 24.0 fps → 平滑抗抖动（+0 帧 · 轻量模式）· 丢帧 0
 * 高帧率源：  原片 60.0 fps（已是高帧率，无需补帧）· 丢帧 0
 * ```
 *
 * @param engineLabel 引擎中文名（如「CPU 光流」），`null` 表示未补帧
 * @param highFps     片源是否已属高帧率
 * @param layout      `compact` 用于左上角 OSD（`24 → 60 fps (+36 · CPU 光流)`）
 */
export function describeFps(
  props: Readonly<Record<string, unknown>>,
  engineLabel: string | null,
  highFps = false,
  layout: 'full' | 'compact' = 'full',
  engineId: FxEngineId = 'off',
): string {
  const num = (v: unknown): number => {
    const n = typeof v === 'number' ? v : Number(v);
    return Number.isFinite(n) ? n : NaN;
  };
  const src = num(props['container-fps']);
  const outFps = num(props['estimated-vf-fps']);
  const drops = num(props['frame-drop-count']);

  const hasSrc = Number.isFinite(src) && src > 0;
  const hasOut = Number.isFinite(outFps) && outFps > 0;
  /**
   * **帧率采样缺失 ≠ 没补帧**（v3.8.0 真机）。
   *
   * 片尾 / 停在尾帧 / 刚切档的那几百毫秒里，mpv 的 `estimated-vf-fps`
   * 是 `unavailable`。旧文案直接落到"平滑 (+0)"，等于把真补帧说成轻量防抖
   * —— 对用户是假信息。这里按**引擎是不是真插帧器**分支：
   * 真插帧就说"补帧中（帧率待采样）"，轻量才说 +0。
   */
  const realEngine = isRealInterpolation(engineId);

  /**
   * ---- compact：左上角 OSD（v3.8.1 极简三态） ----
   *
   * 用户明确要求只留最核心的数字与状态，**不带引擎名**（13 号字放不下）：
   * ```
   * 未补帧：      24 fps
   * 真补帧生效：  24 → 60 fps (+36)
   * 轻量防抖：    24 fps · 防抖
   * 高帧率源：    60 fps · 高帧率
   * ```
   */
  if (layout === 'compact') {
    if (!hasSrc) return '';
    const s = src.toFixed(0);
    if (highFps) return `${s} fps · 高帧率`;
    if (hasOut && Math.abs(outFps - src) >= 2) {
      const d = outFps - src;
      return `${s} → ${outFps.toFixed(0)} fps (+${d.toFixed(0)})`;
    }
    /** 真插帧引擎但这一刻量不到输出帧率 → 只说"补帧中"，不编数字 */
    if (realEngine) return `${s} fps · 补帧中`;
    if (engineId === 'gpu-smooth') return `${s} fps · 防抖`;
    return `${s} fps`;
  }

  /** ---- full：面板状态行 ---- */
  const parts: string[] = [];
  if (hasSrc) parts.push(`原片 ${src.toFixed(1)} fps`);
  if (highFps) {
    parts.push('（已是高帧率，无需补帧）');
  } else if (hasOut && Math.abs(outFps - src) >= 2) {
    const d = outFps - src;
    parts.push(`→ 补帧 ${outFps.toFixed(1)} fps（+${d.toFixed(1)} 帧${engineLabel ? ' · ' + engineLabel : ''}）`);
  } else if (realEngine) {
    /** 真插帧引擎但这一刻量不到输出帧率：如实说"在补帧，帧率待采样" */
    parts.push(`→ 补帧中（帧率待采样${engineLabel ? ' · ' + engineLabel : ''}）`);
  } else if (engineLabel) {
    /** 有引擎但确认 +0 帧 → 平滑模式，如实说（不新增帧数） */
    parts.push(`→ 防抖平滑（+0 帧 · ${engineLabel}）`);
  } else if (hasOut) {
    parts.push(`→ 输出 ${outFps.toFixed(1)} fps（+0 帧 · 未补帧）`);
  }
  if (Number.isFinite(drops) && drops >= 0) parts.push(`丢帧 ${Math.round(drops)}`);

  return parts.join(' · ').replace(' · （', '（');
}
