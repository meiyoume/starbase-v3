'use strict';
/**
 * 生成一张**本地彩色测试视频**给真机验收用（严格离线）。
 *
 *   node tools/_make-testvideo.cjs
 *
 * 为什么要自己生成：真机验收要断言"视频区非黑像素 > 50%"，
 * 用黑色/纯色以外的**高饱和彩色渐变 + 移动方块**最稳 —— 既保证非黑，
 * 又保证画面在动（能证明 mpv 真的在解码而不是显示一张静态图）。
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const FF = path.join(ROOT, 'tools', '_ff', 'ffmpeg.exe');
const OUT = path.join(ROOT, 'shots', 'testvideo.mp4');

if (!fs.existsSync(FF)) { console.error('找不到 ffmpeg: ' + FF); process.exit(1); }
fs.mkdirSync(path.dirname(OUT), { recursive: true });

if (fs.existsSync(OUT)) {
  const st = fs.statSync(OUT);
  if (st.size > 200_000) { console.log('已存在 ' + OUT + '  (' + (st.size / 1024).toFixed(0) + ' KB)'); process.exit(0); }
}

// 12 秒 1280x720 30fps：彩虹渐变底 + 一个绕圈的运动色块 + 大字时间码
// -pix_fmt yuv420p 保证 mpv/浏览器都能解
const args = [
  '-y', '-v', 'error',
  '-f', 'lavfi', '-i', 'gradients=s=1280x720:c0=0x1e3a8a:c1=0xf59e0b:c2=0x10b981:c3=0xef4444:x0=0:y0=0:x1=1280:y1=720:d=12:speed=0.12',
  '-f', 'lavfi', '-i', 'color=c=0xffffff:s=180x180:d=12',
  '-filter_complex',
  '[0:v][1:v]overlay=x=550+420*sin(t*1.1):y=270+200*cos(t*1.4):shortest=1,'
  + 'drawtext=text=%{pts\\:hms}:x=(w-tw)/2:y=h-90:fontsize=54:fontcolor=white:box=1:boxcolor=black@0.55:boxborderw=14,'
  + 'format=yuv420p',
  '-t', '12', '-r', '30', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26',
  OUT,
];

const r = spawnSync(FF, args, { encoding: 'utf8', timeout: 180000 });
if (r.status !== 0) {
  console.error('ffmpeg 失败 (' + r.status + '):');
  console.error((r.stderr || '').slice(-2000));
  process.exit(1);
}
const st = fs.statSync(OUT);
console.log(`生成 ${OUT}  ${(st.size / 1024).toFixed(0)} KB`);
