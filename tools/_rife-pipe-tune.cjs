'use strict';
/**
 * **应用内防微卡顿管线调优**（v4.2.6，静默：STARBASE_HIDE_WINDOWS=1 + CDP）。
 *
 * 完整 Electron 应用内（渲染进程 + HUD 常驻 GPU 开销）测一组参数：
 *   STARBASE_RIFE_MODEL / MODEL_NUM / MODEL_DIR / FLOW_W  → 选模型/流场宽
 *   STARBASE_RIFE_GPU_THREAD（1/2/3）、STARBASE_RIFE_SC（0/1）、STARBASE_RIFE_PIPE（buffered/concurrent）
 *   CLIP（默认 tmp/src1080p.mp4）、MODE（cinema2x|fps60）、WARM_MS / WIN_MS
 *
 * 输出一行 JSON：avgFps / fpsStd / steadyDrops / playedRate /
 *   voDelayed / mistimed / vsyncJitter / gpuAvg / gpuPeak / vf / engine。
 */
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const { spawn, execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.STARBASE_TUNE_PORT || 9481);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function httpJson(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let b = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { b += c; });
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    req.setTimeout(4000, () => req.destroy(new Error('timeout')));
  });
}
function killApp() {
  for (const img of ['Starbase.exe', 'electron.exe', 'mpv.exe']) {
    try { execFileSync('taskkill', ['/F', '/IM', img], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  }
}
function countMpv() {
  try {
    const out = execFileSync('tasklist', ['/nh', '/fo', 'csv', '/FI', 'IMAGENAME eq mpv.exe'], { encoding: 'utf8', windowsHide: true, timeout: 3000 });
    return out.split(/\r?\n/).filter((l) => /^"mpv\.exe"/i.test(l.trim())).length;
  } catch { return 0; }
}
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

(async () => {
  killApp();
  await sleep(800);
  const clip = path.resolve(ROOT, process.env.CLIP || 'tmp/src1080p.mp4');
  const mode = process.env.MODE || 'cinema2x';
  const warmMs = Number(process.env.WARM_MS || 6000);
  const winMs = Number(process.env.WIN_MS || 10000);
  if (!fs.existsSync(clip)) { console.log(JSON.stringify({ error: '缺少片源 ' + clip })); process.exit(2); }

  const exe = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  const env = { ...process.env, STARBASE_HIDE_WINDOWS: '1', STARBASE_LOG: '1', STARBASE_MPV_IDLE_MS: '2000' };
  const proc = spawn(exe, [ROOT, `--remote-debugging-port=${PORT}`], { env, cwd: ROOT, stdio: 'ignore' });
  proc.on('error', () => { /* */ });

  let list = null; let t = null;
  for (let i = 0; i < 150 && !t; i++) {
    try { list = await httpJson(`http://127.0.0.1:${PORT}/json/list`); } catch { list = null; }
    t = list && list.find((x) => /app\/index\.html/.test(x.url));
    if (!t) await sleep(500);
  }
  if (!t) { console.log(JSON.stringify({ error: '主窗口未就绪' })); killApp(); process.exit(1); }

  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.addEventListener('open', () => r(), { once: true }); ws.addEventListener('error', () => j(new Error('ws')), { once: true }); });
  let id = 1; const pending = new Map();
  ws.addEventListener('message', (ev) => {
    let m; try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  });
  const send = (method, params = {}, timeout = 60000) => new Promise((res, rej) => {
    const myId = id++;
    const tm = setTimeout(() => { pending.delete(myId); rej(new Error('timeout ' + method)); }, timeout);
    pending.set(myId, (m) => { clearTimeout(tm); res(m.result); });
    ws.send(JSON.stringify({ id: myId, method, params }));
  });
  const ev = async (expr, timeout = 60000) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true, userGesture: true }, timeout);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result && r.result.value;
  };
  const inv = (chn, ...args) => ev(`window.star.invoke(${JSON.stringify(chn)}, ...${JSON.stringify(args)}).then(r => (r && r.ok ? r.data : r))`).catch(() => null);

  let ready = false;
  for (let i = 0; i < 60 && !ready; i++) { ready = await ev('typeof window.__sbxPlayLocal === "function"').catch(() => false); if (!ready) await sleep(400); }
  if (!ready) { console.log(JSON.stringify({ error: '渲染层未就绪' })); killApp(); process.exit(1); }

  await ev(`window.__sbxPlayLocal(${JSON.stringify(clip)}, 'pipe-tune.mp4').then(() => 'ok')`, 40000).catch(() => null);
  await sleep(3000);
  await inv('fx:reset', 30000).catch(() => null);
  await sleep(500);
  await inv('fx:set', { smoothMotion: mode, engine: process.env.ENGINE || 'rife', fpsOsd: false }, 30000).catch(() => null);

  const want = Number(process.env.WANT || (mode === 'fps60' ? 60 : 48));
  let last = null;
  let rampMs = -1;
  const t0 = Date.now();
  for (let i = 0; i < 40; i++) {
    await sleep(1000);
    last = await inv('fx:fps');
    if (last && Number(last.realFps) >= want - 2.5) { rampMs = Date.now() - t0; break; }
  }
  await sleep(warmMs);

  const props = ['estimated-vf-fps', 'frame-drop-count', 'vo-delayed-frame-count', 'playback-time', 'vf'];
  const read = async () => {
    const wall = Date.now();
    const p = (await inv('mpv:diagProps', props)) || {};
    /** 静默态下 mpv 原始 frame-drop-count 混有"未呈现"伪丢帧：与面板同口径看 fx:fps */
    const eff = (await inv('fx:fps')) || {};
    return { wall, ...p, effDropped: eff.droppedFrames, effRealFps: eff.realFps, effDropsPerSec: eff.dropsPerSec };
  };
  const gpu = gpuSampler();
  const s0 = await read();
  const series = [];
  const w0 = Date.now();
  while (Date.now() - w0 < winMs) {
    await sleep(400);
    series.push(await read());
  }
  const s1 = await read();
  gpu.stop();

  const num = (x) => (x !== undefined && x !== null && Number.isFinite(Number(x)) ? Number(x) : NaN);
  const d = (a, b) => (Number.isFinite(a) && Number.isFinite(b) ? a - b : NaN);
  const fps = series.map((s) => num(s['estimated-vf-fps'])).filter((x) => x > 0);
  const avgFps = fps.length ? fps.reduce((a, b) => a + b, 0) / fps.length : NaN;
  const minFps = fps.length ? Math.min(...fps) : NaN;
  const std = fps.length > 1 ? Math.sqrt(fps.reduce((a, b) => a + (b - avgFps) ** 2, 0) / fps.length) : NaN;
  const effFps = series.map((s) => num(s.effRealFps)).filter((x) => x > 0);
  const effAvg = effFps.length ? effFps.reduce((a, b) => a + b, 0) / effFps.length : NaN;
  const rate = Number.isFinite(d(num(s1['playback-time']), num(s0['playback-time'])))
    ? d(num(s1['playback-time']), num(s0['playback-time'])) / ((s1.wall - s0.wall) / 1000) : NaN;
  const gpuVals = gpu.samples.map((g) => g.gpu);
  const r1 = (x, k = 1) => (Number.isFinite(x) ? Math.round(x * 10 ** k) / 10 ** k : null);
  const rawDrop = d(num(s1['frame-drop-count']), num(s0['frame-drop-count']));
  const out = {
    model: process.env.STARBASE_RIFE_MODEL || 'default',
    clip: path.basename(clip), mode,
    gpuThread: process.env.STARBASE_RIFE_GPU_THREAD || 'default',
    sc: process.env.STARBASE_RIFE_SC === undefined ? 'default' : process.env.STARBASE_RIFE_SC,
    pipe: process.env.STARBASE_RIFE_PIPE || 'default',
    flowW: process.env.STARBASE_RIFE_FLOW_W || 'default',
    rampMs,
    avgFps: r1(avgFps), minFps: r1(minFps), fpsStd: r1(std, 2),
    /** 面板同口径（fx:fps）：静默态下 hidden 窗口的呈现伪丢帧已归零 */
    effRealFpsAvg: r1(effAvg),
    effDropDelta: Number.isFinite(d(num(s1.effDropped), num(s0.effDropped))) ? d(num(s1.effDropped), num(s0.effDropped)) : null,
    /** mpv 原始计数（静默未见窗口时含"未呈现"伪丢帧，仅作参考） */
    rawDrops: Number.isFinite(rawDrop) ? rawDrop : null,
    playedRate: Number.isFinite(rate) ? Math.round(rate * 1000) / 1000 : null,
    voDelayed: Number.isFinite(d(num(s1['vo-delayed-frame-count']), num(s0['vo-delayed-frame-count']))) ? d(num(s1['vo-delayed-frame-count']), num(s0['vo-delayed-frame-count'])) : null,
    gpuAvgPct: gpuVals.length ? Math.round(gpuVals.reduce((a, b) => a + b, 0) / gpuVals.length) : null,
    gpuPeakPct: gpuVals.length ? Math.max(...gpuVals) : null,
    engine: last && last.engine, realFpsEnd: last && last.realFps,
    vf: Array.isArray(s1.vf) ? s1.vf.map((x) => x.params && (x.params.file + ':' + (x.params['buffered-frames'] || '') + ':' + (x.params['concurrent-frames'] || ''))).filter(Boolean).join(',') : null,
  };
  console.log(JSON.stringify(out));

  await inv('app:quit', 8000).catch(() => null);
  for (let i = 0; i < 40 && countMpv() > 0; i++) await sleep(100);
  try { ws.close(); } catch { /* */ }
  try { proc.kill(); } catch { /* */ }
  killApp();
  process.exit(0);
})().catch((e) => { console.log(JSON.stringify({ error: String(e && e.stack || e) })); killApp(); process.exit(1); });
