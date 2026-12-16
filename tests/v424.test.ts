/**
 * v4.2.4：显卡 AI 补帧「发糊」根治的离线单测（0 网络）。
 *
 * 覆盖三件事：
 *  ① `rifeFlowWidth` 与 `starbase_rife.vpy` 的实测表**同一口径**（防两边写歪）；
 *  ② `fxToProps` 在「真补帧 + eco 档」时接管缩放器为 spline36，关补帧自动还原；
 *  ③ vpy 静态约束：没有 Bilinear、有 Spline36 / Interleave、没有 960 一刀切。
 */
import { readFileSync } from 'node:fs';
import { readSourceCluster } from './_src-read';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_FX_SETTINGS } from '../src/shared/types';
import { fxToProps, rifeFlowWidth, RIFE_FLOW_TABLE } from '../src/shared/fx-settings';

const ROOT = join(__dirname, '..');
const read = (p: string): string => readSourceCluster(p);
const vpy = read('assets/vs/starbase_rife.vpy');
/** 去掉 `#` 注释行 —— 注释里会提到旧实现（Bilinear / 960），不能误判 */
const vpyCode = vpy
  .split(/\r?\n/)
  .filter((l) => !/^\s*#/.test(l))
  .join('\n');

const fx = (patch: Record<string, unknown> = {}) => ({ ...DEFAULT_FX_SETTINGS, ...patch }) as typeof DEFAULT_FX_SETTINGS;

describe('v4.2.4 ①：流场宽度表（RTX 4060 Laptop 应用内实测）', () => {
  it('1080P 48fps → 1280（v4.2.5：1536 在应用内 playedRate=0.913）', () => {
    expect(rifeFlowWidth(1920, 48)).toBe(1280);
  });

  it('1080P 60fps → 1152（5/2 倍比 2× 贵 25%）', () => {
    expect(rifeFlowWidth(1920, 60)).toBe(1152);
  });

  it('4K 48fps → 1280', () => {
    expect(rifeFlowWidth(3840, 48)).toBe(1280);
  });

  it('4K 60fps → 896', () => {
    expect(rifeFlowWidth(3840, 60)).toBe(896);
  });

  it('小片源（<1000px）走原生，不降采样', () => {
    expect(rifeFlowWidth(854, 48)).toBe(854);
    expect(rifeFlowWidth(1280, 48)).toBe(1280);
  });

  it('宽度未知（0）时不乱猜', () => {
    expect(rifeFlowWidth(0, 48)).toBe(0);
  });

  it('对照表与函数口径一致', () => {
    for (const row of RIFE_FLOW_TABLE) {
      const w = row.maxWidth === 99999 ? 3840 : row.maxWidth === 1999 ? 1920 : 854;
      const fps = row.maxFps === 48 ? 48 : 60;
      const want = row.flow === 0 ? w : row.flow;
      expect(rifeFlowWidth(w, fps), `${w}@${fps}`).toBe(want);
    }
  });
});

describe('v4.2.4 ②：补帧开启时接管 GPU 缩放器', () => {
  it('rife + eco + 1080P → scale/cscale 变 spline36', () => {
    const p = fxToProps(fx({ smoothMotion: 'cinema2x', engine: 'rife' }), 24, 'rife', 48, { width: 1920, height: 1080 });
    expect(p['scale']).toBe('spline36');
    expect(p['cscale']).toBe('spline36');
    /** 降采样保持 mitchell（spline36 缩小会振铃） */
    expect(p['dscale']).toBe('mitchell');
  });

  it('rife + eco + 4K → 同样接管（1440 << 3840）', () => {
    const p = fxToProps(fx({ smoothMotion: 'cinema2x', engine: 'rife' }), 24, 'rife', 48, { width: 3840, height: 2160 });
    expect(p['scale']).toBe('spline36');
  });

  it('rife + 小片源（滤镜输出 = 原分辨率）→ 不接管，保持用户设置', () => {
    const p = fxToProps(fx({ smoothMotion: 'cinema2x', engine: 'rife' }), 24, 'rife', 48, { width: 854, height: 480 });
    expect(p['scale']).toBe('bilinear');
  });

  it('rife + cinema 档 → 用户自己的 spline36 不被改坏', () => {
    const p = fxToProps(
      fx({ smoothMotion: 'cinema2x', engine: 'rife', scaleQuality: 'cinema' }),
      24, 'rife', 48, { width: 1920, height: 1080 },
    );
    expect(p['scale']).toBe('spline36');
    expect(p['dscale']).toBe('mitchell');
  });

  it('rife + extreme 档 → 不动（ewa_lanczossharp 更锐）', () => {
    const p = fxToProps(
      fx({ smoothMotion: 'cinema2x', engine: 'rife', scaleQuality: 'extreme' }),
      24, 'rife', 48, { width: 1920, height: 1080 },
    );
    expect(p['scale']).toBe('ewa_lanczossharp');
  });

  it('CPU 补帧（cpu-mci）+ eco → 不动（它本来就是全分辨率输出）', () => {
    const p = fxToProps(fx({ smoothMotion: 'cinema2x', engine: 'cpu-mci' }), 24, 'cpu-mci', 48, { width: 1920, height: 1080 });
    expect(p['scale']).toBe('bilinear');
    expect(p['cscale']).toBe('bilinear');
  });

  it('关补帧后立刻恢复用户原设置', () => {
    const on = fxToProps(fx({ smoothMotion: 'cinema2x', engine: 'rife' }), 24, 'rife', 48, { width: 1920, height: 1080 });
    const off = fxToProps(fx({ smoothMotion: 'off' }), 24, 'off', 0, { width: 1920, height: 1080 });
    expect(on['scale']).toBe('spline36');
    expect(off['scale']).toBe('bilinear');
    expect(off['vf']).toBe('');
  });
});

describe('v4.2.4 ③：starbase_rife.vpy 静态约束', () => {
  it('**没有任何 Bilinear**（三重揉糊的根因）', () => {
    expect(vpyCode).not.toMatch(/resize\.Bilinear/);
  });

  it('进出 RIFE 的缩放/格式转换都用 Spline36', () => {
    expect(vpyCode).toContain('core.resize.Spline36');
    /** 进 RIFE（YUV→RGBS）与出 RIFE（→原格式）各一次 */
    const n = (vpyCode.match(/core\.resize\.Spline36/g) || []).length;
    expect(n).toBeGreaterThanOrEqual(2);
  });

  it('不再有一刀切 960（旧实现）', () => {
    expect(vpyCode).not.toContain('_FLOW_W = 960');
    expect(vpyCode).toContain('_FLOW_TABLE');
    /** v4.2.5：表换成应用内实测值（1536 在应用里 0.913，已降档） */
    expect(vpyCode).toContain('1280');
    expect(vpyCode).toContain('1152');
    expect(vpyCode).toContain('896');
  });

  it('2× 整数倍且有原生分辨率时偶数帧直通（Interleave）', () => {
    expect(vpyCode).toContain('core.std.Interleave([src, interp_yuv[1::2]])');
    expect(vpyCode).toContain('fn == 2 and fd == 1');
  });

  it('降采样管线**以流场尺寸输出**，不把低分辨率结果 CPU 放大回原尺寸', () => {
    /** 旧实现：`core.resize.Bilinear(interp, width=_OUT_W, ...)`（_OUT_W 封顶 1080p/720p）*/
    expect(vpyCode).not.toContain('_OUT_W');
    expect(vpyCode).toContain('out = core.resize.Spline36(interp, format=src.format.id');
  });

  it('uhd 默认开启且可被环境变量覆盖（实测表就是 uhd=1 跑的）', () => {
    expect(vpyCode).toContain("os.environ.get('STARBASE_RIFE_UHD')");
    expect(vpyCode).toMatch(/_uhd = bool\(_uhd_env == 1\) if _uhd_env >= 0 else True/);
  });

  it('实测表注释里写明了判据与淘汰档位（防后人拍脑袋改）', () => {
    expect(vpy).toContain('16 秒稳态');
    expect(vpy).toContain('1728');
    expect(vpy).toContain('1600');
  });
});

describe('v4.2.4 ④：主进程会把新脚本覆盖同步到 userData', () => {
  it('prepareRifeScript 每次都覆盖 48/50/60 三份（Phase 2 异步非阻塞）', () => {
    const main = read('src/main/main.ts');
    expect(main).toContain("copyFile(from, join(workDir, 'starbase_rife.vpy'))");
    expect(main).toContain('[48, 50, 60].map((fps) => copyFile(from, join(workDir, `starbase_rife_${fps}.vpy`)))');
  });

  it('writeRifeConfig 在 fps>0 时也覆盖命名副本（老用户升级立即生效）', () => {
    const main = read('src/main/main.ts');
    expect(main).toContain('await copyFile(rifeSrc, named);');
  });
});
