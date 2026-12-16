/**
 * **4K 10-bit / 1080P 16 秒稳态流畅度探针**（v4.2.5）。
 *
 * 判据（用户硬标准）：
 *   · `realFps >= 46.5`（= estimated-vf-fps 在 16 秒窗口内的均值）
 *   · 稳态新增丢帧 `<= 2`
 *   · `playedSec / wallSec >= 0.96`（不拖慢画面）
 *
 * 环境变量：CLIP / FPS / SRC_FPS / SECONDS（总时长，默认 34）/ GPU_ID / FLOW_UHD ...
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const VS = path.join(ROOT, 'assets', 'vs');
const MPV = path.join(ROOT, 'assets', 'mpv', 'mpv.exe');
const CLIP = path.resolve(ROOT, process.env.CLIP || 'tmp/src4k10b.mp4');
const FPS = Number(process.env.FPS || 48);
const SRC_FPS = Number(process.env.SRC_FPS || 24);
const SECONDS = Number(process.env.SECONDS || 34);
const GPU_ID = process.env.GPU_ID === undefined ? '1' : process.env.GPU_ID;
const GPU_THREAD = process.env.GPU_THREAD || '';
const FLOW = process.env.FLOW || '';

const pyDir = path.join(VS, 'python');
const env = {
  ...process.env,
  PATH: [path.join(pyDir, 'Lib', 'site-packages', 'vapoursynth'), pyDir, VS, process.env.PATH || ''].join(';'),
  PYTHONHOME: pyDir,
  PYTHONPATH: [path.join(pyDir, 'Lib'), path.join(pyDir, 'Lib', 'site-packages')].join(';'),
  STARBASE_RIFE_DEBUG: '1',
  STARBASE_RIFE_GPU_ID: GPU_ID,
};
if (GPU_THREAD) env.STARBASE_RIFE_GPU_THREAD = GPU_THREAD;
if (process.env.UHD) env.STARBASE_RIFE_UHD = process.env.UHD;
if (FLOW) env.STARBASE_RIFE_FLOW_W = FLOW;
if (process.env.DOWN) env.STARBASE_RIFE_DOWN = process.env.DOWN;

fs.writeFileSync(path.join(VS, 'rife-config.json'),
  JSON.stringify({ fps: FPS, srcFps: SRC_FPS, gpuId: Number(GPU_ID) }), 'utf8');
try { fs.rmSync(path.join(VS, 'rife-debug.log'), { force: true }); } catch { /* */ }

const args = [
  '--no-config', '--vo=gpu-next', '--gpu-context=d3d11',
  '--hwdec=d3d11va-copy', '--scale=spline36', '--cscale=spline36', '--dscale=spline36',
  '--geometry=-3200-3200', '--no-osc', '--no-border',
  '--window-minimized=yes', '--video-sync=audio', '--cache=yes', '--cache-pause=yes', '--cache-pause-wait=1.5',
  '--demuxer-max-bytes=256MiB', '--demuxer-readahead-secs=30', '--hwdec-extra-frames=6',
  '--term-status-msg=STAT ${estimated-vf-fps} ${frame-drop-count} ${=playback-time}',
  '--vf=vapoursynth=starbase_rife.vpy',
  CLIP,
];
const proc = spawn(MPV, args, { cwd: VS, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
const samples = []; const errs = [];
const handle = (text) => {
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('STAT ')) {
      const [f, d, t] = line.slice(5).split(/\s+/).map(Number);
      if ([f, d, t].every(Number.isFinite)) samples.push({ f, d, t, wall: Date.now() });
    } else if (/vapour|rife|error|fail/i.test(line)) errs.push(line);
  }
};
for (const [stream, setBuf] of [[proc.stdout, 'o'], [proc.stderr, 'e']]) {
  let buf = '';
  stream.on('data', (b) => {
    buf += b;
    const i = buf.lastIndexOf('\n');
    if (i < 0) return;
    handle(buf.slice(0, i));
    buf = buf.slice(i + 1);
  });
  void setBuf;
}

setTimeout(() => {
  try { proc.kill(); } catch { /* */ }
  const last = samples[samples.length - 1] || {};
  const lastT = Number(last.t) || 0;
  /** 16 秒稳态窗口 */
  const win = samples.filter((x) => x.t >= lastT - 16);
  const ok = win.length >= 8;
  const fpsAvg = ok ? win.reduce((a, x) => a + x.f, 0) / win.length : NaN;
  const drops = ok ? win[win.length - 1].d - win[0].d : NaN;
  const playedDelta = ok ? win[win.length - 1].t - win[0].t : NaN;
  const wallDelta = ok ? (win[win.length - 1].wall - win[0].wall) / 1000 : NaN;
  const rate = ok && wallDelta > 0 ? playedDelta / wallDelta : NaN;
  const pass = ok && fpsAvg >= 46.5 && drops <= 2 && rate >= 0.96;
  console.log(JSON.stringify({
    clip: path.basename(CLIP), fps: FPS, gpuId: Number(GPU_ID),
    gpuThread: GPU_THREAD || '3', flow: FLOW || 'auto', uhd: process.env.UHD || 'auto', down: process.env.DOWN || 'auto',
    fpsAvg: Number.isFinite(fpsAvg) ? Math.round(fpsAvg * 10) / 10 : null,
    drops16s: Number.isFinite(drops) ? drops : null,
    playedRate: Number.isFinite(rate) ? Math.round(rate * 1000) / 1000 : null,
    playedSec: lastT, samples: samples.length,
    pass, errors: errs.slice(-3),
  }, null, 2));
  process.exit(pass ? 0 : 1);
}, Math.max(20, SECONDS) * 1000);
