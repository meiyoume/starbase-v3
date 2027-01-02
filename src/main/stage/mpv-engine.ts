/**
 * **mpv 播放内核**（命名管道 JSON IPC）。
 *
 * 关键技术点（都来自旧项目真机实测）：
 *  · **不用 `--wid` 内嵌**：mpv 内嵌到 Electron 窗口里会与 Chromium 合成器抢渲染，
 *    全屏/缩放时必然撕裂或黑屏。做法是让 mpv 开**自己的顶层窗口**，
 *    再用 koffi 把它摆到视频区上、并把 owner 绑到主窗口（见 stage-coordinator）。
 *  · **NDJSON 半包/粘包**：mpv 一次性可能吐多行、也可能吐半行。必须有行缓冲。
 *  · **`observe_property` 必须用整数 id**：mpv 允许字符串属性名，但回复里
 *    `data` 字段只带 id，用字符串就没法把事件对回属性名。
 *  · **每次起播强制重设 referrer / user-agent / http-header-fields**：
 *    mpv 进程长驻，上一部片的头会留到下一部 → 莫名其妙的 403。
 *  · **音量/静音每次起播都重设**：上一台被静音过，`mute=true` 会一直留着。
 *  · **IPC 方向必须是 "mpv 当服务端、我们连过去"**（实测决定，见 createPipeServer 注释）：
 *    反过来（我们 listen、mpv 连）会 `[ipc] Couldn't create first pipe instance:
 *    拒绝访问 (0x80070005)` —— Node 建的管道默认只给创建者完全控制权，
 *    mpv 作为客户端拿不到写权限，直接连不上，表现为"mpv 起了但 IPC 超时"。
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type {
  LoadOptions, LoadResult, MediaTrack, PlaybackState, TrackType, Volume,
} from '../../shared/types';
import { volume as mkVolume } from '../../shared/types';
import { DOUBLE_CLICK_WINDOW_MS } from '../../shared/constants';
import { assignProcessToKillOnCloseJob, findWindowByPid, terminateProcessSync } from '../win32/native-window';

/* ============================================================
   类型
   ============================================================ */

export interface MpvEngineOptions {
  /** mpv.exe 绝对路径 */
  readonly exePath: string;
  /** 工作目录（放 input.conf / 日志），默认 exe 同级 */
  readonly workDir?: string;
  /**
   * **额外环境变量**（v4.0.1，给 VapourSynth 运行时用）。
   *
   * `VSScript.dll` 是 mpv 用 `LoadLibrary` 动态加载的 —— 它在 mpv 进程的
   * PATH 里找；VS 的 Python 又需要 `PYTHONHOME` / `PYTHONPATH` 指到便携版。
   * 所以 spawn 时必须显式带上这三项，否则「显卡 AI」一开就报
   * `VapourSynth not found`。
   */
  readonly extraEnv?: Readonly<Record<string, string>>;
  /** 轮询/命令超时 */
  readonly commandTimeoutMs?: number;
  readonly log?: (msg: string) => void;
  /**
   * **启动时就要带上的 mpv 属性**（v3.3.0 画面增强）。
   *
   * 为什么要走启动参数而不是起播后 `set_property`：
   * `sharpen / scale / cscale / dscale / deband / contrast` 每一项都会让
   * mpv **重建视频输出链**。4K 原盘上起播后再设，实测 6 秒掉 5 帧
   * （用户要求 0 丢帧）。作为 `--key=value` 传进来时，`vo` 初始化就带上，
   * 零重建、零掉帧。
   *
   * 只在**进程第一次 spawn** 时读取；播放中改配置走 `applyProps`（那时
   * 用户是主动改设置，重建链是可接受的，且 mpv 会自己缓一下）。
   */
  readonly startupProps?: () => Readonly<Record<string, unknown>>;
  /**
   * **建窗前的目标物理矩形**（v3.4.0 防闪跳核心）。
   *
   * 真机事故：`--force-window=no` 下 mpv 解出首帧才建窗，且**按视频原始
   * 分辨率**铺在屏幕中央 —— 4K 片就是 `2560×1072` 的超大窗口先在屏幕上
   * 明晃晃出现一帧到一秒，我们才靠 `SetWindowPos` 把它缩进软件窗口。
   *
   * 修复：在 spawn 时就把目标矩形作为 `--geometry=<w>x<h>+<x>+<y>` 传进去，
   * mpv 建窗那一刻的初始尺寸/位置就是舞台矩形，**不存在"大窗"这一帧**。
   *
   * ⚠ **`--geometry` 走物理像素**（本机 150% DPI 实测：请求
   * `800x600+100+100` → `GetWindowRect` 得到精确的 `800x600@100,100`，
   * 不是 1.5×1200。见 `tools/_probe-mpv-geometry.cjs`），
   * 所以这里直接吃 `PhysicalRect`，不需要任何 DIP 换算。
   *
   * 返回 `undefined` 就不加 `--geometry`（回落到 mpv 默认行为）。
   */
  readonly initialGeometry?: () => { x: number; y: number; width: number; height: number } | undefined;
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
  /** 期望的 request_id → mpv 回复里带回来 */
  requestId: number;
}

export type MpvEvent =
  | { kind: 'property'; name: string; value: unknown }
  | { kind: 'playback-restart' }
  | { kind: 'file-loaded' }
  /**
   * **视频尺寸/宽高比重算**（切分辨率、切画面比例、起播后首次解码都会触发）。
   *
   * 这是"宽屏片把窗口撑爆"的关键信号：即使关掉了 `auto-window-resize`，
   * mpv 在 reconfig 时仍可能短暂改一次窗口——我们必须在这个事件上
   * **立刻把窗口钉回舞台矩形**，而不是等下一次渲染层上报。
   */
  | { kind: 'video-reconfig' }
  | { kind: 'end-file'; reason: string }
  /**
   * **断点续播的 seek 已在后台落位**（v3.4.0）。
   *
   * `load()` 不再等它，所以上层要靠这个事件才能知道"现在真的从 42s 开始放"。
   * 只在 `startSec > 0` 时可能发出；连播另一部时旧的那次会被作废、不发。
   */
  | { kind: 'seek-applied' }
  | { kind: 'script-message'; args: string[] }
  | { kind: 'shutdown' };

export type MpvEventListener = (e: MpvEvent) => void;

/** observe_property 的属性名（整数 id 的映射表） */
const OBSERVED_PROPS = [
  'pause',
  'time-pos',
  'duration',
  'demuxer-cache-time',
  'demuxer-cache-duration',
  'volume',
  'mute',
  'speed',
  'width',
  'height',
  'idle-active',
  'eof-reached',
  'path',
  'paused-for-cache',
  'seeking',
] as const;

type ObservedProp = typeof OBSERVED_PROPS[number];

/* ============================================================
   NDJSON 行缓冲（纯函数，单测直接覆盖）
   ============================================================ */

/**
 * 把陆续到达的 chunk 切成完整行。
 *
 * mpv 的输出既可能**一次给好几行**（粘包），也可能**一行分两次到**（半包），
 * 还可能一行超长。这个类只负责切行，解析交给调用方。
 */
export class NdjsonLineBuffer {
  private buf = '';

  /** 喂一段数据，返回本次切出的完整行（不含换行符，已 trim） */
  push(chunk: string): string[] {
    this.buf += chunk;
    const out: string[] = [];
    let idx = this.buf.indexOf('\n');
    while (idx >= 0) {
      const line = this.buf.slice(0, idx).replace(/\r$/, '');
      this.buf = this.buf.slice(idx + 1);
      if (line.trim()) out.push(line);
      idx = this.buf.indexOf('\n');
    }
    // 防御：万一对端不给换行，缓冲别无限涨
    if (this.buf.length > 4 * 1024 * 1024) this.buf = '';
    return out;
  }

  /** 还剩多少没成行（诊断用） */
  pending(): string {
    return this.buf;
  }

  reset(): void {
    this.buf = '';
  }
}

/* ============================================================
   请求头清洗（纯函数，单测覆盖）
   ============================================================ */

/**
 * 拆 mpv 的请求头：
 *  · `referrer` / `user-agent` 走**原生属性**（本机 mpv winbuild 上
 *    `http-header-fields` 里的 Referer 不生效，实测 curl 403）
 *  · 其余走 `http-header-fields`（**字符串数组**形态，数组不按逗号切，
 *    所以 `Cookie: a=1,b=2` 能原样发出去）
 *  · 含 `\r` / `\n` / `\0` 的头一律丢弃（防注入把一条命令拆成两条）
 */
/**
 * **从播放地址里剥出文件名**（v4.2.1）。
 *
 * `file:///C:/videos/流浪地球.2019.mkv` → `流浪地球.2019.mkv`
 * `http://127.0.0.1:9365/s/abc?fid=x`   → `''`（流地址没有文件名，不能当片名）
 *
 * 为什么需要它：`load()` 拿不到显式 `title` 时，至少要给出**人看得懂的**说法；
 * 但绝不能把 `http://127.0.0.1:...` 整串塞给界面（真机上就是这么漏出去的）。
 */
export function basenameFromUrl(url: string): string {
  const u = String(url || '').trim();
  if (!u) return '';
  try {
    if (/^file:\/\//i.test(u)) {
      const p = decodeURIComponent(new URL(u).pathname).replace(/^\/+/, '');
      const seg = p.split(/[\\/]/).pop() || '';
      return seg;
    }
    if (/^https?:\/\//i.test(u)) {
      /**
       * 只有**看起来像视频文件**的 path 才取文件名。
       * 本机的流代理路径是 `/s/<token>`、`/stream/<token>` 这类，
       * 没有扩展名 → 直接返回空（交给上层用真片名）。
       */
      const p = new URL(u).pathname;
      const seg = decodeURIComponent(p.split('/').pop() || '');
      return /\.(mp4|mkv|avi|mov|webm|ts|m2ts|flv|wmv|m4v|rmvb|mpg|mpeg)$/i.test(seg) ? seg : '';
    }
  } catch { /* 解析失败当没有文件名 */ }
  return '';
}

/**
 * **`http-header-fields` 组装**（v3.6.0 起的关键取舍）
 *
 * mpv 的 `http-header-fields` 会用**逗号**切分条目，所以：
 *  · `Referer` / `User-Agent` 单独走 `--referrer` / `--user-agent`（实测
 *    `http-header-fields` 里的 Referer 不生效，curl 直连也是 403）
 *  · 其余走 `http-header-fields`（**字符串数组**形态，数组不按逗号切，
 *    所以 `Cookie: a=1,b=2` 能原样发出去）
 *  · 含 `\r` / `\n` / `\0` 的头一律丢弃（防注入把一条命令拆成两条）
 */
export function splitHeaders(input: Readonly<Record<string, string>> | undefined): {
  referrer: string;
  userAgent: string;
  headerFields: string[];
  dropped: string[];
} {
  const referrer = '';
  const userAgent = '';
  const headerFields: string[] = [];
  const dropped: string[] = [];
  let ref = referrer;
  let ua = userAgent;
  if (!input) return { referrer: ref, userAgent: ua, headerFields, dropped };

  for (const [rawK, rawV] of Object.entries(input)) {
    const k = String(rawK ?? '');
    const v = String(rawV ?? '');
    if (!k) { dropped.push(`${k}: ${v}`); continue; }
    if (/[\r\n\0]/.test(k) || /[\r\n\0]/.test(v)) { dropped.push(`${k}: ${v}`); continue; }
    const lk = k.toLowerCase();
    if (lk === 'referer' || lk === 'referrer') { ref = v; continue; }
    if (lk === 'user-agent') { ua = v; continue; }
    headerFields.push(`${k}: ${v}`);
  }
  return { referrer: ref, userAgent: ua, headerFields, dropped };
}

/** 音量 0~100（整数）→ mpv 的 0~100。**唯一的单位转换点在图外**。 */
export function toMpvVolume(v: Volume | number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return 100;
  return Math.max(0, Math.min(100, Math.round(n)));
}

/* ============================================================
   引擎
   ============================================================ */

export class MpvEngine {
  /**
   * **必须显式声明 `kind`**。
   *
   * `MediaEngine` 接口要求 `readonly kind: EngineKind`，而 StageCoordinator 用
   * `this.active?.kind ?? null` 判断"引擎切成功没有"。
   * 少这个字段 → `kind` 是 undefined → setEngine 返回 null → 上层判定"启动失败"，
   * 但 mpv 进程实际上好着呢（状态机与真实进程脱节，排查时极具误导性）。
   */
  readonly kind = 'mpv' as const;

  private proc: ChildProcess | null = null;
  private sock: Socket | null = null;
  private pipePath = '';
  private readonly lines = new NdjsonLineBuffer();
  private readonly pendingById = new Map<number, Pending>();
  private readonly propNames = new Map<number, ObservedProp>();
  private readonly listeners = new Set<MpvEventListener>();
  private nextRequestId = 1;
  private nextPropId = 1;
  private disposed = false;
  private ready = false;
  private startInflight: Promise<{ ok: boolean; version: string; reason?: string }> | null = null;
  private readonly opts: MpvEngineOptions;
  private readonly log: (msg: string) => void;

  /** 当前播放状态（由 mpv 事件增量维护，供 UI 高频读） */
  private state: PlaybackState = {
    playing: false,
    paused: false,
    positionSec: 0,
    durationSec: 0,
    bufferedSec: 0,
    volume: mkVolume(100),
    muted: false,
    speed: 1,
    width: 0,
    height: 0,
    ready: false,
    fileLoaded: false,
    pausedForCache: false,
    seeking: false,
  };
  /** 优先采纳 demuxer-cache-time；缺失时用 positionSec + demuxer-cache-duration 兜底 */
  private hasCacheTime = false;
  private rawCacheDuration = 0;
  /** v5.0.6：标称倍速与一起看瞬时软追帧倍速隔离，防止 ±5%~20% 追帧污染 UI/HUD 与房间广播 */
  private nominalSpeed = 1;
  private actualSpeed = 1;
  private transientSpeedActive = false;
  /** v5.0.7：记录 time-pos 最近一次到达的单调时钟，用于毫秒级实时位置外推（消除 100~400ms IPC 采样陈旧误差） */
  private posUpdatedAtMs = 0;

  private tracksCache: MediaTrack[] = [];
  private titleCache = '';
  /** 调用方显式给了片名 → mpv 的 `path` 观测不许再覆盖（v4.2.5） */
  private titleExplicit = false;
  /**
   * **起播代号**（v3.4.0）。
   *
   * 断点续播的 seek 现在**不阻塞 `load()`**（否则 `stage.play()` 要等
   * `seekAfterLoaded` 的 800ms 静置 + 轮询，mpv 窗口在那段时间里
   * 一直按自己的默认几何挂在屏幕中央）。
   * 代号的用途：连着起播两部片时，第一部那个还没跑完的后台 seek
   * 必须作废，绝不能把第二部片跳到第一部的进度上。
   */
  private loadSeq = 0;

  constructor(opts: MpvEngineOptions) {
    this.opts = opts;
    this.log = opts.log ?? (() => { /* silent */ });
  }

  getState(): PlaybackState {
    return { ...this.state };
  }

  getTitle(): string {
    return this.titleCache;
  }

  isReady(): boolean {
    return this.ready && !!this.sock && !this.sock.destroyed;
  }

  /** mpv 主窗口 HWND（由上层用 findWindowByPid 拿，这里只给 pid） */
  getPid(): number | null {
    return this.proc?.pid ?? null;
  }

  /** MediaEngine 接口：查询当前 mpv 原生窗口句柄 */
  resolveNativeWindow(): bigint | null {
    const pid = this.getPid();
    if (pid === null) return null;
    try { return findWindowByPid(pid); } catch { return null; }
  }

  onEvent(fn: MpvEventListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /* ---------------- 生命周期 ---------------- */

  async start(): Promise<{ ok: boolean; version: string; reason?: string }> {
    if (this.isReady()) return { ok: true, version: await this.version() };
    if (this.startInflight) return this.startInflight;
    const run = this.startInner().finally(() => {
      if (this.startInflight === run) this.startInflight = null;
    });
    this.startInflight = run;
    return run;
  }

  private async startInner(): Promise<{ ok: boolean; version: string; reason?: string }> {
    if (this.isReady()) return { ok: true, version: await this.version() };
    if (!existsSync(this.opts.exePath)) {
      return { ok: false, version: '', reason: `找不到 mpv.exe：${this.opts.exePath}` };
    }

    const workDir = this.opts.workDir ?? join(this.opts.exePath, '..');
    try { mkdirSync(workDir, { recursive: true }); } catch { /* 已存在 */ }

    // ---- input.conf：把窗口上的键鼠动作**全部**发回主进程 ----
    /**
     * ⚠ **`--input-default-bindings=no` + 专属 input.conf 是必须的**。
     *
     * 默认绑定的两个致命问题（真机实锤）：
     *  · `ESC` 在 mpv 里会 `quit` —— 用户按 Esc 想退全屏，mpv 进程直接被杀；
     *  · `f` / 双击走 mpv 自己的 `--fs`，那是 **mpv 的原生全屏**，
     *    由 mpv 自己改窗口几何 —— 我们的 `StageCoordinator` 完全不知道，
     *    于是出现"主窗说在全屏、mpv 自己也在全屏"的分裂状态，
     *    按 Esc 退不出来（状态机里那一半根本没动）。
     *
     * 现在所有动作都只发 `script-message`，**由主进程统一执行**。
     */
    /**
     * 双击语义：`MBTN_LEFT_DBL` 是**独立**键位，但 mpv 在双击的第一下**也会**发
     * `MBTN_LEFT`。如果单击直接暂停，双击就变成「先暂停再进全屏」——
     * 用户看到的是画面卡一下然后全屏，且退出全屏时又暂停一次（状态错乱）。
     *
     * 所以单击/双击**都只上报**，由主进程做 350ms 去抖判定（见
     * `StageCoordinator.handleScriptMessage` 的 `sb-click` 分支）：
     * 350ms 内没等到双击才执行暂停。
     */
    const inputConf = [
      'ESC script-message sb-escape',
      'f script-message sb-toggle-fullscreen',
      'F script-message sb-toggle-fullscreen',
      'MBTN_LEFT_DBL script-message sb-dbl-click',
      'SPACE script-message sb-toggle-pause',
      'MBTN_LEFT script-message sb-click',
      'm script-message sb-toggle-mute',
      'LEFT script-message sb-seek -10',
      'RIGHT script-message sb-seek 10',
      'UP script-message sb-vol 5',
      'DOWN script-message sb-vol -5',
      'WHEEL_UP script-message sb-vol 5',
      'WHEEL_DOWN script-message sb-vol -5',
      'MOUSE_MOVE script-message sb-mouse-move',
    ].join('\n');
    /**
     * **固定文件名 `mpv-input.conf`**（v4.0.3）。
     *
     * 旧实现每次起播生成 `mpv-input-<随机8位>.conf`，从不清 ——
     * 真机 `userData/mpv` 里堆了几百个 .conf。现在固定一份，
     * 启动时顺手清掉历史随机名残留。
     */
    const inputPath = join(workDir, 'mpv-input.conf');
    try {
      writeFileSync(inputPath, inputConf, 'utf8');
      for (const f of readdirSync(workDir)) {
        if (/^mpv-input-[0-9a-f]{8}\.conf$/i.test(f)) {
          try { unlinkSync(join(workDir, f)); } catch { /* 被占用就下次再清 */ }
        }
      }
    } catch { /* 只读目录也别炸 */ }

    // ---- 命名管道 ----
    /**
     * **方向：mpv 当服务端，我们当客户端。**
     *
     * 反过来的做法（我们 `net.createServer().listen(pipe)`，让 mpv 去连）
     * 在这台机器上实测必然失败：
     *   mpv 报 `[ipc] Couldn't create first pipe instance: 拒绝访问 (0x80070005)`
     * 因为 Node 创建的命名管道默认只给创建者（我们的进程/用户 SID）完全控制权，
     * mpv 客户端打开时缺少 `FILE_GENERIC_WRITE`。
     * 而 `--input-ipc-server` 让 mpv 自己建管道、我们 `createConnection` 连过去，
     * 实测一次性成功（能收发命令和 property 事件）。
     */
    this.pipePath = `\\\\.\\pipe\\starbase-v3-mpv-${randomUUID().replace(/-/g, '').slice(0, 12)}`;

    // ---- 启动参数（不传 --wid）----
    /**
     * **窗口几何完全由我们掌控**（真机事故：3840×1608 宽屏片起播后
     * mpv 自己按 2.39:1 把窗口拉宽，左右直接冲出软件窗口、盖到桌面和导航栏）。
     *
     * 罪魁是 mpv 的两个默认行为：
     *  · `auto-window-resize`（默认 yes）：按下一条视频的宽高比**自动改窗口尺寸**；
     *  · `keepaspect-window`（默认 yes）：窗口必须保持视频宽高比，于是为了
     *    2.39:1 就去加宽窗口 —— 我们在 `placeWindow` 里设的尺寸被它覆盖。
     *
     * 这两个必须显式关掉，否则任何几何护栏都会被 mpv 在起播后自行抹掉。
     */
    const args = [
      '--idle=yes',
      '--no-border',
      '--no-window-dragging',
      '--no-osd-bar',
      '--osc=no',
      /**
       * **禁止 mpv 自主改尺寸 / 保持宽高比 / 拖拽 / 原生全屏**。
       * 全屏只由 `StageCoordinator.setFullscreen()` 通过坐标铺满显示器控制，
       * 绝不让 mpv 的 `--fs` 参与（否则两套全屏状态机必然分裂）。
       */
      '--no-auto-window-resize',
      '--no-keepaspect-window',
      '--fs=no',
      '--no-input-default-bindings',
      /**
       * ⚠ **必须同时关掉 builtin bindings**（真机自测抓到的真凶）。
       *
       * mpv 的输入绑定有**两套**，彼此独立：
       *   · `input-default-bindings`（`input.conf` 里的默认表）；
       *   · `input-builtin-bindings`（编译进 exe 的内置绑定）。
       *
       * 只关前者时，`MBTN_LEFT_DBL` 上仍然同时挂着两条绑定：
       *   `cycle fullscreen`（builtin） + `script-message sb-dbl-click`（我们）。
       * 于是双击会：先让 **mpv 自己** `cycle fullscreen`（脱离我们的几何控制、
       * 另一个全屏状态机），紧接着 `StageCoordinator` 再切一次 ——
       * 两套全屏互相打架，用户看到"双击进不去 / 退不出来"。
       *
       * `--input-builtin-bindings` 是实测出来的证据（`npm run verify:mpv-input`
       * 的「mpv 绑定表」一节）。
       */
      '--no-input-builtin-bindings',
      /**
       * **`--input-vo-keyboard=yes` 只管键盘**。鼠标事件（`MBTN_LEFT` /
       * `MBTN_LEFT_DBL` / `WHEEL_*`）要靠 `--input-cursor=yes`（mpv 默认就是 yes，
       * 但显式写出来，避免将来换默认值时静默失效）。
       */
      '--input-vo-keyboard=yes',
      '--input-cursor=yes',
      /**
       * 双击判定窗口 350ms。mpv 默认 500ms，比 Windows 系统默认（500ms）还宽，
       * 用户手速稍快就会把两次单击当成一次双击（或反过来）。
       * 与主进程的去抖窗口保持一致，两边口径统一。
       */
      '--input-doubleclick-time=' + DOUBLE_CLICK_WINDOW_MS,
      /**
       * ============ 解码与画质（v3.3.1 重写：默认走轻载） ============
       *
       * v3.3.0 在这里硬编码了一整套"影院级"参数（display-resample +
       * hdr-compute-peak + target-colorspace-hint），真机账单：
       *   · 165Hz 屏上 `display-resample` 让 GPU 每秒渲染 165 张 4K 帧
       *     → 3 秒丢 15 帧，用户体感就是"播放发卡"；
       *   · `target-colorspace-hint=yes` 在 SDR 桌面上给 DV 片强开 HDR
       *     交换链 → D3D11 flip model 把帧塞进硬件覆盖层，
       *     **桌面 CopyFromScreen 抓到的就是纯黑**（用户看到黑屏）。
       *
       * 现在的口径：**引擎只管"能播、不黑、不卡"**，
       * 一切画质增强（补帧 / 缩放 / 锐化 / deband）都由用户在「增强」面板里
       * 选择的配置经 `startupArgs()` 注入，默认值见 `DEFAULT_FX_SETTINGS`。
       *
       *  · `--vo=gpu-next` + `--gpu-context=d3d11`：libplacebo 后端，
       *    DV profile 5/8 能做 tone-mapping；仍走 D3D11 输出，
       *    桌面 `CopyFromScreen` 抓得到真实画面（配色也正常）。
       *
       *  · `--hwdec=d3d11va-copy`（v3.3.1 改）：`d3d11va` 是"零拷贝"直通，
       *    解码帧留在 GPU 私有纹理里，配合 HDR 覆盖层会绕开桌面合成；
       *    `-copy` 让帧回读到系统内存再上屏，代价是 4K 上多一点带宽，
       *    换来的是**窗口永远参与 DWM 合成 → 截图/录屏/颜色都正常**，
       *    且 4K HEVC 10bit 实测仍能硬解跟上（真机 0 丢帧）。
       *    `--hwdec-extra-frames=6`：4K 参考帧多，默认缓冲不够会静默回软解。
       *
       *  · `--vd-lavc-threads=0`（自动）：软解兜底时用满核。
       *
       *  · HDR：`--target-colorspace-hint=no` + `--hdr-compute-peak=no`
       *    是 v3.3.1 的硬性要求 —— 永远在 SDR 交换链里做稳定 tone-mapping，
       *    不要求系统切 HDR。`--tone-mapping=bt.2446a` 是高光/暗部折中最稳的
       *    曲线（DV 片不发灰也不死黑），作为引擎默认保留。
       *
       *  · `--video-sync=audio` + `--interpolation=no`：跟随音频时钟，
       *    不追显示器刷新率。24fps 片在 165Hz 屏上每帧显示 6~7 个刷新周期，
       *    由 DWM 自己均匀化，GPU 负载只有 display-resample 的 1/7。
       */
      '--vo=gpu-next',
      '--gpu-api=d3d11',
      '--gpu-context=d3d11',
      '--hwdec=d3d11va-copy',
      '--hwdec-extra-frames=6',
      '--vd-lavc-threads=0',
      '--target-colorspace-hint=no',
      '--tone-mapping=bt.2446a',
      '--hdr-compute-peak=no',
      '--video-sync=audio',
      '--interpolation=no',
      /** 开启高精度 seek（hr-seek=yes），原生直出默认允许丢过渡帧（hr-seek-framedrop=yes）避免 4K seek 冻结 10 秒；开 VapourSynth 补帧时由 fxToProps 自动切 no */
      '--hr-seek=yes',
      '--hr-seek-framedrop=yes',
      '--video-sync-max-video-change=1',
      '--video-sync-max-audio-change=0.1',
      /**
       * ============ 网络大码率缓冲（v3.2.0） ============
       *
       * 夸克直链是 HTTP Range 分片，码率 60~90 Mbps 时突发抖动很常见。
       * 旧配置 `demuxer-max-bytes=64MiB` 只够 ~6 秒，一卡就连续丢帧。
       * 现在按你的要求拉到 256MiB 前向 + 64MiB 回退，预读 30 秒，
       * 并且 `cache-pause=yes` + `cache-pause-wait=1.5`：
       * **宁可短暂停顿等缓冲，也不要继续解码导致音画不同步**。
       */
      '--cache=yes',
      '--cache-pause=yes',
      '--cache-pause-wait=0.4',
      '--demuxer-max-bytes=256MiB',
      '--demuxer-max-back-bytes=64MiB',
      '--demuxer-readahead-secs=30',
      '--hls-bitrate=max',
      '--network-timeout=15',
      '--stream-lavf-o=reconnect=1,reconnect_streamed=1,reconnect_delay_max=2',
      '--keep-open=yes',
      '--input-conf=' + inputPath,
      '--input-ipc-server=' + this.pipePath,
      '--no-config',
      /**
       * **`--force-window=no`：抑制"空窗口黑屏期"**（真机黑屏的根治点）。
       *
       * 真机实测（桌面级 `CopyFromScreen` 密集采样，现由
       * `tools/_pixel-gate.cjs` 固化为回归门禁）：
       *   `+571ms`   mpv 窗口出现（960x540），`vo=true`，**非黑像素 0%**
       *   `+7888ms`  才首次出现真实画面（非黑 99.89%）
       *   → **黑窗期 7317ms**，用户看到的就是"进度在走、画面全黑"。
       *
       * 原因是 `--force-window=yes` 让 mpv 一启动就建空窗口并显示，
       * 而 4K HEVC（3840×1608）从拉流到首帧要 7 秒以上，这段窗口是纯黑。
       * `placeWindow` 又带 `SWP_SHOWWINDOW`，于是空窗口被摆到视频区上。
       *
       * 改 `no`：mpv 等 `loadfile` 解出视频后才建窗口 ——
       * 窗口一出现就是有画面的，不需要改摆位逻辑。
       */
      '--force-window=no',
      '--title=星幕影院 V3',
      /**
       * ============ **防「先蹦大窗」：建窗即舞台**（v3.4.0） ============
       *
       * `--force-window=no` 解决的是"空窗口黑屏 7 秒"，但留下一个新问题：
       * 首帧到达时 mpv **按视频原始分辨率**在自己算的屏幕位置建窗 ——
       * 4K 片（3840×1608 源）会先出现一个 `2560×1072` 的大窗，
       * 停在屏幕中央约一帧到一秒，直到我们的 `SetWindowPos` 把它缩回舞台。
       * 用户看到的就是"点开视频，画面先在屏幕中间炸开一大块，然后才缩进软件"。
       *
       * 修法是把这个"时间窗"彻底消掉：**建窗参数里直接写死舞台矩形**。
       *  · `--geometry=<w>x<h>+<x>+<y>`：初始尺寸 + 位置（**物理像素**，
       *    本机 150% DPI 实测确认，见 `tools/_probe-mpv-geometry.cjs`）。
       *  · `--autofit=<w>x<h>` + `--autofit-larger=<w>x<h>`：即使 mpv 因为
       *    视频宽高比想改窗，也**不允许超过舞台**（`autofit-larger` 是硬上限，
       *    专治"宽屏片把窗口拉宽冲出窗口"的那类行为）。
       *  · `--no-keepaspect-window`（上面已关）+ 这两条 = 建窗几何完全由我们决定。
       *
       * 拿不到目标矩形（渲染层还没上报、极端时序）时只加 `autofit-larger`
       * 的安全上限（用主窗内容区），至少保证"不会比屏幕还大"。
       */
      ...this.geometryArgs(),
      /**
       * **画面增强走启动参数**（v3.3.0）：`vo` 初始化时就带上，
       * 不会因起播后改 scaler 而重建视频输出链。
       */
      ...this.startupArgs(),
    ];

    const proc = spawn(this.opts.exePath, args, {
      cwd: workDir,
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: false,
      /** v4.0.1：把 VS 运行时目录塞进 PATH（VSScript.dll 靠它被找到） */
      ...(this.opts.extraEnv ? { env: { ...process.env, ...this.opts.extraEnv } } : {}),
    });
    this.proc = proc;
    this.disposed = false;
    if (proc.pid) {
      const bound = assignProcessToKillOnCloseJob(proc.pid);
      if (bound) this.log(`[mpv] 已绑定 Windows Job Object（pid=${proc.pid}，主进程崩溃自动回收）`);
    }

    proc.stderr?.on('data', (b: Buffer) => {
      const s = b.toString('utf8').trim();
      if (s) this.log('[mpv] ' + s.split('\n').slice(-1)[0]);
    });
    proc.on('exit', () => {
      /** 仅清理当前活跃进程，避免旧退出事件误伤新 spawn 的进程 */
      if (this.proc !== proc) return;
      this.proc = null;
      this.ready = false;
      this.loadSeq++;
      this.tracksCache = [];
      this.titleCache = '';
      this.titleExplicit = false;
      this.hasCacheTime = false;
      this.rawCacheDuration = 0;
      this.state = {
        ...this.state,
        playing: false,
        ready: false,
        paused: false,
        positionSec: 0,
        durationSec: 0,
        bufferedSec: 0,
        width: 0,
        height: 0,
        fileLoaded: false,
        pausedForCache: false,
        seeking: false,
      };
      this.sock?.destroy();
      this.sock = null;
      this.lines.reset();
      for (const [, p] of this.pendingById) {
        clearTimeout(p.timer);
        p.reject(new Error('mpv 进程已退出'));
      }
      this.pendingById.clear();
      this.emit({ kind: 'shutdown' });
    });

    // ---- 连上 mpv 建的管道（它建好需要一小会儿）----
    const connected = await this.connectWithRetry(6000);
    if (!connected) {
      await this.killHard();
      return { ok: false, version: '', reason: 'mpv 起了但 IPC 管道没连上（超时 6 秒）' };
    }

    await this.observeAll();
    await this.setVolume(mkVolume(100));
    await this.setMuted(false);
    this.ready = true;
    const v = await this.version();
    return { ok: true, version: v };
  }

  /**
   * 反复尝试连到 mpv 的命名管道，直到超时。
   * mpv 从 spawn 到把管道建好有几十毫秒到几百毫秒的延迟，必须重试。
   */
  private async connectWithRetry(totalMs: number): Promise<boolean> {
    const deadline = Date.now() + totalMs;
    let lastErr = '';
    while (Date.now() < deadline) {
      const ok = await new Promise<boolean>((resolve) => {
        const s = createConnection(this.pipePath);
        s.setEncoding('utf8');
        s.once('connect', () => {
          this.lines.reset();
          this.sock = s;
          s.on('data', (c: string) => this.onData(c));
          s.on('error', () => { /* 对端断开 */ });
          s.on('close', () => { if (this.sock === s) this.ready = false; });
          resolve(true);
        });
        s.once('error', (e) => { lastErr = e.message; try { s.destroy(); } catch { /* */ } resolve(false); });
      });
      if (ok) return true;
      await sleep(60);
    }
    if (lastErr) this.log('[mpv pipe] 最后错误: ' + lastErr);
    return false;
  }

  /* ---------------- IPC 协议 ---------------- */

  private onData(chunk: string): void {
    for (const line of this.lines.push(chunk)) {
      let msg: Record<string, unknown>;
      try { msg = JSON.parse(line) as Record<string, unknown>; }
      catch { this.log('[mpv] 非法 JSON 行: ' + line.slice(0, 120)); continue; }
      this.dispatch(msg);
    }
  }

  private dispatch(msg: Record<string, unknown>): void {
    const event = typeof msg.event === 'string' ? msg.event : '';

    // ---- 命令回复（带 request_id）----
    if (typeof msg.request_id === 'number') {
      const id = msg.request_id;
      const p = this.pendingById.get(id);
      if (p) {
        this.pendingById.delete(id);
        clearTimeout(p.timer);
        const err = typeof msg.error === 'string' ? msg.error : 'success';
        if (err && err !== 'success') p.reject(new Error(err));
        else p.resolve(msg.data);
      }
      // reply 也可能同时是事件（不会），这里直接返回
      if (!event) return;
    }

    switch (event) {
      case 'property-change': {
        const id = Number(msg.id);
        const name = this.propNames.get(id);
        if (!name) return;
        const value = msg.data;
        this.applyProperty(name, value);
        this.emit({ kind: 'property', name, value });
        return;
      }
      case 'playback-restart':
        this.state = { ...this.state, playing: true, seeking: false };
        this.emit({ kind: 'playback-restart' });
        return;
      case 'file-loaded':
        this.state = { ...this.state, fileLoaded: true };
        void this.refreshTracks();
        this.emit({ kind: 'file-loaded' });
        return;
      case 'video-reconfig':
        /**
         * 视频参数重算（分辨率 / 宽高比 / 色彩空间变化）。
         * **必须往上抛**：协调器要在这里把 mpv 窗口重新钉回舞台矩形，
         * 否则宽屏片会把窗口拉到自己的宽高比（真机：3840×1608 撑破窗口）。
         */
        this.emit({ kind: 'video-reconfig' });
        return;
      case 'end-file':
        this.state = { ...this.state, playing: false, paused: false };
        this.emit({ kind: 'end-file', reason: String(msg.reason ?? '') });
        return;
      case 'client-message':
      case 'script-message': {
        const args = Array.isArray(msg.args) ? msg.args.map((x) => String(x)) : [];
        /**
         * **鼠标/键盘 IPC 必须留痕**（排障刚需）。
         *
         * 双击不生效时最需要回答的第一个问题是"mpv 到底有没有把
         * `MBTN_LEFT_DBL` 发上来"。没有这条日志，就只能靠猜是
         * input.conf 没加载、还是样式位吃掉了消息、还是主进程分支没匹配。
         * `sb-mouse-move` 太频繁（每次移动都发），单独过滤掉避免刷屏。
         */
        const cmd = args[0] ?? '';
        if (cmd && cmd !== 'sb-mouse-move') {
          this.log('[mpv] script-message: ' + args.join(' '));
        }
        this.emit({ kind: 'script-message', args });
        return;
      }
      case 'shutdown':
        this.emit({ kind: 'shutdown' });
        return;
      default:
        return;
    }
  }

  private applyProperty(name: ObservedProp, value: unknown): void {
    switch (name) {
      case 'pause': this.state = { ...this.state, paused: value === true }; break;
      case 'time-pos': {
        const pos = num(value);
        this.posUpdatedAtMs = performance.now();
        if (!this.hasCacheTime && this.rawCacheDuration > 0) {
          const cap = this.state.durationSec > 0 ? this.state.durationSec : Number.POSITIVE_INFINITY;
          this.state = { ...this.state, positionSec: pos, bufferedSec: Math.min(cap, Math.max(pos, pos + this.rawCacheDuration)) };
        } else {
          this.state = { ...this.state, positionSec: pos };
        }
        break;
      }
      case 'duration': this.state = { ...this.state, durationSec: num(value) }; break;
      case 'demuxer-cache-time': {
        const v = Number(value);
        if (Number.isFinite(v) && v >= 0) {
          this.hasCacheTime = true;
          const cap = this.state.durationSec > 0 ? this.state.durationSec : Number.POSITIVE_INFINITY;
          this.state = { ...this.state, bufferedSec: Math.min(cap, Math.max(0, v)) };
        }
        break;
      }
      case 'demuxer-cache-duration': {
        const d = Math.max(0, num(value));
        this.rawCacheDuration = d;
        if (!this.hasCacheTime) {
          const pos = this.state.positionSec ?? 0;
          const cap = this.state.durationSec > 0 ? this.state.durationSec : Number.POSITIVE_INFINITY;
          this.state = { ...this.state, bufferedSec: d > 0 ? Math.min(cap, pos + d) : 0 };
        }
        break;
      }
      case 'volume': this.state = { ...this.state, volume: mkVolume(num(value)) }; break;
      case 'mute': this.state = { ...this.state, muted: value === true }; break;
      case 'speed': {
        const raw = num(value) || 1;
        this.actualSpeed = raw;
        if (!this.transientSpeedActive) {
          const clean = Math.round(raw * 100) / 100;
          this.nominalSpeed = clean;
          this.state = { ...this.state, speed: clean };
        }
        break;
      }
      case 'width': this.state = { ...this.state, width: num(value) }; break;
      case 'height': this.state = { ...this.state, height: num(value) }; break;
      case 'idle-active': {
        if (value === true) {
          this.hasCacheTime = false;
          this.rawCacheDuration = 0;
          this.posUpdatedAtMs = 0;
        }
        this.state = {
          ...this.state,
          ready: value !== true,
          ...(value === true ? { fileLoaded: false, pausedForCache: false, seeking: false, bufferedSec: 0 } : {}),
        };
        break;
      }
      case 'eof-reached': {
        /* v5.0.3：--keep-open=yes 片尾不发 end-file，观测 eof-reached 将 playing 复位，支持空闲回收与自动收尾 */
        if (value === true) {
          this.state = { ...this.state, playing: false };
        }
        break;
      }
      case 'paused-for-cache': this.state = { ...this.state, pausedForCache: value === true }; break;
      case 'seeking': this.state = { ...this.state, seeking: value === true }; break;
      /**
       * ⚠ **`path` 不能直接当片名**（v4.2.1 真机根治）。
       *
       * 夸克/分享播放的 `path` 是 `http://127.0.0.1:<port>/s/<token>...`，
       * 本地视频是 `file:///C:/...`。旧实现把两者原样塞进 `titleCache`，
       * 于是 HUD 顶部与「在线搜字幕」的预填词都变成了那串流地址 ——
       * 用户看到的是一堆 `http://127.0.0.1:...`，拿去搜字幕必然 0 条。
       *
       * 现在只有**真正像片名**的 path（不带协议头）才被采纳；URL 一律忽略，
       * 片名由上层 `load({ title })` 显式给（见 `mpv:load` / `stage.play`）。
       */
      case 'path': {
        const p = String(value ?? '');
        /**
         * ⚠ 只有**没有显式片名**时才从 path 兜底（v4.2.5）。
         * mpv 对本地文件报的 `path` 是不带协议头的 `C:/.../x.mp4`，
         * 旧判断会把整条绝对路径写进 titleCache —— HUD 标题与字幕搜索词
         * 都会变成 `C:\Users\...\src1080p.mp4`，搜出来必然 0 条。
         */
        if (!this.titleExplicit && p && !/^[a-z][a-z0-9+.-]*:\/\//i.test(p)) {
          this.titleCache = p.replace(/^.*[\\/]/, '') || p;
        }
        break;
      }
      default: break;
    }
  }

  private async observeAll(): Promise<void> {
    for (const name of OBSERVED_PROPS) {
      const id = this.nextPropId++;
      this.propNames.set(id, name);
      try {
        await this.command(['observe_property', id, name]);
      } catch (e) {
        this.log(`[mpv] observe ${name} 失败: ${(e as Error).message}`);
      }
    }
  }

  /** 发一条命令并等 reply */
  private command(cmd: unknown[]): Promise<unknown> {
    if (!this.sock || this.sock.destroyed) return Promise.reject(new Error('mpv IPC 未连接'));
    const requestId = this.nextRequestId++;
    const payload = JSON.stringify({ command: cmd, request_id: requestId }) + '\n';
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingById.delete(requestId);
        reject(new Error(`mpv 命令超时：${String(cmd[0])}`));
      }, this.opts.commandTimeoutMs ?? 8000);
      this.pendingById.set(requestId, { resolve, reject, timer, requestId });
      try {
        this.sock?.write(payload);
      } catch (e) {
        clearTimeout(timer);
        this.pendingById.delete(requestId);
        reject(e as Error);
      }
    });
  }

  private setProp(name: string, value: unknown): Promise<unknown> {
    return this.command(['set_property', name, value]);
  }

  /**
   * **真机验收专用**：读一组 mpv 属性 / 执行一条命令。
   *
   * 为什么开这个口子而不让验收脚本自己连 IPC：
   * 命名管道名带随机后缀、只在主进程里存在。验收要断言的是
   * "mpv 自己认为的 vo-configured / pause / time-pos / 视频尺寸"，
   * 这些只有 mpv 知道，必须从这里取。
   *
   * 只读为主（`get_property` / `screenshot-to-file`），不暴露任意命令执行。
   */
  /**
   * 读一组属性（热切换后回读校验；失败项不抛错）。
   *
   * ⚠ **必须并发 + 单项短超时**（v3.8.1 治本）。
   *
   * 旧实现是 `for (const n of names) await this.getProp(n)` —— **串行**。
   * mpv 挂着 `minterpolate`（CPU 光流吃满主线程）时单次 `get_property` 应答
   * 可能几秒不回，4 项串行最坏 4×8s=32s；而 `fx:fps` 每 1.5 秒、OSD 每 2 秒
   * 都在读，请求就**在管道上越堆越多**，最后连 `set_property`（点按钮）都排不上
   * —— 用户看到的就是「点了半天没反应」，且 `fx:fps` 返回空文案。
   *
   * 现在：① 所有项一次性并发发出（mpv IPC 支持同管道多请求、按 request_id 回来）；
   * ② 单项 2.5 秒就放弃并记 `{error}`；③ 读失败只是「这一项读不到」，
   * 绝不允许拖住任何写操作。
   *
   * 为什么是 2.5 秒而不是更短：`minterpolate` 跑满 CPU 时，mpv 主线程
   * 处理一条 `get_property` 实测要 300~1500ms（1080p）。给 1.2 秒会让
   * 真机验收大面积读不到（假红），2.5 秒既能覆盖真实延迟，
   * 又远小于旧实现的 8 秒×4 项串行。
   */
  async diagGetProps(names: readonly string[], perItemTimeoutMs = 2500): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    const pending = names.map(async (n): Promise<void> => {
      let timer: NodeJS.Timeout | undefined;
      try {
        out[n] = await Promise.race([
          this.getProp(n),
          new Promise<never>((_, rej) => {
            timer = setTimeout(() => rej(new Error('read timeout')), perItemTimeoutMs);
            /** 别让定时器挂住事件循环 */
            (timer as unknown as { unref?: () => void }).unref?.();
          }),
        ]);
      } catch (e) {
        /** 超时/不可用都归一成 `{error}`，调用方用 `unwrap` 判空 */
        out[n] = { error: (e as Error).message };
      } finally {
        if (timer) clearTimeout(timer);
      }
    });
    await Promise.all(pending);
    return out;
  }

  /**
   * **运行时属性热更新**（v3.3.0 画面增强/补帧）。
   *
   * `set_property` 对 mpv 是即时生效的：不重开文件、不重启进程、不打断播放。
   * 只暴露 `set_property`（不接受任意命令），参数名与值都由调用方
   * 从固定映射表里取，所以不会变成"任意命令执行"口子。
   *
   * 返回**逐项结果**：某一项写失败不该让整批回滚 ——
   * 比如老版本 mpv 没有 `sharpen`，其余项仍应生效。
   */
  /**
   * **逐项 `set_property`，每项 1.5 秒超时**（v3.8.1 防堵队）。
   *
   * 真机踩过：4K 上挂 `vf=lavfi=[minterpolate...]` 时 mpv 主线程被 CPU 光流
   * 吃满，`set_property` 的应答要等好几秒甚至不回。旧实现 `await` 到底，
   * 于是**后面所有按钮（关补帧、切档位、开关浮标）全排在它后面** ——
   * 用户看到的就是"点了半天没反应"。
   *
   * 现在每项独立超时：超时就记 `failed` 继续下一项。
   * `vf` 排在 diff 最前（`ipc.ts` 已保证），所以它超时也**不会**阻塞
   * 后面的 `video-sync` / `interpolation` / `osd-msg1`。
   */
  async applyProps(
    props: Readonly<Record<string, unknown>>,
    perItemTimeoutMs = 1500,
  ): Promise<{ applied: string[]; failed: { name: string; error: string }[] }> {
    const applied: string[] = [];
    const failed: { name: string; error: string }[] = [];
    for (const [name, value] of Object.entries(props)) {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          this.setProp(name, value),
          new Promise<never>((_, rej) => {
            timer = setTimeout(() => rej(new Error(`超时 ${perItemTimeoutMs}ms`)), perItemTimeoutMs);
            /** 不让这个定时器挂住进程退出（Node 的 Timeout 有 unref） */
            (timer as unknown as { unref?: () => void }).unref?.();
          }),
        ]);
        applied.push(name);
      } catch (e) {
        failed.push({ name, error: (e as Error).message });
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    return { applied, failed };
  }

  /**
   * 把 `startupProps()` 转成 `--key=value` 参数。
   *
   * 只取有明确 CLI 名的项：`set_property` 与 `--xxx=` 覆盖的属性名并不
   * 完全重合。不认的项 mpv 会在启动日志里报一条 warning 然后忽略 ——
   * 不会让进程起不来。
   */
  private startupArgs(): string[] {
    try {
      const props = this.opts.startupProps?.() ?? {};
      const out: string[] = [];
      for (const [k, v] of Object.entries(props)) {
        if (v === undefined || v === null) continue;
        const val = typeof v === 'boolean' ? (v ? 'yes' : 'no') : String(v);
        if (!val) continue;
        out.push(`--${k}=${val}`);
      }
      return out;
    } catch { return []; }
  }

  /**
   * **建窗几何参数**（v3.4.0 防闪跳）。
   *
   * 三条参数一起上，缺一条都还可能蹦大窗：
   *  · `--geometry=W×H+X+Y`  → 初始尺寸与位置（物理像素，实测确认）；
   *  · `--autofit=W×H`       → mpv 想按宽高比调整时**不超过**这个尺寸；
   *  · `--autofit-larger=W×H`→ **硬上限**（视频比它大就缩到它，
   *                            视频比它小就保持 autofit 的结果）。
   *
   * 拿不到矩形时返回空数组，行为与 v3.3.1 完全一致（不会更差）。
   */
  private geometryArgs(): string[] {
    /**
     * **静默验收：`--window-minimized=yes`**（v3.8.0 真机实测）。
     *
     * 只写负坐标没用：mpv 的 `--geometry` 里 `-3200-3200` 被解释成
     * "相对右下角的偏移"，窗口仍会落在屏幕内（实测 -1289,-1733，vis=1）
     * 并被 Windows 当成唯一可见窗口抢走前台（195 次 GetForegroundWindow 变化）。
     *
     * 真正有效的只有 `--window-minimized=yes`：实测窗口 `vis=0`，
     * 且 `estimated-vf-fps` 照样从 24 升到 60（滤镜链不受最小化影响）。
     */
    const hidden = process.env['STARBASE_HIDE_WINDOWS'] === '1';
    let rect: { x: number; y: number; width: number; height: number } | undefined;
    try { rect = this.opts.initialGeometry?.(); } catch { rect = undefined; }
    if (hidden) rect = { x: -3200, y: -3200, width: rect?.width ?? 640, height: rect?.height ?? 360 };
    if (!rect) return hidden ? ['--window-minimized=yes'] : [];
    const w = Math.round(rect.width);
    const h = Math.round(rect.height);
    if (!Number.isFinite(w) || !Number.isFinite(h) || w < 40 || h < 40) {
      return hidden ? ['--window-minimized=yes'] : [];
    }
    const x = Math.round(rect.x);
    const y = Math.round(rect.y);
    const size = `${w}x${h}`;
    /**
     * ⚠ **负坐标必须原样拼，不能无脑加 `+`**（v3.5.0 修）。
     *
     * 主窗口被拖到副屏左侧 / 虚拟桌面负坐标区时，`x` 是负数。
     * 旧写法 `+${x}` 会拼出 `--geometry=1280x720+-1920+0` —— mpv 直接解析失败，
     * `--geometry` 整条被丢弃，窗口退回它自己的默认几何，
     * 也就是用户看到的"独立大窗"。
     */
    const sx = x >= 0 ? `+${x}` : `${x}`;
    const sy = y >= 0 ? `+${y}` : `${y}`;
    /* 负坐标在 mpv/X11 语法里被解释为距当前屏右/底边向内偏移而非虚拟桌面负坐标；左/上副屏仅用 autofit，由首帧 placeWindow 精确定位 */
    const geomArg = x >= 0 && y >= 0 ? [`--geometry=${size}${sx}${sy}`] : [];
    return [
      ...geomArg,
      `--autofit=${size}`,
      `--autofit-larger=${size}`,
      /**
       * **显式关掉三种"让窗口脱离舞台"的状态位**（v3.5.0）。
       *
       * mpv 会从配置文件（`mpv.conf` / `input.conf` / 用户 `%APPDATA%\mpv`）
       * 读取这些选项；用户机器上若存在 `window-maximized=yes` 或
       * `ontop=yes`，我们精心算好的 `--geometry` 会被直接覆盖成
       * 最大化/置顶大窗 —— 这正是"覆盖软件窗口与其他应用"的直因之一。
       * 命令行参数的优先级高于配置文件，所以显式写 `no` 就能压住。
       */
      '--window-maximized=no',
      hidden ? '--window-minimized=yes' : '--window-minimized=no',
      '--ontop=no',
    ];
  }
  /** 读一组属性（热切换后回读校验；失败项不抛错） */
  async readProps(names: readonly string[], perItemTimeoutMs = 2500): Promise<Record<string, unknown>> {
    return this.diagGetProps(names, perItemTimeoutMs);
  }

  /**
   * **左上角帧率浮标真正上屏**（v3.8.0）。
   *
   * `osd-msg1` 只是"消息模板"，单写属性 mpv 不会画任何东西 ——
   * 必须发 `show-text`。`osd-duration=0`（fx 侧已设）让消息常驻不淡出。
   */
  async diagShowText(text: string): Promise<void> {
    try { await this.command(['show-text', String(text), '0']); } catch { /* 停止播放时忽略 */ }
  }

  /** 让 mpv 把当前渲染帧写到文件（真实 `--vo=gpu` 的输出；video 失败自动回落 window，确保硬解零失败） */
  async diagScreenshotToFile(filePath: string): Promise<{ ok: boolean; reason?: string }> {
    const safePath = String(filePath || '').replace(/\\/g, '/');
    try {
      const r = await this.command(['screenshot-to-file', safePath, 'video']);
      const okFirst = r === undefined || r === null || String(r) === 'success';
      if (okFirst && existsSync(filePath)) return { ok: true };
      const r2 = await this.command(['screenshot-to-file', safePath, 'window']);
      const okSecond = r2 === undefined || r2 === null || String(r2) === 'success';
      return okSecond && existsSync(filePath)
        ? { ok: true }
        : { ok: false, reason: String(r2 ?? r ?? '截图文件未生成') };
    } catch (e) {
      try {
        const r2 = await this.command(['screenshot-to-file', safePath, 'window']);
        const okSecond = r2 === undefined || r2 === null || String(r2) === 'success';
        if (okSecond && existsSync(filePath)) return { ok: true };
      } catch { /* */ }
      return { ok: false, reason: (e as Error).message };
    }
  }


  private getProp(name: string): Promise<unknown> {
    return this.command(['get_property', name]);
  }

  async version(): Promise<string> {
    try { return String(await this.getProp('mpv-version') ?? ''); } catch { return ''; }
  }

  /* ---------------- 播放控制 ---------------- */

  /**
   * 起播。
   *
   * **每次都必须重设** referrer / user-agent / http-header-fields / volume / mute ——
   * mpv 是长驻进程，上一部片的请求头与静音状态会污染这一部。
   */
  async load(opts: LoadOptions): Promise<LoadResult> {
    if (!this.isReady()) {
      const s = await this.start();
      if (!s.ok) return { ok: false, error: s.reason ?? 'mpv 起不来' };
    }
    const url = String(opts.url ?? '').trim();
    if (!url) return { ok: false, error: '没有播放地址' };
    if (!/^(https?:|file:)\/\//i.test(url)) return { ok: false, error: `不支持的地址：${url.slice(0, 60)}` };

    const { referrer, userAgent, headerFields, dropped } = splitHeaders(opts.headers);
    if (dropped.length) this.log(`[mpv] 丢弃 ${dropped.length} 个非法请求头`);

    try {
      // 先清空再设，避免上一部片的头残留
      await this.setProp('http-header-fields', headerFields);
      await this.setProp('referrer', opts.referrer ?? referrer ?? '');
      await this.setProp('user-agent', opts.userAgent ?? userAgent ?? '');

      // 缓存策略：点播也保持 cache-pause=yes（与启动参数一致，防高码率卡顿音画不同步）
      await this.setProp('cache-pause', 'yes');
      if (opts.isLive) {
        await this.setProp('demuxer-readahead-secs', 20);
      } else if (typeof opts.readaheadSecs === 'number' && opts.readaheadSecs > 0) {
        await this.setProp('demuxer-readahead-secs', Math.round(opts.readaheadSecs));
      } else {
        await this.setProp('demuxer-readahead-secs', 30);
      }

      // **音量/静音重置**（volume 是 0~100，mpv 原生单位）
      await this.setProp('volume', toMpvVolume(this.state.volume));
      await this.setProp('mute', this.state.muted);

      /* v5.1.2：断点续播直接通过 mpv start 属性直达首帧，消灭 00:00 闪屏与 800ms 静置二跳 */
      const wantStart = !!(opts.startSec && opts.startSec > 0);
      try {
        await this.setProp('start', wantStart ? `+${opts.startSec!.toFixed(2)}` : 'none');
      } catch { /* 老 mpv 走下方 seekAfterLoaded 兜底 */ }

      const cmd: unknown[] = ['loadfile', url, 'replace'];
      await this.command(cmd);
      /**
       * **换片必须恢复播放**（v4.2.5）：mpv 的 `loadfile` 不重置 `pause`，
       * 上一部片暂停时打开新片会"起播即暂停" —— 真机上就是"本地视频打不开/没画面"。
       */
      try { await this.setProp('pause', false); } catch { /* 老 mpv 不支持就靠状态兜底 */ }

      this.hasCacheTime = false;
      this.rawCacheDuration = 0;
      this.tracksCache = [];
      this.state = { ...this.state, playing: true, ready: true, paused: false, positionSec: 0, durationSec: 0, bufferedSec: 0, width: 0, height: 0, fileLoaded: false, pausedForCache: false, seeking: false };
      /**
       * **片名优先用调用方显式传的**（v4.2.1）。
       *
       * 本地视频 `load({ url, title: '片名.mp4' })` 会把文件名传进来；
       * 取不到时再从 URL 里剥出文件名（`file:///C:/a/b.mp4` → `b.mp4`）。
       * **绝不再把整条 URL 当片名** —— 那是 `http://127.0.0.1:...` 冒到界面上
       * 的唯一来源（真机截图里 HUD 顶部与字幕搜索框都被它污染过）。
       */
      this.titleExplicit = !!opts.title;
      this.titleCache = opts.title
        || basenameFromUrl(url)
        || this.titleCache;

      /**
       * **断点续播的 seek 走后台**（v3.4.0 防闪跳关键）。
       *
       * 旧写法 `await this.seekAfterLoaded(...)` —— 里面是「轮询 duration →
       * 静置 800ms → seek → 12×250ms 核对」，大 4K 片实测要 **1~3 秒**。
       * 这段时间 `load()` 不返回，`stage.play()` 也就不会返回，
       * 于是 `applyLayerOrder()` 的窗口认领与摆位全被押后 ——
       * 而 mpv 早已建窗（解出首帧就建），窗口就一直挂在它自己的默认几何上。
       * 用户看到的就是「开了个大窗，一秒后才缩进软件」。
       *
       * 现在 `loadfile` 发完就返回，`stage.play()` 立刻摆位；
       * seek 在后台跑，用 `loadSeq` 防止串台（连播两部时旧 seek 作废）。
       *
       * ⚠ **换画质要 `awaitSeek: true`**：那条路径紧接着 `relayoutActive()`，
       * 后台 seek 还没落位时它会量到 `time-pos=0`，表现为"换档回到片头"。
       */
      const seq = ++this.loadSeq;
      if (opts.startSec && opts.startSec > 0) {
        /**
         * **等 seek 时给更长的预算**（v3.4.0 真机）。
         *
         * 后台路径 8 秒足够（它不阻塞任何人，超时只是打个日志）。
         * 但 `awaitSeek`（换画质）是**阻塞**的：4K 原盘换档时新的转码流
         * 容器解析本身就要好几秒，8 秒预算被 `duration` 轮询吃光后
         * `seekAfterLoaded` 直接 `return false`，播头留在 0 ——
         * 真机表现为「换档回到片头」（122.6s → 1.0s）。
         * 给到 20 秒，覆盖 4K + 慢 CDN 的最坏情况。
         */
        const budget = opts.awaitSeek ? 20000 : 8000;
        const isHls = /\.m3u8(\?|$)/i.test(url);
        const seek = this.seekAfterLoaded(opts.startSec, budget, seq, isHls);
        if (opts.awaitSeek) {
          const seekOk = await seek;
          if (seq === this.loadSeq) {
            if (!seekOk) this.log(`[mpv] 续播 seek 未确认（目标 ${opts.startSec.toFixed(1)}s），已尽力重试`);
            this.emit({ kind: 'seek-applied' });
          }
        } else {
          void seek.then((seekOk) => {
            if (seq !== this.loadSeq) return;               // 已经换片了，作废
            if (!seekOk) this.log(`[mpv] 续播 seek 未确认（目标 ${opts.startSec!.toFixed(1)}s），已尽力重试`);
            this.emit({ kind: 'seek-applied' });
          }).catch(() => { /* 续播点到失败不影响起播 */ });
        }
      }
      return { ok: true };
    } catch (e) {
      return { ok: false, error: `mpv 起播失败：${e instanceof Error ? e.message : String(e)}` };
    }
  }

  /**
   * **等容器真就绪再 seek**（断点续播专用）。
   *
   * 为什么不能只等 `file-loaded` 事件：我们在 `await loadfile` 之后才注册监听，
   * 事件可能**已经过去**；而 `duration` 只有容器解析出来才有值 ——
   * 用它当"就绪"信号既不会漏，也不依赖事件时序。
   *
   * 三步：
   *  ① 轮询 `duration > 0`（容器就绪，最多等 `timeoutMs`）
   *  ② 再静置 800ms 让 demuxer 补索引（920MB 的 4K/HEVC 实测需要）
   *  ③ seek 后读回 `time-pos` 核对落点（±3s 内算成功），不对就重试一次
   *
   * @returns 是否能把播放头放到目标位置附近
   */
  private async seekAfterLoaded(targetSec: number, timeoutMs: number, seq: number, isHls = false): Promise<boolean> {
    const stale = (): boolean => seq !== this.loadSeq || this.disposed || !this.isReady();
    const readyDeadline = Date.now() + timeoutMs;

    /** ① 容器就绪 */
    let ready = false;
    while (Date.now() < readyDeadline) {
      if (stale()) return false;
      try {
        const d = Number(await this.getProp('duration'));
        if (stale()) return false;
        if (Number.isFinite(d) && d > 0) { ready = true; break; }
      } catch { /* 属性还没就绪 */ }
      await sleep(100);
    }
    if (!ready || stale()) return false;

    /** ①-b 若前置 start=+sec 已直接落位在目标附近，0ms 立即返回（不再干等 800ms 或二次 seek） */
    try {
      const pos0 = Number(await this.getProp('time-pos'));
      if (stale()) return false;
      if (Number.isFinite(pos0) && Math.abs(pos0 - targetSec) <= 8) {
        return true;
      }
    } catch { /* 继续兜底 */ }

    /** ② 索引静置：HLS .m3u8 已有完整分片索引仅需 150ms，大 MKV 原盘保留 800ms */
    await sleep(isHls ? 150 : 800);
    if (stale()) return false;

    /**
     * ②-b **等 demuxer 真正可 seek**（v3.4.0 真机）。
     *
     * 只看 `duration > 0` 不够：转码流（换画质后的 `play:super`）容器刚解析完时
     * `seekable` 还是 false，此时发 `seek` 会被 mpv **静默丢弃** ——
     * 轮询 6 秒都读回 `time-pos≈0`，然后判"seek 未确认"，播头留在片头
     * （真机：换档 423.7s → 1.0s，三次重试全落空）。
     *
     * 所以先等 `seekable === true` 再发 seek。给 10 秒（同一段预算内，
     * 不额外拉长最坏情况太多）。
     */
    let seekable = false;
    for (let i = 0; i < 40; i++) {
      if (stale()) return false;
      try {
        const s = await this.getProp('seekable');
        if (stale()) return false;
        if (s === true || String(s) === 'true') { seekable = true; break; }
      } catch { /* 属性还没就绪 */ }
      await sleep(250);
    }
    if (stale()) return false;
    if (!seekable) this.log(`[mpv] seekable 迟迟不为 true（目标 ${targetSec.toFixed(1)}s），仍尝试 seek`);

    /** ③ seek + 核对（三次机会，独立预算） */
    for (let attempt = 0; attempt < 3; attempt++) {
      if (stale()) return false;
      try { await this.seek(targetSec); } catch { return false; }
      for (let i = 0; i < 12; i++) {
        await sleep(250);
        if (stale()) return false;
        try {
          const pos = Number(await this.getProp('time-pos'));
          if (stale()) return false;
          if (Number.isFinite(pos) && Math.abs(pos - targetSec) <= 10) return true;
        } catch { /* 读到瞬时失败就再试 */ }
      }
      if (stale()) return false;
      this.log(`[mpv] 续播 seek 第 ${attempt + 1} 次没落在 ${targetSec.toFixed(1)}s，重试`);
    }
    return false;
  }

  async stop(): Promise<void> {
    this.loadSeq++;
    this.hasCacheTime = false;
    this.rawCacheDuration = 0;
    this.posUpdatedAtMs = 0;
    if (this.transientSpeedActive) {
      this.transientSpeedActive = false;
      this.actualSpeed = this.nominalSpeed;
      try { await this.setProp('speed', this.nominalSpeed); } catch { /* */ }
    }
    this.tracksCache = [];
    this.titleCache = '';
    this.titleExplicit = false;
    this.state = { ...this.state, playing: false, ready: false, positionSec: 0, durationSec: 0, bufferedSec: 0, width: 0, height: 0, fileLoaded: false, pausedForCache: false, seeking: false };
    try { await this.setProp('start', 'none'); } catch { /* */ }
    try { await this.command(['stop']); } catch { /* 已停 */ }
  }

  /** v5.1.2：同步返回已缓存轨道列表（供 HUD 菜单 0ms 弹出，零异步等待） */
  getCachedTracks(): readonly MediaTrack[] {
    return this.tracksCache;
  }

  /**
   * **释放补帧滤镜链占用的内存/显存**（v4.1.0 热保活配套）。
   *
   * 热保活时 mpv 进程留着（省掉 2 秒冷启动），但 MVTools 那套
   * `vapoursynth` 链会一直占着几百 MB 内存和 VS 线程池 —— 关播后没理由
   * 继续占。把 `vf` 清空即可让 mpv 释放整条链；下次 `loadfile` 会按
   * `fxToProps` 重新挂上。
   */
  async releaseFilters(): Promise<void> {
    try { await this.setProp('vf', ''); } catch { /* 没滤镜 */ }
  }

  async setPaused(paused: boolean): Promise<void> {
    await this.setProp('pause', !!paused);
    this.state = { ...this.state, paused: !!paused };
  }

  async togglePause(): Promise<boolean> {
    const next = !this.state.paused;
    await this.setPaused(next);
    return next;
  }

  async seek(sec: number, opts?: { exact?: boolean }): Promise<void> {
    const n = Number(sec);
    if (!Number.isFinite(n)) return;
    /**
     * 交互拖动默认关键帧落点（absolute+keyframes）；
     * 一起看同步（exact:true）走 `absolute`（在 `--hr-seek=yes` + `--hr-seek-framedrop=yes` 下
     * 兼顾帧级精度与 <0.5s 响应速度，彻底消灭 `absolute+exact` 在 4K MKV 上冻结 10~12 秒导致屏障超时的问题）。
     */
    const mode = opts?.exact ? 'absolute' : 'absolute+keyframes';
    this.state = { ...this.state, seeking: true };
    try {
      await this.command(['seek', n, mode]);
      this.state = { ...this.state, positionSec: Math.max(0, n) };
    } catch (e) {
      this.state = { ...this.state, seeking: false };
      throw e;
    }
  }

  async seekBy(deltaSec: number): Promise<void> {
    const d = Number(deltaSec);
    if (!Number.isFinite(d) || d === 0) return;
    /** 直接发 mpv 原生相对 seek，避免连按方向键时基于旧 positionSec 缓存把进度拉回 */
    await this.command(['seek', d, 'relative']);
    const nextPos = Math.max(0, this.state.positionSec + d);
    this.state = {
      ...this.state,
      positionSec: this.state.durationSec > 0 ? Math.min(this.state.durationSec, nextPos) : nextPos,
    };
    this.posUpdatedAtMs = performance.now();
  }

  /** 音量：入参/出参都是 0~100 整数（品牌类型 Volume） */
  async setVolume(v: Volume): Promise<Volume> {
    const n = toMpvVolume(v);
    await this.setProp('volume', n);
    this.state = { ...this.state, volume: mkVolume(n) };
    return mkVolume(n);
  }

  async setMuted(muted: boolean): Promise<boolean> {
    await this.setProp('mute', !!muted);
    this.state = { ...this.state, muted: !!muted };
    return !!muted;
  }

  async setSpeed(rate: number): Promise<number> {
    const r = Math.round(Math.max(0.1, Math.min(5, Number(rate) || 1)) * 100) / 100;
    this.transientSpeedActive = false;
    this.nominalSpeed = r;
    this.actualSpeed = r;
    await this.setProp('speed', r);
    this.state = { ...this.state, speed: r };
    return r;
  }

  /** v5.0.6：仅改 mpv 瞬时追帧速度，不动标称倍速与对外 state.speed（HUD/底栏/广播零污染） */
  async setTransientSpeed(rate: number): Promise<void> {
    const r = Number(Math.max(0.5, Math.min(2.5, Number(rate) || 1)).toFixed(3));
    this.transientSpeedActive = true;
    this.actualSpeed = r;
    await this.setProp('speed', r);
  }

  /** v5.0.6：结束瞬时软追帧并把 mpv 恢复到标称倍速 */
  async restoreNominalSpeed(): Promise<void> {
    const needReset = this.transientSpeedActive || Math.abs(this.actualSpeed - this.nominalSpeed) > 0.005;
    this.transientSpeedActive = false;
    this.actualSpeed = this.nominalSpeed;
    this.state = { ...this.state, speed: this.nominalSpeed };
    if (needReset) {
      await this.setProp('speed', this.nominalSpeed);
    }
  }

  /** 返回 mpv 当前实际播放速度（含软追帧微调），供追帧引擎判断是否需要复位 */
  getActualSpeed(): number {
    return this.actualSpeed;
  }

  /**
   * v5.0.7：毫秒级实时播放位置外推。
   * mpv 的 time-pos IPC 事件存在 50~350ms 采样间隔；播放中按单调时钟外推到当前毫秒，
   * 消除发送端与接收端累计 200~500ms 的采样滞后误差。
   */
  getLivePositionSec(): number {
    const base = Math.max(0, Number(this.state.positionSec) || 0);
    if (!this.state.ready || this.state.paused || this.state.seeking || this.state.pausedForCache || this.posUpdatedAtMs <= 0) {
      return base;
    }
    const dtSec = Math.max(0, Math.min(1.0, (performance.now() - this.posUpdatedAtMs) / 1000));
    const live = base + dtSec * this.actualSpeed;
    return this.state.durationSec > 0 ? Math.min(this.state.durationSec, live) : live;
  }

  /* ---------------- 轨道 ---------------- */

  async getTracks(): Promise<MediaTrack[]> {
    await this.refreshTracks();
    return this.tracksCache.slice();
  }

  private async refreshTracks(): Promise<void> {
    try {
      const raw = await this.getProp('track-list');
      const list = Array.isArray(raw) ? raw : [];
      const out: MediaTrack[] = [];
      for (const t of list) {
        const o = t as Record<string, unknown>;
        const type = String(o.type ?? '') as TrackType | '';
        if (type !== 'video' && type !== 'audio' && type !== 'sub') continue;
        const h = num(o['demux-h']);
        const w = num(o['demux-w']);
        out.push({
          id: num(o.id),
          type,
          title: String(o.title ?? ''),
          lang: String(o.lang ?? ''),
          width: w,
          height: h,
          bitrate: num(o['demux-bitrate']),
          codec: String(o.codec ?? ''),
          selected: o.selected === true,
          external: o.external === true,
        });
      }
      // 视频轨按分辨率降序（画质菜单直接按顺序列，最高的在最前）
      const order: Record<TrackType, number> = { video: 0, audio: 1, sub: 2 };
      out.sort((a, b) => {
        if (order[a.type] !== order[b.type]) return order[a.type] - order[b.type];
        if (a.type === 'video') return b.height - a.height;
        return a.id - b.id;
      });
      this.tracksCache = out;
    } catch {
      this.tracksCache = [];
    }
  }

  /**
   * 切换轨道。
   * `type='sub'` 且 `id=0` 表示关闭字幕；`-1` 也是"关"。
   */
  async setTrack(type: TrackType, id: number): Promise<number> {
    const key = type === 'video' ? 'vid' : type === 'audio' ? 'aid' : 'sid';
    const target = Number.isFinite(id) ? Math.trunc(id) : 0;
    await this.setProp(key, target);
    await this.refreshTracks();
    return target;
  }

  /**
   * **挂一条外挂字幕并选中**（v4.2.0；v4.2.2 加可读标题）。
   *
   * `sub-add <path> select [title]` —— 第四个参数是**轨名**。
   *
   * ⚠ 不传 title 时 mpv 会拿**落盘文件名**当轨名，而我们的落盘名是
   * 内容哈希（`36e180706f3edc27.srt`），字幕菜单里就是这串十六进制
   * —— 用户根本分不清哪条是简体、哪条是双语（真机截图）。
   * 所以这里必须把"人类可读的来源标签"传进去。
   */
  async addSubtitle(filePath: string, title?: string): Promise<void> {
    const p = String(filePath ?? '');
    if (!p) throw new Error('没有字幕文件路径');
    const label = String(title ?? '').trim();
    /** 轨名会显示在字幕菜单与 HUD 上，必须去掉换行/控制字符 */
    const safe = label.replace(/[\r\n\t]+/g, ' ').slice(0, 80);
    await this.command(safe
      ? ['sub-add', p, 'select', safe]
      : ['sub-add', p, 'select']);
    await this.refreshTracks();
  }

  /**
   * **读字幕延迟**（v4.2.0）。
   *
   * mpv 的 `sub-delay` 单位是**秒**（浮点，正数 = 字幕延后出现）。
   * 这条属性总是存在（默认 0），但 idle 状态下读可能拿不到 —— 返回 0 兜底。
   */
  async getSubDelay(): Promise<number> {
    try {
      const v = await this.getProp('sub-delay');
      const n = Number(v);
      return Number.isFinite(n) ? n : 0;
    } catch { return 0; }
  }

  /** **写字幕延迟**（秒）。范围夹在 ±600s，防止手滑写出天文数字。 */
  async setSubDelay(sec: number): Promise<number> {
    const n = Number(sec);
    const v = Math.max(-600, Math.min(600, Number.isFinite(n) ? n : 0));
    await this.setProp('sub-delay', v);
    return v;
  }

  /** v5.1.0：画面比例切换（默认 / 16:9 / 4:3 / 铺满裁剪 / 满屏拉伸） */
  async setAspect(mode: 'auto' | '16:9' | '4:3' | 'fill' | 'stretch'): Promise<'auto' | '16:9' | '4:3' | 'fill' | 'stretch'> {
    const m = (mode === '16:9' || mode === '4:3' || mode === 'fill' || mode === 'stretch') ? mode : 'auto';
    if (m === 'auto') {
      await this.setProp('video-aspect-override', '-1');
      await this.setProp('panscan', 0);
      await this.setProp('keepaspect', true);
    } else if (m === '16:9' || m === '4:3') {
      await this.setProp('video-aspect-override', m);
      await this.setProp('panscan', 0);
      await this.setProp('keepaspect', true);
    } else if (m === 'fill') {
      await this.setProp('video-aspect-override', '-1');
      await this.setProp('panscan', 1.0);
      await this.setProp('keepaspect', true);
    } else {
      await this.setProp('video-aspect-override', '-1');
      await this.setProp('panscan', 0);
      await this.setProp('keepaspect', false);
    }
    return m;
  }

  /** v5.1.0：音效模式（标准音效 / 人声清晰 / 影院低音） */
  async setAudioPreset(preset: 'standard' | 'vocal' | 'cinema'): Promise<'standard' | 'vocal' | 'cinema'> {
    const p = (preset === 'vocal' || preset === 'cinema') ? preset : 'standard';
    const af = p === 'vocal'
      ? 'lavfi=[equalizer=f=300:width_type=q:w=1:g=-2,equalizer=f=2400:width_type=q:w=1.2:g=4.5,equalizer=f=4500:width_type=q:w=1.5:g=2,dynaudnorm=f=150:g=15]'
      : p === 'cinema'
        ? 'lavfi=[equalizer=f=70:width_type=q:w=1.1:g=4.5,equalizer=f=140:width_type=q:w=1.2:g=2.5,equalizer=f=10000:width_type=q:w=1.4:g=2]'
        : '';
    await this.setProp('af', af);
    return p;
  }

  /* ---------------- 关闭 ---------------- */

  /**
   * **同步极速终止**（v3.8.2，治「关软件后任务栏闪出紫色 mpv 图标」）。
   *
   * 真机现象：点关闭 → 主窗口消失 → 任务栏冒出一个紫色 `mpv` 图标，
   * 停 2~4 秒才消失。
   *
   * 根因有两层：
   * ① `dispose()` 是**异步**的：`quit` → `await sleep(600)` → `proc.kill()`
   *    → 异步 `spawn('taskkill')`。主窗口在 `close` 事件里 `void` 掉它就走完了，
   *    Electron 进程先退出，`mpv.exe` 还活着 600ms+。
   * ② `StageCoordinator.dispose()` 在 mpv **仍然存活且可见**时先做
   *    `setOwner(mpvHwnd, 0n)` 解绑属主 —— 一旦无主，Windows 立刻把它当成
   *    独立顶层窗口丢进任务栏，那 2~4 秒的紫图标就是它。
   *
   * 所以顺序是：**先让上层同步藏窗（属主链还在）→ 再同步杀进程**。
   * 窗口 HWND 归 `StageCoordinator` 管，它提供 `hideForExitSync()` 在调用本方法**之前**执行。
   *
   * 本方法**全同步**：`quit` + `proc.kill(SIGKILL)` + `execFileSync taskkill /F /T`，
   * 返回时进程树必已终止，Electron 随即退出不会留孤儿。
   * 只在**进程退出路径**调用（关窗 / before-quit），不能用于普通 stop。
   */
  disposeSync(): void {
    this.disposed = true;
    const proc = this.proc;
    const pid = proc?.pid ?? null;

    /**
     * ① 请 mpv 自己退（能退就不用杀）。
     *
     * ⚠ **不再调 `proc.kill('SIGKILL')`**（v3.8.2 实测）。
     *
     * Node 在 Windows 上的 `child.kill()` 会走 libuv 的进程回收路径，
     * 内部要等到句柄可收割 —— 实测这一步单独就要 **300ms 上下**
     * （`before-quit` 整段 363ms，其余全是微秒级 Win32 调用）。
     * 而 `TerminateProcess` 只是"告诉内核终止"，返回时进程已进入终止态，
     * 不需要等回收。既然下一步就用 `TerminateProcess`，这里就不该再等一次。
     */
    if (this.sock) {
      try { this.sock.write(JSON.stringify({ command: ['quit'] }) + '\n'); } catch { /* */ }
    }

    /**
     * ② **同步强杀，优先 kernel32 直调**（v3.8.2）。
     *
     * 退出路径的硬指标是「关窗后 500ms 内 `mpv.exe` 归零」。
     * 实测 `execFileSync('taskkill')` 要 200~400ms（新建进程 + 服务调用），
     * 单这一项就吃掉大半个预算（旧实现实测 796ms 才归零）。
     *
     * 所以先走 `TerminateProcess`（同进程内两次系统调用，微秒级），
     * 拿不到原生绑定（koffi 不可用）时才回落 taskkill 兜底。
     */
    let killed = false;
    if (pid !== null) {
      try { killed = terminateProcessSync(pid, 1); } catch { killed = false; }
    }
    if (pid !== null && !killed) {
      try {
        execFileSync('taskkill', ['/F', '/T', '/PID', String(pid)], {
          windowsHide: true, timeout: 1000, stdio: 'ignore',
        });
      } catch { /* 进程已经没了 = 正常 */ }
    }

    /** ③ 收尾：同步拆管道、拒掉所有在途请求（不留 pending 定时器拖住退出） */
    try { this.sock?.destroy(); } catch { /* */ }
    this.sock = null;
    this.proc = null;
    this.ready = false;
    this.lines.reset();
    for (const [, p] of this.pendingById) { clearTimeout(p.timer); p.reject(new Error('mpv 已关闭')); }
    this.pendingById.clear();
  }

  /**
   * 关闭：`quit` → 等 600ms → `kill` → `taskkill /F /T`。
   * 目标是**退出后 mpv.exe 残留数 = 0**（验收会数进程表）。
   *
   * ⚠ 应用退出路径不要用这个（它要等 600ms），用 `disposeSync()`。
   */
  async dispose(): Promise<void> {
    this.disposed = true;
    const proc = this.proc;
    const pid = proc?.pid ?? null;
    this.proc = null;
    this.ready = false;

    /* v5.0.3：已无进程与连接时立即秒返，消灭卫视切央视无谓空等 600ms */
    if (!proc && !this.sock) {
      this.lines.reset();
      for (const [, p] of this.pendingById) { clearTimeout(p.timer); p.reject(new Error('mpv 已关闭')); }
      this.pendingById.clear();
      return;
    }

    if (this.sock) {
      try { this.sock.write(JSON.stringify({ command: ['quit'] }) + '\n'); } catch { /* */ }
    }
    await sleep(600);

    if (proc && !proc.killed) {
      try { proc.kill(); } catch { /* */ }
    }
    if (pid !== null) {
      // Windows 上再兜一层（子进程树）
      await new Promise<void>((resolve) => {
        try {
          const ps = spawn('taskkill', ['/F', '/T', '/PID', String(pid)], { windowsHide: true });
          ps.on('exit', () => resolve());
          ps.on('error', () => resolve());
          setTimeout(resolve, 1500);
        } catch { resolve(); }
      });
    }

    try { this.sock?.destroy(); } catch { /* */ }
    this.sock = null;
    this.lines.reset();
    for (const [, p] of this.pendingById) { clearTimeout(p.timer); p.reject(new Error('mpv 已关闭')); }
    this.pendingById.clear();
  }

  private async killHard(): Promise<void> {
    try { this.proc?.kill(); } catch { /* */ }
    try { this.sock?.destroy(); } catch { /* */ }
    this.sock = null;
    await sleep(150);
  }

  private emit(e: MpvEvent): void {
    for (const fn of this.listeners) {
      try { fn(e); } catch { /* 监听者出错不影响引擎 */ }
    }
  }
}

/* ============================================================
   工具
   ============================================================ */

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
