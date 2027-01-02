/**
 * HUD 的 preload：最小权限（只给 HUD 真正要用的通道）。
 *
 * 同 `index.ts`：sandbox preload **不能 require 任何本地模块**（只能用 electron），
 * 所以白名单内联成字面量。
 */
import { contextBridge, ipcRenderer } from 'electron';
import type { FullscreenState, HudSnapshot } from '../shared/ipc-contract';
import type { PlaybackState, Result, Volume } from '../shared/types';

/** HUD 的最小权限白名单（内联：sandbox preload 不能 require 本地模块） */
const ALLOWED = new Set<string>([
  'hud:state', 'ui:fullscreenState', 'ui:closeMenus', 'ui:openHudMenu', 'hud:menuChanged',
  'stage:setFullscreen', 'stage:toggleFullscreen', 'stage:click', 'stage:doubleClick', 'stage:escape',
  'mpv:setPaused', 'mpv:togglePause', 'mpv:seek', 'mpv:seekBy',
  'mpv:setVolume', 'mpv:setMuted', 'mpv:setSpeed', 'mpv:setTrack',
  'mpv:screenshot', 'mpv:setAspect', 'mpv:setAudioPreset',
  'quark:setQuality',
  /* ---- 直播（全屏时控制条要能切台/暂停/调音量/切画质/登录）---- */
  'live:playMeta', 'live:stepChannel', 'live:setVolume', 'live:stop', 'live:togglePause',
  'cctv:login', 'cctv:status', 'cctv:qualities', 'cctv:setQuality',
  /* ---- v3.3.0 画面增强 / 丝滑补帧 ---- */
  'fx:get', 'fx:set', 'fx:reset', 'fx:fps',
  /* ---- v4.2.0 字幕（全屏菜单里要能搜/挂/调延迟）---- */
  'subtitle:search', 'subtitle:mountOnline', 'subtitle:pickLocal',
  'subtitle:setDelay', 'subtitle:getDelay', 'subtitle:state', 'subtitle:hudFocus',
  /* ---- v4.5.0 一起看（全屏顶栏展示房间在线人数）---- */
  'party:state', 'party:leave', 'party:skipBarrier',
  /* ---- v4.6.6 全屏选集 / 切目录 / 上下集 ---- */
  'hud:selectEpisode', 'hud:playBrowsedEpisode', 'quark:browseShare', 'quark:stepEpisode',
]);

const call = <T>(channel: string, ...args: unknown[]): Promise<T> => {
  if (!ALLOWED.has(channel)) return Promise.reject(new Error(`HUD 不允许调用 ${channel}`));
  return ipcRenderer.invoke(channel, ...args) as Promise<T>;
};

const bridge = {
  snapshot: () => call<HudSnapshot>('hud:state'),
  fullscreen: () => call<FullscreenState>('ui:fullscreenState'),
  setPaused: async (p: boolean) => { await call<void>('mpv:setPaused', p); },
  togglePause: () => call<boolean>('mpv:togglePause'),
  seek: async (s: number) => { await call<void>('mpv:seek', s); },
  /**
   * **相对跳转走原生 `mpv:seekBy`**（v3.7.2）。
   *
   * 旧实现先 `hud:state` 拿 `positionSec` 再算 `pos + d` 发绝对 seek ——
   * 两次 IPC 之间视频还在跑，落点必然滞后（快进 10 秒实际只走了 9 秒多），
   * 而且多一次跨进程往返。`mpv seek <delta> relative` 由 mpv 自己算，
   * 与窗口态 `PlayerStage` 的 `mpv:seekBy` 完全同一条链路。
   */
  seekBy: async (d: number) => { await call<void>('mpv:seekBy', d); },
  setVolume: (v: Volume) => call<Volume>('mpv:setVolume', v),
  setMuted: (m: boolean) => call<boolean>('mpv:setMuted', m),
  setSpeed: (r: number) => call<number>('mpv:setSpeed', r),
  setTrack: (type: 'video' | 'audio' | 'sub', id: number) => call<Result<number>>('mpv:setTrack', type, id),
  /** 切夸克画质档（只换源，不重新转存） */
  setQuality: (id: string) => call<Result<{ quality: string; positionSec: number }>>('quark:setQuality', id),
  screenshot: (titleHint?: string) => call<Result<{ readonly path: string; readonly copied: boolean }>>('mpv:screenshot', titleHint),
  setAspect: (mode: import('../shared/ipc-contract').VideoAspectMode) =>
    call<Result<import('../shared/ipc-contract').VideoAspectMode>>('mpv:setAspect', mode),
  setAudioPreset: (preset: import('../shared/ipc-contract').AudioPresetMode) =>
    call<Result<import('../shared/ipc-contract').AudioPresetMode>>('mpv:setAudioPreset', preset),

  /* ---- 直播（全屏控制条）---- */
  /** 直播态：频道名 / 上下台 / 音量 / 画质 / 登录态 */
  live: () => call<import('../shared/ipc-contract').LivePlayMeta | null>('live:playMeta'),
  stepLive: (delta: number) => call<Result<import('../shared/ipc-contract').LivePlayMeta>>('live:stepChannel', delta),
  liveTogglePause: () => call<boolean | null>('live:togglePause'),
  liveVolume: (v: number) => call<number>('live:setVolume', v),
  liveStop: () => call<Result<void>>('live:stop'),
  cctvLogin: () => call<Result<import('../shared/ipc-contract').CctvAccountStatus>>('cctv:login'),
  cctvStatus: () => call<import('../shared/ipc-contract').CctvAccountStatus>('cctv:status'),
  cctvQuality: (id: string) =>
    call<import('../shared/ipc-contract').LiveQualitySwitchResult>('cctv:setQuality', id),
  cctvQualities: () => call<readonly import('../shared/ipc-contract').LiveQuality[]>('cctv:qualities'),
  /* ---- v3.3.0 画面增强 / 丝滑补帧 ---- */
  fxGet: () => call<import('../shared/types').FxSettings>('fx:get'),
  fxSet: (patch: Partial<import('../shared/types').FxSettings>) =>
    call<{ settings: import('../shared/types').FxSettings; applied: string[]; failed: { name: string; error: string }[] }>('fx:set', patch),
  fxReset: () => call<{ settings: import('../shared/types').FxSettings; applied: string[] }>('fx:reset'),
  fxFps: () => call<import('../shared/ipc-contract').FxFpsInfo>('fx:fps'),
  /** 硬件检测 + 引擎能力（v3.8.0：有独显/无独显自动分档） */
  /* ---- v4.2.0 字幕 ---- */
  subtitleSearch: (kw: string) => call<import('../shared/subtitle').SubtitleSearchResult>('subtitle:search', kw),
  subtitleMountOnline: (id: string) =>
    call<Result<import('../shared/subtitle').SubtitleMountResult>>('subtitle:mountOnline', id),
  subtitlePickLocal: (stem?: string) =>
    call<Result<import('../shared/subtitle').SubtitleMountResult>>('subtitle:pickLocal', stem),
  subtitleSetDelay: (sec: number) => call<Result<number>>('subtitle:setDelay', sec),
  subtitleGetDelay: () => call<number>('subtitle:getDelay'),
  subtitleState: () => call<import('../shared/subtitle').SubtitleState>('subtitle:state'),
  /**
   * **HUD 临时可聚焦**（v4.2.1）：点字幕搜索框时 `true`，提交/失焦/关闭时 `false`。
   * HUD 平时 `focusable: false`，不切这一下键盘（含中文输入法）进不去。
   */
  hudTypingFocus: (on: boolean) => call<boolean>('subtitle:hudFocus', on),
  exitFullscreen: async () => {
    await call<unknown>('stage:setFullscreen', false);
    return call<FullscreenState>('ui:fullscreenState');
  },
  /** Esc：两段语义只在主进程实现一次，这里只转一次 */
  escape: () => call<void>('stage:escape'),
  openMenu: async (kind: 'speed' | 'quality' | 'audio' | 'subtitle' | 'episodes') => {
    await call<void>('ui:openHudMenu', { kind, anchorDip: { left: 0, top: 0, width: 0, height: 0 } });
  },
  closeMenus: async () => { await call<void>('ui:closeMenus'); },
  menuChanged: async (open: boolean) => { await call<void>('hud:menuChanged', open); },
  onState: (cb: (s: PlaybackState) => void) => {
    const h = (_e: unknown, s: PlaybackState): void => cb(s);
    ipcRenderer.on('evt:state', h as never);
    return () => ipcRenderer.removeListener('evt:state', h as never);
  },
  onFullscreen: (cb: (f: FullscreenState) => void) => {
    const h = (_e: unknown, f: FullscreenState): void => cb(f);
    ipcRenderer.on('evt:fullscreen', h as never);
    return () => ipcRenderer.removeListener('evt:fullscreen', h as never);
  },
  onHudVisible: (cb: (v: boolean) => void) => {
    const h = (_e: unknown, v: boolean): void => cb(v);
    ipcRenderer.on('evt:hudVisible', h as never);
    return () => ipcRenderer.removeListener('evt:hudVisible', h as never);
  },
  /** 主窗口控制条点了菜单按钮 → HUD 在这里弹菜单 */
  onOpenMenu: (cb: (r: import('../shared/ipc-contract').HudMenuRequest) => void) => {
    const h = (_e: unknown, r: import('../shared/ipc-contract').HudMenuRequest): void => cb(r);
    ipcRenderer.on('evt:openMenu', h as never);
    return () => ipcRenderer.removeListener('evt:openMenu', h as never);
  },
  onCloseMenu: (cb: () => void) => {
    const h = (): void => cb();
    ipcRenderer.on('evt:closeMenu', h as never);
    return () => ipcRenderer.removeListener('evt:closeMenu', h as never);
  },
  onSnapshot: (cb: (s: HudSnapshot) => void) => {
    const h = (_e: unknown, s: HudSnapshot): void => cb(s);
    ipcRenderer.on('evt:snapshot', h as never);
    return () => ipcRenderer.removeListener('evt:snapshot', h as never);
  },
  /** 转码档异步补拉完成 → 全屏画质菜单当场多出 4K/1080P/720P 档 */
  onQuarkQuality: (cb: (u: { qualities: readonly { id: string; label: string }[]; selectedQuality: string }) => void) => {
    const h = (_e: unknown, u: { qualities: readonly { id: string; label: string }[]; selectedQuality: string }): void => cb(u);
    ipcRenderer.on('evt:quarkQuality', h as never);
    return () => ipcRenderer.removeListener('evt:quarkQuality', h as never);
  },
  /**
   * **主进程改写补帧/画质配置**（v3.8.1）。
   *
   * 熔断降档、4K 硬保护都会推这条。HUD 必须采纳（否则全屏面板里的
   * 选中态会与实际跑的引擎分裂）。
   */
  onFx: (cb: (s: import('../shared/types').FxSettings) => void) => {
    const h = (_e: unknown, s: import('../shared/types').FxSettings): void => cb(s);
    ipcRenderer.on('evt:fx', h as never);
    return () => ipcRenderer.removeListener('evt:fx', h as never);
  },
  partyState: () => call<import('../shared/watch-party').WatchPartyState>('party:state'),
  leaveParty: () => call<import('../shared/watch-party').WatchPartyState>('party:leave'),
  skipBarrier: () => call<boolean>('party:skipBarrier'),
  /** v4.6.6 全屏选集 / 切子目录 */
  selectEpisode: (index: number) => call<Result<unknown>>('hud:selectEpisode', index),
  stepEpisode: (delta: number) => call<Result<unknown>>('quark:stepEpisode', delta),
  playBrowsedEpisode: (index: number) => call<Result<unknown>>('hud:playBrowsedEpisode', index),
  setInteracting: (on: boolean) => { ipcRenderer.send('hud:interacting', !!on); },
  browseShare: (req: import('../shared/ipc-contract').ShareBrowseRequest) =>
    call<Result<import('../shared/ipc-contract').ShareBrowsePage>>('quark:browseShare', req),
  onWatchParty: (cb: (s: import('../shared/watch-party').WatchPartyState) => void) => {
    const h = (_e: unknown, s: import('../shared/watch-party').WatchPartyState): void => cb(s);
    ipcRenderer.on('evt:watchParty', h as never);
    return () => ipcRenderer.removeListener('evt:watchParty', h as never);
  },
  onWatchPartyEvent: (cb: (ev: import('../shared/watch-party').WatchPartyRemoteEvent) => void) => {
    const h = (_e: unknown, ev: import('../shared/watch-party').WatchPartyRemoteEvent): void => cb(ev);
    ipcRenderer.on('evt:watchPartyEvent', h as never);
    return () => ipcRenderer.removeListener('evt:watchPartyEvent', h as never);
  },
};

contextBridge.exposeInMainWorld('hud', bridge);

/**
 * **双击切换全屏的专用出口**（HUD 透明区域用）。
 *
 * 单独暴露一个全局函数而不是复用 `hud.exitFullscreen()`：
 * "双击"的语义是**切换**（进/退），方向未知；而主进程的
 * `stage:toggleFullscreen` 走的正是与 mpv 双击、Esc、F 键
 * 完全相同的那一个 `actToggleFullscreen()` —— 四层输入同一份逻辑。
 */
contextBridge.exposeInMainWorld('sbxToggleFullscreen', () => {
  void ipcRenderer.invoke('stage:toggleFullscreen').catch(() => { /* 主进程没就绪 */ });
});

/**
 * **单击画面的专用出口**（v3.3.0）。
 *
 * 全屏时 HUD 是透明命中层，盖在 mpv 之上 —— 不转发的话鼠标根本
 * 到不了 mpv（用户实测"全屏 HUD 出现时点画面不暂停"）。
 * 走 `stage:click` → 主进程的 `actClick()`，与 mpv `MBTN_LEFT`
 * **完全同一份逻辑**（0ms 暂停 + 双击还原）。
 */
contextBridge.exposeInMainWorld('sbxClick', (at?: number) => {
  /** 带上**事件时间戳**：主进程据此还原双击手势，不受 IPC/渲染排队延迟影响 */
  void ipcRenderer.invoke('stage:click', { at: typeof at === 'number' ? at : Date.now() }).catch(() => { /* 主进程没就绪 */ });
});

/**
 * **双击画面的专用出口**（v3.3.0）。
 *
 * 与 `sbxClick` 配对：先单击（主进程 0ms 翻暂停）再双击（主进程还原那一翻
 * 并切全屏）。走 `stage:doubleClick` → `actDoubleClick()`，与 mpv
 * `MBTN_LEFT_DBL` 完全同一份逻辑。不用 `stage:toggleFullscreen`，
 * 那条不带"还原暂停"（双击后视频会莫名其妙停住）。
 */
contextBridge.exposeInMainWorld('sbxDoubleClick', (at?: number) => {
  void ipcRenderer.invoke('stage:doubleClick', { at: typeof at === 'number' ? at : Date.now() }).catch(() => { /* 主进程没就绪 */ });
});
