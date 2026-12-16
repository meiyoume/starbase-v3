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
import { isAbsolute, join, normalize, relative } from 'node:path';
import { existsSync, mkdirSync, copyFileSync, writeFileSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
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
import { assertHandlers, evtName, pushFullscreen, pushHudVisible, pushState, registerIpc, startStatePump, type IpcContext } from './ipc';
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
 * **用户此刻是否正在输入框里打字**（v4.0.0）。
 *
 * 由渲染层通过 `ui:typingFocus` 上报（DOM 焦点只有渲染进程知道）。
 * `before-input-event` 读到 `true` 时只放行 Escape，其余按键全交页面 ——
 * 这样播放中在顶栏搜索框打 `f` / `m` / 空格 / 方向键不会再触发
 * 全屏 / 静音 / 暂停。
 */
let typingInInput = false;
/**
 * **画面增强 / 丝滑补帧配置**（v3.3.0）。
 *
 * 必须是**模块级**变量：`MpvEngine` 的 `startupProps` 回调在
 * `mpv.start()` 时读它（首次 `mpv:load` 就会触发），那一刻
 * 下面的 `registerIpc` 闭包还没执行到初始化点。
 */
let fx: FxStore | null = null;
/** v4.2.7：退出前同步 flush 记录/收藏的防抖写盘 */
let libraryStoreForExit: LibraryStore | null = null;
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
/**
 * **VapourSynth + RIFE 运行时目录**（v4.0.1）。
 *
 * 打包后 `resources/vs`，开发期 `assets/vs`。VS 的核心 DLL 与便携 Python 都放在
 * `vs/python/`（CPython 3.8+ 的扩展模块只从"应用目录 + add_dll_directory"
 * 找依赖，`vapoursynth.pyd` 必须和 `python312.dll`、`libvapoursynth.dll` 同目录），
 * 所以判据是「根目录或 `python/` 下有 VSScript.dll」。
 */
function resolveVsDir(): string | null {
  const root = app.getAppPath();
  const cands = [
    join(process.resourcesPath ?? '', 'vs'),
    join(root, 'assets', 'vs'),
    join(root, '..', 'assets', 'vs'),
  ];
  const pkg = join('python', 'Lib', 'site-packages', 'vapoursynth');
  return cands.find((d) => d && (
    existsSync(join(d, 'VSScript.dll'))
    || existsSync(join(d, 'python', 'VSScript.dll'))
    || existsSync(join(d, pkg, 'VSScript.dll'))
  )) ?? null;
}

/**
 * **喂给 mpv 的 VS 环境变量**。
 *
 * `VSScript.dll` 靠 PATH 被 `LoadLibrary` 找到；便携版 Python 靠
 * `PYTHONHOME` / `PYTHONPATH` 找到标准库与 `vapoursynth` 模块。
 * 缺任何一项，`--vf=vapoursynth=` 都会在起播时静默失效。
 */
function vsExtraEnv(): Record<string, string> | undefined {
  const dir = resolveVsDir();
  if (!dir) return undefined;
  const py = join(dir, 'python');
  /** VSScript.dll 与 libvapoursynth*.dll 就在 vapoursynth 包目录里（见 README） */
  const pkg = join(py, 'Lib', 'site-packages', 'vapoursynth');
  const hasPy = existsSync(join(py, 'python312.dll'));
  const parts = hasPy ? [pkg, py, dir, join(py, 'Scripts')] : [pkg, dir];
  return {
    PATH: [...parts, process.env['PATH'] ?? ''].join(';'),
    ...(hasPy
      ? {
        PYTHONHOME: py,
        PYTHONPATH: [join(py, 'Lib'), join(py, 'Lib', 'site-packages'), join(py, 'DLLs')].join(';'),
      }
      : {}),
  };
}

/**
 * **把 `starbase_rife.vpy` 复制到 mpv 的工作目录**（v4.0.1）。
 *
 * `fxToProps` 里写的是相对文件名 `starbase_rife.vpy`，而 mpv 的 CWD 是
 * `userData/mpv` —— 不复制过去就会"找不到 VS 脚本"。相对名也顺便躲开了
 * mpv 滤镜参数用 `:` 分隔、Windows 盘符 `C:` 会把它切碎的问题。
 *
 * ⚠ **目标帧率不能走 mpv 滤镜参数**：自定义 `key=value` 会让 mpv 在解析
 * 命令行时 `Error parsing option rifeFps (option not found)` 直接退出。
 * 所以用户选的帧率写在脚本旁边的 `rife-config.json`，脚本自己读。
 */
/**
 * **选对 Vulkan 设备**（v4.0.2 真机实测）：ncnn 的 `gpu_id=-1` 取设备 0，
 * 双显卡笔记本上那往往是**核显** —— RIFE 建在核显上"能跑但每秒十几帧"，
 * 1080P 直接 95 帧狂丢。实测本机 device 1 才是 RTX 4060（核显 1.6fps vs 独显 18.7fps）。
 *
 * 探活方式：用包内的便携 Python 起一次 `list_gpu=True`，读 ncnn 打印的设备表，
 * 挑名字像独显（NVIDIA / RTX / Radeon / Arc…）的那一项。结果落到
 * `rife-config.json` 的 `gpuId`，脚本起播时读走。探测失败就回 -1（交给 ncnn 默认）。
 */
const RIFE_GPU_PROBE_SRC = [
  'import sys',
  'import vapoursynth as vs',
  'core = vs.core',
  'core.std.LoadPlugin(path=sys.argv[1])',
  'clip = core.std.BlankClip(width=320, height=180, format=vs.RGBS, fpsnum=24, fpsden=1, length=2)',
  'try:',
  '    core.rife.RIFE(clip, model=23, factor_num=2, factor_den=1, list_gpu=True)',
  'except Exception:',
  '    pass',
].join('\n');

let rifeGpuId: number | null = null;
let rifeGpuProbe: Promise<number> | null = null;

/** 从 `[0 Intel(R) UHD Graphics] queueC=…` 设备表里挑独显下标 */
function pickDiscreteGpuId(text: string): number {
  const rows: Array<{ id: number; name: string }> = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\[(\d+)\s+([^\]]+)\]/.exec(line.trim());
    if (m) {
      const prev = rows[rows.length - 1];
      if (!prev || prev.id !== Number(m[1])) rows.push({ id: Number(m[1]), name: String(m[2] ?? '') });
    }
  }
  const discrete = rows.filter((r) => /nvidia|geforce|rtx|quadro|radeon|\brx\b|arc\s|iris\s?xe\s?max/i.test(r.name));
  if (discrete.length) return discrete[0]!.id;
  const notWeak = rows.filter((r) => !/intel|uhd|hd graphics|basic render|microsoft/i.test(r.name));
  return notWeak.length ? notWeak[0]!.id : -1;
}

function detectRifeGpuId(): Promise<number> {
  if (rifeGpuId !== null) return Promise.resolve(rifeGpuId);
  if (rifeGpuProbe) return rifeGpuProbe;
  rifeGpuProbe = new Promise<number>((done) => {
    const dir = resolveVsDir();
    const py = dir ? join(dir, 'python', 'python.exe') : '';
    const dll = dir ? join(dir, 'RIFE.dll') : '';
    if (!py || !dll || !existsSync(py) || !existsSync(dll)) { done(-1); return; }
    try {
      const workDir = join(app.getPath('userData'), 'mpv');
      mkdirSync(workDir, { recursive: true });
      const probe = join(workDir, 'rife-gpu-probe.py');
      writeFileSync(probe, RIFE_GPU_PROBE_SRC, 'utf8');
      let buf = '';
      const child = spawn(py, ['-I', probe, dll], {
        cwd: dir!, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ...(vsExtraEnv() ?? {}) },
      });
      const kill = setTimeout(() => { try { child.kill(); } catch { /* */ } }, 20000);
      child.stdout?.setEncoding('utf8'); child.stdout?.on('data', (c: string) => { buf += c; });
      child.stderr?.setEncoding('utf8'); child.stderr?.on('data', (c: string) => { buf += c; });
      child.on('error', () => { clearTimeout(kill); rifeGpuId = -1; done(-1); });
      child.on('close', () => {
        clearTimeout(kill);
        const id = pickDiscreteGpuId(buf);
        rifeGpuId = id;
        rlog('main', `RIFE 独显探测 → gpu_id=${id}`);
        if (id >= 0) writeRifeConfig(0, undefined, id);
        done(id);
      });
    } catch { rifeGpuId = -1; done(-1); }
  });
  return rifeGpuProbe;
}

/** 读现有 rife-config.json，保住 fps/srcFps/gpuId 里不在本次写入范围的那些 */
function readRifeCfg(workDir: string): { fps?: number; srcFps?: number; gpuId?: number } {
  try {
    return JSON.parse(readFileSync(join(workDir, 'rife-config.json'), 'utf8')) as {
      fps?: number; srcFps?: number; gpuId?: number;
    };
  } catch { return {}; }
}

function prepareRifeScript(workDir: string): void {
  const dir = resolveVsDir();
  if (!dir) return;
  const from = join(dir, 'starbase_rife.vpy');
  if (!existsSync(from)) return;
  try {
    mkdirSync(workDir, { recursive: true });
    copyFileSync(from, join(workDir, 'starbase_rife.vpy'));
    /** 常用档位先备好 —— `vf` 用的是带帧率的文件名（见 vfFor 注释） */
    for (const fps of [48, 50, 60]) copyFileSync(from, join(workDir, `starbase_rife_${fps}.vpy`));
    /**
     * **CPU 档的 MVTools 脚本**（v4.0.3）：同样按文件名携带目标帧率。
     * 插件不在也照抄（脚本自己会报找不到 dll，主进程不会选它）。
     */
    const mvFrom = join(dir, 'starbase_mvtools.vpy');
    if (existsSync(mvFrom)) {
      copyFileSync(mvFrom, join(workDir, 'starbase_mvtools.vpy'));
      for (const fps of [48, 50, 60]) copyFileSync(mvFrom, join(workDir, `starbase_mvtools_${fps}.vpy`));
    }
    const cfg = join(workDir, 'rife-config.json');
    if (!existsSync(cfg)) {
      writeFileSync(cfg, JSON.stringify({ fps: 0, srcFps: 0, gpuId: rifeGpuId ?? -1 }), 'utf8');
    } else if (rifeGpuId !== null) {
      const old = readRifeCfg(workDir);
      if (old.gpuId !== rifeGpuId) {
        writeFileSync(cfg, JSON.stringify({ fps: old.fps ?? 0, srcFps: old.srcFps ?? 0, gpuId: rifeGpuId }), 'utf8');
      }
    }
  } catch { /* 复制失败只会让 rife 档不可用，不影响其它功能 */ }
}

/**
 * **RIFE 运行时就绪（严格懒加载 + 可 await，v4.2.5）**。
 *
 * 旧实现在 `gpuId` 未落盘时**异步补探**然后立刻返回 —— `applyFxDiff` 紧接着
 * 就下发 `vf=vapoursynth=...`，脚本读到的 `gpuId` 还是 -1 → ncnn 走 device 0
 * = **Intel 核显**，1080P 只跑十几帧，用户体感就是"开显卡 AI 反而更卡"。
 *
 * 现在返回 `Promise<number>`：调用方**必须 await** 才下发 vf。
 * 顺序：① 读落盘 `gpuId`（>=0 直接返回，永不探）→ ② 拷脚本 → ③ 缺了就真探
 * `detectRifeGpuId()`（内部会写回配置）→ ④ 回读配置确认 `gpuId`。
 */
let rifeRuntimeReady = false;
let rifeReadyPromise: Promise<number> | null = null;
async function ensureRifeReady(targetFps = 0, srcFps?: number): Promise<number> {
  const workDir = join(app.getPath('userData'), 'mpv');
  /** ① 落盘优先 */
  let persisted = -1;
  try { persisted = Number(readRifeCfg(workDir).gpuId ?? -1); } catch { /* */ }
  if (Number.isFinite(persisted) && persisted >= 0) {
    rifeGpuId = persisted;
    rifeRuntimeReady = true;
  }
  /** ② 脚本落位（无论是否首启都要跑：升级后 vpy 要覆盖旧的） */
  try { prepareRifeScript(workDir); } catch { /* 拷失败只是 rife 档不可用 */ }
  /** ③ 缺有效 gpuId 才真探一次；并发调用共享同一个 Promise */
  if (persisted < 0) {
    if (!rifeGpuProbe) {
      void detectRifeGpuId().then((id) => {
        rlog('main', `首次补帧的独显探测完成 → gpu_id=${id}（已持久化，以后不再探）`);
      }).catch(() => { /* 探测失败交给 ncnn 默认设备 */ });
    }
    try { await detectRifeGpuId(); } catch { /* */ }
  }
  rifeRuntimeReady = true;
  /** ④ 回读确认（落盘 + 内存双口径，日志留痕给验收断言） */
  let gpu = -1;
  try { gpu = Number(readRifeCfg(workDir).gpuId ?? -1); } catch { /* */ }
  if (!Number.isFinite(gpu) || gpu < 0) gpu = rifeGpuId ?? -1;
  if (targetFps > 0 || srcFps) writeRifeConfig(targetFps, srcFps, gpu >= 0 ? gpu : undefined);
  rlog('main', `RIFE gpu_id=${gpu}（fps=${targetFps || 'auto'} srcFps=${srcFps ?? '?'} 落盘=${join(workDir, 'rife-config.json')}）`);
  return gpu;
}

/**
 * **写 RIFE 目标帧率**（v4.0.1）：0 = 自动 2×。
 * `applyFxDiff` / `syncFxForCurrentMedia` 算出真引擎是 rife 时调它，
 * 下一次加载脚本就按新帧率跑（脚本在滤镜初始化时读一次）。
 *
 * ⚠ 必须**连片源帧率一起写**：mpv 传给 VS 的 `video_in` 没有 fps 元数据
 * （`clip.fps is None`），脚本自己算不出倍率 —— 真机实测 60 帧档只会跑成 48。
 */
function writeRifeConfig(targetFps: number, srcFps?: number, gpuId?: number): void {
  const vsDir = resolveVsDir();
  if (!vsDir) return;
  try {
    const workDir = join(app.getPath('userData'), 'mpv');
    mkdirSync(workDir, { recursive: true });
    const fps = Math.round(targetFps) || 0;
    /** fps=0（探测阶段只补 gpuId）时不覆盖已有帧率 */
    const old = readRifeCfg(workDir);
    const gpu = gpuId ?? rifeGpuId ?? old.gpuId ?? -1;
    const cfg = {
      fps: targetFps > 0 ? fps : (old.fps ?? 0),
      srcFps: Number(srcFps) > 0 ? Number(srcFps) : (old.srcFps ?? 0),
      gpuId: gpu,
    };
    writeFileSync(join(workDir, 'rife-config.json'), JSON.stringify(cfg), 'utf8');
    /**
     * `vf` 指向 `starbase_rife_<fps>.vpy`：mpv 只认字符串变化才重建链。
     * **每次启动都覆盖**（v4.0.3）：旧版是"不存在才拷"，于是升级用户的
     * 运行时脚本永远是安装第一个版本的，调优后的 vpy 根本进不去。
     *
     * ⚠ **源缺失时必须补拷**（v4.2.2）：`ensureRifeRuntime()` 里的
     * `prepareRifeScript` 是懒加载的，用户如果先从别处（旧版残留 /
     * 手工清理）拿到了 `rife-config.json` 而 `assets/vs` 下的源脚本被换掉，
     * 这里 `copyFileSync` 会抛 → 整个 `try` 被吞 → **`vf` 指向一个不存在的
     * vpy，mpv 起播即失败**（表现为"开补帧就黑屏"）。
     * 所以这条路径要自己保证"源在 + 目标在"，不能只依赖上游。
     */
    if (fps > 0) {
      const named = join(workDir, `starbase_rife_${fps}.vpy`);
      const rifeSrc = join(vsDir, 'starbase_rife.vpy');
      if (existsSync(rifeSrc)) copyFileSync(rifeSrc, named);
      else if (!existsSync(named)) {
        /** 源没有、目标也没有 → 记一行，让 `rifeRuntimeAvailable` 的判据兜底 */
        rlog('fx', `RIFE 脚本缺失：既无 ${rifeSrc} 也无 ${named}，本轮不挂 vapoursynth`);
      }
      /** CPU 档同样按帧率命名（v4.0.3） */
      const mvSrc = join(vsDir, 'starbase_mvtools.vpy');
      const mvNamed = join(workDir, `starbase_mvtools_${fps}.vpy`);
      if (existsSync(mvSrc)) copyFileSync(mvSrc, mvNamed);
    }
  } catch { /* 写不进去就保持上一次的帧率 */ }
}

const mpv = new MpvEngine({
  exePath: MPV_EXE,
  workDir: join(app.getPath('userData'), 'mpv'),
  /** v4.0.1：VS 运行时目录 + 便携 Python 环境（没有运行时则为 undefined） */
  extraEnv: vsExtraEnv(),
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

/**
 * **建主窗口实例**（v4.0.1 拆分，只建壳、不加载页面）。
 *
 * 为什么必须拆：旧实现 `createMainWindow()` 里直接 `await loadURL()` ——
 * 渲染层一加载就发 `mpv:state` / `discover:list`，而 `registerIpc()` 要等
 * 所有服务构造完（一两百毫秒）才执行，首屏请求撞上"没有 handler" →
 * 渲染层 catch 后等下一轮轮询，用户看到十几秒空白。
 * 现在先建壳 → 服务就绪 → `registerIpc` → 再 `loadMainWindow()`。
 */
function createMainWindow(): BrowserWindow {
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
      /**
       * **不要因为窗口隐藏/最小化就节流渲染进程**（v4.0.1 首屏）。
       * 静默验收 `STARBASE_HIDE_WINDOWS=1` 时窗口从不 show，Chromium 会把
       * 这个 renderer 当后台页降优先级 —— 实测首屏多花 800ms+；
       * 用户把窗口最小化听声音时也不该被降频。
       */
      backgroundThrottling: false,
    },
  });

  /**
   * **不在 `ready-to-show` 就 show**（v4.0.2）。
   *
   * 旧实现窗口一 ready-to-show 就亮，可那时 React 还没挂载 —— 用户看到
   * 一整块纯白（`backgroundColor:#ffffff`）+ 顶部空白，真机报"启动白屏"。
   * 现在等渲染层首帧画完发 `ui:ready`（1.2 秒兜底）再显示，窗口一出现
   * 就是完整的发现大厅（`index.html` 里还有同主题的内联骨架兜住极端情况）。
   */

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });

  return win;
}

/** **加载渲染层**（IPC 已注册完之后才调，v4.0.1） */
async function loadMainWindow(win: BrowserWindow): Promise<void> {
  const devUrl = process.env.STARBASE_DEV_SERVER;
  if (IS_DEV && devUrl) {
    await win.loadURL(devUrl + '/app/index.html');
  } else {
    await win.loadURL(`${APP_SCHEME}://app/app/index.html`);
  }
}

/**
 * app:// 协议：两件事
 *   ① 把 `app://app/...` 映射到 `dist/renderer` 里的文件（限制在目录内，防穿越）；
 *   ② `app://poster?u=<encodedUrl>` —— **海报二进制直出**（v4.2.0）。
 */
function registerAppProtocol(getDiscover?: () => DiscoverService | null): void {
  protocol.handle(APP_SCHEME, async (req) => {
    try {
      const u = new URL(req.url);
      /**
       * ---- ② 海报二进制流（v4.2.0）----
       *
       * 旧链路：主进程取图 → base64 成 `data:image/...` 字符串 → IPC →
       * 渲染进程 state → `<img src>`。一张 200KB 的 JPEG 变成 267KB 字符串，
       * 一屏 50 张就是十几 MB 在进程间来回复制。
       *
       * 新链路：`<img src="star://poster?u=...">`（⚠ scheme 是 `star`，
       * 见 `shared/app-paths.ts` 的 `APP_SCHEME` —— 这里能命中就是因为
       * `protocol.handle` 接管的是同一个 scheme），主进程命中内存/磁盘缓存后
       * 直接 `new Response(bytes)`，Chromium 自己解码并纳入它自己的图片缓存
       * （`immutable` + 一天有效期）。IPC 上**一个字节都不再传**。
       *
       * ⚠ 离线硬闸照旧：`DiscoverService` 内部走 `RateLimitedHttpClient`，
       * `STARBASE_OFFLINE=1` 时非回环地址一律拦截 —— 缓存命中不联网，
       * 缓存未命中就直接失败（不会偷偷外连）。
       */
      if (u.host === 'poster' || u.pathname === '/poster') {
        const raw = u.searchParams.get('u') || '';
        if (!raw) return new Response('missing u', { status: 400 });
        /**
         * `discover` 是在 `registerAppProtocol` **之后**才构造的
         * （协议注册要在 `whenReady` 最早做，服务构造要等 IPC 一起），
         * 所以这里用 getter 闭包取，避免拿到 `null` 快照。
         */
        const svc = getDiscover ? getDiscover() : null;
        if (!svc) return new Response('no discover', { status: 503 });
        const hit = await svc.posterBytes(raw);
        if (!hit) return new Response('poster unavailable', { status: 404 });
        return new Response(hit.bytes, {
          status: 200,
          headers: {
            'Content-Type': hit.mime,
            'Content-Length': String(hit.bytes.length),
            /** 海报是不变资源：一天有效期 + immutable，交给 Chromium 自己的缓存 */
            'Cache-Control': 'public, max-age=86400, immutable',
          },
        });
      }

      // app://app/app/index.html → host=app, pathname=/app/index.html
      const rel = decodeURIComponent(u.pathname).replace(/^\/+/, '');
      const target = normalize(join(RENDERER_DIR, rel));
      const root = normalize(RENDERER_DIR);
      const diff = relative(root, target);
      if (diff.startsWith('..') || isAbsolute(diff)) {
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
 * 静默验收：隐藏窗不得被原生遮挡检测降成 1fps/0fps（rAF 停摆会导致 CDP 输入 ack 超时）。
 * 只在 STARBASE_HIDE_WINDOWS=1 下生效，不影响正常窗口。
 */
if (HIDE_WINDOWS) {
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
  app.commandLine.appendSwitch('disable-renderer-backgrounding');
  app.commandLine.appendSwitch('disable-background-timer-throttling');
  const curDf = app.commandLine.getSwitchValue('disable-features');
  app.commandLine.appendSwitch('disable-features', curDf ? `${curDf},CalculateNativeWinOcclusion` : 'CalculateNativeWinOcclusion');
}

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
  /**
   * v4.2.2：静默验收下**绝不** restore/show/focus。
   * 那三件事都会把从未 show 过的隐藏窗强行上屏（用户实测见到纯白空窗），
   * 而且 focus 还会抢前台，直接违反"零抢焦点"红线。
   */
  if (HIDE_WINDOWS) {
    rlog('main', '第二实例被拦截（静默模式：不唤醒窗口、不抢焦点）');
    return;
  }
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
  /**
   * **任务栏单图标**（v4.2.5）：显式设置 AppUserModelID。
   *
   * 打包版 electron-builder 会把它写进 exe 的 manifest，但开发态
   * （`electron .`）与部分升级安装场景下不会 —— 任务栏会出现两个图标
   * （主窗一个、HUD/mpv 一个）。这里统一钉死，和 `build.appId` 完全一致。
   */
  try { app.setAppUserModelId('com.meiyoume.starbase.v3'); } catch { /* 非 Windows 忽略 */ }
  const logPath = initRuntimeLog(app.getPath('userData'));
  rlog('main', `=== 启动 v${app.getVersion()} · electron ${process.versions.electron} ===`);
  /**
   * **AUMID 生效回执**（v4.2.5）：未打包进程没有包标识，外部
   * `GetApplicationUserModelId` 永远拿不到；进程内
   * `GetCurrentProcessExplicitAppUserModelID` 返回 `S_OK`（hr=0）
   * 就说明系统里确实存在显式 AUMID（node/explorer 等未设置者是 E_FAIL）。
   * 指针内容不解引用（不同 koffi 版本对 `wchar_t**` 出参处理不稳），
   * 只记录回执 + 我们钉的常量，门禁据此断言。
   */
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const koffi = require('koffi') as typeof import('koffi');
    const shell32 = koffi.load('shell32.dll');
    const getter = shell32.func('GetCurrentProcessExplicitAppUserModelID', 'int32', [koffi.pointer(koffi.pointer('void'))]);
    const holder: Array<unknown> = [null];
    const hr = getter(holder) as number;
    rlog('main', `AppUserModelId 回执 = com.meiyoume.starbase.v3（Windows hr=${hr}）`);
  } catch (e) {
    rlog('main', 'AppUserModelId 回执失败：' + (e instanceof Error ? e.message : String(e)));
  }
  rlog('main', `userData：${app.getPath('userData')}`);
  rlog('main', `原生模块：${nativeOk ? 'OK' : '降级(' + (nativeStatus().reason ?? '?') + ')'}`);

  registerAppProtocol(() => discover);
  /**
   * v4.2.1：**启动期不碰 RIFE**。脚本复制 + 独显探测都在
   * `setRifeTargetFps`（用户真的开补帧那一刻）里懒加载，见 `ensureRifeRuntime`。
   */

  /** **只建壳**：此时还不加载页面，避免首屏请求撞上未注册的 IPC（v4.0.1） */
  mainWindow = createMainWindow();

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
    /**
     * **HUD 显隐变化时补推一次全屏态**（v4.2.5）。
     *
     * HUD 被唤醒（含验收的 `forceWakeHud`）时不一定会收到 `evt:fullscreen` ——
     * 事件只在**状态切换**那一刻发；HUD 若在切换后才建/重挂载，就永远以为
     * 自己在窗口态，`useHitLayerClicks(enabled=false)` 把点画面全部吞掉
     * （安装版实测 `{click:6,sbx:0}`、单击不暂停）。
     * 唤醒是天然的同步点：这里补一份权威全屏态，HUD 立刻自洽。
     */
    onHudVisible: (v) => {
      if (!ctx) return;
      if (v) pushFullscreen(ctx, true);
      pushHudVisible(ctx, v);
    },
    /**
     * **点视频画面收起了菜单/增强面板**（v4.0.3）→ 通知渲染层收起面板。
     * 窗口态的「画面增强」面板画在主窗口里，所以关菜单信号必须回到主窗。
     */
    onMenuClosedByClick: () => {
      try { hud.send(evtName('closeMenu'), null); } catch { /* HUD 可能未建 */ }
      try { mainWindow?.webContents.send('evt:closeMenu'); } catch { /* */ }
    },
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
  /** 共享限速 HTTP 客户端（供夸克服务与直播网络源添加共用） */
  const sharedHttpClient = new RateLimitedHttpClient();

  try {
    quark = new QuarkService({
      userDataDir: app.getPath('userData'),
      client: sharedHttpClient,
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
    /** v4.0.2：`quark.start()` 推迟到首屏之后（见 reveal） */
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
        client: sharedHttpClient,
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
      /** v4.0.2：`live.start()` 推迟到首屏之后（见 reveal） */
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
    libraryStoreForExit = library;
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

  /**
   * **首屏就绪 → 亮窗 → 后台服务**（v4.0.2 启动重排，v4.2.1 再次大幅瘦身）。
   *
   * 真机问题（v4.2.0 用户实测「刚打开卡住几秒」）：启动期并发跑
   * `loadMainWindow` + `hud.create` + **独显 Vulkan 探测**（`python.exe` 起停）
   * + `prepareRifeScript`（拷 VS 脚本），主线程与 GPU 抢成一团。
   *
   * v4.2.1 的三条硬规矩：
   *   ① **绝不**在启动期探测独显 / 拷 RIFE 脚本 —— 只在用户真的开补帧、
   *      真的起 mpv 那一刻做，且 `gpuId` 落盘后永不再探；
   *   ② **绝不**在启动期建 HUD —— 删掉原来那个 2 秒定时器。逛发现大厅时
   *      只跑 1 个渲染进程，0 后台抢 GPU；
   *   ③ 夸克流代理 / 直播服务**让出首屏交互帧**（`setTimeout 400ms`）再起。
   */
  let revealed = false;
  let uiFallback: NodeJS.Timeout | null = null;
  let hudCreating: Promise<boolean> | null = null;
  const ensureHud = (): Promise<boolean> => {
    if (!mainWindow) return Promise.resolve(false);
    if (!hudCreating) {
      const p = hud.create(mainWindow).then(
        (ok) => {
          if (!ok && hudCreating === p) hudCreating = null;
          return ok;
        },
        () => {
          if (hudCreating === p) hudCreating = null;
          return false;
        },
      );
      hudCreating = p;
    }
    return hudCreating;
  };
  const reveal = (why: string): void => {
    if (revealed) return;
    revealed = true;
    rlog('main', `首屏就绪（${why}）→ 显示主窗口 + 延后启动服务`);
    if (!HIDE_WINDOWS && mainWindow) {
      try { mainWindow.show(); } catch { /* 已销毁 */ }
    }
    /**
     * 静默验收：从未 show 过的隐藏窗 Chromium 不激活帧源，rAF 只有 1Hz
     * （CDP 输入 ack 也会超时）。在屏幕外 + 全透明做一次 60ms 的 showInactive/hide
     * 激活帧源，桌面不可见、不抢前台、不改窗口几何。
     */
    if (HIDE_WINDOWS && mainWindow) {
      const w = mainWindow;
      try {
        const saved = w.getBounds();
        w.setSkipTaskbar(true);
        w.setPosition(-3000, -3000, false);
        try { w.setOpacity(0); } catch { /* */ }
        w.showInactive();
        const t = setTimeout(() => {
          try {
            w.hide();
            w.setOpacity(1);
            w.setBounds(saved, false);
          } catch { /* 已销毁 */ }
        }, 60);
        t.unref?.();
      } catch { /* 忽略 */ }
    }
    /**
     * ⚠ **这里刻意什么都不做**（v4.2.1）：
     *  · 不建 HUD（旧版 2 秒后强建 → 多一个 renderer 抢 GPU）；
     *  · 不拷 RIFE 脚本（`prepareRifeScript` 首次补帧时才做）；
     *  · 不探独显（`detectRifeGpuId` 要起 `python.exe`，启动期最大冻结元凶）。
     * 用户打开软件的那一刻，进程里只有主窗口一个 renderer。
     */
    /**
     * ③ 让出**首屏交互帧**再初始化后台服务（夸克流代理要建监听 + 扫残留目录，
     * 直播服务要拉频道清单）。400ms 足够让用户滚动发现大厅的第一屏。
     */
    const t = setTimeout(() => {
      try {
        void quark?.start().catch((e) => {
          rlog('main', '夸克服务启动失败: ' + (e instanceof Error ? e.message : String(e)));
        });
      } catch { /* */ }
      try { live?.start(); } catch { /* */ }
    }, 400);
    t.unref?.();
  };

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
    /** 输入框焦点 → 快捷键放行（v4.0.0） */
    setTypingFocus: (typing: boolean) => { typingInInput = typing; },
    /**
     * RIFE 目标帧率落盘（v4.0.1，供 VS 脚本读取）。
     * **只有走到这里才是"用户真的要补帧"** —— 严格懒加载的唯一入口（v4.2.1）：
     * 首次拷脚本 + 首次（且仅一次）独显探测都发生在这里，启动期零开销。
     */
    setRifeTargetFps: (fps: number, srcFps?: number) => ensureRifeReady(fps, srcFps),
    /** 渲染层首帧画完（v4.0.2）：此刻才显示窗口，0ms 纯白屏 */
    onUiReady: () => { if (uiFallback) clearTimeout(uiFallback); reveal('ui:ready'); },
    /** 首次进入播放/直播前按需建 HUD（懒创建的第二道保险） */
    ensureHud: () => ensureHud().catch(() => false),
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

  /**
   * **只加载主页面，不建 HUD**（v4.0.2）。
   * HUD 的建窗/加载推迟到首屏后 2 秒（或首次播放前按需），启动期不再
   * 和主窗口抢主线程与 GPU。
   */
  await loadMainWindow(mainWindow);
  /** 兜底：渲染层 1.2 秒内没发 `ui:ready`（极端卡顿/异常）也照样亮窗 */
  uiFallback = setTimeout(() => reveal('1.2s 兜底'), 1200);
  uiFallback.unref?.();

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
  /**
   * **HUD 唤醒补偿**（v4.2.0）：`evt:state` 只发给可见 HUD，
   * 所以亮起来的那一刻要补推一份最新状态，否则 HUD 首帧挂着旧的进度。
   */
  try { hud.onShown = () => { try { pushState(ipcCtx); } catch { /* */ } }; } catch { /* 容错 */ }
  /**
   * **HUD 页面加载完成 → 按权威状态补推**（v4.2.5）。
   *
   * HUD 常在与全屏信号并发时创建：`evt:hudVisible(true)` 可能早于 preload
   * 订阅而丢失，之后没人再发 —— HUD 永远 `visible=false`，全屏控制条整块消失。
   * 这里用主进程的真实状态补一次，与事件丢失与否无关。
   */
  try {
    hud.onLoaded = () => {
      try {
        const vis = hud.isVisible();
        pushFullscreen(ipcCtx, vis);
        pushHudVisible(ipcCtx, vis);
        pushState(ipcCtx);
      } catch { /* 窗口还没完全就绪 */ }
    };
  } catch { /* 容错 */ }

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
     * **用户正在输入框里打字 → 只放行 Escape，其余全交页面**（v4.0.0）。
     *
     * 真机缺陷：播放中在顶栏搜索框打 `f` / `m` / 空格 / 左右键，
     * 会触发全屏 / 静音 / 暂停，根本打不出字。
     *
     * 为什么主进程自己判断不了：DOM 焦点在渲染进程里，
     * `before-input-event` 拿到的 `input` 只有键码，没有焦点信息。
     * 所以由渲染层上报（`ui:typingFocus`），这里只读一个布尔。
     *
     * Escape 仍然放行给播放器：用户想"退出全屏"时不该被输入框卡住，
     * 而输入框里按 Esc 顶多是失焦，无副作用。
     */
    if (typingInInput && norm !== 'Escape') return;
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
    if (BrowserWindow.getAllWindows().length === 0) {
      mainWindow = createMainWindow();
      void loadMainWindow(mainWindow);
    }
  });
});

app.on('window-all-closed', () => {
  // Windows 上退出应用（阶段1 没有托盘常驻）
  app.quit();
});

let exitCleanupDone = false;
app.on('before-quit', (event) => {
  /**
   * **第一行同步清 mpv + HUD**（v3.8.2）。
   */
  try { stage?.disposeForExitSync('before-quit'); } catch { /* 退出路径不抛 */ }
  try { libraryStoreForExit?.flushSync(); } catch { /* 退出路径不抛 */ }
  rlog('main', '=== 退出 ===');
  try { flushRuntimeLogSync(); } catch { /* */ }
  hudCleanup();
  try { live?.dispose(); } catch { /* 退出路径不抛 */ }
  if (quark && !exitCleanupDone) {
    exitCleanupDone = true;
    event.preventDefault();
    const cleanup = quark.disposeForExit().catch((e) => {
      if (IS_DEV) console.log('[main] 夸克退出清理异常: ' + (e instanceof Error ? e.message : String(e)));
    });
    const budget = new Promise<void>((r) => setTimeout(r, 1500));
    void Promise.race([cleanup, budget]).finally(() => {
      app.exit(0);
    });
  }
});

function hudCleanup(): void {
  try { hud.dispose(); } catch { /* */ }
}
