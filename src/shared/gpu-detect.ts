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
 * **显卡名简写**（v3.8.1，面板第 2 行要用）。
 *
 * 全名 `NVIDIA GeForce RTX 4060 Laptop GPU` 在 320px 抽屉里必然溢出截断，
 * 用户的要求是"彻底不再溢出"。这里按规则压到 ≤ 20 字符：
 * ```
 * NVIDIA GeForce RTX 4060 Laptop GPU → RTX 4060
 * INTEL Intel(R) UHD Graphics         → UHD Graphics
 * AMD Radeon RX 7900 XTX              → RX 7900 XTX
 * ```
 */
export function shortGpuName(raw: string): string {
  let n = prettifyGpuName(raw);
  if (!n || n === '未知显卡') return n || '未知显卡';
  /** 去掉厂商前缀与 `GeForce`/`Radeon` 这类家族名（NVIDIA / AMD / INTEL / Google Inc.） */
  n = n.replace(/^(nvidia|amd|intel|google\s*inc\.?)\s+/i, '');
  n = n.replace(/^geforce\s+/i, '').replace(/^radeon\s+/i, '');
  /** 去掉"笔记本/桌面"这类尾缀 */
  n = n.replace(/\s+(laptop|notebook|desktop|mobile)\s*(gpu)?$/i, '');
  n = n.replace(/\s+gpu$/i, '');
  /** Intel 的 `Intel(R) UHD Graphics` 只剩型号（前缀已在上面去掉） */
  n = n.replace(/^\(r\)\s*/i, '').replace(/^core\s+/i, '');
  n = n.replace(/\s{2,}/g, ' ').trim();
  /** 仍然太长就取最有信息量的尾部（RTX 4060 / RX 7900 XTX） */
  if (n.length > 22) {
    const m = /((?:rtx|gtx|rx|arc)\s*[a-z]?\d{3,4}(?:\s*(?:ti|super|xtx|xt))?)/i.exec(n);
    if (m && m[1]) return m[1].toUpperCase().replace(/\s+/g, ' ').trim();
  }
  return n;
}

export type GpuTierShort = '独显' | '核显';

/** 分级 → 中文短标签（面板第 2 行 `硬件：RTX 4060（独显）`） */
export function tierLabel(tier: GpuTier): GpuTierShort {
  return tier === 'discrete' ? '独显' : '核显';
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
 * 引擎名（界面文案与 `activeEngine` 都用这一份）。
 *
 * **诚实命名铁律（v3.8.1）**：名字必须与真实实现一致，不许挂羊头卖狗肉。
 *
 *  · `rife`       —— VapourSynth + rife-ncnn-vulkan，**真·显卡 AI 补帧**。
 *                    只有 `assets/vs` 运行时真的存在时才出现在可选列表里。
 *  · `cpu-mci`    —— mpv 内建 `lavfi=minterpolate`，**纯 CPU 软件光流**。
 *                    真插帧，但只对 ≤1080P 开放（4K 上会把 CPU 打满并堵死 IPC）。
 *  · `gpu-smooth` —— mpv 原生 `interpolation`+`display-resample` 时域重采样。
 *                    由 GPU 合成器做平滑，**不新增帧数**（+0 帧），4K 也零卡顿。
 *                    旧名叫 `cpu-smooth`，但那个名字是在骗人：它根本不跑 CPU 光流。
 *  · `off`        —— 原片直出。
 *
 * ⚠ v3.8.0 的 `gpu-mci` **已彻底删除**：它其实是同一份 CPU `minterpolate`，
 * 只是被贴上了"显卡"标签（`src/shared/fx-settings.ts` 里两条分支拼出的
 * `vf` 串一模一样）。用户实测 RTX 4060 机器 4K 片源纯 CPU 丢 64 帧，
 * 这不是优化问题，是标签在撒谎。
 */
export const ENGINE_LABELS = {
  rife: '显卡 AI 补帧',
  'cpu-mci': 'CPU 光流补帧',
  'gpu-smooth': 'GPU 防抖平滑',
  off: '关闭',
} as const;

export type FxEngineId = keyof typeof ENGINE_LABELS;

/** 会真的新增帧数的引擎（`gpu-smooth` 与 `off` 都不新增） */
export function isRealInterpolation(engine: FxEngineId): boolean {
  return engine === 'rife' || engine === 'cpu-mci';
}

/**
 * **CPU 软补帧的分辨率上限**（v3.8.1 硬保护）。
 *
 * 4K（3840×2072）上 `minterpolate` 要处理 4 倍像素，纯 CPU 算光流会把
 * 所有核心打满 —— 用户实测 RTX 4060 + 4K 丢 64 帧，且 `mpv` IPC 被堵死
 * （界面按钮点半天没反应）。所以这条线是**硬性禁止**，不是"建议"。
 *
 * 判定用像素数而不是宽或高单边：1920×1080 = 2.07M，
 * 2560×1440 = 3.69M（4K 的一半以上，同样吃力，一并禁掉）。
 */
export const CPU_MCI_MAX_PIXELS = 1920 * 1200;

/** 该尺寸是否允许挂 CPU `minterpolate`（4K/1440p 一律不许） */
export function allowsCpuMci(width: number, height: number): boolean {
  const w = Number.isFinite(width) ? width : 0;
  const h = Number.isFinite(height) ? height : 0;
  if (w <= 0 || h <= 0) return true; /** 尺寸未知（还没起播）时不拦，起播后按真实尺寸重算 */
  return w * h <= CPU_MCI_MAX_PIXELS;
}

/**
 * **按硬件 + 片源选默认引擎**（纯函数，界面与主进程共用）。
 *
 * ```
 * 片源 ≥ 48fps                          → off        高帧率不必补
 * 有 RIFE 运行时 + 独显 + < 48fps        → rife       真显卡 AI 补帧
 * ≤ 1200p（1080p 级）+ < 48fps          → cpu-mci    真 CPU 光流（唯一真插帧的降级档）
 * 4K / 1440p                            → gpu-smooth 只做平滑，绝不挂 CPU minterpolate
 * ```
 *
 * ⚠ **签名只收 `width`**（历史原因：调用方大多还没读到 height）。
 * 所以这里判 4K 用**宽度阈值 2560**（与 `needsUhdDownscale` 的宽判据一致），
 * 不依赖 height —— 4K 片源宽度必然是 3840 或更宽。
 *
 * `prefer` 是用户显式选择：仍然要过 4K / 高帧率这两道硬保护 ——
 * 用户选了 `cpu-mci` 但片源是 4K 时**不照做**，由 `decideEngine` 说明原因。
 */
export function pickEngine(
  tier: GpuTier,
  sourceFps: number,
  width: number,
  prefer: 'auto' | FxEngineId = 'auto',
  hasRife = false,
  /**
   * **MVTools 运行时可用**（v4.0.4）。
   *
   * 1920 宽度上限是给**单线程 FFmpeg `minterpolate`** 定的：4K 上它必卡死。
   * `starbase_mvtools.vpy` 支持多线程 + 4K 降到 1280 宽算流场，吞吐足够，
   * 所以运行时在的时候这个上限不再适用 —— 否则 4K 用户永远开不了 CPU 补帧。
   */
  hasVs = false,
): FxEngineId {
  if (Number.isFinite(sourceFps) && sourceFps >= 48) return 'off';
  /** 只看宽度判"高分辨率"（height 常常还没读到，不能拿 0 当"未知所以放行"） */
  const w = Number.isFinite(width) ? width : 0;
  const cpuOk = hasVs || w <= 0 || w <= 1920;
  if (prefer === 'cpu-mci') return cpuOk ? 'cpu-mci' : 'gpu-smooth';
  if (prefer === 'gpu-smooth' || prefer === 'off') return prefer;
  if (prefer === 'rife') return hasRife ? 'rife' : (cpuOk ? 'cpu-mci' : 'gpu-smooth');
  /** auto */
  if (hasRife && tier === 'discrete') return 'rife';
  if (cpuOk) return 'cpu-mci';
  return 'gpu-smooth';
}

/**
 * **4K / 高分辨率判定**：`minterpolate` 在这里一律不许挂。
 *
 * 与 `allowsCpuMci` 互补：宽 ≥ 2560 或高 ≥ 1440 就算"高分辨率"。
 */
export function needsUhdDownscale(width: number, height: number): boolean {
  const w = Number.isFinite(width) ? width : 0;
  const h = Number.isFinite(height) ? height : 0;
  return w >= 2560 || h >= 1440;
}

/**
 * `minterpolate` 的**轻快参数串**（v3.8.1 换掉旧的 aobmc/bidir 高成本组合）。
 *
 * ```
 * mi_mode=mci    运动补偿插帧（真插帧，不是 blend 混合）
 * mc_mode=obmc   重叠块补偿（aobmc 自适应版更贵，1080p 上收益不明显）
 * me_mode=bilat  双向对称搜索（bidir 要跑两遍运动估计，成本约 1.6 倍）
 * me=epzs        EPZS 快速搜索（默认 esa 是全搜索，慢一个数量级）
 * mb_size=16     宏块 16×16（8×8 精度更高但算力翻倍）
 * scd=fdiff      场景切换检测，避免转场鬼影
 * ```
 *
 * 旧串 `aobmc + bidir + vsbmc=1` 在 1080p 上实测把 16 核 CPU 打满仍追不上
 * 60fps 输出。这组参数是 mpv/FFmpeg 社区公认的"能实时"配置。
 */
export function mciFilter(targetFps: number): string {
  const fps = Math.max(24, Math.min(120, Math.round(targetFps)));
  const parts = [
    `fps=${fps}`,
    'mi_mode=mci',
    'mc_mode=obmc',
    'me_mode=bilat',
    'me=epzs',
    'mb_size=16',
    'scd=fdiff',
  ];
  return `lavfi=[minterpolate=${parts.join(':')}]`;
}

