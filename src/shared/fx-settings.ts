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
 */
export function fxToProps(fx: FxSettings): Record<string, unknown> {
  const out: Record<string, unknown> = {};

  /* ---- ① 丝滑补帧 ---- */
  if (fx.smoothMotion === 'on') {
    /**
     * `display-resample` + `interpolation` + `tscale=oversample`：
     * 24fps → 显示刷新率的重采样，消除 3:2 抖动。
     * `tscale=oversample` 是 mpv 官方推荐的"低成本、无振铃"选择。
     *
     * ⚠ `interpolation` **必须传 boolean**（v3.3.0 真机踩到）：
     * 传字符串 `'yes'` 时 mpv 的 `set_property` 被接受但回读恒为 `false`；
     * 真机表现就是"开关点了没反应"。
     *
     * ⚠ **不能真的补到 165Hz**：4K HEVC 插帧到 165fps 意味着 GPU 每秒
     * 渲染 165 张 4K 帧 —— 这台机器扛不住，真机 8 秒丢 4~18 帧。
     * 补帧的正确目标是**源帧率的整数倍**（24 → 48），既消除 3:2 抖动，
     * GPU 负载又只有 2 倍。倍数由 `smoothMotionTargetFps()` 在起播后
     * 按真实片源帧率算，写进 `display-fps-override`。
     */
    out['video-sync'] = 'display-resample';
    out['interpolation'] = true;
    out['tscale'] = 'oversample';
  } else {
    /** 关闭：回到音频主时钟，原生帧率直出（最省电） */
    out['video-sync'] = 'audio';
    out['interpolation'] = false;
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

  /* ---- ⑥ HDR 自动防发灰 ---- */
  if (fx.hdrAuto) {
    /**
     * `tone-mapping=bt.2446a`：HDR→SDR 的高光保留与暗部细节比默认 spline 稳，
     * 实测 DV 片不发灰。`hdr-compute-peak=auto` 让 libplacebo 自己判断
     * 要不要测峰值（固定 yes 在 SDR 片上会多花 GPU）。
     */
    out['tone-mapping'] = 'bt.2446a';
    out['hdr-compute-peak'] = 'auto';
    out['target-colorspace-hint'] = 'yes';
  } else {
    /** 关闭自动：交回 mpv 默认（gpu-next 的 spline + 固定峰值） */
    out['tone-mapping'] = 'spline';
    out['hdr-compute-peak'] = 'no';
    out['target-colorspace-hint'] = 'no';
  }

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
 * **补帧的目标刷新率**（写进 `display-fps-override`）。
 *
 * 为什么需要它（v3.3.0 真机血泪）：`display-resample` 的默认目标就是
 * **显示器真实刷新率**。这台机器是 165Hz，24fps 片要插到 165fps ——
 * 4K HEVC 每秒渲染 165 张 3840×2160 帧，GPU 跟不上，真机 8 秒丢 4~18 帧。
 *
 * 正确做法是把目标钉到**源帧率的整数倍**（24 → 48）：3:2 抖动消失，
 * GPU 只多渲染一倍帧，4K 也稳得住。倍数取满足"≥ 2 倍源帧率"的最小整数倍，
 * 并夹在 [48, 120] 之间（低于 48 补帧没意义，高于 120 这台机器扛不住）。
 *
 * @param sourceFps 片源帧率（mpv `container-fps`）；未知时返回 0（不覆盖）
 * @returns 目标刷新率；0 表示"不要改 display-fps-override"
 */
export function smoothMotionTargetFps(sourceFps: number): number {
  if (!Number.isFinite(sourceFps) || sourceFps < 10) return 0;
  /**
   * **只取最小整数倍**（24 → 48，不取 72/96/120）。
   *
   * 补帧的收益是"消除 3:2 抖动"—— 2 倍就够了，再往上只是成倍烧 GPU。
   * 4K 上 3 倍（72fps）实测已经开始丢帧，所以这里就取 2 倍，
   * 上限 120（60fps 源 → 120）。
   */
  const doubled = sourceFps * 2;
  if (doubled < 48) {
    /** 极低帧率（< 24fps）：补到 48 才有意义 */
    return 48;
  }
  return doubled <= 120 ? Math.round(doubled) : 0;
}

/**
 * 把上游 JSON（可能是任意脏数据）规整成合法 `FxSettings`。
 *
 * 每一个字段都过白名单：配置被手动改坏 / 未来版本删了某个档位时，
 * 回落到默认值而不是让 mpv 收到一个不认识的属性值（那会直接报错）。
 */
export function normalizeFx(raw: unknown): FxSettings {
  const o = (raw && typeof raw === 'object') ? raw as Record<string, unknown> : {};
  const pick = <T extends string>(v: unknown, allowed: readonly T[], dflt: T): T =>
    (typeof v === 'string' && (allowed as readonly string[]).includes(v) ? v as T : dflt);

  return {
    smoothMotion: pick(o['smoothMotion'], ['off', 'on'] as const, DEFAULT_FX_SETTINGS.smoothMotion) as SmoothMotionMode,
    sharpen: pick(o['sharpen'], ['off', 'light', 'standard', 'strong'] as const, DEFAULT_FX_SETTINGS.sharpen),
    scaleQuality: pick(o['scaleQuality'], ['eco', 'cinema', 'extreme'] as const, DEFAULT_FX_SETTINGS.scaleQuality),
    deband: typeof o['deband'] === 'boolean' ? o['deband'] : DEFAULT_FX_SETTINGS.deband,
    colorStyle: pick(o['colorStyle'], ['natural', 'vivid', 'warm'] as const, DEFAULT_FX_SETTINGS.colorStyle),
    hdrAuto: typeof o['hdrAuto'] === 'boolean' ? o['hdrAuto'] : DEFAULT_FX_SETTINGS.hdrAuto,
  };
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
 */
export function describeFps(
  props: Readonly<Record<string, unknown>>,
  smoothOn: boolean,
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
  if (parts.length) parts.push(smoothOn ? '（补帧已开）' : '（补帧已关）');
  if (Number.isFinite(drops) && drops >= 0) parts.push(`丢帧 ${Math.round(drops)}`);

  return parts.length ? parts.join(' · ').replace(' · （', '（') : '';
}
