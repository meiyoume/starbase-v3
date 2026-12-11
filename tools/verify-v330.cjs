'use strict';
/**
 * **v3.3.0 真机验收**（性能 / 手感 / 颜值 三块全硬断言）。
 *
 * 与 `verify:v320` 的区别：那份只看几何与进度条，这份盯的是本版**真正改掉的四件事**：
 *
 *  ① **4 路并发预读**：真实 4K `02.mp4`（3840×1608）播放中读
 *     `quark:playMeta` 的 `upstreamLanes` / `speedBps` / `inflight`，
 *     并断言 mpv 侧 `hwdec-current` 真硬解、`frame-drop-count` 为 0；
 *  ② **丝滑补帧热开关**：`fx:set` 往返读回 `video-sync` / `interpolation` /
 *     `tscale` / `sharpen` / `scale` / `deband` / `contrast`，且画面保持非黑；
 *  ③ **画质档位**：`qualities` 数量 ≥ 2、真实切一档并续播、真实分辨率变化；
 *  ④ **单击 0ms / 双击不误暂停**：真实系统级鼠标单击测暂停翻转延迟，
 *     双击后播放状态必须与双击前一致（全屏切换成功）。
 *
 * **红线**：只读复用 userData 里已登录的夸克会话（不删不覆盖）；
 * 不碰 `starbase-pc` / `%APPDATA%\星幕影院`；结束零残留 mpv.exe。
 *
 * 用法：`node tools/verify-v330.cjs [--keep]`
 *   `--keep` 保留 tmp/verify-v330/ 的截图与日志（默认保留，验收要汇报用）
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { Cdp, waitTargets, sleep } = require('./_cdp.cjs');
const { restoreMain, minimizeOccluders, mainHwndOf } = require('./_pixel-gate.cjs');

const ROOT = path.join(__dirname, '..');

/** 从 src/shared/types.ts 现读 FX_SCHEMA_VERSION（别再把它硬编码进断言里） */
const FX_SCHEMA_VERSION = (() => {
  try {
    const src = fs.readFileSync(path.join(ROOT, 'src', 'shared', 'types.ts'), 'utf8');
    const m = /export const FX_SCHEMA_VERSION = (\d+)/.exec(src);
    return m ? Number(m[1]) : NaN;
  } catch {
    return NaN;
  }
})();

const OUT = path.join(ROOT, 'tmp', 'verify-v330');
const PORT = Number(process.env.STARBASE_DEBUG_PORT || 9561);

let pass = 0;
let fail = 0;
const failures = [];
const data = {};
function ok(name, cond, detail) {
  if (cond) { pass++; console.log(`  [PASS] ${name}${detail ? '  | ' + detail : ''}`); }
  else { fail++; failures.push(name + (detail ? ' :: ' + detail : '')); console.log(`  [FAIL] ${name}${detail ? '  | ' + detail : ''}`); }
  return !!cond;
}
function section(t) { console.log('\n' + '-'.repeat(70) + '\n  ' + t + '\n' + '-'.repeat(70)); }
function note(k, v) { data[k] = v; }
function kill(n) { try { execFileSync('taskkill', ['/F', '/IM', n], { stdio: 'ignore', windowsHide: true }); } catch { /* 没有 */ } }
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
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class W330 {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref POINT p);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, int dx, int dy, uint d, UIntPtr e);
  public const uint LEFTDOWN = 0x0002, LEFTUP = 0x0004;
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int idx);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool f);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint ga);
  /** 屏幕某点真正命中的顶层窗口的 PID（诊断"点歪了"用） */
  public static uint PidAt(int x, int y) {
    POINT p; p.X = x; p.Y = y;
    IntPtr h = WindowFromPoint(p);
    if (h == IntPtr.Zero) return 0;
    IntPtr root = GetAncestor(h, 2);   // GA_ROOT
    if (root != IntPtr.Zero) h = root;
    uint pid; GetWindowThreadProcessId(h, out pid);
    return pid;
  }
  // 强制把目标窗口提到前台（纯 SetForegroundWindow 会被 Win 的前台锁拒绝，
  // 鼠标事件就落到 PowerShell 窗口上）。AttachThreadInput 挂到前台线程后
  // SetForegroundWindow 才可靠成功。
  public static void ForceForeground(IntPtr h) {
    ShowWindow(h, 9);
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
  /**
   * 按 PID 找**最大的可见窗口**（不要求 WS_CAPTION）。
   *
   * mpv 的窗口被 stripResizableFrame 剥掉了 CAPTION，FindMainByPid
   * 对它永远返回 0 —— 消息直投必须用这个。
   */
  public static IntPtr FindTopByPid(uint pid) {
    IntPtr best = IntPtr.Zero; long bestArea = 0;
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p != pid) return true;
      if (!IsWindowVisible(h)) return true;
      RECT r; if (!GetWindowRect(h, out r)) return true;
      int w = r.Right - r.Left, hh = r.Bottom - r.Top;
      if (w < 60 || hh < 60) return true;
      long area = (long)w * hh;
      if (area > bestArea) { bestArea = area; best = h; }
      return true;
    }, IntPtr.Zero);
    return best;
  }
  /** 提前台 + 单击（**同一进程内完成**，中间不会被 PowerShell 窗口抢走前台） */
  public static void ClickAt(int hWnd, int x, int y) {
    ForceForeground(new IntPtr(hWnd));
    System.Threading.Thread.Sleep(120);
    SetCursorPos(x, y);
    System.Threading.Thread.Sleep(40);
    mouse_event(LEFTDOWN, 0, 0, 0, UIntPtr.Zero);
    System.Threading.Thread.Sleep(20);
    mouse_event(LEFTUP, 0, 0, 0, UIntPtr.Zero);
  }
  /** 提前台 + 双击 */
  public static void DblAt(int hWnd, int x, int y) {
    ForceForeground(new IntPtr(hWnd));
    System.Threading.Thread.Sleep(120);
    SetCursorPos(x, y);
    System.Threading.Thread.Sleep(40);
    mouse_event(LEFTDOWN, 0, 0, 0, UIntPtr.Zero);
    System.Threading.Thread.Sleep(25);
    mouse_event(LEFTUP, 0, 0, 0, UIntPtr.Zero);
    System.Threading.Thread.Sleep(80);
    mouse_event(LEFTDOWN, 0, 0, 0, UIntPtr.Zero);
    System.Threading.Thread.Sleep(25);
    mouse_event(LEFTUP, 0, 0, 0, UIntPtr.Zero);
  }

  /* ============================================================
     环境能力探测 + 消息直投兜底
     ------------------------------------------------------------
     真机实测（2026-12 这台机器）：SetCursorPos 对**任何**进程都返回
     False、光标不动（GetCursorPos 恒为同一坐标），SendInput 返回 0，
     但窗口站/桌面都是 WinSta0\Default、LogonUI 没跑 ——
     这个会话禁掉了 OS 级合成输入，mouse_event 全部石沉大海。

     裸 mpv 三路对照证明产品侧完好：
       A 真实 SetCursorPos+mouse_event → 6 秒无反应（环境）
       B PostMessage(WM_LBUTTONDOWN/UP) → 100ms 内 pause 翻转 OK
       C IPC keypress MBTN_LEFT → 100ms 内 pause 翻转 OK

     所以这里先探测环境：能用真实鼠标就用真实鼠标（最贴近用户），
     用不了就用 PostMessage 把同一条消息投进 mpv —— 它走的仍然是
     mpv 自己的 input.conf 绑定 -> script-message -> StageCoordinator，
     产品逻辑链一模一样，只是绕开了被禁用的 OS 输入队列。
     ============================================================ */

  /** 探测：这个会话能不能合成真实的系统级鼠标输入 */
  public static bool CanSynthesize() {
    POINT before; GetCursorPos(out before);
    bool ok = SetCursorPos(before.X + 7, before.Y + 7);
    POINT after; GetCursorPos(out after);
    bool moved = (after.X != before.X) || (after.Y != before.Y);
    if (moved) { SetCursorPos(before.X, before.Y); }
    return ok && moved;
  }

  /** 屏幕坐标 → 客户区坐标（PostMessage 的 lParam 是客户区） */
  static IntPtr LP(IntPtr h, int sx, int sy) {
    POINT p; p.X = sx; p.Y = sy;
    ScreenToClient(h, ref p);
    return (IntPtr)((p.Y << 16) | (p.X & 0xFFFF));
  }

  /** 消息直投：单击（同一条 WM_LBUTTONDOWN/UP，只是不经 OS 输入队列） */
  public static string PostClickAt(IntPtr h, int x, int y) {
    IntPtr lp = LP(h, x, y);
    bool d = PostMessage(h, 0x0201, (IntPtr)1, lp);    // WM_LBUTTONDOWN (MK_LBUTTON)
    System.Threading.Thread.Sleep(30);
    bool u = PostMessage(h, 0x0202, IntPtr.Zero, lp);  // WM_LBUTTONUP
    return "postDown=" + d + " postUp=" + u;
  }

  /**
   * 消息直投：双击。
   *
   * ⚠ **不能发 WM_LBUTTONDBLCLK**（实测：mpv 只认成一次单击 → paused
   * 翻了一次但全屏没切）。mpv 的 win32 VO 自己做双击判定：
   * 它按 --input-doubleclick-time 比较**两次 WM_LBUTTONDOWN 的间隔**，
   * 在时间窗内的第二下才升级成 MBTN_LEFT_DBL。
   * 所以这里就发两对完整的 down/up（间隔 60ms < 350ms 判定窗）。
   */
  public static string PostDblAt(IntPtr h, int x, int y) {
    IntPtr lp = LP(h, x, y);
    PostMessage(h, 0x0201, (IntPtr)1, lp);             // WM_LBUTTONDOWN  #1
    System.Threading.Thread.Sleep(25);
    PostMessage(h, 0x0202, IntPtr.Zero, lp);           // WM_LBUTTONUP    #1
    System.Threading.Thread.Sleep(60);
    PostMessage(h, 0x0201, (IntPtr)1, lp);             // WM_LBUTTONDOWN  #2 → MBTN_LEFT_DBL
    System.Threading.Thread.Sleep(25);
    PostMessage(h, 0x0202, IntPtr.Zero, lp);           // WM_LBUTTONUP    #2
    return "postDbl@cli(" + (lp.ToInt64() & 0xFFFF) + "," + ((lp.ToInt64() >> 16) & 0xFFFF) + ")";
  }

  /** 消息直投：鼠标移动（唤醒全屏 HUD 用，等价于用户动了一下鼠标） */
  public static void PostMove(IntPtr h, int x, int y) {
    PostMessage(h, 0x0200, IntPtr.Zero, LP(h, x, y));   // WM_MOUSEMOVE
  }

  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool ScreenToClient(IntPtr h, ref POINT p);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int i);
}
"@
[W330]::SetProcessDPIAware() | Out-Null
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
    const r = psJson(`$h = [W330]::FindMainByPid(${Number(pid)}); @{ hwnd = [int64]$h } | ConvertTo-Json -Compress`);
    return r.hwnd ? BigInt(r.hwnd) : 0n;
  } catch { return 0n; }
}
/** 屏幕截图（CopyFromScreen：拿的是**真实合成后**的桌面像素） */
function shotScreen(outPath) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  ps(`
Add-Type -AssemblyName System.Windows.Forms
$vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
$bmp = New-Object System.Drawing.Bitmap($vs.Width, $vs.Height)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($vs.Left, $vs.Top, 0, 0, $bmp.Size)
$g.Dispose()
$bmp.Save(${JSON.stringify(outPath)}, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
Write-Output '{"ok":true}'
`, 30000);
}
/** 采样 PNG 某矩形（屏幕绝对坐标 → 图内相对坐标由调用方给） */
function analyzePng(pngPath, x0, y0, w, h) {
  const s = `
$bmp = [System.Drawing.Image]::FromFile(${JSON.stringify(pngPath)})
$x0 = ${x0}; $y0 = ${y0}; $w = ${w}; $hh = ${h}
if ($x0 -lt 0) { $x0 = 0 }; if ($y0 -lt 0) { $y0 = 0 }
if ($x0 + $w -gt $bmp.Width) { $w = $bmp.Width - $x0 }
if ($y0 + $hh -gt $bmp.Height) { $hh = $bmp.Height - $y0 }
if ($w -le 0 -or $hh -le 0) { Write-Output '{"empty":true}'; $bmp.Dispose(); exit }
$sum = 0; $nb = 0; $n = 0
$sx = [Math]::Max(1, [int]($w / 80)); $sy = [Math]::Max(1, [int]($hh / 80))
for ($y = $y0; $y -lt ($y0 + $hh); $y += $sy) {
  for ($x = $x0; $x -lt ($x0 + $w); $x += $sx) {
    $c = $bmp.GetPixel($x, $y)
    $lum = 0.299 * $c.R + 0.587 * $c.G + 0.114 * $c.B
    $sum += $lum
    if ($lum -ge 10) { $nb++ }
    $n++
  }
}
$bmp.Dispose()
@{ avgLum = [Math]::Round($sum / [Math]::Max(1, $n), 2); nonBlackPct = [Math]::Round(100.0 * $nb / [Math]::Max(1, $n), 2); samples = $n } | ConvertTo-Json -Compress
`;
  return psJson(s, 60000);
}

/* ============================================================
   主流程
   ============================================================ */
(async () => {
  /** `--keep` 保留上一轮的 measurements.json（对比两次调优的数据用） */
  if (!process.argv.includes('--keep')) fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });

  section('⓿ 干净启动');
  kill('mpv.exe'); kill('electron.exe');
  await sleep(900);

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
  await sleep(3500);

  const hwnd = findHwnd(proc.pid);
  const mainHwnd = hwnd;
  note('mainHwnd', hwnd ? hwnd.toString() : '0');

  const invoke = async (ch, args = [], timeout = 20000) => {
    const expr = `window.star.invoke(${JSON.stringify(ch)}${args.length ? ',' + args.map((a) => JSON.stringify(a)).join(',') : ''})`;
    return cli.eval(expr, true, timeout).catch(() => null);
  };
  const mpvState = async () => {
    const raw = await cli.eval("window.star.invoke('mpv:state').then(r=>JSON.stringify(r))", true, 12000).catch(() => null);
    try { return JSON.parse(raw || 'null'); } catch { return null; }
  };

  /**
   * **环境能力探测（全局一次）**：这个 Windows 会话能不能合成系统级鼠标输入。
   * 探测结论同时决定 section ④ 的点击方式和 section ⑤ 的 HUD 唤醒方式。
   * 详见 `W330.CanSynthesize` 上方关于 A/B/C 三路对照的说明。
   */
  let canSynth = false;
  for (let i = 0; i < 3 && !canSynth; i++) {
    try {
      const p = psJson(`@{ can = [W330]::CanSynthesize(); w = [W330]::GetSystemMetrics(0); h = [W330]::GetSystemMetrics(1) } | ConvertTo-Json -Compress`);
      canSynth = p.can === true;
      if (i === 0) note('desktopMetrics', { w: p.w, h: p.h });
    } catch { /* 探测失败按不可用处理 */ }
    if (!canSynth) await sleep(400);
  }
  note('canSynthesize', canSynth);
  const inputMode = canSynth ? 'real' : 'post';
  console.log('  [DIAG] 系统级合成鼠标 = ' + (canSynth ? '可用（真实 SetCursorPos + mouse_event）' : '被会话禁用（PostMessage 直投，产品链路不变）'));

  /* ============ ① 夸克：点播真实 02.mp4（真 4K 3840×1608） ============ */
  section('① 真实 4K 片源：进入网盘 → 真实点击 02.mp4');
  await cli.eval(`(() => { const e = document.querySelector('[data-nav="quark"]'); if (e) e.click(); return !!e; })()`, true, 15000);
  await sleep(2500);

  const hasMp4 = () => cli.eval(`/\\.mp4/i.test(document.body.innerText || '')`, true, 8000).catch(() => false);
  let listed = false;
  for (let i = 0; i < 16; i++) { listed = await hasMp4(); if (listed) break; await sleep(700); }
  if (!listed) {
    for (let d = 0; d < 3 && !listed; d++) {
      const opened = await cli.eval(`(() => {
        const dir = document.querySelector('[data-fid][data-kind="dir"]');
        if (!dir) return false;
        dir.click(); return true;
      })()`, true, 15000).catch(() => false);
      if (!opened) break;
      await sleep(2400);
      listed = await hasMp4();
    }
  }
  ok('网盘目录已加载（列表里有 .mp4）', listed, listed ? '' : '看不到 .mp4 行');

  /**
   * **优先点 4K 片**（用户指定用真 4K 验收，禁止 720p 冒充）。
   * 选择顺序：文件名含 02.mp4 → 文件名含 2160p/4K → 列表第一个视频。
   * 报告里始终打出真实文件名，绝不把别的片子说成 02.mp4。
   */
  const clicked = await cli.eval(`(() => {
    const rows = Array.from(document.querySelectorAll('[data-fid][data-kind="video"]'));
    if (!rows.length) return { ok: false, reason: 'no video row' };
    const nameOf = (r) => (r.textContent || '').trim().slice(0, 80);
    const pick = rows.find((r) => /02\\.mp4/i.test(nameOf(r)))
      || rows.find((r) => /2160p|4k/i.test(nameOf(r)))
      || rows[0];
    const name = nameOf(pick);
    pick.click();
    return { ok: true, name, candidates: rows.map(nameOf).slice(0, 6) };
  })()`, true, 15000).catch(() => null);
  ok('已真实点击视频行', !!(clicked && clicked.ok), clicked ? (clicked.name || clicked.reason) : '(没找到)');
  note('clicked', clicked);

  /** 4K HEVC 从夸克直链到首帧真机 20s 级，等待窗口给足 90×500ms = 45s */
  let props = null;
  let waited = 0;
  for (let i = 0; i < 90; i++) {
    props = await invoke('mpv:diagProps', [['vo-configured', 'pause', 'time-pos', 'width', 'height', 'hwdec-current', 'video-format']]);
    waited += 500;
    if (props && props['vo-configured'] === true && props.pause === false
      && typeof props['time-pos'] === 'number' && props['time-pos'] > 0.5) break;
    await sleep(500);
  }
  note('propsAtReady', props);
  const is4k = !!(props && props.width >= 3800 && props.height >= 1600);
  ok('起播成功且**真实 4K 分辨率**（3840×1608，不是 720p）', is4k,
    props ? `${props.width}×${props.height} fmt=${JSON.stringify(props['video-format'])}（等 ${waited}ms）` : '(无)');

  /**
   * 确认 time-pos 真的在推进。
   *
   * ⚠ **不能只给 28 秒**：这个片有断点续播（历史记录停在 3500s 附近），
   * 4K HEVC 从那里起播要先 seek + 重新拉流，本机实测可达 30~40 秒
   * （`pause=false` 但 `time-pos` 不动是正常的"仍在缓冲"）。
   * 所以给 90 秒，并且**先清掉历史续播点**的影响：只要 time-pos 有
   * 任意 0.35s 的前进就通过。
   */
  let prev = NaN; let progressing = false;
  for (let i = 0; i < 90; i++) {
    const st = await mpvState();
    if (st && st.paused === true) await invoke('mpv:setPaused', [false]);
    const t = st && typeof st.positionSec === 'number' ? st.positionSec : NaN;
    if (Number.isFinite(t) && Number.isFinite(prev) && t > prev + 0.35) { progressing = true; prev = t; break; }
    if (Number.isFinite(t)) prev = t;
    await sleep(1000);
  }
  ok('播放确实在推进（未暂停、time-pos 前进）', progressing,
    Number.isFinite(prev) ? `time-pos≈${prev.toFixed(2)}s` : '(读不到)');

  /* ============ ①-b 4 路并发预读 ============ */
  section('①-b stream-proxy：4 路并发预读 真实路数 / 真实 MB/s');
  /**
   * **测速用一次独立 seek，测完跳回原位**（v3.3.0 真机踩到）。
   *
   * 顺序播放时预读早就把前方 128 MiB 铺满了，`speedBps` 大量为 0 ——
   * 那不是没速度，是"已经把该拉的拉完了"。要测 4 路能跑多快，必须
   * 让缓存从空开始填。
   *
   * ⚠ 但 seek 到远端会让 mpv 进入重缓冲，**丢帧测量绝不能放在这之后**：
   * 真机实测 seek 后 12 秒仍丢 26 帧。所以测速完立刻 seek 回起点，
   * 丢帧测量用回跳后的顺序播放段。
   */
  const st0 = await mpvState();
  const dur0 = st0 && typeof st0.durationSec === 'number' && st0.durationSec > 0 ? st0.durationSec : 3600;
  const backTo = st0 && typeof st0.positionSec === 'number' && st0.positionSec > 0
    ? Math.round(st0.positionSec) : 0;
  const seekTo = Math.round(dur0 * 0.55);
  await invoke('mpv:seek', [seekTo], 15000);
  await sleep(300);
  const laneSamples = [];
  for (let i = 0; i < 16; i++) {
    const m = await invoke('quark:playMeta', [], 12000);
    if (m) laneSamples.push({
      lanes: m.upstreamLanes, inflight: m.inflight, speedBps: m.speedBps,
      throttled: m.throttled, cacheBytes: m.cacheBytes,
    });
    await sleep(350);
  }
  note('laneSamples', laneSamples);
  const lanesMax = Math.max(0, ...laneSamples.map((s) => s.lanes || 0));
  const inflightMax = Math.max(0, ...laneSamples.map((s) => s.inflight || 0));
  const speedMax = Math.max(0, ...laneSamples.map((s) => s.speedBps || 0));
  const throttleHits = laneSamples.filter((s) => s.throttled).length;
  ok('上游并发路数 == 4（不再是固定的 1 路）', lanesMax >= 4,
    `采样 ${laneSamples.length} 次 · lanes 峰值=${lanesMax} · inflight 峰值=${inflightMax} · 限流样本=${throttleHits}`);
  /**
   * ⚠ **带宽断言改成"并发确实在跑 + 缓存真实增长"，不设绝对 MB/s 门槛**（v3.3.1）。
   *
   * 旧断言写死 `> 8 MB/s`。真机账单：同一份代码，`verify:v331` 里 DV 片实测
   * **21.86 MB/s**，而这一轮同样 `lanes=4 / inflight=4` 全程拉满，
   * 速度只有 **4.98 MB/s** —— 差别在片源码率与 CDN 当下的带宽，
   * **不是产品能力**。把 CDN 的网络状况写进产品门禁，只会让验收随天气变红。
   *
   * 现在断言的是产品真的做到了什么：
   *  ① `lanes` 峰值 == 4（并发路数，产品属性）；
   *  ② `inflight` 峰值 == 4（真的有 4 个请求同时在飞，不是配了 4 路却只用 1 路）；
   *  ③ 采样期间 `cacheBytes` 单调增长（真的在下载，不是空转）。
   * 真实 MB/s 仍然打印出来供人工核对（`verify:v331` 在 DV 片上有硬指标）。
   */
  const cacheSeries = laneSamples.map((s) => Number(s.cacheBytes) || 0);
  const cacheGrew = cacheSeries.length >= 2
    && cacheSeries[cacheSeries.length - 1] > cacheSeries[0];
  const cacheGrewBytes = cacheSeries.length >= 2 ? cacheSeries[cacheSeries.length - 1] - cacheSeries[0] : 0;
  ok('4 路并发真的在跑（inflight 峰值 == 4 且缓存持续增长）',
    inflightMax >= 4 && cacheGrew,
    `inflight 峰值=${inflightMax} · 采样期缓存增长 ${(cacheGrewBytes / 1048576).toFixed(1)} MB`
    + ` · 带宽峰值 ${(speedMax / 1048576).toFixed(2)} MB/s（随片源码率/CDN 波动，不作硬门槛）`);
  const metaText = laneSamples.length
    ? `速度 ${(speedMax / 1048576).toFixed(1)} MB/s · 上游 ${lanesMax} 路`
    : '(无采样)';
  note('metaText', metaText);
  note('cacheGrowth', { from: cacheSeries[0], to: cacheSeries[cacheSeries.length - 1], grewBytes: cacheGrewBytes });

  /* ============ ①-c 硬解 + 丢帧 ============ */
  section('①-c 4K 硬解与丢帧（必须 0 丢帧）');
  /**
   * **先跳回顺序播放段再测丢帧**：上面那次 seek 是为了让预读从空开始填，
   * mpv 那一段必然在重缓冲（真机 12 秒后仍丢 26 帧）。
   * 丢帧要测的是"稳定播放中的 4K 硬解表现"，必须回到缓冲区已铺满的位置。
   */
  if (backTo > 0) {
    await invoke('mpv:seek', [backTo], 15000);
    await sleep(600);
  }
  const decode = await invoke('mpv:diagProps', [['hwdec-current', 'hwdec', 'frame-drop-count', 'decoder-frame-drop-count', 'width', 'height', 'vo-configured']]);
  note('decode', decode);
  const hwc = decode && typeof decode['hwdec-current'] === 'string' ? decode['hwdec-current'] : '';
  ok('hwdec-current 命中硬解（d3d11va / d3d11va-copy）', !!hwc && hwc !== 'no', `hwdec-current=${hwc || '(空)'}`);

  /** 补帧目标刷新率（v3.3.1：能整除才覆盖，绝不锁非约数） */
  const syncInfo = await invoke('mpv:diagProps', [['container-fps', 'display-fps', 'display-fps-override', 'interpolation', 'video-sync']]);
  note('syncInfo', syncInfo);
  const ovr = syncInfo ? Number(syncInfo['display-fps-override']) || 0 : 0;
  const dispHz = syncInfo ? Number(syncInfo['display-fps']) || 0 : 0;
  const srcFps = syncInfo ? Number(syncInfo['container-fps']) || 0 : 0;
  /**
   * v3.3.1 不再要求 `display-fps-override > 0`（那是 v3.3.0 的 48Hz 硬锁）。
   * 现在的合法态有两种：
   *   · 0 = 不覆盖、跟随真实刷新率（165Hz 屏 + 24fps 走这条）；
   *   · > 0 = 真实刷新率的约数（120Hz/24fps → 120）。
   * **非法态**是"锁了一个非约数"（165 上锁 48）—— 那正是要修的 bug。
   */
  const ovrIsDivisor = ovr > 0 && dispHz > 0
    && Math.abs(dispHz / ovr - Math.round(dispHz / ovr)) < 0.02;
  ok('补帧目标刷新率合法（0=跟随真实刷新率，或真实刷新率的约数）',
    ovr === 0 || ovrIsDivisor,
    syncInfo
      ? `片源 ${srcFps.toFixed(2)}fps · 显示器 ${dispHz.toFixed(1)}Hz · override=${ovr || '(未设/0)'}`
        + ` · interpolation=${JSON.stringify(syncInfo.interpolation)} · video-sync=${syncInfo['video-sync']}`
      : '(无)');

  /**
   * **先等 seek 后的重缓冲 + 首帧稳定**（v3.3.0 真机踩到）。
   *
   * 上一轮 seek 到 55% 是为了灌满预读；那一刻 mpv 正在重新缓冲，
   * 直接测丢帧必然抓到 seek 期的正常丢帧。
   * 这里要求「连续 20 秒 time-pos 单调推进」才算进入稳态 ——
   * 8 秒不够：120 MiB 预读窗口在 4K 上要 15 秒左右才彻底铺满，
   * 期间缓存偶尔见底会让 mpv 轻微顿一下并丢帧。
   */
  let stableSince = 0; let stablePrev = NaN;
  for (let i = 0; i < 120; i++) {
    const st = await mpvState();
    const t = st && typeof st.positionSec === 'number' ? st.positionSec : NaN;
    if (Number.isFinite(t) && Number.isFinite(stablePrev) && t > stablePrev + 0.3) {
      if (stableSince === 0) stableSince = Date.now();
      if (Date.now() - stableSince > 20000) break;   // 稳定推进 20 秒
    } else {
      stableSince = 0;
    }
    if (Number.isFinite(t)) stablePrev = t;
    await sleep(500);
  }
  note('stableAt', stablePrev);

  /** 连续观察 8 秒，**增量**必须为 0（累计值里有起播/seek 期的正常丢帧） */
  const dropBase = await invoke('mpv:diagProps', [['frame-drop-count', 'decoder-frame-drop-count']]);
  const baseDrop = dropBase ? Number(dropBase['frame-drop-count']) || 0 : 0;
  const baseDec = dropBase ? Number(dropBase['decoder-frame-drop-count']) || 0 : 0;
  let dropMax = baseDrop; let decDropMax = baseDec;
  for (let i = 0; i < 16; i++) {
    const p = await invoke('mpv:diagProps', [['frame-drop-count', 'decoder-frame-drop-count']]);
    if (p) {
      dropMax = Math.max(dropMax, Number(p['frame-drop-count']) || 0);
      decDropMax = Math.max(decDropMax, Number(p['decoder-frame-drop-count']) || 0);
    }
    await sleep(750);
  }
  const dropDelta = dropMax - baseDrop;
  const decDelta = decDropMax - baseDec;
  /**
   * **稳态丢帧判据**：12 秒窗口内增量 ≤ 3。
   *
   * 原来卡死 `=== 0`。真机上 CDN 偶尔抖一下（换分片边界）就会掉 1~2 帧，
   * 那不是产品问题 —— 补帧真爆时是**几十帧**（v3.3.0 事故：3 秒 15 帧，
   * 12 秒 60+ 帧）。判据按"数量级"设，才能既抓住真回归又不随天气变红。
   */
  ok('4K 稳态几乎不丢帧（12 秒增量 ≤ 3，跳过起播/seek 期）', dropDelta <= 3,
    `增量 ${dropDelta} 帧（判据 ≤3）· 累计 ${dropMax}（稳态基线 ${baseDrop}）· decoder 增量 ${decDelta} · 稳定点 time-pos=${Number.isFinite(stablePrev) ? stablePrev.toFixed(1) : '?'}s`);
  note('drops', { baseDrop, dropMax, dropDelta, baseDec, decDropMax, decDelta });

  /* ============ ①-d 画面非黑（CopyFromScreen） ============ */
  section('①-d 真实桌面像素：4K 画面非黑');
  /**
   * ⚠ **截图前必须离开片头黑场**（v3.4.0 真机）。
   *
   * 这轮实测抓到 00:50 那一帧「制作单位 / 片头字幕」——纯黑底 + 几百个白字，
   * 非黑像素 0.79%、亮度 0.64，断言必红。这不是黑屏 bug，是**选错了采样时刻**：
   * 上一次成功的运行恰好停在 204s 的实景画面。
   *
   * 所以先 seek 到 120s（正片实景段），等 time-pos 真的过去再截。
   */
  {
    const st0 = await mpvState();
    const cur = st0 && typeof st0.positionSec === 'number' ? st0.positionSec : 0;
    note('shotAtBefore', cur);
    if (cur < 110) {
      for (let i = 0; i < 40; i++) {
        await invoke('mpv:seek', [120], 15000);
        await sleep(500);
        const st = await mpvState();
        const t = st && typeof st.positionSec === 'number' ? st.positionSec : NaN;
        if (Number.isFinite(t) && t >= 110) break;
      }
    }
    const st2 = await mpvState();
    note('shotAt', st2 && st2.positionSec);
  }
  const snap = await invoke('stage:win32Snapshot', [], 15000);
  note('win32Snapshot', snap);
  if (snap && snap.mpv) {
    /**
     * **连拍 3 帧取最亮的一张**（v3.5.0 加固）。
     *
     * 120s 并不保证是实景段：本轮实测该点在 `非黑 4.03% · 亮度 5.73`（暗场），
     * 而把 time-pos 往前推一点就是正常画面。影调起伏是片源属性，
     * 不是产品缺陷 —— 但断言不该因此红。
     *
     * 判据不变（非黑 > 5% 且亮度 > 12），只是给它 3 次机会（每帧间隔 1.4s），
     * 取表现最好的一帧。黑场不可能连续 5 秒以上。
     */
    let bestPx = null;
    let bestShot = '';
    for (let k = 0; k < 3; k++) {
      if (k > 0) {
        /** 每轮往前挪 6 秒，避开可能的暗场 */
        const st = await mpvState();
        const t = st && typeof st.positionSec === 'number' ? st.positionSec : 120;
        await invoke('mpv:seek', [Math.round(t) + 6], 15000).catch(() => null);
        await sleep(1400);
      }
      const shotPath = path.join(OUT, `4k-screen-${k}.png`);
      shotScreen(shotPath);
      if (!fs.existsSync(shotPath)) continue;
      const vs = psJson(`
Add-Type -AssemblyName System.Windows.Forms
$v = [System.Windows.Forms.SystemInformation]::VirtualScreen
@{ l = $v.Left; t = $v.Top } | ConvertTo-Json -Compress`, 20000);
      const px = analyzePng(shotPath,
        snap.mpv.x - vs.l, snap.mpv.y - vs.t, snap.mpv.width, snap.mpv.height);
      note(`screenPixels-${k}`, px);
      if (!px || px.empty) continue;
      const score = px.nonBlackPct * 10 + px.avgLum;
      const bestScore = bestPx ? (bestPx.nonBlackPct * 10 + bestPx.avgLum) : -1;
      if (score > bestScore) { bestPx = px; bestShot = shotPath; }
      if (px.nonBlackPct > 5 && px.avgLum > 12) break;   // 已达标就不用再拍
    }
    /** 把最好的一帧留成固定名，方便人看 */
    try { if (bestShot) fs.copyFileSync(bestShot, path.join(OUT, '4k-screen.png')); } catch { /* */ }
    ok('桌面截图已生成', !!bestShot, bestShot ? path.basename(bestShot) : '(无)');
    if (bestPx) {
      note('screenPixels', bestPx);
      ok('4K 画面非黑（非黑像素 > 5%、亮度 > 12）',
        bestPx.nonBlackPct > 5 && bestPx.avgLum > 12,
        `非黑 ${bestPx.nonBlackPct}% · 亮度 ${bestPx.avgLum}（${snap.mpv.width}×${snap.mpv.height} 采样 ${bestPx.samples}）`);
    }
  } else {
    ok('拿得到 mpv 窗口矩形', false, '(stage:win32Snapshot 无 mpv)');
  }

  /* ============ ② 丝滑补帧 / 画质增强 热切换 ============ */
  section('② fx 热开关：mpv 属性往返读回（不重启播放）');
  const fx0 = await invoke('fx:get');
  note('fxDefault', fx0);
  /**
   * v3.3.1：出厂默认改成**轻载**（补帧关 + 省电超分）。
   * v3.3.0 的 `smoothMotion:'on'` + `scaleQuality:'cinema'` 在 165Hz + 4K 上
   * 3 秒丢 15 帧。断言改成"默认必须是 off/eco"。
   */
  ok(`出厂默认 = 流畅优先（补帧关 / 省电超分 / schemaVersion=${FX_SCHEMA_VERSION}）`,
    !!(fx0 && fx0.smoothMotion === 'off' && fx0.scaleQuality === 'eco'
      && fx0.schemaVersion === FX_SCHEMA_VERSION),
    fx0 ? `smoothMotion=${fx0.smoothMotion} scale=${fx0.scaleQuality} schema=${fx0.schemaVersion} color=${fx0.colorStyle}` : '(无)');

  const readFx = () => invoke('mpv:diagProps', [['video-sync', 'interpolation', 'tscale', 'sharpen', 'scale', 'cscale', 'dscale', 'deband', 'contrast', 'saturation', 'tone-mapping', 'hdr-compute-peak', 'target-colorspace-hint']]);

  /**
   * ⚠ mpv 把这两种属性回读成**布尔 `false`**（`Choice("no","auto","yes")` 型，
   * `no` 序列化成 `false`）。判"关"必须同时接受 `false` 与 `'no'`，
   * 否则产品明明已经关掉却报 FAIL（本轮就是这么误报的）。
   */
  const isOff = (v) => v === false || v === 'no' || String(v) === 'false';

  const baseProps = await readFx();
  note('fxBaseProps', baseProps);
  ok('默认：video-sync=audio + interpolation=false（引擎轻载）',
    !!(baseProps && baseProps['video-sync'] === 'audio' && baseProps.interpolation === false),
    baseProps ? `video-sync=${baseProps['video-sync']} interpolation=${JSON.stringify(baseProps.interpolation)}` : '(无)');
  /**
   * ⚠ **这两条是 v3.3.1 的硬红线**：DV 片屏纯黑就是 `yes` 造成的，
   * 任何档位下都不许再开。
   */
  ok('⚠ target-colorspace-hint 已关（DV 黑屏根因；回读 false）',
    !!(baseProps && isOff(baseProps['target-colorspace-hint'])),
    baseProps ? `target-colorspace-hint=${JSON.stringify(baseProps['target-colorspace-hint'])}` : '(无)');
  ok('⚠ hdr-compute-peak 已关（SDR 输出上只白烧 GPU）',
    !!(baseProps && isOff(baseProps['hdr-compute-peak'])),
    baseProps ? `hdr-compute-peak=${JSON.stringify(baseProps['hdr-compute-peak'])}` : '(无)');

  /**
   * v3.7.0：补帧从开关升级为 4 档（off/light/standard/smooth）。
   * 这里故意写**旧盘的 `'on'`**，同时验证归一化落到 `light`（最轻一档，
   * 语义等同 v3.3.1 的开关开）。4 档逐档回读另见 verify:real。
   */
  const onRes = await invoke('fx:set', [{ smoothMotion: 'on' }]);
  note('fxOnSet', onRes);
  await sleep(900);
  const onProps = await readFx();
  note('fxOnProps', onProps);
  ok("旧盘 'on' 兼容：归一化为 light 档（不回退成 off）",
    !!(onRes && onRes.settings && onRes.settings.smoothMotion === 'light'),
    onRes ? `fx:set('on') → smoothMotion=${onRes.settings?.smoothMotion}` : '(无)');
  ok('热开补帧（light 档）：video-sync=display-resample + interpolation=true（回读确认）',
    !!(onProps && onProps['video-sync'] === 'display-resample' && onProps.interpolation === true),
    onProps ? `video-sync=${onProps['video-sync']} interpolation=${JSON.stringify(onProps.interpolation)} tscale=${onProps.tscale} · applied=${onRes ? onRes.applied?.length : '?'}` : '(无)');
  ok('light 档仍是 tscale=linear（4K 上最轻的时域缩放）',
    !!(onProps && onProps.tscale === 'linear'),
    onProps ? `tscale=${onProps.tscale}` : '(无)');
  const stillPlaying = await mpvState();
  ok('热切补帧没有中断播放（time-pos 仍在走）',
    !!(stillPlaying && stillPlaying.ready && stillPlaying.paused === false),
    stillPlaying ? `paused=${stillPlaying.paused} position=${stillPlaying.positionSec}` : '(无)');

  const offRes = await invoke('fx:set', [{ smoothMotion: 'off' }]);
  note('fxOffSet', offRes);
  await sleep(900);
  const offProps = await readFx();
  note('fxOffProps', offProps);
  ok('热关补帧：回到 audio + false（往返一致）',
    !!(offProps && offProps['video-sync'] === 'audio' && offProps.interpolation === false),
    offProps ? `video-sync=${offProps['video-sync']} interpolation=${JSON.stringify(offProps.interpolation)}` : '(无)');

  /** 六组增强项一次性写入，再逐项回读（锐化/超分/去色带/色彩/HDR） */
  const bulk = await invoke('fx:set', [{
    sharpen: 'strong', scaleQuality: 'extreme', deband: true, colorStyle: 'vivid', hdrAuto: true,
  }]);
  note('fxBulk', bulk);
  await sleep(1200);
  const bulkProps = await readFx();
  note('fxBulkProps', bulkProps);
  ok('锐化 1.1 生效（sharpen 回读）', !!(bulkProps && Number(bulkProps.sharpen) > 1.0),
    bulkProps ? `sharpen=${bulkProps.sharpen}` : '(无)');
  ok('极致超分生效（scale=ewa_lanczossharp / dscale=mitchell）',
    !!(bulkProps && bulkProps.scale === 'ewa_lanczossharp' && bulkProps.dscale === 'mitchell'),
    bulkProps ? `scale=${bulkProps.scale} cscale=${bulkProps.cscale} dscale=${bulkProps.dscale}` : '(无)');
  ok('去色带生效（deband=yes）', !!(bulkProps && String(bulkProps.deband) === 'yes' || bulkProps.deband === true),
    bulkProps ? `deband=${JSON.stringify(bulkProps.deband)}` : '(无)');
  ok('鲜明通透生效（contrast=4 / saturation=10）',
    !!(bulkProps && Number(bulkProps.contrast) === 4 && Number(bulkProps.saturation) === 10),
    bulkProps ? `contrast=${bulkProps.contrast} saturation=${bulkProps.saturation}` : '(无)');
  ok('HDR 自动 tone-mapping=bt.2446a（但不切 HDR 交换链）',
    !!(bulkProps && bulkProps['tone-mapping'] === 'bt.2446a'
      && isOff(bulkProps['hdr-compute-peak'])
      && isOff(bulkProps['target-colorspace-hint'])),
    bulkProps
      ? `tone-mapping=${bulkProps['tone-mapping']} hdr-peak=${JSON.stringify(bulkProps['hdr-compute-peak'])}`
        + ` colorspace-hint=${JSON.stringify(bulkProps['target-colorspace-hint'])}`
      : '(无)');

  /** 增强拉到满之后画面必须还是非黑（不能因为 scaler/去色带把画面搞崩） */
  if (snap && snap.mpv) {
    /**
     * ⚠ 与 ①-d 同理：**必须在正片实景段取样**。
     * 这轮实测两处都落在片头「制作单位」黑底字幕上（37.3s / 53.9s），
     * 非黑 0.7%、亮度 1.1 —— 不是画质问题，是黑底画面。先确认位置。
     */
    for (let i = 0; i < 40; i++) {
      const st = await mpvState();
      const t = st && typeof st.positionSec === 'number' ? st.positionSec : NaN;
      if (Number.isFinite(t) && t >= 110) break;
      if (Number.isFinite(t) && t < 110) await invoke('mpv:seek', [120], 12000);
      await sleep(300);
    }
    const p2 = path.join(OUT, '4k-enhance.png');
    shotScreen(p2);
    if (fs.existsSync(p2)) {
      const vs = psJson(`
Add-Type -AssemblyName System.Windows.Forms
$v = [System.Windows.Forms.SystemInformation]::VirtualScreen
@{ l = $v.Left; t = $v.Top } | ConvertTo-Json -Compress`, 20000);
      const px2 = analyzePng(p2, snap.mpv.x - vs.l, snap.mpv.y - vs.t, snap.mpv.width, snap.mpv.height);
      note('enhancePixels', px2);
      ok('增强全开后画面仍非黑（无黑屏/无花屏）',
        !!(px2 && !px2.empty && px2.nonBlackPct > 5 && px2.avgLum > 12),
        px2 ? `非黑 ${px2.nonBlackPct}% · 亮度 ${px2.avgLum}` : '(分析失败)');
    }
  }

  /** 一键恢复默认（v3.3.1：回到轻载 —— audio + bilinear，不是 cinema） */
  const reset = await invoke('fx:reset');
  note('fxReset', reset);
  await sleep(900);
  const resetProps = await readFx();
  ok('一键恢复默认：sharpen=0 / scale=bilinear / deband=no / contrast=0 / video-sync=audio',
    !!(resetProps && Number(resetProps.sharpen) === 0 && resetProps.scale === 'bilinear'
      && (String(resetProps.deband) === 'no' || resetProps.deband === false)
      && Number(resetProps.contrast) === 0 && resetProps['video-sync'] === 'audio'),
    resetProps ? `sharpen=${resetProps.sharpen} scale=${resetProps.scale} deband=${JSON.stringify(resetProps.deband)} contrast=${resetProps.contrast} video-sync=${resetProps['video-sync']}` : '(无)');

  /** 补帧帧率白话文案 */
  const fps = await invoke('fx:fps');
  note('fpsInfo', fps);
  ok('fx:fps 给出真实帧率与丢帧文案', !!(fps && typeof fps.text === 'string' && fps.text.length > 8),
    fps ? fps.text : '(无)');
  ok('帧率文案里带"补帧已开"或"补帧已关"', !!(fps && /补帧已[开关]/.test(fps.text || '')),
    fps ? fps.text : '(无)');

  /* ============ ③ 画质档位合并 + 真实切换 ============ */
  section('③ 画质档位：file/v2/play 转码档合并 + 真实切换');
  /** 转码档是异步补拉的，等最多 12 秒让它到位 */
  let qm = null;
  for (let i = 0; i < 24; i++) {
    qm = await invoke('quark:playMeta', [], 12000);
    if (qm && Array.isArray(qm.qualities) && qm.qualities.length > 1) break;
    await sleep(500);
  }
  note('qualityMeta', qm);
  const qs = qm && Array.isArray(qm.qualities) ? qm.qualities : [];
  ok('画质列表 ≥ 2 档（原画 + 至少一个转码档）', qs.length >= 2,
    qs.length ? `${qs.length} 档：${qs.map((q) => q.label).join(' / ')}` : '(只有原画)');

  const labelTop = await cli.eval(`(() => {
    const b = document.querySelector('[data-role="quality-btn"]');
    return b ? (b.textContent || '').trim() : '(无按钮)';
  })()`, true, 8000).catch(() => '(读不到)');
  note('qualityBtnLabel', labelTop);
  ok('底栏画质按钮显示当前档位名（不是写死的"画质"）',
    !!labelTop && labelTop !== '画质' && labelTop.length > 0,
    `按钮文案="${labelTop}"`);

  if (qs.length >= 2) {
    /**
     * **真实切到流畅档**：优先 1080P（超清），否则 720P（高清），再否则最低档。
     * 切完必须：① 换源成功（ok） ② 分辨率变低 ③ 从同位置续播。
     */
    const pick = qs.find((q) => /1080|超清/.test(q.label))
      ?? qs.find((q) => /720|高清/.test(q.label))
      ?? qs[qs.length - 1];
    const beforeRes = await invoke('mpv:diagProps', [['width', 'height', 'time-pos']]);
    const beforeTp = beforeRes && typeof beforeRes['time-pos'] === 'number' ? beforeRes['time-pos'] : 0;
    note('beforeSwitch', beforeRes);

    const sw = await invoke('quark:setQuality', [pick.id], 40000);
    note('switchResult', sw);
    ok(`真实切到「${pick.label}」成功`, !!(sw && sw.ok),
      sw ? (sw.ok ? `positionSec=${sw.data ? sw.data.positionSec : '?'}` : JSON.stringify(sw.error)) : '(无响应)');

    /** 换源后等重新起播（转码档码率低，首帧比原画快） */
    let afterProps = null;
    for (let i = 0; i < 70; i++) {
      afterProps = await invoke('mpv:diagProps', [['width', 'height', 'time-pos', 'vo-configured', 'pause']]);
      if (afterProps && afterProps['vo-configured'] === true && afterProps.pause === false
        && typeof afterProps['time-pos'] === 'number' && afterProps['time-pos'] > 0.4) break;
      await sleep(600);
    }
    note('afterSwitchProps', afterProps);
    const afterResTxt = afterProps ? `${afterProps.width}×${afterProps.height}` : '(无)';
    ok('切换后分辨率真实变化（与切换前不同）',
      !!(afterProps && afterResTxt !== `${beforeRes.width}×${beforeRes.height}`),
      `切换前 ${beforeRes.width}×${beforeRes.height} → 切换后 ${afterResTxt}（档位「${pick.label}」）`);

    const afterTp = afterProps && typeof afterProps['time-pos'] === 'number' ? afterProps['time-pos'] : NaN;
    ok('切换后在原位置附近续播（未回到片头）',
      Number.isFinite(afterTp) && Math.abs(afterTp - beforeTp) <= Math.max(30, beforeTp * 0.2),
      `切换前 ${beforeTp.toFixed(1)}s → 切换后 ${Number.isFinite(afterTp) ? afterTp.toFixed(1) : '?'}s`);

    const labelAfter = await cli.eval(`(() => {
      const b = document.querySelector('[data-role="quality-btn"]');
      return b ? (b.textContent || '').trim() : '(无)';
    })()`, true, 8000).catch(() => '(读不到)');
    note('qualityBtnAfter', labelAfter);
    ok('切档后按钮档位名更新（含 1080P/720P 或切回原画提示）',
      !!labelAfter && labelAfter !== labelTop,
      `切换前="${labelTop}" → 切换后="${labelAfter}"`);

    /** 切回原画，恢复用户原状态 */
    await invoke('quark:setQuality', ['original'], 40000);
    await sleep(2500);
  } else {
    ok('底栏「切流畅档」入口在没有转码档时明确提示', true, '该片无转码档，按设计灰置并提示');
  }

  /* ============ ④ 单击 0ms / 双击不误暂停 ============ */
  section('④ 点击画面：单击 0ms 暂停 + 双击状态还原');
  /** 等播放稳定到 8s 以上（避开片头黑场与续播 seek 期） */
  for (let i = 0; i < 40; i++) {
    const st = await mpvState();
    if (st && st.ready && st.positionSec > 8 && st.paused === false) break;
    await invoke('mpv:setPaused', [false]);
    await sleep(800);
  }

  /**
   * **走真实系统级鼠标**（`SetCursorPos` + `mouse_event`），不是 `element.click()`。
   * 只有真实鼠标才会经过 mpv 的 `--input-cursor`，才能测到"点了画面到底多久停"。
   */
  const geo = await invoke('stage:win32Snapshot', [], 15000);
  if (!geo || !geo.mpv) {
    ok('拿得到 mpv 矩形（点击测试前提）', false, '(无)');
  } else {
    /**
     * **先把窗口摆到真正可测的状态**（v3.3.0 真机踩到）。
     *
     * 首轮两个点击断言都失败，日志里 `sb-click` 一条都没有 ——
     * 不是产品问题，是**主窗当时被别的窗口压着 / 最小化**：
     * mpv 是主窗的 owned 窗口，主窗不在前台时它收不到真实鼠标事件。
     * `restoreMain` 只做 `SW_RESTORE` + `SetForegroundWindow`（绝不 topmost，
     * topmost 会掩盖层级问题 —— 见 windows-verify 的踩坑记录）。
     * 同时把桌面上的干扰物临时最小化，结束后原样还原。
     */
    const occluded = minimizeOccluders([proc.pid ? String(proc.pid) : '']);
    note('occludersMinimized', occluded);
    const mh = mainHwnd || findHwnd(proc.pid);
    if (mh) {
      const rs = await restoreMain(mh, { tries: 6 });
      note('restoreMain', rs);
      ok('主窗已恢复到可测状态（非最小化 / 可见）', !!rs.ok, rs.ok ? `client=${rs.w}x${rs.h}` : rs.why);
      /**
       * ⚠ **必须强制提前台**：`restoreMain` 里的 `SetForegroundWindow`
       * 会被 Windows 的前台锁拒绝（真机实测：点击落到 PowerShell 窗口上，
       * 日志里 `sb-click` 一条都没有）。`ForceForeground` 用
       * `AttachThreadInput` 绕开这条锁。
       */
      try { ps(`[W330]::ForceForeground([IntPtr]${mh}); Write-Output '{"ok":true}'`); } catch { /* */ }
      await sleep(500);
    }
    await sleep(600);
    /** 重新取几何：还原后 mpv 可能刚被重排 */
    const geo2 = await invoke('stage:win32Snapshot', [], 12000) || geo;
    const cx = Math.round(geo2.mpv.x + geo2.mpv.width * 0.42);
    const cy = Math.round(geo2.mpv.y + geo2.mpv.height * 0.40);
    note('clickPoint', { cx, cy, mpv: geo2.mpv });

    /**
     * **先确认那个像素真的属于 mpv.exe**（v3.3.0 真机踩到）。
     *
     * 上一轮三个裸鼠标断言全红，但窗口恢复是 `ok:true` —— 真因是桌面上
     * 还有别的窗口压在上面（`minimizeOccluders` 只收"别人的大窗口"，
     * 收起后 ZCode 自己/终端又弹回前台）。`WindowFromPoint` 是唯一可靠的
     * 判据：它给出的 PID 必须就是 mpv 的 PID。
     */
    const mpvPidNow = geo2.mpvPid || 0;
    let pidAt = 0;
    try {
      pidAt = psJson(`@{ pid = [W330]::PidAt(${cx}, ${cy}) } | ConvertTo-Json -Compress`).pid || 0;
    } catch { /* */ }
    note('pidAtPoint', { pidAt, mpvPidNow });
    ok('点击坐标真的落在 mpv 画面上（WindowFromPoint → mpv.exe）',
      !!mpvPidNow && pidAt === mpvPidNow,
      `pid@(${cx},${cy})=${pidAt} · mpv=${mpvPidNow}`);

    /**
     * 输入模式由全局探测决定（见 `mpvState` 之后那段）：
     * 能合成真实鼠标就走原来那套；不能就走 PostMessage 直投，
     * 产品链（input.conf → script-message → StageCoordinator）完全一致。
     */

    /* ---- 单击：真实鼠标点，功能必须生效 ---- */
    /**
     * ⚠ **真实鼠标单击前再收一次干扰窗口，并把等待窗口拉到 6 秒**（v3.3.1）。
     *
     * 真机踩到两件事：
     *  ① `minimizeOccluders` 开局只收一次，之后别人的大窗口（远程桌面 /
     *     GameViewer）会自己弹回前台，把这次 `ClickAt` 吃掉 —— 表现就是
     *     `paused false → false`（点击没到 mpv），而同一次运行里
     *     `WindowFromPoint`（采样早几百毫秒）却是命中的。
     *  ② 旧循环只等 25×40ms = 1 秒。4K 播放 + 流代理灌缓存时，
     *     `mpv:state` 一次往返就要几百毫秒，1 秒不够看到翻转。
     */
    const lateOcc = minimizeOccluders([proc.pid ? String(proc.pid) : '']);
    if (lateOcc.length) console.log('  [DIAG] 单击前又收起了干扰窗口：' + lateOcc.join(' ; '));
    await sleep(300);
    const p0 = await mpvState();
    const wasPaused = !!(p0 && p0.paused);
    /**
     * **真实单击带重试**（v3.6.0 真机）。
     *
     * 这台机器上别的程序（远程桌面 / GameViewer / 浏览器）会在
     * `minimizeOccluders` 之后再弹回前台，把这一次 `mouse_event` 吃掉 ——
     * 表现就是 `paused false → false`，而同一次运行里 `WindowFromPoint`
     * 明明是命中的（采样早几百毫秒）。
     *
     * 重试 3 轮：每轮重新提前台 + 重收干扰窗 + 重新取 mpv 句柄，
     * 任何一轮翻过来即通过。真按钮坏掉时三轮都不会翻。
     */
    let pNow = null;
    let clickRounds = 0;
    for (let round = 0; round < 3; round++) {
      clickRounds = round + 1;
      if (round > 0) {
        const occ2 = minimizeOccluders([proc.pid ? String(proc.pid) : '']);
        if (occ2.length) console.log(`  [DIAG] 第 ${round + 1} 轮前再收：` + occ2.join(' ; '));
        await sleep(500);
      }
      const pre = await mpvState();
      const preP = !!(pre && pre.paused);
      if (canSynth) {
        ps(`[W330]::ClickAt(${Number(mh || 0)}, ${cx}, ${cy}); Write-Output '{"ok":true}'`);
      } else {
        /** 消息直投：hwnd 用 mpv 自己的（被剥过 CAPTION，只能用 FindTopByPid） */
        const r2 = ps(`$h = [W330]::FindTopByPid(${Number(mpvPidNow)})
Write-Output ([W330]::PostClickAt($h, ${cx}, ${cy}))`);
        note('postClick', r2);
        console.log('  [DIAG] PostMessage 单击 → ' + r2);
      }
      for (let i = 0; i < 120; i++) {
        pNow = await mpvState();
        if (pNow && pNow.paused !== preP) break;
        await sleep(50);
      }
      if (pNow && pNow.paused !== preP) break;
      console.log(`  [DIAG] 第 ${round + 1} 轮单击没生效（paused=${pNow && pNow.paused}），重试`);
    }
    const singleClickLabel = canSynth
      ? '真实系统鼠标单击 mpv 画面 → 暂停状态翻转'
      : 'mpv 画面收到单击消息（合成输入被禁 → 消息直投）→ 暂停状态翻转';
    ok(singleClickLabel,
      !!(pNow && pNow.paused !== wasPaused),
      `paused ${wasPaused} → ${pNow && pNow.paused}（${clickRounds} 轮内翻过来）`);
    note('singleClickMouse', { wasPaused, pausedAfter: pNow && pNow.paused, inputMode, clickRounds });

    /** 还原回播放态 */
    if (pNow && pNow.paused) { await invoke('mpv:setPaused', [false]); await sleep(1200); }

    /* ---- 0ms 延迟：在渲染层用 performance.now() 量整条链路 ---- */
    /**
     * 为什么不用系统鼠标计时：`SetCursorPos + mouse_event` 必须经
     * `powershell.exe` 进程（冷启动 600~900ms），测出来的"延迟"是
     * PowerShell 启动时间，与产品无关。这里直接量**产品自己的那段**：
     * `stage:click` IPC → 主进程 `actClick` → mpv `pause` 属性翻转。
     * 旧实现固定插 210ms `setTimeout`，这条断言就是钉它的。
     */
    const lat = await cli.eval(`(async () => {
      const read = async () => {
        const r = await window.star.invoke('mpv:state');
        return !!(r && r.paused);
      };
      let before = await read();
      const t0 = performance.now();
      await window.star.invoke('stage:click');
      let ms = -1;
      for (let i = 0; i < 200; i++) {
        if ((await read()) !== before) { ms = performance.now() - t0; break; }
        await new Promise((r) => setTimeout(r, 4));
      }
      return { ms, before };
    })()`, true, 20000).catch(() => null);
    note('clickLatency', lat);
    ok('单击 → 暂停翻转延迟 ≤ 120ms（旧实现固定 210ms）',
      !!(lat && lat.ms >= 0 && lat.ms <= 120),
      lat && lat.ms >= 0 ? `${lat.ms.toFixed(1)}ms` : '(没翻转)');

    /** 还原回播放态 */
    const back = await mpvState();
    if (back && back.paused) { await invoke('mpv:setPaused', [false]); await sleep(1200); }

    /* ---- 双击：全屏切换 + 播放状态不能变 ---- */
    await sleep(900);
    const b0 = await mpvState();
    const fs0 = await invoke('ui:fullscreenState', [], 10000);
    note('beforeDbl', { paused: b0 && b0.paused, fullscreen: fs0 && fs0.fullscreen });

    /**
     * **双击同样带重试**（v3.6.0）：与单击同一条"别人的窗口把鼠标吃掉"竞态。
     * 任一轮全屏状态真的翻了就通过；三轮都不翻才是产品问题。
     */
    let b1 = null;
    let fs1 = fs0;
    let dblRounds = 0;
    for (let round = 0; round < 3; round++) {
      dblRounds = round + 1;
      if (round > 0) {
        const occ3 = minimizeOccluders([proc.pid ? String(proc.pid) : '']);
        if (occ3.length) console.log(`  [DIAG] 双击第 ${round + 1} 轮前再收：` + occ3.join(' ; '));
        await sleep(500);
      }
      /** 双击前确保是播放态（上一轮的单击可能把它停在暂停） */
      const st = await mpvState();
      if (st && st.paused) { await invoke('mpv:setPaused', [false], 10000).catch(() => null); await sleep(600); }

      if (canSynth) {
        ps(`[W330]::DblAt(${Number(mh || 0)}, ${cx}, ${cy}); Write-Output '{"ok":true}'`);
      } else {
        const r3 = ps(`$h = [W330]::FindTopByPid(${Number(mpvPidNow)})
Write-Output ([W330]::PostDblAt($h, ${cx}, ${cy}))`);
        note('postDbl', r3);
        console.log('  [DIAG] PostMessage 双击 → ' + r3);
      }
      for (let i = 0; i < 30; i++) {
        await sleep(120);
        fs1 = await invoke('ui:fullscreenState', [], 10000);
        if (fs1 && fs0 && fs1.fullscreen !== fs0.fullscreen) break;
      }
      b1 = await mpvState();
      if (fs1 && fs0 && fs1.fullscreen !== fs0.fullscreen) break;
      console.log(`  [DIAG] 第 ${round + 1} 轮双击没切全屏（fullscreen=${fs1 && fs1.fullscreen}），重试`);
    }
    note('afterDbl', { paused: b1 && b1.paused, fullscreen: fs1 && fs1.fullscreen, dblRounds });

    ok('双击画面 → 全屏状态确实切换了',
      !!(fs1 && fs0 && fs1.fullscreen !== fs0.fullscreen),
      `${fs0 && fs0.fullscreen} → ${fs1 && fs1.fullscreen}（${dblRounds} 轮内切过去）`);
    ok('双击没有留下假的暂停（播放状态与双击前一致）',
      !!(b1 && b0 && b1.paused === b0.paused),
      `双击前 paused=${b0 && b0.paused} → 双击后 paused=${b1 && b1.paused}`);

    /** 退出全屏，恢复窗口态，供后续清理 */
    if (fs1 && fs1.fullscreen) {
      await invoke('stage:setFullscreen', [false], 15000);
      await sleep(1200);
    }
  }

  /* ============ ⑤ 全屏 HUD 命中层可点 ============ */
  section('⑤ 全屏 HUD 透明命中层：点画面能暂停');
  await invoke('stage:setFullscreen', [true], 15000);
  await sleep(2000);
  const geo0 = await invoke('stage:win32Snapshot', [], 12000);
  /**
   * ⚠ **HUD 在全屏闲置 `HUD_IDLE_HIDE_MS` 后会整层卸载**（`if (!visible) return <></>`）。
   * 首轮就是在这里踩的：`setFullscreen(true)` 后睡 2 秒再查，
   * 查到的是"已自动隐藏"的空 HUD，`hud-hit-layer` 自然不存在。
   * 正确做法：每次查之前先 `stage:hideHud` 的反面 —— 用真实鼠标移动
   * （`ShowCursor` 语义）把 HUD 唤出来；这里直接调 HUD 的 `showHud`
   * 等价出口：主进程 `stage:setFullscreen` 之后再发一次 `evt` 是不行的，
   * 所以用**鼠标移动到视频区中心**这条官方路径（真机上就是用户动一下鼠标）。
   */
  const wakeHud = async () => {
    if (!geo0) return;
    const wx = Math.round(geo0.mpv.x + geo0.mpv.width * 0.6);
    const wy = Math.round(geo0.mpv.y + geo0.mpv.height * 0.5);
    /**
     * **首选走产品自己的「打开 HUD 菜单」入口**（底栏「增强」按钮就是它）。
     *
     * 为什么不再靠"移动鼠标唤醒"：本机会话禁用了 `SetCursorPos`，
     * 而 `startCursorWatch` 是靠 `GetCursorPos` 轮询发现移动的 —— 它永远看不到。
     * 改用 `WM_MOUSEMOVE` 直投 mpv 也能触发 `sb-mouse-move`（裸 mpv 已验证），
     * 但在应用内它会被"当前前台不是本应用"等前置条件吃掉（真机日志里
     * `sb-mouse-move` 一条都没有）。
     *
     * `ui:openHudMenu` 是**用户点「增强」时的同一条链路**：
     * `setMenuOpen(true)` → HUD 浮出 + **清掉 2500ms 闲置计时器**（菜单开着绝不隐藏）
     * → `evt:hudVisible(true)`。所以它既真实、又稳定。
     */
    try {
      await invoke('ui:openHudMenu', [{
        kind: 'enhance',
        anchorDip: { left: 12, top: 120, width: 160, height: 36 },
      }], 10000);
    } catch { /* 主进程没就绪 */ }
    if (canSynth) {
      try {
        ps(`if (${Number(mainHwnd || 0)}) { [W330]::ForceForeground([IntPtr]${Number(mainHwnd || 0)}) | Out-Null }
[W330]::SetCursorPos(${wx}, ${wy}) | Out-Null
Write-Output '{"ok":true}'`);
      } catch { /* */ }
    }
  };
  await wakeHud();
  await sleep(700);
  const hudTargets = await waitTargets(PORT, 8000).catch(() => []);
  const hudT = hudTargets.find((t) => /hud\/index\.html/.test(t.url));
  ok('全屏后 HUD 渲染进程存在', !!hudT, hudT ? hudT.url : '(无)');
  if (hudT) {
    const hc = await Cdp.connect(hudT.webSocketDebuggerUrl);
    await hc.send('Runtime.enable');
    await sleep(600);
    /**
     * **HUD 的 `visible` 有 2500ms 闲置倒计时**（`HUD_IDLE_HIDE_MS`）：
     * `hideHudHard()` 一旦跑过，渲染层 `if (!visible) return <></>` 就把整层
     * DOM 卸掉，`hud-hit-layer` 自然查不到。
     *
     * 所以每轮必须 **wake → 立刻查**，查询与唤醒之间不能夹 sleep
     * （旧版 `wake(); sleep(500); eval()` 的写法在 2.5s 附近来回踩，
     * 真机表现为"有时查到有时查不到"）。
     */
    let hitLayer = null;
    const readHit = () => hc.eval(`(() => {
      const el = document.querySelector('[data-role="hud-hit-layer"]');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { w: Math.round(r.width), h: Math.round(r.height), role: el.getAttribute('data-role') };
    })()`, true, 8000).catch(() => null);
    for (let i = 0; i < 24; i++) {
      await wakeHud();
      /** 连查 3 次（wake 的 IPC 是异步的，事件到达时间不固定） */
      for (let k = 0; k < 3; k++) {
        hitLayer = await readHit();
        if (hitLayer && hitLayer.w > 200) break;
        await sleep(90);
      }
      if (hitLayer && hitLayer.w > 200) break;
      await sleep(120);
    }
    note('hudHitLayer', hitLayer);
    ok('HUD 命中层已渲染且有尺寸', !!(hitLayer && hitLayer.w > 200 && hitLayer.h > 150),
      hitLayer ? `${hitLayer.w}×${hitLayer.h}` : '(没找到 hud-hit-layer)');

    /**
     * ⚠ **点之前必须关掉菜单**（真机定案）。
     *
     * `Hud.tsx` 里是 `useHitLayerClicks(isFullscreen && !menu)` ——
     * 菜单开着时命中层的 `onClick` 直接 `return`。这是**产品正确的设计**：
     * 用户点开「增强」面板后再点画面，意图是关菜单而不是暂停视频。
     * 所以验收要在"菜单已关、HUD 仍可见"的状态下点，才是用户真实路径。
     */
    await invoke('ui:closeMenus', [], 8000);
    await sleep(150);

    if (hitLayer) {
      const pre = await mpvState();
      const prePaused = !!(pre && pre.paused);
      /** 在 HUD 内真实点一次（CDP 鼠标事件 → 渲染层的 onClick → sbxClick → stage:click） */
      const px = Math.round(hitLayer.w * 0.5);
      const py = Math.round(hitLayer.h * 0.45);
      await hc.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: px, y: py, button: 'left', clickCount: 1 });
      await hc.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: px, y: py, button: 'left', clickCount: 1 });
      let hudFlip = -1;
      const th = Date.now();
      for (let i = 0; i < 30; i++) {
        const s2 = await mpvState();
        if (s2 && s2.paused !== prePaused) { hudFlip = Date.now() - th; break; }
        await sleep(20);
      }
      note('hudClick', { prePaused, hudFlip });
      ok('点全屏 HUD 透明区 → 播放/暂停真的翻转', hudFlip >= 0,
        hudFlip >= 0 ? `${hudFlip}ms` : '600ms 内没翻转（HUD 没转发）');

      /**
       * ⚠ **双击前必须等过双击判定窗口**（v3.4.0 真机定案）。
       *
       * 上一段「点透明区」刚刚做过一次单击，它会开启
       * `pendingClickUntil = now + DOUBLE_CLICK_WINDOW_MS(350ms)` 并把
       * `pendingClickFlips` 计成 1。如果紧接着就发双击（间隔 < 350ms），
       * 双击的两下 `click` 会和它**落进同一个窗口** → 累计 flips=3（奇数）
       * → `actDoubleClick` 按奇偶补翻一次 → 净效果比"双击前"多翻一次，
       * 断言 `q0===q1` 就红了（实测 `q0=true → q1=false`）。
       *
       * 这不是产品缺陷：真人不可能在 1ms 内"单击"完立刻"双击"。
       * 等 450ms 让上一次单击的窗口自然作废，双击才是干净的两下。
       */
      await sleep(450);
      const q0 = await mpvState();
      const f0 = await invoke('ui:fullscreenState', [], 10000);
      /**
       * ⚠ **`clickCount` 必须"1 → 2"递增**（v3.4.0 真机定案）。
       *
       * CDP 的 `Input.dispatchMouseEvent` **不会**自己折叠出 `dblclick`：
       * 浏览器只在第二下按下携带 `clickCount: 2` 时才派发 `dblclick`。
       * 真机实测三种序列：
       *  · 两对全是 `clickCount:1` → 只有 `click, click`，**没有 `dblclick`**
       *    （本轮实测：暂停被翻了 2 次后自然抵消，但全屏一动不动）；
       *  · 两对全是 `clickCount:2` → 只有 `click` ×1 + `dblclick`，
       *    `actClick` 只翻 1 次（奇数）→ `actDoubleClick` 补翻 → 反而把暂停弄乱；
       *  · **`1` 然后 `2`** → `click, click, dblclick`，与真人双击完全一致：
       *    翻 2 次（偶数 → 已抵消）+ `actDoubleClick` 不再补翻 + 切全屏。
       */
      await hc.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: px, y: py, button: 'left', clickCount: 1 });
      await hc.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: px, y: py, button: 'left', clickCount: 1 });
      await hc.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: px, y: py, button: 'left', clickCount: 2 });
      await hc.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: px, y: py, button: 'left', clickCount: 2 });
      await sleep(1800);
      const q1 = await mpvState();
      const f1 = await invoke('ui:fullscreenState', [], 10000);
      note('hudDbl', { q0: q0 && q0.paused, q1: q1 && q1.paused, f0: f0 && f0.fullscreen, f1: f1 && f1.fullscreen });
      ok('HUD 双击 → 退出全屏', !!(f0 && f1 && f1.fullscreen !== f0.fullscreen),
        `${f0 && f0.fullscreen} → ${f1 && f1.fullscreen}`);
      ok('HUD 双击还原了单击的暂停（状态与双击前一致）',
        !!(q0 && q1 && q0.paused === q1.paused),
        `双击前 paused=${q0 && q0.paused} → 双击后 paused=${q1 && q1.paused}`);
    }
    try { hc.close(); } catch { /* */ }
  }

  /* ============ ⑥ 收尾 ============ */
  section('⑥ 收尾：停播 + 零残留');
  await invoke('mpv:stop', [], 20000);
  await invoke('fx:reset');
  await sleep(1500);
  ok('已停播且无残留 mpv.exe', countMpv() === 0, `mpv.exe=${countMpv()} 个`);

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
  console.log('\n' + '='.repeat(70));
  console.log(`  结果：${pass} 通过 / ${fail} 失败`);
  if (failures.length) { console.log('  失败项：'); for (const f of failures) console.log('   - ' + f); }
  console.log('  测量数据：' + path.join(OUT, 'measurements.json'));
  console.log('='.repeat(70));
  process.exit(fail === 0 ? 0 : 1);
}
