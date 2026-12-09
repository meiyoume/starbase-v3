/**
 * L1 单测：**限速客户端的队列不能死锁**。
 *
 * 这是本轮一个真实且极难定位的线上故障（表现为「云端清理 45 秒超时、什么都没发出去」）：
 *
 *  `acquire()` 排队后**只在一个条件下**挂 `setTimeout(pump)`：
 *    `if (st.active < maxConcurrency && wait > 0)`
 *  而「并发已满」时完全靠 `release()` 来唤醒队列。
 *  偏偏 `release()` 只在某个请求**真正结束**时才跑；当没有在飞的请求、
 *  却还有排队的调用方时（超时/熔断提前返回后计数与事实脱节），
 *  队列**永远没人来推**，调用方一直挂到上层硬超时。
 *
 * 修复：`acquire()` 与 `pump()` 都必须**无条件**保证"还有人会再来推一次"，
 * 且重试间隔有界（≤ gapSameHostMs），不会自旋也不会永久卡住。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RateLimitedHttpClient } from '../src/main/net/http-client';

const ROOT = join(__dirname, '..');

/** 手动推进的假时钟 + 假 sleep 队列 */
function fakeClock() {
  let now = 1_000_000;
  const pending: Array<{ at: number; fn: () => void }> = [];
  return {
    now: () => now,
    sleep: async (ms: number): Promise<void> => {
      /** 立刻记账，让测试能主动推进 */
      await new Promise<void>((resolve) => { pending.push({ at: now + ms, fn: resolve }); });
    },
    /** 推进时钟并执行到点的回调 */
    tick(ms: number): void {
      now += ms;
      const due = pending.filter((p) => p.at <= now);
      for (const p of due) {
        const i = pending.indexOf(p);
        if (i >= 0) pending.splice(i, 1);
        p.fn();
      }
    },
    pendingCount: () => pending.length,
  };
}

describe('限速客户端：队列唤醒（防死锁）', () => {
  it('源码里 acquire 的定时器是**无条件**挂的（不再有 active<max 的条件）', () => {
    const src = readFileSync(join(ROOT, 'src', 'main', 'net', 'http-client.ts'), 'utf8');
    const code = src.split('\n')
      .filter((l) => { const t = l.trim(); return !t.startsWith('*') && !t.startsWith('//') && !t.startsWith('/*'); })
      .join('\n');
    const at = code.indexOf('private acquire(');
    expect(at).toBeGreaterThan(-1);
    const body = code.slice(at, at + 1600);
    /**
     * 旧写法（真 bug）：
     *   if (st.active < this.maxConcurrencyPerHost && wait > 0) {
     *     setTimeout(() => this.pump(host), wait);
     *   }
     * 它让"并发满"这种情况完全没有定时器兜底。
     */
    expect(body).not.toMatch(/if \(st\.active < this\.maxConcurrencyPerHost && wait > 0\)/);
    // 现在必须无条件挂
    expect(body).toMatch(/setTimeout\(\(\) => this\.pump\(host\), wait\)/);
  });

  it('pump() 在"放不出去"时也会挂一次有界重试', () => {
    const src = readFileSync(join(ROOT, 'src', 'main', 'net', 'http-client.ts'), 'utf8');
    const code = src.split('\n')
      .filter((l) => { const t = l.trim(); return !t.startsWith('*') && !t.startsWith('//') && !t.startsWith('/*'); })
      .join('\n');
    const at = code.indexOf('private pump(');
    expect(at).toBeGreaterThan(-1);
    const body = code.slice(at, at + 1400);
    /** 收尾必须有一段"队列非空就再推一次" */
    expect(body).toMatch(/if \(st\.queue\.length[\s\S]{0,300}setTimeout\(\(\) => this\.pump\(host\)/);
    // 且等待时间有界（不能等到天荒地老）
    expect(body).toMatch(/gapSameHostMs/);
  });

  it('主流程：并发上限 1 时，两个并发请求都会被放行（不会有一个永久卡住）', async () => {
    const clock = fakeClock();
    let inFlight = 0;
    let maxSeen = 0;
    const client = new RateLimitedHttpClient({
      gapSameHostMs: 50,
      maxConcurrencyPerHost: 1,
      timeoutMs: 5000,
      now: clock.now,
      sleep: clock.sleep,
      offline: false,
      fetchImpl: (async () => {
        inFlight++;
        maxSeen = Math.max(maxSeen, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight--;
        return new Response('{"code":0}', { status: 200 });
      }) as unknown as typeof fetch,
    });

    const p1 = client.request('http://127.0.0.1:9/a');
    const p2 = client.request('http://127.0.0.1:9/b');

    /** 推进时钟，让同域间隔与排队都过去 */
    for (let i = 0; i < 40; i++) {
      clock.tick(25);
      await new Promise((r) => setTimeout(r, 5));
    }

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    /** 并发上限必须被尊重 */
    expect(maxSeen).toBeLessThanOrEqual(1);
  }, 15000);

  it('熔断后队列里的调用方全部拿到明确错误（不留悬挂）', async () => {
    const clock = fakeClock();
    const client = new RateLimitedHttpClient({
      gapSameHostMs: 50,
      maxConcurrencyPerHost: 2,
      timeoutMs: 3000,
      cooldownMs: 60_000,
      now: clock.now,
      sleep: clock.sleep,
      offline: false,
      fetchImpl: (async () => new Response('{}', { status: 429 })) as unknown as typeof fetch,
    });

    const rs = await Promise.all([
      client.request('http://127.0.0.1:9/x'),
      client.request('http://127.0.0.1:9/y'),
    ]);
    for (const r of rs) expect(r.ok).toBe(false);
    // 至少一个明确是限流错误
    expect(rs.some((r) => !r.ok && (r.error.code === 'RATE_LIMITED' || r.error.code === 'NETWORK'))).toBe(true);
  }, 15000);
});
