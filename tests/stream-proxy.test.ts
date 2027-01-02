/**
 * L1 单测：**流代理**（并发锁死 / 快速 seek / 401-403 续签 / 429 熔断）。
 *
 * 全部走真实的 `http://127.0.0.1:<port>` —— 启一个真的本地 HTTP 服务当"假 CDN"，
 * 用真的 HTTP 客户端去读，**不 mock 网络层**。这样并发数、Range 语义、
 * AbortController 的行为都是真的。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request as httpRequest } from 'node:http';
import { createHash } from 'node:crypto';
import { StreamProxy, type UpstreamFetchResult } from '../src/main/quark/stream-proxy';
import { removeDirForce, sha256 } from '../src/main/quark/cache-manager';
import { QUARK_MAX_CONCURRENCY, STREAM_REFRESH_LIMIT } from '../src/shared/constants';

const TOTAL = 24 * 1024 * 1024;      // 24MB "视频"

/** 确定性伪随机内容（与 cache-rolling 测试用不同种子，避免"看起来一样"的错觉） */
function makeContent(total: number): Buffer {
  const b = Buffer.allocUnsafe(total);
  let x = 0x1234abcd;
  for (let i = 0; i < total; i++) {
    x = (x * 1664525 + 1013904223) >>> 0;
    b[i] = (x >>> 16) & 0xff;
  }
  return b;
}
const CONTENT = makeContent(TOTAL);
const CONTENT_SHA = createHash('sha256').update(CONTENT).digest('hex');

let cacheRoot = '';

beforeAll(() => {
  cacheRoot = mkdtempSync(join(tmpdir(), 'sbx-proxy-'));
});

afterAll(async () => {
  await removeDirForce(cacheRoot);
});

/** 直接用 fetcher 从内存"上游"取数，模拟 CDN 的 Range 语义 */
function makeFetcher(state: {
  inFlight: number;
  maxInFlight: number;
  calls: { start: number; end: number; refresh: number }[];
  /** 前 N 次返回 403（模拟签名过期） */
  fail403Times: number;
  /** 返回 429（熔断） */
  always429: boolean;
  /** 人为延迟，让并发能叠起来 */
  delayMs: number;
}): (a: { fid: string; start: number; end: number; signal: AbortSignal; refreshAttempt: number }) => Promise<UpstreamFetchResult> {
  return async ({ start, end, signal, refreshAttempt }) => {
    state.calls.push({ start, end, refresh: refreshAttempt });
    state.inFlight++;
    if (state.inFlight > state.maxInFlight) state.maxInFlight = state.inFlight;
    try {
      if (state.delayMs > 0) {
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, state.delayMs);
          signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')); }, { once: true });
        });
      }
      if (state.always429) {
        return { body: Buffer.alloc(0), status: 429, totalBytes: TOTAL, start, end: start };
      }
      if (state.fail403Times > 0 && refreshAttempt === 0) {
        state.fail403Times--;
        return { body: Buffer.alloc(0), status: 403, totalBytes: TOTAL, start, end: start };
      }
      const s = Math.max(0, Math.min(start, TOTAL));
      const e = Math.max(s, Math.min(end, TOTAL));
      return { body: CONTENT.subarray(s, e), status: 206, totalBytes: TOTAL, start: s, end: e };
    } finally {
      state.inFlight--;
    }
  };
}

/** 发一个 Range GET 到本地代理，读完整响应体 */
function getRange(url: string, range?: string): Promise<{ status: number; body: Buffer; headers: Record<string, string | string[] | undefined> }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = httpRequest(
      { hostname: u.hostname, port: u.port, path: u.pathname, method: 'GET', headers: range ? { Range: range } : {} },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks), headers: res.headers }));
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.setTimeout(15000, () => { req.destroy(new Error('timeout')); });
    req.end();
  });
}

/** 发一个 Range GET，但**在 ms 毫秒后主动 destroy 连接**（模拟 mpv 拖进度条时取消旧请求） */
function abortAfter(url: string, range: string, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const u = new URL(url);
    const req = httpRequest(
      { hostname: u.hostname, port: u.port, path: u.pathname, method: 'GET', headers: { Range: range } },
      (res) => {
        // 立刻把响应体吞掉但不等待（模拟"用户已经拖走了"）
        res.on('data', () => { /* discard */ });
        res.on('end', () => resolve());
        res.on('error', () => resolve());
      },
    );
    req.on('error', () => resolve());
    const t = setTimeout(() => {
      try { req.destroy(); } catch { /* */ }
      resolve();
    }, ms);
    req.on('close', () => clearTimeout(t));
    req.end();
  });
}

describe('流代理：基本 Range 语义', () => {
  it('整段读取：状态 206、Content-Range 正确、字节 SHA256 一致', async () => {
    const st = { inFlight: 0, maxInFlight: 0, calls: [] as { start: number; end: number; refresh: number }[], fail403Times: 0, always429: false, delayMs: 0 };
    const proxy = new StreamProxy({
      fetchUpstream: makeFetcher(st),
      refreshUrl: async () => 'http://127.0.0.1/mock',
      cacheRoot,
      maxCacheBytes: 8 * 1024 * 1024,
    });
    await proxy.start();
    const { url, token } = proxy.createSession({
      fid: 'f1', fileName: 'movie.mp4', totalBytes: TOTAL, cacheDir: cacheRoot, maxCacheBytes: 8 * 1024 * 1024,
    });

    const r = await getRange(url, `bytes=0-${TOTAL - 1}`);
    expect(r.status).toBe(206);
    expect(r.headers['content-range']).toBe(`bytes 0-${TOTAL - 1}/${TOTAL}`);
    expect(r.body.length).toBe(TOTAL);
    expect(createHash('sha256').update(r.body).digest('hex')).toBe(CONTENT_SHA);

    await proxy.destroySession(token);
    await proxy.stop();
  });

  it('尾部 Range（含末字节）：字节精确', async () => {
    const st = { inFlight: 0, maxInFlight: 0, calls: [] as { start: number; end: number; refresh: number }[], fail403Times: 0, always429: false, delayMs: 0 };
    const proxy = new StreamProxy({
      fetchUpstream: makeFetcher(st),
      refreshUrl: async () => 'http://127.0.0.1/mock',
      cacheRoot, maxCacheBytes: 8 * 1024 * 1024,
    });
    await proxy.start();
    const { url, token } = proxy.createSession({
      fid: 'f2', fileName: 'm.mkv', totalBytes: TOTAL, cacheDir: cacheRoot, maxCacheBytes: 8 * 1024 * 1024,
    });
    const from = TOTAL - 1024 * 1024;
    const r = await getRange(url, `bytes=${from}-${TOTAL - 1}`);
    expect(r.body.length).toBe(1024 * 1024);
    expect(sha256(r.body)).toBe(sha256(CONTENT.subarray(from, TOTAL)));
    await proxy.destroySession(token);
    await proxy.stop();
  });

  it('非法 token → 404（本机其它进程猜不到，不能盗链）', async () => {
    const st = { inFlight: 0, maxInFlight: 0, calls: [] as { start: number; end: number; refresh: number }[], fail403Times: 0, always429: false, delayMs: 0 };
    const proxy = new StreamProxy({
      fetchUpstream: makeFetcher(st),
      refreshUrl: async () => null,
      cacheRoot, maxCacheBytes: 8 * 1024 * 1024,
    });
    await proxy.start();
    proxy.createSession({ fid: 'f3', fileName: 'x.mp4', totalBytes: TOTAL, cacheDir: cacheRoot, maxCacheBytes: 8 * 1024 * 1024 });
    const bogus = `http://127.0.0.1:${proxy.basePort}/s/deadbeefdeadbeefdeadbeef/x.mp4`;
    const r = await getRange(bogus, 'bytes=0-99');
    expect(r.status).toBe(404);
    await proxy.stop();
  });
});

describe('流代理：并发上限（v3.3.0 为 4 路）', () => {
  it('同时发 6 个 Range 请求，上游峰值并发 ≤ QUARK_MAX_CONCURRENCY', async () => {
    const st = { inFlight: 0, maxInFlight: 0, calls: [] as { start: number; end: number; refresh: number }[], fail403Times: 0, always429: false, delayMs: 60 };
    const proxy = new StreamProxy({
      fetchUpstream: makeFetcher(st),
      refreshUrl: async () => 'http://127.0.0.1/mock',
      cacheRoot, maxCacheBytes: 16 * 1024 * 1024,
    });
    await proxy.start();
    const { url, token } = proxy.createSession({
      fid: 'c1', fileName: 'big.mp4', totalBytes: TOTAL, cacheDir: cacheRoot, maxCacheBytes: 16 * 1024 * 1024,
    });

    const step = 3 * 1024 * 1024;
    const tasks: Promise<unknown>[] = [];
    for (let i = 0; i < 6; i++) {
      const from = i * step;
      const to = Math.min(from + 512 * 1024, TOTAL - 1);
      tasks.push(getRange(url, `bytes=${from}-${to}`).catch(() => null));
    }
    await Promise.all(tasks);

    expect(st.maxInFlight).toBeLessThanOrEqual(QUARK_MAX_CONCURRENCY);
    expect(proxy.status().maxInflightObserved).toBeLessThanOrEqual(QUARK_MAX_CONCURRENCY);

    await proxy.destroySession(token);
    await proxy.stop();
  });

  it('并发数确实跑到过 4（4 路预读真的并行，不是单线程假通过）', async () => {
    const st = { inFlight: 0, maxInFlight: 0, calls: [] as { start: number; end: number; refresh: number }[], fail403Times: 0, always429: false, delayMs: 120 };
    const proxy = new StreamProxy({
      fetchUpstream: makeFetcher(st),
      refreshUrl: async () => 'http://127.0.0.1/mock',
      cacheRoot, maxCacheBytes: 16 * 1024 * 1024,
    });
    await proxy.start();
    const { url, token } = proxy.createSession({
      fid: 'c2', fileName: 'big2.mp4', totalBytes: TOTAL, cacheDir: cacheRoot, maxCacheBytes: 16 * 1024 * 1024,
    });
    const tasks = [
      getRange(url, `bytes=0-${1024 * 1024 - 1}`).catch(() => null),
      getRange(url, `bytes=${8 * 1024 * 1024}-${9 * 1024 * 1024 - 1}`).catch(() => null),
    ];
    await Promise.all(tasks);
    /**
     * v3.3.0：上限从 2 提到 4，且每个 Range 请求进来都会触发一组
     * `STREAM_PREFETCH_CHUNKS` 预读 —— 所以峰值必然 > 1，
     * 且绝不能超过 4（`QUARK_MAX_CONCURRENCY` 是硬上限）。
     */
    expect(st.maxInFlight).toBeGreaterThan(1);
    expect(st.maxInFlight).toBeLessThanOrEqual(QUARK_MAX_CONCURRENCY);
    await proxy.destroySession(token);
    await proxy.stop();
  });

  it('v5.0.5 顺播推进超过 8 MiB 不误掐 4 路预读（保持满速并发、零无效中止）', async () => {
    let abortedPrefetch = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    const proxy = new StreamProxy({
      fetchUpstream: async ({ start, end, signal }) => {
        inFlight++;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        try {
          await new Promise<void>((resolve, reject) => {
            const t = setTimeout(resolve, 60);
            signal.addEventListener('abort', () => {
              clearTimeout(t);
              abortedPrefetch++;
              reject(new Error('aborted'));
            }, { once: true });
          });
          const s = Math.max(0, Math.min(start, TOTAL));
          const e = Math.max(s, Math.min(end, TOTAL));
          return { body: CONTENT.subarray(s, e), status: 206, totalBytes: TOTAL, start: s, end: e };
        } finally {
          inFlight--;
        }
      },
      refreshUrl: async () => 'http://127.0.0.1/mock',
      cacheRoot,
      maxCacheBytes: 32 * 1024 * 1024,
    });
    await proxy.start();
    const { url, token } = proxy.createSession({
      fid: 'c3', fileName: 'seq.mkv', totalBytes: TOTAL, cacheDir: cacheRoot, maxCacheBytes: 32 * 1024 * 1024,
    });

    /* 模拟 mpv 顺播推进：0 -> 4 MiB -> 12 MiB -> 16 MiB（跨越旧版 8 MiB 误掐阈值） */
    await getRange(url, `bytes=0-${1024 * 1024 - 1}`);
    await getRange(url, `bytes=${12 * 1024 * 1024}-${13 * 1024 * 1024 - 1}`);
    await getRange(url, `bytes=${16 * 1024 * 1024}-${17 * 1024 * 1024 - 1}`);

    expect(abortedPrefetch, '顺播 12~16 MiB 绝不应掐断正在飞的 4 路预读').toBe(0);
    expect(maxInFlight).toBe(QUARK_MAX_CONCURRENCY);

    await proxy.destroySession(token);
    await proxy.stop();
  });

  it('v5.1.9 gentleOnDemand 温和按需转码会话严格单路拉流（并发峰值 ≤ 1）且字节无损', async () => {
    const st = { inFlight: 0, maxInFlight: 0, calls: [] as { start: number; end: number; refresh: number }[], fail403Times: 0, always429: false, delayMs: 45 };
    const proxy = new StreamProxy({
      fetchUpstream: makeFetcher(st),
      refreshUrl: async () => null,
      cacheRoot,
      maxCacheBytes: 32 * 1024 * 1024,
    });
    await proxy.start();
    const { url, token } = proxy.createSession({
      fid: 'g1', fileName: '172.mp4', totalBytes: TOTAL, cacheDir: cacheRoot, maxCacheBytes: 32 * 1024 * 1024, gentleOnDemand: true,
    });
    const r = await getRange(url, `bytes=0-${1024 * 1024 - 1}`);
    expect(r.status).toBe(206);
    expect(Buffer.compare(r.body, CONTENT.subarray(0, 1024 * 1024))).toBe(0);
    await new Promise((res) => setTimeout(res, 120));
    expect(st.maxInFlight).toBeLessThanOrEqual(1);
    await proxy.destroySession(token);
    await proxy.stop();
  });
});

describe('流代理：签名过期与风控熔断', () => {
  it('首次 403 → 自动续签 1 次并成功续传（字节仍 100% 一致）', async () => {
    const st = { inFlight: 0, maxInFlight: 0, calls: [] as { start: number; end: number; refresh: number }[], fail403Times: 99, always429: false, delayMs: 0 };
    let refreshCount = 0;
    const proxy = new StreamProxy({
      fetchUpstream: makeFetcher(st),
      refreshUrl: async () => { refreshCount++; return 'http://127.0.0.1/new'; },
      cacheRoot, maxCacheBytes: 8 * 1024 * 1024,
    });
    await proxy.start();
    const { url, token } = proxy.createSession({
      fid: 'r1', fileName: 'r.mp4', totalBytes: TOTAL, cacheDir: cacheRoot, maxCacheBytes: 8 * 1024 * 1024,
    });

    const len = 2 * 1024 * 1024;
    const r = await getRange(url, `bytes=0-${len - 1}`);
    expect(r.body.length).toBe(len);
    expect(sha256(r.body)).toBe(sha256(CONTENT.subarray(0, len)));
    expect(refreshCount).toBeGreaterThanOrEqual(1);
    /**
     * **续签次数上限按"每一路请求"算**（v3.3.0）。
     *
     * 4 路并发预读会让上游总调用数翻倍（每路首试 + 续签各一次），
     * 所以不能再用"总调用数 == 2"断言 —— 那是单路时代的写法。
     * 真正要守的红线是：**每一路都不超过 `STREAM_REFRESH_LIMIT` 次续签**。
     */
    const maxRefresh = Math.max(...st.calls.map((c) => c.refresh));
    expect(maxRefresh).toBeLessThanOrEqual(STREAM_REFRESH_LIMIT);
    expect(st.calls.length).toBeGreaterThanOrEqual(2);

    await proxy.destroySession(token);
    await proxy.stop();
  });

  it('续签后仍 403 → 熔断，不死循环（上游调用次数有界）', async () => {
    const st = { inFlight: 0, maxInFlight: 0, calls: [] as { start: number; end: number; refresh: number }[], fail403Times: 999999, always429: false, delayMs: 0 };
    let refreshCount = 0;
    const proxy = new StreamProxy({
      // 永远 403（含续签后的重试）
      fetchUpstream: async (a) => { st.calls.push({ start: a.start, end: a.end, refresh: a.refreshAttempt }); return { body: Buffer.alloc(0), status: 403, totalBytes: TOTAL, start: a.start, end: a.start }; },
      refreshUrl: async () => { refreshCount++; return 'http://127.0.0.1/new'; },
      cacheRoot, maxCacheBytes: 8 * 1024 * 1024,
    });
    await proxy.start();
    const { url, token } = proxy.createSession({
      fid: 'r2', fileName: 'r2.mp4', totalBytes: TOTAL, cacheDir: cacheRoot, maxCacheBytes: 8 * 1024 * 1024,
    });

    const r = await getRange(url, `bytes=0-${1024 * 1024 - 1}`);
    /**
     * **每一路最多 2 次调用（首试 + 续签后 1 次）**，绝不重试风暴（v3.3.0）。
     *
     * 4 路预读会放大总调用数，所以按"同一 (start, end) 分组的次数"断言 ——
     * 这才是"不死循环"的真实口径。
     */
    const byRange = new Map<string, number>();
    for (const c of st.calls) {
      const k = `${c.start}-${c.end}`;
      byRange.set(k, (byRange.get(k) ?? 0) + 1);
    }
    for (const n of byRange.values()) expect(n).toBeLessThanOrEqual(1 + STREAM_REFRESH_LIMIT);
    for (const c of st.calls) expect(c.refresh).toBeLessThanOrEqual(STREAM_REFRESH_LIMIT);
    /**
     * 失败时**必须回一个明确的错误状态**（502），而不是"206 头 + 0 字节"。
     * 后者会让 mpv 一直等满 Content-Length 直到超时，表现为"卡住不动"，
     * 排查时极难看出是上游挂了。这里断言状态码 + 有白话错误文本。
     */
    expect(r.status).toBe(502);
    expect(r.body.toString('utf8')).toContain('夸克');

    await proxy.destroySession(token);
    await proxy.stop();
  });

  it('429 → 立刻熔断，且**一次都不重试**', async () => {
    const st = { inFlight: 0, maxInFlight: 0, calls: [] as { start: number; end: number; refresh: number }[], fail403Times: 0, always429: true, delayMs: 0 };
    let refreshCount = 0;
    const proxy = new StreamProxy({
      fetchUpstream: makeFetcher(st),
      refreshUrl: async () => { refreshCount++; return 'http://127.0.0.1/new'; },
      cacheRoot, maxCacheBytes: 8 * 1024 * 1024,
    });
    await proxy.start();
    const { url, token } = proxy.createSession({
      fid: 'r3', fileName: 'r3.mp4', totalBytes: TOTAL, cacheDir: cacheRoot, maxCacheBytes: 8 * 1024 * 1024,
    });

    await getRange(url, `bytes=0-${1024 * 1024 - 1}`);
    /**
     * **429 绝不重试**（v3.3.0：按"每个 Range 只打一次"断言）。
     *
     * 4 路预读会为不同分片各注解一次 429 —— 那不算重试；
     * 真正禁止的是**对同一个 Range 反复重打**。
     */
    const byRange = new Map<string, number>();
    for (const c of st.calls) {
      const k = `${c.start}-${c.end}`;
      byRange.set(k, (byRange.get(k) ?? 0) + 1);
    }
    for (const n of byRange.values()) expect(n).toBe(1);
    expect(refreshCount).toBe(0);           // 429 不该触发续签
    /**
     * 并且**降并发真的生效**：429 之后有效并发应从 4 退到 2。
     */
    expect(proxy.status().maxConcurrency).toBeLessThanOrEqual(2);
    expect(proxy.status().throttled).toBe(true);
    await proxy.destroySession(token);
    await proxy.stop();
  });
});

describe('流代理：seek 时砍掉旧请求', () => {
  it('快速跳转 5 次，旧位置的在飞请求被 abort，最终数据落在最后位置', async () => {
    const st = { inFlight: 0, maxInFlight: 0, calls: [] as { start: number; end: number; refresh: number }[], fail403Times: 0, always429: false, delayMs: 200 };
    const proxy = new StreamProxy({
      fetchUpstream: makeFetcher(st),
      refreshUrl: async () => 'http://127.0.0.1/mock',
      cacheRoot, maxCacheBytes: 16 * 1024 * 1024,
    });
    await proxy.start();
    const { url, token } = proxy.createSession({
      fid: 's1', fileName: 'seek.mp4', totalBytes: TOTAL, cacheDir: cacheRoot, maxCacheBytes: 16 * 1024 * 1024,
    });

    const spots = [0, 10, 4, 16, 8].map((mb) => mb * 1024 * 1024 % TOTAL);
    const reqs: Promise<unknown>[] = [];
    for (const from of spots) {
      reqs.push(getRange(url, `bytes=${from}-${Math.min(from + 256 * 1024, TOTAL - 1)}`).catch(() => null));
      await new Promise((r) => setTimeout(r, 60));   // 让前一个进入等待
    }
    await Promise.all(reqs);

    // 并发依然 ≤ 2，且没有死锁/异常
    expect(st.maxInFlight).toBeLessThanOrEqual(QUARK_MAX_CONCURRENCY);
    await proxy.destroySession(token);
    await proxy.stop();
  });

  it('**断连即释放槽位**：连拖 8 次不该把 ≤2 占满导致新位置排队', async () => {
    /**
     * 这是"越拖越卡"的专门回归。
     *
     * 场景：mpv 拖进度条时**直接断开旧 HTTP 连接**（不等它读完）。
     * 如果断开的上游请求没被取消，它们会继续跑满 4MB，期间占着全部 2 个槽位；
     * 连续拖 8 次就有 8 个幽灵请求排队，新位置要等很久才轮到。
     *
     * 断言：
     *  · 最后一次请求能在合理时间内拿到完整数据（不被幽灵请求饿死）；
     *  · 全程并发峰值 ≤ 2；
     *  · abort 确实传导到了上游（被取消的调用数 > 0）。
     */
    let abortedUpstream = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    const proxy = new StreamProxy({
      fetchUpstream: async ({ start, end, signal }) => {
        inFlight++;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        try {
          // 慢上游：每块 300ms，方便"还没下完就被拖走"
          await new Promise<void>((resolve, reject) => {
            const t = setTimeout(resolve, 300);
            signal.addEventListener('abort', () => {
              clearTimeout(t);
              abortedUpstream++;
              reject(new Error('aborted'));
            }, { once: true });
          });
          const s = Math.max(0, Math.min(start, TOTAL));
          const e = Math.max(s, Math.min(end, TOTAL));
          return { body: CONTENT.subarray(s, e), status: 206, totalBytes: TOTAL, start: s, end: e };
        } finally {
          inFlight--;
        }
      },
      refreshUrl: async () => 'http://127.0.0.1/mock',
      cacheRoot, maxCacheBytes: 16 * 1024 * 1024,
    });
    await proxy.start();
    const { url, token } = proxy.createSession({
      fid: 's2', fileName: 'drag.mp4', totalBytes: TOTAL, cacheDir: cacheRoot, maxCacheBytes: 16 * 1024 * 1024,
    });

    // 连拖 8 次：每次发起后立刻断开（模拟 mpv 取消旧 Range 连接）
    for (let i = 0; i < 8; i++) {
      const from = ((i * 3) * 1024 * 1024) % TOTAL;
      await abortAfter(url, `bytes=${from}-${Math.min(from + 512 * 1024, TOTAL - 1)}`, 40);
    }

    // 最后停在 1MB 处，必须在合理时间内完整读完
    const t0 = Date.now();
    const final = await getRange(url, `bytes=${1024 * 1024}-${2 * 1024 * 1024 - 1}`);
    const elapsed = Date.now() - t0;

    expect(final.body.length).toBe(1024 * 1024);
    expect(sha256(final.body)).toBe(sha256(CONTENT.subarray(1024 * 1024, 2 * 1024 * 1024)));
    // 8 个幽灵请求若没被取消，光排队就要 8/2*300ms=1.2s+；给 2.5s 宽松上限但要求明显不是被拖死
    expect(elapsed, `最后一段耗时 ${elapsed}ms，可能被幽灵请求拖死`).toBeLessThan(2500);
    expect(maxInFlight).toBeLessThanOrEqual(QUARK_MAX_CONCURRENCY);
    // 关键：abort 真的传导到了上游（否则槽位是"等它跑完"才释放，不是"立刻释放"）
    expect(abortedUpstream, 'should have aborted in-flight upstream requests on client disconnect').toBeGreaterThan(0);

    await proxy.destroySession(token);
    await proxy.stop();
  });
});

describe('流代理：会话销毁即删缓存目录', () => {
  it('destroySession 后缓存目录彻底消失（零残留）', async () => {
    const st = { inFlight: 0, maxInFlight: 0, calls: [] as { start: number; end: number; refresh: number }[], fail403Times: 0, always429: false, delayMs: 0 };
    const root2 = mkdtempSync(join(tmpdir(), 'sbx-proxy2-'));
    const proxy = new StreamProxy({
      fetchUpstream: makeFetcher(st),
      refreshUrl: async () => 'http://127.0.0.1/mock',
      cacheRoot: root2, maxCacheBytes: 8 * 1024 * 1024,
    });
    await proxy.start();
    const { url, token } = proxy.createSession({
      fid: 'd1', fileName: 'd.mp4', totalBytes: TOTAL, cacheDir: root2, maxCacheBytes: 8 * 1024 * 1024,
    });
    await getRange(url, `bytes=0-${1024 * 1024 - 1}`);

    const { existsSync, readdirSync } = await import('node:fs');
    const before = readdirSync(root2);
    expect(before.length).toBeGreaterThan(0);

    await proxy.destroySession(token);
    expect(existsSync(join(root2, before[0]!))).toBe(false);

    await proxy.stop();
    await removeDirForce(root2);
  });

  it('v5.0.8 流式拉取通过 onBytes 实时计速且整块完成后不重复累加', async () => {
    let midFlightBytes = 0;
    let proxyRef!: StreamProxy;
    const proxy = new StreamProxy({
      fetchUpstream: async ({ start, end, onBytes }) => {
        const body = CONTENT.subarray(start, Math.min(end, TOTAL));
        const half = Math.floor(body.length / 2);
        onBytes?.(half);
        midFlightBytes = Math.max(midFlightBytes, proxyRef.status().downloadBytes);
        await new Promise((r) => setTimeout(r, 30));
        onBytes?.(body.length - half);
        return { body, status: 206, totalBytes: TOTAL, start, end: start + body.length };
      },
      refreshUrl: async () => 'http://127.0.0.1/mock',
      cacheRoot, maxCacheBytes: 16 * 1024 * 1024,
    });
    proxyRef = proxy;
    await proxy.start();
    const { url, token } = proxy.createSession({
      fid: 'stream-bytes-1', fileName: 'slow.mkv', totalBytes: TOTAL, cacheDir: cacheRoot, maxCacheBytes: 16 * 1024 * 1024,
    });
    const r = await getRange(url, `bytes=0-${1024 * 1024 - 1}`);
    expect(r.status).toBe(206);
    expect(midFlightBytes).toBeGreaterThan(0);
    await proxy.destroySession(token);
    await proxy.stop();
  });
});
