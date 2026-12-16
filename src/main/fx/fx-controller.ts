/**
 * **画面增强 / 补帧控制器**（从 `ipc.ts` 独立拆出）。
 *
 * 集中管理：
 *  1. 串行队列（`fx:set` 合并最新 + `fx:reset` + `syncFxForCurrentMedia` + `tripFxBreaker` 共享同一串行锁，杜绝并发覆盖）；
 *  2. 高丢帧自动熔断（修复旧版同轮覆写 `fxProgressAt` 导致 `tripFxBreaker` 永远不可达的死代码缺陷）；
 *  3. VapourSynth `vf` 精确比对（同时核对 `params.file` 与 `params.graph`，修复换片/起播必重建 RIFE 管线）；
 *  4. 左上角帧率 OSD 轮询与 `fx:fps` 单飞缓存（停播时由 `stopAllWatches()` 一起停掉，热待命 0 空转）；
 *  5. 硬件能力汇总 `hardwareInfo()`。
 */
import type { BrowserWindow } from 'electron';
import type { FxFpsInfo, FxHardwareInfo } from '../../shared/ipc-contract';
import type { FxSettings } from '../../shared/types';
import { DEFAULT_FX_SETTINGS } from '../../shared/types';
import {
  decideEngine, describeFps, fxToProps, isHighFrameSource,
  nextSmoothDowngrade, normalizeFx, smoothMotionTargetFps,
} from '../../shared/fx-settings';
import { ENGINE_LABELS, isRealInterpolation, type FxEngineId } from '../../shared/gpu-detect';
import type { MpvEngine } from '../stage/mpv-engine';
import type { StageCoordinator } from '../stage/stage-coordinator';
import type { HudWindow } from '../stage/hud-window';
import type { FxStore } from '../stage/fx-store';
import { detectGpu } from '../stage/gpu-info';
import { rlog } from '../log/runtime-log';
import { mvtoolsRuntimeAvailable, resolveShaderDir, rifeRuntimeAvailable } from './rife-runtime';

export const FX_DROP_WINDOW_MS = 3000;
export const FX_DROP_THRESHOLD = 25;

export interface FxControllerOptions {
  readonly mainWindow: BrowserWindow;
  readonly mpv: MpvEngine;
  readonly stage: StageCoordinator;
  readonly hud: HudWindow;
  readonly fx?: FxStore;
  readonly setRifeTargetFps?: (fps: number, srcFps?: number) => Promise<number> | number;
}

/**
 * 判断 mpv 当前 `vf` 属性与目标 `wantVf` 字符串是否一致（纯函数，便于单测）。
 *
 * 修复旧缺陷：mpv 返回 VapourSynth 滤镜为 `{ name: 'vapoursynth', params: { file: '...' } }`，
 * 旧实现只读 `params.graph` 导致恒判不匹配、每次换片重建整条 RIFE/MVTools 链。
 */
export function isVfMatching(curVf: unknown, wantVf: string): boolean {
  const norm = (s: string): string => s.replace(/\\/g, '/').toLowerCase().trim();
  const want = String(wantVf ?? '').trim();
  const entries = Array.isArray(curVf)
    ? (curVf as Array<{ enabled?: boolean; name?: string; params?: { graph?: string; file?: string } }>)
      .filter((f) => f && f.enabled !== false)
    : null;

  if (want === '') {
    if (entries) return entries.length === 0;
    const s = String(curVf ?? '').trim();
    return s === '' || s === '[]';
  }

  if (entries) {
    const curStr = entries
      .map((f) => `${f.name ?? ''}:${f.params?.file ?? f.params?.graph ?? ''}`)
      .join(';');
    const curNorm = norm(curStr);
    // lavfi=[...] → 核对 graph
    if (want.startsWith('lavfi=')) {
      const wantGraph = norm(want.replace(/^lavfi=\[/, '').replace(/\]$/, ''));
      return !!wantGraph && curNorm.includes(wantGraph);
    }
    // vapoursynth=starbase_rife_60.vpy:buffered-frames=... 或 vapoursynth=file=...:buffered-frames=...
    const vsMatch = /vapoursynth=(?:file=)?((?:[a-z]:)?[^:]+)/i.exec(want);
    if (vsMatch && vsMatch[1]) {
      const wantFile = norm(vsMatch[1]);
      return curNorm.includes('vapoursynth:') && curNorm.includes(wantFile);
    }
    return curNorm.includes(norm(want));
  }

  const rawNorm = norm(String(curVf ?? ''));
  const wantGraph = norm(want.replace(/^lavfi=\[/, '').replace(/\]$/, ''));
  return !!wantGraph && rawNorm.includes(wantGraph);
}

/**
 * 判定 3 秒丢帧窗口是否属于“播放时钟真落后”的真实过载（纯函数，便于单测）。
 *
 * 只有窗口耗时 ≥ 2000ms 且播放进度推进 < 墙钟时间的 80% 才算真卡；
 * 隐藏/最小化窗口呈现层假丢帧时播放进度 ≈ 1.0×，不会误熔断。
 */
export function isRealDropOverload(params: {
  nowMs: number;
  windowStartWallMs: number;
  windowStartPlaybackSec: number | null;
  currentPlaybackSec: number;
}): boolean {
  const { nowMs, windowStartWallMs, windowStartPlaybackSec, currentPlaybackSec } = params;
  if (windowStartPlaybackSec === null || !Number.isFinite(currentPlaybackSec)) return false;
  const wallDeltaMs = nowMs - windowStartWallMs;
  if (wallDeltaMs < 2000) return false;
  const playDeltaSec = currentPlaybackSec - windowStartPlaybackSec;
  return playDeltaSec < (wallDeltaMs / 1000) * 0.8;
}

export class FxController {
  private readonly mainWindow: BrowserWindow;
  private readonly mpv: MpvEngine;
  private readonly stage: StageCoordinator;
  private readonly hud: HudWindow;
  private readonly fx?: FxStore;
  private readonly setRifeTargetFps?: (fps: number, srcFps?: number) => Promise<number> | number;

  private fxDropTimer: NodeJS.Timeout | null = null;
  private fxDropBusy = false;
  private fxDropBase: number | null = null;
  private fxDropBaseAt = 0;
  private fxDropArmAt = 0;
  private fxProgressAt: number | null = null;
  private fxProgressWallAt = 0;
  private fxAvSyncBadStreak = 0;
  private fxLowFpsStreak = 0;
  private fxBreakerTripped = false;
  private fileLoadedSyncTimer: NodeJS.Timeout | null = null;
  private unsubMpvEvents: (() => void) | null = null;

  private lastKnownSize: { w: number; h: number } | null = null;
  private lastEngine: ReturnType<typeof decideEngine> | null = null;
  private lastAppliedProps: Record<string, unknown> | null = null;

  /** 统一串行链：set / reset / syncFxForCurrentMedia / tripFxBreaker 全部有序执行 */
  private serialChain: Promise<unknown> = Promise.resolve();
  private fxWorkerRunning = false;
  private fxPending: { settings: FxSettings; prev: FxSettings | null } | null = null;
  private fxLastApplied: { applied: string[]; failed: { name: string; error: string }[] } = { applied: [], failed: [] };

  private osdTimer: NodeJS.Timeout | null = null;
  private fpsDropSample: { at: number; drops: number } | null = null;
  private fpsInflight: Promise<FxFpsInfo> | null = null;
  private fpsCachedAt = 0;
  private fpsCached: FxFpsInfo | null = null;

  constructor(opts: FxControllerOptions) {
    this.mainWindow = opts.mainWindow;
    this.mpv = opts.mpv;
    this.stage = opts.stage;
    this.hud = opts.hud;
    this.fx = opts.fx;
    this.setRifeTargetFps = opts.setRifeTargetFps;

    if (this.getSettings().fpsOsd) this.startFpsOsd();
    /**
     * 监听 mpv `file-loaded`：大体积夸克 4K 片首次探测常需 8~14 秒，
     * 远超起播时的短轮询窗口。在 `file-loaded` 到达后自动重算真实分辨率与帧率，
     * 彻底杜绝 1080P 被误判为 4K、或以 `srcFps=0` 盲挂补帧导致音画漂移。
     */
    if (typeof this.mpv.onEvent === 'function') {
      this.unsubMpvEvents = this.mpv.onEvent((ev) => {
        if (ev.kind !== 'file-loaded') return;
        if (this.fileLoadedSyncTimer) clearTimeout(this.fileLoadedSyncTimer);
        this.fileLoadedSyncTimer = setTimeout(() => {
          this.fileLoadedSyncTimer = null;
          if (!this.mpv.isReady()) return;
          void this.syncForCurrentMedia();
        }, 120);
        this.fileLoadedSyncTimer.unref?.();
      });
    }
  }

  getSettings(): FxSettings {
    return this.fx ? this.fx.get() : DEFAULT_FX_SETTINGS;
  }

  /** 换片时作废上一部的尺寸缓存，防止 1080P → 4K 切换时读超时误判 1080P */
  resetMediaSizeCache(): void {
    this.lastKnownSize = null;
    this.lastAppliedProps = null;
    this.lastEngine = null;
  }

  /** 停播/回收时同步停掉所有定时采样，杜绝热待命期间每秒 14+ 次 mpv IPC 空转 */
  stopAllWatches(): void {
    this.stopFxDropWatch();
    if (this.fileLoadedSyncTimer) {
      clearTimeout(this.fileLoadedSyncTimer);
      this.fileLoadedSyncTimer = null;
    }
    if (this.osdTimer) {
      clearInterval(this.osdTimer);
      this.osdTimer = null;
    }
    this.fpsDropSample = null;
    this.fpsCached = null;
    this.fpsCachedAt = 0;
    this.lastKnownSize = null;
    this.lastAppliedProps = null;
    this.lastEngine = null;
  }

  /** 排进统一串行链（链自身永不 reject） */
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.serialChain.then(fn, fn);
    this.serialChain = run.catch(() => undefined);
    return run;
  }

  private pushFxToUi(): void {
    try {
      if (!this.fx) return;
      const cur = this.fx.get();
      if (!this.mainWindow.isDestroyed()) this.mainWindow.webContents.send('evt:fx', cur);
      try { this.hud.send('evt:fx', cur); } catch { /* HUD 未创建或已销毁 */ }
    } catch { /* 窗口可能已销毁 */ }
  }

  private sendToastError(msg: string): void {
    try {
      if (!this.mainWindow.isDestroyed()) this.mainWindow.webContents.send('evt:error', msg);
    } catch { /* */ }
  }

  private pushMpvStateToMain(): void {
    try {
      if (this.fx && !this.mainWindow.isDestroyed()) {
        this.mainWindow.webContents.send('evt:state', this.mpv.getState());
      }
    } catch { /* */ }
  }

  /* ============================================================
     对外 IPC 入口
     ============================================================ */

  set(patch: Partial<FxSettings> | undefined): {
    settings: FxSettings;
    applied: string[];
    failed: { name: string; error: string }[];
  } {
    const prev = this.fx ? this.fx.get() : null;
    const settings = this.fx ? this.fx.set(patch ?? {}) : normalizeFx({ ...DEFAULT_FX_SETTINGS, ...patch });
    if (!prev || prev.smoothMotion !== settings.smoothMotion || prev.engine !== settings.engine) {
      this.fxDropBase = null;
      this.fxDropBaseAt = 0;
      this.fxProgressAt = null;
      this.fxProgressWallAt = 0;
      this.fxDropArmAt = Date.now();
    }
    this.fxPending = { settings, prev };
    void this.kickWorker();
    if (settings.fpsOsd) this.startFpsOsd();
    else this.stopFpsOsd();
    return { settings, applied: this.fxLastApplied.applied, failed: this.fxLastApplied.failed };
  }

  async reset(): Promise<{ settings: FxSettings; applied: string[] }> {
    // 取消尚未执行的 pending 合并项，并串行进同一把锁防并发覆写
    this.fxPending = null;
    const prev = this.fx ? this.fx.get() : null;
    const settings = this.fx ? this.fx.reset() : DEFAULT_FX_SETTINGS;
    this.stopFpsOsd();
    this.stopFxDropWatch();
    const r = await this.enqueue(async () => {
      const applied = await this.applyFxDiff(settings, prev);
      this.fxLastApplied = applied;
      return applied;
    });
    this.pushFxToUi();
    return { settings, applied: r.applied };
  }

  async fps(): Promise<FxFpsInfo> {
    return this.readFpsInfoCached();
  }

  async hardwareInfo(): Promise<FxHardwareInfo> {
    const hw = await detectGpu();
    const hasRife = rifeRuntimeAvailable();
    const engines: FxEngineId[] = ['off', 'cpu-mci', 'gpu-smooth'];
    if (hasRife) engines.splice(1, 0, 'rife');
    const activeEngine = this.lastEngine?.engine ?? (hasRife ? 'rife' : 'cpu-mci');
    const hasVs = mvtoolsRuntimeAvailable();
    const cpuScope = hasVs ? '4K/1080P 都可跑 CPU 真补帧' : '1080P 可跑 CPU 真补帧，4K 走 GPU 防抖';
    const summary = hw.tier === 'discrete'
      ? (hasRife
        ? `检测到独显（${hw.gpuName}）· 显卡 AI 补帧就绪`
        : `检测到独显（${hw.gpuName}）· ${cpuScope}`)
      : `检测到核显（${hw.gpuName}）· ${cpuScope}`;
    return {
      tier: hw.tier,
      gpuName: hw.gpuName,
      cpuCores: hw.cpuCores,
      adapters: hw.adapters,
      activeEngine,
      activeLabel: ENGINE_LABELS[activeEngine],
      availableEngines: engines,
      availableLabels: engines.map((e) => ENGINE_LABELS[e]),
      hasRife,
      summary,
    };
  }

  /** 按当前真实片源异步重算并补齐整条增强链（串行进入队列） */
  syncForCurrentMedia(): Promise<void> {
    return this.enqueue(() => this.syncFxForCurrentMediaInner());
  }

  /* ============================================================
     串行 Worker & 极速关闭通道
     ============================================================ */

  private async kickWorker(): Promise<void> {
    if (this.fxWorkerRunning) return;
    this.fxWorkerRunning = true;
    try {
      while (this.fxPending) {
        const job = this.fxPending;
        this.fxPending = null;
        await this.enqueue(async () => {
          try {
            this.fxLastApplied = await this.applyFxDiff(job.settings, job.prev);
          } catch (e) {
            rlog('fx', `下发异常：${(e as Error).message}`);
            this.fxLastApplied = { applied: [], failed: [{ name: '*', error: (e as Error).message }] };
          }
          try {
            let srcFps = 0;
            try {
              const p = await this.mpv.readProps(['container-fps']);
              const v = p['container-fps'];
              srcFps = typeof v === 'number' ? v : Number(v);
            } catch { srcFps = 0; }
            this.armFxDropWatch(job.settings.smoothMotion !== 'off' && !isHighFrameSource(srcFps));
          } catch { /* 停播时忽略 */ }
          if (job.settings.smoothMotion !== 'off') {
            try { await this.applySmoothMotionTarget(); } catch { /* */ }
          }
        });
      }
    } finally {
      this.fxWorkerRunning = false;
    }
  }

  private async fastDisableSmooth(): Promise<{ applied: string[]; failed: { name: string; error: string }[] }> {
    if (!this.mpv.isReady()) return { applied: [], failed: [] };
    const props: Record<string, unknown> = {
      vf: '',
      interpolation: false,
      'video-sync': 'audio',
      'display-fps-override': 0,
    };
    const entries = Object.entries(props);
    const results = await Promise.all(entries.map(async ([name, value]) => {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          this.mpv.applyProps({ [name]: value }),
          new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), 1000); }),
        ]);
        return { name, ok: true as const };
      } catch (e) {
        return { name, ok: false as const, error: (e as Error).message };
      } finally {
        if (timer) clearTimeout(timer);
      }
    }));
    const applied = results.filter((x) => x.ok).map((x) => x.name);
    const failed = results.filter((x) => !x.ok).map((x) => ({ name: x.name, error: (x as { error: string }).error }));
    rlog('fx', `关补帧极速通道：${applied.length}/${entries.length} 条已下发`
      + (failed.length ? `（失败 ${failed.map((f) => f.name).join('/')}）` : ''));
    return { applied, failed };
  }

  private async applyFxDiff(
    next: ReturnType<typeof normalizeFx>,
    prev: ReturnType<typeof normalizeFx> | null,
  ): Promise<{ applied: string[]; failed: { name: string; error: string }[] }> {
    if (!this.mpv.isReady()) return { applied: [], failed: [] };
    let srcFps = 0;
    let vw = 0;
    let vh = 0;
    let dropsTotal = 0;

    const readSizeOnce = async (): Promise<void> => {
      try {
        const p = await this.mpv.readProps(['container-fps', 'width', 'height', 'frame-drop-count'], 2000);
        const f = p['container-fps'];
        srcFps = typeof f === 'number' ? f : Number(f);
        vw = Number(p['width']) || 0;
        vh = Number(p['height']) || 0;
        dropsTotal = Number(p['frame-drop-count']) || 0;
      } catch { /* 读不到按 0 */ }
    };
    await readSizeOnce();
    if (vw <= 0 || vh <= 0) {
      const t0 = Date.now();
      while (Date.now() - t0 < 1600 && (vw <= 0 || vh <= 0)) {
        await new Promise((r) => { const t = setTimeout(r, 250); (t as unknown as { unref?: () => void }).unref?.(); });
        await readSizeOnce();
      }
    }
    if (vw > 0 && vh > 0) {
      this.lastKnownSize = { w: vw, h: vh };
    } else if (this.lastKnownSize) {
      vw = this.lastKnownSize.w; vh = this.lastKnownSize.h;
      rlog('fx', `片源尺寸读超时 → 复用上次尺寸 ${vw}x${vh}`);
    }
    const sizeKnown = vw > 0 && vh > 0;
    const effW = sizeKnown ? vw : 3840;
    const effH = sizeKnown ? vh : 2160;
    if (!sizeKnown) rlog('fx', '片源尺寸从未读到过 → 按 4K 安全档处理，不挂 CPU 软补帧');

    const drops = this.fxDropBase === null ? 0 : Math.max(0, dropsTotal - this.fxDropBase);
    const hw = await detectGpu();
    const hasRife = rifeRuntimeAvailable();
    const hasVs = mvtoolsRuntimeAvailable();
    const engine = decideEngine({
      mode: next.smoothMotion,
      prefer: next.engine,
      tier: hw.tier,
      sourceFps: srcFps,
      width: effW,
      height: effH,
      drops,
      hasRife,
      hasVs,
    });
    if (engine.downgraded) rlog('fx', `引擎保护降级：${engine.reason}`);
    if (engine.engine === 'rife' || (engine.engine === 'cpu-mci' && engine.targetFps > 0)) {
      try { await this.setRifeTargetFps?.(engine.targetFps, srcFps); } catch { /* */ }
    }

    const wantReal = next.engine === 'auto' || isRealInterpolation(next.engine as Exclude<typeof next.engine, 'auto'>);
    if (wantReal && next.smoothMotion !== 'off' && engine.engine === 'gpu-smooth' && next.smoothMotion !== 'adaptive') {
      try {
        this.fx?.set({ smoothMotion: 'adaptive', engine: 'gpu-smooth' });
        this.pushFxToUi();
        rlog('fx', '4K 硬保护：已把配置落成 adaptive + gpu-smooth（界面与实际一致）');
      } catch { /* */ }
    } else if (next.engine === 'cpu-mci' && engine.engine === 'gpu-smooth') {
      try {
        this.fx?.set({ engine: 'gpu-smooth' });
        this.pushFxToUi();
      } catch { /* */ }
    }
    this.lastEngine = engine;

    const shaderDir = resolveShaderDir();
    const nextProps = fxToProps(next, srcFps, engine.engine, engine.targetFps, { width: effW, height: effH }, shaderDir, { hasVs });
    const prevProps = prev
      ? (() => {
        const pe = decideEngine({
          mode: prev.smoothMotion,
          prefer: prev.engine,
          tier: hw.tier,
          sourceFps: srcFps,
          width: effW,
          height: effH,
          drops,
          hasRife,
          hasVs,
        });
        return fxToProps(prev, srcFps, pe.engine, pe.targetFps, { width: effW, height: effH }, shaderDir, { hasVs });
      })()
      : null;

    const baseline = this.lastAppliedProps ?? prevProps;
    const diff: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(nextProps)) {
      if (!baseline || baseline[k] !== v) diff[k] = v;
    }
    const downgradedToSmooth = engine.downgraded
      || (engine.engine === 'gpu-smooth' && (next.smoothMotion === 'fps60' || next.smoothMotion === 'cinema2x'));
    if (downgradedToSmooth && 'vf' in nextProps) diff['vf'] = nextProps['vf'];
    const keys = Object.keys(diff);
    if (!keys.length) {
      rlog('fx', '配置无实际变化，不下发任何 mpv 属性');
      return { applied: [], failed: [] };
    }

    if (prev && prev.smoothMotion !== 'off' && next.smoothMotion === 'off') {
      const r = await this.fastDisableSmooth();
      const rest: Record<string, unknown> = { ...diff };
      delete rest['interpolation'];
      delete rest['video-sync'];
      delete rest['display-fps-override'];
      delete rest['vf'];
      if (Object.keys(rest).length) {
        try { await this.mpv.applyProps(rest); } catch { /* */ }
      }
      const nextBaseline: Record<string, unknown> = { ...(this.lastAppliedProps ?? {}) };
      nextBaseline['vf'] = '';
      for (const k of r.applied) nextBaseline[k] = nextProps[k];
      for (const k of Object.keys(rest)) nextBaseline[k] = rest[k];
      this.lastAppliedProps = nextBaseline;
      rlog('fx', `热应用（仅变更 ${keys.length} 项 · 关补帧极速通道）：${keys.join(', ')}`
        + ` · 片源 ${Number.isFinite(srcFps) ? srcFps.toFixed(1) : '?'}fps`);
      return r;
    }

    const ordered: Record<string, unknown> = {};
    if ('vf' in diff) ordered['vf'] = diff['vf'];
    for (const [k, v] of Object.entries(diff)) {
      if (k !== 'vf') ordered[k] = v;
    }
    const r = await this.mpv.applyProps(ordered);
    const nextBaseline: Record<string, unknown> = { ...(this.lastAppliedProps ?? {}) };
    const failedNames = new Set(r.failed.map((f) => f.name));
    for (const [k, v] of Object.entries(ordered)) {
      if (!failedNames.has(k)) nextBaseline[k] = v;
    }
    this.lastAppliedProps = nextBaseline;
    rlog('fx', `热应用（仅变更 ${keys.length}/${Object.keys(nextProps).length} 项 · 引擎=${engine.engine}`
      + ` 目标=${engine.targetFps}fps）：${keys.join(', ')}`
      + ` · 片源 ${Number.isFinite(srcFps) ? srcFps.toFixed(1) : '?'}fps`);
    if (r.failed.length) {
      rlog('fx', `部分属性写入失败：${r.failed.map((f) => `${f.name}=${f.error}`).join(' / ')}`);
    }
    return r;
  }

  private async applyFxProps(patch: Partial<ReturnType<typeof normalizeFx>>): Promise<void> {
    const cur = this.getSettings();
    const next = normalizeFx({ ...cur, ...patch });
    this.lastAppliedProps = null;
    const r = await this.applyFxDiff(next, null);
    if (r.failed.length) rlog('fx', `降档下发失败：${r.failed.map((f) => `${f.name}=${f.error}`).join(' / ')}`);
    await this.applySmoothMotionTarget();
  }

  private async syncFxForCurrentMediaInner(): Promise<void> {
    if (!this.mpv.isReady()) return;
    const cur0 = this.getSettings();
    let sFps = 0; let vw = 0; let vh = 0; let colorMatrix = '';

    const t0 = Date.now();
    while (Date.now() - t0 < 6000) {
      if (!this.mpv.isReady()) return;
      try {
        const p = await this.mpv.readProps(['container-fps', 'width', 'height', 'video-params/colormatrix'], 1500);
        const w = Number(p['width']); const h = Number(p['height']);
        if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
          sFps = Number(p['container-fps']) || 0;
          vw = w; vh = h;
          colorMatrix = String(p['video-params/colormatrix'] ?? '').toLowerCase();
          this.lastKnownSize = { w, h };
          break;
        }
      } catch { /* 继续等 */ }
      await new Promise((r) => { const t = setTimeout(r, 350); (t as unknown as { unref?: () => void }).unref?.(); });
    }

    const sizeKnown = vw > 0 && vh > 0;
    /**
     * 若流尚未加载完成（width/height 或 container-fps 未知），绝不再拿假 3840x2160 + srcFps=0
     * 盲目挂载 vapoursynth（会污染 1080P 为 4K、并在 `file-loaded` 前以错误帧率引发音画漂移）；
     * 等 `file-loaded` 事件到来时自动重进本流程一次挂载到位。
     */
    if (!sizeKnown && cur0.smoothMotion !== 'off') {
      rlog('fx', '片源尚未完成探测（width/fps 未知），延后至 file-loaded 后再挂载补帧链');
      return;
    }
    const effW = sizeKnown ? vw : 3840;
    const effH = sizeKnown ? vh : 2160;
    const hwI = await detectGpu();
    const hasVs = mvtoolsRuntimeAvailable();
    let dec = decideEngine({
      mode: cur0.smoothMotion, prefer: cur0.engine, tier: hwI.tier,
      sourceFps: sFps, width: effW, height: effH, drops: 0,
      hasRife: rifeRuntimeAvailable(), hasVs,
    });
    /** Dolby Vision Profile 5 经 VapourSynth 会丢 RPU 变紫绿 → 自动退回 gpu-smooth 保护色彩 */
    if (colorMatrix === 'dolbyvision' && isRealInterpolation(dec.engine)) {
      dec = {
        engine: 'gpu-smooth',
        targetFps: 0,
        downgraded: true,
        reason: 'Dolby Vision Profile 5 片源经插帧会丢失 RPU 色彩，自动切 GPU 防抖平滑',
      };
      rlog('fx', dec.reason);
    }
    this.lastEngine = dec;
    if (dec.engine === 'rife' || (dec.engine === 'cpu-mci' && dec.targetFps > 0)) {
      try { await this.setRifeTargetFps?.(dec.targetFps, sFps); } catch { /* */ }
    }

    const dir = resolveShaderDir();
    const want = fxToProps(cur0, sFps, dec.engine, dec.targetFps, { width: effW, height: effH }, dir, { hasVs });
    const now = await this.mpv.readProps(['vf', 'sharpen', 'scale', 'glsl-shaders']).catch(() => ({} as Record<string, unknown>));
    const patch: Record<string, unknown> = {};
    if ('vf' in want && !isVfMatching(now['vf'], String(want['vf'] ?? ''))) {
      patch['vf'] = want['vf'];
    }
    for (const [k, v] of Object.entries(want)) {
      if (k === 'vf' || k === 'sharpen' || k === 'scale' || k === 'glsl-shaders') continue;
      patch[k] = v;
    }
    const rawSharpen = Number(now['sharpen']);
    if (!Number.isFinite(rawSharpen) || Math.abs(rawSharpen - Number(want['sharpen'])) > 0.01) {
      patch['sharpen'] = want['sharpen'];
    }
    if (String(now['scale'] ?? '') !== String(want['scale'] ?? '')) patch['scale'] = want['scale'];
    if (String(now['glsl-shaders'] ?? '') !== String(want['glsl-shaders'] ?? '')) {
      patch['glsl-shaders'] = want['glsl-shaders'];
    }
    const ordered: Record<string, unknown> = {};
    if ('vf' in patch) ordered['vf'] = patch['vf'];
    for (const [k, v] of Object.entries(patch)) if (k !== 'vf') ordered[k] = v;

    let syncFailed = new Set<string>();
    if (Object.keys(ordered).length) {
      const pr = await this.mpv.applyProps(ordered);
      if (pr.failed.length) {
        syncFailed = new Set(pr.failed.map((f) => f.name));
        rlog('fx', `重算增强链失败：${pr.failed.map((f) => `${f.name}=${f.error}`).join(' / ')}`);
      } else {
        rlog('fx', `已按当前片源重算增强链（${effW}x${effH} · ${sFps.toFixed(1)}fps · ${dec.engine}）：${pr.applied.join(', ')}`);
      }
    }
    this.lastAppliedProps = { ...want };
    for (const k of syncFailed) delete this.lastAppliedProps[k];

    await this.applySmoothMotionTarget();
    this.armFxDropWatch(cur0.smoothMotion !== 'off' && !isHighFrameSource(sFps));
    this.pushFxToUi();
    if (cur0.fpsOsd) this.startFpsOsd(); else this.stopFpsOsd();
  }

  async applySmoothMotionTarget(): Promise<void> {
    try {
      if (!this.mpv.isReady()) return;
      const st = this.getSettings();
      /** 关补帧或走真插帧（RIFE / MVTools，video-sync=audio）时绝不覆盖 display-fps-override，避免扰乱 VSync 时钟 */
      if (st.smoothMotion === 'off' || (this.lastEngine && isRealInterpolation(this.lastEngine.engine))) {
        await this.mpv.applyProps({ 'display-fps-override': 0 });
        return;
      }
      let src = NaN;
      let disp = NaN;
      for (let i = 0; i < 10; i++) {
        if (!this.mpv.isReady()) return;
        const p = await this.mpv.readProps(['container-fps', 'display-fps']);
        const sv = p['container-fps'];
        const dv = p['display-fps'];
        src = typeof sv === 'number' ? sv : Number(sv);
        disp = typeof dv === 'number' ? dv : Number(dv);
        if (Number.isFinite(src) && src > 10 && Number.isFinite(disp) && disp > 10) break;
        await new Promise<void>((r) => setTimeout(r, 400));
      }
      const target = smoothMotionTargetFps(src, true, disp);
      rlog('fx', `补帧目标刷新率：片源 ${Number.isFinite(src) ? src.toFixed(2) : '?'}fps`
        + ` / 屏幕 ${Number.isFinite(disp) ? disp.toFixed(1) : '?'}Hz → ${target || '不覆盖（跟随真实刷新率）'}`);
      const a = await this.mpv.applyProps({ 'display-fps-override': target });
      if (a.failed.length) {
        rlog('fx', `目标刷新率写入失败：${a.failed.map((f) => `${f.name}=${f.error}`).join(' / ')}`);
      }
    } catch (e) {
      rlog('fx', `补帧目标刷新率设置异常：${(e as Error).message}`);
    }
  }

  /* ============================================================
     高丢帧自动熔断（修复旧版每轮覆写时间戳的死代码缺陷）
     ============================================================ */

  private stopFxDropWatch(): void {
    if (this.fxDropTimer) { clearInterval(this.fxDropTimer); this.fxDropTimer = null; }
    this.fxDropBase = null;
    this.fxDropBaseAt = 0;
    this.fxProgressAt = null;
    this.fxProgressWallAt = 0;
    this.fxAvSyncBadStreak = 0;
    this.fxLowFpsStreak = 0;
  }

  private armFxDropWatch(smoothOn: boolean): void {
    this.fxBreakerTripped = false;
    if (smoothOn) {
      this.fxDropBase = null;
      this.fxDropBaseAt = 0;
      this.fxProgressAt = null;
      this.fxProgressWallAt = 0;
      this.fxAvSyncBadStreak = 0;
      this.fxLowFpsStreak = 0;
      this.fxDropArmAt = Date.now();
      this.startFxDropWatch();
    } else {
      this.stopFxDropWatch();
    }
  }

  private startFxDropWatch(): void {
    if (this.fxDropTimer) return;
    if (process.env['STARBASE_NO_DROPWATCH'] === '1') return;
    const tick = async (): Promise<void> => {
      if (this.fxDropBusy) return;
      this.fxDropBusy = true;
      try {
        if (!this.mpv.isReady()) { this.stopFxDropWatch(); return; }
        const p = await this.mpv.readProps([
          'interpolation', 'frame-drop-count', 'container-fps', 'vf',
          'estimated-vf-fps', 'playback-time', 'avsync', 'pause', 'paused-for-cache', 'seeking',
        ]);
        const interpOn = p['interpolation'] === true || String(p['interpolation']) === 'true';
        const rawVf = p['vf'];
        const vfStr = typeof rawVf === 'string' ? rawVf : JSON.stringify(rawVf ?? '');
        const vfOn = !!vfStr && vfStr !== '""' && vfStr !== '[]' && vfStr !== 'null' && !/"error"/.test(vfStr);
        if (!interpOn && !vfOn) {
          this.fxDropBase = null;
          this.fxProgressAt = null;
          this.fxAvSyncBadStreak = 0;
          this.fxLowFpsStreak = 0;
          return;
        }
        /** 暂停 / 网络缓冲 / Seek 期间暂停统计并重置基线，防止误熔断 */
        const isPaused = p['pause'] === true || String(p['pause']) === 'true';
        const isCaching = p['paused-for-cache'] === true || String(p['paused-for-cache']) === 'true';
        const isSeeking = p['seeking'] === true || String(p['seeking']) === 'true';
        if (isPaused || isCaching || isSeeking) {
          this.fxDropBase = null;
          this.fxProgressAt = null;
          this.fxAvSyncBadStreak = 0;
          this.fxLowFpsStreak = 0;
          return;
        }

        const dropped = Number(p['frame-drop-count']);
        if (!Number.isFinite(dropped)) return;
        const now = Date.now();
        if (!this.fxDropArmAt || now - this.fxDropArmAt < 8000) {
          this.fxDropArmAt = this.fxDropArmAt || now;
          this.fxDropBase = null;
          this.fxProgressAt = null;
          this.fxAvSyncBadStreak = 0;
          this.fxLowFpsStreak = 0;
          return;
        }

        let presenting = true;
        try { presenting = this.stage.isMpvPresenting(); } catch { presenting = true; }

        /**
         * 1) 真实音画不同步检测（avsync 连续 ≥ 250ms 超过 3 秒）：
         * 在 video-sync=audio 下，VapourSynth 算力不足时音频仍以 1.0× 推进导致 playback-time 看似正常，
         * 旧版只看 frame-drop-count 会完全漏掉音画脱轨；此处直接盯住 avsync 及时降档保同步。
         */
        const avsync = Number(p['avsync']);
        if (presenting && Number.isFinite(avsync) && Math.abs(avsync) >= 0.25) {
          this.fxAvSyncBadStreak += 1;
          if (this.fxAvSyncBadStreak >= 3) {
            rlog('fx', `⚠ 持续音画不同步 avsync=${avsync.toFixed(3)}s（连续 ${this.fxAvSyncBadStreak}s）→ 触发补帧降档`);
            this.fxAvSyncBadStreak = 0;
            await this.enqueue(() => this.tripFxBreaker(FX_DROP_THRESHOLD));
            if (this.fxBreakerTripped) this.stopFxDropWatch();
            return;
          }
        } else {
          this.fxAvSyncBadStreak = 0;
        }

        /**
         * 2) 预热宽限（前 12s 内允许 estimated-vf-fps 爬坡），但超过 12s 仍持续跑不到目标 80%
         * （连续 6 秒）属于真实算力过载，不再无限跳过而是主动降档（修复旧版 < 0.92 永久跳过导致越卡越不熔断）。
         */
        const le = this.lastEngine;
        if (le && isRealInterpolation(le.engine) && le.targetFps > 0) {
          const outFps = Number(p['estimated-vf-fps']);
          if (now - this.fxDropArmAt < 12000 && (!Number.isFinite(outFps) || outFps < le.targetFps * 0.92)) {
            this.fxDropBase = null;
            this.fxProgressAt = null;
            return;
          }
          if (presenting && Number.isFinite(outFps) && outFps > 1 && outFps < le.targetFps * 0.80) {
            this.fxLowFpsStreak += 1;
            if (this.fxLowFpsStreak >= 6) {
              rlog('fx', `⚠ 补帧吞吐持续不足（${outFps.toFixed(1)}fps < 目标 ${le.targetFps}fps × 80%，连续 6s）→ 触发降档`);
              this.fxLowFpsStreak = 0;
              await this.enqueue(() => this.tripFxBreaker(FX_DROP_THRESHOLD));
              if (this.fxBreakerTripped) this.stopFxDropWatch();
              return;
            }
          } else {
            this.fxLowFpsStreak = 0;
          }
        }

        const tNow = Number(p['playback-time']);
        /** 窗口起点：只在首次建基线时记录 playback-time 锚点（绝不在每轮判断前覆写） */
        if (this.fxDropBase === null) {
          this.fxDropBase = dropped;
          this.fxDropBaseAt = now;
          if (Number.isFinite(tNow)) {
            this.fxProgressAt = tNow;
            this.fxProgressWallAt = now;
          }
          return;
        }
        if (now - this.fxDropBaseAt < FX_DROP_WINDOW_MS) return;

        const delta = dropped - this.fxDropBase;
        const prevProgressAt = this.fxProgressAt;
        const prevProgressWallAt = this.fxProgressWallAt;

        // 滚动到下一个 3 秒窗口
        this.fxDropBase = dropped;
        this.fxDropBaseAt = now;
        if (Number.isFinite(tNow)) {
          this.fxProgressAt = tNow;
          this.fxProgressWallAt = now;
        }

        if (delta >= FX_DROP_THRESHOLD) {
          const avDrifting = presenting && Number.isFinite(avsync) && Math.abs(avsync) >= 0.12;
          const realBehind = avDrifting || isRealDropOverload({
            nowMs: now,
            windowStartWallMs: prevProgressWallAt,
            windowStartPlaybackSec: prevProgressAt,
            currentPlaybackSec: tNow,
          });
          if (!realBehind) {
            rlog('fx', `3 秒新增丢帧 ${delta} 帧但播放进度正常（${Number.isFinite(tNow) ? tNow.toFixed(2) : '?'}s）→ 判定为呈现层假丢帧，不熔断`);
            return;
          }
          await this.enqueue(() => this.tripFxBreaker(delta));
          if (this.fxBreakerTripped) this.stopFxDropWatch();
        }
      } catch { /* 单轮失败不影响下一轮 */ } finally {
        this.fxDropBusy = false;
      }
    };
    this.fxDropTimer = setInterval(() => { void tick(); }, 1000);
    this.fxDropTimer.unref?.();
  }

  private async tripFxBreaker(dropped: number): Promise<void> {
    const cur = this.getSettings();
    const next = nextSmoothDowngrade(cur.smoothMotion);
    if (next === 'cinema2x') {
      rlog('fx', `⚠ 3 秒内新增丢帧 ${dropped} 帧 ≥ ${FX_DROP_THRESHOLD}：60 帧档负载过高 → 自动降为 2× 影院（48fps）`);
      try { this.fx?.set({ smoothMotion: 'cinema2x' }); } catch { /* */ }
      try { await this.applyFxProps({ smoothMotion: 'cinema2x' }); } catch { /* */ }
      this.sendToastError('当前画面负载较高，已自动从 60 帧降为 2× 影院（48fps），真补帧保留');
      this.pushFxToUi();
      this.pushMpvStateToMain();
      this.fxBreakerTripped = false;
      this.fxDropBase = null;
      this.fxDropBaseAt = 0;
      this.fxProgressAt = null;
      return;
    }
    if (next === 'adaptive') {
      rlog('fx', `⚠ 3 秒内新增丢帧 ${dropped} 帧 ≥ ${FX_DROP_THRESHOLD}：48fps 也撑不住 → 退轻量防抖`);
      try { this.fx?.set({ smoothMotion: 'adaptive', engine: 'gpu-smooth' }); } catch { /* */ }
      try { await this.applyFxProps({ smoothMotion: 'adaptive', engine: 'gpu-smooth' }); } catch { /* */ }
      this.sendToastError('当前片源补帧负载过高，已自动切换 GPU 防抖平滑（不再新增帧数）');
      this.pushFxToUi();
      this.pushMpvStateToMain();
      this.fxBreakerTripped = false;
      this.fxDropBase = null;
      this.fxDropBaseAt = 0;
      this.fxProgressAt = null;
      return;
    }
    if (next === null) {
      this.fxBreakerTripped = false;
      return;
    }
    if (this.fxBreakerTripped) return;
    this.fxBreakerTripped = true;
    rlog('fx', `⚠ 3 秒内新增丢帧 ${dropped} 帧 ≥ ${FX_DROP_THRESHOLD}（当前 ${cur.smoothMotion}），自动关闭补帧`);
    try { this.fx?.set({ smoothMotion: 'off' }); } catch { /* */ }
    try { await this.fastDisableSmooth(); } catch { /* */ }
    this.sendToastError(
      cur.smoothMotion === 'adaptive'
        ? '当前画面负载过高，防抖平滑也撑不住，已自动关闭补帧'
        : '当前高帧/4K 画面开启补帧负载过高，已自动关闭以恢复流畅',
    );
    this.pushFxToUi();
    this.pushMpvStateToMain();
  }

  /* ============================================================
     实时帧率与左上角 OSD
     ============================================================ */

  private async readFpsInfo(): Promise<FxFpsInfo> {
    const cur = this.getSettings();
    const p = this.mpv.isReady()
      ? await this.mpv.readProps(['container-fps', 'estimated-vf-fps', 'frame-drop-count', 'decoder-frame-drop-count', 'pause'])
      : {};
    const num = (v: unknown): number => {
      const n = typeof v === 'number' ? v : Number(v);
      return Number.isFinite(n) ? n : 0;
    };
    const sourceFps = num(p['container-fps']);
    const rawOut = p['estimated-vf-fps'];
    const outputFps = typeof rawOut === 'object' && rawOut !== null ? 0 : num(rawOut);
    const highFps = isHighFrameSource(sourceFps);
    let engine: FxEngineId = 'off';
    if (this.lastEngine && cur.smoothMotion !== 'off') engine = this.lastEngine.engine;
    else if (cur.smoothMotion !== 'off') {
      const hw = await detectGpu();
      engine = decideEngine({
        mode: cur.smoothMotion, prefer: cur.engine, tier: hw.tier,
        sourceFps, width: 0, height: 0, drops: this.fxDropBase === null ? 0 : Math.max(0, num(p['frame-drop-count']) - this.fxDropBase),
        hasRife: rifeRuntimeAvailable(), hasVs: mvtoolsRuntimeAvailable(),
      }).engine;
    }
    const engineLabel = engine === 'off' ? null : ENGINE_LABELS[engine];
    const delta = sourceFps > 0 && outputFps > 0 ? outputFps - sourceFps : 0;
    const realDelta = Math.abs(delta) >= 2 ? delta : 0;

    const nowMs = Date.now();
    const droppedTotal = num(p['frame-drop-count']);
    const paused = p['pause'] === true || String(p['pause']) === 'true';
    let dropsPerSec = 0;
    if (this.fpsDropSample && nowMs - this.fpsDropSample.at >= 400) {
      const dtSec = (nowMs - this.fpsDropSample.at) / 1000;
      dropsPerSec = Math.max(0, (droppedTotal - this.fpsDropSample.drops) / dtSec);
      this.fpsDropSample = { at: nowMs, drops: droppedTotal };
    } else if (!this.fpsDropSample) {
      this.fpsDropSample = { at: nowMs, drops: droppedTotal };
    }

    let presenting = true;
    try { presenting = this.stage.isMpvPresenting(); } catch { presenting = true; }
    const effectiveDropsPerSec = presenting ? dropsPerSec : 0;
    const realFps = !paused && outputFps > 0 ? Math.max(0, outputFps - effectiveDropsPerSec) : 0;
    const fxDropped = this.fxDropBase === null ? droppedTotal : Math.max(0, droppedTotal - this.fxDropBase);
    const effectiveDropped = presenting ? fxDropped : 0;
    const props = { ...p, 'real-fps': realFps, 'drops-per-sec': effectiveDropsPerSec, pause: paused, droppedFrames: effectiveDropped };

    return {
      sourceFps,
      outputFps,
      realFps,
      dropsPerSec,
      paused,
      deltaFrames: realDelta,
      realDeltaFrames: realFps > 0 && sourceFps > 0 ? Math.max(0, realFps - sourceFps) : 0,
      droppedFrames: effectiveDropped,
      decoderDropped: num(p['decoder-frame-drop-count']),
      engine,
      engineLabel,
      smoothMotion: isRealInterpolation(engine) && !highFps && realDelta > 0,
      lightMode: engine === 'gpu-smooth',
      smoothSkippedByHighFps: cur.smoothMotion !== 'off' && highFps,
      downgradeReason: this.lastEngine?.downgraded ? this.lastEngine.reason : '',
      text: describeFps(props, engineLabel, highFps, 'full', engine),
      compact: describeFps(props, engineLabel, highFps, 'compact', engine),
    };
  }

  private async readFpsInfoCached(): Promise<FxFpsInfo> {
    const now = Date.now();
    if (this.fpsCached && now - this.fpsCachedAt < 400) return this.fpsCached;
    if (this.fpsInflight) return this.fpsInflight;
    this.fpsInflight = (async () => {
      try {
        const r = await this.readFpsInfo();
        this.fpsCached = r;
        this.fpsCachedAt = Date.now();
        return r;
      } finally {
        this.fpsInflight = null;
      }
    })();
    return this.fpsInflight;
  }

  private stopFpsOsd(): void {
    if (this.osdTimer) { clearInterval(this.osdTimer); this.osdTimer = null; }
    if (this.mpv.isReady()) {
      void (async () => {
        try {
          await this.mpv.diagShowText('');
          await this.mpv.applyProps({ 'osd-msg1': '', 'osd-level': 0 });
        } catch { /* 已停播 */ }
      })();
    }
  }

  private startFpsOsd(): void {
    if (this.osdTimer) return;
    this.osdTimer = setInterval(() => {
      void (async () => {
        try {
          const cur = this.getSettings();
          if (!cur.fpsOsd || !this.mpv.isReady()) return;
          const info = await this.readFpsInfoCached();
          const text = info.compact || (info.sourceFps > 0 ? `${info.sourceFps.toFixed(0)} fps` : '');
          if (!text) return;
          await this.mpv.applyProps({ 'osd-msg1': text });
          await this.mpv.diagShowText(text);
        } catch { /* 播放停止时忽略 */ }
      })();
    }, 1000);
    this.osdTimer.unref?.();
  }
}
