/**
 * RIFE 应用内 A/B 探针（v4.0.2，静默：STARBASE_HIDE_WINDOWS=1 + CDP）。
 *
 * 环境变量：
 *   CLIP    片源（默认 tmp/src1080p.mp4）
 *   MODE    cinema2x | fps60（默认 cinema2x）
 *   STARBASE_RIFE_GPU_THREAD / STARBASE_RIFE_SC / STARBASE_RIFE_UHD 会透传给 mpv 的 VS 脚本
 *
 * 输出：爬到目标帧率的时间、10 秒稳态 realFps（均值/最低）、新增丢帧。
 */
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const { spawn, execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const PORT = 9477;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getJson(url) {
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
function countMpv() {
  try {
    const out = execFileSync('tasklist', ['/nh', '/fo', 'csv', '/FI', 'IMAGENAME eq mpv.exe'], { encoding: 'utf8', windowsHide: true, timeout: 3000 });
    return out.split(/\r?\n/).filter((l) => /^"mpv\.exe"/i.test(l.trim())).length;
  } catch { return 0; }
}
const cleanup = () => {
  for (const img of ['electron.exe', 'mpv.exe', 'Starbase.exe']) {
    try { execFileSync('taskkill', ['/F', '/IM', img], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  }
};

(async () => {
  cleanup();
  await sleep(700);
  const clip = path.resolve(ROOT, process.env.CLIP || 'tmp/src1080p.mp4');
  const mode = process.env.MODE || 'cinema2x';
  const want = Number(process.env.WANT || (mode === 'fps60' ? 60 : 48));
  if (!fs.existsSync(clip)) { console.log('缺少片源 ' + clip); process.exit(2); }

  const exe = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  const exeOverride = process.env.V400_EXE || '';
  const env = { ...process.env, STARBASE_HIDE_WINDOWS: '1', STARBASE_LOG: '1' };
  const proc = exeOverride
    ? spawn(exeOverride, [`--remote-debugging-port=${PORT}`], { env, cwd: path.dirname(exeOverride), stdio: 'ignore' })
    : spawn(fs.existsSync(exe) ? exe : 'electron', [ROOT, `--remote-debugging-port=${PORT}`], { env, cwd: ROOT, stdio: 'ignore' });
  proc.on('error', () => { /* */ });

  let list = null; let t = null;
  for (let i = 0; i < 150 && !t; i++) {
    try { list = await getJson(`http://127.0.0.1:${PORT}/json/list`); } catch { list = null; }
    t = list && list.find((x) => /app\/index\.html/.test(x.url));
    if (!t) await sleep(500);
  }
  if (!t) { console.log('FAIL 主窗口'); cleanup(); process.exit(1); }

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

  let ready = false;
  for (let i = 0; i < 60 && !ready; i++) { ready = await ev('typeof window.__sbxPlayLocal === "function"').catch(() => false); if (!ready) await sleep(400); }
  if (!ready) { console.log('FAIL 渲染层'); cleanup(); process.exit(1); }

  await ev(`window.__sbxPlayLocal(${JSON.stringify(clip)}, 'ab.mp4').then(() => 'ok')`, 40000).catch(() => null);
  await sleep(3500);
  const st = await ev("window.star.invoke('mpv:state')").then((r) => (r && r.ok ? r.data : r)).catch(() => null);

  const t0 = Date.now();
  /** **先整份恢复默认**：只测 RIFE 本身，不带上一轮残留的锐化/GLSL/超分 */
  await ev("window.star.invoke('fx:reset')", 30000).catch(() => null);
  await sleep(600);
  await ev(`window.star.invoke('fx:set', ${JSON.stringify({ smoothMotion: mode, engine: process.env.ENGINE || 'rife', fpsOsd: false })})`, 30000).catch(() => null);
  let rampMs = -1;
  let last = null;
  for (let i = 0; i < 30; i++) {
    await sleep(2000);
    last = await ev("window.star.invoke('fx:fps')").then((r) => (r && r.ok ? r.data : r)).catch(() => null);
    if (last && Number(last.realFps) >= want - 3) { rampMs = Date.now() - t0; break; }
  }

  /** 稳态前多等 6s：首几秒是着色器/滤镜链预热，不算稳态 */
  await sleep(6000);
  /** 10 秒稳态：每 1s 采一次 realFps + 累计丢帧 */
  const series = [];
  const dropSeries = [];
  const pState0 = await ev("window.star.invoke('mpv:state')").then((r) => (r && r.ok ? r.data : r)).catch(() => null);
  const p0 = Number(pState0 && pState0.positionSec) || 0;
  const w0 = Date.now();
  const dropA = Number(last && last.droppedFrames) || 0;
  for (let i = 0; i < 10; i++) {
    await sleep(1000);
    const f = await ev("window.star.invoke('fx:fps')").then((r) => (r && r.ok ? r.data : r)).catch(() => null);
    if (f) series.push(Number(f.realFps) || 0);
    if (f) dropSeries.push(Number(f.droppedFrames) || 0);
  }
  const pState1 = await ev("window.star.invoke('mpv:state')").then((r) => (r && r.ok ? r.data : r)).catch(() => null);
  const posAdvance = Number(pState1 && pState1.positionSec) - p0;
  const wallAdvance = (Date.now() - w0) / 1000;
  const dropB = Number((await ev("window.star.invoke('fx:fps')").then((r) => (r && r.ok ? r.data : r)).catch(() => null))?.droppedFrames) || dropA;
  const avg = series.length ? series.reduce((a, b) => a + b, 0) / series.length : 0;
  const min = series.length ? Math.min(...series) : 0;

  console.log(JSON.stringify({
    clip: path.basename(clip), mode,
    video: st ? `${st.width}x${st.height}` : '?',
    rampMs, want,
    realFpsAvg: Number(avg.toFixed(2)), realFpsMin: Number(min.toFixed(2)),
    series: series.map((x) => Number(x.toFixed(1))),
    dropSeries: dropSeries.map((d) => d - dropA),
    posAdvance: Number(posAdvance.toFixed(2)), wallAdvance: Number(wallAdvance.toFixed(2)),
    drops10s: dropB - dropA, droppedTotal: dropB,
    engine: last && last.engine, label: last && last.engineLabel,
    vf: await ev("window.star.invoke('mpv:diagProps', ['vf'])").then((r) => JSON.stringify((r && r.ok ? r.data : r).vf || '')).catch(() => ''),
    mpv: await ev("window.star.invoke('mpv:diagProps', ['video-sync','display-fps','estimated-vf-fps','container-fps','hwdec','gpu-api','video-params','current-vo','interpolation','tscale'])").then((r) => (r && r.ok ? r.data : r)).catch(() => null),
  }, null, 2));

  await ev("window.star.invoke('app:quit')", 8000).catch(() => null);
  for (let i = 0; i < 50 && countMpv() > 0; i++) await sleep(100);
  try { ws.close(); } catch { /* */ }
  try { proc.kill(); } catch { /* */ }
  cleanup();
  process.exit(0);
})().catch((e) => { console.log('FATAL ' + (e && e.stack ? e.stack : e)); cleanup(); process.exit(1); });
