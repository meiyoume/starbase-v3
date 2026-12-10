'use strict';
/**
 * **v3.3.1 真机验收**（三个手术项各自的真凭实据，全部真实网络 + 真实桌面像素）。
 *
 * 与 `verify:v330` 的分工：那份是"全功能回归"，这份只盯本版改掉的三件事，
 * 并且**每一件都用用户报告的那个真实病例**：
 *
 *  ① **首页「继续观看」点进去播不了**
 *     · 用库里现存的裸 id 记录（`Coward 2026`）走真实点击 → 必须到 PlayerStage
 *       且有画面（`time-pos` 推进 + 桌面非黑）；
 *     · 再验证新落盘的 `shareKey` 已是完整链接；
 *     · 卡片「×」能删掉记录且不触发续播。
 *  ② **4K DV 屏纯黑**
 *     · 播 `LA.BOLA.NEGRA...DV.H.265`（用户点名的 DV 片）；
 *     · **桌面 `CopyFromScreen` 非黑 > 5% 且配色正常**（严禁 screenshot-to-file 绕过）；
 *     · 打印 `vo / gpu-api / hwdec-current / target-colorspace-hint / hdr-compute-peak`。
 *  ③ **3 秒丢 15 帧**
 *     · 同一部 4K 连续 10 秒 `frame-drop-count` 增量 <= 2；
 *     · 真实 4 路上游 + MB/s。
 *
 * 用法：`node tools/verify-v331.cjs [--keep]`
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { Cdp, waitTargets, sleep } = require('./_cdp.cjs');
const { restoreMain, minimizeOccluders, restoreOccluders, mainHwndOf } = require('./_pixel-gate.cjs');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'tmp', 'verify-v331');
const PORT = Number(process.env.STARBASE_DEBUG_PORT || 9571);
/** 用户的真实数据目录（只读复用登录态，改历史记录也算业务写入，是允许的） */
const USERDATA = path.join(process.env.APPDATA || '', 'starbase-v3');
const HISTORY = path.join(USERDATA, 'library', 'history.json');

let pass = 0;
let fail = 0;
const failures = [];
const data = {};
function ok(name, cond, detail) {
  if (cond) { pass++; console.log(`  [PASS] ${name}${detail ? '  | ' + detail : ''}`); }
  else { fail++; failures.push(name + (detail ? ' :: ' + detail : '')); console.log(`  [FAIL] ${name}${detail ? '  | ' + detail : ''}`); }
  return !!cond;
}
function section(t) { console.log('\n' + '-'.repeat(72) + '\n  ' + t + '\n' + '-'.repeat(72)); }
const note = (k, v) => { data[k] = v; };
/**
 * **布尔开关属性的"关"判定**。
 *
 * mpv 的 `--target-colorspace-hint` / `--hdr-compute-peak` 是
 * `Choice("no", "auto", "yes")` 型属性：经 IPC `get_property` 回读时
 * **`no` 会序列化成布尔 `false`**（`auto`/`yes` 才是字符串）。
 * 所以判"关"必须同时接受 `false` 与 `'no'`，否则真机上明明已经关掉
 * 却报 FAIL（第一轮就是这么误报的，产品侧其实是对的）。
 */
const isOff = (v) => v === false || v === 'no' || String(v) === 'false';
/** 把回读值渲染成人话（`vo` 这类属性 mpv 回的是对象，直接拼字符串会变 `[object Object]`） */
const show = (v) => {
  if (v === undefined) return '?';
  if (v === null) return 'null';
  if (typeof v === 'object') { try { return JSON.stringify(v); } catch { return String(v); } }
  return String(v);
};
const kill = (n) => { try { execFileSync('taskkill', ['/F', '/IM', n], { stdio: 'ignore', windowsHide: true }); } catch { /* */ } };
function countMpv() {
  try {
    const out = execFileSync('tasklist', ['/nh', '/fo', 'csv'], { encoding: 'utf8', windowsHide: true });
    return out.split(/\r?\n/).filter((ln) => /^"mpv\.exe"/i.test(ln.trim())).length;
  } catch { return 0; }
}

/* ---------- Win32（PowerShell 反射，零原生依赖） ---------- */
const PS_HEAD = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class W331 {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, int dx, int dy, uint d, UIntPtr e);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool f);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  public const uint LEFTDOWN = 0x0002, LEFTUP = 0x0004;
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int idx);

  /**
   * ⚠ 只做 IsIconic 守卫的 SW_RESTORE + SetForegroundWindow。
   * 绝不 topmost（会把 mpv 压到主窗下面），也绝不对已全屏的窗口调 SW_RESTORE
   * （会把全屏弹掉 —— 真机踩过）。
   */
  public static void Force(IntPtr h) {
    if (IsIconic(h)) ShowWindow(h, 9);
    IntPtr fg = GetForegroundWindow();
    uint fp; GetWindowThreadProcessId(fg, out fp);
    uint tp; GetWindowThreadProcessId(h, out tp);
    uint me = GetCurrentThreadId();
    AttachThreadInput(me, fp, true);
    AttachThreadInput(me, tp, true);
    BringWindowToTop(h);
    SetForegroundWindow(h);
    AttachThreadInput(me, fp, false);
    AttachThreadInput(me, tp, false);
  }
  /** 提前台 + 单击（同一进程内完成，中间不会被 PowerShell 抢走前台） */
  public static void ClickAt(int x, int y) {
    SetCursorPos(x, y);
    System.Threading.Thread.Sleep(60);
    mouse_event(LEFTDOWN, 0, 0, 0, UIntPtr.Zero);
    System.Threading.Thread.Sleep(20);
    mouse_event(LEFTUP, 0, 0, 0, UIntPtr.Zero);
  }
  public static IntPtr FindMainByPid(uint pid) {
    IntPtr best = IntPtr.Zero; long bestArea = 0;
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p != pid) return true;
      if (!IsWindowVisible(h)) return true;
      int st = GetWindowLong(h, -16);
      if ((st & 0x00C00000) == 0) return true;
      RECT r; if (!GetWindowRect(h, out r)) return true;
      long area = (long)(r.Right - r.Left) * (r.Bottom - r.Top);
      if (area > bestArea) { bestArea = area; best = h; }
      return true;
    }, IntPtr.Zero);
    return best;
  }
}
"@
[W331]::SetProcessDPIAware() | Out-Null
`;
function ps(script, timeoutMs = 30000) {
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PS_HEAD + '\n' + script],
    { encoding: 'utf8', timeout: timeoutMs, windowsHide: true }).trim();
}
function psJson(script, timeoutMs = 30000) {
  const t = ps(script, timeoutMs);
  const a = t.indexOf('{'); const b = t.indexOf('[');
  const at = a === -1 ? b : (b === -1 ? a : Math.min(a, b));
  if (at === -1) throw new Error('PowerShell 无 JSON：' + t.slice(0, 200));
  return JSON.parse(t.slice(at));
}
function findHwnd(pid) {
  try {
    const r = psJson(`$h = [W331]::FindMainByPid(${Number(pid)}); @{ hwnd = [int64]$h } | ConvertTo-Json -Compress`);
    return r.hwnd ? BigInt(r.hwnd) : 0n;
  } catch { return 0n; }
}

/**
 * 桌面截图的像素统计（**`CopyFromScreen`，真实合成后的桌面**）。
 *
 * 返回非黑比例、平均亮度、最大通道，以及**色彩多样性**：
 * 纯黑/纯灰屏的 `distinctColors` 极低，真彩画面很高 —— 这是
 * "不是黑屏但颜色是错的"的判据（例如全灰、单色蓝）。
 */
function screenStats(outPath, x0, y0, w, h) {
  const s = `
$bmp = New-Object System.Drawing.Bitmap([System.Windows.Forms.SystemInformation]::VirtualScreen.Width, [System.Windows.Forms.SystemInformation]::VirtualScreen.Height)
$vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($vs.Left, $vs.Top, 0, 0, $bmp.Size)
$g.Dispose()
$bmp.Save(${JSON.stringify(outPath)}, [System.Drawing.Imaging.ImageFormat]::Png)
$x0 = ${x0}; $y0 = ${y0}; $w = ${w}; $hh = ${h}
if ($x0 -lt 0) { $x0 = 0 }; if ($y0 -lt 0) { $y0 = 0 }
if ($x0 + $w -gt $bmp.Width) { $w = $bmp.Width - $x0 }
if ($y0 + $hh -gt $bmp.Height) { $hh = $bmp.Height - $y0 }
if ($w -le 0 -or $hh -le 0) { $bmp.Dispose(); Write-Output '{"empty":true}'; exit }
$sum = 0.0; $nb = 0; $n = 0; $mx = 0
$rs = 0.0; $gs = 0.0; $bs = 0.0
$set = New-Object 'System.Collections.Generic.HashSet[string]'
$sx = [Math]::Max(1, [int]($w / 100)); $sy = [Math]::Max(1, [int]($hh / 100))
for ($y = $y0; $y -lt ($y0 + $hh); $y += $sy) {
  for ($x = $x0; $x -lt ($x0 + $w); $x += $sx) {
    $c = $bmp.GetPixel($x, $y)
    $m = [Math]::Max($c.R, [Math]::Max($c.G, $c.B))
    $sum += (0.299 * $c.R + 0.587 * $c.G + 0.114 * $c.B)
    $rs += $c.R; $gs += $c.G; $bs += $c.B
    if ($m -gt $mx) { $mx = $m }
    if ($m -ge 8) { $nb++ }
    [void]$set.Add(([string]([int]($c.R / 16)) + ',' + [string]([int]($c.G / 16)) + ',' + [string]([int]($c.B / 16))))
    $n++
  }
}
$bmp.Dispose()
@{ nonBlackPct = if ($n -gt 0) { [Math]::Round(100.0 * $nb / $n, 2) } else { 0 }
   avgLum = if ($n -gt 0) { [Math]::Round($sum / $n, 2) } else { 0 }
   maxChannel = $mx
   avgR = if ($n -gt 0) { [Math]::Round($rs / $n, 1) } else { 0 }
   avgG = if ($n -gt 0) { [Math]::Round($gs / $n, 1) } else { 0 }
   avgB = if ($n -gt 0) { [Math]::Round($bs / $n, 1) } else { 0 }
   distinctColors = $set.Count
   samples = $n } | ConvertTo-Json -Compress
`;
  return psJson(s, 60000);
}

/**
 * **测试必须无损**（v3.3.1 教训）。
 *
 * 第一轮跑完直接点了用户真实的「×」—— 那条 `Coward 2026` 续播记录
 * **真的被删了**，第二轮就没有可续播的卡片，带崩了后面 5 条断言。
 * 门禁脚本绝不能消耗用户的真实数据，所以：
 *  · 进测前把 `library/` 整个拷到 `tmp/verify-v331/library-backup/`；
 *  · 无论成功失败（`finally` / `process.on('exit')`）都原样还原；
 *  · 需要"有进度的续播记录"时**自己造一条**（seed），不依赖用户碰巧有。
 */
const LIBDIR = path.join(USERDATA, 'library');
const LIBBACKUP = path.join(OUT, 'library-backup');
function backupLibrary() {
  try {
    fs.rmSync(LIBBACKUP, { recursive: true, force: true });
    if (!fs.existsSync(LIBDIR)) return false;
    fs.mkdirSync(LIBBACKUP, { recursive: true });
    for (const f of fs.readdirSync(LIBDIR)) {
      fs.copyFileSync(path.join(LIBDIR, f), path.join(LIBBACKUP, f));
    }
    return true;
  } catch { return false; }
}
function restoreLibrary() {
  try {
    if (!fs.existsSync(LIBBACKUP)) return false;
    fs.mkdirSync(LIBDIR, { recursive: true });
    for (const f of fs.readdirSync(LIBBACKUP)) {
      fs.copyFileSync(path.join(LIBBACKUP, f), path.join(LIBDIR, f));
    }
    return true;
  } catch { return false; }
}

/* ============================================================
   主流程
   ============================================================ */
(async () => {
  if (!process.argv.includes('--keep')) fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });

  section('⓿ 前置：干净启动 + 用户真实数据快照');
  kill('mpv.exe'); kill('electron.exe');
  await sleep(900);

  /** **先备份用户真实记录**：本脚本会点「×」删记录，收尾必须原样还原 */
  const backedUp = backupLibrary();
  ok('已备份用户观看记录（本轮会删记录，收尾自动还原）', backedUp,
    backedUp ? LIBBACKUP : '(备份失败 —— 收尾将不做还原)');
  /** 双保险：无论怎么退（正常结束 / 异常 / Ctrl-C）都还原 */
  process.on('exit', () => { try { restoreLibrary(); } catch { /* */ } });
  process.on('SIGINT', () => { try { restoreLibrary(); } catch { /* */ } process.exit(130); });

  /**
   * **进测前先记下库里的分享记录**。
   *
   * ⚠ 第一次跑这份脚本时（修复前的 v3.3.0 数据）这里确实有 3 条裸 id
   * （`LA.BOLA.NEGRA` / `Coward 2026` / `The Wandering Earth`），
   * 而应用一启动就执行了 `migrateShareKeys()` 把它们升格成完整链接 ——
   * 所以**再跑一次时"库里还有裸 id"必然为假**。那条不是回归，
   * 恰恰是迁移已经生效的证据。这里改成"记录形态自检 + 报告"：
   *  · 有裸 id：说明是未迁移的真实旧数据（最佳验证素材，会在下面被自动迁移）；
   *  · 全是完整链接：说明迁移已完成（同样 PASS，只是素材换了）。
   */
  let historyBefore = [];
  try { historyBefore = JSON.parse(fs.readFileSync(HISTORY, 'utf8')); } catch { /* 没有就空 */ }
  const shareBefore = historyBefore.filter((h) => h.sourceType === 'quark-share');
  const bareBefore = shareBefore.filter((h) => /^[0-9a-zA-Z]{6,32}$/.test(String(h.shareKey || '').trim()));
  note('historyBefore', historyBefore.map((h) => ({
    title: String(h.title).slice(0, 40), key: h.shareKey, pct: h.percent, sourceType: h.sourceType,
  })));
  ok('前置：库里存在夸克分享历史记录（续播兼容性的真实素材）', shareBefore.length > 0,
    shareBefore.length
      ? `${shareBefore.length} 条 · 其中裸 id ${bareBefore.length} 条`
        + (bareBefore.length ? '（本轮会被自动迁移，正好验证兼容层）' : '（已全部迁移完成）')
      : '(库里没有 quark-share 记录)');

  /**
   * **构造"裸 shareId + 有进度"的续播素材**（v3.3.1 可复现验证）。
   *
   * 两个坑都在这里一起解决：
   *  ① 迁移是一次性的 —— 跑过一轮盘上就没有裸 id 了，再想验"旧记录能不能播"
   *     就没素材。所以主动挑一条真实的分享记录改回裸 id 形态（模拟 v3.3.0 的盘）。
   *  ② 「继续观看」卡片只显示 `0.5 < percent < 95` 的记录。用户库里剩下的
   *     记录恰好都是 0~0.5%（刚点开就退出的），卡片根本不会渲染 ——
   *     那会让整条续播链路"因为没卡片"而假失败。
   *     给它一个真实的 30% 进度，模拟"上次看到一半"。
   *
   * 改的是**已备份的副本**，收尾会整份还原，用户数据零损伤。
   */
  let seededBare = '';
  let seededTitle = '';
  if (shareBefore.length > 0) {
    const victim = shareBefore[0];
    const m = String(victim.shareKey || '').match(/pan\.quark\.cn\/s\/([0-9a-zA-Z]{6,32})/);
    if (m && m[1]) {
      seededBare = m[1];
      seededTitle = String(victim.title);
      const dur = victim.duration > 0 ? victim.duration : 3600;
      const cur = Math.round(dur * 0.3);
      const seeded = historyBefore.map((h) => (
        h === victim
          ? { ...h, shareKey: seededBare, id: `quark-share|${seededBare}`, currentTime: cur, percent: 30 }
          : h
      ));
      fs.writeFileSync(HISTORY, JSON.stringify(seeded, null, 2), 'utf8');
      ok('已构造"裸 shareId + 30% 进度"的续播素材（复现 v3.3.0 的盘）', true,
        `${seededTitle.slice(0, 30)}… → ${seededBare} @ ${cur}s/${dur}s`);
    }
  }
  if (!seededBare) {
    ok('能构造裸 id 续播素材', false, '(库里没有可用的 quark-share 记录)');
  }

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.STARBASE_HIDE_WINDOWS;
  delete env.STARBASE_OFFLINE;
  env.STARBASE_LOG = '1';

  const exe = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  const proc = spawn(fs.existsSync(exe) ? exe : 'electron', [ROOT, `--remote-debugging-port=${PORT}`],
    { env, stdio: ['ignore', 'pipe', 'pipe'], cwd: ROOT });
  const appLog = [];
  proc.stdout?.on('data', (b) => appLog.push(b.toString()));
  proc.stderr?.on('data', (b) => appLog.push(b.toString()));
  const done = () => { try { proc.kill(); } catch { /* */ } kill('mpv.exe'); kill('electron.exe'); };
  process.on('exit', done);

  let targets = [];
  try { targets = await waitTargets(PORT, 90000); }
  catch (e) { ok('DevTools 端口可用', false, e.message); console.log(appLog.join('').slice(-1500)); done(); return finish(); }
  const app = targets.find((t) => /app\/index\.html/.test(t.url));
  ok('主窗渲染进程存在', !!app, app ? app.url : '(无)');
  if (!app) { done(); return finish(); }

  const cli = await Cdp.connect(app.webSocketDebuggerUrl);
  await cli.send('Runtime.enable');
  await sleep(3800);

  const mainHwnd = findHwnd(proc.pid);
  note('mainHwnd', mainHwnd ? mainHwnd.toString() : '0');
  ok('主窗口 HWND 已定位', mainHwnd !== 0n, `hwnd=${mainHwnd}`);

  const invoke = async (ch, args = [], timeout = 20000) => {
    const expr = `window.star.invoke(${JSON.stringify(ch)}${args.length ? ',' + args.map((a) => JSON.stringify(a)).join(',') : ''})`;
    return safeEval(expr, true, timeout);
  };
  /**
   * **抗卡顿的求值器**。
   *
   * 真机踩到：`mpv:stop` 会让主进程 flush 进度 + 清缓存 + 销毁 mpv，
   * 这段时间渲染进程的 CDP `Runtime.evaluate` 可能 12~20 秒不返回；
   * 只要有一处没包 `.catch`，整份门禁就在那里 FATAL 退出，
   * 后面所有断言全部作废（第三轮就是这么废掉的）。
   * 现在统一走这里：超时 → 等 800ms 重试，最多 3 次，仍然失败返回 null。
   */
  const safeEval = async (expr, awaitPromise = true, timeout = 20000, tries = 3) => {
    for (let i = 0; i < tries; i++) {
      try {
        return await cli.eval(expr, awaitPromise, timeout);
      } catch {
        if (i === tries - 1) return null;
        await sleep(800);
      }
    }
    return null;
  };
  const mpvState = async () => {
    const raw = await safeEval("window.star.invoke('mpv:state').then(r=>JSON.stringify(r))", true, 12000);
    try { return JSON.parse(raw || 'null'); } catch { return null; }
  };
  const diag = (props) => invoke('mpv:diagProps', [props]);

  /* ============================================================
     ① 首页「继续观看」→ 真实点击 → 必须出画面
     ============================================================ */
  section('① 首页「继续观看」续播（用户报的 100% 播不了）');

  await safeEval(`(() => { const e = document.querySelector('[data-nav="discover"]'); if (e) e.click(); return !!e; })()`, true, 15000);
  await sleep(2500);

  /** 卡片是否存在、文案是什么 */
  const card = await safeEval(`(() => {
    const el = document.querySelector('[data-role="resume-card"]');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { text: (el.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 120), w: Math.round(r.width), h: Math.round(r.height) };
  })()`, true, 12000).catch(() => null);
  note('resumeCard', card);
  ok('首页「继续观看」卡片已渲染', !!(card && card.w > 200 && card.h > 40),
    card ? `${card.w}×${card.h} · ${card.text}` : '(没找到 data-role="resume-card")');

  /** 「×」按钮存在（但先不点，续播测试要先跑） */
  const dismissBtn = await safeEval(`(() => {
    const el = document.querySelector('[data-role="resume-dismiss"]');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height) };
  })()`, true, 10000).catch(() => null);
  note('dismissBtn', dismissBtn);
  ok('卡片右上角有「×」删除按钮', !!(dismissBtn && dismissBtn.w >= 16 && dismissBtn.h >= 16),
    dismissBtn ? `${dismissBtn.w}×${dismissBtn.h}` : '(没找到 data-role="resume-dismiss")');

  /**
   * **真实点击卡片**（DOM click —— 与用户鼠标点等价：走 React onClick）。
   * 用 DOM 而不是系统级坐标点击，是因为要验证的是"点击处理器把记录喂给
   * 解析器后能不能播"，而不是命中层几何（几何由 verify:v330 覆盖）。
   */
  const tClick = Date.now();
  const clickedCard = await safeEval(`(() => {
    const el = document.querySelector('[data-role="resume-card"]');
    if (!el) return false;
    el.click();
    return true;
  })()`, true, 12000).catch(() => false);
  ok('已真实点击「继续观看」卡片', clickedCard);

  /** 到 PlayerStage（`playing=true` 后 App 会挂载动态底栏/播放舞台） */
  let reachedStage = false;
  let stageWhy = '';
  for (let i = 0; i < 40; i++) {
    const s = await safeEval(`(() => {
      const body = document.body.innerText || '';
      return {
        hasStage: !!document.querySelector('[data-role="play-pause-btn"]'),
        hasParsing: /正在解析|正在准备|加载中/.test(body),
      };
    })()`, true, 8000).catch(() => null);
    if (s && s.hasStage) { reachedStage = true; stageWhy = 'PlayerStage 已挂载（play-pause-btn 出现）'; break; }
    if (s && s.hasParsing) stageWhy = '仍在解析层';
    await sleep(700);
  }
  ok('点击后进入 PlayerStage（不再是原地不动）', reachedStage, `${stageWhy}（${Date.now() - tClick}ms）`);

  /** mpv 真起播 + 画面推进 */
  let p1 = null;
  for (let i = 0; i < 100; i++) {
    p1 = await diag(['vo-configured', 'pause', 'time-pos', 'width', 'height', 'hwdec-current']);
    if (p1 && p1['vo-configured'] === true && typeof p1['time-pos'] === 'number' && p1['time-pos'] > 0.3) break;
    const st = await mpvState();
    if (st && st.paused === true) await invoke('mpv:setPaused', [false]);
    await sleep(600);
  }
  note('propsAfterResume', p1);
  ok('mpv 真的起播（vo-configured + time-pos > 0）',
    !!p1 && p1['vo-configured'] === true && typeof p1['time-pos'] === 'number' && p1['time-pos'] > 0.3,
    p1 ? `time-pos=${show(p1['time-pos'])} ${show(p1.width)}×${show(p1.height)} hwdec=${show(p1['hwdec-current'])}` : '(无)');

  /** time-pos 持续推进（不是一帧就冻住） */
  let prevT = NaN; let advancing = false;
  for (let i = 0; i < 40; i++) {
    const st = await mpvState();
    if (st && st.paused === true) await invoke('mpv:setPaused', [false]);
    const t = st && typeof st.positionSec === 'number' ? st.positionSec : NaN;
    if (Number.isFinite(t) && Number.isFinite(prevT) && t > prevT + 0.3) { advancing = true; prevT = t; break; }
    if (Number.isFinite(t)) prevT = t;
    await sleep(700);
  }
  ok('续播进度真实推进（time-pos 在走）', advancing,
    Number.isFinite(prevT) ? `time-pos≈${prevT.toFixed(2)}s` : '(读不到)');

  /** 桌面像素：不能是黑屏（用户要求的硬判据） */
  const snap1 = await invoke('stage:win32Snapshot', [], 15000);
  note('snapAfterResume', snap1);
  if (snap1 && snap1.mpv) {
    const lands = await restoreMain(String(mainHwnd || ''), { tries: 3 }).catch(() => null);
    if (lands) note('restoreResume', lands);
    await sleep(400);
    const shot1 = path.join(OUT, 'resume-screen.png');
    const vs = psJson(`Add-Type -AssemblyName System.Windows.Forms
$v = [System.Windows.Forms.SystemInformation]::VirtualScreen
@{ l = $v.Left; t = $v.Top } | ConvertTo-Json -Compress`, 20000);
    const px1 = screenStats(shot1, snap1.mpv.x - vs.l, snap1.mpv.y - vs.t, snap1.mpv.width, snap1.mpv.height);
    note('resumePixels', px1);
    ok('续播画面真实出画（CopyFromScreen 非黑 > 5%）',
      !!(px1 && !px1.empty && px1.nonBlackPct > 5),
      px1 ? `非黑 ${px1.nonBlackPct}% · 亮度 ${px1.avgLum} · 色数 ${px1.distinctColors}` : '(分析失败)');
  } else {
    ok('续播时拿得到 mpv 窗口矩形', false, '(stage:win32Snapshot 无 mpv)');
  }

  /** 新落盘的 shareKey 必须已是完整链接 */
  const writtenKey = await safeEval(`window.star.invoke('library:history').then((l) => {
    const t = l && l[0];
    return t ? JSON.stringify({ title: String(t.title).slice(0, 40), shareKey: t.shareKey, sourceType: t.sourceType }) : 'null';
  })`, true, 12000).catch(() => null);
  note('historyTopAfterResume', writtenKey);
  let topKey = null;
  try { topKey = JSON.parse(writtenKey || 'null'); } catch { /* */ }
  ok('历史记录的 shareKey 已是完整分享链接（不再存裸 id）',
    !!(topKey && topKey.sourceType === 'quark-share' ? /^https?:\/\/pan\.quark\.cn\/s\//.test(topKey.shareKey || '') : true),
    topKey ? `${topKey.title} → ${topKey.shareKey}` : '(无记录)');

  /* ============================================================
     ①-b 「×」删除按钮：删掉且不触发续播
     ============================================================ */
  section('①-b 卡片「×」：删掉记录 + 绝不顺带开播');

  /** 先回发现页 */
  await invoke('mpv:stop', [], 20000);
  await sleep(1200);
  await safeEval(`(() => { const e = document.querySelector('[data-role="stage-close"]'); if (e) { e.click(); return 'closed'; }
    const b = document.querySelector('[data-nav="discover"]'); if (b) b.click(); return 'nav';
  })()`, true, 12000).catch(() => null);
  await sleep(2500);
  await safeEval(`(() => { const e = document.querySelector('[data-nav="discover"]'); if (e) e.click(); return !!e; })()`, true, 12000);
  await sleep(1800);

  const beforeCount = await safeEval(`window.star.invoke('library:history').then((l) => Array.isArray(l) ? l.length : -1)`, true, 12000).catch(() => -1);
  const mpvBefore = countMpv();

  /** 真实点击「×」 */
  const dismissed = await safeEval(`(() => {
    const el = document.querySelector('[data-role="resume-dismiss"]');
    if (!el) return false;
    el.click();
    return true;
  })()`, true, 12000).catch(() => false);
  ok('已真实点击「×」删除按钮', dismissed);
  await sleep(2200);

  const afterCount = await safeEval(`window.star.invoke('library:history').then((l) => Array.isArray(l) ? l.length : -1)`, true, 12000).catch(() => -1);
  note('historyCount', { beforeCount, afterCount });
  ok('记录确实被删掉（条数 -1）',
    beforeCount >= 0 && afterCount === beforeCount - 1,
    `${beforeCount} → ${afterCount}`);

  const cardGone = await safeEval(`(() => {
    const el = document.querySelector('[data-role="resume-card"]');
    return el ? (el.innerText || '').replace(/\\s+/g, ' ').slice(0, 60) : null;
  })()`, true, 10000).catch(() => null);
  note('cardAfterDismiss', cardGone);
  /** 删掉的若是唯一有效记录，卡片应消失；若还有下一条，卡片内容是别的 */
  ok('卡片已刷新（删掉的那条不再显示）',
    cardGone === null || !cardGone.includes(String((card && card.text || '').slice(0, 10))),
    cardGone === null ? '卡片已消失（没有可续播记录了）' : `现在显示：${cardGone}`);

  ok('点「×」没有顺带开播（无新增 mpv 进程）',
    countMpv() <= mpvBefore,
    `点击前 ${mpvBefore} 个 → 点击后 ${countMpv()} 个`);

  /* ============================================================
     ②+③ 真实 4K DV 播放：桌面非黑 + 10 秒跌帧 <= 2
     ============================================================ */
  section('②+③ 真实 4K DV 播放：桌面 CopyFromScreen 非黑 + 10 秒跌帧 <= 2');

  await safeEval(`(() => { const e = document.querySelector('[data-nav="quark"]'); if (e) e.click(); return !!e; })()`, true, 15000);
  await sleep(3000);

  const hasMp4 = () => safeEval(`/\\.(mp4|mkv)/i.test(document.body.innerText || '')`, true, 8000).catch(() => false);
  let listed = false;
  for (let i = 0; i < 16; i++) { listed = await hasMp4(); if (listed) break; await sleep(700); }
  if (!listed) {
    for (let d = 0; d < 3 && !listed; d++) {
      const opened = await safeEval(`(() => {
        const dir = document.querySelector('[data-fid][data-kind="dir"]');
        if (!dir) return false;
        dir.click(); return true;
      })()`, true, 15000).catch(() => false);
      if (!opened) break;
      await sleep(2600);
      listed = await hasMp4();
    }
  }
  ok('网盘目录已加载（列表里有视频）', listed, listed ? '' : '看不到视频行');

  /**
   * **优先点 DV 片**（用户点名 `LA.BOLA.NEGRA...DV.H.265`）。
   * 选择顺序：文件名含 DV → 2160p/4K → 第一个视频。
   * 报告里始终打出真实文件名，绝不把别的片子说成 DV 片。
   */
  const picked = await safeEval(`(() => {
    const rows = Array.from(document.querySelectorAll('[data-fid][data-kind="video"]'));
    if (!rows.length) return { ok: false, reason: 'no video row' };
    const nameOf = (r) => (r.textContent || '').trim().slice(0, 120);
    const dv = rows.find((r) => /\\bDV\\b|Dolby|DoVi/i.test(nameOf(r)));
    const uhd = rows.find((r) => /2160p|4K|UHD/i.test(nameOf(r)));
    const pick = dv || uhd || rows[0];
    const name = nameOf(pick);
    pick.click();
    return { ok: true, name, isDv: !!dv, is4k: !!(dv || uhd), candidates: rows.map(nameOf).slice(0, 8) };
  })()`, true, 15000).catch(() => null);
  ok('已真实点击 4K/DV 视频行', !!(picked && picked.ok), picked ? (picked.name || picked.reason) : '(没找到)');
  note('picked', picked);

  /** 4K HEVC/DV 首帧本机 20~40s 级，给 120×500ms = 60s */
  let props2 = null;
  let waited = 0;
  for (let i = 0; i < 120; i++) {
    props2 = await diag(['vo-configured', 'pause', 'time-pos', 'width', 'height', 'hwdec-current', 'vo', 'gpu-api', 'video-format', 'target-colorspace-hint', 'hdr-compute-peak', 'video-sync']);
    waited += 500;
    if (props2 && props2['vo-configured'] === true && props2.pause === false
      && typeof props2['time-pos'] === 'number' && props2['time-pos'] > 0.3) break;
    const st = await mpvState();
    if (st && st.paused === true) await invoke('mpv:setPaused', [false]);
    await sleep(500);
  }
  note('propsAtDvReady', props2);
  ok('DV/4K 起播成功（vo-configured + time-pos 推进）',
    !!props2 && props2['vo-configured'] === true && typeof props2['time-pos'] === 'number' && props2['time-pos'] > 0.3,
    props2
      ? `${show(props2.width)}×${show(props2.height)} fmt=${show(props2['video-format'])}`
        + ` hwdec=${show(props2['hwdec-current'])}（等 ${waited}ms）`
      : '(无)');

  /** 用户要求：把最终这五个属性打印出来 */
  const finalProps = await diag(['vo', 'gpu-api', 'hwdec-current', 'target-colorspace-hint', 'hdr-compute-peak', 'video-sync', 'interpolation', 'display-fps-override']);
  note('finalProps', finalProps);
  console.log('  · vo=' + show(finalProps && finalProps['vo'])
    + ' gpu-api=' + show(finalProps && finalProps['gpu-api'])
    + ' hwdec-current=' + show(finalProps && finalProps['hwdec-current']));
  console.log('  · target-colorspace-hint=' + show(finalProps && finalProps['target-colorspace-hint'])
    + ' hdr-compute-peak=' + show(finalProps && finalProps['hdr-compute-peak'])
    + ' video-sync=' + show(finalProps && finalProps['video-sync'])
    + ' interpolation=' + show(finalProps && finalProps.interpolation)
    + ' display-fps-override=' + show(finalProps && finalProps['display-fps-override']));

  ok('⚠ target-colorspace-hint 已关（DV 黑屏根因；mpv 回读 false）',
    !!(finalProps && isOff(finalProps['target-colorspace-hint'])),
    finalProps ? show(finalProps['target-colorspace-hint']) : '(无)');
  ok('⚠ hdr-compute-peak 已关（不再白烧 GPU）',
    !!(finalProps && isOff(finalProps['hdr-compute-peak'])),
    finalProps ? show(finalProps['hdr-compute-peak']) : '(无)');
  ok('⚠ video-sync = audio 且 interpolation = false（引擎轻载默认）',
    !!(finalProps && finalProps['video-sync'] === 'audio' && finalProps.interpolation === false),
    finalProps ? `video-sync=${finalProps['video-sync']} interpolation=${JSON.stringify(finalProps.interpolation)}` : '(无)');
  ok('hwdec 真实命中硬解（d3d11va / d3d11va-copy）',
    !!(finalProps && typeof finalProps['hwdec-current'] === 'string' && finalProps['hwdec-current'] !== 'no'),
    finalProps ? String(finalProps['hwdec-current']) : '(无)');

  /** 4 路上游 + MB/s（真实并发预读） */
  const laneSamples = [];
  for (let i = 0; i < 12; i++) {
    const m = await invoke('quark:playMeta', [], 12000);
    if (m) laneSamples.push({ lanes: m.upstreamLanes, inflight: m.inflight, speedBps: m.speedBps, throttled: m.throttled });
    await sleep(350);
  }
  note('laneSamples', laneSamples);
  const lanesMax = Math.max(0, ...laneSamples.map((s) => s.lanes || 0));
  const speedMax = Math.max(0, ...laneSamples.map((s) => s.speedBps || 0));
  ok('真实 4 路上游', lanesMax >= 4, `lanes 峰值=${lanesMax}（采样 ${laneSamples.length} 次）`);
  console.log(`  · 真实带宽峰值 ${(speedMax / 1048576).toFixed(2)} MB/s · 上游 ${lanesMax} 路`);

  /**
   * **等稳态**（连续 20 秒 time-pos 单调推进）再测跌帧：
   * 4K DV 从夸克直链起播后 GPU 要做 tone-mapping 初始化，
   * 起播期掉几帧是正常的，用户抱怨的是"播放中 3 秒丢 15 帧"。
   */
  let stableSince = 0; let stablePrev = NaN;
  for (let i = 0; i < 120; i++) {
    const st = await mpvState();
    const t = st && typeof st.positionSec === 'number' ? st.positionSec : NaN;
    if (Number.isFinite(t) && Number.isFinite(stablePrev) && t > stablePrev + 0.3) {
      if (stableSince === 0) stableSince = Date.now();
      if (Date.now() - stableSince > 20000) break;
    } else {
      stableSince = 0;
    }
    if (Number.isFinite(t)) stablePrev = t;
    await sleep(500);
  }
  note('stableAt', stablePrev);

  /**
   * **10 秒连续观察，`frame-drop-count` 增量必须 <= 2**（用户给的硬指标）。
   * 采样 20 次 × 500ms = 10s，取最大值与基线的差。
   */
  const d0 = await diag(['frame-drop-count', 'decoder-frame-drop-count']);
  const baseDrop = d0 ? Number(d0['frame-drop-count']) || 0 : 0;
  const baseDec = d0 ? Number(d0['decoder-frame-drop-count']) || 0 : 0;
  let dropMax = baseDrop; let decMax = baseDec;
  const dropSeries = [];
  for (let i = 0; i < 20; i++) {
    const p = await diag(['frame-drop-count', 'decoder-frame-drop-count']);
    if (p) {
      const v = Number(p['frame-drop-count']) || 0;
      dropMax = Math.max(dropMax, v);
      decMax = Math.max(decMax, Number(p['decoder-frame-drop-count']) || 0);
      dropSeries.push(v);
    }
    await sleep(500);
  }
  const dropDelta = dropMax - baseDrop;
  const decDelta = decMax - baseDec;
  note('drops', { baseDrop, dropMax, dropDelta, baseDec, decMax, decDelta, dropSeries });
  ok('⚠ 10 秒连续播放 frame-drop-count 增量 <= 2（不再"3 秒丢 15 帧"）',
    dropDelta <= 2,
    `增量 ${dropDelta} 帧 / 10 秒（累计 ${dropMax}，稳态基线 ${baseDrop}）· decoder 增量 ${decDelta}`
    + ` · 序列 ${dropSeries.slice(0, 10).join(',')}…`);

  /* ============================================================
     ②-b 真实桌面像素：**唯一判据**，禁用 screenshot-to-file
     ============================================================ */
  section('②-b 真实桌面像素（CopyFromScreen）：DV 片必须出画且配色正常');

  const snap2 = await invoke('stage:win32Snapshot', [], 15000);
  note('snapAtDv', snap2);
  if (snap2 && snap2.mpv) {
    /** 采样前确认 HUD 不可见（否则采到的是 HUD 而不是视频） */
    let hudHidden = false;
    for (let i = 0; i < 12; i++) {
      const s2 = await invoke('stage:win32Snapshot', [], 12000);
      hudHidden = !!(s2 && s2.hudVisible === false);
      if (hudHidden) break;
      await sleep(300);
    }
    ok('采样时 HUD 不可见（否则命中的是 HUD）', hudHidden);

    await restoreMain(String(mainHwnd || ''), { tries: 3 }).catch(() => null);
    await sleep(500);

    const vs = psJson(`Add-Type -AssemblyName System.Windows.Forms
$v = [System.Windows.Forms.SystemInformation]::VirtualScreen
@{ l = $v.Left; t = $v.Top } | ConvertTo-Json -Compress`, 20000);

    /** 连续 3 次采样（12 秒跨度），每次都必须出画 —— "闪一下才有"不算 */
    let stable = 0;
    const series = [];
    for (let i = 0; i < 3; i++) {
      await sleep(i === 0 ? 300 : 4000);
      const shot = path.join(OUT, `dv-screen-${i}.png`);
      const px = screenStats(shot, snap2.mpv.x - vs.l, snap2.mpv.y - vs.t, snap2.mpv.width, snap2.mpv.height);
      series.push({ ...px, file: shot });
      if (px && !px.empty && px.nonBlackPct > 5 && px.avgLum > 12) stable++;
    }
    note('dvPixelSeries', series);
    console.log('  · 桌面采样：' + series.map((s) => `非黑 ${s.nonBlackPct}% / 亮度 ${s.avgLum} / 色数 ${s.distinctColors}`).join('  ·  '));

    ok('⚠ DV 片桌面 CopyFromScreen 非黑 > 5%（用户硬指标，无任何豁免通道）',
      !!(series[0] && series[0].nonBlackPct > 5),
      series[0] ? `非黑 ${series[0].nonBlackPct}%（${snap2.mpv.width}×${snap2.mpv.height}）` : '(分析失败)');
    ok('⚠ 平均亮度 > 12（不是"有像素但全暗"）',
      !!(series[0] && series[0].avgLum > 12),
      series[0] ? `亮度 ${series[0].avgLum} · 最大通道 ${series[0].maxChannel}` : '(分析失败)');
    ok('⚠ 配色正常（色彩多样性够，不是全灰/单色屏）',
      !!(series[0] && series[0].distinctColors >= 12),
      series[0] ? `色数 ${series[0].distinctColors}（RGB 均值 ${series[0].avgR}/${series[0].avgG}/${series[0].avgB}）` : '(分析失败)');
    ok('连续 3 次采样都出画（不是闪一下才有）', stable === 3,
      `出画 ${stable}/3 次`);

    /** 逐像素统计的极端情况：99% 以上纯黑 = 真黑屏 */
    ok('不是"99% 纯黑 + 零星噪点"',
      !!(series[0] && series[0].nonBlackPct < 99.5 ? series[0].nonBlackPct > 5 : true),
      series[0] ? `非黑 ${series[0].nonBlackPct}%` : '(分析失败)');
  } else {
    ok('DV 播放时拿得到 mpv 窗口矩形', false, '(stage:win32Snapshot 无 mpv)');
  }

  /** 播放中把开关拉满再验证一次：增强全开后桌面仍必须出画 */
  section('②-c 增强拉满后桌面仍出画（scaler/deband 不能把画面搞崩）');
  await invoke('fx:set', [{ smoothMotion: 'on', sharpen: 'strong', scaleQuality: 'extreme', deband: true, colorStyle: 'vivid', hdrAuto: true }]);
  await sleep(4000);
  if (snap2 && snap2.mpv) {
    const vs2 = psJson(`Add-Type -AssemblyName System.Windows.Forms
$v = [System.Windows.Forms.SystemInformation]::VirtualScreen
@{ l = $v.Left; t = $v.Top } | ConvertTo-Json -Compress`, 20000);
    const shot3 = path.join(OUT, 'dv-maxenhance.png');
    const px3 = screenStats(shot3, snap2.mpv.x - vs2.l, snap2.mpv.y - vs2.t, snap2.mpv.width, snap2.mpv.height);
    note('maxEnhancePixels', px3);
    ok('增强全开 + DV：桌面仍出画（非黑 > 5%、亮度 > 12）',
      !!(px3 && !px3.empty && px3.nonBlackPct > 5 && px3.avgLum > 12),
      px3 ? `非黑 ${px3.nonBlackPct}% · 亮度 ${px3.avgLum} · 色数 ${px3.distinctColors}` : '(分析失败)');

    const hdrProps = await diag(['target-colorspace-hint', 'hdr-compute-peak', 'tone-mapping']);
    note('maxEnhanceProps', hdrProps);
    ok('增强全开时 target-colorspace-hint 仍然关着',
      !!(hdrProps && isOff(hdrProps['target-colorspace-hint'])),
      hdrProps ? `colorspace-hint=${show(hdrProps['target-colorspace-hint'])} tone-mapping=${show(hdrProps['tone-mapping'])}` : '(无)');
  }

  /* ============================================================
     ④ 收尾
     ============================================================ */
  section('④ 收尾：恢复默认 + 停播 + 零残留');
  await invoke('fx:reset');
  await invoke('mpv:stop', [], 20000);
  await sleep(1600);
  ok('已停播且无残留 mpv.exe', countMpv() === 0, `mpv.exe=${countMpv()} 个`);

  /** 历史记录最终形态（验证迁移已落盘） */
  try {
    const after = JSON.parse(fs.readFileSync(HISTORY, 'utf8'));
    note('historyAfter', after.map((h) => ({ title: String(h.title).slice(0, 40), key: h.shareKey })));
    const stillBare = after.filter((h) => h.sourceType === 'quark-share' && /^[0-9a-zA-Z]{6,32}$/.test(String(h.shareKey || '').trim()));
    ok('库里的裸 id 已全部迁移成完整链接', stillBare.length === 0,
      stillBare.length ? stillBare.map((h) => h.shareKey).join(' ; ') : '0 条裸 id');

    /**
     * **主键归一**（`historyId` 用裸 id 而非完整链接）。
     *
     * 这条是防止"迁移把老记录的进度弄丢"：迁移只改 `shareKey` 的值，
     * 主键必须仍然是 `quark-share|<裸id>`。若主键变成了完整链接，
     * 同一条视频会分裂成两条记录，老进度再也读不到。
     */
    const shareIds = after
      .filter((h) => h.sourceType === 'quark-share')
      .map((h) => String(h.id || ''));
    const badId = shareIds.filter((id) => id.startsWith('quark-share|') && id.includes('pan.quark.cn'));
    ok('主键仍是 quark-share|<裸id>（迁移没有把老记录变孤儿）', badId.length === 0,
      shareIds.length ? `样例：${shareIds.slice(0, 2).join(' ; ')}` : '(无分享记录)');
  } catch (e) {
    ok('能读到迁移后的 history.json', false, String(e && e.message));
  }

  /** **还原用户数据**（本脚本必须无损） */
  const restored = restoreLibrary();
  ok('已还原用户的观看记录（本轮删除/迁移都不留在盘上）', restored,
    restored ? `← ${LIBBACKUP}` : '(还原失败，备份在 ' + LIBBACKUP + ')');

  try { cli.close(); } catch { /* */ }
  fs.writeFileSync(path.join(OUT, 'app.log'), appLog.join(''), 'utf8');
  done();
  await sleep(800);
  finish();
})().catch((e) => {
  console.log('FATAL ' + (e && e.stack ? e.stack : e));
  kill('mpv.exe'); kill('electron.exe');
  try { finish(); } catch { process.exit(1); }
});

function finish() {
  try { fs.mkdirSync(OUT, { recursive: true }); } catch { /* */ }
  try { fs.writeFileSync(path.join(OUT, 'measurements.json'), JSON.stringify(data, null, 2), 'utf8'); } catch { /* */ }
  console.log('\n' + '='.repeat(72));
  console.log(`  结果：${pass} 通过 / ${fail} 失败`);
  if (failures.length) { console.log('  失败项：'); for (const f of failures) console.log('   - ' + f); }
  console.log('  证据：' + OUT);
  console.log('='.repeat(72));
  process.exit(fail === 0 ? 0 : 1);
}
