/**
 * **唯一 IPC 契约**：Main / Preload / Renderer 三方共享。
 *
 * 设计目标（针对旧项目踩过的坑）：
 *  · 界面调用了主进程没注册、或 preload 没桥的方法 → 运行期才炸，而且提示误导；
 *    这里用一张 `IpcMap` 表把**通道名与出入参类型**绑死，
 *    `invoke<K>(channel, args)` 的 args 类型由 channel 决定，写错就是编译错误；
 *  · preload 只允许转发 `IpcMap` 里存在的通道（`IPC_CHANNELS` 由同一张表派生），
 *    所以"桥接漏了"在编译期就会暴露，而不是 runtime `undefined is not a function`。
 */
import type {
  DipRect,
  DisplayInfo,
  EngineKind,
  LoadOptions,
  LoadResult,
  MediaTrack,
  PhysicalRect,
  PlaybackState,
  Result,
  StageGeometry,
  ThemeMode,
  TrackType,
  Volume,
} from './types';

/* ============================================================
   通道 → 入参 / 出参 的唯一映射
   ============================================================ */

export interface IpcMap {
  /* ---- 应用 / 环境 ---- */
  'app:info': { args: []; ret: AppInfo };
  'app:theme': { args: [ThemeMode]; ret: void };

  /* ---- 显示器 ---- */
  'display:list': { args: []; ret: DisplayInfo[] };

  /* ---- 媒体层（三层窗口栈的核心）------------------------------------------------
   * 所有通道都返回 `Result<T>`：主进程不抛异常穿过 IPC（异常穿过会丢掉 message）。
   */
  'stage:geometry': { args: []; ret: StageGeometry };
  'stage:setVideoRect': { args: [DipRect]; ret: Result<PhysicalRect> };
  'stage:setFullscreen': { args: [boolean]; ret: Result<StageGeometry> };
  'stage:setEngine': { args: [EngineKind | null]; ret: Result<EngineKind | null> };

  /* ---- mpv 引擎 ---- */
  'mpv:available': { args: []; ret: MpvAvailability };
  'mpv:load': { args: [LoadOptions]; ret: LoadResult };
  'mpv:stop': { args: []; ret: void };
  'mpv:setPaused': { args: [boolean]; ret: void };
  'mpv:togglePause': { args: []; ret: boolean };
  'mpv:seek': { args: [number]; ret: void };
  'mpv:setVolume': { args: [Volume]; ret: Volume };
  'mpv:setMuted': { args: [boolean]; ret: boolean };
  'mpv:setSpeed': { args: [number]; ret: number };
  'mpv:state': { args: []; ret: PlaybackState };
  'mpv:tracks': { args: []; ret: MediaTrack[] };
  'mpv:setTrack': { args: [TrackType, number]; ret: Result<number> };
  'mpv:addSubtitle': { args: [string]; ret: Result<void> };

  /* ---- 主窗口控制栏（窗口态）---- */
  'ui:pickLocalVideo': { args: []; ret: PickResult };
  'ui:openHudMenu': { args: [HudMenuRequest]; ret: void };
  'ui:closeMenus': { args: []; ret: void };
  'ui:fullscreenState': { args: []; ret: FullscreenState };

  /* ---- HUD（透明浮层，独立渲染进程）---- */
  'hud:attach': { args: []; ret: HudSnapshot };
  'hud:state': { args: []; ret: HudSnapshot };
  'hud:menuChanged': { args: [boolean]; ret: void };
}

/** 由 Map 派生的合法通道名联合类型 */
export type IpcChannel = keyof IpcMap;

/** 运行时也要用它做白名单校验，所以导出一份数组（顺序无关） */
export const IPC_CHANNELS: readonly IpcChannel[] = [
  'app:info',
  'app:theme',
  'display:list',
  'stage:geometry',
  'stage:setVideoRect',
  'stage:setFullscreen',
  'stage:setEngine',
  'mpv:available',
  'mpv:load',
  'mpv:stop',
  'mpv:setPaused',
  'mpv:togglePause',
  'mpv:seek',
  'mpv:setVolume',
  'mpv:setMuted',
  'mpv:setSpeed',
  'mpv:state',
  'mpv:tracks',
  'mpv:setTrack',
  'mpv:addSubtitle',
  'ui:pickLocalVideo',
  'ui:openHudMenu',
  'ui:closeMenus',
  'ui:fullscreenState',
  'hud:attach',
  'hud:state',
  'hud:menuChanged',
] as const;

/* ============================================================
   主 → 渲染 的单向事件（推送，不是 request/response）
   ============================================================ */

export interface IpcEvents {
  /** 播放状态变化（节流后推送，~4Hz）。**主窗口与 HUD 都订阅** */
  'evt:state': PlaybackState;
  /** 全屏进出。**主窗口与 HUD 都订阅** */
  'evt:fullscreen': FullscreenState;
  /** HUD 显隐（渲染层据此做淡入淡出，不必自己计时） */
  'evt:hudVisible': boolean;
  /** 主窗口控制条点了「倍速/画质/音轨/字幕」→ 转给 HUD 弹菜单 */
  'evt:openMenu': HudMenuRequest;
  /** 关菜单（Esc / 点到别处） */
  'evt:closeMenu': null;
  /** HUD 刚显示时补一份完整快照（轨道列表等） */
  'evt:snapshot': HudSnapshot;
  /** 未捕获错误（界面弹白话提示） */
  'evt:error': string;
}

export type IpcEventName = keyof IpcEvents;

export const IPC_EVENTS: readonly IpcEventName[] = [
  'evt:state', 'evt:fullscreen', 'evt:hudVisible',
  'evt:openMenu', 'evt:closeMenu', 'evt:snapshot', 'evt:error',
] as const;

/* ============================================================
   各通道用到的具体结构
   ============================================================ */

export interface AppInfo {
  readonly version: string;
  readonly electron: string;
  readonly platform: string;
  readonly mpv: MpvAvailability;
}

export interface MpvAvailability {
  readonly ok: boolean;
  readonly exe: string;
  readonly version: string;
  readonly reason?: string;
}

export interface PickResult {
  readonly canceled: boolean;
  readonly path?: string;
  readonly name?: string;
}

export interface FullscreenState {
  readonly fullscreen: boolean;
  readonly hudVisible: boolean;
  /** 是否有展开的 HUD 菜单（有菜单时 HUD 不许自动隐藏） */
  readonly menuOpen: boolean;
}

/** HUD 一次性拿到的全部渲染数据 */
export interface HudSnapshot {
  readonly state: PlaybackState;
  readonly tracks: readonly MediaTrack[];
  readonly title: string;
  readonly fullscreen: boolean;
  readonly menuOpen: boolean;
  /** HUD 在屏幕上的可见矩形（物理像素），HUD 自己按它排版 */
  readonly rect: PhysicalRect;
  readonly engine: EngineKind | null;
}

export type HudMenuKind = 'speed' | 'quality' | 'audio' | 'subtitle';

export interface HudMenuRequest {
  readonly kind: HudMenuKind;
  /** 触发按钮在 HUD 内的 DIP 坐标（HUD 据此定位菜单，不让菜单跑出屏幕） */
  readonly anchorDip: DipRect;
}

/* ============================================================
   类型安全的调用签名（preload 与 renderer 都用它）
   ============================================================ */

export type IpcArgs<C extends IpcChannel> = IpcMap[C]['args'];
export type IpcRet<C extends IpcChannel> = IpcMap[C]['ret'];

/** preload 暴露给渲染层的最小桥（`window.star`） */
export interface StarBridge {
  invoke<C extends IpcChannel>(channel: C, ...args: IpcArgs<C>): Promise<IpcRet<C>>;
  on<E extends IpcEventName>(event: E, cb: (payload: IpcEvents[E]) => void): () => void;
  /**
   * 拖入文件的真实磁盘路径。
   * Electron 32+ 移除了 `File.path`，必须用 `webUtils.getPathForFile`（只能在 preload 里调）。
   */
  pathForFile(file: File): string;
}
