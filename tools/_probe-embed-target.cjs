'use strict';
/** 极简探针：起播一台 → 打印 /json/list 全量 target + live:embedDiag 原始返回 */
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');
const { Cdp } = require('./_cdp.cjs');

const ROOT = path.join(__dirname, '..');
const PORT = 9573;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CH = process.env.PROBE_CH || 'cctv:cctv1';

const getJson = (u) => new Promise((res, rej) => {
  const r = http.get(u, (s) => { let b = ''; s.setEncoding('utf8'); s.on('data', (c) => b += c); s.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); });
  r.on('error', rej); r.setTimeout(3000, () => r.destroy(new Error('t')));
});
const killAll = () => { for (const i of ['electron.exe', 'mpv.exe', 'Starbase.exe']) { try { spawnSync('taskkill', ['/F', '/IM', i], { stdio: 'ignore', windowsHide: true }); } catch { /* */ } } };

(async () => {
  killAll(); await sleep(700);
  const exe = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  const proc = spawn(fs.existsSync(exe) ? exe : 'electron', [ROOT, `--remote-debugging-port=${PORT}`],
    { env: { ...process.env, STARBASE_HIDE_WINDOWS: '1', STARBASE_LOG: '1' }, cwd: ROOT, stdio: 'ignore', windowsHide: true });
  proc.on('error', () => { /* */ });

  let main = null;
  for (let i = 0; i < 120 && !main; i++) {
    try { const l = await getJson(`http://127.0.0.1:${PORT}/json/list`); main = l.find((x) => /app\/index\.html/.test(x.url)); } catch { /* */ }
    if (!main) await sleep(200);
  }
  if (!main) { console.log('no main target'); killAll(); process.exit(1); }
  const cli = await Cdp.connect(main.webSocketDebuggerUrl);
  for (let i = 0; i < 60; i++) { if (await cli.eval('typeof window.star!=="undefined"').catch(() => false)) break; await sleep(250); }

  console.log('before-list:', JSON.stringify((await getJson(`http://127.0.0.1:${PORT}/json/list`)).map((t) => ({ type: t.type, url: String(t.url).slice(0, 90) })), null, 1));

  const r = await cli.eval(`window.star.invoke('live:playChannel', ${JSON.stringify(CH)})`, true, 60000).catch((e) => String(e && e.message));
  console.log('play res:', JSON.stringify(r).slice(0, 500));
  await sleep(3500);

  const after = await getJson(`http://127.0.0.1:${PORT}/json/list`);
  console.log('after-list:', JSON.stringify(after.map((t) => ({ type: t.type, url: String(t.url).slice(0, 120) })), null, 1));
  const d = await cli.eval(`window.star.invoke('live:embedDiag')`, true, 15000).catch((e) => String(e && e.message));
  console.log('embedDiag:', JSON.stringify(d, null, 1));

  await cli.eval("window.star.invoke('app:quit')").catch(() => null);
  await sleep(900);
  try { cli.close(); } catch { /* */ }
  try { proc.kill(); } catch { /* */ }
  killAll();
  process.exit(0);
})().catch((e) => { console.log('FATAL ' + (e && e.stack ? e.stack : e)); killAll(); process.exit(1); });
