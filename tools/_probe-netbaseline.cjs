/** 网络基线 + 目标站 TCP/TLS 握手诊断 */
const https = require('node:https');
const net = require('node:net');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function get(u, label) {
  return new Promise((res) => {
    const t = setTimeout(() => { console.log(`  ${label}: TIMEOUT`); res(); }, 12000);
    try {
      const req = https.get(u, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (r) => {
        let d = '';
        r.on('data', (c) => { d += c; });
        r.on('end', () => { clearTimeout(t); console.log(`  ${label}: ${r.statusCode} len=${d.length}`); res(d); });
      });
      req.on('error', (e) => { clearTimeout(t); console.log(`  ${label}: ERR ${e.message.slice(0, 90)}`); res(); });
      req.setTimeout(11000, () => req.destroy(new Error('sock timeout')));
    } catch (e) { clearTimeout(t); console.log(`  ${label}: THROW ${e.message}`); res(); }
  });
}

function tcp(host, port = 443) {
  return new Promise((res) => {
    const t = setTimeout(() => { console.log(`  tcp ${host}:${port}: TIMEOUT`); res(); }, 8000);
    const s = net.connect({ host, port }, () => {
      clearTimeout(t);
      console.log(`  tcp ${host}:${port}: OK (${Date.now() - t0}ms)`);
      s.destroy(); res();
    });
    const t0 = Date.now();
    s.on('error', (e) => { clearTimeout(t); console.log(`  tcp ${host}:${port}: ERR ${e.message.slice(0, 60)}`); res(); });
    s.setTimeout(7000, () => { s.destroy(); clearTimeout(t); console.log(`  tcp ${host}:${port}: STIMEOUT`); res(); });
  });
}

(async () => {
  console.log('=== 网络基线（应该都通）===');
  await get('https://www.douban.com/', 'douban');
  await sleep(300);
  await get('https://pan.quark.cn/', 'quark');
  await sleep(300);
  await get('https://tv.cctv.com/', 'cctv');

  console.log('\n=== 目标站 TCP ===');
  await tcp('so.252035.xyz', 443);
  await tcp('www.yunso.net', 443);
  await tcp('pansou.2110000.xyz', 443);
})();
