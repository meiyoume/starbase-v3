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
  adaptersFromGpuInfo, adapterVendor, allowsCpuMci, classifyGpus, isDiscreteAdapter,
  isRealInterpolation, mciFilter, needsUhdDownscale, pickEngine,
  shortGpuName, tierLabel,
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

describe('双轨补帧引擎自动路由（v3.8.1 诚实版）', () => {
  it('**没有"显卡光流"这种假档**（v3.8.1 治本）', () => {
    /** 引擎清单里绝不能出现 gpu-mci —— 它本质是 CPU minterpolate 却贴显卡标签 */
    expect(Object.keys(ENGINE_LABELS)).toEqual(['rife', 'cpu-mci', 'gpu-smooth', 'off']);
    expect('gpu-mci' in ENGINE_LABELS).toBe(false);
    expect('cpu-smooth' in ENGINE_LABELS).toBe(false);
  });

  it('无 RIFE 运行时：独显与核显都走 cpu-mci（1080P）', () => {
    /** 签名：pickEngine(tier, sourceFps, width, prefer?, hasRife?) */
    expect(pickEngine('discrete', 24, 1920)).toBe('cpu-mci');
    expect(pickEngine('integrated', 24, 1920)).toBe('cpu-mci');
  });

  it('有 RIFE 运行时 + 独显 → 真显卡 AI 补帧', () => {
    expect(pickEngine('discrete', 24, 1920, 'auto', true)).toBe('rife');
    /** 核显即使有运行时也不默认走 rife（算力不够） */
    expect(pickEngine('integrated', 24, 1920, 'auto', true)).toBe('cpu-mci');
  });

  it('**4K 绝不选 cpu-mci**（自动路由层）', () => {
    expect(pickEngine('discrete', 24, 3840)).toBe('gpu-smooth');
    expect(pickEngine('integrated', 24, 3840)).toBe('gpu-smooth');
    expect(pickEngine('discrete', 24, 2560)).toBe('gpu-smooth');
  });

  it('片源已 ≥48fps → 一律 off（不做任何补帧）', () => {
    expect(pickEngine('discrete', 60, 3840)).toBe('off');
    expect(pickEngine('integrated', 50, 1920)).toBe('off');
    expect(isHighFrameSource(48)).toBe(true);
    expect(isHighFrameSource(47.9)).toBe(false);
  });

  it('用户手动指定 cpu-mci 时优先（1080P），但 4K 会被硬保护改判', () => {
    expect(pickEngine('discrete', 24, 1920, 'cpu-mci')).toBe('cpu-mci');
    /** 用户在 4K 上点 CPU 补帧 → 直接不照做，退 gpu-smooth */
    expect(pickEngine('discrete', 24, 3840, 'cpu-mci')).toBe('gpu-smooth');
    expect(pickEngine('discrete', 24, 1920, 'gpu-smooth')).toBe('gpu-smooth');
  });

  it('allowsCpuMci：≤1920×1200 才允许 CPU 光流', () => {
    expect(allowsCpuMci(1920, 1080)).toBe(true);
    expect(allowsCpuMci(1280, 720)).toBe(true);
    expect(allowsCpuMci(1920, 1200)).toBe(true);
    expect(allowsCpuMci(3840, 2072)).toBe(false);
    expect(allowsCpuMci(2560, 1440)).toBe(false);
    /** 尺寸未知（还没起播）时不拦 */
    expect(allowsCpuMci(0, 0)).toBe(true);
  });

  it('4K 判定阈值：≥2560 宽或 ≥1440 高', () => {
    expect(needsUhdDownscale(3840, 2160)).toBe(true);
    expect(needsUhdDownscale(3840, 2072)).toBe(true);
    expect(needsUhdDownscale(2560, 1440)).toBe(true);
    expect(needsUhdDownscale(1920, 1080)).toBe(false);
    expect(needsUhdDownscale(1280, 720)).toBe(false);
  });

  it('mciFilter 用**轻快**参数（v3.8.1 换掉 aobmc/bidir 高成本组合）', () => {
    const f = mciFilter(60);
    expect(f).toContain('mi_mode=mci');
    expect(f).toContain('mc_mode=obmc');
    expect(f).toContain('me_mode=bilat');
    expect(f).toContain('me=epzs');
    expect(f).toContain('mb_size=16');
    expect(f).toContain('scd=fdiff');
    expect(f).toContain('fps=60');
    /** blend 是假补帧（不做运动估计），必须排除 */
    expect(f).not.toContain('mi_mode=blend');
    /** aobmc/bidir 是旧的高成本组合，1080p 上追不上 60fps */
    expect(f).not.toContain('aobmc');
    expect(f).not.toContain('bidir');
    expect(f).not.toContain('vsbmc=1');
  });

  it('4 档目标帧率：2×影院 → 源×2，60帧 → 60，adaptive/off → 0', () => {
    expect(targetFpsFor('cinema2x', 24)).toBe(48);
    expect(targetFpsFor('fps60', 24)).toBe(60);
    expect(targetFpsFor('adaptive', 24)).toBe(0);
    expect(targetFpsFor('off', 24)).toBe(0);
    expect(targetFpsFor('cinema2x', 0)).toBe(48);
    expect(targetFpsFor('fps60', 0)).toBe(60);
    expect(targetFpsFor('fps60', 20)).toBe(60);
  });

  it('decideEngine：**4K 任何真补帧档都退 gpu-smooth**（无 RIFE 时）', () => {
    for (const mode of ['cinema2x', 'fps60', 'adaptive'] as const) {
      const d = decideEngine({
        mode, prefer: 'auto', tier: 'discrete',
        sourceFps: 24, width: 3840, height: 2072, drops: 0,
      });
      expect(d.engine, mode).toBe('gpu-smooth');
      expect(d.targetFps, mode).toBe(0);
      expect(d.reason, mode).toContain('4K');
      expect(d.reason, mode).toContain('1080P');
    }
  });

  it('decideEngine：4K + 有 RIFE 运行时 → 走 rife，但**锁 2× 48fps**（v4.0.2）', () => {
    const d = decideEngine({
      mode: 'fps60', prefer: 'auto', tier: 'discrete',
      sourceFps: 24, width: 3840, height: 2072, drops: 0, hasRife: true,
    });
    expect(d.engine).toBe('rife');
    /** 4K 跑 60 帧负载过高：只给 48fps（并强制 uhd 半分辨率流场），降档原因要说明 */
    expect(d.targetFps).toBe(48);
    expect(d.downgraded).toBe(true);
    expect(String(d.reason)).toContain('1080P');
  });

  it('decideEngine：1080P + cpu-mci 正常真补帧 60', () => {
    const d = decideEngine({
      mode: 'fps60', prefer: 'auto', tier: 'discrete',
      sourceFps: 24, width: 1920, height: 1080, drops: 0,
    });
    expect(d.engine).toBe('cpu-mci');
    expect(d.targetFps).toBe(60);
    expect(d.downgraded).toBe(false);
  });

  it('decideEngine：核显跑 60 帧 → 降为 2× 影院（48fps）', () => {
    const d = decideEngine({
      mode: 'fps60', prefer: 'auto', tier: 'integrated',
      sourceFps: 24, width: 1920, height: 1080, drops: 0,
    });
    expect(d.engine).toBe('cpu-mci');
    expect(d.targetFps).toBe(48);
    expect(d.downgraded).toBe(true);
    expect(d.reason).toContain('核显');
  });

  it('decideEngine：丢帧超标 → 退 gpu-smooth（+0 帧）', () => {
    const d = decideEngine({
      mode: 'fps60', prefer: 'auto', tier: 'discrete',
      sourceFps: 24, width: 1920, height: 1080, drops: DROP_BUDGET + 1,
    });
    expect(d.engine).toBe('gpu-smooth');
    expect(d.targetFps).toBe(0);
    expect(d.downgraded).toBe(true);
    expect(d.reason).toContain('丢');
  });

  it('decideEngine：off 档不做任何事', () => {
    const d = decideEngine({
      mode: 'off', prefer: 'cpu-mci', tier: 'discrete',
      sourceFps: 24, width: 1920, height: 1080, drops: 0,
    });
    expect(d.engine).toBe('off');
    expect(d.targetFps).toBe(0);
    expect(d.downgraded).toBe(false);
  });

  it('isRealInterpolation 只对真插帧引擎为 true', () => {
    expect(isRealInterpolation('rife')).toBe(true);
    expect(isRealInterpolation('cpu-mci')).toBe(true);
    /** gpu-smooth 不新增帧数，绝不算真补帧 */
    expect(isRealInterpolation('gpu-smooth')).toBe(false);
    expect(isRealInterpolation('off')).toBe(false);
  });

  it('ENGINE_LABELS 诚实：只有 rife 能带"AI"，gpu-smooth 明说"防抖"', () => {
    expect(ENGINE_LABELS.rife).toContain('AI');
    expect(ENGINE_LABELS['cpu-mci']).toContain('CPU');
    expect(ENGINE_LABELS['cpu-mci']).not.toContain('显卡');
    expect(ENGINE_LABELS['gpu-smooth']).toContain('防抖');
    expect(ENGINE_LABELS['gpu-smooth']).not.toContain('AI');
  });

  it('shortGpuName：长型号压到 ≤22 字符（面板不截断）', () => {
    expect(shortGpuName('NVIDIA GeForce RTX 4060 Laptop GPU')).toBe('RTX 4060');
    expect(shortGpuName('ANGLE (NVIDIA, NVIDIA GeForce RTX 4060 Laptop GPU (0x000028A0) Direct3D11 vs_5_0 ps_5_0, D3D11-32.0.16.2101)')).toBe('RTX 4060');
    expect(shortGpuName('ANGLE (Intel, Intel(R) UHD Graphics (0x000046A3) Direct3D11 vs_5_0 ps_5_0, D3D11-31.0.101.5186)')).toBe('UHD Graphics');
    expect(shortGpuName('未知显卡')).toBe('未知显卡');
  });

  it('tierLabel：discrete → 独显 / integrated → 核显', () => {
    expect(tierLabel('discrete')).toBe('独显');
    expect(tierLabel('integrated')).toBe('核显');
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

  it('防抖模式：+0 帧 · GPU 防抖平滑（如实说没新增帧数）', () => {
    const t = describeFps(
      { 'container-fps': 24, 'estimated-vf-fps': 24, 'frame-drop-count': 0 },
      'GPU 防抖平滑', false, 'full', 'gpu-smooth',
    );
    expect(t).toContain('防抖平滑');
    expect(t).toContain('+0 帧');
    expect(t).toContain('GPU 防抖平滑');
  });

  it('高帧率片源：已是高帧率，无需补帧', () => {
    const t = describeFps({ 'container-fps': 60, 'estimated-vf-fps': 60, 'frame-drop-count': 0 }, null, true);
    expect(t).toContain('原片 60.0 fps');
    expect(t).toContain('已是高帧率');
    expect(t).not.toContain('补帧 60');
  });

  it('compact 布局（左上角 OSD）极简：`24 → 60 fps (+36)`，不带引擎名', () => {
    const t = describeFps(
      { 'container-fps': 24, 'estimated-vf-fps': 60, 'frame-drop-count': 0 },
      'CPU 光流补帧', false, 'compact', 'cpu-mci',
    );
    /** 13 号小角标放不下引擎名，用户要求只留核心数字 */
    expect(t).toBe('24 → 60 fps (+36)');
  });

  it('compact 布局在未补帧时只给 `24 fps`（不编造 +0）', () => {
    const t = describeFps({ 'container-fps': 24, 'estimated-vf-fps': 24 }, null, false, 'compact');
    expect(t).toBe('24 fps');
  });

  it('compact 布局在防抖档给 `24 fps · 防抖`', () => {
    const t = describeFps(
      { 'container-fps': 24, 'estimated-vf-fps': 24 },
      'GPU 防抖平滑', false, 'compact', 'gpu-smooth',
    );
    expect(t).toBe('24 fps · 防抖');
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

  it('引擎偏好规整 + **旧引擎名平滑迁移**（v3.8.1）', () => {
    for (const e of ['auto', 'rife', 'cpu-mci', 'gpu-smooth'] as const) {
      expect(asEngine(e)).toBe(e);
    }
    /** v3.8.0 的假档名必须被改写成真实引擎，不能原样放行 */
    expect(asEngine('gpu-mci')).toBe('cpu-mci');
    expect(asEngine('cpu-smooth')).toBe('gpu-smooth');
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
      24, 'cpu-mci', 60, { width: 1920, height: 1080 }, null,
    );
    expect(String(p['vf'])).toContain('minterpolate');
    expect(p['video-sync']).toBe('audio');
    expect(p['interpolation']).toBe(false);
  });

  it('**4K 上 fxToProps 绝不写 mci**（第二道闸：vfFor 返回 null 就退平滑）', () => {
    const p = fxToProps(
      { ...DEFAULT_FX_SETTINGS, smoothMotion: 'fps60' },
      24, 'cpu-mci', 60, { width: 3840, height: 2072 }, null,
    );
    /** 关键：不能是''以外的任何东西，也不能让 mpv 沿用上一条片子的 mci 串 */
    expect(p['vf']).toBe('');
    expect(p['video-sync']).toBe('display-resample');
    expect(p['interpolation']).toBe(true);
  });

  it('fxToProps 关闭时必须清空 vf（否则滤镜链还在跑）', () => {
    const p = fxToProps({ ...DEFAULT_FX_SETTINGS, smoothMotion: 'off' }, 24, 'off', 0, { width: 1920, height: 1080 }, null);
    expect(p['vf']).toBe('');
  });

  it('fxToProps 防抖模式清空 vf 但开 interpolation', () => {
    const p = fxToProps(
      { ...DEFAULT_FX_SETTINGS, smoothMotion: 'adaptive' },
      24, 'gpu-smooth', 0, { width: 1920, height: 1080 }, null,
    );
    expect(p['vf']).toBe('');
    expect(p['video-sync']).toBe('display-resample');
    expect(p['interpolation']).toBe(true);
  });

  it('OSD 字号 ≤ 14 且关闭窗口缩放（v3.8.1 小角标）', () => {
    const p = fxToProps({ ...DEFAULT_FX_SETTINGS, fpsOsd: true }, 24, 'cpu-mci', 60, { width: 1920, height: 1080 }, null);
    expect(Number(p['osd-font-size'])).toBeLessThanOrEqual(14);
    expect(p['osd-scale-by-window']).toBe('no');
    /** 关掉时必须 osd-level=0（否则留一块空灰底） */
    const off = fxToProps({ ...DEFAULT_FX_SETTINGS, fpsOsd: false }, 24, 'off', 0, { width: 1920, height: 1080 }, null);
    expect(off['osd-level']).toBe(0);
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

  it('**起播后必须补齐增强链**（v4.0.0：统一走 syncFxForCurrentMedia）', () => {
    /**
     * `startupProps` 只在 mpv 进程第一次 spawn 时读一次；mpv 是 `--idle=yes`
     * 常驻的，之后每次 loadfile 都沿用老参数 —— 不补发就会出现
     * "配置在盘上、界面显示已开启，换一部片就变回原样"。
     * v4.0.0 把这段整块提成 `syncFxForCurrentMedia()`，三条路径共用。
     */
    const loadAt = ipc.indexOf("handle('mpv:load'");
    expect(loadAt).toBeGreaterThan(-1);
    const loadBody = ipc.slice(loadAt, loadAt + 4000);
    expect(loadBody).toContain('void syncFxForCurrentMedia()');
    /** fire-and-forget：绝不能 await（出首帧前读属性会挂住） */
    expect(loadBody).not.toContain('await syncFxForCurrentMedia()');

    const at = ipc.indexOf('const syncFxForCurrentMedia = async (');
    expect(at).toBeGreaterThan(-1);
    const body = ipc.slice(at, ipc.indexOf('\n  };\n', at));
    /** 按当前片源重算整条属性 */
    expect(body).toContain('fxToProps(cur0, sFps, dec.engine, dec.targetFps');
    expect(body).toContain("'container-fps', 'width', 'height'");
    expect(body).toContain('decideEngine({');
    /** 只下发与 mpv 当前值不同的项（避免无谓重建链） */
    expect(body).toContain('const patch: Record<string, unknown> = {}');
    expect(body).toContain("if (mismatch) patch['vf'] = want['vf']");
    /** `vf` 必须走特殊比较（mpv 读回是滤镜对象数组，不是字符串） */
    expect(body).toContain("if ('vf' in want)");
    /** 只读关键 4 项比对，其余标量无条件写回（读太多会拖慢起播） */
    expect(body).toContain("['vf', 'sharpen', 'scale', 'glsl-shaders']");
    /** 不许写死重发这三种（每项都会重建视频输出链） */
    expect(body).not.toContain("'scale': k.scale");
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

  it('**状态卡是两行完整卡片**（v3.8.1：不再有三条被截断的单行横幅）', () => {
    const panel = read('src/renderer/app/EnhancePanel.tsx');
    expect(panel).toContain('data-role="fx-status-card"');
    expect(panel).toContain('data-role="fx-status-line1"');
    expect(panel).toContain('data-role="fx-status-line2"');
    expect(panel).toContain('data-role="fx-status-dot"');
    /** 卡片允许换行，不许再写死 nowrap + ellipsis 截断 */
    expect(panel).toContain('whiteSpace: \'pre-wrap\'');
    /** 第 1 行四种状态都有明确文案 */
    expect(panel).toContain('真补帧生效 ·');
    expect(panel).toContain('GPU 防抖平滑 ·');
    expect(panel).toContain('未开启 ·');
    expect(panel).toContain('已保护降级 ·');
    /**
     * 第 2 行必须是「谁在算」的白话结论（v4.1.0 从术语串改成
     * `当前计算：显卡 AI（RTX 4060 独显）` / `当前计算：CPU 多线程`）。
     * 显卡名仍走简写，不再拼 `tierLabel` 的括号后缀。
     */
    expect(panel).toContain('当前计算：');
    expect(panel).toContain('shortGpuName(hw.gpuName)');
    expect(panel).toContain('独显');
    /** 旧的截断横幅已删除 */
    expect(panel).not.toContain('data-role="fx-hw"');
    expect(panel).not.toContain('textOverflow: \'ellipsis\'');
  });

  it('package.json description 是真中文（不是 GBK 乱码）', () => {
    const pkg = JSON.parse(read('package.json')) as { description: string };
    expect(pkg.description).toContain('星幕影院');
    expect(pkg.description).not.toMatch(/[鏄箷褰遍櫌]/);
  });

  it('**读属性必须并发 + 单项超时**（v3.8.1：串行读会把 IPC 管道堵死）', () => {
    /**
     * 真机表现：4K 挂 `minterpolate` 时单次 `get_property` 几秒不回，
     * 旧实现 `for (const n of names) await getProp(n)` 串行等待，4 项最坏 32 秒；
     * 而 `fx:fps` 每 1.5 秒、OSD 每 2 秒都在读 → 请求在管道上越堆越多，
     * 最后连"点按钮"的 `set_property` 都排不上，且 `fx:fps` 返回空文案。
     */
    const eng = read('src/main/stage/mpv-engine.ts');
    const at = eng.indexOf('async diagGetProps(');
    expect(at).toBeGreaterThan(-1);
    const body = eng.slice(at, at + 1600);
    /** 并发发出（map + Promise.all），不是串行 for-await */
    expect(body).toContain('names.map(');
    expect(body).toContain('Promise.all(');
    expect(body).not.toContain('for (const n of names)');
    /** 单项超时兜底 */
    expect(body).toContain('read timeout');
    expect(body).toContain('perItemTimeoutMs');
  });

  it('**fx:fps 单飞 + 短缓存**（轮询不许在管道上叠加）', () => {
    const src = ipc;
    expect(src).toContain('readFpsInfoCached');
    const at = src.indexOf('function readFpsInfoCached');
    expect(at).toBeGreaterThan(-1);
    const body = src.slice(at, at + 900);
    expect(body).toContain('fpsInflight');
    expect(body).toContain('fpsCached');
  });

  it('**片源尺寸未知时按 4K 处理**（v3.8.1：这是用户头号缺陷的真根因）', () => {
    /**
     * 真机复现：切到 4K 片源后立刻点「60 帧」，mpv 还没解出新首帧，
     * `width/height` 读回的是**上一部 1080P 的 1920×1080**（或 0）。
     * `decideEngine` 于是判 `cpuOk=true`，把 `lavfi=[minterpolate=...]`
     * 挂到 4K 上 —— RTX 4060 一点没用、纯 CPU 软算、丢 64 帧、IPC 全堵。
     */
    const src = ipc;
    /** 两处入口都要有安全默认：applyFxDiff（手动点击）与 mpv:load（换片补发） */
    expect((src.match(/const sizeKnown = vw > 0 && vh > 0;/g) || []).length).toBeGreaterThanOrEqual(2);
    expect((src.match(/const effW = sizeKnown \? vw : 3840;/g) || []).length).toBeGreaterThanOrEqual(2);
    expect(src).toContain('const effH = sizeKnown ? vh : 2160;');
    /** 决策与属性拼装都必须吃 effW/effH，不能再用裸 vw/vh */
    expect(src).toContain('width: effW');
    expect(src).toContain('height: effH');
    expect(src).toContain('{ width: effW, height: effH }');
    expect(src).not.toContain('width: vw,\n      height: vh,');
  });

  it('**降级到防抖时必须显式撤 vf**（否则 4K 上 mci 链永远拆不掉）', () => {
    /**
     * `prev` 与 `next` 都按 `effW=3840` 被判定成 `gpu-smooth` 时，
     * `prevProps.vf === nextProps.vf === ''` → diff 里没有 `vf` →
     * mpv 上那条 `lavfi=[minterpolate...]` 一直留着重算光流。
     */
    const src = ipc;
    expect(src).toContain('const downgradedToSmooth');
    expect(src).toContain("if (downgradedToSmooth && 'vf' in nextProps) diff['vf'] = nextProps['vf'];");
  });

  it('起播后要等新首帧的尺寸再决定引擎（v4.0.0：在 syncFxForCurrentMedia 里）', () => {
    const src = ipc;
    const at = src.indexOf('const syncFxForCurrentMedia = async (');
    expect(at).toBeGreaterThan(-1);
    const body = src.slice(at, src.indexOf('\n  };\n', at));
    /** 轮询等尺寸（最多 6 秒），不能一 loadfile 就立刻读 */
    expect(body).toContain('const readSize = async');
    expect(body).toContain('await readSize();');
    expect(body).toContain('Date.now() - t0 < 6000');
  });
});
