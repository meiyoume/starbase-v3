/**
 * RIFE CLI 参数矩阵探针（v4.2.4）。
 *
 * 两种口径：
 *
 * ① **播放口径**（默认）：离屏 `-3200-3200` 真渲染 25~35 秒，取最后 10 秒的
 *    丢帧增量（`steady10sDrops`）。这是"用户实际看到的流畅度"。
 *
 * ② **吞吐口径**（`BENCH=1`）：`--untimed --vo=null --frames=N`，量跑完 N 帧
 *    的墙钟时间 → `benchFps`。这是"管线纯吞吐"，不受显示时钟/起播缓冲
 *    抖动影响（`frame-drop-count` 在起播阶段会一次性暴涨，同一组参数
 *    两次能差 300 帧 —— 不能单独当判据）。
 *
 * 用法（环境变量）：
 *   CLIP=tmp/src1080p.mp4 FPS=48 VF=":buffered-frames=8:concurrent-frames=4" \
 *   UHD=1 node tools/_rife-matrix.cjs
 *
 *   BENCH=1 BENCH_FRAMES=720 CLIP=tmp/src1080p.mp4 FPS=48 \
 *   STARBASE_RIFE_FLOW_W=1440 UHD=1 node tools/_rife-matrix.cjs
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
const BENCH = process.env.BENCH === '1';
const BENCH_FRAMES = Math.max(48, Number(process.env.BENCH_FRAMES || 720));
/**
 * **Vulkan 设备下标**（v4.2.5）：不写就落 -1 = ncnn 默认 device 0 = 核显。
 * 之前所有"实测表"都是这么跑出来的 —— 上限 1440 其实是核显的上限。
 */
const GPU_ID = process.env.GPU_ID === undefined ? '' : process.env.GPU_ID;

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
if (GPU_ID !== '') env.STARBASE_RIFE_GPU_ID = GPU_ID;

fs.writeFileSync(path.join(VS, 'rife-config.json'), JSON.stringify({
  fps: FPS, srcFps: SRC_FPS, ...(GPU_ID !== '' ? { gpuId: Number(GPU_ID) } : {}),
}), 'utf8');
try { fs.rmSync(path.join(VS, 'rife-debug.log'), { force: true }); } catch { /* */ }

const args = BENCH
  ? [
    /**
     * **吞吐口径**（mpv 官方推荐的 benchmark 组合）：
     * `--untimed` 不等显示时钟、`--vo=null` 不走真实的窗口合成，
     * 跑够 `--frames=N` 就退出 → 墙钟时间直接反映"管线每秒能产多少帧"。
     * 这也是唯一不受 gpu-next 起播缓冲抖动影响的判据。
     */
    '--no-config', '--vo=null', '--untimed', '--no-audio', '--no-osc', '--no-border',
    `--frames=${BENCH_FRAMES}`,
    `--vf=vapoursynth=${SCRIPT}${VF_EXTRA}`,
    CLIP,
  ]
  : [
    '--no-config', '--vo=gpu-next', '--gpu-context=d3d11',
    /**
     * **真实播放链**（v4.2.5）：与 app 内 fx 生效时同一条路径 ——
     * d3d11va-copy 硬解 + spline36 GPU 放大，否则测出来的数不代表用户体感。
     * `NOHWDEC=1` 可关掉硬解做 A/B。
     */
    ...(process.env.NOHWDEC === '1' ? [] : ['--hwdec=d3d11va-copy']),
    '--scale=spline36', '--cscale=spline36', '--dscale=spline36',
    /**
     * **不能 `--window-minimized`**：最小化时 gpu-next 不呈现，mpv 会把每一帧
     * 都当"来不及显示"记进 `frame-drop-count`，测出来的数是假的。
     * 摆到屏幕外（-3200）照样真渲染，鼠标/焦点零打扰。
     */
    '--geometry=-3200-3200',
    '--no-audio', '--no-osc', '--no-border',
    /**
     * `${=playback-time}` 的 `=` 前缀取**原始数值**。
     * 旧写法 `${playback-time}` 输出 `00:00:12`，`Number()` 得到 NaN →
     * `steady10sDrops` 永远是 null，"10 秒稳态丢帧 ≤3"这条判据等于没测（v4.2.4 修）。
     */
    '--term-status-msg=STAT ${estimated-vf-fps} | ${container-fps} | ${frame-drop-count} | ${=playback-time}',
    `--vf=vapoursynth=${SCRIPT}${VF_EXTRA}`,
    CLIP,
  ];

const benchStart = Date.now();
const proc = spawn(MPV, args, { cwd: VS, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
const samples = [];
const errs = [];
/** `mm:ss(.frac)` / `hh:mm:ss` → 秒；已是数字则直接用（`${=playback-time}` 就是数字） */
const toSec = (raw) => {
  const s = String(raw || '').trim();
  if (!s) return NaN;
  if (/^[0-9]+(\.[0-9]+)?$/.test(s)) return Number(s);
  const p = s.split(':').map((x) => Number(x));
  if (p.some((n) => !Number.isFinite(n))) return NaN;
  return p.reduce((acc, n) => acc * 60 + n, 0);
};
const handle = (text) => {
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('STAT ')) {
      if (process.env.RAW === '1' && samples.length < 4) console.log('RAW: ' + line);
      const [f, s, d, t] = line.slice(5).split('|').map((x) => x.trim());
      const rec = { f: Number(f), s: Number(s), d: Number(d), t: toSec(t), wall: Date.now() };
      if ([rec.f, rec.s, rec.d].every((n) => Number.isFinite(n))) samples.push(rec);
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

const dbg = () => {
  try { return fs.readFileSync(path.join(VS, 'rife-debug.log'), 'utf8').trim(); } catch { return ''; }
};

/* ---------------- ② 吞吐口径 ---------------- */
if (BENCH) {
  const hardCap = setTimeout(() => { try { proc.kill(); } catch { /* */ } }, 180000);
  proc.on('exit', (code) => {
    clearTimeout(hardCap);
    const wallSec = (Date.now() - benchStart) / 1000;
    /**
     * 墙钟里包含 mpv 起播 + VS 脚本初始化（~1.2s）。扣掉固定开销后
     * 才是稳态吞吐；扣完仍小于 0 就按不扣算，避免小 N 时算出天文数字。
     */
    const OVERHEAD = Number(process.env.BENCH_OVERHEAD || 1.2);
    const eff = Math.max(0.5, wallSec - OVERHEAD);
    const benchFps = Math.round((BENCH_FRAMES / eff) * 10) / 10;
    console.log(JSON.stringify({
      mode: 'bench', clip: path.basename(CLIP), fps: FPS, vf: VF_EXTRA, uhd: UHD || 'auto',
      frames: BENCH_FRAMES, wallSec: Math.round(wallSec * 100) / 100,
      benchFps, exitCode: code, script: dbg(), errors: errs.slice(-4),
    }, null, 2));
    process.exit(Number.isFinite(benchFps) && benchFps >= FPS - 1.5 ? 0 : 1);
  });
} else {
  /* ---------------- ① 播放口径 ---------------- */
  setTimeout(() => {
    try { proc.kill(); } catch { /* */ }
    const last = samples[samples.length - 1] || {};
    /** 最后 10 秒的丢帧增量（只看已播到 t-10 之后且有真实时间戳的样本） */
    const lastT = Number(last.t) || 0;
    const from = samples.filter((x) => Number(x.t) >= lastT - 10);
    const dropDelta = from.length >= 2 ? from[from.length - 1].d - from[0].d : NaN;
    console.log(JSON.stringify({
      mode: 'play', clip: path.basename(CLIP), fps: FPS, vf: VF_EXTRA, gpuThread: GPU_THREAD || '3',
      gpuId: GPU_ID === '' ? 'auto' : Number(GPU_ID), uhd: UHD || 'auto',
      outFps: last.f, srcFps: last.s, drops: last.d, playedSec: last.t,
      steady10sDrops: dropDelta, samples: samples.length,
      script: dbg(), errors: errs.slice(-4),
    }, null, 2));
    process.exit(playOk(last, dropDelta) ? 0 : 1);
  }, Math.max(8, SECONDS) * 1000);
}

function playOk(last, dropDelta) {
  return Number.isFinite(last.d) && Number.isFinite(dropDelta) && dropDelta <= 3;
}
