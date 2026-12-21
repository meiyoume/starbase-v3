/**
 * **CPU 补帧运行时（VapourSynth + MVTools）能力探测**（v4.6.7）。
 *
 * v4.6.7 起产品只保留**纯 CPU 多核补帧**一条链路：
 *  · 显卡 AI 补帧（RIFE）、GLSL 着色器、锐化/超分/去色带/色彩风格/HDR 映射全部移除；
 *  · 这里只剩三件事：找 VS 运行时目录、判断 `libmvtools.dll` 是否在位、
 *    把目标帧率与片源帧率写进 `mvtools-config.json`。
 *
 * **绝不再 spawn `python.exe` 探测 GPU**：旧版为此在启动候选路径上起解释器，
 * 实测冻结主线程数秒且毫无收益（产品已无 GPU 引擎可选）。
 */
import { app } from 'electron';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { rlog } from '../log/runtime-log';

export interface MvtoolsConfigData {
  fps?: number;
  srcFps?: number;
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

/**
 * **四件套齐全才算补帧可用**（v4.6.9）：`python312.dll` + `VSScript.dll` +
 * `libmvtools.dll` + `starbase_mvtools.vpy`。缺任何一件都挂不上 `vapoursynth`，
 * 宁可整段补帧关闭，也绝不拖死正常播放。
 */
function missingRuntimeFiles(d: string): string[] {
  const missing: string[] = [];
  if (!existsSync(join(d, 'python', 'python312.dll'))) missing.push('python312.dll');
  if (!hasVsCoreIn(d)) missing.push('VSScript.dll');
  if (!existsSync(join(d, 'plugins', 'libmvtools.dll')) && !existsSync(join(d, 'libmvtools.dll'))) {
    missing.push('libmvtools.dll');
  }
  if (!existsSync(join(d, 'starbase_mvtools.vpy'))) missing.push('starbase_mvtools.vpy');
  return missing;
}

/** 解析 VapourSynth 运行时目录（只认核心 DLL，不再看模型目录） */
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

let mvtCache: boolean | undefined;

/** `libmvtools.dll` + VS 核心同时在位才算 CPU 补帧可用 */
export function mvtoolsRuntimeAvailable(): boolean {
  if (mvtCache !== undefined) return mvtCache;
  if (process.env['STARBASE_NO_MVTOOLS'] === '1') { mvtCache = false; return false; }
  let firstMissing: string[] = [];
  mvtCache = false;
  for (const d of candidateVsDirs()) {
    try {
      const missing = missingRuntimeFiles(d);
      if (missing.length) { if (!firstMissing.length) firstMissing = missing; continue; }
      mvtCache = true;
      break;
    } catch { /* 目录不可读，视作不可用 */ }
  }
  if (!mvtCache) {
    rlog('fx', `CPU 补帧运行时不完整，补帧已停用（缺少：${firstMissing.join('、') || '未知'}）`);
  }
  return mvtCache;
}

let configWriteChain: Promise<void> = Promise.resolve();
let scriptsPreparedDir = '';

async function readCfgAsync(workDir: string): Promise<MvtoolsConfigData> {
  try {
    const raw = await readFile(join(workDir, 'mvtools-config.json'), 'utf8');
    return JSON.parse(raw) as MvtoolsConfigData;
  } catch {
    return {};
  }
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 6)}.tmp`;
  await writeFile(tmp, JSON.stringify(data), 'utf8');
  await rename(tmp, filePath);
}

/** 异步落位 `.vpy` 模板（按目标帧率命名，mpv 才会重建滤镜链） */
async function prepareScriptsAsync(workDir: string, force = false): Promise<void> {
  const dir = resolveVsDir();
  if (!dir) return;
  const from = join(dir, 'starbase_mvtools.vpy');
  if (!existsSync(from)) return;
  if (!force && scriptsPreparedDir === workDir && existsSync(join(workDir, 'starbase_mvtools_60.vpy'))) return;
  try {
    await mkdir(workDir, { recursive: true });
    await Promise.all([
      copyFile(from, join(workDir, 'starbase_mvtools.vpy')),
      ...[48, 50, 60].map((fps) => copyFile(from, join(workDir, `starbase_mvtools_${fps}.vpy`))),
    ]);
    scriptsPreparedDir = workDir;
  } catch (e) {
    rlog('fx', `准备 MVTools 脚本失败：${e instanceof Error ? e.message : String(e)}`);
  }
}

/** 串行异步写 `mvtools-config.json` 与按帧率命名的 `.vpy` 副本 */
export function writeMvtoolsConfigAsync(targetFps: number, srcFps?: number): Promise<void> {
  const vsDir = resolveVsDir();
  if (!vsDir) return Promise.resolve();
  const run = configWriteChain.then(async () => {
    try {
      const workDir = join(app.getPath('userData'), 'mpv');
      await mkdir(workDir, { recursive: true });
      const fps = Math.round(targetFps) || 0;
      const old = await readCfgAsync(workDir);
      const cfg: MvtoolsConfigData = {
        fps: targetFps > 0 ? fps : (old.fps ?? 0),
        srcFps: typeof srcFps === 'number' && Number.isFinite(srcFps) && srcFps > 0 ? srcFps : 0,
      };
      await atomicWriteJson(join(workDir, 'mvtools-config.json'), cfg);
      if (fps > 0) {
        const named = join(workDir, `starbase_mvtools_${fps}.vpy`);
        const src = join(vsDir, 'starbase_mvtools.vpy');
        if (existsSync(src)) await copyFile(src, named);
        else if (!existsSync(named)) {
          rlog('fx', `MVTools 脚本缺失：既无 ${src} 也无 ${named}，本轮不挂 vapoursynth`);
        }
      }
    } catch (e) {
      rlog('fx', `写入 mvtools-config.json 失败：${e instanceof Error ? e.message : String(e)}`);
    }
  });
  configWriteChain = run.catch(() => undefined);
  return run;
}

let ensureInflight: Promise<void> | null = null;

/**
 * CPU 补帧运行时就绪（严格懒加载 + 并发互斥 + 异步落盘）。
 *
 * 只做本地文件校验与脚本落位 —— **不 spawn 任何子进程**。
 */
export async function ensureMvtoolsReady(targetFps = 0, srcFps?: number): Promise<void> {
  const workDir = join(app.getPath('userData'), 'mpv');
  if (!ensureInflight) {
    ensureInflight = (async () => {
      await prepareScriptsAsync(workDir, true);
    })().finally(() => { ensureInflight = null; });
  }
  await ensureInflight;
  if (targetFps > 0 || srcFps) await writeMvtoolsConfigAsync(targetFps, srcFps);
}
