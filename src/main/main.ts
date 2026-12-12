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
import { DiscoverService } from './discover/service';
import { PanSearchService } from './discover/pan-search';
import { LibraryStore } from './library/store';
import { ProgressTracker } from './library/progress';
import { FxStore } from './stage/fx-store';
import { UpdateService } from './updater/service';
import { fxToProps } from '../shared/fx-settings';
import { DEFAULT_FX_SETTINGS } from '../shared/types';
import { assertHandlers, evtName, pushFullscreen, pushHudVisible, registerIpc, startStatePump, type IpcContext } from './ipc';
import { initRuntimeLog, rlog, runtimeLogPath, flushRuntimeLogSync } from './log/runtime-log';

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
/**
 * **userData 必须钉死在 `starbase-v3`**。
 *
 * 不钉的话打包后它会跟着 `productName` 变成
 * `%APPDATA%\星幕影院 V3` —— 而旧版目录叫 `%APPDATA%\星幕影院`，
 * 两者只差一个 " V3"，用户手动清理时极易误删旧版登录态；
 * 开发态与打包态也会各用一份（登录要重新扫码）。
 * 钉死后两条路径完全一致：`%APPDATA%\starbase-v3`。
 */
app.setPath('userData', join(app.getPath('appData'), 'starbase-v3'));

const APP_ROOT = app.getAppPath();
const RENDERER_DIR = IS_DEV
  ? join(APP_ROOT, 'src', 'renderer')
  : join(APP_ROOT, 'dist', 'renderer');
const PRELOAD_MAIN = join(APP_ROOT, 'dist', 'preload', 'index.js');
const PRELOAD_HUD = join(APP_ROOT, 'dist', 'preload', 'hud-preload.js');

/**
 * **窗口/任务栏图标**。
 *
 * 打包进 asar 后 `assets/icon.png` 在 `app.asar` 内，Electron 的
 * `nativeImage` 能直接读 asar（走它的虚拟 fs），但为了稳妥也接受
 * `resources/icon.png`（打包配置会额外塞一份）。
 */
function resolveAppIcon(): string | undefined {
  const candidates = [
    join(process.resourcesPath ?? '', 'icon.png'),
    join(APP_ROOT, 'assets', 'icon.png'),
  ];
  for (const c of candidates) {
    if (c && existsSync(c)) return c;
  }
  return undefined;
}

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
function testEndpoint(): { endpoint?: { apiBase: string; shareBase: string; accountBase?: string; memberBase?: string } } {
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
    /**
     * **account / member 也要一起指向 mock**。
     *
     * 生产里 account 在 `pan.quark.cn`（与 drive-pc 不同域）、member 在 drive-pc；
     * 验收期不覆盖的话，`account/info` 会真的去打 pan.quark.cn 的外网地址，
     * 被离线硬闸拦掉 → 状态一直是「刷新中」。这里直接压成 mock 的 apiBase。
     */
    return { endpoint: { apiBase, shareBase, accountBase: apiBase, memberBase: apiBase } };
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
/**
 * **画面增强 / 丝滑补帧配置**（v3.3.0）。
 *
 * 必须是**模块级**变量：`MpvEngine` 的 `startupProps` 回调在
 * `mpv.start()` 时读它（首次 `mpv:load` 就会触发），那一刻
 * 下面的 `registerIpc` 闭包还没执行到初始化点。
 */
let fx: FxStore | null = null;
/**
 * 应用内更新引擎（v3.5.0）。
 *
 * **模块级**：`ipc.ts` 的 updater 通道与启动静默检查都要用，
 * 且构造时**零网络请求**（首次 `check()` 才建连）——
 * 这是 `audit:offline` 的「冷启动 0 外网」红线。
 */
let updater: UpdateService | null = null;
  /**
   * HUD：**第二层输入收口**。
   *
   * `onKey` —— 全屏时鼠标焦点可能落在 HUD 的底部控制条上，
   * Esc / F / 空格 / 方向键只有 HUD 的 webContents 收得到；
   * 不接这一层，用户在控制条上按 Esc 就毫无反应（"退不出全屏"的另一半原因）。
   * 全部转给 `stage.handleKey()` —— 与 mpv / 主窗 / 央视视图走同一份逻辑。
   */
  const hud = new HudWindow({
    rendererDir: RENDERER_DIR,
    log: logLine,
    onKey: (input) => { try { stage?.handleKey(input); } catch { /* */ } },
    onToggleFullscreen: () => { try { stage?.actToggleFullscreen(); } catch { /* */ } },
  });
const mpv = new MpvEngine({
  exePath: MPV_EXE,
  workDir: join(app.getPath('userData'), 'mpv'),
  log: logLine,
  /**
   * **画面增强作为 mpv 启动参数**（v3.3.0）。
   *
   * 起播后再 `set_property` 改 scaler 会重建视频输出链，4K 原盘上
   * 实测 6 秒掉 5 帧。作为 `--key=value` 传进去，`vo` 初始化就带上。
   * 读的是 `fxStore` 当前配置（用户改过的偏好），没初始化就用默认值。
   */
  startupProps: () => {
    const s = fx ? fx.get() : DEFAULT_FX_SETTINGS;
    return fxToProps(s);
  },
  /**
   * **建窗前的目标物理矩形**（v3.4.0 防闪跳）。
   *
   * 惰性求值：`mpv` 比 `stage` 先构造，这里用闭包在 spawn 那一刻才去问
   * （那时 `stage` 必已存在）。返回 `undefined` 就不传 `--geometry`。
   */
  initialGeometry: () => {
    try { return stage?.initialGeometry() ?? undefined; } catch { return undefined; }
  },
});

function logLine(msg: string): void {
  /**
   * 开发期打到终端；打包后**必须**落到 `userData/logs/runtime.log`
   * —— 用户是双击 exe 启动的，终端输出根本看不到，
   * 真机出问题时只能靠这份日志定位（例如"直播点不动""登录态丢了"）。
   * `STARBASE_LOG=1` 时任何时候都同时打 stdout。
   */
  if (IS_DEV || process.env['STARBASE_LOG'] === '1') {
    try { console.log(msg); } catch { /* */ }
  }
  try { rlog('main', msg); } catch { /* 日志失败绝不影响主流程 */ }
}

/** 从 URL 取主机名（出错时退回截断原文）—— 只用于给用户看的提示，不含任何凭据 */
function safeHost(url: string): string {
  try { return new URL(url).hostname || url.slice(0, 40); } catch { return url.slice(0, 40); }
}

/**
 * **仅自动化验收用**：全程不显示任何窗口（`STARBASE_HIDE_WINDOWS=1`）。
 *
 * 验收红线要求"零弹窗、零抢焦点"，所以主窗口 / HUD / 央视登录窗都不许 show。
 * 渲染照样跑（`webContents.capturePage()` 仍能拿到画面），只是不上屏、不抢焦点。
 */
const HIDE_WINDOWS = process.env['STARBASE_HIDE_WINDOWS'] === '1';

/** 图标解析结果（`undefined` = 用 Electron 内置图标兜底） */
const appIcon = resolveAppIcon();

async function createMainWindow(): Promise<BrowserWindow> {
  /**
   * **无边框一体化窗口**（Infuse / IINA 那类观感）。
   *
   * `titleBarStyle: 'hidden'` 去掉悲白的 Windows 原生标题栏；
   * `titleBarOverlay` 把系统的最小化/最大化/关闭按钮**画进我们的顶栏**里
   * （高度 44px、**白底 `#FFFFFF` + 深灰符号 `#475569`** —— 默认白天白），
   * 于是窗口从最上沿就是我们的配色，不再有"白条 + 黑底"的割裂。
   *
   * ⚠ 渲染层必须把顶栏空白处标成 `-webkit-app-region: drag`，
   * 按钮/输入框标成 `no-drag`，否则整个窗口拖不动（或被按钮吃掉拖动）。
   * 主题切换时主进程调 `setTitleBarOverlay` 换色（见 ipc 的 app:theme）。
   */
  const win = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 1080,
    minHeight: 680,
    show: false,
    ...(appIcon ? { icon: appIcon } : {}),
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#FFFFFF',
      symbolColor: '#475569',
      height: 44,
    },
    /** 与 styles.css 的浅色 `--bg` 一致（#FFFFFF），避免首帧闪色 */
    backgroundColor: '#ffffff',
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

/**
 * **Chromium 自动播放策略必须在 `whenReady()` 之前设定**。
 *
 * 真机事故：进直播页自动起播第一台（CCTV-1）时画面定格在第一帧黑蓝块，
 * 底栏却已经显示 `1280×720` —— 这是「视频元数据已解析、但有声音/无手势
 * 所以 Chromium 拒绝推进时钟」的典型症状。用户手动点别的台时因为有了
 * 一次真实手势，播放器才被放行。
 *
 * `webPreferences.autoplayPolicy` 只在**该 webContents 创建时**生效，
 * 而央视播放器内部还会自建 `<video>`/MSE，必须靠**进程级**开关兜住。
 * `appendSwitch` 只有 `ready` 之前调用才生效，晚一行就没用了。
 */
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

/**
 * **单实例锁**：双击两次桌面图标不该起两个进程。
 *
 * 第二份进程会走到 `if (!gotLock)` 分支，**立刻退出**；
 * 已经在跑的那一份收到 `second-instance` 事件，
 * 把主窗从最小化还原、置顶、抢焦点（用户点图标就是要看到它）。
 *
 * ⚠ 必须在 `whenReady()` **之前**取锁：晚了第一份进程已经把 mpv /
 * HUD / 央视视图全建起来了，第二份再来抢资源（同一个 userData 里
 * 两套 Chromium 缓存目录）会互相咬。
 */
const gotSingleInstanceLock = app.requestSingleInstanceLock();

if (!gotSingleInstanceLock) app.quit();

app.on('second-instance', () => {
  const w = mainWindow;
  if (!w || w.isDestroyed()) return;
  try {
    if (w.isMinimized()) w.restore();
    if (!w.isVisible()) w.show();
    w.focus();
  } catch { /* 窗口正在销毁，忽略 */ }
  rlog('main', '第二实例被拦截 → 已唤醒并置顶主窗口');
});

app.whenReady().then(async () => {
  /** 第二份进程：`app.quit()` 已经发出，这里不再建任何窗口/引擎 */
  if (!gotSingleInstanceLock) return;
  const logPath = initRuntimeLog(app.getPath('userData'));
  rlog('main', `=== 启动 v${app.getVersion()} · electron ${process.versions.electron} ===`);
  rlog('main', `日志文件：${logPath}`);
  rlog('main', `userData：${app.getPath('userData')}`);
  rlog('main', `原生模块：${nativeOk ? 'OK' : '降级(' + (nativeStatus().reason ?? '?') + ')'}`);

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
      /** 画面双击 → 与 mpv/HUD/渲染层共用的同一个全屏切换 */
      onDoubleClick: () => { try { stage?.actToggleFullscreen(); } catch { /* */ } },
      /** 隔离统计回填给 LiveService（诊断/验收用） */
      onReady: (info) => {
        live?.noteIsolateStats({
          hiddenSiblings: info.hiddenSiblings,
          hiddenOverlays: info.hiddenOverlays,
          hasVideo: info.hasVideo,
          softKept: info.softKept,
          /**
           * ⚠ **`restricted` / `restrictionText` 必须透传**（v3.2.0 根因）。
           *
           * 这里原来只拷了前四个字段，把限播信息丢在了 `EmbedEngine` 里 ——
           * 后果：页面内 `__SBX__.stats().restricted === true`（隔离脚本判定正确），
           * 但 `live:embedDiag().restricted` 恒为 false，
           * 于是「限播状态卡」和「自动顺延切台」永远不会触发（真机复现 42 秒）。
           */
          restricted: !!info.restricted,
          ...(info.restrictionText ? { restrictionText: info.restrictionText } : {}),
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
    /**
     * **窗口态 Esc → 关闭播放**。
     *
     * 全屏态的 Esc 在 `actEscape()` 里已经处理（只退全屏，不关视频）；
     * 只有"窗口态且在播"才会走到这里。这里做的正是渲染层「× 关闭」
     * 那条闭环的同一套：停播 + 清缓存 + 硬藏 HUD + 通知界面回文件列表。
     */
    onRequestClose: () => {
      rlog('stage', 'Esc（窗口态）→ 关闭播放');
      if (quark) { void quark.stopPlayback().catch(() => { /* 已停 */ }); }
      if (!mainWindow) return;
      try { mainWindow.webContents.send('evt:closePlayback'); } catch { /* */ }
    },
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
      /**
       * **转码档异步到货 → 立刻推给界面**（v3.3.0）。
       *
       * `file/download` 起播后后台补拉 `v2/play` 的档位，拿到就推：
       * 画质菜单从「只有原画」变成「原画 + 4K/2K/1080P/720P/流畅」，
       * 用户不用重开这一集。走 `evt:quarkQuality` 事件而不是让界面轮询。
       */
      onTranscodeReady: (u) => {
        try {
          mainWindow?.webContents.send('evt:quarkQuality', u);
        } catch { /* 窗口还没建好 */ }
        try {
          // HUD 也可能正在显示画质菜单
          hud?.send?.(evtName('quarkQuality'), u);
        } catch { /* HUD 没建好 */ }
      },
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
        /**
         * 央视把 `/live/xxx/` 302 到门户首页时，把真实落点告诉界面。
         * 界面弹一句白话提示（否则用户看到的是整张央视网首页，完全不知道发生了什么）。
         */
        onCctvRedirected: (landedUrl: string) => {
          logLine('[main] 央视频道被重定向：' + landedUrl.slice(0, 160));
          try {
            mainWindow?.webContents.send('evt:error',
              `央视把这个频道跳到了首页（${safeHost(landedUrl)}）。已尝试纠正，若仍不行请换台或稍后再试。`);
          } catch { /* */ }
        },
        log: logLine,
      });
      live.start();
    } catch (e) {
      console.error('[main] 直播服务初始化失败: ' + (e instanceof Error ? e.message : String(e)));
    }
  }

  /**
   * 发现大厅 + 观影记录（阶段 4）：**必须在 registerIpc 之前建好**。
   *
   * 两者都不做启动期网络请求（懒加载）：豆瓣接口在用户第一次打开"发现"页
   * 才拉，海报在列表返回后才按需代理 —— 保证冷启动零外网依赖，
   * 也让 `npm run audit:offline` 的"0 非本地建连"继续成立。
   */
  let discover: DiscoverService | null = null;
  let panSearch: PanSearchService | null = null;
  let library: LibraryStore | null = null;
  let progress: ProgressTracker | null = null;
  /** v3.3.0：画面增强 / 丝滑补帧配置（持久化到 userData/fx-settings.json） */
  try {
    discover = new DiscoverService({
      cacheDir: join(app.getPath('userData'), 'discover-cache'),
      log: logLine,
    });
    /**
     * 搜盘服务：**构造时零网络请求**（只有第一次 `search()` 才建连），
     * 这是 `npm run audit:offline` 的「冷启动 0 外网」红线要求的。
     */
    panSearch = new PanSearchService({
      userDataDir: app.getPath('userData'),
      log: logLine,
    });
    library = new LibraryStore({ userDataDir: app.getPath('userData'), log: logLine });
    progress = new ProgressTracker({ store: library, log: logLine });
    fx = new FxStore({ userDataDir: app.getPath('userData'), log: logLine });
    logLine(`[main] 观影记录目录：${library.stats().dir}`);
    logLine(`[main] 画面增强配置：${fx.path}`);
    /**
     * **更新引擎**（v3.5.0）。
     *
     * 构造零网络；`onState` 把完整快照推给主窗渲染层（`evt:updateState`）。
     * `beforeInstall` 是安装前的收尾：停 mpv、落盘播放记录，
     * 避免 Setup 覆盖文件时还有 mpv.exe 占着 resources。
     */
    updater = new UpdateService({
      currentVersion: app.getVersion(),
      updatesDir: join(app.getPath('userData'), 'updates'),
      log: logLine,
      /**
       * ⚠ **本仓是私有仓库**：匿名调 `releases/latest` 一律 404，
       * 资产也下不动。令牌由 `readGithubToken()` 按
       * `STARBASE_GH_TOKEN` → `GH_TOKEN` → `GITHUB_TOKEN` → `gh auth token`
       * 的顺序取（这台机器上前三条都没有，走的是 gh 的凭据管理器）。
       * 只在内存里，不落盘、不进日志。
       */
      onState: (s) => {
        try { mainWindow?.webContents.send('evt:updateState', s); } catch { /* 窗口可能已销毁 */ }
      },
      beforeInstall: async () => {
        /** 干净停掉引擎（mpv.exe 退掉才能覆盖 resources 下的文件） */
        try { await stage?.setEngine(null); } catch { /* */ }
        try { await mpv.dispose(); } catch { /* */ }
        /** 播放进度落盘（安装重启后「继续观看」还在） */
        try { progress?.flush('安装更新'); } catch { /* */ }
      },
      quit: () => { try { app.quit(); } catch { /* */ } },
    });
    logLine(`[main] 更新目录：${join(app.getPath('userData'), 'updates')}`);
  } catch (e) {
    console.error('[main] 发现大厅/记录初始化失败: ' + (e instanceof Error ? e.message : String(e)));
  }

  const ipcCtx: IpcContext = {
    mainWindow,
    mpv,
    stage,
    hud,
    ...(quark ? { quark } : {}),
    ...(live ? { live } : {}),
    ...(discover ? { discover } : {}),
    ...(panSearch ? { panSearch } : {}),
    ...(library ? { library } : {}),
    ...(progress ? { progress } : {}),
    ...(fx ? { fx } : {}),
    ...(updater ? { updater } : {}),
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

  /**
   * **启动 8 秒后静默检查一次更新**（v3.5.0）。
   *
   * 三个"不打扰"的约束：
   *  ① 延迟 8 秒 —— 起来就联网会跟发现页 / 央视预热抢带宽，也拖慢首屏；
   *  ② `silent: true` —— 没有新版本 / 网络异常**完全静默**，连状态都不改；
   *  ③ 只有真发现新版本才推 `evt:updateState`（渲染层弹一次柔和提示）。
   * 离线模式（`STARBASE_OFFLINE=1`）在服务内部就挡掉了，一行请求都不会发。
   */
  if (updater) {
    const t = setTimeout(() => {
      void (async () => {
        try { await updater!.check({ silent: true }); } catch { /* 静默 */ }
      })();
    }, 8000);
    t.unref?.();
  }

  const stopPump = startStatePump(ipcCtx);

  // 主窗口的层级：全屏进出与几何跟随**统一交给协调器**（bindMainWindowTracking）
  /**
   * ⚠ **这里绝不能再调 `stage.setFullscreen(...)`**。
   *
   * 旧写法是：
   *   `mainWindow.on('enter-full-screen', () => void stage?.setFullscreen(true))`
   * 而 `setFullscreen()` 内部又会调 `main.setFullScreen(on)` ——
   * 形成 **事件 → setFullscreen → setFullScreen → 事件 …** 的回环，
   * 期间 `this.fullscreen` 被反复改写，退全屏时状态机已经分裂，
   * 这就是"进全屏后退不出来"的一条直接成因。
   *
   * 现在 `bindMainWindowTracking()` 只做"跟随重摆"，不回头改全屏状态；
   * 全屏**只由 `StageCoordinator.setFullscreen()` 这一个入口驱动**。
   */
  stage?.bindMainWindowTracking();

  /**
   * **主窗口的键盘输入收口**（第三层）。
   *
   * 为什么在主进程听 `before-input-event` 而不是渲染层 DOM：
   * 渲染层要处理"输入框里按 Esc 不该退全屏"这类特例，逻辑容易散；
   * 而主进程这一层**只在渲染层没有消费时**才拿到（Electron 的顺序是
   * 页面先处理，未 `preventDefault` 才冒泡到 here）——
   * 所以这里接到的都是"用户确实想让播放器响应该按键"的情况。
   */
  mainWindow.webContents.on('before-input-event', (evt, input) => {
    if (input.type !== 'keyDown') return;
    if (input.alt || input.control || input.meta) return;
    const norm = input.key === 'Esc' ? 'Escape' : input.key;
    const interesting = ['Escape', 'f', 'F', ' ', 'm', 'M',
      'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'];
    if (!interesting.includes(norm)) return;
    /**
     * **必须有"在播放"或"在全屏"才接管**。
     *
     * 主窗口里有粘贴框、搜索框与各种输入控件；`before-input-event` 在
     * 页面之前触发，不加这道闸的话用户在输入框里打 `f` / 空格 / 方向键
     * 就会触发全屏切换与暂停 —— 比"Esc 退不出全屏"更难用。
     */
    let busy = false;
    try {
      busy = (stage?.getFullscreenState().fullscreen ?? false)
        || (stage?.activeKind() ?? null) !== null;
    } catch { busy = false; }
    if (!busy) return;
    /**
     * **必须吞掉按键**。`before-input-event` 处理完不回灌页面，否则页面
     * 的 `keydown` 还会再转一次 `stage:escape` / `stage:toggleFullscreen` ——
     * 同一个物理按键判两遍，Esc 会"退全屏 + 关播放"连做两件事。
     * 由主进程统一处理并吞键，是这类"多层输入"唯一的正确收口。
     */
    evt.preventDefault();
    try { stage?.handleKey({ key: norm, type: 'keyDown' }); } catch { /* */ }
  });

  mainWindow.on('close', () => {
    /**
     * **第一行就同步干掉 mpv + HUD**（v3.8.2，治「关软件后任务栏闪出紫色
     * mpv 图标」）。
     *
     * 旧实现：`void stage?.dispose()` —— 异步，内部要 `await sleep(600)`
     * 再 taskkill，而且它**先解属主再销毁**。主窗口一关，Electron 立刻退出，
     * 中间这段时间 mpv 已经是个无主、可见的顶层窗口 → Windows 把它丢进
     * 任务栏，用户看到那个紫图标停 2~4 秒。
     *
     * 现在改成同步方法，顺序是：隐藏 HUD → 隐藏 mpv 窗口（属主链还在）
     * → `TerminateProcess` 直调强杀 → 最后才解属主。
     * 函数返回时 mpv.exe 已被系统受理终止。
     *
     * ⚠ **后面的异步 `dispose()` 不再调用**：它只对 `embed` 引擎
     * （`WebContentsView`，无独立进程）有意义，而那条路径由 `before-quit`
     * 里的 `void mpv.dispose()` 兜。放在这里会让本进程多活一轮 ——
     * 实测把 "mpv 归零" 从 650ms 拖到 796ms。
     */
    try { stage?.disposeForExitSync('mainWindow:close'); } catch { /* 退出路径不抛 */ }
    stopPump();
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
  /**
   * **第一行同步清 mpv + HUD**（v3.8.2）。
   *
   * 这条兜住「不经主窗口 close 的退出路径」：任务管理器结束、系统关机、
   * `app.quit()` 直接调用等。仍然是同步顺序：藏 HUD → 藏 mpv（属主链在）
   * → taskkill 进程树 → 解属主。
   */
  try { stage?.disposeForExitSync('before-quit'); } catch { /* 退出路径不抛 */ }
  /** 退出前把日志缓冲刷干净（此时才能接受一次同步写盘） */
  rlog('main', '=== 退出 ===');
  try { flushRuntimeLogSync(); } catch { /* */ }
  /** 前面同步版已经把进程杀了；这里只是异步兜底（对 embed 引擎有效） */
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
