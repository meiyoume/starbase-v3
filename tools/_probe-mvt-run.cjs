'use strict';
/**
 * 最小复现：mpv + vapoursynth 到底能不能出帧。
 *   node tools\_probe-mvt-run.cjs [flow|block]
 * 打印 mpv 全量日志尾部 + 关键属性。
 */
const path = require('node:path');
const fs = require('node:fs');
const net = require('node:net');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const ALGO = (process.argv[2] || 'flow').toLowerCase();
const MPV = path.join(ROOT, 'assets', 'mpv', 'mpv.exe');
const VS = path.join(ROOT, 'assets', 'vs');
const CLIP = path.join(ROOT, 'tmp', 'ab', 'ab-1080p24.mp4');
const PIPE = `sbx-probe-${process.pid}-${Date.now()}`;
const WORK = path.join(ROOT, 'tmp', 'ab-mpv');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  if (!fs.existsSync(CLIP)) { console.log('缺测试片 ' + CLIP); process.exit(1); }
  fs.mkdirSync(WORK, { recursive: true });
  fs.copyFileSync(path.join(VS, 'starbase_mvtools.vpy'), path.join(WORK, 'starbase_mvtools_60.vpy'));
  const vsDir = VS;
  const pyDir = path.join(vsDir, 'python');
  const vsPkg = path.join(pyDir, 'Lib', 'site-packages', 'vapoursynth');
  const hasPy = fs.existsSync(path.join(pyDir, 'python312.dll'));
  const env = {
    ...process.env,
    STARBASE_MVT_ALGO: ALGO,
    STARBASE_MVT_DEBUG: '1',
    PATH: [path.join(vsDir, 'plugins'), vsPkg, pyDir, vsDir, process.env.PATH || ''].join(path.delimiter),
    ...(hasPy ? {
      PYTHONHOME: pyDir,
      PYTHONPATH: [path.join(pyDir, 'Lib'), path.join(pyDir, 'Lib', 'site-packages'), path.join(pyDir, 'DLLs')].join(path.delimiter),
    } : {}),
  };
  const args = [
    '--no-config',
    '--vo=null', '--ao=null', '--no-audio', '--hwdec=no',
    '--length=12',
    '--pause=no',
    `--input-ipc-server=\\\\.\\pipe\\${PIPE}`,
    '--msg-level=all=info',
    `--vf=vapoursynth=starbase_mvtools_60.vpy:buffered-frames=8:concurrent-frames=4`,
    CLIP,
  ];
  console.log('cmd:', MPV, args.join(' '));
  const proc = spawn(MPV, args, { cwd: WORK, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let out = '', err = '';
  proc.stdout?.on('data', (b) => { out += b.toString('utf8'); });
  proc.stderr?.on('data', (b) => { err += b.toString('utf8'); });

  // 等 IPC
  let sock = null;
  for (let i = 0; i < 80 && !sock; i++) {
    sock = await new Promise((res) => {
      const s = net.connect(`\\\\.\\pipe\\${PIPE}`);
      s.once('connect', () => res(s));
      s.once('error', () => { try { s.destroy(); } catch { /* */ } res(null); });
    });
    if (!sock) await sleep(100);
  }
  if (sock) {
    let id = 1, buf = '';
    const pend = new Map();
    sock.setEncoding('utf8');
    sock.on('data', (c) => {
      buf += c; let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
        let m; try { m = JSON.parse(line); } catch { continue; }
        if (m.request_id && pend.has(m.request_id)) { pend.get(m.request_id)(m); pend.delete(m.request_id); }
      }
    });
    const cmd = (a) => new Promise((res) => {
      const rid = id++;
      pend.set(rid, res);
      sock.write(JSON.stringify({ command: a, request_id: rid }) + '\n');
      setTimeout(() => { pend.delete(rid); res(null); }, 5000);
    });
    await sleep(1500);
    console.log('  idle-active=', JSON.stringify((await cmd(['get_property', 'idle-active']))?.data));
    for (const k of ['pause', 'core-idle', 'idle-active', 'eof-reached', 'time-pos', 'container-fps',
      'estimated-vf-fps', 'width', 'height', 'frame-drop-count', 'vf', 'vo-configured', 'filename']) {
      const r = await cmd(['get_property', k]);
      console.log(`  ${k.padEnd(22)} = ${JSON.stringify(r && r.data !== undefined ? r.data : r && r.error)}`);
    }
    await sleep(4000);
    const fps = await cmd(['get_property', 'estimated-vf-fps']);
    const pos = await cmd(['get_property', 'time-pos']);
    console.log(`  [4s 后] estimated-vf-fps = ${JSON.stringify(fps && fps.data)}  time-pos = ${JSON.stringify(pos && pos.data)}`);
    try { sock.destroy(); } catch { /* */ }
  } else {
    console.log('IPC 连不上');
  }
  try { proc.kill(); } catch { /* */ }
  await sleep(600);

  const tail = (err + out).split(/\r?\n/).filter(Boolean).slice(-45);
  console.log('\n--- mpv 日志尾部 ---');
  for (const l of tail) console.log('  ' + l);

  const dbg = path.join(VS, 'mvtools-debug.log');
  if (fs.existsSync(dbg)) {
    console.log('\n--- mvtools-debug.log 尾部 ---');
    console.log(fs.readFileSync(dbg, 'utf8').split(/\r?\n/).slice(-8).join('\n'));
  }
  process.exit(0);
})().catch((e) => { console.log('FATAL ' + (e && e.stack ? e.stack : e)); process.exit(1); });
