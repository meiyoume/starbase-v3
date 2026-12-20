/**
 * 全工程共享的强类型定义。
 *
 * **两个矩形类型必须是不同品牌（branded），混传要编译报错。**
 * 这是 V3 最重要的一条底层约束：旧项目曾经把 `WebContentsView.setBounds()` 当成
 * 物理像素来喂（乘 scaleFactor、加屏幕原点），结果全屏后画面缩在左上角一小块。
 * 类型系统是最好的防线 —— 让这个错误根本写不出来。
 */

/* ============================================================
   品牌类型（Branded Types）
   ============================================================ */

declare const __dipRectBrand: unique symbol;
declare const __physicalRectBrand: unique symbol;
declare const __volumeBrand: unique symbol;

/**
 * **逻辑像素矩形**，坐标原点 = 主窗口内容区左上角。
 *
 * 使用者：`BrowserWindow` / `WebContentsView.setBounds()` / CSS 布局测量值。
 * 数值来自 `element.getBoundingClientRect()` 或 `BrowserWindow.getContentBounds()`。
 */
export interface DipRect {
  readonly __brand: typeof __dipRectBrand;
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

/**
 * **物理像素矩形**，坐标原点 = 虚拟桌面左上角（多屏时**可以是负数**）。
 *
 * 使用者：`koffi` 调用的 `SetWindowPos` / `DwmGetWindowAttribute` /
 * `mpv` 的窗口位置 / `CopyFromScreen` 截屏区域。
 */
export interface PhysicalRect {
  readonly __brand: typeof __physicalRectBrand;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/**
 * **音量，全工程统一 0~100 整数。**
 *
 * 底层播放器要 0~1 就只在适配器出口那一个地方除 100 ——
 * 旧项目踩过 `(0.9 || 80) / 100 = 0.009`（几乎静音），就是单位混用造成的。
 */
export type Volume = number & { readonly __brand: typeof __volumeBrand };

export type ThemeMode = 'light' | 'dark';
export type TrackType = 'video' | 'audio' | 'sub';

/** 媒体层引擎：本阶段只有 mpv；阶段 3 会接央视内嵌（EmbedEngine 槽位） */
export type EngineKind = 'mpv' | 'embed';

/* ============================================================
   v3.3.0：画面增强与补帧配置
   ============================================================ */

/**
 * **补帧档位 = 目标帧率档**（v3.8.0 重构；旧值是模糊的柔和/标准/强力）。
 *
 * ```
 * off        关闭：原片直出，video-sync=audio             最省电
 * cinema2x   2× 影院：24 → 48 fps，均衡省资源
 * fps60      60 帧：24 → 60 fps，高刷电视级丝滑
 * adaptive   流畅自适应：4K/低配自动走零掉帧防抖平滑
 * ```
 *
 * **实现层**：前两档与 `fps60` 走真运动补偿（mpv `minterpolate=mci`，
 * `estimated-vf-fps` 会真的上升）；`adaptive` 在 4K/高负载时退回
 * mpv 原生 `interpolation` 时域重采样（+0 帧，如实标注"轻量模式"）。
 *
 * **兼容旧配置**：v3.7.x 盘上是 `'off' | 'light' | 'standard' | 'smooth'`
 * （以及更早的 `'on'`），`asSmoothMode` 逐个映射到最接近的新档，
 * 不重置用户偏好。语义上旧的 `light` 最轻 → `cinema2x`，
 * `standard` → `fps60`，`smooth` → `adaptive`。
 */
export type SmoothMotionMode = 'off' | 'cinema2x' | 'fps60' | 'adaptive';

/**
 * **补帧引擎偏好**（v3.8.1 诚实版）。
 *
 * ```
 * auto       → 按硬件 + 片源自动选（见 pickEngine）
 * rife       → 真·显卡 AI 补帧（VapourSynth + rife-ncnn-vulkan，需 assets/vs 运行时）
 * cpu-mci    → 真 CPU 光流插帧（仅 ≤1200p，4K 一律不挂）
 * gpu-smooth → GPU 防抖平滑（+0 帧，不新增帧数，4K 也流畅）
 * ```
 *
 * ⚠ v3.8.0 的 `gpu-mci` **已删除**：它本质就是同一份 CPU `minterpolate`，
 * 却挂着"显卡"的名义。用户在 RTX 4060 上实测 4K 纯 CPU 丢 64 帧 + IPC 堵死。
 * 旧配置里的 `gpu-mci` / `cpu-smooth` 由 `asEngine` 平滑迁移（不重置其它设置）。
 */
export type FxEngine = 'auto' | 'rife' | 'cpu-mci' | 'gpu-smooth';

/** 清晰度锐化档（对应 mpv `sharpen` 属性 + GLSL CAS 着色器） */
export type SharpenLevel = 'off' | 'light' | 'standard' | 'strong';

/** 缩放/超分档（决定 mpv 的 scale/cscale/dscale + clarity 着色器） */
export type ScaleQuality = 'eco' | 'cinema' | 'extreme';

/** 色彩风格预设 */
export type ColorStyle = 'natural' | 'vivid' | 'warm';

/**
 * 画面增强全量配置（持久化到 `userData/fx-settings.json`）。
 *
 * 每一项都能在播放中热切换：`set_property` 对 mpv 即时生效；
 * `scale/cscale/dscale` 这类缩放器会让 mpv 在下一帧重建缩放链
 * （不重开文件、不重启进程），实测 4K 上不掉帧。
 */
export interface FxSettings {
  readonly smoothMotion: SmoothMotionMode;
  /** 补帧引擎偏好（v3.8.0） */
  readonly engine: FxEngine;
  readonly sharpen: SharpenLevel;
  readonly scaleQuality: ScaleQuality;
  /** 暗部去色带（mpv `deband=yes/no`） */
  readonly deband: boolean;
  readonly colorStyle: ColorStyle;
  /** HDR 自动防发灰（tone-mapping + hdr-compute-peak） */
  readonly hdrAuto: boolean;
  /** 画面左上角帧率浮标（mpv 原生 OSD，v3.8.0） */
  readonly fpsOsd: boolean;
  /**
   * **配置结构版本**（v3.3.1 新增）。
   *
   * 老版本（schemaVersion 缺失 = 1）的默认值是"影院重载"：
   * `smoothMotion:'on'` + `scaleQuality:'cinema'` —— 真机 165Hz 屏 + 4K 上
   * 3 秒丢 15 帧。光改 `DEFAULT_FX_SETTINGS` 不够：老用户盘上已经有
   * `fx-settings.json`，读出来就是那套重配置，永远不会回落到新默认。
   * 所以带版本号，读到 `< 2` 就整份重置成新的轻载默认。
   */
  readonly schemaVersion?: number;
}

/** 锐化档 → mpv `sharpen` 数值（0 / 0.35 / 0.7 / 1.1） */
export const SHARPEN_VALUE: Readonly<Record<SharpenLevel, number>> = {
  off: 0,
  light: 0.35,
  standard: 0.7,
  strong: 1.1,
};

/** 缩放档 → mpv 缩放器三元组 */
export const SCALE_KERNELS: Readonly<Record<ScaleQuality, { scale: string; cscale: string; dscale: string }>> = {
  eco: { scale: 'bilinear', cscale: 'bilinear', dscale: 'bilinear' },
  cinema: { scale: 'spline36', cscale: 'spline36', dscale: 'mitchell' },
  extreme: { scale: 'ewa_lanczossharp', cscale: 'spline36', dscale: 'mitchell' },
};

/**
 * **色彩风格 → mpv 对比度/饱和度/gamma 偏移**（v3.8.0 拉大梯度）。
 *
 * 用户反馈"点了影院暖色还是原色" —— 旧值 `warm: contrast=2, saturation=4`
 * 在大多数片源上肉眼完全看不出来。新值把梯度拉开到一眼可见：
 *
 * | 档位 | contrast | saturation | gamma | 视觉 |
 * |---|---|---|---|---|
 * | natural | 0 | 0 | 0 | 原色 |
 * | vivid | 9 | 20 | 4 | 去灰、提亮、通透 |
 * | warm | 5 | 8 | -2 | 暖红黄高光、微降蓝 |
 *
 * `warm` 另外挂 `warm-cinema.glsl`（真色温矩阵），三重叠加才明显。
 */
export const COLOR_STYLE_PARAMS: Readonly<Record<ColorStyle, { contrast: number; saturation: number; gamma: number }>> = {
  natural: { contrast: 0, saturation: 0, gamma: 0 },
  vivid: { contrast: 9, saturation: 20, gamma: 4 },
  warm: { contrast: 5, saturation: 8, gamma: -2 },
};

/**
 * **默认增强配置：一律轻载**（v3.3.1 手术式修正）。
 *
 * v3.3.0 的默认值是 `smoothMotion:'on'` + `scaleQuality:'cinema'`，
 * 真机账单：165Hz 屏 + 2160p DV 源，3 秒丢 15 帧、体感明显发卡。
 * 补帧在 4K 上是"用 GPU 性能换一点点抖动改善"，不该作为出厂默认 ——
 * 用户要的话在「增强」面板一键开，且选择会被记住。
 *
 * `hdrAuto: true` 仍然保留（但语义已收窄，见 `fxToProps`）：
 * 它现在只意味着"用 bt.2446a 做稳定的 HDR→SDR 映射，
 * **不**计算动态峰值、**不**要求系统切 HDR 交换链"。
 */
/**
 * **出厂默认：画面增强一律全关**（v4.0.1）。
 *
 * 真机手测结论：v4.0.0 还留着 `hdrAuto: true`，用户看到的是"一开播画面就被改过"。
 * 现在打开就是原片，任何增强都必须自己点开。
 *
 * ⚠ `hdrAuto: false` **不等于关掉 HDR 保护**：`fxToProps` 在 false 分支仍下发
 * `tone-mapping=spline` / `hdr-compute-peak=no` / `target-colorspace-hint=no`，
 * 4K DV 片源不会黑屏，只是不做 bt.2446a 映射。
 */
export const DEFAULT_FX_SETTINGS: FxSettings = {
  smoothMotion: 'off',
  engine: 'auto',
  sharpen: 'off',
  scaleQuality: 'eco',
  deband: false,
  colorStyle: 'natural',
  hdrAuto: false,
  fpsOsd: false,
  schemaVersion: 5,
};


/**
 * 当前配置结构版本；读到更低版本时整份重置为默认。
 *
 * **v3 → v3.5.1**：v3.5.0 及更早的用户可能把 `smoothMotion:'on'` 持久化在
 * `userData/fx-settings.json` 里。那种配置在 4K 60fps + 高刷屏上会直接
 * 打爆显卡（实测丢 2839 帧，且卡到关不掉）。升版本号让旧文件整份重置回
 * 默认流畅态（`smoothMotion:'off'`），用户主动再开才会生效。
 *
 * **4 → 5（v4.2.1）**：上一轮的 `verify:silent` 会把用户真机的
 * `fx-settings.json` 改成"锐化+补帧+超分全开"（测试自己要验增强效果），
 * 那是**测试污染**，不是用户的选择 —— 真机上就表现为"一开软件画面被强行
 * 锐化、4K 卡"。升到 5 让这类脏配置在启动时**一次性全部重置为干净的全关态**：
 * ```
 * smoothMotion: 'off', sharpen: 'off', scaleQuality: 'eco',
 * deband: false, colorStyle: 'natural', hdrAuto: false, fpsOsd: false
 * ```
 * 同时所有 `verify-*.cjs` 必须备份并还原本文件（见 `_fx-settings-guard.cjs`）。
 */
export const FX_SCHEMA_VERSION = 5;

/* ============================================================
   构造器（唯一合法的生产入口）
   ============================================================ */

export function dipRect(left: number, top: number, width: number, height: number): DipRect {
  return { left: round(left), top: round(top), width: round(width), height: round(height) } as unknown as DipRect;
}

export function physicalRect(x: number, y: number, width: number, height: number): PhysicalRect {
  return { x: round(x), y: round(y), width: round(width), height: round(height) } as unknown as PhysicalRect;
}

/** 音量钳到 0~100 的整数（接收任意数字，输出品牌类型） */
export function volume(v: number): Volume {
  if (!Number.isFinite(v)) return 100 as unknown as Volume;
  return Math.max(0, Math.min(100, Math.round(v))) as unknown as Volume;
}

function round(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n);
}

/* ============================================================
   计算安全区（不做任何隐式类型转换）
   ============================================================ */

/**
 * 物理矩形求交集。屏幕边界裁剪用（多屏负坐标必须能正确裁）。
 */
export function intersectPhysical(a: PhysicalRect, b: PhysicalRect): PhysicalRect | null {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.width, b.x + b.width);
  const y2 = Math.min(a.y + a.height, b.y + b.height);
  if (x2 <= x1 || y2 <= y1) return null;
  return physicalRect(x1, y1, x2 - x1, y2 - y1);
}

export function physicalToPlain(r: PhysicalRect): { x: number; y: number; width: number; height: number } {
  return { x: r.x, y: r.y, width: r.width, height: r.height };
}

export function dipToPlain(r: DipRect): { left: number; top: number; width: number; height: number } {
  return { left: r.left, top: r.top, width: r.width, height: r.height };
}

/* ============================================================
   播放器状态
   ============================================================ */

export interface MediaTrack {
  /** mpv 轨道 id；正数=可选轨，0 通常不可选 */
  readonly id: number;
  readonly type: TrackType;
  readonly title: string;
  readonly lang: string;
  /** 视频轨分辨率；非视频轨为 0 */
  readonly width: number;
  readonly height: number;
  /** 码率（bit/s）；未知为 0 */
  readonly bitrate: number;
  readonly codec: string;
  readonly selected: boolean;
  readonly external: boolean;
}

export interface PlaybackState {
  readonly playing: boolean;
  readonly paused: boolean;
  readonly positionSec: number;
  readonly durationSec: number;
  readonly volume: Volume;
  readonly muted: boolean;
  readonly speed: number;
  readonly width: number;
  readonly height: number;
  /** mpv 的 idle / 起播是否就绪 */
  readonly ready: boolean;
  /** 首帧/文件已加载完成（mpv file-loaded） */
  readonly fileLoaded?: boolean;
  /** mpv 正在因缓存不足自动暂停缓冲（paused-for-cache） */
  readonly pausedForCache?: boolean;
}

export interface LoadOptions {
  readonly url: string;
  /**
   * **显式片名**（v4.2.1）。
   *
   * 夸克/分享播放的 URL 是 `http://127.0.0.1:<port>/s/<token>`，本地视频是
   * `file:///...` —— 两者都**不能**当片名（旧实现正是这么干的，结果
   * HUD 顶部与字幕搜索框里全是流地址）。调用方有真实片名时必须传进来；
   * 不传就退回"从 URL 剥文件名"。
   */
  readonly title?: string;
  readonly referrer?: string;
  readonly userAgent?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly isLive?: boolean;
  readonly startSec?: number;
  /**
   * **等续播 seek 真正落位再返回**（默认 `false`）。
   *
   * v3.4.0 起 `load()` 不再等 `seekAfterLoaded`（那会把窗口摆位押后 1~3 秒，
   * 正是"先蹦大窗"的一半原因）。但**换画质**这条路径必须等：
   * 它复用的是"先 `play(newUrl, startSec)` 再 `relayoutActive()`"，
   * 如果 seek 还在后台跑，`relayoutActive` 会量到 `time-pos=0` 的新会话，
   * 就会出现"换档后回到片头"（真机实测 417.3s → 0.7s）。
   *
   * 这条路径**不涉及窗口从无到有**（窗口早就在了），所以等一下没有副作用。
   */
  readonly awaitSeek?: boolean;
}

export interface LoadResult {
  readonly ok: boolean;
  readonly error?: string;
}

/* ============================================================
   窗口几何（阶段1 HUD / 全屏用）
   ============================================================ */

export interface StageGeometry {
  /** 视频区（主窗口内容区内 DIP），窗口态用 */
  readonly videoDip: DipRect;
  /** 当前显示器整块的物理矩形（全屏时铺满它） */
  readonly displayPhysical: PhysicalRect;
  readonly scaleFactor: number;
  readonly fullscreen: boolean;
}

export interface DisplayInfo {
  readonly id: number;
  readonly physical: PhysicalRect;
  readonly scaleFactor: number;
  readonly primary: boolean;
}

/* ============================================================
   错误
   ============================================================ */

/** 统一的可读错误（界面直接显示 message，都是白话中文） */
export interface AppError {
  readonly code:
    | 'RATE_LIMITED'
    | 'OFFLINE_BLOCKED'
    | 'NETWORK'
    | 'TIMEOUT'
    | 'ENGINE'
    | 'NATIVE'
    | 'BAD_INPUT'
    /** 未登录 / 登录态失效（夸克：需要重新扫码） */
    | 'AUTH'
    /** 上游明确说"请求太频繁"（业务码级别，区别于 HTTP 层的 RATE_LIMITED） */
    | 'RATE_LIMIT'
    /** 缓存 / 磁盘相关（磁盘满、目录不可写） */
    | 'CACHE'
    | 'UNKNOWN';
  readonly message: string;
  readonly detail?: string;
  /** 熔断冷却截止时间（毫秒时间戳），界面可据此显示"等 N 秒再试" */
  readonly retryAt?: number;
}

export function appError(code: AppError['code'], message: string, detail?: string, retryAt?: number): AppError {
  return detail === undefined ? { code, message, retryAt } : { code, message, detail, retryAt };
}

/** Result 包装：主进程一律返回这个，不抛异常穿过 IPC */
export type Ok<T> = { readonly ok: true; readonly data: T };
export type Fail = { readonly ok: false; readonly error: AppError };
export type Result<T> = Ok<T> | Fail;

/* ============================================================
   应用内更新（v3.5.0）
   ============================================================ */

export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'uptodate'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'error';

/**
 * 更新模块的**完整状态快照**。
 *
 * 每次变化都整体推一次（而不是增量打补丁）：状态机只有 7 个相位，
 * 全量推让渲染层永远不需要猜"我漏了哪条消息"，也天然免疫乱序。
 */
export interface UpdateState {
  readonly phase: UpdatePhase;
  /** 当前应用版本（不含 v 前缀） */
  readonly currentVersion: string;
  /** 远端最新版本（未知为空） */
  readonly latestVersion: string;
  readonly releaseTitle: string;
  readonly releaseNotes: string;
  /** release 页面（"手动下载"入口） */
  readonly releaseUrl: string;
  readonly publishedAt: string;
  /** 安装包体积（字节，未知 0） */
  readonly assetSize: number;
  readonly downloadedBytes: number;
  readonly totalBytes: number;
  /** 0..100；未知/不可用 -1 */
  readonly percent: number;
  /** 字节/秒（0 = 还没算出来） */
  readonly bytesPerSec: number;
  /** 白话错误消息（phase='error'） */
  readonly message: string;
  /** 上次成功检查的时间戳（ms，0 = 从未） */
  readonly lastCheckedAt: number;
}

export function ok<T>(data: T): Ok<T> {
  return { ok: true, data };
}

export function fail(error: AppError): Fail {
  return { ok: false, error };
}
