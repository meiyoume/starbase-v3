/**
 * RIFE CLI 参数矩阵探针（v4.0.2，静默：窗口最小化 + 无音频）。
 *
 * 用法（环境变量）：
 *   CLIP=tmp/src1080p.mp4 FPS=48 VF=":buffered-frames=8:concurrent-frames=4" \
 *   GPU_THREAD=2 UHD=0 SECONDS=25 node tools/_rife-matrix.cjs
 *
 * 输出：最后一秒的 estimated-vf-fps、原片帧率、累计丢帧，
 * 以及**最后 10 秒**的丢帧增量（稳态吞吐判据）。
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const VS = path.join(ROOT, 'assets', 'vs');
const MPV = path.join(ROOT, 'assets', 'mpv', 'mpv.exe');
const CLIP = process.env.CLIP ? path.resolve(ROOT, process.env.CLIP) : path.join(ROOT, 'tmp', 'src1080p.mp4');
const FPS = Number(process.env.FPS || 48);
const SRC_FPS = Number(process.env.SRC_FPS || 24);
const SECONDS = Number(process.env.SECONDS || 25);
const VF_EXTRA = process.env.VF || '';
const SCRIPT = process.env.SCRIPT || 'starbase_rife.vpy';
const GPU_THREAD = process.env.GPU_THREAD || '';
const UHD = process.env.UHD || '';

if (!fs.existsSync(CLIP)) { console.error('缺少片源 ' + CLIP); process.exit(2); }

const pyDir = path.join(VS, 'python');
const env = {
  ...process.env,
  PATH: [path.join(pyDir, 'Lib', 'site-packages', 'vapoursynth'), pyDir, VS, process.env.PATH || ''].join(';'),
  PYTHONHOME: pyDir,
  PYTHONPATH: [path.join(pyDir, 'Lib'), path.join(pyDir, 'Lib', 'site-packages')].join(';'),
  STARBASE_RIFE_DEBUG: '1',
};
if (GPU_THREAD) env.STARBASE_RIFE_GPU_THREAD = GPU_THREAD;
if (UHD) env.STARBASE_RIFE_UHD = UHD;

fs.writeFileSync(path.join(VS, 'rife-config.json'), JSON.stringify({ fps: FPS, srcFps: SRC_FPS }), 'utf8');
try { fs.rmSync(path.join(VS, 'rife-debug.log'), { force: true }); } catch { /* */ }

const args = [
  '--no-config', '--vo=gpu-next', '--gpu-context=d3d11',
  /**
   * **不能 `--window-minimized`**：最小化时 gpu-next 不呈现，mpv 会把每一帧
   * 都当"来不及显示"记进 `frame-drop-count`，测出来的数是假的。
   * 摆到屏幕外（-3200）照样真渲染，鼠标/焦点零打扰。
   */
  '--geometry=-3200-3200',
  '--no-audio', '--no-osc', '--no-border',
  '--term-status-msg=STAT ${estimated-vf-fps} | ${container-fps} | ${frame-drop-count} | ${playback-time}',
  `--vf=vapoursynth=${SCRIPT}${VF_EXTRA}`,
  CLIP,
];

const proc = spawn(MPV, args, { cwd: VS, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
const samples = [];
const errs = [];
const handle = (text) => {
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('STAT ')) {
      if (process.env.RAW === '1' && samples.length < 4) console.log('RAW: ' + line);
      const [f, s, d, t] = line.slice(5).split('|').map((x) => Number(x.trim()));
      if ([f, s, d].every((n) => Number.isFinite(n))) samples.push({ f, s, d, t });
    } else if (/vapour|rife|error|fail|not found|invalid|unknown/i.test(line)) {
      errs.push(line);
    }
  }
};
/** 流是分块来的：只处理完整行，避免半行被当成坏样本 */
let bufO = '';
proc.stdout.on('data', (b) => {
  bufO += b;
  const i = bufO.lastIndexOf('\n');
  if (i < 0) return;
  handle(bufO.slice(0, i));
  bufO = bufO.slice(i + 1);
});
let bufE = '';
proc.stderr.on('data', (b) => {
  bufE += b;
  const i = bufE.lastIndexOf('\n');
  if (i < 0) return;
  handle(bufE.slice(0, i));
  bufE = bufE.slice(i + 1);
});

setTimeout(() => {
  try { proc.kill(); } catch { /* */ }
  const last = samples[samples.length - 1] || {};
  /** 最后 10 秒的丢帧增量（只看已播到 t-10 之后且有真实时间戳的样本） */
  const lastT = Number(last.t) || 0;
  const from = samples.filter((x) => Number(x.t) >= lastT - 10);
  const dropDelta = from.length >= 2 ? from[from.length - 1].d - from[0].d : NaN;
  const dbg = (() => { try { return fs.readFileSync(path.join(VS, 'rife-debug.log'), 'utf8').trim(); } catch { return ''; } })();
  console.log(JSON.stringify({
    clip: path.basename(CLIP), fps: FPS, vf: VF_EXTRA, gpuThread: GPU_THREAD || '2', uhd: UHD || 'auto',
    outFps: last.f, srcFps: last.s, drops: last.d, playedSec: last.t,
    steady10sDrops: dropDelta, samples: samples.length,
    script: dbg, errors: errs.slice(-4),
  }, null, 2));
  process.exit(rrOk(last, dropDelta) ? 0 : 1);
}, Math.max(8, SECONDS) * 1000);

function rrOk(last, dropDelta) {
  return Number.isFinite(last.f) && last.f >= FPS - 2 && Number.isFinite(dropDelta) && dropDelta <= 8;
}
