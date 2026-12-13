'use strict';
/**
 * 生成 `verify:silent` 的主测试片（离线）。
 *
 *   node tools/_make-silent-clips.cjs
 *
 * 规格（与 `tools/verify-silent.cjs` 第 207-210 行对应）：
 *   · tmp/src1080p.mp4 —— 1920x1080 @24fps，长片（整套观测窗口要跑十几分钟）
 *   · tmp/src4k.mp4    —— 3840x2160 @24fps，短片（只验 4K 补帧）
 *
 * ⚠ **不要一次性让 lavfi 合成 15 分钟**（实测教训）。
 *   `gradients` / `testsrc2` 在 1080P × 900s 下会让 ffmpeg 在内存里攒几十秒
 *   才落第一个字节，看起来像"卡死"（700MB 内存 + 输出 0 字节十几分钟）。
 *   正确做法：先合成 **60 秒**种子片（几秒出完），再用
 *   `-stream_loop N -c copy` 无损拼接 —— 这一步是纯容器层复制，秒级完成，
 *   且补帧关心的是"每帧都有运动"，循环接缝完全不影响测量。
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const FF = path.join(ROOT, 'tools', '_ff', 'ffmpeg.exe');
const TMP = path.join(ROOT, 'tmp');
const SEED_SEC = 60;

const JOBS = [
  { name: 'src1080p.mp4', w: 1920, h: 1080, sec: 900, crf: 42 },
  { name: 'src4k.mp4', w: 3840, h: 2160, sec: 300, crf: 46 },
];

if (!fs.existsSync(FF)) { console.error('找不到 ffmpeg: ' + FF); process.exit(1); }
fs.mkdirSync(TMP, { recursive: true });

function run(args, timeout = 600000) {
  const r = spawnSync(FF, args, { encoding: 'utf8', timeout });
  if (r.status !== 0) {
    console.error('ffmpeg 失败: ' + (r.stderr || '').slice(-1500));
    process.exit(1);
  }
}

for (const j of JOBS) {
  const out = path.join(TMP, j.name);
  if (fs.existsSync(out) && fs.statSync(out).size > 2 * 1024 * 1024) {
    console.log(`已存在 ${j.name} (${(fs.statSync(out).size / 1048576).toFixed(0)}MB)`);
    continue;
  }
  const seed = path.join(TMP, `.seed-${j.w}.mp4`);
  console.log(`① 合成 ${SEED_SEC}s 种子片 ${j.w}x${j.h}…`);
  run([
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', `testsrc2=s=${j.w}x${j.h}:r=24:d=${SEED_SEC}`,
    '-vf', 'hue=H=2*PI*t/20:s=1.15,format=yuv420p',
    '-t', String(SEED_SEC), '-r', '24',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', String(j.crf), '-g', '48',
    seed,
  ]);
  console.log(`  种子 ${(fs.statSync(seed).size / 1048576).toFixed(1)}MB`);

  /** `-stream_loop N` = 再重复 N 次（不含原始那份）→ 循环次数 = ceil(sec/SEED)-1 */
  const loops = Math.max(0, Math.ceil(j.sec / SEED_SEC) - 1);
  console.log(`② 循环拼接 ×${loops + 1} → ${j.sec}s…`);
  run([
    '-y', '-v', 'error',
    '-stream_loop', String(loops),
    '-i', seed,
    '-t', String(j.sec),
    '-c', 'copy',
    out,
  ], 300000);
  console.log(`  → ${j.name} ${(fs.statSync(out).size / 1048576).toFixed(0)}MB`);
  try { fs.unlinkSync(seed); } catch { /* */ }
}
console.log('完成');
