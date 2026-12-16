/** pansou.io 深验：换词变化 + 速度 + 结构解析 */
const https = require('node:https');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function req(u) {
  return new Promise((res) => {
    const t0 = Date.now();
    const t = setTimeout(() => res({ err: 'timeout', ms: Date.now() - t0 }), 15000);
    const r = https.get(u, {
      headers: { 'User-Agent': UA, Accept: 'application/json,text/plain,*/*', 'Accept-Language': 'zh-CN,zh;q=0.9' },
    }, (resp) => {
      let d = '';
      resp.on('data', (c) => { d += c; });
      resp.on('end', () => {
        clearTimeout(t);
        let json = null;
        try { json = JSON.parse(d); } catch { /* */ }
        res({ status: resp.statusCode, len: d.length, json, ms: Date.now() - t0 });
      });
    });
    r.on('error', (e) => { clearTimeout(t); res({ err: e.message.slice(0, 60), ms: Date.now() - t0 }); });
    r.setTimeout(14000, () => r.destroy(new Error('sock')));
  });
}

const KWS = ['流浪地球', '黑球', '沙丘2', '繁花'];

(async () => {
  for (const kw of KWS) {
    const r = await req(`https://api.pansou.io/api/search?kw=${encodeURIComponent(kw)}`);
    if (r.err) { console.log(`[${kw}] ERR ${r.err}`); await sleep(2000); continue; }
    const d = r.json;
    const types = d && d.data ? Object.keys(d.data.merged_by_type || {}).join(',') : (d ? Object.keys(d).join(',') : 'null');
    const quarkArr = d && d.data && d.data.merged_by_type ? (d.data.merged_by_type.quark || []) : [];
    console.log(`[${kw}] ${r.ms}ms len=${r.len} total=${d && d.data ? d.data.total : '?'} types=${types} quark=${quarkArr.length}`);
    if (quarkArr.length) {
      const s = quarkArr[0];
      console.log(`    sample keys: ${Object.keys(s).join(',')}`);
      console.log(`    sample: ${JSON.stringify(s).slice(0, 300)}`);
    }
    await sleep(2200);
  }
})();
