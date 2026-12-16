/**
 * L1 单测：**v3.3.1 的 4K DV 黑屏 + 播放发卡**两处手术。
 *
 * 故障一（黑屏）：`target-colorspace-hint=yes` + `vo=gpu-next` + `gpu-api=d3d11`
 * 在 SDR 桌面上给 DV 片强开 HDR 交换链 → D3D11 flip model 把帧塞进硬件
 * 覆盖层 → 桌面 `CopyFromScreen` 抓到纯黑，**用户肉眼也是黑屏**。
 *
 * 故障二（发卡）：`mpv-engine.ts` 硬编码 `--hdr-compute-peak=yes` +
 * `--video-sync=display-resample`，加上 `DEFAULT_FX_SETTINGS` 出厂就是
 * `smoothMotion:'on'` + `scaleQuality:'cinema'`，再加 `display-fps-override`
 * 被硬锁到 48Hz（165Hz 屏的非约数）—— 3 秒丢 15 帧。
 */
import { describe, it, expect } from 'vitest';
import { readSourceCluster } from './_src-read';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_FX_SETTINGS, FX_SCHEMA_VERSION } from '../src/shared/types';
import { fxToProps, migrateFxFromDisk, normalizeFx, smoothMotionTargetFps } from '../src/shared/fx-settings';

const ROOT = join(__dirname, '..');
const read = (p: string): string => readSourceCluster(p);

/** 去掉注释行，只留代码（注释里会解释"原来是 yes"，全文搜会误判） */
function codeOnly(src: string): string {
  return src.split('\n')
    .filter((l) => {
      const t = l.trim();
      return !t.startsWith('*') && !t.startsWith('//') && !t.startsWith('/*');
    })
    .join('\n');
}

describe('① 4K DV 屏纯黑：HDR 交换链必须关死', () => {
  const engineCode = codeOnly(read('src/main/stage/mpv-engine.ts'));

  it('引擎启动参数：target-colorspace-hint=no 且**代码里不存在 yes**', () => {
    expect(engineCode).toContain("'--target-colorspace-hint=no'");
    expect(engineCode).not.toContain('target-colorspace-hint=yes');
  });

  it('引擎启动参数：hdr-compute-peak=no 且不存在 yes', () => {
    expect(engineCode).toContain("'--hdr-compute-peak=no'");
    expect(engineCode).not.toContain('hdr-compute-peak=yes');
  });

  it('任意增强档位组合都下发 no（fxToProps 全覆盖）', () => {
    const modes = ['off', 'light', 'standard', 'smooth'] as const;
    const hdrs = [true, false];
    const scales = ['eco', 'cinema', 'extreme'] as const;
    for (const smoothMotion of modes) {
      for (const hdrAuto of hdrs) {
        for (const scaleQuality of scales) {
          const p = fxToProps({ ...DEFAULT_FX_SETTINGS, smoothMotion, hdrAuto, scaleQuality });
          expect(p['target-colorspace-hint']).toBe('no');
          expect(p['hdr-compute-peak']).toBe('no');
        }
      }
    }
  });

  it('falback 不变：仍是 gpu-next + d3d11（tone-mapping 质量靠它）', () => {
    expect(engineCode).toContain("'--vo=gpu-next'");
    expect(engineCode).toContain("'--gpu-api=d3d11'");
    expect(engineCode).toContain("'--tone-mapping=bt.2446a'");
  });

  it('hwdec 用 d3d11va-copy（帧回读内存，窗口参与 DWM 合成）', () => {
    expect(engineCode).toContain("'--hwdec=d3d11va-copy'");
    /** 零拷贝直通是黑屏的另一半：帧留在 GPU 私有纹理里 */
    expect(engineCode).not.toContain("'--hwdec=d3d11va'");
    expect(engineCode).not.toContain("'--hwdec=auto-safe'");
  });
});

describe('② 撤销像素门禁的放水兜底', () => {
  const gate = read('tools/_pixel-gate.cjs');

  it('⚠ 不再有"桌面全黑但 mpv 帧有画就判过"的分支', () => {
    /**
     * 用户原话：屏幕和 CopyFromScreen 必须看到真实清晰彩色画面，
     * 严禁靠 `screenshot-to-file` 绕过。
     */
    expect(gate).not.toContain('hdrBlind');
    expect(gate).not.toContain('mpvFrame');
    expect(gate).not.toContain('diagScreenshot');
  });

  it('桌面非黑 > 5% 才是硬判据', () => {
    expect(gate).toContain('const hasPicture = (nb, mx) => nb > 5 || mx >= 12;');
    expect(gate).toContain("add('桌面截图非纯黑像素 > 5%'");
  });

  it('只保留 PrintWindow 一条豁免（那是抓取限制，不是上屏失败）', () => {
    expect(gate).toContain('const desktopBlind = deskNonBlack <= 5 && pwUsable && pwNonBlack > 5;');
  });

  it('稳定性采样只走桌面/PrintWindow，不再切到导出帧', () => {
    expect(gate).not.toContain("source: 'mpvFrame'");
    expect(gate).toContain('const p = await sampler.measure(rect, { step: step + 2, fg: opts.fg, pw: true });');
  });
});

describe('③ 播放发卡：引擎默认轻载', () => {
  const engineCode = codeOnly(read('src/main/stage/mpv-engine.ts'));

  it('默认 video-sync=audio + interpolation=no（不追刷新率）', () => {
    expect(engineCode).toContain("'--video-sync=audio'");
    expect(engineCode).toContain("'--interpolation=no'");
    /** display-resample 是"每秒渲染 165 张 4K 帧"的来源 */
    expect(engineCode).not.toContain("'--video-sync=display-resample'");
  });

  it('增强项只从 startupArgs() 注入（不在引擎里硬编码重负载）', () => {
    expect(engineCode).toContain('...this.startupArgs()');
    /** 引擎不该自己写 scaler —— 那是用户配置的职责 */
    expect(engineCode).not.toContain("'--scale=spline36'");
    expect(engineCode).not.toContain("'--tscale=oversample'");
  });

  it('缓冲区仍保留（4K 网络片的命脉，别顺手削掉）', () => {
    expect(engineCode).toContain("'--demuxer-max-bytes=256MiB'");
    expect(engineCode).toContain("'--demuxer-max-back-bytes=64MiB'");
    expect(engineCode).toContain("'--demuxer-readahead-secs=30'");
  });
});

describe('④ 出厂默认：流畅优先', () => {
  it('smoothMotion=off / scaleQuality=eco / 其余关', () => {
    expect(DEFAULT_FX_SETTINGS.smoothMotion).toBe('off');
    expect(DEFAULT_FX_SETTINGS.scaleQuality).toBe('eco');
    expect(DEFAULT_FX_SETTINGS.deband).toBe(false);
    expect(DEFAULT_FX_SETTINGS.sharpen).toBe('off');
    expect(DEFAULT_FX_SETTINGS.colorStyle).toBe('natural');
  });

  it('hdrAuto 默认 false —— 仍下发 spline/peak=no 保住 DV 不黑屏', () => {
    expect(DEFAULT_FX_SETTINGS.hdrAuto).toBe(false);
    const on = fxToProps({ ...DEFAULT_FX_SETTINGS, hdrAuto: true });
    expect(on['tone-mapping']).toBe('bt.2446a');
    /** 不开峰值、不要求系统切 HDR */
    expect(on['hdr-compute-peak']).toBe('no');
    expect(on['target-colorspace-hint']).toBe('no');
  });

  it('默认配置就是轻载：video-sync=audio + bilinear', () => {
    const p = fxToProps(DEFAULT_FX_SETTINGS);
    expect(p['video-sync']).toBe('audio');
    expect(p['interpolation']).toBe(false);
    expect(p['scale']).toBe('bilinear');
    expect(p['cscale']).toBe('bilinear');
    expect(p['dscale']).toBe('bilinear');
  });

  it('带当前 schemaVersion', () => {
    expect(DEFAULT_FX_SETTINGS.schemaVersion).toBe(FX_SCHEMA_VERSION);
    /** v3.5.1 起升到 3：让可能卡在 smoothMotion:'on' 的 v3.5.0 旧配置安全重置 */
    expect(FX_SCHEMA_VERSION).toBeGreaterThanOrEqual(4);
  });
});

describe('⑤ schema 迁移：盘上的老重负载必须被清掉', () => {
  it('无版本号的旧配置 → 整份重置为轻载并标记 migrated', () => {
    const legacy = {
      smoothMotion: 'light', sharpen: 'off', scaleQuality: 'cinema',
      deband: false, colorStyle: 'natural', hdrAuto: false,
    };
    const m = migrateFxFromDisk(legacy);
    expect(m.migrated).toBe(true);
    expect(m.settings).toEqual(DEFAULT_FX_SETTINGS);
  });

  it('v1 显式标注也要迁移', () => {
    const m = migrateFxFromDisk({ smoothMotion: 'on', scaleQuality: 'cinema', schemaVersion: 1 });
    expect(m.migrated).toBe(true);
    expect(m.settings.smoothMotion).toBe('off');
  });

  it('上一版（v2）也迁移：那条 smoothMotion:on 正是打爆显卡的配置', () => {
    const v2 = {
      smoothMotion: 'light', sharpen: 'strong', scaleQuality: 'extreme',
      deband: true, colorStyle: 'vivid', hdrAuto: false, schemaVersion: 2,
    };
    const m = migrateFxFromDisk(v2);
    expect(m.migrated).toBe(true);
    expect(m.settings.smoothMotion).toBe('off');
    expect(m.settings).toEqual(DEFAULT_FX_SETTINGS);
  });

  it('当前版本 → 不动（用户自己选的档位要保住）', () => {
    const cur = {
      smoothMotion: 'fps60', sharpen: 'strong', scaleQuality: 'extreme',
      deband: true, colorStyle: 'vivid', hdrAuto: false, schemaVersion: FX_SCHEMA_VERSION,
    };
    const m = migrateFxFromDisk(cur);
    expect(m.migrated).toBe(false);
    expect(m.settings.smoothMotion).toBe('fps60');
    expect(m.settings.scaleQuality).toBe('extreme');
    expect(m.settings.sharpen).toBe('strong');
    expect(m.settings.deband).toBe(true);
  });

  it('同一 schemaVersion 下的旧档位名仍被平滑迁移（不重置其它字段）', () => {
    const m = migrateFxFromDisk({
      smoothMotion: 'light', sharpen: 'strong', scaleQuality: 'extreme',
      deband: true, colorStyle: 'vivid', hdrAuto: false, schemaVersion: FX_SCHEMA_VERSION,
    });
    expect(m.migrated).toBe(false);
    expect(m.settings.smoothMotion).toBe('cinema2x');
    expect(m.settings.sharpen).toBe('strong');
    expect(m.settings.scaleQuality).toBe('extreme');
  });

  it('非法字段在合法版本里仍被规整（不把脏值喂给 mpv）', () => {
    const m = migrateFxFromDisk({ smoothMotion: 'maybe', scaleQuality: 42, schemaVersion: FX_SCHEMA_VERSION });
    expect(m.settings.smoothMotion).toBe(DEFAULT_FX_SETTINGS.smoothMotion);
    expect(m.settings.scaleQuality).toBe(DEFAULT_FX_SETTINGS.scaleQuality);
  });

  it('FxStore 读盘走的是 migrateFxFromDisk 并立刻回写', () => {
    const store = codeOnly(read('src/main/stage/fx-store.ts'));
    expect(store).toContain('migrateFxFromDisk(JSON.parse(txt) as unknown)');
    expect(store).toContain('if (m.migrated)');
    expect(store).toContain('this.save()');
  });

  it('normalizeFx 总是带上当前版本号（新写入的文件不会被再次迁移）', () => {
    expect(normalizeFx({ smoothMotion: 'light' }).schemaVersion).toBe(FX_SCHEMA_VERSION);
  });
});

describe('⑥ 删掉 48Hz 硬锁', () => {
  it('165Hz 屏 + 24fps → 不覆盖（0），不再返回 48', () => {
    expect(smoothMotionTargetFps(24, true, 165)).toBe(0);
    expect(smoothMotionTargetFps(24, true, 165)).not.toBe(48);
  });

  it('补帧关闭时一律 0', () => {
    expect(smoothMotionTargetFps(24, false, 120)).toBe(0);
    expect(smoothMotionTargetFps(24, false, 60)).toBe(0);
  });

  it('能整除的真实刷新率才覆盖（120Hz/24fps → 120）', () => {
    expect(smoothMotionTargetFps(24, true, 120)).toBe(120);
    expect(smoothMotionTargetFps(30, true, 60)).toBe(60);
  });

  it('结果一定是真实刷新率的约数（这条守"绝不锁非约数"）', () => {
    const panels = [60, 100, 120, 144, 165, 240];
    const sources = [23.976, 24, 25, 30, 50, 60];
    for (const disp of panels) {
      for (const src of sources) {
        const t = smoothMotionTargetFps(src, true, disp);
        if (t === 0) continue;
        const div = disp / t;
        expect(Number.isInteger(div) || Math.abs(div - Math.round(div)) < 0.01).toBe(true);
      }
    }
  });

  it('ipc 里的 applySmoothMotionTarget 会写 0（清掉旧值）', () => {
    const ipc = codeOnly(read('src/main/ipc.ts'));
    expect(ipc).toContain("await this.mpv.applyProps({ 'display-fps-override': target });");
    expect(ipc).toContain("await this.mpv.applyProps({ 'display-fps-override': 0 });");
    /** 必须同时读屏幕刷新率，否则算不出"能不能整除" */
    expect(ipc).toContain("'container-fps', 'display-fps'");
  });
});

describe('⑦ 清理遗留', () => {
  it('仓库根目录不再有 _drive.ps1', () => {
    const fs = require('node:fs') as typeof import('node:fs');
    expect(fs.existsSync(join(ROOT, '_drive.ps1'))).toBe(false);
  });
});
