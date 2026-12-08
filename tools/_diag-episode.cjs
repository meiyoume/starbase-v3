'use strict';
/**
 * 量「切集（selectEpisode）」到底卡在哪一步。
 *
 *   node tools/_diag-episode.cjs
 *
 * 用 dist 里的真实 QuarkService 对着本地 mock 跑：
 *   playShare(第1集) → selectEpisode(第2集) → selectEpisode(第1集)
 * 每一步打印耗时，定位"卡死"是在转存、直链、还是流会话。
 */
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');

const ROOT = path.join(__dirname, '..');
const SHOTS = path.join(ROOT, 'shots');
const VIDEO = path.join(SHOTS, 'testvideo-big.mp4');

const { QuarkService } = require(path.join(ROOT, 'dist', 'main', 'quark', 'service.js'));
const { RateLimitedHttpClient } = require(path.join(ROOT, 'dist', 'main', 'net', 'http-client.js'));

const V = fs.readFileSync(VIDEO);
const SHARE_ID = 'aBcD1234efGh';
const PASSCODE = 'x7k9';
const STOKEN = 'stoken-mock-0001';

function json(res, o) {
  const b = JSON.stringify(o);
  res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(b) });
  res.end(b);
}

async function main() {
  const t0 = Date.now();
  const mark = (l) => console.log(`  ${String(Date.now() - t0).padStart(5)}ms  ${l}`);

  const cdn = http.createServer((req, res) => {
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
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

  const SHARE = [
    { fid: 'sf-ep1', name: 'a.S01E01.mp4', size: V.length, file_type: 1, share_fid_token: 't1' },
    { fid: 'sf-ep2', name: 'a.S01E02.mp4', size: V.length, file_type: 1, share_fid_token: 't2' },
  ];
  const cloud = new Map();
  let n = 1, dirReady = false;
  const DIR = 'dir-x';
  const api = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    if (p === '/account/info') return json(res, { code: 0, data: { nickname: 'n', member_type: '1', used_size: 1, total_size: 2 } });
    if (p.includes('sharepage/token')) {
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
        mark(`  <mock> save ${JSON.stringify(j.fid_list)} → ${out.map((o) => o.fid).join(',')}`);
        json(res, { code: 0, data: { list: out } });
      });
      return;
    }
    if (p === '/file/sort') {
      const pd = u.searchParams.get('pdir_fid') || '0';
      if (pd === '0') return json(res, { code: 0, data: { list: dirReady ? [{ fid: DIR, file_name: '星幕缓存', file_type: 0, size: 0 }] : [] } });
      return json(res, { code: 0, data: { list: [...cloud.values()].map((f) => ({ fid: f.fid, file_name: f.name, file_type: 1, size: f.size })) } });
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
        mark(`  <mock> download ${fid} (${meta ? meta.name : '?'})`);
        json(res, { code: 0, data: { list: [{ fid, file_name: meta ? meta.name : 'x.mp4', size: meta ? meta.size : V.length, download_url: `http://127.0.0.1:${cdnPort}/d/${fid}`, video_list: [] }] } });
      });
      return;
    }
    if (p === '/file/delete') { return json(res, { code: 0, data: {} }); }
    if (p === '/file/search') return json(res, { code: 0, data: { list: [] } });
    return json(res, { code: 40400, message: p });
  });
  const apiPort = await new Promise((r) => api.listen(0, '127.0.0.1', () => r(api.address().port)));

  const tmp = path.join(SHOTS, '_diag-episode');
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });

  const svc = new QuarkService({
    userDataDir: tmp,
    client: new RateLimitedHttpClient(),
    endpoint: { apiBase: `http://127.0.0.1:${apiPort}`, shareBase: `http://localhost:${apiPort}` },
    cacheRoot: path.join(tmp, 'cache'),
    log: (m) => console.log(`  ${String(Date.now() - t0).padStart(5)}ms  [log] ${m}`),
  });
  await svc.start();
  svc.api.setSession({ cookie: '__pus=a; __puus=b', userAgent: 'UA' });
  mark('就绪');

  const text = `链接：https://pan.quark.cn/s/${SHARE_ID} 提取码：${PASSCODE}`;

  let t = Date.now();
  const p1 = await svc.playShare(text);
  mark(`playShare → ${p1.ok ? `第 ${p1.data.index + 1} 集` : p1.error.message}（${Date.now() - t}ms）`);

  t = Date.now();
  const p2 = await Promise.race([
    svc.selectEpisode(1),
    new Promise((r) => setTimeout(() => r({ ok: false, error: { message: '⏱ 30s 超时（这就是卡死点）' } }), 30000)),
  ]);
  mark(`selectEpisode(2) → ${p2.ok ? `第 ${p2.data.index + 1} 集` : p2.error.message}（${Date.now() - t}ms）`);

  t = Date.now();
  const p3 = await Promise.race([
    svc.selectEpisode(0),
    new Promise((r) => setTimeout(() => r({ ok: false, error: { message: '⏱ 30s 超时' } }), 30000)),
  ]);
  mark(`selectEpisode(1) → ${p3.ok ? `第 ${p3.data.index + 1} 集` : p3.error.message}（${Date.now() - t}ms）`);

  await svc.disposeForExit();
  cdn.close(); api.close();
}

main().catch((e) => { console.error(e); process.exit(1); });
