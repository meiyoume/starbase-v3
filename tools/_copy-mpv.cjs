'use strict';
/** 把 ../starbase-pc/assets/mpv 复制到 ./assets/mpv（只读源，绝不改源） */
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const SRC = path.resolve(__dirname, '..', '..', 'starbase-pc', 'assets', 'mpv');
const DST = path.resolve(__dirname, '..', 'assets', 'mpv');

if (!fs.existsSync(SRC)) { console.error('源不存在: ' + SRC); process.exit(1); }
fs.mkdirSync(DST, { recursive: true });

const r = spawnSync('robocopy', [SRC, DST, '/E', '/COPY:DAT', '/R:1', '/W:1', '/NFL', '/NDL', '/NJH', '/NJS'], {
  encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
});
console.log('robocopy exit=' + r.status + '（0~7 成功）');

let n = 0, sz = 0;
const w = (d) => {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const q = path.join(d, e.name);
    if (e.isDirectory()) w(q); else { n++; sz += fs.statSync(q).size; }
  }
};
w(DST);
console.log(`目标 ${n} 文件 / ${(sz / 1048576).toFixed(1)} MB`);
