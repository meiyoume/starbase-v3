'use strict';
/**
 * 量「粘贴 → 拿到流地址」这段到底花在哪儿。
 *
 *   node tools/_diag-playchain.cjs
 *
 * 用 dist 里的**真实** QuarkService（不走 Electron，只不碰窗口），
 * 对着本地 mock 跑一遍，逐步打印耗时。零外网。
 */
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const crypto = require('node:crypto');

const ROOT = path.join(__dirname, '..');
const SHOTS = path.join(ROOT, 'shots');
const VIDEO = path.join(SHOTS, 'testvideo-big.mp4');

const { QuarkService } = require(path.join(ROOT, 'dist', 'main', 'quark', 'service.js'));
const { RateLimitedHttpClient } = require(path.join(ROOT, 'dist', 'main', 'net', 'http-client.js'));
const { ok } = require(path.join(ROOT, 'dist', 'shared', 'types.js'));

const V = fs.readFileSync(VIDEO);
const SHARE_ID = 'aBcD1234efGh';
const PASSCODE = 'x7k9';
const STOKEN = 'stoken-mock-0001';
const hits = [];

function json(res, o) {
  const b = JSON.stringify(o);
  res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(b) });
  res.end(b);
}
function entryOf(f) { return { fid: f.fid, file_name: f.name, file_type: 1, size: f.size, updated_at: Date.now() }; }

async function main() {
  const t0 = Date.now();
  const mark = (label) => console.log(`  ${String(Date.now() - t0).padStart(5)}ms  ${label}`);

  // ---- mock CDN ----
  const cdn = http.createServer((req, res) => {
    const rh = String(req.headers.range || '');
    const m = /^bytes=(\d*)-(\d*)$/.exec(rh);
    let s = 0, e = V.length - 1;
    if (m) {
      if (m[1] === '') s = Math.max(0, V.length - parseInt(m[2] || '0', 10));
      else { s = parseInt(m[1], 10); if (m[2]) e = Math.min(V.length - 1, parseInt(m[2], 10)); }
    }
    const body = V.subarray(s, e + 1);
    res.writeHead(206, {
      'Content-Type': 'video/mp4', 'Content-Length': String(body.length),
      'Content-Range': `bytes ${s}-${e}/${V.length}`, 'Accept-Ranges': 'bytes',
    });
    res.end(body);
  });
  const cdnPort = await new Promise((r) => cdn.listen(0, '127.0.0.1', () => r(cdn.address().port)));

  // ---- mock API ----
  const SHARE = [
    { fid: 'sf-ep1', name: 'a.S01E01.mp4', size: V.length, file_type: 1, share_fid_token: 't1' },
    { fid: 'sf-ep2', name: 'a.S01E02.mp4', size: V.length, file_type: 1, share_fid_token: 't2' },
  ];
  const cloud = new Map();
  let n = 1;
  let dirReady = false;
  const DIR = 'dir-x';
  const api = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    hits.push({ p, at: Date.now() - t0 });
    if (p === '/account/info') {
      return json(res, { code: 0, data: { nickname: 'n', member_type: '1', used_size: 1, total_size: 2 } });
    }
    if (p.endsWith('/share/like/../token') || p.includes('sharepage/token')) {
      let b = ''; req.on('data', (c) => { b += c; });
      req.on('end', () => json(res, { code: 0, data: { stoken: STOKEN } }));
      return;
    }
    if (p.includes('sharepage/detail')) return json(res, { code: 0, data: { list: SHARE } });
    if (p.includes('sharepage/save')) {
      let b = ''; req.on('data', (c) => { b += c; });
      req.on('end', () => {
        let j = {}; try { j = JSON.parse(b || '{}'); } catch { /* */ }
        const out = [];
        for (const f of (j.fid_list || [])) {
          const fid = 'cf-' + (n++);
          const src = SHARE.find((x) => x.fid === f);
          cloud.set(fid, { fid, name: src.name, size: src.size });
          out.push({ fid, file_name: src.name, pdir_fid: DIR });
        }
        json(res, { code: 0, data: { list: out } });
      });
      return;
    }
    if (p === '/file/sort') {
      const pd = u.searchParams.get('pdir_fid') || '0';
      if (pd === '0') return json(res, { code: 0, data: { list: dirReady ? [{ fid: DIR, file_name: '星幕缓存', file_type: 0, size: 0 }] : [] } });
      return json(res, { code: 0, data: { list: [...cloud.values()].map(entryOf) } });
    }
    if (p === '/file' && req.method === 'POST') {
      let b = ''; req.on('data', (c) => { b += c; });
      req.on('end', () => { dirReady = true; json(res, { code: 0, data: { fid: DIR } }); });
      return;
    }
    if (p === '/file/download') {
      let b = ''; req.on('data', (c) => { b += c; });
      req.on('end', () => {
        let j = {}; try { j = JSON.parse(b || '{}'); } catch { /* */ }
        const fid = (j.fids || [])[0];
        const meta = cloud.get(fid);
        const url = `http://127.0.0.1:${cdnPort}/d/${fid}`;
        json(res, { code: 0, data: { list: [{ fid, file_name: meta ? meta.name : 'x.mp4', size: meta ? meta.size : V.length, download_url: url, video_list: [] }] } });
      });
      return;
    }
    if (p === '/file/delete') { return json(res, { code: 0, data: {} }); }
    if (p === '/file/search') { return json(res, { code: 0, data: { list: [] } }); }
    return json(res, { code: 40400, message: p });
  });
  const apiPort = await new Promise((r) => api.listen(0, '127.0.0.1', () => r(api.address().port)));
  mark(`mock 就绪 cdn=${cdnPort} api=${apiPort}`);

  const tmp = path.join(SHOTS, '_diag-playchain');
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });

  const svc = new QuarkService({
    userDataDir: tmp,
    client: new RateLimitedHttpClient(),
    endpoint: { apiBase: `http://127.0.0.1:${apiPort}`, shareBase: `http://127.0.0.1:${apiPort}` },
    cacheRoot: path.join(tmp, 'cache'),
    log: (m) => console.log(`  ${String(Date.now() - t0).padStart(5)}ms  [log] ${m}`),
  });
  await svc.start();
  mark('service.start');

  // 直接给一份"已验证"的会话（绕过 safeStorage）
  svc.api.setSession({ cookie: '__pus=a; __puus=b', userAgent: 'UA' });
  mark('session 注入');

  const text = `链接：https://pan.quark.cn/s/${SHARE_ID} 提取码：${PASSCODE}`;

  const tResolve = Date.now();
  const res = await svc.resolve(text);
  mark(`resolve → ${res.ok ? `kind=${res.data.kind} 集数=${res.data.episodes.length}` : res.error.message}（${Date.now() - tResolve}ms）`);
  if (!res.ok) { console.log(JSON.stringify(res, null, 2)); process.exit(1); }

  const tPlay = Date.now();
  const play = await svc.playShare(text);
  mark(`playShare → ${play.ok ? 'OK' : play.error.message}（${Date.now() - tPlay}ms）`);
  if (play.ok) console.log('  streamUrl = ' + play.data.streamUrl.replace(/\/s\/[0-9a-f]+/, '/s/<token>'));

  console.log('\n  请求时间线：');
  for (const h of hits) console.log(`    ${String(h.at).padStart(5)}ms  ${h.p}`);

  await svc.disposeForExit();
  cdn.close(); api.close();
}

main().catch((e) => { console.error(e); process.exit(1); });
