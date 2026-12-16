'use strict';
/**
 * **6 模型同台实测**（v4.2.6）：真实渲染链（gpu-next/d3d11/d3d11va-copy/spline36/gpu_id=1），
 * 1080P 24fps 与 4K 10-bit HEVC 24fps 各跑 2× 48fps，6s 预热 + 10s 稳态窗口。
 *
 * 输出指标：avgFps(estimated-vf-fps 均值) / steadyDrops(frame-drop-count 增量) /
 *   playedRate(playback-time 增量 ÷ wall) / vo-delayed-frame-count 增量 /
 *   mistimed-frame-count 增量 / vsync-jitter(ms) / GPU 采样 / 截图清晰度。
 *
 * 用法：
 *   node tools/_rife-model-bench.cjs                 # 全量 6 模型 × 2 片源（自寻最高稳态流场宽）
 *   node tools/_rife-model-bench.cjs --smoke         # 每模型 5s 兼容性冒烟
 *   MODELS=v4.25,v4.6 CLIPS=1080 WIDTHS=1280 node tools/_rife-model-bench.cjs
 */
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const VS = path.join(ROOT, 'assets', 'vs');
const MPV = path.join(ROOT, 'assets', 'mpv', 'mpv.exe');
const RUN_DIR = path.join(ROOT, 'tmp', 'rife-bench-run');
const SHOT_DIR = path.join(ROOT, 'tmp', 'rife-bench-shots');
const RES_FILE = path.join(ROOT, 'tmp', 'rife-bench-results.ndjson');

const MODELS = [
  { id: 'v4.25-lite', name: 'rife-v4.25-lite_ensembleFalse', num: 70, dir: path.join(ROOT, 'tmp', 'rife-bench-models', 'rife-v4.25-lite_ensembleFalse') },
  { id: 'v4.25', name: 'rife-v4.25_ensembleFalse', num: 69, dir: path.join(ROOT, 'tmp', 'rife-bench-models', 'rife-v4.25_ensembleFalse') },
  { id: 'v4.26', name: 'rife-v4.26_ensembleFalse', num: 72, dir: path.join(ROOT, 'tmp', 'rife-bench-models', 'rife-v4.26_ensembleFalse') },
  { id: 'v4.22-lite', name: 'rife-v4.22_lite_ensembleFalse', num: 65, dir: path.join(ROOT, 'tmp', 'rife-bench-models', 'rife-v4.22_lite_ensembleFalse') },
  { id: 'v4.15-lite', name: 'rife-v4.15_lite_ensembleFalse', num: 49, dir: path.join(ROOT, 'tmp', 'rife-bench-models', 'rife-v4.15_lite_ensembleFalse') },
  { id: 'v4.6', name: 'rife-v4.6_ensembleFalse', num: 23, dir: path.join(VS, 'models', 'rife-v4.6_ensembleFalse') },
];

const CLIPS = [
  { id: '1080', file: path.join(ROOT, 'tmp', 'src1080p.mp4'), srcFps: 24 },
  { id: '4k10b', file: path.join(ROOT, 'tmp', 'src4k10b.mp4'), srcFps: 24 },
];

const ARGS = Object.fromEntries(process.argv.slice(2).map((a) => {
  const m = /^--([^=]+)(?:=(.*))?$/.exec(a);
  return m ? [m[1], m[2] === undefined ? '1' : m[2]] : [a, '1'];
}));
const SMOKE = ARGS.smoke === '1';
const WARM_MS = Number(process.env.WARM_MS || (SMOKE ? 2500 : 6000));
const WIN_MS = Number(process.env.WIN_MS || (SMOKE ? 3000 : 10000));
const WIDTHS = String(process.env.WIDTHS || '1440,1280,1152,1024').split(',').map(Number).filter((x) => x > 0);
const MODEL_FILTER = process.env.MODELS ? String(process.env.MODELS).split(',') : null;
const CLIP_FILTER = process.env.CLIPS ? String(process.env.CLIPS).split(',') : null;
const GPU_THREAD = process.env.GPU_THREAD || '3';
const SC = process.env.SC === undefined ? '' : process.env.SC;
const BUFFERED = Number(process.env.BUFFERED || 8);
const CONCURRENT = Number(process.env.CONCURRENT || 4);
const FPS = Number(process.env.FPS || 48);
const GPU_ID = '1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PY_ANALYZE = `
import sys, json
import numpy as np
from PIL import Image
im = Image.open(sys.argv[1]).convert('RGB')
a = np.asarray(im).astype(np.float32)
r, g, b = a[..., 0], a[..., 1], a[..., 2]
lum = 0.2126 * r + 0.7152 * g + 0.0722 * b
L = lum[::2, ::2]
lap = np.abs(4 * L[1:-1, 1:-1] - L[:-2, 1:-1] - L[2:, 1:-1] - L[1:-1, :-2] - L[1:-1, 2:])
gx = np.abs(np.diff(L, axis=1))[:, :-1]
gy = np.abs(np.diff(L, axis=0))[:-1, :]
green = float(((g > 100) & (g > r + 35) & (g > b + 35)).mean())
black = float((lum < 4).mean())
rowdiff = np.abs(np.diff(L, axis=0)).mean(axis=1)
print(json.dumps({
  'w': int(a.shape[1]), 'h': int(a.shape[0]),
  'sharp': round(float((gx.mean() + gy.mean()) / 2), 3),
  'lapVar': round(float(lap.var()), 3),
  'meanLuma': round(float(lum.mean()), 2),
  'greenRatio': round(green, 5),
  'blackRatio': round(black, 5),
  'worstRowJump': round(float(rowdiff.max()), 2),
  'medRowJump': round(float(np.median(rowdiff)), 2),
}))
`;

function analyzeShot(file) {
  try {
    const r = spawnSync('python', ['-I', '-c', PY_ANALYZE, file], { encoding: 'utf8', timeout: 30000, windowsHide: true });
    if (r.status !== 0) return { error: String(r.stderr || '').trim().slice(0, 200) };
    return JSON.parse(r.stdout.trim());
  } catch (e) { return { error: String(e && e.message || e) }; }
}

/** 异步 nvidia-smi 采样器（不阻塞 IPC 时间轴） */
function gpuSampler() {
  const samples = [];
  let busy = false;
  const tick = () => {
    if (busy) return;
    busy = true;
    try {
      const p = spawn('nvidia-smi', ['--query-gpu=utilization.gpu,utilization.memory,memory.used', '--format=csv,noheader,nounits'], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
      let b = '';
      p.stdout.on('data', (d) => { b += d; });
      const fin = () => {
        busy = false;
        try {
          const [gpu, mem, memUsed] = b.trim().split(',').map((x) => Number(x.trim()));
          if ([gpu, mem, memUsed].every(Number.isFinite)) samples.push({ gpu, mem, memUsed });
        } catch { /* */ }
      };
      p.on('close', fin);
      p.on('error', () => { busy = false; });
    } catch { busy = false; }
  };
  const timer = setInterval(tick, 700);
  tick();
  return { samples, stop: () => clearInterval(timer) };
}

/** 连 mpv IPC 管道（Windows 命名管道），返回 {call, close} */
function connectIpc(pipe) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(pipe);
    let buf = '';
    let id = 1;
    const pending = new Map();
    let ready = false;
    const waiters = [];
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let m; try { m = JSON.parse(line); } catch { continue; }
        if (m.request_id && pending.has(m.request_id)) {
          pending.get(m.request_id)(m);
          pending.delete(m.request_id);
        }
      }
    });
    sock.on('error', (e) => { if (!ready) reject(e); else for (const w of waiters) w(e); });
    sock.on('connect', () => {
      ready = true;
      resolve({
        call: (command, timeout = 4000) => new Promise((res, rej) => {
          const myId = id++;
          const tm = setTimeout(() => { pending.delete(myId); rej(new Error('ipc timeout ' + command[0])); }, timeout);
          pending.set(myId, (m) => { clearTimeout(tm); res(m); });
          sock.write(JSON.stringify({ command, request_id: myId }) + '\n');
        }),
        close: () => { try { sock.end(); } catch { /* */ } },
      });
    });
  });
}

async function getProp(ipc, name) {
  try {
    const r = await ipc.call(['get_property', name], 3000);
    return r && r.error === 'success' ? r.data : undefined;
  } catch { return undefined; }
}

async function runOnce({ model, clip, flow, gpuThread, sc, buffered, concurrent, warmMs, winMs, vsync = 'audio', shot = true }) {
  fs.mkdirSync(RUN_DIR, { recursive: true });
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const vpyName = `starbase_rife_${FPS}.vpy`;
  fs.copyFileSync(path.join(VS, 'starbase_rife.vpy'), path.join(RUN_DIR, vpyName));
  fs.writeFileSync(path.join(RUN_DIR, 'rife-config.json'), JSON.stringify({ fps: FPS, srcFps: clip.srcFps, gpuId: Number(GPU_ID) }), 'utf8');

  const pyDir = path.join(VS, 'python');
  const env = {
    ...process.env,
    PATH: [path.join(pyDir, 'Lib', 'site-packages', 'vapoursynth'), pyDir, VS, process.env.PATH || ''].join(';'),
    PYTHONHOME: pyDir,
    PYTHONPATH: [path.join(pyDir, 'Lib'), path.join(pyDir, 'Lib', 'site-packages')].join(';'),
    STARBASE_RIFE_GPU_ID: GPU_ID,
    STARBASE_RIFE_GPU_THREAD: String(gpuThread),
    STARBASE_RIFE_MODEL: model.name,
    STARBASE_RIFE_MODEL_NUM: String(model.num),
    STARBASE_RIFE_MODEL_DIR: model.dir,
    STARBASE_RIFE_FLOW_W: String(flow),
    STARBASE_RIFE_DEBUG: '1',
  };
  if (sc !== '') env.STARBASE_RIFE_SC = String(sc);
  else delete env.STARBASE_RIFE_SC;

  const pipeName = `starbase-rife-bench-${process.pid}-${Date.now()}`;
  const pipe = `\\\\.\\pipe\\${pipeName}`;
  const args = [
    '--no-config', '--vo=gpu-next', '--gpu-api=d3d11', '--gpu-context=d3d11',
    '--hwdec=d3d11va-copy', '--hwdec-extra-frames=6',
    '--scale=spline36', '--cscale=spline36', '--dscale=spline36',
    `--video-sync=${vsync}`, '--no-audio', '--interpolation=no',
    ...(vsync.startsWith('display') ? ['--video-sync-max-video-change=5', '--video-sync-max-audio-change=0.1'] : []),
    '--geometry=-3200-3200', '--no-osc', '--no-border', '--no-terminal',
    `--input-ipc-server=${pipe}`,
    `--vf=vapoursynth=${vpyName}:buffered-frames=${buffered}:concurrent-frames=${concurrent}`,
    clip.file,
  ];
  const proc = spawn(MPV, args, { cwd: RUN_DIR, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const logs = [];
  const logHit = (b) => {
    const s = b.toString('utf8');
    for (const line of s.split(/\r?\n/)) {
      if (/error|fail|throw|rife|vapoursynth/i.test(line)) logs.push(line.trim().slice(0, 300));
    }
  };
  proc.stderr.on('data', logHit);
  proc.stdout.on('data', () => { /* --no-terminal 下无输出 */ });

  let ipc = null;
  for (let i = 0; i < 60 && !ipc; i++) {
    await sleep(150);
    try { ipc = await connectIpc(pipe); } catch { ipc = null; }
  }
  if (!ipc) {
    try { proc.kill(); } catch { /* */ }
    return { model: model.id, clip: clip.id, flow, error: 'IPC 连接失败', logs: logs.slice(-6) };
  }

  /** 等起播：position>0.6 且 vf fps>1 */
  let started = false;
  for (let i = 0; i < 120 && !started; i++) {
    await sleep(250);
    const t = Number(await getProp(ipc, 'playback-time')) || 0;
    const f = Number(await getProp(ipc, 'estimated-vf-fps')) || 0;
    if (t > 0.6 && f > 1) started = true;
  }
  if (!started) {
    ipc.close(); try { proc.kill(); } catch { /* */ }
    return { model: model.id, clip: clip.id, flow, error: '未起播', logs: logs.slice(-8) };
  }

  await sleep(warmMs);

  const gpu = gpuSampler();
  const gpuSamples = gpu.samples;

  const readAll = async () => {
    const wall = Date.now();
    const names = ['estimated-vf-fps', 'frame-drop-count', 'vo-delayed-frame-count', 'mistimed-frame-count', 'vsync-jitter', 'vsync-ratio', 'playback-time', 'estimated-display-fps'];
    const out = { wall };
    for (const n of names) out[n] = await getProp(ipc, n);
    return out;
  };

  const t0 = Date.now();
  const s0 = await readAll();
  const series = [];
  while (Date.now() - t0 < winMs) {
    await sleep(200);
    series.push(await readAll());
  }
  const s1 = await readAll();
  gpu.stop();

  /** 截图（取窗口合成后的视频帧） */
  const shotEnabled = shot !== false;
  const shotPath = path.join(SHOT_DIR, `${model.id}_${clip.id}_${flow}.png`);
  let shotOut = { skipped: true };
  if (shotEnabled) {
    try { fs.rmSync(shotPath, { force: true }); } catch { /* */ }
    const shotRes = await ipc.call(['screenshot-to-file', shotPath, 'video'], 8000).catch((e) => ({ error: String(e) }));
    await sleep(500);
    shotOut = fs.existsSync(shotPath) ? analyzeShot(shotPath) : { error: '无截图文件 ' + (shotRes && shotRes.error ? shotRes.error : '') };
  }

  ipc.close();
  try { proc.kill(); } catch { /* */ }
  await sleep(250);

  const num = (x) => (x !== undefined && x !== null && Number.isFinite(Number(x)) ? Number(x) : NaN);
  const d = (a, b) => (Number.isFinite(a) && Number.isFinite(b) ? a - b : NaN);
  const fpsSamples = series.map((s) => num(s['estimated-vf-fps'])).filter((x) => x > 0);
  const avgFps = fpsSamples.length ? fpsSamples.reduce((a, b) => a + b, 0) / fpsSamples.length : NaN;
  const minFps = fpsSamples.length ? Math.min(...fpsSamples) : NaN;
  const fpsStd = fpsSamples.length > 1
    ? Math.sqrt(fpsSamples.reduce((a, b) => a + (b - avgFps) ** 2, 0) / fpsSamples.length) : NaN;
  const dropDelta = d(num(s1['frame-drop-count']), num(s0['frame-drop-count']));
  const voDelayed = d(num(s1['vo-delayed-frame-count']), num(s0['vo-delayed-frame-count']));
  const mistimed = d(num(s1['mistimed-frame-count']), num(s0['mistimed-frame-count']));
  const jitterSamples = series.map((s) => num(s['vsync-jitter'])).filter((x) => x >= 0).map((x) => x * 1000);
  const jitterAvg = jitterSamples.length ? jitterSamples.reduce((a, b) => a + b, 0) / jitterSamples.length : NaN;
  const jitterMax = jitterSamples.length ? Math.max(...jitterSamples) : NaN;
  const ratioAvgAll = series.map((s) => num(s['vsync-ratio'])).filter((x) => Number.isFinite(x));
  const ratioAvg = ratioAvgAll.length ? ratioAvgAll.reduce((a, b) => a + b, 0) / ratioAvgAll.length : NaN;
  const playedDelta = d(num(s1['playback-time']), num(s0['playback-time']));
  const wallDelta = (s1.wall - s0.wall) / 1000;
  const playedRate = Number.isFinite(playedDelta) && wallDelta > 0 ? playedDelta / wallDelta : NaN;
  const gpuPeak = gpuSamples.length ? Math.max(...gpuSamples.map((g) => g.gpu)) : NaN;
  const gpuAvg = gpuSamples.length ? gpuSamples.reduce((a, b) => a + b.gpu, 0) / gpuSamples.length : NaN;
  const dispFps = num(s1['estimated-display-fps']) || num(s0['estimated-display-fps']);
  const r1 = (x, k = 1) => (Number.isFinite(x) ? Math.round(x * 10 ** k) / 10 ** k : null);

  const passHard = Number.isFinite(avgFps) && avgFps >= 46.5
    && Number.isFinite(dropDelta) && dropDelta <= 1
    && Number.isFinite(playedRate) && playedRate >= 0.98;

  return {
    model: model.id, modelName: model.name, modelNum: model.num,
    clip: clip.id, flow, vsync, gpuId: Number(GPU_ID), gpuThread, buffered, concurrent, sc: sc === '' ? 'default' : sc,
    avgFps: r1(avgFps), minFps: r1(minFps), fpsStd: r1(fpsStd, 2),
    steadyDrops: Number.isFinite(dropDelta) ? dropDelta : null,
    playedRate: Number.isFinite(playedRate) ? Math.round(playedRate * 1000) / 1000 : null,
    voDelayed: Number.isFinite(voDelayed) ? voDelayed : null,
    mistimed: Number.isFinite(mistimed) ? mistimed : null,
    vsyncJitterMs: r1(jitterAvg, 3), vsyncJitterMaxMs: r1(jitterMax, 3),
    vsyncRatio: r1(ratioAvg, 2),
    displayFps: Number.isFinite(dispFps) && dispFps > 0 ? r1(dispFps, 2) : null,
    gpuAvgPct: Number.isFinite(gpuAvg) ? Math.round(gpuAvg) : null,
    gpuPeakPct: Number.isFinite(gpuPeak) ? Math.round(gpuPeak) : null,
    shot: shotOut,
    passHard,
    samples: fpsSamples.length,
    logs: logs.slice(-3),
  };
}

function rec(rec) {
  fs.appendFileSync(RES_FILE, JSON.stringify(rec) + '\n', 'utf8');
}

(async () => {
  fs.mkdirSync(path.join(ROOT, 'tmp'), { recursive: true });
  if (!SMOKE) try { fs.rmSync(RES_FILE, { force: true }); } catch { /* */ }
  const models = MODELS.filter((m) => !MODEL_FILTER || MODEL_FILTER.includes(m.id));
  const clips = CLIPS.filter((c) => !CLIP_FILTER || CLIP_FILTER.includes(c.id));
  for (const clip of clips) {
    if (!fs.existsSync(clip.file)) { console.error(`缺少片源 ${clip.file}`); process.exit(2); }
  }
  const out = [];
  for (const model of models) {
    for (const clip of clips) {
      if (!fs.existsSync(path.join(model.dir, 'flownet.bin'))) {
        console.log(`[skip] ${model.id} 模型文件缺失 ${model.dir}`);
        continue;
      }
      if (SMOKE) {
        const r = await runOnce({ model, clip, flow: 1280, gpuThread: Number(GPU_THREAD), sc: SC, buffered: BUFFERED, concurrent: CONCURRENT, warmMs: WARM_MS, winMs: WIN_MS });
        out.push(r); console.log(JSON.stringify(r));
        continue;
      }
      /** 从最高档往下试，取第一个满足硬标准的档 */
      for (const w of WIDTHS) {
        const r = await runOnce({ model, clip, flow: w, gpuThread: Number(GPU_THREAD), sc: SC, buffered: BUFFERED, concurrent: CONCURRENT, warmMs: WARM_MS, winMs: WIN_MS });
        if (r.error) { rec(r); console.log(`[${model.id} ${clip.id} flow=${w}] ERROR ${r.error} ${JSON.stringify(r.logs || [])}`); break; }
        /**
         * 微卡顿探针：应用链是 `video-sync=audio`，mpv 在该模式下不暴露
         * `mistimed-frame-count` / `vsync-jitter`（实测 property unavailable）。
         * 同一渲染链（vo/gpu/hwdec/scale/vf 全同）加跑一轮 `display-resample`
         * 拿这两个计数（16s 同窗口）。
         */
        if (r.passHard) {
          const aux = await runOnce({ model, clip, flow: w, gpuThread: Number(GPU_THREAD), sc: SC, buffered: BUFFERED, concurrent: CONCURRENT, warmMs: WARM_MS, winMs: WIN_MS, vsync: 'display-resample', shot: false });
          r.micro = {
            vsync: aux.vsync, avgFps: aux.avgFps, steadyDrops: aux.steadyDrops, playedRate: aux.playedRate,
            voDelayed: aux.voDelayed, mistimed: aux.mistimed,
            vsyncJitterMs: aux.vsyncJitterMs, vsyncJitterMaxMs: aux.vsyncJitterMaxMs,
            vsyncRatio: aux.vsyncRatio, displayFps: aux.displayFps,
            gpuPeakPct: aux.gpuPeakPct, error: aux.error || null,
          };
          rec(aux.error ? r : { ...r, micro: r.micro });
        } else {
          rec(r);
        }
        const m = r.micro || {};
        console.log(`[${model.id} ${clip.id} flow=${w}] avgFps=${r.avgFps} drops=${r.steadyDrops} rate=${r.playedRate} voDelayed=${r.voDelayed} gpuPeak=${r.gpuPeakPct}% sharp=${r.shot && r.shot.sharp} pass=${r.passHard}`
          + (r.micro ? ` | micro: mistimed=${m.mistimed} jit=${m.vsyncJitterMs}ms max=${m.vsyncJitterMaxMs}ms drops=${m.steadyDrops} rate=${m.playedRate} voDelayed=${m.voDelayed}` : ''));
        out.push(r);
        if (r.passHard) break;
      }
    }
  }
  console.log(`\n结果已写入 ${RES_FILE}（${out.length} 组）`);
})().catch((e) => { console.error('FATAL', e && e.stack || e); process.exit(1); });
