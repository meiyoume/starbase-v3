import { describe, it, expect } from 'vitest';
import { readSourceCluster } from './_src-read';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanDoubanTitle, searchKeywordCandidates } from '../src/shared/discover';
import { DEFAULT_PAN_SOURCES, PanSearchService } from '../src/main/discover/pan-search';

const ROOT = join(__dirname, '..');
const read = (p: string): string => readSourceCluster(p);
/** 去掉注释再断言，避免"注释里提到旧写法"造成假绿/假红 */
const codeOnly = (s: string): string =>
  s.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter((l) => !/^\s*(\/\/|\*)/.test(l)).join('\n');

/* ============================================================
   ① 增强链统一入口 syncFxForCurrentMedia
   ============================================================ */
describe('v4.0.0 ①：增强链统一入口', () => {
  it('syncFxForCurrentMedia 存在，且三条路径都调它', () => {
    const ipc = codeOnly(read('src/main/ipc.ts'));
    expect(ipc).toContain('private async syncFxForCurrentMediaInner(): Promise<void>');
    /** mpv:load / playPrepared / quark:setQuality 各一次 */
    expect((ipc.match(/void this\.fxController\.syncForCurrentMedia\(\)/g) || []).length).toBeGreaterThanOrEqual(3);
    /** 换档后必须重算（4K → 1080P 要自动恢复真补帧） */
    expect(ipc).toContain('换档后重算增强链异常');
    expect(ipc).toContain('夸克起播后重算增强链异常');
  });

  it('重算后会推状态给界面 + 同步 OSD 开关', () => {
    const ipc = read('src/main/ipc.ts');
    const at = ipc.indexOf('private async syncFxForCurrentMediaInner(');
    expect(at).toBeGreaterThan(-1);
    const body = ipc.slice(at, at + 5600);
    expect(body).toContain('this.pushFxToUi()');
    expect(body).toContain('armFxDropWatch');
    expect(body).toMatch(/if \(cur0\.fpsOsd\) this\.startFpsOsd\(\); else this\.stopFpsOsd\(\);/);
  });

  it('mpv:load 不再留旧的 99 行内联增强块', () => {
    const ipc = codeOnly(read('src/main/ipc.ts'));
    const at = ipc.indexOf('async loadMpv(');
    const body = ipc.slice(at, at + 1400);
    expect(body).toContain('void this.fxController.syncForCurrentMedia()');
    expect(body).not.toContain('applyFxDiff(');
  });
});
