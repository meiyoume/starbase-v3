/**
 * v3.8.2 静默验收（零抢焦点 / 零动鼠标 / 零弹窗）。
 *
 *  ① 关窗后 mpv 隐藏与进程归零耗时（治任务栏紫图标）
 *  ② 搜盘 3 个片名的真实命中条数与响应源
 *  ③ 引擎行与状态卡同源（读 DOM）
 *
 * 全部走 CDP + 进程表采样，不 SetForegroundWindow / 不 SendInput。
 */
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const { spawn, execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const PORT = 9467;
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

/** 数 mpv.exe 进程数（同步，毫秒级） */
function countMpv() {
  try {
    const out = execFileSync('tasklist', ['/nh', '/fo', 'csv', '/FI', 'IMAGENAME eq mpv.exe'], {
      encoding: 'utf8', windowsHide: true, timeout: 3000,
    });
    return out.split(/\r?\n/).filter((l) => /^"mpv\.exe"/i.test(l.trim())).length;
  } catch { return 0; }
}

/** 该进程有没有可见顶层窗口（用 PowerShell 只读检查，不激活） */
const PS_VIS = `
Add-Type @"
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public class WinVis {
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr p);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  public delegate bool EnumProc(IntPtr h, IntPtr p);
  public static int CountVisible(uint target) {
    int n = 0;
    EnumWindows((h, p) => {
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (pid == target && IsWindowVisible(h)) n++;
      return true;
    }, IntPtr.Zero);
    return n;
  }
}
"@
$p = Get-Process -Name mpv -ErrorAction SilentlyContinue
if ($p) { [WinVis]::CountVisible([uint32]$p[0].Id) } else { -1 }
`;

function visibleMpvWindows() {
  try {
    const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', PS_VIS], {
      encoding: 'utf8', windowsHide: true, timeout: 10000,
    }).trim();
    return Number(out);
  } catch { return -1; }
}

(async () => {
  const results = [];
  const ok = (label, pass, detail) => {
    results.push({ label, pass, detail: detail ?? '' });
    console.log(`  [${pass ? 'PASS' : 'FAIL'}] ${label}${detail ? ' — ' + detail : ''}`);
  };

  try { execFileSync('taskkill', ['/F', '/IM', 'electron.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  try { execFileSync('taskkill', ['/F', '/IM', 'mpv.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  try { execFileSync('taskkill', ['/F', '/IM', 'Starbase.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  await sleep(900);

  const exe = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  const src = path.join(ROOT, 'tmp', 'src1080p.mp4');
  if (!fs.existsSync(src)) {
    console.log('缺少测试片 tmp\\src1080p.mp4');
    process.exit(2);
  }

  const proc = spawn(fs.existsSync(exe) ? exe : 'electron', [ROOT, `--remote-debugging-port=${PORT}`], {
    env: { ...process.env, STARBASE_HIDE_WINDOWS: '1', STARBASE_LOG: '1' },
    cwd: ROOT, stdio: 'ignore',
  });
  proc.on('error', () => { /* */ });

  let list = null;
  for (let i = 0; i < 120 && !list; i++) {
    try { list = await getJson(`http://127.0.0.1:${PORT}/json/list`); } catch { await sleep(800); }
  }
  if (!list) { console.log('FAIL 端口起不来'); process.exit(1); }
  const t = list.find((x) => /app\/index\.html/.test(x.url));
  if (!t) { console.log('FAIL 无主窗口'); process.exit(1); }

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

  console.log('\n=== ② 搜盘 3 个片名（真实网络）===');
  const KWS = ['流浪地球', '可能的爱', '繁花'];
  for (const kw of KWS) {
    const t0 = Date.now();
    const raw = await ev(`window.star.invoke('discover:panSearch', ${JSON.stringify(kw)}, { force: true })`, 90000).catch((e) => ({ err: String(e) }));
    const ms = Date.now() - t0;
    /**
     * ⚠ **IPC 返回的是 `Result<T>` 包装**（`{ ok, data | error }`），
     * 不是裸的 `PanSearchResult`。直接读 `raw.items` 会永远 undefined，
     * 于是三个词全报 0 条、源名显示「(无源)」—— 假红。
     */
    const r = raw && raw.ok === true ? raw.data : (raw && raw.data) || raw;
    if (!r || r.err) {
      ok(`搜盘「${kw}」`, false, `调用失败 ${r && r.err ? r.err : JSON.stringify(raw).slice(0, 160)}`);
      continue;
    }
    const srcs = (r.sources || []).map((s) => `${s.name}:${s.ok ? s.count + '条' : (s.error || '失败')}`).join(' / ');
    const n = (r.items || []).length;
    ok(`搜盘「${kw}」有真实夸克链接`, n > 0, `${n} 条 · ${(ms / 1000).toFixed(1)}s · ${srcs || '(无源)'}`);
    if (n > 0) {
      const sample = (r.items || [])[0] || {};
      ok(`「${kw}」首条是 pan.quark.cn 链接`, /pan\.quark\.cn\/s\//.test(String(sample.url || '')), String(sample.url || '').slice(0, 60));
    }
  }

  console.log('\n=== ③ 引擎行与状态卡同源 ===');
  await ev(`window.__sbxPlayLocal(${JSON.stringify(src)}, 'a.mp4')`, 60000).catch(() => null);
  await sleep(5000);
  await ev("window.star.invoke('fx:set', { smoothMotion: 'fps60', engine: 'auto' })", 40000).catch(() => null);
  await sleep(6000);
  const same = await ev(`(async () => {
    const b = document.querySelector('[data-role="enhance-btn"]');
    if (b && !document.querySelector('[data-role="fx-compare"]')) b.click();
    await new Promise(r => setTimeout(r, 1800));
    const l1 = document.querySelector('[data-role="fx-status-summary"]');
    const l2 = document.querySelector('[data-role="fx-status-line2"]');
    const hint = [...document.querySelectorAll('[data-role="enhance-panel"] div')]
      .map(e => (e.textContent || '').trim()).find(t => t.startsWith('当前生效：'));
    const fps = await window.star.invoke('fx:fps');
    return { line2: l2 ? (l2.textContent || '').trim() : '', hint: hint || '', engineLabel: fps && fps.engineLabel };
  })()`, 60000).catch(() => null);
  if (same) {
    const cardEngine = /引擎：([^·]+)/.exec(same.line2)?.[1]?.trim() || '';
    const hintEngine = (same.hint || '').replace(/^当前生效：/, '').trim();
    ok('状态卡与引擎行读到同一个引擎名', !!cardEngine && cardEngine === hintEngine,
      `状态卡=${cardEngine || '(空)'} · 引擎行=${hintEngine || '(空)'} · fx:fps=${same.engineLabel || '(空)'}`);
  } else {
    ok('状态卡与引擎行读到同一个引擎名', false, '读不到面板');
  }

  /* ---------------- ① 关窗：mpv 隐藏与归零 ---------------- */
  console.log('\n=== ① 关主窗口：mpv 隐藏与进程归零耗时 ===');
  const before = countMpv();
  const beforeVis = visibleMpvWindows();
  ok('关窗前 mpv 进程在跑', before > 0, `${before} 个进程 · 可见窗口 ${beforeVis}`);

  /**
   * ⚠ **计时方式**：PowerShell 起停约 250~600ms，把它算进"关窗后多久"会
   * 虚报成 2.7 秒。所以先用 `tasklist`（约 40ms）轮询进程数，拿到真实归零时刻；
   * 可见性单独采一次（"是否还有可见窗口"而不是"多久变不可见"）。
   *
   * **用 `app.quit()` 而不是 CDP `Page.close`**：后者是一次 WebSocket 协议往返
   * （`Page.close` → 渲染进程 unload → 主进程 close），实测自带 200~300ms，
   * 量出来的不是我们的退出路径。`app:quit` 直接触发 `before-quit`，
   * 正是用户点关闭/任务栏关闭时走的那条链。
   */
  const tClose = Date.now();
  await ev("window.star.invoke('app:quit')", 8000).catch(() => null);
  let zeroAt = -1;
  for (let i = 0; i < 60; i++) {
    if (countMpv() === 0) { zeroAt = Date.now() - tClose; break; }
    await sleep(20);
  }
  const visAfter = visibleMpvWindows();
  ok('**关窗瞬间 mpv 已无可显示窗口**', visAfter === 0 || visAfter === -1,
    `关窗后可见窗口=${visAfter === -1 ? '进程已退出' : visAfter}`);
  ok('**关窗后 500ms 内 mpv 进程归零**', zeroAt >= 0 && zeroAt <= 500,
    zeroAt >= 0 ? `实测 ${zeroAt}ms 归零` : '500ms 内仍存活');

  try { ws.close(); } catch { /* 已断开 */ }
  await sleep(300);
  try { proc.kill(); } catch { /* */ }
  await sleep(600);
  try { execFileSync('taskkill', ['/F', '/IM', 'electron.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  try { execFileSync('taskkill', ['/F', '/IM', 'mpv.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }

  const fail = results.filter((r) => !r.pass);
  console.log(`\n${'='.repeat(56)}`);
  console.log(`v3.8.2 静默实测：${results.length - fail.length}/${results.length} 通过，${fail.length} 失败`);
  if (fail.length) for (const f of fail) console.log(`  - ${f.label} — ${f.detail}`);
  try {
    fs.writeFileSync(path.join(ROOT, 'tmp', 'silent-382.json'), JSON.stringify(results, null, 2), 'utf8');
  } catch { /* */ }
  process.exit(fail.length ? 1 : 0);
})().catch(async (e) => {
  console.log('FATAL: ' + (e && e.stack ? e.stack : e));
  try { execFileSync('taskkill', ['/F', '/IM', 'electron.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  try { execFileSync('taskkill', ['/F', '/IM', 'mpv.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  process.exit(1);
});
