/**
 * **显卡采集层**（v3.8.0，零外网、零 PowerShell、零外部进程）。
 *
 * 纯分级逻辑全部在 `shared/gpu-detect.ts`（可离线单测）；
 * 这里只负责把 Electron 原生 `app.getGPUInfo('complete')` 的结果喂给它。
 *
 * 为什么不用 PowerShell / wmic：`src/` 里有一条长期守卫
 * （`tests/` 断言零 `powershell` 调用），而且 exec 外部进程在沙箱
 * / 精简系统上会静默失败 —— 原生 API 才可靠。
 */
import { app } from 'electron';
import { cpus } from 'node:os';
import {
  adaptersFromGpuInfo,
  classifyGpus,
  type GpuAdapterInfo,
  type GpuTier,
} from '../../shared/gpu-detect';

export interface GpuSnapshot {
  readonly tier: GpuTier;
  readonly gpuName: string;
  readonly cpuCores: number;
  readonly adapters: readonly GpuAdapterInfo[];
}

/**
 * **缓存**：`getGPUInfo('complete')` 首次调用要等 Chromium 把 D3D
 * 适配器枚举完（实测 30~200ms，冷启动可能更久），而增强面板会频繁读。
 * 检测结果一次定终身（不插拔显卡），缓存到底。
 */
let cached: GpuSnapshot | null = null;
let inflight: Promise<GpuSnapshot> | null = null;

function fallback(): GpuSnapshot {
  return {
    tier: 'integrated',
    gpuName: '未知显卡',
    cpuCores: Math.max(1, cpus().length),
    adapters: [],
  };
}

/**
 * 检测本机显卡（幂等、可并发调用）。
 *
 * **失败一律退化成 `integrated`**：宁可少开重负载，也不能在未知硬件上
 * 默认开真补帧把用户的机器拖垮。
 */
export async function detectGpu(): Promise<GpuSnapshot> {
  if (cached) return cached;
  if (inflight) return inflight;

  inflight = (async (): Promise<GpuSnapshot> => {
    const cores = Math.max(1, cpus().length);
    let info: unknown = null;
    try {
      info = await app.getGPUInfo('complete');
    } catch {
      info = null;
    }
    const adapters = adaptersFromGpuInfo(info);
    const { tier, gpuName } = classifyGpus(adapters);
    const snap: GpuSnapshot = { tier, gpuName, cpuCores: cores, adapters };
    cached = snap;
    return snap;
  })();

  try {
    return await inflight;
  } catch {
    const f = fallback();
    cached = f;
    return f;
  } finally {
    inflight = null;
  }
}

/** 同步读缓存（还没检测过时返回保守默认，绝不阻塞界面） */
export function gpuSnapshotSync(): GpuSnapshot {
  return cached ?? fallback();
}

/** 测试用：清缓存 */
export function resetGpuCache(): void {
  cached = null;
  inflight = null;
}
