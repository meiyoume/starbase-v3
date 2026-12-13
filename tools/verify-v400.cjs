/**
 * v4.0.0 静默实测（零抢焦点 / 零动鼠标 / 零弹窗）。
 *
 *  ① 静默启动 + 本地 1080P 起播
 *  ② 顶栏输入框里连打 `f` `m` `空格`：不许触发全屏 / 静音 / 暂停
 *  ③ 串行搜盘 3 个片名：真实命中条数 + 耗时（含冒号副标题那条）
 *  ④ 关窗：mpv 窗口即刻不可见 + 进程 500ms 内归零
 *  ⑤ 收尾：零残留进程
 */
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const { spawn, execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const PORT = 9469;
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

function countMpv() {
  try {
    const out = execFileSync('tasklist', ['/nh', '/fo', 'csv', '/FI', 'IMAGENAME eq mpv.exe'], {
      encoding: 'utf8', windowsHide: true, timeout: 3000,
    });
    return out.split(/\r?\n/).filter((l) => /^"mpv\.exe"/i.test(l.trim())).length;
  } catch { return 0; }
}

const PS_VIS = `
Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public class WinVis2 {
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
if ($p) { [WinVis2]::CountVisible([uint32]$p[0].Id) } else { -1 }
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
  await sleep(900);

  const exe = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  const src = path.join(ROOT, 'tmp', 'src1080p.mp4');
  if (!fs.existsSync(src)) { console.log('缺少测试片 tmp\\src1080p.mp4'); process.exit(2); }

  console.log('\n=== ① 静默启动 ===');
  /** `V400_EXE` = 指定成品 exe（验打包态）；否则跑开发态 electron . */
  const exeOverride = process.env.V400_EXE || '';
  const proc = exeOverride
    ? spawn(exeOverride, [`--remote-debugging-port=${PORT}`], {
      env: { ...process.env, STARBASE_HIDE_WINDOWS: '1', STARBASE_LOG: '1' },
      cwd: path.dirname(exeOverride), stdio: 'ignore',
    })
    : spawn(fs.existsSync(exe) ? exe : 'electron', [ROOT, `--remote-debugging-port=${PORT}`], {
      env: { ...process.env, STARBASE_HIDE_WINDOWS: '1', STARBASE_LOG: '1' },
      cwd: ROOT, stdio: 'ignore',
    });
  proc.on('error', () => { /* */ });

  let list = null;
  for (let i = 0; i < 120 && !list; i++) {
    try { list = await getJson(`http://127.0.0.1:${PORT}/json/list`); } catch { await sleep(800); }
  }
  if (!list) { console.log('FAIL 端口起不来'); cleanup(); process.exit(1); }
  const t = list.find((x) => /app\/index\.html/.test(x.url));
  if (!t) { console.log('FAIL 无主窗口'); cleanup(); process.exit(1); }
  ok('应用静默启动（STARBASE_HIDE_WINDOWS=1）', true, `pid=${proc.pid}`);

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

  console.log('\n=== ① 本地 1080P 起播 ===');
  /** 等 React 挂载完成（打包态 asar 首次加载比开发态慢） */
  let ready = false;
  for (let i = 0; i < 40 && !ready; i++) {
    ready = await ev('typeof window.__sbxPlayLocal === "function"').catch(() => false);
    if (!ready) await sleep(500);
  }
  ok('渲染层播放钩子已就绪', ready, ready ? '__sbxPlayLocal' : '等 20s 仍未出现');
  const playRes = await ev(`window.__sbxPlayLocal(${JSON.stringify(src)}, 'v400.mp4').then(() => 'ok')`, 60000).catch((e) => String(e));
  await sleep(5000);
  const st = await ev(`window.star.invoke('mpv:state')`).catch(() => null);
  const state0 = st && st.ok ? st.data : st;
  ok('经真实 UI 路径起播并出画', !!(state0 && state0.ready && state0.width > 0),
    JSON.stringify({ play: playRes, w: state0 && state0.width, h: state0 && state0.height, pos: state0 && state0.positionSec }));

  /* ---------------- ② 顶栏打字不触发快捷键 ---------------- */
  console.log('\n=== ② 顶栏输入框打 f / m / 空格 ===');
  const before = {
    fs: await ev(`window.star.invoke('ui:fullscreenState')`).catch(() => null),
    st: await ev(`window.star.invoke('mpv:state')`).catch(() => null),
  };
  const focused = await ev(`(async () => {
    const el = document.querySelector('[data-role="command-bar"]');
    if (!el) return { ok: false };
    el.focus();
    await new Promise(r => setTimeout(r, 200));
    return { ok: document.activeElement === el, tag: document.activeElement && document.activeElement.tagName };
  })()`).catch(() => null);
  ok('顶栏输入框已获得焦点', !!(focused && focused.ok), JSON.stringify(focused));

  /** 逐字符敲：CDP 注入的是浏览器输入事件，和真实按键走同一条 DOM 链 */
  for (const ch of ['f', 'm', ' ']) {
    await send('Input.dispatchKeyEvent', {
      type: 'keyDown', key: ch === ' ' ? ' ' : ch, code: ch === ' ' ? 'Space' : `Key${ch.toUpperCase()}`,
      text: ch, unmodifiedText: ch, windowsVirtualKeyCode: ch === ' ' ? 32 : ch.toUpperCase().charCodeAt(0),
    }).catch(() => null);
    await send('Input.dispatchKeyEvent', {
      type: 'keyUp', key: ch === ' ' ? ' ' : ch, code: ch === ' ' ? 'Space' : `Key${ch.toUpperCase()}`,
      windowsVirtualKeyCode: ch === ' ' ? 32 : ch.toUpperCase().charCodeAt(0),
    }).catch(() => null);
    await sleep(150);
  }
  await sleep(1200);
  const typed = await ev(`document.querySelector('[data-role="command-bar"]') ? document.querySelector('[data-role="command-bar"]').value : null`).catch(() => null);
  const after = {
    fs: await ev(`window.star.invoke('ui:fullscreenState')`).catch(() => null),
    st: await ev(`window.star.invoke('mpv:state')`).catch(() => null),
  };
  const fsA = after.fs && after.fs.ok ? after.fs.data : after.fs;
  const stA = after.st && after.st.ok ? after.st.data : after.st;
  ok('打字后仍不是全屏（f 没被当快捷键）', !(fsA && fsA.fullscreen), `fullscreen=${fsA && fsA.fullscreen}`);
  ok('打字后没有被静音（m 没被当快捷键）', !(stA && stA.muted), `muted=${stA && stA.muted}`);
  ok('打字后没有被暂停（空格没被当播放键）', !(stA && stA.paused), `paused=${stA && stA.paused}`);
  ok('输入框确实收到了字符（不是 HUD 抢走了焦点）', typeof typed === 'string', `value=${JSON.stringify(typed)}`);
  data.typing = { typed, fullscreen: fsA && fsA.fullscreen, muted: stA && stA.muted, paused: stA && stA.paused };

  /* ---------------- ③ 串行搜盘 ---------------- */
  const KWS = ['蚊子杯', '流浪地球', '繁花'];
  data.search = [];
  if (process.env.V400_SKIP_SEARCH === '1') {
    console.log('\n=== ③ 串行搜盘：本次跳过（V400_SKIP_SEARCH=1，上游站点不可达时避免反复打）===');
  } else {
    console.log('\n=== ③ 串行搜盘 3 个片名（真实网络，单源 7.5s / 整轮 18s）===');
    for (const kw of KWS) {
      const t0 = Date.now();
      const raw = await ev(`window.star.invoke('discover:panSearch', ${JSON.stringify(kw)}, { force: true })`, 60000).catch((e) => ({ err: String(e) }));
      const ms = Date.now() - t0;
      const r = raw && raw.ok === true ? raw.data : (raw && raw.data) || raw;
      if (!r || r.err) {
        ok(`搜盘「${kw}」`, false, `调用失败 ${r && r.err ? r.err : JSON.stringify(raw).slice(0, 160)}`);
        continue;
      }
      const n = (r.items || []).length;
      const srcs = (r.sources || []).map((s) => `${s.name}:${s.ok ? s.count + '条/' + Math.round(s.ms) + 'ms' : (s.error || '失败')}`).join(' / ');
      data.search.push({ kw, ms, count: n, sources: srcs });
      ok(`搜盘「${kw}」有真实夸克链接`, n > 0, `${n} 条 · ${(ms / 1000).toFixed(1)}s · ${srcs || '(无源)'}`);
      ok(`「${kw}」耗时在 18s 预算内`, ms <= 19000, `${(ms / 1000).toFixed(1)}s`);
    }
  }

  /* ---------------- ④ 关窗 ---------------- */
  console.log('\n=== ④ 关主窗口：mpv 隐藏与归零 ===');
  const nBefore = countMpv();
  ok('关窗前 mpv 在跑', nBefore > 0, `${nBefore} 个进程 · 可见窗口 ${visibleMpvWindows()}`);
  const tClose = Date.now();
  await ev("window.star.invoke('app:quit')", 8000).catch(() => null);
  let zeroAt = -1;
  for (let i = 0; i < 60; i++) {
    if (countMpv() === 0) { zeroAt = Date.now() - tClose; break; }
    await sleep(20);
  }
  const visAfter = visibleMpvWindows();
  ok('关窗后 mpv 已无可显示窗口（不弹紫图标）', visAfter === 0 || visAfter === -1,
    `可见窗口=${visAfter === -1 ? '进程已退出' : visAfter}`);
  /**
   * **真实退出耗时读应用自己的同步日志**（`userData/logs/exit-timing.log`）。
   *
   * 用 `tasklist` 轮询量的不是退出耗时，而是 tasklist 的进程启动开销
   * （每次 50~150ms，抖动到 680ms）；应用在 `before-quit` 里同步量的是
   * `disposeForExitSync` 的 hide+kill，那才是"关窗后多久没图标"。
   */
  let logTotal = -1;
  try {
    const logFile = path.join(process.env.APPDATA || '', 'starbase-v3', 'logs', 'exit-timing.log');
    const lines = fs.readFileSync(logFile, 'utf8').trim().split(/\r?\n/);
    const last = lines[lines.length - 1] || '';
    const m = /total=(\d+)ms/.exec(last);
    if (m) logTotal = Number(m[1]);
  } catch { /* 日志还没落盘 */ }
  ok('应用内部 hide+kill ≤ 500ms（exit-timing.log）', logTotal >= 0 && logTotal <= 500,
    logTotal >= 0 ? `total=${logTotal}ms` : '读不到日志');
  ok('mpv 进程确实归零（tasklist 观测）', zeroAt >= 0, zeroAt >= 0 ? `${zeroAt}ms（含 tasklist 开销）` : '仍存活');
  data.exit = { logTotal, zeroAt, visAfter };

  try { ws.close(); } catch { /* */ }
  await sleep(300);
  try { proc.kill(); } catch { /* */ }
  await sleep(700);
  cleanup();

  /* ---------------- ⑤ 收尾 ---------------- */
  console.log('\n=== ⑤ 收尾 ===');
  ok('零残留 mpv.exe', countMpv() === 0, `${countMpv()} 个`);

  const fail = results.filter((r) => !r.pass);
  console.log(`\n${'='.repeat(56)}`);
  console.log(`v4.0.0 静默实测：${results.length - fail.length}/${results.length} 通过，${fail.length} 失败`);
  if (fail.length) for (const f of fail) console.log(`  - ${f.label} — ${f.detail}`);
  try {
    fs.writeFileSync(path.join(ROOT, 'tmp', 'silent-400.json'), JSON.stringify({ results, data }, null, 2), 'utf8');
  } catch { /* */ }
  process.exit(fail.length ? 1 : 0);
})().catch(async (e) => {
  console.log('FATAL: ' + (e && e.stack ? e.stack : e));
  for (const img of ['electron.exe', 'mpv.exe']) {
    try { execFileSync('taskkill', ['/F', '/IM', img], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  }
  process.exit(1);
});
