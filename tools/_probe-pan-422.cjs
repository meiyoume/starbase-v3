/**
 * 搜盘源真机探活（严格串行，避免同域并发被风控）。
 * 每个源换 3 个词，记录：状态码 / JSON 与否 / 命中数 / 是否含 pan.quark.cn/s/
 */
const https = require('node:https');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function get(u, headers) {
  return new Promise((res) => {
    const t = setTimeout(() => res({ err: 'timeout' }), 20000);
    let req;
    try {
      req = https.get(u, { headers }, (r) => {
        let d = '';
        r.on('data', (c) => { d += c; });
        r.on('end', () => {
          clearTimeout(t);
          let json = null;
          try { json = JSON.parse(d); } catch { /* 非 JSON */ }
          const quark = (d.match(/pan\.quark\.cn\/s\/[A-Za-z0-9]+/g) || []);
          res({
            status: r.statusCode,
            len: d.length,
            json: !!json,
            quark: quark.length,
            uniqQuark: new Set(quark).size,
            head: d.slice(0, 120).replace(/\s+/g, ' '),
          });
        });
      });
      req.on('error', (e) => { clearTimeout(t); res({ err: e.message }); });
      req.setTimeout(19000, () => { req.destroy(new Error('socket timeout')); });
    } catch (e) { clearTimeout(t); res({ err: e.message }); }
  });
}

const KWS = ['流浪地球', '黑球', '沙丘2'];

const SOURCES = [
  {
    name: 'yunso',
    url: (kw) => `https://www.yunso.net/api/opensearch.php?wd=${encodeURIComponent(kw)}&mode=90001`,
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Referer': 'https://www.yunso.net/',
      'X-Requested-With': 'XMLHttpRequest',
      'Accept': 'application/json, text/javascript, */*; q=0.01',
    },
  },
  {
    name: 'so252035',
    url: (kw) => `https://so.252035.xyz/api/search?kw=${encodeURIComponent(kw)}&cloud_types=quark`,
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Accept': 'application/json, text/plain, */*',
    },
  },
];

(async () => {
  for (const src of SOURCES) {
    console.log(`\n=== ${src.name} ===`);
    for (const kw of KWS) {
      const t0 = Date.now();
      const r = await get(src.url(kw), src.headers);
      const ms = Date.now() - t0;
      console.log(`  [${kw}] ${ms}ms ${JSON.stringify(r).slice(0, 210)}`);
      await sleep(1800);
    }
  }
})();
