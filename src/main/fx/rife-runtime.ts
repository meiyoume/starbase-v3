/**
 * **VapourSynth / RIFE / MVTools / GLSL 运行时管理器**。
 *
 * 统一收拢原先散落在 `main.ts` 与 `ipc.ts` 两处的目录探测、独显 Vulkan 识别、
 * `.vpy` 模板落位与 `rife-config.json` 读写逻辑：
 *  - 热路径全部使用异步 `fs/promises`（消除主线程同步 `copyFileSync`/`writeFileSync` 阻塞）；
 *  - `ensureRifeReady` 内置单飞互斥，防止并发写坏脚本或配置；
 *  - `detectRifeGpuId` 防 `error`/`close` 双触发；
 *  - `resolveShaderDir` 修复负缓存失效。
 */
import { app } from 'electron';
import { existsSync, readdirSync } from 'node:fs';
import { copyFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { rlog } from '../log/runtime-log';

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

export interface RifeConfigData {
  fps?: number;
  srcFps?: number;
  gpuId?: number;
}

/** 从 `[0 Intel(R) UHD Graphics] queueC=…` 设备表里挑独显下标 */
export function pickDiscreteGpuId(text: string): number {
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

function candidateVsDirs(): string[] {
  const root = app.getAppPath();
  return [
    join(process.resourcesPath ?? '', 'vs'),
    join(root, 'assets', 'vs'),
    join(root, '..', 'assets', 'vs'),
  ];
}

function hasVsCoreIn(d: string): boolean {
  const pkg = join('python', 'Lib', 'site-packages', 'vapoursynth');
  return existsSync(join(d, 'VSScript.dll'))
    || existsSync(join(d, 'python', 'VSScript.dll'))
    || existsSync(join(d, pkg, 'VSScript.dll'));
}

function hasRifeModelIn(d: string): boolean {
  const md = join(d, 'models');
  if (existsSync(md)) {
    try {
      for (const name of readdirSync(md)) {
        if (existsSync(join(md, name, 'flownet.bin')) && existsSync(join(md, name, 'flownet.param'))) return true;
      }
    } catch { /* ignore */ }
  }
  return existsSync(join(d, 'rife-v4.6'))
    || existsSync(join(d, 'rife-v4.25'))
    || existsSync(join(d, 'rife-v4'));
}

/** 解析 VapourSynth + RIFE 运行时目录 */
export function resolveVsDir(): string | null {
  return candidateVsDirs().find((d) => {
    try { return !!d && hasVsCoreIn(d); } catch { return false; }
  }) ?? null;
}

/** 喂给 mpv 的 VS 环境变量 */
export function vsExtraEnv(): Record<string, string> | undefined {
  const dir = resolveVsDir();
  if (!dir) return undefined;
  const py = join(dir, 'python');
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

let rifeCache: boolean | undefined;
let mvtCache: boolean | undefined;
let shaderDirCache: string | null | undefined;

export function mvtoolsRuntimeAvailable(): boolean {
  if (mvtCache !== undefined) return mvtCache;
  if (process.env['STARBASE_NO_MVTOOLS'] === '1') { mvtCache = false; return false; }
  mvtCache = candidateVsDirs().some((d) => {
    try {
      if (!hasVsCoreIn(d)) return false;
      return existsSync(join(d, 'plugins', 'libmvtools.dll')) || existsSync(join(d, 'libmvtools.dll'));
    } catch { return false; }
  });
  return mvtCache;
}

export function rifeRuntimeAvailable(): boolean {
  if (rifeCache !== undefined) return rifeCache;
  rifeCache = candidateVsDirs().some((d) => {
    try {
      if (!hasVsCoreIn(d)) return false;
      const hasPlugin = existsSync(join(d, 'RIFE.dll'))
        || existsSync(join(d, 'rife.dll'))
        || existsSync(join(d, 'librife.dll'));
      return hasPlugin && hasRifeModelIn(d);
    } catch { return false; }
  });
  return rifeCache;
}

/** 着色器目录（修复负缓存失效：使用 `!== undefined` 判缓存） */
export function resolveShaderDir(): string | null {
  if (shaderDirCache !== undefined) return shaderDirCache;
  const root = app.getAppPath();
  const cands = [
    join(process.resourcesPath ?? '', 'shaders'),
    join(root, 'assets', 'shaders'),
    join(root, '..', 'assets', 'shaders'),
  ];
  shaderDirCache = cands.find((c) => c && existsSync(c)) ?? null;
  return shaderDirCache;
}

let rifeGpuId: number | null = null;
let rifeGpuProbe: Promise<number> | null = null;
let configWriteChain: Promise<void> = Promise.resolve();
let scriptsPreparedDir = '';

async function readRifeCfgAsync(workDir: string): Promise<RifeConfigData> {
  try {
    const raw = await readFile(join(workDir, 'rife-config.json'), 'utf8');
    return JSON.parse(raw) as RifeConfigData;
  } catch {
    return {};
  }
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 6)}.tmp`;
  await writeFile(tmp, JSON.stringify(data), 'utf8');
  await rename(tmp, filePath);
}

/** 异步落位 .vpy 模板（每个会话仅在首次或目录缺失时拷贝，避免每次切档阻塞主线程） */
async function prepareRifeScriptsAsync(workDir: string, force = false): Promise<void> {
  const dir = resolveVsDir();
  if (!dir) return;
  const from = join(dir, 'starbase_rife.vpy');
  if (!existsSync(from)) return;
  if (!force && scriptsPreparedDir === workDir && existsSync(join(workDir, 'starbase_rife_60.vpy'))) return;
  try {
    await mkdir(workDir, { recursive: true });
    const copies: Promise<void>[] = [
      copyFile(from, join(workDir, 'starbase_rife.vpy')),
      ...[48, 50, 60].map((fps) => copyFile(from, join(workDir, `starbase_rife_${fps}.vpy`))),
    ];
    const mvFrom = join(dir, 'starbase_mvtools.vpy');
    if (existsSync(mvFrom)) {
      copies.push(
        copyFile(mvFrom, join(workDir, 'starbase_mvtools.vpy')),
        ...[48, 50, 60].map((fps) => copyFile(mvFrom, join(workDir, `starbase_mvtools_${fps}.vpy`))),
      );
    }
    await Promise.all(copies);
    scriptsPreparedDir = workDir;
  } catch (e) {
    rlog('fx', `准备 VS 脚本失败：${e instanceof Error ? e.message : String(e)}`);
  }
}

/** 串行异步写 rife-config.json 与按帧率命名的 .vpy 副本 */
export function writeRifeConfigAsync(targetFps: number, srcFps?: number, gpuId?: number): Promise<void> {
  const vsDir = resolveVsDir();
  if (!vsDir) return Promise.resolve();
  const run = configWriteChain.then(async () => {
    try {
      const workDir = join(app.getPath('userData'), 'mpv');
      await mkdir(workDir, { recursive: true });
      const fps = Math.round(targetFps) || 0;
      const old = await readRifeCfgAsync(workDir);
      const gpu = gpuId ?? rifeGpuId ?? old.gpuId ?? -1;
      const cfg = {
        fps: targetFps > 0 ? fps : (old.fps ?? 0),
        srcFps: typeof srcFps === 'number' && Number.isFinite(srcFps) && srcFps > 0 ? srcFps : 0,
        gpuId: gpu,
      };
      await atomicWriteJson(join(workDir, 'rife-config.json'), cfg);
      if (fps > 0) {
        const named = join(workDir, `starbase_rife_${fps}.vpy`);
        const rifeSrc = join(vsDir, 'starbase_rife.vpy');
        if (existsSync(rifeSrc)) {
          await copyFile(rifeSrc, named);
        } else if (!existsSync(named)) {
          rlog('fx', `RIFE 脚本缺失：既无 ${rifeSrc} 也无 ${named}，本轮不挂 vapoursynth`);
        }
        const mvSrc = join(vsDir, 'starbase_mvtools.vpy');
        const mvNamed = join(workDir, `starbase_mvtools_${fps}.vpy`);
        if (existsSync(mvSrc)) await copyFile(mvSrc, mvNamed);
      }
    } catch (e) {
      rlog('fx', `写入 rife-config.json 失败：${e instanceof Error ? e.message : String(e)}`);
    }
  });
  configWriteChain = run.catch(() => undefined);
  return run;
}

/** 独显 Vulkan 设备探测（单飞 + 防 error/close 双触发） */
export function detectRifeGpuId(): Promise<number> {
  if (rifeGpuId !== null) return Promise.resolve(rifeGpuId);
  if (rifeGpuProbe) return rifeGpuProbe;
  rifeGpuProbe = (async (): Promise<number> => {
    const dir = resolveVsDir();
    const py = dir ? join(dir, 'python', 'python.exe') : '';
    const dll = dir ? join(dir, 'RIFE.dll') : '';
    if (!py || !dll || !existsSync(py) || !existsSync(dll)) {
      rifeGpuId = -1;
      return -1;
    }
    try {
      const workDir = join(app.getPath('userData'), 'mpv');
      await mkdir(workDir, { recursive: true });
      const probe = join(workDir, 'rife-gpu-probe.py');
      await writeFile(probe, RIFE_GPU_PROBE_SRC, 'utf8');
      const id = await new Promise<number>((done) => {
        let settled = false;
        const finish = (v: number): void => {
          if (settled) return;
          settled = true;
          clearTimeout(kill);
          done(v);
        };
        let buf = '';
        const child = spawn(py, ['-I', probe, dll], {
          cwd: dir!, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, ...(vsExtraEnv() ?? {}) },
        });
        const kill = setTimeout(() => { try { child.kill(); } catch { /* */ } finish(-1); }, 20_000);
        child.stdout?.setEncoding('utf8'); child.stdout?.on('data', (c: string) => { buf += c; });
        child.stderr?.setEncoding('utf8'); child.stderr?.on('data', (c: string) => { buf += c; });
        child.on('error', () => finish(-1));
        child.on('close', () => finish(pickDiscreteGpuId(buf)));
      });
      rifeGpuId = id;
      rlog('main', `RIFE 独显探测 → gpu_id=${id}`);
      if (id >= 0) await writeRifeConfigAsync(0, undefined, id);
      return id;
    } catch {
      rifeGpuId = -1;
      return -1;
    }
  })();
  return rifeGpuProbe;
}

let ensureInflight: Promise<number> | null = null;

/**
 * RIFE 运行时就绪（严格懒加载 + 并发互斥 + 异步落盘）。
 */
export async function ensureRifeReady(targetFps = 0, srcFps?: number): Promise<number> {
  const workDir = join(app.getPath('userData'), 'mpv');
  if (!ensureInflight) {
    ensureInflight = (async () => {
      let persisted = -1;
      try { persisted = Number((await readRifeCfgAsync(workDir)).gpuId ?? -1); } catch { /* */ }
      if (Number.isFinite(persisted) && persisted >= 0) rifeGpuId = persisted;
      await prepareRifeScriptsAsync(workDir, true);
      if (persisted < 0) {
        try {
          const id = await detectRifeGpuId();
          rlog('main', `首次补帧的独显探测完成 → gpu_id=${id}（已持久化，以后不再探）`);
        } catch { /* 探测失败交给 ncnn 默认设备 */ }
      }
      let gpu = -1;
      try { gpu = Number((await readRifeCfgAsync(workDir)).gpuId ?? -1); } catch { /* */ }
      if (!Number.isFinite(gpu) || gpu < 0) gpu = rifeGpuId ?? -1;
      return gpu;
    })().finally(() => { ensureInflight = null; });
  }
  const gpu = await ensureInflight;
  if (targetFps > 0 || srcFps) {
    await writeRifeConfigAsync(targetFps, srcFps, gpu >= 0 ? gpu : undefined);
  }
  rlog('main', `RIFE gpu_id=${gpu}（fps=${targetFps || 'auto'} srcFps=${srcFps ?? '?'} 落盘=${join(workDir, 'rife-config.json')}）`);
  return gpu;
}
