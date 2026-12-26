/**
 * **滚动磁盘缓存管理器**（大文件边下边看的地基）。
 *
 * 设计目标：支持 15GB~50GB 的片子在 1.5GB 本地缓存里"任意拖进度条"而不报错。
 *
 * 核心机制：
 *  ① **4 MiB 分块**：每个块一个独立文件 `chunk-<index>.bin`。
 *     用独立文件而不是单个稀疏文件，是为了能精确删除中间块、能按块加锁、
 *     且 Windows 上删除已关闭句柄的小文件比 ftruncate 单文件更可控。
 *
 *  ② **首尾永久锁定**：文件最前 8 MiB 与最后 8 MiB（MP4 `moov`、MKV cues）
 *     **绝不参与淘汰**。否则 seek 到片尾会触发整段重下甚至播不出来。
 *
 *  ③ **引用锁 + 只淘汰"播放点之前"**：
 *     - 正在被 `read()` 消费的块加读锁；
 *     - 当前播放点前方 CACHE_READAHEAD_BYTES 内的块也算锁定（马上要用）；
 *     - 缓存逼近上限时，**只从"当前读取偏移之前"的未锁定块里挑最老的淘汰**。
 *       这样绝不会把用户正要读的块删掉。
 *
 *  ④ **往回 seek 透明重拉**：旧块被淘汰后用户又倒回去，
 *     `ensureRange()` 发现缺块就重新向上游要 —— 上层完全无感。
 *
 * ⑤ **峰值占用受限**：`evictIfNeeded()` 在每次写入新块**之前**先腾空间，
 *     所以磁盘峰值 ≤ maxBytes + 单块 + 一点余量（验收断言用 CACHE_OVERSHOOT_TOLERANCE_BYTES）。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, openSync, readSync, writeSync, closeSync } from 'node:fs';
import { open as openAsync, rename as renameAsync, rm as rmAsync, writeFile as writeFileAsync } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CACHE_CHUNK_BYTES,
  CACHE_DELETE_RETRIES,
  CACHE_DELETE_RETRY_GAP_MS,
  CACHE_OVERSHOOT_TOLERANCE_BYTES,
  CACHE_PINNED_HEAD_BYTES,
  CACHE_PINNED_TAIL_BYTES,
  CACHE_READAHEAD_BYTES,
} from '../../shared/constants';

export interface ChunkState {
  readonly index: number;
  readonly start: number;
  readonly end: number;       // exclusive
  /** 已落盘字节数（末尾块可能不足 4MiB） */
  bytes: number;
  /** 引用计数：正在被读 / 在前方预读窗口内 / 首尾锁定 */
  refs: number;
  /** 永久锁定（首尾索引块） */
  pinned: boolean;
  /** 最后访问时间（淘汰排序用） */
  lastUsedAt: number;
}

export interface CacheManagerOptions {
  /** 本次会话的缓存目录（会被递归创建） */
  readonly dir: string;
  /** 缓存上限（字节） */
  readonly maxBytes: number;
  /** 该文件的**总字节数**（0 表示未知，按需从 Content-Range 学） */
  readonly totalBytes: number;
  readonly log?: (msg: string) => void;
}

export interface CacheStatsSnapshot {
  readonly sessionBytes: number;
  readonly chunks: number;
  readonly pinnedChunks: number;
  readonly hitBytes: number;
  readonly servedBytes: number;
  readonly evictedChunks: number;
  readonly refetchedChunks: number;
}

/**
 * 一个"会话"= 一次播放（一个文件）。切集/停止时整个目录删掉。
 */
export class RollingCache {
  private readonly dir: string;
  private maxBytes: number;
  private total: number;
  private readonly log: (m: string) => void;
  private tmpSeq = 0;

  /** index → 状态 */
  private readonly chunks = new Map<number, ChunkState>();
  /** 块级活跃读计数：读进行中绝不淘汰，杜绝并发读 ENOENT 与 Windows 句柄锁孤儿文件 */
  private readonly activeReaders = new Map<number, number>();
  /** 块级串行写队列：避免同块并发写互踩 */
  private readonly chunkWriteLocks = new Map<number, Promise<void>>();
  /** 在途尚未落盘的写块字节数（纳入淘汰预算，防 4 路并发突破 maxBytes） */
  private inflightWriteBytes = 0;
  /** 当前"读取/播放点"的字节偏移（决定淘汰方向与预读窗口） */
  private playhead = 0;
  private hitBytes = 0;
  private servedBytes = 0;
  private evictedChunks = 0;
  private refetchedChunks = 0;
  /** 曾被淘汰过（已从 map 删掉）的块索引 —— 再次写入就算"重拉" */
  private readonly everEvicted = new Set<number>();
  private closed = false;

  constructor(opts: CacheManagerOptions) {
    this.dir = opts.dir;
    this.maxBytes = Math.max(CACHE_CHUNK_BYTES * 2, opts.maxBytes);
    this.total = Math.max(0, opts.totalBytes);
    this.log = opts.log ?? (() => { /* silent */ });
    mkdirSync(this.dir, { recursive: true });
  }

  get directory(): string { return this.dir; }
  get totalBytes(): number { return this.total; }
  get maxCacheBytes(): number { return this.maxBytes; }

  /** 运行时调整上限（设置页改缓存上限时立刻生效） */
  setMaxBytes(bytes: number): void {
    this.maxBytes = Math.max(CACHE_CHUNK_BYTES * 2, Math.trunc(bytes));
  }

  /** 是否存在位于播放点之前、可被安全淘汰的旧块（供流代理判断是否可继续滚动预读） */
  hasEvictableBeforePlayhead(): boolean {
    return this.pickVictim() !== null;
  }

  /** 学到真实总长度（上游返回 Content-Range: bytes 0-…/12345 时调用） */
  setTotalBytes(n: number): void {
    if (Number.isFinite(n) && n > 0) {
      this.total = Math.trunc(n);
      // 就地重算已有块的 end 与 pinned 标志，不清空 chunks 也不覆盖 LRU lastUsedAt
      this.updateChunkBoundsInPlace();
    }
  }

  /** 设置播放点（mpv 的 Range 起始位置），影响淘汰方向与预读锁 */
  setPlayhead(byteOffset: number): void {
    const p = Math.max(0, Math.trunc(byteOffset));
    this.playhead = p;
    this.refreshReadaheadLocks();
  }

  /** 当前播放点（流代理的滚动预读用它回卷到播放头） */
  currentPlayhead(): number {
    return this.playhead;
  }

  /* ============================================================
     块索引维护
     ============================================================ */

  /** 若 total 已知，某偏移属于哪一块 */
  private chunkIndexAt(offset: number): number {
    return Math.floor(Math.max(0, offset) / CACHE_CHUNK_BYTES);
  }

  /**
   * 这个块的理想 [start, end)。
   * 注意 **末尾块**：如果该块是最后一个块，end 应等于 total（而不是 start+4MiB）。
   */
  private chunkRange(index: number): { start: number; end: number } {
    const start = index * CACHE_CHUNK_BYTES;
    let end = start + CACHE_CHUNK_BYTES;
    if (this.total > 0 && end > this.total) end = this.total;
    return { start, end };
  }

  /** 该块是否属于首/尾永久锁定区 */
  private isPinnedIndex(index: number): boolean {
    const { start, end } = this.chunkRange(index);
    // 头部锁定区：块起点落在 [0, PINNED_HEAD)
    if (start < CACHE_PINNED_HEAD_BYTES) return true;
    // 尾部锁定区：块与 [total-PINNED_TAIL, total) 有交集
    if (this.total > 0) {
      const tailStart = Math.max(0, this.total - CACHE_PINNED_TAIL_BYTES);
      if (end > tailStart) return true;
    }
    return false;
  }

  private chunkPath(index: number): string {
    return join(this.dir, `chunk-${String(index).padStart(6, '0')}.bin`);
  }

  /** 就地更新总长变化后的块边界与 pinned 标志，保持并发读安全与 LRU 顺序；若内存为空再从磁盘补全 */
  private updateChunkBoundsInPlace(): void {
    if (this.chunks.size === 0) {
      this.reindexFromDisk();
      return;
    }
    for (const [index, prev] of this.chunks.entries()) {
      const { start, end } = this.chunkRange(index);
      const expect = Math.max(0, end - start);
      const pinned = this.isPinnedIndex(index);
      this.chunks.set(index, {
        index,
        start,
        end,
        bytes: expect > 0 ? Math.min(prev.bytes, expect) : prev.bytes,
        refs: pinned ? Math.max(1, prev.refs) : prev.refs,
        pinned,
        lastUsedAt: prev.lastUsedAt,
      });
    }
    this.refreshReadaheadLocks();
  }

  private addReader(index: number): void {
    this.activeReaders.set(index, (this.activeReaders.get(index) ?? 0) + 1);
  }

  private removeReader(index: number): void {
    const n = (this.activeReaders.get(index) ?? 0) - 1;
    if (n <= 0) this.activeReaders.delete(index);
    else this.activeReaders.set(index, n);
  }

  /** 从磁盘现状重建索引（进程重启 / 首次空索引时） */
  private reindexFromDisk(): void {
    this.chunks.clear();
    let files: string[];
    try { files = readdirSync(this.dir); } catch { return; }
    for (const f of files) {
      const m = /^chunk-(\d{6})\.bin$/.exec(f);
      if (!m || !m[1]) continue;
      const index = parseInt(m[1], 10);
      let bytes = 0;
      try { bytes = statSync(join(this.dir, f)).size; } catch { continue; }
      const { start, end } = this.chunkRange(index);
      this.chunks.set(index, {
        index, start, end, bytes,
        refs: 0,
        pinned: this.isPinnedIndex(index),
        lastUsedAt: Date.now(),
      });
    }
    this.refreshReadaheadLocks();
  }

  /** 按当前 playhead 给"前方预读窗口"内的块加软锁（不累加，每次重算） */
  private refreshReadaheadLocks(): void {
    for (const c of this.chunks.values()) {
      // 只保留"永久的"引用（pinned 之外，refs 由 refresh 决定 0/1）
      if (!c.pinned) c.refs = 0;
    }
    const from = this.chunkIndexAt(this.playhead);
    const to = this.chunkIndexAt(this.playhead + CACHE_READAHEAD_BYTES);
    for (let i = from; i <= to; i++) {
      const c = this.chunks.get(i);
      if (c && !c.pinned) c.refs = 1;
    }
  }

  /* ============================================================
     查询
     ============================================================ */

  /** 这个块是否已完整落盘 */
  private isComplete(c: ChunkState): boolean {
    const want = c.end - c.start;
    return c.bytes >= want && want > 0;
  }

  /** 已有多少字节可用于 [start, end) 这段（从 start 起连续命中的字节数） */
  availableFrom(offset: number): number {
    let pos = Math.max(0, Math.trunc(offset));
    const limit = this.total > 0 ? this.total : Number.MAX_SAFE_INTEGER;
    let got = 0;
    while (pos < limit) {
      const idx = this.chunkIndexAt(pos);
      const c = this.chunks.get(idx);
      if (!c) break;
      const rel = pos - c.start;
      if (rel >= c.bytes) break;             // 该块在 pos 处还没数据
      const avail = c.bytes - rel;
      got += avail;
      pos += avail;
      if (!this.isComplete(c)) break;        // 半块到此为止
    }
    return got;
  }

  /** 读取 [offset, offset+len) 的本地字节（可能短于 len），不负责补拉 */
  readLocal(offset: number, len: number): Buffer {
    const out: Buffer[] = [];
    let pos = Math.max(0, Math.trunc(offset));
    let remain = Math.max(0, Math.trunc(len));
    while (remain > 0) {
      const idx = this.chunkIndexAt(pos);
      const c = this.chunks.get(idx);
      if (!c) break;
      const rel = pos - c.start;
      if (rel >= c.bytes) break;
      const canRead = Math.min(c.bytes - rel, remain);
      const p = this.chunkPath(idx);
      this.addReader(idx);
      try {
        const fd = openSync(p, 'r');
        try {
          const buf = Buffer.allocUnsafe(canRead);
          const n = readSync(fd, buf, 0, canRead, rel);
          if (n <= 0) break;
          out.push(buf.subarray(0, n));
          pos += n;
          remain -= n;
          c.lastUsedAt = Date.now();
          this.hitBytes += n;
          if (c.refs > 0 || c.pinned) { /* 已在锁内，不动 */ }
          if (n < canRead) break;
        } finally { closeSync(fd); }
      } catch { break; }
      finally { this.removeReader(idx); }
    }
    const buf = Buffer.concat(out);
    this.servedBytes += buf.length;
    return buf;
  }

  /**
   * 异步读取 [offset, offset+len) 的本地字节（不阻塞主进程事件循环）。
   * StreamProxy 热路径一律走它，避免 4K 高码率下同步磁盘读卡顿 IPC / HUD。
   */
  async readLocalAsync(offset: number, len: number): Promise<Buffer> {
    if (this.closed) return Buffer.alloc(0);
    const out: Buffer[] = [];
    let pos = Math.max(0, Math.trunc(offset));
    let remain = Math.max(0, Math.trunc(len));
    while (remain > 0 && !this.closed) {
      const idx = this.chunkIndexAt(pos);
      const c = this.chunks.get(idx);
      if (!c) break;
      const rel = pos - c.start;
      if (rel >= c.bytes) break;
      const canRead = Math.min(c.bytes - rel, remain);
      const p = this.chunkPath(idx);
      let fh: Awaited<ReturnType<typeof openAsync>> | null = null;
      this.addReader(idx);
      try {
        fh = await openAsync(p, 'r');
        const buf = Buffer.allocUnsafe(canRead);
        const { bytesRead } = await fh.read(buf, 0, canRead, rel);
        if (bytesRead <= 0) break;
        out.push(buf.subarray(0, bytesRead));
        pos += bytesRead;
        remain -= bytesRead;
        c.lastUsedAt = Date.now();
        this.hitBytes += bytesRead;
        if (bytesRead < canRead) break;
      } catch {
        break;
      } finally {
        if (fh) { try { await fh.close(); } catch { /* */ } }
        this.removeReader(idx);
      }
    }
    const buf = Buffer.concat(out);
    this.servedBytes += buf.length;
    return buf;
  }

  /* ============================================================
     写入（带淘汰）
     ============================================================ */

  /**
   * 把某一块的完整字节写入缓存。
   * 调用方保证 `data` 是这一块从 `start` 起的连续字节（最后一块可短）。
   *
   * 写之前**先腾空间**，保证峰值不超过上限。
   */
  writeChunk(index: number, data: Buffer): void {
    if (this.closed || !data.length) return;
    const { start, end } = this.chunkRange(index);
    const expect = end - start;

    this.evictIfNeeded(data.length);

    const p = this.chunkPath(index);
    const tmp = `${p}.${process.pid}.${++this.tmpSeq}.tmp`;
    let unlinkedTarget = false;
    try {
      const fd = openSync(tmp, 'w');
      try {
        writeSync(fd, data);
      } finally { closeSync(fd); }
      // 原子替换（Windows 上 rename 覆盖已存在文件前先删旧目标）
      if (existsSync(p)) {
        try { rmSync(p, { force: true }); unlinkedTarget = true; } catch { /* */ }
      }
      renameSync(tmp, p);
    } catch (e) {
      this.log('[cache] 写块失败 ' + index + ': ' + (e instanceof Error ? e.message : String(e)));
      try { rmSync(tmp, { force: true }); } catch { /* */ }
      if (unlinkedTarget && !existsSync(p)) this.chunks.delete(index);
      return;
    }

    this.recordChunkWritten(index, start, end, expect, data.length);
  }

  /**
   * 异步写入缓存块（主进程零同步磁盘 I/O / 零 fsyncSync 阻塞）。
   * 块级串行 + 直接原子 rename 替换（不先 rm 制造 ENOENT 空窗）+ 在途字节纳入淘汰预算。
   */
  async writeChunkAsync(index: number, data: Buffer): Promise<void> {
    if (this.closed || !data.length) return;
    const prevLock = this.chunkWriteLocks.get(index) ?? Promise.resolve();
    const run = prevLock.catch(() => { /* */ }).then(() => this.writeChunkAsyncInner(index, data));
    this.chunkWriteLocks.set(index, run);
    try {
      await run;
    } finally {
      if (this.chunkWriteLocks.get(index) === run) this.chunkWriteLocks.delete(index);
    }
  }

  private async writeChunkAsyncInner(index: number, data: Buffer): Promise<void> {
    if (this.closed || !data.length) return;
    const { start, end } = this.chunkRange(index);
    const expect = end - start;
    const existingBytes = this.chunks.get(index)?.bytes ?? 0;
    const deltaBytes = Math.max(0, data.length - existingBytes);

    this.inflightWriteBytes += deltaBytes;
    const p = this.chunkPath(index);
    const tmp = `${p}.${process.pid}.${++this.tmpSeq}.tmp`;
    let written = false;
    try {
      await this.evictIfNeededAsync(0);
      if (this.closed) return;

      await writeFileAsync(tmp, data);
      if (this.closed) {
        try { await rmAsync(tmp, { force: true }); } catch { /* */ }
        return;
      }
      let lastErr: unknown = null;
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          /* 直接原子替换（Windows MoveFileExW MOVEFILE_REPLACE_EXISTING），避免先 rm 再 rename 留出 ENOENT 空窗 */
          await renameAsync(tmp, p);
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          const code = (err as NodeJS.ErrnoException | undefined)?.code;
          if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES' || code === 'EEXIST') && attempt < 4) {
            await new Promise((r) => setTimeout(r, 20 * (attempt + 1)));
            continue;
          }
          break;
        }
      }
      if (lastErr) throw lastErr;
      written = true;
    } catch (e) {
      if (!this.closed) {
        this.log('[cache] 写块失败 ' + index + ': ' + (e instanceof Error ? e.message : String(e)));
      }
      try { await rmAsync(tmp, { force: true }); } catch { /* */ }
      if (!existsSync(p)) this.chunks.delete(index);
      return;
    } finally {
      this.inflightWriteBytes = Math.max(0, this.inflightWriteBytes - deltaBytes);
    }

    if (written && !this.closed) {
      this.recordChunkWritten(index, start, end, expect, data.length);
    }
  }

  private recordChunkWritten(index: number, start: number, end: number, expect: number, len: number): void {
    const prev = this.chunks.get(index);
    /**
     * "重拉"的判据：这一块**曾经被淘汰过**，现在又被写回来。
     * 不能用 `prev !== undefined` 来判断 —— 淘汰时已经从 map 删掉了，
     * 重拉时 prev 一定是 undefined（实测踩过：refetched 永远 0）。
     */
    if (prev || this.everEvicted.has(index)) this.refetchedChunks++;
    this.everEvicted.delete(index);
    this.chunks.set(index, {
      index, start, end,
      bytes: Math.min(len, expect > 0 ? expect : len),
      refs: prev ? prev.refs : (this.isPinnedIndex(index) ? 1 : 0),
      pinned: this.isPinnedIndex(index),
      lastUsedAt: Date.now(),
    });
  }

  /** 当前会话磁盘占用（字节） */
  sessionBytes(): number {
    let n = 0;
    for (const c of this.chunks.values()) n += c.bytes;
    return n;
  }

  /**
   * 腾空间：只要"当前占用 + 即将写入"会超上限，就淘汰一块。
   *
   * 淘汰规则（**这是防丢数据的关键**）：
   *   1. 跳过 pinned（首尾索引）；
   *   2. 跳过 refs > 0（正在读 / 在前方预读窗口内）；
   *   3. **只考虑 start < playhead 的块**（播放点之前的旧块）——
   *      播放点之后的块马上要用，删了立刻又要重下；
   *   4. 在候选里挑 lastUsedAt 最老的（LRU）。
   *
   * ⚠ **判据必须是 `> maxBytes`，不能带容差**。
   * 把容差加进判据等于偷偷放宽上限：实测 12MB 上限 + 8MB(2 块) 容差时，
   * 磁盘涨到 20MB 都一块不淘汰，配置完全失效。
   * 容差的正确用法是**验收断言**（允许写入过程中的一瞬踩线），
   * 不是淘汰的截止线。
   *
   * 如果找不到候选（全都锁定 / 全在播放点之后），**宁可短暂超限也不删**：
   * 超限是性能问题，删错是"播不出来"的正确性问题。
   */
  private evictIfNeeded(incoming: number): void {
    let guard = 0;
    while (this.sessionBytes() + incoming > this.maxBytes && guard++ < 10000) {
      const victim = this.pickVictim();
      if (!victim) break;
      this.dropChunk(victim.index);
    }
  }

  private async evictIfNeededAsync(incoming: number): Promise<void> {
    const victims: string[] = [];
    let guard = 0;
    while (this.sessionBytes() + this.inflightWriteBytes + incoming > this.maxBytes && guard++ < 10000) {
      const victim = this.pickVictim();
      if (!victim) break;
      this.chunks.delete(victim.index);
      this.everEvicted.add(victim.index);
      this.evictedChunks++;
      victims.push(this.chunkPath(victim.index));
    }
    for (const p of victims) {
      let deleted = false;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await rmAsync(p, { force: true });
          deleted = true;
          break;
        } catch {
          if (attempt < 2) await new Promise((r) => setTimeout(r, 40 * (attempt + 1)));
        }
      }
      if (!deleted && existsSync(p)) {
        const t = setTimeout(() => { try { rmSync(p, { force: true }); } catch { /* */ } }, 1_000);
        t.unref?.();
      }
    }
  }

  private pickVictim(): ChunkState | null {
    let best: ChunkState | null = null;
    for (const c of this.chunks.values()) {
      if (c.pinned || c.refs > 0) continue;
      if ((this.activeReaders.get(c.index) ?? 0) > 0) continue;
      if (c.start >= this.playhead) continue;   // 只淘汰播放点之前的
      if (!best || c.lastUsedAt < best.lastUsedAt) best = c;
    }
    return best;
  }

  private dropChunk(index: number): void {
    const c = this.chunks.get(index);
    if (!c || c.pinned) return;
    try { rmSync(this.chunkPath(index), { force: true }); } catch { /* */ }
    this.chunks.delete(index);
    this.everEvicted.add(index);
    this.evictedChunks++;
  }

  /* ============================================================
     统计 / 生命周期
     ============================================================ */

  stats(): CacheStatsSnapshot {
    let pinnedCount = 0;
    for (const c of this.chunks.values()) if (c.pinned || c.refs > 0) pinnedCount++;
    return {
      sessionBytes: this.sessionBytes(),
      chunks: this.chunks.size,
      pinnedChunks: pinnedCount,
      hitBytes: this.hitBytes,
      servedBytes: this.servedBytes,
      evictedChunks: this.evictedChunks,
      refetchedChunks: this.refetchedChunks,
    };
  }

  /** 当前所有块的快照（单测/诊断用，按 index 升序） */
  snapshot(): ChunkState[] {
    return [...this.chunks.values()].sort((a, b) => a.index - b.index);
  }

  /**
   * 关闭并**递归删除整个会话目录**（强保证零残留）。
   * Windows 上句柄释放有延迟，EBUSY/EPERM 做短退避重试。
   */
  async dispose(): Promise<boolean> {
    this.closed = true;
    this.chunks.clear();
    return removeDirForce(this.dir, this.log);
  }
}

/**
 * 递归删除目录，带 EBUSY/EPERM 退避重试。
 *
 * 为什么要重试：Windows 上 `rmSync` 可能因为刚 close 的句柄还没被 GC
 * 而报 `EBUSY`/`EPERM`。实测重试 6 次 ×120ms 能覆盖绝大多数情况。
 */
export async function removeDirForce(dir: string, log?: (m: string) => void): Promise<boolean> {
  let lastErr = '';
  const delays = [CACHE_DELETE_RETRY_GAP_MS, 200, 320, 500, 800, 1200];
  const attempts = Math.max(CACHE_DELETE_RETRIES, delays.length);
  for (let i = 0; i < attempts; i++) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 0 });
      if (!existsSync(dir)) return true;
    } catch (e) {
      lastErr = e instanceof Error ? e.message : String(e);
    }
    const waitMs = delays[Math.min(i, delays.length - 1)] ?? CACHE_DELETE_RETRY_GAP_MS;
    await new Promise((r) => setTimeout(r, waitMs));
  }
  const ok = !existsSync(dir);
  if (!ok) {
    /* Windows 切集瞬间 mpv 可能尚未释放句柄：3s 后静默补删一次，减少日志噪声与残留目录 */
    if (/EPERM|EBUSY|EACCES/i.test(lastErr)) {
      const t = setTimeout(() => {
        try {
          if (existsSync(dir)) rmSync(dir, { recursive: true, force: true, maxRetries: 2 });
        } catch { /* 下次启动由 sweepOrphanSessions 兜底 */ }
      }, 3_000);
      t.unref?.();
    } else if (log) {
      log('[cache] 删除目录失败 ' + dir + ': ' + lastErr);
    }
  }
  return ok;
}

/**
 * 启动时清扫缓存根目录下的**历史残留会话**（兜底意外断电/强杀）。
 *
 * 只删「看起来是我们自己创建的会话目录」：名字匹配 `sess-<hex>`（见 sessionDirName）。
 * 别的目录一律不碰 —— 用户如果把缓存目录设成 D:\ 也不会误删东西。
 */
export async function sweepOrphanSessions(root: string, log?: (m: string) => void): Promise<number> {
  if (!existsSync(root)) return 0;
  let removed = 0;
  let names: string[];
  try { names = readdirSync(root); } catch { return 0; }
  for (const name of names) {
    if (!/^sess-[0-9a-f]{8,}$/i.test(name)) continue;   // 只认自己建的
    const p = join(root, name);
    try {
      const st = statSync(p);
      if (!st.isDirectory()) continue;
    } catch { continue; }
    if (await removeDirForce(p, log)) removed++;
  }
  return removed;
}

/** 会话目录名：`sess-<随机hex>`（sweepOrphanSessions 只认这个前缀） */
export function sessionDirName(token: string): string {
  return 'sess-' + token.replace(/[^0-9a-f]/gi, '').toLowerCase().slice(0, 16);
}

/** 内容哈希（单测校验字节一致性用） */
export function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

/** 写一个文件（供外部构造假数据 / 测试用） */
export function writeWholeFile(p: string, buf: Buffer): void {
  writeFileSync(p, buf);
}

/** 读整个文件（测试用） */
export function readWholeFile(p: string): Buffer {
  return readFileSync(p);
}
