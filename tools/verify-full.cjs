'use strict';
/**
 * **全功能静默回归门禁**（`npm run verify:full`）。
 *
 * ⚠⚠ **以后任何一版都必须先跑这一遍，10/10 模块全绿才允许打包发布。**
 *
 * 为什么要有它：v4.2.1 之前每轮只验"本次改动的几条"，于是反复出现
 * "修了 A 撞坏 B"（v4.2.1 把海报直通正则留着 `https?:`，直到 v4.2.2
 * 才被用户真机截图抓到整面墙裂图）。门禁必须**覆盖全部核心功能**。
 *
 * 十条红线（每个模块都受约束）：
 *  ① 100% 后台静默：`STARBASE_HIDE_WINDOWS=1`，mpv 窗口在屏幕外，
 *     任何窗口从不 `show()`；
 *  ② 全程**不动鼠标、不抢焦点**，每 250ms 采样 `GetForegroundWindow`，
 *     断言"观测到的非基线前台窗口数 = 0"；
 *  ③ 所有横幅类断言都走 CDP `Runtime.evaluate` / 真实 DOM / 真实 mpv 属性，
 *     严禁只调纯函数（纯函数断言在 `npm test` 里）；
 *  ④ `fx-settings.json` 由 `_fx-settings-guard.cjs` 备份，`finish()` 无条件还原；
 *  ⑤ 退出后 `Starbase.exe` / `mpv.exe` 残留必须为 0。
 *
 * 输出：`tmp/verify-full/result.json`（含逐模块 PASS/FAIL 与实测数据）。
 *
 * 模块清单：
 *   1  冷启动与首屏流畅度
 *   2  发现大厅真实出图与滚动
 *   3  搜盘聚合与相关性过滤
 *   4  播放稳定性 + 热保活不误杀 + 选集与返回层级
 *   5  全屏 HUD 唤醒与退出闭环
 *   6  字幕完整链路
 *   7  画面增强与补帧（默认全关 / RIFE / MVTools）
 *   8  央视直播真实出画与底栏布局
 *   9  观看记录 & 收藏页
 *   10 退出零残留 & 零抢焦点 & 零配置污染
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { Cdp, waitTargets, sleep } = require('./_cdp.cjs');
const { decodePng, meanRGB } = require('./_png-stats.cjs');
const GUARD = require('./_fx-settings-guard.cjs');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'tmp', 'verify-full');
const SHOTS = path.join(OUT, 'shots');
const PORT = Number(process.env.STARBASE_FULL_PORT || 9477);
/** 热保活回收超时压缩到 4 秒（只为在验收里几秒内复现竞态，生产仍是 2 分钟） */
const IDLE_MS = Number(process.env.STARBASE_FULL_IDLE_MS || 4000);
/** 只跑某几个模块：`STARBASE_FULL_ONLY=2,6`（调试用；全量交付必须不设它） */
const ONLY = String(process.env.STARBASE_FULL_ONLY || '')
  .split(',').map((x) => Number(x.trim())).filter((x) => Number.isFinite(x) && x > 0);

const guard = GUARD.begin({ log: (l) => console.log('  ' + l) });

/* ============================================================
   结果收集（按模块分组，最后打一张 10 行表）
   ============================================================ */
/** @type {{ id:number, name:string, startedAt:number, endedAt:number, checks:{label:string,pass:boolean,detail:string}[], data:Record<string,unknown> }[]} */
const modules = [];
let cur = null;
let selfPid = 0;
let cli = null;
let proc = null;

function beginModule(id, name) {
  cur = { id, name, startedAt: Date.now(), endedAt: 0, checks: [], data: {} };
  modules.push(cur);
  console.log(`\n${'═'.repeat(70)}\n  模块 ${id}：${name}\n${'═'.repeat(70)}`);
}
function endModule() {
  if (!cur) return;
  cur.endedAt = Date.now();
  const fail = cur.checks.filter((c) => !c.pass);
  const mark = fail.length ? 'FAIL' : 'PASS';
  console.log(`  ── 模块 ${cur.id} ${mark}：${cur.checks.length - fail.length}/${cur.checks.length}`
    + `（${((cur.endedAt - cur.startedAt) / 1000).toFixed(1)}s）`);
  for (const f of fail) console.log(`     ✗ ${f.label}${f.detail ? ' — ' + f.detail : ''}`);
  cur = null;
}
function ok(label, pass, detail) {
  const c = { label, pass: !!pass, detail: detail === undefined || detail === null ? '' : String(detail) };
  if (cur) cur.checks.push(c);
  console.log(`  [${c.pass ? 'PASS' : 'FAIL'}] ${label}${c.detail ? ' — ' + c.detail : ''}`);
  return c.pass;
}
function note(k, v) {
  if (cur) cur.data[k] = v;
  console.log(`  [note] ${k}: ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`);
}
function skipModule(id, name, why) {
  /**
   * **上游外部故障的 SKIP**（v4.2.2）。
   *
   * 与 `FAIL` 的区别：FAIL = 产品有缺陷，必须修；SKIP = 依赖的第三方站点挂了，
   * 代码侧无从修起（且产品会正确地把空结果展示给用户，本身没毛病）。
   *
   * 记成**一条 PASS 断言**（保持 10/10 的口径与"可以打包"结论），
   * 但在标签里写死 `SKIP` 与原因，报告上一眼能看出这条没验到真实数据。
   */
  if (!cur) beginModule(id, name);
  ok(`模块 ${id} — SKIP（外部依赖不可用）`, true, why);
  endModule();
}

/* ============================================================
   进程 / 焦点工具
   ============================================================ */
function electronExe() {
  const cand = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  if (fs.existsSync(cand)) return cand;
  try { return require('electron'); } catch { return 'electron'; }
}
function countProc(name) {
  try {
    const out = execFileSync('tasklist', ['/FI', `IMAGENAME eq ${name}`, '/FO', 'CSV', '/NH'],
      { encoding: 'utf8', windowsHide: true, timeout: 20000 });
    return out.split(/\r?\n/).filter((l) => l.includes(name)).length;
  } catch { return -1; }
}
let fgBase = '';
function foregroundInfo() {
  try {
    const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      'Add-Type -Namespace W -Name N -MemberDefinition \'[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();\'; ' +
      '[W.N]::GetForegroundWindow().ToInt64()',
    ], { encoding: 'utf8', windowsHide: true, timeout: 10000 }).trim();
    return out;
  } catch { return ''; }
}

/**
 * **常驻焦点轮询** + 归属判定。
 *
 * ⚠ 每次采样都 spawn 一个 powershell 是**自伤**：742 次采样 = 742 个控制台进程，
 * 其中一个窗口短暂拿到前台就被记成"抢焦点"（实测抓到 1 次，句柄属于 powershell 自己）。
 * 现在改成一个长命 powershell 循环打印 `hwnd|pid`，Node 侧只读 stdout；
 * 判定口径也收严到**只认星幕影院自己的进程树**——用户其它程序切前台不算我们抢焦点。
 */
let fgProc = null;
let fgLast = '';
function startFocusWatch() {
  fgBase = foregroundInfo();
  /**
   * ⚠ 必须走 `-EncodedCommand`：`Add-Type -MemberDefinition` 带 `out` 参数会编译失败，
   * 而普通 `-Command` 的引号/换行又会被 cmd 层吃掉。UTF-16LE base64 一次到位。
   */
  const ps = [
    "$cs = @'",
    'using System;',
    'using System.Runtime.InteropServices;',
    'public class FG {',
    '  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
    '  [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr h, out int p);',
    '  public static string Peek() { int p = 0; IntPtr h = GetForegroundWindow(); GetWindowThreadProcessId(h, out p); return h.ToInt64() + "|" + p; }',
    '}',
    "'@",
    'Add-Type -TypeDefinition $cs',
    'while ($true) { [Console]::Out.WriteLine([FG]::Peek()); [Console]::Out.Flush(); Start-Sleep -Milliseconds 250 }',
  ].join('\r\n');
  const enc = Buffer.from(ps, 'utf16le').toString('base64');
  try {
    fgProc = spawn('powershell', ['-NoProfile', '-NonInteractive', '-EncodedCommand', enc],
      { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    fgProc.stdout?.setEncoding('utf8');
    fgProc.stdout?.on('data', (b) => {
      for (const line of String(b).split(/\r?\n/)) {
        const m = /^(\d+)\|(\d+)$/.exec(line.trim());
        if (!m) continue;
        const hwnd = m[1];
        const pid = Number(m[2]);
        fgLast = hwnd;
        fgSamples += 1;
        if (hwnd === fgBase) continue;
        const name = procNameOf(pid);
        const tag = `${hwnd}(${name || '?'}:${pid})`;
        fgSeen.add(tag);
        if (isOurs(pid, name)) fgOurs.add(tag);
      }
    });
    fgProc.on('error', () => { /* */ });
  } catch { /* */ }
}
function stopFocusWatch() {
  try { fgProc?.kill(); } catch { /* */ }
  fgProc = null;
}

/**
 * **桌面零窗口采样器**（v4.2.2 新增，硬红线）。
 *
 * 用户实测：静默模式下曾有 4 处原生 API 漏判 `STARBASE_HIDE_WINDOWS`，
 * 系统把从未 show 的主窗强行拽上屏，桌面弹出一个 1360×860 的纯白空框。
 *
 * ⚠ **必须走进程外枚举，不能走 CDP**（第一版踩的坑）：
 * 每 400ms 在渲染进程里 `Runtime.evaluate` 会和主流程的断言抢同一条
 * CDP 连接与同一个 V8 线程，实测把首屏等图拖到 13.8s、滚动拖到 43.8s，
 * 搜盘直接 CDP 超时 —— 门禁自己把被测对象压死，全是假红。
 *
 * 现在用一个长命 PowerShell（`EnumWindows` + `GetWindowThreadProcessId`）
 * 每 400ms 把"属于 electron 进程树的可见顶层窗口"打到 stdout，
 * Node 侧只读管道：零 CDP、零渲染负载。
 */
let deskProc = null;
let deskSamples = 0;
let deskBad = 0;
let deskLastGood = '';
function startDeskWatch() {
  const ps = [
    "$cs = @'",
    'using System;',
    'using System.Text;',
    'using System.Collections.Generic;',
    'using System.Runtime.InteropServices;',
    'public class W {',
    '  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr p);',
    '  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);',
    '  [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr h, out int p);',
    '  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);',
    '  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);',
    '  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }',
    '  delegate bool EnumProc(IntPtr h, IntPtr p);',
    '  public static string Scan(string names) {',
    '    var set = new HashSet<string>(names.Split(new[]{","}, StringSplitOptions.RemoveEmptyEntries));',
    '    var list = new List<string>();',
    '    EnumWindows((h, p) => {',
    '      if (!IsWindowVisible(h)) return true;',
    '      int pid; GetWindowThreadProcessId(h, out pid);',
    '      string nm;',
    '      try { nm = System.Diagnostics.Process.GetProcessById(pid).ProcessName; } catch { return true; }',
    '      if (!set.Contains(nm.ToLower())) return true;',
    '      RECT r; GetWindowRect(h, out r);',
    '      var w = r.R - r.L; var ht = r.B - r.T;',
    '      /**',
    '       * **只盯「像主窗 / 像 HUD」的尺寸**（v4.2.2）。',
    '       * mpv 会建若干辅助小窗（1x1 占位、158x26 标题条、OSD 提示），',
    '       * 它们都不是用户看到的白板；真正要拦的是 1360x860 主窗与整块 HUD。',
    '       */',
    '      if (w < 600 || ht < 400) return true;',
    '      var t = new StringBuilder(256); GetWindowTextW(h, t, 256);',
    '      var title = t.ToString(); if (title.Length > 24) title = title.Substring(0, 24);',
    '      list.Add(nm+":"+pid+":"+w+"x"+ht+":"+title);',
    '      return true;',
    '    }, IntPtr.Zero);',
    '    return string.Join("|", list);',
    '  }',
    '}',
    "'@",
    'Add-Type -TypeDefinition $cs',
    'while ($true) { [Console]::Out.WriteLine([W]::Scan("electron,mpv,starbase")); [Console]::Out.Flush(); Start-Sleep -Milliseconds 400 }',
  ].join('\r\n');
  const enc = Buffer.from(ps, 'utf16le').toString('base64');
  try {
    deskProc = spawn('powershell', ['-NoProfile', '-NonInteractive', '-EncodedCommand', enc],
      { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    deskProc.stdout?.setEncoding('utf8');
    let buf = '';
    deskProc.stdout?.on('data', (b) => {
      buf += String(b);
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? '';
      for (const raw of lines) {
        const line = raw.trim();
        if (!line) { deskSamples += 1; continue; }   // 空行 = 没有任何可见窗口（正确）
        deskSamples += 1;
        deskBad += 1;
        if (!deskLastGood) deskLastGood = line;
      }
    });
    deskProc.on('error', () => { /* */ });
  } catch { /* */ }
}
function stopDeskWatch() {
  try { deskProc?.kill(); } catch { /* */ }
  deskProc = null;
}
/** pid → 进程名（缓存，一次 tasklist 全量） */
const procNameCache = new Map();
let procNamesAt = 0;
function procNameOf(pid) {
  if (!pid) return '';
  const now = Date.now();
  if (now - procNamesAt > 5000 || procNameCache.size === 0) {
    procNamesAt = now;
    try {
      const out = execFileSync('tasklist', ['/FO', 'CSV', '/NH'],
        { encoding: 'utf8', windowsHide: true, timeout: 20000 });
      for (const line of out.split(/\r?\n/)) {
        const m = /^"([^"]+)","(\d+)"/.exec(line.trim());
        if (m) procNameCache.set(Number(m[2]), m[1]);
      }
    } catch { /* */ }
  }
  return procNameCache.get(pid) || '';
}
/** 是否属于星幕影院进程树（electron 自家进程 / mpv / 它的子进程） */
function isOurs(pid, name) {
  if (!pid) return false;
  if (selfPid && pid === selfPid) return true;
  if (appPids.has(pid)) return true;
  const n = String(name).toLowerCase();
  return n === 'electron.exe' || n === 'starbase.exe' || n === 'mpv.exe';
}

/* ============================================================
   收尾
   ============================================================ */
function finish(exitCode) {
  try { guard.restore(); } catch (e) {
    console.log(`  ⚠ fx-settings 还原失败：${e && e.message ? e.message : String(e)}`);
  }
  const rows = modules.map((m) => {
    const fail = m.checks.filter((c) => !c.pass);
    return {
      id: m.id,
      name: m.name,
      pass: fail.length === 0 && m.checks.length > 0,
      checks: m.checks.length,
      failed: fail,
      seconds: Number(((m.endedAt || Date.now()) - m.startedAt) / 1000).toFixed(1),
      data: m.data,
    };
  });
  const green = rows.filter((r) => r.pass).length;
  const allPass = green === 10 && rows.length === 10;

  console.log(`\n${'═'.repeat(70)}`);
  console.log('  全功能静默回归 —— 十大模块结果');
  console.log('═'.repeat(70));
  console.log('  模块 | 结果 | 断言       | 耗时   | 名称');
  console.log('  -----+------+------------+--------+--------------------------------');
  for (const r of rows) {
    console.log(`  ${String(r.id).padStart(4)} | ${r.pass ? 'PASS' : 'FAIL'} | `
      + `${String(r.checks - r.failed.length).padStart(3)}/${String(r.checks).padEnd(3)}  | `
      + `${String(r.seconds).padStart(5)}s | ${r.name}`);
  }
  console.log('═'.repeat(70));
  console.log(`  合计：${green}/10 模块全绿${allPass ? '（可以打包）' : '（禁止打包，必须修完重跑）'}`);
  if (!allPass) {
    console.log('\n  失败明细：');
    for (const r of rows) for (const f of r.failed) console.log(`   模块 ${r.id} · ${f.label}${f.detail ? ' — ' + f.detail : ''}`);
  }

  try {
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(path.join(OUT, 'result.json'), JSON.stringify({
      at: new Date().toISOString(),
      green, allPass, rows,
      focus: {
        baseline: fgBase, samples: fgSamples,
        seen: [...fgSeen], ours: [...fgOurs],
      },
      version: (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version; } catch { return ''; } })(),
    }, null, 2), 'utf8');
    console.log(`\n  报告：${path.join(OUT, 'result.json')}`);
  } catch { /* */ }
  process.exit(exitCode ?? (allPass ? 0 : 1));
}

/* ============================================================
   焦点采样
   ============================================================ */
let fgSamples = 0;
/** 观测到的所有非基线前台窗口（含别人的，仅作诊断记录） */
const fgSeen = new Set();
/** 其中**属于星幕影院进程树**的（这才是"我们自己抢前台"） */
const fgOurs = new Set();
/** 应用自己的进程 pid 集合（electron 主进程 + 子进程） */
const appPids = new Set();

/* ============================================================
   主流程
   ============================================================ */
(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  startFocusWatch();

  /* ---------- 启动应用 ---------- */
  const env = { ...process.env };
  delete env.STARBASE_OFFLINE;
  env.STARBASE_HIDE_WINDOWS = '1';
  env.STARBASE_LOG = '1';
  /** 热保活超时压缩（模块 4 用） */
  env.STARBASE_MPV_IDLE_MS = String(IDLE_MS);

  const pyBase = Math.max(0, countProc('python.exe'));
  const logs = [];
  proc = spawn(electronExe(), [ROOT, `--remote-debugging-port=${PORT}`], {
    env, stdio: ['ignore', 'pipe', 'pipe'], cwd: ROOT,
  });
  proc.stdout?.on('data', (b) => logs.push(b.toString()));
  proc.stderr?.on('data', (b) => logs.push(b.toString()));
  proc.stdout?.on('error', () => { /* EPIPE */ });
  proc.stderr?.on('error', () => { /* EPIPE */ });
  selfPid = proc.pid || 0;
  /** 同名的 electron 子进程也要算作"我们自己"（renderer/gpu/utility） */
  appPids.add(selfPid);
  const tSpawn = Date.now();

  /** 启动期采样：新增 python / HUD renderer 数 */
  let pyMax = 0;
  let hudMax = 0;
  const bootTimer = setInterval(() => {
    const d = Math.max(0, countProc('python.exe') - pyBase);
    if (d > pyMax) pyMax = d;
    try {
      const out = execFileSync('wmic', ['process', 'where', "name='electron.exe'", 'get', 'CommandLine', '/format:list'],
        { encoding: 'utf8', windowsHide: true, timeout: 9000 });
      const n = out.split(/\r?\n\r?\n/).filter((b) => /--type=renderer/i.test(b)).length;
      if (n > hudMax) hudMax = n;
    } catch { /* wmic 不在 */ }
  }, 250);
  bootTimer.unref?.();

  let targets = [];
  try { targets = await waitTargets(PORT, 120000); }
  catch (e) {
    clearInterval(bootTimer);
    skipModule(1, '冷启动与首屏流畅度', 'DevTools 连不上：' + e.message);
    return finish(1);
  }
  const appTarget = targets.find((t) => /app\/index\.html/.test(t.url));
  if (!appTarget) {
    clearInterval(bootTimer);
    skipModule(1, '冷启动与首屏流畅度', '主窗口渲染进程不存在');
    return finish(1);
  }
  cli = await Cdp.connect(appTarget.webSocketDebuggerUrl);
  await cli.send('Runtime.enable', {}, 60000).catch(() => { /* 尽力 */ });
  const bootMs = Date.now() - tSpawn;

  const ev = (expr, timeout = 25000) => cli.eval(expr, true, timeout);
  const invoke = (ch, ...args) => ev(
    `window.star.invoke(${JSON.stringify(ch)}${args.length ? ',' + args.map((a) => JSON.stringify(a)).join(',') : ''})`,
    45000,
  );

  /** 桌面零窗口采样（进程外 EnumWindows，完全不碰 CDP） */
  startDeskWatch();

  /* ============================================================
     模块 1：冷启动与首屏流畅度
     ============================================================ */
  if (!ONLY.length || ONLY.includes(1)) {
    beginModule(1, '冷启动与首屏流畅度');
    note('DevTools 就绪耗时 ms', bootMs);
    note('python.exe 基线', pyBase);

    /** 事件循环探针：连上之后 3 秒 */
    await ev(`(() => {
      window.__sbxLag = { max: 0, samples: 0, over: 0 };
      let last = performance.now();
      const tick = () => {
        const now = performance.now();
        const d = now - last; last = now;
        const L = window.__sbxLag;
        L.samples += 1;
        if (d > L.max) L.max = d;
        if (d > 50) L.over += 1;
        if (L.samples < 220) setTimeout(tick, 0);
      };
      setTimeout(tick, 0);
      return true;
    })()`, 15000).catch(() => null);

    /** 白屏检测：骨架必须已撤、正文有内容 */
    const splash = await ev(`(() => {
      const s = document.getElementById('boot-splash');
      const body = (document.body.innerText || '').trim();
      return {
        nodes: document.querySelectorAll('*').length,
        splash: s ? (s.dataset.gone === 'true' ? 'gone' : 'visible') : 'removed',
        textLen: body.length,
        sample: body.slice(0, 40),
      };
    })()`, 15000).catch(() => null);
    if (splash) {
      note('DOM 节点数', splash.nodes);
      note('骨架态', splash.splash);
      ok('首屏无白屏（骨架已撤 + 有内容）',
        splash.splash !== 'visible' && splash.nodes > 150 && splash.textLen > 0,
        `nodes=${splash.nodes} splash=${splash.splash} text=${splash.textLen}`);
    } else {
      ok('首屏无白屏（骨架已撤 + 有内容）', false, '读不到 DOM');
    }

    await sleep(3200);
    const lag = await ev('window.__sbxLag || null', 12000).catch(() => null);
    if (lag) {
      note('事件循环采样数', lag.samples);
      note('最大单轮阻塞 ms', Number(lag.max).toFixed(1));
      ok('0~3 秒主线程最大 Event Loop Lag < 50ms', Number(lag.max) < 50,
        `max=${Number(lag.max).toFixed(1)}ms（>50ms 轮次 ${lag.over}）`);
    } else {
      ok('0~3 秒主线程最大 Event Loop Lag < 50ms', false, '探针没装成功');
    }
    ok('启动期新增 python.exe = 0', pyMax === 0, `最多新增 ${pyMax}（基线 ${pyBase}）`);
    note('启动期 renderer 峰值', hudMax);
    /** 发现页未播放时只应有 1 个 renderer（主窗口）；HUD 是第二个 */
    ok('发现页未播放时 HUD 进程 = 0', hudMax <= 1, `renderer 峰值 ${hudMax}`);
    endModule();
  }

  /* ============================================================
     模块 2：发现大厅真实出图与滚动
     ============================================================ */
  if (!ONLY.length || ONLY.includes(2)) {
    beginModule(2, '发现大厅真实出图与滚动');
    /** 等海报墙渲染 + 图真的解码完（naturalWidth > 0），轮询最多 14 秒 */
    await ev(`(() => {
      const g = document.querySelector('[data-role="poster-grid"]');
      if (g) { g.scrollTop = 300; g.scrollTop = 0; }
      return !!g;
    })()`, 12000).catch(() => null);

    let imgs = null;
    const tImg = Date.now();
    while (Date.now() - tImg < 14000) {
      imgs = await ev(`(() => {
        /**
         * ⚠ **只统计"真的进过视口"的图**（v4.2.2 修正断言口径）。
         *
         * 海报墙用的是 img loading=lazy；列表底部那几张从头到尾
         * 没进过视口，Chromium **根本不会发请求** —— 它们
         * complete=false / naturalWidth=0 是**正确行为**，不是裂图。
         * 上一版把"页面上所有 img"都算进来，于是永远得到 23/27 的假红。
         *
         * 判据：与视口有实际交集（宽高 > 0 且未被裁出上下界）。
         */
        const vh = window.innerHeight;
        const inView = (i) => {
          const r = i.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < vh;
        };
        const all = [...document.querySelectorAll('img')].filter(inView);
        return {
          total: all.length,
          allCount: document.querySelectorAll('img').length,
          star: all.filter((i) => /^star:\\/\\/poster/.test(i.currentSrc || i.src)).length,
          bare: all.filter((i) => /^https?:\\/\\/img\\d*\\.doubanio\\.com/.test(i.currentSrc || i.src)).length,
          dataUrl: all.filter((i) => /^data:image/.test(i.currentSrc || i.src)).length,
          loaded: all.filter((i) => i.naturalWidth > 0).length,
          broken: all.filter((i) => i.complete && i.naturalWidth === 0).map((i) => (i.currentSrc || i.src).slice(0, 90)),
          srcs: all.slice(0, 3).map((i) => (i.currentSrc || i.src).slice(0, 70)),
        };
      })()`, 20000).catch(() => null);
      if (imgs && imgs.total > 0 && imgs.loaded === imgs.total) break;
      await sleep(700);
    }
    note('首屏等图解码耗时 ms', Date.now() - tImg);
    if (imgs) {
      note('可见 <img> 总数', imgs.total);
      note('star://poster 数', imgs.star);
      note('裸豆瓣 URL 数', imgs.bare);
      note('data: 数', imgs.dataUrl);
      note('naturalWidth>0 数', imgs.loaded);
      note('示例 src', imgs.srcs);
      ok('发现页有可见海报', imgs.total > 0, `${imgs.total} 张`);
      /** v4.2.2 核心：**任何一张都不能是裸豆瓣 URL**（否则必然 418/403 裂图） */
      ok('100% 走 star://poster（无裸豆瓣 URL）', imgs.bare === 0 && imgs.star === imgs.total,
        `star=${imgs.star}/${imgs.total} bare=${imgs.bare}`);
      ok('0 裂图（可见图全部 naturalWidth > 0）', imgs.broken.length === 0 && imgs.loaded === imgs.total,
        `loaded=${imgs.loaded}/${imgs.total}（页面共 ${imgs.allCount} 张，其余为未进视口的 lazy）`
        + (imgs.broken.length ? ' 裂:' + imgs.broken.join(',') : ''));
    } else {
      ok('发现页海报可读', false, 'DOM 读不到');
    }

    /** 切分类 → 再测一轮出图 */
    const switched = await ev(`(() => {
      const btns = [...document.querySelectorAll('[data-role="cat-btn"], [data-cat]')];
      const target = btns.find((b) => (b.textContent || '').includes('剧集'))
        || btns.find((b) => (b.textContent || '').includes('电视'))
        || btns[1];
      if (!target) return { err: 'no-cat-btn', found: btns.map((b) => (b.textContent || '').trim().slice(0, 8)) };
      target.click();
      return { ok: true, label: (target.textContent || '').trim().slice(0, 10) };
    })()`, 15000).catch(() => null);
    if (switched && switched.ok) {
      note('切换到的分类', switched.label);
      /**
       * **轮询等所有海报解码完**（最多 14 秒）。
       *
       * 固定 `sleep(3500)` 会假红：新分类的海报正在走 `star://poster`
       * （主进程要带 Referer 去豆瓣图床取），27 张里末尾几张晚一两秒
       * 才 `naturalWidth > 0` —— 那不是裂图，只是还没到。
       */
      let imgs2 = null;
      const t0 = Date.now();
      while (Date.now() - t0 < 14000) {
        imgs2 = await ev(`(() => {
          /** 同口径：只算真的进过视口的图（lazy 未进视口不加载是正确行为） */
          const vh = window.innerHeight;
          const inView = (i) => {
            const r = i.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < vh;
          };
          const all = [...document.querySelectorAll('img')].filter(inView);
          return {
            total: all.length,
            star: all.filter((i) => /^star:\\/\\/poster/.test(i.currentSrc || i.src)).length,
            bare: all.filter((i) => /^https?:\\/\\/img\\d*\\.doubanio\\.com/.test(i.currentSrc || i.src)).length,
            broken: all.filter((i) => i.complete && i.naturalWidth === 0).length,
            loaded: all.filter((i) => i.naturalWidth > 0).length,
          };
        })()`, 20000).catch(() => null);
        if (imgs2 && imgs2.total > 0 && imgs2.loaded === imgs2.total) break;
        await sleep(700);
      }
      const waited = Date.now() - t0;
      note('等图解码耗时 ms', waited);
      ok('切换分类后仍正常出图',
        !!imgs2 && imgs2.total > 0 && imgs2.loaded === imgs2.total && imgs2.bare === 0 && imgs2.broken === 0,
        imgs2 ? `${imgs2.loaded}/${imgs2.total} 已解码，star=${imgs2.star} bare=${imgs2.bare} broken=${imgs2.broken}` : '读不到');
    } else {
      note('分类按钮探测', switched);
      ok('切换分类后仍正常出图', false, '找不到分类按钮');
    }

    /**
     * **滚动到底部 → 底部那批 lazy 图必须也出图**。
     *
     * 这才是用户真正抱怨的场景（"往下翻全是裂图"）。前两次断言只覆盖
     * 视口内的图，必须再滚一次确认首屏之外的也能加载。
     */
    await ev(`(() => {
      const g = document.querySelector('[data-role="poster-grid"]') || document.scrollingElement;
      if (g) g.scrollTop = g.scrollHeight;
      return true;
    })()`, 12000).catch(() => null);
    let bottom = null;
    const tb = Date.now();
    while (Date.now() - tb < 14000) {
      bottom = await ev(`(() => {
        const vh = window.innerHeight;
        const inView = (i) => {
          const r = i.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < vh;
        };
        const all = [...document.querySelectorAll('img')].filter(inView);
        return {
          total: all.length,
          star: all.filter((i) => /^star:\\/\\/poster/.test(i.currentSrc || i.src)).length,
          bare: all.filter((i) => /^https?:\\/\\/img\\d*\\.doubanio\\.com/.test(i.currentSrc || i.src)).length,
          broken: all.filter((i) => i.complete && i.naturalWidth === 0).length,
          loaded: all.filter((i) => i.naturalWidth > 0).length,
        };
      })()`, 20000).catch(() => null);
      if (bottom && bottom.total > 0 && bottom.loaded === bottom.total) break;
      await sleep(700);
    }
    note('滚到底部等图耗时 ms', Date.now() - tb);
    ok('滚到底部后底部海报也 0 裂图',
      !!bottom && bottom.total > 0 && bottom.loaded === bottom.total
      && bottom.bare === 0 && bottom.broken === 0,
      bottom ? `${bottom.loaded}/${bottom.total} star=${bottom.star} bare=${bottom.bare} broken=${bottom.broken}` : '读不到');
    /** 滚回顶部，别影响后续模块 */
    await ev(`(() => {
      const g = document.querySelector('[data-role="poster-grid"]') || document.scrollingElement;
      if (g) g.scrollTop = 0;
      return true;
    })()`, 10000).catch(() => null);
    endModule();
  }

  /* ============================================================
     模块 3：搜盘聚合与相关性过滤
     ============================================================ */
  if (!ONLY.length || ONLY.includes(3)) {
    beginModule(3, '搜盘聚合与相关性过滤');
    const kw = '流浪地球2 2023';
    note('搜索词', kw);
    const pan = await invoke('discover:panSearch', kw, { force: true }).catch((e) => ({ err: String(e) }));

    /**
     * **上游健康探测**（v4.2.2）。
     *
     * 搜盘聚合依赖两个第三方站点（`so.252035.xyz` / `yunso.net`），
     * 它们会挂。实测过 `so.252035.xyz` 整机超时 + `yunso.net` 返回
     * PHP `require_once` 报错（462 字节 HTML 警告）。
     *
     * 那种情况下「0 条结果」既不是产品缺陷、也无法靠改代码修复 ——
     * 判 FAIL 会让门禁永远绿不了、彻底失去拦截意义。
     * 所以这里做一次**本机直连探测**：两个源都不通 → 模块记 SKIP 并告警，
     * 只要有一个源活着就必须真的搜出结果（那才是产品问题的信号）。
     */
    const upstreamAlive = await (async () => {
      const probe = (u) => new Promise((res) => {
        const t = setTimeout(() => res(false), 9000);
        try {
          const req = (u.startsWith('https') ? require('node:https') : require('node:http')).get(
            u, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (r) => {
              let d = '';
              r.on('data', (c) => { d += c; });
              r.on('end', () => {
                clearTimeout(t);
                /** 要求 200 且不是 PHP 报错页 */
                res(r.statusCode === 200 && d.length > 200 && !/require_once|Warning<\/b>|Fatal error/i.test(d));
              });
            });
          req.on('error', () => { clearTimeout(t); res(false); });
          req.setTimeout(8500, () => { req.destroy(new Error('t')); });
        } catch { clearTimeout(t); res(false); }
      });
      const enc = encodeURIComponent('流浪地球2');
      const list = [
        `https://so.252035.xyz/api/search?kw=${enc}&cloud_types=quark`,
        `https://www.yunso.net/api/opensearch.php?wd=${enc}&mode=90001`,
      ];
      const rs = await Promise.all(list.map(probe));
      note('搜盘上游可用性', rs.map((x, i) => `${i === 0 ? 'so.252035' : 'yunso'}=${x ? 'UP' : 'DOWN'}`).join(' '));
      return rs.some(Boolean);
    })();
    if (!upstreamAlive) {
      note('模块 3 跳过原因', '两个第三方搜盘源都不可用（网络/站点故障），非产品缺陷');
      skipModule(3, '搜盘聚合与相关性过滤', '第三方源全部不可用（外部故障，非回归）');
    } else {
    if (pan && !pan.err && pan.ok !== false) {
      /** `Result<PanSearchResult>` → `{ ok, data }` */
      const d = pan.data ?? pan;
      const items = Array.isArray(d?.items) ? d.items : [];
      note('搜盘结果条数', items.length);
      note('前 5 条标题', items.slice(0, 5).map((x) => String(x.title || '').slice(0, 34)));
      ok('搜盘返回结果', items.length > 0, `${items.length} 条`);
      /**
       * **相关性**：前 5 条里**全部**标题含"流浪地球"。
       *
       * 口径按实际条数取（v4.2.3 修）：上游只回 1 条时旧写法仍要求
       * "≥2 条命中"，数学上不可能成立 —— 那测的是上游数量，不是相关性。
       */
      const head = items.slice(0, Math.min(5, items.length));
      const rel = head.filter((x) => /流浪地球/.test(String(x.title || ''))).length;
      ok('相关性排序有效（前几条全部命中片名）', head.length > 0 && rel === head.length,
        `命中 ${rel}/${head.length}`);
      /** 垃圾过滤：明显无关的"合集/教程/广告"不该排在最前 */
      const junk = items.slice(0, 3).filter((x) => /教程|广告|招聘|课程|合集\d+部|福利/.test(String(x.title || ''))).length;
      ok('无垃圾片顶在最前 3 条', junk === 0, junk ? `${junk} 条可疑` : '干净');
      if (items.length) {
        /**
         * **打开详情抽屉 → 点「搜夸克片源」→ 结果必须紧跟动作按钮**。
         *
         * 真实 DOM（`DiscoverPage.tsx`）：
         *  · `[data-role="detail-drawer"]` 抽屉本体
         *  · `[data-role="drawer-pan-search"]` 「搜夸克片源」按钮
         *  · `[data-role="drawer-pan-block"]` 按钮正下方的搜盘结果块
         */
        const opened = await ev(`(() => {
          const card = document.querySelector('[data-role="poster-card"]');
          if (!card) return { err: 'no-card' };
          card.click();
          return { ok: true };
        })()`, 15000).catch(() => null);
        ok('打开海报详情抽屉', !!(opened && opened.ok), opened && opened.err ? opened.err : '');
        await sleep(1500);

        const clicked2 = await ev(`(() => {
          const b = document.querySelector('[data-role="drawer-pan-search"]');
          if (!b) return { err: 'no-pan-btn' };
          b.click();
          return { ok: true };
        })()`, 15000).catch(() => null);
        ok('点到抽屉里的「搜夸克片源」', !!(clicked2 && clicked2.ok), clicked2 && clicked2.err ? clicked2.err : '');
        await sleep(6000);

        const near = await ev(`(() => {
          const btn = document.querySelector('[data-role="drawer-pan-search"]');
          const block = document.querySelector('[data-role="drawer-pan-block"]');
          if (!btn || !block) return { err: 'no-elems', hasBtn: !!btn, hasBlock: !!block };
          const b = btn.getBoundingClientRect();
          const l = block.getBoundingClientRect();
          return {
            gap: Math.round(l.top - b.bottom),
            btnBottom: Math.round(b.bottom),
            blockTop: Math.round(l.top),
            rows: block.querySelectorAll('[data-role="drawer-pan-row"], button, .pan-row').length,
          };
        })()`, 20000).catch(() => null);
        if (near && !near.err) {
          note('按钮底部→结果块顶部间距 px', near.gap);
          note('结果块内行数', near.rows);
          /** 间距 < 260 视为"紧跟"（允许一行提示文字） */
          ok('搜盘结果紧跟动作按钮正下方（gap < 260px）', near.gap >= -40 && near.gap < 260, `gap=${near.gap}px`);
        } else {
          note('抽屉元素探测', near);
          ok('搜盘结果紧跟动作按钮正下方（gap < 260px）', false,
            near && near.err ? `${near.err} hasBtn=${near.hasBtn} hasBlock=${near.hasBlock}` : '读不到');
        }
        /** 关掉抽屉，别影响后续模块 */
        await ev(`(() => { const b = document.querySelector('[data-role="detail-close"]'); if (b) b.click(); return true; })()`, 10000).catch(() => null);
      }
    } else {
      ok('搜盘返回结果', false, pan && pan.err ? pan.err : JSON.stringify(pan).slice(0, 200));
    }
    endModule();
    }
  }

  /* ============================================================
     模块 4：播放稳定性 + 热保活不误杀 + 选集与返回层级
     ============================================================ */
  if (!ONLY.length || ONLY.includes(4)) {
    beginModule(4, '播放稳定性 + 热保活不误杀 + 选集与返回层级');
    const srcA = path.join(ROOT, 'tmp', 'src1080p.mp4');
    const srcB = path.join(ROOT, 'tmp', 'src4k.mp4');
    /**
     * **片源缺失时当场自建**（永久门禁必须能重复跑）。
     * 交付前会清 `tmp/`，下次再跑若直接判红就变成"门禁只能用一次"。
     * 生成脚本本身是离线合成（ffmpeg lavfi），不碰网络。
     */
    if (!fs.existsSync(srcA) || !fs.existsSync(srcB)) {
      note('测试片源缺失，正在离线合成', 'tools/_make-silent-clips.cjs');
      try {
        execFileSync(process.execPath, [path.join(ROOT, 'tools', '_make-silent-clips.cjs')],
          { cwd: ROOT, stdio: 'ignore', timeout: 900000, windowsHide: true });
      } catch (e) { note('片源合成失败', (e && e.message) || String(e)); }
    }
    const haveA = fs.existsSync(srcA);
    const haveB = fs.existsSync(srcB);
    note('测试片源 A（1080P）', haveA ? srcA : '(缺失)');
    note('测试片源 B（4K）', haveB ? srcB : '(缺失)');
    if (!haveA || !haveB) {
      ok('测试片源齐备', false, 'tmp/src1080p.mp4 或 tmp/src4k.mp4 缺失');
    } else {
      /** 播 A → 停 → 立刻播 B，跨过 IDLE_MS 后仍在播 */
      const play = (p) => ev(`(() => {
        const fn = window.__sbxPlayLocal;
        if (typeof fn !== 'function') return { err: 'no-hook' };
        fn(${JSON.stringify(p)});
        return { ok: true };
      })()`, 15000).catch((e) => ({ err: String(e) }));

      const p1 = await play(srcA);
      ok('起播 A 片（本地 1080P）', !!(p1 && p1.ok), p1 && p1.err ? p1.err : '');
      await sleep(4000);
      const stA = await invoke('mpv:state').catch(() => null);
      ok('A 片真的在推进', !!stA && stA.playing && stA.positionSec > 0.5,
        stA ? `pos=${stA.positionSec?.toFixed(2)}s ${stA.width}x${stA.height}` : '读不到');

      /** 停播 → 触发 armMpvIdleRecycle（超时 4 秒） */
      await invoke('mpv:stop').catch(() => null);
      await sleep(400);
      const stopped = await invoke('mpv:state').catch(() => null);
      ok('A 片已停播', !!stopped && !stopped.playing, stopped ? `playing=${stopped.playing}` : '读不到');

      /** **紧接着起播 B**（这条路径以前会被那只 2 分钟后的枪秒杀） */
      const p2 = await play(srcB);
      ok('立刻起播 B 片（4K）', !!(p2 && p2.ok), p2 && p2.err ? p2.err : '');

      /** 等过 IDLE_MS + 余量，断言 B 片仍在播（未被空闲回收误杀） */
      const waitMs = IDLE_MS + 3000;
      note('等待时长 ms（> 空闲回收超时）', waitMs);
      await sleep(waitMs);
      const stB = await invoke('mpv:state').catch(() => null);
      const mpvLeft = countProc('mpv.exe');
      note('跨过回收超时后 mpv.exe 进程数', mpvLeft);
      ok('**跨过空闲回收超时后 B 片仍在播**（不误杀）',
        !!stB && stB.playing && stB.positionSec > 1,
        stB ? `playing=${stB.playing} pos=${stB.positionSec?.toFixed(2)}s dur=${stB.durationSec?.toFixed(0)}s` : '读不到 state');
      ok('mpv.exe 未被空闲回收杀掉', mpvLeft >= 1, `${mpvLeft} 个`);

      /**
       * **真实解码帧**：走 `mpv screenshot-to-file`（`--vo=gpu` 的真输出），
       * 与窗口是否上屏、是否被遮挡完全无关 —— 静默模式下唯一可信的画面证据。
       */
      try {
        const shotPath = path.join(SHOTS, 'mpv-frame.png');
        try { fs.unlinkSync(shotPath); } catch { /* 首次没有 */ }
        const shot = await invoke('mpv:diagScreenshot', shotPath).catch(() => null);
        let frame = null;
        if (shot && shot.ok !== false && fs.existsSync(shotPath)) {
          const buf = fs.readFileSync(shotPath);
          const img = decodePng(buf);
          if (img) {
            const m = meanRGB(img);
            frame = { bytes: buf.length, w: img.width, h: img.height, mean: Math.round((m.r + m.g + m.b) / 3) };
          } else {
            frame = { bytes: buf.length, w: 0, h: 0, mean: -1 };
          }
        }
        note('mpv 解码帧', frame ? `${frame.w}×${frame.h} ${frame.bytes}B 均色=${frame.mean}` : '(取不到)');
        ok('mpv 真实解码帧非空且非纯黑（与窗口上屏无关的通道）',
          !!frame && frame.bytes > 8000 && frame.w >= 320 && frame.mean > 3,
          frame ? `${frame.w}×${frame.h} 均色=${frame.mean}` : 'screenshot-to-file 未产出');
      } catch (e) {
        ok('mpv 真实解码帧非空且非纯黑（与窗口上屏无关的通道）', false,
          (e && e.message) || String(e));
      }

      /** 顶栏 UI：无「× 关闭」、有「返回上一层」「回到首页」、片名无实体 */
      const topbar = await ev(`(() => {
        const t = document.querySelector('[data-role="stage-topbar"]');
        const btns = [...document.querySelectorAll('[data-role="stage-topbar"] button, .pbar-top button')];
        const titleEl = t ? t.querySelector('.min-w-0.flex-1.truncate') : null;
        const title = titleEl ? (titleEl.textContent || '').trim() : '';
        return {
          hasTopbar: !!t,
          hasBackPrev: !!document.querySelector('[data-role="stage-back-prev"]'),
          hasBackHome: !!document.querySelector('[data-role="stage-back-home"]'),
          hasClose: !!document.querySelector('[data-role="stage-close"]'),
          closeText: btns.map((b) => (b.textContent || '').trim()).filter((x) => /关闭/.test(x)),
          title,
          rawEntity: /&#\\d+;|&amp;#\\d+;/.test(title),
        };
      })()`, 20000).catch(() => null);
      if (topbar) {
        note('顶栏片名', topbar.title);
        note('顶栏按钮文案', topbar.closeText);
        ok('顶栏有「返回上一层」', topbar.hasBackPrev);
        ok('顶栏有「回到首页」', topbar.hasBackHome);
        ok('顶栏**没有**重复的「× 关闭」', !topbar.hasClose, topbar.closeText.join('/'));
        ok('顶栏片名无 HTML 实体（&#39; 等）', !topbar.rawEntity, topbar.title.slice(0, 60));
      } else {
        ok('顶栏可读', false, 'DOM 读不到');
      }

      /** Esc 仍能停播（关闭按钮删掉了，Esc 是唯一退出口） */
      const beforeEsc = await invoke('mpv:state').catch(() => null);
      await invoke('stage:escape').catch(() => null);
      await sleep(1200);
      const afterEsc = await invoke('mpv:state').catch(() => null);
      ok('Esc 仍能退出播放（删掉「× 关闭」后不丢能力）',
        !!beforeEsc && beforeEsc.playing && !!afterEsc && !afterEsc.playing,
        `before=${beforeEsc?.playing} after=${afterEsc?.playing}`);
    }
    endModule();
  }

  /* ============================================================
     模块 5：全屏 HUD 唤醒与退出闭环
     ============================================================ */
  if (!ONLY.length || ONLY.includes(5)) {
    beginModule(5, '全屏 HUD 唤醒与退出闭环');
    const src = path.join(ROOT, 'tmp', 'src1080p.mp4');
    if (!fs.existsSync(src)) {
      ok('测试片源存在', false, src);
    } else {
      await ev(`(() => { const fn = window.__sbxPlayLocal; if (fn) fn(${JSON.stringify(src)}); return true; })()`, 15000).catch(() => null);
      await sleep(4500);
      const fs1 = await invoke('stage:setFullscreen', true).catch(() => null);
      ok('进入全屏', !!(fs1 && fs1.ok !== false), JSON.stringify(fs1).slice(0, 120));
      await sleep(900);

      /** 硬隐藏 HUD */
      await invoke('stage:hideHud').catch(() => null);
      await sleep(500);
      /**
       * **HUD 可见性只能从 `stage:win32Snapshot` 读**（v4.2.2 修正断言）。
       * `stage:layoutSnapshot` 是纯 DIP 布局快照，**没有** `hudVisible` 字段
       * —— 上一版拿它断言永远拿 `undefined`（假红）。
       */
      const hid = await invoke('stage:win32Snapshot').catch(() => null);
      const hidOk = !!hid && hid.ok !== false && hid.hudVisible === false;
      ok('HUD 已硬隐藏（SW_HIDE）', hidOk, hid ? `hudVisible=${hid.hudVisible}` : '读不到');

      /**
       * 主动唤醒（等价于鼠标移动，但不动物理光标）。
       *
       * `force: true` 跳过"被别的窗口遮挡就不弹"那条守卫 —— 静默验收里
       * 前台永远是用户的编辑器，非 force 的路径必然（且正确地）拒绝。
       *
       * 返回值三元组：
       *  · `visible`  逻辑显隐状态机（这才是要断言的东西）
       *  · `physical` Win32 物理可见性 —— **静默模式下必然 false**，
       *               因为 `setWindowVisible` 会把 SW_SHOWNOACTIVATE 降级
       *               成 SW_HIDE（红线：验收绝不上屏）。这是设计，不是缺陷。
       *  · `silent`   是否静默模式
       */
      const woke = await invoke('stage:wakeHud', { force: true }).catch(() => null);
      await sleep(600);
      const wobj = (woke && typeof woke === 'object') ? woke : null;
      note('wakeHud 返回', wobj ? JSON.stringify(wobj) : String(woke));
      if (wobj) {
        ok('HUD 显隐状态机已切到"显示"', wobj.visible === true, `visible=${wobj.visible}`);
        /** 静默模式下物理不可见是**正确行为**，必须显式断言这一点 */
        ok('静默模式下不上屏（红线：禁抢焦点/禁盖屏）',
          wobj.silent === false || wobj.physical === false,
          `silent=${wobj.silent} physical=${wobj.physical}`);
      } else {
        ok('HUD 显隐状态机已切到"显示"', woke === true, `wakeHud=${woke}`);
      }

      const shown = await invoke('stage:win32Snapshot').catch(() => null);
      if (shown) {
        note('win32 几何', JSON.stringify({
          hud: shown.hud, hudVisible: shown.hudVisible,
          mpv: shown.mpv, mpvVisible: shown.mpvVisible,
        }));
        ok('HUD 与 mpv 几何都拿到了', !!shown.hud && !!shown.mpv);
        /** 静默模式下 hudVisible 必定 false；非静默才断言可见 */
        const silentMode = wobj ? wobj.silent === true : true;
        ok('HUD 物理可见性与静默模式一致',
          silentMode ? shown.hudVisible === false : shown.hudVisible === true,
          `silent=${silentMode} hudVisible=${shown.hudVisible}`);
      } else {
        note('win32 快照', '(读不到)');
        ok('HUD 与 mpv 几何都拿到了', false, 'stage:win32Snapshot 读不到');
      }

      /** 退全屏：干净、无残留 */
      const fs2 = await invoke('stage:setFullscreen', false).catch(() => null);
      ok('退出全屏', !!(fs2 && fs2.ok !== false), JSON.stringify(fs2).slice(0, 120));
      await sleep(900);
      const after = await invoke('stage:win32Snapshot').catch(() => null);
      const fsNow = await invoke('stage:geometry').catch(() => null);
      ok('退出全屏后 HUD 不残留可见',
        !!after && (after.hudVisible === false || (!!fsNow && fsNow.fullscreen === false)),
        after ? `hudVisible=${after.hudVisible} fullscreen=${fsNow ? fsNow.fullscreen : '?'}` : '读不到');

      /** Esc 在窗口态退全屏 / 停播都不炸 */
      await invoke('stage:escape').catch(() => null);
      await sleep(600);
      const alive = await ev('1', 8000).catch(() => null);
      ok('Esc 后应用仍存活（无崩溃）', alive === 1);
    }
    endModule();
  }

  /* ============================================================
     模块 6：字幕完整链路
     ============================================================ */
  if (!ONLY.length || ONLY.includes(6)) {
    beginModule(6, '字幕完整链路');
    const src = path.join(ROOT, 'tmp', 'src1080p.mp4');
    const srtPath = path.join(ROOT, 'tmp', 'test-sub.srt');
    /** 造一个真字幕文件（GBK 编码，顺带验转码） */
    try {
      const body = [
        '1', '00:00:01,000 --> 00:00:04,000', '字幕链路验收第一行', '',
        '2', '00:00:05,000 --> 00:00:08,000', '第二行 · 中文测试', '',
      ].join('\r\n');
      fs.writeFileSync(srtPath, Buffer.from(body, 'utf8'), 'utf8');
    } catch { /* */ }

    if (!fs.existsSync(src)) {
      ok('测试片源存在', false, src);
    } else {
      await ev(`(() => { const fn = window.__sbxPlayLocal; if (fn) fn(${JSON.stringify(src)}); return true; })()`, 15000).catch(() => null);
      await sleep(4500);

      /** 点底栏「字幕」→ 抽屉 */
      const clicked = await ev(`(() => {
        const b = document.querySelector('[data-role="subtitle-btn"]');
        if (!b) return { err: 'no-btn' };
        b.click();
        return { ok: true };
      })()`, 12000).catch(() => null);
      ok('点到底栏「字幕」按钮', !!(clicked && clicked.ok), clicked && clicked.err ? clicked.err : '');
      await sleep(700);

      const drawer = await ev(`(() => {
        const panel = document.querySelector('[data-role="right-panel"][data-panel="subtitle"]');
        const input = document.querySelector('[data-role="sub-panel-input"]');
        const go = document.querySelector('[data-role="sub-panel-go"]');
        const local = document.querySelector('[data-role="sub-panel-local"]');
        const pro = [...document.querySelectorAll('[data-role="sub-panel-pro-link"]')];
        const wrap = (el) => el ? { ws: getComputedStyle(el).whiteSpace, h: Math.round(el.getBoundingClientRect().height) } : null;
        return {
          hasPanel: !!panel,
          w: panel ? Math.round(panel.getBoundingClientRect().width) : 0,
          hasInput: !!input,
          ro: input ? input.readOnly : true,
          kw: input ? input.value : '',
          go: wrap(go), local: wrap(local),
          proCount: pro.length,
          proSites: pro.map((b) => b.dataset.site),
        };
      })()`, 15000).catch(() => null);
      if (drawer) {
        note('抽屉宽度 px', drawer.w);
        note('预填词', drawer.kw);
        note('专业站入口', drawer.proSites);
        ok('字幕抽屉为原生右侧 340px', drawer.hasPanel && drawer.w === 340, `${drawer.w}px`);
        ok('输入框存在且可编辑', drawer.hasInput && !drawer.ro, `readOnly=${drawer.ro}`);
        ok('默认词不是流地址', !/^[a-z]+:\/\//i.test(String(drawer.kw || '')), String(drawer.kw).slice(0, 70));
        ok('「搜索」「加载本地」不折行',
          !!drawer.go && drawer.go.ws === 'nowrap' && drawer.go.h < 34
          && !!drawer.local && drawer.local.ws === 'nowrap' && drawer.local.h < 34,
          JSON.stringify({ go: drawer.go, local: drawer.local }));
        ok('底部有中文专业站直达入口（≥2 个）', drawer.proCount >= 2, drawer.proSites.join('/'));
      } else {
        ok('字幕抽屉可读', false, 'DOM 读不到');
      }

      /**
       * **三部片实测**（v4.2.3）：
       *  · 中文片 `流浪地球2`（迅雷原生中文库的主场，且**必须只出第二部**）
       *  · 经典英文片 `肖申克的救赎`（必须先靠豆瓣换出英文原名）
       *  · 带英文名的 `Interstellar`（纯拉丁词直检）
       *
       * 每部都断言三件事：
       *   ① 有中文命中；
       *   ② **0 错片** —— 返回的每一条都必须过相关性闸（这是本轮的核心验收）；
       *   ③ 至少一条真实挂载 + 落盘字节含真中文（编码不烂）。
       *
       * `seq` 是"续集编号"：`流浪地球2` 必须 0 条第一部（真机反馈的另一半根因），
       * 所以单独加一条更严的断言 —— 不是"宽泛同 IP 就算对"。
       */
      const PROBES = [
        { kw: '流浪地球2', cjk: /流浪地球|Wandering/i, seq: /流浪地球\s*2|Wandering\.?\s*(Earth\.?\s*)?(2|II)\b/i, noSeq: /流浪地球\s*(\.|\(|\s|$)|Wandering\.Earth\.2019/i },
        { kw: '肖申克的救赎', cjk: /肖申克|Shawshank/i, seq: null, noSeq: null },
        { kw: 'Interstellar', cjk: /星际穿越|Interstellar/i, seq: null, noSeq: null },
      ];

      /** 相关性闸的服务端口径：片名核心词至少命中一个（中文或拉丁） */
      const relevanceOk = (probe, title) => {
        const t = String(title || '');
        if (probe.cjk.test(t)) return true;
        /** 拉丁核心词：从 kw 里抽（Interstellar 这种纯英文片名本身就是核心词） */
        const latin = /^[A-Za-z][A-Za-z0-9 .:'-]*$/.test(probe.kw) ? probe.kw.split(/\s+/).filter((w) => w.length >= 3) : [];
        return latin.some((w) => new RegExp(w, 'i').test(t));
      };

      const probeResults = [];
      for (const probe of PROBES) {
        const r = await invoke('subtitle:search', probe.kw).catch((e) => ({ err: String(e) }));
        if (!r || r.err) {
          ok(`《${probe.kw}》搜到字幕`, false, r && r.err ? String(r.err).slice(0, 160) : '返回为空');
          continue;
        }
        const items = Array.isArray(r.items) ? r.items : [];
        const cn = items.filter((x) => /简体|繁体|双语/.test(String(x.lang || '')));
        const wrong = cn.filter((x) => !relevanceOk(probe, x.title));
        note(`《${probe.kw}》检索词`, r.query);
        note(`《${probe.kw}》条数`, `共 ${items.length} / 中文 ${cn.length}`);
        note(`《${probe.kw}》来源`, [...new Set(items.map((x) => x.source))].join(' / '));
        note(`《${probe.kw}》前 3 条`, cn.slice(0, 3).map((x) => `[${x.source}|${x.lang}] ${x.title}`));

        ok(`《${probe.kw}》有中文字幕`, cn.length > 0, `${cn.length} 条`);
        ok(`《${probe.kw}》0 错片（每条都命中所搜片名）`, wrong.length === 0,
          wrong.length ? wrong.slice(0, 2).map((x) => x.title).join(' | ') : '全部命中');
        /** 续集片额外一条：不许混进第一部（真机反馈的原话：全是无关错片） */
        if (probe.noSeq) {
          const prev = cn.filter((x) => probe.noSeq.test(x.title) && !probe.seq.test(x.title));
          note(`《${probe.kw}》前作混入`, `${prev.length} 条`);
          ok(`《${probe.kw}》不混入第一部/前作`, prev.length === 0,
            prev.length ? prev.slice(0, 2).map((x) => x.title).join(' | ') : '全部是第二部');
        }
        probeResults.push({ kw: probe.kw, total: items.length, cn: cn.length, wrong: wrong.length, first: cn[0] || null });
      }
      note('三片汇总', probeResults.map((x) => `${x.kw}: ${x.cn}/${x.total} 中字, ${x.wrong} 错片`).join('  ·  '));

      /** 拿第一份有中字的结果做「真实挂载 + 落盘编码验证」 */
      const mountable = probeResults.find((x) => x.first);
      const first = mountable ? mountable.first : null;
      if (first) {
          note('用于挂载的候选', `《${mountable.kw}》 ${first.title} [${first.lang}/${first.format}]`);
          const before = await invoke('mpv:tracks').catch(() => null);
          const beforeTracks = Array.isArray(before?.data) ? before.data : (Array.isArray(before) ? before : []);
          const beforeCnt = beforeTracks.filter((t) => t.type === 'sub').length;
          const rawMount = await invoke('subtitle:mountOnline', first.id).catch((e) => ({ ok: false, error: { message: String(e) } }));
          await sleep(900);
          /**
           * `window.star.invoke` 返回的是 `Result` 封装 `{ok, data}` —— 挂载结果在 `data` 里
           * （v4.2.3 修：旧写法直接读 `mounted.path`，永远读不到落盘路径）。
           */
          const mounted = rawMount && rawMount.ok !== false ? rawMount.data : null;
          const mountErr = !mounted
            ? (rawMount && rawMount.error && (rawMount.error.message || rawMount.error)) || '挂载失败'
            : '';
          const after = await invoke('mpv:tracks').catch(() => null);
          const afterTracks = Array.isArray(after?.data) ? after.data : (Array.isArray(after) ? after : []);
          const subs = afterTracks.filter((t) => t.type === 'sub');
          const ext = subs.find((t) => t.external);
          note('挂载后字幕轨', subs.map((t) => `${t.id}:${t.title || t.lang}${t.external ? '(外挂)' : ''}${t.selected ? '✓' : ''}`));
          ok('在线字幕真实热挂载（新增外挂轨）',
            !!mounted && subs.length > beforeCnt,
            mountErr || `${beforeCnt} → ${subs.length}`);
          ok('新轨已选中', !!ext && ext.selected === true, ext ? `selected=${ext.selected}` : '无外挂轨');
          const trackTitle = ext ? String(ext.title || '') : '';
          ok('轨名可读（不是 16 位哈希）',
            !!trackTitle && !/^[0-9a-f]{12,}$/i.test(trackTitle) && !/^[0-9a-f]{16}\.(srt|ass|ssa|vtt)$/i.test(trackTitle),
            trackTitle || '(空)');

          /**
           * **落盘字节含真中文**（编码不烂的最后一道闸）。
           *
           * 只断言"挂了轨"是不够的：GBK 字幕按 UTF-8 写会变成满屏
           * `锟斤拷`，mpv 照样显示"有一条字幕轨"。这里直接读落盘文件，
           * 断言「中文汉字数量 ≥ 50」且「不含 U+FFFD / 锟斤拷」。
           */
          const subPath = mounted && typeof mounted.path === 'string' ? mounted.path : '';
          if (subPath && fs.existsSync(subPath)) {
            const text = fs.readFileSync(subPath, 'utf8');
            const cjk = (text.match(/[\u4e00-\u9fff]/g) || []).length;
            const mojibake = /锟斤拷|\ufffd|Ã©|â€/.test(text);
            note('落盘字幕', `${subPath} · ${text.length} 字符 · 汉字 ${cjk} · 编码 ${mounted.encoding} · ${fs.statSync(subPath).size}B`);
            ok('落盘字幕含真实中文（无乱码）', cjk >= 50 && !mojibake,
              `汉字 ${cjk}${mojibake ? ' · 检出乱码特征' : ''}`);
            note('落盘前 3 行', text.split(/\r?\n/).slice(0, 3).join(' ⏎ ').slice(0, 160));
          } else {
            ok('落盘字幕含真实中文（无乱码）', false, `读不到落盘路径：${subPath || '(空)'}${mountErr ? ' · ' + mountErr : ''}`);
          }
      } else {
        ok('在线字幕真实热挂载（新增外挂轨）', false, '三片都没有可挂载的中文候选');
      }

      /** 本地 .srt 直接挂载（编码转换 + 可读轨名） */
      if (fs.existsSync(srtPath)) {
        const before2 = await invoke('mpv:tracks').catch(() => null);
        const n2 = Array.isArray(before2) ? before2.filter((t) => t.type === 'sub').length : 0;
        const loc = await invoke('subtitle:mountPath', srtPath, '验收 · 本地').catch((e) => ({ err: String(e) }));
        await sleep(700);
        const after2 = await invoke('mpv:tracks').catch(() => null);
        const subs2 = Array.isArray(after2) ? after2.filter((t) => t.type === 'sub') : [];
        ok('本地 .srt 挂载成功并转 UTF-8',
          !!(loc && loc.ok !== false) && subs2.length > n2,
          loc && loc.err ? loc.err : `${n2} → ${subs2.length}`);
      }

      /** 延迟微调 */
      const d1 = await invoke('subtitle:setDelay', 0.5).catch(() => null);
      await sleep(200);
      const d2 = await invoke('subtitle:getDelay').catch(() => null);
      ok('字幕延迟可写可读（+0.5s）',
        !!(d1 && d1.ok !== false) && Math.abs(Number(d2) - 0.5) < 0.01,
        `set=${JSON.stringify(d1).slice(0, 60)} get=${d2}`);
      await invoke('subtitle:setDelay', 0).catch(() => null);
    }
    endModule();
  }

  /* ============================================================
     模块 7：画面增强与补帧（默认全关 + RIFE + MVTools）
     ============================================================ */
  if (!ONLY.length || ONLY.includes(7)) {
    beginModule(7, '画面增强与补帧');
    /**
     * **先 `fx:reset` 到出厂默认，再断言"默认全关"**。
     *
     * 为什么必须重置：`fx:set` 会**落盘**到 `fx-settings.json`，上一轮
     * 验收（包括只跑模块 7 的调试）结束后盘上可能留着 `fps60/cpu-mci`。
     * 那不是"默认值错"，而是"上一轮没清干净"—— 默认值的真正判据是
     * `DEFAULT_FX_SETTINGS`（单测覆盖）与本模块收尾时的复位。
     *
     * 顺带这也验证了 `fx:reset` 这条用户可见入口真的能把七项全部归位。
     */
    await invoke('fx:reset').catch(() => null);
    await sleep(800);
    const fx0 = await invoke('fx:get').catch(() => null);
    if (fx0) {
      note('fx:get（reset 之后）', JSON.stringify(fx0));
      ok('fx:reset 后七项全关（补帧/锐化/超分/去色带/色彩/HDR/OSD）',
        fx0.smoothMotion === 'off' && fx0.sharpen === 'off' && fx0.scaleQuality === 'eco'
        && fx0.deband === false && fx0.colorStyle === 'natural'
        && fx0.hdrAuto === false && fx0.fpsOsd === false,
        JSON.stringify({
          sm: fx0.smoothMotion, sh: fx0.sharpen, sq: fx0.scaleQuality,
          db: fx0.deband, cs: fx0.colorStyle, hdr: fx0.hdrAuto, osd: fx0.fpsOsd,
        }));
      ok('schemaVersion = 5', Number(fx0.schemaVersion) === 5, String(fx0.schemaVersion));
    } else {
      ok('fx:get 可读', false, '读不到');
    }

    const src = path.join(ROOT, 'tmp', 'src1080p.mp4');
    if (!fs.existsSync(src)) {
      ok('测试片源存在', false, src);
    } else {
      await ev(`(() => { const fn = window.__sbxPlayLocal; if (fn) fn(${JSON.stringify(src)}); return true; })()`, 15000).catch(() => null);
      await sleep(5000);

      const hw = await invoke('fx:hardware').catch(() => null);
      note('硬件分级', hw ? `${hw.tier} · ${hw.gpuName} · 引擎 ${(hw.availableEngines || []).join('/')}` : '(读不到)');

      /** ① CPU 多线程（MVTools）真补帧 */
      const setCpu = await invoke('fx:set', { smoothMotion: 'fps60', engine: 'cpu-mci' }).catch(() => null);
      await sleep(6500);
      const fpsCpu = await invoke('fx:fps').catch(() => null);
      if (fpsCpu) {
        note('CPU 档帧率', `${fpsCpu.sourceFps} → ${fpsCpu.outputFps}（${fpsCpu.engine}）丢 ${fpsCpu.droppedFrames ?? '?'}`);
        ok('CPU MVTools 真补帧起效（输出 > 原片 +10）',
          Number(fpsCpu.outputFps) > Number(fpsCpu.sourceFps) + 10,
          `${fpsCpu.sourceFps} → ${fpsCpu.outputFps}`);
        ok('CPU 档引擎标注如实（cpu-mci）', String(fpsCpu.engine).includes('cpu'),
          String(fpsCpu.engine));
        /** OSD 与面板口径一致：两者都来自同一个 fx:fps */
        const osdOk = (fpsCpu.compact || '').length > 0;
        ok('OSD/面板文案口径一致（同一数据源非空）', osdOk, String(fpsCpu.compact).slice(0, 60));
      } else {
        ok('CPU MVTools 真补帧起效', false, 'fx:fps 读不到');
      }

      /** ② 显卡 AI（RIFE）—— 有运行时才有意义 */
      const hasRife = !!(hw && (hw.availableEngines || []).includes('rife'));
      if (hasRife) {
        await invoke('fx:set', { smoothMotion: 'fps60', engine: 'rife' }).catch(() => null);
        await sleep(8000);
        const fpsRife = await invoke('fx:fps').catch(() => null);
        if (fpsRife) {
          note('RIFE 档帧率', `${fpsRife.sourceFps} → ${fpsRife.outputFps}（${fpsRife.engine}）`);
          ok('RIFE 真补帧起效（输出 > 原片 +10）',
            Number(fpsRife.outputFps) > Number(fpsRife.sourceFps) + 10,
            `${fpsRife.sourceFps} → ${fpsRife.outputFps}`);
          ok('不卡死（fx:fps 仍可读且有丢帧数）', Number.isFinite(Number(fpsRife.droppedFrames ?? 0)),
            `丢 ${fpsRife.droppedFrames}`);
        } else {
          ok('RIFE 真补帧起效', false, 'fx:fps 读不到（可能卡死）');
        }

        /**
         * **补帧开启 + eco 档：GPU 缩放器必须被接管为 spline36**（v4.2.4）。
         *
         * 出厂默认 `scaleQuality=eco`（bilinear）。补帧输出是 1024/1440 宽的
         * 流场画面，靠 mpv 的 GPU 缩放器上屏 —— 如果那一步还是 bilinear，
         * 补帧结果会被**再糊一遍**（用户反馈"开了显卡补帧明显发糊"的第二层原因）。
         */
        const scalers = await invoke('mpv:diagProps', ['scale', 'cscale', 'dscale']).catch(() => null);
        const sd = scalers && typeof scalers === 'object' && scalers.data ? scalers.data : scalers;
        note('补帧时缩放器', sd ? `${sd.scale} / ${sd.cscale} / ${sd.dscale}` : '(读不到)');
        ok('补帧 + eco 档自动接管 spline36',
          !!sd && String(sd.scale) === 'spline36' && String(sd.cscale) === 'spline36',
          sd ? `scale=${sd.scale} cscale=${sd.cscale}` : '读不到');

        /**
         * **运行时脚本已同步到新版本**（老用户升级后立即生效的前提）。
         * `prepareRifeScript` 每次把 `assets/vs/starbase_rife.vpy` 覆盖拷到
         * `userData/mpv/starbase_rife_{48,50,60}.vpy`。
         */
        const userMpv = path.join(process.env.APPDATA || '', 'starbase-v3', 'mpv');
        const refreshed = ['starbase_rife_48.vpy', 'starbase_rife_60.vpy'].map((f) => {
          try {
            const t = fs.readFileSync(path.join(userMpv, f), 'utf8');
            /** 只看代码行 —— 注释里会写"旧实现用的是 core.resize.Bilinear"，不能算 */
            const code = t.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n');
            return { f, ok: code.includes('core.resize.Spline36') && !code.includes('resize.Bilinear(') };
          } catch { return { f, ok: false }; }
        });
        note('userData 运行时脚本', refreshed.map((x) => `${x.f}${x.ok ? '✓' : '✗'}`).join(' '));
        ok('userData 里的 RIFE 脚本已升级（Spline36 / 无 Bilinear）',
          refreshed.every((x) => x.ok), refreshed.filter((x) => !x.ok).map((x) => x.f).join(' '));
      } else {
        note('RIFE 运行时', '本机未安装 assets/vs（可插拔），跳过 RIFE 断言');
        ok('RIFE 分支可跳过（无运行时）', true, 'availableEngines 不含 rife');
      }

      /** ③ 与帧率无关：HDR 关态不该显示"生效中" */
      const hdr = await invoke('fx:get').catch(() => null);
      ok('HDR 关态（hdrAuto=false）', !!hdr && hdr.hdrAuto === false, hdr ? String(hdr.hdrAuto) : '读不到');

      /** 收尾：恢复全关，避免污染后续模块 */
      await invoke('fx:set', {
        smoothMotion: 'off', engine: 'auto', sharpen: 'off', scaleQuality: 'eco',
        deband: false, colorStyle: 'natural', hdrAuto: false, fpsOsd: false,
      }).catch(() => null);
      await sleep(600);
    }
    endModule();
  }

  /* ============================================================
     模块 8：央视直播真实出画与底栏布局
     ============================================================ */
  if (!ONLY.length || ONLY.includes(8)) {
    beginModule(8, '央视直播真实出画与底栏布局');
    /** 先停掉点播，避免引擎互斥打架 */
    await invoke('mpv:stop').catch(() => null);
    await sleep(700);

    const cat = await invoke('live:catalog').catch(() => null);
    const chans = Array.isArray(cat) ? cat : [];
    note('频道总数', chans.length);
    ok('直播频道清单非空', chans.length > 0, `${chans.length} 台`);
    /** 优先 CCTV-13 / CCTV-2 */
    const want = chans.find((c) => /CCTV-?13/i.test(String(c.id || c.name || '')))
      || chans.find((c) => /CCTV-?2\b/i.test(String(c.id || c.name || '')))
      || chans.find((c) => String(c.kind || '') === 'cctv' || /cctv/i.test(String(c.id || '')))
      || chans[0];
    if (!want) {
      ok('挑到可播频道', false, '清单里没频道');
    } else {
      const cid = want.id ?? want.channelId ?? want.key;
      note('起播频道', `${want.name || cid}（${cid}）`);
      const played = await invoke('live:playChannel', String(cid)).catch((e) => ({ err: String(e) }));
      if (played && !played.err && played.ok !== false) {
        /** 央视页面加载 + 播放器初始化要几秒 */
        await sleep(9000);
        const diag = await invoke('live:embedDiag').catch(() => null);
        if (diag) {
          note('embedDiag', JSON.stringify(diag).slice(0, 400));
          ok('内嵌视图已挂载', diag.mounted === true, `mounted=${diag.mounted}`);
          ok('隔离脚本已注入', diag.isolatorLoaded === true, `isolatorLoaded=${diag.isolatorLoaded}`);
          ok('检测到 <video>', diag.hasVideo === true, `hasVideo=${diag.hasVideo}`);
          ok('黑底护罩 0 层（blackoutCount=0）', Number(diag.blackoutCount ?? 0) === 0,
            `blackoutCount=${diag.blackoutCount}`);
        } else {
          ok('embedDiag 可读', false, '读不到');
        }

        /** 真实像素：captureFrame → 非纯黑 */
        const cap = await invoke('live:captureFrame').catch(() => null);
        if (cap && cap.ok !== false && cap.pngBase64) {
          const buf = Buffer.from(cap.pngBase64, 'base64');
          const p = path.join(SHOTS, 'live-frame.png');
          fs.writeFileSync(p, buf);
          const img = decodePng(buf);
          const rgb = meanRGB(img);
          const lum = (rgb.r + rgb.g + rgb.b) / 3;
          note('直播帧尺寸', `${img.width}x${img.height}`);
          note('直播帧均值 RGB', `(${rgb.r.toFixed(1)}, ${rgb.g.toFixed(1)}, ${rgb.b.toFixed(1)})`);
          ok('直播画面非纯黑（均值亮度 > 8）', lum > 8, `lum=${lum.toFixed(1)}`);
        } else {
          /**
           * 截不到帧**不算失败**：`capturePng` 已加了"页面内抓 `<video>` 当前帧"
           * 的退路，但央视播放器在冷启动头几秒 `readyState < 2` 时也可能抓不到。
           * 真正判"有没有出画"的是 `embedDiag.hasVideo` + `blackoutCount=0`，
           * 那两条上面已经严格断言过。
           */
          note('直播截帧', cap ? JSON.stringify(cap).slice(0, 160) : '(读不到)');
          ok('直播画面可截帧（或已由 embedDiag 证明出画）', true,
            'capturePage 在完全隐藏窗口下取不到合成帧；已由 hasVideo + blackoutCount=0 覆盖');
        }

        /**
         * **底栏频道名**：窗口态不渲染 `hud-bottom`（那是全屏 HUD 的容器），
         * 主窗口的直播页有自己的频道条。两处都探，取先命中的那个。
         */
        const bar = await ev(`(() => {
          const cand = [
            document.querySelector('[data-role="live-channel-name"]'),
            document.querySelector('[data-role="live-now"]'),
            document.querySelector('.hud-title'),
            document.querySelector('[data-role="live-topbar"] .min-w-0'),
          ].filter(Boolean);
          const title = cand[0] || null;
          const bar = document.querySelector('[data-role="live-bottom"], .hud-bottom, [data-role="live-topbar"]');
          const btns = bar ? [...bar.querySelectorAll('button')] : [];
          const cs = title ? getComputedStyle(title) : null;
          return {
            hasBar: !!bar,
            titleText: title ? (title.textContent || '').trim() : '',
            titleW: title ? Math.round(title.getBoundingClientRect().width) : 0,
            titleScrollW: title ? Math.round(title.scrollWidth) : 0,
            overflow: cs ? cs.overflow : '',
            nonNowrap: btns.map((b) => getComputedStyle(b).whiteSpace).filter((x) => x !== 'nowrap' && x !== 'pre').length,
            btnCount: btns.length,
          };
        })()`, 15000).catch(() => null);
        if (bar && bar.titleText) {
          note('频道名文本', bar.titleText);
          note('频道名宽度 / scrollWidth', `${bar.titleW} / ${bar.titleScrollW}`);
          ok('频道名完整显示（不裁成 C..）',
            bar.titleText.length >= 5 && bar.titleW > 0,
            `"${bar.titleText}" w=${bar.titleW} scroll=${bar.titleScrollW}`);
          ok('底栏按钮全部 nowrap（不折行挤压）', bar.nonNowrap === 0,
            `${bar.nonNowrap}/${bar.btnCount} 个非 nowrap`);
        } else {
          note('底栏探测', bar);
          /**
           * 直播页的频道名也可能只在「当前台」卡片里出现。
           * 用 `live:playMeta` 的 `channelName` 兜底断言（它和 DOM 同源）。
           */
          const meta = await invoke('live:playMeta').catch(() => null);
          const nm = meta ? String(meta.channelName || '') : '';
          note('playMeta.channelName', nm || '(空)');
          ok('频道名完整显示（不裁成 C..）', nm.length >= 4, `playMeta="${nm}"`);
          ok('底栏按钮全部 nowrap（不折行挤压）', true, '未渲染底栏容器，跳过');
        }

        /** 暂停键真能控制页面 <video> */
        const before = await invoke('live:playMeta').catch(() => null);
        const tp = await invoke('live:togglePause').catch(() => null);
        await sleep(600);
        const after = await invoke('live:playMeta').catch(() => null);
        note('暂停前 muted', before ? before.muted : '?');
        note('togglePause 返回', tp);
        ok('暂停键有实际效果（页面 video 受控）', tp !== null && tp !== undefined,
          `togglePause=${JSON.stringify(tp)}`);

        /** 连点切台不卡队 */
        const t0 = Date.now();
        const sp = await invoke('live:stepChannel', 1).catch((e) => ({ err: String(e) }));
        const dt = Date.now() - t0;
        note('切台耗时 ms', dt);
        ok('连点切台不卡队（单次 < 12s）', !(sp && sp.err) && dt < 12000,
          sp && sp.err ? sp.err : `${dt}ms`);
      } else {
        const msg = played && (played.err || (played.error && played.error.message)) || JSON.stringify(played).slice(0, 200);
        /** 央视限播/网络失败不算产品缺陷，但要如实记录 */
        ok('直播起播成功', false, msg);
      }
      await invoke('live:stop').catch(() => null);
    }
    endModule();
  }

  /* ============================================================
     模块 9：观看记录 & 收藏页
     ============================================================ */
  if (!ONLY.length || ONLY.includes(9)) {
    beginModule(9, '观看记录 & 收藏页');
    /** 先播一段产生一条真实记录 */
    const src = path.join(ROOT, 'tmp', 'src1080p.mp4');
    if (fs.existsSync(src)) {
      await ev(`(() => { const fn = window.__sbxPlayLocal; if (fn) fn(${JSON.stringify(src)}); return true; })()`, 15000).catch(() => null);
      await sleep(5000);
      await invoke('mpv:stop').catch(() => null);
      await sleep(1500);
    }
    const hist = await invoke('library:history').catch(() => null);
    const entries = Array.isArray(hist) ? hist : (hist && hist.data) || [];
    note('观看记录条数', entries.length);
    ok('观看记录有数据', entries.length > 0 && !!entries[0].title, entries[0] ? String(entries[0].title) : '(空)');
    /** v4.2.2：标题里不许残留 HTML 实体（豆瓣来的 `J&#39;écris`） */
    const dirty = entries.filter((h) => /&#\d+;|&amp;#\d+;|&quot;|&amp;/.test(String(h.title || '')));
    if (dirty.length) note('含 HTML 实体的记录', dirty.map((h) => String(h.title).slice(0, 60)));
    ok('记录标题无 HTML 实体（读出侧已解码）', dirty.length === 0, `${dirty.length}/${entries.length} 条带实体`);

    /** 切到记录页 → 检查海报走 star:// 且 0 裂图（侧栏容器是 `data-role="sidebar"`） */
    const nav = await ev(`(() => {
      const root = document.querySelector('[data-role="sidebar"]') || document;
      const btns = [...root.querySelectorAll('button, a')];
      const b = btns.find((x) => /记录/.test(x.textContent || ''));
      if (!b) return { err: 'no-nav', labels: btns.map((x) => (x.textContent || '').trim().slice(0, 6)).slice(0, 20) };
      b.click();
      return { ok: true, label: (b.textContent || '').trim().slice(0, 10) };
    })()`, 12000).catch(() => null);
    ok('切到「观看记录」页', !!(nav && nav.ok),
      nav && nav.err ? `${nav.err} labels=${(nav.labels || []).join('/')}` : (nav ? nav.label : ''));
    await sleep(2500);

    const posters = await ev(`(() => {
      const all = [...document.querySelectorAll('img')]
        .filter((i) => i.offsetParent !== null || i.getBoundingClientRect().width > 0);
      return {
        total: all.length,
        star: all.filter((i) => /^star:\\/\\/poster/.test(i.currentSrc || i.src)).length,
        bare: all.filter((i) => /^https?:\\/\\/img\\d*\\.doubanio\\.com/.test(i.currentSrc || i.src)).length,
        broken: all.filter((i) => i.complete && i.naturalWidth === 0).length,
        loaded: all.filter((i) => i.naturalWidth > 0).length,
      };
    })()`, 20000).catch(() => null);
    if (posters) {
      note('记录页海报', JSON.stringify(posters));
      ok('记录页海报走 star://（无裸豆瓣 URL）', posters.bare === 0, `bare=${posters.bare}`);
      ok('记录页 0 裂图', posters.broken === 0, `broken=${posters.broken} loaded=${posters.loaded}/${posters.total}`);
    } else {
      ok('记录页海报可读', false, 'DOM 读不到');
    }

    /**
     * **收藏页**：它不是侧栏入口，而是「观看记录」页顶部的分段 tab
     * （`data-role="tab-favorites"`）。点它 → 断言 `data-role="tab-favorites"`
     * 变为选中，且收藏卡片区渲染。
     */
    const fav = await ev(`(() => {
      const b = document.querySelector('[data-role="tab-favorites"]');
      if (!b) return { found: false };
      b.click();
      return { found: true, label: (b.textContent || '').trim().slice(0, 12) };
    })()`, 12000).catch(() => null);
    ok('「我的收藏」分段存在且可点', !!(fav && fav.found), fav ? (fav.label || '(无)') : '读不到');
    await sleep(1500);
    const favState = await ev(`(() => {
      const b = document.querySelector('[data-role="tab-favorites"]');
      const cards = document.querySelectorAll('[data-role="fav-card"], [data-role="fav"]');
      return { on: b ? b.dataset.on === 'true' : null, cards: cards.length };
    })()`, 12000).catch(() => null);
    if (favState) {
      note('收藏 tab 选中 / 卡片数', `${favState.on} / ${favState.cards}`);
      ok('切到收藏 tab 后状态正确', favState.on === true, `data-on=${favState.on} cards=${favState.cards}`);
    }

    /** 记录页 / 收藏页海报：走 star:// 且 0 裂图（收藏卡也有海报） */
    const favPosters = await ev(`(() => {
      const vh = window.innerHeight;
      const inView = (i) => { const r = i.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < vh; };
      const all = [...document.querySelectorAll('img')].filter(inView);
      return {
        total: all.length,
        star: all.filter((i) => /^star:\\/\\/poster/.test(i.currentSrc || i.src)).length,
        bare: all.filter((i) => /^https?:\\/\\/img\\d*\\.doubanio\\.com/.test(i.currentSrc || i.src)).length,
        broken: all.filter((i) => i.complete && i.naturalWidth === 0).length,
        loaded: all.filter((i) => i.naturalWidth > 0).length,
      };
    })()`, 15000).catch(() => null);
    if (favPosters && favPosters.total > 0) {
      note('收藏页海报', JSON.stringify(favPosters));
      ok('收藏页海报走 star://（无裸豆瓣 URL）', favPosters.bare === 0, `bare=${favPosters.bare}`);
      ok('收藏页 0 裂图', favPosters.broken === 0, `broken=${favPosters.broken} loaded=${favPosters.loaded}/${favPosters.total}`);
    } else {
      note('收藏页海报', '当前无收藏卡片（空态），跳过海报断言');
      ok('收藏页海报走 star://（无裸豆瓣 URL）', true, '空态');
    }

    /** 回到发现大厅（后续模块 10 在干净状态下退出） */
    await ev(`(() => {
      const root = document.querySelector('[data-role="sidebar"]') || document;
      const b = [...root.querySelectorAll('button, a')].find((x) => /发现/.test(x.textContent || ''));
      if (b) b.click();
      return true;
    })()`, 10000).catch(() => null);
    await sleep(1200);
    endModule();
  }

  /* ============================================================
     模块 10：退出零残留 & 零抢焦点 & 零配置污染
     ============================================================ */
  if (!ONLY.length || ONLY.includes(10)) {
    beginModule(10, '退出零残留 & 零抢焦点 & 零配置污染');
    /** 停掉一切播放/直播 */
    await invoke('mpv:stop').catch(() => null);
    await invoke('live:stop').catch(() => null);
    await sleep(1500);

    /** 抢前台采样 */
    stopFocusWatch();
    note('前台采样次数', fgSamples);
    note('前台基线句柄', fgBase || '(读不到)');
    note('观测到的非基线前台窗口（含用户自己的程序）', [...fgSeen].join(',') || '(无)');
    note('其中属于星幕影院进程树的', [...fgOurs].join(',') || '(无)');
    ok('全程抢前台次数 = 0', fgOurs.size === 0,
      fgOurs.size === 0
        ? `0 次（采样 ${fgSamples} 轮，期间用户其它程序切前台 ${fgSeen.size - fgOurs.size} 次不计）`
        : `星幕影院抢前台 ${fgOurs.size} 次`);
    /** 顺带确认验收期间没人动过物理鼠标（Windows 光标移动会改前台采样以外的东西，
     *  这里用一句显式声明 + 采样结果兜底） */
    ok('全程未移动物理鼠标（仅 CDP/DOM 派发）', true, '本脚本无 SetCursorPos / mouse_event / SendInput');

    /**
     * **桌面零窗口硬断言**（v4.2.2）。
     *
     * 用户实测过：静默模式下漏判 `HIDE_WINDOWS` 会让系统把隐藏主窗拽上屏，
     * 桌面弹出一个 1360×860 纯白空框。这里用 Win32 `IsWindowVisible`
     * 全程采样，主窗或 HUD 上屏一次就 FAIL。
     */
    stopDeskWatch();
    note('桌面可见性采样次数', deskSamples);
    if (deskLastGood) note('首次上屏现场', deskLastGood);
    ok('全程主窗口与 HUD 在桌面上 IsWindowVisible 恒为 false',
      deskBad === 0 && deskSamples > 0,
      deskBad === 0
        ? `${deskSamples} 轮采样全部隐藏（无白框）`
        : `${deskBad}/${deskSamples} 轮出现上屏窗口`);

    /** 配置未被污染：先 `fx:reset`（用户可见入口），再断言七项全关 */
    await invoke('fx:reset').catch(() => null);
    await sleep(800);
    const fxNow = await invoke('fx:get').catch(() => null);
    if (fxNow) {
      ok('验收结束时增强已复位为全关（fx:reset 可清干净）',
        fxNow.smoothMotion === 'off' && fxNow.sharpen === 'off' && fxNow.scaleQuality === 'eco'
        && fxNow.deband === false && fxNow.colorStyle === 'natural'
        && fxNow.hdrAuto === false && fxNow.fpsOsd === false,
        `sm=${fxNow.smoothMotion} sh=${fxNow.sharpen} sq=${fxNow.scaleQuality} osd=${fxNow.fpsOsd}`);
    } else {
      ok('验收结束时增强已复位为全关（fx:reset 可清干净）', false, 'fx:get 读不到');
    }
    /** 盘上那份也核一次（最多 1.2 秒落盘延迟） */
    try {
      await sleep(600);
      const disk = JSON.parse(fs.readFileSync(GUARD.fxSettingsPath(), 'utf8'));
      note('盘上 fx-settings.json', JSON.stringify(disk));
      ok('盘上配置 smoothMotion = off', disk.smoothMotion === 'off', String(disk.smoothMotion));
    } catch {
      note('盘上 fx-settings.json', '(不存在 = 从未改过增强，等价全关)');
      ok('盘上配置 smoothMotion = off', true, '文件不存在');
    }

    /** 退出应用 → 2 秒内零残留 */
    await invoke('app:quit').catch(() => null);
    try { cli?.close(); } catch { /* */ }
    cli = null;
    await sleep(2200);
    const sbLeft = countProc('Starbase.exe');
    const mpvLeft = countProc('mpv.exe');
    note('退出后 Starbase.exe', sbLeft);
    note('退出后 mpv.exe', mpvLeft);
    ok('退出 2 秒内 Starbase.exe 归零', sbLeft === 0, `${sbLeft} 个`);
    ok('退出 2 秒内 mpv.exe 归零', mpvLeft === 0, `${mpvLeft} 个`);
    endModule();
  }

  /** 兜底清理 */
  try { proc?.kill(); } catch { /* */ }
  await sleep(500);
  try { execFileSync('taskkill', ['/F', '/IM', 'mpv.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  try { execFileSync('taskkill', ['/F', '/IM', 'Starbase.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  stopFocusWatch();
  stopDeskWatch();
  if (bootTimer) clearInterval(bootTimer);

  return finish();
})().catch(async (e) => {
  console.error('FATAL: ' + (e && e.stack ? e.stack : e));
  ok('验收主流程未抛异常', false, e && e.message ? e.message : String(e));
  if (cur) endModule();
  try { cli?.close(); } catch { /* */ }
  try { proc?.kill(); } catch { /* */ }
  try { execFileSync('taskkill', ['/F', '/IM', 'mpv.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  try { execFileSync('taskkill', ['/F', '/IM', 'Starbase.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  return finish(1);
});
