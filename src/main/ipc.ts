/**
 * **IPC 注册**：把 `IpcMap` 里每个通道都注册成 handler。
 *
 * 关键设计：`assertHandlers()` 在启动时检查"契约表里的每个通道是否都有 handler"，
 * 缺一个就**直接报错退出**。这样"界面调了没注册的方法"在启动期就爆，
 * 而不是等用户点下去才 `No handler registered`（旧项目的典型症状）。
 */
import { BrowserWindow, dialog, ipcMain, app } from 'electron';
import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import { IPC_CHANNELS, type IpcChannel, type HudSnapshot, type SharePlayResult } from '../shared/ipc-contract';
import type { DipRect, PlaybackState, Result, ThemeMode, TrackType, Volume } from '../shared/types';
import { appError, fail, ok, volume as mkVolume } from '../shared/types';
import { MpvEngine } from './stage/mpv-engine';
import { StageCoordinator } from './stage/stage-coordinator';
import type { HudWindow } from './stage/hud-window';
import type { QuarkService } from './quark/service';
import type { LiveService } from './cctv/live-service';
import { nativeStatus } from './win32/native-window';

export interface IpcContext {
  readonly mainWindow: BrowserWindow;
  readonly mpv: MpvEngine;
  readonly stage: StageCoordinator;
  readonly hud: HudWindow;
  /** 夸克服务（阶段 2）。未注入时夸克通道返回白话错误而不是崩。 */
  readonly quark?: QuarkService;
  /** 直播服务（阶段 3）：央视 18 台 + 精选卫视 + 自定义源 */
  readonly live?: LiveService;
  readonly mpvExePath: string;
  readonly version: string;
  readonly log: (msg: string) => void;
}

/** 事件名（内联字符串常量，preload 也内联了一份，测试会比对） */
function evtName(k: 'state' | 'fullscreen' | 'hudVisible' | 'openMenu' | 'closeMenu' | 'snapshot' | 'error'): string {
  return 'evt:' + k;
}

/** 已注册通道集合（`assertHandlers` 用） */
const registered = new Set<IpcChannel>();

function handle<C extends IpcChannel>(
  channel: C,
  fn: (...args: import('../shared/ipc-contract').IpcArgs<C>) => Promise<import('../shared/ipc-contract').IpcRet<C>> | import('../shared/ipc-contract').IpcRet<C>,
): void {
  if (registered.has(channel)) throw new Error(`重复注册 IPC 通道：${channel}`);
  registered.add(channel);
  ipcMain.handle(channel, (_e, ...args) => fn(...(args as import('../shared/ipc-contract').IpcArgs<C>)));
}

/**
 * 启动后必须调用：确认契约表里的每个通道都注册了。
 * 少一个就抛 —— 宁可起不来，也不要带着断桥跑到用户面前。
 */
export function assertHandlers(): void {
  const missing = IPC_CHANNELS.filter((c) => !registered.has(c));
  if (missing.length) {
    throw new Error(`IPC 契约不完整，缺少 handler：${missing.join(', ')}`);
  }
}

export function registerIpc(ctx: IpcContext): void {
  const { mainWindow, mpv, stage, mpvExePath, version, log } = ctx;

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
        version: mpv.isReady() ? '' : '',
        ...(st.ok ? {} : { reason: st.reason ?? '' }),
      },
    };
  });

  handle('app:theme', (mode: ThemeMode) => {
    try { mainWindow.webContents.send('evt:theme', mode); } catch { /* */ }
  });

  /* ---------------- 显示器 ---------------- */
  handle('display:list', () => stage.listDisplays());

  /* ---------------- stage ---------------- */
  handle('stage:geometry', () => stage.getGeometry());

  handle('stage:setVideoRect', (rect: DipRect) => {
    // 防呆：宽高必须为正，否则 mpv 会被摆成 0x0 不可见
    if (!rect || rect.width < 2 || rect.height < 2) {
      return fail(appError('BAD_INPUT', '视频区尺寸无效（宽高必须大于 2px）'));
    }
    return stage.setVideoRect(rect).then((r) => (r ? ok(r) : fail(appError('NATIVE', '摆放视频窗口失败'))));
  });

  handle('stage:setFullscreen', (on: boolean) => {
    try {
      const g = stage.setFullscreen(!!on);
      return g.then(ok);
    } catch (e) {
      return fail(appError('NATIVE', `全屏切换失败：${e instanceof Error ? e.message : String(e)}`));
    }
  });

  handle('stage:setEngine', async (kind) => {
    try {
      const got = await stage.setEngine(kind);
      if (kind === 'mpv' && got !== 'mpv') {
        return fail(appError('ENGINE', '播放内核没起来（mpv 启动失败）'));
      }
      return ok(got);
    } catch (e) {
      return fail(appError('ENGINE', `切换引擎失败：${e instanceof Error ? e.message : String(e)}`));
    }
  });

  /* ---------------- mpv ---------------- */
  handle('mpv:available', async () => {
    if (!existsSync(mpvExePath)) {
      return { ok: false, exe: mpvExePath, version: '', reason: `找不到 mpv.exe：${mpvExePath}` };
    }
    const r = await mpv.start();
    return { ok: r.ok, exe: mpvExePath, version: r.version, ...(r.reason ? { reason: r.reason } : {}) };
  });

  handle('mpv:load', async (opts) => {
    const r = await stage.play(opts);
    if (r.ok) {
      // 起播后立刻把层级/尺寸摆好
      await stage.setVideoRect(stage.getGeometry().videoDip);
    }
    return r;
  });

  /**
   * 停止播放。
   *
   * 顺序很重要：先停 mpv（它会关掉到本地流代理的 HTTP 连接），
   * **再通知夸克服务销毁会话**（abort 上游 + 删本地缓存 + 云端入队）。
   * 少了后面那半句，`mpv:stop` 只会让画面消失，本地缓存目录和云端转存
   * 都会留在原地 —— 实测就是这么漏的。
   */
  handle('mpv:stop', async () => {
    await mpv.stop();
    if (quark) await quark.stopPlayback();
  });
  handle('mpv:setPaused', async (p: boolean) => { await mpv.setPaused(!!p); });
  handle('mpv:togglePause', () => mpv.togglePause());
  handle('mpv:seek', async (s: number) => { await mpv.seek(s); });
  handle('mpv:setVolume', (v: Volume) => mpv.setVolume(mkVolume(Number(v))));
  handle('mpv:setMuted', (m: boolean) => mpv.setMuted(!!m));
  handle('mpv:setSpeed', (r: number) => mpv.setSpeed(Number(r)));
  handle('mpv:state', () => mpv.getState());
  handle('mpv:tracks', () => mpv.getTracks());
  handle('mpv:setTrack', async (type: TrackType, id: number) => {
    try { return ok(await mpv.setTrack(type, Number(id))); }
    catch (e) { return fail(appError('ENGINE', `切换轨道失败：${e instanceof Error ? e.message : String(e)}`)); }
  });
  handle('mpv:addSubtitle', async (filePath: string) => {
    try { await mpv.addSubtitle(filePath); return ok(undefined); }
    catch (e) { return fail(appError('ENGINE', `加载字幕失败：${e instanceof Error ? e.message : String(e)}`)); }
  });

  /* ---------------- 主界面控制 ---------------- */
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

  handle('ui:openHudMenu', (req) => {
    /**
     * 菜单**永远画在 HUD 上**，不能画在主窗口里：
     * mpv 是原生窗口，按 Airspace 规则永远盖在 HTML 之上，
     * 主窗口里弹的 HTML 菜单会被视频画面整块盖住、点都点不到。
     * 所以这里先把 HUD 浮出来（窗口态贴合视频区 / 全屏态整块屏），再把菜单请求转给它。
     */
    stage.setMenuOpen(true);
    ctx.hud.send(evtName('openMenu'), req);
    // 状态要同步过去（HUD 才刚显示，可能还没有最新进度）
    ctx.hud.send(evtName('state'), mpv.getState());
    void snapshotHud().then((snap) => ctx.hud.send(evtName('snapshot'), snap)).catch(() => { /* */ });
  });

  handle('ui:closeMenus', () => {
    stage.setMenuOpen(false);
    ctx.hud.send(evtName('closeMenu'), null);
  });

  handle('ui:fullscreenState', () => stage.getFullscreenState());

  /* ---------------- HUD ---------------- */
  handle('hud:attach', () => snapshot());
  handle('hud:state', () => snapshot());
  handle('hud:menuChanged', (open: boolean) => { stage.setMenuOpen(!!open); });

  /* ---------------- 夸克网盘（阶段 2） ---------------- */
  /**
   * 所有夸克通道都拿 `ctx.quark`（QuarkService）。
   * 若服务没注入（理论上不该发生），给出白话错误而不是崩。
   */
  const quark = ctx.quark;
  const noQuark = () => fail(appError('UNKNOWN', '夸克模块没启动，请重启软件'));

  handle('quark:login', async () => {
    if (!quark) return noQuark();
    return quark.login(mainWindow);
  });

  handle('quark:status', async () => {
    if (!quark) return { loggedIn: false, nickname: '', vip: false, usedBytes: -1, totalBytes: -1, reason: '夸克模块没启动' };
    return quark.status();
  });

  handle('quark:logout', async () => { if (quark) await quark.logout(); });

  handle('quark:list', async (fid: string) => {
    if (!quark) return noQuark();
    return quark.list(fid);
  });

  handle('quark:search', async (kw: string) => {
    if (!quark) return noQuark();
    return quark.search(kw);
  });

  handle('quark:mkdir', async (parentFid: string, name: string) => {
    if (!quark) return noQuark();
    return quark.api.mkdir(parentFid, name);
  });

  handle('quark:resolveShare', async (rawText: string) => {
    if (!quark) return noQuark();
    return quark.resolve(rawText);
  });

  /**
   * 「粘贴即播」主入口：解析 + 转存 + 直链 + 流代理，然后**真的起播**。
   *
   * 注意：这里把"准备 URL"（quark.playShare）与"起播"（stage.play）串起来，
   * 但两者都在各自的模块里 —— ipc 只是接线，不掺业务逻辑。
   */
  handle('quark:playShare', async (req) => {
    if (!quark) return noQuark();
    const prep = await quark.playShare(req.rawText);
    if (!prep.ok) return prep;
    return playPrepared(prep.data);
  });

  handle('quark:playFile', async (fid: string) => {
    if (!quark) return noQuark();
    const prep = await quark.playOwnFile(fid);
    if (!prep.ok) return prep;
    return playPrepared(prep.data);
  });

  handle('quark:selectEpisode', async (index: number) => {
    if (!quark) return noQuark();
    log(`[play] 请求切集 → index=${index}`);
    const prep = await quark.selectEpisode(Number(index) || 0);
    if (!prep.ok) {
      log(`[play] 切集失败：${prep.error.message}`);
      return prep;
    }
    log(`[play] 切集解析完成 → 实际 index=${prep.data.index}/${prep.data.total}`);
    return playPrepared(prep.data);
  });

  handle('quark:cacheStats', () => {
    if (!quark) {
      return { sessionBytes: 0, totalBytes: 0, maxBytes: 0, chunks: 0, pinnedChunks: 0, speedBps: 0, inflight: 0, hitBytes: 0, servedBytes: 0 };
    }
    return quark.cacheStats();
  });

  handle('quark:cacheConfig', () => {
    if (!quark) return { dir: '', maxBytes: 0, autoCleanCloud: true };
    return quark.cacheConfig();
  });

  handle('quark:setCacheConfig', async (patch) => {
    if (!quark) return { dir: '', maxBytes: 0, autoCleanCloud: true };
    return quark.setCacheConfig(patch);
  });

  handle('quark:cleanLocal', async () => {
    if (!quark) return noQuark();
    return quark.cleanLocal();
  });

  handle('quark:cleanCloud', async () => {
    if (!quark) return noQuark();
    return quark.cleanCloud();
  });

  /**
   * 切画质（原画 / 官方转码档）。
   *
   * 内部只换流会话的源 URL，**不重新转存**（不多一次云盘写，也不会多个云端文件）；
   * 返回新地址后这里直接让 mpv 重载同一个位置继续放。
   */
  handle('quark:setQuality', async (id: string) => {
    if (!quark) return noQuark();
    const pos = mpv.getState().positionSec;
    const r = quark.setQuality(id);
    if (!r.ok) return r;
    const loaded = await stage.play({ url: r.data.streamUrl, ...(pos > 0.5 ? { startSec: pos } : {}) });
    if (!loaded.ok) return fail(appError('ENGINE', loaded.error ?? '换档后播放器起不来'));
    await stage.setVideoRect(stage.getGeometry().videoDip);
    return ok({ quality: r.data.quality, positionSec: pos });
  });

  /** 当前夸克播放元信息（界面显示缓存/速度用；HUD 走 snapshot 里的 quark） */
  handle('quark:playMeta', () => (quark ? quark.playMeta() : null));

  /**
   * 诊断：当前会话的本地流地址（**只给真机验收用**）。
   *
   * 验收要"像 mpv 那样"直接打代理来验证 403 续签 / 并发上限；
   * 这些行为只在上游路径上体现，靠 mpv 自己撞不可控。
   * 地址是 127.0.0.1 + 高熵 token，本机外拿不到，不是凭据。
   */
  handle('quark:streamUrl', () => (quark ? quark.currentStreamUrl() : null));

  /** 把"准备好 URL"的结果送给播放器，并返回带 streamUrl 的结果 */
  async function playPrepared(prep: SharePlayResult): Promise<Result<SharePlayResult>> {
    if (!prep.streamUrl) {
      return fail(appError('NETWORK', '没拿到可播放的地址，请重试'));
    }
    const t0 = Date.now();
    log(`[play] 交给 mpv：${prep.title}（第 ${prep.index + 1}/${prep.total} 集）`);
    const r = await stage.play({ url: prep.streamUrl });
    log(`[play] mpv 起播${r.ok ? '完成' : '失败：' + (r.error ?? '')}（${Date.now() - t0}ms）`);
    if (!r.ok) {
      return fail(appError('ENGINE', r.error ?? '播放器起不来'));
    }
    await stage.setVideoRect(stage.getGeometry().videoDip);
    // 片名交给 mpv（HUD 顶部显示）
    return ok(prep);
  }

  /* ---------------- 直播（阶段 3） ---------------- */
  /**
   * 央视 18 台 + 精选卫视 + 自定义源。
   *
   * 三条链路在这里汇合：
   *   · `live:catalog` / `live:sources` —— 清单（自定义源 → 央视 → 卫视）；
   *   · `live:playChannel` / `live:stepChannel` —— 起播分流（央视→内嵌，其它→mpv）；
   *   · `cctv:*` —— 登录 / 画质（登录成功后 Service 会自动重载并升档）。
   */
  const live = ctx.live;
  const noLive = () => fail(appError('UNKNOWN', '直播模块没启动，请重启软件'));

  handle('live:catalog', () => (live ? live.catalog() : []));
  handle('live:playMeta', async () => (live ? live.playMeta() : null));

  handle('live:playChannel', async (id: string) => {
    if (!live) return noLive();
    const r = await live.playChannel(String(id || ''));
    if (r.ok) await afterLiveStarted();
    return r;
  });

  handle('live:stepChannel', async (delta: number) => {
    if (!live) return noLive();
    const r = await live.stepChannel(Number(delta) || 1);
    if (r.ok) await afterLiveStarted();
    return r;
  });

  handle('live:stop', async () => {
    if (!live) return noLive();
    const r = await live.stop();
    try { await mpv.stop(); } catch { /* */ }
    return r;
  });

  /** 直播音量（0~100；央视内嵌与 mpv 统一入口） */
  handle('live:setVolume', (v: number) => {
    const n = Math.max(0, Math.min(100, Math.round(Number(v) || 0)));
    if (live) return live.setVolume(n);
    return Number(mpv.setVolume(mkVolume(n)));
  });

  /**
   * 起播后把视频区重报一次。
   *
   * 央视内嵌是 `WebContentsView`，它的尺寸由主进程按 `videoDip` 直接设 ——
   * 但 `videoDip` 可能还是上一次的（用户刚切到直播页还没量过）。
   * 这里重报一次，保证窗口态画面贴合视频区、不留黑边。
   */
  async function afterLiveStarted(): Promise<void> {
    try { await stage.setVideoRect(stage.getGeometry().videoDip); } catch { /* */ }
  }

  handle('cctv:login', async () => {
    if (!live) return noLive();
    const r = await live.login();
    if (r.ok) await afterLiveStarted();
    return r;
  });
  handle('cctv:status', async () => (live ? live.status() : { loggedIn: false, nickname: '', reason: '直播模块没启动' }));
  handle('cctv:logout', async () => {
    if (live) {
      await live.logout();
      await afterLiveStarted();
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

  /* ---------------- 诊断（仅自动化验收用）---------------- */
  handle('live:captureFrame', async () => (live ? live.captureFrame() : noLive()));
  handle('live:embedDiag', () => (live
    ? live.embedDiag()
    : { mounted: false, pageUrl: '', engineKind: null, isolatorLoaded: false,
      hiddenSiblings: 0, hiddenOverlays: 0, hasVideo: false, currentChannel: '' }));

  function snapshot(): HudSnapshot {
    const g = stage.getGeometry();
    const st = mpv.getState();
    const meta = quark ? quark.playMeta() : null;
    return {
      state: st,
      tracks: [],
      title: mpv.getTitle(),
      fullscreen: g.fullscreen,
      menuOpen: stage.getFullscreenState().menuOpen,
      rect: g.displayPhysical,
      engine: stage.activeKind() ?? (st.ready ? 'mpv' : null),
      ...(meta ? { quark: meta } : {}),
    };
  }

  /**
   * 带完整轨道的快照。
   *
   * 直播态（`engine === 'embed'`）要**额外**带上 `live` 元信息，
   * 否则 HUD 全屏时不知道频道名、上下台、画质档和登录态 —— 只能画一个空条。
   */
  function snapshotHud(): Promise<HudSnapshot> {
    return Promise.all([
      mpv.getTracks().catch(() => []),
      live ? live.playMeta().catch(() => null) : Promise.resolve(null),
    ]).then(([tracks, liveMeta]) => ({
      ...snapshot(),
      tracks,
      ...(liveMeta ? { live: liveMeta } : {}),
    })).catch(() => snapshot());
  }

  void snapshotHud;
  void log;
  void app;
}
/* ---------------- 事件推送（节流） ---------------- */

/**
 * 状态推送：4Hz。mpv 的 time-pos 事件密度很高（每帧都可能来），
 * 直接透传会把渲染进程淹掉。
 */
export function startStatePump(ctx: IpcContext): () => void {
  let last = 0;
  const unsub = ctx.mpv.onEvent(() => {
    const now = Date.now();
    if (now - last < 250) return;
    last = now;
    pushState(ctx);
  });
  // 兜底：即使没有事件也每 500ms 推一次（暂停时 mpv 不发 time-pos）
  const timer = setInterval(() => pushState(ctx), 500);
  timer.unref?.();
  return () => { unsub(); clearInterval(timer); };
}

/**
 * 广播给主窗口与 HUD。
 *
 * HUD 是独立渲染进程，必须同时收到 —— 否则全屏时 HUD 上的进度/时间全是 0。
 */
function both(ctx: IpcContext, evt: string, payload: unknown): void {
  try { ctx.mainWindow.webContents.send(evt, payload); } catch { /* 窗口关了 */ }
  try { ctx.hud.send(evt, payload); } catch { /* */ }
}

export function pushState(ctx: IpcContext): void {
  let s: PlaybackState;
  try { s = ctx.mpv.getState(); } catch { return; }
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

/** 给渲染层用的错误推送 */
export function pushError(ctx: IpcContext, message: string): void {
  both(ctx, evtName('error'), message);
}

void ((): Result<void> | null => null);
