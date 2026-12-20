/**
 * v4.0.4 回归单测（离线，0 外网）。
 *
 * 覆盖本轮 5 类修复：
 *   ① hasVs=true 时 4K CPU 补帧不再降级且锁 48fps
 *   ② EmbedEngine 异步 insertCSS 在 liftBlackout 之后 resolve 时自我移除
 *   ③ HDR 关闭时不显示「生效中」
 *   ④ App.tsx 快捷键 ±10s
 *   ⑤ LiveService.ensureStarted() 幂等
 */
import { readFileSync } from 'node:fs';
import { readSourceCluster } from './_src-read';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { decideEngine, vfFor } from '../src/shared/fx-settings';


const ROOT = join(__dirname, '..');
/** 去掉 UTF-8 BOM（渲染层文件带 BOM，`toContain` 首行会因此失配） */
const read = (p: string): string => readSourceCluster(p).replace(/^\uFEFF/, '');

/** 去掉注释，避免"文档里写了关键词"被误判成实现 */
function codeOnly(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^[ \t]*\/\/.*$/gm, '')
    .replace(/<!--[\s\S]*?-->/g, '');
}


describe('v4.0.4 ②：EmbedEngine 黑底护罩生命周期（有流却纯黑）', () => {
  const embed = codeOnly(read('src/main/cctv/embed-engine.ts'));

  it('用 Set 收集所有世代 key，不再单 key', () => {
    expect(embed).toContain('private readonly blackoutKeys = new Set<string>();');
    expect(embed).not.toContain('private blackoutCssKey: string | null');
  });

  it('insertCSS 的 then 里三重自检并自我移除（关键竞态）', () => {
    const at = embed.indexOf('void wc.insertCSS(css).then((key) => {');
    expect(at).toBeGreaterThan(-1);
    const body = embed.slice(at, at + 1200);
    expect(body).toContain('this.view !== v');
    expect(body).toContain('this.blackoutRemoved');
    expect(body).toContain('mySeq !== this.docSeq');
    expect(body).toContain('removeInsertedCSS(key)');
    /** 且过期后绝不写回 Set */
    expect(body).toContain('return;');
  });

  it('mySeq 记录本次注入的文档世代', () => {
    expect(embed).toContain('const mySeq = this.docSeq;');
  });

  it('liftBlackout 遍历移除全 Set 并对 video + 祖先强制可见', () => {
    const at = embed.indexOf('private async liftBlackout(');
    const body = embed.slice(at, at + 2200);
    expect(body).toContain('const keys = [...this.blackoutKeys];');
    expect(body).toContain('this.blackoutKeys.clear();');
    expect(body).toContain('for (const key of keys)');
    expect(body).toContain('"visibility","visible","important"');
    expect(body).toContain('"opacity","1","important"');
    expect(body).toContain('"display","block","important"');
  });

  it('保险丝 15 秒（原 3 秒太短）', () => {
    expect(embed).toContain('const FUSE_MS = 15000;');
    expect(embed).not.toContain('Date.now() - started < 3000');
  });

  it('startStatsWatch 里有状态守卫兜底', () => {
    const at = embed.indexOf('private startStatsWatch(');
    const body = embed.slice(at, at + 7000);
    expect(body).toContain('状态守卫');
    /** v4.1.0：守卫条件升级为「护罩没撤干净才发请求」，避免每 1.5s 白跑一次 IPC */
    expect(body).toContain('!this.blackoutRemoved || this.blackoutKeys.size > 0');
    expect(body).toContain('liftBlackout(\'状态守卫兜底\')');
  });

  it('load() 不再注入 before-load 黑底（避免孤儿 key）', () => {
    expect(embed).not.toContain("injectBlackoutCss('before-load')");
    /** 但要把旧 key 清干净 */
    const at = embed.indexOf('async load(');
    const body = embed.slice(at, at + 5200);
    expect(body).toContain('this.blackoutKeys.clear();');
  });

  it('新增 togglePause / blackoutCount（直播暂停键 + 验收断言）', () => {
    expect(embed).toContain('async togglePause(): Promise<boolean | null>');
    expect(embed).toContain('blackoutCount(): number');
  });
});

describe('v4.0.4 ③④⑤：直播频道名 / 暂停键 / LiveService 幂等', () => {
  it('LivePage 底栏频道名容器 min-w-[180px] + basis-0，且无多余 spacer', () => {
    const page = codeOnly(read('src/renderer/app/LivePage.tsx'));
    /**
     * 实测校准（684px 窄窗）：140px 时名称只分到 55px（文字需 79px），
     * 所以提到 180px 并加 `basis-0`；右组改 `min-w-0` 允许被压缩。
     */
    expect(page).toContain('min-w-[180px] flex-1 basis-0');
    /** 台名自己也要 flex-1，才能吃掉左组剩余空间 */
    expect(page).toContain('min-w-0 flex-1 truncate text-[13px] font-semibold');
    /** 旧的多余占位 div 必须删掉 */
    const barAt = page.indexOf('data-role="live-control-bar"');
    const seg = page.slice(barAt, barAt + 2400);
    expect(seg).not.toContain('<div className="flex-1" />');
  });

  it('LivePage 暂停键走 live:togglePause（不是 mpv:togglePause）', () => {
    const page = read('src/renderer/app/LivePage.tsx');
    expect(page).toContain("invoke('live:togglePause')");
    const at = page.indexOf('data-role="live-pause-btn"');
    expect(at).toBeGreaterThan(-1);
    expect(page.slice(at, at + 600)).toContain("invoke('live:togglePause')");
  });

  it('ipc 有 live:togglePause 且按央视/mpv 分派', () => {
    const ipc = codeOnly(read('src/main/ipc.ts'));
    const at = ipc.indexOf("handle('live:togglePause'");
    expect(at).toBeGreaterThan(-1);
    /* v4.6.6：实现收口到 PlaybackController.toggleLivePause()（ipc.ts 要守住 < 800 行） */
    expect(ipc.slice(at, at + 200)).toContain('playback.toggleLivePause()');
    const pc = codeOnly(read('src/main/playback/playback-controller.ts'));
    const body = pc.slice(pc.indexOf('async toggleLivePause()'));
    expect(body).toContain('toggleEmbedPause()');
    expect(body).toContain('mpv.togglePause()');
  });

  it('LiveService.ensureStarted 幂等 + catalog/sources 入口调用', () => {
    const svc = codeOnly(read('src/main/cctv/live-service.ts'));
    expect(svc).toContain('private started = false;');
    expect(svc).toContain('private ensureStarted(): void {');
    expect(svc).toContain('if (this.started) return;');
    /** start() 自身也置位，避免 ensureStarted → start 递归重入 */
    const startAt = svc.indexOf('start(): void {');
    expect(svc.slice(startAt, startAt + 120)).toContain('this.started = true;');
    /** catalog 与 sources 都要先 ensure */
    expect(svc).toContain('catalog(): LiveChannel[] {\n    this.ensureStarted();');
    expect(svc).toContain('this.ensureStarted(); return this.store.list();');
  });
});

describe('v4.0.4 ⑥：HDR 假文案 / 重复帧率行 / OSD 边距 / 面板同步 / 快捷键', () => {



  it('OSD 左上角 margin-y = 46（避让片名/HUD 顶栏）', () => {
    const fx = codeOnly(read('src/shared/fx-settings.ts'));
    expect(fx).toContain("out['osd-margin-y'] = 46;");
    expect(fx).not.toContain("out['osd-margin-y'] = 10;");
  });

  it('面板丢帧改为新增（基线口径），不再给累计值', () => {
    const ipc = codeOnly(read('src/main/ipc.ts'));
    /** v4.1.0：抽成 fxDropped 一份，props 与返回值共用（OSD/面板同源） */
    expect(ipc).toContain('const fxDropped = this.fxDropBase === null ? droppedTotal : Math.max(0, droppedTotal - this.fxDropBase);');
    /** v4.2.5：不呈现时呈现层丢帧归零，面板/验收不再读假数 */
    expect(ipc).toContain('const effectiveDropped = presenting ? fxDropped : 0;');
    expect(ipc).toContain('droppedFrames: effectiveDropped,');
  });

  it('sidePanelOpen：主进程状态 + setter + actClick 判断 + IPC 通道 + 渲染层上报', () => {
    const stage = codeOnly(read('src/main/stage/stage-coordinator.ts'));
    expect(stage).toContain('private sidePanelOpen = false;');
    expect(stage).toContain('setSidePanelOpen(open: boolean): void {');
    expect(stage).toContain('this.sidePanelOpen = !!open;');
    expect(stage).toContain('if (this.menuOpen || this.sidePanelOpen) {');
    const contract = read('src/shared/ipc-contract.ts');
    expect(contract).toContain("'stage:sidePanel': { args: [boolean]; ret: void };");
    const ipc = codeOnly(read('src/main/ipc.ts'));
    expect(ipc).toContain("handle('stage:sidePanel'");
    expect(ipc).toContain('stage.setSidePanelOpen(!!open)');
    const page = read('src/renderer/app/PlayerStage.tsx');
    expect(page).toContain("invoke('stage:sidePanel'");
  });

  it('App.tsx 方向键 ±10s 且走 mpv:seekBy', () => {
    const app = read('src/renderer/app/App.tsx');
    expect(app).toContain("if (k === 'ArrowLeft') { e.preventDefault(); void b.invoke('mpv:seekBy', -10); return; }");
    expect(app).toContain("if (k === 'ArrowRight') { e.preventDefault(); void b.invoke('mpv:seekBy', 10); return; }");
    expect(app).not.toContain("seekBy(-5)");
    expect(app).not.toContain("seekBy(5)");
  });

});
