/**
 * v4.0.1 硬数据实测（静默：零抢焦点 / 零动鼠标 / 零弹窗）。
 *
 *  ① 冷启动 → 首屏海报网格 + 前 6 张解码完成 的毫秒数
 *  ② 旧 v3 fx 配置迁移 → `fx:get` 全关（开局前先写一份全开的 v3 文件）
 *  ③ 串行搜盘 3 个片名：真实命中条数 / 耗时；再来一次验证 30 分钟磁盘缓存秒回
 *  ④ 退出零残留 + 全程抢前台次数（PowerShell 采样前台进程名）
 *
 * RIFE 补帧数据由 tools/verify-rife-app.cjs 单独测（这里不重复跑视频）。
 */
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const { spawn, execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const PORT = 9473;
const APPDATA = process.env.APPDATA || '';
const USERDATA = path.join(APPDATA, 'starbase-v3');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getJson(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let b = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { b += c; });
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    req.setTimeout(4000, () => req.destroy(new Error('timeout')));
  });
}

function countProc(name) {
  try {
    const out = execFileSync('tasklist', ['/nh', '/fo', 'csv', '/FI', `IMAGENAME eq ${name}`], {
      encoding: 'utf8', windowsHide: true, timeout: 3000,
    });
    return out.split(/\r?\n/).filter((l) => new RegExp(`^"${name.replace('.', '\\.')}"`, 'i').test(l.trim())).length;
  } catch { return 0; }
}

/** 全开的 v3 配置：迁移必须把它整份归零 */
const V3_ALL_ON = {
  smoothMotion: 'fps60', engine: 'rife', sharpen: 'strong', scaleQuality: 'ultra',
  deband: true, colorStyle: 'warm', hdrAuto: true, fpsOsd: true, schemaVersion: 3,
};

(async () => {
  const results = [];
  const data = {};
  const ok = (label, pass, detail) => {
    results.push({ label, pass, detail: detail ?? '' });
    console.log(`  [${pass ? 'PASS' : 'FAIL'}] ${label}${detail ? ' — ' + detail : ''}`);
  };
  const cleanup = () => {
    for (const img of ['electron.exe', 'mpv.exe', 'Starbase.exe']) {
      try { execFileSync('taskkill', ['/F', '/IM', img], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
    }
  };

  cleanup();
  await sleep(800);

  /* ---------- 前置：把 fx 配置写成 v3 全开（备份原文件） ---------- */
  const fxPath = path.join(USERDATA, 'fx-settings.json');
  try {
    if (fs.existsSync(fxPath)) fs.copyFileSync(fxPath, path.join(ROOT, 'tmp', 'fx-settings.backup-v401.json'));
  } catch { /* */ }
  fs.mkdirSync(USERDATA, { recursive: true });
  fs.writeFileSync(fxPath, JSON.stringify(V3_ALL_ON, null, 2), 'utf8');

  /* ---------- 抢前台采样器 ---------- */
  const focusLog = path.join(ROOT, 'tmp', 'focus-watch.log');
  try { fs.unlinkSync(focusLog); } catch { /* */ }
  const watcher = spawn('powershell', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', path.join(ROOT, 'tools', '_focus-watch.ps1'),
    '-Seconds', '240', '-Out', focusLog,
  ], { stdio: 'ignore', windowsHide: true });
  watcher.on('error', () => { /* */ });

  const exe = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  const t0 = Date.now();
  const proc = spawn(fs.existsSync(exe) ? exe : 'electron', [ROOT, `--remote-debugging-port=${PORT}`], {
    env: { ...process.env, STARBASE_HIDE_WINDOWS: '1', STARBASE_LOG: '1' },
    cwd: ROOT, stdio: 'ignore',
  });
  proc.on('error', () => { /* */ });

  let list = null;
  let t = null;
  for (let i = 0; i < 150 && !t; i++) {
    try { list = await getJson(`http://127.0.0.1:${PORT}/json/list`); } catch { list = null; }
    t = list && list.find((x) => /app\/index\.html/.test(x.url));
    if (!t) await sleep(60);
  }
  if (!t) { console.log('FAIL 主窗口起不来'); cleanup(); process.exit(1); }
  const tCdp = Date.now() - t0;

  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r, j) => {
    ws.addEventListener('open', () => r(), { once: true });
    ws.addEventListener('error', () => j(new Error('ws')), { once: true });
  });
  let id = 1;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    let m;
    try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  });
  const send = (method, params = {}, timeout = 60000) => new Promise((res, rej) => {
    const myId = id++;
    const tm = setTimeout(() => { pending.delete(myId); rej(new Error('timeout ' + method)); }, timeout);
    pending.set(myId, (m) => { clearTimeout(tm); res(m.result); });
    ws.send(JSON.stringify({ id: myId, method, params }));
  });
  const ev = async (expr, timeout = 60000) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true, userGesture: true }, timeout);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result && r.result.value;
  };

  /* ---------- ① 冷启动 → 6 张海报解码完成 ---------- */
  const POLL = `(() => {
    const cards = document.querySelectorAll('.posters .pc');
    const imgs = [...document.querySelectorAll('.posters .pc-art img')];
    const done = imgs.filter((i) => i.complete && i.naturalWidth > 0).length;
    return { cards: cards.length, imgs: imgs.length, done, now: Math.round(performance.now()) };
  })()`;
  let st = null;
  let t6 = -1;
  for (let i = 0; i < 600; i++) {
    st = await ev(POLL).catch(() => null);
    if (st && st.done >= 6) { t6 = Date.now() - t0; break; }
    await sleep(40);
  }
  ok('冷启动到「首屏列表 + 前 6 张海报」< 1500ms', t6 >= 0 && t6 <= 1500,
    t6 >= 0 ? `${t6}ms（CDP 就绪 ${tCdp}ms，页面内 ${st && st.now}ms，卡片 ${st && st.cards} 张 / 已解码 ${st && st.done} 张）` : '等 24s 仍未凑齐 6 张');
  const marks = await ev(`Object.fromEntries(performance.getEntriesByType('mark')
    .filter((m) => m.name.startsWith('sbx:'))
    .map((m) => [m.name, Math.round(m.startTime)]))`).catch(() => null);
  console.log(`    页面内锚点：${JSON.stringify(marks)}`);
  data.boot = { t6, tCdp, page: st && st.now, cards: st && st.cards, done: st && st.done, marks };

  /* ---------- ② v3 → v4 迁移 ---------- */
  const fxp = await ev("window.star.invoke('fx:get')").then((r) => (r && r.ok ? r.data : r)).catch(() => null);
  const allOff = !!fxp
    && fxp.smoothMotion === 'off' && fxp.engine === 'auto' && fxp.sharpen === 'off'
    && fxp.scaleQuality === 'eco' && fxp.deband === false && fxp.colorStyle === 'natural'
    && fxp.hdrAuto === false && fxp.fpsOsd === false;
  ok('旧 v3 全开配置迁移后 fx:get 全关', allOff, JSON.stringify(fxp));
  data.migrated = fxp;

  /* ---------- ③ 串行搜盘 ---------- */
  const KWS = ['欢迎来龙餐馆', '流浪地球', '繁花'];
  data.search = [];
  const skipSearch = process.env.V401_SKIP_SEARCH === '1';
  if (skipSearch) console.log('\n=== ③ 串行搜盘：本次跳过（V401_SKIP_SEARCH=1）===');
  for (const kw of skipSearch ? [] : KWS) {
    const s0 = Date.now();
    const raw = await ev(`window.star.invoke('discover:panSearch', ${JSON.stringify(kw)}, { force: true })`, 45000)
      .catch((e) => ({ err: String(e) }));
    const ms = Date.now() - s0;
    const r = raw && raw.ok === true ? raw.data : raw;
    if (!r || r.err || !Array.isArray(r.items)) {
      ok(`搜盘「${kw}」`, false, `调用失败 ${r && r.err ? r.err : JSON.stringify(raw).slice(0, 160)}`);
      data.search.push({ kw, ms, error: true });
      continue;
    }
    const srcs = (r.sources || []).map((s) =>
      `${s.name}:${s.ok ? s.count + '条/' + Math.round(s.ms) + 'ms' : '✗' + (s.error || '失败')}`).join(' / ');
    data.search.push({ kw, ms, count: r.items.length, sources: r.sources });
    ok(`搜盘「${kw}」命中条数 ≥ 6（够首屏）`, r.items.length >= 6,
      `${r.items.length} 条 · ${(ms / 1000).toFixed(1)}s · ${srcs}`);
    ok(`「${kw}」在 24s 预算内`, ms <= 25000, `${(ms / 1000).toFixed(1)}s`);
  }
  /** 30 分钟磁盘缓存：同一个词再来一次应该 < 200ms */
  if (!skipSearch) {
    const hit0 = Date.now();
    const again = await ev(`window.star.invoke('discover:panSearch', ${JSON.stringify(KWS[0])}, {})`, 45000)
      .then((r) => (r && r.ok ? r.data : r)).catch(() => null);
    const hitMs = Date.now() - hit0;
    ok('同词二次搜索走磁盘缓存（< 200ms）', !!again && hitMs <= 200 && (again.items || []).length > 0,
      `${hitMs}ms · ${again && again.items ? again.items.length : 0} 条`);
    data.cacheHit = { ms: hitMs, count: again && again.items ? again.items.length : 0 };
  }

  /* 串行证据：runtime.log 的 [pan] 摘要（每轮一条，逐源累计） */
  try {
    const log = fs.readFileSync(path.join(USERDATA, 'logs', 'runtime.log'), 'utf8').trim().split(/\r?\n/);
    data.panLog = log.filter((l) => l.includes('[pan]')).slice(-8);
  } catch { /* */ }

  /* ---------- ④ 退出 ---------- */
  await ev("window.star.invoke('app:quit')", 8000).catch(() => null);
  for (let i = 0; i < 60 && countProc('mpv.exe') > 0; i++) await sleep(100);
  ok('退出后零残留 mpv', countProc('mpv.exe') === 0, `${countProc('mpv.exe')} 个`);
  try { ws.close(); } catch { /* */ }
  await sleep(400);
  try { proc.kill(); } catch { /* */ }
  cleanup();

  /* ---------- 抢前台统计 ---------- */
  try { watcher.kill(); } catch { /* */ }
  await sleep(600);
  let ourHits = 0;
  let samples = 0;
  try {
    const rows = fs.readFileSync(focusLog, 'utf8').split(/\r?\n/).filter((l) => l.includes('|'));
    for (const line of rows) {
      const name = (line.split('|')[3] || '').toLowerCase();
      samples++;
      if (/^(electron|mpv|starbase)$/.test(name)) ourHits++;
    }
  } catch { /* */ }
  ok('全程抢前台次数 = 0', ourHits === 0, `${ourHits} / ${samples} 次采样命中 electron·mpv·starbase`);

  /* 收尾把配置落成 v4 默认（全关） */
  try {
    fs.writeFileSync(fxPath, JSON.stringify({
      smoothMotion: 'off', engine: 'auto', sharpen: 'off', scaleQuality: 'eco',
      deband: false, colorStyle: 'natural', hdrAuto: false, fpsOsd: false, schemaVersion: 4,
    }, null, 2), 'utf8');
  } catch { /* */ }

  const fail = results.filter((r) => !r.pass);
  console.log(`\n${'='.repeat(56)}`);
  console.log(`v4.0.1 硬数据实测：${results.length - fail.length}/${results.length} 通过，${fail.length} 失败`);
  if (fail.length) for (const f of fail) console.log(`  - ${f.label} — ${f.detail}`);
  try {
    fs.writeFileSync(path.join(ROOT, 'tmp', 'v401-data.json'), JSON.stringify({ results, data }, null, 2), 'utf8');
  } catch { /* */ }
  process.exit(fail.length ? 1 : 0);
})().catch((e) => {
  console.log('FATAL: ' + (e && e.stack ? e.stack : e));
  for (const img of ['electron.exe', 'mpv.exe']) {
    try { execFileSync('taskkill', ['/F', '/IM', img], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  }
  process.exit(1);
});
