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
 *  · 上游并发信号量**严格 ≤ QUARK_MAX_CONCURRENCY(2)**；
 *  · seek 时用 AbortController 立刻砍掉旧位置的在飞请求；
 *  · CDN 返回 401/403 时静默续签 **1 次**，仍失败就熔断并给出白话错误；
 *  · 429/418 立刻熔断，**绝不循环重试**（这是封号的最短路径）。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { CACHE_CHUNK_BYTES, QUARK_MAX_CONCURRENCY, STREAM_BIND_HOST, STREAM_REFRESH_LIMIT, STREAM_TOKEN_BYTES } from '../../shared/constants';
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
}) => Promise<UpstreamFetchResult>;

/** 直链续签回调：返回新的可下载 URL（或 null 表示续不了） */
export type UrlRefresher = (fid: string) => Promise<string | null>;

export interface StreamSessionInput {
  readonly fid: string;
  readonly fileName: string;
  readonly totalBytes: number;
  readonly cacheDir: string;
  readonly maxCacheBytes: number;
}

interface Session {
  readonly fid: string;
  readonly fileName: string;
  readonly cache: RollingCache;
  /** 该会话专属 token（每个文件一个，切集换 token） */
  readonly token: string;
  /** 正在飞的上游请求（用于 seek 时 abort） */
  inflight: AbortController[];
  /** 已吐出的字节 / 命中字节（统计用） */
  servedBytes: number;
  hitBytes: number;
}

export interface StreamProxyOptions {
  readonly fetchUpstream: UpstreamFetcher;
  readonly refreshUrl: UrlRefresher;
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
}

export class StreamProxy {
  private server: Server | null = null;
  private port = 0;
  private readonly sessions = new Map<string, Session>();
  private readonly opts: StreamProxyOptions;
  private readonly log: (m: string) => void;
  /** 可运行时切换（设置页把缓存挪到 D 盘）；新会话直接建在新根下 */
  private cacheRoot: string;

  /** 并发信号量（自实现，零依赖） */
  private active = 0;
  private maxObserved = 0;
  private readonly waiters: (() => void)[] = [];

  constructor(opts: StreamProxyOptions) {
    this.opts = opts;
    this.cacheRoot = opts.cacheRoot;
    this.log = opts.log ?? (() => { /* silent */ });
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
      maxBytes: input.maxCacheBytes > 0 ? input.maxCacheBytes : this.opts.maxCacheBytes,
      totalBytes: input.totalBytes,
      log: this.log,
    });
    const s: Session = {
      fid: input.fid,
      fileName: input.fileName,
      cache,
      token,
      inflight: [],
      servedBytes: 0,
      hitBytes: 0,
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
    return {
      port: this.port,
      sessions: this.sessions.size,
      inflight: this.active,
      maxInflightObserved: this.maxObserved,
      sessionBytes: bytes,
    };
  }

  /** 当前会话的实时统计（播放页/HUD 显示） */
  sessionStats(token: string): { hitBytes: number; servedBytes: number; cache: ReturnType<RollingCache['stats']> } | null {
    const s = this.sessions.get(token);
    if (!s) return null;
    return { hitBytes: s.hitBytes, servedBytes: s.servedBytes, cache: s.cache.stats() };
  }

  async stop(): Promise<void> {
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
      const m = /^\/s\/([0-9a-f]{16,})\/(.+)$/.exec(url.split('?')[0] ?? '');
      if (!m || !m[1]) { this.fail(res, 404, '流地址无效'); return; }
      const token = m[1];
      const s = this.sessions.get(token);
      if (!s) { this.fail(res, 404, '这个播放会话已经结束，请重新打开'); return; }

      // 只接受 GET/HEAD（mpv 只用这两个）
      if (req.method !== 'GET' && req.method !== 'HEAD') { this.fail(res, 405, '方法不允许'); return; }

      const total = s.cache.totalBytes;
      const range = this.parseRange(req.headers.range, total);
      if (!range) { this.fail(res, 416, 'Range 无效'); return; }

      const { start, end } = range;   // end exclusive
      const len = Math.max(0, end - start);
      if (len <= 0) { this.fail(res, 416, 'Range 为空'); return; }

      // 让缓存知道"播放点在哪儿"（淘汰方向 + 预读锁）
      s.cache.setPlayhead(start);

      /**
       * **必须先成功拿到第一块数据，再发 206 头。**
       *
       * 踩过的坑：先 `writeHead(206, {Content-Length: N})` 再去上游取数，
       * 一旦上游 403/429 就只剩"头发了、体是 0 字节"，客户端（mpv）
       * 会一直等满 N 字节直到超时 —— 表现为"卡住不动"而不是"报错"。
       * 先取数再发头，失败就能干净地回 502/429，mpv 立刻知道这一段拿不到。
       */
      const first = await this.prepareFirstChunk(s, start, end, ctl.signal);
      if (!first.ok) {
        // 客户端已经断开就不必再写响应了
        if (!ctl.signal.aborted) this.fail(res, first.status, first.message);
        return;
      }
      if (ctl.signal.aborted) return;   // 取块途中用户拖走了，别发无用的头

      // 上游可能刚告诉我们真实总长度（prepareFirstChunk 里已 setTotalBytes）
      const realTotal = s.cache.totalBytes > 0 ? s.cache.totalBytes : total;
      const headers: Record<string, string> = {
        'Content-Type': guessContentType(s.fileName),
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
      };
      if (realTotal > 0) {
        headers['Content-Range'] = `bytes ${start}-${Math.min(end, realTotal) - 1}/${realTotal}`;
        headers['Content-Length'] = String(Math.min(end, realTotal) - start);
        res.writeHead(206, headers);
      } else {
        headers['Content-Length'] = String(len);
        res.writeHead(200, headers);
      }
      if (req.method === 'HEAD') { res.end(); return; }

      await this.pump(s, start, end, res, ctl);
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
  private async prepareFirstChunk(
    s: Session, start: number, end: number, signal: AbortSignal,
  ): Promise<{ ok: true; data: Buffer } | { ok: false; status: number; message: string }> {
    // 本地已有就直接用（秒开）
    const avail = s.cache.availableFrom(start);
    if (avail > 0) return { ok: true, data: Buffer.alloc(0) };
    if (signal.aborted) return { ok: false, status: 499, message: '客户端已取消' };

    const chunkIndex = Math.floor(start / CACHE_CHUNK_BYTES);
    const chunkStart = chunkIndex * CACHE_CHUNK_BYTES;
    const chunkEnd = chunkStart + CACHE_CHUNK_BYTES;

    const got = await this.fetchWithConcurrency(s, chunkStart, chunkEnd, signal);
    if (!got) {
      if (signal.aborted) return { ok: false, status: 499, message: '客户端已取消' };
      return { ok: false, status: 502, message: '拿不到视频数据（可能触发夸克频控，请稍后再试）' };
    }
    if (got.totalBytes > 0) s.cache.setTotalBytes(got.totalBytes);
    if (got.body.length > 0) s.cache.writeChunk(chunkIndex, got.body);
    void end;
    return { ok: true, data: Buffer.alloc(0) };
  }

  /**
   * 核心：把 [start, end) 的字节吐给 mpv。
   *
   * 策略：
   *  1. 先尽量从本地缓存读（可能是多块拼接）；
   *  2. 缺的部分按**块对齐**向上游要，一次一块，边收边写缓存边吐；
   *  3. 每要一块之前检查"客户端还在不在"（`res.writableEnded` / `destroyed`）
   *     以及本会话是否被新的 seek 顶掉 —— 在飞请求用 AbortController 立刻砍。
   */
  /**
   * 把 [start, end) 的字节吐给 mpv。
   *
   * `ctl` 是 `handle()` 建好的、已绑定 `res.on('close')` 的控制器。
   * mpv 拖进度条时旧连接被关 → `ctl.abort()` → 当前 `fetchWithConcurrency`
   * 里的上游请求立刻收到 abort、`acquire` 的等待被唤醒、并发名额立刻归还。
   */
  private async pump(s: Session, start: number, end: number, res: ServerResponse, ctl: AbortController): Promise<void> {
    let pos = start;
    let aborted = false;
    res.on('close', () => { aborted = true; });

    // 登记到会话（课诊断/统计用；destroySession 时统一 abort）
    s.inflight.push(ctl);
    const onClose = (): void => { try { ctl.abort(); } catch { /* */ } };
    res.on('close', onClose);

    try {
      while (pos < end) {
        if (aborted || ctl.signal.aborted || res.writableEnded || res.destroyed) return;

        // ---- 1. 先吃本地缓存 ----
        const avail = s.cache.availableFrom(pos);
        if (avail > 0) {
          const want = Math.min(avail, end - pos);
          const buf = s.cache.readLocal(pos, want);
          if (buf.length > 0) {
            s.hitBytes += buf.length;
            s.servedBytes += buf.length;
            if (!res.write(buf)) await onceDrain(res);
            pos += buf.length;
            continue;
          }
        }

        // ---- 2. 缺块：按块对齐取上游 ----
        const chunkIndex = Math.floor(pos / CACHE_CHUNK_BYTES);
        const chunkStart = chunkIndex * CACHE_CHUNK_BYTES;
        const chunkEnd = chunkStart + CACHE_CHUNK_BYTES;

        const got = await this.fetchWithConcurrency(s, chunkStart, chunkEnd, ctl.signal);
        if (!got) {
          if (!res.writableEnded && !ctl.signal.aborted) this.failAfterHeaders(res);
          else if (!res.writableEnded) { try { res.end(); } catch { /* */ } }
          return;
        }

        if (got.totalBytes > 0 && got.totalBytes !== s.cache.totalBytes) {
          s.cache.setTotalBytes(got.totalBytes);
        }
        if (got.body.length > 0) s.cache.writeChunk(chunkIndex, got.body);
        if (got.body.length === 0) {          // 真的没数据了（EOF）
          if (!res.writableEnded) res.end();
          return;
        }

        const readWant = Math.min(Math.max(0, got.start + got.body.length - pos), end - pos);
        if (readWant <= 0) { if (!res.writableEnded) res.end(); return; }

        const buf = s.cache.readLocal(pos, readWant);
        if (buf.length > 0) {
          s.servedBytes += buf.length;
          if (!res.write(buf)) await onceDrain(res);
          pos += buf.length;
        } else {
          const off = pos - got.start;
          const direct = got.body.subarray(off, off + readWant);
          if (direct.length > 0) {
            s.servedBytes += direct.length;
            if (!res.write(direct)) await onceDrain(res);
            pos += direct.length;
          } else {
            if (!res.writableEnded) res.end();
            return;
          }
        }
      }
      if (!res.writableEnded) res.end();
    } catch (e) {
      this.log('[stream] pump 异常: ' + (e instanceof Error ? e.message : String(e)));
      try { if (!res.writableEnded) res.end(); } catch { /* */ }
    } finally {
      res.off('close', onClose);
      const i = s.inflight.indexOf(ctl);
      if (i >= 0) s.inflight.splice(i, 1);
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

      const release = await this.acquire(signal);
      if (!release) return null;
      let r: UpstreamFetchResult;
      try {
        r = await this.opts.fetchUpstream({ fid: s.fid, start, end, signal, refreshAttempt: attempt });
      } catch (e) {
        release();
        if (signal.aborted) return null;
        this.log('[stream] 上游请求失败: ' + (e instanceof Error ? e.message : String(e)));
        return null;
      }
      release();

      if (r.status >= 200 && r.status < 300) return r;

      // ---- 熔断类：绝不重试 ----
      if (r.status === 429 || r.status === 418) {
        this.log(`[stream] 上游 ${r.status} → 熔断（不重试）`);
        return null;
      }
      // ---- 签名过期：续签一次 ----
      if (r.status === 401 || r.status === 403) {
        if (attempt >= STREAM_REFRESH_LIMIT) {
          this.log('[stream] 续签后仍 ' + r.status + ' → 熔断');
          return null;
        }
        continue;
      }
      this.log('[stream] 上游异常状态 ' + r.status);
      return null;
    }
    return null;
  }

  /** 获取一个并发名额（上限 QUARK_MAX_CONCURRENCY） */
  private async acquire(signal: AbortSignal): Promise<(() => void) | null> {
    while (this.active >= QUARK_MAX_CONCURRENCY) {
      if (signal.aborted) return null;
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 50);
        this.waiters.push(() => { clearTimeout(t); resolve(); });
        signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
      });
      if (signal.aborted) return null;
    }
    this.active++;
    if (this.active > this.maxObserved) this.maxObserved = this.active;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
      const next = this.waiters.shift();
      if (next) next();
    };
  }

  /* ============================================================
     小工具
     ============================================================ */

  private parseRange(header: string | undefined, total: number): { start: number; end: number } | null {
    if (!header) {
      if (total > 0) return { start: 0, end: total };
      return { start: 0, end: CACHE_CHUNK_BYTES };
    }
    const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
    if (!m) return null;
    const [, sRaw, eRaw] = m;
    if (sRaw === '' && eRaw === '') return null;
    if (sRaw === '') {
      // bytes=-N：最后 N 字节
      const n = parseInt(eRaw ?? '0', 10);
      if (!Number.isFinite(n) || n <= 0) return null;
      const limit = total > 0 ? total : n;
      const start = Math.max(0, limit - n);
      return { start, end: limit };
    }
    const start = parseInt(sRaw ?? '0', 10);
    let end = eRaw === '' || eRaw === undefined ? (total > 0 ? total : start + CACHE_CHUNK_BYTES) : parseInt(eRaw, 10) + 1;
    if (!Number.isFinite(start) || start < 0) return null;
    if (!Number.isFinite(end) || end <= start) return null;
    if (total > 0 && end > total) end = total;
    return { start, end };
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
