/**
 * L1 单测：**滚动磁盘缓存**（这是阶段 2 最容易出错的地方）。
 *
 * 用「40MB 虚拟文件 + 12MB 缓存上限」等比模拟「15GB 文件 + 1.5GB 上限」
 * （比例 1:0.3，与真实 1.5/15=0.1 同一数量级的压力，但跑得快）。
 *
 * 要证明的四件事：
 *  ① 磁盘峰值严格 ≤ 上限 + 容差，且全程不报错；
 *  ② 首 8MB / 尾 8MB 索引块**全程锁定**，一次都没被淘汰；
 *  ③ 已淘汰的旧块往回 Seek 能透明重拉，字节 SHA256 100% 一致；
 *  ④ 不变量：绝不淘汰"播放点之后"或"正在使用"的块。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import {
  RollingCache, removeDirForce, sweepOrphanSessions, sessionDirName, sha256,
} from '../src/main/quark/cache-manager';
import {
  CACHE_CHUNK_BYTES, CACHE_OVERSHOOT_TOLERANCE_BYTES,
  CACHE_PINNED_HEAD_BYTES, CACHE_PINNED_TAIL_BYTES,
} from '../src/shared/constants';

const TOTAL = 40 * 1024 * 1024;          // 40 MB 虚拟文件
const MAX_CACHE = 12 * 1024 * 1024;      // 12 MB 缓存上限

/** 造"虚拟文件"：用确定性伪随机，保证每次运行内容一致、且不可压缩 */
function makeVirtualFile(total: number): Buffer {
  const buf = Buffer.allocUnsafe(total);
  let x = 0x2545f491;
  for (let i = 0; i < total; i++) {
    x ^= x << 13; x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5; x >>>= 0;
    buf[i] = x & 0xff;
  }
  return buf;
}

const FILE = makeVirtualFile(TOTAL);
const FILE_SHA = createHash('sha256').update(FILE).digest('hex');

let root = '';

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'sbx-cache-'));
});

afterAll(async () => {
  await removeDirForce(root);
});

/**
 * 模拟"播放器从 from 顺序读到 to"：
 *   每读一块就让缓存生效（setPlayhead 在 proxy 里做，这里直接模拟）。
 * 返回从缓存/虚拟文件读到的字节，用于 SHA256 校验。
 */
function playRange(cache: RollingCache, from: number, to: number): Buffer {
  const out: Buffer[] = [];
  let pos = from;
  while (pos < to) {
    cache.setPlayhead(pos);
    const avail = cache.availableFrom(pos);
    if (avail > 0) {
      const want = Math.min(avail, to - pos);
      const buf = cache.readLocal(pos, want);
      if (buf.length) { out.push(buf); pos += buf.length; continue; }
    }
    // 缺块 → 从"虚拟上游"取整块，写进缓存
    const idx = Math.floor(pos / CACHE_CHUNK_BYTES);
    const cStart = idx * CACHE_CHUNK_BYTES;
    const cEnd = Math.min(cStart + CACHE_CHUNK_BYTES, TOTAL);
    cache.writeChunk(idx, FILE.subarray(cStart, cEnd));
  }
  return Buffer.concat(out);
}

describe('滚动缓存：峰值与完整性', () => {
  it('顺序读完整 40MB：磁盘峰值 ≤ 上限+容差，且字节 SHA256 一致', async () => {
    const dir = join(root, 'seq');
    const cache = new RollingCache({ dir, maxBytes: MAX_CACHE, totalBytes: TOTAL });

    let peak = 0;
    const out: Buffer[] = [];
    const step = 1024 * 1024;
    for (let pos = 0; pos < TOTAL; pos += step) {
      const to = Math.min(pos + step, TOTAL);
      out.push(playRange(cache, pos, to));
      const used = cache.sessionBytes();
      if (used > peak) peak = used;
    }

    const got = Buffer.concat(out);
    expect(got.length).toBe(TOTAL);
    expect(createHash('sha256').update(got).digest('hex')).toBe(FILE_SHA);
    expect(peak).toBeLessThanOrEqual(MAX_CACHE + CACHE_OVERSHOOT_TOLERANCE_BYTES);

    await cache.dispose();
    expect(existsSync(dir)).toBe(false);
  });

  it('首 8MB / 尾 8MB 索引块全程锁定，一次都没被淘汰', async () => {
    const dir = join(root, 'pinned');
    const cache = new RollingCache({ dir, maxBytes: MAX_CACHE, totalBytes: TOTAL });

    // 从头读到尾（必然触发大量淘汰）
    playRange(cache, 0, TOTAL);

    const snap = cache.snapshot();
    const byIndex = new Map(snap.map((c) => [c.index, c]));
    const headChunks = Math.ceil(CACHE_PINNED_HEAD_BYTES / CACHE_CHUNK_BYTES);
    const tailStart = TOTAL - CACHE_PINNED_TAIL_BYTES;
    const tailFirstIdx = Math.floor(tailStart / CACHE_CHUNK_BYTES);

    for (let i = 0; i < headChunks; i++) {
      const c = byIndex.get(i);
      expect(c, `头部块 ${i} 应还在缓存里`).toBeTruthy();
      expect(c!.pinned).toBe(true);
    }
    for (let i = tailFirstIdx; i <= Math.floor((TOTAL - 1) / CACHE_CHUNK_BYTES); i++) {
      const c = byIndex.get(i);
      expect(c, `尾部块 ${i} 应还在缓存里`).toBeTruthy();
      expect(c!.pinned).toBe(true);
    }

    await cache.dispose();
  });

  it('淘汰过的旧块往回 Seek 能透明重拉，字节 SHA256 一致', async () => {
    const dir = join(root, 'seekback');
    const cache = new RollingCache({ dir, maxBytes: MAX_CACHE, totalBytes: TOTAL });

    // 1) 先把中段（16~24MB）读进缓存
    const midFrom = 16 * 1024 * 1024;
    const midTo = 24 * 1024 * 1024;
    playRange(cache, midFrom, midTo);
    expect(cache.availableFrom(midFrom)).toBeGreaterThan(0);

    // 2) 再读后段（28~40MB），把中段挤出去
    playRange(cache, 28 * 1024 * 1024, 40 * 1024 * 1024);

    // 前置：确实发生过淘汰（否则这条测试没意义）
    expect(cache.stats().evictedChunks, '应该发生过淘汰').toBeGreaterThan(0);

    // 3) 中段的头部字节应该已经被丢掉（这就是"旧块被淘汰"的证据）
    const stillThere = cache.availableFrom(midFrom);
    expect(stillThere, '中段应已被淘汰（否则测不到重拉）').toBe(0);

    // 4) 往回 Seek 到那个位置，必须能透明重拉且字节 100% 一致
    const backTo = Math.min(midFrom + 3 * 1024 * 1024, TOTAL);
    const got = playRange(cache, midFrom, backTo);
    expect(sha256(got)).toBe(sha256(FILE.subarray(midFrom, backTo)));
    expect(cache.stats().refetchedChunks, '应该发生过"淘汰后重拉"').toBeGreaterThan(0);

    // 5) 重拉之后依然不超上限
    expect(cache.sessionBytes()).toBeLessThanOrEqual(MAX_CACHE + CACHE_OVERSHOOT_TOLERANCE_BYTES);

    await cache.dispose();
  });

  it('大幅前后跳（模拟拖进度条 6 次）：不报错且字节全对', async () => {
    const dir = join(root, 'jump');
    const cache = new RollingCache({ dir, maxBytes: MAX_CACHE, totalBytes: TOTAL });

    const spots = [0, 36, 4, 20, 39, 2];   // MB
    for (const mb of spots) {
      const from = mb * 1024 * 1024;
      const to = Math.min(from + 2 * 1024 * 1024, TOTAL);
      const got = playRange(cache, from, to);
      expect(sha256(got), `在 ${mb}MB 处读取不一致`).toBe(sha256(FILE.subarray(from, to)));
      // 每次跳完峰值都不该爆
      expect(cache.sessionBytes()).toBeLessThanOrEqual(MAX_CACHE + CACHE_OVERSHOOT_TOLERANCE_BYTES);
    }

    await cache.dispose();
  });

  it('绝不淘汰播放点之后的块（防"刚读就被删"）', async () => {
    const dir = join(root, 'nofuture');
    const cache = new RollingCache({ dir, maxBytes: MAX_CACHE, totalBytes: TOTAL });

    // 先把播放点定在中段（16MB），并读一小段
    playRange(cache, 16 * 1024 * 1024, 20 * 1024 * 1024);
    cache.setPlayhead(16 * 1024 * 1024);

    /**
     * 现在**往播放点之后**写大量块（模拟"预读已经跑到很后面"）。
     * 这些块 start >= playhead，即使爆上限也**一块都不许删**
     * —— 它们马上要被消费，删了立刻又要重下，等于自毁。
     */
    const futureIdx: number[] = [];
    for (let i = 5; i <= 7; i++) {          // 20MB / 24MB / 28MB，都在 16MB 之后
      const s = i * CACHE_CHUNK_BYTES;
      if (s >= TOTAL) break;
      cache.writeChunk(i, FILE.subarray(s, Math.min(s + CACHE_CHUNK_BYTES, TOTAL)));
      futureIdx.push(i);
    }

    const snap = cache.snapshot();
    const present = new Set(snap.map((c) => c.index));
    for (const i of futureIdx) {
      expect(present.has(i), `播放点之后的块 ${i} 不该被淘汰`).toBe(true);
    }
    // 反过来：播放点**之前**的块可以被淘汰（说明淘汰确实在工作）
    const beforeChunks = snap.filter((c) => c.start < 16 * 1024 * 1024 && !c.pinned);
    // 不强制要求一定有淘汰（容量够时不该瞎删），只要求"没有删除未来块"

    await cache.dispose();
  });

  it('容量吃紧时确实会淘汰播放点之前的块（淘汰真的在工作）', async () => {
    const dir = join(root, 'evict-works');
    const cache = new RollingCache({ dir, maxBytes: MAX_CACHE, totalBytes: TOTAL });

    // 中段读满（12MB 上限，读 16MB 必然触发淘汰）
    playRange(cache, 12 * 1024 * 1024, 28 * 1024 * 1024);

    // 播放点已在 28MB，前面的块可淘汰 —— 必须发生过淘汰且不超上限
    expect(cache.stats().evictedChunks).toBeGreaterThan(0);
    expect(cache.sessionBytes()).toBeLessThanOrEqual(MAX_CACHE + CACHE_OVERSHOOT_TOLERANCE_BYTES);

    await cache.dispose();
  });
});

describe('会话目录清扫（兜底断电残留）', () => {
  it('sweepOrphanSessions 只删 sess-* 目录，绝不碰别的东西', async () => {
    const sweepRoot = join(root, 'sweep');
    const { mkdirSync, writeFileSync } = await import('node:fs');
    mkdirSync(join(sweepRoot, sessionDirName('abcdef012345')), { recursive: true });
    mkdirSync(join(sweepRoot, sessionDirName('999999999999')), { recursive: true });
    // 用户自己的目录（绝不能删）
    mkdirSync(join(sweepRoot, 'my-important-folder'), { recursive: true });
    writeFileSync(join(sweepRoot, 'my-important-folder', 'a.txt'), 'keep me');

    const removed = await sweepOrphanSessions(sweepRoot);
    expect(removed).toBe(2);
    expect(existsSync(join(sweepRoot, 'my-important-folder', 'a.txt'))).toBe(true);
  });

  it('sessionDirName 只产出 sess-<hex> 形状', () => {
    const n = sessionDirName('DEADBEEF00112233');
    expect(n).toMatch(/^sess-[0-9a-f]{8,}$/);
  });

  it('removeDirForce 对不存在的目录返回 true（幂等）', async () => {
    expect(await removeDirForce(join(root, 'nope-not-here'))).toBe(true);
  });
});

describe('缓存统计口径', () => {
  it('pinnedChunks 把首尾锁定与引用锁都算进去', async () => {
    const dir = join(root, 'stats');
    const cache = new RollingCache({ dir, maxBytes: MAX_CACHE, totalBytes: TOTAL });
    playRange(cache, 0, 12 * 1024 * 1024);
    const st = cache.stats();
    expect(st.pinnedChunks).toBeGreaterThan(0);
    expect(st.chunks).toBeGreaterThan(0);
    expect(st.hitBytes).toBeGreaterThan(0);
    await cache.dispose();
  });

  it('写进去的块能从磁盘原样读回（原子替换没坏数据）', async () => {
    const dir = join(root, 'roundtrip');
    const cache = new RollingCache({ dir, maxBytes: MAX_CACHE, totalBytes: TOTAL });
    const idx = 3;
    const s = idx * CACHE_CHUNK_BYTES;
    cache.writeChunk(idx, FILE.subarray(s, s + CACHE_CHUNK_BYTES));
    const back = cache.readLocal(s, CACHE_CHUNK_BYTES);
    expect(sha256(back)).toBe(sha256(FILE.subarray(s, s + CACHE_CHUNK_BYTES)));
    // 磁盘上确实有文件，且大小正确
    const p = join(dir, `chunk-${String(idx).padStart(6, '0')}.bin`);
    expect(existsSync(p)).toBe(true);
    expect(readFileSync(p).length).toBe(CACHE_CHUNK_BYTES);
    await cache.dispose();
  });
});
