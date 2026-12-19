/**
 * **v4.4.0 专项回归单测**：
 *  ① 搜盘三路并行首包提速（PanSou 插件极速 / TG 极速 / 全库）与夸克只读 250ms 限速覆盖；
 *  ② 夸克分享按文件夹懒加载浏览（还原《凡人修仙传》`001-176` 子文件夹 + 根目录 `177~205`）、
 *     单外壳自动穿透、5 分钟热缓存、`playShareFile` 精准播指定文件夹集数并保留 `browseContext`；
 *  ③ 退出播放竞态防后台偷播：`stopMpv()` 同步 `cancelPendingPlay()`、待播代次拦截与 `stage.play` 期间退出回收；
 *  ④ 前端对齐安卓版：`ShareBrowserModal`、播放页右侧文件夹选集栏、加载期取消按钮与移除后台静默 8 源乱切。
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { ok } from '../src/shared/types';
import {
  DEFAULT_PAN_SOURCES,
  PANSOU_FAST_ENDPOINT,
  PANSOU_TG_FAST_ENDPOINT,
  PANSOU_FULL_ENDPOINT,
  PanSearchService,
} from '../src/main/discover/pan-search';
import { RateLimitedHttpClient } from '../src/main/net/http-client';
import { GAP_SAME_HOST_MS } from '../src/shared/constants';
import { QuarkService } from '../src/main/quark/service';
import type { QuarkEntry } from '../src/shared/ipc-contract';
import { PlaybackController } from '../src/main/playback/playback-controller';

const ROOT = join(__dirname, '..');
const readText = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');

describe('v4.4.0 ① 搜盘三路并行首包提速 + 夸克只读快速通道', () => {
  it('默认源包含 PanSou 插件极速 / TG 极速 / 全库三路端点，且全部指向 api.pansou.io', () => {
    expect(PANSOU_FAST_ENDPOINT).toContain('plugins=melost,yunso');
    expect(PANSOU_TG_FAST_ENDPOINT).toContain('src=tg');
    expect(PANSOU_TG_FAST_ENDPOINT).toContain('channels=');
    expect(PANSOU_FULL_ENDPOINT).toContain('src=all');
    expect(PANSOU_FULL_ENDPOINT).toContain('refresh=false');
    expect(DEFAULT_PAN_SOURCES.some((s) => s.id === 'pansou-io' && s.enabled)).toBe(true);
  });

  it('三路并行流式搜盘：极速插件先回包立刻触发 onPartial，绝不干等慢源', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sbx-v440-pan-'));
    try {
      const partials: Array<{ count: number; done: boolean; firstMs?: number }> = [];
      const mockFetch = vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes('plugins=melost,yunso')) {
          await new Promise((r) => setTimeout(r, 15));
          return new Response(JSON.stringify({
            data: {
              merged_by_type: {
                quark: [
                  { url: 'https://pan.quark.cn/s/aaaa1111bbbb', note: '凡人修仙传 4K 更新205话', source: 'plugin:yunso' },
                ],
              },
            },
          }), { status: 200 });
        }
        if (url.includes('src=tg')) {
          await new Promise((r) => setTimeout(r, 60));
          return new Response(JSON.stringify({
            data: {
              merged_by_type: {
                quark: [
                  { url: 'https://pan.quark.cn/s/cccc2222dddd', note: '凡人修仙传 001-205 4K全集', source: 'tg:guoman4K' },
                ],
              },
            },
          }), { status: 200 });
        }
        await new Promise((r) => setTimeout(r, 140));
        return new Response(JSON.stringify({
          data: {
            merged_by_type: {
              quark: [
                { url: 'https://pan.quark.cn/s/eeee3333ffff', note: '凡人修仙传 蓝光全集', source: 'tg:Quark_Movies' },
              ],
            },
          },
        }), { status: 200 });
      });

      const svc = new PanSearchService({
        userDataDir: dir,
        fetchImpl: mockFetch as unknown as typeof fetch,
        minIntervalMs: 0,
      });

      const res = await svc.search('凡人修仙传', {
        force: true,
        onPartial: (p) => partials.push({ count: p.items.length, done: p.done, firstMs: p.firstMs }),
      });

      expect(mockFetch).toHaveBeenCalledTimes(3);
      expect(res.items.length).toBe(3);
      /** 至少触发 2 次流式推送：首包先出 1 条（未 done），随后逐步补全到 3 条 */
      expect(partials.length).toBeGreaterThanOrEqual(2);
      expect(partials[0]!.count).toBeGreaterThanOrEqual(1);
      expect(partials[0]!.done).toBe(false);
      expect(partials[partials.length - 1]!.done).toBe(true);
      expect(partials[partials.length - 1]!.count).toBe(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('RateLimitedHttpClient 支持 opts.gapMs 覆盖只读间隔，同时保留默认 1500ms 红线', async () => {
    expect(GAP_SAME_HOST_MS).toBe(1500);
    const client = new RateLimitedHttpClient({
      offline: false,
      gapSameHostMs: 320,
      fetchImpl: async () => new Response('{"ok":true}', { status: 200 }),
    });

    const t0 = Date.now();
    const r1 = await client.request('https://drive-pc.quark.cn/1/a', { gapMs: 40 });
    const r2 = await client.request('https://drive-pc.quark.cn/1/b', { gapMs: 40 });
    const fastElapsed = Date.now() - t0;
    expect(r1.ok && r2.ok).toBe(true);
    /** 覆写 40ms 只读间隔后远快于默认 320ms */
    expect(fastElapsed).toBeLessThan(220);
    expect(fastElapsed).toBeGreaterThanOrEqual(30);

    /** 不传 gapMs 时严格回退到默认 gapSameHostMs（320ms） */
    const r3 = await client.request('https://drive-pc.quark.cn/1/c');
    const t1 = Date.now();
    const r4 = await client.request('https://drive-pc.quark.cn/1/d');
    const defaultElapsed = Date.now() - t1;
    expect(r3.ok && r4.ok).toBe(true);
    expect(defaultElapsed).toBeGreaterThanOrEqual(280);
  });
});

describe('v4.4.0 ② 夸克分享按文件夹懒加载浏览（001-176 子文件夹完整可见）', () => {
  function makeMockService() {
    const dirMap: Record<string, QuarkEntry[]> = {
      '0': [
        { fid: 'dir-2025', name: '胥..兲..占..几 (2025)', isDir: true, sizeBytes: 0, updatedAt: 0 },
        { fid: 'dir-001', name: '001-176', isDir: true, sizeBytes: 0, updatedAt: 0 },
        { fid: 'vid-178', name: '178 4K.mp4', isDir: false, sizeBytes: 3_400_000_000, updatedAt: 0, shareFidToken: 'tok-178' },
        { fid: 'vid-177', name: '177 4K.mp4', isDir: false, sizeBytes: 3_500_000_000, updatedAt: 0, shareFidToken: 'tok-177' },
      ],
      'dir-001': [
        { fid: 'vid-002', name: '002 4K.mp4', isDir: false, sizeBytes: 2_100_000_000, updatedAt: 0, shareFidToken: 'tok-002' },
        { fid: 'vid-001', name: '001 4K.mp4', isDir: false, sizeBytes: 2_000_000_000, updatedAt: 0, shareFidToken: 'tok-001' },
        { fid: 'sub-001', name: '001 4K.srt', isDir: false, sizeBytes: 42_000, updatedAt: 0, shareFidToken: 'tok-sub-001' },
      ],
      'wrap-root': [
        { fid: 'wrap-inner', name: '黑球 (2026) 4K', isDir: true, sizeBytes: 0, updatedAt: 0 },
      ],
      'wrap-inner': [
        { fid: 'movie-1', name: '黑球.2026.2160p.mkv', isDir: false, sizeBytes: 18_000_000_000, updatedAt: 0, shareFidToken: 'tok-m1' },
      ],
    };

    const shareDirCalls: string[] = [];
    const savedCalls: Array<{ fids: readonly string[] }> = [];
    const dataDir = mkdtempSync(join(tmpdir(), 'sbx-v440-quark-'));

    const svc = new QuarkService({ userDataDir: dataDir });
    /** 注入轻量 mock api 与 proxy，避免真实外网与端口监听 */
    const api = svc.api as unknown as Record<string, unknown>;
    api['hasSession'] = () => true;
    api['shareTokenInfo'] = vi.fn(async (pwdId: string) => ok({
      stoken: `st-${pwdId}`,
      title: pwdId === 'fanren1234' ? '凡人修仙传：慕兰之战(2026)4K 更新205话' : '',
      author: pwdId === 'fanren1234' ? 'F.大.sh.a.b.i' : '',
    }));
    api['shareDir'] = vi.fn(async (pwdId: string, _stoken: string, pdirFid: string) => {
      shareDirCalls.push(`${pwdId}:${pdirFid}`);
      if (pwdId === 'wrapped999' && pdirFid === '0') return ok(dirMap['wrap-root']!);
      return ok(dirMap[pdirFid] ?? []);
    });
    api['ensureCacheDir'] = vi.fn(async () => ok('cache-dir'));
    api['listDir'] = vi.fn(async () => ok([{ fid: 'cache-dir', name: '星幕缓存', isDir: true, sizeBytes: 0, updatedAt: 0 }]));
    api['saveShare'] = vi.fn(async (req: { fids: readonly string[] }) => {
      savedCalls.push({ fids: req.fids });
      return ok(req.fids.map((f, i) => ({ fid: `cloud-${f}`, name: i === 0 ? '001 4K.mp4' : '001 4K.srt' })));
    });
    api['getDownloadUrl'] = vi.fn(async (fid: string) => ok({
      fid,
      fileName: '001 4K.mp4',
      sizeBytes: 2_000_000_000,
      url: 'https://cdn.example.invalid/001.mp4',
      transcode: [],
    }));
    api['getPlayUrl'] = vi.fn(async () => ok({
      fid: 'cloud-vid-001',
      fileName: '001 4K.mp4',
      sizeBytes: 2_000_000_000,
      url: 'https://cdn.example.invalid/001.mp4',
      transcode: [],
    }));
    api['deleteFiles'] = vi.fn(async () => ok(undefined));

    (svc as unknown as { ensureStarted: () => Promise<void> }).ensureStarted = async () => {};
    (svc as unknown as { proxy: unknown }).proxy = {
      createSession: () => ({ token: 'tok-sess', url: 'http://127.0.0.1:18080/s/tok-sess' }),
      destroySession: async () => {},
      stats: () => ({ sessionBytes: 0, totalBytes: 0, maxBytes: 0, chunks: 0, pinnedChunks: 0, speedBps: 0, inflight: 0, hitBytes: 0, servedBytes: 0 }),
    };

    return { svc, shareDirCalls, savedCalls, cleanup: () => rmSync(dataDir, { recursive: true, force: true }) };
  }

  it('根目录同时返回子文件夹（001-176 自然排在前面）与 177/178 视频，再进 001-176 完整看到 001~002 集与配对字幕', async () => {
    const { svc, shareDirCalls, savedCalls, cleanup } = makeMockService();
    try {
      const root = await svc.browseShare({ rawText: 'https://pan.quark.cn/s/fanren1234' });
      expect(root.ok).toBe(true);
      if (!root.ok) return;
      expect(root.data.shareTitle).toContain('凡人修仙传');
      expect(root.data.author).toBe('F.大.sh.a.b.i');
      expect(root.data.folders.map((f) => f.name)).toEqual(['001-176', '胥..兲..占..几 (2025)']);
      expect(root.data.videos.map((v) => v.name)).toEqual(['177 4K.mp4', '178 4K.mp4']);

      /** 钻入 001-176 子文件夹 */
      const sub = await svc.browseShare({
        shareId: root.data.shareId,
        stoken: root.data.stoken,
        pdirFid: 'dir-001',
        folderName: '001-176',
        crumbs: root.data.crumbs,
      });
      expect(sub.ok).toBe(true);
      if (!sub.ok) return;
      expect(sub.data.crumbs.map((c) => c.name)).toEqual(['根目录', '001-176']);
      expect(sub.data.videos.map((v) => v.name)).toEqual(['001 4K.mp4', '002 4K.mp4']);
      expect(sub.data.videos[0]!.subtitleName).toBe('001 4K.srt');
      expect(sub.data.videos[0]!.subtitleFidToken).toBe('tok-sub-001');

      /** 5 分钟热缓存：再次进入 001-176 零 API 请求 */
      const callsBefore = shareDirCalls.length;
      const sub2 = await svc.browseShare({
        shareId: root.data.shareId,
        stoken: root.data.stoken,
        pdirFid: 'dir-001',
        folderName: '001-176',
        crumbs: root.data.crumbs,
      });
      expect(sub2.ok).toBe(true);
      expect(shareDirCalls.length).toBe(callsBefore);

      /** 点播 001 集：只转存 001 集+伴随字幕，并返回 browseContext 供播放页继续切文件夹 */
      const played = await svc.playShareFile({
        shareId: sub.data.shareId,
        passcode: sub.data.passcode,
        stoken: sub.data.stoken,
        shareTitle: sub.data.shareTitle,
        author: sub.data.author,
        pdirFid: sub.data.pdirFid,
        crumbs: sub.data.crumbs,
        folders: sub.data.folders,
        videos: sub.data.videos,
        index: 0,
      });
      expect(played.ok).toBe(true);
      if (!played.ok) return;
      expect(savedCalls[0]!.fids).toEqual(['vid-001', 'sub-001']);
      expect(played.data.index).toBe(0);
      expect(played.data.total).toBe(2);
      expect(played.data.browseContext?.crumbs.map((c) => c.name)).toEqual(['根目录', '001-176']);
    } finally {
      cleanup();
    }
  });

  it('单外壳文件夹自动穿透（电影单集免多余点击），同时保留完整面包屑', async () => {
    const { svc, cleanup } = makeMockService();
    try {
      const r = await svc.browseShare({ rawText: 'https://pan.quark.cn/s/wrapped999' });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.data.folders).toEqual([]);
      expect(r.data.videos).toHaveLength(1);
      expect(r.data.videos[0]!.name).toBe('黑球.2026.2160p.mkv');
      expect(r.data.crumbs.map((c) => c.name)).toEqual(['根目录', '黑球 (2026) 4K']);
    } finally {
      cleanup();
    }
  });
});

describe('v4.4.0 ③ 退出播放竞态彻底消除后台偷播', () => {
  function makeController() {
    let resolveStagePlay: ((v: { ok: boolean }) => void) | null = null;
    const hideMpvWindowNow = vi.fn();
    const forgetMpvWindow = vi.fn();
    const detachActiveEngine = vi.fn();
    const mpvStop = vi.fn(async () => {});
    const cancelPendingPlay = vi.fn();
    const quarkStopPlayback = vi.fn(async () => {});
    const progressBegin = vi.fn();

    const stage = {
      play: vi.fn(() => new Promise<{ ok: boolean }>((r) => { resolveStagePlay = r; })),
      hideMpvWindowNow,
      forgetMpvWindow,
      detachActiveEngine,
      hideHudForIdle: vi.fn(),
      relayoutActive: vi.fn(async () => {}),
      activeKind: vi.fn(() => 'mpv'),
      getGeometry: vi.fn(() => ({ fullscreen: false, displayPhysical: { x: 0, y: 0, width: 1920, height: 1080 } })),
      getFullscreenState: vi.fn(() => ({ fullscreen: false, menuOpen: false })),
    };

    const mpv = {
      onEvent: vi.fn(() => () => {}),
      stop: mpvStop,
      releaseFilters: vi.fn(async () => {}),
      dispose: vi.fn(async () => {}),
      disposeSync: vi.fn(),
      getState: vi.fn(() => ({ playing: false, paused: false, ready: false, positionSec: 0, durationSec: 0, volume: 100, muted: false, speed: 1, width: 0, height: 0 })),
      getTracks: vi.fn(async () => []),
      getTitle: vi.fn(() => ''),
      getPid: vi.fn(() => null),
      isReady: vi.fn(() => false),
    };

    const fxController = {
      stopAllWatches: vi.fn(),
      resetMediaSizeCache: vi.fn(),
      syncForCurrentMedia: vi.fn(async () => {}),
    };

    const quark = {
      cancelPendingPlay,
      stopPlayback: quarkStopPlayback,
      playMeta: vi.fn(() => null),
      takeBundledSubtitle: vi.fn(() => null),
    };

    const ctrl = new PlaybackController({
      mainWindow: { webContents: { send: vi.fn() } } as never,
      mpv: mpv as never,
      stage: stage as never,
      fxController: fxController as never,
      quark: quark as never,
      progress: { begin: progressBegin, stop: vi.fn() } as never,
      log: () => {},
    });

    return {
      ctrl,
      stage,
      hideMpvWindowNow,
      mpvStop,
      cancelPendingPlay,
      quarkStopPlayback,
      progressBegin,
      finishStagePlay: () => resolveStagePlay?.({ ok: true }),
    };
  }

  it('在 quark 准备阶段用户点退出（stopMpv）→ 同步 cancelPendingPlay 且后续 playPrepared 绝不拉起 mpv', async () => {
    const m = makeController();
    const pendingSeq = m.ctrl.beginPendingSession();
    expect(m.ctrl.isSessionCurrent(pendingSeq)).toBe(true);

    await m.ctrl.stopMpv();
    expect(m.cancelPendingPlay).toHaveBeenCalledTimes(1);
    expect(m.ctrl.isSessionCurrent(pendingSeq)).toBe(false);

    const res = await m.ctrl.playPrepared({
      ok: true,
      index: 0,
      total: 1,
      title: '凡人修仙传',
      episodes: [],
      streamUrl: 'http://127.0.0.1:18080/s/test',
      qualities: [],
      fid: 'f1',
    }, pendingSeq);

    expect(res.ok).toBe(false);
    expect(m.stage.play).not.toHaveBeenCalled();
    expect(m.progressBegin).not.toHaveBeenCalled();
  });

  it('在 stage.play 等待期间用户点退出（stopMpv）→ stage.play 返回后立刻回收 mpv，绝不后台出声', async () => {
    const m = makeController();
    const pendingSeq = m.ctrl.beginPendingSession();

    const playPromise = m.ctrl.playPrepared({
      ok: true,
      index: 0,
      total: 1,
      title: '凡人修仙传',
      episodes: [],
      streamUrl: 'http://127.0.0.1:18080/s/test',
      qualities: [],
      fid: 'f1',
    }, pendingSeq);

    /** 等待进入 stage.play */
    await new Promise((r) => setTimeout(r, 10));
    expect(m.stage.play).toHaveBeenCalledTimes(1);

    /** 用户此刻点退出 */
    await m.ctrl.stopMpv();
    const hideCallsAfterStop = m.hideMpvWindowNow.mock.calls.length;

    /** 慢响应的 stage.play 晚到返回 ok:true */
    m.finishStagePlay();
    const res = await playPromise;

    expect(res.ok).toBe(false);
    expect(m.progressBegin).not.toHaveBeenCalled();
    expect(m.stage.relayoutActive).not.toHaveBeenCalled();
    /** 晚到后立即二次隐窗回收，杜绝窗口与声音残留 */
    expect(m.hideMpvWindowNow.mock.calls.length).toBeGreaterThan(hideCallsAfterStop);
  });
});

describe('v4.4.0 ④ 前端安卓式选集弹窗、播放页文件夹栏与取消接线', () => {
  const modal = readText('src/renderer/app/ShareBrowserModal.tsx');
  const stage = readText('src/renderer/app/PlayerStage.tsx');
  const actions = readText('src/renderer/app/use-playback-actions.ts');
  const app = readText('src/renderer/app/App.tsx');

  it('ShareBrowserModal 具备文件夹、视频、面包屑、筛选、Esc 取消与手动换源入口', () => {
    expect(modal).toContain('data-role="share-browser-modal"');
    expect(modal).toContain('data-role="share-browser-folder"');
    expect(modal).toContain('data-role="share-browser-video"');
    expect(modal).toContain('data-role="share-browser-crumbs"');
    expect(modal).toContain('data-role="share-browser-filter"');
    expect(modal).toContain('data-role="share-browser-cancel"');
    expect(modal).toContain('data-role="share-browser-next-candidate"');
    expect(modal).toContain("e.key === 'Escape'");
  });

  it('startPanPlayback 不再后台静默 8 源循环乱切线路，而是先 browseShare', () => {
    expect(actions).not.toContain('MAX_TRIES = 8');
    expect(actions).not.toContain('正在换第 ${tried.length} 条');
    expect(actions).toContain("invoke('quark:browseShare'");
    expect(actions).toContain("invoke('quark:playShareFile'");
  });

  it('PlayerStage 加载期有「取消并返回」按钮，右侧选集支持子文件夹与面包屑导航', () => {
    expect(stage).toContain('data-role="stage-cancel-loading"');
    expect(stage).toContain('data-role="rail-folder"');
    expect(stage).toContain('data-role="rail-crumbs"');
    expect(stage).toContain('data-role="rail-filter"');
  });

  it('App.tsx 保持 < 600 行、挂载 ShareBrowserModal 且加载中按 Esc 直接退出', () => {
    expect(app.split(/\r?\n/).length).toBeLessThan(600);
    expect(app).toContain('<ShareBrowserModal');
    expect(app).toContain('playbackStore.getState().parsing');
  });
});
