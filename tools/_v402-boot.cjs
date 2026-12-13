/**
 * v4.0.2 启动探针（静默：STARBASE_HIDE_WINDOWS=1 + CDP，不抢焦点、不弹窗）。
 *
 * 量四件事：
 *   ① spawn → 页面可连（骨架已上屏的时刻，`performance.now()` 对齐）
 *   ② 骨架 DOM 是否已画好（品牌点 + 3 张 shimmer 卡 + 提示语 = 不是纯白屏）
 *   ③ `sbx:firstframe`（React 首帧画完 → 撤骨架 → 发 ui:ready）
 *   ④ `sbx:posters6`（6 张海报落地）
 */
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const { spawn, execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const PORT = 9481;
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
    req.setTimeout(3000, () => req.destroy(new Error('timeout')));
  });
}
const killAll = () => {
  for (const img of ['electron.exe', 'mpv.exe', 'Starbase.exe']) {
    try { execFileSync('taskkill', ['/F', '/IM', img], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  }
};
const fgPid = () => {
  try {
    const ps = execFileSync('powershell', ['-NoProfile', '-Command',
      "Add-Type -Namespace W -Name U -MemberDefinition '[DllImport(\"user32.dll\")] public static extern System.IntPtr GetForegroundWindow(); [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(System.IntPtr h, out uint p);'; [uint32]$p=0; [void][W.U]::GetWindowThreadProcessId([W.U]::GetForegroundWindow(),[ref]$p); $p"],
      { encoding: 'utf8', windowsHide: true, timeout: 8000 });
    return Number(String(ps).trim());
  } catch { return -1; }
};

(async () => {
  killAll();
  await sleep(600);
  const base = fgPid();
  const exe = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  const env = { ...process.env, STARBASE_HIDE_WINDOWS: '1', STARBASE_LOG: '1' };
  const t0 = Date.now();
  const proc = spawn(fs.existsSync(exe) ? exe : 'electron', [ROOT, `--remote-debugging-port=${PORT}`], {
    env, cwd: ROOT, stdio: 'ignore',
  });
  proc.on('error', () => { /* */ });

  let t = null;
  for (let i = 0; i < 120 && !t; i++) {
    try {
      const list = await getJson(`http://127.0.0.1:${PORT}/json/list`);
      t = list && list.find((x) => /app\/index\.html/.test(x.url));
    } catch { /* 还没起来 */ }
    if (!t) await sleep(40);
  }
  if (!t) { console.log('FAIL 连不上主窗口'); killAll(); process.exit(1); }
  const attachMs = Date.now() - t0;

  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r, j) => {
    ws.addEventListener('open', () => r(), { once: true });
    ws.addEventListener('error', () => j(new Error('ws')), { once: true });
  });
  let id = 1;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    let m; try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  });
  const send = (method, params = {}, timeout = 20000) => new Promise((res, rej) => {
    const myId = id++;
    const tm = setTimeout(() => { pending.delete(myId); rej(new Error('timeout ' + method)); }, timeout);
    pending.set(myId, (m) => { clearTimeout(tm); res(m.result); });
    ws.send(JSON.stringify({ id: myId, method, params }));
  });
  const ev = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) return null;
    return r.result && r.result.value;
  };

  /** ① 骨架上屏时刻：attach 时 DOM 可能还没解析完，轮询到骨架出现为止 */
  let splashInfo = null;
  let splashAt = -1;
  for (let i = 0; i < 200 && !splashInfo; i++) {
    splashInfo = await ev(`(() => {
      const s = document.getElementById('boot-splash');
      if (!s) return null;
      const cs = getComputedStyle(s);
      const html = getComputedStyle(document.documentElement);
      return {
        now: Math.round(performance.now()),
        gone: s.dataset.gone,
        bg: cs.backgroundColor,
        htmlBg: html.backgroundColor,
        cards: s.querySelectorAll('.bs-card').length,
        mark: !!s.querySelector('.bs-dot'),
        tip: (s.querySelector('.bs-tip') || {}).textContent || '',
        theme: document.documentElement.dataset.theme || '',
      };
    })()`).catch(() => null);
    if (!splashInfo) await sleep(20);
  }
  splashAt = splashInfo ? Date.now() - t0 : -1;

  /** ② 等 firstframe / posters6 */
  const mark = async (name, budget = 20000) => {
    for (let i = 0; i < budget / 100; i++) {
      const v = await ev(`(() => { const e = performance.getEntriesByName(${JSON.stringify(name)})[0]; return e ? e.startTime : -1; })()`);
      if (typeof v === 'number' && v >= 0) return Math.round(v);
      await sleep(100);
    }
    return -1;
  };
  const firstFrame = await mark('sbx:firstframe');
  const posters6 = await mark('sbx:posters6', 30000);
  const goneNow = await ev(`(() => {
    const s = document.getElementById('boot-splash');
    return { gone: !s || s.dataset.gone === 'true', removed: !s };
  })()`);
  const steals = fgPid() !== base ? 1 : 0;

    console.log(JSON.stringify({
    splashAtMs: splashAt, attachMs,
    splash: splashInfo,
    firstFrameMs: firstFrame, posters6Ms: posters6,
    splashGone: goneNow,

    focusStolen: steals === 1,
    bgAtAttach: await ev(`(() => { const s = getComputedStyle(document.documentElement); return { html: s.backgroundColor, body: getComputedStyle(document.body).backgroundColor }; })()`),
  }, null, 2));

  await ev("window.star.invoke('app:quit')").catch(() => null);
  await sleep(1200);
  try { ws.close(); } catch { /* */ }
  try { proc.kill(); } catch { /* */ }
  killAll();
  process.exit(0);
})().catch((e) => { console.log('FATAL ' + (e && e.stack ? e.stack : e)); killAll(); process.exit(1); });
