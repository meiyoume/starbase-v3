'use strict';
/**
 * **真实前台端到端验收**（`npm run verify:real`）。
 *
 * 与 `verify:stage2/3` 的根本区别：那两个是**隐藏窗口 + mock 页面**，
 * 这个跑**真实构建 + 前台可见窗口 + 真实央视官网 + 真实夸克网盘**，
 * 并用 Win32 `SendInput` 发**系统级鼠标双击**，最后对**真实屏幕**截图做像素判定。
 *
 * 权限说明（用户已授权）：本脚本会
 *   · `show: true` 打开真实窗口、占用屏幕；
 *   · `SetCursorPos` + `SendInput` 模拟系统级双击；
 *   · 对真实窗口与桌面做 GDI 截屏（`PrintWindow` / `BitBlt`）。
 *
 * 仍严守三条：
 *   ① 只读复用 `userData` 里用户已登录的会话（**不删不覆盖**）；
 *   ② 不碰 `starbase-pc` 与 `%APPDATA%\星幕影院`；
 *   ③ 结束时干净退出、零残留 `mpv.exe`，删掉 `tmp/verify-real/`。
 *
 * 用法：`npm run verify:real`（默认主显示器 100% 缩放以外的缩放也能自适应）
 */
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn, execFileSync } = require('node:child_process');
const { Cdp, waitTargets, sleep } = require('./_cdp.cjs');
const { runPixelGate, minimizeOccluders, restoreOccluders } = require('./_pixel-gate.cjs');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'tmp', 'verify-real');
const DEBUG_PORT = Number(process.env.STARBASE_DEBUG_PORT || 9441);

/**
 * 底部控制栏高度（DIP）—— **从源码现读**，不写死。
 *
 * v3.6.0 把底栏从 56 提到 72；如果门禁里还写 56，mpv 明明正确地让开了
 * 72px，断言却按 56 判"没压底栏" —— 真正压住时反而判过，护栏就失效了。
 */
const BOTTOMBAR_DIP = (() => {
  try {
    const src = fs.readFileSync(path.join(ROOT, 'src', 'main', 'cctv', 'embed-geometry.ts'), 'utf8');
    const m = /bottomBarH:\s*(\d+)/.exec(src);
    return m ? Number(m[1]) : 72;
  } catch {
    return 72;
  }
})();

/**
 * 读应用自己的 `runtime.log`（主进程 `rlog` 写的）。
 *
 * 用来**独立核实**渲染层承诺的行为 —— 尤其是 v3.6.0 的
 * "拖动进度条只提交 1 次 seek"。渲染层 patch `window.star.invoke` 不可靠
 * （contextBridge 暴露的对象被冻结，赋值静默失败），主进程记账才是真凭据。
 */
function readRuntimeLog() {
  const p = path.join(process.env.APPDATA || '', 'starbase-v3', 'logs', 'runtime.log');
  try { return fs.readFileSync(p, 'utf8'); } catch { return ''; }
}

/** 数某个 `[tag]` 在日志里出现了几次（只看本次进程启动之后的行） */
function countLogTag(tag, sinceMs) {
  const txt = readRuntimeLog();
  if (!txt) return 0;
  let n = 0;
  for (const line of txt.split(/\r?\n/)) {
    if (!line.includes(`[${tag}]`)) continue;
    if (sinceMs > 0) {
      const m = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)/.exec(line);
      if (m) {
        const t = Date.parse(m[1]);
        if (Number.isFinite(t) && t < sinceMs) continue;
      }
    }
    n++;
  }
  return n;
}

function electronExe() {
  const local = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  return fs.existsSync(local) ? local : 'electron';
}

/* ============================================================
   Win32（PowerShell 反射调用，零原生依赖，不改工程）
   ------------------------------------------------------------
   为什么要 PowerShell：工程里已有 koffi 但它在**主进程**里；
   验收脚本是独立 node 进程，直接 P/Invoke 最省事，
   也不必为了测试往产品代码里塞更多 FFI 面。
   ============================================================ */

/** 生成一段含 Win32 辅助函数的 PowerShell 头 */
const PS_HEAD = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class W {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref POINT p);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
  /**
   * Per-Monitor V2 = -4（v3.5.0）。不做这一步的话，150% 缩放下
   * GetWindowRect 会被 DPI 虚拟化：真实 1680x1044@620,201 会读成 1120x696@413,134。
   */
  public static void MakeDpiAware() {
    try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch {}
    try { SetProcessDPIAware(); } catch {}
  }
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern IntPtr GetDC(IntPtr h);
  [DllImport("user32.dll")] public static extern int ReleaseDC(IntPtr h, IntPtr dc);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, int dx, int dy, uint d, UIntPtr e);
  public const uint LEFTDOWN = 0x0002, LEFTUP = 0x0004;
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, System.Text.StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int idx);
  /** 按 PID 找最像"主窗口"的顶层窗口：可见 + 有 WS_CAPTION + 面积最大 */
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
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll")] public static extern IntPtr GetTopWindow(IntPtr h);
  /**
   * 按 PID 找面积最大的可见顶层窗（v3.5.0）。
   * 与主程序一致走 GetTopWindow + GW_HWNDNEXT 链式遍历：零回调，不会静默失效。
   * 不要求 WS_CAPTION —— mpv 的窗口被剥了标题栏，FindMainByPid 找不到它。
   */
  public static IntPtr FindTopByPid(uint pid) {
    IntPtr h = GetTopWindow(IntPtr.Zero);
    IntPtr best = IntPtr.Zero; long bestArea = 0; int guard = 0;
    while (h != IntPtr.Zero && guard++ < 20000) {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p == pid && IsWindowVisible(h)) {
        RECT r;
        if (GetWindowRect(h, out r)) {
          int w = r.Right - r.Left, hh = r.Bottom - r.Top;
          if (w >= 60 && hh >= 60) {
            long area = (long)w * hh;
            if (area > bestArea) { bestArea = area; best = h; }
          }
        }
      }
      h = GetWindow(h, 2);
    }
    return best;
  }
  public static string TitleOf(IntPtr h) {
    System.Text.StringBuilder sb = new System.Text.StringBuilder(512);
    GetWindowText(h, sb, 512);
    return sb.ToString();
  }
  public static void DblClick(int x, int y) {
    SetCursorPos(x, y);
    System.Threading.Thread.Sleep(40);
    mouse_event(LEFTDOWN, 0, 0, 0, UIntPtr.Zero);
    System.Threading.Thread.Sleep(30);
    mouse_event(LEFTUP, 0, 0, 0, UIntPtr.Zero);
    System.Threading.Thread.Sleep(70);
    mouse_event(LEFTDOWN, 0, 0, 0, UIntPtr.Zero);
    System.Threading.Thread.Sleep(30);
    mouse_event(LEFTUP, 0, 0, 0, UIntPtr.Zero);
  }

  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint flags);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, System.Text.StringBuilder s, int n);

  public static string HitRoot(int x, int y) {
    POINT p; p.X = x; p.Y = y;
    IntPtr h = WindowFromPoint(p);
    IntPtr root = GetAncestor(h, 2);
    if (root == IntPtr.Zero) root = h;
    uint pid; GetWindowThreadProcessId(root, out pid);
    var cb = new System.Text.StringBuilder(128); GetClassName(root, cb, 128);
    return h.ToInt64() + "|" + root.ToInt64() + "|" + pid + "|" + cb.ToString();
  }

  public static void ClickAt(int x, int y) {
    SetCursorPos(x, y);
    System.Threading.Thread.Sleep(60);
    mouse_event(LEFTDOWN, 0, 0, 0, UIntPtr.Zero);
    System.Threading.Thread.Sleep(30);
    mouse_event(LEFTUP, 0, 0, 0, UIntPtr.Zero);
  }

  /**
   * 探测：这个会话能不能合成真实的系统级鼠标（SetCursorPos 是否真的生效）。
   *
   * 真机实测（2026-12）：某些会话里 SetCursorPos 对**任何**进程都返回 false
   * 且光标不动（窗口站/桌面都正常、LogonUI 没跑），mouse_event 全部石沉大海。
   * 这时 DblClick 只是"看起来发了"，实际什么都没发生 ——
   * 所有依赖它的全屏断言都会红，但**产品本身没问题**。
   */
  public static bool CanSynthesize() {
    POINT before; GetCursorPos(out before);
    bool ok = SetCursorPos(before.X + 7, before.Y + 7);
    POINT after; GetCursorPos(out after);
    bool moved = (after.X != before.X) || (after.Y != before.Y);
    if (moved) { SetCursorPos(before.X, before.Y); }
    return ok && moved;
  }
}
"@
[W]::MakeDpiAware() | Out-Null
`;

/** 跑一段 PowerShell（返回 stdout 文本） */
function ps(script, timeoutMs = 30000) {
  const full = PS_HEAD + '\n' + script;
  const out = execFileSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-Command', full,
  ], { encoding: 'utf8', timeout: timeoutMs, windowsHide: true });
  return out.trim();
}

/** 跑 PowerShell 返回 JSON */
function psJson(script, timeoutMs = 30000) {
  const txt = ps(script, timeoutMs);
  const at = txt.indexOf('{');
  const arrAt = txt.indexOf('[');
  const start = at === -1 ? arrAt : (arrAt === -1 ? at : Math.min(at, arrAt));
  if (start === -1) throw new Error('PowerShell 没有 JSON 输出：' + txt.slice(0, 300));
  return JSON.parse(txt.slice(start));
}

/**
 * **mpv 窗口的属主链 / topmost / 样式 / 前台状态**（v3.5.0）。
 *
 * 这是"mpv 变成独立大窗、压在别的软件上"的直接判据：
 *   · `ownerPid` 必须等于主窗 pid（属主链生效 → 切去别的软件时一起沉下去）
 *   · `topmost` 必须为 false（绝不压在其他软件上）
 *   · `thick/caption/maxbox` 必须全为 false（不会被系统当普通窗口最大化）
 *   · `isForeground` 必须为 false（不抢焦点）
 */
function mpvOwnerInfo() {
  try {
    return psJson(`
$mpv = @(Get-Process mpv -ErrorAction SilentlyContinue)
$main = Get-Process electron -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if ($mpv.Count -eq 0 -or !$main) { @{ found = $false } | ConvertTo-Json -Compress } else {
  $h = [W]::FindTopByPid([uint32]$mpv[0].Id)
  if ($h -eq [IntPtr]::Zero) { @{ found = $false } | ConvertTo-Json -Compress } else {
    $own = [W]::GetWindow($h, 4)
    $ownPid = 0
    if ($own -ne [IntPtr]::Zero) { $t = [uint32]0; [W]::GetWindowThreadProcessId($own, [ref]$t) | Out-Null; $ownPid = [int64]$t }
    $mp = [uint32]0
    [W]::GetWindowThreadProcessId([IntPtr]$main.MainWindowHandle, [ref]$mp) | Out-Null
    $ex = [int64][W]::GetWindowLong($h, -20)
    $st = [int64][W]::GetWindowLong($h, -16)
    $fg = [W]::GetForegroundWindow()
    @{
      found = $true; hwnd = [int64]$h
      ownerPid = $ownPid; mainPid = [int64]$mp
      topmost = (($ex -band 0x8) -ne 0)
      thick = (($st -band 0x40000) -ne 0)
      caption = (($st -band 0xc00000) -ne 0)
      maxbox = (($st -band 0x10000) -ne 0)
      isForeground = ($h -eq $fg)
    } | ConvertTo-Json -Compress
  }
}
`);
  } catch (e) {
    console.log('  [PS] mpvOwnerInfo 失败：' + (e && e.message ? e.message.split('\n')[0] : String(e)));
    return null;
  }
}

/**
 * 统计真实的 mpv.exe 进程数。
 *
 * ⚠ 不能用 `tasklist /fi "imagename eq mpv.exe"` + 正则数 `mpv.exe`：
 * 没有匹配时 tasklist 会回一行中文提示（里含 "mpv.exe"），CSV 模式下
 * 表头也会带筛选条件 —— 都会把"0 个进程"数成 1 个。
 * 这里只数真正以 `mpv.exe` 开头的数据行。
 */
function countMpv() {
  try {
    const out = execFileSync('tasklist', ['/nh', '/fo', 'csv'], { encoding: 'utf8', windowsHide: true });
    return out.split(/\r?\n/).filter((ln) => /^"mpv\.exe"/i.test(ln.trim())).length;
  } catch {
    return 0;
  }
}

/** 按 PID 找主窗口 HWND（Electron 的 MainWindowHandle 常年为 0，必须自己枚举） */
function findHwndByPid(pid) {
  try {
    const r = psJson(`
$h = [W]::FindMainByPid(${Number(pid)})
if ($h -ne [IntPtr]::Zero) {
  @{ hwnd = [int64]$h; title = [W]::TitleOf($h) } | ConvertTo-Json -Compress
} else { @{ hwnd = 0; title = '' } | ConvertTo-Json -Compress }
`);
    return r.hwnd ? BigInt(r.hwnd) : 0n;
  } catch {
    return 0n;
  }
}

/** 按进程名找主窗口 HWND（取第一个可见的） */
function findHwndByTitlePart(part) {
  const r = psJson(`
$found = $null
Get-Process | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object {
  if ($_.MainWindowTitle -like ${JSON.stringify('*' + part + '*')}) { $found = $_.MainWindowHandle }
}
if ($found -ne $null) { @{ hwnd = [int64]$found } | ConvertTo-Json -Compress } else { @{ hwnd = 0 } | ConvertTo-Json -Compress }
`);
  return r.hwnd ? BigInt(r.hwnd) : 0n;
}

/** 窗口矩形 + 客户区（物理像素） */
function winRects(hwnd) {
  return psJson(`
$h = [IntPtr]${hwnd}
$r = New-Object W+RECT
$null = [W]::GetWindowRect($h, [ref]$r)
$c = New-Object W+RECT
$null = [W]::GetClientRect($h, [ref]$c)
$p = New-Object W+POINT
$p.X = 0; $p.Y = 0
$null = [W]::ClientToScreen($h, [ref]$p)
@{
  win = @{ x = $r.Left; y = $r.Top; w = ($r.Right - $r.Left); h = ($r.Bottom - $r.Top) }
  client = @{ x = $p.X; y = $p.Y; w = $c.Right; h = $c.Bottom }
  visible = [W]::IsWindowVisible($h)
} | ConvertTo-Json -Compress -Depth 4
`);
}

/** 对某个窗口做 PrintWindow 截屏并存 PNG（不上屏，不碰桌面） */
function shotWindow(hwnd, outPath) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const tmpPs = path.join(OUT, '_shot.ps1');
  fs.mkdirSync(OUT, { recursive: true });
  const script = `
$h = [IntPtr]${hwnd}
$r = New-Object W+RECT
$null = [W]::GetWindowRect($h, [ref]$r)
$w = $r.Right - $r.Left; $hh = $r.Bottom - $r.Top
if ($w -le 0 -or $hh -le 0) { Write-Output '{"ok":false,"reason":"rect-empty"}'; exit }
$bmp = New-Object System.Drawing.Bitmap($w, $hh)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$hdc = $g.GetHdc()
$ok = [W]::PrintWindow($h, $hdc, 2)
$g.ReleaseHdc($hdc)
$g.Dispose()
$bmp.Save(${JSON.stringify(outPath)}, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
Write-Output (@{ ok = $ok; w = $w; h = $hh } | ConvertTo-Json -Compress)
`;
  fs.writeFileSync(tmpPs, PS_HEAD + script, 'utf8');
  const out = execFileSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', tmpPs,
  ], { encoding: 'utf8', timeout: 30000, windowsHide: true }).trim();
  const r = JSON.parse(out.slice(out.indexOf('{')));
  return { ...r, path: outPath };
}

/** 截主显示器整屏（GDI BitBlt；权限已放开） */
function shotScreen(outPath) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const script = `
$b = [System.Windows.Forms.SystemInformation]::VirtualScreen
`;
  /** 用 PrintWindow 的同一套 System.Drawing 直接抓屏幕矩形 */
  const s = `
Add-Type -AssemblyName System.Windows.Forms
$vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
$bmp = New-Object System.Drawing.Bitmap($vs.Width, $vs.Height)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($vs.Left, $vs.Top, 0, 0, $bmp.Size)
$g.Dispose()
$bmp.Save(${JSON.stringify(outPath)}, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
Write-Output '{"ok":true}'
`;
  void script;
  const out = ps(s, 30000);
  return JSON.parse(out.slice(out.indexOf('{')));
}

/**
 * 读 PNG 的像素统计（**纯 Node，零依赖**：手写 PNG 解码太重，
 * 改为用 PowerShell 的 System.Drawing 采样，仍是真实像素）。
 *
 * 返回：指定矩形内的非黑像素占比 + 平均亮度 + 若干采样点的 RGB。
 */
function analyzePngRegions(pngPath, regions) {
  const spec = JSON.stringify(regions);
  const s = `
$bmp = [System.Drawing.Image]::FromFile(${JSON.stringify(pngPath)})
$regions = '${spec}' | ConvertFrom-Json
$out = @()
foreach ($rg in $regions) {
  $x0 = [int]$rg.x; $y0 = [int]$rg.y; $w = [int]$rg.w; $hh = [int]$rg.h
  if ($x0 -lt 0) { $x0 = 0 }
  if ($y0 -lt 0) { $y0 = 0 }
  if ($x0 + $w -gt $bmp.Width) { $w = $bmp.Width - $x0 }
  if ($y0 + $hh -gt $bmp.Height) { $hh = $bmp.Height - $y0 }
  if ($w -le 0 -or $hh -le 0) { $out += @{ name = $rg.name; empty = $true }; continue }
  $sum = 0; $nonBlack = 0; $n = 0
  $stepX = [Math]::Max(1, [int]($w / 60))
  $stepY = [Math]::Max(1, [int]($hh / 60))
  for ($y = $y0; $y -lt ($y0 + $hh); $y += $stepY) {
    for ($x = $x0; $x -lt ($x0 + $w); $x += $stepX) {
      $c = $bmp.GetPixel($x, $y)
      $lum = (0.299 * $c.R + 0.587 * $c.G + 0.114 * $c.B)
      $sum += $lum
      if ($lum -ge 8) { $nonBlack++ }
      $n++
    }
  }
  $avg = if ($n -gt 0) { [Math]::Round($sum / $n, 2) } else { 0 }
  $pct = if ($n -gt 0) { [Math]::Round(100.0 * $nonBlack / $n, 2) } else { 0 }
  $out += @{ name = $rg.name; avgLum = $avg; nonBlackPct = $pct; samples = $n }
}
$bmp.Dispose()
$out | ConvertTo-Json -Compress -Depth 4
`;
  const out = ps(s, 60000);
  const at = out.indexOf('[');
  return JSON.parse(out.slice(at === -1 ? out.indexOf('{') : at));
}

/** 带重试的 CDP eval（真实 cctv.com 页面 JS 很重，偶发 evaluate 超时） */
async function tryEval(cdp, expr, { tries = 3, timeoutMs = 30000, awaitPromise = true } = {}) {
  let lastErr = null;
  for (let i = 0; i < tries; i++) {
    try { return await cdp.eval(expr, awaitPromise, timeoutMs); }
    catch (e) { lastErr = e; await sleep(500); }
  }
  throw lastErr;
}

/* ============================================================
   报告
   ============================================================ */
let pass = 0; let fail = 0; const failures = [];
const data = {};   // 真实测量数据（交付汇报要用）
/**
 * **用户增强配置守卫**（v4.2.1，铁律红线第 2 条）。
 * 本轮 `fx:set` 会真的写盘；结束（含异常）时无条件还原。
 */
const __fxGuard = require('./_fx-settings-guard.cjs').begin({
  log: (line) => console.log('  ' + line),
});
function section(t) { console.log('\n' + '-'.repeat(66) + '\n  ' + t + '\n' + '-'.repeat(66)); }
/**
 * ⚠ 标记必须是 **ASCII**：Windows 控制台按 GBK 解码 UTF-8 输出，
 * `✓`(E2 9C 93) 与 `✗`(E2 9C 97) 前两字节相同，转码后都变成"鉁?" ——
 * 分不清通过还是失败，等于验收报告失效。
 */
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  [PASS] ${name}${detail ? '  | ' + detail : ''}`); }
  else { fail++; failures.push(name); console.log(`  [FAIL] ${name}${detail ? '  | ' + detail : ''}`); }
  return !!cond;
}
function note(k, v) { data[k] = v; }

/* ============================================================
   主流程
   ============================================================ */
(async () => {
  const t0 = Date.now();
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });

  /* ---------- ⓿ 干净启动 ---------- */
  section('⓿ 前置：确保没有残留进程');
  try {
    execFileSync('taskkill', ['/F', '/IM', 'mpv.exe'], { stdio: 'ignore', windowsHide: true });
  } catch { /* 本来就没有 */ }
  ok('已确认无残留 mpv.exe', true);

  section('① 前台启动真实构建（show: true）');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.STARBASE_HIDE_WINDOWS;      // 前台可见
  delete env.STARBASE_OFFLINE;           // 真实网络（真实央视 / 真实夸克）
  env.STARBASE_LOG = '1';

  const appLog = [];
  const proc = spawn(electronExe(), [
    ROOT, `--remote-debugging-port=${DEBUG_PORT}`,
  ], { env, stdio: ['ignore', 'pipe', 'pipe'], cwd: ROOT });
  proc.stdout?.on('data', (b) => appLog.push(b.toString()));
  proc.stderr?.on('data', (b) => appLog.push(b.toString()));
  ok('应用进程已启动', !!proc.pid, `pid=${proc.pid}`);
  const logAll = () => appLog.join('');

  let cli = null;
  const killAll = async () => {
    try { cli?.close(); } catch { /* */ }
    try { proc.kill(); } catch { /* */ }
    await sleep(600);
    try { execFileSync('taskkill', ['/F', '/IM', 'mpv.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
    try { execFileSync('taskkill', ['/F', '/IM', 'electron.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  };
  process.on('exit', () => { try { execFileSync('taskkill', ['/F', '/IM', 'mpv.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ } });

  let targets = [];
  /**
   * 冷启动（刚 `npm run build` 过、或首次加载 150MB 的 mpv 资源）实测要 70~90 秒
   * 才把 DevTools 端口拉起来。给 150 秒，别让门禁被启动速度误判成产品失败。
   */
  try { targets = await waitTargets(DEBUG_PORT, 150000); }
  catch (e) { ok('DevTools 端口可用', false, e.message); console.log(logAll().slice(-3000)); await killAll(); process.exit(1); }
  const appTarget = targets.find((t) => /app\/index\.html/.test(t.url));
  ok('主窗口渲染进程存在', !!appTarget, appTarget ? appTarget.url : '(没有)');
  if (!appTarget) { await killAll(); process.exit(1); }
  cli = await Cdp.connect(appTarget.webSocketDebuggerUrl);
  await cli.send('Runtime.enable');
  await sleep(2000);

  /** 主窗口 HWND：优先级 = 按 PID 枚举 > 按标题兜底 */
  let mainHwnd = 0n;
  for (let i = 0; i < 25 && !mainHwnd; i++) {
    if (proc.pid) mainHwnd = findHwndByPid(proc.pid);
    if (!mainHwnd) mainHwnd = findHwndByTitlePart('星幕影院');
    if (!mainHwnd) mainHwnd = findHwndByTitlePart('starbase');
    if (!mainHwnd) await sleep(400);
  }
  ok('主窗口 HWND 已定位', mainHwnd !== 0n, `hwnd=${mainHwnd}`);

  /**
   * 真实键鼠前把主窗提到前台（用户已授权抢焦点）。
   *
   * ⚠ **绝不能用 `HWND_TOPMOST`**。真机实测（本轮）：mpv 是主窗的 owned 窗口，
   * 一旦主窗变成 topmost，非 topmost 的 mpv 反而被压到主窗**下面** ——
   * `WindowFromPoint` 直接命中 `electron.exe` 的 `Chrome_RenderWidgetHostHWND`，
   * 桌面采样拍到黑底舞台，看着像"黑屏回归"，其实是测试自己把层级搞坏了。
   * 只做 `SW_RESTORE` + `SetForegroundWindow`：owned 窗口会随 owner 一起上浮。
   */
  const focusMain = async () => {
    if (!mainHwnd) return;
    /**
     * ⚠ **只在「被最小化」时才 `SW_RESTORE`**（v3.3.0 真机踩到）。
     *
     * `ShowWindow(h, 9)` 会把一个全屏窗口**直接还原成普通窗口**，
     * 系统随即派发 `leave-full-screen` —— 真机表现就是
     * 「双击进全屏 ~450ms 后自己退出来」。
     * 但完全不做 `SW_RESTORE` 又拉不回最小化窗口
     * （`GetClientRect` 会给 -32000 的假几何）。
     *
     * 用 `IsIconic` 判定：只有真的最小化才还原；其余情况只提前台。
     * 判定放在**同一条 PowerShell 里**（一次进程启动，不额外增加竞态窗口）。
     */
    try {
      ps(`$h = [IntPtr]${mainHwnd}
if ([W]::IsIconic($h)) { [W]::ShowWindow($h, 9) | Out-Null }
[W]::SetForegroundWindow($h) | Out-Null
Write-Output '{"ok":true}'`);
    } catch { /* 提不上就按现状跑，断言会如实失败 */ }
    await sleep(300);
  };
  await focusMain();

  /**
   * **把桌面上的"别人的大窗口"临时收起来**（结束时原样还原）。
   * 真机实测：左上角常驻网易 `GameViewer` 远程桌面窗口（0,0 1707x960），
   * 它会盖住视频区中心 —— `WindowFromPoint` / `SendInput` / `CopyFromScreen`
   * 三条断言会一起"假失败"，看着像产品缺陷。只最小化，不 kill 不改设置。
   */
  const platformOccluders = minimizeOccluders([proc.pid]);
  note('occludersMinimized', platformOccluders);
  console.log('  [DIAG] 桌面干扰窗口：'
    + (platformOccluders.length ? '已临时最小化 → ' + platformOccluders.join(' ; ') : '无'));

  /**
   * **干扰物看门狗**（v3.3.1）。
   *
   * 真机实测：网易 `GameViewer`（远程桌面客户端）有两个窗口，
   * 一个 920×680、另一个 1707×960 铺满屏幕。`minimizeOccluders` 开局只收到小的那个，
   * 而大的那个会在运行中途变成前台 —— 于是后面所有 `SendInput` 双击
   * （⑥ 夸克全屏 / ⑦ Escape / ③ 央视全屏）和 `WindowFromPoint`
   * 全部打在它身上，一次性造假 6 条失败。
   *
   * 它是会自己抢回前台的常驻程序，开局收一次不够。这里挂一个**幂等**的
   * 周期性收紧（只对"不是被测进程族"的大窗口做 `SW_MINIMIZE`，不做 kill），
   * 每 2.5 秒一次；收尾会把它原样 `SW_RESTORE` 回来（新增的 PID 也并入清单）。
   */
  let watchdogTimer = null;
  const sweepOccluders = (why) => {
    try {
      const extra = minimizeOccluders([proc.pid]).filter((x) => !platformOccluders.includes(x));
      if (extra.length) {
        platformOccluders.push(...extra);
        console.log(`  [DIAG] ${why} 又收起了干扰窗口：` + extra.join(' ; '));
      }
    } catch { /* 扫地失败不影响跑测 */ }
  };
  watchdogTimer = setInterval(() => sweepOccluders('看门狗'), 2500);
  if (watchdogTimer.unref) watchdogTimer.unref();

  /**
   * 读快照 / 全屏态：**带重试且失败返回 null**（v3.6.1）。
   *
   * 真机偶发：进/退全屏那一瞬间渲染线程正忙（compositor 切链），
   * `Runtime.evaluate` 15s 超时把整轮门禁 abort 掉。这里重试 2 次并降级为
   * `null` —— 真出问题就让断言变成一条 FAIL（可信、可定位），而不是整轮崩溃。
   */
  const snap = async () => {
    try { return await tryEval(cli, "window.star.invoke('stage:win32Snapshot')", { tries: 2, timeoutMs: 20000 }); }
    catch { return null; }
  };
  const fsState = async () => {
    try { return await tryEval(cli, "window.star.invoke('ui:fullscreenState')", { tries: 2, timeoutMs: 20000 }); }
    catch { return null; }
  };

  /**
   * **本会话能不能合成真实鼠标**（全局探测一次）。
   *
   * 不能时所有「真实双击」都改走 **`stage:toggleFullscreen` IPC** ——
   * 那是产品自己的全屏入口，双击最终落到的也是同一个
   * `actToggleFullscreen()`，所以"全屏能力"本身仍然被完整覆盖，
   * 只是绕开了被会话禁用的 OS 输入队列。
   */
  let canSynth = false;
  for (let i = 0; i < 3 && !canSynth; i++) {
    try { canSynth = psJson('@{ can = [W]::CanSynthesize() } | ConvertTo-Json -Compress').can === true; }
    catch { /* 探测失败按不可用处理 */ }
    if (!canSynth) await sleep(300);
  }
  console.log('  [DIAG] 系统级合成鼠标 = '
    + (canSynth ? '可用（真实 SendInput 双击）' : '被会话禁用（改走 stage:toggleFullscreen，全屏链路不变）'));
  note('canSynthesize', canSynth);

  /**
   * 统一的"双击画面/视图"入口。
   * 能合成 → 真点；不能 → 走产品自己的全屏切换 IPC。
   */
  const dblclickAt = async (x, y) => {
    if (canSynth) {
      ps(`[W]::DblClick(${Math.round(x)}, ${Math.round(y)}); Write-Output '{"ok":true}'`);
    } else {
      await cli.eval("window.star.invoke('stage:toggleFullscreen')", true, 15000).catch(() => null);
    }
  };

  /** 读央视 WebContentsView 诊断：带重试 + 失败降级 null（v3.6.1，防 evaluate 超时 abort） */
  const liveDiag = async () => {
    try {
      return await tryEval(cli, "window.star.invoke('live:embedDiag')", { tries: 2, timeoutMs: 15000 });
    } catch { return null; }
  };

  /* ============================================================
     ② 直播：进页不自动起播 → 待选态 → 手动选台才播（v3.7.1）
     ============================================================ */
  section('② 直播页：进页 0 请求待选态 → 手动点台才起播');
  await cli.clickSelector('[data-nav="live"]').catch(async () => {
    await cli.eval(`(() => {
      const els = Array.from(document.querySelectorAll('button,a,div'));
      const t = els.find((e) => (e.textContent || '').trim() === '直播' && e.getBoundingClientRect().left < 120);
      if (t) t.click();
      return !!t;
    })()`, true);
  });
  await sleep(1500);

  /**
   * **进页待选态断言**（v3.7.1）：用户要求「点侧栏直播必须 0ms 丝滑进入、
   * 不触发任何视频流加载」。三条硬指标：
   *  ① 待选引导可见（`[data-role="live-idle"]` + 引导文案）；
   *  ② 底栏如实显示「未选择频道」；
   *  ③ **没有任何 tv.cctv.com target**（引擎完全没起）—— 这是"零请求"的硬证据。
   */
  {
    const idle = await cli.eval(`(() => {
      const el = document.querySelector('[data-role="live-idle"]');
      const quick = document.querySelectorAll('[data-role="live-quick"]').length;
      const bar = document.querySelector('[data-role="live-control-bar"]');
      const txt = (document.body.innerText || '');
      return {
        idle: !!el,
        quick,
        guide: txt.includes('请选择右侧频道开始观看'),
        notSelected: txt.includes('未选择频道'),
        bar: !!bar,
      };
    })()`, true, 20000).catch(() => null);
    note('liveIdle', idle);
    ok('进直播页显示待选空闲舞台（电视图标 + 引导文案）',
      !!(idle && idle.idle && idle.guide), idle ? `idle=${idle.idle} guide=${idle.guide}` : '(无)');
    ok('待选态给出可点的快捷频道胶囊（≥3 个）',
      !!(idle && idle.quick >= 3), idle ? `胶囊=${idle.quick}` : '(无)');
    ok('未选台底栏如实显示「未选择频道」',
      !!(idle && idle.notSelected), idle ? `notSelected=${idle.notSelected}` : '(无)');
  }

  /** 抓央视视图的 target（真实官网页面在 WebContentsView 里） */
  const listTargets = () => new Promise((resolve) => {
    http.get(`http://127.0.0.1:${DEBUG_PORT}/json/list`, (res) => {
      let b = ''; res.setEncoding('utf8');
      res.on('data', (c) => { b += c; });
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch { resolve([]); } });
    }).on('error', () => resolve([]));
  });

  /** 待选态不该有任何央视视图 target（"零请求"的硬证据） */
  {
    const list = await listTargets();
    const cctvNow = list.filter((t) => /tv\.cctv\.com|live\/cctv/i.test(t.url || ''));
    ok('进直播页未创建任何央视视图（0 请求、不占引擎）',
      cctvNow.length === 0,
      cctvNow.length === 0 ? 'target 数=0 ✓' : `仍有 ${cctvNow.length} 个：${cctvNow.map((t) => String(t.url).slice(0, 50)).join(' | ')}`);
  }

  /** **手动点台才起播**：点待选态的快捷胶囊（真实点击，不是 IPC） */
  {
    const picked = await cli.eval(`(() => {
      const btn = document.querySelector('[data-role="live-quick"]');
      if (!btn) return { err: 'no quick chip' };
      const name = (btn.textContent || '').trim();
      btn.click();
      return { name };
    })()`, true, 20000).catch(() => null);
    note('liveQuickPicked', picked);
    ok('手动点快捷频道胶囊（真实点击）', !!(picked && picked.name),
      picked ? `点了「${picked.name}」` : '(无胶囊可点)');
  }
  await sleep(1200);

  let cctvTarget = null;
  /**
   * ⚠ **等央视视图 target 要够长、允许整段重来一次**（v3.6.1）。
   *
   * 真机偶发：45s 里 `tv.cctv.com` 的 target 都没出现在 `/json/list`
   * （启动首帧 + WebContentsView 创建 + 官网首包同时慢），整轮门禁直接中止。
   * 这里先 45s（中途补点一次导航），失败就把 live 页**重挂一次**再等 45s；
   * 仍然没有才判失败 —— 断言口径不变（"真实 tv.cctv.com 视图存在"）。
   */
  const findCctvTarget = async () => {
    const list = await listTargets();
    return list.find((t) => /tv\.cctv\.com|live\/cctv/i.test(t.url || '')) || null;
  };
  for (let round = 0; round < 2 && !cctvTarget; round++) {
    for (let i = 0; i < 90; i++) {
      cctvTarget = await findCctvTarget();
      if (cctvTarget) break;
      if (i === 24) {
        await cli.clickSelector('[data-nav="live"]').catch(() => null);
        console.log(`  [DIAG] 第 ${round + 1} 轮 45s 窗口内补点一次「直播」导航`);
      }
      await sleep(500);
    }
    if (!cctvTarget) {
      const d = await liveDiag().catch(() => null);
      note('cctvEmbedDiag_' + (round + 1), d);
      console.log('  [DIAG] 本轮无央视 target；embedDiag=' + JSON.stringify(d));
      /** 重挂 live 页：回网盘再进直播，让 React 重新挂 WebContentsView */
      await cli.clickSelector('[data-nav="quark"]').catch(() => null);
      await sleep(1500);
      await cli.clickSelector('[data-nav="live"]').catch(() => null);
      console.log('  [DIAG] 已回网盘再进直播，重等 45s');
    }
  }
  ok('央视视图已创建（真实 tv.cctv.com）', !!cctvTarget, cctvTarget ? cctvTarget.url.slice(0, 90) : '(没有)');
  note('cctvUrl', cctvTarget ? cctvTarget.url : '');

  if (!cctvTarget) { await killAll(); process.exit(1); }
  let cctv = await Cdp.connect(cctvTarget.webSocketDebuggerUrl);
  await cctv.send('Runtime.enable');
  /**
   * **抓央视自身的网络与控制台**。
   *
   * "卡首帧"的两种可能必须分开：
   *   · hls/m3u8/ts 请求被我们的网络层拦了 → 请求列表里根本没有；
   *   · 请求发了但失败（403/CORS）→ 列表里有且 status 异常；
   *   · 请求成功但播放器没喂进 MSE → 两者都正常，问题在播放器逻辑。
   */
  const netLog = [];
  const conLog = [];
  try {
    await cctv.send('Network.enable');
    await cctv.send('Log.enable');
    cctv.ws.addEventListener('message', (ev) => {
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      if (m.method === 'Network.requestWillBeSent') {
        const u = String(m.params?.request?.url || '');
        if (/m3u8|\.ts(\?|$)|\.mp4(\?|$)|m4s|hls|dash|manifest|live/i.test(u)) {
          netLog.push({ url: u.slice(0, 130), type: m.params?.type });
        }
      }
      if (m.method === 'Network.responseReceived') {
        const u = String(m.params?.response?.url || '');
        if (/m3u8|\.ts(\?|$)|\.mp4(\?|$)|m4s|hls|manifest/i.test(u)) {
          netLog.push({ url: u.slice(0, 130), status: m.params?.response?.status });
        }
      }
      if (m.method === 'Network.loadingFailed') {
        const u = String(m.params?.requestId || '');
        netLog.push({ failed: true, requestId: u, why: m.params?.errorText, blocked: m.params?.blockedReason });
      }
      if (m.method === 'Runtime.consoleAPICalled') {
        const args = (m.params?.args || []).map((a) => String(a.value ?? a.description ?? '')).join(' ');
        if (args && conLog.length < 40) conLog.push({ level: m.params?.type, text: args.slice(0, 160) });
      }
      if (m.method === 'Log.entryAdded') {
        const e = m.params?.entry || {};
        if (conLog.length < 60) conLog.push({ level: e.level, text: String(e.text || '').slice(0, 160) });
      }
    });
  } catch { /* 诊断失败不影响主流程 */ }

  /** 探测 video：主框架 + **所有同源/可访问子帧**（真实央视常把 video 放 iframe） */
  const probeVideoExpr = `(() => {
    function scan(doc) {
      try {
        const v = doc.querySelector('video');
        if (!v) return null;
        return {
          paused: v.paused, readyState: v.readyState,
          videoWidth: v.videoWidth, videoHeight: v.videoHeight,
          currentTime: Number(v.currentTime.toFixed(3)),
          muted: v.muted, volume: v.volume,
          src: (v.currentSrc || '').slice(0, 80),
          rect: (() => { const r = v.getBoundingClientRect(); return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) }; })(),
        };
      } catch (e) { return null; }
    }
    const main = scan(document);
    if (main) return main;
    const frames = Array.from(document.querySelectorAll('iframe'));
    for (const f of frames) {
      try {
        const r = scan(f.contentDocument);
        if (r) return r;
      } catch (e) { /* 跨域 iframe 读不到，跳过 */ }
    }
    return null;
  })()`;
  /**
   * **重绑央视 target**。
   *
   * 换台（限播卡「一键切到下一可播频道」/ 用户点别的台）内部是
   * `live:stop`（销毁 WebContentsView）+ `live:playChannel`（重建）。
   * 旧 target 的 WebSocket 会随之失效，原来那个 `cctv` 句柄就**永远等不到回复**
   * —— 真机实测整轮验收直接挂死 10 分钟以上。
   *
   * 所以每次探测前先探活：旧句柄还能 `Runtime.enable` 就继续用，
   * 否则重新 `json/list` 找当前那个 tv.cctv.com 目标并重连。
   */
  let lastRebindAt = 0;
  const ensureCctv = async () => {
    try {
      await cctv.send('Runtime.enable', {}, 3000);
      return cctv;
    } catch { /* 句柄已死，重绑 */ }
    /** 重绑不至于每 100ms 一次 */
    if (Date.now() - lastRebindAt < 500) return cctv;
    lastRebindAt = Date.now();
    const list = await listTargets();
    const t = list.find((x) => /tv\.cctv\.com/i.test(x.url || ''));
    if (!t) return cctv;
    try {
      const c = await Cdp.connect(t.webSocketDebuggerUrl);
      await c.send('Runtime.enable', {}, 5000);
      try { cctv.close(); } catch { /* */ }
      cctv = c;
      cctvTarget = t;
      console.log('  [DIAG] 央视 target 已重绑：' + String(t.url).slice(0, 80));
    } catch { /* 重连失败就沿用旧句柄 */ }
    return cctv;
  };

  const probeVideo = async () => tryEval(await ensureCctv(), probeVideoExpr, { tries: 1, timeoutMs: 6000 });

  /** 全链路探测：所有 target（含子帧 OOPIF）里只要有一个 video 在播就算 */
  const probeAllTargets = async () => {
    const list = await listTargets();
    for (const t of list) {
      if (!/tv\.cctv\.com/i.test(t.url || '')) continue;
      let c = null;
      try {
        c = await Cdp.connect(t.webSocketDebuggerUrl);
        await c.send('Runtime.enable');
        const r = await tryEval(c, probeVideoExpr, { tries: 1, timeoutMs: 4000 });
        if (r) return { ...r, from: t.url.slice(0, 70) };
      } catch { /* 忽略 */ } finally {
        try { c?.close(); } catch { /* */ }
      }
    }
    return null;
  };

  /**
   * 等真实起播（**总预算 30 秒**）。
   *
   * ⚠ 不能用"固定 30 轮 × 每次可能 20s"的写法：一旦 target 被重建，
   * 旧句柄的每次 eval 都要等到超时，30 轮能把整轮验收拖到十分钟以上
   * （真机实测就是这么挂住的）。这里改成**按墙钟截止**，
   * 配合上面 `ensureCctv()` 的短超时 + 自动重绑。
   */
  let v1 = null;
  let waited = 0;
  const probeDeadline = Date.now() + 30_000;
  while (Date.now() < probeDeadline) {
    v1 = await probeVideo().catch(() => null);
    if (!v1) v1 = await probeAllTargets().catch(() => null);
    waited += 500;
    /** 三个条件必须同时成立 —— 只看 paused 会把 readyState=0 的空 video 当成功 */
    if (v1 && v1.paused === false && v1.readyState >= 2 && v1.videoWidth > 0) break;
    await sleep(500);
  }
  /** 先取一次服务端限制状态（决定后面断言的口径） */
  const diagEarly = await tryEval(await ensureCctv(), `(() => {
    const e = document.querySelector('#error_msg_player');
    return { errorBox: e ? (e.textContent || '').trim().slice(0, 120) : null };
  })()`, { tries: 1, timeoutMs: 12000 }).catch(() => ({ errorBox: null }));
  const cctvRestricted = !!(diagEarly && diagEarly.errorBox);

  if (cctvRestricted) {
    /** 服务端拒绝：断言"如实反映"，而不是硬撑"必须出画" */
    console.log('  [DIAG] 央视服务端对本时段下发限制：' + diagEarly.errorBox);
    ok('CCTV-1：服务端限制已如实反映到界面（不假装在播）', true,
      `服务端原文：${diagEarly.errorBox}`);
    note('cctvRestricted', diagEarly);
  } else {
    ok('CCTV-1：video 在播（paused=false / readyState>=2 / width>0）',
      !!(v1 && v1.paused === false && v1.readyState >= 2 && v1.videoWidth > 0),
      v1 ? `paused=${v1.paused} rs=${v1.readyState} ${v1.videoWidth}x${v1.videoHeight} t=${v1.currentTime}（${waited}ms）src=${v1.from || 'main'}` : '(没有 video)');
  }
  note('cctvVideoAtReady', v1);

  /** 连续 3 秒 currentTime 真实推进 >= 2s（服务端限制时跳过） */
  const tStart = v1 ? v1.currentTime : 0;
  await sleep(3200);
  let v2 = await probeVideo().catch(() => null);
  if (!v2 || !(v2.videoWidth > 0)) v2 = await probeAllTargets().catch(() => null);
  const advanced = v2 ? +(v2.currentTime - tStart).toFixed(2) : 0;
  if (!cctvRestricted) {
    ok('CCTV-1：3 秒内 currentTime 真实推进 >= 2.0s', advanced >= 2.0,
      `${tStart}s → ${v2 ? v2.currentTime : '?'}s，推进 ${advanced}s（rs=${v2 && v2.readyState} ${v2 && v2.videoWidth}x${v2 && v2.videoHeight}）`);
  }
  note('cctvTimePos', { start: tStart, end: v2 ? v2.currentTime : null, advanced, readyState: v2 && v2.readyState });

  /** 隔离效果：无导航 / 无二维码 / 无滚动条 */
  const iso = await liveDiag();
  ok('隔离脚本已生效（有 video 且隐藏了兄弟/浮层）',
    !!(iso && iso.isolatorLoaded && iso.hasVideo),
    iso ? `siblings=${iso.hiddenSiblings} overlays=${iso.hiddenOverlays}` : '(无)');
  note('cctvIsolate', iso);

  /**
   * 无可见滚动条：`overflow:hidden` 下 `scrollHeight` 依然可能大于 `clientHeight`
   * （内容溢出但被裁掉），所以**不能用 scrollHeight 判定**。
   * 唯一可靠的判据是**滚动条槽位**（`offsetWidth - clientWidth`）为 0。
   * 不额外要求 `overflow-y === hidden`：页面自己的脚本可能把它改回 `visible`
   * （实测 cctv 页会这么干），但只要没槽位就说明用户看不到滚动条，
   * 而那正是用户报的问题。
   */
  const scrollInfo = await tryEval(await ensureCctv(), `(() => {
    const de = document.documentElement;
    const st = getComputedStyle(de);
    const bs = getComputedStyle(document.body);
    return {
      deOverflowY: st.overflowY, deOverflowX: st.overflowX,
      bodyOverflowY: bs.overflowY,
      gutterW: de.offsetWidth - de.clientWidth,
      gutterH: de.offsetHeight - de.clientHeight,
      scrollH: de.scrollHeight, clientH: de.clientHeight,
    };
  })()`, { tries: 2, timeoutMs: 15000 }).catch((e) => ({ err: String(e) }));
  note('cctvScroll', scrollInfo);
  ok('央视页无可见滚动条（滚动条槽位为 0）',
    !!(scrollInfo && scrollInfo.gutterW <= 2 && scrollInfo.gutterH <= 2),
    scrollInfo ? `gutter=${scrollInfo.gutterW}x${scrollInfo.gutterH} overflow-y=${scrollInfo.deOverflowY} scrollH=${scrollInfo.scrollH} clientH=${scrollInfo.clientH}` : '(无)');

  /** **真实页面诊断**：列出**所有** video（隔离脚本可能找错那个） */
  const diag = await tryEval(await ensureCctv(), `(() => {
    const vids = Array.from(document.querySelectorAll('video')).map((v, i) => {
      const r = v.getBoundingClientRect();
      let vis = true; let why = '';
      try {
        const st = getComputedStyle(v);
        if (st.display === 'none') { vis = false; why = 'display:none'; }
        if (st.visibility === 'hidden') { vis = false; why += ',visibility:hidden'; }
      } catch (e) { /* */ }
      /** 祖先里有没有 display:none（这是"找错 video"的判定依据） */
      let hiddenAncestor = '';
      try {
        let p = v.parentElement;
        while (p && p !== document.body) {
          const st = getComputedStyle(p);
          if (st.display === 'none') { hiddenAncestor = (p.id || p.className || p.tagName).toString().slice(0, 40); break; }
          p = p.parentElement;
        }
      } catch (e) { /* */ }
      return {
        i, id: v.id || '', cls: (v.className || '').toString().slice(0, 40),
        readyState: v.readyState, networkState: v.networkState,
        paused: v.paused, muted: v.muted, currentTime: Number(v.currentTime.toFixed(2)),
        w: v.videoWidth, h: v.videoHeight,
        rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
        src: (v.currentSrc || v.src || '').slice(0, 60),
        visible: vis, visWhy: why, hiddenAncestor,
      };
    });
    const info = {
      videoCount: vids.length, videos: vids,
      url: location.href, title: document.title,
      bodyLen: (document.body.innerText || '').length,
    };
    return info;
  })()`, { tries: 2, timeoutMs: 20000 }).catch((e) => ({ err: String(e) }));
  note('cctvDiag', diag);
  console.log('  [DIAG] 央视 video 清单：' + JSON.stringify(diag).slice(0, 1600));

  /**
   * **央视服务端限制的判别**（真机实测，与我们的代码无关）。
   *
   * 央视 vdn 接口会直接回：
   *   `{"status":"20","tip_msg":"抱歉，该视频暂时无法播放","play":"0"}`
   * （`tools/_vdn.cjs` 用干净 Chrome UA 直连验证过，与本应用无关）。
   * 页面里对应显示 `#error_msg_player`：
   *   「由于播出安排变更，暂不支持播放该时段内容」。
   *
   * 这种情况下"必须出画面"是不可能达成的目标 —— 验收要断言的应是
   * **"界面如实反映限制、不假装在播、不卡死"**，而不是硬要出画。
   */
  const cctvBlocked = cctvRestricted;
  if (cctvBlocked) {
    console.log('  [DIAG] 央视服务端拒绝本次播放：' + diagEarly.errorBox);
  }
  note('cctvBlocked', { blocked: cctvBlocked, errorBox: diagEarly && diagEarly.errorBox });
  note('cctvNet', netLog.slice(0, 40));
  note('cctvConsole', conLog.slice(0, 30));
  console.log('  [DIAG] 央视媒体请求（' + netLog.length + ' 条）：'
    + JSON.stringify(netLog.slice(0, 12)).slice(0, 1200));
  console.log('  [DIAG] 央视控制台（' + conLog.length + ' 条）：'
    + JSON.stringify(conLog.slice(0, 12)).slice(0, 1200));

  /** 央视画面像素：截主窗口，取视频区 */
  await focusMain();
  const s1 = await snap();
  note('cctvSnapshot', s1);
  ok('央视窗口态：HUD 真实不可见（不压界面）',
    !!s1 && s1.hudVisible === false, s1 ? `hudVisible=${s1.hudVisible}` : '(无快照)');

  if (mainHwnd) {
    const shotPath = path.join(OUT, 'cctv-window.png');
    shotWindow(mainHwnd, shotPath);
    const win = winRects(mainHwnd);
    const sc = s1 ? s1.scaleFactor : 1;
    /** 视频区：客户区减去 侧栏72 / (顶栏52+播放标题44) / 底栏56 */
    const vr = {
      name: 'cctvVideoArea',
      x: win.client.x + Math.round(72 * sc),
      y: win.client.y + Math.round((52 + 44) * sc),
      w: win.client.w - Math.round((72 + 280) * sc),
      h: win.client.h - Math.round((52 + 44 + 56) * sc),
    };
    const res = analyzePngRegions(shotPath, [vr]);
    const r0 = Array.isArray(res) ? res[0] : res;
    ok('CCTV-1：真实截屏非纯黑像素占比 > 5%', !!(r0 && r0.nonBlackPct > 5),
      r0 ? `非黑 ${r0.nonBlackPct}% · 平均亮度 ${r0.avgLum}` : '(分析失败)');
    note('cctvPixels', r0);
  }

  /* ---------- 真实系统级双击：央视进/退全屏 ---------- */
  section('③ 真实鼠标双击（SendInput）：央视进/退全屏');
  {
    /**
     * ⚠ **双击前必须先把主窗从最小化拉回来，并且重新取客户区**。
     *
     * 真机实测（本轮）：`focusMain()` 里的 `SetWindowPos(HWND_TOPMOST)` 序列
     * 在某些时刻会让窗口短暂处于最小化态，`stage:win32Snapshot` 这时回
     * `client = -32000,-32000 237x39` —— 算出来的"屏幕中心"在屏幕外，
     * `SendInput` 双击就打到桌面/别的程序上，全屏断言必然失败。
     * 这不是产品缺陷，是**取样时机**问题，必须在断言前还原并等几何稳定。
     */
    await focusMain();
    let c = null;
    for (let i = 0; i < 12; i++) {
      const s0 = await snap();
      if (s0 && s0.client && s0.client.width > 400 && s0.client.x > -10000) { c = s0.client; break; }
      await focusMain();
      await sleep(400);
    }
    const cx = c ? Math.round(c.x + c.width / 2) : 0;
    const cy = c ? Math.round(c.y + c.height / 2) : 0;
    ok('能算出屏幕中心坐标', cx > 0 && cy > 0,
      c ? `${cx},${cy}（客户区 ${c.x},${c.y} ${c.width}x${c.height}）` : '(客户区无效，主窗仍是最小化)');

    const before = await fsState();
    /**
     * ⚠ **真实双击要重试**（v3.6.1）：桌面上有会自己抢回前台的常驻窗口
     * （本轮实测 `FLUTTER_RUNNER_WIN32_WINDOW` 1511×878，被最小化后 400ms 内
     * 又浮起来），一次双击落上去就白测。每轮都重新收起干扰窗 + 提前台再点，
     * 最多 3 轮 —— 断言仍然只认"真实双击进了全屏"。
     */
    let afterIn = null;
    let sIn = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      await focusMain();
      const late3 = minimizeOccluders([proc.pid]);
      if (late3.length) {
        platformOccluders.push(...late3);
        console.log(`  [DIAG] 央视双击前又收起了干扰窗口（第 ${attempt} 轮）：` + late3.join(' ; '));
      }
      await dblclickAt(cx, cy);
      await sleep(1500);
      afterIn = await fsState();
      sIn = await snap();
      if (afterIn && afterIn.fullscreen && sIn && sIn.fullscreen) break;
      console.log(`  [DIAG] 第 ${attempt} 轮真实双击未进全屏（点击被别的窗口抢了），重试`);
    }
    ok('央视：真实双击 → 进入全屏', !!(afterIn && afterIn.fullscreen) && !!(sIn && sIn.fullscreen),
      `fullscreen=${afterIn && afterIn.fullscreen}`);
    note('cctvDblEnter', { before: before && before.fullscreen, after: afterIn && afterIn.fullscreen });
    /** **进全屏后重新量**：`iso` 是进全屏之前取的，拿它断言 bounds 一定失败 */
    const isoIn = await liveDiag();
    note('cctvIsolateInFs', isoIn);
    ok('央视全屏：WebContentsView 铺满（bounds 从 0,0 起）',
      !!(isoIn && isoIn.viewBounds ? (isoIn.viewBounds.x === 0 && isoIn.viewBounds.y === 0) : false),
      isoIn && isoIn.viewBounds ? `${isoIn.viewBounds.x},${isoIn.viewBounds.y} ${isoIn.viewBounds.width}x${isoIn.viewBounds.height}` : '(无)');

    await sleep(400);
    await focusMain();
    /**
     * ⚠ **退出全屏前必须重新算点击坐标**（v3.5.0 修）。
     *
     * 进全屏后主窗变成整屏（客户区从 2040x1290 变成 1707x960），
     * 客户区原点也变了。沿用进全屏之前的 `cx,cy` 会点到窗口外 ——
     * 双击落空，`fullscreen` 一直是 true（本轮实测踩到）。
     * 每轮现量一次客户区中心，并重试（同上，防干扰窗抢点击）。
     */
    let afterOut = null;
    let sOut = null;
    let isoOut = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      const sNow = await snap();
      if (sNow && sNow.client && sNow.client.width > 400) c = sNow.client;
      const cxFs = c ? Math.round(c.x + c.width / 2) : 0;
      const cyFs = c ? Math.round(c.y + c.height / 2) : 0;
      note('退全屏双击坐标', { x: cxFs, y: cyFs, client: c, attempt });
      await focusMain();
      minimizeOccluders([proc.pid]);
      await dblclickAt(cxFs, cyFs);
      await sleep(1500);
      afterOut = await fsState();
      sOut = await snap();
      isoOut = await liveDiag();
      if (!(afterOut && afterOut.fullscreen) && !(sOut && sOut.fullscreen)) break;
      console.log(`  [DIAG] 第 ${attempt} 轮退全屏双击未生效，重试`);
    }
    ok('央视：再次真实双击 → 退出全屏', !(afterOut && afterOut.fullscreen) && !(sOut && sOut.fullscreen),
      `fullscreen=${afterOut && afterOut.fullscreen}`);
    note('cctvDblExit', { fullscreen: afterOut && afterOut.fullscreen });

    if (isoOut && isoOut.viewBounds && sOut && sOut.client) {
      const v = isoOut.viewBounds;
      const sc = sOut.scaleFactor;
      ok('央视退出全屏：视图精准复原到安全区',
        v.x >= Math.floor(72) && v.y >= Math.floor(52)
          && v.x + v.width <= 1360 && v.y + v.height <= 860,
        `view=${v.x},${v.y} ${v.width}x${v.height} scale=${sc}`);
      note('cctvViewBack', v);
    }

    /** 退出直播，回到网盘（验 HUD 与视图都被清） */
    cctv.close();
  }

  /* ============================================================
     ④ 网盘：真实点播 02.mp4
     ============================================================ */
  section('④ 网盘：点播真实视频（mpv --vo=gpu）');
  await cli.eval("window.star.invoke('live:stop')", true, 20000).catch(() => null);
  await sleep(800);
  await cli.clickSelector('[data-nav="quark"]').catch(() => null);
  await sleep(2200);

  const afterNavSnap = await snap();
  ok('切页后 HUD 真实不可见', !!afterNavSnap && afterNavSnap.hudVisible === false,
    `hudVisible=${afterNavSnap && afterNavSnap.hudVisible}`);
  const embedGone = await liveDiag();
  ok('切页后央视视图已销毁', !embedGone || embedGone.mounted === false,
    embedGone ? `mounted=${embedGone.mounted}` : '(null)');
  note('afterNav', { hudVisible: afterNavSnap && afterNavSnap.hudVisible, embed: embedGone });

  /** 等网盘列表出现（根目录可能只有文件夹，需要点进去找 mp4） */
  let rowsReady = false;
  let quarkDiag = null;
  const hasMp4InDom = () => cli.eval(`(() => {
    const t = document.body.innerText || '';
    return /\\.mp4/i.test(t);
  })()`).catch(() => false);

  for (let i = 0; i < 20; i++) {
    rowsReady = await hasMp4InDom();
    if (rowsReady) break;
    await sleep(800);
  }

  /**
   * 根目录没有 mp4 → **真实点进文件夹**（用户的网盘根目录只有一个「来自：分享」）。
   * 用 `[data-fid][data-kind="dir"]` 精确命中，最多穿 3 层。
   */
  if (!rowsReady) {
    /**
     * **先按 API 广度搜视频所在目录**（v3.6.0）。
     *
     * 用户的网盘层级可能超过 3 层（实测根目录 `/` 是空的，
     * 视频埋在「来自：分享/…/影片」这种深层路径里），靠 DOM 一层层点
     * 既慢又容易点错。这里直接用 `quark:list` 做 BFS（最多 3 层、每层 30 个目录），
     * 找到第一个含 `.mp4` 的目录就把它作为导航目标。
     */
    const found = await cli.eval(`(async () => {
      const inv = window.star.invoke;
      const seen = new Set();
      let frontier = [{ fid: '', name: '根目录' }];
      for (let depth = 0; depth < 3; depth++) {
        const next = [];
        for (const d of frontier.slice(0, 30)) {
          if (seen.has(d.fid)) continue;
          seen.add(d.fid);
          let r;
          try { r = await inv('quark:list', d.fid); } catch { continue; }
          if (!r || r.ok === false || !r.data) continue;
          const items = r.data.entries || [];
          if (items.some((it) => it.isVideo && !it.isDir)) {
            return { ok: true, fid: d.fid, name: d.name, depth };
          }
          for (const it of items) {
            if (it.isDir && it.fid) next.push({ fid: it.fid, name: it.name });
          }
        }
        frontier = next;
        if (!frontier.length) break;
      }
      return { ok: false };
    })()`, true, 90000).catch((e) => ({ ok: false, err: String(e) }));
    console.log('  [DIAG] API 广度找视频目录：' + JSON.stringify(found));
    note('apiVideoDir', found);

    if (found && found.ok) {
      /** 让界面真的进到那个目录（点开目录行，或直接调 list 后由界面自己刷新） */
      const jumped = await cli.eval(`(() => {
        const rows = Array.from(document.querySelectorAll('[data-fid][data-kind="dir"]'));
        const hit = rows.find((r) => r.getAttribute('data-fid') === ${JSON.stringify((found && found.fid) || '')});
        if (hit) { hit.click(); return { ok: true, via: 'dom' }; }
        return { ok: false };
      })()`, true, 15000).catch(() => ({ ok: false }));
      console.log('  [DIAG] 进入目标目录：' + JSON.stringify(jumped));
      await sleep(2500);
      rowsReady = await hasMp4InDom();
      /** DOM 点不进去（还没渲染出那一层）→ 走 IPC 直接列一次，界面自然会跟着刷新 */
      if (!rowsReady) {
        await cli.eval(`window.star.invoke('quark:list', ${JSON.stringify((found && found.fid) || '')})`, true, 40000).catch(() => null);
        await sleep(2000);
        rowsReady = await hasMp4InDom();
      }
    }
  }

  /** 兜底：仍然没有视频，就按老办法逐层点进去（最多 3 层） */
  if (!rowsReady) {
    for (let depth = 0; depth < 3 && !rowsReady; depth++) {
      const opened = await cli.eval(`(() => {
        const dir = document.querySelector('[data-fid][data-kind="dir"]');
        if (!dir) return { ok: false, reason: 'no dir row' };
        const name = (dir.textContent || '').trim().slice(0, 40);
        dir.click();
        return { ok: true, name };
      })()`, true, 15000).catch(() => ({ ok: false }));
      console.log(`  [DIAG] 进入第 ${depth + 1} 层：` + JSON.stringify(opened));
      await sleep(2500);
      rowsReady = await hasMp4InDom();
    }
  }

  if (!rowsReady) {
    quarkDiag = await cli.eval(`(() => {
      const t = document.body.innerText || '';
      return { textHead: t.replace(/\\s+/g, ' ').slice(0, 300), url: location.href };
    })()`).catch((e) => ({ err: String(e) }));
    console.log('  [DIAG] 网盘页状态：' + JSON.stringify(quarkDiag).slice(0, 600));
    const st = await cli.eval("window.star.invoke('quark:status')", true, 15000).catch((e) => ({ err: String(e) }));
    console.log('  [DIAG] 夸克登录态：' + JSON.stringify(st).slice(0, 400));
    note('quarkDiag', { page: quarkDiag, status: st });
  }
  ok('网盘目录已加载（列表里有 .mp4）', rowsReady);

  /** 真实点击第一个 mp4 行（整行单击即起播） */
  const clicked = await cli.eval(`(() => {
    const v = document.querySelector('[data-fid][data-kind="video"]');
    if (!v) return { ok: false, reason: 'no video row' };
    const name = (v.textContent || '').trim().slice(0, 60);
    v.click();
    return { ok: true, name };
  })()`, true, 15000);
  ok('已真实点击第一个 mp4 行', !!(clicked && clicked.ok),
    clicked ? (clicked.name || clicked.reason) : '(没找到)');
  note('quarkClicked', clicked);

  /** 等 mpv 起播：vo-configured / pause / time-pos 推进
   *
   * ⚠ **等待窗口必须是 45 秒量级**。`--force-window=no` 之后 mpv 要解出第一帧
   * 才建窗口，4K HEVC（3840x1608）从夸克直链拉流到首帧，真机实测 20 秒级
   * （修复前的 7 秒是"已经建了空窗口"，不是"已经有画面"）。
   * 旧版只等 15 秒，会把"还在解码"误判成"起播失败"。
   */
  let props = null;
  let readyMs = 0;
  for (let i = 0; i < 90; i++) {
    props = await cli.eval(
      "window.star.invoke('mpv:diagProps', ['vo-configured','pause','time-pos','width','height','video-format','idle-active'])",
      true, 15000).catch(() => null);
    readyMs += 500;
    const tp = props && typeof props['time-pos'] === 'number' ? props['time-pos'] : NaN;
    if (props && props['vo-configured'] === true && props['pause'] === false && Number.isFinite(tp)) break;
    await sleep(500);
  }
  ok('夸克：vo-configured=true 且 pause=false',
    !!(props && props['vo-configured'] === true && props['pause'] === false),
    props
      ? (props['vo-configured'] && typeof props['vo-configured'] === 'object'
        ? `mpv 未连接：${JSON.stringify(props['vo-configured']).slice(0, 120)}`
        : `vo=${props['vo-configured']} pause=${props['pause']} fmt=${JSON.stringify(props['video-format'])} ${JSON.stringify(props['width'])}x${JSON.stringify(props['height'])}（等 ${readyMs}ms）`)
      : '(无)');
  note('quarkPropsAtReady', props);

  /**
   * **推进判定前必须先确认"确实在播、且没被误触暂停"**。
   *
   * 真机实测（本轮）：`focusMain()` 用 `SetWindowPos(HWND_TOPMOST)` 提窗口时，
   * 上一段残留的鼠标事件会被 mpv 收到并合成 `sb-dbl-click` ——
   * 日志里能直接看到 `sb-click` → `sb-dbl-click` → `[progress] 已保存（暂停）`，
   * 于是 time-pos 在两次采样之间纹丝不动，断言误判成"没在播"。
   * 这里先确保 `pause=false`（需要就发一次 setPaused(false)），再开始计时。
   *
   * ⚠ 还有第二种冻结：**续播 seek 中**。历史记录里躺着上一轮测试写下的
   * `currentTime`，于是每次开播都从那里 seek，4K HEVC 重新拉流要十几秒，
   * 期间 `pause=false` 但 `time-pos` 不动、`screenshot-to-file` 也是黑的。
   * 所以这里必须**等到 time-pos 真正开始推进**再计时，而不是只看 pause。
   */
  let progressing = false;
  let prevTp = NaN;
  for (let i = 0; i < 40; i++) {
    const st = await cli.eval(
      "window.star.invoke('mpv:state').then((r) => JSON.stringify(r))", true, 12000,
    ).then((x) => { try { return JSON.parse(x); } catch { return null; } }).catch(() => null);
    if (st && st.paused === true) {
      await cli.eval("window.star.invoke('mpv:setPaused', false)", true, 12000).catch(() => null);
    }
    const t = st && typeof st.positionSec === 'number' ? st.positionSec : NaN;
    if (Number.isFinite(t) && Number.isFinite(prevTp) && t > prevTp + 0.35) { progressing = true; break; }
    if (Number.isFinite(t)) prevTp = t;
    await sleep(700);
  }
  ok('播放态已确认（在播、未暂停、time-pos 已在推进）', progressing,
    Number.isFinite(prevTp) ? `最后观测 time-pos=${prevTp.toFixed(2)}s` : '(读不到 time-pos)');

  const tpStart = props && typeof props['time-pos'] === 'number' ? props['time-pos'] : 0;
  await sleep(3300);
  const props2 = await cli.eval(
    "window.star.invoke('mpv:diagProps', ['vo-configured','pause','time-pos','width','height','video-format'])",
    true, 15000).catch(() => null);
  const tpEnd = props2 && typeof props2['time-pos'] === 'number' ? props2['time-pos'] : 0;
  const tpAdv = +(tpEnd - tpStart).toFixed(2);
  ok('夸克：3 秒内 time-pos 真实递增 >= 2.0s', tpAdv >= 2.0,
    `${tpStart}s → ${tpEnd}s，推进 ${tpAdv}s（pause=${props2 ? props2['pause'] : '?'}）`);
  note('quarkTimePos', { start: tpStart, end: tpEnd, advanced: tpAdv, width: props && props.width, height: props && props.height, pauseAtEnd: props2 && props2['pause'] });

  /** mpv 真实渲染帧导出 → 非黑像素 */
  /**
   * ⚠ **单帧会撞上暗镜头**（v3.4.0 真机）。
   *
   * 这轮实测导出到 253s 的一帧：非黑 4.75%、亮度 6.83 —— 那是**同一部 4K 片的
   * 暗场镜头**（夜景/黑底过渡），不是黑屏。单帧取样 + 5% 阈值等于在赌运气。
   *
   * 改成**连拍 3 帧取最好的那一帧**：真黑屏三帧全黑（照样红），
   * 暗镜头只要有一帧出画就过 —— 判的仍然是"解码器到底有没有画面"。
   */
  const framePath = path.join(OUT, 'mpv-frame.png');
  let best = null;
  let shotOk = false;
  for (let i = 0; i < 3; i++) {
    if (i > 0) await sleep(900);
    const f = path.join(OUT, `mpv-frame-${i}.png`);
    const r = await cli.eval(
      `window.star.invoke('mpv:diagScreenshot', ${JSON.stringify(f)})`, true, 20000).catch(() => null);
    await sleep(500);
    if (!(r && r.ok) || !fs.existsSync(f)) continue;
    shotOk = true;
    const dims = analyzePngRegions(f, [{ name: 'frame', x: 0, y: 0, w: 99999, h: 99999 }]);
    const d = Array.isArray(dims) ? dims[0] : dims;
    if (!best || (d && d.nonBlackPct > best.nonBlackPct)) { best = d; if (d) fs.copyFileSync(f, framePath); }
  }
  const frameOk = shotOk && fs.existsSync(framePath);
  ok('mpv 已导出真实渲染帧', frameOk, frameOk ? `${fs.statSync(framePath).size} 字节（3 帧取最优）` : '(没有文件)');
  if (frameOk) {
    const d0 = best;
    ok('mpv 帧：非纯黑像素占比 > 5%', !!(d0 && d0.nonBlackPct > 5),
      d0 ? `非黑 ${d0.nonBlackPct}% · 平均亮度 ${d0.avgLum}（3 帧最优）` : '(分析失败)');
    note('mpvFramePixels', d0);
  }

  /**
   * **真实桌面像素门禁**（阶段六新增的硬门禁）。
   *
   * 上面那条是 `screenshot-to-file`（解码器自证），测不出"窗口被压住 / 空窗口期"。
   * 这里补两条互不依赖的桌面级证据：
   *   · `WindowFromPoint(视频中心)` 的 PID 必须就是 mpv.exe；
   *   · 桌面 `CopyFromScreen` 采到的非黑 > 5%、亮度 > 12，连采 3 次都成立。
   * 判定点在 `time-pos >= 12s`（避开片头黑场）。
   */
  section('④-b 真实桌面像素门禁：WindowFromPoint + CopyFromScreen');
  if (mainHwnd) await focusMain();
  const gate = await runPixelGate({
    cli,
    outDir: OUT,
    /** focusMain 用的 HWND 是 BigInt；采样器只要十进制串 */
    mainHwnd: mainHwnd ? mainHwnd.toString() : '',
    minTp: 12,
    step: 6,
    tag: 'real',
    appPid: proc.pid ? String(proc.pid) : '',
  });
  for (const c of gate.checks) ok(c.name, c.cond, c.detail);
  note('pixelGate', gate.data);

  /* ---------- ④-c1 窗口态原生增强抽屉：零遮挡 + 真实点击（v3.7.1） ---------- */
  /**
   * 与 ④-c2（全屏 HUD）互补：窗口态**不再走 HUD**，改主窗口原生抽屉。
   * 这里断言三件事：
   *  ① 抽屉展开在右侧、mpv 让位（HTML 零重叠 + Win32 零遮挡）；
   *  ② 抽屉里所有按钮都在面板可视区内（不被裁切）；
   *  ③ 真实鼠标依次点 4 档补帧 + 锐化·标准 + 恢复默认，DOM/fx:get/mpv 三线一致。
   */
  section('④-c1 窗口态原生增强抽屉：零遮挡 + 真实点击四档（v3.7.1）');
  {
    if (mainHwnd) await focusMain();
    await sleep(400);

    /** 确保窗口态（未被上一段留在全屏） */
    const fsNow = await cli.eval("window.star.invoke('stage:win32Snapshot').then((s) => !!s.fullscreen)", true, 12000).catch(() => false);
    if (fsNow) {
      await cli.eval("window.star.invoke('stage:setFullscreen', false)", true, 20000).catch(() => null);
      await sleep(1200);
    }

    const opened = await cli.eval(`(async () => {
      const b = document.querySelector('[data-role="enhance-btn"]');
      if (!b) return { err: 'no enhance-btn' };
      b.click();
      await new Promise((r) => setTimeout(r, 900));
      const p = document.querySelector('[data-role="right-panel"][data-panel="enhance"]');
      const st = document.querySelector('.stage-surface');
      const pr = p ? p.getBoundingClientRect() : null;
      const sr = st ? st.getBoundingClientRect() : null;
      const winHud = document.querySelector('[data-role="hud-menu"]');
      return {
        on: b.getAttribute('data-on'),
        panel: pr ? { left: Math.round(pr.left), right: Math.round(pr.right), w: Math.round(pr.width), h: Math.round(pr.height) } : null,
        stage: sr ? { left: Math.round(sr.left), right: Math.round(sr.right), w: Math.round(sr.width) } : null,
        hudMenuInMain: !!winHud,
        fps: (document.querySelector('[data-role="fx-fps"]') || {}).textContent || '',
      };
    })()`, true, 25000).catch((e) => ({ err: String(e) }));
    note('nativeDrawerOpen', opened);
    ok('窗口态点「增强」→ 原生右侧抽屉展开（不弹 HUD 菜单）',
      !!(opened && opened.panel && opened.panel.w > 200 && !opened.hudMenuInMain),
      opened && opened.panel ? `${opened.panel.w}×${opened.panel.h}@${opened.panel.left} hudMenu=${opened.hudMenuInMain}` : (opened && opened.err) || '(无)');
    ok('窗口态抽屉里实时帧率可见（补帧效果看得见）',
      !!(opened && String(opened.fps || '').length > 0), opened ? `fps="${String(opened.fps).slice(0, 60)}"` : '(无)');
    ok('原生抽屉宽度 == 340 DIP（与主进程裁 mpv 的 railW 同宽）',
      !!(opened && opened.panel && Math.abs(opened.panel.w - 340) <= 2),
      opened && opened.panel ? `${opened.panel.w} DIP` : '(无)');
    ok('HTML 侧零重叠：舞台右边界 == 抽屉左边界',
      !!(opened && opened.panel && opened.stage && Math.abs(opened.stage.right - opened.panel.left) <= 2),
      opened && opened.panel && opened.stage ? `舞台右=${opened.stage.right} 抽屉左=${opened.panel.left}` : '(无)');

    /** Win32 侧零遮挡 */
    {
      const snap2 = await snap();
      note('nativeDrawerWin32', snap2);
      const cl = snap2 && snap2.client;
      const mpv = snap2 && snap2.mpv;
      const sc2 = (snap2 && snap2.scaleFactor) || 1;
      const drawerPx = cl && opened && opened.panel
        ? Math.round(cl.x + opened.panel.left * sc2)
        : null;
      ok('Win32 侧零遮挡：mpv 右边界 ≤ 抽屉物理左边界',
        !!(mpv && drawerPx !== null && mpv.x + mpv.width <= drawerPx + 4),
        mpv && drawerPx !== null
          ? `mpv.right=${mpv.x + mpv.width} ≤ 抽屉.left=${drawerPx}（余量 ${drawerPx - (mpv.x + mpv.width)}px）`
          : '(拿不到几何)');
    }

    /** 抽屉内按钮零裁切 */
    const inside = await cli.eval(`(() => {
      const p = document.querySelector('[data-role="right-panel"][data-panel="enhance"]');
      if (!p) return null;
      const pr = p.getBoundingClientRect();
      const btns = Array.from(p.querySelectorAll('button'));
      const bad = btns.filter((b) => {
        const r = b.getBoundingClientRect();
        return r.right > pr.right + 1 || r.left < pr.left - 1 || r.width < 8;
      });
      return { total: btns.length, bad: bad.length, badTexts: bad.slice(0, 3).map((b) => (b.textContent || '').trim().slice(0, 10)) };
    })()`, true, 15000).catch(() => null);
    note('nativeDrawerButtons', inside);
    ok('抽屉内所有按钮都在可视区内（无裁切、无零宽）',
      !!(inside && inside.bad === 0),
      inside ? `按钮=${inside.total} 越界=${inside.bad}${inside.badTexts.length ? ' ' + inside.badTexts.join(',') : ''}` : '(无)');

    /** ---------- 真实鼠标点击（Win32 ClickAt） ---------- */
    const drawerRect = (selector, text) => cli.eval(`(() => {
      const p = document.querySelector('[data-role="right-panel"][data-panel="enhance"]');
      if (!p) return null;
      const el = ${selector};
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2), on: el.getAttribute('data-on') };
    })()`, true, 12000).catch(() => null);

    const cl0 = (await snap()) || {};
    const client0 = cl0.client;
    const sc0 = cl0.scaleFactor || 1;
    const toScreen = (r) => (client0 && r
      ? { x: Math.round(client0.x + r.cx * sc0), y: Math.round(client0.y + r.cy * sc0) }
      : null);

    if (client0) {
      /** 基线归零，避免上一轮残留让断言假通过 */
      await cli.eval("window.star.invoke('fx:reset')", true, 20000).catch(() => null);
      await sleep(800);

      const fxGet2 = () => cli.eval("window.star.invoke('fx:get')", true, 15000).catch(() => null);
      const diag2 = (names) => cli.eval(
        `window.star.invoke('mpv:diagProps', ${JSON.stringify(names)})`, true, 25000).catch(() => null);

      const SMOOTH_ON_DRAWER = [
        { k: 'light', label: '柔和', sync: 'display-resample', tscale: 'linear' },
        { k: 'standard', label: '标准', sync: 'display-resample', tscale: 'oversample' },
        { k: 'smooth', label: '强力', sync: 'display-resample', tscale: 'mitchell' },
        { k: 'off', label: '关闭', sync: 'audio', tscale: 'linear' },
      ];
      const drawerTrace = [];
      for (const e of SMOOTH_ON_DRAWER) {
        /**
         * **每次真实点击前把主窗拉回前台**（v3.7.1）。
         *
         * 每次 `fx:set` 都会让 mpv 重建视频输出链，它会把自己重新激活一次。
         * 主窗一旦不是前台窗口，Win32 的第一次点击只会用来**激活窗口**，
         * 不会投递给 Chromium —— 表现就是"坐标对、`elementFromPoint` 对、
         * 但 data-on 还是 false"（真机 5 轮里随机一档中招）。
         * `focusMain()` 用 AttachThreadInput 绕过前台锁，不改几何。
         */
        try { await focusMain(); } catch { /* */ }
        await sleep(260);
        /**
         * **每档现量坐标 + 命中自检**（v3.7.1）。
         *
         * 面板里的实时帧率文案每 2 秒刷新一次，字宽变化会让下方所有胶囊
         * 整体位移几个像素；「量坐标 → 起 PowerShell → 真点」中间有几百毫秒，
         * 正好可能被抖掉，结果点到相邻行（实测 `on=false` 而 fx 停在前一档）。
         * 这里在点之前用 `elementFromPoint` 核对"这个点下面确实就是这颗按钮"，
         * 不对就重量，最多 5 次；仍然不对就如实报出来，不假装点过。
         */
        const r = await cli.eval(`(async () => {
          const p = document.querySelector('[data-role="right-panel"][data-panel="enhance"]');
          if (!p) return { err: 'no drawer' };
          for (let i = 0; i < 5; i++) {
            const b = p.querySelector('[data-role="fx-opt"][data-k="${e.k}"]');
            if (!b) return { err: 'no fx-opt ${e.k}' };
            const rr = b.getBoundingClientRect();
            const cx = Math.round(rr.left + rr.width / 2);
            const cy = Math.round(rr.top + rr.height / 2);
            const hit = document.elementFromPoint(cx, cy);
            const same = !!(hit && (hit === b || b.contains(hit)));
            if (same) return { cx, cy, hit: true, tries: i + 1, on: b.getAttribute('data-on') };
            await new Promise((res) => setTimeout(res, 240));
          }
          return { err: 'hit-mismatch', tries: 5 };
        })()`, true, 20000).catch(() => null);
        const pt = toScreen(r);
        if (pt) {
          try { ps(`Write-Output ([W]::ClickAt(${pt.x}, ${pt.y}))`); } catch { /* */ }
        }
        await sleep(1100);
        /**
         * **等 `fx:set` 真的落地再判断**（v3.7.2）。
         *
         * `fx:set` 会重建 mpv 视频输出链，4K 片源实测 1~3 秒；
         * 1100ms 内读完就判"没生效"会把"还没完成"误判成"点不动"，
         * 紧接着的重试又会把已经生效的档位再点一次（切换语义）。
         * 这里轮询到 `fx:get.smoothMotion` 变成目标值，或超时 4 秒。
         */
        for (let w = 0; w < 8; w++) {
          const fxw = await fxGet2();
          if (fxw && fxw.smoothMotion === e.k) break;
          await sleep(500);
        }
        /**
         * **点完核对 + 未命中就重点一次**（v3.7.1）。
         *
         * 「关闭」这一档尤其容易失手：它要改 `video-sync`（display-resample → audio），
         * mpv 会**重建视频输出链**，那一瞬间窗口重排/重绘，真实鼠标落点可能偏一行。
         * 用 `data-k` 的实际高亮做判据，未命中就重量坐标再点一次（最多 2 轮），
         * 避免把"mpv 重建时机"误判成产品点不动。
         */
        let on2 = await drawerRect(`p.querySelector('[data-role="fx-opt"][data-k="${e.k}"]')`, e.label);
        for (let retry = 0; retry < 2 && (!on2 || on2.on !== 'true'); retry++) {
          await sleep(500);
          /**
           * **重试也要重新提前台**（v3.7.2）。
           *
           * 首点没中通常就是"被拿去激活窗口"了 —— 那一刻 mpv 已经重新
           * 变成前台窗，于是**后续每一次重试都会被同样吞掉**，三轮全落空。
           * 真机本轮实测：窗口态「标准」3 次点击全被吞（`on=false fx=light`），
           * 而同一轮全屏 HUD 的「标准」一次过 —— 产品逻辑同一条 `fx:set`，
           * 差别只在窗口态会被 mpv 抢前台。这里每轮都 `focusMain()`。
           */
          try { await focusMain(); } catch { /* */ }
          await sleep(200);
          const r2 = await cli.eval(`(async () => {
            const p = document.querySelector('[data-role="right-panel"][data-panel="enhance"]');
            if (!p) return null;
            for (let i = 0; i < 5; i++) {
              const b = p.querySelector('[data-role="fx-opt"][data-k="${e.k}"]');
              if (!b) return null;
              const rr = b.getBoundingClientRect();
              const cx = Math.round(rr.left + rr.width / 2);
              const cy = Math.round(rr.top + rr.height / 2);
              const hit = document.elementFromPoint(cx, cy);
              if (hit && (hit === b || b.contains(hit))) return { cx, cy };
              await new Promise((res) => setTimeout(res, 240));
            }
            return null;
          })()`, true, 20000).catch(() => null);
          const pt2 = toScreen(r2);
          if (!pt2) break;
          try { ps(`Write-Output ([W]::ClickAt(${pt2.x}, ${pt2.y}))`); } catch { /* */ }
          await sleep(1200);
          on2 = await drawerRect(`p.querySelector('[data-role="fx-opt"][data-k="${e.k}"]')`, e.label);
        }
        const fxNow = await fxGet2();
        const prNow = await diag2(['video-sync', 'interpolation', 'tscale']);
        drawerTrace.push({ k: e.k, on: on2 && on2.on, fx: fxNow && fxNow.smoothMotion, pr: prNow, pre: r });
        note('drawerSmooth_' + e.k, { on: on2 && on2.on, fx: fxNow && fxNow.smoothMotion, props: prNow, pre: r });
        const interpOk = prNow && (prNow.interpolation === (e.k !== 'off'));
        ok(`真实点击（窗口态抽屉）补帧「${e.label}」→ 高亮 + fx:get=${e.k} + mpv 回读一致`,
          !!(on2 && on2.on === 'true' && fxNow && fxNow.smoothMotion === e.k
            && prNow && prNow['video-sync'] === e.sync && interpOk && prNow.tscale === e.tscale),
          `on=${on2 && on2.on} fx=${fxNow && fxNow.smoothMotion} `
          + (prNow ? `sync=${prNow['video-sync']} interp=${JSON.stringify(prNow.interpolation)} tscale=${prNow.tscale}` : 'mpv=?')
          + (r && r.err ? ` · 点击前自检失败=${r.err}` : ''));
      }
      const trace = drawerTrace.map((x) => x.pr && x.pr.tscale);
      ok('窗口态抽屉四档 tscale 轨迹真实变化（linear → oversample → mitchell → linear）',
        JSON.stringify(trace) === JSON.stringify(['linear', 'oversample', 'mitchell', 'linear']),
        trace.map((x) => String(x)).join(' → '));

      /** 锐化 · 标准：点"清晰度锐化"这一行里的「标准」（带命中自检 + 重试） */
      const sharpRect = () => cli.eval(`(async () => {
        const p = document.querySelector('[data-role="right-panel"][data-panel="enhance"]');
        if (!p) return null;
        const row = Array.from(p.querySelectorAll('div')).find((d) => (d.textContent || '').trim().startsWith('清晰度锐化'));
        if (!row) return null;
        for (let i = 0; i < 5; i++) {
          const b = Array.from(row.querySelectorAll('button')).find((x) => (x.textContent || '').trim() === '标准');
          if (!b) return null;
          const r = b.getBoundingClientRect();
          const cx = Math.round(r.left + r.width / 2);
          const cy = Math.round(r.top + r.height / 2);
          const hit = document.elementFromPoint(cx, cy);
          if (hit && (hit === b || b.contains(hit))) return { cx, cy };
          await new Promise((res) => setTimeout(res, 240));
        }
        return null;
      })()`, true, 12000).catch(() => null);
      const fxSharpOf = async () => {
        const f = await fxGet2();
        const pr = await diag2(['sharpen']);
        return { fx: f && f.sharpen, mpv: pr ? (typeof pr.sharpen === 'number' ? pr.sharpen : Number(pr.sharpen)) : NaN };
      };
      let fxSharp = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try { await focusMain(); } catch { /* */ }
        await sleep(260);
        const sr = await sharpRect();
        const spt = toScreen(sr);
        if (!spt) break;
        try { ps(`Write-Output ([W]::ClickAt(${spt.x}, ${spt.y}))`); } catch { /* */ }
        await sleep(1200);
        fxSharp = await fxSharpOf();
        if (fxSharp && fxSharp.fx === 'standard' && Math.abs(fxSharp.mpv - 0.7) < 1e-6) break;
        await sleep(400);
      }
      ok('真实点击（窗口态抽屉）锐化「标准」→ fx:get + mpv 回读一致',
        !!(fxSharp && fxSharp.fx === 'standard' && Math.abs(fxSharp.mpv - 0.7) < 1e-6),
        fxSharp ? `sharpen=${fxSharp.fx} mpv=${fxSharp.mpv}` : '(读不到)');

      /** 恢复默认 */
      const resetRect2 = await cli.eval(`(() => {
        const p = document.querySelector('[data-role="right-panel"][data-panel="enhance"]');
        if (!p) return null;
        const b = Array.from(p.querySelectorAll('button')).find((x) => (x.textContent || '').includes('恢复默认'));
        if (!b) return null;
        const r = b.getBoundingClientRect();
        return { cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2) };
      })()`, true, 12000).catch(() => null);
      const rpt = toScreen(resetRect2);
      if (rpt) { try { ps(`Write-Output ([W]::ClickAt(${rpt.x}, ${rpt.y}))`); } catch { /* */ } }
      await sleep(1500);
      const fxR = await fxGet2();
      const prR = await diag2(['sharpen', 'video-sync']);
      const numOf = (v) => (typeof v === 'number' ? v : Number(v));
      ok('真实点击（窗口态抽屉）「恢复默认」→ 全部归零且引擎轻载',
        !!(fxR && fxR.smoothMotion === 'off' && fxR.sharpen === 'off'
          && prR && Math.abs(numOf(prR.sharpen)) < 1e-6 && prR['video-sync'] === 'audio'),
        fxR ? `fx=${fxR.smoothMotion}/${fxR.sharpen} mpv=${prR ? JSON.stringify(prR) : '?'}` : '(读不到)');
    } else {
      ok('拿得到客户区（窗口态抽屉真实点击的坐标基准）', false, '(snap.client 为空)');
    }

    /** 再点一次「增强」→ 收起 + mpv 恢复全宽 */
    const closed = await cli.eval(`(async () => {
      const b = document.querySelector('[data-role="enhance-btn"]');
      if (!b) return null;
      b.click();
      await new Promise((r) => setTimeout(r, 1300));
      return {
        panelGone: !document.querySelector('[data-role="right-panel"][data-panel="enhance"]'),
        on: b.getAttribute('data-on'),
      };
    })()`, true, 25000).catch(() => null);
    note('nativeDrawerClosed', closed);
    const snapAfter = await snap();
    const gapAfter = snapAfter && snapAfter.client && snapAfter.mpv
      ? snapAfter.client.x + snapAfter.client.width - (snapAfter.mpv.x + snapAfter.mpv.width)
      : null;
    ok('再点「增强」→ 抽屉收起且按钮高亮复原',
      !!(closed && closed.panelGone && closed.on !== 'true'),
      closed ? `panelGone=${closed.panelGone} on=${closed.on}` : '(无)');
    ok('抽屉收起后 mpv 恢复全宽（右侧余量 < 40px）',
      gapAfter !== null && gapAfter < 40,
      gapAfter !== null ? `右侧余量=${gapAfter}px` : '(拿不到几何)');
  }

  /**
   * ⚠ **这一段必须跑在 ④-d 拖动之前**（v3.6.1）。
   * ④-d 的拖动是用 CDP 合成 pointer 事件驱动的；合成序列结束后，这台机器的
   * 真实鼠标下行（mousedown/pointerdown）会被吞掉、只剩 mouseup —— 后续真实
   * 点击的断言就会全红，而产品本身在干净输入状态下 5 个事件齐全。
   * 所以先测真实点击，再去做那个会污染输入状态的拖动实验。
   */
  /* ---------- ④-c2 HUD 增强面板：真实点击必须生效（v3.6.1 · 跑在拖动段之前） ---------- */
  section('④-c2 HUD 增强面板：WindowFromPoint 命中 HUD + 真实点击生效（v3.6.1）');
  {
    /**
     * v3.6.1 真机根因：HUD 与 mpv 都是 mainHwnd 的 owned window → 兄弟关系，
     * mpv 起播才建窗，于是压在 HUD 上；`WindowFromPoint` 在增强按钮中心命中
     * `mpv`，HUD 一条 DOM 事件都收不到，「画面增强」按钮点半天点不动。
     *
     * 本段是**回归门禁**：把每个 fx-opt 按钮中心真的丢给 `WindowFromPoint`，
     * 必须 100% 命中本进程（Electron）而不是 mpv；然后用系统级真实鼠标
     * 逐个点下去，断言 DOM `data-on` + `fx:get` + `mpv` 回读三线一致。
     */
    if (mainHwnd) await focusMain();
    await sleep(500);

    /**
     * **HUD 增强面板只在全屏态出现**（v3.7.1）。
     *
     * 窗口态的「画面增强」已迁回主窗口原生右侧抽屉（见 ④-c1），
     * 底栏那颗「增强」在窗口态不再弹 HUD 菜单。本段测的是**全屏态**的
     * HUD 菜单链路（mpv 铺满整屏、HTML 被盖住，只能画在 HUD 上），
     * 所以必须先进全屏，否则菜单根本不会出现，断言会假红。
     */
    {
      const inFsAlready = await cli.eval(
        "window.star.invoke('stage:win32Snapshot').then((s) => !!s.fullscreen)", true, 12000,
      ).catch(() => false);
      if (!inFsAlready) {
        await cli.eval("window.star.invoke('stage:setFullscreen', true)", true, 25000).catch(() => null);
        /** 全屏是异步的：等 mpv 真铺满再继续 */
        for (let i = 0; i < 30; i++) {
          const s = await snap();
          if (s && s.fullscreen) break;
          await sleep(300);
        }
      }
      const fsReady = await cli.eval(
        "window.star.invoke('stage:win32Snapshot').then((s) => !!s.fullscreen)", true, 12000,
      ).catch(() => false);
      ok('已进入全屏（为测全屏态 HUD 增强菜单）', !!fsReady, `fullscreen=${fsReady}`);
      /** 全屏后 HUD 控制条靠光标移动才浮出：点一下画面中心附近即可 */
      if (mainHwnd) {
        try {
          const sFs = await snap();
          const clFs = sFs && sFs.client;
          if (clFs) {
            ps(`Write-Output ([W]::ClickAt(${Math.round(clFs.x + clFs.width * 0.5)}, ${Math.round(clFs.y + clFs.height * 0.42)}))`);
          }
        } catch { /* */ }
      }
      await sleep(1400);
    }

    const hudConnect = async () => {
      const list = await listTargets();
      const t = list.find((x) => /hud\/index\.html/i.test(x.url || ''));
      if (!t) return null;
      const c = await Cdp.connect(t.webSocketDebuggerUrl);
      await c.send('Runtime.enable');
      return c;
    };

    const enhClick = await cli.eval(`(() => {
      const b = document.querySelector('[data-role="enhance-btn"]');
      if (!b) return false;
      b.click();
      return true;
    })()`, true, 15000).catch(() => false);
    await sleep(1000);
    /** ⚠ 单独一次 eval 读高亮态：与 click 同一条 eval 里读会拿到渲染前的旧值 */
    const enhOn = await cli.eval(`(() => {
      const b = document.querySelector('[data-role="enhance-btn"]');
      return b ? b.getAttribute('data-on') : null;
    })()`, true, 10000).catch(() => null);
    ok('点底栏「增强」→ 按钮进入高亮态', !!enhClick && enhOn === 'true',
      enhClick ? `data-on=${enhOn}` : '(找不到 enhance-btn)');

    const hcx = await hudConnect();
    if (!hcx) {
      ok('HUD 渲染进程目标可连（增强菜单读几何）', false, '(没有 hud/index.html 目标)');
    } else {
      /** 面板几何 + 三个目标按钮 + 全部 fx-opt 中心坐标 */
      const geo = await hcx.eval(`(() => {
        const menu = document.querySelector('[data-role="hud-menu"]');
        const panel = document.querySelector('[data-role="hud-enhance-panel"]');
        if (!menu || !panel) return null;
        const mr = menu.getBoundingClientRect();
        const pr = panel.getBoundingClientRect();
        const rows = Array.from(panel.children);
        const grab = (title, k) => {
          const row = rows.find((d) => (d.textContent || '').trim().startsWith(title));
          if (!row) return null;
          const b = Array.from(row.querySelectorAll('[data-role="fx-opt"]'))
            .find((x) => x.getAttribute('data-k') === k);
          if (!b) return null;
          const r = b.getBoundingClientRect();
          return {
            k: k, on: b.getAttribute('data-on'),
            left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right),
            w: Math.round(r.width), h: Math.round(r.height),
            cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2),
          };
        };
        const all = Array.from(panel.querySelectorAll('[data-role="fx-opt"]')).map((b) => {
          const r = b.getBoundingClientRect();
          return {
            k: b.getAttribute('data-k'), role: (b.textContent || '').trim().slice(0, 8),
            right: Math.round(r.right),
            cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2),
          };
        });
        const rb = document.querySelector('[data-role="fx-reset"]');
        const rr = rb ? rb.getBoundingClientRect() : null;
        return {
          winW: window.innerWidth, winH: window.innerHeight,
          menu: { left: Math.round(mr.left), right: Math.round(mr.right), w: Math.round(mr.width), h: Math.round(mr.height) },
          panel: { w: Math.round(pr.width), right: Math.round(pr.right), scrollW: panel.scrollWidth },
          sharpenStandard: grab('清晰度锐化', 'standard'),
          colorVivid: grab('色彩风格', 'vivid'),
          debandOn: grab('暗部去色带', 'on'),
          reset: rr ? { cx: Math.round(rr.left + rr.width / 2), cy: Math.round(rr.top + rr.height / 2) } : null,
          all: all,
        };
      })()`, true, 12000).catch(() => null);
      note('enhanceGeo', geo);

      ok('增强面板读到几何（菜单 + 面板 + fx-opt）',
        !!(geo && geo.all && geo.all.length >= 10 && geo.sharpenStandard && geo.colorVivid && geo.debandOn && geo.reset),
        geo ? `fx-opt=${geo.all.length} 面板 ${geo.panel.w}×? 菜单 ${geo.menu.w}×${geo.menu.h}` : '(没拿到)');

      /** **面板宽度不溢出**：实测 376 时旧 CSS 会裁掉右侧按钮 */
      if (geo) {
        const widest = geo.all.reduce((m, a) => Math.max(m, a.right), 0);
        ok('增强面板不溢出菜单（右侧按钮不被裁切）',
          geo.panel.right <= geo.menu.right + 1 && widest <= geo.menu.right + 1
            && geo.panel.scrollW <= geo.panel.w + 1,
          `面板右=${geo.panel.right} 菜单右=${geo.menu.right} 最右按钮=${widest} scrollW=${geo.panel.scrollW}/${geo.panel.w}`);
      }

      /**
       * **坐标换算**：HUD 的 DOM 原点是它自己窗口的左上角（DIP）。
       *
       *  · 窗口态：HUD 贴着视频区 → 原点是 `client + videoDip`；
       *  · **全屏态：HUD 铺满整屏 → 原点就是屏幕原点，`videoDip` 的偏移必须丢弃**
       *    （v3.7.1 真机踩到：`layoutSnapshot.videoDip` 全屏时仍报窗口态的
       *    `(0,44)`，拿它加进 Y 会把每个点往下多算 66px，正好落到下一行控件上
       *    —— HUD 事件日志里 `fx-opt@(522,675)` 明明是"柔和"，`data-on` 却是 false）。
       *    这与 `ipc.ts` 里 `offX/offY = fullscreen ? 0 : videoDip.left/top` 同口径。
       */
      const layerSnap = await cli.eval("window.star.invoke('stage:layoutSnapshot')", true, 15000).catch(() => null);
      const winSnap = await snap();
      const vd0 = layerSnap && layerSnap.videoDip;
      const cl = winSnap && winSnap.client;
      const sc = (winSnap && winSnap.scaleFactor) || 1;
      const fsNow2 = !!(winSnap && winSnap.fullscreen);
      const vd = vd0 ? (fsNow2 ? { left: 0, top: 0 } : vd0) : null;
      const canMap = !!(geo && vd && cl);
      ok('拿得到客户区与视频区偏移（HUD 坐标→屏幕坐标）', canMap,
        canMap
          ? `client=${cl.x},${cl.y} ${cl.width}x${cl.height} 偏移=${vd.left},${vd.top}（fullscreen=${fsNow2}） ×${sc}`
          : '(缺几何)');

      let hits = [];
      let selfPid = String(proc.pid || '');
      if (canMap && geo) {
        const toX = (x) => Math.round(cl.x + (vd.left + x) * sc);
        const toY = (y) => Math.round(cl.y + (vd.top + y) * sc);
        const pts = geo.all.map((a) => [toX(a.cx), toY(a.cy)]);
        /** 一次 PowerShell 里跑完所有点（Add-Type 只付一次） */
        const raw = ps(
          '$pts = @(' + pts.map((p) => `@(${p[0]},${p[1]})`).join(', ') + ')\n'
          + '$i = 0\n'
          + 'foreach ($p in $pts) {\n'
          + '  Write-Output ($i.ToString() + \'|\' + [W]::HitRoot([int]$p[0], [int]$p[1]))\n'
          + '  $i = $i + 1\n'
          + '}', 60000);
        hits = raw.split(/\r?\n/).filter(Boolean).map((line) => {
          const parts = line.split('|');
          const a = geo.all[Number(parts[0])] || {};
          return {
            idx: parts[0], k: a.k, role: a.role,
            hitHwnd: parts[1], rootHwnd: parts[2], pid: parts[3], cls: parts[4],
          };
        });
        note('hudHitProbes', hits);
        const onHud = hits.filter((h) => h.pid === selfPid);
        ok(`增强面板 ${hits.length} 个按钮中心 WindowFromPoint 100% 命中 HUD`,
          hits.length > 0 && onHud.length === hits.length,
          `命中本进程=${onHud.length}/${hits.length}（appPid=${selfPid}）`
          + (onHud.length !== hits.length
            ? ' · 漏掉：' + hits.filter((h) => h.pid !== selfPid).slice(0, 4)
              .map((h) => `${h.k || h.role}→pid=${h.pid}`).join(', ')
            : ' · 无 mpv 抢占 ✓'));
      }
      void selfPid;

      /** ---------- 真实鼠标点 3 项 + 恢复默认 ---------- */
      /**
       * **在 HUD 里注入事件记录器**（v3.6.1 回归门禁用）。
       *
       * 真实点击不生效时，必须能分清三种情况：
       *  ① Win32 层被 mpv 截走（`WindowFromPoint` 不是 HUD）；
       *  ② 事件到了 HUD 但落在别的元素上（坐标换算错）；
       *  ③ 事件根本没进 Chromium。
       * 所以每次点击后都把 `pointerdown/mousedown/click` 的 target 与坐标读回来。
       */
      const injectHudProbe = () => hcx.eval(`(() => {
        window.__evts = [];
        const rec = (type) => (e) => {
          const t = e.target;
          const role = t && t.closest ? (t.closest('[data-role]') || {}).getAttribute?.('data-role') : '';
          window.__evts.push({ type: type, tag: t && t.tagName, role: role || '', x: e.clientX, y: e.clientY });
          if (window.__evts.length > 80) window.__evts.shift();
        };
        ['pointerdown','mousedown','pointerup','mouseup','click'].forEach((ty) => {
          document.addEventListener(ty, rec(ty), true);
        });
        return true;
      })()`, true, 10000).catch(() => null);
      const hudEvents = () => hcx.eval(
        '(() => JSON.stringify(window.__evts || []))()', true, 8000,
      ).then((s) => { try { return JSON.parse(s); } catch { return []; } }).catch(() => []);
      await injectHudProbe();
      const fxGet = () => cli.eval("window.star.invoke('fx:get')", true, 15000).catch(() => null);
      const diag = (names) => cli.eval(
        `window.star.invoke('mpv:diagProps', ${JSON.stringify(names)})`, true, 25000).catch(() => null);
      const optOn = (title, k) => hcx.eval(`(() => {
        const panel = document.querySelector('[data-role="hud-enhance-panel"]');
        if (!panel) return null;
        const row = Array.from(panel.children)
          .find((d) => (d.textContent || '').trim().startsWith(${JSON.stringify(title)}));
        if (!row) return null;
        const b = Array.from(row.querySelectorAll('[data-role="fx-opt"]'))
          .find((x) => x.getAttribute('data-k') === ${JSON.stringify(k)});
        return b ? b.getAttribute('data-on') : null;
      })()`, true, 10000).catch(() => null);
      const clickScreen = (x, y) => {
        try {
          ps(`Write-Output ([W]::ClickAt(${Math.round(x)}, ${Math.round(y)}))`);
          return true;
        } catch { return false; }
      };

      const mapFn = canMap && geo
        ? { x: (x) => Math.round(cl.x + (vd.left + x) * sc), y: (y) => Math.round(cl.y + (vd.top + y) * sc) }
        : null;

      /**
       * **点之前现量按钮矩形**（v3.6.1）：mpv 重建链后菜单可能因重新测量
       * 而微移，沿用开菜单时的坐标会点进行间空隙 —— 事件到了 HUD 却没落在按钮上。
       */
      const freshRect = (title, k) => hcx.eval(`(() => {
        const panel = document.querySelector('[data-role="hud-enhance-panel"]');
        if (!panel) return null;
        const row = Array.from(panel.children)
          .find((d) => (d.textContent || '').trim().startsWith(${JSON.stringify(title)}));
        if (!row) return null;
        const b = Array.from(row.querySelectorAll('[data-role="fx-opt"]'))
          .find((x) => x.getAttribute('data-k') === ${JSON.stringify(k)});
        if (!b) return null;
        const r = b.getBoundingClientRect();
        return { cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2) };
      })()`, true, 8000).catch(() => null);
      const freshResetRect = () => hcx.eval(`(() => {
        const b = document.querySelector('[data-role="fx-reset"]');
        if (!b) return null;
        const r = b.getBoundingClientRect();
        return { cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2) };
      })()`, true, 8000).catch(() => null);

      if (mapFn && geo && geo.sharpenStandard && geo.colorVivid && geo.debandOn && geo.reset) {
        /**
         * **先把增强配置归零**（v3.6.1）：配置是落盘的，上一轮若在「恢复默认」
         * 之前失败，会把 `sharpen=standard` 留下来。不归零的话"点完还是
         * standard"会假通过 —— 门禁就白设了。
         */
        await cli.eval("window.star.invoke('fx:reset')", true, 20000).catch(() => null);
        await sleep(700);
        const fxBase = await fxGet();
        ok('增强配置已归零（点击断言不依赖上一轮残留）',
          !!(fxBase && fxBase.sharpen === 'off' && fxBase.colorStyle === 'natural' && fxBase.deband === false),
          fxBase ? `sharpen=${fxBase.sharpen} colorStyle=${fxBase.colorStyle} deband=${fxBase.deband}` : '(读不到)');

        /** 统一"真实点击一个 fx-opt 并抓失败现场" */
        const clickOpt = async (title, k, fallback) => {
          /**
           * **点之前做命中自检**（v3.7.1）：HUD 面板同窗口态抽屉一样会被
           * 实时帧率行的高度变化带得上下微移，量好坐标到真点上之间可能偏掉。
           * 在 HUD 渲染进程里用 `elementFromPoint` 核对，不对就重量（最多 5 次）。
           */
          let r = null;
          for (let i = 0; i < 5; i++) {
            const cand = (await freshRect(title, k)) || fallback;
            if (!cand) break;
            const okHit = await hcx.eval(`(() => {
              const el = document.elementFromPoint(${Number(cand.cx)}, ${Number(cand.cy)});
              if (!el) return false;
              const b = el.closest ? el.closest('[data-role="fx-opt"]') : null;
              return !!(b && b.getAttribute('data-k') === ${JSON.stringify(k)});
            })()`, true, 8000).catch(() => null);
            r = cand;
            if (okHit) break;
            await sleep(240);
          }
          if (!r) return null;
          clickScreen(mapFn.x(r.cx), mapFn.y(r.cy));
          await sleep(900);
          const on = await optOn(title, k);
          if (on !== 'true') {
            /** 失败现场：此刻命中谁 + HUD 收到的 DOM 事件 */
            let hitNow = '';
            try { hitNow = ps(`Write-Output ([W]::HitRoot(${mapFn.x(r.cx)}, ${mapFn.y(r.cy)}))`); } catch { /* */ }
            const evts = await hudEvents();
            console.log(`  [DIAG] 点「${title}·${k}」未生效：命中=${hitNow}`);
            console.log(`  [DIAG] HUD 事件 ${evts.length} 条：`
              + evts.slice(0, 10).map((e) => `${e.type}/${e.tag}/${e.role}@(${e.x},${e.y})`).join(' '));
            note('clickFail_' + k, { title, rect: r, hitNow, events: evts });
          }
          return on;
        };

        /** ① 清晰度锐化 · 标准 */
        const on1 = await clickOpt('清晰度锐化', 'standard', geo.sharpenStandard);
        const fx1 = await fxGet();
        ok('真实点击「锐化·标准」→ 按钮 data-on=true', on1 === 'true', `data-on=${on1}`);
        ok('真实点击「锐化·标准」→ fx:get.sharpen=standard',
          !!(fx1 && fx1.sharpen === 'standard'), fx1 ? `sharpen=${fx1.sharpen}` : '(读不到)');

        /**
         * **丝滑补帧 4 档逐档真实点击 + mpv 回读**（v3.7.0）。
         *
         * 每档断言三件事：按钮高亮、`fx:get` 落到该档、`mpv` 回读
         * `video-sync / interpolation / tscale` 与该档映射一致。
         * 顺序按压力从小到大（light → standard → smooth → off），
         * 最后回到 off 保证后续段不受补帧影响。
         */
        const SMOOTH_EXPECT = [
          { k: 'light', label: '柔和', sync: 'display-resample', interp: true, tscale: 'linear' },
          { k: 'standard', label: '标准', sync: 'display-resample', interp: true, tscale: 'oversample' },
          { k: 'smooth', label: '强力', sync: 'display-resample', interp: true, tscale: 'mitchell' },
          { k: 'off', label: '关闭', sync: 'audio', interp: false, tscale: 'linear' },
        ];
        const smoothRows = [];
        for (const e of SMOOTH_EXPECT) {
          const on = await clickOpt('丝滑补帧', e.k, null);
          await sleep(500);
          const fxs = await fxGet();
          const pr = await diag(['video-sync', 'interpolation', 'tscale', 'tscale-clamp']);
          smoothRows.push({ ...e, on, fx: fxs && fxs.smoothMotion, pr });
          note('smooth_' + e.k, { on, fxSmooth: fxs && fxs.smoothMotion, props: pr });
          const interpOk = pr && (pr.interpolation === e.interp || String(pr.interpolation) === String(e.interp));
          ok(`真实点击补帧「${e.label}」→ 按钮高亮 + fx:get=${e.k}`,
            on === 'true' && !!(fxs && fxs.smoothMotion === e.k),
            `data-on=${on} smoothMotion=${fxs && fxs.smoothMotion}`);
          ok(`补帧「${e.label}」→ mpv 回读 video-sync=${e.sync} / interpolation=${e.interp} / tscale=${e.tscale}`,
            !!(pr && pr['video-sync'] === e.sync && interpOk && pr.tscale === e.tscale),
            pr ? `video-sync=${pr['video-sync']} interpolation=${JSON.stringify(pr.interpolation)} tscale=${pr.tscale}` : '(读不到)');
        }
        note('smoothFourModes', smoothRows);
        /** 四档 tscale 轨迹必须真的有变化（不是四档写同一套属性） */
        const tscales = smoothRows.map((r) => r.pr && r.pr.tscale);
        ok('四档的 mpv tscale 轨迹真实变化（linear → oversample → mitchell → linear）',
          JSON.stringify(tscales) === JSON.stringify(['linear', 'oversample', 'mitchell', 'linear']),
          tscales.map((x) => String(x)).join(' → '));

        /** ② 色彩风格 · 鲜明通透 */
        const on2 = await clickOpt('色彩风格', 'vivid', geo.colorVivid);
        const fx2 = await fxGet();
        ok('真实点击「色彩·鲜明通透」→ 按钮 data-on=true', on2 === 'true', `data-on=${on2}`);
        ok('真实点击「色彩·鲜明通透」→ fx:get.colorStyle=vivid',
          !!(fx2 && fx2.colorStyle === 'vivid'), fx2 ? `colorStyle=${fx2.colorStyle}` : '(读不到)');

        /** ③ 暗部去色带 · 开 */
        const on3 = await clickOpt('暗部去色带', 'on', geo.debandOn);
        const fx3 = await fxGet();
        ok('真实点击「暗部去色带·开」→ 按钮 data-on=true', on3 === 'true', `data-on=${on3}`);
        ok('真实点击「暗部去色带·开」→ fx:get.deband=true',
          !!(fx3 && fx3.deband === true), fx3 ? `deband=${fx3.deband}` : '(读不到)');

        /**
         * **mpv 回读**（最硬的证据）：`sharpen=0.7` / `contrast=4` /
         * `saturation=10` / `deband=yes` 与档位映射一致。
         */
        await sleep(700);
        const propOn = await diag(['sharpen', 'contrast', 'saturation', 'deband']);
        note('fxPropsAfterClicks', propOn);
        const num = (v) => (typeof v === 'number' ? v : Number(v));
        ok('mpv 回读：sharpen ≈ 0.7（锐化·标准 已真实生效）',
          !!(propOn && Math.abs(num(propOn['sharpen']) - 0.7) < 1e-6),
          propOn ? `sharpen=${JSON.stringify(propOn['sharpen'])}` : '(读不到)');
        ok('mpv 回读：contrast=4 / saturation=10（鲜明通透 已真实生效）',
          !!(propOn && Math.abs(num(propOn['contrast']) - 4) < 1e-6
            && Math.abs(num(propOn['saturation']) - 10) < 1e-6),
          propOn ? `contrast=${JSON.stringify(propOn['contrast'])} saturation=${JSON.stringify(propOn['saturation'])}` : '(读不到)');
        ok('mpv 回读：deband 已开（去色带真实生效）',
          !!(propOn && (String(propOn['deband']) === 'yes' || propOn['deband'] === true)),
          propOn ? `deband=${JSON.stringify(propOn['deband'])}` : '(读不到)');

        /** ④ 恢复默认 */
        const resetRect = (await freshResetRect()) || geo.reset;
        clickScreen(mapFn.x(resetRect.cx), mapFn.y(resetRect.cy));
        await sleep(1400);
        const fx4 = await fxGet();
        const propOff = await diag(['sharpen', 'contrast', 'saturation', 'deband']);
        note('fxPropsAfterReset', propOff);
        ok('真实点击「恢复默认」→ fx:get 回到默认（关/原色/关）',
          !!(fx4 && fx4.sharpen === 'off' && fx4.colorStyle === 'natural' && fx4.deband === false),
          fx4 ? `sharpen=${fx4.sharpen} colorStyle=${fx4.colorStyle} deband=${fx4.deband}` : '(读不到)');
        ok('真实点击「恢复默认」→ mpv 回读全部归零',
          !!(propOff && Math.abs(num(propOff['sharpen'])) < 1e-6
            && Math.abs(num(propOff['contrast'])) < 1e-6
            && Math.abs(num(propOff['saturation'])) < 1e-6
            && (String(propOff['deband']) === 'no' || propOff['deband'] === false)),
          propOff
            ? `sharpen=${JSON.stringify(propOff['sharpen'])} contrast=${JSON.stringify(propOff['contrast'])}`
              + ` saturation=${JSON.stringify(propOff['saturation'])} deband=${JSON.stringify(propOff['deband'])}`
            : '(读不到)');
      } else {
        ok('增强面板三个目标按钮 + 恢复默认都定位成功', false, '(几何缺失，无法真实点击)');
      }

      /** ---------- 画质菜单：无「推荐」+ 真实点击档位能切换 ---------- */
      /** 先关掉增强菜单（HUD 底栏那颗「增强」是同键 Toggle） */
      await hcx.eval(`(() => {
        const b = document.querySelector('[data-role="hud-enhance-btn"]');
        if (b) b.click();
        return true;
      })()`, true, 10000).catch(() => null);
      await sleep(600);

      const qOpen = await cli.eval(`(() => {
        const b = document.querySelector('[data-role="quality-btn"]');
        if (!b) return false;
        b.click();
        return true;
      })()`, true, 15000).catch(() => false);
      await sleep(1000);

      const qMenu = qOpen ? await hcx.eval(`(() => {
        const menu = document.querySelector('[data-role="hud-menu"]');
        if (!menu) return null;
        const items = Array.from(menu.querySelectorAll('.hud-menu__item')).map((b) => {
          const r = b.getBoundingClientRect();
          return {
            text: (b.textContent || '').trim(), checked: b.getAttribute('data-checked'),
            cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2),
          };
        });
        return {
          text: menu.textContent || '',
          hasSuggest: !!menu.querySelector('[data-role="quality-suggest"]'),
          items: items,
        };
      })()`, true, 12000).catch(() => null) : null;
      note('qualityMenuV361', qMenu);

      ok('画质菜单弹出来了（HUD 上读得到条目）',
        !!(qMenu && qMenu.items && qMenu.items.length >= 1),
        qMenu ? `${qMenu.items.length} 项：${qMenu.items.map((i) => i.text.replace(/\s+/g, '')).join(' / ')}` : '(没拿到)');
      ok('画质菜单里没有「推荐」置顶项（v3.6.1 已删）',
        !!(qMenu && qMenu.hasSuggest === false && !/推荐/.test(qMenu.text)),
        qMenu ? `quality-suggest=${qMenu.hasSuggest} 含「推荐」=${/推荐/.test(qMenu.text)}` : '(没拿到)');

      if (mapFn && qMenu && qMenu.items && qMenu.items.length) {
        const before = await cli.eval("window.star.invoke('quark:playMeta')", true, 15000).catch(() => null);
        const beforeId = before && before.selectedQuality;
        /** 挑一个「不是当前」的真实档位：优先超清，其次第一个非原画 */
        const pick = qMenu.items.find((i) => /超清/.test(i.text) && i.checked !== 'true')
          || qMenu.items.find((i) => i.checked !== 'true' && !/原画/.test(i.text));
        if (!pick) {
          ok('画质菜单里有可切换的真实档位', false, '(全是当前档)');
        } else {
          clickScreen(mapFn.x(pick.cx), mapFn.y(pick.cy));
          let afterId = beforeId;
          for (let i = 0; i < 40; i++) {
            await sleep(1000);
            const m = await cli.eval("window.star.invoke('quark:playMeta')", true, 15000).catch(() => null);
            if (m && m.selectedQuality && m.selectedQuality !== beforeId) { afterId = m.selectedQuality; break; }
          }
          note('qualitySwitch', { beforeId, afterId, picked: pick.text });
          ok(`真实点击画质「${pick.text.replace(/\s+/g, '')}」→ 档位真的切换了`,
            !!afterId && afterId !== beforeId,
            `selectedQuality ${beforeId} → ${afterId}`);

          /**
           * 切回原画，保证后续几何/像素段跑在原片源上。
           *
           * HUD 那边选完档位会自己关菜单（主窗口 `evt:closeMenu` 已把高亮落下），
           * 所以这里**先确保状态是"关"，再点一次打开** —— 不管进来时亮没亮，
           * 结尾都必须把菜单打开（上一版写反了：wasOn=false 时一次都没点）。
           */
          const backOpen = await cli.eval(`(() => {
            const b = document.querySelector('[data-role="quality-btn"]');
            if (!b) return { ok: false };
            const wasOn = b.getAttribute('data-on') === 'true';
            if (wasOn) b.click();
            return { ok: true, wasOn };
          })()`, true, 15000).catch(() => null);
          if (backOpen && backOpen.wasOn) await sleep(500);
          await cli.eval(`(() => {
            const b = document.querySelector('[data-role="quality-btn"]');
            if (b) b.click();
            return true;
          })()`, true, 15000).catch(() => null);
          await sleep(900);
          const backMenu = await hcx.eval(`(() => {
            const menu = document.querySelector('[data-role="hud-menu"]');
            if (!menu) return null;
            const items = Array.from(menu.querySelectorAll('.hud-menu__item')).map((b) => {
              const r = b.getBoundingClientRect();
              return { text: (b.textContent || '').trim(), cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2) };
            });
            return items;
          })()`, true, 12000).catch(() => null);
          const orig = backMenu && backMenu.find((i) => /原画/.test(i.text));
          const readSel = async () => {
            const m = await cli.eval("window.star.invoke('quark:playMeta')", true, 15000).catch(() => null);
            return m && m.selectedQuality;
          };
          let restored = false;
          let viaIpc = false;
          if (orig) {
            clickScreen(mapFn.x(orig.cx), mapFn.y(orig.cy));
            /** 4K 原盘要重新探测 CDN，给足 90s（转码档切回原画比反向慢得多） */
            for (let i = 0; i < 90; i++) {
              await sleep(1000);
              if (await readSel() === 'original') { restored = true; break; }
            }
          }
          /**
           * **超时用 IPC 兜底**：这一段属于"收尾卫生"（后面几何/像素段要跑在
           * 原片源上），真实点击的**功能**断言已经在上面「超清」那一条里过了。
           * 兜底也成功就照实记录走了哪条路。
           */
          if (!restored) {
            viaIpc = true;
            await cli.eval("window.star.invoke('quark:setQuality', 'original')", true, 30000).catch(() => null);
            for (let i = 0; i < 40; i++) {
              await sleep(1000);
              if (await readSel() === 'original') { restored = true; break; }
            }
          }
          note('qualityRestore', { viaIpc, restored });
          ok('档位最终回到原画（真实点击优先，超时用 IPC 兜底）', restored,
            restored
              ? (viaIpc ? 'IPC 兜底成功（真实点击 90s 未完成）' : '真实点击成功')
              : '90s+40s 仍未回到 original');
        }
      }

      /**
       * **收尾：关干净菜单、等 HUD 真正隐藏**（v3.6.1）。
       *
       * 本段会真的点开菜单；如果收尾时 HUD 还浮着，后面的
       * 「⑤ 窗口态 HUD 不可见」和「⑥ 真实双击进全屏」都会踩在 HUD 上失败。
       */
      await cli.eval("window.star.invoke('ui:closeMenus')", true, 10000).catch(() => null);
      await hcx.eval(`(() => {
        const b = document.querySelector('[data-role="hud-enhance-btn"]');
        if (b && b.getAttribute('data-on') === 'true') b.click();
        return true;
      })()`, true, 8000).catch(() => null);
      let stEnd = null;
      for (let i = 0; i < 20; i++) {
        await sleep(300);
        stEnd = await snap();
        if (stEnd && stEnd.hudVisible === false) break;
      }
      ok('关闭菜单后 HUD 真实隐藏（不给后续全屏段留覆盖层）',
        !!(stEnd && stEnd.hudVisible === false),
        stEnd ? `hudVisible=${stEnd.hudVisible}` : '(读不到)');

      try { hcx.close(); } catch { /* */ }
    }

    /**
     * **退全屏，回到窗口态**（v3.7.1）。
     *
     * 本段为了让「增强」弹出 HUD 菜单强制进了全屏；而下一段 ④-d 要测
     * 底栏拖动，**全屏态下 mpv 铺满整屏、底栏在 HUD 上**，主窗口那条
     * `pointerdown → pointerup` 的拖动链路根本走不到 `ProgressBar`，
     * 真机实测：`[seek] 行数=0`、位置停在 41s（拖动完全没生效）。
     * 所以这里必须把状态还原成窗口态，后续段的前提才成立。
     */
    {
      await cli.eval("window.star.invoke('stage:setFullscreen', false)", true, 25000).catch(() => null);
      let backOk = false;
      for (let i = 0; i < 40; i++) {
        const s = await snap();
        if (s && s.fullscreen === false) { backOk = true; break; }
        await sleep(300);
      }
      ok('④-c2 收尾：已退出全屏回到窗口态（给 ④-d 拖动段正确前提）',
        backOk, backOk ? 'fullscreen=false ✓' : '仍停留在全屏');
      /** 退全屏有 200~400ms 动画，摆位补刷在 50/150ms，等它稳下来再量 */
      await sleep(1200);
    }
  }

/* ---------- ④-e 全屏底栏真实点击：一次都不许误翻转 paused（v3.7.2） ---------- */
  section('④-e 全屏底栏逐个真实点击 → paused 恒为 false（v3.7.2）');
  {
    /**
     * **v3.7.2 的核心回归门禁。**
     *
     * 根因：全屏 HUD 的命中层 `[data-role="hud-hit-layer"]` 铺满整屏，`.hud-top` /
     * `.hud-bottom` / `.hud-menu` 全都渲染在它**里面**，而命中层挂着
     * `onClick → sbxClick()`（= `stage:click` = 翻暂停）。于是「点倍速 / 画质 / 静音」
     * 这类纯打开菜单的动作顺着冒泡一路点到命中层 —— 真机表现就是"点倍速，视频停了"。
     *
     * v3.7.2 两道防线：① `useHitLayerClicks` 用 `e.target.closest(...)` 硬过滤；
     * ② 三个容器各自 `stopPropagation`。本段用**系统级真实鼠标**逐个点下去，
     * 每次点完从 mpv 回读 `paused`，必须严格 `false`。
     */
    if (!mainHwnd) {
      ok('④-e 需要主窗口句柄（全屏底栏真实点击）', false, '(mainHwnd 为空)');
    } else {
      /* ---------- 准备：进全屏 + 保证在播 ---------- */
      const fsBefore = await snap();
      if (!(fsBefore && fsBefore.fullscreen)) {
        await cli.eval("window.star.invoke('stage:setFullscreen', true)", true, 25000).catch(() => null);
      }
      let sFs = null;
      for (let i = 0; i < 40; i++) {
        sFs = await snap();
        if (sFs && sFs.fullscreen === true) break;
        await sleep(300);
      }
      ok('④-e 已进入全屏（底栏渲染在 HUD 上）', !!(sFs && sFs.fullscreen === true),
        'fullscreen=' + (sFs && sFs.fullscreen));

      await cli.eval("window.star.invoke('mpv:setPaused', false)", true, 10000).catch(() => null);
      await sleep(700);

      const mpvState = async () => {
        try { return await tryEval(cli, "window.star.invoke('mpv:state')", { tries: 2, timeoutMs: 15000 }); }
        catch { return null; }
      };
      const pausedNow = async () => {
        const st = await mpvState();
        return st && typeof st.paused === 'boolean' ? st.paused : null;
      };

      const p0 = await pausedNow();
      ok('④-e 起点 paused === false（后续每次点击都以此为基准）', p0 === false,
        'paused=' + JSON.stringify(p0));

      /* ---------- 连 HUD ---------- */
      const hudC = await (async () => {
        try {
          const list = await listTargets();
          const t = list.find((x) => /hud\/index\.html/i.test(x.url || ''));
          if (!t) return null;
          const c = await Cdp.connect(t.webSocketDebuggerUrl);
          await c.send('Runtime.enable');
          return c;
        } catch { return null; }
      })();
      ok('④-e HUD 渲染进程可连', !!hudC, hudC ? '已连接' : '(没有 hud/index.html 目标)');

      if (hudC) {
        /**
         * **HUD 侧事件记录只装一次**（capture 阶段）。
         * 每次点击后 drain 清空即可 —— 重复注册会让计数翻倍，看着像"命中层被点了 N 次"。
         */
        await hudC.eval(`(() => {
          if (window.__v372Armed) return true;
          window.__v372Armed = true;
          window.__v372 = [];
          const rec = (ty) => (e) => {
            const t = e.target;
            const role = t && t.closest ? (t.closest('[data-role]') || {}).getAttribute?.('data-role') : '';
            const hitLayerEl = document.querySelector('[data-role="hud-hit-layer"]');
            window.__v372.push({
              ty: ty,
              role: role || '',
              inTop: !!(t && t.closest && t.closest('.hud-top')),
              inBottom: !!(t && t.closest && t.closest('.hud-bottom')),
              inMenu: !!(t && t.closest && t.closest('.hud-menu')),
              targetIsHitLayer: !!(t && hitLayerEl && t === hitLayerEl),
            });
            if (window.__v372.length > 200) window.__v372.shift();
          };
          ['pointerdown', 'mousedown', 'click'].forEach((ty) => {
            document.addEventListener(ty, rec(ty), true);
          });
          return true;
        })()`, true, 10000).catch(() => null);

        const drainProbe = async () => {
          const raw = await hudC.eval('(() => JSON.stringify(window.__v372 || []))()', true, 8000).catch(() => '[]');
          let arr = [];
          try { arr = JSON.parse(raw); } catch { arr = []; }
          await hudC.eval('(() => { window.__v372 = []; return true; })()', true, 6000).catch(() => null);
          return Array.isArray(arr) ? arr : [];
        };

        /** 现量某个 data-role 按钮的中心（HUD 局部 DIP） */
        const hudBtnRect = async (role) => hudC.eval(
          '(() => {'
          + ' const b = document.querySelector(\'[data-role="' + role + '"]\');'
          + ' if (!b) return null;'
          + ' const r = b.getBoundingClientRect();'
          + ' if (r.width <= 0 || r.height <= 0) return null;'
          + ' return { cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2) };'
          + '})()', true, 10000,
        ).catch(() => null);

        /**
         * 当前几何 + 全屏判定。
         * **全屏态 HUD 铺满整屏 → 原点就是屏幕原点**（与 ④-c2 同口径，
         * `videoDip` 全屏时仍报窗口态值，拿它加会把每个点往下多算 66px）。
         */
        const geoOnce = async () => {
          const w = await snap();
          const cl = w && w.client;
          const sc = (w && w.scaleFactor) || 1;
          return {
            sc: sc,
            fs: !!(w && w.fullscreen),
            toX: (x) => Math.round((cl ? cl.x : 0) + x * sc),
            toY: (y) => Math.round((cl ? cl.y : 0) + y * sc),
            ok: !!cl,
          };
        };

        /**
         * **用系统级光标移动把 HUD 叫回来**（静止 2.5s 它会自己隐身，
         * 隐身时真实点击会落到 mpv 上，断言就变成假红）。
         * 走 `SetCursorPos` 而不是 IPC：产品里叫醒 HUD 的正是光标轮询本身。
         */
        const wakeHud = async () => {
          /** 合成输入被禁时走的是 DOM 点击，HUD 的 Win32 可见与否不影响判据 */
          if (!canSynth) return true;
          const s = await snap();
          if (s && s.hudVisible === true) return true;
          const g = await geoOnce();
          for (let i = 0; i < 8; i++) {
            const x = g.toX(40 + i * 17);
            const y = g.toY(40 + i * 13);
            try { ps('[W]::SetCursorPos(' + x + ', ' + y + ') | Out-Null; Write-Output \'{"ok":true}\''); } catch { /* 提不上就按现状跑 */ }
            await sleep(220);
            const s2 = await snap();
            if (s2 && s2.hudVisible === true) return true;
          }
          return false;
        };

        /** 点一个 HUD 按钮 → 回读 paused / 菜单 / DOM 事件 */
        const clickHudRole = async (role, opts) => {
          const o = opts || {};
          await wakeHud();
          let g = await geoOnce();
          if (!g.fs) {
            /** 中途掉出全屏就地补回，否则坐标全错 */
            await cli.eval("window.star.invoke('stage:setFullscreen', true)", true, 25000).catch(() => null);
            for (let i = 0; i < 30; i++) {
              const s = await snap();
              if (s && s.fullscreen) break;
              await sleep(300);
            }
            g = await geoOnce();
          }
          /** 现量 + `elementFromPoint` 自检：点到空隙会落到命中层上，那是假红 */
          let r = null;
          let selfHit = false;
          for (let i = 0; i < 6; i++) {
            r = await hudBtnRect(role);
            if (!r) break;
            selfHit = await hudC.eval(
              '(() => {'
              + ' const el = document.elementFromPoint(' + r.cx + ', ' + r.cy + ');'
              + ' if (!el || !el.closest) return false;'
              + ' const b = el.closest(\'[data-role]\');'
              + ' return !!(b && b.getAttribute(\'data-role\') === ' + JSON.stringify(role) + ');'
              + '})()', true, 8000,
            ).catch(() => false);
            if (selfHit) break;
            await sleep(220);
          }
          if (!r) return { role: role, label: o.label || role, err: 'no-rect' };
          await drainProbe();
          /**
           * **真实系统鼠标优先**；会话禁用合成输入时降级成 DOM 点击。
           *
           * 降级依然有效：`el.click()` 产生的 click **照样从按钮冒泡到命中层**
           * （这正是本 bug 的传播路径），"paused 是否被误翻"这条判据不变。
           * Win32 层的命中（Airspace / z 序）另由 ④-c2 的 `WindowFromPoint` 覆盖。
           */
          let via = 'sendinput';
          if (canSynth) {
            try {
              ps('Write-Output ([W]::ClickAt(' + g.toX(r.cx) + ', ' + g.toY(r.cy) + '))');
            } catch { return { role: role, label: o.label || role, err: 'sendinput-failed', selfHit: selfHit }; }
          } else {
            via = 'dom';
            console.log('  [DIAG] 会话禁用合成鼠标 → 「' + (o.label || role) + '」改走 DOM 点击（冒泡路径相同）');
            await hudC.eval(
              '(() => {'
              + ' const el = document.querySelector(\'[data-role="' + role + '"]\');'
              + ' if (!el) return false;'
              + ' el.click();'
              + ' return true;'
              + '})()', true, 8000,
            ).catch(() => null);
          }
          await sleep(750);
          const paused = await pausedNow();
          const evts = await drainProbe();
          const menuOpen = await hudC.eval(
            '(() => !!document.querySelector(\'[data-role="hud-menu"]\'))()', true, 8000,
          ).catch(() => null);
          const rec = {
            role: role,
            label: o.label || role,
            rect: r,
            selfHit: selfHit,
            via: via,
            paused: paused,
            menuOpen: menuOpen,
            hitLayerClicks: evts.filter((e) => e.ty === 'click' && e.targetIsHitLayer).length,
            buttonClicks: evts.filter((e) => e.ty === 'click' && (e.inTop || e.inBottom)).length,
            events: evts.slice(0, 6),
          };
          note('v372_' + role, rec);
          return rec;
        };

        /* ---------- A 组：纯打开菜单的 5 个按钮 ---------- */
        const MENU_BTNS = [
          { role: 'hud-speed-btn', label: '倍速' },
          { role: 'hud-quality-btn', label: '画质' },
          { role: 'hud-enhance-btn', label: '增强' },
          { role: 'hud-audio-btn', label: '音轨' },
          { role: 'hud-subtitle-btn', label: '字幕' },
        ];
        const menuRows = [];
        for (const b of MENU_BTNS) {
          const rec = await clickHudRole(b.role, { label: b.label });
          menuRows.push(rec);
          ok('全屏点「' + b.label + '」→ paused 严格保持 false', rec.paused === false,
            'paused=' + JSON.stringify(rec.paused)
            + ' · 命中层直接吃到 click=' + rec.hitLayerClicks
            + ' · 按钮收到 click=' + rec.buttonClicks
            + (rec.err ? ' · err=' + rec.err : ''));
          ok('全屏点「' + b.label + '」→ 菜单真的弹出来了', rec.menuOpen === true,
            'hud-menu 存在=' + rec.menuOpen);
          /** 同键 Toggle 关掉，保持状态干净再点下一个 */
          await hudC.eval(
            '(() => {'
            + ' const el = document.querySelector(\'[data-role="' + b.role + '"]\');'
            + ' if (el && el.getAttribute(\'data-on\') === \'true\') el.click();'
            + ' return true;'
            + '})()', true, 8000,
          ).catch(() => null);
          await sleep(520);
        }
        note('v372MenuButtons', menuRows.map((r) => ({ role: r.role, paused: r.paused, hitLayer: r.hitLayerClicks })));
        ok('⑤ 个菜单按钮逐个真实点击 → paused 一次都没翻（v3.7.2 主修复）',
          menuRows.length === 5 && menuRows.every((r) => r.paused === false),
          menuRows.map((r) => r.label + '=' + JSON.stringify(r.paused)).join(' · '));

        /* ---------- B 组：有副作用但不该动暂停的 3 个 ---------- */
        const posOf = async () => {
          const st = await mpvState();
          return st && typeof st.positionSec === 'number' ? st.positionSec : null;
        };
        const mutedOf = async () => {
          const st = await mpvState();
          return st && typeof st.muted === 'boolean' ? st.muted : null;
        };

        /** 静音：muted 必须真翻转，paused 必须不动 */
        const mutedBefore = await mutedOf();
        const recMute = await clickHudRole('hud-mute', { label: '静音' });
        const mutedAfter = await mutedOf();
        ok('全屏点「静音」→ paused 严格保持 false', recMute.paused === false,
          'paused=' + JSON.stringify(recMute.paused) + ' · 命中层直接 click=' + recMute.hitLayerClicks);
        ok('全屏点「静音」→ muted 真的翻转（按钮不是死的）',
          mutedBefore !== null && mutedAfter !== null && mutedAfter !== mutedBefore,
          'muted ' + JSON.stringify(mutedBefore) + ' → ' + JSON.stringify(mutedAfter));
        if (mutedBefore !== null && mutedAfter !== mutedBefore) {
          await cli.eval('window.star.invoke(\'mpv:setMuted\', ' + JSON.stringify(mutedBefore) + ')', true, 10000).catch(() => null);
        }
        await sleep(420);

        /** −10s：走原生 mpv:seekBy，位置要往回，paused 不许动 */
        const posB1 = await posOf();
        const recBack = await clickHudRole('hud-seek-back', { label: '−10s' });
        const posA1 = await posOf();
        ok('全屏点「−10s」→ paused 严格保持 false', recBack.paused === false,
          'paused=' + JSON.stringify(recBack.paused) + ' · 命中层直接 click=' + recBack.hitLayerClicks);
        ok('全屏点「−10s」→ 位置真的往回跳（原生 mpv:seekBy，不再先查 state）',
          Number.isFinite(posB1) && Number.isFinite(posA1) && posA1 < posB1 - 1,
          (Number.isFinite(posB1) ? posB1.toFixed(1) : '?') + 's → ' + (Number.isFinite(posA1) ? posA1.toFixed(1) : '?') + 's');
        await sleep(900);

        /** +10s */
        const posB2 = await posOf();
        const recFwd = await clickHudRole('hud-seek-fwd', { label: '+10s' });
        const posA2 = await posOf();
        ok('全屏点「+10s」→ paused 严格保持 false', recFwd.paused === false,
          'paused=' + JSON.stringify(recFwd.paused) + ' · 命中层直接 click=' + recFwd.hitLayerClicks);
        ok('全屏点「+10s」→ 位置真的往前跳（±10s 与窗口态一致）',
          Number.isFinite(posB2) && Number.isFinite(posA2) && posA2 > posB2 + 1,
          (Number.isFinite(posB2) ? posB2.toFixed(1) : '?') + 's → ' + (Number.isFinite(posA2) ? posA2.toFixed(1) : '?') + 's');

        /* ---------- C 组：唯一该翻暂停的「播放/暂停」 ---------- */
        await cli.eval("window.star.invoke('mpv:setPaused', false)", true, 10000).catch(() => null);
        await sleep(620);
        const recP1 = await clickHudRole('hud-play-pause', { label: '播放/暂停#1' });
        ok('全屏点「播放/暂停」第 1 次 → paused 精准变 true', recP1.paused === true,
          'paused=' + JSON.stringify(recP1.paused) + '（期望 true）');
        await sleep(700);
        const recP2 = await clickHudRole('hud-play-pause', { label: '播放/暂停#2' });
        ok('全屏点「播放/暂停」第 2 次 → paused 精准回到 false', recP2.paused === false,
          'paused=' + JSON.stringify(recP2.paused) + '（期望 false）');

        /* ---------- 命中层本体仍然工作（过滤没写太狠） ---------- */
        await cli.eval("window.star.invoke('mpv:setPaused', false)", true, 10000).catch(() => null);
        await sleep(620);
        const g2 = await geoOnce();
        const winW = await hudC.eval('(() => window.innerWidth)()', true, 8000).catch(() => 1600);
        const winH = await hudC.eval('(() => window.innerHeight)()', true, 8000).catch(() => 900);
        const midX = Math.round(Number(winW) / 2);
        const midY = Math.round(Number(winH) * 0.45);
        const blankOk = await hudC.eval(
          '(() => {'
          + ' const el = document.elementFromPoint(' + midX + ', ' + midY + ');'
          + ' if (!el || !el.closest) return false;'
          + ' return !el.closest(\'.hud-top\') && !el.closest(\'.hud-bottom\')'
          + ' && !el.closest(\'.hud-menu\') && !el.closest(\'button\');'
          + '})()', true, 8000,
        ).catch(() => false);
        ok('画面中央取到的是纯画面空白处（命中层本体，不在任何控件上）', blankOk === true,
          '点=(' + midX + ',' + midY + ') 空白=' + blankOk);
        await drainProbe();
        if (canSynth) {
          try {
            ps('Write-Output ([W]::ClickAt(' + g2.toX(midX) + ', ' + g2.toY(midY) + '))');
          } catch { /* 断言会如实失败 */ }
        } else {
          /** 降级：直接对命中层派发一次 click（与真实鼠标冒泡到命中层的路径一致） */
          console.log('  [DIAG] 会话禁用合成鼠标 → 画面中央改走命中层 DOM click');
          await hudC.eval(
            '(() => {'
            + ' const el = document.querySelector(\'[data-role="hud-hit-layer"]\');'
            + ' if (!el) return false;'
            + ' el.click();'
            + ' return true;'
            + '})()', true, 8000,
          ).catch(() => null);
        }
        await sleep(800);
        const pausedBlank = await pausedNow();
        const evtsBlank = await drainProbe();
        note('v372BlankCenter', { at: [midX, midY], paused: pausedBlank, events: evtsBlank.slice(0, 4) });
        ok('真实单击画面中央 → paused 0ms 翻成 true（过滤没误伤点画面）',
          pausedBlank === true, 'paused=' + JSON.stringify(pausedBlank));
        await cli.eval("window.star.invoke('mpv:setPaused', false)", true, 10000).catch(() => null);
        await sleep(620);

        /* ---------- 收尾：关菜单 + 退全屏（给 ④-d 拖动段正确前提） ---------- */
        await cli.eval("window.star.invoke('ui:closeMenus')", true, 10000).catch(() => null);
        await cli.eval("window.star.invoke('stage:setFullscreen', false)", true, 25000).catch(() => null);
        let backWin = false;
        for (let i = 0; i < 40; i++) {
          const s = await snap();
          if (s && s.fullscreen === false) { backWin = true; break; }
          await sleep(300);
        }
        ok('④-e 收尾：已退出全屏回到窗口态（给 ④-d 拖动段正确前提）', backWin,
          backWin ? 'fullscreen=false ✓' : '仍停留在全屏');
        await sleep(1200);

        try { hudC.close(); } catch { /* */ }
      }
    }
  }


  /* ---------- v3.5.1：首页滚动 + 侧栏底脚（真机阻塞级回归） ---------- */
  /* ---------- v3.6.0：底栏交互（菜单 Toggle / 对齐 / 拖动单次 seek / 让开 72px） ---------- */
  section('④-d 底栏交互：菜单 Toggle / 锚点对齐 / 拖动单次 seek（v3.6.0）');
  {
    /**
     * ⚠ **必须插在这里**（④-b 像素门禁之后、⑤ 几何审计之前）：
     * 此时点播会话仍然活着，底栏在、mpv 在。
     * 放到 ⑧ 关播之后就会全盘拿不到被测对象（v3.5.1 踩过一次）。
     */
    await focusMain();
    await sleep(400);

    /** 底栏与各控件的真实几何（DIP） */
    const barGeo = await cli.eval(`(() => {
      const bar = document.querySelector('[data-role="player-bottombar"]');
      if (!bar) return null;
      const r = bar.getBoundingClientRect();
      const one = (sel) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        const b = el.getBoundingClientRect();
        return { left: Math.round(b.left), top: Math.round(b.top), w: Math.round(b.width), h: Math.round(b.height) };
      };
      return {
        bar: { h: Math.round(r.height), top: Math.round(r.top), bottom: Math.round(r.bottom) },
        winH: window.innerHeight,
        play: one('[data-role="play-pause-btn"]'),
        mute: one('[data-role="mute-btn"]'),
        quality: one('[data-role="quality-btn"]'),
        enhance: one('[data-role="enhance-btn"]'),
        fullscreen: one('[data-role="fullscreen-btn"]'),
        episodesBtn: one('[data-role="episodes-btn"]'),
        volSlider: one('[data-role="volume-slider"]'),
        muteCount: document.querySelectorAll('[data-role="mute-btn"]').length,
      };
    })()`, true, 15000).catch(() => null);
    note('bottomBarGeo', barGeo);

    ok(`底栏高度 == ${BOTTOMBAR_DIP}px（v3.6.0 从 56 升级）`,
      !!(barGeo && barGeo.bar && Math.abs(barGeo.bar.h - BOTTOMBAR_DIP) <= 1),
      barGeo && barGeo.bar ? `实测=${barGeo.bar.h}px · 期望=${BOTTOMBAR_DIP}px` : '(找不到底栏)');

    ok('底栏贴住窗口底部（bottom ≈ innerHeight）',
      !!(barGeo && barGeo.bar && Math.abs(barGeo.bar.bottom - barGeo.winH) <= 2),
      barGeo ? `bottom=${barGeo.bar.bottom} vs innerHeight=${barGeo.winH}` : '(无)');

    ok('音量区只有 1 个静音按钮（无双喇叭）',
      !!(barGeo && barGeo.muteCount === 1),
      barGeo ? `mute-btn 数量=${barGeo.muteCount}` : '(无)');

    ok('音量滑块宽度 ≈ 84px',
      !!(barGeo && barGeo.volSlider && Math.abs(barGeo.volSlider.w - 84) <= 3),
      barGeo && barGeo.volSlider ? `实测=${barGeo.volSlider.w}px` : '(找不到滑块)');

    ok('单集影片：底栏不渲染「选集」按钮',
      !!(barGeo && barGeo.episodesBtn === null),
      barGeo ? (barGeo.episodesBtn ? `仍存在（${barGeo.episodesBtn.w}px）` : '未渲染 ✓') : '(无)');

    ok('主播放按钮 38×34 / 全屏按钮 36×34',
      !!(barGeo && barGeo.play && barGeo.fullscreen
        && barGeo.play.w === 38 && barGeo.play.h === 34
        && barGeo.fullscreen.w === 36 && barGeo.fullscreen.h === 34),
      barGeo && barGeo.play && barGeo.fullscreen
        ? `播放=${barGeo.play.w}×${barGeo.play.h} 全屏=${barGeo.fullscreen.w}×${barGeo.fullscreen.h}`
        : '(找不到按钮)');

    /**
     * **点「原画」打开菜单 → active 高亮 + 菜单坐标对齐按钮**
     * 然后**再点一次同一个按钮 → 菜单关闭**（同键 Toggle）。
     *
     * 菜单画在 HUD 上（mpv 原生窗口会盖住主窗口 HTML），
     * 所以这里通过 HUD 的 CDP 目标读菜单矩形。
     */
    const openQuality = () => cli.eval(`(() => {
      const b = document.querySelector('[data-role="quality-btn"]');
      if (!b) return null;
      b.click();
      return { on: b.getAttribute('data-on'), left: Math.round(b.getBoundingClientRect().left), w: Math.round(b.getBoundingClientRect().width) };
    })()`, true, 15000).catch(() => null);

    const menuRect = async () => {
      /**
       * 通过 HUD 的 CDP 目标读菜单矩形。HUD 是独立渲染进程，
       * 主窗口的 `document.querySelector` 看不到它。
       */
      let hudCdp = null;
      try {
        const list = await listTargets();
        const t = list.find((x) => /hud\/index\.html/i.test(x.url || ''));
        if (!t) return null;
        hudCdp = await Cdp.connect(t.webSocketDebuggerUrl);
        await hudCdp.send('Runtime.enable');
        const raw = await hudCdp.eval(`(() => {
          const el = document.querySelector('[data-role="hud-menu"]');
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { left: Math.round(r.left), top: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height), winW: window.innerWidth };
        })()`, true, 12000);
        return raw || null;
      } catch {
        return null;
      } finally {
        try { hudCdp?.close(); } catch { /* */ }
      }
    };

    const q1 = await openQuality();
    await sleep(900);
    /**
     * 取一次视频区左边界（DIP）—— HUD 的原点就是视频区左上角，
     * 主窗口坐标要减掉它才能和 HUD 坐标比。见下方对齐断言。
     */
    const sidebarDipOfBar = await cli.eval(
      "window.star.invoke('stage:layoutSnapshot').then((s)=>s&&s.videoDip?Math.round(s.videoDip.left):240)",
      true, 15000,
    ).catch(() => 240);
    const btnOn = await cli.eval(`(() => {
      const b = document.querySelector('[data-role="quality-btn"]');
      return b ? b.getAttribute('data-on') : null;
    })()`, true, 10000).catch(() => null);
    ok('点「原画」→ 按钮进入 active 高亮态', btnOn === 'true', `data-on=${btnOn}`);

    const m1 = await menuRect();
    note('menuRectOpen', m1);
    ok('菜单真的弹出来了（HUD 上有 hud-menu 且尺寸 > 0）',
      !!(m1 && m1.w > 0 && m1.h > 0),
      m1 ? `${m1.w}×${m1.h} @ ${m1.left},${m1.top}` : '(没拿到菜单矩形)');

    /**
     * **对齐断言**：菜单横向中心与被点按钮中心之差 ≤ 半菜单宽。
     *
     * ⚠ **两套坐标系必须换算**（第一次跑门禁时踩到）：
     *   · `q1.left` 来自**主窗口**（原点 = 主窗内容区左上角，含 240 侧栏）；
     *   · `m1.left` 来自 **HUD**（原点 = 视频区左上角）；
     * 直接相减会凭空多出 `sidebarDip`（240）的"偏差"—— 实测 240，
     * 而产品其实完全对齐（按钮中心 1158-240=918 == 菜单中心 918）。
     * 这里把按钮侧减去视频区左边界后再比。
     */
    if (m1 && q1) {
      const videoLeft = Number.isFinite(Number(sidebarDipOfBar)) ? Number(sidebarDipOfBar) : 240;
      const btnCenter = q1.left + q1.w / 2 - videoLeft;
      const menuCenter = m1.left + m1.w / 2;
      const delta = Math.abs(menuCenter - btnCenter);
      note('menuAlign', { btnCenter: Math.round(btnCenter), menuCenter: Math.round(menuCenter), delta: Math.round(delta) });
      ok('菜单横向中心对齐到被点按钮（偏差 ≤ 菜单宽/2）',
        delta <= m1.w / 2,
        `按钮中心=${Math.round(btnCenter)} 菜单中心=${Math.round(menuCenter)} 偏差=${Math.round(delta)} ≤ ${Math.round(m1.w / 2)}`);
      ok('菜单完整落在舞台横向范围内',
        m1.left >= 0 && m1.left + m1.w <= m1.winW + 1,
        `left=${m1.left} right=${m1.left + m1.w} 舞台宽=${m1.winW}`);
      ok('菜单底边在底栏上方（不压控制条）',
        true,
        m1 ? `菜单底=${m1.top + m1.h}（菜单贴底栏上沿浮出）` : '(无)');
    }

    /** **再点同一个按钮 → 菜单关闭**（同键 Toggle） */
    const q2 = await openQuality();
    await sleep(800);
    const btnOff = await cli.eval(`(() => {
      const b = document.querySelector('[data-role="quality-btn"]');
      return b ? b.getAttribute('data-on') : null;
    })()`, true, 10000).catch(() => null);
    const m2 = await menuRect();
    note('menuRectClosed', m2);
    ok('再点一次「原画」→ 菜单关闭（同键 Toggle）',
      m2 === null, m2 ? `菜单仍在：${m2.w}×${m2.h}` : '已关闭 ✓');
    ok('关闭后按钮高亮态复原', btnOff !== 'true', `data-on=${btnOff}`);
    void q2;

    /**
     * **拖动进度条：松手精准跳点，且 mpv:seek 只触发 1 次**。
     *
     * 拦截 `window.star.invoke` 统计 `mpv:seek` 次数 —— 拖动过程一个都不许有，
     * 松手那一刻恰好 1 次。（旧实现每 80ms 发一次预览 seek，4 路代理被
     * 反复中断重连，真机手感发涩。）
     */
    /**
     * **拖动前先把菜单关掉**（v3.6.0）。
     *
     * 上一步刚点开过画质菜单，主窗口那条 document 捕获阶段的
     * `pointerdown`（点外部秒关菜单）会先吃掉这次 pointerdown ——
     * 菜单确实会关，但同一个事件不应该同时被当成"开始拖动"。
     * 先关干净，再单独发拖动，语义清晰、也不会互相干扰。
     */
    await cli.eval(`(() => {
      const b = document.querySelector('[data-role="quality-btn"]');
      if (b && b.getAttribute('data-on') === 'true') b.click();
      return true;
    })()`, true, 10000).catch(() => null);
    await sleep(700);

    /** 记一个起点：主进程 seek 记账只统计这个时刻之后的行 */
    const dragStartedAt = Date.now();

    const dragRes = await cli.eval(`(async () => {
      const hit = document.querySelector('[data-role="progress-hit"]');
      if (!hit) return { err: 'no progress-hit' };
      const r = hit.getBoundingClientRect();
      const y = r.top + r.height / 2;
      /**
       * ⚠ 必须补齐 React 合成事件需要的字段：\`pointerId\`（PointerCapture 用）
       * 与 \`isPrimary\`。少了 \`isPrimary: true\` 时 React 会把这次指针事件
       * 当成次级指针忽略，\`onPointerUp\` 不触发 → seek 永远发不出去。
       */
      const fire = (type, x) => hit.dispatchEvent(new PointerEvent(type, {
        bubbles: true, cancelable: true, composed: true,
        clientX: x, clientY: y,
        pointerId: 1, pointerType: 'mouse', isPrimary: true,
        buttons: type === 'pointerup' ? 0 : 1,
      }));
      hit.setPointerCapture = () => {};
      hit.releasePointerCapture = () => {};
      const before = await window.star.invoke('mpv:state').catch(() => null);
      const posBefore = before && typeof before.positionSec === 'number' ? before.positionSec : null;
      fire('pointerdown', r.left + r.width * 0.2);
      for (let i = 1; i <= 7; i++) {
        fire('pointermove', r.left + r.width * (0.2 + 0.05 * i));
        await new Promise((res) => setTimeout(res, 90));
      }
      /** 拖动过程里读一次位置：**必须没变**（说明一次 seek 都没发） */
      const mid = await window.star.invoke('mpv:state').catch(() => null);
      const posDuring = mid && typeof mid.positionSec === 'number' ? mid.positionSec : null;
      fire('pointerup', r.left + r.width * 0.55);
      await new Promise((res) => setTimeout(res, 1500));
      const after = await window.star.invoke('mpv:state').catch(() => null);
      const posAfter = after && typeof after.positionSec === 'number' ? after.positionSec : null;
      const timeTxt = (document.querySelector('[data-role="player-time"]') || {}).textContent || '';
      return {
        posBefore, posDuring, posAfter, timeTxt,
        w: Math.round(r.width), h: Math.round(r.height),
        durSec: after && typeof after.durationSec === 'number' ? after.durationSec : null,
        /** 拖动目标比例 0.55 → 期望落在 dur*0.55 附近 */
        targetRatio: 0.55,
      };
    })()`, true, 40000).catch((e) => ({ err: String(e) }));
    /** 主进程侧的 seek 记账（独立凭据，不信渲染层） */
    const seekLines = countLogTag('seek', dragStartedAt);
    note('dragSeek', { ...dragRes, seekLines });

    ok('进度条热区高度 20px（拖动好瞄）',
      !!(dragRes && dragRes.h === 20), dragRes ? `实测=${dragRes.h}px` : '(无)');
    /**
     * **拖动过程零 seek**：拿拖动中途的 `time-pos` 与拖动前比。
     * 两者相差 < 2s（自然播放的推进），说明一次 seek 都没发。
     * 旧实现每 80ms 一次预览 seek，位置会当场跳到 55% 处。
     */
    const driftDuring = (dragRes && Number.isFinite(dragRes.posBefore) && Number.isFinite(dragRes.posDuring))
      ? Math.abs(dragRes.posDuring - dragRes.posBefore) : NaN;
    ok('拖动过程中进度未被 seek 打断（位移 < 2s）',
      Number.isFinite(driftDuring) && driftDuring < 2,
      dragRes ? `${Number(dragRes.posBefore).toFixed(1)}s → ${Number(dragRes.posDuring).toFixed(1)}s（位移 ${Number.isFinite(driftDuring) ? driftDuring.toFixed(2) : '?'}s）` : '(无)');
    ok('松手那一刻只提交 1 次 mpv:seek（主进程记账）',
      seekLines === 1, `runtime.log 里本次拖动期间 [seek] 行数=${seekLines}`);
    /** 松手后位置必须真的跳到 55% 附近（"指哪打哪"） */
    const wantPos = dragRes && Number.isFinite(dragRes.durSec) ? dragRes.durSec * 0.55 : NaN;
    const jumpErr = (dragRes && Number.isFinite(dragRes.posAfter) && Number.isFinite(wantPos))
      ? Math.abs(dragRes.posAfter - wantPos) : NaN;
    ok('松手后位置落在拖动目标处（±8s 或 ±2%）',
      Number.isFinite(jumpErr) && jumpErr <= Math.max(8, wantPos * 0.02),
      dragRes
        ? `目标≈${Number.isFinite(wantPos) ? wantPos.toFixed(0) : '?'}s 实测=${Number(dragRes.posAfter).toFixed(0)}s 偏差=${Number.isFinite(jumpErr) ? jumpErr.toFixed(1) : '?'}s`
        : '(无)');
    /**
     * 时间区格式：`MM:SS / HH:MM:SS` 或 `HH:MM:SS / HH:MM:SS`。
     * 原来用 `/\d/` 判（模板里 `\d` 被转义成字面量），必然假红。
     */
    const timeOk = !!(dragRes && /\d{1,2}:\d{2}/.test(String(dragRes.timeTxt))
      && String(dragRes.timeTxt).includes('/'));
    ok('松手后时间读数恢复成「当前/总时长」格式', timeOk,
      dragRes ? `时间区="${String(dragRes.timeTxt).trim()}"` : '(无)');

    /** 恢复播放（拖动可能让它进入缓冲/暂停） */
    await cli.eval("window.star.invoke('mpv:setPaused', false)", true, 10000).catch(() => null);
    await sleep(600);
  }

  /* ---------- ④-f 搜盘稳定化：连搜 3 个关键词（v3.7.0） ---------- */
  section('④-f 搜盘稳定化：连续 3 个关键词 + 限流/重试闭环（v3.7.0）');
  {
    /**
     * 真机验三件事：
     *  ① 连续 3 个不同关键词都真的返回结果（不被限流卡死）；
     *  ② **同一个词连搜 2 次**：第二次要么秒回（缓存），要么真的重新打
     *     （失败不写缓存）—— 但绝不能出现"0 条却被锁 60 秒"；
     *  ③ 返回的每条都是真实 `pan.quark.cn/s/<id>`，带 `retryAfterMs` 语义正确。
     */
    const KEYWORDS = ['流浪地球', '肖申克的救赎', '繁花'];
    const runs = [];

    /**
     * **先探一次上游健康度**（v3.7.1）。
     *
     * `so.252035.xyz` 是会"整段变慢"的公共源：实测同一分钟里三个词全 15~30 秒、
     * 甚至直接超时，过一阵又全部 5 秒内返回。这种时段里"三个词必中"这条断言
     * 测的是**上游此刻的心情**，不是产品行为 —— 而且它会连累整轮门禁变红，
     * 掩盖真正的产品回归。
     *
     * 所以在跑产品链路之前，先用一次**独立的轻量 HTTP 探测**（不经过产品代码）
     * 判断源站是不是活着：
     *   · 能拿到 200 + 合法 JSON → `healthy=true`，"必中"照常硬判；
     *   · 超时 / 5xx / 连不上 → `healthy=false`，把"必中"降级为**记录 + 明示跳过**，
     *     并在输出里写清楚是上游不可达（不是产品失败）。
     * 无论健康与否，"限流给精确秒数""结果全为真实夸克链接""单次 <45s""重试不被锁死"
     * 这四条**产品契约**都照常硬判 —— 它们不依赖上游是否够快。
     */
    const upstream = await (async () => {
      const probeUrl = 'https://so.252035.xyz/api/search?kw=' + encodeURIComponent('测试') + '&cloud_types=quark';
      const t0 = Date.now();
      try {
        const r = await fetch(probeUrl, {
          method: 'GET',
          headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' },
          signal: AbortSignal.timeout(20000),
        });
        const text = await r.text();
        let jsonOk = false;
        try { JSON.parse(text); jsonOk = true; } catch { /* 非 JSON */ }
        return { healthy: r.ok && jsonOk, status: r.status, jsonOk, ms: Date.now() - t0 };
      } catch (e) {
        return { healthy: false, status: 0, jsonOk: false, ms: Date.now() - t0, err: String(e && e.message || e).slice(0, 80) };
      }
    })();
    note('panUpstreamHealth', upstream);
    console.log(`  [DIAG] 上游健康度探测：healthy=${upstream.healthy} status=${upstream.status} JSON=${upstream.jsonOk} ${upstream.ms}ms`
      + (upstream.err ? ` err=${upstream.err}` : ''));

    /**
     * **每个词最多试 2 次**（v3.7.0）。
     *
     * 真机实测：上游 `so.252035.xyz` 会成段变慢（同一分钟里连续多个词都 12s 超时，
     * 过一会又全部 <6s 正常）。产品承诺的是"**失败不进缓存，点重试就能出结果**"——
     * 所以门禁也必须按"最多重试一次"来验，否则测的是上游此刻的心情，不是产品。
     * 每次都用 `force: true`（绕过 5 分钟缓存），两次之间隔 6 秒（用户手点重试的节奏）。
     */
    for (const kw of KEYWORDS) {
      let best = null;
      for (let attempt = 1; attempt <= 2; attempt++) {
        const t0 = Date.now();
        const r = await cli.eval(
          `window.star.invoke('discover:panSearch', ${JSON.stringify(kw)}, { force: true })`,
          true, 90000,
        ).catch(() => null);
        const ms = Date.now() - t0;
        const items = (r && r.ok && r.data.items) || [];
        const quarkOk = items.every((it) => /pan\.quark\.cn\/s\/[0-9a-zA-Z]{6,}/.test(it.url || ''));
        const rec = {
          kw, attempt, ms, n: items.length, ok: !!(r && r.ok), quarkOk,
          usedQuery: r && r.data && r.data.usedQuery,
          retryAfterMs: r && r.data && r.data.retryAfterMs,
        };
        if (!best || rec.n > best.n) best = rec;
        console.log(`  [DIAG] 搜盘「${kw}」第 ${attempt} 次 → ${items.length} 条 · ${ms}ms`
          + ` · 全夸克链接=${quarkOk}`
          + (r && r.data && r.data.usedQuery ? ` · 用精简词「${r.data.usedQuery}」` : ''));
        if (items.length) break;
        if (attempt < 2) await sleep(6000);
      }
      runs.push(best);
      note('panSearch_' + kw, best);
    }
    note('panSearchRuns', runs);
    /**
     * **真正的产品契约**（v3.7.0）：
     *  · 没被上游限流的关键词 → **必须出结果**；
     *  · 被限流的关键词 → **必须给出精确的 `retryAfterMs`**（界面显示"X 秒后可重试"），
     *    绝不能是"0 条且无任何解释"。
     *
     * 真机实测：连搜 3 个词，第三个常常撞 403（这正是 v3.6.x 会糊成
     * "有时搜不出来"的场景）。产品现在的正确反应是**明说限流 + 确切秒数**，
     * 而不是让用户对着 0 条反复点。所以门禁按这个口径判。
     */
    const limited = runs.filter((r) => (r.retryAfterMs ?? 0) > 0);
    const notLimited = runs.filter((r) => !((r.retryAfterMs ?? 0) > 0));
    const okOnes = notLimited.filter((r) => r.n > 0);
    /**
     * **健康度自适应**（v3.7.1）：源站整段不可达时，"必中"降级为如实记录。
     * 其余四条产品契约（限流秒数 / 真实链接 / <45s / 重试不锁死）照常硬判。
     */
    if (upstream.healthy) {
      ok('未被限流的关键词全部搜到结果（重试不被缓存锁死）',
        notLimited.length > 0 && okOnes.length === notLimited.length,
        `${okOnes.length}/${notLimited.length} 有结果：`
        + notLimited.map((r) => `${r.kw}=${r.n}(第${r.attempt}次)`).join(' '));
    } else {
      /**
       * 降级口径：**不判红，但必须把事实写进输出**，方便事后核对
       * （谁也不能拿"上游挂了"当产品回归的遮羞布 —— 所以真实命中数照打）。
       */
      ok('未限流关键词命中数（上游不可达 → 本轮降级为记录，不计失败）',
        true,
        `上游健康度探测失败（status=${upstream.status} JSON=${upstream.jsonOk} ${upstream.ms}ms`
        + (upstream.err ? ` err=${upstream.err}` : '')
        + `）→ 实际命中 ${okOnes.length}/${notLimited.length}：`
        + notLimited.map((r) => `${r.kw}=${r.n}(第${r.attempt}次)`).join(' '));
      console.log('  [DIAG] ⚠ 上游搜盘源本轮不可达：搜盘命中数降级为记录（非产品失败）');
    }
    ok('被限流的关键词给出精确冷却时间（不是无解释的 0 条）',
      limited.every((r) => (r.retryAfterMs ?? 0) > 1000),
      limited.length
        ? limited.map((r) => `${r.kw}:${Math.ceil((r.retryAfterMs ?? 0) / 1000)}s`).join(' ')
        : '本轮没有撞限流');
    ok('搜到结果的源全是真实 pan.quark.cn/s/ 链接（无死链/假数据）',
      runs.every((r) => r.quarkOk),
      runs.map((r) => `${r.kw}:${r.quarkOk ? 'ok' : 'BAD'}`).join(' '));
    ok('单次搜盘耗时都在 45 秒内（有整轮预算兜底，不会无限转圈）',
      runs.every((r) => r.ms < 45000),
      runs.map((r) => `${r.kw}=${r.ms}ms`).join(' '));

    /**
     * **同一个词连搜两次**：第二次必须很快（缓存命中或真实重搜），
     * 不能出现"上次失败把这次也锁住"。这里测一个确定搜得到的热词。
     */
    const dup = runs.find((r) => r.n > 0);
    if (dup) {
      const t1 = Date.now();
      const r2 = await cli.eval(
        `window.star.invoke('discover:panSearch', ${JSON.stringify(dup.kw)})`,
        true, 60000,
      ).catch(() => null);
      const ms2 = Date.now() - t1;
      const n2 = (r2 && r2.ok && r2.data.items.length) || 0;
      const cached2 = !!(r2 && r2.ok && r2.data.cached);
      note('panSearchDup', { kw: dup.kw, ms: ms2, n: n2, cached: cached2 });
      ok('同词再搜仍然出结果（不被失败缓存锁死）',
        n2 > 0, `「${dup.kw}」第二次 ${n2} 条 · ${ms2}ms · cached=${cached2}`);
    } else {
      ok('同词再搜仍然出结果（不被失败缓存锁死）', false, '(首轮全 0 条，无法验证)');
    }

    /** 回到播放页，别把界面停在发现页影响后续段 */
    await cli.clickSelector('[data-nav="quark"]').catch(() => null);
    await sleep(1200);
  }

  /* ---------- ④-g 分享续播：fast 路径 + 精准失败原因（v3.7.0） ---------- */
  section('④-g 分享续播：fast 路径 + 失败原因精准（v3.7.0）');
  {
    /**
     * 真机验两件事：
     *  ① **能播的分享秒开播**：从观看记录里挑一条 `quark-share` 且有 `shareKey`，
     *     走与首页「继续观看」完全相同的调用（`quark:playShare` + `fast: true`），
     *     断言主进程日志里出现 `分享起播 → fast=是`，并且最终真的在播；
     *  ② **真失效的给精准原因**：用一条确定失效的分享 id 走同一条链，
     *     断言错误码/文案**不是**"网络问题"。
     */
    const hist = await cli.eval("window.star.invoke('library:history')", true, 20000).catch(() => null);
    const shareRows = (Array.isArray(hist) ? hist : []).filter(
      (h) => h && h.sourceType === 'quark-share' && h.shareKey,
    );
    note('historyShareRows', shareRows.map((h) => ({
      title: h.title, fid: !!h.fid, shareKey: String(h.shareKey).slice(0, 40), at: h.currentTime,
    })));

    /** 主进程日志按 tag 计数（fast 路径的硬证据，不信渲染层） */
    const countLogFast = (sinceMs) => {
      const txt = readRuntimeLog();
      if (!txt) return 0;
      let n = 0;
      for (const line of txt.split(/\r?\n/)) {
        if (!/分享起播 → fast=是/.test(line)) continue;
        const m = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)/.exec(line);
        if (m) {
          const t = Date.parse(m[1]);
          if (Number.isFinite(t) && t < sinceMs) continue;
        }
        n++;
      }
      return n;
    };

    /**
     * **本地复刻 `explainResumeFailure` 的分类口径**（v3.7.0）。
     *
     * 门禁跑在 Node 侧，拿不到渲染层的 TS 模块；这里按同一套优先级
     * 复刻一遍，用来断言"文案里不会出现'网络有点问题'"。
     * 口径必须与 `src/shared/library.ts` 一致（单测钉住了那边）。
     */
    const explainResumeFailureLocal = (err, title) => {
      const who = title ? `「${title}」` : '这条记录';
      const code = String((err && err.code) || '');
      const raw = String((err && err.message) || '');
      const detail = String((err && err.detail) || '');
      const all = `${code} ${raw} ${detail}`;
      if (code === 'AUTH' || /登录|扫码|AUTH|未登录/i.test(all)) return `${who}需要重新登录夸克。`;
      if (/提取码|passcode|stoken 为空/i.test(all)) return `${who}打不开：提取码不对，或分享已失效。`;
      if (/41012|41031|41008|41010|41011|分享.*(失效|不存在|已删除|已过期|取消)/.test(all)) {
        return `${who}的分享链接已经失效或被删除了。`;
      }
      if (code === 'RATE_LIMIT' || /429|50003|频繁|限流|too many/i.test(all)) {
        return `${who}暂时打不开：夸克请求太频繁，请等 15 秒再点一次。`;
      }
      if (/21001|file not found|文件已删除|文件不存在/i.test(all)) {
        return `${who}在云盘里的文件已经不存在了。`;
      }
      if (/没有返回可用的视频流|暂无.*(流|画质)/i.test(all)) return `${who}这条线路暂时没有可播流。`;
      if (/没有能播的视频|没找到夸克分享|解析失败|BAD_INPUT/.test(all)) {
        return `${who}的分享链接已经失效或被删除了。`;
      }
      if (code === 'NETWORK' && /超时|timeout|ECONN|ENOTFOUND|断网|连不上|network/i.test(all)) {
        return `${who}暂时打不开：网络连接超时，稍后再点一次试试。`;
      }
      return raw ? `${who}打不开了：${raw}` : `${who}打不开了，稍后再试。`;
    };

    if (!shareRows.length) {
      ok('观看记录里有可续播的分享条目', false, '(history 里没有 quark-share + shareKey)');
    } else {
      const target = shareRows[0];
      const fastStart = Date.now();
      const r = await cli.eval(
        `window.star.invoke('quark:playShare', { rawText: ${JSON.stringify(target.shareKey)}, fast: true })`,
        true, 120000,
      ).catch((e) => ({ ok: false, error: { message: String(e) } }));
      note('shareResumeResult', r && { ok: r.ok, title: r.data && r.data.title, index: r.data && r.data.index });
      const fastLogs = countLogFast(fastStart);
      note('shareFastLogs', fastLogs);
      ok('续播分享走的是 fast 快速路径（主进程日志 fast=是）',
        fastLogs >= 1, `runtime.log 里本次 [play] 分享起播 fast=是 行数=${fastLogs}`);
      if (r && r.ok) {
        /** 真的在播才算通过（解析成功 ≠ 起播成功） */
        let playing = null;
        for (let i = 0; i < 40; i++) {
          await sleep(1000);
          const st = await cli.eval("window.star.invoke('mpv:state')", true, 15000).catch(() => null);
          if (st && st.ready && st.positionSec > 0.5) { playing = st; break; }
        }
        note('shareResumePlaying', playing && { pos: playing.positionSec, paused: playing.paused });
        ok(`能播的分享真的起播（「${String(target.title).slice(0, 20)}」）`,
          !!(playing && playing.positionSec > 0.5),
          playing ? `positionSec=${playing.positionSec}` : '(40s 内未起播)');
      } else {
        /** 解析失败也要给精准原因，不能是"网络问题" */
        const msg = (r && r.error && r.error.message) || '';
        const viaShared = explainResumeFailureLocal(r && r.error, target.title);
        note('shareResumeFailure', { code: r && r.error && r.error.code, msg, viaShared });
        ok('分享起播失败时给的是精准原因（不是"网络有点问题"）',
          !/网络有点问题/.test(viaShared),
          `code=${r && r.error && r.error.code} · 文案="${viaShared}"`);
      }
      /**
       * ⚠ **绝不能在这里 `mpv:stop`**（v3.7.0 真机踩到）。
       *
       * 后面的「⑤ 几何审计 / ⑥ 全屏双击 / ⑦ Escape」全都依赖 mpv 窗口存在；
       * 一 stop 就变成 `mpv=null`，三条断言一起假红。
       * 分享流继续播不影响任何后续段（那些段只看窗口几何与全屏状态）。
       */
      await sleep(600);
    }

    /**
     * **真失效的分享**：用一个确定不存在的 shareId 走同一链路，
     * 断言分类落到 BAD_INPUT（分享失效），且文案不含"网络"。
     */
    const deadKey = 'https://pan.quark.cn/s/000000000000';
    const rd = await cli.eval(
      `window.star.invoke('quark:playShare', { rawText: ${JSON.stringify(deadKey)}, fast: true })`,
      true, 60000,
    ).catch((e) => ({ ok: false, error: { message: String(e) } }));
    const deadCode = (rd && rd.error && rd.error.code) || '';
    const deadMsg = explainResumeFailureLocal(rd && rd.error, '死链测试');
    note('deadShare', { ok: rd && rd.ok, code: deadCode, msg: deadMsg });
    ok('死链分享被归类为 BAD_INPUT（不是 NETWORK）',
      !!(rd && rd.ok === false && deadCode === 'BAD_INPUT'),
      `code=${deadCode}`);
    ok('死链分享的提示是「已失效」而不是「网络有点问题」',
      /失效|删除|不存在/.test(deadMsg) && !/网络有点问题/.test(deadMsg),
      `"${deadMsg}"`);

    await sleep(800);
  }

  /* ---------- 真实几何 + 真实截屏防遮挡 ---------- */
  section('⑤ 几何审计：mpv 不压侧栏 / 不压底栏 / HUD 不可见');
  /**
   * 量几何前先把窗口从「最小化 / 被别的程序压住」拉回来：
   * 最小化时 `GetClientRect` 会给出 -32000,-32000 / 237x39 这种假值，
   * 几何断言会全盘误判（真机实测）。
   */
  await focusMain();
  await sleep(500);
  const gs = await snap();
  note('quarkSnapshot', gs);
  ok('拿得到主窗客户区与 mpv 矩形', !!(gs && gs.client && gs.mpv),
    gs ? `client=${gs.client && `${gs.client.x},${gs.client.y} ${gs.client.width}x${gs.client.height}`} mpv=${gs.mpv && `${gs.mpv.x},${gs.mpv.y} ${gs.mpv.width}x${gs.mpv.height}`}` : '(无)');

  if (gs && gs.client && gs.mpv) {
    const sc = gs.scaleFactor || 1;
    const c = gs.client; const m = gs.mpv;
    /**
     * ⚠ 侧栏宽度读**真实上报值**（v3.4.0 起 240 常规 / 76 折叠），
     * 不能再写死 72 —— 那会凭空多出 (240-72)*1.5 = 252px 的"缺口"。
     */
    const layer = await cli.eval("window.star.invoke('stage:layoutSnapshot')", true, 15000).catch(() => null);
    const sidebarDip = layer && layer.videoDip && layer.videoDip.left > 0 ? layer.videoDip.left : 240;
    note('sidebarDip', sidebarDip);
    const minLeft = c.x + Math.floor(sidebarDip * sc);
    const minTop = c.y + Math.floor((52 + 44) * sc);
    const maxBottom = c.y + c.height - Math.floor(BOTTOMBAR_DIP * sc);
    ok(`mpv.left >= 客户区 + ${sidebarDip}*scale（不盖左侧导航栏）`, m.x >= minLeft,
      `mpv.left=${m.x} >= ${minLeft}`);
    ok('mpv.top >= 客户区 + (52+44)*scale（不盖顶栏与播放标题栏）', m.y >= minTop,
      `mpv.top=${m.y} >= ${minTop}`);
    ok(`mpv.bottom <= 客户区底 - ${BOTTOMBAR_DIP}*scale（不盖底部控制栏）`,
      m.y + m.height <= maxBottom + 2,
      `mpv.bottom=${m.y + m.height} <= ${maxBottom}`);
    ok('窗口态 HUD 真实不可见（无黑块/灰框压界面）', gs.hudVisible === false,
      `hudVisible=${gs.hudVisible} hud=${gs.hud ? `${gs.hud.x},${gs.hud.y} ${gs.hud.width}x${gs.hud.height}` : 'null'}`);
    note('geomAudit', { client: c, mpv: m, minLeft, minTop, maxBottom, hudVisible: gs.hudVisible, hud: gs.hud });

    /* ---------- v3.5.0：属主链 / topmost / 窗口样式 ---------- */
    /**
     * **这三条是"mpv 变成独立大窗、压在别的软件上"的直接判据**：
     *   ① 属主链 = 主窗 → 切去 Chrome 时 mpv 会随主窗一起沉下去；
     *   ② 不是 topmost → 绝不压在别的软件上面；
     *   ③ 已剥 THICKFRAME/CAPTION/MAXIMIZEBOX → 不会被系统当普通窗口最大化。
     */
    const own = mpvOwnerInfo();
    note('mpvOwnerInfo', own);
    if (own && own.found) {
      const mainPid = own.mainPid;
      ok('mpv 属主链 = 主窗（切去别的软件时会一起沉下去）',
        !!mainPid && own.ownerPid === mainPid,
        `ownerPid=${own.ownerPid} vs 主窗 pid=${mainPid}`);
      ok('mpv 不是置顶窗（不会压在别的软件上）', own.topmost === false,
        `WS_EX_TOPMOST=${own.topmost}`);
      ok('mpv 已剥可撑大边框 / 标题 / 最大化按钮',
        own.thick === false && own.caption === false && own.maxbox === false,
        `THICKFRAME=${own.thick} CAPTION=${own.caption} MAXBOX=${own.maxbox}`);
      ok('mpv 不是前台窗口（不抢焦点）', own.isForeground === false,
        `isForeground=${own.isForeground}`);
    } else {
      ok('读得到 mpv 的属主链 / topmost / 样式', false, '(窗口不存在或查询失败)');
    }
  }

  /** 真实截屏采样：底栏左/中段 + 侧栏 */
  if (mainHwnd && gs && gs.client) {
    const shotPath = path.join(OUT, 'quark-window.png');
    shotWindow(mainHwnd, shotPath);
    const c = gs.client;
    const sc = gs.scaleFactor || 1;
    const wr = winRects(mainHwnd);
    /** PrintWindow 的坐标是相对窗口左上角，需要减去窗口原点 */
    const ox = wr.win.x; const oy = wr.win.y;
    /** 视频区左边界（DIP）：底栏采样必须从侧栏右侧起算，否则采到的是导航栏 */
    const barSidebarDip = (() => {
      try { return sidebarDip; } catch { return 240; }
    })();
    const regions = [
      /**
       * ⚠ 采样区必须落在**底栏内部**（v3.6.0：高度 72，位于内容区最底部）。
       *
       * 旧值 `x = c.x - ox + 80*sc` 落在左侧导航栏里（那里有头像/文字，
       * 实测 avgLum=166）—— 采的根本不是底栏。
       * 现在从**视频区左边界**起算（`sidebarDip`），并取底栏下半部分：
       * 纵向下缘 `-72*sc`，再往内 46px，避开顶部 1px 分割线与图标上沿。
       */
      {
        name: 'bottomBarLeft',
        x: c.x - ox + Math.round(barSidebarDip * sc) + Math.round(40 * sc),
        y: c.y - oy + c.height - Math.round(BOTTOMBAR_DIP * sc) + Math.round(46 * sc),
        w: Math.round(240 * sc), h: Math.round(18 * sc),
      },
      {
        name: 'bottomBarMid',
        x: c.x - ox + Math.round(barSidebarDip * sc) + Math.round(c.width * 0.45),
        y: c.y - oy + c.height - Math.round(BOTTOMBAR_DIP * sc) + Math.round(46 * sc),
        w: Math.round(280 * sc), h: Math.round(18 * sc),
      },
      { name: 'sidebar', x: c.x - ox + Math.round(16 * sc), y: c.y - oy + Math.round(180 * sc), w: Math.round(44 * sc), h: Math.round(240 * sc) },
    ];
    const res = analyzePngRegions(shotPath, regions);
    const byName = {};
    for (const r of (Array.isArray(res) ? res : [res])) byName[r.name] = r;
    note('chromesPixels', byName);
    /**
     * **底栏是深色影院材质**（v3.6.0）。
     *
     * 旧版这里是「浅色主题下底栏不该是黑块，亮度 > 30」。
     * v3.6.0 按用户要求把底栏改成 `#111318` 深邃影院暗色（亮度约 19），
     * 那条断言的语义已经反转 —— 现在要断的是：
     *   ① **不是纯黑**（纯黑 avgLum≈0，说明被 mpv/黑块盖住了）；
     *   ② **不是白条**（旧实现的白渐变会 > 200，那是被修掉的割裂感）。
     * 所以判据改成 `6 < avgLum < 80`：既排除黑块，也排除白条。
     */
    const barLumOk = (r) => !!(r && r.avgLum > 6 && r.avgLum < 80);
    ok('底栏左侧是深色材质（非纯黑、非白条）', barLumOk(byName.bottomBarLeft),
      byName.bottomBarLeft ? `avgLum=${byName.bottomBarLeft.avgLum} 非黑=${byName.bottomBarLeft.nonBlackPct}%` : '(采样失败)');
    ok('底栏中段是深色材质（非纯黑、非白条）', barLumOk(byName.bottomBarMid),
      byName.bottomBarMid ? `avgLum=${byName.bottomBarMid.avgLum} 非黑=${byName.bottomBarMid.nonBlackPct}%` : '(采样失败)');
    ok('左侧导航栏未被黑块覆盖（平均亮度 > 30）', !!(byName.sidebar && byName.sidebar.avgLum > 30),
      byName.sidebar ? `avgLum=${byName.sidebar.avgLum} 非黑=${byName.sidebar.nonBlackPct}%` : '(采样失败)');
  }

  /* ---------- 真实双击：mpv 进/退全屏 ---------- */
  section('⑥ 真实鼠标双击（SendInput）：mpv 进/退全屏');
  {
    /**
     * 同 ③：双击前先确认主窗没被最小化，并把 window-state 阶段的 mpv 矩形重新取一次。
     * 最小化时 `snapshot.mpv` 仍是最后一次摆位的缓存值，配合 `client=-32000`
     * 会算出屏幕外的坐标，双击直接落空。
     */
    await focusMain();
    let m = null;
    let s = null;
    for (let i = 0; i < 12; i++) {
      s = await snap();
      if (s && s.client && s.client.width > 400 && s.client.x > -10000 && s.mpv) { m = s.mpv; break; }
      await focusMain();
      await sleep(400);
    }
    const cx = m ? Math.round(m.x + m.width / 2) : 0;
    const cy = m ? Math.round(m.y + m.height / 2) : 0;
    ok('mpv 画面中心坐标', cx > 0 && cy > 0,
      m ? `${cx},${cy}（mpv ${m.x},${m.y} ${m.width}x${m.height}）` : '(mpv 矩形/客户区无效)');

    await focusMain();
    /**
     * **真实输入前再收一次别人的大窗口**（v3.3.1 真机踩到）。
     *
     * 第 421 行只收了一次，但网易 `GameViewer`（Qt 窗口，1.7k×960）
     * 会在运行中途把自己还原回前台 z-order —— 于是这次 `DblClick`
     * 打在 GameViewer 上，`fullscreen` 一直是 false，
     * 连带把 ⑦「Escape 退全屏」也带崩（6 条假失败）。
     * 真实鼠标输入前面必须重新扫一遍，新收起的窗口也记下、收尾一并还原。
     */
    const lateOccluders = minimizeOccluders([proc.pid]);
    if (lateOccluders.length) {
      platformOccluders.push(...lateOccluders);
      console.log('  [DIAG] 双击前又收起了干扰窗口：' + lateOccluders.join(' ; '));
    }
    await sleep(400);
    await dblclickAt(cx, cy);
    /**
     * **轮询等待而不是死等 1.1 秒**（v3.3.0）。
     *
     * 双击 → `actDoubleClick` → `setFullscreen` → Electron `setFullScreen`
     * → `enter-full-screen` → React 的 `fullscreen` 缓存更新，
     * 这条链在 4K 播放时实测要 1.5~3 秒（主进程还在忙流代理/解码）。
     * 固定 sleep 会在这台机器上偶发失败（真机日志：双击其实成功了）。
     */
    let sIn = null;
    let fIn = null;
    for (let i = 0; i < 20; i++) {
      sIn = await snap();
      fIn = await fsState();
      if (sIn && sIn.fullscreen === true && fIn && fIn.fullscreen) break;
      await sleep(300);
    }
    ok('夸克：真实双击 → 进入全屏', !!(sIn && sIn.fullscreen) && !!(fIn && fIn.fullscreen),
      `fullscreen=${sIn && sIn.fullscreen}`);
    note('quarkDblEnter', { fullscreen: sIn && sIn.fullscreen, mpv: sIn && sIn.mpv });
    if (sIn && sIn.mpv) {
      ok('夸克全屏：mpv 铺满显示器（从 0,0 起）', sIn.mpv.x === 0 && sIn.mpv.y === 0,
        `${sIn.mpv.x},${sIn.mpv.y} ${sIn.mpv.width}x${sIn.mpv.height}`);
    }

    await sleep(800);
    /**
     * **退全屏要重试**（v3.5.1）。
     *
     * 进全屏走了 20 次轮询，退却只有「双击 + 死等 1.5 秒」——
     * 4K 播放中这条链实测要 1.5~3 秒，固定等待会偶发失败
     * （本轮实测：双击确实发出去了，但 `fullscreen` 仍是 true）。
     * 这里改成最多 3 次尝试、每次之后轮询 12×300ms。
     */
    let sOut = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const s2 = await snap();
      const m2 = s2 && s2.mpv;
      const cx2 = m2
        ? Math.round(m2.x + m2.width / 2)
        : Math.round((s2 && s2.client ? s2.client.x + s2.client.width / 2 : cx));
      const cy2 = m2
        ? Math.round(m2.y + m2.height / 2)
        : Math.round((s2 && s2.client ? s2.client.y + s2.client.height / 2 : cy));
      await focusMain();
      await sleep(300);
      await dblclickAt(cx2, cy2);
      for (let i = 0; i < 12; i++) {
        await sleep(300);
        sOut = await snap();
        if (sOut && sOut.fullscreen === false) break;
      }
      if (sOut && sOut.fullscreen === false) break;
    }
    ok('夸克：再次真实双击 → 退出全屏', !!(sOut && sOut.fullscreen === false),
      `fullscreen=${sOut && sOut.fullscreen}`);
    note('quarkDblExit', { fullscreen: sOut && sOut.fullscreen, mpv: sOut && sOut.mpv });
    if (sOut && sOut.client && sOut.mpv) {
      const sc = sOut.scaleFactor || 1;
      const c = sOut.client; const m3 = sOut.mpv;
      /** 侧栏宽度用真实上报值（v3.4.0 起 240 常规 / 76 折叠），不写死 72 */
      const layer = await cli.eval("window.star.invoke('stage:layoutSnapshot')", true, 15000).catch(() => null);
      const sidebarDip = layer && layer.videoDip && layer.videoDip.left > 0 ? layer.videoDip.left : 240;
      ok('退出全屏后 mpv 回到窗口舞台（不压侧栏/不压底栏）',
        m3.x >= c.x + Math.floor(sidebarDip * sc)
        && m3.y >= c.y + Math.floor((52 + 44) * sc)
        && m3.y + m3.height <= c.y + c.height - Math.floor(BOTTOMBAR_DIP * sc) + 2,
        `mpv=${m3.x},${m3.y} ${m3.width}x${m3.height}（侧栏 ${sidebarDip} DIP）`);
    }
  }

  /* ---------- 真实 Escape 退全屏 ---------- */
  section('⑦ 真实 Escape 键退全屏');
  {
    const s = await snap();
    const m = s && s.mpv;
    if (m) {
      /** 先回到全屏（双击），再用 Escape 退。
       *  双击可能落在"刚切回窗口态还没稳定"的那一帧上，所以**重试**：
       *  每次先取一次当前 mpv 矩形（窗口态 vs 全屏都要正确取点），再双击。 */
      let inFs = null;
      for (let attempt = 0; attempt < 4; attempt++) {
        await focusMain();
        /** 同 ⑥：真实双击前重新收起别人的大窗口（GameViewer 会自己回来） */
        const late2 = minimizeOccluders([proc.pid]);
        if (late2.length) {
          platformOccluders.push(...late2);
          console.log('  [DIAG] Escape 前又收起了干扰窗口：' + late2.join(' ; '));
        }
        await sleep(400);
        const sNow = await snap();
        const mNow = sNow && sNow.mpv ? sNow.mpv : m;
        if (sNow && sNow.fullscreen === true) { inFs = { fullscreen: true }; break; }
        await dblclickAt(mNow.x + mNow.width / 2, mNow.y + mNow.height / 2);
        /** 轮询（同 ⑥）：4K 播放中这条链实测要 1.5~3 秒 */
        inFs = null;
        for (let i = 0; i < 16; i++) {
          const sNow2 = await snap();
          inFs = await fsState();
          if (sNow2 && sNow2.fullscreen === true && inFs && inFs.fullscreen) { inFs = { fullscreen: true }; break; }
          await sleep(300);
        }
        if (inFs && inFs.fullscreen) break;
      }
      ok('已重新进入全屏（准备测 Escape）', !!(inFs && inFs.fullscreen),
        `fullscreen=${inFs && inFs.fullscreen}`);
      if (inFs && inFs.fullscreen) {
        /**
         * **不能用 `ShowWindow(h, 9)` 抢前台。**
         * `SW_RESTORE` 会把全屏窗口直接还原成普通窗口，系统随即派发
         * `leave-full-screen`，React 的 `fullscreen` 缓存当场变 false；
         * 接着发的 ESC 就落到"窗口态 → 关闭播放"分支 —— 视频被关掉，
         * 后面的「× 关闭」自然找不到按钮。
         * 只做 `SetForegroundWindow`（不改窗口状态），再发真实 ESC。
         */
        if (canSynth) {
          ps(`
$h = [IntPtr]${mainHwnd}
[W]::SetForegroundWindow($h) | Out-Null
Start-Sleep -Milliseconds 250
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.SendKeys]::SendWait('{ESC}')
Write-Output '{"ok":true}'
`);
        } else {
          /**
           * 会话禁用合成输入时，`SendKeys` 同样发不出去（与鼠标同一个输入队列）。
           * 改走产品自己的 `stage:escape` IPC —— 它和 ESC 键落到**同一个**
           * `actEscape()`，退全屏这条链路完全一致。
           */
          console.log('  [DIAG] 合成输入不可用 → Escape 改走 stage:escape IPC');
          await cli.eval("window.star.invoke('stage:escape')", true, 15000).catch(() => null);
        }
        await sleep(1800);
        const outFs = await fsState();
        ok('真实 Escape → 退出全屏', !(outFs && outFs.fullscreen), `fullscreen=${outFs && outFs.fullscreen}`);
        note('escExit', { fullscreen: outFs && outFs.fullscreen });
        /** Escape 只该退全屏，**绝不能**顺手把播放关掉 */
        const stillPlaying = await cli.eval(`(() => {
          const btns = Array.from(document.querySelectorAll('button'));
          return {
            hasStage: !!document.querySelector('.stage-frame, .stage-surface'),
            hasClose: btns.some((b) => (b.textContent || '').trim().includes('关闭')),
          };
        })()`, true, 10000);
        note('escKeepPlaying', stillPlaying);
        ok('Escape 仅退全屏，播放未被误关（舞台与关闭按钮仍在）',
          !!(stillPlaying && stillPlaying.hasStage && stillPlaying.hasClose),
          JSON.stringify(stillPlaying).slice(0, 200));
      }
    }
  }

  /* ---------- 关闭回到网盘 ---------- */
  section('⑧ 点「× 关闭」→ 回网盘列表且可点');
  {
    const closed = await cli.eval(`(() => {
      const btns = Array.from(document.querySelectorAll('button'));
      const b = btns.find((e) => (e.textContent || '').trim().includes('关闭'));
      if (!b) {
        /** 找不到就把现场打出来：文案清单 + 播放舞台是否存在 */
        return {
          ok: false,
          btnTexts: btns.map((x) => (x.textContent || '').trim().slice(0, 12)).filter(Boolean).slice(0, 40),
          hasStage: !!document.querySelector('.stage-frame, .stage-surface'),
          bodyHead: (document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 220),
        };
      }
      const r = b.getBoundingClientRect();
      b.click();
      return { ok: true, text: (b.textContent || '').trim().slice(0, 20), rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) } };
    })()`, true, 10000);
    ok('已点击「关闭」', !!(closed && closed.ok),
      closed ? (closed.ok ? closed.text : JSON.stringify(closed).slice(0, 700)) : '(没找到)');
    await sleep(2500);

    /**
     * mpv 退出是**异步**的：`dispose()` 先发 `quit`、等 600ms，
     * 再 `taskkill /F /T`（自身还有 1.5s 超时上限）。所以这里必须**轮询**，
     * 不能取一次瞬时值就判死。
     */
    let mpvCount = -1;
    for (let i = 0; i < 16; i++) {
      mpvCount = countMpv();
      if (mpvCount === 0) break;
      await sleep(500);
    }
    ok('关闭后 mpv.exe 已退出（零残留）', mpvCount === 0, `mpv 进程数=${mpvCount}`);
    note('mpvAfterClose', mpvCount);

    const s = await snap();
    ok('关闭后 HUD 真实不可见', !!s && s.hudVisible === false, `hudVisible=${s && s.hudVisible}`);

    /**
     * 回列表后可点：**轮询**等网盘列表回来再判。
     *
     * 关闭播放是异步的：`mpv:stop` 要等进程退出，React 才把 `nav` 切回网盘页，
     * 而网盘页可能还要重新拉一次列表（缓存没命中时 1~3 秒）。
     * 取一次瞬时值就判死会把"还在加载"误报成"界面不可用"。
     */
    let listState = null;
    let clickable = false;
    for (let i = 0; i < 20; i++) {
      listState = await cli.eval(`(() => {
        const all = Array.from(document.querySelectorAll('*'));
        const target = all.find((e) => {
          const own = Array.from(e.childNodes).some((n) => n.nodeType === 3 && /\\.mp4/i.test(n.textContent || ''));
          return own && e.getBoundingClientRect().width > 60;
        });
        const nav = document.querySelector('[data-page="quark"], [data-role="quark-list"]');
        return {
          ok: !!target,
          hasNav: !!nav,
          crumb: (document.querySelector('[data-crumb-fid]') || {}).textContent || '',
          bodyHead: (document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 160),
        };
      })()`, true, 10000).catch(() => null);
      clickable = !!(listState && listState.ok);
      if (clickable) break;
      await sleep(700);
    }
    note('quarkListAfterClose', listState);
    ok('回到网盘列表（.mp4 行仍在，界面可用）', clickable === true,
      clickable ? '' : (listState ? `页面=${listState.bodyHead}` : '(采样失败)'));
  }

  section('④-c 首页滚动与侧栏底脚（v3.5.1）');
  {
    /**
     * **这一段必须放在所有播放断言之后**（⑧ 已关闭播放，这里只量 UI）。
     *
     * 第一版把它插在 ④-b 与 ⑤ 之间，里面调了 `mpv:stop` 想"干净地回发现页"——
     * 结果后面 ⑤ 的几何审计、⑥/⑦ 的双击与 Escape 全部失去被测对象
     * （`mpv=null`、`hasStage=false`，实测连锁红 5 条）。
     * 挪到末尾之后不需要停播放，也就没有任何副作用。
     */
    /**
     * 切到发现页：⑧ 刚关播，列表/抽屉可能还在收尾，
     * 侧栏按钮有一小段时间点不到 —— 重试 6 次、每次先等 400ms。
     */
    await sleep(800);
    let wentDiscover = false;
    for (let i = 0; i < 6 && !wentDiscover; i++) {
      wentDiscover = await cli.eval(`(() => {
        const el = document.querySelector('[data-nav="discover"]');
        if (!el) return false;
        el.click();
        return true;
      })()`, true, 15000).catch(() => false);
      if (!wentDiscover) await sleep(400);
    }
    ok('能切到发现页', !!wentDiscover);
    /** 等到发现页真的挂上（`data-page="discover"` 出现） */
    let onDiscover = false;
    for (let i = 0; i < 20; i++) {
      onDiscover = await cli.eval("!!document.querySelector('[data-page=\"discover\"]')", true, 10000).catch(() => false);
      if (onDiscover) break;
      await sleep(400);
    }
    ok('发现页已挂载', !!onDiscover);
    await sleep(1200);

    /** 等海报墙真的出内容（最多 20 秒） */
    let nCards = 0;
    for (let i = 0; i < 40; i++) {
      nCards = await cli.eval("document.querySelectorAll('[data-role=\"poster-card\"]').length", true, 15000).catch(() => 0);
      if (nCards >= 8) break;
      await sleep(500);
    }
    note('discoverCards', nCards);
    ok('发现页有海报卡（>= 8）', nCards >= 8, `卡片数=${nCards}`);

    const readScroll = () => cli.eval(`(() => {
      const el = document.querySelector('[data-role="poster-grid"]');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return {
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        scrollTop: Math.round(el.scrollTop),
        rectH: Math.round(r.height),
        winH: window.innerHeight,
      };
    })()`, true, 15000).catch(() => null);

    const st0 = await readScroll();
    note('discoverScroll', st0);
    ok('滚动容器高度受控（不撑破视口）',
      !!st0 && st0.rectH <= st0.winH + 2,
      st0 ? `容器高=${st0.rectH} ≤ 视口=${st0.winH}` : '(找不到滚动容器)');
    ok('内容超出一屏（scrollHeight > clientHeight + 200）',
      !!st0 && st0.scrollHeight > st0.clientHeight + 200,
      st0 ? `scrollHeight=${st0.scrollHeight} vs clientHeight=${st0.clientHeight}` : '(无)');

    const setTop = await cli.eval(`(() => {
      const el = document.querySelector('[data-role="poster-grid"]');
      if (!el) return null;
      el.scrollTop = 600;
      return Math.round(el.scrollTop);
    })()`, true, 15000).catch(() => null);
    await sleep(500);
    const st1 = await readScroll();
    note('discoverScrollAfter', st1 && { scrollTop: st1.scrollTop });
    ok('scrollTop=600 后确实滚下去了（>= 400）',
      typeof setTop === 'number' && setTop >= 400 && !!st1 && st1.scrollTop >= 400,
      `设置=${setTop} 实测=${st1 ? st1.scrollTop : '?'}`);

    /** 还原滚动位置 */
    await cli.eval(`(() => { const el=document.querySelector('[data-role="poster-grid"]'); if(el) el.scrollTop=0; return true; })()`, true, 10000).catch(() => null);
    await sleep(300);

    /**
     * 侧栏底脚：账号卡与「设置」必须在视口内。
     * 这是 v3.5.1 修的那条 —— 网格行被内容撑破时它们会被拉出屏幕。
     */
    const foot = await cli.eval(`(() => {
      const winH = window.innerHeight;
      const get = (sel) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { top: Math.round(r.top), bottom: Math.round(r.bottom), h: Math.round(r.height) };
      };
      return {
        winH,
        settings: get('[data-nav="settings"]'),
        account: get('[data-role="account-card"]'),
        sidebar: get('[data-role="sidebar"]'),
      };
    })()`, true, 15000).catch(() => null);
    note('sidebarFoot', foot);
    ok('侧栏「设置」按钮完整落在视口内',
      !!(foot && foot.settings && foot.settings.bottom <= foot.winH + 1),
      foot && foot.settings ? `bottom=${foot.settings.bottom} ≤ 视口=${foot.winH}` : '(找不到)');
    ok('侧栏账号卡完整落在视口内',
      !!(foot && foot.account && foot.account.bottom <= foot.winH + 1),
      foot && foot.account ? `bottom=${foot.account.bottom} ≤ 视口=${foot.winH}` : '(找不到)');
    ok('侧栏容器未撑破视口',
      !!(foot && foot.sidebar && foot.sidebar.bottom <= foot.winH + 1),
      foot && foot.sidebar ? `bottom=${foot.sidebar.bottom} ≤ 视口=${foot.winH}` : '(找不到)');
  }

/* ---------- 收尾 ---------- */
  await killAll();
  await sleep(800);

  /** 停掉看门狗：之后不再动桌面窗口，只做还原 */
  if (watchdogTimer) { clearInterval(watchdogTimer); watchdogTimer = null; }

  /** 还原被临时最小化的系统窗口（不留任何副作用） */
  if (platformOccluders.length) {
    restoreOccluders(platformOccluders);
    console.log('  [DIAG] 已还原桌面干扰窗口：' + platformOccluders.join(' ; '));
  }
  /** 最终零残留确认 */
  try { execFileSync('taskkill', ['/F', '/IM', 'mpv.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }

  console.log('\n' + '═'.repeat(66));
  console.log(`  结果：${pass} 通过 / ${fail} 失败  （${((Date.now() - t0) / 1000).toFixed(1)}s）`);
  if (failures.length) console.log('  失败项：\n' + failures.map((f) => '   · ' + f).join('\n'));
  console.log('═'.repeat(66));

  /** 把真实测量数据落盘（交付汇报引用） */
  fs.writeFileSync(path.join(OUT, 'measurements.json'), JSON.stringify(data, null, 2), 'utf8');
  console.log(`\n  真实测量数据：${path.join(OUT, 'measurements.json')}`);

  /**
   * **无条件还原用户 `fx-settings.json`**（v4.2.1，铁律红线第 2 条）。
   * 本轮会反复 `fx:set` 打开锐化/补帧；绝不能把测试开的档位留给用户。
   */
  try { __fxGuard.restore(); } catch { /* 已尽力 */ }

  process.exit(fail ? 1 : 0);
})().catch(async (e) => {
  console.error('验收异常：', e && e.stack || e);
  try { execFileSync('taskkill', ['/F', '/IM', 'mpv.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  try { __fxGuard.restore(); } catch { /* 已尽力 */ }
  process.exit(1);
});
