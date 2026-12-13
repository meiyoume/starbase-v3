/**
 * v4.0.3 搜盘相关性过滤 + 多源探测（真实网络，串行、间隔 ≥2s，绝不并发）。
 *
 * 对 3 个片名各打一次，报告：命中条数、Tier 分布、被过滤掉的 Tier 0 例子、
 * 每条结果的源名+渠道名。只读，不写用户盘。
 */
const https = require('node:https');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const { rankPanResources, panRelevance } = require(path.join(ROOT, 'dist', 'shared', 'discover.js'));
const { parsePansou, parseYunso } = require(path.join(ROOT, 'dist', 'main', 'discover', 'pan-parse.js'));

const KWS = ['突如其来', '流浪地球', '逃出布迪秀'];
const SOURCES = [
  { id: 'so-252035', name: 'PanSou 公共盘搜', url: (k) => `https://so.252035.xyz/api/search?kw=${encodeURIComponent(k)}&cloud_types=quark`, parse: parsePansou },
  { id: 'yunso', name: '云搜聚合', url: (k) => `https://www.yunso.net/api/opensearch.php?wd=${encodeURIComponent(k)}&mode=90001`, parse: parseYunso },
];

function get(url, timeout = 20000) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const req = https.get(url, {
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        accept: 'application/json,text/plain,*/*',
        'accept-language': 'zh-CN,zh;q=0.9',
      },
    }, (res) => {
      let b = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { b += c; if (b.length > 4e6) { try { req.destroy(); } catch { /* */ } } });
      res.on('end', () => resolve({ status: res.statusCode, ms: Date.now() - t0, body: b }));
    });
    req.on('error', (e) => resolve({ status: 0, ms: Date.now() - t0, body: '', err: String(e.message || e) }));
    req.setTimeout(timeout, () => { try { req.destroy(); } catch { /* */ } });
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const killMpv = () => { try { execFileSync('taskkill', ['/F', '/IM', 'mpv.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ } };

(async () => {
  killMpv();
  const probe = [];
  for (const kw of KWS) {
    console.log(`\n=== 《${kw}》 ===`);
    for (const src of SOURCES) {
      const r = await get(src.url(kw));
      let items = [];
      let err = r.err || '';
      if (r.status === 200) {
        try {
          items = src.parse(JSON.parse(r.body), src.name);
        } catch (e) { err = 'parse: ' + (e && e.message); }
      } else if (!err) {
        err = `HTTP ${r.status}`;
      }
      const ranked = rankPanResources(items, [], kw);
      const tiers = items.map((it) => panRelevance(`${it.title} ${it.badges.join(' ')}`, kw));
      const t0 = tiers.filter((t) => t === 0).length;
      const t1 = tiers.filter((t) => t === 1).length;
      const t2 = tiers.filter((t) => t === 2).length;
      const t3 = tiers.filter((t) => t === 3).length;
      console.log(`  ${src.name}: ${r.status} ${r.ms}ms 原始 ${items.length} 条 → 保留 ${ranked.items.length} 条`
        + ` (T3=${t3} T2=${t2} T1=${t1} T0=${t0})${ranked.weak ? ' 【weak：全是模糊关联】' : ''}${err ? ' ERR=' + err : ''}`);
      const dropped = items.filter((_, i) => tiers[i] === 0).slice(0, 3);
      if (dropped.length) console.log(`    已丢弃 Tier0 例：${dropped.map((x) => x.title.slice(0, 28)).join(' | ')}`);
      const top = ranked.items.slice(0, 3);
      for (const it of top) console.log(`    保留: ${it.title.slice(0, 34)}  [${it.source}]`);
      probe.push({ kw, src: src.id, status: r.status, raw: items.length, kept: ranked.items.length, tiers: [t3, t2, t1, t0], weak: !!ranked.weak });
      /** 串行 + 间隔：绝不同时打两个源（防封 IP） */
      await sleep(2200);
    }
  }
  console.log('\n=== 探活汇总 ===');
  for (const p of probe) {
    const okSrc = p.status === 200 && p.raw > 0;
    console.log(`${okSrc ? '[OK]  ' : '[FAIL]'} ${p.src.padEnd(12)} ${p.kw.padEnd(8)} ${p.status} 原始${p.raw} 保留${p.kept} T3/T2/T1/T0=${p.tiers.join('/')}`);
  }
  const usable = new Set(probe.filter((p) => p.status === 200 && p.raw > 0).map((p) => p.src));
  console.log(`\n真实可用源：${[...usable].join(' / ') || '(无)'}  → 共 ${usable.size} 个`);
  process.exit(0);
})();
