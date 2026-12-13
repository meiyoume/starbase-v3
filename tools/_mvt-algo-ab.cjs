'use strict';
/**
 * **MVTools FlowFPS vs BlockFPS 实测**（v4.1.0，严禁盲改）。
 *
 * 逻辑直接复用已验证跑通的 `_probe-mvt-run.cjs`（同一套 argv / env / cwd / IPC），
 * 只把 `STARBASE_MVT_ALGO` 换成 flow / block 各跑一遍。
 *
 *   node tools\_mvt-algo-ab.cjs [1080p|4k] [采样秒数]
 *
 * 输出：每档的 原片fps / 输出fps / 稳态丢帧 / 解码丢帧 / 报告 JSON 路径。
 */
const path = require('node:path');
const fs = require('node:fs');
const net = require('node:net');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const SIZE = (process.argv[2] || '1080p').toLowerCase();
const SECONDS = Number(process.argv[3] || 10);
const MPV = path.join(ROOT, 'assets', 'mpv', 'mpv.exe');
const VS = path.join(ROOT, 'assets', 'vs');
const WORK = path.join(ROOT, 'tmp', 'ab-mpv');
const TARGET_FPS = 60;
const VPY = `starbase_mvtools_${TARGET_FPS}.vpy`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findClip() {
  const p = path.join(ROOT, 'tmp', 'ab', SIZE === '4k' ? 'ab-4k24.mp4' : 'ab-1080p24.mp4');
  return fs.existsSync(p) ? p : null;
}

function vsEnv(algo) {
  const pyDir = path.join(VS, 'python');
  const vsPkg = path.join(pyDir, 'Lib', 'site-packages', 'vapoursynth');
  const hasPy = fs.existsSync(path.join(pyDir, 'python312.dll'));
  return {
    ...process.env,
    STARBASE_MVT_ALGO: algo,
    PATH: [path.join(VS, 'plugins'), vsPkg, pyDir, VS, process.env.PATH || ''].join(path.delimiter),
    ...(hasPy ? {
      PYTHONHOME: pyDir,
      PYTHONPATH: [path.join(pyDir, 'Lib'), path.join(pyDir, 'Lib', 'site-packages'), path.join(pyDir, 'DLLs')].join(path.delimiter),
    } : {}),
  };
}

async function runOnce(clip, algo) {
  const pipe = `sbx-ab-${algo}-${process.pid}-${Date.now()}`;
  fs.mkdirSync(WORK, { recursive: true });
  fs.copyFileSync(path.join(VS, 'starbase_mvtools.vpy'), path.join(WORK, VPY));

  const args = [
    '--no-config',
    '--vo=null', '--ao=null', '--no-audio', '--hwdec=no',
    `--length=${SECONDS + 40}`,
    '--pause=no',
    `--input-ipc-server=\\\\.\\pipe\\${pipe}`,
    '--msg-level=all=warn',
    `--vf=vapoursynth=${VPY}:buffered-frames=8:concurrent-frames=4`,
    clip,
  ];
  const proc = spawn(MPV, args, {
    cwd: WORK, env: vsEnv(algo), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let log = '';
  proc.stdout?.on('data', () => { /* 必须排空，不然 mpv 写满会阻塞 */ });
  proc.stderr?.on('data', (b) => { log += b.toString('utf8'); });
  let exited = null;
  proc.on('exit', (code, sig) => { exited = { code, sig }; });

  let sock = null;
  for (let i = 0; i < 80 && !sock; i++) {
    sock = await new Promise((res) => {
      const s = net.connect(`\\\\.\\pipe\\${pipe}`);
      s.once('connect', () => res(s));
      s.once('error', () => { try { s.destroy(); } catch { /* */ } res(null); });
    });
    if (!sock) await sleep(100);
  }
  if (!sock) { try { proc.kill(); } catch { /* */ } return { algo, error: 'IPC 连不上', log: log.slice(-400) }; }

  let id = 1, buf = '';
  const pend = new Map();
  sock.setEncoding('utf8');
  sock.on('data', (c) => {
    buf += c;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      let m; try { m = JSON.parse(line); } catch { continue; }
      if (m.request_id && pend.has(m.request_id)) { pend.get(m.request_id)(m); pend.delete(m.request_id); }
    }
  });
  const cmd = (a, timeout = 5000) => new Promise((res) => {
    const rid = id++;
    const t = setTimeout(() => { pend.delete(rid); res(null); }, timeout);
    pend.set(rid, (m) => { clearTimeout(t); res(m); });
    sock.write(JSON.stringify({ command: a, request_id: rid }) + '\n');
  });
  const prop = async (k) => {
    const r = await cmd(['get_property', k]);
    return r && r.data !== undefined ? r.data : null;
  };

  // 等 vf 链建立（VS init 要几百毫秒 ~ 数秒）
  let up = false;
  for (let i = 0; i < 60; i++) {
    const f = await prop('estimated-vf-fps');
    if (typeof f === 'number' && f > 0) { up = true; break; }
    await sleep(300);
  }
  if (!up) {
    try { sock.destroy(); } catch { /* */ }
    try { proc.kill(); } catch { /* */ }
    await sleep(400);
    return { algo, error: 'vf 链没建立', exited, log: log.slice(-500) };
  }

  await sleep(2000);   // 预热：跳过刚建链的抖动
  const baseDrops = Number(await prop('frame-drop-count')) || 0;
  const baseDec = Number(await prop('decoder-frame-drop-count')) || 0;

  const samples = [];
  const t0 = Date.now();
  while (Date.now() - t0 < SECONDS * 1000) {
    const fps = await prop('estimated-vf-fps');
    const src = await prop('container-fps');
    const w = await prop('width');
    const h = await prop('height');
    samples.push({ wall: Date.now() - t0, fps: Number(fps) || 0, src: Number(src) || 0, w, h });
    await sleep(500);
  }
  const drops = Math.max(0, (Number(await prop('frame-drop-count')) || 0) - baseDrops);
  const decDrops = Math.max(0, (Number(await prop('decoder-frame-drop-count')) || 0) - baseDec);

  try { sock.destroy(); } catch { /* */ }
  try { proc.kill(); } catch { /* */ }
  await sleep(500);

  const vals = samples.map((s) => s.fps).filter((v) => v > 0);
  const s0 = samples[samples.length - 1] || {};
  return {
    algo,
    srcFps: samples[0]?.src || 0,
    size: s0.w && s0.h ? `${s0.w}x${s0.h}` : '',
    avgFps: vals.length ? +(vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(2) : 0,
    minFps: vals.length ? +Math.min(...vals).toFixed(2) : 0,
    maxFps: vals.length ? +Math.max(...vals).toFixed(2) : 0,
    drops,
    decDrops,
    samples: samples.length,
  };
}

(async () => {
  if (!fs.existsSync(MPV)) { console.log('缺 mpv: ' + MPV); process.exit(1); }
  const clip = findClip();
  if (!clip) { console.log('缺测试片，先跑 node tools/_make-ab-clips.cjs'); process.exit(1); }
  console.log(`mpv : ${MPV}`);
  console.log(`clip: ${clip} (${(fs.statSync(clip).size / 1048576).toFixed(1)}MB)`);
  console.log(`目标: ${TARGET_FPS}fps  采样 ${SECONDS}s\n`);

  const results = [];
  for (const algo of ['flow', 'block']) {
    console.log(`--- ${algo.toUpperCase()}FPS ---`);
    const r = await runOnce(clip, algo);
    results.push(r);
    if (r.error) {
      console.log('  ERROR', r.error, r.exited ? JSON.stringify(r.exited) : '');
      if (r.log) console.log('  log:', r.log.replace(/\n/g, ' | ').slice(0, 400));
      continue;
    }
    console.log(`  src=${r.srcFps} → out avg=${r.avgFps} (min ${r.minFps} / max ${r.maxFps}) @${r.size}`);
    console.log(`  drops=${r.drops}  decoderDrops=${r.decDrops}  samples=${r.samples}`);
    await sleep(1500);
  }

  const ok = results.filter((r) => !r.error);
  console.log('\n=== 结论 ===');
  if (ok.length < 2) {
    console.log('样本不足（见上面 ERROR）');
  } else {
    for (const r of ok) {
      console.log(`  ${r.algo.padEnd(6)} avgFps=${String(r.avgFps).padStart(6)}  drops=${String(r.drops).padStart(4)}  decDrops=${r.decDrops}`);
    }
    const best = [...ok].sort((a, b) => (a.drops - b.drops) || (b.avgFps - a.avgFps))[0];
    console.log(`\n  → 丢帧最低：${best.algo.toUpperCase()}FPS`);
  }

  const out = path.join(ROOT, 'tmp', `mvt-algo-ab-${SIZE}-${Date.now()}.json`);
  fs.writeFileSync(out, JSON.stringify({ size: SIZE, seconds: SECONDS, results }, null, 2), 'utf8');
  console.log('  报告：' + out);
  process.exit(0);
})().catch((e) => { console.log('FATAL ' + (e && e.stack ? e.stack : e)); process.exit(1); });
