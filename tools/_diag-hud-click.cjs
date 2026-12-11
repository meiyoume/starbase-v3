'use strict';
/**
 * **真机诊断：HUD 增强菜单按钮为什么点不动**（v3.6.1 抓现场）。
 *
 * 不做任何猜测，只采集三组硬证据：
 *   ① Win32 层：在「增强」菜单里每个 fx-opt 按钮中心跑 `WindowFromPoint`，
 *      看命中的 PID/HWND/类名是 HUD 还是 mpv；
 *   ② 渲染层：在 HUD 里注入 pointerdown / mousedown / click 监听，
 *      看 Chromium 到底有没有把事件派发进页面；
 *   ③ 真实鼠标：`SetCursorPos + mouse_event` 点一次，看 `fx:get` 有没有变。
 *
 * 用法：`node tools/_diag-hud-click.cjs [--keep]`
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { Cdp, waitTargets, sleep } = require('./_cdp.cjs');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'tmp', 'diag-hud');
const PORT = Number(process.env.STARBASE_DEBUG_PORT || 9471);

function electronExe() {
  const local = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  return fs.existsSync(local) ? local : 'electron';
}

const PS = `
$ErrorActionPreference = 'Stop'
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class D {
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, System.Text.StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint flags);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, int dx, int dy, uint d, UIntPtr e);
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr c);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint f);
  public const uint LEFTDOWN = 0x0002, LEFTUP = 0x0004;
  public static void Dpi() { try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch {} }
  public static string Info(int x, int y) {
    var p = new POINT(); p.X = x; p.Y = y;
    IntPtr h = WindowFromPoint(p);
    uint pid; GetWindowThreadProcessId(h, out pid);
    var sb = new System.Text.StringBuilder(256); GetClassName(h, sb, 256);
    IntPtr root = GetAncestor(h, 2);
    if (root == IntPtr.Zero) root = h;
    uint rpid; GetWindowThreadProcessId(root, out rpid);
    var rb = new System.Text.StringBuilder(256); GetClassName(root, rb, 256);
    RECT rr; GetWindowRect(root, out rr);
    return h.ToInt64() + "|" + pid + "|" + sb.ToString() + "|" + root.ToInt64() + "|" + rpid + "|" + rb.ToString()
      + "|" + rr.L + "," + rr.T + "," + (rr.R - rr.L) + "x" + (rr.B - rr.T);
  }
  public static void Click(int x, int y) {
    SetCursorPos(x, y); System.Threading.Thread.Sleep(60);
    mouse_event(LEFTDOWN, 0, 0, 0, UIntPtr.Zero); System.Threading.Thread.Sleep(30);
    mouse_event(LEFTUP, 0, 0, 0, UIntPtr.Zero);
  }
}
"@
[D]::Dpi()
`;

function ps(script) {
  const full = PS + '\n' + script;
  const out = execFileSync('powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', full],
    { encoding: 'utf8', windowsHide: true });
  return out.trim();
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const log = [];
  const note = (k, v) => { log.push({ k, v }); console.log(`  [DATA] ${k} = ${JSON.stringify(v)}`); };

  try { execFileSync('taskkill', ['/F', '/IM', 'mpv.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  try { execFileSync('taskkill', ['/F', '/IM', 'electron.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  try { execFileSync('taskkill', ['/F', '/IM', 'Starbase.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  await sleep(1200);

  const env = { ...process.env, STARBASE_DEBUG: '1', ELECTRON_ENABLE_LOGGING: '1' };
  const proc = spawn(electronExe(), [ROOT, `--remote-debugging-port=${PORT}`],
    { env, stdio: ['ignore', 'pipe', 'pipe'], cwd: ROOT });
  const appLog = [];
  proc.stdout?.on('data', (b) => appLog.push(b.toString()));
  proc.stderr?.on('data', (b) => appLog.push(b.toString()));

  let targets = [];
  try { targets = await waitTargets(PORT, 150000); } catch (e) {
    console.log('端口超时: ' + e.message); console.log(appLog.join('').slice(-2000)); process.exit(1);
  }
  const appT = targets.find((t) => /app\/index\.html/.test(t.url));
  if (!appT) { console.log('找不到主窗目标'); process.exit(1); }
  const cli = await Cdp.connect(appT.webSocketDebuggerUrl);
  await cli.send('Runtime.enable');
  await sleep(3000);

  const ev = (expr, ms = 15000) => cli.eval(expr, true, ms).catch(() => null);

  /** 1) 进网盘 → 找视频目录 → 点播 */
  const nav = await ev(`(() => {
    const el = document.querySelector('[data-nav="quark"]');
    if (el) { el.click(); return true; }
    return false;
  })()`);
  console.log('  nav quark = ' + nav);
  await sleep(3000);

  const found = await ev(`(async () => {
    const inv = window.star.invoke;
    const seen = new Set(); let frontier = [{ fid: '', name: 'root' }];
    for (let depth = 0; depth < 3; depth++) {
      const next = [];
      for (const d of frontier.slice(0, 30)) {
        if (seen.has(d.fid)) continue; seen.add(d.fid);
        let r; try { r = await inv('quark:list', d.fid); } catch { continue; }
        if (!r || r.ok === false || !r.data) continue;
        const items = r.data.entries || [];
        if (items.some((it) => it.isVideo && !it.isDir)) return { ok: true, fid: d.fid };
        for (const it of items) if (it.isDir && it.fid) next.push({ fid: it.fid });
      }
      frontier = next; if (!frontier.length) break;
    }
    return { ok: false };
  })()`, 90000);
  note('videoDir', found);

  if (found && found.ok) {
    const jumped = await ev(`(() => {
      const rows = Array.from(document.querySelectorAll('[data-fid][data-kind="dir"]'));
      const hit = rows.find((r) => r.getAttribute('data-fid') === ${JSON.stringify(found.fid)});
      if (hit) { hit.click(); return true; }
      return false;
    })()`);
    console.log('  jump = ' + jumped);
    if (!jumped) await ev(`window.star.invoke('quark:list', ${JSON.stringify(found.fid)})`, 40000);
    await sleep(3500);
  }

  const clicked = await ev(`(() => {
    const v = document.querySelector('[data-fid][data-kind="video"]');
    if (!v) return { ok: false };
    v.click();
    return { ok: true, name: (v.textContent || '').slice(0, 40) };
  })()`);
  console.log('  play = ' + JSON.stringify(clicked));

  /** 等起播 */
  let ready = false;
  for (let i = 0; i < 90; i++) {
    const st = await ev("window.star.invoke('mpv:state').then(r=>JSON.stringify(r))");
    try {
      const s = JSON.parse(st || 'null');
      if (s && s.ready && s.positionSec > 0.5) { ready = true; note('playState', s); break; }
    } catch { /* */ }
    await sleep(1000);
  }
  console.log('  ready = ' + ready);
  if (!ready) { console.log('起播失败，abort'); try { proc.kill(); } catch { /* */ } process.exit(1); }

  /** 2) 打开增强菜单 */
  const openEnh = await ev(`(() => {
    const b = document.querySelector('[data-role="enhance-btn"]');
    if (!b) return false;
    b.click(); return true;
  })()`);
  console.log('  open enhance = ' + openEnh);
  await sleep(1800);

  /**
   * **收掉桌面干扰窗口再采样**（关键）。
   *
   * 第一次诊断的所有 `WindowFromPoint` 都命中 `Antigravity`（pid 13016，
   * `Chrome_RenderWidgetHostHWND`，rect `151,36 2190x1295` 覆整屏）——
   * 那是别人的窗口压在 HUD 上，鼠标事件全打给它，HUD 自然一条 DOM 事件都收不到。
   * 这种数据不能用来判定产品。
   */
  {
    const { minimizeOccluders } = require('./_pixel-gate.cjs');
    const occ = minimizeOccluders([String(proc.pid || '')]);
    if (occ.length) console.log('  [DIAG] 已收起干扰窗口：' + occ.join(' ; '));
    note('occluders', occ);
    globalThis.__occ = occ;
    await sleep(900);
    /** 主窗也提一次前台，让 HUD 的 owned 链生效 */
    const mh = await ev(`window.star.invoke('stage:win32Snapshot').then(r=>JSON.stringify(r))`, 15000).catch(() => null);
    note('win32Snapshot', mh);
  }

  /** 3) 找到 HUD 目标并注入事件监听 */
  const list2 = await waitTargets(PORT, 15000).catch(() => []);
  const hudT = list2.find((t) => /hud\/index\.html/.test(t.url));
  note('hudTarget', hudT ? hudT.url : null);
  if (!hudT) { console.log('没有 HUD 目标'); try { proc.kill(); } catch { /* */ } process.exit(1); }
  const hud = await Cdp.connect(hudT.webSocketDebuggerUrl);
  await hud.send('Runtime.enable');

  const inject = await hud.eval(`(() => {
    window.__evts = [];
    const rec = (type) => (e) => {
      const t = e.target;
      const role = t && t.closest ? (t.closest('[data-role]') || {}).getAttribute?.('data-role') : '';
      window.__evts.push({ type, tag: t && t.tagName, role: role || '', x: e.clientX, y: e.clientY });
      if (window.__evts.length > 200) window.__evts.shift();
    };
    ['pointerdown','mousedown','pointerup','mouseup','click'].forEach((ty) => {
      document.addEventListener(ty, rec(ty), true);
    });
    return true;
  })()`, true, 10000);
  console.log('  inject = ' + inject);

  /** 4) 读 HUD 里各 fx-opt 按钮的矩形 + 菜单几何 */
  const geo = await hud.eval(`(() => {
    const menu = document.querySelector('[data-role="hud-menu"]');
    const mr = menu ? menu.getBoundingClientRect() : null;
    const opts = Array.from(document.querySelectorAll('[data-role="fx-opt"]')).map((b) => {
      const r = b.getBoundingClientRect();
      return {
        label: (b.textContent || '').trim().slice(0, 12),
        on: b.getAttribute('data-on'),
        left: Math.round(r.left), top: Math.round(r.top),
        w: Math.round(r.width), h: Math.round(r.height),
        cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2),
      };
    });
    return {
      winW: window.innerWidth, winH: window.innerHeight,
      dpr: window.devicePixelRatio,
      menu: mr ? { left: Math.round(mr.left), top: Math.round(mr.top), w: Math.round(mr.width), h: Math.round(mr.height) } : null,
      optCount: opts.length, opts,
      bodyOverflow: getComputedStyle(document.body).overflow,
      panelW: (() => {
        const p = document.querySelector('[data-role="hud-enhance-panel"]');
        if (!p) return null;
        const r = p.getBoundingClientRect();
        return { left: Math.round(r.left), w: Math.round(r.width), scrollW: p.scrollWidth };
      })(),
    };
  })()`, true, 12000).catch(() => null);
  note('hudGeo', geo);

  /** 5) Win32：每个 fx-opt 中心 WindowFromPoint */
  const procPid = String(proc.pid || '');
  const hudHwnd = await hud.eval('(() => window.__hudHwnd || null)()', true, 5000).catch(() => null);
  note('hudPageHwnd', hudHwnd);

  if (geo && geo.opts && geo.opts.length) {
    /** HUD 窗口的屏幕位置（DIP→物理） */
    const wr = await ev(`window.star.invoke('stage:layoutSnapshot').then(s=>JSON.stringify(s))`, 15000);
    note('layoutSnapshot', wr);
    const winSnap = await ev(`window.star.invoke('stage:win32Snapshot').then(s=>JSON.stringify(s))`, 15000);
    note('win32Snapshot2', winSnap);
    let vd = null; let client = null; let sc = 1;
    try { vd = JSON.parse(wr).videoDip; } catch { /* */ }
    try { const s = JSON.parse(winSnap); client = s.client; sc = s.scaleFactor || 1; } catch { /* */ }
    note('map', { vd, client, sc });
    const mapX = (x) => Math.round((client ? client.x : 0) + ((vd ? vd.left : 0) + x) * sc);
    const mapY = (y) => Math.round((client ? client.y : 0) + ((vd ? vd.top : 0) + y) * sc);

    const probes = [];
    for (const o of geo.opts.slice(0, 8)) {
      const sx = mapX(o.cx); const sy = mapY(o.cy);
      const info = ps(`Write-Output ([D]::Info(${sx}, ${sy}))`);
      probes.push({ label: o.label, cx: o.cx, cy: o.cy, sx, sy, raw: info });
    }
    note('win32Probes', probes);
    console.log('\n  === WindowFromPoint 探测（HUD 本地 → 屏幕） ===');
    for (const p of probes) {
      const [hwnd, pid, cls, root, rpid, rcls, rect] = p.raw.split('|');
      console.log(`  ${p.label.padEnd(10)} hud(${p.cx},${p.cy}) → screen(${p.sx},${p.sy}) hitPid=${pid} cls=${cls}`);
      console.log(`  ${''.padEnd(10)} root=${root} rootPid=${rpid} rootCls=${rcls} rect=${rect}`);
      console.log(`  ${''.padEnd(10)} appPid=${procPid} 是HUD=${rpid === procPid} 是mpv=${rpid !== procPid}`);
      void hwnd;
    }
    globalThis.__map = { mapX, mapY };
  }

  /** 6) 连续真实点击 3 个不同按钮，每次点击后 dump 事件（查"第 2 次起点不动"） */
  if (geo && geo.opts && geo.opts.length) {
    const m = globalThis.__map || { mapX: (x) => x, mapY: (y) => y };
    const picks = [];
    const byLabel = (re) => geo.opts.find((o) => re.test(o.label));
    const p1 = byLabel(/标准$/); const p2 = byLabel(/鲜明|通透/); const p3 = byLabel(/^开$/);
    for (const p of [p1, p2, p3]) if (p && picks.length < 3 && !picks.includes(p)) picks.push(p);
    while (picks.length < 3 && picks.length < geo.opts.length) {
      const cand = geo.opts[picks.length];
      if (!picks.includes(cand)) picks.push(cand);
    }
    let round = 0;
    for (const target of picks) {
      round++;
      const sx = m.mapX(target.cx); const sy = m.mapY(target.cy);
      const before = await ev("window.star.invoke('fx:get').then(r=>JSON.stringify(r))");
      ps(`[D]::Click(${sx}, ${sy}); Write-Output 'ok'`);
      await sleep(1400);
      const after = await ev("window.star.invoke('fx:get').then(r=>JSON.stringify(r))");
      const evts = await hud.eval('(() => JSON.stringify(window.__evts || []))()', true, 8000).catch(() => 'null');
      let arr = [];
      try { arr = JSON.parse(evts || '[]'); } catch { /* */ }
      const near = arr.filter((e) => Math.abs(e.x - target.cx) < 40 && Math.abs(e.y - target.cy) < 30);
      const types = near.map((e) => e.type).join(',');
      console.log(`\n  --- 第 ${round} 次点击 ${target.label} @hud(${target.cx},${target.cy}) → screen(${sx},${sy})`);
      console.log(`      fx 变化=${before === after ? '没有' : '有'} · 本次事件=${near.length} [${types}]`);
      note('round' + round, { label: target.label, sx, sy, changed: before !== after, types, nearCount: near.length });
      await hud.eval('(() => { window.__evts = []; return true; })()', true, 5000).catch(() => null);
    }
  }

  fs.writeFileSync(path.join(OUT, 'diag.json'), JSON.stringify({ log, appLog: appLog.join('') }, null, 2), 'utf8');
  console.log('\n  诊断数据：' + path.join(OUT, 'diag.json'));

  try { hud.close(); } catch { /* */ }
  try { cli.close(); } catch { /* */ }
  try { proc.kill(); } catch { /* */ }
  await sleep(800);
  try { execFileSync('taskkill', ['/F', '/IM', 'mpv.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  try { execFileSync('taskkill', ['/F', '/IM', 'electron.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
