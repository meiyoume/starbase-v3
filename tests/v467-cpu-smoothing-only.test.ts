/**
 * **v4.6.7 补帧精简回归**：产品只剩纯 CPU 多核补帧。
 *
 * 锁死三件事，防止后续又把 GPU / RIFE / 着色器塞回来：
 *  ① 资源与打包配置里没有任何 `.glsl` / `RIFE.dll` / `rife-v4.6`；
 *  ② `FxSettings` 只有两个字段，schemaVersion = 6；
 *  ③ `vf` 只拼 `starbase_mvtools_<fps>.vpy`，且 `FX_VERIFY_PROPS` 只有四项。
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_FX_SETTINGS, FX_SCHEMA_VERSION, type FxSettings,
} from '../src/shared/types';
import {
  FX_VERIFY_PROPS, decideEngine, fxToProps, migrateFxFromDisk, normalizeFx, vfFor,
} from '../src/shared/fx-settings';

const ROOT = join(__dirname, '..');
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8');

describe('v4.6.7 ①：GPU / RIFE / 着色器资源已彻底移除', () => {
  it('assets/shaders 目录不存在', () => {
    expect(existsSync(join(ROOT, 'assets', 'shaders'))).toBe(false);
  });

  it('assets/vs 里只剩 MVTools 运行时三件套', () => {
    const names = readdirSync(join(ROOT, 'assets', 'vs')).sort();
    expect(names).toEqual(['plugins', 'python', 'starbase_mvtools.vpy']);
  });

  it('没有 RIFE.dll / rife 模型 / rife 脚本', () => {
    expect(existsSync(join(ROOT, 'assets', 'vs', 'RIFE.dll'))).toBe(false);
    expect(existsSync(join(ROOT, 'assets', 'vs', 'models'))).toBe(false);
    expect(existsSync(join(ROOT, 'assets', 'vs', 'starbase_rife.vpy'))).toBe(false);
  });

  it('package.json 不再打包 shaders，也没有 verify:rife 脚本', () => {
    const pkg = JSON.parse(read('package.json')) as {
      scripts: Record<string, string>;
      build: { extraResources: { from: string }[] };
    };
    expect(pkg.scripts['verify:rife']).toBeUndefined();
    expect(JSON.stringify(pkg.build.extraResources)).not.toContain('shaders');
    expect(pkg.build.extraResources.map((r) => r.from)).toEqual(
      ['assets/mpv', 'assets/icon.png', 'assets/vs'],
    );
  });

  it('MVTools 脚本读 mvtools-config.json，且配置类型不再有 gpuId', () => {
    const vpy = read('assets/vs/starbase_mvtools.vpy');
    expect(vpy).toContain('mvtools-config.json');
    expect(vpy).not.toContain('rife-config.json');
    const rt = read('src/main/fx/vs-mvtools-runtime.ts');
    /* 只断言代码体（注释里会说明"RIFE 已移除"，那是有意的说明） */
    const rtCode = rt.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    expect(rtCode).not.toContain('gpuId');
    expect(rtCode).not.toContain('RIFE');
  });
});

describe('v4.6.7 ②：FxSettings 只有两个字段', () => {
  it('schemaVersion = 6，默认补帧关 + 浮标关', () => {
    expect(FX_SCHEMA_VERSION).toBe(6);
    expect(DEFAULT_FX_SETTINGS.schemaVersion).toBe(6);
    expect(DEFAULT_FX_SETTINGS.smoothMotion).toBe('off');
    expect(DEFAULT_FX_SETTINGS.fpsOsd).toBe(false);
  });

  it('normalizeFx 只产出三个键', () => {
    const s = normalizeFx({ smoothMotion: 'fps60', fpsOsd: true, sharpen: 'strong', engine: 'rife' });
    expect(Object.keys(s).sort()).toEqual(['fpsOsd', 'schemaVersion', 'smoothMotion']);
    expect(s.smoothMotion).toBe('fps60');
    expect(s.fpsOsd).toBe(true);
  });

  it('旧版本配置迁移后丢掉所有已删字段', () => {
    const { settings, migrated } = migrateFxFromDisk({
      schemaVersion: 5,
      smoothMotion: 'cinema2x',
      fpsOsd: true,
      sharpen: 'strong',
      scaleQuality: 'extreme',
      deband: true,
      colorStyle: 'warm',
      hdrAuto: true,
      engine: 'rife',
    });
    expect(migrated).toBe(true);
    expect(settings).toEqual({ smoothMotion: 'cinema2x', fpsOsd: true, schemaVersion: 6 });
  });

  it('当前版本不标记迁移，且保留用户选择', () => {
    const { settings, migrated } = migrateFxFromDisk({
      schemaVersion: 6, smoothMotion: 'adaptive', fpsOsd: true,
    });
    expect(migrated).toBe(false);
    expect(settings.smoothMotion).toBe('adaptive');
  });
});

describe('v4.6.7 ③：vf 只走 MVTools，校验清单只有四项', () => {
  const fx = (patch: Partial<FxSettings> = {}): FxSettings => ({ ...DEFAULT_FX_SETTINGS, ...patch });

  it('运行时在位且要补 60 帧 → vapoursynth MVTools 脚本名带帧率', () => {
    const d = decideEngine({ mode: 'fps60', sourceFps: 24, width: 1920, height: 1080, hasVs: true });
    expect(d.smooth).toBe(true);
    expect(d.targetFps).toBe(60);
    const props = fxToProps(fx({ smoothMotion: 'fps60' }), 24, d, { hasVs: true });
    expect(String(props['vf'])).toBe(
      'vapoursynth=starbase_mvtools_60.vpy:buffered-frames=8:concurrent-frames=4',
    );
    expect(props['video-sync']).toBe('audio');
    expect(props['interpolation']).toBe(false);
  });

  it('运行时缺失 → 不补帧并明说原因', () => {
    const d = decideEngine({ mode: 'fps60', sourceFps: 24, width: 1920, height: 1080, hasVs: false });
    expect(d.smooth).toBe(false);
    expect(d.reason).toContain('运行时缺失');
    expect(vfFor(true, 60, { hasVs: false })).toBeNull();
  });

  it('4K 上 fps60 自动锁 48 并标记降级', () => {
    const d = decideEngine({ mode: 'fps60', sourceFps: 24, width: 3840, height: 2160, hasVs: true });
    expect(d.targetFps).toBe(48);
    expect(d.downgraded).toBe(true);
  });

  it('高帧率片源不补帧', () => {
    const d = decideEngine({ mode: 'fps60', sourceFps: 60, width: 1920, height: 1080, hasVs: true });
    expect(d.smooth).toBe(false);
    expect(d.targetFps).toBe(0);
  });

  it('FX_VERIFY_PROPS 只有四个属性', () => {
    expect([...FX_VERIFY_PROPS]).toEqual(['vf', 'video-sync', 'interpolation', 'tscale']);
  });

  it('关补帧时显式清空 vf（不能靠省略维持旧值）', () => {
    const props = fxToProps(fx(), 24, { smooth: false, targetFps: 0, downgraded: false, reason: '' }, { hasVs: true });
    expect(props['vf']).toBe('');
  });
});

describe('v4.6.7 ④：源码里不再有残留引用', () => {
  it('src 内没有 fx:hardware / FxHardwareInfo / shaderFilesFor / rifeFlowWidth', () => {
    const files = [
      'src/shared/fx-settings.ts',
      'src/shared/ipc-contract.ts',
      'src/main/ipc.ts',
      'src/preload/index.ts',
      'src/preload/hud-preload.ts',
      'src/renderer/player/player-bridge.ts',
      'src/renderer/hud/Hud.tsx',
      'src/renderer/player/SharedEnhancePanel.tsx',
      'src/main/fx/fx-controller.ts',
    ];
    for (const f of files) {
      const src = read(f);
      expect(src, f).not.toContain('fx:hardware');
      expect(src, f).not.toContain('FxHardwareInfo');
      expect(src, f).not.toContain('shaderFilesFor');
      expect(src, f).not.toContain('rifeFlowWidth');
    }
  });

  it('fx-controller 不再 spawn 子进程探测 GPU', () => {
    const src = read('src/main/fx/fx-controller.ts');
    expect(src).not.toContain('detectGpu');
    expect(src).not.toContain('rifeRuntimeAvailable');
    expect(src).not.toContain('resolveShaderDir');
    const runtime = read('src/main/fx/vs-mvtools-runtime.ts');
    expect(runtime).not.toContain("from 'node:child_process'");
    expect(runtime).not.toContain("'python.exe'");
    expect(runtime).not.toContain('detectRifeGpuId');
  });
});
