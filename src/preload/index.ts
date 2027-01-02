/**
 * **强类型 preload 桥**。
 *
 * ⚠⚠ **sandbox: true 的 preload 里只能 `require('electron')`**。
 * 实测（本轮真机启动）：
 *   · `require('../shared/ipc-contract')` → `module not found: ../shared/ipc-contract`
 *   · `require('./contract-copy')`（**同目录**）→ `module not found: ./contract-copy`
 * 也就是说**除了 electron 内置模块，任何 require 都会失败**，而且失败得很安静
 * （preload 整个不生效 → 渲染层 `window.star` undefined → 界面报"IPC 桥未注入"）。
 *
 * 所以白名单必须**内联成字面量**。一致性由单测保证：
 * tests/ipc-contract.test.ts 会把这里的数组与 src/shared/ipc-contract.ts 逐项比对。
 */
import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { IpcArgs, IpcChannel, IpcEventName, IpcEvents, IpcRet } from '../shared/ipc-contract';

/* eslint-disable @typescript-eslint/no-unused-vars */

/** 与 src/shared/ipc-contract.ts 的 IPC_CHANNELS **逐项一致**（单测校验） */
const CHANNELS: readonly string[] = [
  'app:info',
  'app:theme',
  'app:openExternal',
  'app:quit',
  'app:silent',
  'display:list',
  'stage:geometry',
  'stage:setVideoRect',
  'stage:setRailOpen',
  'stage:setSidebarWidth',
  'stage:setFullscreen',
  'stage:setEngine',
  'stage:layoutSnapshot',
  /**
   * 真机验收诊断：真实 Win32 几何（物理像素）+ 真实窗口可见性。
   * `verify:real` 靠它断言"mpv 有没有真的压住底栏"，DIP 快照不足以判定。
   */
  'stage:win32Snapshot',
  'stage:setModalOpen',
  'stage:setCinemaChrome',
  'stage:setPip',
  'mpv:available',
  'mpv:load',
  'mpv:stop',
  'mpv:setPaused',
  'mpv:togglePause',
  'mpv:seek',
  'mpv:seekBy',
  'mpv:setVolume',
  'mpv:setMuted',
  'mpv:setSpeed',
  'mpv:state',
  'mpv:tracks',
  'mpv:setTrack',
  'mpv:addSubtitle',
  'mpv:screenshot',
  'mpv:setAspect',
  'mpv:setAudioPreset',
  /* ---- v4.2.0 字幕系统（搜索/挂载/延迟）---- */
  'subtitle:search',
  'subtitle:mountOnline',
  'subtitle:pickLocal',
  'subtitle:mountPath',
  'subtitle:setDelay',
  'subtitle:getDelay',
  'subtitle:state',
  'subtitle:reset',
  'subtitle:hudFocus',
  /* ---- 真机验收诊断（读 mpv 自身属性 / 导出渲染帧）---- */
  'mpv:diagProps',
  'mpv:diagScreenshot',
  /* ---- v3.3.0 画面增强 / 丝滑补帧 ---- */
  'fx:get',
  'fx:set',
  'fx:reset',
  'fx:fps',
  'ui:pickLocalVideo',
  'ui:openHudMenu',
  'ui:closeMenus',
  'ui:fullscreenState',
  'ui:typingFocus',
  'hud:attach',
  'hud:state',
  'hud:menuChanged',
  /* ---- 夸克网盘（阶段 2）---- */
  'quark:login',
  'quark:status',
  'quark:logout',
  'quark:list',
  'quark:search',
  'quark:mkdir',
  'quark:resolveShare',
  'quark:browseShare',
  'quark:playShare',
  'quark:playShareFile',
  'quark:playFile',
  'quark:ownerTag',
  'quark:selectEpisode',
  'quark:stepEpisode',
  'quark:cacheStats',
  'quark:playMeta',
  'quark:streamUrl',
  'quark:setQuality',
  'quark:cacheConfig',
  'quark:setCacheConfig',
  'quark:cleanLocal',
  'quark:cleanCloud',
  /* ---- 直播：央视 18 台 / 精选卫视 / 自定义源（阶段 3）---- */
  'live:catalog',
  'live:playMeta',
  'live:playChannel',
  'live:stepChannel',
  'live:stop',
  'live:hideNow',
  'stage:hideHud',
  'stage:wakeHud',
  'stage:toggleFullscreen',
  'stage:escape',
  /** v3.3.0：HUD 透明命中层的单击转发（与 mpv MBTN_LEFT 同一份 actClick） */
  'stage:click',
  /** v3.3.0：HUD 透明命中层的双击转发（与 mpv MBTN_LEFT_DBL 同一份 actDoubleClick） */
  'stage:doubleClick',
  'live:setVolume',
  /** v4.0.4：直播暂停（央视走内嵌 video，卫视走 mpv，主进程分派） */
  'live:togglePause',
  /** v4.0.4：右侧「画面增强」面板开合上报（主进程 actClick 用） */
  'stage:sidePanel',
  'cctv:login',
  'cctv:status',
  'cctv:logout',
  'cctv:loginWindowBox',
  'cctv:qualities',
  'cctv:setQuality',
  'live:sources',
  'live:addSource',
  'live:removeSource',
  'live:pickSourceFile',
  /* ---- 发现大厅（阶段 4）---- */
  'discover:list',
  'discover:search',
  'discover:detail',
  'discover:poster',
  'discover:posters',
  'discover:stats',
  /* ---- 发现大厅：公共夸克搜盘（v3.1.0）---- */
  'discover:panSearch',
  'discover:panSearchMore',
  'discover:panSources',
  'discover:savePanSources',
  /* ---- 观看记录 / 我的收藏（阶段 4）---- */
  'library:history',
  'library:upsertHistory',
  'library:removeHistory',
  'library:clearHistory',
  'library:resumeHint',
  'library:favorites',
  'library:addFavorite',
  'library:removeFavorite',
  'library:toggleFavorite',
  'library:stats',
  'library:trackingId',
  /* ---- 应用内更新（v3.5.0）---- */
  'updater:check',
  'updater:download',
  'updater:cancel',
  'updater:install',
  'updater:state',
  /* ---- 诊断（仅自动化验收用）---- */
  'live:captureFrame',
  'live:embedDiag',
  /* ---- 首屏骨架退场（v4.0.2）---- */
  'ui:ready',
  /* ---- 一起看（v4.5.0）---- */
  'party:state',
  'party:connect',
  'party:leave',
  'party:joinRemembered',
  'party:updateConfig',
  'party:updateSavedRoom',
  'party:removeSavedRoom',
  'party:setHostOnly',
  'party:sendChat',
  'party:syncAfterMediaReady',
  'party:pushCurrentMedia',
  'party:skipBarrier',
  'party:pullAnchor',
  'party:abortPendingSync',
  'party:executeRemoteSync',
  'hud:selectEpisode',
  'hud:playBrowsedEpisode',
];

/** 与 IPC_EVENTS 逐项一致（单测校验） */
const EVENTS: readonly string[] = [
  'evt:state', 'evt:fullscreen', 'evt:hudVisible',
  'evt:openMenu', 'evt:closeMenu', 'evt:snapshot', 'evt:error', 'evt:closePlayback',
  'evt:quarkQuality', 'evt:updateState', 'evt:fx', 'evt:panPartial',
  'evt:watchParty', 'evt:watchPartyEvent',
];

const CHANNEL_SET = new Set(CHANNELS);
const EVENT_SET = new Set(EVENTS);

const bridge = {
  invoke<C extends IpcChannel>(channel: C, ...args: IpcArgs<C>): Promise<IpcRet<C>> {
    if (!CHANNEL_SET.has(channel)) {
      return Promise.reject(new Error(`未知 IPC 通道：${String(channel)}`));
    }
    return ipcRenderer.invoke(channel, ...args) as Promise<IpcRet<C>>;
  },

  on<E extends IpcEventName>(event: E, cb: (payload: IpcEvents[E]) => void): () => void {
    if (!EVENT_SET.has(event)) return () => { /* 无操作 */ };
    const handler = (_e: unknown, payload: IpcEvents[E]): void => cb(payload);
    ipcRenderer.on(event, handler as never);
    return () => ipcRenderer.removeListener(event, handler as never);
  },

  /**
   * 拖入文件的**真实磁盘路径**。
   *
   * Electron 32+ 移除了 `File.path`（实测 `'path' in new File()` === false），
   * 必须走 `webUtils.getPathForFile(file)`。渲染进程拿不到 webUtils（它只在 preload 里），
   * 所以在这里转一道 —— 少了这一步，拖拽播放会永远提示"拿不到路径"。
   */
  pathForFile(file: File): string {
    try { return webUtils.getPathForFile(file) || ''; } catch { return ''; }
  },
};

contextBridge.exposeInMainWorld('star', bridge);
