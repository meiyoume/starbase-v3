/**
 * **v4.2.6 回归测试**：显卡补帧 6 模型同台选优后的落地约束。
 *
 * 结论：v4.6 仍是综合第一（唯一保留），管线参数 gpu_thread=3 / 8/4 保持，
 * `sc` 默认关。本文件锁住这些口径，防止后续改歪。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { readSourceCluster } from './_src-read';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_FX_SETTINGS } from '../src/shared/types';
import { fxToProps, vfFor } from '../src/shared/fx-settings';

const ROOT = join(__dirname, '..');
const read = (p: string): string => readSourceCluster(p);
const vpy = read('assets/vs/starbase_rife.vpy');
const vpyCode = vpy.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n');

const fx = (patch: Record<string, unknown> = {}) => ({ ...DEFAULT_FX_SETTINGS, ...patch }) as typeof DEFAULT_FX_SETTINGS;

describe('v4.2.6 ①：唯一保留的模型 = rife-v4.6（model 23）', () => {
  it('默认模型目录/编号仍是 v4.6', () => {
    expect(vpyCode).toContain("'rife-v4.6_ensembleFalse'");
    expect(vpyCode).toContain('_MODEL_NUM = int(os.environ.get(\'STARBASE_RIFE_MODEL_NUM\') or 23)');
    expect(vpyCode).toContain('model=_MODEL_NUM');
  });

  it('盲测环境变量覆盖保持可用（MODEL / MODEL_DIR / FLOW_W / GPU_THREAD / SC）', () => {
    expect(vpyCode).toContain('STARBASE_RIFE_MODEL_DIR');
    expect(vpyCode).toContain('STARBASE_RIFE_MODEL_NUM');
    expect(vpyCode).toContain('STARBASE_RIFE_FLOW_W');
    expect(vpyCode).toContain('STARBASE_RIFE_GPU_THREAD');
    expect(vpyCode).toContain('STARBASE_RIFE_SC');
  });

  it('assets/vs/models 只带 v4.6 一个模型目录，且权重齐全', () => {
    const models = readdirSync(join(ROOT, 'assets/vs/models'));
    expect(models).toEqual(['rife-v4.6_ensembleFalse']);
    expect(existsSync(join(ROOT, 'assets/vs/models/rife-v4.6_ensembleFalse/flownet.bin'))).toBe(true);
    expect(existsSync(join(ROOT, 'assets/vs/models/rife-v4.6_ensembleFalse/flownet.param'))).toBe(true);
  });
});

describe('v4.2.6 ②：管线参数（应用内 A/B 实测）', () => {
  it('gpu_thread 默认 3（1/2 线程会饿死）', () => {
    expect(vpyCode).toContain('_gpu_thread = 3');
    expect(vpyCode).toContain("os.environ.get('STARBASE_RIFE_GPU_THREAD') or 3");
  });

  it('sc 默认关（运行时无 SCDetect，sc=True 空转）', () => {
    expect(vpyCode).toContain("_sc = os.environ.get('STARBASE_RIFE_SC') == '1'");
    expect(vpyCode).not.toContain("_sc = os.environ.get('STARBASE_RIFE_SC') != '0'");
  });

  it('rife 分支默认仍 8/4 并发管线', () => {
    const vf = vfFor('rife', 48, 1920, 1080, { hasVs: true });
    expect(vf).toBe('vapoursynth=starbase_rife_48.vpy:buffered-frames=8:concurrent-frames=4');
  });

  it('STARBASE_RIFE_PIPE 可覆盖 rife 分支（调优用），且不碰 cpu-mci 分支', () => {
    const prev = process.env.STARBASE_RIFE_PIPE;
    try {
      process.env.STARBASE_RIFE_PIPE = '12/2';
      expect(vfFor('rife', 48, 1920, 1080, { hasVs: true }))
        .toBe('vapoursynth=starbase_rife_48.vpy:buffered-frames=12:concurrent-frames=2');
      expect(vfFor('cpu-mci', 48, 1920, 1080, { hasVs: true }))
        .toBe('vapoursynth=starbase_mvtools_48.vpy:buffered-frames=8:concurrent-frames=4');
    } finally {
      if (prev === undefined) delete process.env.STARBASE_RIFE_PIPE;
      else process.env.STARBASE_RIFE_PIPE = prev;
    }
  });

  it('非法 STARBASE_RIFE_PIPE 回落 8/4', () => {
    const prev = process.env.STARBASE_RIFE_PIPE;
    try {
      process.env.STARBASE_RIFE_PIPE = 'abc';
      expect(vfFor('rife', 48, 1920, 1080)).toBe('vapoursynth=starbase_rife_48.vpy:buffered-frames=8:concurrent-frames=4');
    } finally {
      if (prev === undefined) delete process.env.STARBASE_RIFE_PIPE;
      else process.env.STARBASE_RIFE_PIPE = prev;
    }
  });
});

describe('v4.2.6 ③：rifeRuntimeAvailable 认可真实模型目录', () => {
  it('rife-runtime 扫描 models 子目录，必须同时有 flownet.bin + flownet.param', () => {
    const ipc = read('src/main/ipc.ts');
    expect(ipc).toContain('function hasRifeModelIn(');
    expect(ipc).toContain("join(md, name, 'flownet.bin')");
    expect(ipc).toContain("join(md, name, 'flownet.param')");
    expect(ipc).toContain('return hasPlugin && hasRifeModelIn(d);');
  });

  it('fxToProps 对 rife 仍强制 spline36 缩放器（清晰度契约不变）', () => {
    const p = fxToProps(fx({ smoothMotion: 'cinema2x', engine: 'rife' }), 24, 'rife', 48, { width: 1920, height: 1080 });
    expect(p['scale']).toBe('spline36');
    expect(p['cscale']).toBe('spline36');
  });
});
