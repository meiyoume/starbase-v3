/**
 * v4.6.14 专项验收：我的网盘视频「一起看」跨端拉起（自动临时分享 + 同账号零转存直连 + 网盘选集）
 */
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  fromStarbaseSyncMedia,
  isSameWatchPartyMedia,
  toStarbaseSyncMedia,
  type WatchPartyMedia,
} from '../src/shared/watch-party';
import { RateLimitedHttpClient } from '../src/main/net/http-client';
import { QuarkApi } from '../src/main/quark/api';
import { computeQuarkOwnerTag, QuarkService } from '../src/main/quark/service';
import { WatchPartyService } from '../src/main/watch-party/service';
import type { QuarkEntry } from '../src/shared/ipc-contract';

const cleanupDirs: string[] = [];
const cleanupServers: http.Server[] = [];

afterEach(async () => {
  while (cleanupServers.length) {
    const s = cleanupServers.pop()!;
    await new Promise<void>((r) => s.close(() => r()));
  }
  while (cleanupDirs.length) {
    const d = cleanupDirs.pop()!;
    try { rmSync(d, { recursive: true, force: true }); } catch { /* */ }
  }
});

function startMockQuarkServer(opts: {
  failBatchShare?: boolean;
  failAllShare?: boolean;
} = {}): Promise<{
  readonly baseUrl: string;
  readonly sharePayloads: Array<Record<string, unknown>>;
  readonly passwordCalls: Array<Record<string, unknown>>;
}> {
  const sharePayloads: Array<Record<string, unknown>> = [];
  const passwordCalls: Array<Record<string, unknown>> = [];
  let seq = 0;

  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let body: Record<string, unknown> = {};
        try { body = raw ? JSON.parse(raw) as Record<string, unknown> : {}; } catch { /* */ }
        res.setHeader('Content-Type', 'application/json');

        if (url.pathname === '/1/clouddrive/share') {
          sharePayloads.push(body);
          const fids = Array.isArray(body['fid_list']) ? body['fid_list'] as string[] : [];
          if (opts.failAllShare || (opts.failBatchShare && fids.length > 1)) {
            res.end(JSON.stringify({ code: 41028, status: 400, message: '包含受限内容无法分享' }));
            return;
          }
          seq += 1;
          res.end(JSON.stringify({ code: 0, status: 200, data: { task_id: `task-share-${seq}` } }));
          return;
        }
        if (url.pathname === '/1/clouddrive/task') {
          const tid = url.searchParams.get('task_id') || 'task-share-1';
          res.end(JSON.stringify({
            code: 0,
            status: 200,
            data: { status: 2, share_id: `sid-${tid}` },
          }));
          return;
        }
        if (url.pathname === '/1/clouddrive/share/password') {
          passwordCalls.push(body);
          const sid = String(body['share_id'] || 'sid-1');
          const pwdId = `auto${sid.replace(/[^a-z0-9]/gi, '').slice(-8)}`;
          res.end(JSON.stringify({
            code: 0,
            status: 200,
            data: {
              pwd_id: pwdId,
              share_url: `https://pan.quark.cn/s/${pwdId}`,
              passcode: '',
            },
          }));
          return;
        }
        if (url.pathname === '/1/clouddrive/file/download') {
          const fids = Array.isArray(body['fids']) ? body['fids'] as string[] : ['f0'];
          const fid = fids[0] || 'f0';
          res.end(JSON.stringify({
            code: 0,
            status: 200,
            data: [{
              fid,
              file_name: `${fid}.mkv`,
              size: 1024 * 1024 * 200,
              download_url: `http://127.0.0.1/cdn/${fid}.mkv`,
            }],
          }));
          return;
        }
        if (url.pathname === '/1/clouddrive/file/v2/play') {
          res.end(JSON.stringify({ code: 0, status: 200, data: { video_list: [] } }));
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ code: 404, message: 'not found' }));
      });
    });
    server.listen(0, '127.0.0.1', () => {
      cleanupServers.push(server);
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({ baseUrl: `http://127.0.0.1:${port}`, sharePayloads, passwordCalls });
    });
  });
}

describe('v4.6.14 我的网盘一起看跨端同步', () => {
  it('① 协议往返：quark-share 携带 driveFid/ownerTag 与 quark-drive 降级通道无损互通', () => {
    const shareMedia: WatchPartyMedia = {
      kind: 'quark-share',
      title: '凡人修仙传',
      shareId: 'abc12345def0',
      passcode: '',
      episodeIndex: 44,
      episodeFid: 'f-drive-045',
      episodeName: '045.mkv',
      driveFid: 'f-drive-045',
      drivePdirFid: 'dir-fanren',
      ownerTag: computeQuarkOwnerTag('夸父0023'),
    };
    const wireShare = toStarbaseSyncMedia(shareMedia);
    expect(wireShare).toMatchObject({
      kind: 'quark_share',
      shareUrl: 'https://pan.quark.cn/s/abc12345def0',
      driveFid: 'f-drive-045',
      drivePdirFid: 'dir-fanren',
      ownerTag: computeQuarkOwnerTag('夸父0023'),
    });
    expect(fromStarbaseSyncMedia(wireShare)).toEqual(shareMedia);

    const driveMedia: WatchPartyMedia = {
      kind: 'quark-drive',
      title: '凡人修仙传',
      driveFid: 'f-drive-045',
      drivePdirFid: 'dir-fanren',
      episodeIndex: 44,
      episodeName: '045.mkv',
      ownerTag: computeQuarkOwnerTag('夸父0023'),
      shareError: '包含受限内容无法分享',
    };
    const wireDrive = toStarbaseSyncMedia(driveMedia);
    expect(wireDrive).toMatchObject({
      kind: 'quark_drive',
      driveFid: 'f-drive-045',
      drivePdirFid: 'dir-fanren',
      shareError: '包含受限内容无法分享',
    });
    expect(fromStarbaseSyncMedia(wireDrive)).toEqual(driveMedia);

    /* 关键：我的网盘原文件（quark-drive）与它升级出来的临时分享（quark-share）互认同一集，Ready Barrier 绝不卡死 */
    expect(isSameWatchPartyMedia(driveMedia, shareMedia)).toBe(true);
    expect(isSameWatchPartyMedia(shareMedia, driveMedia)).toBe(true);
    expect(isSameWatchPartyMedia(driveMedia, { ...driveMedia, driveFid: 'f-drive-046' })).toBe(false);
  });

  it('② ownerTag 跨端算法稳定（与安卓端 SHA-256 12 位 hex 一致，空串与空白安全）', () => {
    const tag = computeQuarkOwnerTag('夸父0023');
    expect(tag).toMatch(/^[0-9a-f]{12}$/);
    expect(computeQuarkOwnerTag('  夸父0023  ')).toBe(tag);
    expect(computeQuarkOwnerTag('')).toBe('');
  });

  it('③ QuarkApi.createShare 完整跑通 3 步接口（share → task → share/password）', async () => {
    const mock = await startMockQuarkServer();
    const client = new RateLimitedHttpClient({ minGapMs: 0, maxConcurrentPerHost: 4 });
    const api = new QuarkApi({
      client,
      endpoint: { apiBase: mock.baseUrl, shareBase: mock.baseUrl, accountBase: mock.baseUrl, memberBase: mock.baseUrl },
      writeGapMs: 0,
      sleep: async () => { /* instant */ },
    });
    api.setSession({ cookie: '__puus=test', userAgent: 'UA' });

    const r = await api.createShare({ fids: ['fid-1', 'fid-2'], title: '凡人修仙传' });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.data.pwdId).toBeTruthy();
      expect(r.data.shareUrl).toContain(`pan.quark.cn/s/${r.data.pwdId}`);
      expect(r.data.passcode).toBe('');
    }
    expect(mock.sharePayloads).toHaveLength(1);
    expect(mock.sharePayloads[0]).toMatchObject({
      fid_list: ['fid-1', 'fid-2'],
      title: '凡人修仙传',
      url_type: 1,
      expired_type: 2,
    });
    expect(mock.passwordCalls).toHaveLength(1);
  });

  it('④ QuarkService.ensureTempShareForOwnFile 复用同目录批次缓存，且批量失败自动降级单集分享', async () => {
    const mock = await startMockQuarkServer();
    const dir = mkdtempSync(join(tmpdir(), 'sb-v4614-'));
    cleanupDirs.push(dir);
    const svc = new QuarkService({
      userDataDir: dir,
      client: new RateLimitedHttpClient({ minGapMs: 0, maxConcurrentPerHost: 4 }),
      endpoint: { apiBase: mock.baseUrl, shareBase: mock.baseUrl, accountBase: mock.baseUrl, memberBase: mock.baseUrl },
      sleep: async () => { /* instant */ },
    });
    svc.api.setSession({ cookie: '__puus=test', userAgent: 'UA' });
    (svc.api as unknown as { writeGapMs: number }).writeGapMs = 0;

    const first = await svc.ensureTempShareForOwnFile({
      fid: 'ep-45',
      pdirFid: 'dir-fanren',
      title: '凡人修仙传',
      dirName: '凡人修仙传',
      siblingVideoFids: ['ep-44', 'ep-45', 'ep-46'],
    });
    expect(first.ok).toBe(true);
    expect(mock.sharePayloads).toHaveLength(1);
    expect(mock.sharePayloads[0]?.['fid_list']).toEqual(['ep-44', 'ep-45', 'ep-46']);

    /* 切到同一批里的第 46 集：0ms 命中缓存，绝不重复调用创建分享 API */
    const second = await svc.ensureTempShareForOwnFile({
      fid: 'ep-46',
      pdirFid: 'dir-fanren',
      title: '凡人修仙传',
      dirName: '凡人修仙传',
      siblingVideoFids: ['ep-44', 'ep-45', 'ep-46'],
    });
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.data.shareId).toBe(first.data.shareId);
    }
    expect(mock.sharePayloads).toHaveLength(1);

    /* 根目录视频严禁批量分享其它无关文件，只分享当前单个文件 */
    const rootRes = await svc.ensureTempShareForOwnFile({
      fid: 'root-movie',
      pdirFid: '0',
      title: '电影',
      siblingVideoFids: ['root-movie', 'private-clip'],
    });
    expect(rootRes.ok).toBe(true);
    expect(mock.sharePayloads[1]?.['fid_list']).toEqual(['root-movie']);
    await svc.dispose();

    /* 批量中含受限集失败时自动降级单集分享 */
    const mockFallback = await startMockQuarkServer({ failBatchShare: true });
    const dir2 = mkdtempSync(join(tmpdir(), 'sb-v4614-fb-'));
    cleanupDirs.push(dir2);
    const svc2 = new QuarkService({
      userDataDir: dir2,
      client: new RateLimitedHttpClient({ minGapMs: 0, maxConcurrentPerHost: 4 }),
      endpoint: { apiBase: mockFallback.baseUrl, shareBase: mockFallback.baseUrl, accountBase: mockFallback.baseUrl, memberBase: mockFallback.baseUrl },
      sleep: async () => { /* instant */ },
    });
    svc2.api.setSession({ cookie: '__puus=test', userAgent: 'UA' });
    (svc2.api as unknown as { writeGapMs: number }).writeGapMs = 0;

    const fb = await svc2.ensureTempShareForOwnFile({
      fid: 'ep-45',
      pdirFid: 'dir-fanren',
      title: '凡人修仙传',
      dirName: '凡人修仙传',
      siblingVideoFids: ['ep-44', 'ep-45', 'ep-46'],
    });
    expect(fb.ok).toBe(true);
    expect(mockFallback.sharePayloads).toHaveLength(2);
    expect(mockFallback.sharePayloads[0]?.['fid_list']).toEqual(['ep-44', 'ep-45', 'ep-46']);
    expect(mockFallback.sharePayloads[1]?.['fid_list']).toEqual(['ep-45']);
    await svc2.dispose();
  });

  it('⑤ QuarkService.playOwnFile 带同目录 siblings 构建完整选集，并支持 selectEpisode 切集', async () => {
    const mock = await startMockQuarkServer();
    const dir = mkdtempSync(join(tmpdir(), 'sb-v4614-ep-'));
    cleanupDirs.push(dir);
    const svc = new QuarkService({
      userDataDir: dir,
      client: new RateLimitedHttpClient({ minGapMs: 0, maxConcurrentPerHost: 4 }),
      endpoint: { apiBase: mock.baseUrl, shareBase: mock.baseUrl, accountBase: mock.baseUrl, memberBase: mock.baseUrl },
      sleep: async () => { /* instant */ },
    });
    svc.api.setSession({ cookie: '__puus=test', userAgent: 'UA' });

    const siblings: QuarkEntry[] = [
      { fid: 'ep-44', name: '044.mkv', isDir: false, sizeBytes: 1e9, modifiedAt: 1, isVideo: true, isSubtitle: false },
      { fid: 'ep-45', name: '045.mkv', isDir: false, sizeBytes: 1e9, modifiedAt: 2, isVideo: true, isSubtitle: false },
      { fid: 'sub-45', name: '045.srt', isDir: false, sizeBytes: 2e4, modifiedAt: 2, isVideo: false, isSubtitle: true },
      { fid: 'ep-46', name: '046.mkv', isDir: false, sizeBytes: 1e9, modifiedAt: 3, isVideo: true, isSubtitle: false },
    ];
    const r1 = await svc.playOwnFile({
      fid: 'ep-45',
      pdirFid: 'dir-fanren',
      dirName: '凡人修仙传',
      fileName: '045.mkv',
      siblings,
    });
    expect(r1.ok).toBe(true);
    if (r1.ok) {
      expect(r1.data.title).toBe('凡人修仙传');
      expect(r1.data.total).toBe(3);
      expect(r1.data.index).toBe(1);
      expect(r1.data.driveContext).toMatchObject({
        fid: 'ep-45',
        pdirFid: 'dir-fanren',
        fileName: '045.mkv',
        dirName: '凡人修仙传',
      });
    }
    expect(svc.takeBundledSubtitle()).toEqual({ fid: 'sub-45', name: '045.srt' });

    const r2 = await svc.selectEpisode(2);
    expect(r2.ok).toBe(true);
    if (r2.ok) {
      expect(r2.data.fid).toBe('ep-46');
      expect(r2.data.index).toBe(2);
      expect(r2.data.total).toBe(3);
    }
    await svc.dispose();
  });

  it('⑥ WatchPartyService 异步将 quark-drive 升级为 quark-share 后发送 media_change（已入房 & 先播后入房）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sb-v4614-wp-'));
    cleanupDirs.push(dir);
    const sent: Array<Record<string, unknown>> = [];
    const wp = new WatchPartyService({
      userDataDir: dir,
      resolveMediaForBroadcast: async (media) => {
        if (media.kind !== 'quark-drive') return media;
        return {
          kind: 'quark-share',
          title: media.title,
          shareId: 'tempShare999',
          passcode: '',
          episodeIndex: media.episodeIndex,
          episodeFid: media.driveFid,
          episodeName: media.episodeName,
          driveFid: media.driveFid,
          drivePdirFid: media.drivePdirFid,
          ownerTag: media.ownerTag,
        };
      },
    });
    const priv = wp as unknown as {
      status: string;
      activeProtocol: string;
      roomCode: string;
      clientId: string;
      ws: { readyState: number; send: (s: string) => void };
      pushLocalMediaToRoom: (reason: string) => boolean;
    };
    priv.status = 'connected';
    priv.activeProtocol = 'starbase-sync';
    priv.roomCode = 'room12345678';
    priv.clientId = 'pc-test-client';
    priv.ws = {
      readyState: 1,
      send: (raw: string) => { sent.push(JSON.parse(raw) as Record<string, unknown>); },
    };

    wp.notifyLocalMedia({
      kind: 'quark-drive',
      title: '凡人修仙传',
      driveFid: 'f-drive-045',
      drivePdirFid: 'dir-fanren',
      episodeIndex: 44,
      episodeName: '045.mkv',
      ownerTag: 'a1b2c3d4e5f6',
    }, { positionSec: 12, paused: false, speed: 1 });

    await new Promise((r) => setTimeout(r, 40));
    const mc = sent.find((m) => m['type'] === 'media_change');
    expect(mc).toBeTruthy();
    expect(mc?.['media']).toMatchObject({
      kind: 'quark_share',
      shareUrl: 'https://pan.quark.cn/s/tempShare999',
      driveFid: 'f-drive-045',
      drivePdirFid: 'dir-fanren',
      ownerTag: 'a1b2c3d4e5f6',
    });
    wp.dispose();
  });
});
