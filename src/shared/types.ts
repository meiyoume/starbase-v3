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
 * **补帧档位 = 目标帧率档**（全部走纯 CPU MVTools 链路）。
 *
 * ```
 * off        关闭：原片直出，video-sync=audio
 * cinema2x   2× 影院：24 → 48 fps
 * fps60      60 帧：24 → 60 fps
 * adaptive   自适应：按片源尺寸自动挑 2× 或高刷目标
 * ```
 */
export type SmoothMotionMode = 'off' | 'cinema2x' | 'fps60' | 'adaptive';

/**
 * **补帧配置**（持久化到 `userData/fx-settings.json`）。
 *
 * v4.6.7 起只剩两个字段：补帧档位与左上角帧率浮标。
 * 锐化 / 超分 / 去色带 / 色彩风格 / HDR 映射 / 引擎切换全部移除 ——
 * 产品只提供**纯 CPU 多核补帧**，没有任何 GPU 模型或 GLSL 着色器。
 */
export interface FxSettings {
  readonly smoothMotion: SmoothMotionMode;
  /** 画面左上角帧率浮标（mpv 原生 OSD） */
  readonly fpsOsd: boolean;
  /** 配置结构版本；低于当前版本时整份重置（见 migrateFxFromDisk） */
  readonly schemaVersion?: number;
}

/** **出厂默认：补帧全关**（打开就是原片，任何补帧都必须自己点开）。 */
export const DEFAULT_FX_SETTINGS: FxSettings = {
  smoothMotion: 'off',
  fpsOsd: false,
  schemaVersion: 6,
};

/**
 * 当前配置结构版本；读到更低版本时整份重置为默认。
 *
 * **5 → 6（v4.6.7）**：删除了锐化/超分/去色带/色彩/HDR/引擎字段，
 * 旧盘上的配置在启动时一次性迁移成「只留补帧档位 + 帧率浮标」的干净态。
 */
export const FX_SCHEMA_VERSION = 6;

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
  /** mpv 当前已缓存到的绝对时间点（秒，来源 demuxer-cache-time；0 表示无缓存数据） */
  readonly bufferedSec?: number;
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
  /** mpv 正在执行跳转定位（seeking） */
  readonly seeking?: boolean;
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
  /** v5.1.9：覆盖 mpv 的 demuxer-readahead-secs（转码流用 12s 贴近夸克官方/安卓 ExoPlayer 温和节奏，原画仍用 30s） */
  readonly readaheadSecs?: number;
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
  /** 远端只发了便携包、没有可自动安装的安装包：界面改为引导到发布页手动下载 */
  readonly manualOnly?: boolean;
}

export function ok<T>(data: T): Ok<T> {
  return { ok: true, data };
}

export function fail(error: AppError): Fail {
  return { ok: false, error };
}
