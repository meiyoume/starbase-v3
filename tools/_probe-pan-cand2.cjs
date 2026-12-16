/** 候选源批量探活（单关键词快速筛，严格串行 + 1.5s 间隔） */
const https = require('node:https');
const http = require('node:http');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function req(u, extra = {}) {
  return new Promise((res) => {
    const mod = u.startsWith('https') ? https : http;
    const t = setTimeout(() => res({ err: 'timeout' }), 9000);
    try {
      const r = mod.get(u, {
        headers: { 'User-Agent': UA, Accept: 'application/json,text/plain,*/*', 'Accept-Language': 'zh-CN,zh;q=0.9', ...extra },
      }, (resp) => {
        let d = '';
        resp.on('data', (c) => { d += c; });
        resp.on('end', () => {
          clearTimeout(t);
          let json = null;
          try { json = JSON.parse(d); } catch { /* */ }
          const q = d.match(/pan\.quark\.cn\/s\/[A-Za-z0-9_-]+/g) || [];
          res({ status: resp.statusCode, len: d.length, json: !!json, quark: new Set(q).size, head: d.slice(0, 80).replace(/\s+/g, ' ') });
        });
      });
      r.on('error', (e) => { clearTimeout(t); res({ err: e.message.slice(0, 50) }); });
      r.setTimeout(8000, () => r.destroy(new Error('sock')));
    } catch (e) { clearTimeout(t); res({ err: e.message.slice(0, 50) }); }
  });
}

const KW = encodeURIComponent('流浪地球');
const CAND = [
  ['http-so252035', `http://so.252035.xyz/api/search?kw=${KW}&cloud_types=quark`],
  ['pansou.com', `https://so.pansou.com/api/search?kw=${KW}`],
  ['pansou.io', `https://api.pansou.io/api/search?kw=${KW}`],
  ['pansou.xueqi', `https://pansou.xueqi.tech/api/search?kw=${KW}`],
  ['pansearch.me', `https://www.pansearch.me/api/search?kw=${KW}`],
  ['kkksou', `https://kkksou.com/api/search?kw=${KW}`],
  ['upyunso', `https://api.upyunso.com/search?kw=${KW}`],
  ['pansou.cc', `https://pansou.cc/api/search?kw=${KW}`],
  ['252035-ip', `https://so.252035.xyz/api/search?kw=${KW}&res=merge&src=all`],
  ['pansou.td', `https://pansou.td/api/search?kw=${KW}`],
];

(async () => {
  for (const [name, u] of CAND) {
    const r = await req(u);
    const ok = r && r.json && r.quark > 0;
    console.log(`${ok ? '★★' : '  '} ${name.padEnd(16)} ${JSON.stringify(r).slice(0, 175)}`);
    await sleep(1500);
  }
})();
