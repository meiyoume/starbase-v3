/**
 * **本地流代理**：把夸克 CDN 的直链包成 `http://127.0.0.1:<port>/s/<token>/<fid>`。
 *
 * 为什么必须有一个本地代理（而不是把 CDN 直链直接给 mpv）：
 *  ① mpv 自己拉 CDN 无法控制并发、无法做滚动缓存、无法在签名过期时续签；
 *  ② 直链带 Cookie/UA 依赖，mpv 不会带我们的浏览器指纹；
 *  ③ 我们要在本地做 Range 命中、淘汰、往回 seek 透明重拉。
 *
 * 硬约束（每一条都有单测/真机断言）：
 *  · 只绑 `127.0.0.1`，绝不 0.0.0.0；
 *  · URL 带 24 字节随机 token（hex），本机其它进程猜不到 = 不能盗链；
 *  · 上游并发信号量受 `maxConcurrency` 管（v3.3.0：4 路；限流时平滑退到 2）；
 *  · seek 时用 AbortController 立刻砍掉旧位置的在飞请求；
 *  · CDN 返回 401/403 时静默续签 **1 次**，仍失败就熔断并给出白话错误；
 *  · 429/418 立刻熔断，**绝不循环重试**（这是封号的最短路径）。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import {
  CACHE_CHUNK_BYTES,
  LOOPBACK_HOSTS,
  OFFLINE_ENV_KEY,
  QUARK_MAX_CONCURRENCY,
  QUARK_THROTTLED_CONCURRENCY,
  STREAM_BIND_HOST,
  STREAM_PREFETCH_CHUNK_BYTES,
  STREAM_PREFETCH_CHUNKS,
  STREAM_REFRESH_LIMIT,
  STREAM_THROTTLE_COOLDOWN_MS,
  STREAM_TOKEN_BYTES,
} from '../../shared/constants';
import { RollingCache, sessionDirName } from './cache-manager';
import { join } from 'node:path';

export interface UpstreamFetchResult {
  /** 本次请求拿到的字节（可能为空，见 status） */
  readonly body: Buffer;
  /** HTTP 状态码 */
  readonly status: number;
  /** Content-Range 里的总长度（未知为 0） */
  readonly totalBytes: number;
  /** 实际返回的起止（闭区间后的 exclusive end） */
  readonly start: number;
  readonly end: number;
}

/**
 * 上游取数函数（由 QuarkApi 提供）。
 * **实现方必须自己带 Cookie/UA/Referer**，并且不能再开并发 —— 并发由本代理的信号量统一管。
 */
export type UpstreamFetcher = (args: {
  readonly fid: string;
  readonly start: number;
  readonly end: number;       // exclusive
  readonly signal: AbortSignal;
  /** 第几次续签尝试（0=首次；1=续签后重试） */
  readonly refreshAttempt: number;
  /** v5.0.8：流式读取期间实时上报已收到的字节数，慢网时也能秒级显示实时网速 */
  readonly onBytes?: (bytes: number) => void;
}) => Promise<UpstreamFetchResult>;

/** 直链续签回调：返回新的可下载 URL（或 null 表示续不了） */
export type UrlRefresher = (fid: string) => Promise<string | null>;

export interface StreamSessionInput {
  readonly fid: string;
  readonly fileName: string;
  readonly totalBytes: number;
  readonly cacheDir: string;
  readonly maxCacheBytes: number;
  /** v5.1.9：官方转码流温和按需模式（单路温和拉流 + 仅预读 8 MiB，贴近夸克官方/安卓 ExoPlayer 细水长流节奏） */
  readonly gentleOnDemand?: boolean;
}

interface Session {
  readonly fid: string;
  readonly fileName: string;
  readonly cache: RollingCache;
  /** 该会话专属 token（每个文件一个，切集换 token） */
  readonly token: string;
  /** v5.1.9：官方转码流温和按需标志（原画保持完整 2 路滚动缓存） */
  readonly gentleOnDemand: boolean;
  /** 正在飞的上游请求（用于 seek 时 abort） */
  inflight: AbortController[];
  /** 已吐出的字节 / 命中字节（统计用） */
  servedBytes: number;
  hitBytes: number;
  /**
   * **当前预读组的起点与推进游标**（v3.3.0 / v5.0.5）。
   *
   * 用来判断"新 Range 是不是真的跳了位置"：在一个预读窗口内（128 MiB）的
   * 顺播 Range 绝不 abort 重排，同时动态前移 `prefetchFrom` 避免超过起始点 8 MiB 后被误掐。
   */
  prefetchFrom: number;
  prefetchCursor: number;
  /**
   * **失败过的预读分片**（起点字节 → 失败时间戳）。
   *
   * 滚动预读会反复回到同一窗口，被 403/429 拒绝的分片如果每轮都重打，
   * 就变成重试风暴（真机上会被风控得更狠）。冷却期内直接跳过。
   */
  readonly prefetchFailed: Map<number, number>;
  /**
   * **在飞的上游取数**（`start-end` → Promise）。
   *
   * `pump()` 与滚动预读会同时发现同一块缺失，不做去重就会对同一段
   * Range 各发一次请求（真机实测同一 Range 被请求 2~4 次）。
   */
  readonly inflightFetches: Map<string, Promise<UpstreamFetchResult | null>>;
  /** 与 `inflightFetches` 配对的引用计数取消器（防预读取消误杀 pump，且避免客户端 seek 污染预读冷却） */
  readonly inflightRefs: Map<string, {
    ctl: AbortController;
    pumpCount: number;
    prefetchCount: number;
    abortedByClient: boolean;
  }>;
}

export interface StreamProxyOptions {
  readonly fetchUpstream: UpstreamFetcher;
  readonly refreshUrl: UrlRefresher;
  /** v5.1.3：为本地 /thumb 缩略图代理提供鉴权头（Referer/UA/Cookie），仅用于夸克白名单域名 */
  readonly getThumbHeaders?: () => Record<string, string>;
  /** 缓存根目录（会话子目录建在它下面） */
  readonly cacheRoot: string;
  readonly maxCacheBytes: number;
  readonly log?: (msg: string) => void;
}

export interface StreamProxyStatus {
  readonly port: number;
  readonly sessions: number;
  readonly inflight: number;
  readonly maxInflightObserved: number;
  readonly sessionBytes: number;
  /** 当前**有效的**并发上限（v3.3.0：限流时从 4 退到 2） */
  readonly maxConcurrency: number;
  /** 是否正处于限流降并发状态 */
  readonly throttled: boolean;
  /** 累计下载字节（用于算实时速度） */
  readonly downloadBytes: number;
  /** 已发出的上游 Range 请求数（含预读） */
  readonly upstreamRequests: number;
}

export class StreamProxy {
  private server: Server | null = null;
  private port = 0;
  private readonly sessions = new Map<string, Session>();
  private readonly opts: StreamProxyOptions;
  private readonly log: (m: string) => void;
  /** 可运行时切换（设置页把缓存挪到 D 盘）；新会话直接建在新根下 */
  private cacheRoot: string;
  /** 可运行时切换缓存上限（同步给活动会话与预读判断） */
  private maxCacheBytes: number;

  /** 并发信号量（自实现，双优先级队列：pump/首块永远优先于后台预读，杜绝 Seek 被预读饿死） */
  private active = 0;
  private maxObserved = 0;
  private readonly pumpWaiters: (() => void)[] = [];
  private readonly prefetchWaiters: (() => void)[] = [];

  /* ---------------- v3.3.0：4 路并发预读 ---------------- */
  /**
   * **当前有效并发上限**。正常 `QUARK_MAX_CONCURRENCY`（4），
   * 撞到 403/429 后临时降到 `QUARK_THROTTLED_CONCURRENCY`（2）。
   */
  private effectiveMax = QUARK_MAX_CONCURRENCY;
  /** 降并发状态截止时间；过了就试探性恢复 */
  private throttledUntil = 0;
  /** 累计下载字节数（主进程算"速度 x MB/s"用） */
  private downloadBytes = 0;
  /** 已发出的上游 Range 请求数（诊断："上游 N 路"的分子） */
  private upstreamRequests = 0;
  /** 预读任务（每个会话最多一组，seek 时整组取消） */
  private readonly prefetchers = new Map<string, AbortController>();
  /** v5.1.3：夸克视频缩略图 LRU 内存缓存（上限 240 张，翻页/重开 0ms 零重复网络请求） */
  private readonly thumbCache = new Map<string, { readonly body: Buffer; readonly contentType: string }>();
  private static readonly THUMB_CACHE_MAX = 240;
  private static readonly THUMB_MAX_BYTES = 512 * 1024;

  constructor(opts: StreamProxyOptions) {
    this.opts = opts;
    this.cacheRoot = opts.cacheRoot;
    this.maxCacheBytes = opts.maxCacheBytes;
    this.log = opts.log ?? (() => { /* silent */ });
  }

  /** 运行时更新缓存上限（立即同步到现有会话，避免预读继续按旧上限计算） */
  setMaxCacheBytes(bytes: number): void {
    if (!Number.isFinite(bytes) || bytes <= 0) return;
    this.maxCacheBytes = Math.trunc(bytes);
    for (const s of this.sessions.values()) {
      s.cache.setMaxBytes(this.maxCacheBytes);
    }
  }

  /** 切缓存根目录（旧目录的会话由调用方先销毁并清扫） */
  setCacheRoot(dir: string): void {
    if (!dir || dir === this.cacheRoot) return;
    this.cacheRoot = dir;
    this.log('[stream] 缓存根目录改为 ' + dir);
  }

  get currentCacheRoot(): string { return this.cacheRoot; }

  get basePort(): number { return this.port; }

  /** 启动本地服务（随机端口，只绑回环） */
  async start(): Promise<number> {
    if (this.server) return this.port;
    const srv = createServer((req, res) => { void this.handle(req, res); });
    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject);
      // 端口 0 = 让内核分配；host 固定回环
      srv.listen(0, STREAM_BIND_HOST, () => { resolve(); });
    });
    const addr = srv.address();
    if (!addr || typeof addr === 'string') { srv.close(); throw new Error('流代理拿不到端口'); }
    this.server = srv;
    this.port = addr.port;
    this.log(`[stream] 监听 ${STREAM_BIND_HOST}:${this.port}`);
    return this.port;
  }

  /** 为一个文件建立会话，返回可给 mpv 的 URL */
  createSession(input: StreamSessionInput): { url: string; token: string } {
    const token = randomBytes(STREAM_TOKEN_BYTES).toString('hex');
    const dir = join(this.cacheRoot, sessionDirName(token));
    const cache = new RollingCache({
      dir,
      maxBytes: input.maxCacheBytes > 0 ? input.maxCacheBytes : this.maxCacheBytes,
      totalBytes: input.totalBytes,
      log: this.log,
    });
    const s: Session = {
      fid: input.fid,
      fileName: input.fileName,
      cache,
      token,
      gentleOnDemand: input.gentleOnDemand === true,
      inflight: [],
      servedBytes: 0,
      hitBytes: 0,
      prefetchFrom: 0,
      prefetchCursor: 0,
      prefetchFailed: new Map(),
      inflightFetches: new Map(),
      inflightRefs: new Map(),
    };
    this.sessions.set(token, s);
    const url = `http://${STREAM_BIND_HOST}:${this.port}/s/${token}/${encodeURIComponent(input.fileName)}`;
    this.log(`[stream] 会话就绪 ${input.fileName} (${input.totalBytes} B) → ${url.replace(token, '<token>')}`);
    return { url, token };
  }

  /** 销毁会话：abort 在飞请求 + 递归删缓存目录 */
  async destroySession(token: string): Promise<void> {
    const s = this.sessions.get(token);
    if (!s) return;
    const pf = this.prefetchers.get(token);
    if (pf) { try { pf.abort(); } catch { /* */ } this.prefetchers.delete(token); }
    for (const c of s.inflight) { try { c.abort(); } catch { /* */ } }
    s.inflight.length = 0;
    this.sessions.delete(token);
    await s.cache.dispose();
  }

  /** 销毁全部会话（退出/清洗） */
  async destroyAll(): Promise<void> {
    const tokens = [...this.sessions.keys()];
    for (const t of tokens) await this.destroySession(t);
  }

  status(): StreamProxyStatus {
    let bytes = 0;
    for (const s of this.sessions.values()) bytes += s.cache.sessionBytes();
    this.refreshThrottle();
    return {
      port: this.port,
      sessions: this.sessions.size,
      inflight: this.active,
      maxInflightObserved: this.maxObserved,
      sessionBytes: bytes,
      maxConcurrency: this.effectiveMax,
      throttled: this.effectiveMax < QUARK_MAX_CONCURRENCY,
      downloadBytes: this.downloadBytes,
      upstreamRequests: this.upstreamRequests,
    };
  }

  /**
   * **平滑降并发**（v3.3.0）。
   *
   * 上游回 403/429 时调用：立刻把有效并发压到 2 并保持
   * `STREAM_THROTTLE_COOLDOWN_MS`。冷却结束后自动恢复 4 路 ——
   * 不做"永久降级"，因为限流通常是分钟级的。
   * **绝不死锁**：`effectiveMax` 变了会唤醒等待者重新判断。
   */
  private throttle(reason: string): void {
    if (this.effectiveMax !== QUARK_THROTTLED_CONCURRENCY) {
      this.log(`[stream] 上游限流（${reason}）→ 并发 4 路降到 2 路，${Math.round(STREAM_THROTTLE_COOLDOWN_MS / 1000)}s 后试探恢复`);
    }
    this.effectiveMax = QUARK_THROTTLED_CONCURRENCY;
    this.throttledUntil = Date.now() + STREAM_THROTTLE_COOLDOWN_MS;
  }

  /** 冷却到期 → 恢复 4 路（每次读状态/发请求前调一次，零成本） */
  private refreshThrottle(): void {
    if (this.effectiveMax < QUARK_MAX_CONCURRENCY && Date.now() >= this.throttledUntil) {
      this.effectiveMax = QUARK_MAX_CONCURRENCY;
      this.throttledUntil = 0;
      this.log('[stream] 限流冷却结束 → 并发恢复 4 路');
      /** 唤醒被压住的等待者（pump 优先，再唤醒预读），让它们按新上限重新排队 */
      const w = [...this.pumpWaiters.splice(0), ...this.prefetchWaiters.splice(0)];
      for (const fn of w) { try { fn(); } catch { /* */ } }
    }
  }

  /** 当前会话的实时统计（播放页/HUD 显示） */
  sessionStats(token: string): {
    hitBytes: number;
    servedBytes: number;
    cache: ReturnType<RollingCache['stats']>;
    downloadBytes: number;
    maxConcurrency: number;
    throttled: boolean;
  } | null {
    const s = this.sessions.get(token);
    if (!s) return null;
    this.refreshThrottle();
    return {
      hitBytes: s.hitBytes,
      servedBytes: s.servedBytes,
      cache: s.cache.stats(),
      downloadBytes: this.downloadBytes,
      maxConcurrency: this.effectiveMax,
      throttled: this.effectiveMax < QUARK_MAX_CONCURRENCY,
    };
  }

  async stop(): Promise<void> {
    for (const ctl of this.prefetchers.values()) { try { ctl.abort(); } catch { /* */ } }
    this.prefetchers.clear();
    await this.destroyAll();
    const srv = this.server;
    this.server = null;
    if (srv) await new Promise<void>((r) => srv.close(() => r()));
  }

  /* ============================================================
     HTTP 处理
     ============================================================ */

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    /**
     * **整个 HTTP 请求共用一个 AbortController，并在最开始就绑上断连。**
     *
     * 关键：mpv 拖动进度条时会**直接断开旧的 HTTP 连接**（`req/res` 触发 close）。
     * 如果 Controller 只绑在"发完头之后"的那段循环里，
     * 那么"取第一块"这段的上游请求就没有被取消 —— 它会继续跑到 4MB 下完，
     * 期间一直占着 `≤2` 的两个并发槽。连续快速拖 5 次就有 5 个幽灵请求在排队，
     * 新位置的请求反而要等它们，表现为"越拖越卡"。
     *
     * 所以：Controller 在这里创建，`res.on('close')` 立刻 abort，
     * 之后无论走到 prepareFirstChunk 还是 pump，用的都是同一个 signal。
     */
    const ctl = new AbortController();
    res.on('close', () => { try { ctl.abort(); } catch { /* */ } });

    try {
      const url = req.url ?? '';
      if (url.startsWith('/thumb?')) {
        await this.handleThumb(url, res, ctl.signal);
        return;
      }
      const m = /^\/s\/([0-9a-f]{16,})\/(.+)$/.exec(url.split('?')[0] ?? '');
      if (!m || !m[1]) { this.fail(res, 404, '流地址无效'); return; }
      const token = m[1];
      const s = this.sessions.get(token);
      if (!s) { this.fail(res, 404, '这个播放会话已经结束，请重新打开'); return; }

      // 只接受 GET/HEAD（mpv 只用这两个）
      if (req.method !== 'GET' && req.method !== 'HEAD') { this.fail(res, 405, '方法不允许'); return; }

      const total = s.cache.totalBytes;
      const hasRangeHeader = typeof req.headers.range === 'string' && req.headers.range.trim().length > 0;
      const range = this.parseRange(req.headers.range, total);
      if (!range) { this.fail(res, 416, 'Range 无效'); return; }

      const { start, end, openEnd } = range;   // end exclusive
      const len = Math.max(0, end - start);
      if (len <= 0) { this.fail(res, 416, 'Range 为空'); return; }

      // HEAD 探测：已知总长时直接回响应头；未知总长时只发 1 字节 Range 探测总长，绝不白下 4MiB
      if (req.method === 'HEAD') {
        let headTotal = total;
        if (headTotal <= 0) {
          s.inflight.push(ctl);
          try {
            const probe = await this.fetchWithConcurrency(s, 0, 1, ctl.signal, false);
            if (!probe) {
              if (!ctl.signal.aborted) this.fail(res, 502, '拿不到视频头信息（可能触发夸克频控，请稍后再试）');
              return;
            }
            if (probe.totalBytes > 0) {
              s.cache.setTotalBytes(probe.totalBytes);
              headTotal = probe.totalBytes;
            }
          } finally {
            const idx = s.inflight.indexOf(ctl);
            if (idx >= 0) s.inflight.splice(idx, 1);
          }
          if (ctl.signal.aborted) return;
        }
        const headHeaders: Record<string, string> = {
          'Content-Type': guessContentType(s.fileName),
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store',
        };
        if (headTotal > 0 && hasRangeHeader) {
          const effHeadEnd = openEnd ? headTotal : Math.min(end, headTotal);
          headHeaders['Content-Range'] = `bytes ${start}-${Math.max(start, effHeadEnd - 1)}/${headTotal}`;
          headHeaders['Content-Length'] = String(Math.max(0, effHeadEnd - start));
          res.writeHead(206, headHeaders);
        } else {
          if (headTotal > 0) headHeaders['Content-Length'] = String(headTotal);
          res.writeHead(200, headHeaders);
        }
        res.end();
        return;
      }

      if (req.method === 'GET') {
        s.cache.setPlayhead(start);
        /* v5.2.0：若 Seek 跳出当前预读窗口，先立刻 abort 旧预读再探测首块，杜绝 gentleOnDemand 单槽死等旧分片 */
        const prevPre = this.prefetchers.get(s.token);
        if (prevPre && !prevPre.signal.aborted) {
          const preWin = s.gentleOnDemand
            ? 4 * STREAM_PREFETCH_CHUNK_BYTES
            : STREAM_PREFETCH_CHUNKS * STREAM_PREFETCH_CHUNK_BYTES;
          const upper = Math.max(s.prefetchFrom, s.prefetchCursor) + preWin;
          const inWin = start >= s.prefetchFrom - CACHE_CHUNK_BYTES && start < upper;
          if (!inWin && s.cache.availableFrom(start) <= 0) {
            try { prevPre.abort(); } catch { /* */ }
          }
        }
      }

      /* v5.0.2 / v5.0.3：先完成首块探测/直吐再启动后台预读，避免预读同步抢光全部 4 路并发槽稀释首帧带宽 */
      s.inflight.push(ctl);
      try {
        const first = await this.prepareFirstChunk(s, start, end, ctl.signal);
        if (!first.ok) {
          if (!ctl.signal.aborted) this.fail(res, first.status, first.message);
          return;
        }
        if (ctl.signal.aborted) return;

        if (req.method === 'GET') {
          this.restartPrefetch(s, start);
        }

        const realTotal = s.cache.totalBytes > 0 ? s.cache.totalBytes : total;
        const effEnd = openEnd && realTotal > 0 ? realTotal : (realTotal > 0 ? Math.min(end, realTotal) : end);
        const headers: Record<string, string> = {
          'Content-Type': guessContentType(s.fileName),
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store',
        };
        if (realTotal > 0 && (hasRangeHeader || start > 0 || effEnd < realTotal)) {
          headers['Content-Range'] = `bytes ${start}-${effEnd - 1}/${realTotal}`;
          headers['Content-Length'] = String(Math.max(0, effEnd - start));
          res.writeHead(206, headers);
        } else {
          if (realTotal > 0) headers['Content-Length'] = String(realTotal);
          res.writeHead(200, headers);
        }

        await this.pump(s, start, effEnd, res, ctl, first.data.length > 0 ? { start: first.dataStart, body: first.data } : undefined);
      } finally {
        const idx = s.inflight.indexOf(ctl);
        if (idx >= 0) s.inflight.splice(idx, 1);
      }
    } catch (e) {
      this.log('[stream] handle 异常: ' + (e instanceof Error ? e.message : String(e)));
      try { if (!res.headersSent) this.fail(res, 500, '本地流服务出错'); else res.end(); } catch { /* */ }
    }
  }

  /**
   * 取"第一块"用于探测上游是否可用（也是真正要发的第一部分）。
   *
   * `signal` 由 `handle()` 传进来（绑了 `res.on('close')`）——
   * 这样 mpv 在"等第一块"期间拖走时，这次上游请求会被立刻取消、并发槽位立刻释放。
   */
  /** 统一校验是否完整对齐块（或到达文件尾），残缺短读块绝不落盘污染缓存 */
  private isCompleteChunk(s: Session, chunkIndex: number, gotStart: number, bodyLen: number): boolean {
    if (bodyLen <= 0) return false;
    const chunkStart = chunkIndex * CACHE_CHUNK_BYTES;
    if (gotStart !== chunkStart) return false;
    const total = s.cache.totalBytes;
    const expectedLen = (total > 0 ? Math.min(chunkStart + CACHE_CHUNK_BYTES, total) : chunkStart + CACHE_CHUNK_BYTES) - chunkStart;
    return bodyLen >= expectedLen || (total > 0 && gotStart + bodyLen >= total);
  }

  private async prepareFirstChunk(
    s: Session, start: number, end: number, signal: AbortSignal,
  ): Promise<{ ok: true; data: Buffer; dataStart: number } | { ok: false; status: number; message: string }> {
    // 本地已有就直接用（秒开）
    const avail = s.cache.availableFrom(start);
    if (avail > 0) return { ok: true, data: Buffer.alloc(0), dataStart: start };
    if (signal.aborted) return { ok: false, status: 499, message: '客户端已取消' };

    const chunkIndex = Math.floor(start / CACHE_CHUNK_BYTES);
    const chunkStart = chunkIndex * CACHE_CHUNK_BYTES;
    /* v5.0.3：末尾块统一按 totalBytes 截断，与 runPrefetch 去重键 100% 一致，杜绝末尾块重复拉流与越界 Range */
    const chunkEnd = s.cache.totalBytes > 0
      ? Math.min(chunkStart + CACHE_CHUNK_BYTES, s.cache.totalBytes)
      : chunkStart + CACHE_CHUNK_BYTES;

    const got = await this.fetchWithConcurrency(s, chunkStart, chunkEnd, signal, false);
    if (!got) {
      if (signal.aborted) return { ok: false, status: 499, message: '客户端已取消' };
      return { ok: false, status: 502, message: '拿不到视频数据（可能触发夸克频控，请稍后再试）' };
    }
    if (got.totalBytes > 0 && got.totalBytes !== s.cache.totalBytes) s.cache.setTotalBytes(got.totalBytes);
    if (this.isCompleteChunk(s, chunkIndex, got.start, got.body.length)) {
      await s.cache.writeChunkAsync(chunkIndex, got.body);
      return { ok: true, data: Buffer.alloc(0), dataStart: start };
    }
    void end;
    /* 上游短读：绝不写入磁盘缓存，仅把已拉回字节直吐给当前响应 */
    return { ok: true, data: got.body, dataStart: got.start };
  }

  /**
   * 把 [start, end) 的字节吐给 mpv。
   *
   * `ctl` 是 `handle()` 建好的、已绑定 `res.on('close')` 的控制器（并已由 handle() 统一登记/摘除 s.inflight）。
   */
  private async pump(
    s: Session,
    start: number,
    end: number,
    res: ServerResponse,
    ctl: AbortController,
    prefetched?: { readonly start: number; readonly body: Buffer },
  ): Promise<void> {
    let pos = start;
    let aborted = false;
    const onClose = (): void => { aborted = true; try { ctl.abort(); } catch { /* */ } };
    res.on('close', onClose);

    try {
      if (prefetched && prefetched.body.length > 0 && pos >= prefetched.start && pos < prefetched.start + prefetched.body.length) {
        const off = pos - prefetched.start;
        const want = Math.min(prefetched.body.length - off, end - pos);
        if (want > 0) {
          const slice = prefetched.body.subarray(off, off + want);
          s.servedBytes += slice.length;
          if (!res.write(slice)) await onceDrain(res);
          pos += slice.length;
          s.cache.setPlayhead(pos);
        }
      }
      let shortReadChunk = -1;
      while (pos < end) {
        if (aborted || ctl.signal.aborted || res.writableEnded || res.destroyed) return;

        // ---- 1. 先吃本地缓存（v5.0.3：严格按 512 KiB 流式小块吐给 mpv，彻底根治命中大缓存一次性读数百 MiB + Buffer.concat 导致的卡顿/内存暴涨） ----
        const avail = s.cache.availableFrom(pos);
        if (avail > 0) {
          const want = Math.min(avail, end - pos, 512 * 1024);
          const buf = await s.cache.readLocalAsync(pos, want);
          if (aborted || ctl.signal.aborted || res.writableEnded || res.destroyed) return;
          if (buf.length > 0) {
            s.hitBytes += buf.length;
            s.servedBytes += buf.length;
            if (!res.write(buf)) await onceDrain(res);
            pos += buf.length;
            s.cache.setPlayhead(pos);
            continue;
          }
        }

        // ---- 2. 缺块：按块对齐取上游（末尾块按 totalBytes 截断） ----
        const chunkIndex = Math.floor(pos / CACHE_CHUNK_BYTES);
        const chunkStart = chunkIndex * CACHE_CHUNK_BYTES;
        const chunkEnd = s.cache.totalBytes > 0
          ? Math.min(chunkStart + CACHE_CHUNK_BYTES, s.cache.totalBytes)
          : chunkStart + CACHE_CHUNK_BYTES;

        /* v5.2.0：常规缺块按 chunkStart 对齐拉整块以 100% 命中 inflightFetches 去重并写盘缓存；仅同块已发生上游短读时才从 pos 补拉残段 */
        const reqStart = (pos > chunkStart && shortReadChunk === chunkIndex) ? pos : chunkStart;
        const got = await this.fetchWithConcurrency(s, reqStart, chunkEnd, ctl.signal, false);
        if (!got) {
          if (!res.writableEnded && !ctl.signal.aborted) this.failAfterHeaders(res);
          else if (!res.writableEnded) { try { res.end(); } catch { /* */ } }
          return;
        }

        if (got.totalBytes > 0 && got.totalBytes !== s.cache.totalBytes) {
          s.cache.setTotalBytes(got.totalBytes);
        }
        if (got.body.length === 0) {          // 真的没数据了（EOF）
          if (!res.writableEnded) res.end();
          return;
        }
        /* 仅当拿到完整对齐块（或到达文件尾）时写盘缓存，避免残缺短读块污染磁盘索引 */
        const isComplete = this.isCompleteChunk(s, chunkIndex, got.start, got.body.length);
        shortReadChunk = isComplete ? -1 : chunkIndex;
        const writeP = isComplete
          ? s.cache.writeChunkAsync(chunkIndex, got.body).catch(() => { /* 缓存写盘失败不影响直吐 */ })
          : Promise.resolve();

        const readWant = Math.min(Math.max(0, got.start + got.body.length - pos), end - pos);
        if (readWant <= 0) { await writeP; if (!res.writableEnded) res.end(); return; }

        const off = pos - got.start;
        const direct = got.body.subarray(off, off + readWant);
        if (direct.length > 0) {
          s.servedBytes += direct.length;
          if (!res.write(direct)) await onceDrain(res);
          pos += direct.length;
          s.cache.setPlayhead(pos);
          void writeP;
        } else {
          await writeP;
          if (!res.writableEnded) res.end();
          return;
        }
      }
      if (!res.writableEnded) res.end();
    } catch (e) {
      this.log('[stream] pump 异常: ' + (e instanceof Error ? e.message : String(e)));
      try { if (!res.writableEnded) res.end(); } catch { /* */ }
    } finally {
      res.off('close', onClose);
    }
  }

  /**
   * 带信号量的上游取数 + 401/403 静默续签（1 次）。
   *
   * **429/418 绝不重试**：立刻抛错熔断（重试风暴是封号的最短路径）。
   */
  private async fetchWithConcurrency(
    s: Session,
    start: number,
    end: number,
    signal: AbortSignal,
    isPrefetch = false,
    meta?: { abortedByClient?: boolean },
  ): Promise<UpstreamFetchResult | null> {
    if (signal.aborted) {
      if (meta && !isPrefetch) meta.abortedByClient = true;
      return null;
    }
    /**
     * **同一区间在飞去重 + 引用计数取消**：
     *  - 多个请求命中同一 Range 时复用同一个上游请求；
     *  - 预读取消绝不掐断正在消费的 pump（`pumpCount > 0` 保护）；
     *  - 客户端断连且无其余 pump 消费该块时，立刻释放上游槽位，并标记
     *    `abortedByClient` 避免预读误将正常块写入 20s 冷却表。
     */
    const key = `${start}-${end}`;
    const running = s.inflightFetches.get(key);
    const existingRef = s.inflightRefs.get(key);
    if (running && existingRef) {
      if (isPrefetch) existingRef.prefetchCount++;
      else existingRef.pumpCount++;
      let detached = false;
      const detach = (aborted: boolean): void => {
        if (detached) return;
        detached = true;
        if (isPrefetch) existingRef.prefetchCount = Math.max(0, existingRef.prefetchCount - 1);
        else existingRef.pumpCount = Math.max(0, existingRef.pumpCount - 1);
        if (aborted) {
          if (!isPrefetch && existingRef.pumpCount === 0) {
            existingRef.abortedByClient = true;
            try { existingRef.ctl.abort(); } catch { /* */ }
          } else if (existingRef.pumpCount === 0 && existingRef.prefetchCount === 0) {
            try { existingRef.ctl.abort(); } catch { /* */ }
          }
        }
      };
      const onAbort = (): void => detach(true);
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
      try {
        return await running;
      } catch {
        return null;
      } finally {
        if (meta && existingRef.abortedByClient) meta.abortedByClient = true;
        signal.removeEventListener('abort', onAbort);
        detach(false);
      }
    }

    const ref = {
      ctl: new AbortController(),
      pumpCount: isPrefetch ? 0 : 1,
      prefetchCount: isPrefetch ? 1 : 0,
      abortedByClient: false,
    };
    let detached = false;
    const detachFirst = (aborted: boolean): void => {
      if (detached) return;
      detached = true;
      if (isPrefetch) ref.prefetchCount = Math.max(0, ref.prefetchCount - 1);
      else ref.pumpCount = Math.max(0, ref.pumpCount - 1);
      if (aborted) {
        if (!isPrefetch && ref.pumpCount === 0) {
          ref.abortedByClient = true;
          try { ref.ctl.abort(); } catch { /* */ }
        } else if (ref.pumpCount === 0 && ref.prefetchCount === 0) {
          try { ref.ctl.abort(); } catch { /* */ }
        }
      }
    };
    const onAbortFirst = (): void => detachFirst(true);
    signal.addEventListener('abort', onAbortFirst, { once: true });
    if (signal.aborted) onAbortFirst();

    const task = this.fetchWithConcurrencyInner(s, start, end, ref.ctl.signal, isPrefetch);
    s.inflightFetches.set(key, task);
    s.inflightRefs.set(key, ref);
    try {
      return await task;
    } finally {
      if (meta && ref.abortedByClient) meta.abortedByClient = true;
      s.inflightFetches.delete(key);
      s.inflightRefs.delete(key);
      signal.removeEventListener('abort', onAbortFirst);
      detachFirst(false);
    }
  }

  private async fetchWithConcurrencyInner(
    s: Session,
    start: number,
    end: number,
    signal: AbortSignal,
    isPrefetch = false,
  ): Promise<UpstreamFetchResult | null> {
    for (let attempt = 0; attempt <= STREAM_REFRESH_LIMIT; attempt++) {
      if (signal.aborted) return null;

      // 续签：不是第一次就先把直链换新
      let okRefresh = true;
      if (attempt > 0) {
        try { okRefresh = (await this.opts.refreshUrl(s.fid)) !== null; }
        catch { okRefresh = false; }
        if (!okRefresh) {
          this.log('[stream] 直链续签失败，熔断');
          return null;
        }
        this.log('[stream] 直链已续签，续传中');
      }

      /* v5.2.0：gentleOnDemand 仅限制后台预读在单路以内，前台消费（pump/seek）可立即抢占而不被旧预读死等 */
      const release = await this.acquire(signal, isPrefetch, isPrefetch && s.gentleOnDemand ? 1 : undefined);
      if (!release) return null;
      let r: UpstreamFetchResult;
      let streamedBytes = 0;
      try {
        this.upstreamRequests++;
        r = await this.opts.fetchUpstream({
          fid: s.fid,
          start,
          end,
          signal,
          refreshAttempt: attempt,
          onBytes: (n) => {
            if (n > 0) {
              streamedBytes += n;
              this.downloadBytes += n;
            }
          },
        });
      } catch (e) {
        release();
        if (signal.aborted) return null;
        this.log('[stream] 上游请求失败: ' + (e instanceof Error ? e.message : String(e)));
        return null;
      }
      release();
      if (streamedBytes === 0 && r.body.length > 0) this.downloadBytes += r.body.length;
      else if (r.body.length > streamedBytes) this.downloadBytes += (r.body.length - streamedBytes);

      if (r.status >= 200 && r.status < 300) return r;

      // ---- 熔断类：绝不重试（并降并发，等冷却） ----
      if (r.status === 429 || r.status === 418) {
        this.log(`[stream] 上游 ${r.status} → 降并发 + 熔断本次（不重试）`);
        this.throttle(`HTTP ${r.status}`);
        return null;
      }
      // ---- 签名过期或直链挂起超时(502)：续签一次 ----
      if (r.status === 401 || r.status === 403 || r.status === 502) {
        if (attempt >= STREAM_REFRESH_LIMIT) {
          this.log('[stream] 续签后仍 ' + r.status + ' → 熔断');
          /** 403 也可能是频控（不只是签名过期）：一并降并发，别硬顶 */
          if (r.status === 403) this.throttle(`HTTP ${r.status}（续签后仍失败）`);
          return null;
        }
        continue;
      }
      this.log('[stream] 上游异常状态 ' + r.status);
      return null;
    }
    return null;
  }

  /**
   * **4 路并发顺序预读**（v3.3.0 核心）。
   *
   * 为什么需要：真机实测 mpv 顺播时只会一口气要一小段 Range，
   * 上游**永远只有 1 路在飞** → 单路 `3.5 MB/s`，而 4K 原盘要 8~11 MB/s，
   * 表现为"每 10 秒缓冲一次"。
   *
   * 做法：以 `playhead` 为起点，把前方 `STREAM_PREFETCH_CHUNKS` 个
   * `STREAM_PREFETCH_CHUNK_BYTES`（8 MiB）分片**并发**丢进缓存。
   * 并发度由信号量统一管（默认 4 路），所以聚合速度能到 10~15 MB/s。
   *
   * 三条纪律：
   *  ① **不无限占磁盘**：缓存本身还有 LRU 上限，预读自己也会在上限 92% 停手；
   *  ② **seek 立刻改道**：**只有位置跳变超过一个预读窗口**才 abort 整组；
   *  ③ **限流自动降并发**：`fetchWithConcurrency` 里 403/429 会触发 `throttle`。
   *
   * ⚠ **不能每个 Range 都重启**（v3.3.0 真机踩到的最深一个坑）：
   * mpv 顺播时也会**每隔几百毫秒发一个新的 Range**（每次拿到 1~2 MB 就走）。
   * 旧实现每个 Range 都 abort + 重启预读组 —— 4 路刚铺开就被掐掉，
   * 采样 `inflight` 峰值只有 2（abort 后剩下一两个还没回来的），
   * 带宽永远上不去。现在只有"真的跳了"才改道。
   */
  private restartPrefetch(s: Session, fromByte: number): void {
    const prev = this.prefetchers.get(s.token);
    /* v5.0.5 / v5.2.0：区分 gentleOnDemand（16 MiB）与原画（48 MiB）窗口，中距 Seek 立刻中止旧预读 */
    const windowBytes = s.gentleOnDemand
      ? 4 * STREAM_PREFETCH_CHUNK_BYTES
      : STREAM_PREFETCH_CHUNKS * STREAM_PREFETCH_CHUNK_BYTES;
    const upperBound = Math.max(s.prefetchFrom, s.prefetchCursor) + windowBytes;
    const inActiveWindow = fromByte >= s.prefetchFrom - CACHE_CHUNK_BYTES && fromByte < upperBound;
    if (prev && !prev.signal.aborted && (inActiveWindow || s.cache.availableFrom(fromByte) > 0)) {
      const aligned = Math.floor(Math.max(0, fromByte) / STREAM_PREFETCH_CHUNK_BYTES) * STREAM_PREFETCH_CHUNK_BYTES;
      if (aligned > s.prefetchFrom) s.prefetchFrom = aligned;
      return;
    }
    if (prev) { try { prev.abort(); } catch { /* */ } }
    if (s.cache.totalBytes > 0 && fromByte >= s.cache.totalBytes) return;

    const alignedStart = Math.floor(Math.max(0, fromByte) / STREAM_PREFETCH_CHUNK_BYTES) * STREAM_PREFETCH_CHUNK_BYTES;
    s.prefetchFrom = alignedStart;
    s.prefetchCursor = alignedStart;
    const ctl = new AbortController();
    this.prefetchers.set(s.token, ctl);
    void this.runPrefetch(s, fromByte, ctl.signal).finally(() => {
      if (this.prefetchers.get(s.token) === ctl) this.prefetchers.delete(s.token);
    });
  }

  private async runPrefetch(s: Session, fromByte: number, signal: AbortSignal): Promise<void> {
    /**
     * **真正连续的 4 路并发流水线预读**（v5.0.5）：
     *  - 消除旧版每 32 块 `Promise.allSettled` 批次尾拖与 60ms 空窗；
     *  - 任一车道下完一块 4 MiB 立刻无缝领取下一块，始终吃满 `effectiveMax` 并发；
     *  - 实时跟随 `playhead` 前移 `prefetchFrom` / `prefetchCursor`，既不倒回重下也不被顺播 Range 误掐。
     */
    let cursor = Math.floor(Math.max(0, fromByte) / STREAM_PREFETCH_CHUNK_BYTES) * STREAM_PREFETCH_CHUNK_BYTES;
    const claimed = new Set<number>();

    const pickNextChunk = (): { start: number; end: number } | null => {
      if (signal.aborted) return null;
      const total = s.cache.totalBytes;
      const cap = s.cache.maxCacheBytes || this.maxCacheBytes;
      const ph = s.cache.currentPlayhead();
      const phAligned = Math.floor(Math.max(0, ph) / STREAM_PREFETCH_CHUNK_BYTES) * STREAM_PREFETCH_CHUNK_BYTES;
      if (phAligned > s.prefetchFrom) s.prefetchFrom = phAligned;
      if (cursor < phAligned) cursor = phAligned;

      if (s.cache.sessionBytes() >= cap * 0.92 && !s.cache.hasEvictableBeforePlayhead()) {
        return null;
      }

      const windowBytes = STREAM_PREFETCH_CHUNKS * STREAM_PREFETCH_CHUNK_BYTES;
      const maxAheadBytes = s.gentleOnDemand
        ? 4 * STREAM_PREFETCH_CHUNK_BYTES
        : Math.max(windowBytes, Math.min(Math.floor(cap * 0.75), windowBytes * 2));
      const limitEnd = Math.min(
        total > 0 ? total : Number.MAX_SAFE_INTEGER,
        phAligned + maxAheadBytes,
      );

      /* 优先从 cursor 往前找；扫到视距边界后再从 phAligned 补扫一次可能刚过冷却/淘汰的空洞 */
      const tryScanFrom = (startFrom: number): { start: number; end: number } | null => {
        const now = Date.now();
        for (let start = startFrom; start < limitEnd; start += STREAM_PREFETCH_CHUNK_BYTES) {
          if (claimed.has(start)) continue;
          const end = total > 0
            ? Math.min(start + STREAM_PREFETCH_CHUNK_BYTES, total)
            : start + STREAM_PREFETCH_CHUNK_BYTES;
          if (end <= start) break;
          if (end <= ph) continue;
          if (s.cache.availableFrom(start) >= end - start) continue;
          const failedAt = s.prefetchFailed.get(start);
          const cooldownMs = this.effectiveMax < QUARK_MAX_CONCURRENCY ? STREAM_THROTTLE_COOLDOWN_MS : 5_000;
          if (failedAt !== undefined && now - failedAt < cooldownMs) continue;
          claimed.add(start);
          const next = end;
          cursor = next;
          if (end > s.prefetchCursor) s.prefetchCursor = end;
          return { start, end };
        }
        return null;
      };

      const hit = tryScanFrom(cursor);
      if (hit) return hit;
      if (cursor > phAligned) {
        cursor = phAligned;
        return tryScanFrom(phAligned);
      }
      return null;
    };

    const worker = async (): Promise<void> => {
      for (;;) {
        if (signal.aborted) return;
        const item = pickNextChunk();
        if (!item) {
          await sleepAbortable(180, signal);
          continue;
        }
        try {
          if (item.end > s.cache.currentPlayhead()) {
            await this.prefetchOne(s, item.start, item.end, signal);
            /* v5.2.0：仅当播放头前方已有 ≥ 8 MiB 安全余量时做 200ms 温和节流，缺缓冲时全速补齐防高码率 4K 卡顿 */
            if (s.gentleOnDemand && !signal.aborted && s.cache.availableFrom(s.cache.currentPlayhead()) >= 2 * STREAM_PREFETCH_CHUNK_BYTES) {
              await sleepAbortable(200, signal);
            }
          }
        } finally {
          claimed.delete(item.start);
        }
      }
    };

    /* 原画开 QUARK_MAX_CONCURRENCY 条流水线；转码温和按需模式仅开 1 条轻量预读协程 */
    const workerCount = s.gentleOnDemand ? 1 : QUARK_MAX_CONCURRENCY;
    const workers: Promise<void>[] = [];
    for (let i = 0; i < workerCount; i++) {
      workers.push(worker());
    }
    await Promise.allSettled(workers);
  }

  private async prefetchOne(s: Session, start: number, end: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    const meta: { abortedByClient?: boolean } = {};
    const got = await this.fetchWithConcurrency(s, start, end, signal, true, meta);
    if (signal.aborted) return;
    /** 若是客户端 seek 取消导致的共享 abort，不当作上游失败写冷却 */
    if (!got) {
      if (!meta.abortedByClient) s.prefetchFailed.set(start, Date.now());
      return;
    }
    if (got.totalBytes > 0 && got.totalBytes !== s.cache.totalBytes) s.cache.setTotalBytes(got.totalBytes);
    if (got.body.length === 0) return;
    /** 成功 → 清掉这条失败记录（万一之前失败过） */
    s.prefetchFailed.delete(start);
    let pos = got.start;
    const buf = got.body;
    while (pos < got.start + buf.length) {
      const idx = Math.floor(pos / CACHE_CHUNK_BYTES);
      const chunkStart = idx * CACHE_CHUNK_BYTES;
      const chunkEnd = chunkStart + CACHE_CHUNK_BYTES;
      const segEnd = Math.min(chunkEnd, got.start + buf.length);
      const off = pos - got.start;
      const seg = buf.subarray(off, off + (segEnd - pos));
      if (this.isCompleteChunk(s, idx, pos, seg.length)) {
        await s.cache.writeChunkAsync(idx, seg);
      }
      pos = segEnd;
    }
  }

  /** 获取一个并发名额（上限随限流状态切换，并支持温和按需会话上限；pump 永远优先于后台预读） */
  private async acquire(signal: AbortSignal, isPrefetch = false, maxCap?: number): Promise<(() => void) | null> {
    const q = isPrefetch ? this.prefetchWaiters : this.pumpWaiters;
    for (;;) {
      this.refreshThrottle();
      if (signal.aborted) return null;
      const yieldToPump = isPrefetch && this.pumpWaiters.length > 0;
      const cap = maxCap !== undefined ? Math.min(this.effectiveMax, maxCap) : this.effectiveMax;
      if (this.active < this.effectiveMax && this.active < cap && !yieldToPump) break;
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = (): void => {
          if (done) return;
          done = true;
          clearTimeout(t);
          signal.removeEventListener('abort', finish);
          const idx = q.indexOf(finish);
          if (idx >= 0) q.splice(idx, 1);
          resolve();
        };
        const t = setTimeout(finish, 80);
        q.push(finish);
        signal.addEventListener('abort', finish, { once: true });
      });
    }
    this.active++;
    if (this.active > this.maxObserved) this.maxObserved = this.active;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
      const next = this.pumpWaiters.shift() ?? this.prefetchWaiters.shift();
      if (next) next();
    };
  }

  /* ============================================================
     小工具
     ============================================================ */

  private parseRange(header: string | undefined, total: number): { start: number; end: number; openEnd: boolean } | null {
    if (!header) {
      if (total > 0) return { start: 0, end: total, openEnd: true };
      return { start: 0, end: CACHE_CHUNK_BYTES, openEnd: true };
    }
    const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
    if (!m) return null;
    const [, sRaw, eRaw] = m;
    if (sRaw === '' && eRaw === '') return null;
    if (sRaw === '') {
      // bytes=-N：最后 N 字节（总长未知时无法合法求后缀，返回 416）
      const n = parseInt(eRaw ?? '0', 10);
      if (!Number.isFinite(n) || n <= 0 || total <= 0) return null;
      const start = Math.max(0, total - n);
      return { start, end: total, openEnd: false };
    }
    const start = parseInt(sRaw ?? '0', 10);
    const openEnd = eRaw === '' || eRaw === undefined;
    let end = openEnd ? (total > 0 ? total : start + CACHE_CHUNK_BYTES) : parseInt(eRaw, 10) + 1;
    if (!Number.isFinite(start) || start < 0) return null;
    if (!Number.isFinite(end) || end <= start) return null;
    if (total > 0 && end > total) end = total;
    return { start, end, openEnd };
  }

  /** v5.1.3：仅代理夸克/阿里云白名单域名的视频缩略图（带 240 张 LRU 内存缓存与离线红线） */
  private async handleThumb(rawUrl: string, res: ServerResponse, signal: AbortSignal): Promise<void> {
    let target = '';
    try {
      const sp = new URLSearchParams(rawUrl.slice(rawUrl.indexOf('?') + 1));
      const b64 = sp.get('u') ?? '';
      if (!b64 || b64.length > 2048) { this.fail(res, 400, 'bad thumb'); return; }
      target = Buffer.from(b64, 'base64url').toString('utf8');
    } catch {
      this.fail(res, 400, 'bad thumb');
      return;
    }
    let parsed: URL;
    try { parsed = new URL(target); } catch { this.fail(res, 400, 'bad url'); return; }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      this.fail(res, 403, 'bad scheme');
      return;
    }
    const host = parsed.hostname.toLowerCase();
    const isLoop = LOOPBACK_HOSTS.includes(host);
    if (process.env[OFFLINE_ENV_KEY] === '1' && !isLoop) {
      this.fail(res, 403, 'offline');
      return;
    }
    const allowed = isLoop || /(?:^|\.)(?:quark\.cn|uc\.cn|aliyuncs\.com|alicdn\.com|myqcloud\.com)$/i.test(host);
    if (!allowed) {
      this.fail(res, 403, 'host not allowed');
      return;
    }
    const hit = this.thumbCache.get(target);
    if (hit) {
      res.writeHead(200, {
        'Content-Type': hit.contentType,
        'Content-Length': String(hit.body.length),
        'Cache-Control': 'public, max-age=3600',
      });
      res.end(hit.body);
      return;
    }
    const timeoutCtl = new AbortController();
    const timer = setTimeout(() => timeoutCtl.abort(), 8_000);
    const onAbort = (): void => timeoutCtl.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      const extraHeaders = this.opts.getThumbHeaders?.() ?? {};
      const up = await fetch(target, {
        method: 'GET',
        headers: {
          Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
          ...extraHeaders,
        },
        signal: timeoutCtl.signal,
      });
      if (!up.ok) { this.fail(res, 404, 'thumb unavailable'); return; }
      const ct = up.headers.get('content-type') || 'image/jpeg';
      if (!/^image\//i.test(ct) && !/octet-stream/i.test(ct)) {
        this.fail(res, 415, 'not image');
        return;
      }
      const arr = Buffer.from(await up.arrayBuffer());
      if (arr.length === 0 || arr.length > StreamProxy.THUMB_MAX_BYTES) {
        this.fail(res, 413, 'thumb size invalid');
        return;
      }
      if (this.thumbCache.size >= StreamProxy.THUMB_CACHE_MAX) {
        const oldest = this.thumbCache.keys().next().value;
        if (oldest !== undefined) this.thumbCache.delete(oldest);
      }
      this.thumbCache.set(target, { body: arr, contentType: /^image\//i.test(ct) ? ct : 'image/jpeg' });
      res.writeHead(200, {
        'Content-Type': /^image\//i.test(ct) ? ct : 'image/jpeg',
        'Content-Length': String(arr.length),
        'Cache-Control': 'public, max-age=3600',
      });
      res.end(arr);
    } catch {
      if (!res.headersSent) this.fail(res, 502, 'thumb fetch failed');
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
  }

  private fail(res: ServerResponse, code: number, msg: string): void {
    try {
      res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(msg);
    } catch { /* */ }
  }

  private failAfterHeaders(res: ServerResponse): void {
    // 已经发了 206 头，不能再改状态码；直接结束（mpv 会当作短读并重试新 Range）
    try { res.end(); } catch { /* */ }
  }
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(t);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const t = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

function onceDrain(res: ServerResponse): Promise<void> {
  return new Promise((r) => {
    const done = (): void => { res.off('drain', done); res.off('close', done); r(); };
    res.on('drain', done);
    res.on('close', done);
  });
}

function guessContentType(name: string): string {
  const ext = (name.split('.').pop() ?? '').toLowerCase();
  switch (ext) {
    case 'mp4': case 'm4v': return 'video/mp4';
    case 'mkv': return 'video/x-matroska';
    case 'webm': return 'video/webm';
    case 'avi': return 'video/x-msvideo';
    case 'mov': return 'video/quicktime';
    case 'ts': case 'm2ts': return 'video/mp2t';
    case 'flv': return 'video/x-flv';
    case 'wmv': return 'video/x-ms-wmv';
    case 'srt': return 'application/x-subrip';
    case 'ass': case 'ssa': return 'text/x-ssa';
    case 'vtt': return 'text/vtt';
    default: return 'application/octet-stream';
  }
}
