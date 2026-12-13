'use strict';
/**
 * 定位 app://poster 解码失败的真实原因（v4.2.0）。
 * 拉一张真实海报 URL，分别走 app://poster 与直接 data URI，对比字节魔数。
 */
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { Cdp, waitTargets, sleep } = require('./_cdp.cjs');

const ROOT = path.join(__dirname, '..');
const PORT = 9477;

(async () => {
  try { execFileSync('taskkill', ['/F', '/IM', 'mpv.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.STARBASE_OFFLINE;
  env.STARBASE_HIDE_WINDOWS = '1';
  const proc = spawn(path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe'),
    [ROOT, `--remote-debugging-port=${PORT}`], { env, stdio: 'ignore', cwd: ROOT });

  const targets = await waitTargets(PORT, 120000);
  const t = targets.find((x) => /index\.html/.test(x.url) && !/hud/i.test(x.url)) ?? targets[0];
  const cli = await Cdp.connect(t.webSocketDebuggerUrl);
  for (let i = 0; i < 80; i++) {
    if (await cli.eval('!!document.querySelector("[data-role=sidebar]")').catch(() => false)) break;
    await sleep(300);
  }

  const r = await cli.eval(`(async () => {
    const out = {};
    try {
      const list = await window.star.invoke('discover:list', 'movie', 'hot', 0, {});
      const items = Array.isArray(list) ? list : (list && list.data ? (Array.isArray(list.data) ? list.data : list.data.items) : []);
      out.n = (items || []).length;
      out.sample = JSON.stringify((items || [])[0] || {}).slice(0, 400);
      const withPoster = (items || []).filter((x) => x && x.poster);
      out.withPoster = withPoster.length;
      if (!withPoster.length) return out;
      const raw = withPoster[0].poster;
      out.rawPoster = String(raw).slice(0, 120);
      const url = 'app://poster?u=' + encodeURIComponent(raw);
      out.url = url.slice(0, 160);

      // ① 用 fetch 读协议响应，看状态码/类型/字节长度/魔数
      try {
        const res = await fetch(url);
        out.status = res.status;
        out.ct = res.headers.get('content-type');
        out.cache = res.headers.get('cache-control');
        const ab = await res.arrayBuffer();
        const b = new Uint8Array(ab);
        out.bytes = b.length;
        out.magic = Array.from(b.slice(0, 8)).map((x) => x.toString(16).padStart(2, '0')).join(' ');
        out.textHead = ab.byteLength ? new TextDecoder().decode(b.slice(0, 120)) : '';
      } catch (e) { out.fetchErr = String(e && e.message || e); }

      // ② 走 <img>
      const img = await new Promise((res) => {
        const im = new Image();
        im.onload = () => res({ ok: true, w: im.naturalWidth, h: im.naturalHeight });
        im.onerror = (e) => res({ ok: false, err: String(e) });
        im.src = url;
        setTimeout(() => res({ ok: false, timeout: true }), 10000);
      });
      out.img = img;

      // ③ 对照：IPC 拿到的 data URI 能不能显示
      try {
        const d = await window.star.invoke('discover:poster', raw);
        out.ipcOk = !!(d && d.ok);
        if (d && d.ok) {
          out.ipcPrefix = String(d.data).slice(0, 60);
          out.ipcLen = String(d.data).length;
          const im2 = await new Promise((res) => {
            const im = new Image();
            im.onload = () => res({ ok: true, w: im.naturalWidth, h: im.naturalHeight });
            im.onerror = () => res({ ok: false });
            im.src = d.data;
            setTimeout(() => res({ ok: false, timeout: true }), 10000);
          });
          out.imgViaIpc = im2;
        }
      } catch (e) { out.ipcErr = String(e && e.message || e); }
    } catch (e) { out.err = String(e && e.message || e); }
    return out;
  })()`, true, 60000).catch((e) => ({ __cli: String(e.message) }));

  console.log(JSON.stringify(r, null, 2));
  try { cli.close(); } catch { /* */ }
  try { proc.kill(); } catch { /* */ }
  await sleep(500);
  try { execFileSync('taskkill', ['/F', '/IM', 'electron.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  process.exit(0);
})();
