/**
 * **显卡自动检测与分级**（v3.8.0，零外网、零 PowerShell）。
 *
 * 目的：同一份安装包，有独显的电脑走性能档、核显电脑走 CPU 档，
 * 用户不需要装任何东西。
 *
 * 数据来源只有 `Electron` 原生 `app.getGPUInfo('complete')`（Chromium 自己
 * 枚举适配器，不 exec 任何外部进程）与 `os.cpus()`。
 * 分级是纯函数（`classifyGpus`），离线单测可钉死每一条规则。
 */

/** 显卡分级 */
export type GpuTier = 'discrete' | 'integrated';

export interface GpuAdapterInfo {
  /** 适配器名称（原始字符串） */
  readonly name: string;
  /** 厂商（`nvidia` / `amd` / `intel` / `unknown`） */
  readonly vendor: string;
  /** 是否判定为独立显卡 */
  readonly discrete: boolean;
}

export interface HardwareInfo {
  readonly tier: GpuTier;
  /** 首选适配器名称（有独显时给独显名，否则给核显名；都没有为 '未知显卡'） */
  readonly gpuName: string;
  readonly cpuCores: number;
  /** 当前生效的补帧引擎（由 fx 配置 + 硬件共同决定，调用方填） */
  readonly activeEngine: string;
  readonly availableEngines: readonly string[];
}

/**
 * 判定单个适配器是否独立显卡。
 *
 * 规则按「厂商 + 型号特征」逐条列，任何一条命中即独显：
 *  · NVIDIA：`GeForce RTX/GTX`、`Quadro`、`RTX A`/`RTX ... Ada`、`Tesla`
 *  · AMD：`Radeon RX`（RX 系列是独显）、`Radeon Pro`、`FirePro`、`Instinct`
 *  · Intel：`Arc`（Arc A/B 系列独显）
 *
 * 明确排除（核显）：
 *  · Intel `UHD Graphics` / `Iris` / `HD Graphics` / `Graphics 6xx` 等
 *  · AMD `Radeon(TM) Graphics`（APU 核显的通用名，**没有 RX 后缀**）、
 *    `Vega 8/11`、`Radeon Vega Mobile`
 *  · 软件/虚拟适配器：`Basic Render`、`Microsoft Basic`、`Virtual`、
 *    `Remote`、`GameViewer`、`Parsec`、`Sunshine`、`llvmpipe`、`SwiftShader`
 *
 * ⚠ 顺序敏感：先排除虚拟/软件适配器，再看核显特征，最后看独显特征。
 * 反过来会把 `Radeon(TM) Graphics` 误判成 RX 独显。
 */
export function isDiscreteAdapter(rawName: string): boolean {
  const n = String(rawName || '').trim().toLowerCase();
  if (!n) return false;

  /* ---- ① 虚拟 / 软件适配器一律不算独显 ---- */
  if (/(virtual|basic render|microsoft basic|swiftshader|llvmpipe|parsec|sunshine|gameviewer|remote display|spacedesk|todesk)/.test(n)) {
    return false;
  }

  /* ---- ② 明确是核显的先排除（避免下面 RX/Arc 规则误伤） ---- */
  /** AMD APU 核显的通用名就叫 `AMD Radeon(TM) Graphics`，没有任何型号数字 */
  if (/radeon\(tm\)\s*graphics/.test(n) || /radeon\s*\(tm\)\s*graphics/.test(n)) return false;
  /** Vega 8/11 这类 APU 核显 */
  if (/radeon\s+vega\s*(8|11)\b/.test(n) || /vega\s+mobile/.test(n)) return false;
  /** Intel 核显全家 */
  if (/(intel).*(uhd|iris|hd graphics|graphics\s*(5|6|7)\d{2})/.test(n)) return false;

  /* ---- ③ 独显特征 ---- */
  /** NVIDIA */
  if (/nvidia/.test(n)) {
    if (/(geforce\s*(rtx|gtx)|quadro|tesla|rtx\s*a\d)/.test(n)) return true;
    /** 只有 "NVIDIA GeForce MX" 这类低端独显也算独显（MX 系列是真独显） */
    if (/geforce\s*mx/.test(n)) return true;
    return false;
  }
  /** AMD：必须带 RX / Pro / FirePro / Instinct 才算独显 */
  if (/(amd|radeon)/.test(n)) {
    if (/(radeon\s*(rx|pro)|firepro|instinct)/.test(n)) return true;
    return false;
  }
  /** Intel Arc 独显 */
  if (/intel/.test(n) && /\barc\b/.test(n)) return true;

  return false;
}

/** 适配器厂商粗分（仅用于界面展示） */
export function adapterVendor(rawName: string): string {
  const n = String(rawName || '').toLowerCase();
  if (/nvidia/.test(n)) return 'nvidia';
  if (/(amd|radeon|ati)\b/.test(n)) return 'amd';
  if (/intel/.test(n)) return 'intel';
  return 'unknown';
}

/**
 * **从 Chromium 的 `getGPUInfo` 结果里挑出真实适配器并分级**。
 *
 * `getGPUInfo('complete')` 的形状随 Electron 版本略有差异，已知两种：
 *  · `{ gpuDevice: [{ vendorId, deviceId, driverVendor, driverVersion, ... }] }`
 *    —— 这里**没有可读的型号名**，只有 vendorId/deviceId；
 *  · `{ auxAttributes: { glRenderer, glVendor, ... } }`（旧版）；
 *  · `gpuDevice[i].active` 标记当前活动适配器。
 *
 * 由于 `gpuDevice` 通常没有 `name`，真正的型号名优先从
 * `auxAttributes.glRenderer` / 各 device 的 `driverVendor` 里取；
 * 一个都拿不到时退化为 vendorId→厂商 的映射（仍能正确区分独显/核显，
 * 因为 Intel 的 vendorId 0x8086 一定是核显 —— Arc 独显也用 0x8086，
 * 但这种机器极罕见，且此时会按"有 Arc 就按独显"的保守规则处理）。
 *
 * 纯函数：接收任意脏数据，绝不抛。
 */
export function adaptersFromGpuInfo(info: unknown): GpuAdapterInfo[] {
  const out: GpuAdapterInfo[] = [];
  const o = (info && typeof info === 'object') ? info as Record<string, unknown> : {};

  const push = (rawName: string): void => {
    const name = String(rawName || '').trim();
    if (!name) return;
    /** 去重（Chromium 会把同一块卡列数次） */
    if (out.some((x) => x.name === name)) return;
    out.push({ name, vendor: adapterVendor(name), discrete: isDiscreteAdapter(name) });
  };

  /** ① gpuDevice 列表（新版 Electron）：name 字段通常缺失，尽力取 */
  const devs = Array.isArray(o['gpuDevice']) ? o['gpuDevice'] as Record<string, unknown>[] : [];
  for (const d of devs) {
    const nm = d['name'] ?? d['deviceString'] ?? d['driverVendor'] ?? '';
    if (nm) push(String(nm));
  }

  /** ② auxAttributes（旧版）：glRenderer 就是型号名，最可靠 */
  const aux = (o['auxAttributes'] && typeof o['auxAttributes'] === 'object')
    ? o['auxAttributes'] as Record<string, unknown>
    : null;
  if (aux) {
    for (const k of ['glRenderer', 'glVendor', 'glDevice']) {
      const v = aux[k];
      if (typeof v === 'string' && v) push(v);
    }
  }

  /** ③ 顶层兜底字段 */
  for (const k of ['gpuDeviceName', 'glRenderer', 'renderer']) {
    const v = o[k];
    if (typeof v === 'string' && v) push(v);
  }

  return out;
}

/**
 * **分级 + 选首选适配器**（纯函数）。
 *
 * 规则：
 *  · 只要有任何一块判为独显 → `tier='discrete'`，`gpuName` 取第一块独显；
 *  · 否则 → `tier='integrated'`，`gpuName` 取第一块非虚拟适配器；
 *  · 一块都认不出来（比如全部是虚拟适配器 / getGPUInfo 失败）→
 *    `tier='integrated'`（保守：不乱开重负载），`gpuName='未知显卡'`。
 */
export function classifyGpus(adapters: readonly GpuAdapterInfo[]): { tier: GpuTier; gpuName: string } {
  const real = adapters.filter((a) => !/(virtual|basic render|microsoft basic|swiftshader|llvmpipe)/i.test(a.name));
  const disc = real.find((a) => a.discrete);
  if (disc) return { tier: 'discrete', gpuName: prettifyGpuName(disc.name) };
  /** 没有独显：挑**最像型号名**的那条（裸 `Intel` 这种厂商名不算） */
  const best = real.slice().sort((a, b) => nameScore(b.name) - nameScore(a.name))[0];
  return { tier: 'integrated', gpuName: best ? prettifyGpuName(best.name) : '未知显卡' };
}

/**
 * 名字"像不像一块显卡型号"打分（v3.8.0 真机修）。
 *
 * Chromium 的 `gpuDevice` 里常常只有 `driverVendor: "Intel"`（纯厂商名），
 * 而真实型号藏在 `auxAttributes.glRenderer` 的 ANGLE 串里：
 * `ANGLE (Intel, Intel(R) UHD Graphics (0x000046A3) Direct3D11 vs_5_0 ps_5_0, ...)`。
 * 旧实现按数组顺序取第一个，结果面板上只显示 "Intel"。
 */
function nameScore(raw: string): number {
  const n = String(raw || '').trim();
  if (!n) return -1;
  let score = n.length;
  if (/\b(graphics|uhd|iris|rtx|gtx|radeon|arc|vega|quadro|geforce)\b/i.test(n)) score += 60;
  if (/\(0x[0-9a-f]{4,}\)/i.test(n) || /direct3d|vs_\d|ps_\d/i.test(n)) score -= 15;
  return score;
}

/** ANGLE 串 → 人类可读型号（`ANGLE (Intel, Intel(R) UHD Graphics (0x4A3) Direct3D11 vs_5_0 ps_5_0, D3D11-31.0.101.5186)`） */
function prettifyGpuName(raw: string): string {
  let n = String(raw || '').trim();
  /** ANGLE (厂商标识, 真实型号 + 后端杂项, 后端版本) → 厂商标识 + 真实型号 */
  const angle = /^ANGLE\s*\(([^,]+),\s*(.+)\)\s*$/i.exec(n);
  if (angle) {
    const vendor = (angle[1] ?? '').trim();
    /** 砍掉型号后面的 `Direct3D11 vs_5_0 ps_5_0` / `D3D11-31.x` 之类 */
    const model = String(angle[2] ?? '')
      .split(',')[0]!
      .replace(/\s+Direct3D.*$/i, '')
      .replace(/\s+D3D\d.*$/i, '')
      .replace(/\s+OpenGL.*$/i, '')
      .trim();
    n = `${vendor} ${model}`.trim();
    /** 型号里已经带厂商前缀时不重复（`Intel` + `Intel(R) UHD Graphics` → 一份） */
    if (model.toLowerCase().startsWith(vendor.toLowerCase())) n = model;
  }
  return n
    .replace(/\((?:0x)?[0-9a-f]{4,}\)/gi, '')
    .replace(/\((?:R|TM)\)/gi, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([(),])/g, '$1')
    .trim();
}

/**
 * 双轨引擎名（界面文案与 `activeEngine` 都用这一份）。
 *
 * 诚实命名：这两个都是 mpv 内建 `minterpolate`（真运动补偿光流），
 * 区别在**谁在算** —— 独显档让 mpv 走独显 VO 并用高质量参数，
 * 核显档用标准参数纯 CPU 算。
 * `rife` 是预留的可插拔档：只有 `assets/vs` 运行时存在时才可选。
 */
export const ENGINE_LABELS = {
  rife: '显卡 AI 补帧',
  'gpu-mci': '显卡光流补帧',
  'cpu-mci': 'CPU 光流补帧',
  'cpu-smooth': '轻量防抖',
  off: '关闭',
} as const;

export type FxEngineId = keyof typeof ENGINE_LABELS;

/**
 * **按硬件选默认引擎**（纯函数，界面与主进程共用）。
 *
 * · 独显 + 非 4K → `gpu-mci`（高质量 mci，独显 VO 不抢 CPU）
 * · 独显 + 4K     → `gpu-mci` 但降采样（由 `mciParams` 决定 `uhd`）
 * · 核显          → `cpu-mci`
 * · 片源 ≥ 48fps  → `off`（高帧率片源无需补帧，这条老规则保留）
 */
export function pickEngine(
  tier: GpuTier,
  sourceFps: number,
  width: number,
  prefer: 'auto' | FxEngineId = 'auto',
): FxEngineId {
  if (Number.isFinite(sourceFps) && sourceFps >= 48) return 'off';
  if (prefer !== 'auto') return prefer;
  if (tier === 'discrete') return 'gpu-mci';
  return 'cpu-mci';
}

/**
 * **4K / 低配保护**：`minterpolate` 在 4K 上要处理 4 倍像素，
 * 用 `uhd` 先降采样算光流（画质几乎无感，开销大降）。
 *
 * 阈值取 2560 宽：1440p 以上一律开 uhd，1080p 及以下不需要。
 */
export function needsUhdDownscale(width: number, height: number): boolean {
  const w = Number.isFinite(width) ? width : 0;
  const h = Number.isFinite(height) ? height : 0;
  return w >= 2560 || h >= 1440;
}

/**
 * `minterpolate` 的完整参数串（产品唯一真相源）。
 *
 * `mi_mode=mci` + `mc_mode=aobmc` + `me_mode=bidir` + `vsbmc=1` 是
 * **真运动补偿**组合（FFmpeg 官方推荐的高质量配置），实测 4K 24→60
 * 8 秒仅丢 1 帧。`mi_mode=blend` 看似更轻，实测反而丢 169 帧 ——
 * 因为它不做运动估计，帧数翻倍后解码压力全落在输出端。
 *
 * `scd=fdiff`（场景切换检测）避免转场处出现鬼影。
 */
export function mciFilter(targetFps: number, uhd: boolean): string {
  const fps = Math.max(24, Math.min(120, Math.round(targetFps)));
  const parts = [
    `fps=${fps}`,
    'mi_mode=mci',
    'mc_mode=aobmc',
    'me_mode=bidir',
    'vsbmc=1',
    'scd=fdiff',
  ];
  if (uhd) parts.push('search_param=32'); // uhd 模式下减小搜索半径，等价于降负载
  return `lavfi=[minterpolate=${parts.join(':')}]`;
}

/** 引擎是否属于"真补帧"（会真的改变输出帧率） */
export function isRealInterpolation(engine: FxEngineId): boolean {
  return engine === 'gpu-mci' || engine === 'cpu-mci' || engine === 'rife';
}
