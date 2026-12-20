/**
 * Phase 2 回归与行为单测：验证 FxController / RifeRuntime / PlaybackController 拆解及核心 Bug 修复。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isVfMatching, isRealDropOverload } from '../src/main/fx/fx-controller';

import { displayTitleOf } from '../src/main/playback/playback-controller';

const ROOT = join(__dirname, '..');

describe('Phase 2 · FxController 纯函数行为（vf 比对 & 真实丢帧熔断）', () => {
  it('isVfMatching 正确识别 VapourSynth params.file，换片不再误判重建滤镜链', () => {
    const mpvVf = [
      { enabled: true, name: 'vapoursynth', params: { file: 'starbase_mvtools_48.vpy', 'buffered-frames': '8' } },
    ];
    expect(isVfMatching(mpvVf, 'vapoursynth=file=starbase_mvtools_48.vpy:buffered-frames=8')).toBe(true);
    expect(isVfMatching(mpvVf, 'vapoursynth=file=starbase_mvtools_60.vpy:buffered-frames=8')).toBe(false);
    expect(isVfMatching(mpvVf, '')).toBe(false);
    expect(isVfMatching([], '')).toBe(true);
    expect(isVfMatching([{ enabled: false, name: 'vapoursynth', params: { file: 'x.vpy' } }], '')).toBe(true);
  });

  it('isVfMatching 兼容 Windows 反斜杠路径与 lavfi 图谱', () => {
    const winVf = [{ name: 'vapoursynth', params: { file: 'C:\\Users\\a\\starbase_mvtools_48.vpy' } }];
    expect(isVfMatching(winVf, 'vapoursynth=file=C:/Users/a/starbase_mvtools_48.vpy:buffered-frames=4')).toBe(true);

    const lavfi = [{ name: 'lavfi', params: { graph: 'minterpolate=fps=48:mi_mode=mci' } }];
    expect(isVfMatching(lavfi, 'lavfi=[minterpolate=fps=48:mi_mode=mci]')).toBe(true);
    expect(isVfMatching(lavfi, 'lavfi=[minterpolate=fps=60:mi_mode=mci]')).toBe(false);
  });

  it('isRealDropOverload 真实过载返回 true（熔断器不再是死代码），呈现层假丢帧返回 false', () => {
    // 3 秒墙钟只推进 1.5 秒（实时率 0.5 < 0.8）→ 真实过载，必须熔断
    expect(isRealDropOverload({
      nowMs: 13_000,
      windowStartWallMs: 10_000,
      windowStartPlaybackSec: 100.0,
      currentPlaybackSec: 101.5,
    })).toBe(true);

    // 3 秒墙钟推进 2.98 秒（实时率 0.99 ≥ 0.8）→ 呈现层假丢帧，不熔断
    expect(isRealDropOverload({
      nowMs: 13_000,
      windowStartWallMs: 10_000,
      windowStartPlaybackSec: 100.0,
      currentPlaybackSec: 102.98,
    })).toBe(false);

    // 窗口不足 2 秒 → 不判定
    expect(isRealDropOverload({
      nowMs: 10_500,
      windowStartWallMs: 10_000,
      windowStartPlaybackSec: 100.0,
      currentPlaybackSec: 100.1,
    })).toBe(false);

    // 无锚点 → 不判定
    expect(isRealDropOverload({
      nowMs: 13_000,
      windowStartWallMs: 10_000,
      windowStartPlaybackSec: null,
      currentPlaybackSec: 100.0,
    })).toBe(false);
  });
});

