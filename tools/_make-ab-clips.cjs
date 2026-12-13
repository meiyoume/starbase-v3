'use strict';
/**
 * 生成 MVTools A/B 用的 24fps 测试片（1080p / 4K）。
 *   node tools/_make-ab-clips.cjs
 *
 * 为什么要 24fps：补帧的意义就是 24→48/60；30fps 源会被 `_ratio` 算成别的倍率，
 * 和真机看电影的场景不一致。
 * 为什么画面要动：静止画面流场全零，FlowFPS/BlockFPS 差异被抹平，测不出真差别。
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const FF = path.join(ROOT, 'tools', '_ff', 'ffmpeg.exe');
const OUT_DIR = path.join(ROOT, 'tmp', 'ab');

const JOBS = [
  { name: 'ab-1080p24.mp4', w: 1920, h: 1080, sec: 30 },
  { name: 'ab-4k24.mp4', w: 3840, h: 2160, sec: 20 },
];

if (!fs.existsSync(FF)) { console.error('找不到 ffmpeg: ' + FF); process.exit(1); }
fs.mkdirSync(OUT_DIR, { recursive: true });

for (const j of JOBS) {
  const out = path.join(OUT_DIR, j.name);
  if (fs.existsSync(out) && fs.statSync(out).size > 1024 * 1024) {
    console.log(`已存在 ${j.name} (${(fs.statSync(out).size / 1048576).toFixed(1)}MB)`);
    continue;
  }
  // 平移渐变 + 旋转色块：足够多的运动矢量，但码率不高（补帧测的是计算量不是解码）
  const args = [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i',
    `gradients=s=${j.w}x${j.h}:c0=0x1e3a8a:c1=0xf59e0b:c2=0x10b981:c3=0xef4444:d=${j.sec}:speed=0.05`,
    '-f', 'lavfi', '-i', `color=c=0xffffff:s=${Math.round(j.w / 6)}x${Math.round(j.h / 6)}:d=${j.sec}`,
    '-filter_complex',
    `[0:v][1:v]overlay=x='(W-w)/2+${Math.round(j.w / 6)}*sin(t*0.8)':y='(H-h)/2+${Math.round(j.h / 8)}*cos(t*1.1)':shortest=1,`
    + `drawtext=text=%{pts\\:hms}:x=(w-tw)/2:y=h-${Math.round(j.h / 10)}:fontsize=${Math.round(j.h / 20)}:fontcolor=white:box=1:boxcolor=black@0.5:boxborderw=12,`
    + 'format=yuv420p',
    '-t', String(j.sec), '-r', '24',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28',
    '-g', '48',
    out,
  ];
  console.log(`生成 ${j.name} (${j.w}x${j.h} @24fps ${j.sec}s)…`);
  const r = spawnSync(FF, args, { encoding: 'utf8', timeout: 600000 });
  if (r.status !== 0) {
    console.error('ffmpeg 失败: ' + (r.stderr || '').slice(-1500));
    process.exit(1);
  }
  console.log(`  → ${(fs.statSync(out).size / 1048576).toFixed(1)}MB`);
}
console.log('完成：' + OUT_DIR);
