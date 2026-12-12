/**
 * **v3.8.0 单测**：显卡检测分级 + 双轨引擎路由 + 真实帧率文案 +
 * 着色器列表 + 4 档目标帧率 + 旧配置兼容 + `src/` 零 PowerShell 守卫。
 *
 * 这些断言钉的是"用户点一下到底会发生什么"：
 *  · 有独显的机器不能选到 CPU 引擎；
 *  · 无独显的机器不能选到显卡引擎（会把 4K 拖死）；
 *  · `+X 帧` 只能来自 `estimated-vf-fps - container-fps`，差 < 2 必须报 +0；
 *  · 关 shader 必须真的清空 `glsl-shaders`（不能省略 —— 省略=保持原值）。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  adaptersFromGpuInfo, adapterVendor, classifyGpus, isDiscreteAdapter,
  isRealInterpolation, mciFilter, needsUhdDownscale, pickEngine,
  ENGINE_LABELS,
} from '../src/shared/gpu-detect';
import {
  asEngine, asSmoothMode, decideEngine, describeFps, DROP_BUDGET,
  fxToProps, isHighFrameSource, nextSmoothDowngrade, normalizeFx,
  shaderFilesFor, SMOOTH_MOTION_LABELS, targetFpsFor, vfFor,
} from '../src/shared/fx-settings';
import { COLOR_STYLE_PARAMS, DEFAULT_FX_SETTINGS, SHARPEN_VALUE } from '../src/shared/types';

const ROOT = join(__dirname, '..');
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8');

/* ============================================================
   ① 显卡分级
   ============================================================ */

describe('显卡自动检测与分级（v3.8.0）', () => {
  it('NVIDIA 桌面/移动独显全部判为 discrete', () => {
    for (const n of [
      'NVIDIA GeForce RTX 4060 Laptop GPU',
      'NVIDIA GeForce RTX 4090',
      'NVIDIA GeForce GTX 1650',
      'NVIDIA GeForce MX450',
      'NVIDIA Quadro RTX 5000',
      'NVIDIA RTX A2000',
    ]) {
      expect(isDiscreteAdapter(n), n).toBe(true);
    }
  });

  it('AMD RX 独显判为 discrete，APU 核显不判', () => {
    expect(isDiscreteAdapter('AMD Radeon RX 7900 XTX')).toBe(true);
    expect(isDiscreteAdapter('AMD Radeon RX 6600M')).toBe(true);
    expect(isDiscreteAdapter('AMD Radeon Pro W6800')).toBe(true);
    /** APU 核显：通用名没有 RX 后缀 */
    expect(isDiscreteAdapter('AMD Radeon(TM) Graphics')).toBe(false);
    expect(isDiscreteAdapter('AMD Radeon Vega 8')).toBe(false);
    expect(isDiscreteAdapter('AMD Radeon Graphics')).toBe(false);
  });

  it('Intel 核显全部不判独显，Arc 独显判', () => {
    for (const n of [
      'Intel(R) UHD Graphics',
      'Intel(R) Iris(R) Xe Graphics',
      'Intel(R) HD Graphics 630',
    ]) {
      expect(isDiscreteAdapter(n), n).toBe(false);
    }
    expect(isDiscreteAdapter('Intel(R) Arc(TM) A770 Graphics')).toBe(true);
  });

  it('虚拟/软件适配器绝不算独显（GameViewer 这类远程桌面常驻组件）', () => {
    for (const n of [
      'GameViewer Virtual Display Adapter',
      'Microsoft Basic Render Driver',
      'Google SwiftShader',
      'Parsec Virtual Display',
      'llvmpipe (LLVM 15.0.7, 256 bits)',
    ]) {
      expect(isDiscreteAdapter(n), n).toBe(false);
    }
  });

  it('classifyGpus 优先选独显；全是核显时如实报核显', () => {
    const mixed = [
      { name: 'Intel(R) UHD Graphics', vendor: 'intel', discrete: false },
      { name: 'NVIDIA GeForce RTX 4060 Laptop GPU', vendor: 'nvidia', discrete: true },
    ];
    const r1 = classifyGpus(mixed);
    expect(r1.tier).toBe('discrete');
    expect(r1.gpuName).toContain('RTX 4060');

    const igpuOnly = [{ name: 'Intel(R) UHD Graphics', vendor: 'intel', discrete: false }];
    const r2 = classifyGpus(igpuOnly);
    expect(r2.tier).toBe('integrated');
    expect(r2.gpuName).toContain('UHD');

    /** 一块都认不出来 → 保守按核显 */
    const none = classifyGpus([]);
    expect(none.tier).toBe('integrated');
    expect(none.gpuName).toBe('未知显卡');
  });

  it('裸厂商名（"Intel"）不会盖住真实型号（v3.8.0 真机修）', () => {
    /** Chromium 真机返回的顺序：gpuDevice 只有 driverVendor="Intel"，型号在 ANGLE 串里 */
    const real = [
      { name: 'Intel', vendor: 'intel', discrete: false },
      { name: 'ANGLE (Intel, Intel(R) UHD Graphics (0x000046A3) Direct3D11 vs_5_0 ps_5_0, D3D11-31.0.101.5186)', vendor: 'intel', discrete: false },
    ];
    const r = classifyGpus(real);
    expect(r.tier).toBe('integrated');
    expect(r.gpuName).toContain('UHD Graphics');
    expect(r.gpuName).not.toBe('Intel');
    /** ANGLE 包装与 device id 不该出现在界面文案里 */
    expect(r.gpuName).not.toContain('ANGLE');
    expect(r.gpuName).not.toContain('0x000046A3');
  });

  it('adaptersFromGpuInfo 能吃 Chromium 的两种形状，且对脏数据不抛', () => {
    const v1 = adaptersFromGpuInfo({
      gpuDevice: [{ driverVendor: 'NVIDIA' }, { driverVendor: 'Intel' }],
      auxAttributes: { glRenderer: 'NVIDIA GeForce RTX 4060 Laptop GPU' },
    });
    expect(v1.some((a) => a.discrete)).toBe(true);
    expect(v1.some((a) => a.vendor === 'nvidia')).toBe(true);

    const v2 = adaptersFromGpuInfo({ auxAttributes: { glRenderer: 'Intel(R) UHD Graphics' } });
    expect(v2[0].discrete).toBe(false);

    /** 脏数据一律不抛 */
    expect(() => adaptersFromGpuInfo(null)).not.toThrow();
    expect(() => adaptersFromGpuInfo('nonsense')).not.toThrow();
    expect(adaptersFromGpuInfo(null)).toEqual([]);
    expect(adaptersFromGpuInfo({ gpuDevice: 'not-an-array' })).toEqual([]);
  });

  it('adapterVendor 粗分正确', () => {
    expect(adapterVendor('NVIDIA GeForce RTX 4060')).toBe('nvidia');
    expect(adapterVendor('AMD Radeon RX 7900')).toBe('amd');
    expect(adapterVendor('Intel(R) UHD Graphics')).toBe('intel');
    expect(adapterVendor('???')).toBe('unknown');
  });

  it('**src/ 里零 PowerShell / 零 wmic 调用**（长期守卫）', () => {
    /**
     * ⚠ 只看**真实调用**，不看注释里提到 "零 PowerShell" 的说明文字 ——
     * `native-window.ts` 的注释正是在解释"为什么不再用 PowerShell"，
     * 按字符串匹配会把它误判成违规（第一版就踩了这个假红）。
     *
     * 真实调用的形态：`exec('powershell`、`spawn('powershell`、
     * `execFile('wmic`、`'powershell.exe'` 作为命令参数。
     */
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        const st = statSync(p);
        if (st.isDirectory()) { walk(p); continue; }
        if (!/\.(ts|tsx)$/.test(name)) continue;
        const src = readFileSync(p, 'utf8');
        if (/(exec|execSync|spawn|spawnSync|execFile|execFileSync)\s*\(\s*['"`]powershell/i.test(src)) {
          offenders.push(p.replace(ROOT, '').replace(/\\/g, '/') + ' [powershell]');
        }
        if (/(exec|execSync|spawn|spawnSync|execFile|execFileSync)\s*\(\s*['"`]wmic/i.test(src)) {
          offenders.push(p.replace(ROOT, '').replace(/\\/g, '/') + ' [wmic]');
        }
      }
    };
    walk(join(ROOT, 'src'));
    expect(offenders).toEqual([]);
  });

  it('gpu-info 与 gpu-detect 都不引入 child_process（纯原生 API）', () => {
    for (const f of ['src/main/stage/gpu-info.ts', 'src/shared/gpu-detect.ts']) {
      const src = read(f);
      expect(src, f).not.toMatch(/from 'node:child_process'/);
      expect(src, f).not.toMatch(/require\('child_process'\)/);
    }
  });

  it('**src/ 里零 HWND_TOPMOST 硬塞**（长期守卫）', () => {
    const bad: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        const st = statSync(p);
        if (st.isDirectory()) { walk(p); continue; }
        if (!/\.(ts|tsx)$/.test(name)) continue;
        const src = readFileSync(p, 'utf8');
        /** 允许 `-topmost` 这种"确保不是 topmost"的防御写法，但禁止真把窗口设成 topmost */
        if (/HWND_TOPMOST\s*\)/.test(src) && !/!==\s*HWND_TOPMOST/.test(src)) {
          bad.push(p.replace(ROOT, '').replace(/\\/g, '/'));
        }
      }
    };
    walk(join(ROOT, 'src'));
    expect(bad).toEqual([]);
  });

  it('**静默验收下绝不摆位/显示任何窗口**（抢焦点红线，长期守卫）', () => {
    const w = readFileSync(join(ROOT, 'src', 'main', 'win32', 'native-window.ts'), 'utf8');
    /** ① placeWindow 在 HIDE_WINDOWS 下直接返回，连 SetWindowPos 都不调 */
    const at = w.indexOf('export function placeWindow');
    const body = w.slice(at, at + 3000);
    expect(body).toContain('if (HIDE_WINDOWS) return getVisibleBounds(hwnd) ?? null;');
    /** ② SWP_SHOWWINDOW 必须被 HIDE_WINDOWS 抑制 */
    expect(body).toMatch(/opts\.show === false \|\| HIDE_WINDOWS \? 0 : SWP_SHOWWINDOW/);
    /** ③ setWindowVisible 在静默下恒为隐藏 */
    expect(w).toContain('visible && !HIDE_WINDOWS ? SW_SHOWNOACTIVATE : SW_HIDE');
    /** ④ mpv 建窗就用 --window-minimized=yes（唯一真正不进前台的开关） */
    const mpv = readFileSync(join(ROOT, 'src', 'main', 'stage', 'mpv-engine.ts'), 'utf8');
    const gAt = mpv.indexOf('private geometryArgs()');
    const gBody = mpv.slice(gAt, gAt + 3000);
    expect(gBody).toContain("hidden ? '--window-minimized=yes' : '--window-minimized=no'");
  });
});

/* ============================================================
   ② 双轨引擎路由
   ============================================================ */

describe('双轨补帧引擎自动路由（v3.8.0）', () => {
  it('有独显 → 自动选显卡光流；无独显 → 自动选 CPU 光流', () => {
    /** 签名：pickEngine(tier, sourceFps, width, prefer?) */
    expect(pickEngine('discrete', 24, 1920)).toBe('gpu-mci');
    expect(pickEngine('integrated', 24, 1920)).toBe('cpu-mci');
  });

  it('片源已 ≥48fps → 一律 off（不做任何补帧）', () => {
    expect(pickEngine('discrete', 60, 3840)).toBe('off');
    expect(pickEngine('integrated', 50, 1920)).toBe('off');
    expect(isHighFrameSource(48)).toBe(true);
    expect(isHighFrameSource(47.9)).toBe(false);
  });

  it('用户手动指定引擎时优先于自动（用于对比测试）', () => {
    expect(pickEngine('discrete', 24, 1920, 'cpu-mci')).toBe('cpu-mci');
    expect(pickEngine('integrated', 24, 1920, 'gpu-mci')).toBe('gpu-mci');
  });

  it('4K 判定阈值：≥2560 宽或 ≥1440 高（uhd 降采样）', () => {
    expect(needsUhdDownscale(3840, 2160)).toBe(true);
    expect(needsUhdDownscale(2560, 1440)).toBe(true);
    expect(needsUhdDownscale(1920, 1080)).toBe(false);
    expect(needsUhdDownscale(1280, 720)).toBe(false);
  });

  it('mciFilter 用真运动补偿参数（不是 blend），uhd 时收窄搜索半径', () => {
    const f = mciFilter(60, false);
    expect(f).toContain('mi_mode=mci');
    expect(f).toContain('mc_mode=aobmc');
    expect(f).toContain('me_mode=bidir');
    expect(f).toContain('vsbmc=1');
    expect(f).toContain('fps=60');
    expect(f).not.toContain('mi_mode=blend');
    /** 真机实测 blend 在 4K 24→60 丢 169 帧，必须在代码层面就排除 */
    expect(mciFilter(60, true)).toContain('search_param=32');
  });

  it('4 档目标帧率：2×影院 → 源×2，60帧 → 60，adaptive/off → 0（非真补帧）', () => {
    expect(targetFpsFor('cinema2x', 24)).toBe(48);
    expect(targetFpsFor('fps60', 24)).toBe(60);
    expect(targetFpsFor('adaptive', 24)).toBe(0);
    expect(targetFpsFor('off', 24)).toBe(0);
    /** 源帧率未知时的合理默认 */
    expect(targetFpsFor('cinema2x', 0)).toBe(48);
    expect(targetFpsFor('fps60', 0)).toBe(60);
    /** 不把 30fps 拉到 90（限制 3 倍） */
    expect(targetFpsFor('fps60', 20)).toBe(60);
  });

  it('decideEngine：4K + 核显 + 60帧 → 降为 2× 影院并标记降级', () => {
    const d = decideEngine({
      mode: 'fps60', prefer: 'auto', tier: 'integrated',
      sourceFps: 24, width: 3840, height: 2160, drops: 0,
    });
    expect(d.engine).toBe('cpu-mci');
    expect(d.targetFps).toBe(48);
    expect(d.downgraded).toBe(true);
    expect(d.reason).toContain('4K');
    expect(d.reason).toContain('无独显');
  });

  it('decideEngine：丢帧超标 → 退轻量防抖（cpu-smooth，+0 帧）', () => {
    const d = decideEngine({
      mode: 'fps60', prefer: 'auto', tier: 'discrete',
      sourceFps: 24, width: 1920, height: 1080, drops: DROP_BUDGET + 1,
    });
    expect(d.engine).toBe('cpu-smooth');
    expect(d.targetFps).toBe(0);
    expect(d.downgraded).toBe(true);
    expect(d.reason).toContain('丢');
  });

  it('decideEngine：adaptive + 4K + 核显 → 直接轻量（不做真补帧）', () => {
    const d = decideEngine({
      mode: 'adaptive', prefer: 'auto', tier: 'integrated',
      sourceFps: 24, width: 3840, height: 2160, drops: 0,
    });
    expect(d.engine).toBe('cpu-smooth');
    expect(d.targetFps).toBe(0);
    expect(d.downgraded).toBe(true);
  });

  it('decideEngine：偏好吃效时 off 档不做任何事', () => {
    const d = decideEngine({
      mode: 'off', prefer: 'gpu-mci', tier: 'discrete',
      sourceFps: 24, width: 1920, height: 1080, drops: 0,
    });
    expect(d.engine).toBe('off');
    expect(d.targetFps).toBe(0);
    expect(d.downgraded).toBe(false);
  });

  it('isRealInterpolation 只对真补帧引擎为 true', () => {
    expect(isRealInterpolation('gpu-mci')).toBe(true);
    expect(isRealInterpolation('cpu-mci')).toBe(true);
    expect(isRealInterpolation('rife')).toBe(true);
    expect(isRealInterpolation('cpu-smooth')).toBe(false);
    expect(isRealInterpolation('off')).toBe(false);
  });

  it('ENGINE_LABELS 里没有"AI"字样的引擎不许冒充 GPU AI（诚实命名）', () => {
    expect(ENGINE_LABELS['cpu-mci']).toContain('CPU');
    expect(ENGINE_LABELS['gpu-mci']).not.toContain('AI');
    expect(ENGINE_LABELS.rife).toContain('AI');
    expect(ENGINE_LABELS['cpu-smooth']).toContain('轻量');
  });
});

/* ============================================================
   ③ 真实帧率文案（+X 帧）
   ============================================================ */

describe('真实帧率与 +X 帧文案（v3.8.0）', () => {
  it('补帧关闭：原片 → 输出（+0 帧 · 未补帧）· 丢帧 N', () => {
    const t = describeFps({ 'container-fps': 24, 'estimated-vf-fps': 24.02, 'frame-drop-count': 0 }, null);
    expect(t).toContain('原片 24.0 fps');
    expect(t).toContain('输出 24.0 fps');
    expect(t).toContain('+0 帧');
    expect(t).toContain('未补帧');
    expect(t).toContain('丢帧 0');
  });

  it('真补帧：原片 24 → 补帧 60（+35.8 帧 · CPU 光流）· 丢帧 1', () => {
    const t = describeFps(
      { 'container-fps': 24.17, 'estimated-vf-fps': 60, 'frame-drop-count': 1 },
      'CPU 光流',
    );
    expect(t).toContain('原片 24.2 fps');
    expect(t).toContain('补帧 60.0 fps');
    expect(t).toContain('+35.8 帧');
    expect(t).toContain('CPU 光流');
    expect(t).toContain('丢帧 1');
  });

  it('**绝不拿显示器刷新率充数**（旧 bug：把 display-fps 165 说成"显示 165 fps"）', () => {
    const t = describeFps(
      { 'container-fps': 24, 'estimated-vf-fps': 24, 'display-fps': 165, 'frame-drop-count': 0 },
      null,
    );
    expect(t).not.toContain('165');
    expect(t).toContain('+0 帧');
  });

  it('轻量模式：+0 帧 · 轻量模式（如实说没插帧）', () => {
    const t = describeFps(
      { 'container-fps': 24, 'estimated-vf-fps': 24, 'frame-drop-count': 0 },
      '轻量防抖',
    );
    expect(t).toContain('平滑抗抖动');
    expect(t).toContain('+0 帧');
    expect(t).toContain('轻量防抖');
  });

  it('高帧率片源：已是高帧率，无需补帧', () => {
    const t = describeFps({ 'container-fps': 60, 'estimated-vf-fps': 60, 'frame-drop-count': 0 }, null, true);
    expect(t).toContain('原片 60.0 fps');
    expect(t).toContain('已是高帧率');
    expect(t).not.toContain('补帧 60');
  });

  it('compact 布局给左上角 OSD：`24 → 60 fps (+36 · CPU 光流)`', () => {
    const t = describeFps(
      { 'container-fps': 24, 'estimated-vf-fps': 60, 'frame-drop-count': 0 },
      'CPU 光流', false, 'compact',
    );
    expect(t).toBe('24 → 60 fps (+36 · CPU 光流)');
  });

  it('compact 布局在未补帧时不编造增量', () => {
    const t = describeFps({ 'container-fps': 24, 'estimated-vf-fps': 24 }, null, false, 'compact');
    expect(t).toBe('24 fps (+0)');
  });

  it('缺数据时不编造（绝不出现 NaN / undefined）', () => {
    for (const p of [{}, { 'container-fps': 0 }, { 'estimated-vf-fps': 0 }]) {
      const t = describeFps(p, null);
      expect(t).not.toContain('NaN');
      expect(t).not.toContain('undefined');
    }
  });
});

/* ============================================================
   ④ GLSL 着色器
   ============================================================ */

describe('GLSL 着色器列表与打包（v3.8.0）', () => {
  const base = DEFAULT_FX_SETTINGS;

  it('锐化三档各挂对应的 CAS shader', () => {
    expect(shaderFilesFor({ ...base, sharpen: 'light' })).toEqual(['cas-light.glsl']);
    expect(shaderFilesFor({ ...base, sharpen: 'standard' })).toEqual(['cas-std.glsl']);
    expect(shaderFilesFor({ ...base, sharpen: 'strong' })).toEqual(['cas-strong.glsl']);
    expect(shaderFilesFor({ ...base, sharpen: 'off' })).toEqual([]);
  });

  it('影院暖色挂 warm-cinema.glsl；超分影院/极致挂 clarity-upscale.glsl', () => {
    expect(shaderFilesFor({ ...base, colorStyle: 'warm' })).toEqual(['warm-cinema.glsl']);
    expect(shaderFilesFor({ ...base, scaleQuality: 'cinema' })).toEqual(['clarity-upscale.glsl']);
    expect(shaderFilesFor({ ...base, scaleQuality: 'extreme' })).toEqual(['clarity-upscale.glsl']);
    expect(shaderFilesFor({ ...base, scaleQuality: 'eco' })).toEqual([]);
  });

  it('三者叠加时顺序是 锐化 → 暖色 → 通透', () => {
    expect(shaderFilesFor({ ...base, sharpen: 'strong', colorStyle: 'warm', scaleQuality: 'extreme' }))
      .toEqual(['cas-strong.glsl', 'warm-cinema.glsl', 'clarity-upscale.glsl']);
  });

  it('关掉所有增强时 `glsl-shaders` 必须**显式清空**（不能省略 = 保持原值）', () => {
    const props = fxToProps({ ...base }, 24, 'off', 0, { width: 1920, height: 1080 }, 'C:/app/assets/shaders');
    expect(props).toHaveProperty('glsl-shaders');
    expect(props['glsl-shaders']).toBe('');
  });

  it('挂 shader 时路径是绝对前缀 + 文件名（mpv 要求完整路径）', () => {
    const props = fxToProps(
      { ...base, sharpen: 'strong' },
      24, 'off', 0, { width: 1920, height: 1080 }, 'C:/app/assets/shaders',
    );
    expect(String(props['glsl-shaders'])).toBe('C:/app/assets/shaders/cas-strong.glsl');
  });

  it('shaderDir 为 null 时不下发 glsl-shaders（避免指向空路径）', () => {
    const props = fxToProps({ ...base, sharpen: 'strong' }, 24, 'off', 0, { width: 1920, height: 1080 }, null);
    expect(props['glsl-shaders']).toBeUndefined();
  });

  it('全部 shader 文件真实存在，且带 mpv 必需的指令头', () => {
    const dir = join(ROOT, 'assets', 'shaders');
    const files = readdirSync(dir).filter((f) => f.endsWith('.glsl'));
    expect(files.sort()).toEqual([
      'cas-light.glsl', 'cas-std.glsl', 'cas-strong.glsl',
      'clarity-upscale.glsl', 'warm-cinema.glsl',
    ]);
    for (const f of files) {
      const src = readFileSync(join(dir, f), 'utf8');
      expect(src, f).toContain('//!HOOK');
      expect(src, f).toContain('//!BIND HOOKED');
      expect(src, f).toContain('//!DESC');
      expect(src, f).toContain('vec4 hook()');
    }
  });

  it('色彩/通透挂 OUTPUT（MAIN 是线性光，色温增益会被抵消 —— 实测 R−B 变化 0.00）', () => {
    const warm = read('assets/shaders/warm-cinema.glsl');
    const clarity = read('assets/shaders/clarity-upscale.glsl');
    expect(warm).toContain('//!HOOK OUTPUT');
    expect(clarity).toContain('//!HOOK OUTPUT');
    /** 锐化需要原始细节，留在 MAIN */
    expect(read('assets/shaders/cas-strong.glsl')).toContain('//!HOOK MAIN');
  });

  it('CAS 三档强度递增 0.35 → 0.65 → 0.95', () => {
    const s = (f: string): number => Number(/CAS_STRENGTH = ([0-9.]+)/.exec(read(`assets/shaders/${f}`))![1]);
    expect(s('cas-light.glsl')).toBe(0.35);
    expect(s('cas-std.glsl')).toBe(0.65);
    expect(s('cas-strong.glsl')).toBe(0.95);
    expect(s('cas-light.glsl')).toBeLessThan(s('cas-std.glsl'));
    expect(s('cas-std.glsl')).toBeLessThan(s('cas-strong.glsl'));
  });

  it('warm 的 R 增益 > 1 且 B 增益 < 1（真色温偏移，不是简单 tint）', () => {
    const src = read('assets/shaders/warm-cinema.glsl');
    const g = /vec3\(([0-9.]+),\s*([0-9.]+),\s*([0-9.]+)\)/.exec(src)!;
    expect(Number(g[1])).toBeGreaterThan(1);
    expect(Number(g[3])).toBeLessThan(1);
  });
});

/* ============================================================
   ⑤ 色彩梯度 + 4 档 + 旧配置兼容
   ============================================================ */

describe('色彩风格梯度拉大（v3.8.0）', () => {
  it('vivid 用 9/20/4（旧值 4/10 肉眼看不出来）', () => {
    expect(COLOR_STYLE_PARAMS.vivid).toEqual({ contrast: 9, saturation: 20, gamma: 4 });
  });

  it('warm 用 5/8/-2', () => {
    expect(COLOR_STYLE_PARAMS.warm).toEqual({ contrast: 5, saturation: 8, gamma: -2 });
  });

  it('natural 全部为 0（真原色）', () => {
    expect(COLOR_STYLE_PARAMS.natural).toEqual({ contrast: 0, saturation: 0, gamma: 0 });
  });

  it('rios 三档梯度严格拉开（任何两档单看一项都不相等）', () => {
    const { natural, vivid, warm } = COLOR_STYLE_PARAMS;
    expect(vivid.saturation - warm.saturation).toBeGreaterThan(8);
    expect(vivid.contrast - warm.contrast).toBeGreaterThan(2);
    expect(warm.gamma - natural.gamma).toBeLessThan(0);
  });

  it('fxToProps 真的下发 gamma（旧版只有 contrast/saturation）', () => {
    const p = fxToProps({ ...DEFAULT_FX_SETTINGS, colorStyle: 'vivid' });
    expect(p['gamma']).toBe(4);
    expect(p['contrast']).toBe(9);
    expect(p['saturation']).toBe(20);
  });
});

describe('4 档目标帧率与旧配置兼容（v3.8.0）', () => {
  it('四档中文名就是目标帧率（不再是模糊的柔和/标准/强力）', () => {
    expect(SMOOTH_MOTION_LABELS.off).toBe('关闭');
    expect(SMOOTH_MOTION_LABELS.cinema2x).toBe('2× 影院');
    expect(SMOOTH_MOTION_LABELS.fps60).toBe('60 帧');
    expect(SMOOTH_MOTION_LABELS.adaptive).toBe('流畅自适应');
    /** 旧名一个都不许留 */
    const all = Object.values(SMOOTH_MOTION_LABELS).join(',');
    expect(all).not.toContain('柔和');
    expect(all).not.toContain('强力');
  });

  it('旧档位逐个映射到最接近的新档（不重置用户配置）', () => {
    expect(asSmoothMode('on')).toBe('cinema2x');
    expect(asSmoothMode('light')).toBe('cinema2x');
    expect(asSmoothMode('standard')).toBe('fps60');
    expect(asSmoothMode('smooth')).toBe('adaptive');
    /** 新值原样保留 */
    expect(asSmoothMode('cinema2x')).toBe('cinema2x');
    expect(asSmoothMode('fps60')).toBe('fps60');
    expect(asSmoothMode('adaptive')).toBe('adaptive');
    expect(asSmoothMode('off')).toBe('off');
    /** 脏数据回落默认 */
    expect(asSmoothMode('garbage')).toBe(DEFAULT_FX_SETTINGS.smoothMotion);
    expect(asSmoothMode(42)).toBe(DEFAULT_FX_SETTINGS.smoothMotion);
  });

  it('引擎偏好规整', () => {
    for (const e of ['auto', 'rife', 'gpu-mci', 'cpu-mci', 'cpu-smooth'] as const) {
      expect(asEngine(e)).toBe(e);
    }
    expect(asEngine('bogus')).toBe('auto');
    expect(asEngine(null)).toBe('auto');
  });

  it('normalizeFx 带出 engine 与 fpsOsd 两个新字段', () => {
    const fx = normalizeFx({ smoothMotion: 'fps60', engine: 'cpu-mci', fpsOsd: true });
    expect(fx.smoothMotion).toBe('fps60');
    expect(fx.engine).toBe('cpu-mci');
    expect(fx.fpsOsd).toBe(true);
  });

  it('熔断降档链：60帧 → 2×影院 → 自适应 → 关闭（逐级，不跳级）', () => {
    expect(nextSmoothDowngrade('fps60')).toBe('cinema2x');
    expect(nextSmoothDowngrade('cinema2x')).toBe('adaptive');
    expect(nextSmoothDowngrade('adaptive')).toBe('off');
    expect(nextSmoothDowngrade('off')).toBeNull();
  });
});

/* ============================================================
   ⑥ vf 属性拼装（真补帧入口）
   ============================================================ */

describe('vf 属性拼装（v3.8.0 真补帧入口）', () => {
  it('真补帧引擎且目标帧率有效 → 下发 lavfi minterpolate', () => {
    const vf = vfFor('cpu-mci', 60, 1920, 1080);
    expect(vf).toContain('lavfi=[minterpolate=');
    expect(vf).toContain('fps=60');
  });

  it('轻量/关闭引擎 → null（由 interpolation 那条链路负责）', () => {
    expect(vfFor('cpu-smooth', 60, 1920, 1080)).toBeNull();
    expect(vfFor('off', 60, 1920, 1080)).toBeNull();
  });

  it('目标帧率 < 24 时不拼（避免脏配置把 mpv 弄挂）', () => {
    expect(vfFor('cpu-mci', 0, 1920, 1080)).toBeNull();
    expect(vfFor('cpu-mci', 10, 1920, 1080)).toBeNull();
  });

  it('fxToProps 真补帧时同时设 vf + video-sync=audio + interpolation=false', () => {
    const p = fxToProps(
      { ...DEFAULT_FX_SETTINGS, smoothMotion: 'fps60' },
      24, 'gpu-mci', 60, { width: 1920, height: 1080 }, null,
    );
    expect(String(p['vf'])).toContain('minterpolate');
    expect(p['video-sync']).toBe('audio');
    expect(p['interpolation']).toBe(false);
  });

  it('fxToProps 关闭时必须清空 vf（否则滤镜链还在跑）', () => {
    const p = fxToProps({ ...DEFAULT_FX_SETTINGS, smoothMotion: 'off' }, 24, 'off', 0, { width: 1920, height: 1080 }, null);
    expect(p['vf']).toBe('');
  });

  it('fxToProps 轻量模式清空 vf 但开 interpolation', () => {
    const p = fxToProps(
      { ...DEFAULT_FX_SETTINGS, smoothMotion: 'adaptive' },
      24, 'cpu-smooth', 0, { width: 1920, height: 1080 }, null,
    );
    expect(p['vf']).toBe('');
    expect(p['video-sync']).toBe('display-resample');
    expect(p['interpolation']).toBe(true);
  });

  it('高帧率片源即使选了 fps60 也不下发真补帧', () => {
    const p = fxToProps(
      { ...DEFAULT_FX_SETTINGS, smoothMotion: 'fps60' },
      60, 'gpu-mci', 60, { width: 3840, height: 2160 }, null,
    );
    expect(p['vf']).toBe('');
  });

  it('帧率浮标开关：打开写 osd-level=1，关闭归 0', () => {
    const on = fxToProps({ ...DEFAULT_FX_SETTINGS, fpsOsd: true }, 24, 'off', 0, { width: 0, height: 0 }, null);
    expect(on['osd-level']).toBe(1);
    expect(on['osd-align-x']).toBe('left');
    expect(on['osd-align-y']).toBe('top');

    const off = fxToProps({ ...DEFAULT_FX_SETTINGS, fpsOsd: false }, 24, 'off', 0, { width: 0, height: 0 }, null);
    expect(off['osd-level']).toBe(0);
  });

  it('锐化数值表保持原值（0 / 0.35 / 0.7 / 1.1）', () => {
    expect(SHARPEN_VALUE).toEqual({ off: 0, light: 0.35, standard: 0.7, strong: 1.1 });
  });
});

/* ============================================================
   ⑦ 主进程接线（回归钉）
   ============================================================ */

describe('主进程接线（v3.8.0）', () => {
  const ipc = read('src/main/ipc.ts');

  it('注册了 fx:hardware 通道', () => {
    expect(ipc).toContain("handle('fx:hardware'");
  });

  it('关补帧极速通道**必须清 vf**（否则滤镜链还在跑）', () => {
    const at = ipc.indexOf('const fastDisableSmooth');
    expect(at).toBeGreaterThan(-1);
    const body = ipc.slice(at, at + 900);
    expect(body).toContain("vf: ''");
  });

  it('applyFxDiff 里 vf 排在最前（先挂滤镜再改标量，只重建一次链）', () => {
    const at = ipc.indexOf("if ('vf' in diff)");
    expect(at).toBeGreaterThan(-1);
    const body = ipc.slice(at, at + 420);
    expect(body).toContain("ordered['vf']");
  });

  it('applyFxDiff 用 decideEngine 算真实引擎（不是直接信配置里的 engine）', () => {
    expect(ipc).toContain('decideEngine({');
    expect(ipc).toContain('lastEngine = engine');
  });

  it('**mpv:load 后必须补发 vf**（换片/二次起播才不会丢补帧，v3.8.0 真机修）', () => {
    /**
     * `startupProps` 只在 mpv 进程第一次 spawn 时读一次；mpv 是 `--idle=yes`
     * 常驻的，之后每次 loadfile 都沿用老参数 —— 不补发就会出现
     * "配置在盘上、界面显示已开启，换一部片就变回原样"。
     */
    const at = ipc.indexOf("handle('mpv:load'");
    expect(at).toBeGreaterThan(-1);
    const body = ipc.slice(at, at + 3600);
    expect(body).toContain("'vf': wantVf");
    expect(body).toContain('decideEngine({');
    /** 必须按当前片源重算（源帧率/宽高决定 vf 串） */
    expect(body).toContain("'container-fps', 'width', 'height'");
    /** 不能顺手重发 scaler 类属性（每项都会重建视频输出链） */
    expect(body).not.toContain("'scale':");
    expect(body).not.toContain("'cscale':");
    expect(body).not.toContain("'dscale':");
  });

  it('硬件检测走 Electron 原生 getGPUInfo（不 exec 外部进程）', () => {
    const info = read('src/main/stage/gpu-info.ts');
    expect(info).toContain("app.getGPUInfo('complete')");
    expect(info).not.toMatch(/child_process|execSync|spawn/);
  });

  it('preload 白名单放行 fx:hardware（主窗 + HUD 两处）', () => {
    expect(read('src/preload/index.ts')).toContain("'fx:hardware'");
    expect(read('src/preload/hud-preload.ts')).toContain("'fx:hardware'");
  });

  it('HUD 增强面板与窗口态面板都有 4 档新值（不留旧档位名）', () => {
    const hud = read('src/renderer/hud/Hud.tsx');
    const panel = read('src/renderer/app/EnhancePanel.tsx');
    for (const src of [hud, panel]) {
      expect(src).toContain('cinema2x');
      expect(src).toContain('fps60');
      expect(src).toContain('adaptive');
    }
    /** 旧档位字面量必须消失（类型里已删，界面也不该再引用） */
    expect(panel).not.toContain("'light', 'standard', 'smooth']");
    expect(hud).not.toContain("'light', 'standard', 'smooth']");
  });

  it('「按住对比原画」按钮有 data-role 且三个指针事件都挂了（拖出也必须恢复）', () => {
    const panel = read('src/renderer/app/EnhancePanel.tsx');
    expect(panel).toContain('data-role="fx-compare"');
    expect(panel).toContain('onPointerDown');
    expect(panel).toContain('onPointerUp');
    expect(panel).toContain('onPointerLeave');
    expect(panel).toContain('onPointerCancel');
  });

  it('对比原值从主进程 fx:get 现取（不用渲染层可能过期的 state）', () => {
    const panel = read('src/renderer/app/EnhancePanel.tsx');
    const at = panel.indexOf('const startCompare');
    const body = panel.slice(at, at + 1600);
    /** 必须真的 invoke fx:get */
    expect(body).toContain("bridge().invoke('fx:get')");
    /** 原值存进 ref，松手才能原样恢复 */
    expect(body).toContain('savedRef.current = {');
    const endAt = panel.indexOf('const endCompare');
    const endBody = panel.slice(endAt, endAt + 900);
    expect(endBody).toContain('savedRef.current');
    expect(endBody).toContain("bridge().invoke('fx:set', saved)");
    /** 松手恢复绝不能读 fx.sharpen（那时已被清空） */
    expect(endBody).not.toContain('fx.sharpen');
  });

  it('硬件横幅有 data-role=fx-hw，降级提示有 data-role=fx-downgrade', () => {
    const panel = read('src/renderer/app/EnhancePanel.tsx');
    expect(panel).toContain('data-role="fx-hw"');
    expect(panel).toContain('data-role="fx-downgrade"');
    expect(panel).toContain('data-tier={hw.tier}');
  });

  it('package.json description 是真中文（不是 GBK 乱码）', () => {
    const pkg = JSON.parse(read('package.json')) as { description: string };
    expect(pkg.description).toContain('星幕影院');
    expect(pkg.description).not.toMatch(/[鏄箷褰遍櫌]/);
  });
});
