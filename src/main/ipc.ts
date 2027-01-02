/**
 * **IPC 路由注册表**（Phase 2 模块化重构版）。
 *
 * 职责聚焦：
 *  1. 把 `IpcMap` 里的 124 个通道薄路由到独立领域服务（`FxController` / `PlaybackController` /
 *     `QuarkService` / `LiveService` / `DiscoverService` / `PanSearchService` / `LibraryStore` /
 *     `UpdateService` / `subtitle/service`）；
 *  2. 启动期通过 `assertHandlers()` 强校验契约表与已注册通道 100% 完整；
 *  3. 统一 4Hz 状态泵 `startStatePump` 与事件推送 `pushState / pushFullscreen / pushHudVisible / pushError`。
 */
import { app, BrowserWindow, clipboard, dialog, ipcMain, nativeImage, shell } from 'electron';
import { existsSync, mkdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
  IPC_CHANNELS, type HudMenuKind, type HudSnapshot, type IpcChannel,
} from '../shared/ipc-contract';
import type { DipRect, PlaybackState, ThemeMode, TrackType, Volume } from '../shared/types';
import { appError, dipRect as dipRectOf, fail, ok, volume as mkVolume } from '../shared/types';
import { decideResume } from '../shared/library';
import { nativeStatus } from './win32/native-window';
import { rlog, runtimeLogPath } from './log/runtime-log';
import { MpvEngine } from './stage/mpv-engine';
import { StageCoordinator } from './stage/stage-coordinator';
import type { HudWindow } from './stage/hud-window';
import type { FxStore } from './stage/fx-store';
import type { QuarkService } from './quark/service';
import type { LiveService } from './cctv/live-service';
import type { DiscoverService } from './discover/service';
import type { PanSearchService } from './discover/pan-search';
import type { LibraryStore } from './library/store';
import type { ProgressTracker } from './library/progress';
import type { UpdateService } from './updater/service';
import { INITIAL_UPDATE_STATE } from './updater/service';
import type { WatchPartyService } from './watch-party/service';
import { INITIAL_WATCH_PARTY_STATE } from '../shared/watch-party';
import {
  getDelay as getSubtitleDelay, mountOnline, prepareLocalFile,
  resetLast as resetSubtitleLast, searchOnline, setDelay as setSubtitleDelay,
  stateOf as subtitleStateOf,
} from './subtitle/service';
import { FxController } from './fx/fx-controller';
import { PlaybackController, displayTitleOf } from './playback/playback-controller';
import { MediaSessionOrchestrator } from './session/media-session-orchestrator';
import { hudPlayBrowsedEpisode, hudSelectEpisode } from './hud-episodes';

export { displayTitleOf };

export interface IpcContext {
  readonly mainWindow: BrowserWindow;
  readonly mpv: MpvEngine;
  readonly stage: StageCoordinator;
  readonly hud: HudWindow;
  readonly quark?: QuarkService;
  readonly live?: LiveService;
  readonly discover?: DiscoverService;
  readonly panSearch?: PanSearchService;
  readonly library?: LibraryStore;
  readonly progress?: ProgressTracker;
  readonly fx?: FxStore;
  readonly updater?: UpdateService;
  readonly watchParty?: WatchPartyService;
  readonly onBindWatchPartyControl?: (fn: (opts: {
    readonly action: 'play' | 'pause' | 'seek' | 'speed' | 'heartbeat';
    readonly playback: import('../shared/watch-party').WatchPartyPlayback;
    readonly targetPositionSec: number;
  }) => void) => void;
  readonly mpvExePath: string;
  readonly version: string;
  readonly log: (msg: string) => void;
  readonly setTypingFocus?: (typing: boolean) => void;
  readonly setSmoothTargetFps?: (fps: number, srcFps?: number) => Promise<unknown> | unknown;
  readonly onUiReady?: () => void;
  readonly ensureHud?: () => Promise<boolean>;
}

/** 事件名（内联字符串常量，preload 也内联了一份，测试会比对） */
export function evtName(
  k: 'state' | 'fullscreen' | 'hudVisible' | 'openMenu' | 'closeMenu' | 'snapshot' | 'error' | 'quarkQuality' | 'fx' | 'panPartial' | 'watchParty' | 'watchPartyEvent',
): string {
  return 'evt:' + k;
}

let activePlaybackCtrl: PlaybackController | null = null;
let resetOpenMenuHook: (() => void) | null = null;

export function syncCenterOverlayNow(): void {
  try { activePlaybackCtrl?.syncCenterOverlay(); } catch { /* */ }
}

export function resetOpenMenuKind(): void {
  try { resetOpenMenuHook?.(); } catch { /* */ }
}

export function pushActiveHudSnapshot(): void {
  try { activePlaybackCtrl?.pushHudSnapshot(); } catch { /* */ }
}

export function toggleActiveLivePause(): Promise<boolean | null> {
  return activePlaybackCtrl ? activePlaybackCtrl.toggleLivePause() : Promise.resolve(null);
}

const registered = new Set<IpcChannel>();

function handle<C extends IpcChannel>(
  channel: C,
  fn: (...args: import('../shared/ipc-contract').IpcArgs<C>) => Promise<import('../shared/ipc-contract').IpcRet<C>> | import('../shared/ipc-contract').IpcRet<C>,
): void {
  if (registered.has(channel)) throw new Error(`重复注册 IPC 通道：${channel}`);
  registered.add(channel);
  ipcMain.handle(channel, (_e, ...args) => fn(...(args as import('../shared/ipc-contract').IpcArgs<C>)));
}

/** 启动后必须调用：确认契约表里的每个通道都注册了 */
export function assertHandlers(): void {
  const missing = IPC_CHANNELS.filter((c) => !registered.has(c));
  if (missing.length) {
    throw new Error(`IPC 契约不完整，缺少 handler：${missing.join(', ')}`);
  }
}

export function registerIpc(ctx: IpcContext): void {
  const { mainWindow, mpv, stage, mpvExePath, version, log } = ctx;
  const { discover, library, progress, panSearch, quark, live, updater, watchParty } = ctx;

  const fxCtrl = new FxController({
    mainWindow,
    mpv,
    stage,
    hud: ctx.hud,
    fx: ctx.fx,
    setSmoothTargetFps: ctx.setSmoothTargetFps,
  });

  const playback = new PlaybackController({
    mainWindow,
    mpv,
    stage,
    fxController: fxCtrl,
    quark,
    live,
    library,
    progress,
    hud: ctx.hud,
    ensureHud: ctx.ensureHud,
    watchParty,
    log,
  });
  activePlaybackCtrl = playback;
  ctx.onBindWatchPartyControl?.((opts) => playback.applyWatchPartyControl(opts));
  watchParty?.setReportPositionProvider(() => playback.sampleReportPosition());
  watchParty?.setBarrierActivatedHandler(() => {
    try { playback.onMpvStateTick(mpv.getState()); } catch { /* */ }
  });
  watchParty?.setDisconnectedHandler(() => {
    try { playback.onWatchPartyDisconnected(); } catch { /* */ }
  });

  /** HUD 拖拽进度条/交互保活（单向通知，不改变契约表） */
  ipcMain.removeAllListeners('hud:interacting');
  ipcMain.on('hud:interacting', (_evt, on: unknown) => {
    try { stage.setHudInteracting(!!on); } catch { /* */ }
  });

  /** 央视画面双击（单向 preload 通道，只注册一次） */
  ipcMain.on('cctv:dblclick', (evt) => {
    const emb = stage.embedEngine();
    const wc = emb?.webContents?.();
    if (wc && evt.sender !== wc) return;
    rlog('stage', '央视画面双击 → 切换全屏');
    try { stage.actToggleFullscreen(); } catch { /* 已销毁 */ }
  });

  /* ---------------- 应用 ---------------- */
  handle('app:info', () => {
    const st = nativeStatus();
    return {
      version,
      electron: process.versions.electron ?? '',
      platform: process.platform,
      mpv: {
        ok: existsSync(mpvExePath),
        exe: mpvExePath,
        version: '',
        ...(st.ok ? {} : { reason: st.reason ?? '' }),
      },
      logPath: runtimeLogPath() ?? '',
    };
  });

  handle('app:silent', () => process.env['STARBASE_HIDE_WINDOWS'] === '1');

  let lastThemeMode: ThemeMode = 'light';
  handle('app:theme', (mode: ThemeMode) => {
    lastThemeMode = mode;
    try {
      mainWindow.setTitleBarOverlay(
        mode === 'light'
          ? { color: '#FFFFFF', symbolColor: '#475569', height: 44 }
          : { color: '#0B0D12', symbolColor: '#9CA3AF', height: 44 },
      );
    } catch (e) {
      log('[ipc] setTitleBarOverlay 失败：' + (e instanceof Error ? e.message : String(e)));
    }
  });

  handle('display:list', () => stage.listDisplays());

  handle('app:openExternal', async (raw: string) => {
    const url = String(raw || '');
    let okUrl = false;
    try { okUrl = new URL(url).protocol === 'https:'; } catch { okUrl = false; }
    if (!okUrl) return fail(appError('BAD_INPUT', '只允许打开 https 链接'));
    try { await shell.openExternal(url); return ok(undefined); }
    catch (e) { return fail(appError('NATIVE', '打开浏览器失败：' + (e instanceof Error ? e.message : String(e)))); }
  });
  handle('app:quit', () => { setImmediate(() => { try { app.quit(); } catch { /* */ } }); });

  /* ---------------- 应用内更新 ---------------- */
  handle('updater:state', () => (updater ? updater.getState() : { ...INITIAL_UPDATE_STATE, currentVersion: version }));
  handle('updater:check', async (silent: boolean) => (updater ? updater.check({ silent: !!silent }) : fail(appError('ENGINE', '更新服务未就绪。'))));
  handle('updater:download', async () => (updater ? updater.download() : fail(appError('ENGINE', '更新服务未就绪。'))));
  handle('updater:cancel', () => { if (!updater) return fail(appError('ENGINE', '更新服务未就绪。')); updater.cancel(); return ok(updater.getState()); });
  handle('updater:install', async () => (updater ? updater.install() : fail(appError('ENGINE', '更新服务未就绪。'))));

  /* ---------------- 舞台与窗口栈 ---------------- */
  handle('stage:geometry', () => stage.getGeometry());

  handle('stage:setVideoRect', (rect: DipRect) => {
    if (!rect || rect.width < 2 || rect.height < 2) {
      return fail(appError('BAD_INPUT', '视频区尺寸无效（宽高必须大于 2px）'));
    }
    return stage.setVideoRect(rect).then((r) => (r ? ok(r) : fail(appError('NATIVE', '摆放视频窗口失败'))));
  });

  handle('stage:setRailOpen', (open: boolean) => { stage.setRailOpen(!!open); });

  handle('stage:setSidebarWidth', (w: number) => {
    stage.setSidebarDip(Number(w));
    try { stage.syncMpvBounds('sidebar-width-changed'); } catch { /* */ }
  });

  handle('stage:layoutSnapshot', () => stage.layoutSnapshot());
  handle('stage:win32Snapshot', () => stage.win32Snapshot());

  handle('stage:setFullscreen', async (on: boolean) => {
    try {
      if (on) await ctx.ensureHud?.().catch(() => false);
      const g = await stage.setFullscreen(!!on);
      return ok(g);
    } catch (e) {
      return fail(appError('NATIVE', `全屏切换失败：${e instanceof Error ? e.message : String(e)}`));
    }
  });

  handle('stage:setEngine', async (kind) => {
    try {
      const got = await stage.setEngine(kind);
      if (kind === null) {
        fxCtrl.stopAllWatches();
        try { stage.hideHudForIdle('setEngine(null)'); } catch { /* */ }
      }
      if (kind === 'mpv' && got !== 'mpv') {
        return fail(appError('ENGINE', '播放内核没起来（mpv 启动失败）'));
      }
      return ok(got);
    } catch (e) {
      return fail(appError('ENGINE', `切换引擎失败：${e instanceof Error ? e.message : String(e)}`));
    }
  });

  handle('stage:hideHud', () => {
    try { stage.hideHudForIdle('stage:hideHud'); } catch { /* */ }
  });

  handle('stage:wakeHud', (opts?: { force?: boolean; holdMs?: number }) => {
    try {
      if (opts?.force) return stage.forceWakeHudForVerify({ holdMs: opts.holdMs });
      stage.actMouseMove();
    } catch { /* */ }
    try { return stage.isHudVisible(); } catch { return false; }
  });

  handle('stage:sidePanel', (open: boolean) => {
    try { stage.setSidePanelOpen(!!open); } catch { /* */ }
  });

  handle('stage:toggleFullscreen', () => {
    try { stage.actToggleFullscreen(); } catch { /* */ }
  });

  handle('stage:click', (arg?: { at?: number }) => {
    try { stage.actClick(arg?.at); } catch { /* */ }
  });

  handle('stage:doubleClick', (arg?: { at?: number }) => {
    try { stage.actDoubleClick(arg?.at); } catch { /* */ }
  });

  handle('stage:escape', () => {
    try { stage.actEscape(); } catch { /* */ }
  });
  handle('stage:setModalOpen', (open: boolean) => { stage.setModalOpen(!!open); });
  handle('stage:setCinemaChrome', (on: boolean) => {
    stage.setCinemaChrome(!!on);
    /* v5.1.2：进入沉浸影院壳时即并行预热 HudWindow（对齐夸克 PreCreatePlayerWindow，把 762ms 串行建窗隐藏在 v2/play 请求期间） */
    if (on) void ctx.ensureHud?.().catch(() => false);
    try {
      mainWindow.setTitleBarOverlay(
        on
          ? { color: '#0B0D12', symbolColor: '#D1D5DB', height: 44 }
          : (lastThemeMode === 'light'
            ? { color: '#FFFFFF', symbolColor: '#475569', height: 44 }
            : { color: '#0B0D12', symbolColor: '#9CA3AF', height: 44 }),
      );
    } catch { /* */ }
  });
  handle('stage:setPip', (on: boolean) => {
    try { return ok(stage.setPip(!!on)); }
    catch (e) { return fail(appError('NATIVE', `画中画切换失败：${e instanceof Error ? e.message : String(e)}`)); }
  });
  /* ---------------- 首屏就绪 ---------------- */
  handle('ui:ready', () => {
    try { ctx.onUiReady?.(); } catch { /* */ }
    return { ok: true };
  });

  /* ---------------- mpv 播放内核 ---------------- */
  handle('mpv:available', async () => {
    if (!existsSync(mpvExePath)) {
      return { ok: false, exe: mpvExePath, version: '', reason: `找不到 mpv.exe：${mpvExePath}` };
    }
    const r = await mpv.start();
    return { ok: r.ok, exe: mpvExePath, version: r.version, ...(r.reason ? { reason: r.reason } : {}) };
  });

  handle('mpv:load', (opts) => playback.loadMpv(opts));
  handle('mpv:stop', (opts) => playback.stopMpv(opts));
  handle('mpv:setPaused', async (p: boolean) => { await mpv.setPaused(!!p); playback.notifyWatchPartyPause(!!p); });
  handle('mpv:togglePause', async () => { const n = await mpv.togglePause(); playback.notifyWatchPartyPause(n); return n; });
  handle('mpv:seek', async (s: number) => {
    rlog('seek', `mpv:seek → ${Number(s).toFixed(2)}s`);
    await mpv.seek(s, watchParty?.isConnected() ? { exact: true } : undefined);
    playback.notifyWatchPartySeek(s);
  });
  handle('mpv:seekBy', async (d: number) => {
    await mpv.seekBy(Number(d) || 0);
    playback.notifyWatchPartySeek();
  });
  handle('mpv:setVolume', (v: Volume) => mpv.setVolume(mkVolume(Number(v))));
  handle('mpv:setMuted', (m: boolean) => mpv.setMuted(!!m));
  handle('mpv:setSpeed', async (r: number) => { const n = await mpv.setSpeed(Number(r)); playback.notifyWatchPartySpeed(n); return n; });
  handle('mpv:state', () => mpv.getState());
  handle('mpv:tracks', () => mpv.getTracks());
  handle('mpv:setTrack', async (type: TrackType, id: number) => {
    try { return ok(await mpv.setTrack(type, Number(id))); }
    catch (e) { return fail(appError('ENGINE', `切换轨道失败：${e instanceof Error ? e.message : String(e)}`)); }
  });
  handle('mpv:addSubtitle', async (filePath: string) => {
    try { await mpv.addSubtitle(filePath); playback.pushHudSnapshot(); return ok(undefined); }
    catch (e) { return fail(appError('ENGINE', `加载字幕失败：${e instanceof Error ? e.message : String(e)}`)); }
  });
  handle('mpv:screenshot', async (titleHint?: string) => {
    try {
      const picDir = join(app.getPath('pictures'), '星幕截图');
      mkdirSync(picDir, { recursive: true });
      const now = new Date();
      const pad = (n: number): string => String(n).padStart(2, '0');
      const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
      const rawTitle = String(titleHint || '星幕影院')
        .replace(/[\\/:*?"<>|\r\n]+/g, '_')
        .trim()
        .slice(0, 36) || '星幕影院';
      const outPath = join(picDir, `${rawTitle}_${stamp}.png`);
      const r = await mpv.diagScreenshotToFile(outPath);
      if (!r.ok) return fail(appError('ENGINE', `截图失败：${r.reason ?? '请确认视频正在播放'}`));
      let copied = false;
      try {
        const img = nativeImage.createFromPath(outPath);
        if (!img.isEmpty()) {
          clipboard.writeImage(img);
          copied = true;
        }
      } catch { /* 写剪贴板失败不影响落盘 */ }
      rlog('mpv', `截图已保存：${outPath}（剪贴板=${copied ? '已复制' : '未复制'}）`);
      return ok({ path: outPath, copied });
    } catch (e) {
      return fail(appError('ENGINE', `截图失败：${e instanceof Error ? e.message : String(e)}`));
    }
  });
  handle('mpv:setAspect', async (mode) => {
    try { return ok(await mpv.setAspect(mode)); }
    catch (e) { return fail(appError('ENGINE', `画面比例设置失败：${e instanceof Error ? e.message : String(e)}`)); }
  });
  handle('mpv:setAudioPreset', async (preset) => {
    try { return ok(await mpv.setAudioPreset(preset)); }
    catch (e) { return fail(appError('ENGINE', `音效设置失败：${e instanceof Error ? e.message : String(e)}`)); }
  });
  handle('mpv:diagProps', async (names: string[]) => mpv.diagGetProps(Array.isArray(names) ? names : []));
  handle('mpv:diagScreenshot', async (filePath: string) => {
    const r = await mpv.diagScreenshotToFile(String(filePath || ''));
    return r.ok
      ? ok({ path: String(filePath) })
      : fail(appError('ENGINE', `mpv 截图失败：${r.reason ?? '未知'}`));
  });

  /* ---------------- 字幕系统 ---------------- */
  handle('subtitle:search', async (keyword: string) => {
    const kw = String(keyword || '').trim();
    const lookup = discover
      ? async (q: string) => {
        const pickBest = (list: readonly { title: string; year?: string; originalTitle?: string }[], want: string) => {
          const wNorm = want.replace(/[\s：:·•・\-–—()（）[\]【】]/g, '').toLowerCase();
          let best = list[0]!;
          let bestScore = -999;
          for (const x of list) {
            const tNorm = String(x.title || '').replace(/[\s：:·•・\-–—()（）[\]【】]/g, '').toLowerCase();
            let s = 0;
            if (tNorm === wNorm) s += 100;
            else if (tNorm.startsWith(wNorm) || wNorm.startsWith(tNorm)) s += 60;
            else if (tNorm.includes(wNorm) || wNorm.includes(tNorm)) s += 30;
            else s -= 40;
            if (x.originalTitle && /[A-Za-z]{3}/.test(x.originalTitle)) s += 15;
            if (s > bestScore) { bestScore = s; best = x; }
          }
          return bestScore >= 0 ? best : null;
        };
        const r = await discover.search(q);
        let hit = r.ok && r.data.length ? pickBest(r.data, q) : null;
        /** 完整副标题搜不到时（如《戴高乐之战：淬炼时代》vs 豆瓣译名），退主标题补查一次 */
        if (!hit && /[：:·\-–—]/.test(q)) {
          const mainPart = q.split(/[：:·\-–—]/)[0]!.trim();
          if (mainPart.length >= 2) {
            const r2 = await discover.search(mainPart);
            if (r2.ok && r2.data.length) hit = pickBest(r2.data, mainPart);
          }
        }
        if (!hit) return null;
        return {
          title: hit.title,
          ...(hit.year ? { year: hit.year } : {}),
          ...(hit.originalTitle ? { originalTitle: hit.originalTitle } : {}),
        };
      }
      : null;
    return searchOnline(kw, { lookup });
  });

  handle('subtitle:mountOnline', async (id: string) => {
    try {
      const r = await mountOnline(String(id || ''));
      if ('error' in r) return fail(appError('BAD_INPUT', r.error));
      return ok(await playback.applySubtitleMount(r));
    } catch (e) {
      return fail(appError('ENGINE', `挂载在线字幕失败：${e instanceof Error ? e.message : String(e)}`));
    }
  });

  handle('subtitle:pickLocal', async (videoStem?: string) => {
    const r = await dialog.showOpenDialog(mainWindow, {
      title: '选择字幕文件',
      properties: ['openFile'],
      filters: [
        { name: '字幕', extensions: ['srt', 'ass', 'ssa', 'vtt', 'zip'] },
        { name: '全部文件', extensions: ['*'] },
      ],
    });
    if (r.canceled || !r.filePaths.length) return fail(appError('BAD_INPUT', '没有选择文件'));
    try {
      const m = prepareLocalFile(r.filePaths[0] as string, String(videoStem || ''));
      if ('error' in m) return fail(appError('BAD_INPUT', m.error));
      return ok(await playback.applySubtitleMount(m));
    } catch (e) {
      return fail(appError('ENGINE', `加载字幕失败：${e instanceof Error ? e.message : String(e)}`));
    }
  });

  handle('subtitle:mountPath', async (filePath: string, label?: string) => {
    try {
      const m = prepareLocalFile(String(filePath || ''), String(label || ''));
      if ('error' in m) return fail(appError('BAD_INPUT', m.error));
      return ok(await playback.applySubtitleMount(m));
    } catch (e) {
      return fail(appError('ENGINE', `挂载字幕失败：${e instanceof Error ? e.message : String(e)}`));
    }
  });

  handle('subtitle:setDelay', async (sec: number) => {
    try { return ok(await setSubtitleDelay(mpv, Number(sec))); }
    catch (e) { return fail(appError('ENGINE', `设置字幕延迟失败：${e instanceof Error ? e.message : String(e)}`)); }
  });

  handle('subtitle:getDelay', async () => getSubtitleDelay(mpv));
  handle('subtitle:state', async () => subtitleStateOf(await getSubtitleDelay(mpv)));
  handle('subtitle:reset', async () => { resetSubtitleLast(); });
  handle('subtitle:hudFocus', (on: boolean) => {
    try { return ctx.hud.setTypingFocusable(!!on); } catch { return false; }
  });

  /* ---------------- 画面增强 / 丝滑补帧 ---------------- */
  handle('fx:get', () => fxCtrl.getSettings());
  handle('fx:set', async (patch) => fxCtrl.set(patch));
  handle('fx:reset', () => fxCtrl.reset());
  handle('fx:fps', () => fxCtrl.fps());

  /* ---------------- 主界面控制 & HUD ---------------- */
  handle('ui:pickLocalVideo', async () => {
    const r = await dialog.showOpenDialog(mainWindow, {
      title: '选择本地视频',
      properties: ['openFile'],
      filters: [
        { name: '视频', extensions: ['mp4', 'mkv', 'avi', 'mov', 'webm', 'ts', 'm2ts', 'flv', 'wmv', 'm4v'] },
        { name: '全部文件', extensions: ['*'] },
      ],
    });
    if (r.canceled || !r.filePaths.length) return { canceled: true };
    const p = r.filePaths[0] as string;
    return { canceled: false, path: p, name: basename(p) };
  });

  let openMenuKind: HudMenuKind | null = null;
  let menuReqSeq = 0;
  resetOpenMenuHook = () => {
    openMenuKind = null;
    menuReqSeq++;
  };

  handle('ui:openHudMenu', async (req) => {
    const seq = ++menuReqSeq;
    await ctx.ensureHud?.().catch(() => false);
    if (seq !== menuReqSeq) return;
    const same = openMenuKind === req.kind;
    if (req.toggleOff || same) {
      openMenuKind = null;
      stage.setMenuOpen(false);
      ctx.hud.send(evtName('closeMenu'), null);
      return;
    }
    openMenuKind = req.kind;
    stage.setMenuOpen(true);
    const g = stage.getGeometry();
    const offX = g.fullscreen ? 0 : Math.round(g.videoDip.left);
    const offY = g.fullscreen ? 0 : Math.round(g.videoDip.top);
    const hudReq = {
      ...req,
      anchorDip: dipRectOf(
        req.anchorDip.left - offX,
        req.anchorDip.top - offY,
        req.anchorDip.width,
        req.anchorDip.height,
      ),
    };
    const paint = (snap: HudSnapshot): void => {
      if (seq !== menuReqSeq || openMenuKind !== req.kind) return;
      ctx.hud.send(evtName('snapshot'), snap);
      ctx.hud.send(evtName('state'), mpv.getState());
      ctx.hud.send(evtName('openMenu'), hudReq);
    };
    /* v5.1.2：同步快照 0ms 立即弹菜单（含已缓存轨道与画质档），后台再补刷最新轨道列表，彻底消除点倍速/画质卡顿 */
    try {
      paint(playback.snapshot());
    } catch {
      ctx.hud.send(evtName('openMenu'), hudReq);
    }
    void playback.snapshotHud().then((fresh) => {
      if (seq !== menuReqSeq || openMenuKind !== req.kind) return;
      ctx.hud.send(evtName('snapshot'), fresh);
    }).catch(() => { /* */ });
  });

  handle('ui:closeMenus', () => {
    openMenuKind = null;
    menuReqSeq++;
    stage.setMenuOpen(false);
    ctx.hud.send(evtName('closeMenu'), null);
  });

  handle('ui:fullscreenState', () => stage.getFullscreenState());
  handle('ui:typingFocus', (typing: boolean) => {
    try { ctx.setTypingFocus?.(!!typing); } catch { /* */ }
  });

  handle('hud:attach', () => playback.snapshotHud());
  handle('hud:state', () => playback.snapshotHud());
  handle('hud:menuChanged', (open: boolean) => {
    if (!open) { openMenuKind = null; menuReqSeq++; }
    stage.setMenuOpen(!!open);
    if (!open) {
      try { ctx.mainWindow.webContents.send(evtName('closeMenu'), null); } catch { /* */ }
    }
  });

  /* ---------------- 夸克网盘 ---------------- */
  const noQuark = () => fail(appError('UNKNOWN', '夸克模块没启动，请重启软件'));

  handle('quark:login', async () => (quark ? quark.login(mainWindow) : noQuark()));
  handle('quark:status', async () => (quark
    ? quark.status()
    : { loggedIn: false, nickname: '', vip: false, usedBytes: -1, totalBytes: -1, reason: '夸克模块没启动' }));
  handle('quark:logout', async () => { if (quark) await quark.logout(); });
  handle('quark:list', async (fid: string, opts?: { force?: boolean }) => (quark ? quark.list(fid, opts ?? {}) : noQuark()));
  handle('quark:search', async (kw: string) => (quark ? quark.search(kw) : noQuark()));
  handle('quark:mkdir', async (parentFid: string, name: string) => (quark ? quark.api.mkdir(parentFid, name) : noQuark()));
  /** v5.0.0：主进程统一媒体会话编排器（收口全部点播切集/网盘/历史续播/远端同步） */
  const session = new MediaSessionOrchestrator({ playback, quark, live, watchParty, log });
  const runQuarkPlay = (
    label: string,
    prepare: () => Promise<import('../shared/types').Result<import('../shared/ipc-contract').SharePlayResult>>,
    titleHint?: string,
    opts?: { readonly episodeSwitch?: boolean; readonly intent?: import('./session/media-session-orchestrator').VodLaunchIntent },
  ) => session.runQuarkPlay(label, prepare, titleHint, opts);

  handle('quark:resolveShare', async (rawText: string) => (quark ? quark.resolve(rawText) : noQuark()));
  handle('quark:browseShare', async (req) => (quark ? quark.browseShare(req) : noQuark()));

  handle('quark:playShareFile', async (req) => {
    if (!quark) return noQuark();
    void ctx.ensureHud?.().catch(() => false);
    if (!mpv.isReady()) void mpv.start().catch(() => { /* */ });
    log(`[play] 选集起播 → share=${req.shareId} pdir=${req.pdirFid} idx=${req.index}/${req.videos.length}`);
    const intent = req.resumeHistory ? 'history_resume' : 'episode_switch';
    return runQuarkPlay('选集起播', () => quark.playShareFile(req), req.titleHint, { intent, episodeSwitch: intent === 'episode_switch' });
  });

  handle('quark:playShare', async (req) => {
    if (!quark) return noQuark();
    void ctx.ensureHud?.().catch(() => false);
    if (!mpv.isReady()) void mpv.start().catch(() => { /* */ });
    log(`[play] 分享起播 → fast=${req.fast === true ? '是' : '否'}`);
    return runQuarkPlay('分享起播', () => quark.playShare(req.rawText, {
      fast: req.fast === true,
      ...(typeof req.episodeIndex === 'number' ? { episodeIndex: req.episodeIndex } : {}),
      ...(req.episodeFid ? { episodeFid: req.episodeFid } : {}),
      ...(req.episodeName ? { episodeName: req.episodeName } : {}),
    }), req.titleHint, { intent: 'share_play' });
  });

  handle('quark:playFile', async (req) => {
    if (!quark) return noQuark();
    void ctx.ensureHud?.().catch(() => false);
    if (!mpv.isReady()) void mpv.start().catch(() => { /* */ });
    const fid = typeof req === 'string' ? req : req?.fid;
    log(`[play] 点播网盘文件 → fid=${String(fid || '').slice(0, 10)}…`);
    return runQuarkPlay('网盘直链准备', () => quark.playOwnFile(req), undefined, { intent: 'drive_play' });
  });

  handle('quark:ownerTag', async () => (quark ? quark.ensureOwnerTag() : ''));

  handle('quark:selectEpisode', async (index: number) => {
    if (!quark) return noQuark();
    log(`[play] 请求切集 → index=${index}`);
    return runQuarkPlay('切集', () => quark.selectEpisode(Number(index) || 0), undefined, { intent: 'episode_switch', episodeSwitch: true });
  });

  handle('quark:stepEpisode', async (delta: number) => session.stepEpisode(Number(delta) || 1));

  handle('quark:cacheStats', () => (quark
    ? quark.cacheStats()
    : { sessionBytes: 0, totalBytes: 0, maxBytes: 0, chunks: 0, pinnedChunks: 0, speedBps: 0, inflight: 0, hitBytes: 0, servedBytes: 0 }));
  handle('quark:cacheConfig', () => (quark ? quark.cacheConfig() : { dir: '', maxBytes: 0, autoCleanCloud: true }));
  handle('quark:setCacheConfig', async (patch) => (quark ? quark.setCacheConfig(patch) : { dir: '', maxBytes: 0, autoCleanCloud: true }));
  handle('quark:cleanLocal', async () => (quark ? quark.cleanLocal() : noQuark()));
  handle('quark:cleanCloud', async () => (quark ? quark.cleanCloud() : noQuark()));
  handle('quark:setQuality', (id: string) => playback.setQuarkQuality(id));
  handle('quark:playMeta', () => (quark ? quark.playMeta() : null));
  handle('quark:streamUrl', () => (quark ? quark.currentStreamUrl() : null));

  /* ---------------- 全屏 HUD 选集 / 切目录（v4.6.6） ---------------- */
  const hudEp = { quark, run: runQuarkPlay };
  handle('hud:selectEpisode', (i) => hudSelectEpisode(hudEp, i)); handle('hud:playBrowsedEpisode', (i) => hudPlayBrowsedEpisode(hudEp, i));

  /* ---------------- 直播与央视 ---------------- */
  const noLive = () => fail(appError('UNKNOWN', '直播模块没启动，请重启软件'));

  handle('live:catalog', () => (live ? live.catalog() : []));
  handle('live:playMeta', async () => (live ? live.playMeta() : null));
  handle('live:playChannel', (id: string) => playback.playLiveChannel(id));
  handle('live:stepChannel', (delta: number) => playback.stepLiveChannel(delta));
  handle('live:stop', () => playback.stopLive());
  handle('live:hideNow', () => {
    try { stage.embedEngine()?.hideView?.(); } catch { /* */ }
  });
  handle('live:setVolume', async (v: number) => {
    const n = Math.max(0, Math.min(100, Math.round(Number(v) || 0)));
    if (live) return live.setVolume(n);
    return Number(await mpv.setVolume(mkVolume(n)));
  });
  handle('live:togglePause', () => playback.toggleLivePause());
  handle('cctv:login', async () => {
    if (!live) return noLive();
    const r = await live.login();
    if (r.ok) await playback.afterLiveStarted();
    return r;
  });
  handle('cctv:status', async () => (live ? live.status() : { loggedIn: false, nickname: '', reason: '直播模块没启动' }));
  handle('cctv:loginWindowBox', () => (live ? live.loginWindowBox() : null));
  handle('cctv:logout', async () => {
    if (live) {
      await live.logout();
      await playback.afterLiveStarted();
    }
  });
  handle('cctv:qualities', async () => (live ? live.qualities() : []));
  handle('cctv:setQuality', async (id: string) => {
    if (!live) return { ok: false, qualityId: String(id || ''), label: '', error: '直播模块没启动' };
    return live.setQuality(String(id || ''));
  });
  handle('live:sources', () => (live ? live.sources() : []));
  handle('live:addSource', async (input) => (live ? live.addSource(input) : noLive()));
  handle('live:removeSource', (id: string) => (live ? live.removeSource(String(id || '')) : noLive()));
  handle('live:pickSourceFile', async () => {
    const r = await dialog.showOpenDialog(mainWindow, {
      title: '选择直播源文件',
      properties: ['openFile'],
      filters: [
        { name: '直播源', extensions: ['m3u', 'm3u8', 'txt'] },
        { name: '全部文件', extensions: ['*'] },
      ],
    });
    if (r.canceled || !r.filePaths.length) return { canceled: true };
    const p = r.filePaths[0] as string;
    return { canceled: false, path: p, name: basename(p) };
  });
  handle('live:captureFrame', async () => (live ? live.captureFrame() : noLive()));
  handle('live:embedDiag', () => (live
    ? live.embedDiag()
    : {
      mounted: false, pageUrl: '', engineKind: null, isolatorLoaded: false,
      hiddenSiblings: 0, hiddenOverlays: 0, hasVideo: false, currentChannel: '',
    }));

  /* ---------------- 发现大厅与搜盘 ---------------- */
  const noDiscover = () => fail(appError('UNKNOWN', '发现大厅未启用。'));
  handle('discover:list', async (cat, sort, start, opts2) => (discover
    ? discover.list(cat, sort, Number(start) || 0, opts2 ?? {})
    : noDiscover()));
  handle('discover:search', async (q) => (discover ? discover.search(String(q || '')) : noDiscover()));
  handle('discover:detail', async (id, posterHint) => (discover
    ? discover.detail(String(id || ''), String(posterHint || ''))
    : noDiscover()));
  handle('discover:poster', async (u) => (discover ? discover.poster(String(u || '')) : noDiscover()));
  handle('discover:posters', async (urls) => (discover
    ? discover.posters(Array.isArray(urls) ? urls.map(String) : [])
    : {}));
  handle('discover:stats', () => (discover
    ? discover.stats()
    : { mem: 0, posters: 0, details: 0, diskDir: null }));

  handle('discover:panSearch', async (q, opts2) => {
    if (!panSearch) return fail(appError('UNKNOWN', '搜盘未启用。'));
    const searchId = Number(opts2?.searchId) || 0;
    const onPartial = searchId > 0
      ? (p: { query: string; items: readonly import('../shared/discover').PanResource[]; sources: readonly import('../shared/discover').PanSourceStat[]; done: boolean; firstMs?: number; cached?: boolean; weak?: boolean }): void => {
        try { mainWindow.webContents.send(evtName('panPartial'), { searchId, ...p }); } catch { /* 窗口关了 */ }
      }
      : undefined;
    return ok(await panSearch.search(String(q || ''), { ...(opts2 ?? {}), onPartial }));
  });
  handle('discover:panSearchMore', async (q) => (panSearch
    ? ok(await panSearch.searchMore(String(q || '')))
    : fail(appError('UNKNOWN', '搜盘未启用。'))));
  handle('discover:panSources', () => (panSearch ? panSearch.listSources() : []));
  handle('discover:savePanSources', (list) => {
    if (!panSearch) return fail(appError('UNKNOWN', '搜盘未启用。'));
    return ok(panSearch.saveSources(Array.isArray(list) ? list : []));
  });

  /* ---------------- 观看记录 / 收藏 ---------------- */
  handle('library:history', () => (library ? library.listHistory() : []));
  handle('library:upsertHistory', (input) => (library
    ? library.upsertHistory(input)
    : ({ ...input, id: input.id ?? '', percent: 0, updatedAt: 0 })));
  handle('library:removeHistory', (id) => (library ? library.removeHistory(String(id || '')) : false));
  handle('library:clearHistory', () => (library ? library.clearHistory() : 0));
  handle('library:resumeHint', (id) => {
    const none = { resume: false, atSec: 0, percent: 0, currentTime: 0, duration: 0, reason: 'invalid' as const };
    if (!library) return none;
    const h = library.getHistory(String(id || ''));
    if (!h) return none;
    const d = decideResume(h.currentTime, h.duration);
    return {
      resume: d.action === 'resume',
      atSec: d.action === 'resume' ? d.atSec : 0,
      percent: h.percent,
      currentTime: h.currentTime,
      duration: h.duration,
      reason: d.action === 'resume' ? ('' as const) : d.reason,
    };
  });
  handle('library:favorites', () => (library ? library.listFavorites() : []));
  handle('library:addFavorite', (input) => (library
    ? library.addFavorite(input)
    : ({ ...input, id: input.id ?? '', updatedAt: 0 })));
  handle('library:removeFavorite', (id) => (library ? library.removeFavorite(String(id || '')) : false));
  handle('library:toggleFavorite', (input) => (library ? library.toggleFavorite(input) : { favorited: false, entry: null }));
  handle('library:stats', () => (library ? library.stats() : { history: 0, favorites: 0, dir: '' }));
  handle('library:trackingId', () => (progress ? progress.currentId() : null));

  /* ---------------- 一起看（v4.5.0） ---------------- */
  const noWp = () => fail(appError('UNKNOWN', '一起看模块未启动'));
  handle('party:state', () => (watchParty ? watchParty.getState() : INITIAL_WATCH_PARTY_STATE));
  handle('party:connect', (req) => (watchParty ? watchParty.connect(req) : noWp()));
  handle('party:leave', () => (watchParty ? watchParty.leave() : INITIAL_WATCH_PARTY_STATE));
  handle('party:joinRemembered', () => (watchParty ? watchParty.joinRemembered() : noWp()));
  handle('party:updateConfig', (p) => (watchParty ? watchParty.updateConfig(p) : INITIAL_WATCH_PARTY_STATE));
  handle('party:updateSavedRoom', (c, p) => (watchParty ? watchParty.updateSavedRoom(c, p) : INITIAL_WATCH_PARTY_STATE));
  handle('party:removeSavedRoom', (c) => (watchParty ? watchParty.removeSavedRoom(c) : INITIAL_WATCH_PARTY_STATE));
  handle('party:setHostOnly', (on) => (watchParty ? watchParty.setHostOnly(on) : noWp()));
  handle('party:sendChat', (text) => (watchParty ? watchParty.sendChat(text) : noWp()));
  handle('party:syncAfterMediaReady', () => { playback.syncWatchPartyWhenReady(); });
  handle('party:pushCurrentMedia', () => (watchParty ? watchParty.pushLocalMedia() : noWp())); handle('party:skipBarrier', () => playback.skipWatchPartyBarrier());
  handle('party:pullAnchor', () => watchParty?.requestLiveAnchor()); handle('party:abortPendingSync', (r) => watchParty?.abortPendingSync(String(r || '加载失败')));
  handle('party:executeRemoteSync', (media) => session.executeRemoteMediaSync(media));
}

/* ============================================================
   事件推送（4Hz 单源状态泵）
   ============================================================ */

export function startStatePump(ctx: IpcContext): () => void {
  const PUMP_THROTTLE_MS = 250;
  let lastKey = '';
  let lastPaused: boolean | null = null;
  let dirty = false;
  let timer: NodeJS.Timeout | null = null;

  /*
    v4.6.7：**空闲时不排定时器**。
    旧版是 `setInterval(250ms)` 常驻：即使暂停在首页、根本没在播，
    每秒也要被唤醒 4 次去算一次 key。这在笔记本电池上白耗，
    而且每次唤醒都要跨 IPC 读一遍 mpv 状态。
    现在改成"有事件才续命"的自续定时器：事件来了排一次，
    仍然在播就继续排；暂停后自然停摆，等下一条事件重新点火。
  */
  const arm = (): void => {
    if (timer) return;
    timer = setTimeout(tick, PUMP_THROTTLE_MS);
    timer.unref?.();
  };

  const tick = (): void => {
    timer = null;
    if (!dirty) return;
    dirty = false;
    let playing = false;
    let paused = true;
    try {
      const s = ctx.mpv.getState();
      playing = !!s.playing && !!s.fileLoaded;
      paused = !!s.paused;
    } catch { /* mpv 已销毁 */ }
    const k = currentKey(ctx);
    lastPaused = paused;
    if (k !== lastKey) { lastKey = k; pushState(ctx); }
    /* 只有真正在播（且没暂停）才继续泵；否则交给下一条事件 */
    if (playing && !paused) arm();
  };

  const unsub = ctx.mpv.onEvent(() => {
    dirty = true;
    const p = !!ctx.mpv.getState().paused;
    if (lastPaused !== null && p !== lastPaused) {
      lastPaused = p;
      lastKey = currentKey(ctx);
      dirty = false;
      pushState(ctx);
      return;
    }
    arm();
  });
  return () => { unsub(); if (timer) clearTimeout(timer); timer = null; };
}

function currentKey(ctx: IpcContext): string {
  try {
    const s = ctx.mpv.getState();
    return [
      s.playing ? 1 : 0, s.paused ? 1 : 0,
      s.fileLoaded ? 1 : 0, s.pausedForCache ? 1 : 0, s.seeking ? 1 : 0,
      Math.round((s.positionSec ?? 0) * 10),
      Math.round((s.bufferedSec ?? 0) * 2),
      s.durationSec ?? 0, s.volume ?? 0, s.muted ? 1 : 0,
      s.speed ?? 1, s.ready ? 1 : 0, s.width ?? 0, s.height ?? 0,
    ].join('|');
  } catch { return ''; }
}

function both(ctx: IpcContext, evt: string, payload: unknown): void {
  try { ctx.mainWindow.webContents.send(evt, payload); } catch { /* 窗口关了 */ }
  if (evt === evtName('state')) {
    let visible = true;
    try { visible = ctx.hud.isVisible(); } catch { visible = true; }
    if (!visible) return;
  }
  try { ctx.hud.send(evt, payload); } catch { /* */ }
}

export function pushState(ctx: IpcContext): void {
  let s: PlaybackState;
  try { s = ctx.mpv.getState(); } catch { return; }
  try { ctx.progress?.onState(s); } catch { /* */ }
  try { activePlaybackCtrl?.onMpvStateTick(s); } catch { /* */ }
  both(ctx, evtName('state'), s);
}

export function pushFullscreen(ctx: IpcContext, hudVisible: boolean): void {
  const st = ctx.stage.getFullscreenState();
  both(ctx, evtName('fullscreen'), {
    fullscreen: st.fullscreen,
    hudVisible,
    menuOpen: st.menuOpen,
  });
}

export function pushHudVisible(ctx: IpcContext, visible: boolean): void {
  both(ctx, evtName('hudVisible'), visible);
}

export function pushError(ctx: IpcContext, message: string): void {
  both(ctx, evtName('error'), message);
}
