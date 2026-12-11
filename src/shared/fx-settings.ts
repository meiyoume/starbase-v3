/**
 * **画面增强 / 补帧配置 ↔ mpv 属性映射**（纯函数，零 I/O、零网络）。
 *
 * 为什么单独拆出来：这层是"用户点一下 → mpv 收到什么属性"的唯一真相，
 * 错了就是"开关点了没反应"。拆成纯函数后 `tests/fx-settings.test.ts`
 * 可以把每个档位的映射逐条钉死，不依赖真机。
 */
import {
  COLOR_STYLE_PARAMS,
  DEFAULT_FX_SETTINGS,
  FX_SCHEMA_VERSION,
  SCALE_KERNELS,
  SHARPEN_VALUE,
  type ColorStyle,
  type FxSettings,
  type ScaleQuality,
  type SharpenLevel,
  type SmoothMotionMode,
} from './types';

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
 * 人眼已经看不到抖动，而 `display-resample` + `interpolation` 仍会把
 * 每一帧重采样到显示器刷新率 —— 4K 60fps 在 165Hz 屏上等于每秒 165 次
 * 4K 全屏重采样，真机实测直接打爆显卡（3 秒丢 2839 帧）。
 * 所以 `container-fps >= 48` 时**无论开关如何都不插帧**。
 */
export const SMOOTH_MOTION_MAX_SOURCE_FPS = 48;

/** 该片源是否属于"已够滑、无需补帧"的高帧率片源 */
export function isHighFrameSource(sourceFps: number): boolean {
  return Number.isFinite(sourceFps) && sourceFps >= SMOOTH_MOTION_MAX_SOURCE_FPS;
}

/**
 * 把增强配置翻译成一组 `mpv` 属性。
 *
 * **每一项都对应一个真实存在的 mpv 属性**（不是装饰）：
 *  · 补帧：`video-sync` + `interpolation` + `tscale`
 *  · 锐化：`sharpen`（0 / 0.35 / 0.7 / 1.1）
 *  · 超分：`scale` / `cscale` / `dscale`
 *  · 去色带：`deband`
 *  · 色彩：`contrast` / `saturation`
 *  · HDR 防发灰：`tone-mapping` / `hdr-compute-peak` / `target-colorspace-hint`
 *
 * 返回的键名会原样进 `set_property`，所以**顺序无所谓**（mpv 逐条生效）。
 *
 * @param sourceFps 当前片源帧率（mpv `container-fps`），未知传 0。
 *   **≥ 48 时强制不插帧**（见 `SMOOTH_MOTION_MAX_SOURCE_FPS`）。
 */
export function fxToProps(fx: FxSettings, sourceFps = 0): Record<string, unknown> {
  const out: Record<string, unknown> = {};

  /* ---- ① 丝滑补帧 ---- */
  /**
   * ⚠ **高帧率片源强制跳过**（v3.5.1 真机阻塞级缺陷）。
   *
   * 用户播 `4K 60.0 fps` + `165Hz` 屏，开关在「开」：
   * `display-resample` + `interpolation` 会把 60fps 重采样到 165Hz，
   * 即每秒 165 次 4K 全屏混合 —— 显卡直接崩，实测丢 2839 帧，
   * 且完播时连"关掉开关"都卡不进去（IPC 管道被 video-reconfig 堵死）。
   *
   * 60fps 本来就不抖，补帧在这一档没有任何收益。所以：
   * `container-fps >= SMOOTH_MOTION_MAX_SOURCE_FPS` 时**一律走关闭分支**。
   */
  const wantSmooth = isSmoothOn(fx.smoothMotion) && !isHighFrameSource(sourceFps);
  /**
   * 4 档映射统一从 `SMOOTH_MOTION_PROPS` 取（单一真相源）。
   * 高帧率片源强制走 off 分支 —— 但**请求的档位保留**，界面照实显示
   * 「已是高帧率，无需补帧」，不会把用户的档位选择抹掉。
   */
  const mode = wantSmooth ? fx.smoothMotion : 'off';
  const sm = SMOOTH_MOTION_PROPS[mode];
  out['video-sync'] = sm.sync;
  out['interpolation'] = sm.interpolation;
  out['tscale'] = sm.tscale;
  /**
   * `tscale-clamp` 只有 `smooth` 档显式下发。
   *
   * mpv 默认 `tscale-clamp=0`（不钳制）—— 对 mitchell 来说钳制会让振铃更少、
   * 过渡更稳，正是"强力档"要的效果。其它档**不下发**，免得把用户/其它工具
   * 设过的值无意义地重置（Diff Apply 只看差异）。
   */
  if (sm.clamp !== undefined) out['tscale-clamp'] = sm.clamp;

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

  /* ---- ⑥ HDR 自动防发灰 ---- */
  /**
   * **v3.3.1：`target-colorspace-hint` 一律 `no`**。
   *
   * 这是「4K DV 片屏纯黑」的根因修复。旧配置在 `vo=gpu-next` + `gpu-api=d3d11`
   * 下把 `target-colorspace-hint` 设成 `yes`，等于要求系统按内容色彩空间
   * 切到 HDR 交换链；这台机器是 SDR 桌面，Windows 会给 D3D11 flip model
   * 挂一层硬件覆盖层承载 HDR 帧 —— 桌面合成看不到它，
   * **用户看到的就是纯黑**（`CopyFromScreen` 也是纯黑，不是抓不到，是真的没画）。
   *
   * 现在的口径：永远在 SDR 交换链里做 tone-mapping，
   * `hdrAuto` 只控制用哪条曲线：
   *  · 开：`bt.2446a`（高光/暗部折中最稳，DV 不发灰不死黑）
   *  · 关：mpv 默认 `spline`
   * 两种情况都 `hdr-compute-peak=no`（动态峰值在 SDR 输出上没有意义，
   * 只白烧 GPU，也是 v3.3.0 掉帧的帮手）。
   */
  if (fx.hdrAuto) {
    out['tone-mapping'] = 'bt.2446a';
  } else {
    out['tone-mapping'] = 'spline';
  }
  out['hdr-compute-peak'] = 'no';
  out['target-colorspace-hint'] = 'no';

  return out;
}

/** 热切换后要回读校验的属性名（真机验收用同一份清单） */
export const FX_VERIFY_PROPS: readonly string[] = [
  'video-sync', 'interpolation', 'tscale', 'sharpen',
  'scale', 'cscale', 'dscale', 'deband',
  'contrast', 'saturation', 'tone-mapping', 'hdr-compute-peak',
];

/** 帧率展示需要的属性（"片源 24fps → 显示 60fps · 丢帧 0"） */
export const FX_FPS_PROPS: readonly string[] = [
  'estimated-vf-fps', 'container-fps', 'display-fps', 'frame-drop-count', 'decoder-frame-drop-count',
];

/**
 * **补帧 4 档的 mpv 属性映射**（v3.7.0）。
 *
 * | 档位 | video-sync | interpolation | tscale | 额外 | 定位 |
 * |---|---|---|---|---|---|
 * | `off` | `audio` | `false` | `linear` | — | 原生直出，最省电 |
 * | `light` | `display-resample` | `true` | `linear` | — | 最轻，消除 3:2 抖动（4K 推荐） |
 * | `standard` | `display-resample` | `true` | `oversample` | — | mpv 官方影院推荐，清晰无振铃 |
 * | `smooth` | `display-resample` | `true` | `mitchell` | `tscale-clamp=0.0` | 过渡最顺滑（1080P 动画/剧集） |
 *
 * ⚠ `interpolation` **必须传 boolean**（v3.3.0 真机踩到）：传字符串 `'yes'`
 * 时 mpv 接受写入但回读恒为 `false`，表现就是"开关点了没反应"。
 *
 * ⚠ `tscale` 在补帧关时也**始终下发**：真机验收要逐项回读清单，缺项会误判。
 */
export const SMOOTH_MOTION_PROPS: Readonly<Record<SmoothMotionMode, {
  readonly sync: string;
  readonly interpolation: boolean;
  readonly tscale: string;
  readonly clamp?: number;
}>> = {
  off: { sync: 'audio', interpolation: false, tscale: 'linear' },
  light: { sync: 'display-resample', interpolation: true, tscale: 'linear' },
  standard: { sync: 'display-resample', interpolation: true, tscale: 'oversample' },
  smooth: { sync: 'display-resample', interpolation: true, tscale: 'mitchell', clamp: 0 },
};

/** 4 档的中文名（界面 + 日志 + 断言共用一份） */
export const SMOOTH_MOTION_LABELS: Readonly<Record<SmoothMotionMode, string>> = {
  off: '关闭',
  light: '柔和',
  standard: '标准',
  smooth: '强力',
};

/**
 * 4 档的效果/负载说明（HUD 副文案直接用）。
 *
 * 每一句都要说清"换来什么 / 付出什么" —— 用户选择档位时唯一关心的就是这两件事。
 */
export const SMOOTH_MOTION_HINTS: Readonly<Record<SmoothMotionMode, string>> = {
  off: '原生帧率直出，最省电',
  light: '最轻负载，抹平 3:2 抖动（4K 推荐）',
  standard: 'mpv 官方影院档，清晰无振铃',
  smooth: '过渡最顺滑，适合 1080P 动画/剧集',
};

/** 补帧是否属于"开着"（任何非 off 档） */
export function isSmoothOn(mode: SmoothMotionMode): boolean {
  return mode !== 'off';
}

/**
 * **丢帧熔断时的降档目标**（v3.7.0 智能逐级降档）。
 *
 * ```
 * smooth   → light     强力太贵，先退到最轻（真机 4K/高刷下这是唯一稳的档）
 * standard → off       标准也撑不住 → 直接关（中间没有更轻的"开"档了）
 * light    → off       最轻都不行 → 关
 * off      → null      已经关了，不再降
 * ```
 *
 * 中间不降 `standard`（smooth → standard 仍然可能打爆，等于多烧一轮 GPU）。
 */
export function nextSmoothDowngrade(mode: SmoothMotionMode): SmoothMotionMode | null {
  if (mode === 'smooth') return 'light';
  if (mode === 'standard' || mode === 'light') return 'off';
  return null;
}

/**
 * **补帧的目标刷新率**（写进 `display-fps-override`）。
 *
 * v3.3.0 的旧实现在这里硬锁 `max(48, fps×2)`：165Hz 屏 + 24fps 片
 * 得到 48Hz —— 48 不是 165 的约数，DWM 每 8 个刷新周期才凑齐一次，
 * 卡顿感比不补帧还明显。用户原话："别再硬锁 48Hz"。
 *
 * 现在的规则（按优先级）：
 *  ① 补帧关闭 → 返回 **0**（调用方据此把 `display-fps-override` 清成 0，
 *     mpv 跟随真实刷新率，不做任何覆盖）；
 *  ② 片源帧率未知 → 0（不覆盖）；
 *  ③ 真实刷新率已知，且是片源帧率的**整数倍** → 跟随真实刷新率（返回 0，
 *     因为"不覆盖"天然就等于跟随）；
 *  ④ 真实刷新率不是整数倍 → 取「真实刷新率 / N」里最接近源帧率整数倍、
 *     且 **能整除真实刷新率** 的那一档（165 → 55 = 165/3，24fps 在 55Hz 上
 *     2.29 倍、仍非整数，也不理想；所以真正可用的只有"能被整除且 ≥ 2×源"）；
 *  ⑤ 找不到可整除档 → 0（跟随真实刷新率，由 `tscale=linear` 吸收抖动）。
 *
 * 一句话：**只在能整除时才降刷新率，绝不锁一个非约数**。
 *
 * @param sourceFps 片源帧率（mpv `container-fps`）
 * @param smoothOn  补帧是否开启
 * @param displayFps 显示器真实刷新率（mpv `display-fps`），未知传 0
 * @returns 目标刷新率；0 表示"清掉 display-fps-override，跟随真实刷新率"
 */
export function smoothMotionTargetFps(sourceFps: number, smoothOn = true, displayFps = 0): number {
  /** ① 补帧关：绝不动刷新率 */
  if (!smoothOn) return 0;
  /** ② 片源帧率未知：不覆盖 */
  if (!Number.isFinite(sourceFps) || sourceFps < 10) return 0;
  const disp = Number.isFinite(displayFps) && displayFps >= 24 ? displayFps : 0;

  /**
   * ③/⑤ 没有真实刷新率可依据 → 不覆盖。
   * （v3.3.0 在这里凭空造了个 48，正是"非约数硬锁"的来源。）
   */
  if (disp <= 0) return 0;

  /**
   * ④ 在真实刷新率的整数分之一里找"最接近源帧率 2 倍"的档，
   * 且该档必须是源帧率的整数倍（否则补帧后仍有 3:2 抖动）。
   *
   * 165Hz / 24fps → 候选 165/1=165, 165/2=82.5, 165/3=55, 165/5=33, 165/11=15
   * 其中 55 不是 24 的整数倍、33 也不是 → 一个都不合格 → 返回 0（跟随 165Hz）。
   * 120Hz / 24fps → 120/1=120（5×24 ✓）→ 120 是 24 的整数倍，但它太贵；
   * 优先挑「≥ 2× 源帧率」的最小合格档 → 120 只有 2 档不合格时才会选它。
   * 60Hz / 24fps → 60 不是 24 的整数倍 → 0（跟随 60Hz，由 tscale 吸收）。
   */
  const minTarget = sourceFps * 2;
  let best = 0;
  for (let div = 1; div <= 6; div++) {
    const cand = disp / div;
    if (cand < minTarget) break;
    if (cand > 144) continue;
    /** 必须是源帧率的整数倍（容差 0.5%，覆盖 23.976 这类） */
    const ratio = cand / sourceFps;
    if (Math.abs(ratio - Math.round(ratio)) > 0.005) continue;
    if (best === 0 || cand < best) best = cand;
  }
  return best > 0 ? Math.round(best) : 0;
}

/**
 * 把上游 JSON（可能是任意脏数据）规整成合法 `FxSettings`。
 *
 * 每一个字段都过白名单：配置被手动改坏 / 未来版本删了某个档位时，
 * 回落到默认值而不是让 mpv 收到一个不认识的属性值（那会直接报错）。
 */
/**
 * **补帧档位规整 + 旧 `'on'` 兼容**（v3.7.0）。
 *
 * v3.7.0 之前盘上只有 `'on' | 'off'`；`'on'` 当年用的正是
 * `display-resample + interpolation + tscale=linear` —— 与新的 `'light'` 一模一样。
 * 所以映射到 `'light'` 语义完全等价，**不需要重置用户配置**。
 */
export function asSmoothMode(v: unknown): SmoothMotionMode {
  const s = typeof v === 'string' ? v : '';
  if (s === 'on') return 'light';
  if (s === 'light' || s === 'standard' || s === 'smooth' || s === 'off') return s;
  return DEFAULT_FX_SETTINGS.smoothMotion;
}

export function normalizeFx(raw: unknown): FxSettings {
  const o = (raw && typeof raw === 'object') ? raw as Record<string, unknown> : {};
  const pick = <T extends string>(v: unknown, allowed: readonly T[], dflt: T): T =>
    (typeof v === 'string' && (allowed as readonly string[]).includes(v) ? v as T : dflt);

  return {
    smoothMotion: asSmoothMode(o['smoothMotion']),
    sharpen: pick(o['sharpen'], ['off', 'light', 'standard', 'strong'] as const, DEFAULT_FX_SETTINGS.sharpen),
    scaleQuality: pick(o['scaleQuality'], ['eco', 'cinema', 'extreme'] as const, DEFAULT_FX_SETTINGS.scaleQuality),
    deband: typeof o['deband'] === 'boolean' ? o['deband'] : DEFAULT_FX_SETTINGS.deband,
    colorStyle: pick(o['colorStyle'], ['natural', 'vivid', 'warm'] as const, DEFAULT_FX_SETTINGS.colorStyle),
    hdrAuto: typeof o['hdrAuto'] === 'boolean' ? o['hdrAuto'] : DEFAULT_FX_SETTINGS.hdrAuto,
    schemaVersion: FX_SCHEMA_VERSION,
  };
}

/**
 * **读盘时的迁移入口**（v3.3.1）：带 schemaVersion 判定，老配置整份重置。
 *
 * 与 `normalizeFx` 的分工：
 *  · `normalizeFx` 只管"字段值合法不合法"，用于**运行时局部更新**（`patchFx`）；
 *  · `migrateFxFromDisk` 管**版本**，只有读 `fx-settings.json` 时用 ——
 *    因为只有那里才可能是 v3.3.0 留下的重载默认。
 */
export function migrateFxFromDisk(raw: unknown): { settings: FxSettings; migrated: boolean } {
  const o = (raw && typeof raw === 'object') ? raw as Record<string, unknown> : {};
  const v = Number(o['schemaVersion']);
  const version = Number.isFinite(v) && v > 0 ? v : 1;
  if (version >= FX_SCHEMA_VERSION) return { settings: normalizeFx(o), migrated: false };
  /**
   * 版本过低：整份重置。旧文件里 `smoothMotion:'on'` + `scaleQuality:'cinema'`
   * 是 v3.3.0 的出厂值（面板上线一版，实际没人改过），
   * 逐字段迁移无法区分"用户主动选的"和"坏默认"，重置最安全。
   */
  return { settings: DEFAULT_FX_SETTINGS, migrated: true };
}

/** 局部更新（只覆盖显式给出的字段，其余保持） */
export function patchFx(cur: FxSettings, patch: Partial<FxSettings>): FxSettings {
  return normalizeFx({ ...cur, ...patch });
}

/**
 * 帧率白话文本：`片源 24.0 fps → 显示 60.0 fps（补帧已开）· 丢帧 0`
 *
 * 数据来源是 mpv 的 `container-fps`（片源声明帧率）、`estimated-vf-fps`
 * （实际输出帧率）、`display-fps`（显示器刷新率）与 `frame-drop-count`。
 * 任何一项缺失都不编造，直接省略那一段。
 *
 * @param highFps 片源是否已属高帧率（≥48fps）。为 true 时**不说"补帧已开"** ——
 *   那种片源无论如何都不会插帧（见 `SMOOTH_MOTION_MAX_SOURCE_FPS`），
 *   如实写成「已是高帧率，无需补帧」，否则用户会以为开关坏了。
 */
export function describeFps(
  props: Readonly<Record<string, unknown>>,
  smoothOn: boolean,
  highFps = false,
): string {
  const num = (v: unknown): number => {
    const n = typeof v === 'number' ? v : Number(v);
    return Number.isFinite(n) ? n : NaN;
  };
  const src = num(props['container-fps']);
  const outFps = num(props['estimated-vf-fps']);
  const disp = num(props['display-fps']);
  const drops = num(props['frame-drop-count']);

  const parts: string[] = [];
  if (Number.isFinite(src) && src > 0) parts.push(`片源 ${src.toFixed(1)} fps`);
  /**
   * **"显示 x fps" 用显示器刷新率**（v3.3.0 真机修正）。
   *
   * 用户要的是"片源 24 → 显示 60"这个对照：`estimated-vf-fps` 在
   * 补帧开启时**仍报片源帧率**（24），读出来是"片源 24 · 显示 24"，
   * 完全看不出补帧起没起作用。真正表示目标刷新率的是
   * `display-fps`（真机回读 165.0）。只有它缺失时才退回输出帧率。
   */
  const shown = Number.isFinite(disp) && disp > 0
    ? disp
    : (Number.isFinite(outFps) && outFps > 0 ? outFps : NaN);
  if (Number.isFinite(shown) && shown > 0) parts.push(`显示 ${shown.toFixed(1)} fps`);
  if (parts.length) {
    /**
     * 高帧率片源单独一句：`（已是高帧率，无需补帧）`。
     * 这是用户能看到的"为什么我开了补帧却没生效"的答案。
     */
    if (highFps) parts.push('（已是高帧率，无需补帧）');
    else parts.push(smoothOn ? '（补帧已开）' : '（补帧已关）');
  }
  if (Number.isFinite(drops) && drops >= 0) parts.push(`丢帧 ${Math.round(drops)}`);

  return parts.length ? parts.join(' · ').replace(' · （', '（') : '';
}
