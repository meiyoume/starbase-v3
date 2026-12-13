/**
 * PanSou 公共源探活（v4.0.2）：真实网络，3 个片名 × 候选域名。
 *
 * 判据：返回 JSON 里有 `merged_by_type.quark`（或旧版 results.links），
 * 且能抠出 `pan.quark.cn/s/<id>`。**只要 3 个词都 0 条就直接淘汰**，
 * 绝不把恒空/死活源塞进默认列表。
 */
const http = require('node:http');
const https = require('node:https');

const KWS = ['流浪地球', '繁花', '沙丘'];
const CANDIDATES = [
  { id: 'so-252035', name: 'PanSou 公共盘搜', url: 'https://so.252035.xyz/api/search?kw={kw}&cloud_types=quark' },
  { id: 'so-252035-alt', name: 'PanSou 公共盘搜(备用域)', url: 'https://sou.252035.xyz/api/search?kw={kw}&cloud_types=quark' },
  { id: 'pansou-app', name: 'pansou.app', url: 'https://pansou.app/api/search?kw={kw}&cloud_types=quark' },
  { id: 'pansou-us', name: 'pansou.us', url: 'https://pansou.us/api/search?kw={kw}&cloud_types=quark' },
  { id: 'pansou-cc', name: 'pansou.cc', url: 'https://pansou.cc/api/search?kw={kw}&cloud_types=quark' },
  { id: 'ps-252035', name: 'ps.252035.xyz', url: 'https://ps.252035.xyz/api/search?kw={kw}&cloud_types=quark' },
];

function get(url, timeout = 9000) {
  return new Promise((resolve) => {
    const mod = url.startsWith('https') ? https : http;
    const t0 = Date.now();
    const req = mod.get(url, {
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Starbase/4.0.2',
        accept: 'application/json,text/plain,*/*',
      },
    }, (res) => {
      let b = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { b += c; if (b.length > 4_000_000) { try { req.destroy(); } catch { /* */ } } });
      res.on('end', () => resolve({ status: res.statusCode, ms: Date.now() - t0, body: b }));
    });
    req.on('error', (e) => resolve({ status: 0, ms: Date.now() - t0, body: '', err: String(e.message || e) }));
    req.setTimeout(timeout, () => { try { req.destroy(); } catch { /* */ } });
  });
}

function countQuark(body) {
  let j = null;
  try { j = JSON.parse(body); } catch { return { json: false, n: 0 }; }
  const d = j && j.data;
  const merged = d && d.merged_by_type && Array.isArray(d.merged_by_type.quark) ? d.merged_by_type.quark : [];
  let n = 0;
  for (const it of merged) if (/pan\.quark\.cn\/s\/[a-z0-9]+/i.test(String(it && it.url || ''))) n++;
  if (!n && Array.isArray(d && d.results)) {
    for (const r of d.results) for (const l of (Array.isArray(r.links) ? r.links : [])) {
      if (/pan\.quark\.cn\/s\/[a-z0-9]+/i.test(String(l && l.url || ''))) n++;
    }
  }
  return { json: true, n, keys: Object.keys(d || {}).slice(0, 8) };
}

(async () => {
  for (const c of CANDIDATES) {
    const rows = [];
    for (const kw of KWS) {
      const url = c.url.replace('{kw}', encodeURIComponent(kw));
      const r = await get(url);
      const n = r.status === 200 ? countQuark(r.body) : { json: false, n: 0 };
      rows.push({ kw, status: r.status, ms: r.ms, n: n.n, json: n.json, err: r.err || '', keys: n.keys });
      await new Promise((x) => setTimeout(x, 1500));
    }
    const okAll = rows.every((x) => x.n > 0);
    console.log(`${okAll ? 'KEEP' : 'DROP'} ${c.id.padEnd(16)} ${rows.map((x) => `${x.kw}:${x.status}/${x.n}`).join('  ')}`);
    for (const x of rows) if (!x.n) console.log(`      ${x.kw} status=${x.status} ${x.ms}ms ${x.err} keys=${JSON.stringify(x.keys)}`);
  }
})();
