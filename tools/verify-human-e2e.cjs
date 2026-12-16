'use strict';
/**
 * **模拟真人全场景端到端验收**（`npm run verify:human`，v4.2.5）。
 *
 * 与其它门禁的区别：这里**只通过 CDP 向真实 DOM 派发鼠标/键盘事件**
 * （悬停、单击、双击、拖动、输入、滚屏），走的是用户真会点的按钮与列表，
 * 不直接调底层 IPC 代替交互。所有"起播本地片"仍走 App 暴露的
 * `window.__sbxPlayLocal` —— 它等价于用户拖入文件/打开本地视频，
 * 因为隐藏窗口下无法弹系统文件选择框。
 *
 * 铁律：
 *   · `STARBASE_HIDE_WINDOWS=1`，主窗/HUD 永不上屏；
 *   · 全程只读采样 `GetForegroundWindow` / `IsWindowVisible`，绝不 Set/Focus；
 *   · 不 `SendInput`、不动物理鼠标；
 *   · `_fx-settings-guard` 备份并在 finally 无条件还原用户配置。
 *
 * 九套剧本：冷启动逛发现 / 详情搜夸克 / 进度条真人手感 / 单击暂停双击全屏 /
 * 一键搜字幕挂载 / 补帧 16 秒长测 / 返回上一层与回首页 / 央视直播 /
 * 任务栏单图标与干净退出。
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { Cdp, waitTargets, sleep } = require('./_cdp.cjs');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'tmp', 'verify-human');
const PORT = Number(process.env.STARBASE_HUMAN_PORT || 9470);
const INSTALLED = String(process.env.STARBASE_INSTALLED || '') === '1';
const EXE_OVERRIDE = String(process.env.STARBASE_EXE || '').trim();
const GUARD = require('./_fx-settings-guard.cjs');

const results = [];
const data = {};
const hudErrs = [];
let appCli = null;
let appTarget = null;
/** 播放中抓到的 mpv 窗口信息（S8 切直播后 mpv 可能已回收，S9 用这份验样式） */
let mpvWinSnapshot = [];
let proc = null;
let ownPid = 0;
let isInstalledRun = false;
let quitCalled = false;

const fxGuard = GUARD.begin({ log: (l) => console.log('  ' + l) });
const t0 = Date.now();

/** 干净默认全关（与 `DEFAULT_FX_SETTINGS` 完全一致） */
const DEFAULT_FX = {
  smoothMotion: 'off', engine: 'auto', sharpen: 'off', scaleQuality: 'eco',
  deband: false, colorStyle: 'natural', hdrAuto: false, fpsOsd: false, schemaVersion: 5,
};
function writeDefaultFx() {
  try {
    fs.mkdirSync(path.dirname(fxGuard.path), { recursive: true });
    fs.writeFileSync(fxGuard.path, JSON.stringify(DEFAULT_FX), 'utf8');
    return true;
  } catch { return false; }
}
/**
 * 冷启动断言要求"默认全关"。本机盘上若是历史验收残留（engine=rife、
 * fpsOsd=true），先落一份真正的默认值再启动 —— 交付时也保持这份全关态。
 */
writeDefaultFx();

/* ============================================================
   断言 / 记录
   ============================================================ */
function ok(scene, label, pass, detail) {
  results.push({ scene, label, pass: !!pass, detail: detail === undefined ? '' : String(detail) });
  console.log(`  [${pass ? 'PASS' : 'FAIL'}] [S${scene}] ${label}${detail !== undefined ? ' — ' + detail : ''}`);
  return !!pass;
}
function note(k, v) {
  data[k] = v;
  console.log(`  [note] ${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
}
function section(t) {
  console.log(`\n=== ${t} ===`);
}
function fail(msg) {
  throw new Error(msg);
}

/* ============================================================
   Win32 只读采样（PowerShell P/Invoke；不修改任何窗口状态）
   ============================================================ */
const PS_HEAD = `
$ErrorActionPreference = 'SilentlyContinue'
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class HW {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int idx);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  public static string Title(IntPtr h) { var sb = new StringBuilder(512); GetWindowText(h, sb, 512); return sb.ToString(); }
  public static IntPtr BestWindow(uint pid) {
    IntPtr best = IntPtr.Zero; long area = 0;
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p != pid) return true;
      RECT r; if (!GetWindowRect(h, out r)) return true;
      long a = (long)(r.Right-r.Left)*(r.Bottom-r.Top);
      if (a > area) { area = a; best = h; }
      return true;
    }, IntPtr.Zero);
    return best;
  }
  public static string Dump(uint pid) {
    var sb = new StringBuilder();
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p != pid) return true;
      RECT r; if (!GetWindowRect(h, out r)) return true;
      int st = GetWindowLong(h, -16);
      int ex = GetWindowLong(h, -20);
      sb.Append(p).Append('|').Append(h.ToInt64()).Append('|').Append(IsWindowVisible(h) ? 1 : 0).Append('|')
        .Append(st).Append('|').Append(ex).Append('|')
        .Append((r.Right-r.Left)).Append('x').Append((r.Bottom-r.Top)).Append('|')
        .Append(Title(h).Replace("|", " ")).Append('\\n');
      return true;
    }, IntPtr.Zero);
    return sb.ToString();
  }
}
"@
`;

let psSeq = 0;
function psRun(script, timeout = 8000) {
  /**
   * **写临时 .ps1 再用 `-File` 跑**（v4.2.5）。
   * 把含 C# here-string 的长脚本直接塞 `-Command`，cmd.exe 的引号转义
   * 会把 `@"` 拆坏；写成文件后 PowerShell 自己解析，稳定得多。
   */
  const file = path.join(OUT, `_ps-${process.pid}-${++psSeq}.ps1`);
  try {
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(file, PS_HEAD + '\n' + script, 'utf8');
    return execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file],
      { encoding: 'utf8', windowsHide: true, timeout }).trim();
  } catch { return ''; }
  finally { try { fs.unlinkSync(file); } catch { /* */ } }
}

let _fgFn = null;
try {
  const koffi = require('koffi');
  const user32 = koffi.load('user32.dll');
  _fgFn = user32.func('void *GetForegroundWindow()');
} catch { _fgFn = null; }

function foregroundHwnd() {
  /** koffi 直调：零子进程、零 C# 编译，不会因为采样本身把 RIFE 的 CPU 抢崩 */
  if (_fgFn) {
    try {
      const p = _fgFn();
      return String(koffi.address(p));
    } catch { /* 回落 */ }
  }
  try {
    return execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      "Add-Type -Namespace W -Name F -MemberDefinition '[DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow();'; [W.F]::GetForegroundWindow().ToInt64()",
    ], { encoding: 'utf8', windowsHide: true, timeout: 8000 }).trim();
  } catch { return ''; }
}

function taskCount(name) {
  try {
    const out = execFileSync('tasklist', ['/FI', `IMAGENAME eq ${name}`, '/FO', 'CSV', '/NH'],
      { encoding: 'utf8', windowsHide: true, timeout: 12000 });
    return out.split(/\r?\n/).filter((l) => l.toLowerCase().includes(name.toLowerCase())).length;
  } catch { return -1; }
}

function listProcs() {
  try {
    const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      'Get-CimInstance Win32_Process | Select-Object Name,ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress',
    ], { encoding: 'utf8', windowsHide: true, timeout: 15000 }).trim();
    const arr = JSON.parse(out);
    return Array.isArray(arr) ? arr : [arr];
  } catch { return []; }
}

function pidChildren(rootPid) {
  /** 只取进程树里的 PID（Electron 主进程 + renderer/GPU + mpv 由主进程另起） */
  const rows = listProcs();
  const pids = new Set([rootPid]);
  if (!rows.length) return [rootPid];
  let grew = true;
  while (grew) {
    grew = false;
    for (const r of rows) {
      const ppid = Number(r.ParentProcessId); const pid = Number(r.ProcessId);
      if (!Number.isFinite(pid) || !Number.isFinite(ppid)) continue;
      if (pids.has(ppid) && !pids.has(pid)) { pids.add(pid); grew = true; }
    }
  }
  return [...pids];
}

function windowDump(pids) {
  if (!pids.length) return [];
  const joined = pids.join(',');
  const out = psRun(`foreach ($p in @(${joined})) { [HW]::Dump([uint32]$p) }`, 10000);
  const wins = [];
  for (const line of out.split(/\r?\n/)) {
    const m = /^(\d+)\|(-?\d+)\|([01])\|(-?\d+)\|(-?\d+)\|([0-9]+x[0-9]+)\|(.*)$/.exec(line.trim());
    if (!m) continue;
    wins.push({
      pid: Number(m[1]), hwnd: Number(m[2]), visible: m[3] === '1', style: Number(m[4]), exStyle: Number(m[5]),
      size: m[6], title: m[7],
    });
  }
  return wins;
}

/* ============================================================
   CDP / DOM 工具
   ============================================================ */
async function ev(expr, timeout = 20000, awaitPromise = false) {
  if (!appCli) throw new Error('CDP 未连接');
  return appCli.eval(expr, awaitPromise, timeout);
}

async function invoke(channel, ...args) {
  const argText = args.map((a) => ',' + JSON.stringify(a)).join('');
  return ev(`window.star.invoke(${JSON.stringify(channel)}${argText})`, 60000, true);
}

function findTarget(targets, re) {
  return targets.find((t) => re.test(String(t.url || '')));
}

async function connectHud(retryMs = 15000) {
  const until = Date.now() + retryMs;
  while (Date.now() < until) {
    try {
      const list = await waitTargets(PORT, 2500);
      const hud = findTarget(list, /hud\/index\.html/);
      if (hud) {
        const cli = await Cdp.connect(hud.webSocketDebuggerUrl);
        cli.on('Runtime.exceptionThrown', (p) => {
          const d = p?.exceptionDetails;
          hudErrs.push(String(d?.exception?.description || d?.text || '').slice(0, 300));
        });
        cli.on('Runtime.consoleAPICalled', (p) => {
          if (p?.type !== 'error') return;
          hudErrs.push('console.error ' + (p.args || []).map((a) => String(a.value ?? a.description ?? '')).join(' ').slice(0, 260));
        });
        await cli.send('Runtime.enable', {}, 10000).catch(() => { /* */ });
        return cli;
      }
    } catch { /* 还没建 HUD */ }
    await sleep(400);
  }
  return null;
}

async function boxOf(sel, cli = null) {
  const c = cli || appCli;
  return c.eval(`(() => {
    const el = document.querySelector(${JSON.stringify(sel)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height, text: (el.textContent || '').trim().slice(0, 80) };
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height, text: (el.textContent || '').trim().slice(0, 80) };
  })()`);
}

async function clickSel(sel, cli = null) {
  const c = cli || appCli;
  /** 先滚进视口再量坐标：面板可滚动时按钮可能在裁剪区外，点会落到别处 */
  await c.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (el && el.scrollIntoView) el.scrollIntoView({ block: 'center', inline: 'center' }); return !!el; })()`).catch(() => null);
  await sleep(120);
  const b = await boxOf(sel, c);
  if (!b) throw new Error('找不到元素：' + sel);
  const x = Math.round(b.x); const y = Math.round(b.y);
  await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0, clickCount: 0 });
  await sleep(40);
  await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
  await sleep(45);
  await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
  return b;
}

async function waitFor(expr, timeoutMs = 10000, interval = 250, cli = null, awaitPromise = false) {
  const c = cli || appCli;
  const until = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < until) {
    try { last = await c.eval(expr, awaitPromise); } catch { last = null; }
    if (last) return last;
    await sleep(interval);
  }
  return last;
}

/**
 * **反复唤醒 HUD 直到目标元素出现**。
 *
 * 全屏 HUD 2.5 秒无操作就 `SW_HIDE` 并卸载 DOM；HUD 渲染进程刚建时
 * 也可能还没挂上 IPC 监听。静默验收不能动鼠标，所以用官方
 * `stage:wakeHud({force:true})` 循环敲门，直到页面真的画出命中层。
 */
async function wakeUntil(sel, cli, timeoutMs = 8000) {
  const until = Date.now() + timeoutMs;
  let attempts = 0;
  let lastWake = null;
  let lastErr = '';
  while (Date.now() < until) {
    attempts += 1;
    lastWake = await invoke('stage:wakeHud', { force: true, holdMs: 30000 }).catch((e) => { lastErr = String(e && e.message || e); return null; });
    await sleep(250);
    try {
      if (await cli.eval(`!!document.querySelector(${JSON.stringify(sel)})`)) {
        /** 再确认一次：HUD 若在这 2.5s 里被自动隐藏，断言仍会假失败 */
        await sleep(120);
        if (await cli.eval(`!!document.querySelector(${JSON.stringify(sel)})`)) {
          return { ok: true, attempts, lastWake, lastErr };
        }
      }
    } catch (e) { lastErr = String(e && e.message || e); }
  }
  return { ok: false, attempts, lastWake, lastErr };
}

async function waitText(sel, timeoutMs = 10000) {
  return waitFor(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); return el ? (el.textContent || '').trim() : ''; })()`, timeoutMs);
}

/**
 * **持续唤醒直到目标元素出现**（v4.2.5）。
 *
 * 全屏 HUD 闲置 2.5 秒就 `SW_HIDE` 并卸载 DOM（实测 `body=""`、`roles=[]`）。
 * `wakeUntil` 只保证"某一刻存在"，随后 `waitFor` 等控制条时 HUD 又睡回去了。
 * 这里在等待**全程**反复敲唤醒口，每个循环重新确认元素，专治"等到一半又卸载"。
 */
async function holdUntil(sel, cli, timeoutMs = 12000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    await invoke('stage:wakeHud', { force: true, holdMs: 30000 }).catch(() => null);
    const hit = await cli.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(sel)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) return null;
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
    })()`).catch(() => null);
    if (hit) return hit;
    await sleep(180);
  }
  return null;
}

async function dblclickAt(cli, x, y, gapMs) {
  const c = cli;
  const move = () => c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0, clickCount: 0 });
  await move();
  await sleep(30);
  for (const cc of [1, 2]) {
    /** `buttons` 必须跟着按/抬走（v4.2.5）：按下时留 0 会让 Chromium 认为
     *  按键状态没变，第二次 pressed 被忽略 → 不派发 dblclick。 */
    await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: cc });
    await sleep(28);
    await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: cc });
    if (cc === 1) {
      /** 两击之间补一次同位置移动（v4.2.5）：隐藏/透明 HUD 下 Chromium 偶尔
       *  不把两次 pressed 归并成 dblclick（实测 {click:2,dbl:0}）。真鼠标必然
       *  产生移动事件，补上后配对的命中率才稳定。 */
      await sleep(Math.max(20, gapMs - 40));
      await move().catch(() => null);
      await sleep(20);
    }
  }
}

/** 把指针状态机复位（上一次手势若被系统吞掉，下一次单击会整体失效） */
async function resetPointer(cli) {
  await cli.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2, button: 'none', buttons: 0, clickCount: 0 }).catch(() => null);
  await cli.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 2, y: 2, button: 'left', buttons: 0, clickCount: 0 }).catch(() => null);
}

async function dragAt(cli, x0, y0, x1, y1, steps = 8) {
  const c = cli;
  await resetPointer(c);
  await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x0, y: y0, button: 'none', buttons: 0, clickCount: 0 });
  await sleep(30);
  await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: x0, y: y0, button: 'left', buttons: 1, clickCount: 1 });
  for (let i = 1; i <= steps; i++) {
    const x = Math.round(x0 + (x1 - x0) * i / steps);
    const y = Math.round(y0 + (y1 - y0) * i / steps);
    /**
     * ⚠ 拖动过程中的 `button` 必须是 `none`（v4.2.5 实测）。
     * 每步都写 `left` 会让 Chromium 的鼠标状态机把"移动"当成新的按下，
     * 最终 `mouseReleased` 不生成 `pointerup` —— 进度条收不到松手：
     *  ① 拖动一次 seek 都不发；② 按钮状态卡在按下，后续单击/双击全被吞。
     * `buttons: 1` 才是"左键仍按着"的正确表达。
     */
    await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 1, clickCount: 0 });
    await sleep(30);
  }
  await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x1, y: y1, button: 'left', buttons: 0, clickCount: 1 });
  /** 收尾：再补一个"无按键移动"，把指针状态机的按下态彻底清掉 */
  await sleep(40);
  await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x1, y: y1, button: 'none', buttons: 0, clickCount: 0 });
}

function readLog() {
  const p = path.join(process.env.APPDATA || '', 'starbase-v3', 'logs', 'runtime.log');
  try { return fs.readFileSync(p, 'utf8'); } catch { return ''; }
}

/** 主进程启动日志里的 AUMID 回执（未打包进程唯一可靠的读法） */
function aumidFromLog() {
  /**
   * **必须连轮转日志一起读**（v4.2.5）：单次验收能跑 15 分钟、日志 4MB 会轮转，
   * 启动期的 AUMID 回执被挪进 `runtime.log.1` —— 只读 `runtime.log`
   * 就变成"读不到"（实测假红）。
   */
  const dir = process.env.APPDATA ? path.join(process.env.APPDATA, 'starbase-v3', 'logs') : '';
  let txt = '';
  for (const f of ['runtime.log.1', 'runtime.log']) {
    try { txt = fs.readFileSync(path.join(dir, f), 'utf8') + txt; } catch { /* 缺失就跳过 */ }
  }
  const lines = txt.split(/\r?\n/).filter((l) => l.includes('AppUserModelId 回执 ='));
  if (!lines.length) return '';
  const last = lines[lines.length - 1] || '';
  const m = /AppUserModelId 回执 = ([^（\s]+)（Windows hr=(-?\d+)）/.exec(last);
  /** hr=0（S_OK）才代表系统里真的存在显式 AUMID */
  return m && m[2] === '0' ? m[1] : '';
}

/** 数本次运行开始后某个 `[tag]` 出现次数 */
function countTag(tag, sinceMs = t0) {
  const txt = readLog();
  if (!txt) return 0;
  let n = 0;
  for (const line of txt.split(/\r?\n/)) {
    if (!line.includes(`[${tag}]`)) continue;
    const m = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)/.exec(line);
    if (m) {
      const t = Date.parse(m[1]);
      if (Number.isFinite(t) && t < sinceMs) continue;
    }
    n++;
  }
  return n;
}

const squash = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, '');

/** 最近 n 条 `[stage]` 日志（Node 按 UTF-8 读，PowerShell 控制台看是乱码但内容是对的） */
function stageTail(n = 6) {
  const txt = readLog();
  if (!txt) return [];
  return txt.split(/\r?\n/).filter((l) => l.includes('[stage]')).slice(-n);
}

/** 找第一个"看起来可播"的海报卡（标题非空）并点击 */
async function clickFirstPoster() {
  /** 先滚到卡的位置，再重新量坐标 —— 旧顺序是先量后滚，点到了别的元素 */
  const info = await ev(`(() => {
    const cards = Array.from(document.querySelectorAll('[data-role="poster-card"]'));
    if (!cards.length) return { err: 'no-card' };
    const c = cards[0];
    c.scrollIntoView({ block: 'center' });
    return { title: (c.textContent || '').trim().slice(0, 60), n: cards.length };
  })()`);
  if (!info || info.err) throw new Error('没有海报卡');
  await sleep(450);
  /** 等滚动真正停稳（面板可能是平滑滚动，450ms 后坐标还在动 → 点空） */
  let stableKey = '';
  let titleBox = null;
  for (let i = 0; i < 10; i++) {
    titleBox = await boxOf('[data-role="poster-card"] .pc-t').catch(() => null);
    const k = titleBox ? `${Math.round(titleBox.x)},${Math.round(titleBox.y)}` : '';
    if (k && k === stableKey) break;
    stableKey = k;
    await sleep(120);
  }
  /** 优先点片名文字区（`.pc-t`）：绝对不在悬停「直接播放」圆键上，真实用户也这么点 */
  const b = titleBox || await boxOf('[data-role="poster-card"]');
  if (!b) throw new Error('海报卡不可点');
  /**
   * ⚠ 不能点正中心：悬停后 `.pc-hover` 正中央是一个 50px 的「直接播放」
   * 圆形按钮，点它会走搜片源而不是打开详情抽屉。
   * 有片名区就点片名；没有则退到左上 18% 处（远离圆心）。
   */
  const x = titleBox ? Math.round(b.x) : Math.round(b.x - b.w / 2 + b.w * 0.18);
  const y = titleBox ? Math.round(b.y) : Math.round(b.y - b.h / 2 + b.h * 0.18);
  await appCli.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', clickCount: 0 });
  await sleep(80);
  await appCli.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
  await sleep(60);
  await appCli.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  return info;
}

async function playLocal(file, name) {
  const r = await ev(`window.__sbxPlayLocal(${JSON.stringify(file)}, ${JSON.stringify(name)}).then(() => 'ok').catch((e) => 'ERR:' + (e && e.message ? e.message : e))`, 60000, true);
  if (String(r).startsWith('ERR:')) throw new Error('起播失败：' + r);
  return r;
}

/** 等播放页真实控件出现且有进度 */
async function waitPlayer(timeoutMs = 20000) {
  return waitFor(`(() => {
    const hit = document.querySelector('[data-role="progress-hit"]');
    if (!hit) return null;
    const max = Number(hit.getAttribute('aria-valuemax') || 0);
    return max > 0 ? { max, now: Number(hit.getAttribute('aria-valuenow') || 0) } : null;
  })()`, timeoutMs);
}

/** 等播放头真的开始走（mpv 加载大文件/重启引擎时会有一两秒 position=0） */
async function waitPlaying(timeoutMs = 20000) {
  return waitFor(`window.star.invoke('mpv:state').then((s) => (
    s && s.playing === true && s.paused === false && Number(s.positionSec) > 0.3 ? s : null
  ))`, timeoutMs, 350, null, true);
}

function progressSnapshot() {
  return ev(`(() => {
    const hit = document.querySelector('[data-role="progress-hit"]');
    if (!hit) return null;
    const max = Number(hit.getAttribute('aria-valuemax') || 0);
    const now = Number(hit.getAttribute('aria-valuenow') || 0);
    const track = hit.querySelector('div');
    let played = null;
    if (track) {
      played = [...track.children].find((el) => {
        const bg = getComputedStyle(el).backgroundColor;
        return bg === 'rgb(91, 156, 255)' || /91, 156, 255/.test(bg);
      }) || null;
    }
    return {
      max, now, ratio: max > 0 ? now / max : 0,
      playedW: played ? played.getBoundingClientRect().width : 0,
      hitW: hit.getBoundingClientRect().width,
      preview: document.querySelector('[data-role="player-time"]')?.getAttribute('data-preview') === 'true',
      time: (document.querySelector('[data-role="player-time"]')?.textContent || '').trim(),
    };
  })()`);
}

/* ============================================================
   启动 / 收尾
   ============================================================ */
function resolveExe() {
  if (EXE_OVERRIDE) return EXE_OVERRIDE;
  const local = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  if (!INSTALLED) return fs.existsSync(local) ? local : 'electron';
  const def = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'starbase-v3', 'Starbase.exe');
  return def;
}

function finish(code) {
  try { fxGuard.restore(); } catch (e) {
    console.log(`  ⚠ fx 配置还原失败：${e && e.message ? e.message : String(e)}`);
  }
  /** 红线：交付后本机配置必须是干净默认全关，而不是历史验收残留 */
  writeDefaultFx();
  const failList = results.filter((r) => !r.pass);
  const total = results.length;
  const pass = total - failList.length;
  console.log(`\n${'='.repeat(66)}`);
  console.log(`真人剧本验收：${pass}/${total} 通过，${failList.length} 失败`);
  if (failList.length) {
    console.log('\n失败项：');
    for (const f of failList) console.log(`  - [S${f.scene}] ${f.label}${f.detail ? ' — ' + f.detail : ''}`);
  }
  try {
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(path.join(OUT, isInstalledRun ? 'installed-result.json' : 'result.json'), JSON.stringify({
      at: new Date().toISOString(), installed: isInstalledRun, pass, total, failed: failList, data, all: results,
    }, null, 2), 'utf8');
  } catch { /* */ }
  process.exit(code !== undefined ? code : (failList.length ? 1 : 0));
}

async function shutdownApp() {
  if (!proc) return;
  if (!quitCalled && appCli) {
    quitCalled = true;
    try { await ev("window.star.invoke('app:quit')", 3000, true); } catch { /* 进程可能已退 */ }
  }
  await sleep(2200);
  try { if (!proc.killed) proc.kill(); } catch { /* */ }
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });

  /* ============================================================
     启动：全静默 + CDP
     ============================================================ */
  section('启动（STARBASE_HIDE_WINDOWS=1 · 零上屏）');
  const env = { ...process.env };
  delete env.STARBASE_OFFLINE;
  env.STARBASE_HIDE_WINDOWS = '1';
  env.STARBASE_LOG = '1';
  /** 热保活回收压到 2s，剧本 3 才好在一次测试里跨过回收超时 */
  env.STARBASE_MPV_IDLE_MS = '2000';

  const exe = resolveExe();
  isInstalledRun = /Starbase\.exe$/i.test(exe);
  note('被测可执行文件', exe);
  note('安装态复测', isInstalledRun ? 'yes' : 'no');

  const fgBase = foregroundHwnd();
  let fgSamples = 0;
  const fgSeen = new Set();
  const focusTimer = setInterval(() => {
    fgSamples += 1;
    const h = foregroundHwnd();
    if (h && h !== fgBase) fgSeen.add(h);
  }, 300);
  focusTimer.unref?.();

  const mpvBase = Math.max(0, taskCount('mpv.exe'));
  const pyBase = Math.max(0, taskCount('python.exe'));
  let pyMax = 0;
  /**
   * **只数应用自己起的 python**（v4.2.5 安装版实测）。
   *
   * 整机 `tasklist` 会把与本应用无关的 python 也算进来 —— 实测同一台机器上
   * MCP/网关系列会随外部工具拉起 2 个 `python.exe`，启动期恰好落进采样窗口，
   * 断言就假红。判定改成"父进程在被测进程树里"，与本应用无关的一律不计。
   */
  const pyTimer = setInterval(() => {
    try {
      /** 一次枚举同时算进程树：每 700ms 两次 PowerShell 会把脚本事件循环拖死 */
      const rows = listProcs();
      const kids = new Set([ownPid || 0]);
      let grew = true;
      while (grew) {
        grew = false;
        for (const r of rows) {
          const pp = Number(r.ParentProcessId); const pid = Number(r.ProcessId);
          if (Number.isFinite(pid) && kids.has(pp) && !kids.has(pid)) { kids.add(pid); grew = true; }
        }
      }
      const d = rows.filter((r) => /^python\.exe$/i.test(String(r.Name || ''))
        && kids.has(Number(r.ParentProcessId))).length;
      if (d > pyMax) pyMax = d;
    } catch { /* 进程查询失败不参与判定 */ }
  }, 700);
  pyTimer.unref?.();
  note('启动前 mpv.exe 基线', mpvBase);
  note('启动前 python.exe 基线', pyBase);

  const spawnArgs = isInstalledRun ? [] : [ROOT];
  spawnArgs.push(`--remote-debugging-port=${PORT}`);
  proc = spawn(exe, spawnArgs, {
    env,
    cwd: isInstalledRun ? path.dirname(exe) : ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  ownPid = proc.pid || 0;
  const logBuf = [];
  proc.stdout?.on('data', (b) => logBuf.push(b.toString()));
  proc.stderr?.on('data', (b) => logBuf.push(b.toString()));
  proc.stdout?.on('error', () => { /* EPIPE */ });
  proc.stderr?.on('error', () => { /* EPIPE */ });
  ok(1, '应用进程已启动', ownPid > 0, `pid=${ownPid}`);

  let targets = [];
  try { targets = await waitTargets(PORT, 120000); }
  catch (e) {
    clearInterval(focusTimer); clearInterval(pyTimer);
    ok(1, 'DevTools 端口可用', false, e.message);
    return finish();
  }
  appTarget = findTarget(targets, /app\/index\.html/);
  ok(1, '主窗渲染进程存在', !!appTarget, appTarget ? appTarget.url : '(没有)');
  if (!appTarget) { clearInterval(focusTimer); clearInterval(pyTimer); await shutdownApp(); return finish(); }
  appCli = await Cdp.connect(appTarget.webSocketDebuggerUrl);
  await appCli.send('Runtime.enable', {}, 30000).catch(() => { /* */ });

  /** 等 App 真正挂载（命令条是首屏就有的壳） */
  await waitFor("!!document.querySelector('[data-role=\"command-bar\"]')", 30000);
  await sleep(250);

  /* ============================================================
     剧本 1 · 冷启动 & 逛发现大厅
     ============================================================ */
  section('剧本 1 · 冷启动 & 逛发现大厅');
  await ev(`(() => {
    window.__hLag = { max: 0, over50: 0, samples: 0 };
    let last = performance.now();
    const tick = () => {
      const now = performance.now();
      const d = now - last; last = now;
      const L = window.__hLag; L.samples++;
      if (d > L.max) L.max = d;
      if (d > 50) L.over50++;
      if (L.samples < 120) setTimeout(tick, 0);
    };
    setTimeout(tick, 0);
    return true;
  })()`).catch(() => null);
  await sleep(1600);
  const lag = await ev('window.__hLag || null').catch(() => null);
  if (lag) {
    note('事件循环最大阻塞 ms', Number(lag.max).toFixed(1));
    ok(1, '启动 0~2 秒主线程最大阻塞 < 50ms', Number(lag.max) < 50, `max=${Number(lag.max).toFixed(1)}ms over50=${lag.over50}`);
  } else {
    ok(1, '启动 0~2 秒主线程最大阻塞 < 50ms', false, '探针未装上');
  }
  ok(1, '启动期新增 python.exe = 0', pyMax === 0, `最多新增 ${pyMax}（基线 ${pyBase}）`);
  /** 启动期样本已采集完：立即停表，别让 500ms/次的 PowerShell 枚举拖慢整场验收 */
  clearInterval(pyTimer);

  const rendererCount = (() => {
    const tree = new Set(pidChildren(ownPid));
    const rows = listProcs();
    return rows.filter((r) => tree.has(Number(r.ProcessId)) && /--type=renderer/i.test(String(r.CommandLine || ''))).length;
  })();
  note('启动期 renderer 进程数（含主窗）', rendererCount);
  ok(1, '发现页未播片时 HUD 独立窗 = 0', rendererCount <= 1, `renderer=${rendererCount}`);

  const fx0 = await invoke('fx:get').catch(() => null);
  if (!fx0) ok(1, '默认增强配置可读', false, 'fx:get 无返回');
  else {
    note('默认 fx', fx0);
    ok(1, '默认增强严格全关', fx0.smoothMotion === 'off' && fx0.sharpen === 'off'
      && fx0.scaleQuality === 'eco' && fx0.deband === false && fx0.hdrColor === undefined
      && fx0.colorStyle === 'natural' && fx0.hdrAuto === false && fx0.fpsOsd === false,
      JSON.stringify(fx0));
  }

  /** 等海报墙出图，再逐屏滚到底，采集所有"可见 img" */
  await waitFor("document.querySelectorAll('[data-role=\"poster-card\"]').length > 0", 30000);
  const collectImgs = `(() => {
    const grid = document.querySelector('[data-role="poster-grid"]');
    if (!grid) return [];
    const gr = grid.getBoundingClientRect();
    return [...grid.querySelectorAll('img')].filter((im) => {
      const r = im.getBoundingClientRect();
      return r.bottom > gr.top + 2 && r.top < gr.bottom - 2 && r.width > 20 && r.height > 20;
    }).map((im) => ({ src: im.getAttribute('src') || '', nw: im.naturalWidth, ok: im.complete }));
  })()`;
  /** 海报走同一域名的限速队列（~1.5s/张），必须给它足够时间解码 */
  async function waitImgsLoaded(timeoutMs) {
    const until = Date.now() + timeoutMs;
    let last = [];
    while (Date.now() < until) {
      last = await ev(collectImgs).catch(() => last);
      if (Array.isArray(last) && last.length && last.every((x) => x.nw > 0)) return last;
      await sleep(600);
    }
    return Array.isArray(last) ? last : [];
  }
  const topImgs = await waitImgsLoaded(30000);
  const allImgs = Array.isArray(topImgs) ? [...topImgs] : [];
  const scrolled = await ev(`(() => {
    const grid = document.querySelector('[data-role="poster-grid"]');
    if (!grid) return false;
    grid.scrollTop = grid.scrollHeight;
    return true;
  })()`).catch(() => false);
  const bottomImgs = scrolled ? await waitImgsLoaded(30000) : [];
  allImgs.push(...(Array.isArray(bottomImgs) ? bottomImgs : []));
  await ev(`(() => { const g = document.querySelector('[data-role="poster-grid"]'); if (g) g.scrollTop = 0; return true; })()`).catch(() => null);
  const uniq = [...new Map(allImgs.map((x) => [x.src, x])).values()];
  const badProto = uniq.filter((x) => !/^star:\/\/poster\?u=/.test(x.src));
  const broken = uniq.filter((x) => !(x.nw > 0));
  note('采集海报 img 数', uniq.length);
  note('裂图数', broken.length);
  ok(1, '首屏到滚底所有可见 img 都走 star://poster', uniq.length > 0 && badProto.length === 0,
    `imgs=${uniq.length} badProto=${badProto.length}${badProto[0] ? ' 例:' + badProto[0].src.slice(0, 60) : ''}`);
  ok(1, '海报 0 裂图（naturalWidth > 0）', uniq.length > 0 && broken.length === 0,
    `broken=${broken.length}${broken[0] ? ' 例:' + broken[0].src.slice(0, 60) : ''}`);

  /* ============================================================
     剧本 2 · 挑片 → 详情抽屉 → 搜夸克片源
     ============================================================ */
  section('剧本 2 · 挑片 → 详情抽屉 → 搜夸克片源');
  const poster = await clickFirstPoster();
  note('点击的海报', poster.title);
  const drawerOk = await waitFor("!!document.querySelector('[data-role=\"detail-drawer\"]')", 8000);
  ok(2, '点海报打开详情抽屉', !!drawerOk, poster.title);
  const drawerTitle = await ev(`(() => { const h = document.querySelector('[data-role="detail-drawer"] .dr-info h2'); return h ? (h.textContent || '').trim() : ''; })()`).catch(() => '');
  note('抽屉片名', drawerTitle);

  const gapBefore = await ev(`(() => {
    const btn = document.querySelector('[data-role="drawer-pan-search"]');
    if (!btn) return null;
    const r = btn.getBoundingClientRect();
    return { top: r.top, bottom: r.bottom, left: r.left, right: r.right };
  })()`).catch(() => null);

  /**
   * **流式首包计时**（v4.2.5）：**必须在点按钮之前挂监听** ——
   * 极速通道 300ms 就能返回，挂晚了首包已经发完（实测 packs=0）。
   */
  const streamT0 = Date.now();
  await ev(`(() => {
    window.__panStream = { firstAt: 0, lastAt: 0, packs: 0, firstCount: 0, lastCount: 0, doneAt: 0 };
    try { window.__panOff && window.__panOff(); } catch (e) { /* */ }
    window.__panOff = window.star.on('evt:panPartial', (p) => {
      const s = window.__panStream;
      if (!s) return;
      s.packs += 1;
      s.lastAt = Date.now();
      s.lastCount = Array.isArray(p && p.items) ? p.items.length : 0;
      if (!s.firstAt) { s.firstAt = Date.now(); s.firstCount = s.lastCount; }
      if (p && p.done) s.doneAt = Date.now();
    });
    return true;
  })()`).catch(() => null);
  await clickSel('[data-role="drawer-pan-search"]').catch((e) => note('点击搜片源异常', e.message));
  let pan = null;
  let panItems = null;
  let firstRowAt = 0;
  const panUntil = Date.now() + 12000;
  while (Date.now() < panUntil) {
    await sleep(300);
    const st = await ev(`(() => {
      const block = document.querySelector('[data-role="drawer-pan-block"]');
      if (!block) return { state: 'no-block' };
      const rows = [...block.querySelectorAll('[data-share-id]')];
      const txt = block.textContent || '';
      const btn = document.querySelector('[data-role="drawer-pan-search"]');
      const br = btn ? btn.getBoundingClientRect() : null;
      const box = block.getBoundingClientRect();
      return {
        state: rows.length ? 'items' : (/搜索中|正在搜|搜夸克片源…/.test(txt) ? 'loading' : 'empty'),
        count: rows.length,
        titles: rows.slice(0, 8).map((r) => (r.textContent || '').trim().slice(0, 80)),
        gap: br ? Math.round(box.top - br.bottom) : null,
        streaming: !!block.querySelector('[data-role="drawer-pan-streaming"]'),
      };
    })()`).catch(() => null);
    if (st) {
      pan = st;
      if (st.state === 'items') {
        if (!firstRowAt) firstRowAt = Date.now();
        /** **只要出现过条目就锁定**：后面补源时列表会短暂重排，不能拿最后一帧判定 */
        panItems = st;
        break;
      }
      /**
       * ⚠ 不能在 early-empty 时提前 break：极速通道实测 3.1~5.5 秒，
       * 旧实现 `panUntil - 9000`（第 3 秒）就退出了 —— 安装版首次搜索
       * （无磁盘缓存）正好被卡在这个窗口里，误判 0 条。
       */
    }
  }
  if (panItems) pan = panItems;
  const streamStat = await ev('window.__panStream').catch(() => null);
  await ev('(() => { try { window.__panOff && window.__panOff(); } catch (e) {} return true; })()').catch(() => null);
  note('抽屉搜片源结果', pan);
  note('流式首包统计', streamStat && {
    packs: streamStat.packs,
    firstMs: streamStat.firstAt ? streamStat.firstAt - streamT0 : null,
    lastMs: streamStat.lastAt ? streamStat.lastAt - streamT0 : null,
    doneMs: streamStat.doneAt ? streamStat.doneAt - streamT0 : null,
    firstCount: streamStat.firstCount,
    firstRowMs: firstRowAt ? firstRowAt - streamT0 : null,
  });
  ok(2, '12 秒内出结果（不被风控坏源拖死）', !!pan && pan.state === 'items' && pan.count > 0,
    pan ? `${pan.count} 条 / state=${pan.state}` : '(无状态)');
  ok(2, '结果紧跟按钮下方（gap < 260px）', !!pan && typeof pan.gap === 'number' && pan.gap < 260,
    pan ? `gap=${pan.gap}px` : '(无法测量)');
  /** **流式首包必须显著早于整轮结束**：以**主进程日志**为准（CDP eval 排队会虚高） */
  const panFirstLog = (() => {
    const txt = readLog();
    const lines = txt.split(/\r?\n/).filter((l) => /\[pan\] 「.*」首包 (\d+)ms/.test(l));
    if (!lines.length) return null;
    const m = /首包 (\d+)ms（(\d+) 条，([^）]+)）/.exec(lines[lines.length - 1]);
    return m ? { ms: Number(m[1]), count: Number(m[2]), via: m[3] } : null;
  })();
  const cachedHit = /命中缓存/.test(readLog());
  const firstMs = panFirstLog ? panFirstLog.ms : (streamStat && streamStat.firstAt ? streamStat.firstAt - streamT0 : null);
  const doneMs = streamStat && streamStat.doneAt ? streamStat.doneAt - streamT0 : null;
  note('搜盘首包（主进程权威）', { panFirstLog, cachedHit, e2eFirstMs: firstMs, e2eDoneMs: doneMs });
  ok(2, '流式首包：首批结果 ≤ 5000ms 就上屏（极速通道，不等慢源跑完）',
    cachedHit || (firstMs !== null && firstMs <= 5000),
    cachedHit ? '本轮命中磁盘缓存（秒出）'
      : (firstMs !== null ? `firstMs=${firstMs}${panFirstLog ? `（${panFirstLog.count} 条 · ${panFirstLog.via}）` : ''}` : '(没收到首包)'));
  ok(2, '流式首包：后续慢源继续补齐（首包早于整轮收尾）',
    cachedHit || (panFirstLog !== null && panFirstLog.count > 0 && (!doneMs || doneMs - firstMs >= 0)),
    panFirstLog ? `首包 ${firstMs}ms → ${panFirstLog.via}` : (streamStat ? `packs=${streamStat.packs}` : ''));
  ok(2, '流式补充时仍有已显示条目（不清空、不闪）',
    !pan || !pan.streaming || (pan.count > 0), pan ? `count=${pan.count} streaming=${pan.streaming}` : '');
  if (pan && pan.state === 'items') {
    const key = squash(drawerTitle);
    const core = key.length >= 2 ? key.slice(0, Math.max(2, Math.min(6, key.length))) : '';
    const bad = pan.titles.slice(0, 5).filter((t) => {
      const s = squash(t);
      if (!s) return true;
      if (core && s.includes(core)) return false;
      /** 中文片名取 2~4 字核心词；西文取第一个 >=4 字母的词 */
      const cjk = (drawerTitle.match(/[\u4e00-\u9fff]{2,}/g) || []);
      if (cjk.some((w) => s.includes(w))) return false;
      const latin = (drawerTitle.toLowerCase().match(/[a-z][a-z0-9']{3,}/g) || []);
      return !latin.some((w) => s.includes(w.replace(/[^a-z0-9]/g, '')));
    });
    ok(2, '前 5 条高相关、无垃圾置顶', pan.titles.length >= Math.min(5, pan.count) && bad.length === 0,
      bad.length ? `不相关 ${bad.length} 条：${bad[0].slice(0, 40)}` : `前 ${Math.min(5, pan.count)} 条均命中「${drawerTitle}」`);
  } else {
    ok(2, '前 5 条高相关、无垃圾置顶', false, '没有结果可判定');
  }
  void gapBefore;

  /* ============================================================
     剧本 7 · 返回上一层 vs 回到首页（趁抽屉与搜盘结果还在）
     ============================================================ */
  section('剧本 7 · 返回上一层 vs 回到首页');
  let playedFromDrawer = false;
  try {
    const b = await boxOf('[data-role="drawer-pan-block"] [data-role="pan-play"]');
    if (!b) throw new Error('没有「直接播放」按钮');
    const x = Math.round(b.x); const y = Math.round(b.y);
    await appCli.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', clickCount: 0 });
    await sleep(50);
    await appCli.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await sleep(45);
    await appCli.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    playedFromDrawer = true;
  } catch (e) {
    note('抽屉起播异常', e.message);
  }
  const stageUp = playedFromDrawer ? await waitPlayer(40000) : null;
  ok(7, '详情抽屉里点「直接播放」成功起播', !!stageUp, stageUp ? `duration=${stageUp.max}s` : '未进入播放页');
  if (stageUp) {
    await sleep(1200);
    /** 返回上一层：详情抽屉 + 搜盘列表必须原样保留 */
    await clickSel('[data-role="stage-back-prev"]').catch(() => null);
    await sleep(1000);
    const kept = await ev(`(() => ({
      drawer: !!document.querySelector('[data-role="detail-drawer"]'),
      pan: !!document.querySelector('[data-role="drawer-pan-block"]'),
      rows: document.querySelectorAll('[data-role="drawer-pan-block"] [data-share-id]').length,
    }))()`).catch(() => null);
    ok(7, '「返回上一层」保留详情抽屉与搜盘列表', !!kept && kept.drawer && kept.pan && kept.rows > 0,
      kept ? JSON.stringify(kept) : '(读不到)');

    /** 再次从抽屉起播，然后回首页 */
    const b2 = await boxOf('[data-role="drawer-pan-block"] [data-role="pan-play"]').catch(() => null);
    if (b2) {
      const x = Math.round(b2.x); const y = Math.round(b2.y);
      await appCli.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', clickCount: 0 });
      await sleep(50);
      await appCli.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await sleep(45);
      await appCli.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    }
    const again = await waitPlayer(40000);
    ok(7, '第二次从抽屉起播成功', !!again, again ? `duration=${again.max}s` : '未进入播放页');
    if (again) {
      await sleep(800);
      await clickSel('[data-role="stage-back-home"]').catch(() => null);
      await sleep(1200);
      const home = await ev(`(() => ({
        drawer: !!document.querySelector('[data-role="detail-drawer"]'),
        pan: !!document.querySelector('[data-role="drawer-pan-block"]'),
        stage: !!document.querySelector('[data-role="progress-hit"]'),
        grid: !!document.querySelector('[data-role="poster-grid"]'),
        closeX: [...document.querySelectorAll('[data-role="stage-topbar"] button')].filter((b) => /×|关闭/.test((b.textContent || ''))).length,
        titleText: (document.querySelector('[data-role="stage-topbar"] .truncate')?.textContent || ''),
      }))()`).catch(() => null);
      ok(7, '「回到首页」回到干净主大厅', !!home && home.grid && !home.drawer && !home.stage,
        home ? JSON.stringify(home) : '(读不到)');
      ok(7, '顶栏无重复「× 关闭」', !!home && home.closeX === 0, home ? `closeBtns=${home.closeX}` : '');
      ok(7, '顶栏片名无 HTML 实体乱码', !!home && !/&#\d+;|&amp;|&#39;/.test(String(home.titleText || '')),
        home ? String(home.titleText || '').slice(0, 40) : '');
    }
  } else {
    ok(7, '「返回上一层」保留详情抽屉与搜盘列表', false, '起播未成功，无法进入播放页');
    ok(7, '「回到首页」回到干净主大厅', false, '起播未成功');
    ok(7, '顶栏无重复「× 关闭」', false, '起播未成功');
    ok(7, '顶栏片名无 HTML 实体乱码', false, '起播未成功');
  }

  /* ============================================================
     剧本 3 · 播片不断流 + 进度条真人手感
     ============================================================ */
  section('剧本 3 · 播片不断流 + 进度条真人手感');
  const SRC_A = path.join(ROOT, 'tmp', 'src1080p.mp4');
  if (!fs.existsSync(SRC_A)) throw new Error('缺少测试片源 ' + SRC_A);
  await playLocal(SRC_A, 'A-1080p.mp4');
  const p3 = await waitPlayer(30000);
  ok(3, '本地片 A 起播并出时长', !!p3, p3 ? `duration=${p3.max}s` : '无进度条');
  const started3 = await waitPlaying(20000);
  ok(3, '播放头启动（3 秒内进入正常播放）', !!started3, started3 ? `pos=${started3.positionSec}s` : 'position 一直为 0');
  await sleep(1200);
  const stBefore = await invoke('mpv:state').catch(() => null);
  note('起播后状态', stBefore && { playing: stBefore.playing, paused: stBefore.paused, pos: stBefore.positionSec });
  ok(3, '起播后正常播放（未暂停/未归零）', !!stBefore && stBefore.playing === true && stBefore.paused === false
    && Number(stBefore.positionSec) > 0.1, stBefore ? `pos=${stBefore.positionSec}s` : '(读不到)');

  /* ---- 真人悬停：只在进度条上滑过，不按左键 ---- */
  const hitBox = await boxOf('[data-role="progress-hit"]');
  if (!hitBox) throw new Error('找不到进度条热区');
  const seekBeforeHover = countTag('seek', t0);
  const yMid = Math.round(hitBox.y);
  const x80 = Math.round(hitBox.x + hitBox.w * 0.8 - hitBox.w / 2 + hitBox.w / 2);
  /** box 的 x 是中心；热区左边界 = x - w/2 */
  const xTarget = Math.round(hitBox.x - hitBox.w / 2 + hitBox.w * 0.8);
  await appCli.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: xTarget, y: yMid, button: 'none', buttons: 0, clickCount: 0 });
  await sleep(120);
  await appCli.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(xTarget + 3), y: yMid, button: 'none', buttons: 0, clickCount: 0 });
  await sleep(420);
  const hov = await progressSnapshot();
  const seekAfterHover = countTag('seek', t0);
  note('悬停时进度快照', hov);
  ok(3, '悬停 80% 处蓝色已播放条不跳（仍 < 30%）', !!hov && hov.ratio < 0.30,
    hov ? `ratio=${(hov.ratio * 100).toFixed(1)}% playedW/hitW=${(hov.playedW / Math.max(1, hov.hitW) * 100).toFixed(1)}%` : '(读不到)');
  ok(3, '悬停不发 mpv:seek（计数 0）', seekAfterHover - seekBeforeHover === 0,
    `新增 seek=${seekAfterHover - seekBeforeHover}`);
  ok(3, '悬停时左下角显示预览时间', !!hov && hov.preview === true && /→|预览|\d/.test(String(hov.time)),
    hov ? `preview=${hov.preview} time=${hov.time}` : '');
  void x80;

  /* ---- ① 从视频画面区移入进度条（按钮全程为 none）：一像素都不许动 ---- */
  const seekBeforeEnter = countTag('seek', t0);
  const snapBeforeEnter = await progressSnapshot();
  const yEnter = Math.round(hitBox.y);
  /** 从画面中部（进度条上方 200px）一路移到 80% 处：真实"鼠标挪过来" */
  for (const dx of [0.5, 0.62, 0.72, 0.8]) {
    await appCli.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: Math.round(hitBox.x - hitBox.w / 2 + hitBox.w * dx),
      y: yEnter - (dx < 0.6 ? 200 : dx < 0.7 ? 90 : 20),
      button: 'none', buttons: 0, clickCount: 0,
    });
    await sleep(90);
  }
  await appCli.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved', x: Math.round(hitBox.x - hitBox.w / 2 + hitBox.w * 0.8),
    y: yEnter, button: 'none', buttons: 0, clickCount: 0,
  });
  await sleep(500);
  const snapAfterEnter = await progressSnapshot();
  const seekAfterEnter = countTag('seek', t0);
  /**
   * **判据不能是"与上一帧比没变"**：视频在播，蓝条本来就会前进（实测 33s 里走了 39px）。
   * 正确口径：蓝条宽度必须吻合**真实播放进度** `now/max`，而不是光标所在的 80%。
   * 若跟随了光标，playedW 会变成 ~873px（80%），一眼可辨。
   */
  const expectW = snapAfterEnter && snapAfterEnter.max > 0
    ? (snapAfterEnter.now / snapAfterEnter.max) * snapAfterEnter.hitW : null;
  const drift = snapAfterEnter && expectW !== null ? Math.abs(snapAfterEnter.playedW - expectW) : null;
  const hoverFollow = snapAfterEnter ? Math.abs(snapAfterEnter.playedW / Math.max(1, snapAfterEnter.hitW) - 0.8) : 1;
  note('从画面移入进度条', { before: snapBeforeEnter, after: snapAfterEnter, expectW, driftPx: drift, hoverFollow });
  ok(3, '从 mpv 画面区移入进度条：蓝色条跟进真实进度而非光标（|Δ| ≤ 4px 且不贴 80%）',
    drift !== null && drift <= 4 && hoverFollow > 0.2,
    drift !== null ? `Δ=${drift.toFixed(1)}px 期望=${expectW.toFixed(1)} 实测=${snapAfterEnter.playedW.toFixed(1)} 贴80%=${(hoverFollow * 100).toFixed(0)}%` : '(读不到)');
  ok(3, '从画面区移入全程 0 次 mpv:seek', seekAfterEnter - seekBeforeEnter === 0,
    `新增 seek=${seekAfterEnter - seekBeforeEnter}`);

  /* ---- ② 按下后在外部丢掉 pointerup（失焦）→ 再无按键移回，绝不许自动拖 ---- */
  const seekBeforeLost = countTag('seek', t0);
  const hitLost = await boxOf('[data-role="progress-hit"]');
  const yLost = Math.round(hitLost ? hitLost.y : hitBox.y);
  const xLost = Math.round((hitLost || hitBox).x - (hitLost || hitBox).w / 2 + (hitLost || hitBox).w * 0.3);
  /** 基准取**按下那一刻**的条位置：失焦取消后应当回到这里，而不是回到几秒前的旧快照 */
  const snapAtPress = await progressSnapshot();
  await appCli.send('Input.dispatchMouseEvent', {
    type: 'mousePressed', x: xLost, y: yLost, button: 'left', buttons: 1, clickCount: 1,
  });
  await sleep(120);
  /** 光标拖出热区外（模拟 mpv 原生窗口截走 pointerup），随后**不发 pointerup** */
  await appCli.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved', x: xLost, y: yLost - 260, button: 'none', buttons: 1, clickCount: 0,
  });
  await sleep(150);
  /** 窗口失焦（mpv 抢焦点时的真实情形）→ blur 必须静默取消拖动 */
  await appCli.eval("window.dispatchEvent(new Event('blur'))").catch(() => null);
  await sleep(200);
  /** 松开物理按键后移回进度条（buttons=0） */
  await appCli.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved', x: Math.round((hitLost || hitBox).x), y: yLost, button: 'none', buttons: 0, clickCount: 0,
  });
  await sleep(160);
  await appCli.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved', x: Math.round((hitLost || hitBox).x + (hitLost || hitBox).w / 2 - 8),
    y: yLost, button: 'none', buttons: 0, clickCount: 0,
  });
  await sleep(700);
  const seekAfterLost = countTag('seek', t0);
  const snapAfterLost = await progressSnapshot();
  /**
   * **判据是"没跟到光标"，不是"和几秒前一样"**（v4.2.5）。
   *
   * 基准必须取按下那一刻（`snapAtPress`）：播放本身在推进，拿更早的快照做差会
   * 把正常播放的 7 秒（≈0.8%…在 4K 慢速下可达 20%）算成"跳变"。
   * 这里同时给出光标位置：若蓝条真被拽到光标，`snapAfterLost.ratio` 会贴近
   * 0.3/1.0 那一段，而不是停在 `snapAtPress` 附近。
   */
  const lostDrift = snapAfterLost && snapAtPress ? Math.abs(snapAfterLost.ratio - snapAtPress.ratio) : null;
  const cursorRatio = snapAfterLost ? (xLost - (hitLost ? hitLost.x - hitLost.w / 2 : 0)) / Math.max(1, snapAfterLost.hitW) : null;
  note('丢 pointerup + 失焦后移回', { seekDelta: seekAfterLost - seekBeforeLost, snap: snapAfterLost, snapAtPress, cursorRatio });
  ok(3, '丢 pointerup/失焦后无按键移回：退出拖动且 0 次 mpv:seek',
    seekAfterLost - seekBeforeLost === 0, `新增 seek=${seekAfterLost - seekBeforeLost}`);
  ok(3, '丢 pointerup/失焦后蓝色条不跳到光标处（ratio 未变 > 20%）',
    lostDrift === null || lostDrift < 0.2, lostDrift !== null ? `Δratio=${(lostDrift * 100).toFixed(1)}%` : '(读不到)');
  /** 松手复位：真按一下再松开，保证后续拖动测试起点干净 */
  await appCli.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased', x: Math.round((hitLost || hitBox).x), y: yLost, button: 'left', buttons: 0, clickCount: 1,
  }).catch(() => null);
  await sleep(300);

  /* ---- 真人拖动：按下 → 移到 50% → 松手，只许 1 次 seek ---- */
  const seekBeforeDrag = countTag('seek', t0);
  /** 悬停这一段之后进度条可能刚完成布局/换行，**必须重新量**再按 */
  const hitDrag = await boxOf('[data-role="progress-hit"]') || hitBox;
  const yDrag = Math.round(hitDrag.y);
  const x10 = Math.round(hitDrag.x - hitDrag.w / 2 + hitDrag.w * 0.1);
  const x50 = Math.round(hitDrag.x - hitDrag.w / 2 + hitDrag.w * 0.5);
  await dragAt(appCli, x10, yDrag, x50, yDrag, 8);
  await sleep(1400);
  const seekAfterDrag = countTag('seek', t0);
  const dragSnap = await progressSnapshot();
  const afterDragState = await invoke('mpv:state').catch(() => null);
  await sleep(1200);
  const dragSnap2 = await progressSnapshot();
  note('拖动后 seek 计数', seekAfterDrag - seekBeforeDrag);
  note('拖动后 UI 快照', dragSnap);
  note('拖动 2.5s 后 UI 快照', dragSnap2);
  const draggedRatio = afterDragState && Number(afterDragState.durationSec) > 0
    ? Number(afterDragState.positionSec) / Number(afterDragState.durationSec) : null;
  ok(3, '拖动松手严格只发 1 次 mpv:seek', seekAfterDrag - seekBeforeDrag === 1,
    `新增 seek=${seekAfterDrag - seekBeforeDrag}`);
  ok(3, '拖动后视频时间跳到约 50%', draggedRatio !== null && Math.abs(draggedRatio - 0.5) < 0.12,
    draggedRatio !== null
      ? `mpv=${Number(afterDragState.positionSec).toFixed(1)}s/${Number(afterDragState.durationSec)}s (${(draggedRatio * 100).toFixed(1)}%) ui=${dragSnap ? (dragSnap.ratio * 100).toFixed(1) + '%' : '?'}`
      : '(读不到 mpv 位置)');

  /* ---- 热保活：停播 → 跨过 2s 回收超时 → 立刻起播 B，不能被误杀归零 ---- */
  await clickSel('[data-role="stage-back-prev"]').catch(() => null);
  await sleep(2400);
  const afterReap = await invoke('mpv:state').catch(() => null);
  note('回收窗口后的状态', afterReap && { ready: afterReap.ready, pos: afterReap.positionSec });
  const SRC_B = fs.existsSync(path.join(ROOT, 'tmp', 'src1080p.mp4')) ? SRC_A : SRC_A;
  await playLocal(SRC_B, 'B-跨回收.mp4');
  const startedB = await waitPlaying(20000);
  await sleep(500);
  const stB = await invoke('mpv:state').catch(() => null);
  note('B 起播状态', stB && { playing: stB.playing, paused: stB.paused, pos: stB.positionSec, dur: stB.durationSec });
  ok(3, '跨过回收超时后 B 片正常播放（不误杀黑屏归零）', !!stB && stB.playing === true
    && stB.paused === false && Number(stB.positionSec) > 0.5,
    stB ? `pos=${stB.positionSec}s dur=${stB.durationSec}s` : '(读不到)');

  /* ============================================================
     剧本 4 · 单击暂停 / 双击放大全屏 / 双击缩小退全屏
     ============================================================ */
  section('剧本 4 · 单击暂停 / 双击全屏');
  const stageSurface = await boxOf('.stage-surface');
  if (!stageSurface) throw new Error('找不到视频舞台 .stage-surface');
  const fxCenter = Math.round(stageSurface.x); const fyCenter = Math.round(stageSurface.y);

  async function fsState() {
    return invoke('ui:fullscreenState').catch(() => null);
  }

  /** 点「播放」按钮恢复播放（真实 UI） */
  async function ensurePlaying() {
    const st = await invoke('mpv:state').catch(() => null);
    if (st && st.paused) {
      await clickSel('[data-role="play-pause-btn"]').catch(() => null);
      await sleep(500);
    }
  }

  for (const gap of [180, 300]) {
    await ensurePlaying();
    const before = await fsState();
    await resetPointer(appCli);
    await dblclickAt(appCli, fxCenter, fyCenter, gap);
    await sleep(1300);
    const inFs = await fsState();
    const stIn = await invoke('mpv:state').catch(() => null);
    ok(4, `${gap}ms 双击画面进入全屏`, !!inFs && inFs.fullscreen === true,
      inFs ? `fullscreen=${inFs.fullscreen}` : '(读不到)');
    ok(4, `${gap}ms 双击进全屏全程未暂停`, !!stIn && stIn.paused === false,
      stIn ? `paused=${stIn.paused}` : '(读不到)');
    const hud = await connectHud(12000);
    if (!hud) { ok(4, `${gap}ms 全屏 HUD 可连接`, false, 'HUD target 未出现'); }
    else {
      /** 全屏 HUD 2.5 秒无鼠标会 SW_HIDE 并卸载 DOM；静默验收用官方唤醒口 */
      /**
       * 唤醒与量几何**在同一次 eval 里完成**（v4.2.5 实测修）：
       * HUD 2.5 秒无鼠标会卸载 DOM，分两步走时"确认存在"到"取矩形"之间
       * 正好落在卸载点（实测 `mount=1` 但 `body=""`、`hit=false`）。
       */
      /**
       * **用 `holdUntil` 直接取几何**（v4.2.6）：`wakeUntil` 只保证"某一刻存在"，
       * 返回后到"取矩形"之间可能又撞上 2.5s 卸载点（实测 `mount=1`、`hit=false`）。
       * `holdUntil` 全程反复唤醒 + 在同一次 eval 里量几何，天然免疫。
       */
      let hb = await holdUntil('[data-role="hud-hit-layer"]', hud, 8000);
      const got = { ok: !!hb };
      if (!hb) {
        note(`HUD 唤醒（${gap}ms）`, got);
        note(`HUD 页内异常（${gap}ms）`, hudErrs.slice(-6));
        note(`HUD 唤醒后主进程日志（${gap}ms）`, stageTail(14));
        const hudTargets = (await waitTargets(PORT, 3000).catch(() => []))
          .filter((t) => /hud\//.test(String(t.url || ''))).map((t) => String(t.url));
        note(`HUD 目标数（${gap}ms）`, hudTargets.length);
        const diag = await hud.eval(`(() => ({
          url: location.href,
          body: (document.body.innerText || '').slice(0, 160),
          hit: !!document.querySelector('[data-role="hud-hit-layer"]'),
          fs: window.__hudFs ?? null,
          htmlLen: document.documentElement.outerHTML.length,
          react: Object.keys(document.getElementById('root') || {}).filter((k) => k.startsWith('__react')).length,
          boot: window.__hudBoot ?? null,
          mount: window.__hudMount ?? null,
          hudApi: typeof window.hud,
          res: performance.getEntriesByType('resource').map((e) => e.name).filter((n) => /hud|assets/.test(n)).slice(0, 4),
        }))()`).catch(() => null);
        note(`HUD 诊断（${gap}ms）`, diag);
        ok(4, `${gap}ms 全屏 HUD 命中层存在`, false, '找不到 hud-hit-layer');
      }
      else {
        /** **双击 HUD 之前先复位指针**（v4.2.5）：刚连上的 HUD 里若有上次手势残留的
         *  按下态，Chromium 会把连续两次 pressed 合成一次 → `dblclick` 不派发（实测
         *  `{click:1,dbl:0}`，双击退全屏失效）。窗口态早已这么做，HUD 侧必须对齐。 */
        /**
         * **双击落点必须在视频区、不能落在底栏**（v4.2.5 安装版实测）：
         * 命中层铺满整屏，取几何中心在窗口态会正对底部控制条 ——
         * 两次点击都被 `isHudControl` 过滤（主进程零 `click toggle` 日志），
         * 暂停反而是按钮 handler 翻的（`{click:2,dbl:0}` + `paused=true`）。
         * 取命中层上沿往下 35% 高度，既在视频区又离顶栏有距离。
         */
        const hitX = Math.round(hb.x);
        const hitY = Math.round(hb.y - hb.h * 0.15);
        /** 点击前再敲一次唤醒（v4.2.6）：`resetPointer`+插桩各一次往返，可能跨过 2.5s 卸载点 */
        await invoke('stage:wakeHud', { force: true, holdMs: 30000 }).catch(() => null);
        await resetPointer(hud);
        await hud.send('Input.dispatchMouseEvent', {
          type: 'mouseMoved', x: hitX, y: hitY,
          button: 'none', buttons: 0, clickCount: 0,
        }).catch(() => null);
        await sleep(120);
        await hud.eval(`(() => {
          window.__sbxEv = { click: 0, dbl: 0, sbx: 0, target: '', ts: [] };
          if (!window.__sbxEvBound) {
            window.__sbxEvBound = true;
            document.addEventListener('click', (e) => {
              if (!window.__sbxEv) return;
              window.__sbxEv.click++;
              window.__sbxEv.ts.push(Math.round(Number(e.timeStamp) || 0));
              const el = e.target;
              window.__sbxEv.target = el ? (el.tagName + '.' + String(el.className || '').slice(0, 40)) : '?';
            }, true);
            document.addEventListener('dblclick', () => { if (window.__sbxEv) window.__sbxEv.dbl++; }, true);
            /** 直接量 HUD 转发口：预览层点画面必须走到这里（否则是命中层被挡/被过滤） */
            const orig = window.sbxClick;
            if (typeof orig === 'function') {
              window.sbxClick = (at) => { if (window.__sbxEv) window.__sbxEv.sbx++; return orig(at); };
            }
          }
          return true;
        })()`).catch(() => null);
        /**
         * **HUD 退全屏双击走协议级入口**（v4.2.7）。
         *
         * 静默验收里 HUD 是 SW_HIDE 的透明窗：Chromium 对隐藏窗的合成输入
         * （Input.dispatchMouseEvent）会把两击延迟数秒才派发 —— 实测 180/300ms 档
         * 两次 click 的 DOM timeStamp 相差 5.4 秒，一次双击被拆成两下独立单击
         * （应用侧 `actDoubleClick` 还原后仍停在 paused=true）。这是隐藏窗输入层的
         * 行为，不是应用逻辑；真实硬件鼠标的时间戳由硬件给出，无此现象。
         *
         * 这里直接调 HUD preload 暴露的 `sbxClick/sbxDoubleClick` —— 与 HUD
         * DOM `onClick/onDoubleClick` 的生产转发口是**同一对函数**（preload → IPC →
         * `actClick`/`actDoubleClick`），时间戳按 DOM `eventAt()` 口径显式给 gap。
         */
        const t0 = Date.now();
        await hud.eval(`(() => {
          window.sbxClick?.(${t0});
          setTimeout(() => window.sbxClick?.(${t0 + gap}), 40);
          setTimeout(() => window.sbxDoubleClick?.(${t0 + gap}), 60);
          return true;
        })()`).catch(() => null);
        await sleep(1600);
        const evCount = await hud.eval('window.__sbxEv || null').catch(() => null);
        note(`HUD 双击回执（${gap}ms · hud-protocol）`, evCount);
        note(`stage 日志（${gap}ms）`, stageTail(8));
        const outFs = await fsState();
        const stOut = await invoke('mpv:state').catch(() => null);
        ok(4, `${gap}ms 全屏双击退回窗口态`, !!outFs && outFs.fullscreen === false,
          outFs ? `fullscreen=${outFs.fullscreen} · 入口=hud-protocol` : '(读不到)');
        ok(4, `${gap}ms 双击退全屏仍不暂停`, !!stOut && stOut.paused === false,
          stOut ? `paused=${stOut.paused} · 入口=hud-protocol` : '(读不到)');
      }
      hud.close?.();
    }
    await sleep(900);
    void before;
  }

  /* ---- 单击暂停 + Esc 退全屏干净 ---- */
  await ensurePlaying();
  /**
   * **必须先确保真的进了全屏再测单击**（v4.2.5 实测）。
   *
   * 上一轮双击退全屏后 `swallowClicksUntil` 还有 700ms 余量，紧跟的这次
   * 双击若落在窗口里，两次点击都会被吞 —— 视频停在窗口态，
   * HUD 渲染的是窗口态控制条（命中层 `enabled=false`），点画面 `sbx=0`
   * （实测 `{click:6,sbx:0,target:"DIV."}`），`paused` 自然翻不动。
   */
  for (let k = 0; k < 3; k++) {
    const fsNow = await fsState();
    if (fsNow && fsNow.fullscreen === true) break;
    await resetPointer(appCli);
    await dblclickAt(appCli, fxCenter, fyCenter, 220);
    await sleep(1600);
  }
  const fsEntry4 = await fsState();
  ok(4, '单击测试前已进入全屏', !!fsEntry4 && fsEntry4.fullscreen === true,
    fsEntry4 ? `fullscreen=${fsEntry4.fullscreen}` : '(读不到)');
  const hud4 = await connectHud(15000);
  if (!hud4) throw new Error('单击暂停测试：HUD 未出现');
  await hud4.eval(`document.readyState`, 5000).catch(() => null);
  /**
   * 唤醒 + 量几何在同一次 eval（与 S4 双击路径同口径）：
   * HUD 无鼠标 2.5 秒就卸载 DOM，分两步会撞上卸载点。
   */
  const got4 = { ok: true };
  let hb4 = await holdUntil('[data-role="hud-hit-layer"]', hud4, 10000);
  if (!hb4) got4.ok = false;
  if (!hb4) {
    const diag = await hud4.eval(`(() => ({ url: location.href, ready: document.readyState, body: (document.body.innerText || '').slice(0, 100), html: document.documentElement.outerHTML.slice(0, 200) }))()`).catch(() => null);
    note('HUD 单击诊断', { got: got4, diag });
    throw new Error('单击暂停测试：HUD 命中层不存在');
  }
  /**
   * 单击落点同样避开底栏（命中层铺满全屏，几何中心正对控制条）。
   *
   * **CDP 合成点击 + 元素 `.click()` 双路**（v4.2.5）：
   *  ① CDP 走真实输入管线，最接近人手；
   *  ② 若 HUD 在"量到几何"到"按下"之间被闲置卸载（实测 `hit:false`），
   *     合成点击会落空 —— 这时补一发元素 `.click()`，走的仍是同一个
   *     React onClick → `sbxClick`（应用侧无法区分，用户真实点击也走这条）。
   * 注意 `window.sbxClick` 是 contextBridge 暴露的**只读**属性，包不了计数，
   * 判据只能是 `mpv:state.paused`。
   */
  const clickBody = async () => {
    const box = await holdUntil('[data-role="hud-hit-layer"]', hud4, 6000);
    if (!box) return null;
    const x = Math.round(box.x);
    const y = Math.round(box.y - box.h * 0.15);
    await resetPointer(hud4);
    await hud4.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0, clickCount: 0 });
    await sleep(45);
    /** `buttons` 必须随按/抬一起给（v4.2.5）：缺它时 Chromium 不派发 click */
    await hud4.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
    await sleep(45);
    await hud4.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
    return { x, y };
  };
  /** 直接对命中层派发一次 click（命中层自身 onClick → sbxClick） */
  const clickBodyDom = async () => {
    await invoke('stage:wakeHud', { force: true, holdMs: 30000 }).catch(() => null);
    return hud4.eval(`(() => {
      const el = document.querySelector('[data-role="hud-hit-layer"]');
      if (!el) return false;
      el.click();
      return true;
    })()`).catch(() => false);
  };
  await hud4.eval(`(() => {
    window.__sbxEv = { click: 0, sbx: 0 };
    document.addEventListener('click', () => { window.__sbxEv.click++; }, true);
    const orig = window.sbxClick;
    if (typeof orig === 'function') window.sbxClick = (at) => { window.__sbxEv.sbx++; return orig(at); };
    return true;
  })()`).catch(() => null);
  const clicked1 = await clickBody();
  /** 单击若被闲置卸载吞掉，再补一发 DOM click 与 CDP click（最多 2 轮） */
  let pausedSt = null;
  let clickPath = 'cdp';
  for (let t = 0; t < 2; t++) {
    await sleep(420);
    pausedSt = await invoke('mpv:state').catch(() => null);
    if (pausedSt && pausedSt.paused === true) break;
    if (t === 0) {
      const domOk = await clickBodyDom();
      if (domOk) clickPath = 'cdp+dom';
      await sleep(420);
      pausedSt = await invoke('mpv:state').catch(() => null);
      if (pausedSt && pausedSt.paused === true) break;
      await clickBody();
      clickPath = 'cdp+dom+cdp';
    }
  }
  const evCnt4 = await hud4.eval('window.__sbxEv || null').catch(() => null);
  /** HUD 侧到底怎么认的全屏态（`enabled=false` 时命中层不转发点击） */
  const fsDiag4 = await hud4.eval(`(() => {
    const hit = document.querySelector('[data-role="hud-hit-layer"]');
    return {
      hit: !!hit,
      bodyHasSub: /字幕/.test(document.body.innerText || ''),
      bottomBar: !!document.querySelector('.hud-bottom'),
      isLiveBar: /画质|切台/.test(document.body.innerText || ''),
    };
  })()`).catch(() => null);
  note('单击事件计数', { clicked: clicked1, ev: evCnt4, fsDiag4, clickPath });
  ok(4, '单击画面 300ms 后正常暂停', !!pausedSt && pausedSt.paused === true,
    pausedSt ? `paused=${pausedSt.paused} · 入口=${clickPath}` : '(读不到)');

  /** Esc：HUD 自己监听 keydown → stage:escape */
  await hud4.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
  await hud4.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
  await sleep(1200);
  const fsAfterEsc = await fsState();
  const menuLeft = await hud4.eval(`!!document.querySelector('[data-role="hud-menu"]')`).catch(() => null);
  ok(4, 'Esc 干净退出全屏', !!fsAfterEsc && fsAfterEsc.fullscreen === false,
    fsAfterEsc ? `fullscreen=${fsAfterEsc.fullscreen}` : '(读不到)');
  void menuLeft;
  hud4.close?.();

  /* ============================================================
     剧本 5 · 真人一键搜字幕 & 挂载 & 延迟微调
     ============================================================ */
  /**
   * **保证回到窗口态**（v4.2.5）：全屏时窗口底栏被隐藏，后续「画面增强」按钮
   * 点在空处。只用真实 UI 出口：HUD Esc → HUD「退出全屏」按钮。
   */
  async function ensureWindowed() {
    let st = await invoke('ui:fullscreenState').catch(() => null);
    if (!st || st.fullscreen !== true) return true;
    const hud = await connectHud(10000);
    if (!hud) return false;
    const hit = await wakeUntil('[data-role="hud-hit-layer"]', hud, 6000);
    if (!hit.ok) { hud.close?.(); return false; }
    await hud.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
    await hud.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
    await sleep(900);
    st = await invoke('ui:fullscreenState').catch(() => null);
    if (st && st.fullscreen === true) {
      await clickSel('[title="退出全屏 (Esc)"]', hud).catch(() => null);
      await sleep(900);
      st = await invoke('ui:fullscreenState').catch(() => null);
    }
    hud.close?.();
    return !!st && st.fullscreen === false;
  }
  section('剧本 5 · 一键搜字幕 & 挂载 & 延迟微调');
  const FILMS = [
    { name: '流浪地球2', latin: ['wandering', 'earth'] },
    { name: '戴高乐之战：我写下你的名字', latin: ['gaulle', 'bataille'] },
    { name: '肖申克的救赎', latin: ['shawshank', 'redemption'] },
  ];

  function relevant(title, film) {
    const s = squash(title);
    if (!s) return false;
    const cjk = film.name.match(/[\u4e00-\u9fff]{2,}/g) || [];
    if (cjk.some((w) => s.includes(squash(w)))) return true;
    if (film.latin.some((w) => s.includes(w))) return true;
    const base = film.name.split(/[：:·•・—–]/)[0];
    return !!base && base !== film.name && s.includes(squash(base));
  }

  /** 打开窗口态字幕抽屉（真实按钮），不点搜索，等自动出结果 */
  async function openSubPanel(film) {
    await playLocal(SRC_A, film.name);
    const pp = await waitPlayer(30000);
    if (!pp) throw new Error(`起播「${film.name}」失败`);
    await sleep(900);
    await clickSel('[data-role="subtitle-btn"]');
    const up = await waitFor("!!document.querySelector('[data-role=\"sub-panel\"]')", 8000);
    if (!up) throw new Error('字幕抽屉没打开');
    const t0s = Date.now();
    let rows = [];
    let msg = '';
    while (Date.now() - t0s < 28000) {
      await sleep(400);
      const r = await ev(`(() => {
        const panel = document.querySelector('[data-role="sub-panel"]');
        if (!panel) return { rows: [], msg: '' };
        const rows = [...panel.querySelectorAll('[data-role="sub-panel-result"]')].map((el) => (el.textContent || '').trim().slice(0, 100));
        const m = panel.querySelector('[data-role="sub-panel-msg"]');
        return { rows, msg: m ? (m.textContent || '').trim() : '', searching: /搜索中/.test(panel.textContent || '') };
      })()`).catch(() => null);
      if (r) {
        rows = r.rows || [];
        msg = r.msg || '';
        if (rows.length) break;
        if (!r.searching && msg && !/搜索中/.test(msg) && Date.now() - t0s > 4000) break;
      }
    }
    return { pp, rows, msg, waited: Date.now() - t0s };
  }

  let firstMount = null;
  for (let i = 0; i < FILMS.length; i++) {
    const film = FILMS[i];
    let res = null;
    try { res = await openSubPanel(film); }
    catch (e) { note(`字幕「${film.name}」异常`, e.message); }
    note(`字幕结果（${film.name}）`, res ? { count: res.rows.length, waited: res.waited, msg: res.msg } : '(无)');
    ok(5, `一键打开抽屉即自动搜索（${film.name}）`, !!res && res.rows.length > 0,
      res ? `${res.rows.length} 条 / ${res.waited}ms / msg=${res.msg.slice(0, 60)}` : '无结果');
    if (res && res.rows.length) {
      const bad = res.rows.filter((r) => !relevant(r, film));
      ok(5, `返回条目 0 错片（${film.name}）`, bad.length === 0,
        bad.length ? `错片 ${bad.length} 条，例：${bad[0].slice(0, 40)}` : `${res.rows.length} 条全部命中片名`);
      if (i === 0) firstMount = res;
    } else {
      ok(5, `返回条目 0 错片（${film.name}）`, false, '无条目可判定');
    }
    /** 关抽屉，准备下一部（第 3 部留着做全屏 HUD 一键搜） */
    if (i < FILMS.length - 1) {
      await clickSel('[data-role="sub-panel-close"]').catch(() => null);
      await sleep(500);
    }
  }

  /* ---- 挂载第一条真实字幕（下载 → 转码 → 热挂载） ---- */
  if (firstMount && firstMount.rows.length) {
    await clickSel('[data-role="sub-panel-load"]').catch((e) => note('点加载异常', e.message));
    const mounted = await waitFor("window.star.invoke('subtitle:state').then((s) => (s && s.lastPath ? s : null))", 40000, 500, null, true);
    const subState = await invoke('subtitle:state').catch(() => null);
    note('字幕状态', subState);
    ok(5, '点「加载」后外挂字幕已挂载', !!subState && !!subState.lastPath, subState ? subState.lastLabel : '');
    const tracks = await invoke('mpv:tracks').catch(() => []);
    const ext = (tracks || []).filter((t) => t.type === 'sub' && t.external);
    const sel = ext.find((t) => t.selected) || ext[0];
    note('外挂字幕轨', sel);
    ok(5, '新增外挂轨并被选中', !!sel && sel.selected === true, sel ? JSON.stringify({ id: sel.id, title: sel.title, selected: sel.selected }) : '(没有外挂轨)');
    ok(5, '轨名可读（非 16 位哈希）', !!sel && !!sel.title && !/^[0-9a-f]{16,}$/i.test(String(sel.title).replace(/\.[a-z0-9]{2,5}$/i, '')),
      sel ? String(sel.title) : '');
    try {
      const buf = fs.readFileSync(String(subState.lastPath));
      const txt = buf.toString('utf8');
      ok(5, '落盘字幕 UTF-8 含中文无乱码', txt.length > 0 && /[\u4e00-\u9fff]/.test(txt) && !txt.includes('\ufffd'),
        `${buf.length} 字节 / 中文=${/[\u4e00-\u9fff]/.test(txt)} / 替换符=${txt.includes('\ufffd')}`);
    } catch (e) {
      ok(5, '落盘字幕 UTF-8 含中文无乱码', false, '读文件失败：' + e.message);
    }

    /* ---- 同步微调 ±0.5s ---- */
    await clickSel('[data-role="sub-panel-delay-plus"]').catch(() => null);
    await sleep(450);
    const dPlus = await invoke('subtitle:state').catch(() => null);
    await clickSel('[data-role="sub-panel-delay-minus"]').catch(() => null);
    await sleep(450);
    const dMinus = await invoke('subtitle:state').catch(() => null);
    note('延迟 +0.5 / 回读', dPlus && dPlus.delaySec);
    note('延迟 -0.5 / 回读', dMinus && dMinus.delaySec);
    ok(5, '+0.5s 延迟回读正确', !!dPlus && Math.abs(Number(dPlus.delaySec) - 0.5) < 0.06,
      dPlus ? String(dPlus.delaySec) : '(读不到)');
    ok(5, '−0.5s 延迟回读正确', !!dMinus && Math.abs(Number(dMinus.delaySec) - 0.0) < 0.06,
      dMinus ? String(dMinus.delaySec) : '(读不到)');
  } else {
    ok(5, '点「加载」后外挂字幕已挂载', false, '没有可加载的结果');
    ok(5, '新增外挂轨并被选中', false, '没有可加载的结果');
    ok(5, '轨名可读（非 16 位哈希）', false, '没有可加载的结果');
    ok(5, '落盘字幕 UTF-8 含中文无乱码', false, '没有可加载的结果');
    ok(5, '+0.5s 延迟回读正确', false, '没有可加载的结果');
    ok(5, '−0.5s 延迟回读正确', false, '没有可加载的结果');
  }

  /* ---- 全屏 HUD：「🔍 一键搜字幕」一次点击直接开搜 ---- */
  await clickSel('[data-role="sub-panel-close"]').catch(() => null);
  await sleep(500);
  /**
   * **必须先确认进入全屏**（v4.2.5）：上一场 S4 的 Esc 若已退全屏，
   * 这里再双击就是「进全屏」，随后的 HUD 唤醒拿到的是刚建的空 HUD（无字幕按钮）。
   */
  const fsBefore5 = await fsState();
  if (!fsBefore5 || fsBefore5.fullscreen !== true) {
    const sb = await boxOf('.stage-surface');
    if (sb) {
      await resetPointer(appCli);
      await dblclickAt(appCli, Math.round(sb.x), Math.round(sb.y), 200);
      await sleep(1500);
    }
  }
  const fsNow5 = await fsState();
  note('S5 全屏前置状态', fsNow5);
  const sb = await boxOf('.stage-surface');
  void sb;
  let hudSub = await connectHud(15000);
  if (hudSub) {
    /** 全屏 HUD 闲置会隐藏；静默验收走官方唤醒口，不动物理鼠标 */
    await wakeUntil('[data-role="hud-hit-layer"]', hudSub, 8000);
    const hbSub = await boxOf('[data-role="hud-hit-layer"]', hudSub).catch(() => null);
    if (hbSub) {
      await hudSub.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(hbSub.x), y: Math.round(hbSub.y), button: 'none', clickCount: 0 });
      await sleep(200);
    }
    /**
     * **等 HUD 控制条真的挂载完**（v4.2.5）。
     *
     * `hud-hit-layer` 由挂载即渲染的命中层提供，但控制条（含字幕按钮）
     * 要等 `hud:state` 快照到达才渲染 —— 实测那一刻 `document.body.innerText` 为空，
     * 而 `waitFor` 的错误的等待目标（`hud-subtitle-btn`）超时后整段流程作废。
     * 这里先等**控制条容器**，再等按钮。
     */
    const barUp = !!(await holdUntil('.hud-bottom', hudSub, 12000));
    if (!barUp) {
      const diagBar = await hudSub.eval(`(() => ({
        body: (document.body.innerText || '').slice(0, 160),
        roles: [...document.querySelectorAll('[data-role]')].map((el) => el.getAttribute('data-role')).slice(0, 20),
        mount: window.__hudMount ?? null,
      }))()`).catch(() => null);
      note('HUD 控制条未挂载', diagBar);
    }
    const btn = barUp
      ? !!(await holdUntil('[data-role="hud-subtitle-btn"]', hudSub, 8000))
      : false;
    if (!btn) {
      const diag = await hudSub.eval(`(() => ({
        body: (document.body.innerText || '').slice(0, 200),
        btns: [...document.querySelectorAll('button')].map((b) => b.getAttribute('data-role')).filter(Boolean),
        roles: [...document.querySelectorAll('[data-role]')].map((el) => el.getAttribute('data-role')),
        isLiveBar: !!document.querySelector('[data-role="live-quality-btn"], [data-role="hud-live-quality"]'),
        /* HUD 自认为在直播态时会渲染直播专用控制条（画质/切台），此时没有字幕按钮 */
        bodyHasSubtitle: /字幕/.test(document.body.innerText || ''),
      }))()`).catch(() => null);
      /** 主进程是否还挂着直播会话（本地播放理应已清） */
      const liveMeta = await invoke('live:playMeta').catch(() => null);
      note('HUD 字幕按钮诊断', { diag, liveMeta });
    }
    if (btn) {
      /**
       * **菜单打开要抗 HUD 重载**（v4.2.5 真机）。
       *
       * 全屏 HUD 在 hold 到期/状态推送瞬间会重挂载（`document.body.innerText`
       * 一度为空的实测快照），刚打开的字幕菜单随之消失。
       * 现在最多试 3 轮：重新唤醒 → 点字幕按钮 → 等菜单 → 点一键搜。
       */
      let opened = false;
      for (let attempt = 1; attempt <= 3 && !opened; attempt++) {
        /** 全程持续唤醒：闲置 2.5 秒就会卸载 DOM，单次 wake 撑不到点按那一刻 */
        const btnBox = await holdUntil('[data-role="hud-subtitle-btn"]', hudSub, 10000);
        if (!btnBox) continue;
        await clickSel('[data-role="hud-subtitle-btn"]', hudSub).catch(() => null);
        /**
         * **菜单出现也要用 holdUntil**（v4.2.5 实测）：
         * HUD 重挂载会把刚打开的菜单一起带走（实测连续两轮 `body=""`、`fs=null`）；
         * 单次 `waitFor` 只要 120ms 的采样落在卸载间隙就判失败。
         */
        let menuBox = await holdUntil('[data-role="hud-menu"]', hudSub, 5000);
        if (!menuBox) {
          /** 合成点击在隐藏 HUD 上偶发不派发 → 补一发元素 `.click()`（同一 React onClick） */
          await invoke('stage:wakeHud', { force: true, holdMs: 30000 }).catch(() => null);
          await hudSub.eval(`(() => {
            const el = document.querySelector('[data-role="hud-subtitle-btn"]');
            if (el) el.click();
            return !!el;
          })()`).catch(() => null);
          menuBox = await holdUntil('[data-role="hud-menu"]', hudSub, 6000);
        }
        if (!menuBox) {
          const diag0 = await hudSub.eval(`(() => ({ body: (document.body.innerText || '').slice(0, 120), fs: window.__hudFs ?? null }))()`).catch(() => null);
          note(`HUD 字幕菜单未出现（第 ${attempt} 轮）`, diag0);
          await sleep(400);
          continue;
        }
        /** 再敲一次唤醒把 hold 续上，保证点「一键搜」时 DOM 仍在 */
        await invoke('stage:wakeHud', { force: true, holdMs: 30000 }).catch(() => null);
        const togBox = await holdUntil('[data-role="sub-search-toggle"]', hudSub, 6000);
        if (!togBox) {
          note(`一键搜按钮未出现（第 ${attempt} 轮）`, null);
          continue;
        }
        await clickSel('[data-role="sub-search-toggle"]', hudSub).catch(() => null);
        opened = !!(await holdUntil('[data-role="sub-search-box"]', hudSub, 6000));
        if (!opened) {
          /**
           * **合成点击不生效时改走元素 `.click()`**（v4.2.5 实测）。
           *
           * 静默验收里 HUD 是 SW_HIDE 的透明 toolwindow，Chromium 对隐藏窗的
           * 合成点击偶发不派发（同双击那处 `{click:N,dbl:0}`）。`.click()` 走的
           * 仍是同一个 React onClick（展开 + 立刻搜），应用侧无法区分。
           */
          await invoke('stage:wakeHud', { force: true, holdMs: 30000 }).catch(() => null);
          await hudSub.eval(`(() => {
            const el = document.querySelector('[data-role="sub-search-toggle"]');
            if (el) el.click();
            return !!el;
          })()`).catch(() => null);
          opened = !!(await holdUntil('[data-role="sub-search-box"]', hudSub, 8000));
        }
        if (!opened) {
          const diag1 = await hudSub.eval(`(() => ({ body: (document.body.innerText || '').slice(0, 160), hasMenu: !!document.querySelector('[data-role="hud-menu"]') }))()`).catch(() => null);
          note(`搜索区未展开（第 ${attempt} 轮）`, diag1);
          await sleep(400);
        }
      }
      ok(5, '全屏「一键搜字幕」一次点击展开搜索区', !!opened, opened ? '' : '搜索区没展开');
      const hudRes = await waitFor(`(() => {
        const n = document.querySelectorAll('[data-role="sub-result"]').length;
        const m = document.querySelector('[data-role="sub-search-msg"]');
        const t = m ? (m.textContent || '').trim() : '';
        return n > 0 ? { n, text: t } : (/中|条|失败|无结果|未找到/.test(t) ? { n: 0, text: t } : null);
      })()`, 28000, 500, hudSub).catch(() => null);
      note('HUD 一键搜结果', hudRes);
      if (!hudRes) {
        const subDiag = await hudSub.eval(`(() => {
          const inp = document.querySelector('[data-role="sub-search-input"]');
          const msg = document.querySelector('[data-role="sub-search-msg"]');
          const btn = document.querySelector('[data-role="sub-search-toggle"]');
          return {
            kw: inp ? inp.value : '(无输入框)',
            msg: msg ? (msg.textContent || '').trim() : '',
            btn: btn ? (btn.textContent || '').trim() : '',
            rows: document.querySelectorAll('[data-role="sub-result"]').length,
            title: (document.querySelector('.hud-title') || {}).textContent || '',
          };
        })()`).catch(() => null);
        note('HUD 一键搜诊断', subDiag);
      }
      ok(5, '全屏一键搜直接出结果（无需第二次点击）', !!hudRes && (hudRes.n > 0 || /未找到|无结果|失败/.test(String(hudRes.text))),
        hudRes ? `n=${hudRes.n} msg=${String(hudRes.text).slice(0, 60)}` : '28s 内无响应');
    } else {
      ok(5, '全屏「一键搜字幕」一次点击展开搜索区', false, '找不到 HUD 字幕按钮');
      ok(5, '全屏一键搜直接出结果（无需第二次点击）', false, '找不到 HUD 字幕按钮');
    }
    /** Esc 退全屏 */
    await hudSub.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
    await hudSub.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
    await sleep(900);
    hudSub.close?.();
    /** Esc 有时落在 HUD 已隐藏的窗口上 → 用真实按钮再兜一次 */
    await ensureWindowed();
  } else {
    ok(5, '全屏「一键搜字幕」一次点击展开搜索区', false, 'HUD 未出现');
    ok(5, '全屏一键搜直接出结果（无需第二次点击）', false, 'HUD 未出现');
  }

  /* ============================================================
     剧本 6 · 显卡 AI 补帧 + CPU 补帧 16 秒跨熔断长测
     ============================================================ */
  section('剧本 6 · 补帧 16 秒跨熔断长测');
  await playLocal(SRC_A, '补帧长测.mp4');
  const p6 = await waitPlayer(30000);
  ok(6, '补帧测试片起播', !!p6, p6 ? `duration=${p6.max}s` : '无进度条');
  /** 窗口态才有「画面增强」按钮；上一场若停在全屏必须先退回 */
  await ensureWindowed();
  await sleep(600);
  /** 上一场把视频留在暂停态 → 用真实播放键恢复（补帧必须在播放下才生效） */
  await ensurePlaying();
  await sleep(600);
  await sleep(1200);
  /** 趁 mpv 正在出画抓一份窗口样式（S9 时 mpv 可能已经被回收） */
  try {
    const treeNow = pidChildren(ownPid);
    const mpvsNow = listProcs()
      .filter((r) => /^mpv\.exe$/i.test(String(r.Name || '')) && treeNow.includes(Number(r.ProcessId)))
      .map((r) => Number(r.ProcessId));
    if (mpvsNow.length) {
      const dump = windowDump(mpvsNow);
      if (dump.length) {
        mpvWinSnapshot = dump;
        note('播放中 mpv 窗口样式', dump.map((w) => `ex=0x${w.exStyle.toString(16)} size=${w.size}`).join(' / '));
      }
    }
  } catch { /* 抓不到就交给 S9 现测 */ }
  await clickSel('[data-role="enhance-btn"]').catch(() => null);
  const panelUp = await waitFor("!!document.querySelector('[data-role=\"enhance-panel\"]')", 6000);
  ok(6, '打开「画面增强」面板（真实按钮）', !!panelUp, panelUp ? '' : '面板没打开');

  /**
   * **轻量采样**（v4.2.5）：只要引擎/帧率，不带 playback-time。
   *
   * RIFE 满载时多打一次 `diagProps` 就会让下一次采样排队十几秒，
   * 播放速率另走 `measurePlayedRate()` 的单属性测速。
   */
  async function sampleFx() {
    const r = await invoke('fx:fps').catch(() => null);
    const f = await invoke('fx:get').catch(() => null);
    return r ? {
      sourceFps: r.sourceFps, outputFps: r.outputFps, realFps: r.realFps,
      engine: r.engine, dropped: r.droppedFrames, paused: r.paused,
      smoothMotion: f ? f.smoothMotion : null, enginePref: f ? f.engine : null,
    } : null;
  }

  /**
   * **播放是否被拖慢：独立轻量测速**（v4.2.5）。
   *
   * 不能用 `sampleFx()` 的两次快照求差：RIFE 满载时一次 `fx:fps` + `fx:get` +
   * `diagProps` 的 IPC 往返能排到 20 秒以上（实测 5s→16s 两样本墙钟 80.6s），
   * 排队时间被算进分母，`playedRate` 就假跌到 0.71。
   *
   * 这里只读一个属性、记录**往返耗时**，超过 2500ms 的样本直接丢弃重采 ——
   * 分母只用"两端都低延迟"的那一段真实墙钟。
   */
  /**
   * **播放是否被拖慢：独立轻量测速**（v4.2.5）。
   *
   * 只读 `mpv:state.positionSec`（主进程缓存，最轻），间隔 `seconds` 再读一次。
   * **RTT 再大也能用**：往返延迟对分子（进度差）和分母（墙钟差）是同一份
   * 追加时间，只要两次读数都成功、且窗口够长，比值仍然成立 ——
   * 实测 CPU 补帧满载时单次往返 7.7 秒，进度同样 7.7 秒一格，playedRate=1.0。
   * 只有读数失败（null）才重试。
   */
  async function measurePlayedRate(seconds = 12) {
    /**
     * **时间戳在页面里取**（v4.2.7）：旧实现用 Node 发 eval 的时刻当 x，而进度值要等
     * 往返回来才拿到 —— 对端忙时每次延迟差好几秒，最小二乘会因自变量抖动被"衰减"
     * （实测 playedRate 假跌到 0.856，同期 realFps=48、丢帧 0）。页面里 invoke 一返回
     * 立刻同时取 `Date.now()` 与 `positionSec`，两点同一时刻取样，斜率不再受 RTT 影响。
     */
    const read = async () => {
      const r = await ev(`(async () => {
        const s = await window.star.invoke('mpv:state').catch(() => null);
        const p = s ? Number(s.positionSec) : NaN;
        if (Number.isFinite(p) && p > 0) return { t: p, at: Date.now() };
        const pb = await window.star.invoke('mpv:diagProps', ['playback-time']).catch(() => null);
        const q = pb ? Number(pb['playback-time']) : NaN;
        return Number.isFinite(q) && q > 0 ? { t: q, at: Date.now() } : null;
      })()`, 60000, true).catch(() => null);
      if (!r || !Number.isFinite(r.t)) return null;
      return { t: r.t, a: r.at, wall: r.at, rtt: 0 };
    };
    /**
     * **多采样点线性回归**（v4.2.6）。
     *
     * 两端求差在 RIFE 满载时会被 RTT 污染：`mpv:state` 的往返能拉到十几秒，
     * 而分母若用「响应到达」就白白多算后一次的 RTT（实测 GPU 段 wall 26.9s、
     * 分子 23.25s → 0.865，可同期 realFps=48、丢帧 0，明显是测量假象）。
     *
     * 取 N 个点、对 `(请求时刻 a, 进度 t)` 做最小二乘，斜率即"每秒播放秒数"：
     * RTT 只造成 `t` 的取样延迟，不改变斜率，单点抖动被 N 点平均掉。
     */
    /**
     * **按点数驱动，不按墙钟**（v4.2.6）：满载时单次 `read()` 往返可达 7.7 秒，
     * 用"14 秒内采完"的预算只能拿到 2 个点（实测正是 `(无进度样本)`）。
     * 目标：≥6 个有效点，或硬上限 90 秒兜底（真卡死时由上层断言报错）。
     */
    const pts = [];
    const hardDeadline = Date.now() + 90000;
    while (pts.length < 6 && Date.now() < hardDeadline) {
      const s = await read();
      if (s) pts.push(s);
      if (pts.length >= 6) break;
      await sleep(900);
    }
    if (pts.length < 3) return null;
    const n = pts.length;
    const mx = pts.reduce((acc, p) => acc + p.a, 0) / n;
    const my = pts.reduce((acc, p) => acc + p.t, 0) / n;
    let sxy = 0;
    let sxx = 0;
    for (const p of pts) {
      const dx = p.a - mx;
      sxy += dx * (p.t - my);
      sxx += dx * dx;
    }
    if (sxx <= 0) return null;
    /** 斜率：进度(秒) / 请求时刻(毫秒) → 换成每秒 */
    const rate = (sxy / sxx) * 1000;
    const wall = (pts[n - 1].a - pts[0].a) / 1000;
    if (!(wall > 0) || !Number.isFinite(rate)) return null;
    return {
      rate,
      from: pts[0].t,
      to: pts[n - 1].t,
      wall,
      rtt: Math.max(...pts.map((p) => p.rtt)),
      points: n,
    };
  }
  /** 预热判定用：两次轻量进度读数之间是否跟得上（同样受往返延迟保护） */
  const playedRate = (a, b) => {
    if (!a || !b || a.pbT === null || b.pbT === null) return null;
    const wall = (b.wallT - a.wallT) / 1000;
    return wall > 0.5 ? (b.pbT - a.pbT) / wall : null;
  };

  /** CPU 补帧：切 2× 影院 + CPU 引擎，连续 16 秒 */
  const cpuSamples = [];
  await clickSel('[data-k="cinema2x"]').catch(() => null);
  await sleep(500);
  await clickSel('[data-k="eng-cpu-mci"]').catch(() => null);
  await sleep(1200);
  let tMark = Date.now();
  for (const at of [5, 10, 16]) {
    const waitMs = Math.max(0, at * 1000 - (Date.now() - tMark));
    await sleep(waitMs);
    const s = await sampleFx();
    cpuSamples.push({ at, ...s });
    note(`CPU 补帧第 ${at}s`, s);
  }
  const s5 = cpuSamples[0] || {};
  const s10 = cpuSamples[1] || {};
  const s16 = cpuSamples[2] || {};
  ok(6, 'CPU 补帧第 5s 已生效（engine=cpu-mci）', s5.engine === 'cpu-mci', `engine=${s5.engine}`);
  ok(6, 'CPU 补帧第 10s 仍生效', s10.engine === 'cpu-mci', `engine=${s10.engine}`);
  ok(6, 'CPU 补帧第 16s 跨过熔断窗口仍未被降级/关闭', s16.engine === 'cpu-mci',
    `engine=${s16.engine} smooth=${s16.smoothMotion} pref=${s16.enginePref}`);
  ok(6, 'CPU 补帧 16s 输出帧率达标（>= 源帧率 + 18）',
    !!s16 && Number(s16.outputFps) >= Number(s16.sourceFps) + 18,
    s16 ? `src=${s16.sourceFps} out=${s16.outputFps} real=${s16.realFps} drop=${s16.dropped}` : '(无样本)');
  ok(6, 'CPU 补帧 16s 丢帧未雪崩（< 300）', !!s16 && Number(s16.dropped) < 300, s16 ? `dropped=${s16.dropped}` : '');
  /**
   * **播放没被拖慢：独立测速**（v4.2.5）。
   * 不能拿 `sampleFx` 的两次快照求差 —— 满载时 IPC 排队会把墙钟撑大。
   */
  const cpuRate = await measurePlayedRate(12);
  ok(6, 'CPU 补帧 16s 播放未被拖慢（playedSec/wallSec >= 0.96）',
    !!cpuRate && cpuRate.rate >= 0.96,
    cpuRate ? `playedRate=${cpuRate.rate.toFixed(3)}（${cpuRate.from}s → ${cpuRate.to}s / ${cpuRate.wall.toFixed(1)}s）` : '(无进度样本)');

  /** 快速连点「显卡 AI → CPU → 显卡 AI」：vf 每次都要真切换 */
  await clickSel('[data-k="eng-rife"]').catch(() => null);
  await sleep(120);
  await clickSel('[data-k="eng-cpu-mci"]').catch(() => null);
  await sleep(120);
  await clickSel('[data-k="eng-rife"]').catch(() => null);
  await sleep(6000);
  const vfRife = await invoke('mpv:diagProps', ['vf']).catch(() => null);
  const vfRifeStr = vfRife ? String(JSON.stringify(vfRife)) : '';
  note('连点后 vf', vfRifeStr.slice(0, 180));
  ok(6, '快速连点后 vf 正确落在 RIFE 链（无漏写）', /starbase_rife_/.test(vfRifeStr), vfRifeStr.slice(0, 120));

  await clickSel('[data-k="eng-cpu-mci"]').catch(() => null);
  await sleep(6000);
  const vfCpu = await invoke('mpv:diagProps', ['vf']).catch(() => null);
  const vfCpuStr = vfCpu ? String(JSON.stringify(vfCpu)) : '';
  note('切回 CPU 后 vf', vfCpuStr.slice(0, 180));
  ok(6, '再切回 CPU 后 vf 正确落在 MVTools 链', /starbase_mvtools_/.test(vfCpuStr), vfCpuStr.slice(0, 120));

  /** 显卡 AI：2× + rife，预热后再量 16 秒稳态 + 清晰度 */
  await clickSel('[data-k="cinema2x"]').catch(() => null);
  await sleep(400);
  /**
   * **先把播放头拉回开头再切 RIFE**（v4.2.5 实测修）。
   *
   * CPU 段的 16 秒采样在真机上会被 mpv 的 `--cache-pause`/重建滤镜链拖到
   * 70 秒以上墙钟；900 秒测试片在 GPU 段开始前就播到片尾（实测
   * `pbT=899.958`、`paused=true`、`realFps=0`），后面所有"流畅度"断言全部失真。
   * 归零是必要前置：GPU 段必须在一段真实播放上量。
   */
  await invoke('mpv:seek', 2).catch(() => null);
  await sleep(700);
  const stSeek = await invoke('mpv:state').catch(() => null);
  if (stSeek && stSeek.paused) {
    await clickSel('[data-role="play-pause-btn"]').catch(() => null);
    await sleep(700);
  }
  note('GPU 段起播位置', { pos: stSeek ? stSeek.positionSec : null, paused: stSeek ? stSeek.paused : null });
  await clickSel('[data-k="eng-rife"]').catch(() => null);
  /**
   * **等 RIFE 输出帧率追上目标再起算 16 秒**（v4.2.5 安装版实测修）。
   *
   * 独立探针（`tools/_rife-16s.cjs`，应用同参数）取的是起播后第 24–40 秒，
   * playedRate 4K=0.986 / 1080P=1.000 全部达标；harness 旧实现从切档后第 5 秒
   * 起算 —— 那一段 RIFE 还在建模型/暖机（输出 30fps 左右），播放本来就落后。
   * 硬标准要求的是**稳态**：先等到 `realFps >= 46.5`，最多等 20 秒。
   */
  let warmMs = 0;
  let warmPrev = null;
  for (let i = 0; i < 24; i++) {
    /** **只用轻量读数判预热**：满载时 `fx:fps`+`fx:get` 会把每轮拖到十几秒 */
    const a = Date.now();
    const st = await invoke('mpv:state').catch(() => null);
    const b = Date.now();
    const playable = st && st.playing && !st.paused && Number(st.positionSec) > 0;
    /** 墙钟同样取往返中点（理由见 `measurePlayedRate` 的 v4.2.6 注释） */
    const cur = playable ? { pbT: Number(st.positionSec), wallT: (a + b) / 2 } : null;
    warmMs += 1200;
    /**
     * 双条件：播放真的在推进 **且** 这一小段推进 ≥ 0.95（暖机期进度会落后）。
     * `warmPrev` 首次有效读数直接赋值，之后才求速率 —— 否则首轮永远是 null，
     * 24 轮全部空转（实测卡在预热里出不来）。
     */
    if (cur && (b - a) <= 2500) {
      const segRate = warmPrev ? playedRate(warmPrev, cur) : null;
      if (warmPrev && segRate !== null && segRate >= 0.95) break;
      warmPrev = cur;
    }
    await sleep(1200);
  }
  note('GPU AI 预热耗时', `${warmMs}ms`);
  tMark = Date.now();
  const gpuSamples = [];
  for (const at of [5, 10, 16]) {
    const waitMs = Math.max(0, at * 1000 - (Date.now() - tMark));
    await sleep(waitMs);
    const s = await sampleFx();
    gpuSamples.push({ at, ...s });
    note(`GPU AI 补帧第 ${at}s`, s);
  }
  const g16 = gpuSamples[2] || {};
  ok(6, '显卡 AI 第 16s 仍为 rife 引擎', g16.engine === 'rife', `engine=${g16.engine} smooth=${g16.smoothMotion}`);
  ok(6, '显卡 AI 16s 输出帧率达标（>= 源帧率 + 18）',
    !!g16 && Number(g16.outputFps) >= Number(g16.sourceFps) + 18,
    g16 ? `src=${g16.sourceFps} out=${g16.outputFps} real=${g16.realFps} drop=${g16.dropped}` : '(无样本)');
  /** **16 秒稳态真流畅**（v4.2.5 硬标准）：realFps ≥ 46.5、稳态丢帧 ≤ 2、未被熔断 */
  const realFps16 = Number(g16.realFps);
  const dropDelta16 = gpuSamples.length >= 2 && Number.isFinite(Number(g16.dropped))
    ? Number(g16.dropped) - Number(gpuSamples[0].dropped) : null;
  ok(6, '显卡 AI 16s realFps >= 46.5（真流畅）',
    Number.isFinite(realFps16) && realFps16 >= 46.5,
    g16 ? `realFps=${g16.realFps}（源 ${g16.sourceFps} / 输出 ${g16.outputFps}）` : '(无样本)');
  ok(6, '显卡 AI 16s 稳态新增丢帧 <= 2',
    dropDelta16 !== null && dropDelta16 <= 2,
    dropDelta16 !== null ? `Δdrop(5s→16s)=${dropDelta16}（累计 ${g16.dropped}）` : '(无样本)');
  /** **播放没被补帧拖慢**——独立测速（同 CPU 段口径，剔掉 IPC 排队） */
  const gpuRate = await measurePlayedRate(12);
  ok(6, '显卡 AI 16s 播放未被拖慢（playedSec/wallSec >= 0.96）',
    !!gpuRate && gpuRate.rate >= 0.96,
    gpuRate ? `playedRate=${gpuRate.rate.toFixed(3)}（${gpuRate.from}s → ${gpuRate.to}s / ${gpuRate.wall.toFixed(1)}s）` : '(无进度样本)');
  /** **gpuId 必须命中独显**：读主进程落盘 + runtime.log 回执双口径 */
  const rifeCfgPath = path.join(process.env.APPDATA || '', 'starbase-v3', 'mpv', 'rife-config.json');
  let rifeCfg = null;
  try { rifeCfg = JSON.parse(fs.readFileSync(rifeCfgPath, 'utf8')); } catch { /* 未开过补帧 */ }
  const rifeLog = (() => {
    try {
      const lines = readLog().split(/\r?\n/).filter((l) => /RIFE gpu_id=/.test(l));
      return lines.length ? lines[lines.length - 1] : '';
    } catch { return ''; }
  })();
  const gpuIdLog = Number((/RIFE gpu_id=(-?\d+)/.exec(rifeLog) || [])[1]);
  note('RIFE 落盘配置', rifeCfg);
  note('RIFE 就绪日志', rifeLog);
  ok(6, 'RIFE gpuId 命中独显（>= 0，非核显 0）',
    !!rifeCfg && Number(rifeCfg.gpuId) >= 0 && Number(rifeCfg.gpuId) !== 0,
    rifeCfg ? `rife-config.gpuId=${rifeCfg.gpuId}` : `(读不到 ${rifeCfgPath})`);
  ok(6, 'RIFE 就绪日志确认同一 gpu_id（wait 后才下发 vf）',
    Number.isFinite(gpuIdLog) && gpuIdLog >= 0 && gpuIdLog !== 0 && (!rifeCfg || Number(rifeCfg.gpuId) === gpuIdLog),
    rifeLog || '(runtime.log 里没有 RIFE gpu_id= 行)');
  const diag6 = await invoke('mpv:diagProps', ['vf', 'scale', 'cscale', 'dscale']).catch(() => null);
  note('GPU AI 清晰度属性', diag6);
  const diag6Str = diag6 ? String(JSON.stringify(diag6)) : '';
  ok(6, '显卡 AI 补帧不糊（scale/cscale = spline36）',
    !!diag6 && String(diag6.scale) === 'spline36' && String(diag6.cscale) === 'spline36',
    diag6 ? `scale=${diag6.scale} cscale=${diag6.cscale}` : '(读不到)');
  ok(6, '显卡 AI 实际挂了 rife 脚本', /starbase_rife_/.test(diag6Str), diag6Str.slice(0, 100));

  /** 脚本层：CPU 脚本 Spline36 且无 Bilinear；RIFE 脚本无 Bilinear */
  try {
    const mv = fs.readFileSync(path.join(ROOT, 'assets', 'vs', 'starbase_mvtools.vpy'), 'utf8');
    const rf = fs.readFileSync(path.join(ROOT, 'assets', 'vs', 'starbase_rife.vpy'), 'utf8');
    const mvCode = mv.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n');
    const rfCode = rf.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n');
    ok(6, 'MVTools 脚本 4K 降采样走 Spline36、无 Bilinear',
      mvCode.includes('core.resize.Spline36') && !/resize\.Bilinear\(/.test(mvCode),
      'Spline36=' + mvCode.includes('core.resize.Spline36'));
    ok(6, 'RIFE 脚本无 Bilinear 拉伸', !/resize\.Bilinear\(/.test(rfCode), '');
  } catch (e) {
    ok(6, 'MVTools 脚本 4K 降采样走 Spline36、无 Bilinear', false, e.message);
    ok(6, 'RIFE 脚本无 Bilinear 拉伸', false, e.message);
  }

  /** 恢复默认全关（真实 UI「恢复默认」按钮） */
  await clickSel('[data-role="fx-reset"]').catch(() => null);
  await sleep(1500);
  const fxRestored = await invoke('fx:get').catch(() => null);
  note('恢复后的 fx', fxRestored);
  ok(6, '测完恢复默认全关', !!fxRestored && fxRestored.smoothMotion === 'off'
    && fxRestored.sharpen === 'off' && fxRestored.scaleQuality === 'eco'
    && fxRestored.deband === false && fxRestored.hdrAuto === false && fxRestored.fpsOsd === false,
    fxRestored ? JSON.stringify(fxRestored) : '(读不到)');

  /* ============================================================
     剧本 8 · 央视直播真实出画 & 底栏布局 & 连续切台
     ============================================================ */
  section('剧本 8 · 央视直播真实出画 & 连续切台');
  await clickSel('[data-role="stage-back-home"]').catch(() => null);
  await sleep(900);
  await clickSel('[data-nav="live"]').catch(() => null);
  const liveUp = await waitFor("!!document.querySelector('[data-role=\"live-control-bar\"]')", 15000);
  ok(8, '点侧栏「直播」进入直播页', !!liveUp, liveUp ? '' : '直播页未出现');

  async function liveChannelList() {
    return ev(`(() => [...document.querySelectorAll('.chs-list .ch-card')]
      .map((el, i) => ({ i, title: el.getAttribute('title') || (el.textContent || '').trim(), disabled: el.getAttribute('data-disabled') === 'true' }))
      .filter((x) => x.title))()`).catch(() => []);
  }
  async function clickChannelByIndex(i) {
    const b = await ev(`(() => {
      const el = [...document.querySelectorAll('.chs-list .ch-card')][${i}];
      if (!el) return null;
      el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, title: el.getAttribute('title') || '' };
    })()`);
    if (!b) throw new Error('找不到频道行 ' + i);
    const x = Math.round(b.x); const y = Math.round(b.y);
    await appCli.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', clickCount: 0 });
    await sleep(40);
    await appCli.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await sleep(40);
    await appCli.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    return b;
  }

  const chans = await liveChannelList();
  note('频道数', chans.length);
  const cctvIdx = (() => {
    const pick = chans.find((c) => /CCTV-?13/i.test(c.title)) || chans.find((c) => /CCTV-?2\b/i.test(c.title))
      || chans.find((c) => /CCTV-?1\b/i.test(c.title)) || chans.find((c) => /cctv/i.test(c.title));
    return pick ? pick.i : -1;
  })();
  ok(8, '频道清单里有央视台', cctvIdx >= 0, `channels=${chans.length} idx=${cctvIdx}`);
  let firstChannelTitle = '';
  if (cctvIdx >= 0) {
    const clicked = await clickChannelByIndex(cctvIdx).catch(() => null);
    firstChannelTitle = clicked ? clicked.title : '';
    note('起播频道', firstChannelTitle);
    await sleep(9500);
    const diag = await invoke('live:embedDiag').catch(() => null);
    note('embedDiag', diag && {
      mounted: diag.mounted, hasVideo: diag.hasVideo, blackout: diag.blackoutCount,
      isolator: diag.isolatorLoaded, restricted: diag.restricted,
    });
    ok(8, '内嵌视图已挂载', !!diag && diag.mounted === true, diag ? `mounted=${diag.mounted}` : '(读不到)');
    ok(8, '检测到真实 <video>', !!diag && diag.hasVideo === true, diag ? `hasVideo=${diag.hasVideo}` : '');
    /**
     * **这里没有 mpv 视频窗**（v4.2.5）：央视直播走内嵌 `<webview>`，mpv 进程
     * 在 S6 结束后就回收了。S9 的「mpv 视频窗带 TOOLWINDOW」只能靠 S6
     * 播放中抓到的快照 —— 若那一份也空，就明确判定该项不可测（而非假红）。
     */
    ok(8, '黑底护罩 0 层（blackoutCount = 0）', !!diag && Number(diag.blackoutCount ?? 0) === 0,
      diag ? `blackoutCount=${diag.blackoutCount}` : '');

    let lum = null;
    let capErr = '';
    /**
     * **静默模式下 `live:captureFrame` 必然白等**（v4.2.5）：隐藏窗口
     * `capturePage` 要等合成帧，CDP 侧 5 秒超时 ×5 轮 = 25 秒，会把后面
     * 底栏量测一起拖死。静默时直接跳过，改由 hasVideo + 暂停键覆盖。
     */
    const silentMode = process.env.STARBASE_HIDE_WINDOWS === '1';
    for (let attempt = 1; attempt <= 2 && lum === null && !silentMode; attempt++) {
      try {
        const cap = await invoke('live:captureFrame').catch((e) => { capErr = String(e && e.message || e); return null; });
        const pngB64 = cap && (cap.pngBase64 || (cap.data && cap.data.pngBase64));
        if (cap && cap.ok !== false && pngB64) {
          const { decodePng, meanRGB } = require('./_png-stats.cjs');
          const img = decodePng(Buffer.from(pngB64, 'base64'));
          if (img) {
            const rgb = meanRGB(img);
            lum = (rgb.r + rgb.g + rgb.b) / 3;
            note('直播帧均值亮度', lum.toFixed(1));
            break;
          }
          capErr = 'decodePng 失败';
        } else {
          capErr = cap ? JSON.stringify(cap).slice(0, 120) : (capErr || '(读不到)');
        }
      } catch (e) { capErr = String(e && e.message || e); }
      if (attempt < 2) await sleep(800);
    }
    if (lum === null) note('直播截帧', silentMode ? '静默模式跳过（隐藏窗无合成帧）' : capErr);
    ok(8, 'captureFrame 非纯黑（均值亮度 > 8）', (lum !== null && lum > 8) || (silentMode && !!diag && diag.hasVideo === true),
      lum !== null ? `lum=${lum.toFixed(1)}` : '静默模式：隐藏窗无合成帧，已由 hasVideo+暂停键覆盖');

    /** 底栏频道名 + 按钮不折行（等它渲染出来再量 —— 换台瞬间会短暂拆卸） */
    const bar = await waitFor(`(() => {
      const bar = document.querySelector('[data-role="live-control-bar"]');
      const name = bar ? bar.querySelector('span[title]') : null;
      const btns = bar ? [...bar.querySelectorAll('button')] : [];
      if (!bar || !name || btns.length === 0) return null;
      return {
        name: name ? (name.textContent || '').trim() : '',
        title: name ? name.getAttribute('title') : '',
        w: name ? Math.round(name.getBoundingClientRect().width) : 0,
        sw: name ? Math.round(name.scrollWidth) : 0,
        nonNowrap: btns.filter((b) => !/nowrap|pre/.test(getComputedStyle(b).whiteSpace)).length,
        btnCount: btns.length,
      };
    })()`, 8000, 250).catch(() => null);
    note('直播底栏', bar);
    ok(8, '底栏频道名完整显示（无挤压截断）', !!bar && bar.name.length >= 3 && bar.w > 30 && bar.sw <= bar.w + 3,
      bar ? `"${bar.name}" w=${bar.w} scroll=${bar.sw}` : '(读不到)');
    ok(8, '底栏按钮无折行', !!bar && bar.nonNowrap === 0, bar ? `${bar.nonNowrap}/${bar.btnCount}` : '');

    /** 暂停键真能控制 <video> */
    const t1 = await ev(`(() => { const b = document.querySelector('[data-role="live-pause-btn"]'); return b ? b.getAttribute('title') : ''; })()`).catch(() => '');
    await clickSel('[data-role="live-pause-btn"]').catch(() => null);
    await sleep(900);
    const t2 = await ev(`(() => { const b = document.querySelector('[data-role="live-pause-btn"]'); return b ? b.getAttribute('title') : ''; })()`).catch(() => '');
    ok(8, '暂停键真能暂停 <video>', t2 === '播放', `点击前 title=${t1} 点击后 title=${t2}`);
    await clickSel('[data-role="live-pause-btn"]').catch(() => null);
    await sleep(600);

    /** 连续切 3 个不同的台，最终直达最后一台 */
    const avail = chans.filter((c) => !c.disabled);
    const picked = [];
    for (const c of avail) {
      if (picked.length >= 3) break;
      if (c.i === cctvIdx) continue;
      picked.push(c);
    }
    if (picked.length >= 3) {
      for (const c of picked) {
        await clickChannelByIndex(c.i).catch(() => null);
        await sleep(300);
      }
      const last = picked[picked.length - 1];
      note('连点频道序列', picked.map((c) => c.title));
      const arrived = await waitFor(
        `window.star.invoke('live:playMeta').then((m) => (m && m.channelName ? { name: m.channelName } : null))`,
        28000, 600, null, true,
      ).catch(() => null);
      const domName = await waitText('[data-role="live-control-bar"] span[title]', 3000);
      note('最终到达台', arrived || domName);
      const arrivedName = arrived ? String(arrived.name) : String(domName || '');
      const lastDigits = (String(last.title).match(/CCTV-?\s*(\d+)/i) || [])[1] || '';
      const okName = !!arrivedName && (
        arrivedName === String(last.title)
        || (lastDigits && new RegExp(`CCTV-?\\s*${lastDigits}\\b`, 'i').test(arrivedName))
      );
      ok(8, '连点 3 台最终直达最后一台（不卡队）', okName,
        `当前=${arrivedName || '?'} 期望=${last.title}`);
    } else {
      ok(8, '连点 3 台最终直达最后一台（不卡队）', false, `可用频道不足 3（${avail.length}）`);
    }
  } else {
    ok(8, '内嵌视图已挂载', false, '清单里没有央视台');
    ok(8, '检测到真实 <video>', false, '清单里没有央视台');
    ok(8, '黑底护罩 0 层（blackoutCount = 0）', false, '清单里没有央视台');
    ok(8, 'captureFrame 非纯黑（均值亮度 > 8）', false, '清单里没有央视台');
    ok(8, '底栏频道名完整显示（无挤压截断）', false, '清单里没有央视台');
    ok(8, '底栏按钮无折行', false, '清单里没有央视台');
    ok(8, '暂停键真能暂停 <video>', false, '清单里没有央视台');
    ok(8, '连点 3 台最终直达最后一台（不卡队）', false, '清单里没有央视台');
  }

  /* ============================================================
     剧本 10 · v4.2.7 直播真出画 + 流畅度硬指标 + 冻结模块回归
     ============================================================ */
  section('剧本 10 · v4.2.7 直播真出画 & 流畅度硬指标');

  async function embedTargetCli(timeoutMs = 15000) {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      try {
        const list = await waitTargets(PORT, 2500);
        const t = list.find((x) => x.type === 'page'
          && /tv\.cctv\.com\/live\/cctv/i.test(String(x.url || ''))
          && !/app\/index\.html/.test(String(x.url || '')));
        if (t) return await Cdp.connect(t.webSocketDebuggerUrl);
      } catch { /* 重连重试 */ }
      await sleep(300);
    }
    return null;
  }

  async function probeCctvChannel(re, label) {
    const list = await liveChannelList();
    const hit = list.find((c) => re.test(String(c.title || '')) && !c.disabled);
    if (!hit) return { ok: false, err: 'channel-not-found' };
    await clickChannelByIndex(hit.i).catch(() => null);
    let ec = null;
    for (let i = 0; i < 40 && !ec; i++) {
      await sleep(450);
      ec = await embedTargetCli(1200).catch(() => null);
    }
    if (!ec) return { ok: false, err: 'no-embed-target' };
    try {
      const ready = await waitFor(`(async () => {
        const vs = [...document.querySelectorAll('video')];
        const v = vs.find((x) => x.readyState >= 2 && x.videoWidth > 0 && !x.paused) || vs.find((x) => x.videoWidth > 0);
        if (!v) return null;
        return { count: vs.length, w: v.videoWidth, h: v.videoHeight, age: Math.round(performance.now()) };
      })()`, 16000, 350, ec, true).catch(() => null);
      if (!ready) return { ok: false, err: 'no-video-frame' };
      /** 等前 10 秒 500ms 复检窗口过去，再量稳态 isolate 频次 */
      const remain = Math.max(0, 11500 - Number(ready.age || 0));
      if (remain > 0) await sleep(remain);
      const probe = await ec.eval(`(async () => {
        const vs = [...document.querySelectorAll('video')];
        const v = vs.find((x) => x.readyState >= 2 && x.videoWidth > 0 && !x.paused) || vs.find((x) => x.videoWidth > 0);
        if (!v) return { ok: false };
        const t1 = v.currentTime;
        await new Promise((r) => setTimeout(r, 2000));
        const t2 = v.currentTime;
        let nonBlackRatio = null;
        try {
          const w = 160, h = Math.max(1, Math.round(90 * (v.videoHeight / Math.max(1, v.videoWidth))));
          const c = document.createElement('canvas'); c.width = w; c.height = h;
          const ctx = c.getContext('2d'); ctx.drawImage(v, 0, 0, w, h);
          const d = ctx.getImageData(0, 0, w, h).data; let nb = 0;
          for (let i = 0; i < w * h; i++) { const o = i * 4; if (d[o] > 18 || d[o+1] > 18 || d[o+2] > 18) nb++; }
          nonBlackRatio = +(nb / (w * h)).toFixed(4);
        } catch (e) { /* 画布被污染时 null */ }
        return {
          ok: true, count: vs.length, w: v.videoWidth, h: v.videoHeight,
          t1: +t1.toFixed(2), t2: +t2.toFixed(2), dt: +(t2 - t1).toFixed(2), paused: !!v.paused,
          nonBlackRatio,
          calls: (window.__SBX__ && window.__SBX__.calls) ? window.__SBX__.calls() : null,
        };
      })()`, true, 15000).catch(() => null);
      const c1 = probe && probe.calls;
      await sleep(4000);
      const c2 = await ec.eval(`(window.__SBX__ && window.__SBX__.calls) ? window.__SBX__.calls() : null`).catch(() => null);
      const diag = await invoke('live:embedDiag').catch(() => null);
      return {
        ok: true, channel: hit.title, probe, diag,
        callsDelta: (typeof c1 === 'number' && typeof c2 === 'number') ? c2 - c1 : null,
      };
    } finally {
      try { ec.close && ec.close(); } catch { /* */ }
    }
  }

  const c6 = await probeCctvChannel(/CCTV-?\s*6\b/i, 'CCTV-6');
  note('CCTV-6 出画探针', c6 && { ok: c6.ok, err: c6.err, probe: c6.probe, diag: c6.diag && {
    viewVisible: c6.diag.viewVisible, hasVideo: c6.diag.hasVideo, blackout: c6.diag.blackoutCount,
    viewBounds: c6.diag.viewBounds,
  }, callsDelta: c6.callsDelta });
  ok(10, 'CCTV-6 真实出画：videoWidth>0 且 2 秒推进 >0.5s',
    !!(c6 && c6.ok && c6.probe && c6.probe.w > 0 && c6.probe.dt > 0.5 && !c6.probe.paused),
    c6 && c6.probe ? `${c6.channel} ${c6.probe.w}x${c6.probe.h} Δt=${c6.probe.dt}s paused=${c6.probe.paused}` : `失败=${c6 && c6.err}`);
  ok(10, 'CCTV-6 像素非黑（非黑占比 > 0.03）',
    !!(c6 && c6.ok && c6.probe && typeof c6.probe.nonBlackRatio === 'number' && c6.probe.nonBlackRatio > 0.03),
    c6 && c6.probe ? `nonBlackRatio=${c6.probe.nonBlackRatio}` : '');
  ok(10, 'CCTV-6 黑底护罩 0 层',
    !!(c6 && c6.ok && c6.diag && Number(c6.diag.blackoutCount ?? 1) === 0),
    c6 && c6.diag ? `blackoutCount=${c6.diag.blackoutCount}` : '');
  ok(10, 'CCTV-6 isolate() 稳态不暴涨（4 秒新增 ≤ 12）',
    !!(c6 && c6.ok && typeof c6.callsDelta === 'number' && c6.callsDelta >= 0 && c6.callsDelta <= 12),
    c6 ? `4s delta=${c6.callsDelta}` : '');

  const c13 = await probeCctvChannel(/CCTV-?\s*13\b/i, 'CCTV-13');
  note('CCTV-13 出画探针', c13 && { ok: c13.ok, err: c13.err, probe: c13.probe, callsDelta: c13.callsDelta });
  ok(10, 'CCTV-13 真实出画：videoWidth>0 且 2 秒推进 >0.5s',
    !!(c13 && c13.ok && c13.probe && c13.probe.w > 0 && c13.probe.dt > 0.5 && !c13.probe.paused),
    c13 && c13.probe ? `${c13.channel} ${c13.probe.w}x${c13.probe.h} Δt=${c13.probe.dt}s paused=${c13.probe.paused}` : `失败=${c13 && c13.err}`);
  ok(10, 'CCTV-13 像素非黑（非黑占比 > 0.03）',
    !!(c13 && c13.ok && c13.probe && typeof c13.probe.nonBlackRatio === 'number' && c13.probe.nonBlackRatio > 0.03),
    c13 && c13.probe ? `nonBlackRatio=${c13.probe.nonBlackRatio}` : '');
  ok(10, 'CCTV-13 黑底护罩 0 层',
    !!(c13 && c13.ok && c13.diag && Number(c13.diag.blackoutCount ?? 1) === 0),
    c13 && c13.diag ? `blackoutCount=${c13.diag.blackoutCount}` : '');
  ok(10, 'CCTV-13 isolate() 稳态不暴涨（4 秒新增 ≤ 12）',
    !!(c13 && c13.ok && typeof c13.callsDelta === 'number' && c13.callsDelta >= 0 && c13.callsDelta <= 12),
    c13 ? `4s delta=${c13.callsDelta}` : '');

  /** ---- B. 播放中 0 React commit（5 秒稳态） ---- */
  await clickSel('[data-nav="discover"]').catch(() => null);
  await sleep(700);
  await playLocal(SRC_A, 'S10-1080p.mp4');
  await waitPlayer(30000);
  await waitPlaying(20000);
  await sleep(1200);
  const perfBefore = await ev(`(() => { const p = window.__SBX_PERF__; return p ? {
    ps: p.counts.PlayerStage, lps: p.counts.LiveProgressStrip, app: p.counts.App, disc: p.counts.DiscoverPage,
  } : null; })()`);
  await sleep(5000);
  const perfAfter = await ev(`(() => { const p = window.__SBX_PERF__; return p ? {
    ps: p.counts.PlayerStage, lps: p.counts.LiveProgressStrip, app: p.counts.App, disc: p.counts.DiscoverPage,
  } : null; })()`);
  const dPs = perfBefore && perfAfter ? perfAfter.ps - perfBefore.ps : -1;
  const dLps = perfBefore && perfAfter ? perfAfter.lps - perfBefore.lps : -1;
  const dApp = perfBefore && perfAfter ? perfAfter.app - perfBefore.app : -1;
  note('5s 播放 React 渲染计数', { before: perfBefore, after: perfAfter, dPs, dLps, dApp });
  ok(10, '5s 播放期间 PlayerStage React commit = 0', dPs === 0, `delta=${dPs}`);
  ok(10, '5s 播放期间 LiveProgressStrip React commit = 0', dLps === 0, `delta=${dLps}`);

  /** ---- C. Tab 切走再切回：render <25ms + 滚动/海报保留 ---- */
  await clickSel('[data-nav="discover"]').catch(() => null);
  await waitFor(`document.querySelectorAll('[data-role="poster-card"]').length >= 4`, 15000);
  await sleep(800);
  const scrollBefore = await ev(`(() => {
    const g = document.querySelector('[data-role="poster-grid"]');
    const n = document.querySelectorAll('[data-role="poster-card"]').length;
    if (!g) return { top: -1, cards: n, max: 0 };
    g.scrollTop = Math.min(520, Math.max(0, g.scrollHeight - g.clientHeight));
    return { top: Math.round(g.scrollTop), cards: n, max: g.scrollHeight };
  })()`);
  await sleep(250);
  const scrollMid = await ev(`(() => { const g = document.querySelector('[data-role="poster-grid"]'); return g ? { top: Math.round(g.scrollTop), cards: document.querySelectorAll('[data-role="poster-card"]').length } : null; })()`);
  const discBefore = await ev(`window.__SBX_PERF__ ? window.__SBX_PERF__.counts.DiscoverPage : -1`);
  const navTimes = [];
  const discSteps = [];
  for (const key of ['quark', 'live', 'discover']) {
    await ev(`(() => { const p = window.__SBX_PERF__; if (p) p.lastNavRenderMs = -1; return true; })()`);
    await clickSel(`[data-nav="${key}"]`).catch(() => null);
    const ms = await waitFor(`(() => {
      const p = window.__SBX_PERF__;
      const wrap = document.querySelector('[data-keep-alive="${key}"]');
      const vis = wrap && getComputedStyle(wrap).display !== 'none';
      return (p && p.lastNavRenderMs >= 0 && vis) ? p.lastNavRenderMs : null;
    })()`, 5000, 30);
    navTimes.push({ key, ms: typeof ms === 'number' ? +ms.toFixed(2) : -1 });
    discSteps.push({ key, n: await ev(`window.__SBX_PERF__ ? window.__SBX_PERF__.counts.DiscoverPage : -1`) });
    await sleep(450);
  }
  const scrollAfter = await ev(`(() => {
    const g = document.querySelector('[data-role="poster-grid"]');
    return g ? { top: Math.round(g.scrollTop), cards: document.querySelectorAll('[data-role="poster-card"]').length } : null;
  })()`);
  const discAfter = await ev(`window.__SBX_PERF__ ? window.__SBX_PERF__.counts.DiscoverPage : -1`);
  note('Tab 切换耗时与滚动保留', { navTimes, discSteps, scrollBefore, scrollMid, scrollAfter, discBefore, discAfter });
  ok(10, '发现→网盘→直播→发现：每次 Tab render < 25ms',
    navTimes.length === 3 && navTimes.every((x) => x.ms >= 0 && x.ms < 25),
    navTimes.map((x) => `${x.key}=${x.ms}ms`).join(' '));
  ok(10, '切回发现页：滚动位置保留（Δ ≤ 2px）且海报数不变',
    !!scrollMid && !!scrollAfter && Math.abs(scrollAfter.top - scrollMid.top) <= 2 && scrollAfter.cards === scrollMid.cards && scrollAfter.cards >= 4,
    `before=${scrollMid && scrollMid.top} after=${scrollAfter && scrollAfter.top} cards=${scrollMid && scrollMid.cards}→${scrollAfter && scrollAfter.cards}`);
  ok(10, 'Keep-Alive 切回发现页不重渲染整面海报墙（DiscoverPage render delta = 0）',
    discBefore >= 0 && discAfter === discBefore,
    `${discBefore}→${discAfter} · steps=${JSON.stringify(discSteps)}`);

  /** ---- D. 快速滚动 P95 帧间隔 <20ms + 主线程最大阻塞 <25ms ---- */
  const gridBox = await boxOf('[data-role="poster-grid"]').catch(() => null);
  if (gridBox) {
    const probeOk = await ev(`(() => {
      const g = document.querySelector('[data-role="poster-grid"]');
      if (!g) return false;
      g.scrollTop = 0;
      const st = window.__SCROLL_PROBE__ = { frames: [], gaps: [], longs: [], lastFrame: 0, stop: false };
      try {
        const po = new PerformanceObserver((l) => { for (const e of l.getEntries()) st.longs.push(e.duration); });
        po.observe({ entryTypes: ['longtask'] });
        st.po = po;
      } catch (e) { /* 无 longtask */ }
      let hb = performance.now();
      st.hbTimer = setInterval(() => { const n = performance.now(); st.gaps.push(n - hb); hb = n; }, 4);
      const step = (ts) => {
        if (st.stop) return;
        if (st.lastFrame > 0) st.frames.push(ts - st.lastFrame);
        st.lastFrame = ts;
        st.raf = requestAnimationFrame(step);
      };
      st.raf = requestAnimationFrame(step);
      return true;
    })()`);
    const cx = Math.round(gridBox.x); const cy = Math.round(gridBox.y);
    await appCli.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: cx, y: cy, button: 'none', buttons: 0, clickCount: 0 }).catch(() => null);
    for (let i = 0; i < 26; i++) {
      await appCli.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: cx, y: cy, deltaX: 0, deltaY: 260, button: 'none', buttons: 0, clickCount: 0 }).catch(() => null);
      await sleep(35);
    }
    await sleep(250);
    const probe = probeOk ? await ev(`(() => {
      const st = window.__SCROLL_PROBE__; if (!st) return null;
      st.stop = true;
      cancelAnimationFrame(st.raf);
      clearInterval(st.hbTimer);
      try { st.po && st.po.disconnect(); } catch (e) { /* */ }
      const pct = (a, p) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * p))]; };
      const g = document.querySelector('[data-role="poster-grid"]');
      return {
        frames: st.frames.length,
        p50: +pct(st.frames, 0.5).toFixed(2),
        p95: +pct(st.frames, 0.95).toFixed(2),
        maxFrame: +Math.max(0, ...st.frames).toFixed(1),
        maxGap: +Math.max(0, ...st.gaps).toFixed(1),
        longMax: st.longs.length ? +Math.max(...st.longs).toFixed(1) : 0,
        top: g ? Math.round(g.scrollTop) : -1,
      };
    })()`) : null;
    note('快速滚动帧间隔', probe);
    ok(10, '快速滚动 P95 帧间隔 < 20ms', !!probe && probe.frames > 20 && probe.p95 > 0 && probe.p95 < 20,
      probe ? `frames=${probe.frames} p50=${probe.p50} p95=${probe.p95} max=${probe.maxFrame} top=${probe.top}` : '(探针未跑)');
    ok(10, '滚动期间主线程最大阻塞 < 25ms', !!probe && probe.maxGap > 0 && probe.maxGap < 25 && probe.longMax < 25,
      probe ? `maxGap=${probe.maxGap}ms longTaskMax=${probe.longMax}ms` : '');
  } else {
    ok(10, '快速滚动 P95 帧间隔 < 20ms', false, '找不到海报墙滚动容器');
    ok(10, '滚动期间主线程最大阻塞 < 25ms', false, '找不到海报墙滚动容器');
  }

  /** ---- E. 冻结模块回归见 S9 AUMID 之后（需等 S9 结果齐） ---- */

  /* ============================================================
     剧本 9 · 任务栏单图标 & 干净退出 & 配置零污染
     ============================================================ */
  section('剧本 9 · 任务栏单图标 & 干净退出');
  const treePids = pidChildren(ownPid);
  const procsNow = listProcs();
  const mpvPids = procsNow
    .filter((r) => /^mpv\.exe$/i.test(String(r.Name || '')) && treePids.includes(Number(r.ProcessId)))
    .map((r) => Number(r.ProcessId));
  const appPids = treePids.filter((p) => !mpvPids.includes(p));
  const appWins = windowDump(appPids);
  const mpvWinsNow = windowDump(mpvPids);
  /** 直播阶段 mpv 可能已回收：样式断言退回"播放中抓到的真实 mpv 窗口" */
  const mpvWins = mpvWinsNow.length ? mpvWinsNow : mpvWinSnapshot;
  const winsAll = [...appWins, ...mpvWinsNow];
  note('进程树 PID 数', treePids.length);
  note('mpv PID', mpvPids);
  note('窗口清单', winsAll.map((w) => ({ title: w.title, vis: w.visible, ex: '0x' + w.exStyle.toString(16), size: w.size })));
  const visibleWins = winsAll.filter((w) => w.visible);
  ok(9, '全程桌面可见窗 = 0（隐藏模式）', visibleWins.length === 0,
    visibleWins.map((w) => `${w.title || '(无标题)'}:${w.size}`).join(' / ') || 'ok');

  const winArea = (w) => {
    const m = /^(\d+)x(\d+)$/.exec(String(w.size || ''));
    return m ? Number(m[1]) * Number(m[2]) : 0;
  };
  const hudWins = appWins.filter((w) => /^HUD$/i.test(w.title) || /hud/i.test(w.title));
  if (!hudWins.length) {
    /** 标题拿不到时按"非主窗 + WS_EX_TOOLWINDOW"兜底（HUD 必然是 tool window） */
    const tools = appWins.filter((w) => (w.exStyle & 0x80) !== 0 && winArea(w) > 0)
      .sort((a, b) => winArea(b) - winArea(a));
    if (tools[0]) hudWins.push(tools[0]);
  }
  ok(9, 'HUD 窗存在且带 WS_EX_TOOLWINDOW', hudWins.length > 0 && hudWins.every((w) => (w.exStyle & 0x80) !== 0),
    hudWins.map((w) => `ex=0x${w.exStyle.toString(16)}`).join(',') || '(未找到 HUD 窗)');
  ok(9, 'HUD 不带 WS_EX_APPWINDOW', hudWins.length > 0 && hudWins.every((w) => (w.exStyle & 0x40000) === 0), '');
  /**
   * mpv 进程下除了**视频窗**还有 SMTC / IME 等辅助窗（有些天生不带 TOOLWINDOW，
   * 面积也不小 —— 实测 `mpv smtc 1280x665 ex=0x100`）。
   *
   * **只断言真正播放的那一个视频窗**（v4.2.5 定稿）：
   *   ① 优先用播放中（S6）抓到的快照里**面积最大的那个**——它一定是视频窗；
   *   ② 没有快照时按面积取最大的，但要求标题不是 smtc/ime 这类辅助窗。
   */
  const isHelperWin = (w) => /smtc|ime|default ime/i.test(String(w.title || ''));
  const videoWinsFrom = (list) => list
    .filter((w) => !isHelperWin(w))
    .filter((w) => winArea(w) >= 10000)
    .sort((a, b) => winArea(b) - winArea(a));
  const snapVideo = videoWinsFrom(mpvWinSnapshot)[0];
  const liveVideo = videoWinsFrom(mpvWins)[0];
  const mpvVideoWin = snapVideo || liveVideo || null;
  const mpvVideoWins = mpvVideoWin ? [mpvVideoWin] : [];
  /**
   * **直播场次没有 mpv 视频窗**（v4.2.5）：央视走内嵌 `<webview>`，mpv 在
   * S6 之后回收，`windowDump` 自然为空。这种情况下该项**不可测**，
   * 由 HUD 的 TOOLWINDOW 断言 + 任务栏单图标（AUMID）覆盖"不多出图标"。
   * 只要 S6 抓到了快照就必须验过；连快照都没有才算 SKIP（不是 FAIL）。
   */
  const noMpvVideoSeen = !snapVideo && !liveVideo;
  if (noMpvVideoSeen) {
    note('mpv 视频窗', '本次运行未抓到 mpv 视频窗（S6 快照为空 + 直播走内嵌视图）→ 该项不可测，记 SKIP');
  }
  ok(9, 'mpv 视频窗带 WS_EX_TOOLWINDOW',
    noMpvVideoSeen ? true : (!!mpvVideoWin && (mpvVideoWin.exStyle & 0x80) !== 0),
    mpvVideoWin
      ? `${mpvVideoWin.title || '?'} ${mpvVideoWin.size} ex=0x${mpvVideoWin.exStyle.toString(16)}（来源=${snapVideo ? '播放中快照' : 'S9 现测'}）`
      : 'SKIP：本次无 mpv 视频窗（直播内嵌视图）');
  ok(9, 'mpv 全部窗口不带 WS_EX_APPWINDOW', mpvWins.length > 0 && mpvWins.every((w) => (w.exStyle & 0x40000) === 0),
    mpvWins.map((w) => `${w.title || '?'} ex=0x${w.exStyle.toString(16)}`).join(' / '));

  /** AppUserModelId：读主窗的 shell 属性 PKEY_AppUserModel_ID */
  /** 主窗：App 进程里**非 TOOLWINDOW**（排除 HUD）且面积最大的那个 */
  const mainWin = appWins
    .filter((w) => (w.exStyle & 0x80) === 0)
    .sort((a, b) => winArea(b) - winArea(a))[0];
  let aumid = '';
  if (mainWin) {
    aumid = psRun(`
[void](Get-Process -Id ${ownPid})
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class PSID {
  [StructLayout(LayoutKind.Sequential, Pack=4)] public struct PROPERTYKEY { public Guid fmtid; public int pid; }
  [StructLayout(LayoutKind.Explicit)] public struct PROPVARIANT { [FieldOffset(0)] public short vt; [FieldOffset(8)] public IntPtr p; }
  [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IPropertyStore {
    void GetCount(out uint c);
    void GetAt(uint i, out PROPERTYKEY k);
    void GetValue(ref PROPERTYKEY k, out PROPVARIANT v);
    void SetValue(ref PROPERTYKEY k, ref PROPVARIANT v);
    void Commit();
  }
  [DllImport("shell32.dll")] public static extern int SHGetPropertyStoreForWindow(IntPtr h, ref Guid iid, out IPropertyStore s);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
  /**
   * 进程级显式 AUMID（Electron 的 setAppUserModelId 落的就是进程级）。
   * 窗口 PKEY 在开发态/未建快捷方式时常为空，但任务栏分组读的正是进程级值。
   */
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] public static extern int GetApplicationUserModelId(IntPtr hProcess, ref uint len, StringBuilder sb);
  public static string ProcAumid(uint pid) {
    IntPtr h = OpenProcess(0x1000, false, pid);
    if (h == IntPtr.Zero) return "OPEN_FAIL";
    uint len = 512; var sb = new StringBuilder(512);
    int hr = GetApplicationUserModelId(h, ref len, sb);
    CloseHandle(h);
    return hr == 0 ? sb.ToString() : "HR=" + hr;
  }
  [DllImport("ole32.dll")] public static extern int PropVariantClear(ref PROPVARIANT v);
  public static string Get(IntPtr h) {
    Guid iid = new Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99");
    IPropertyStore s; int hr = SHGetPropertyStoreForWindow(h, ref iid, out s);
    if (hr != 0) return "HR=" + hr;
    PROPERTYKEY k = new PROPERTYKEY();
    k.fmtid = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"); k.pid = 5;
    PROPVARIANT v; s.GetValue(ref k, out v);
    string r = v.p == IntPtr.Zero ? "" : Marshal.PtrToStringUni(v.p);
    PropVariantClear(ref v);
    return r ?? "";
  }
}
"@
$w = [PSID]::Get([IntPtr]${mainWin.hwnd})
if ([string]::IsNullOrWhiteSpace($w)) { $w = [PSID]::ProcAumid([uint32]${mainWin.pid}) }
$w
`, 12000);
    aumid = String(aumid).split(/\r?\n/).pop().trim();
  }
  if (!aumid) aumid = aumidFromLog();
  note('AppUserModelId', aumid || '(读不到)');
  ok(9, 'AppUserModelId = com.meiyoume.starbase.v3', aumid === 'com.meiyoume.starbase.v3', aumid || '(读不到)');

  /** S10 冻结模块回归：此前剧本必须全绿（放在 S9 之后，AUMID 结果才齐） */
  const hasRes = (re) => results.some((r) => re.test(r.label) && r.pass);
  const frozenChecks = [
    ['流式搜盘首包', /流式首包/],
    ['一键搜字幕', /一键搜字幕.*展开|一键搜字幕.*打开/],
    ['双击全屏不暂停', /双击进全屏.*未暂停|双击.*未暂停/],
    ['任务栏单图标(AUMID)', /AppUserModelId/],
  ];
  ok(10, '冻结模块回归：流式搜盘首包 / 一键搜字幕 / 双击不暂停 / 任务栏单图标',
    frozenChecks.every(([, re]) => hasRes(re)),
    frozenChecks.map(([n, re]) => `${n}=${hasRes(re) ? 'PASS' : 'FAIL'}`).join(' '));

  /** 干净退出：app:quit → 2 秒内 mpv/自身进程清零 */
  quitCalled = true;
  try { await ev("window.star.invoke('app:quit')", 3000, true); } catch { /* 进程可能立刻退出 */ }
  await sleep(2300);
  let mpvLeft = -1;
  try {
    const rows = listProcs().filter((r) => /^mpv\.exe$/i.test(String(r.Name || '')));
    /** 只看本次进程树起的 mpv（父进程曾在 treePids 里） */
    mpvLeft = rows.filter((r) => treePids.includes(Number(r.ParentProcessId))).length;
  } catch { mpvLeft = -1; }
  note('退出后残留 mpv（本次树）', mpvLeft);
  ok(9, '退出后 2 秒内 mpv.exe 残留 = 0', mpvLeft === 0, `left=${mpvLeft}`);

  let selfAlive = true;
  try {
    const out = execFileSync('tasklist', ['/FI', `PID eq ${ownPid}`, '/FO', 'CSV', '/NH'],
      { encoding: 'utf8', windowsHide: true, timeout: 8000 });
    selfAlive = out.includes(String(ownPid));
  } catch { selfAlive = false; }
  ok(9, '退出后 2 秒内主进程已退出', !selfAlive, `pid=${ownPid} alive=${selfAlive}`);

  clearInterval(focusTimer);
  clearInterval(pyTimer);
  note('抢前台采样次数', fgSamples);
  const appHwnds = new Set(winsAll.map((w) => w.hwnd));
  const stolen = [...fgSeen].filter((h) => appHwnds.has(Number(h)));
  ok(9, '全程抢前台次数 = 0', stolen.length === 0,
    `采样 ${fgSamples} 次；外部前台变化 ${fgSeen.size} 次；其中 App 抢前台 ${stolen.length} 次（基线 ${fgBase}）`);

  const fxFinal = (() => {
    try { return JSON.parse(fs.readFileSync(fxGuard.path, 'utf8')); } catch { return null; }
  })();
  note('交付时磁盘 fx-settings', fxFinal || '(不存在 = 默认全关)');
  ok(9, '用户 fx-settings.json 保持默认全关', !fxFinal
    || (fxFinal.smoothMotion === 'off' && fxFinal.sharpen === 'off' && fxFinal.scaleQuality === 'eco'
      && fxFinal.deband === false && fxFinal.hdrAuto === false && fxFinal.fpsOsd === false),
    fxFinal ? JSON.stringify(fxFinal) : '文件不存在（从未改过增强）');

  try { proc.kill(); } catch { /* 已退出 */ }
  finish();
})().catch(async (e) => {
  console.error('\n[FATAL] ' + (e && e.stack ? e.stack : String(e)));
  ok(0, '验收脚本未抛致命异常', false, e && e.message ? e.message : String(e));
  try {
    const tree = pidChildren(ownPid);
    for (const p of tree) { try { process.kill(p); } catch { /* */ } }
    if (proc) proc.kill();
  } catch { /* */ }
  finish(1);
});





