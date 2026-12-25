import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..');
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8').replace(/\r\n/g, '\n');

describe('v4.6.10 跨端一起看、历史续播、补帧与全屏选集回归护栏', () => {
  it('① 置顶房间优先于 lastRoomCode（防止测试/临时房间劫持一键重连）', () => {
    const svc = read('src/main/watch-party/service.ts');
    const at = svc.indexOf('async joinRemembered()');
    expect(at).toBeGreaterThan(-1);
    const body = svc.slice(at, at + 450);
    expect(body.indexOf('r.pinned')).toBeGreaterThan(-1);
    expect(body.indexOf('r.pinned')).toBeLessThan(body.indexOf('this.config.lastRoomCode'));

    const pill = read('src/renderer/app/WatchPartyPill.tsx');
    expect(pill).toContain('s.savedRooms.find((r) => r.pinned)?.code || s.lastRoomCode');
  });

  it('② state_snapshot 暂停态且本机播另一部片时仍发 sync-media 拉片', () => {
    const svc = read('src/main/watch-party/service.ts');
    expect(svc).not.toContain('if (local && this.playback?.paused) {');
  });

  it('③ 同剧合并后切到其他集不复用上一集进度', () => {
    const ctrl = read('src/main/playback/playback-controller.ts');
    expect(ctrl).toContain('const sameEpisode =');
    expect(ctrl).toContain('h.episodeFid === ep.fid');
    expect(ctrl).toContain('切换到新集，不复用上一集进度');
  });

  it('④ 发现页「继续观看」卡片渲染 episodeLabel，且历史迁移不把 rawShare URL 喂给 formatEpisodeLabel', () => {
    const card = read('src/renderer/app/discover/PosterCard.tsx');
    expect(card).toContain('props.entry?.episodeLabel');
    expect(card).toContain('data-role="resume-ep"');

    const store = read('src/main/library/store.ts');
    expect(store).not.toContain('formatEpisodeLabel(h.episodeName || rawShare');
  });

  it('⑤ 外部干净片名优先于脏 ctx.shareTitle，历史续播透传 browseContext', () => {
    const ctrl = read('src/main/playback/playback-controller.ts');
    expect(ctrl).toContain('!isWeakTitle(prep.title) ? prep.title : (ctx?.shareTitle || prep.title)');

    const acts = read('src/renderer/app/use-playback-actions.ts');
    const at = acts.indexOf('const resumeFromHistory');
    expect(at).toBeGreaterThan(-1);
    const body = acts.slice(at, at + 4200);
    expect(body).toContain('browseContext: r.data.browseContext ?? null');
  });

  it('⑥ 全屏 HUD 切子目录校验 shareId、支持搜索框输入且唤醒补推不丢选集', () => {
    const q = read('src/main/quark/service.ts');
    const at = q.indexOf('activeBrowsePage()');
    expect(at).toBeGreaterThan(-1);
    expect(q.slice(at, at + 260)).toContain('page.shareId !== ctx.shareId');

    const menu = read('src/renderer/player/HudEpisodesMenu.tsx');
    expect(menu).toContain('hudTypingFocus(true)');
    expect(menu).toContain('playBrowsedEpisode(r.i)');

    const mainTs = read('src/main/main.ts');
    const snapAt = mainTs.indexOf('const pushHudSnapNow');
    expect(mainTs.slice(snapAt, snapAt + 950)).toContain('quark.hudEpisodes()');
  });

  it('⑦ 手动补帧失败具备 vf 清空回退 + 补帧蓝点不依赖已删 sharpen + ShareBrowserModal 声明模态锁', () => {
    const fx = read('src/main/fx/fx-controller.ts');
    expect(fx).toContain('手动开启补帧滤镜挂载失败，已回退为原生直出');

    const ps = read('src/renderer/app/PlayerStage.tsx');
    expect(ps).not.toContain('s.sharpen');

    const modal = read('src/renderer/app/ShareBrowserModal.tsx');
    expect(modal).toContain("stage:setModalOpen', true");
    expect(modal).toContain("stage:setModalOpen', false");
  });
});
