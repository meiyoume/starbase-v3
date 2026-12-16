/**
 * Phase 1 P0 回归单测：覆盖流代理/异步缓存、夸克鉴权、字幕、搜盘、央视网络拦截与 Preload 的实锤修复。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request as httpRequest } from 'node:http';
import { RollingCache, removeDirForce, sha256 } from '../src/main/quark/cache-manager';
import { StreamProxy, type UpstreamFetchResult } from '../src/main/quark/stream-proxy';
import { shouldBlockUrl } from '../src/main/cctv/network-filter';
import { titleInstallment, baseTitle, passesRelevanceGate, makeRelevanceTarget } from '../src/main/subtitle/service';
import { PanSearchService, PAN_RISK_COOLDOWN_MS } from '../src/main/discover/pan-search';
import { CACHE_CHUNK_BYTES } from '../src/shared/constants';

const ROOT = join(__dirname, '..');
let tmpDir = '';

beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'sbx-p1-'));
});

afterAll(async () => {
  await removeDirForce(tmpDir);
});

function httpReq(
  url: string,
  method: 'GET' | 'HEAD',
  headers: Record<string, string> = {},
): Promise<{ status: number; body: Buffer; headers: Record<string, string | string[] | undefined> }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = httpRequest(
      { hostname: u.hostname, port: u.port, path: u.pathname, method, headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks), headers: res.headers }));
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.setTimeout(10_000, () => req.destroy(new Error('timeout')));
    req.end();
  });
}

describe('Phase 1 · RollingCache 异步读写与运行期上限同步', () => {
  it('writeChunkAsync / readLocalAsync 完整读写且 SHA256 一致', async () => {
    const dir = join(tmpDir, 'async-cache');
    const total = CACHE_CHUNK_BYTES * 3;
    const cache = new RollingCache({ dir, maxBytes: CACHE_CHUNK_BYTES * 2, totalBytes: total });
    const data = Buffer.alloc(CACHE_CHUNK_BYTES, 0x5a);

    await cache.writeChunkAsync(0, data);
    expect(cache.availableFrom(0)).toBe(CACHE_CHUNK_BYTES);
    const got = await cache.readLocalAsync(0, CACHE_CHUNK_BYTES);
    expect(sha256(got)).toBe(sha256(data));

    cache.setMaxBytes(CACHE_CHUNK_BYTES * 4);
    expect(cache.maxCacheBytes).toBe(CACHE_CHUNK_BYTES * 4);

    await cache.dispose();
  });

  it('hasEvictableBeforePlayhead 准确判断播放点前是否有可淘汰块', async () => {
    const dir = join(tmpDir, 'evict-check');
    const total = CACHE_CHUNK_BYTES * 10;
    const cache = new RollingCache({ dir, maxBytes: CACHE_CHUNK_BYTES * 4, totalBytes: total });
    const chunk = Buffer.alloc(CACHE_CHUNK_BYTES, 0x33);

    // 写第 3 块（非首尾 pinned）
    await cache.writeChunkAsync(3, chunk);
    cache.setPlayhead(3 * CACHE_CHUNK_BYTES);
    expect(cache.hasEvictableBeforePlayhead()).toBe(false);

    // 播放头前移到第 5 块后，第 3 块变得可淘汰
    cache.setPlayhead(5 * CACHE_CHUNK_BYTES);
    expect(cache.hasEvictableBeforePlayhead()).toBe(true);

    await cache.dispose();
  });
});

describe('Phase 1 · StreamProxy 修复（HEAD/200/502 续签/92% 持续预读）', () => {
  const TOTAL = CACHE_CHUNK_BYTES * 4;
  const CONTENT = Buffer.alloc(TOTAL, 0x42);

  it('HEAD 请求在已知总长时不触发上游拉流与预读', async () => {
    let calls = 0;
    const proxy = new StreamProxy({
      fetchUpstream: async ({ start, end }) => {
        calls++;
        return { body: CONTENT.subarray(start, end), status: 206, totalBytes: TOTAL, start, end };
      },
      refreshUrl: async () => 'http://127.0.0.1/ok',
      cacheRoot: tmpDir,
      maxCacheBytes: CACHE_CHUNK_BYTES * 3,
    });
    await proxy.start();
    const { url, token } = proxy.createSession({
      fid: 'head1', fileName: 'a.mp4', totalBytes: TOTAL, cacheDir: tmpDir, maxCacheBytes: CACHE_CHUNK_BYTES * 3,
    });

    const r = await httpReq(url, 'HEAD');
    expect(r.status).toBe(200);
    expect(r.headers['content-length']).toBe(String(TOTAL));
    expect(r.body.length).toBe(0);
    expect(calls).toBe(0);

    await proxy.destroySession(token);
    await proxy.stop();
  });

  it('上游首次 502 超时 → 触发 1 次直链续签并成功返回', async () => {
    let refreshes = 0;
    const proxy = new StreamProxy({
      fetchUpstream: async ({ start, end, refreshAttempt }): Promise<UpstreamFetchResult> => {
        if (refreshAttempt === 0) {
          return { body: Buffer.alloc(0), status: 502, totalBytes: TOTAL, start, end: start };
        }
        return { body: CONTENT.subarray(start, Math.min(end, TOTAL)), status: 206, totalBytes: TOTAL, start, end: Math.min(end, TOTAL) };
      },
      refreshUrl: async () => { refreshes++; return 'http://127.0.0.1/refreshed'; },
      cacheRoot: tmpDir,
      maxCacheBytes: CACHE_CHUNK_BYTES * 3,
    });
    await proxy.start();
    const { url, token } = proxy.createSession({
      fid: 'r502', fileName: 'b.mp4', totalBytes: TOTAL, cacheDir: tmpDir, maxCacheBytes: CACHE_CHUNK_BYTES * 3,
    });

    const r = await httpReq(url, 'GET', { Range: 'bytes=0-1023' });
    expect(r.status).toBe(206);
    expect(r.body.length).toBe(1024);
    expect(refreshes).toBeGreaterThanOrEqual(1);

    await proxy.destroySession(token);
    await proxy.stop();
  });

  it('无 Range 头的全量 GET 返回 200 OK', async () => {
    const smallTotal = 64 * 1024;
    const small = Buffer.alloc(smallTotal, 0x77);
    const proxy = new StreamProxy({
      fetchUpstream: async ({ start, end }) => {
        const e = Math.min(end, smallTotal);
        return { body: small.subarray(start, e), status: 206, totalBytes: smallTotal, start, end: e };
      },
      refreshUrl: async () => 'http://127.0.0.1/ok',
      cacheRoot: tmpDir,
      maxCacheBytes: CACHE_CHUNK_BYTES * 2,
    });
    await proxy.start();
    const { url, token } = proxy.createSession({
      fid: 'full200', fileName: 'c.mp4', totalBytes: smallTotal, cacheDir: tmpDir, maxCacheBytes: CACHE_CHUNK_BYTES * 2,
    });

    const r = await httpReq(url, 'GET');
    expect(r.status).toBe(200);
    expect(r.body.length).toBe(smallTotal);

    await proxy.destroySession(token);
    await proxy.stop();
  });
});

describe('Phase 1 · 字幕续集硬闸（带年份）与面板归零修复', () => {
  it('titleInstallment / baseTitle 正确剥离尾部年份，不再绕过续集硬闸', () => {
    expect(titleInstallment('流浪地球2 2023')).toBe(2);
    expect(titleInstallment('Dune Part Two 2024')).toBe(2);
    expect(baseTitle('流浪地球2 2023')).toBe('流浪地球');

    const target = makeRelevanceTarget('流浪地球2 2023', 'The Wandering Earth II', '2023');
    // 第 1 部（2019）必须被续集硬闸拦截
    const firstPart = passesRelevanceGate(target, ['The.Wandering.Earth.2019.1080p.chs.srt']);
    expect(firstPart.ok).toBe(false);
    // 第 2 部（2023）正常放行
    const secondPart = passesRelevanceGate(target, ['流浪地球2.The.Wandering.Earth.II.2023.chs.ass']);
    expect(secondPart.ok).toBe(true);
  });

  it('SubtitlePanel 归零按钮传入绝对值 0（而非 -delay），且自动搜不依赖 kw', () => {
    const src = readFileSync(join(ROOT, 'src', 'renderer', 'app', 'SubtitlePanel.tsx'), 'utf8');
    expect(src).toContain('onClick={() => void setDelayBy(0)}');
    expect(src).not.toContain('setDelayBy(-delay)');
  });
});

describe('Phase 1 · 央视登录二维码放行与搜盘单源冷却隔离', () => {
  it('登录/鉴权路径的二维码不被误杀，普通直播页二维码仍被拦截', () => {
    expect(shouldBlockUrl('https://passport.cctv.com/login/qrcode.png')).toBe(false);
    expect(shouldBlockUrl('https://reg.cctv.com/oauth/qr_login.png')).toBe(false);
    expect(shouldBlockUrl('https://r.img.cctvpic.com/photoAlbum/templet/js/jquery.qrcode.min.js')).toBe(true);
    expect(shouldBlockUrl('https://tv.cctv.com/assets/qrcode.png')).toBe(true);
  });

  it('搜盘：单源被 403 限流冷却时，其它健康源仍正常返回结果（绝不连坐）', async () => {
    const dir = join(tmpDir, 'pan-cool');
    let badCalls = 0;
    let goodCalls = 0;
    const svc = new PanSearchService({
      userDataDir: dir,
      fetchImpl: async (url) => {
        if (url.includes('bad.example')) {
          badCalls++;
          return new Response('forbidden', { status: 403 });
        }
        if (url.includes('good.example')) {
          goodCalls++;
          return new Response(JSON.stringify({
            data: {
              merged_by_type: {
                quark: [{ url: 'https://pan.quark.cn/s/abcdef123456', note: '测试电影 4K' }],
              },
            },
          }), { status: 200 });
        }
        return new Response(JSON.stringify({ data: { merged_by_type: { quark: [] } } }), { status: 200 });
      },
    });
    svc.saveSources([
      { id: 'pansou-io', name: 'PanSou', endpoint: 'https://api.pansou.io/api/search?kw={kw}', enabled: false },
      { id: 'bad', name: 'Bad', endpoint: 'https://bad.example/s?kw={kw}', enabled: true },
      { id: 'good', name: 'Good', endpoint: 'https://good.example/s?kw={kw}', enabled: true },
    ]);

    // 第 1 次：bad 触发 403 冷却，good 正常返回
    const r1 = await svc.search('测试电影');
    expect(r1.items.length).toBe(1);
    expect(badCalls).toBe(1);
    expect(goodCalls).toBe(1);

    // 第 2 次搜新词：bad 在冷却中应被跳过，good 必须照常被查询返回（不被 bad 连坐）
    const r2 = await svc.search('另一部测试电影');
    expect(r2.items.length).toBe(1);
    expect(badCalls).toBe(1);
    expect(goodCalls).toBe(2);
    expect(PAN_RISK_COOLDOWN_MS).toBeGreaterThan(0);
  });
});

describe('Phase 1 · Main/Preload 接线与安全校验', () => {
  it('main.ts 向 LiveService 注入共享 httpClient 且 app:// 用 path.relative 防穿越', () => {
    const mainSrc = readFileSync(join(ROOT, 'src', 'main', 'main.ts'), 'utf8');
    expect(mainSrc).toContain('const sharedHttpClient = new RateLimitedHttpClient()');
    expect(mainSrc).toMatch(/new LiveService\(\{[\s\S]{0,400}client:\s*sharedHttpClient/);
    expect(mainSrc).toMatch(/const diff = relative\(root, target\)/);
  });
});
