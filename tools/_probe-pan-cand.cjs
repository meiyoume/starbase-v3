/**
 * 候选公共盘搜源串行探活（换词测试，验证"结果真的会变"）。
 * 严格串行 + 间隔 2s，避免并行探测被风控。
 */
const https = require('node:https');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function get(u, extra = {}) {
  return new Promise((res) => {
    const t = setTimeout(() => res({ err: 'timeout' }), 12000);
    let req;
    try {
      req = https.get(u, {
        headers: { 'User-Agent': UA, Accept: 'application/json,text/plain,*/*', 'Accept-Language': 'zh-CN,zh;q=0.9', ...extra },
      }, (r) => {
        let d = '';
        r.on('data', (c) => { d += c; });
        r.on('end', () => {
          clearTimeout(t);
          let json = null;
          try { json = JSON.parse(d); } catch { /* */ }
          const quark = d.match(/pan\.quark\.cn\/s\/[A-Za-z0-9_-]+/g) || [];
          res({
            status: r.statusCode,
            len: d.length,
            json: !!json,
            quark: quark.length,
            uniq: new Set(quark).size,
            keys: json && typeof json === 'object' ? Object.keys(json).slice(0, 6).join(',') : '',
            head: d.slice(0, 100).replace(/\s+/g, ' '),
          });
        });
      });
      req.on('error', (e) => { clearTimeout(t); res({ err: e.message }); });
      req.setTimeout(11000, () => { req.destroy(new Error('socket timeout')); });
    } catch (e) { clearTimeout(t); res({ err: e.message }); }
  });
}

/** 候选：都是 PanSou 兼容协议或公开 JSON 接口 */
const CANDIDATES = [
  { name: 'pansou-252035', url: (k) => `https://so.252035.xyz/api/search?kw=${encodeURIComponent(k)}&cloud_types=quark` },
  { name: 'so.252035-nohttps', url: (k) => `https://so.252035.xyz/api/search?kw=${encodeURIComponent(k)}` },
  { name: 'pansou.ddys.io', url: (k) => `https://pansou.ddys.io/api/search?kw=${encodeURIComponent(k)}&cloud_types=quark` },
  { name: 'api.pansou.cc', url: (k) => `https://api.pansou.cc/api/search?kw=${encodeURIComponent(k)}` },
  { name: 'pansou.2110000.xyz', url: (k) => `https://pansou.2110000.xyz/api/search?kw=${encodeURIComponent(k)}` },
  { name: 'so.pansou.pro', url: (k) => `https://so.pansou.pro/api/search?kw=${encodeURIComponent(k)}` },
];

(async () => {
  for (const c of CANDIDATES) {
    console.log(`\n=== ${c.name} ===`);
    const r1 = await get(c.url('流浪地球'));
    console.log(`  [流浪地球] ${JSON.stringify(r1).slice(0, 230)}`);
    await sleep(2000);
    const r2 = await get(c.url('黑球'));
    console.log(`  [黑球    ] ${JSON.stringify(r2).slice(0, 230)}`);
    const differs = r1.len !== r2.len || r1.uniq !== r2.uniq;
    console.log(`  → 换词变化: ${differs ? 'YES' : 'NO(可疑)'}`);
    await sleep(2500);
  }
})();
