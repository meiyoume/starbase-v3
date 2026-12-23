/**
 * v4.6.16 专项回归：根治「我的网盘」跨 50 集分批边界 / 单集降级分享换集时误带旧 shareId、
 * 以及扁平临时分享播放满 15 分钟刷新令牌回退根目录 '0' 的问题。
 */
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RateLimitedHttpClient } from '../src/main/net/http-client';
import { QuarkService } from '../src/main/quark/service';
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
  flatShareId?: string;
} = {}): Promise<{
  readonly baseUrl: string;
  readonly sharePayloads: Array<Record<string, unknown>>;
  readonly detailPdirs: string[];
  readonly savedTokens: string[];
}> {
  const sharePayloads: Array<Record<string, unknown>> = [];
  const detailPdirs: string[] = [];
  const savedTokens: string[] = [];
  let shareSeq = 0;
  let tokenSeq = 0;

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
          if (opts.failBatchShare && fids.length > 1) {
            res.end(JSON.stringify({ code: 41028, status: 400, message: '包含受限内容无法批量分享' }));
            return;
          }
          shareSeq += 1;
          res.end(JSON.stringify({ code: 0, status: 200, data: { task_id: `task-share-${shareSeq}` } }));
          return;
        }
        if (url.pathname === '/1/clouddrive/task') {
          const tid = url.searchParams.get('task_id') || '';
          if (tid.startsWith('task-share-')) {
            res.end(JSON.stringify({ code: 0, status: 200, data: { status: 2, share_id: `sid-${tid}` } }));
            return;
          }
          res.end(JSON.stringify({
            code: 0,
            status: 200,
            data: {
              status: 2,
              save_as: { save_as_top_fids: [`saved-${tid}`], to_pdir_fid: 'cache-dir' },
            },
          }));
          return;
        }
        if (url.pathname === '/1/clouddrive/share/password') {
          const sid = String(body['share_id'] || 'sid-1');
          const pwdId = `auto${sid.replace(/[^a-z0-9]/gi, '').slice(-8)}`;
          res.end(JSON.stringify({
            code: 0,
            status: 200,
            data: { pwd_id: pwdId, share_url: `https://pan.quark.cn/s/${pwdId}`, passcode: '' },
          }));
          return;
        }
        if (url.pathname === '/1/clouddrive/share/sharepage/token') {
          tokenSeq += 1;
          res.end(JSON.stringify({
            code: 0,
            status: 200,
            data: { stoken: `STOK_${tokenSeq}`, title: '再别天南' },
          }));
          return;
        }
        if (url.pathname === '/1/clouddrive/share/sharepage/detail') {
          const pdir = url.searchParams.get('pdir_fid') || '0';
          detailPdirs.push(pdir);
          if (pdir !== '0') {
            res.end(JSON.stringify({ code: 0, status: 200, data: { list: [] } }));
            return;
          }
          res.end(JSON.stringify({
            code: 0,
            status: 200,
            data: {
              list: [
                { fid: 'f056', file_name: '056.mkv', file_type: 1, size: 1000, share_fid_token: `TOK_056_${tokenSeq}` },
                { fid: 'f057', file_name: '057.mkv', file_type: 1, size: 1000, share_fid_token: `TOK_057_${tokenSeq}` },
              ],
            },
          }));
          return;
        }
        if (url.pathname === '/1/clouddrive/share/sharepage/save') {
          const toks = Array.isArray(body['fid_token_list']) ? body['fid_token_list'] as string[] : [];
          savedTokens.push(toks[0] || '');
          res.end(JSON.stringify({ code: 0, status: 200, data: { task_id: `save-${savedTokens.length}` } }));
          return;
        }
        if (url.pathname === '/1/clouddrive/file/sort') {
          res.end(JSON.stringify({
            code: 0,
            status: 200,
            data: { list: [{ fid: 'cache-dir', file_name: '星幕缓存', file_type: 0, size: 0 }] },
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
              size: 1024 * 1024 * 100,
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
      resolve({ baseUrl: `http://127.0.0.1:${port}`, sharePayloads, detailPdirs, savedTokens });
    });
  });
}

function makeEpisodes(count: number): QuarkEntry[] {
  const out: QuarkEntry[] = [];
  for (let i = 1; i <= count; i++) {
    const num = String(i).padStart(3, '0');
    out.push({
      fid: `ep-${num}`,
      name: `${num}.mkv`,
      isDir: false,
      sizeBytes: 100_000_000,
      modifiedAt: 1_700_000_000_000,
      isVideo: true,
      isSubtitle: false,
    });
  }
  return out;
}

describe('v4.6.16 我的网盘换集分批分享与令牌刷新修复', () => {
  it('① 跨 50 集分批边界切集（第 50 → 51 集）绝不把第 1 批 shareId 误带给第 51 集', async () => {
    const mock = await startMockQuarkServer();
    const dir = mkdtempSync(join(tmpdir(), 'sb-v4616-batch-'));
    cleanupDirs.push(dir);
    const svc = new QuarkService({
      userDataDir: dir,
      client: new RateLimitedHttpClient({ minGapMs: 0, maxConcurrentPerHost: 4 }),
      endpoint: { apiBase: mock.baseUrl, shareBase: mock.baseUrl, accountBase: mock.baseUrl, memberBase: mock.baseUrl },
      sleep: async () => { /* instant */ },
    });
    svc.api.setSession({ cookie: '__puus=test', userAgent: 'UA' });
    (svc.api as unknown as { writeGapMs: number }).writeGapMs = 0;

    const siblings = makeEpisodes(60);
    const p50 = await svc.playOwnFile({
      fid: 'ep-050',
      pdirFid: 'dir-fanren',
      dirName: '凡人修仙传',
      fileName: '050.mkv',
      siblings,
    });
    expect(p50.ok).toBe(true);

    /* 为第 50 集生成第 1 批临时分享（覆盖 ep-001..ep-050） */
    const share1 = await svc.ensureTempShareForOwnFile({
      fid: 'ep-050',
      pdirFid: 'dir-fanren',
      title: '凡人修仙传',
      dirName: '凡人修仙传',
      siblingVideoFids: siblings.map((e) => e.fid),
    });
    expect(share1.ok).toBe(true);
    expect(mock.sharePayloads).toHaveLength(1);
    expect((mock.sharePayloads[0]?.['fid_list'] as string[]).length).toBe(50);

    /* 切回同批内的第 49 集：应直接命中缓存并带出第 1 批 shareId */
    const p49 = await svc.selectEpisode(48);
    expect(p49.ok).toBe(true);
    if (p49.ok && share1.ok) {
      expect(p49.data.driveContext?.syncShareId).toBe(share1.data.shareId);
    }

    /* 跨批切到第 51 集：绝不能继续携带第 1 批 shareId！ */
    const p51 = await svc.selectEpisode(50);
    expect(p51.ok).toBe(true);
    if (p51.ok) {
      expect(p51.data.driveContext?.fid).toBe('ep-051');
      expect(p51.data.driveContext?.syncShareId).toBeUndefined();
    }

    /* 随后为第 51 集生成第 2 批临时分享（覆盖 ep-051..ep-060） */
    const share2 = await svc.ensureTempShareForOwnFile({
      fid: 'ep-051',
      pdirFid: 'dir-fanren',
      title: '凡人修仙传',
      dirName: '凡人修仙传',
      siblingVideoFids: siblings.map((e) => e.fid),
    });
    expect(share2.ok).toBe(true);
    expect(mock.sharePayloads).toHaveLength(2);
    expect((mock.sharePayloads[1]?.['fid_list'] as string[]).length).toBe(10);
    if (share1.ok && share2.ok) {
      expect(share2.data.shareId).not.toBe(share1.data.shareId);
    }
    await svc.disposeForExit();
  });

  it('② 首集批量分享失败降级单集分享后，切到第 2 集绝不误带第 1 集的单集 shareId', async () => {
    const mock = await startMockQuarkServer({ failBatchShare: true });
    const dir = mkdtempSync(join(tmpdir(), 'sb-v4616-single-'));
    cleanupDirs.push(dir);
    const svc = new QuarkService({
      userDataDir: dir,
      client: new RateLimitedHttpClient({ minGapMs: 0, maxConcurrentPerHost: 4 }),
      endpoint: { apiBase: mock.baseUrl, shareBase: mock.baseUrl, accountBase: mock.baseUrl, memberBase: mock.baseUrl },
      sleep: async () => { /* instant */ },
    });
    svc.api.setSession({ cookie: '__puus=test', userAgent: 'UA' });
    (svc.api as unknown as { writeGapMs: number }).writeGapMs = 0;

    const siblings = makeEpisodes(5);
    const p1 = await svc.playOwnFile({
      fid: 'ep-001',
      pdirFid: 'dir-mix',
      dirName: '合集',
      fileName: '001.mkv',
      siblings,
    });
    expect(p1.ok).toBe(true);

    const share1 = await svc.ensureTempShareForOwnFile({
      fid: 'ep-001',
      pdirFid: 'dir-mix',
      title: '合集',
      dirName: '合集',
      siblingVideoFids: siblings.map((e) => e.fid),
    });
    expect(share1.ok).toBe(true);
    expect(svc.cachedDriveShare('ep-001')).not.toBeNull();
    expect(svc.cachedDriveShare('ep-002')).toBeNull();

    const p2 = await svc.selectEpisode(1);
    expect(p2.ok).toBe(true);
    if (p2.ok) {
      expect(p2.data.driveContext?.fid).toBe('ep-002');
      expect(p2.data.driveContext?.syncShareId).toBeUndefined();
    }
    await svc.disposeForExit();
  });

  it('③ 电脑端接收扁平临时分享满 15 分钟刷新令牌时，若旧子目录不可列则自动回退根目录 0 刷新并转存成功', async () => {
    const mock = await startMockQuarkServer();
    const dir = mkdtempSync(join(tmpdir(), 'sb-v4616-flat-'));
    cleanupDirs.push(dir);
    const svc = new QuarkService({
      userDataDir: dir,
      client: new RateLimitedHttpClient({ minGapMs: 0, maxConcurrentPerHost: 4 }),
      endpoint: { apiBase: mock.baseUrl, shareBase: mock.baseUrl, accountBase: mock.baseUrl, memberBase: mock.baseUrl },
      sleep: async () => { /* instant */ },
    });
    svc.api.setSession({ cookie: '__puus=test', userAgent: 'UA' });
    (svc.api as unknown as { writeGapMs: number }).writeGapMs = 0;

    const br = await svc.browseShare({ shareId: 'flatTemp1234', passcode: '', pdirFid: '0' });
    expect(br.ok).toBe(true);
    if (!br.ok) return;

    const p0 = await svc.playShareFile({
      shareId: 'flatTemp1234',
      passcode: '',
      stoken: br.data.stoken,
      shareTitle: '再别天南',
      author: '',
      pdirFid: 'UPLOADER_PRIVATE_DIR',
      crumbs: [],
      folders: [],
      videos: br.data.videos,
      index: 0,
    });
    expect(p0.ok).toBe(true);

    /* 模拟连看超过 15 分钟 */
    const internal = svc as unknown as { lastResolution: { resolvedAt: number } | null };
    if (internal.lastResolution) {
      internal.lastResolution.resolvedAt = Date.now() - 16 * 60 * 1000;
    }

    mock.detailPdirs.length = 0;
    const p1 = await svc.selectEpisode(1);
    expect(p1.ok).toBe(true);
    expect(mock.detailPdirs).toContain('0');
    const lastTok = mock.savedTokens[mock.savedTokens.length - 1];
    expect(lastTok).not.toBe('TOK_057_1');
    expect(lastTok).toMatch(/^TOK_057_[2-9]\d*$/);
    await svc.disposeForExit();
  });
});
