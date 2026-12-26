/**
 * **统一防封 IP 网络底座**。
 *
 * 三条硬约束（每一条都来自旧项目真机踩过的坑）：
 *  ① **按域名限并发**（默认 2）+ **同域最小间隔**（1500ms）——
 *     实测同一个 m3u8 源连着敲会 429，跨域名也吃限流；
 *  ② 命中 `403 / 418 / 429` **立刻熔断该域名并抛明确错误**，
 *     绝不盲目循环重试（旧项目"重试 3 次"把 403 变成更长的封禁）；
 *  ③ `STARBASE_OFFLINE=1` 时**拒绝一切非回环请求** —— 这是离线审计的硬闸，
 *     测试跑出外连就是审计失败，不靠"记得别联网"。
 */
import {
  GAP_SAME_HOST_MS,
  HTTP_TIMEOUT_MS,
  LOOPBACK_HOSTS,
  MAX_CONCURRENCY_PER_HOST,
  OFFLINE_ENV_KEY,
  RATE_LIMIT_COOLDOWN_MS,
  RATE_LIMIT_STATUSES,
} from '../../shared/constants';
import { type AppError, type Result, appError, fail, ok } from '../../shared/types';

export interface HttpClientOptions {
  /** 同域最小间隔，默认 GAP_SAME_HOST_MS */
  readonly gapSameHostMs?: number;
  /** 单域最大并发，默认 MAX_CONCURRENCY_PER_HOST */
  readonly maxConcurrencyPerHost?: number;
  /** 单次请求超时，默认 HTTP_TIMEOUT_MS */
  readonly timeoutMs?: number;
  /** 熔断冷却，默认 RATE_LIMIT_COOLDOWN_MS */
  readonly cooldownMs?: number;
  /** 注入时钟（测试用），默认 Date.now */
  readonly now?: () => number;
  /** 注入 sleep（测试用），默认真 sleep */
  readonly sleep?: (ms: number) => Promise<void>;
  /** 注入 fetch（测试用），默认 globalThis.fetch */
  readonly fetchImpl?: typeof fetch;
  /** 离线硬闸开关，默认读 process.env */
  readonly offline?: boolean;
}

export interface HttpRequestOptions {
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array;
  /** 覆盖域名（默认取 URL 的 host）；同源多域场景用 */
  readonly hostKey?: string;
  /** 可选覆盖本次请求后的同域最小间隔（ms）；未传时沿用默认 gapSameHostMs */
  readonly gapMs?: number;
}

export interface HttpResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly headers: Record<string, string>;
  /**
   * **逐条 `Set-Cookie`**（保留原始字符串）。
   *
   * 为什么不从 `headers['set-cookie']` 里切：多个 Set-Cookie 合并后
   * 会被逗号连起来，而 `Expires=Wed, 21 Oct 2025 07:28:00 GMT` 本身含逗号，
   * 简单 split(',') 会把一条切成两条、解析出垃圾 —— 这是夸克
   * `__puus` 刷新丢失的经典坑。能拿到 `getSetCookie()` 就逐条保留。
   */
  readonly setCookies: readonly string[];
  readonly text: string;
  readonly bytes: number;
  /**
   * **原始响应字节**（二进制安全）。
   *
   * 图床 / 字体 / 任何非文本资源必须用它：`text` 是 UTF-8 解码结果，
   * 对二进制会把非法字节换成 U+FFFD，数据不可逆地损坏。
   */
  readonly rawBytes: Uint8Array;
  readonly url: string;
}

interface HostState {
  active: number;
  /** 该域下一次允许开始请求的时间戳（同域间隔闸） */
  nextAllowedAt: number;
  /** 熔断截止时间戳；0 表示没熔断 */
  blockedUntil: number;
  queue: Array<() => void>;
  /** 单一去重推进定时器，防止并发满载产生 0ms 忙等风暴 */
  pumpTimer: ReturnType<typeof setTimeout> | null;
  pumpAt: number;
}

export class RateLimitedHttpClient {
  private readonly hosts = new Map<string, HostState>();
  private readonly gapSameHostMs: number;
  private readonly maxConcurrencyPerHost: number;
  private readonly timeoutMs: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly fetchImpl: typeof fetch;
  private readonly offline: boolean;

  constructor(opts: HttpClientOptions = {}) {
    this.gapSameHostMs = opts.gapSameHostMs ?? GAP_SAME_HOST_MS;
    this.maxConcurrencyPerHost = Math.max(1, opts.maxConcurrencyPerHost ?? MAX_CONCURRENCY_PER_HOST);
    this.timeoutMs = opts.timeoutMs ?? HTTP_TIMEOUT_MS;
    this.cooldownMs = opts.cooldownMs ?? RATE_LIMIT_COOLDOWN_MS;
    this.now = opts.now ?? (() => Date.now());
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.fetchImpl = opts.fetchImpl ?? ((...a) => globalThis.fetch(...a));
    this.offline = opts.offline ?? process.env[OFFLINE_ENV_KEY] === '1';
  }

  /** 该域是否处于熔断冷却中（诊断/界面提示用） */
  isCoolingDown(host: string): boolean {
    const st = this.hosts.get(normalizeHost(host));
    return !!st && st.blockedUntil > this.now();
  }

  /** 冷却剩余毫秒（0 = 没熔断） */
  cooldownRemainingMs(host: string): number {
    const st = this.hosts.get(normalizeHost(host));
    if (!st) return 0;
    return Math.max(0, st.blockedUntil - this.now());
  }

  /** 测试/换源时清掉某域（或全部）的熔断与排队状态 */
  reset(host?: string): void {
    if (host) {
      const k = normalizeHost(host);
      const st = this.hosts.get(k);
      if (st?.pumpTimer) { clearTimeout(st.pumpTimer); st.pumpTimer = null; st.pumpAt = 0; }
      this.hosts.delete(k);
    } else {
      for (const st of this.hosts.values()) {
        if (st.pumpTimer) { clearTimeout(st.pumpTimer); st.pumpTimer = null; st.pumpAt = 0; }
      }
      this.hosts.clear();
    }
  }

  async request(url: string, opts: HttpRequestOptions = {}): Promise<Result<HttpResponse>> {
    // ---- ① URL 合法性 ----
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return fail(appError('BAD_INPUT', `地址格式不对：${String(url).slice(0, 80)}`));
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return fail(appError('BAD_INPUT', `只支持 http/https，收到的是 ${parsed.protocol}`));
    }

    const host = normalizeHost(opts.hostKey ?? parsed.hostname);

    // ---- ② 离线硬闸（在排队/发请求之前就挡掉）----
    if (this.offline && !isLoopback(host)) {
      return fail(appError(
        'OFFLINE_BLOCKED',
        `离线模式不允许访问外网（${host}）。`,
        `${OFFLINE_ENV_KEY}=1 时只允许 127.0.0.1 / localhost / ::1。`,
      ));
    }

    // ---- ③ 熔断检查 ----
    const cooling = this.cooldownRemainingMs(host);
    if (cooling > 0) {
      return fail(appError(
        'RATE_LIMITED',
        `${host} 刚刚被限流了，还要等 ${Math.ceil(cooling / 1000)} 秒。`,
        '同一站点连续请求过快会被封 IP，请不要重试。',
        this.now() + cooling,
      ));
    }

    // ---- ④ 进队（按域限并发 + 同域间隔）----
    const slot = await this.acquire(host, opts.gapMs);
    if (!slot.ok) {
      // 排队期间被熔断（tripBreaker 会把排队的放掉），这里再次明确拒绝
      return fail(appError(
        'RATE_LIMITED',
        `${host} 正在限流冷却中，请稍后再试。`,
        undefined,
        this.now() + this.cooldownRemainingMs(host),
      ));
    }

    try {
      const res = await this.doFetch(parsed, opts);
      // 同域间隔从**本次开始**算起（可按只读/写场景覆盖）
      this.scheduleNext(host, opts.gapMs);

      // ---- ⑤ 限流状态码 → 立刻熔断 ----
      if (RATE_LIMIT_STATUSES.includes(res.status)) {
        this.tripBreaker(host);
        return fail(appError(
          'RATE_LIMITED',
          `${host} 返回 ${res.status}，已暂停访问 ${Math.round(this.cooldownMs / 1000)} 秒。`,
          '这说明对方在限流，继续请求会封 IP。',
          this.now() + this.cooldownMs,
        ));
      }
      return ok(res);
    } catch (e) {
      this.scheduleNext(host, opts.gapMs);
      const msg = e instanceof Error ? e.message : String(e);
      if (/timeout|abort/i.test(msg)) {
        return fail(appError('TIMEOUT', `${host} 响应超时（${Math.round(this.timeoutMs / 1000)} 秒）。`, msg));
      }
      return fail(appError('NETWORK', `连不上 ${host}。`, msg));
    } finally {
      this.release(host);
    }
  }

  private async doFetch(parsed: URL, opts: HttpRequestOptions): Promise<HttpResponse> {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(new Error('timeout')), this.timeoutMs);
    try {
      const init: RequestInit = {
        method: opts.method ?? 'GET',
        headers: { ...(opts.headers ?? {}) },
        signal: ctl.signal,
        redirect: 'follow',
      };
      if (opts.body !== undefined) init.body = opts.body;
      const res = await this.fetchImpl(parsed.toString(), init);
      const buf = new Uint8Array(await res.arrayBuffer());
      const headers: Record<string, string> = {};
      res.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
      /**
       * `Set-Cookie` 只走 `getSetCookie()`（Fetch 规范里它是唯一的"逐条"接口）。
       * 拿不到就退回空数组 —— **绝不去 split 合并后的字符串**，见接口注释。
       */
      let setCookies: readonly string[] = [];
      try {
        const g = (res.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie;
        if (typeof g === 'function') setCookies = g.call(res.headers) ?? [];
      } catch { /* 老实现没有这个方法 */ }
      return {
        status: res.status,
        ok: res.ok,
        headers,
        setCookies,
        text: new TextDecoder('utf-8').decode(buf),
        bytes: buf.byteLength,
        /**
         * **原始字节**（图床等二进制响应必须用它）。
         *
         * `text` 走的是 UTF-8 解码 —— 对 JPEG/PNG 会把非法字节换成 U+FFFD，
         * 之后再 `Buffer.from(text, 'latin1')` 拿回来的是**已损坏的数据**
         * （真机实测：海报代理回来的 data: URL 全是替换字符，`<img>` 永远裂图）。
         * 这里直接把 `arrayBuffer` 的字节存一份，二进制路径不经过任何字符集转换。
         */
        rawBytes: buf,
        // **最终响应地址**（重定向之后）—— 相对地址必须以它为基准，
        // 旧项目因为用请求前地址当基准，一个 bug 打掉 22 个央视频道里的 19 个。
        url: res.url || parsed.toString(),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /* ---------------- 队列 ---------------- */

  private stateOf(host: string): HostState {
    let st = this.hosts.get(host);
    if (!st) {
      st = { active: 0, nextAllowedAt: 0, blockedUntil: 0, queue: [], pumpTimer: null, pumpAt: 0 };
      this.hosts.set(host, st);
    }
    return st;
  }

  private clearPumpTimer(st: HostState): void {
    if (st.pumpTimer) {
      clearTimeout(st.pumpTimer);
      st.pumpTimer = null;
      st.pumpAt = 0;
    }
  }

  /**
   * 拿一个执行槽：**同时**满足「并发未满」与「同域间隔已到」。
   * 不满足就进队，由 `release()` / 单一去重定时器把队列往前推（杜绝 0ms 忙等与定时器裂变）。
   */
  private acquire(host: string, gapOverrideMs?: number): Promise<{ ok: boolean }> {
    const st = this.stateOf(host);
    if (st.blockedUntil > this.now()) return Promise.resolve({ ok: false });
    if (st.active < this.maxConcurrencyPerHost && this.intervalReady(st)) {
      st.active++;
      this.scheduleNext(host, gapOverrideMs);
      return Promise.resolve({ ok: true });
    }
    return new Promise((resolve) => {
      st.queue.push(() => {
        if (st.blockedUntil > this.now()) { resolve({ ok: false }); return; }
        st.active++;
        this.scheduleNext(host, gapOverrideMs);
        resolve({ ok: true });
      });
      const now = this.now();
      const gapWait = Math.max(0, st.nextAllowedAt - now);
      const wait = st.active >= this.maxConcurrencyPerHost
        ? Math.max(50, this.gapSameHostMs)
        : Math.max(1, Math.min(gapWait, this.gapSameHostMs || gapWait || 1));
      const targetAt = now + wait;
      if (!st.pumpTimer || st.pumpAt <= 0 || targetAt < st.pumpAt) {
        this.clearPumpTimer(st);
        st.pumpAt = targetAt;
        st.pumpTimer = setTimeout(() => this.pump(host), wait);
      }
    });
  }

  private intervalReady(st: HostState): boolean {
    return st.nextAllowedAt <= this.now();
  }

  /**
   * 把队首往前推（并发空出 / 间隔到点）。
   */
  private pump(host: string): void {
    const st = this.stateOf(host);
    this.clearPumpTimer(st);
    const now = this.now();
    if (!st.queue.length || st.blockedUntil > now) return;
    while (st.queue.length && st.active < this.maxConcurrencyPerHost && this.intervalReady(st) && st.blockedUntil <= this.now()) {
      const fn = st.queue.shift();
      if (fn) fn();
      else break;
      break;
    }
    if (st.queue.length && st.blockedUntil <= this.now()) {
      const wait = st.active >= this.maxConcurrencyPerHost ? Math.max(50, this.gapSameHostMs) : Math.max(1, Math.min(Math.max(1, st.nextAllowedAt - this.now()), this.gapSameHostMs || 1));
      st.pumpAt = this.now() + wait;
      st.pumpTimer = setTimeout(() => this.pump(host), wait);
    }
  }

  private release(host: string): void {
    const st = this.stateOf(host);
    st.active = Math.max(0, st.active - 1);
    this.pump(host);
  }

  /** 本次请求开始后，该域下一次最早可开始的时间 */
  private scheduleNext(host: string, gapOverrideMs?: number): void {
    const st = this.stateOf(host);
    const gap = typeof gapOverrideMs === 'number' && Number.isFinite(gapOverrideMs) && gapOverrideMs >= 0
      ? Math.min(gapOverrideMs, this.gapSameHostMs)
      : this.gapSameHostMs;
    const next = this.now() + gap;
    if (next > st.nextAllowedAt) st.nextAllowedAt = next;
  }

  private tripBreaker(host: string): void {
    const st = this.stateOf(host);
    st.blockedUntil = this.now() + this.cooldownMs;
    this.clearPumpTimer(st);
    // 熔断时把排队的全放掉：调用方会拿到"正在冷却"的明确错误，
    // 而不是在这里无限等待（旧项目就是卡住不返回，界面一直转圈）。
    const q = st.queue.splice(0, st.queue.length);
    for (const fn of q) fn();
  }

  /**
   * 同域间隔等待（公开 API）。
   * 内部 `acquire()` 已经保证 `gapSameHostMs`，这里给上层做
   * "跨站点之间也要 500ms" 这类**跨域**节奏控制时用。
   */
  async waitSameHostGap(host: string): Promise<void> {
    const st = this.stateOf(normalizeHost(host));
    const need = st.nextAllowedAt - this.now();
    if (need > 0) await this.sleep(Math.min(need, this.gapSameHostMs));
  }
}

/* ============================================================
   纯函数工具（单测直接覆盖）
   ============================================================ */

export function normalizeHost(h: string): string {
  return String(h || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
}

export function isLoopback(host: string): boolean {
  const h = normalizeHost(host);
  if (LOOPBACK_HOSTS.includes(h)) return true;
  // 127.0.0.0/8
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  return false;
}

/**
 * 合并 request 头：**丢弃含 CR/LF/NUL 的注入头**。
 * （mpv 那边同理；HTTP 这边也不许把换行塞进头里，否则请求会被拆成两个。）
 */
export function sanitizeHeaders(input: Readonly<Record<string, string>> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!input) return out;
  for (const [k, v] of Object.entries(input)) {
    if (!k || /[\r\n\0]/.test(k)) continue;
    if (typeof v !== 'string' || /[\r\n\0]/.test(v)) continue;
    out[k] = v;
  }
  return out;
}
