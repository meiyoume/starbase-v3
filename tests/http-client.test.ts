/**
 * L1 单测：**HTTP 限速 / 熔断 / 离线硬闸**。
 *
 * 这组是"防封 IP"底座的守门人。三条必须成立：
 *  ① 同域限并发 + 最小间隔（不能盲目并发）
 *  ② 403 / 418 / 429 **立刻熔断**，不再重试
 *  ③ `STARBASE_OFFLINE=1` 时任何非回环地址直接拒绝（离线审计靠它）
 */
import { describe, it, expect, vi } from 'vitest';
import { RateLimitedHttpClient, isLoopback, normalizeHost, sanitizeHeaders } from '../src/main/net/http-client';
import { GAP_SAME_HOST_MS, MAX_CONCURRENCY_PER_HOST, RATE_LIMIT_COOLDOWN_MS } from '../src/shared/constants';

/** 可控的假 fetch：记录调用序列，按脚本返回 */
function fakeFetch(script: Array<{ status: number; body?: string; host?: string }> = []) {
  const calls: Array<{ url: string; at: number }> = [];
  let i = 0;
  const fn = (async (url: string) => {
    calls.push({ url, at: Date.now() });
    const s = script[Math.min(i, script.length - 1)] ?? { status: 200, body: 'ok' };
    i++;
    const body = new TextEncoder().encode(s.body ?? 'ok');
    return {
      status: s.status,
      ok: s.status >= 200 && s.status < 300,
      url,
      headers: new Headers({ 'content-type': 'text/plain' }),
      arrayBuffer: async () => body.buffer,
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return { fn, calls };
}

describe('回环判定（离线硬闸的基础）', () => {
  it('127.x / localhost / ::1 都算回环', () => {
    expect(isLoopback('127.0.0.1')).toBe(true);
    expect(isLoopback('127.1.2.3')).toBe(true);
    expect(isLoopback('localhost')).toBe(true);
    expect(isLoopback('LOCALHOST')).toBe(true);
    expect(isLoopback('::1')).toBe(true);
    expect(isLoopback('[::1]')).toBe(true);
  });

  it('公网域名/IP 不算回环', () => {
    expect(isLoopback('example.com')).toBe(false);
    expect(isLoopback('8.8.8.8')).toBe(false);
    expect(isLoopback('127.0.0.1.evil.com')).toBe(false);
    expect(isLoopback('localhost.evil.com')).toBe(false);
  });

  it('normalizeHost 去空格/小写/去方括号', () => {
    expect(normalizeHost('  Example.COM ')).toBe('example.com');
    expect(normalizeHost('[::1]')).toBe('::1');
  });
});

describe('离线硬闸', () => {
  it('**offline 模式拒绝一切非回环请求**', async () => {
    const { fn, calls } = fakeFetch([{ status: 200 }]);
    const c = new RateLimitedHttpClient({ offline: true, fetchImpl: fn });
    const r = await c.request('https://example.com/x');
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('OFFLINE_BLOCKED');
      expect(r.error.message).toContain('离线模式');
    }
    // **一个请求都不能发出去**
    expect(calls).toHaveLength(0);
  });

  it('offline 模式允许回环', async () => {
    const { fn } = fakeFetch([{ status: 200, body: 'local' }]);
    const c = new RateLimitedHttpClient({ offline: true, fetchImpl: fn });
    const r = await c.request('http://127.0.0.1:9978/x');
    expect(r.ok).toBe(true);
  });

  it('默认读 STARBASE_OFFLINE 环境变量（测试里已设 1）', () => {
    // vitest.config.ts 里 env: { STARBASE_OFFLINE: '1' }
    expect(process.env.STARBASE_OFFLINE).toBe('1');
  });

  it('非 http(s) 协议直接拒绝', async () => {
    const c = new RateLimitedHttpClient({ offline: true });
    for (const u of ['file:///C:/x', 'ftp://a.com/x', 'javascript:alert(1)']) {
      const r = await c.request(u);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('BAD_INPUT');
    }
  });

  it('格式错误的 URL 给可读错误（不抛异常）', async () => {
    const c = new RateLimitedHttpClient({ offline: true });
    const r = await c.request('not a url');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toContain('地址格式不对');
  });
});

describe('限流熔断', () => {
  it('403 立刻熔断并给出冷却剩余秒数', async () => {
    const { fn, calls } = fakeFetch([{ status: 403 }]);
    const c = new RateLimitedHttpClient({ offline: true, fetchImpl: fn, cooldownMs: RATE_LIMIT_COOLDOWN_MS });
    const r = await c.request('http://127.0.0.1/a');
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('RATE_LIMITED');
      expect(r.error.message).toContain('403');
      expect(r.error.retryAt).toBeGreaterThan(Date.now());
    }
    expect(c.isCoolingDown('127.0.0.1')).toBe(true);
    // 只请求了一次，没有重试
    expect(calls).toHaveLength(1);
  });

  it('418 / 429 同样触发熔断', async () => {
    for (const code of [418, 429]) {
      const { fn } = fakeFetch([{ status: code }]);
      const c = new RateLimitedHttpClient({ offline: true, fetchImpl: fn });
      const r = await c.request('http://127.0.0.1/x');
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('RATE_LIMITED');
      expect(c.isCoolingDown('127.0.0.1')).toBe(true);
    }
  });

  it('**熔断期间再请求立刻拒绝，且不发出网络调用**', async () => {
    const { fn, calls } = fakeFetch([{ status: 429 }]);
    const c = new RateLimitedHttpClient({ offline: true, fetchImpl: fn });
    await c.request('http://127.0.0.1/a');
    const before = calls.length;
    const r2 = await c.request('http://127.0.0.1/b');
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error.message).toContain('限流');
    expect(calls.length).toBe(before);   // 没有再打
  });

  it('冷却过期后自动恢复', async () => {
    let t = 1_000_000;
    const { fn } = fakeFetch([{ status: 429 }, { status: 200 }]);
    const c = new RateLimitedHttpClient({
      offline: true, fetchImpl: fn, cooldownMs: 5000, now: () => t, gapSameHostMs: 0,
    });
    const r1 = await c.request('http://127.0.0.1/a');
    expect(r1.ok).toBe(false);
    t += 5100;
    const r2 = await c.request('http://127.0.0.1/a');
    expect(r2.ok).toBe(true);
  });

  it('不同域名互不影响熔断', async () => {
    const { fn } = fakeFetch([{ status: 429 }, { status: 200 }]);
    const c = new RateLimitedHttpClient({ offline: true, fetchImpl: fn, gapSameHostMs: 0 });
    await c.request('http://127.0.0.1/a');
    expect(c.isCoolingDown('127.0.0.1')).toBe(true);
    expect(c.isCoolingDown('localhost')).toBe(false);
    const r = await c.request('http://localhost/b');
    expect(r.ok).toBe(true);
  });

  it('reset() 能手动解除熔断', async () => {
    const { fn } = fakeFetch([{ status: 429 }]);
    const c = new RateLimitedHttpClient({ offline: true, fetchImpl: fn });
    await c.request('http://127.0.0.1/a');
    expect(c.isCoolingDown('127.0.0.1')).toBe(true);
    c.reset('127.0.0.1');
    expect(c.isCoolingDown('127.0.0.1')).toBe(false);
  });

  it('cooldownRemainingMs 随时间递减到 0', async () => {
    let t = 1_000_000;
    const { fn } = fakeFetch([{ status: 429 }]);
    const c = new RateLimitedHttpClient({
      offline: true, fetchImpl: fn, cooldownMs: 10_000, now: () => t,
    });
    await c.request('http://127.0.0.1/a');
    expect(c.cooldownRemainingMs('127.0.0.1')).toBe(10_000);
    t += 4000;
    expect(c.cooldownRemainingMs('127.0.0.1')).toBe(6000);
    t += 7000;
    expect(c.cooldownRemainingMs('127.0.0.1')).toBe(0);
  });
});

describe('按域并发限制', () => {
  it('单域并发不超过上限（默认 2）', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const fn = (async (url: string) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 40));
      inFlight--;
      return {
        status: 200, ok: true, url,
        headers: new Headers(),
        arrayBuffer: async () => new Uint8Array([1]).buffer,
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const c = new RateLimitedHttpClient({
      offline: true, fetchImpl: fn, gapSameHostMs: 0, maxConcurrencyPerHost: 2,
    });
    await Promise.all(Array.from({ length: 6 }, (_, i) => c.request(`http://127.0.0.1/${i}`)));
    expect(maxInFlight).toBeLessThanOrEqual(MAX_CONCURRENCY_PER_HOST);
    expect(maxInFlight).toBeGreaterThan(1);   // 确实并发了（不是退化成串行）
  });

  it('同域请求之间强制间隔（≥ gapSameHostMs）', async () => {
    const calls: number[] = [];
    const fn = (async (url: string) => {
      calls.push(Date.now());
      return {
        status: 200, ok: true, url, headers: new Headers(),
        arrayBuffer: async () => new Uint8Array([1]).buffer,
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const gap = 120;
    const c = new RateLimitedHttpClient({
      offline: true, fetchImpl: fn, gapSameHostMs: gap, maxConcurrencyPerHost: 4,
    });
    await c.request('http://127.0.0.1/a');
    await c.request('http://127.0.0.1/b');
    await c.request('http://127.0.0.1/c');
    expect(calls.length).toBe(3);
    // 第 2、3 次必须比前一次晚至少 ~gap（留 40ms 容差）
    expect(calls[1]! - calls[0]!).toBeGreaterThanOrEqual(gap - 40);
    expect(calls[2]! - calls[1]!).toBeGreaterThanOrEqual(gap - 40);
  });

  it('默认间隔常量就是 1500ms（配置项没被改坏）', () => {
    expect(GAP_SAME_HOST_MS).toBe(1500);
  });
});

describe('请求头清洗（HTTP 侧）', () => {
  it('含 CR/LF/NUL 的头被丢弃', () => {
    const got = sanitizeHeaders({ 'X-A': 'ok', 'X-B': 'a\r\nb', 'X-C': 'n\0ul' });
    expect(got).toEqual({ 'X-A': 'ok' });
  });

  it('空/undefined 安全', () => {
    expect(sanitizeHeaders(undefined)).toEqual({});
  });
});

describe('错误包装', () => {
  it('网络异常变成 NETWORK 而不是抛出', async () => {
    const fn = (async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch;
    const c = new RateLimitedHttpClient({ offline: true, fetchImpl: fn, gapSameHostMs: 0 });
    const r = await c.request('http://127.0.0.1/x');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('NETWORK');
  });

  it('超时变成 TIMEOUT 且有可读消息', async () => {
    const fn = ((url: string, init: RequestInit) => new Promise<Response>((_res, rej) => {
      init.signal?.addEventListener('abort', () => rej(new Error('timeout')));
    })) as unknown as typeof fetch;
    const c = new RateLimitedHttpClient({
      offline: true, fetchImpl: fn, timeoutMs: 60, gapSameHostMs: 0,
    });
    const r = await c.request('http://127.0.0.1/slow');
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('TIMEOUT');
      expect(r.error.message).toContain('超时');
    }
  });

  it('返回最终响应地址（重定向后的 res.url），不是请求地址', async () => {
    const fn = (async (url: string) => ({
      status: 200, ok: true, url: 'http://127.0.0.1/final/redirected.m3u8',
      headers: new Headers(),
      arrayBuffer: async () => new Uint8Array([1]).buffer,
    })) as unknown as typeof fetch;
    const c = new RateLimitedHttpClient({ offline: true, fetchImpl: fn, gapSameHostMs: 0 });
    const r = await c.request('http://127.0.0.1/orig');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.data.url).toBe('http://127.0.0.1/final/redirected.m3u8');
  });
});

void vi;
