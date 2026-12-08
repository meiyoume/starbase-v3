'use strict';
/** 诊断滚动缓存的淘汰逻辑 */
const path = require('node:path');
const { mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const ROOT = path.join(__dirname, '..');
const {
  RollingCache,
} = require(path.join(ROOT, 'dist', 'main', 'quark', 'cache-manager.js'));
const { CACHE_CHUNK_BYTES } = require(path.join(ROOT, 'dist', 'shared', 'constants.js'));

const TOTAL = 40 * 1024 * 1024;
const MAX = 12 * 1024 * 1024;
const FILE = Buffer.alloc(TOTAL, 0xab);

(async () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'sbx-dbg-')), 's');
  const c = new RollingCache({ dir, maxBytes: MAX, totalBytes: TOTAL, log: (m) => console.log('  [log]', m) });
  console.log('chunk =', CACHE_CHUNK_BYTES, 'totalChunks =', Math.ceil(TOTAL / CACHE_CHUNK_BYTES));

  function play(from, to) {
    let pos = from;
    while (pos < to) {
      c.setPlayhead(pos);
      const avail = c.availableFrom(pos);
      if (avail > 0) {
        const want = Math.min(avail, to - pos);
        const b = c.readLocal(pos, want);
        pos += b.length;
        continue;
      }
      const idx = Math.floor(pos / CACHE_CHUNK_BYTES);
      const s = idx * CACHE_CHUNK_BYTES;
      const e = Math.min(s + CACHE_CHUNK_BYTES, TOTAL);
      c.writeChunk(idx, FILE.subarray(s, e));
    }
  }

  console.log('\n--- 读中段 16-24MB ---');
  play(16 * 1024 * 1024, 24 * 1024 * 1024);
  console.log('  bytes =', c.sessionBytes(), 'chunks =', c.snapshot().map(x => x.index).join(','));

  console.log('\n--- 读后段 30-40MB ---');
  play(30 * 1024 * 1024, 40 * 1024 * 1024);
  const sn = c.snapshot();
  console.log('  bytes =', c.sessionBytes());
  console.log('  chunks =', sn.map(x => `${x.index}${x.pinned ? 'p' : ''}`).join(','));
  console.log('  stats =', JSON.stringify(c.stats()));

  await c.dispose();
  process.exit(0);
})();
