'use strict';
/** 深挖：为什么 evictIfNeeded 没触发 / 没找到 victim */
const path = require('node:path');
const { mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const ROOT = path.join(__dirname, '..');
const { RollingCache } = require(path.join(ROOT, 'dist', 'main', 'quark', 'cache-manager.js'));
const { CACHE_CHUNK_BYTES } = require(path.join(ROOT, 'dist', 'shared', 'constants.js'));

const TOTAL = 40 * 1024 * 1024;
const MAX = 12 * 1024 * 1024;
const FILE = Buffer.alloc(TOTAL, 0xab);

(async () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'sbx-d2-')), 's');
  const c = new RollingCache({ dir, maxBytes: MAX, totalBytes: TOTAL });
  console.log('maxBytes 内部值:', MAX);

  // 直接手写块 4,5（模拟中段）
  for (const i of [4, 5]) {
    const s = i * CACHE_CHUNK_BYTES;
    c.writeChunk(i, FILE.subarray(s, s + CACHE_CHUNK_BYTES));
  }
  console.log('写完 4,5:', c.sessionBytes(), 'bytes, chunks=', c.snapshot().map(x => `${x.index}(refs=${x.refs},pin=${x.pinned})`).join(','));

  // 把 playhead 移到 30MB（后段）
  c.setPlayhead(30 * 1024 * 1024);
  console.log('setPlayhead(30MB) 后:', c.snapshot().map(x => `${x.index}(refs=${x.refs})`).join(','));

  // 现在写块 7,8,9 —— 每个 4MB，总共会到 20MB > 14MB
  for (const i of [7, 8, 9]) {
    const s = i * CACHE_CHUNK_BYTES;
    c.writeChunk(i, FILE.subarray(s, Math.min(s + CACHE_CHUNK_BYTES, TOTAL)));
    console.log(`写 chunk ${i} 后: bytes=${c.sessionBytes()} chunks=${c.snapshot().map(x => `${x.index}(refs=${x.refs},pin=${x.pinned})`).join(',')} evicted=${c.stats().evictedChunks}`);
  }

  await c.dispose();
  process.exit(0);
})();
