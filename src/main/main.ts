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
import { MpvEngine } from './stage/mpv-engine';
import { HudWindow, readHwndFromBuffer } from './stage/hud-window';
import { StageCoordinator } from './stage/stage-coordinator';
import { initNative, nativeStatus } from './win32/native-window';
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

/* ============================================================
   窗口与协调器
   ============================================================ */
let mainWindow: BrowserWindow | null = null;
let stage: StageCoordinator | null = null;
let ctx: IpcContext | null = null;
const hud = new HudWindow({ rendererDir: RENDERER_DIR, log: logLine });
const mpv = new MpvEngine({
  exePath: MPV_EXE,
  workDir: join(app.getPath('userData'), 'mpv'),
  log: logLine,
});

function logLine(msg: string): void {
  // 开发期打到终端；打包后写文件（这里只保留终端，避免额外 IO）
  if (IS_DEV) console.log(msg);
}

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

  win.once('ready-to-show', () => win.show());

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

  const ipcCtx: IpcContext = {
    mainWindow,
    mpv,
    stage,
    hud,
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
});

function hunCleanup(): void {
  try { hud.dispose(); } catch { /* */ }
}
