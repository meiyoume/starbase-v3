/**
 * **主进程入口**。
 *
 * 启动顺序（顺序本身是约束，别调换）：
 *   1. `initNative()` —— 开 Per-Monitor V2 DPI 感知，**必须在任何窗口之前**
 *   2. `registerSchemesAsPrivileged` —— 自定义协议要先声明特权
 *   3. `app.whenReady()` → 建主窗口 → 建 HUD（隐藏）
 *   4. `registerIpc()` + `assertHandlers()` —— 契约不完整就当场炸
 */
import { app, BrowserWindow, protocol, net, shell } from 'electron';
import { join, normalize } from 'node:path';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import { APP_SCHEME, IS_DEV } from '../shared/app-paths';
import { OFFLINE_ENV_KEY } from '../shared/constants';
import { MpvEngine } from './stage/mpv-engine';
import { HudWindow, readHwndFromBuffer } from './stage/hud-window';
import { StageCoordinator } from './stage/stage-coordinator';
import { EmbedEngine } from './cctv/embed-engine';
import { LiveService } from './cctv/live-service';
import { initNative, nativeStatus } from './win32/native-window';
import { RateLimitedHttpClient, isLoopback } from './net/http-client';
import { QuarkService } from './quark/service';
import { assertHandlers, pushFullscreen, pushHudVisible, registerIpc, startStatePump, type IpcContext } from './ipc';

/* ============================================================
   0. DPI 感知（必须在建窗口之前）
   ============================================================ */
const nativeOk = initNative();
if (!nativeOk) {
  // 不致命：HUD 的 SW_HIDE 会退化为 Electron hide()，但对齐会差一点
  console.error('[main] 原生模块不可用：' + (nativeStatus().reason ?? '未知原因'));
}

/* ============================================================
   1. 自定义协议（app:// + 本地文件）
   ============================================================ */
protocol.registerSchemesAsPrivileged([
  { scheme: APP_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
]);

/* ============================================================
   路径解析：开发期用源码目录，打包后从 resources 取
   ============================================================ */
const APP_ROOT = app.getAppPath();
const RENDERER_DIR = IS_DEV
  ? join(APP_ROOT, 'src', 'renderer')
  : join(APP_ROOT, 'dist', 'renderer');
const PRELOAD_MAIN = join(APP_ROOT, 'dist', 'preload', 'index.js');
const PRELOAD_HUD = join(APP_ROOT, 'dist', 'preload', 'hud-preload.js');

/** mpv.exe：开发期在 assets/mpv，打包后在 resources/mpv */
function resolveMpvExe(): string {
  const candidates = [
    join(process.resourcesPath ?? '', 'mpv', 'mpv.exe'),
    join(APP_ROOT, 'assets', 'mpv', 'mpv.exe'),
    join(APP_ROOT, '..', 'assets', 'mpv', 'mpv.exe'),
  ];
  for (const c of candidates) {
    if (c && existsSync(c)) return c;
  }
  return candidates[0] ?? '';
}

const MPV_EXE = resolveMpvExe();

/**
 * **仅离线验收用**：把夸克接口端点指向本地 mock 服务。
 *
 * 两道锁，任何一道不满足都不会生效：
 *  ① 必须 `STARBASE_OFFLINE=1`（离线硬闸已开）；
 *  ② `STARBASE_QUARK_ENDPOINT` 必须指向**回环地址**。
 *
 * 这样"验收期零外网"是代码保证的：即使有人设了这个环境变量指到真实域名，
 * 也会因为不是回环而被忽略。生产（不带 STARBASE_OFFLINE）永远走官方域。
 */
function testEndpoint(): { endpoint?: { apiBase: string; shareBase: string } } {
  if (process.env[OFFLINE_ENV_KEY] !== '1') return {};
  const raw = process.env['STARBASE_QUARK_ENDPOINT'];
  if (!raw) return {};
  try {
    const u = new URL(raw);
    if (!isLoopback(u.hostname)) {
      console.error('[main] 忽略非回环的夸克测试端点：' + u.hostname);
      return {};
    }
    /**
     * **用两个不同的回环主机名**（`127.0.0.1` 与 `localhost`）分别当
     * api 域与 share 域。
     *
     * 真实夸克就是两个域（`drive-pc` / `drive-h`），限速客户端按域独立限速；
     * 如果 mock 把两个域压成同一个 host，所有请求会串在同一个 1.5s 闸门后面，
     * 验收看到的"开播要 9 秒"其实是 mock 造出来的假象（真机会快一截）。
     * 两个名字都是回环，离线硬闸依然放行。
     */
    const apiHost = u.hostname;
    const shareHost = apiHost === 'localhost' ? '127.0.0.1' : 'localhost';
    const port = u.port ? `:${u.port}` : '';
    const apiBase = `${u.protocol}//${apiHost}${port}`;
    const shareBase = `${u.protocol}//${shareHost}${port}`;
    console.log('[main] 夸克端点已指向本地 mock：' + apiBase + '  /  ' + shareBase);
    return { endpoint: { apiBase, shareBase } };
  } catch {
    console.error('[main] 夸克测试端点格式不对，已忽略');
    return {};
  }
}

/**
 * **仅离线验收用**：登录窗口加载本地测试页而不是夸克官网。
 *
 * 同样的两道锁（`STARBASE_OFFLINE=1` + 回环地址），生产永远走官方登录页。
 * 这样"自动化验收零外网"覆盖到登录窗口这一层 ——
 * 否则一开登录窗口就会去访问 pan.quark.cn，审计结论站不住。
 */
function testLoginUrl(): { loginUrl?: string } {
  if (process.env[OFFLINE_ENV_KEY] !== '1') return {};
  const raw = process.env['STARBASE_QUARK_LOGIN_URL'];
  if (!raw) return {};
  try {
    const u = new URL(raw);
    if (!isLoopback(u.hostname)) {
      console.error('[main] 忽略非回环的夸克登录测试页：' + u.hostname);
      return {};
    }
    console.log('[main] 夸克登录页已指向本地测试页：' + u.toString());
    return { loginUrl: u.toString() };
  } catch {
    console.error('[main] 夸克登录测试页格式不对，已忽略');
    return {};
  }
}

/**
 * **仅离线验收用**：央视登录页 / 频道页指向本地 mock。
 *
 * 同样的两道锁（`STARBASE_OFFLINE=1` + 回环地址），生产永远走 `tv.cctv.com`。
 *
 * · `STARBASE_CCTV_LOGIN_URL`：登录窗加载的页面
 * · `STARBASE_CCTV_LIVE_URL`：频道页模板，必须含 `{slug}`
 */
function testCctvUrls(): { loginUrl?: string; liveTemplate?: string } {
  if (process.env[OFFLINE_ENV_KEY] !== '1') return {};
  const out: { loginUrl?: string; liveTemplate?: string } = {};
  for (const [key, env] of [
    ['loginUrl', 'STARBASE_CCTV_LOGIN_URL'],
    ['liveTemplate', 'STARBASE_CCTV_LIVE_URL'],
  ] as const) {
    const raw = process.env[env];
    if (!raw) continue;
    try {
      // 模板里有 `{slug}`，换成占位值再解析
      const u = new URL(raw.replace('{slug}', 'cctv1'));
      if (!isLoopback(u.hostname)) {
        console.error(`[main] 忽略非回环的央视测试地址（${env}）：` + u.hostname);
        continue;
      }
      out[key] = raw;
      console.log(`[main] 央视 ${key} 已指向本地测试页：${raw}`);
    } catch {
      console.error(`[main] 央视 ${env} 格式不对，已忽略`);
    }
  }
  return out;
}

/* ============================================================
   窗口与协调器
   ============================================================ */
let mainWindow: BrowserWindow | null = null;
let stage: StageCoordinator | null = null;
let ctx: IpcContext | null = null;
let quark: QuarkService | null = null;
let live: LiveService | null = null;
const hud = new HudWindow({ rendererDir: RENDERER_DIR, log: logLine });
const mpv = new MpvEngine({
  exePath: MPV_EXE,
  workDir: join(app.getPath('userData'), 'mpv'),
  log: logLine,
});

function logLine(msg: string): void {
  /**
   * 开发期打到终端；打包后不打（避免无意义 IO）。
   * `STARBASE_LOG=1` 时**任何构建都打** —— 真机验收要能看到主进程内部
   * 到底走到哪一步（否则出问题只有"画面黑着"，什么线索都没有）。
   */
  if (IS_DEV || process.env['STARBASE_LOG'] === '1') console.log(msg);
}

/**
 * **仅自动化验收用**：全程不显示任何窗口（`STARBASE_HIDE_WINDOWS=1`）。
 *
 * 验收红线要求"零弹窗、零抢焦点"，所以主窗口 / HUD / 央视登录窗都不许 show。
 * 渲染照样跑（`webContents.capturePage()` 仍能拿到画面），只是不上屏、不抢焦点。
 */
const HIDE_WINDOWS = process.env['STARBASE_HIDE_WINDOWS'] === '1';

async function createMainWindow(): Promise<BrowserWindow> {
  const win = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 960,
    minHeight: 620,
    show: false,
    backgroundColor: '#f6f7fa',
    title: '星幕影院 V3',
    autoHideMenuBar: true,
    webPreferences: {
      preload: PRELOAD_MAIN,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      // 本地视频不需要 webSecurity 放宽
    },
  });

  if (!HIDE_WINDOWS) win.once('ready-to-show', () => win.show());

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });

  const devUrl = process.env.STARBASE_DEV_SERVER;
  if (IS_DEV && devUrl) {
    await win.loadURL(devUrl + '/app/index.html');
  } else {
    await win.loadURL(`${APP_SCHEME}://app/app/index.html`);
  }
  return win;
}

/** app:// 协议：把请求映射到 dist/renderer 里的文件，且**限制在目录内**（防穿越） */
function registerAppProtocol(): void {
  protocol.handle(APP_SCHEME, async (req) => {
    try {
      const u = new URL(req.url);
      // app://app/app/index.html → host=app, pathname=/app/index.html
      const rel = decodeURIComponent(u.pathname).replace(/^\/+/, '');
      const target = normalize(join(RENDERER_DIR, rel));
      const root = normalize(RENDERER_DIR);
      if (!target.startsWith(root)) {
        return new Response('forbidden', { status: 403 });
      }
      if (!existsSync(target)) return new Response('not found: ' + rel, { status: 404 });
      return await net.fetch(pathToFileURL(target).toString());
    } catch (e) {
      return new Response('error: ' + (e instanceof Error ? e.message : String(e)), { status: 500 });
    }
  });
}

/* ============================================================
   启动
   ============================================================ */
app.whenReady().then(async () => {
  registerAppProtocol();

  mainWindow = await createMainWindow();

  /**
   * **必须先 registerIpc() 再创建 HUD**。
   *
   * HUD 页面一加载就会立刻 `ipcRenderer.invoke('hud:state')`；
   * 如果 handler 还没注册，Electron 会打
   * `Error occurred in handler for 'hud:state': No handler registered`
   * 并且 HUD 里那个 await 直接抛（表现为控制条空白）。
   * 实测顺序错了就是这样。
   */
  stage = new StageCoordinator({
    mainWindow,
    mpv,
    hud,
    /**
     * **央视内嵌引擎**（阶段 3）。
     *
     * 它是主窗口的子 `WebContentsView` —— 没有独立 HWND，所以：
     *  · 天然在 HUD 之下（HUD 是 mainHwnd 的 owned window）；
     *  · 全屏时铺满主窗口内容区就是铺满整屏。
     *
     * `isolatorScriptPath` 必须在打包后也能找到：`dist/main/../cctv/page-isolator.js`
     * = `dist/cctv/page-isolator.js`（tsconfig.isolator.json 的输出位置）。
     */
    embed: new EmbedEngine({
      mainWindow,
      log: logLine,
      onKey: (input) => { stage?.handleKey(input); },
      /** 隔离统计回填给 LiveService（诊断/验收用） */
      onReady: (info) => {
        live?.noteIsolateStats({
          hiddenSiblings: 0, hiddenOverlays: info.hiddenOverlays, hasVideo: info.hasVideo,
        });
      },
    }),
    log: logLine,
    onState: () => { /* 由 startStatePump 统一节流推送 */ },
    onFullscreen: (f, hudVisible) => {
      if (!mainWindow) return;
      if (ctx) pushFullscreen(ctx, hudVisible);
      try { mainWindow.webContents.send('evt:hudVisible', hudVisible); } catch { /* */ }
      void f;
    },
    onHudVisible: (v) => { if (ctx) pushHudVisible(ctx, v); },
  });

  /**
   * 夸克服务：**必须在 registerIpc 之前建好**（IPC handler 里要引用它）。
   *
   * 启动是异步的（要起本地流代理 + 清扫残留 + 静默清云端），
   * 但**不能阻塞窗口显示** —— 所以 `void start()`，失败只记日志。
   */
  try {
    const client = new RateLimitedHttpClient();
    quark = new QuarkService({
      userDataDir: app.getPath('userData'),
      client,
      log: logLine,
      ...testEndpoint(),
      ...testLoginUrl(),
    });
    void quark.start().catch((e) => {
      console.error('[main] 夸克服务启动失败: ' + (e instanceof Error ? e.message : String(e)));
    });
  } catch (e) {
    console.error('[main] 夸克服务初始化失败: ' + (e instanceof Error ? e.message : String(e)));
  }

  /**
   * 直播服务（阶段 3）：**必须在 registerIpc 之前建好**。
   *
   * 它内部会装上 `persist:cctv-auth` 的网络层拦截，并重解析用户的自定义源。
   * 内嵌引擎从 stage 里取（同实例），保证"互斥"这件事只有一份状态机。
   */
  const embedEngine = stage.embedEngine() as EmbedEngine | undefined;
  if (embedEngine) {
    try {
      const cctvUrls = testCctvUrls();
      live = new LiveService({
        userDataDir: app.getPath('userData'),
        stage,
        mpv,
        embed: embedEngine,
        mainWindow,
        ...(cctvUrls.loginUrl ? { loginUrl: cctvUrls.loginUrl } : {}),
        ...(cctvUrls.liveTemplate
          ? { liveUrlFor: (slug: string) => cctvUrls.liveTemplate!.replace('{slug}', slug) }
          : {}),
        ...(HIDE_WINDOWS ? { hideWindows: true } : {}),
        log: logLine,
      });
      live.start();
    } catch (e) {
      console.error('[main] 直播服务初始化失败: ' + (e instanceof Error ? e.message : String(e)));
    }
  }

  const ipcCtx: IpcContext = {
    mainWindow,
    mpv,
    stage,
    hud,
    ...(quark ? { quark } : {}),
    ...(live ? { live } : {}),
    mpvExePath: MPV_EXE,
    version: app.getVersion(),
    log: logLine,
  };
  ctx = ipcCtx;

  registerIpc(ipcCtx);
  try {
    assertHandlers();
    logLine(`[main] IPC 契约完整（${nativeOk ? '原生模块 OK' : '原生模块降级'}）`);
  } catch (e) {
    // 契约不完整 = 一定会在用户面前炸，早点退出更好
    console.error('[main] ' + (e as Error).message);
    app.exit(1);
    return;
  }

  // handler 齐了之后才创建 HUD（它一加载就会 invoke hud:state）
  await hud.create(mainWindow);

  const stopPump = startStatePump(ipcCtx);

  // 主窗口的层级：每次全屏进出都重排一次
  mainWindow.on('enter-full-screen', () => { void stage?.setFullscreen(true); });
  mainWindow.on('leave-full-screen', () => { void stage?.setFullscreen(false); });
  mainWindow.on('resize', () => { void stage?.applyLayerOrder(); });
  mainWindow.on('close', () => {
    stopPump();
    void stage?.dispose();
  });

  const mainHwnd = readHwndFromBuffer(mainWindow);
  logLine(`[main] 主窗口 hwnd=${mainHwnd ? String(mainHwnd) : '(无)'}  mpv=${MPV_EXE}`);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) void createMainWindow();
  });
});

app.on('window-all-closed', () => {
  // Windows 上退出应用（阶段1 没有托盘常驻）
  app.quit();
});

app.on('before-quit', () => {
  void mpv.dispose();
  hunCleanup();
  /**
   * 夸克退出清理：**限时（默认 3 秒）不卡退出**。
   *
   * `disposeForExit()` 内部会先删本地会话缓存（秒级、强保证），
   * 再限时清云端 `/星幕缓存/`（只删账本里的 fid）。
   * 超时留下的项会在下次启动时静默清理。
   */
  if (quark) {
    void quark.disposeForExit().catch((e) => {
      if (IS_DEV) console.log('[main] 夸克退出清理异常: ' + (e instanceof Error ? e.message : String(e)));
    });
  }
});

function hunCleanup(): void {
  try { hud.dispose(); } catch { /* */ }
}
