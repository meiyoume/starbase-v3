'use strict';
/**
 * 生成一段**够大**的彩色测试视频（阶段 2 真机验收用，严格离线）。
 *
 *   node tools/_make-testvideo-big.cjs
 *
 * 为什么阶段 2 需要单独一段大的：
 *   · 阶段 1 的 12s/590KB 视频只占 **1 个 4MB 缓存块** ——
 *     seek 永远命中缓存，上游并发、直链续签、多块 Range 这些**一条都测不到**；
 *   · 验收要证明"1~2 路低并发边下边看"，就必须让 mpv 真的反复向本地流代理要新块。
 *
 * 目标：≥ 16MB（= 至少 4 个 4MB 块），画面持续变化（能证明在解码而不是显示静态图）。
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const FF = path.join(ROOT, 'tools', '_ff', 'ffmpeg.exe');
const OUT = path.join(ROOT, 'shots', 'testvideo-big.mp4');
const MIN_BYTES = 16 * 1024 * 1024;

if (!fs.existsSync(FF)) { console.error('找不到 ffmpeg: ' + FF); process.exit(1); }
fs.mkdirSync(path.dirname(OUT), { recursive: true });

if (fs.existsSync(OUT)) {
  const st = fs.statSync(OUT);
  if (st.size >= MIN_BYTES) { console.log('已存在 ' + OUT + '  (' + (st.size / 1048576).toFixed(1) + ' MB)'); process.exit(0); }
}

// 60s / 1280x720 / 目标 ~2.6Mbps → 约 19MB
const args = [
  '-y', '-v', 'error',
  '-f', 'lavfi', '-i',
  'gradients=s=1280x720:c0=0x1e3a8a:c1=0xf59e0b:c2=0x10b981:c3=0xef4444:x0=0:y0=0:x1=1280:y1=720:d=60:speed=0.06',
  '-f', 'lavfi', '-i', 'color=c=0xffffff:s=220x220:d=60',
  '-filter_complex',
  '[0:v][1:v]overlay=x=520+400*sin(t*0.9):y=250+190*cos(t*1.2):shortest=1,'
  + 'drawtext=text=%{pts\\:hms}:x=(w-tw)/2:y=h-100:fontsize=58:fontcolor=white:box=1:boxcolor=black@0.55:boxborderw=16,'
  + 'format=yuv420p',
  '-t', '60', '-r', '30',
  '-c:v', 'libx264', '-preset', 'veryfast', '-b:v', '2600k', '-maxrate', '3000k', '-bufsize', '5200k',
  '-g', '60',
  OUT,
];

const r = spawnSync(FF, args, { encoding: 'utf8', timeout: 300000 });
if (r.status !== 0) {
  console.error('ffmpeg 失败 (' + r.status + '):');
  console.error((r.stderr || '').slice(-2000));
  process.exit(1);
}
const st = fs.statSync(OUT);
const mb = st.size / 1048576;
console.log(`生成 ${OUT}  ${mb.toFixed(1)} MB（${Math.ceil(st.size / (4 * 1024 * 1024))} 个 4MB 块）`);
if (st.size < MIN_BYTES) {
  console.error('⚠ 生成的视频小于 16MB，阶段 2 验收会测不到多块 Range，请调高码率重跑');
  process.exit(1);
}
