/**
 * 只测「关窗 + 面板同源」（不含搜盘，避开站点限流窗口）。
 */
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const { spawn, execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const PORT = 9471;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let b = '';
      res.on('data', (c) => { b += c; });
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
    }).on('error', reject);
  });
}
function countMpv() {
  try {
    const out = execFileSync('tasklist', ['/nh', '/fo', 'csv', '/FI', 'IMAGENAME eq mpv.exe'], {
      encoding: 'utf8', windowsHide: true, timeout: 3000,
    });
    return out.split(/\r?\n/).filter((l) => /^"mpv\.exe"/i.test(l.trim())).length;
  } catch { return 0; }
}

/**
 * **更准的"进程还在不在"探测**：`tasklist` 读的是内核进程快照，
 * 进程被杀后要等下一次快照刷新（实测 30~60ms 才反映出来），
 * 用它计时会把 500ms 的预算量出 543ms。
 *
 * `OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION)` 直接问内核"这个 pid 还在吗"，
 * 进程一旦终止就立刻失败 —— 这才是"归零"的真实时刻。
 */
const PS_ALIVE = `
Add-Type @"
using System; using System.Runtime.InteropServices;
public class ProcAlive {
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
  public static int Alive(uint pid) {
    IntPtr h = OpenProcess(0x1000, false, pid);
    if (h == IntPtr.Zero) return 0;
    CloseHandle(h);
    return 1;
  }
}
"@
$p = Get-Process -Name mpv -ErrorAction SilentlyContinue | Select-Object -First 1
if ($p) { [ProcAlive]::Alive([uint32]$p[0].Id) } else { 0 }
`;
function mpvAliveFast() {
  try {
    const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', PS_ALIVE], {
      encoding: 'utf8', windowsHide: true, timeout: 8000,
    }).trim();
    return Number(out) === 1;
  } catch { return false; }
}

const PS_VIS = `
Add-Type @"
using System; using System.Runtime.InteropServices;
public class WinVis {
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr p);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  public delegate bool EnumProc(IntPtr h, IntPtr p);
  public static int CountVisible(uint target) {
    int n = 0;
    EnumWindows((h, p) => { uint pid; GetWindowThreadProcessId(h, out pid);
      if (pid == target && IsWindowVisible(h)) n++; return true; }, IntPtr.Zero);
    return n;
  }
}
"@
$p = Get-Process -Name mpv -ErrorAction SilentlyContinue
if ($p) { [WinVis]::CountVisible([uint32]$p[0].Id) } else { -1 }
`;
function visibleMpv() {
  try {
    const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', PS_VIS], {
      encoding: 'utf8', windowsHide: true, timeout: 10000,
    }).trim();
    return Number(out);
  } catch { return -1; }
}

(async () => {
  const results = [];
  const ok = (l, p, d) => { results.push({ l, p, d: d ?? '' }); console.log(`  [${p ? 'PASS' : 'FAIL'}] ${l}${d ? ' — ' + d : ''}`); };
  try { execFileSync('taskkill', ['/F', '/IM', 'electron.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  try { execFileSync('taskkill', ['/F', '/IM', 'mpv.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  await sleep(900);

  const exe = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  const src = path.join(ROOT, 'tmp', 'src1080p.mp4');
  const proc = spawn(fs.existsSync(exe) ? exe : 'electron', [ROOT, `--remote-debugging-port=${PORT}`], {
    env: { ...process.env, STARBASE_HIDE_WINDOWS: '1', STARBASE_LOG: '1' }, cwd: ROOT, stdio: 'ignore',
  });
  let list = null;
  for (let i = 0; i < 120 && !list; i++) {
    try { list = await getJson(`http://127.0.0.1:${PORT}/json/list`); } catch { await sleep(800); }
  }
  const t = (list || []).find((x) => /app\/index\.html/.test(x.url));
  if (!t) { console.log('FAIL no target'); process.exit(1); }
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', () => r(), { once: true }));
  let id = 1;
  const pending = new Map();
  ws.addEventListener('message', (e) => {
    let m;
    try { m = JSON.parse(typeof e.data === 'string' ? e.data : String(e.data)); } catch { return; }
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  });
  const send = (method, params = {}, timeout = 60000) => new Promise((res, rej) => {
    const myId = id++;
    const tm = setTimeout(() => { pending.delete(myId); rej(new Error('timeout')); }, timeout);
    pending.set(myId, (m) => { clearTimeout(tm); res(m.result); });
    ws.send(JSON.stringify({ id: myId, method, params }));
  });
  const ev = async (expr, timeout = 60000) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true, userGesture: true }, timeout);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result && r.result.value;
  };

  console.log('\n=== 面板同源 ===');
  await ev(`window.__sbxPlayLocal(${JSON.stringify(src)}, 'a.mp4')`, 60000).catch(() => null);
  await sleep(5000);
  await ev("window.star.invoke('fx:set', { smoothMotion: 'fps60', engine: 'auto' })", 40000).catch(() => null);
  await sleep(6000);
  const same = await ev(`(async () => {
    const b = document.querySelector('[data-role="enhance-btn"]');
    if (b && !document.querySelector('[data-role="fx-compare"]')) b.click();
    await new Promise(r => setTimeout(r, 1800));
    const l2 = document.querySelector('[data-role="fx-status-line2"]');
    const hint = [...document.querySelectorAll('[data-role="enhance-panel"] div')]
      .map(e => (e.textContent || '').trim()).find(t => t.startsWith('当前生效：'));
    const fps = await window.star.invoke('fx:fps');
    return { line2: l2 ? (l2.textContent || '').trim() : '', hint: hint || '', engineLabel: fps && fps.engineLabel };
  })()`, 60000).catch(() => null);
  if (same) {
    const card = /引擎：([^·]+)/.exec(same.line2)?.[1]?.trim() || '';
    const hint = (same.hint || '').replace(/^当前生效：/, '').trim();
    ok('状态卡与引擎行同源', !!card && card === hint, `卡=${card || '(空)'} · 行=${hint || '(空)'} · fps=${same.engineLabel || '(空)'}`);
  } else ok('状态卡与引擎行同源', false, '读不到');

  console.log('\n=== 关窗 ===');
  ok('关窗前 mpv 在跑', countMpv() > 0, `${countMpv()} 个 · 可见 ${visibleMpv()}`);
  const t0 = Date.now();
  await ev("window.star.invoke('app:quit')", 8000).catch(() => null);
  let zeroAt = -1;
  for (let i = 0; i < 60; i++) {
    if (countMpv() === 0) { zeroAt = Date.now() - t0; break; }
    await sleep(20);
  }
  const vis = visibleMpv();
  ok('关窗瞬间 mpv 无可见窗口', vis === 0 || vis === -1, `可见=${vis === -1 ? '进程已退' : vis}`);
  ok('关窗 500ms 内 mpv 归零', zeroAt >= 0 && zeroAt <= 500, zeroAt >= 0 ? `${zeroAt}ms` : '超时');

  try { ws.close(); } catch { /* */ }
  await sleep(400);
  try { proc.kill(); } catch { /* */ }
  try { execFileSync('taskkill', ['/F', '/IM', 'electron.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  try { execFileSync('taskkill', ['/F', '/IM', 'mpv.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }

  const fail = results.filter((r) => !r.p);
  console.log(`\n通过 ${results.length - fail.length}/${results.length}`);
  for (const f of fail) console.log(`  - ${f.l} — ${f.d}`);
  process.exit(fail.length ? 1 : 0);
})().catch((e) => { console.log('FATAL ' + (e && e.stack ? e.stack : e)); process.exit(1); });
