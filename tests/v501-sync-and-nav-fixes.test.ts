import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..');

describe('v5.0.1 PC 同步锚点防拉锯 + 网盘遮挡发现页修复回归', () => {
  it('WatchPartyService 仅首位观影成员周期推 anchor，且卡顿恢复 0ms 推锚点与本地恢复主动拉锚点', () => {
    const src = readFileSync(join(ROOT, 'src/main/watch-party/service.ts'), 'utf8');
    expect(src).toContain('private isAuthoritativeClockLeader(): boolean');
    expect(src).toContain('if (!this.isAuthoritativeClockLeader()) return;');
    expect(src).toContain('this.requestLiveAnchor();');
    expect(src).toContain('this.sendAnchor(null);');
  });

  it('App.tsx 的搜盘源管理与顶栏搜索一律走 goto("discover") 停播清屏，且不超 600 行上限', () => {
    const src = readFileSync(join(ROOT, 'src/renderer/app/App.tsx'), 'utf8').replace(/\r\n/g, '\n');
    const lines = src.split(/\r?\n/).length;
    expect(lines).toBeLessThan(600);
    expect(src).toContain("const cbPanManage = useCallback(() => {\n    goto('discover');");
    expect(src).toContain("const cbCmdSearch = useCallback((q: string) => {\n    uiActions.pushDiscoverSearch(q);\n    goto('discover');");
    expect(src).toContain("const cbCmdPanDirect = useCallback((q: string) => {\n    uiActions.pushDiscoverSearch(q);\n    goto('discover');");
    expect(src).not.toContain("uiActions.setNav('discover')");
  });

  it('PanSourcesDialog 声明 stage:setModalOpen 模态锁，杜绝原生 mpv 窗口遮挡搜盘源弹窗', () => {
    const src = readFileSync(join(ROOT, 'src/renderer/app/PanSearch.tsx'), 'utf8');
    expect(src).toContain("stage:setModalOpen', true");
    expect(src).toContain("stage:setModalOpen', false");
  });

  it('use-playback-actions 与 QuarkPage 保证点网盘起播必切 quark 路由、超时失败必停 mpv、记录续播带 pdirFid', () => {
    const act = readFileSync(join(ROOT, 'src/renderer/app/use-playback-actions.ts'), 'utf8');
    const qp = readFileSync(join(ROOT, 'src/renderer/app/QuarkPage.tsx'), 'utf8');
    expect(act).toContain("if (uiStore.getState().nav !== 'quark') uiActions.setNav('quark');");
    expect(act).toContain("void bridge().invoke('mpv:stop').catch");
    expect(act).toContain('const ownPdir = String(h.pdirFid || h.dirFid');
    expect(qp).toContain('if (playSeq !== playbackActions.currentPlaySession()) return;');
  });
});
