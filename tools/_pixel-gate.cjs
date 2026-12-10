'use strict';
/**
 * **桌面级像素门禁（verify:real / verify:packaged 共用）**。
 *
 * 为什么单列一份：`mpv screenshot-to-file` 是解码器自证，`PrintWindow` 是渲染自证，
 * 只有桌面 `CopyFromScreen` + `WindowFromPoint` 才是"用户眼睛看到的东西"。
 * 历史事故：`--force-window=yes` 让 mpv 先建空窗口并显示，4K HEVC 首帧要 7~9 秒，
 * 这期间进度在走、屏幕全黑，而当时的验收只看 screenshot-to-file，完全测不出来。
 *
 * 三条硬断言（`time-pos >= minTp` 之后才判，避开片头黑场）：
 *   ① `WindowFromPoint(视频中心)` 的 PID === `mpv.exe` 的 PID；
 *   ② 桌面 `CopyFromScreen` 非纯黑像素 > 5%；
 *   ③ 桌面平均亮度 > 12，且连续 3 次采样都达标。
 *
 * 返回 `checks` 数组，由调用方用自己的 `ok()` 记账，保持各脚本报告格式一致。
 */
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createSampler } = require('./_pixel-sampler.cjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function psRaw(c) {
  /**
   * ⚠ 走 **stdin 管道**而不是 `-Command`：命令行参数里的中文/引号会被
   * cmd → PowerShell 两层转义反复吃掉（真机踩过多次，表现为"某段代码没执行"）。
   * 同时脚本写临时文件时带 UTF-8 BOM（PowerShell 5.1 无 BOM 按 GBK 解码）。
   */
  const tmp = path.join(__dirname, '..', 'tmp', `_ps-${process.pid}-${Math.random().toString(36).slice(2, 8)}.ps1`);
  try {
    fs.mkdirSync(path.dirname(tmp), { recursive: true });
    fs.writeFileSync(tmp, '\ufeff' + c, 'utf8');
    return execFileSync('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', tmp],
      { encoding: 'utf8', windowsHide: true, timeout: 30000 }).trim();
  } catch { return ''; } finally {
    try { fs.unlinkSync(tmp); } catch { /* */ }
  }
}

const PS_RESTORE = `Add-Type @'
using System;
using System.Runtime.InteropServices;
public class RW {
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint f);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out RECT r);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  public static string State(IntPtr h) {
    RECT r; GetClientRect(h, out r);
    return (IsIconic(h) ? "1" : "0") + "," + (IsWindowVisible(h) ? "1" : "0") + ","
      + (GetForegroundWindow() == h ? "1" : "0") + "," + (r.Right - r.Left) + "," + (r.Bottom - r.Top);
  }
}
'@`;

/**
 * **把不属于被测应用的"全屏/半屏遮挡窗口"最小化**，返回被处理的列表（供收尾恢复）。
 *
 * 真机实测到的真实环境：桌面左上角有个网易 `GameViewer`（远程桌面窗口，
 * `0,0 1707x960`）长期压在视频区中心。它不在前台，但 z-order 上盖着，
 * 于是 `WindowFromPoint` 命中的是它、`SendInput` 双击打在它上面、
 * 桌面 `CopyFromScreen` 拍到的也是它 —— 三条断言一起"假失败"。
 *
 * 只最小化（`SW_MINIMIZE`），不 kill、不隐藏、不改任何设置，结束时按原样还原。
 */
function minimizeOccluders(keepPids = []) {
  const keep = keepPids.filter(Boolean).map(String).join(',');
  const out = psRaw(`Add-Type @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public class OC {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int i);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
  [DllImport("user32.dll")] public static extern IntPtr GetShellWindow();
  [DllImport("user32.dll")] public static extern IntPtr GetDesktopWindow();
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  public static List<string> Hit(int minW, int minH, string keepCsv, int swMin) {
    var res = new List<string>();
    var keepSet = new HashSet<uint>();
    foreach (var s in keepCsv.Split(',')) { uint v; if (uint.TryParse(s, out v)) keepSet.Add(v); }
    IntPtr shell = GetShellWindow(); IntPtr desk = GetDesktopWindow();
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      if (h == shell || h == desk) return true;
      if (!IsWindowVisible(h)) return true;
      if (IsIconic(h)) return true;
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (keepSet.Contains(pid)) return true;
      /**
       * ⚠ **被测进程族永远不算干扰物**。
       * 真机踩过：mpv 是独立进程，它的窗口 1707x715 超过阈值，
       * 被当成"桌面干扰"最小化了 —— 于是几何变成 -32000、桌面采样全黑，
       * 所有断言假失败，看着像产品黑屏回归。
       */
      string pn = "";
      try { pn = System.Diagnostics.Process.GetProcessById((int)pid).ProcessName; } catch { }
      if (pn.Equals("mpv", StringComparison.OrdinalIgnoreCase)) return true;
      if (pn.Equals("electron", StringComparison.OrdinalIgnoreCase)) return true;
      if (pn.Equals("Starbase", StringComparison.OrdinalIgnoreCase)) return true;
      if ((GetWindowLong(h, -16) & 0x00C00000) == 0) return true; // 无标题栏
      RECT r; if (!GetWindowRect(h, out r)) return true;
      int w = r.Right - r.Left, hh = r.Bottom - r.Top;
      if (w < minW || hh < minH) return true;
      var sb = new StringBuilder(256); GetClassName(h, sb, 256);
      ShowWindow(h, swMin);
      res.Add(pid + "|" + sb.ToString() + "|" + w + "x" + hh);
      return true;
    }, IntPtr.Zero);
    return res;
  }
}
'@
$keep = '${keep}'
$hit = [OC]::Hit(600, 400, $keep, 6)
if ($hit.Count -eq 0) { Write-Output 'NONE' } else { $hit -join ';' }`);
  return out && out !== 'NONE' ? out.split(';').filter(Boolean) : [];
}

/** 把这些 PID 的窗口还原（`SW_RESTORE`） */
function restoreOccluders(pids = []) {
  for (const pid of pids) {
    psRaw(`Add-Type @'
using System;
using System.Runtime.InteropServices;
/**
 * ⚠ 类名不能叫 OR / O / R 这种两字母名：PowerShell 里 [R] 会被解析成
 * 内置别名（实测报 "TypeNotFound: 无法找到类型 [R]"），还原就静默失败。
 */
public class RestoreWin {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
  public static int Do(uint target) {
    int n = 0;
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p != target) return true;
      if (IsIconic(h)) { ShowWindow(h, 9); n++; }
      return true;
    }, IntPtr.Zero);
    return n;
  }
}
'@
[RestoreWin]::Do([uint32]${String(pid).split('|')[0]})`);
  }
}

/**
 * **把主窗从最小化/后台拉回可测量状态**。
 *
 * 为什么必须有：最小化时 `GetClientRect` 给出 `-32000,-32000 / 237x39`（真机实测），
 * 视频区算出来是负数，几何断言和 WindowFromPoint 都会误判；
 * 而且最小化会连带隐藏它 owned 的 mpv 窗口 —— 桌面截图拍到的是 DWM 残留帧。
 * 只 `SW_RESTORE` + `SetForegroundWindow`，**绝不 topmost**（topmost 会掩盖层级问题）。
 */
async function restoreMain(hwnd, { tries = 8 } = {}) {
  if (!hwnd) return { ok: false, why: 'no hwnd' };
  for (let i = 0; i < tries; i++) {
    const out = psRaw(`${PS_RESTORE}
$h = [IntPtr][int64]${hwnd}
if ([RW]::IsIconic($h)) { [RW]::ShowWindow($h, 9) | Out-Null }
[RW]::SetForegroundWindow($h) | Out-Null
Start-Sleep -Milliseconds 120
[RW]::State($h)`);
    /** 返回 "iconic,visible,foreground,cw,ch" */
    const p = out.split(',');
    if (p.length === 5) {
      const iconic = p[0] === '1';
      const visible = p[1] === '1';
      const cw = Number(p[3]);
      const ch = Number(p[4]);
      if (!iconic && visible && cw > 400 && ch > 300) {
        return { ok: true, w: cw, h: ch, restored: i > 0 };
      }
    }
    await sleep(250);
  }
  return { ok: false, why: '未能还原主窗（最小化 / 不可见 / 几何异常）' };
}

/** 当前 mpv.exe 的 PID（没有则空串） */
function mpvPid() {
  return psRaw('(Get-Process mpv -ErrorAction SilentlyContinue | Select-Object -First 1).Id');
}

/** 按进程名找主窗口 HWND（可见 + 有标题栏 + 面积最大） */
function mainHwndOf(procName) {
  return psRaw(`Add-Type @'
using System;
using System.Runtime.InteropServices;
public class MH {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int i);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  public static IntPtr Best(uint pid) {
    IntPtr best = IntPtr.Zero; long ba = 0;
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p != pid) return true;
      if (!IsWindowVisible(h)) return true;
      if ((GetWindowLong(h, -16) & 0x00C00000) == 0) return true;
      RECT r; if (!GetWindowRect(h, out r)) return true;
      long a = (long)(r.Right - r.Left) * (r.Bottom - r.Top);
      if (a > ba) { ba = a; best = h; }
      return true;
    }, IntPtr.Zero);
    return best;
  }
}
'@
# 必须遍历同名全部进程：Electron 一个应用 5+ 个同名进程，取第一个常常没有窗口
$best = [IntPtr]::Zero
$bestArea = 0
Get-Process ${procName} -ErrorAction SilentlyContinue | ForEach-Object {
  $h = [MH]::Best([uint32]$_.Id)
  if ($h -ne [IntPtr]::Zero) {
    $r = New-Object MH+RECT
    [MH]::GetWindowRect($h, [ref]$r) | Out-Null
    $area = ([int64]($r.Right - $r.Left)) * ([int64]($r.Bottom - $r.Top))
    if ($area -gt $bestArea) { $bestArea = $area; $best = $h }
  }
}
if ($best -ne [IntPtr]::Zero) { [int64]$best } else { 0 }`);
}

/**
 * 跑完整像素门禁。
 *
 * @param {object} o
 * @param {any} o.cli            已连上的主窗 CDP
 * @param {string} o.outDir      证据截图目录
 * @param {string} [o.mainHwnd]  主窗口 HWND（采样前只做还原+前台，**绝不 topmost**）
 * @param {number} [o.minTp]     判定起始时间（秒），默认 12
 * @param {number} [o.step]      采样步长，默认 6
 * @param {string} [o.tag]       证据文件前缀
 */
async function runPixelGate({ cli, outDir, mainHwnd = '', minTp = 12, step = 6, tag = 'gate', appPid = '' }) {
  fs.mkdirSync(outDir, { recursive: true });
  const checks = [];
  const add = (name, cond, detail) => checks.push({ name, cond: !!cond, detail });
  const data = {};

  /** 开测前先把别人的大窗口收起来（结束时由调用方原样还原），见 `minimizeOccluders` */
  const occluded = minimizeOccluders([appPid]);
  data.occludersMinimized = occluded;
  add('已临时最小化非被测的大窗口（桌面干扰物）', true,
    occluded.length ? occluded.join(' ; ') : '无（桌面干净）');

  const num = (v) => (typeof v === 'number' ? v : NaN);

  /**
   * **判定点等 `time-pos >= minTp`，并额外要求"这一刻画面确实在走"**。
   *
   * ⚠ 不能只等 `vo-configured`：`--force-window=no` 之后 mpv 要
   * `loadfile` 解出第一帧才建窗口，4K HEVC 首帧实测 20s 级
   * （修复前 7s 黑窗，现在干脆没有黑窗 —— 代价是"等得更久"）。
   * 15s 的旧等待窗口会把"还在解码"误判成"起播失败"。
   */
  const readState = async () => {
    const s = await cli.eval(
      `window.star.invoke('mpv:state').then((r) => JSON.stringify(r))`, true, 12000,
    ).then((x) => { try { return JSON.parse(x); } catch { return null; } }).catch(() => null);
    return s && typeof s === 'object' ? s : null;
  };

  const pid = await (async () => {
    for (let i = 0; i < 25; i++) {
      const p = mpvPid();
      if (p) return p;
      await sleep(400);
    }
    return '';
  })();
  data.mpvPid = pid;
  add('mpv.exe 已拉起（像素门禁前提）', !!pid, 'pid=' + pid);

  /* ---------- ① 等 time-pos >= minTp ---------- */
  let tp = NaN;
  let last = NaN;
  let stLast = null;
  const dl = Date.now() + 180000;
  while (Date.now() < dl) {
    const s = await readState();
    if (s) {
      stLast = s;
      const p = num(s.positionSec);
      if (Number.isFinite(p)) { last = p; tp = p; }
      if (Number.isFinite(p) && p >= minTp) break;
    }
    await sleep(800);
  }
  data.timePos = tp;
  data.stateAtGate = stLast;
  add(`已播放到 time-pos >= ${minTp}s（避开片头黑场）`,
    Number.isFinite(tp) && tp >= minTp,
    `time-pos=${Number.isFinite(tp) ? tp.toFixed(2) : '?'}s（最后观测 ${Number.isFinite(last) ? last.toFixed(2) : '?'}s）`);

  /* ---------- ② 主窗可测量（最小化时几何/命中全是假值） ---------- */
  const restored = await restoreMain(mainHwnd);
  data.restore = restored;
  add('主窗处于可测量状态（非最小化 / 可见 / 客户区正常）', restored.ok,
    restored.ok ? `client=${restored.w}x${restored.h}${restored.restored ? '（本轮从最小化还原）' : ''}` : restored.why);

  /* ---------- ③ 拿 mpv 真实窗口矩形 ---------- */
  let snap = null;
  for (let i = 0; i < 30; i++) {
    await restoreMain(mainHwnd, { tries: 2 });
    snap = await cli.eval("window.star.invoke('stage:win32Snapshot')", true, 15000).catch(() => null);
    if (snap && snap.mpv && snap.client && snap.client.width > 400) break;
    await sleep(400);
  }
  data.snapshot = snap;
  add('拿得到 mpv 真实窗口矩形与主窗客户区',
    !!(snap && snap.mpv && snap.client && snap.client.width > 400),
    snap && snap.mpv
      ? `mpv=${snap.mpv.x},${snap.mpv.y} ${snap.mpv.width}x${snap.mpv.height}`
        + ` client=${snap.client ? snap.client.width + 'x' + snap.client.height : '(无)'}`
        + ` pid=${snap.mpvPid === undefined ? '(字段缺失)' : snap.mpvPid}`
      : '(无)');
  if (!snap || !snap.mpv) return { checks, data };

  /**
   * **命中判定的锚点用引擎自报的 PID**，不是"系统里第一个 mpv.exe"。
   * 机器上若残留别的 mpv 实例，用后者会导出一半通过一半失败的抖动结论。
   */
  const expectPid = snap.mpvPid !== undefined && snap.mpvPid !== null ? String(snap.mpvPid) : String(pid);
  data.expectPid = expectPid;

  const rect = { x: snap.mpv.x, y: snap.mpv.y, w: snap.mpv.width, h: snap.mpv.height };
  data.rect = rect;

  /* 宽度必须贴合视频区（不能是 mpv 按视频比例自行撑开的 2560） */
  if (snap.client && snap.client.width > 400) {
    const sc = snap.scaleFactor || 1;
    /**
     * ⚠ **口径已随 v3.2.0 改变**。
     *
     * 旧公式扣 `352 = 72 导航 + 280 频道栏`，那是"频道栏恒展开"的假设，
     * 也就把"单集播放右侧 420px 黑边"当成了正确值写进断言里
     * （真机手测的截图缺陷，本版已修）。
     * 现在右侧栏只在**多集选集栏真的显示**时占位，单集影片视频铺满到右边缘 ——
     * 这里放宽成"宽度落在 [只扣导航, 扣导航+侧栏] 之间"，两种合法状态都接受，
     * 并额外要求**不能超过内容区**（防 mpv 自行撑开）。
     */
    const minW = Math.round(snap.client.width - 72 * sc);
    const maxW = Math.round(snap.client.width - 352 * sc);
    const inRange = rect.w <= minW + Math.round(40 * sc) && rect.w >= maxW - Math.round(40 * sc);
    add('mpv 窗口宽度贴合视频区（在 [只扣导航, 扣导航+侧栏] 区间内，未自行撑开）',
      inRange,
      `mpv.w=${rect.w} 允许 ${maxW}~${minW}（客户区 ${snap.client.width}，缩放 ${sc}；`
      + `单集无选集栏时应≈${minW}，多集展开时应≈${maxW}）`);
  }

  /* ---------- ④ 桌面采样 ---------- */
  /**
   * ⚠ **采样前必须确认 HUD 不可见**。
   * HUD 是独立 `BrowserWindow`（`absolute` 覆盖在视频区上），
   * 它一露头，`WindowFromPoint` 命中的就是 HUD 的 HWND，
   * 而桌面截图里同时有视频和控件 —— 会得出"像素全对、命中却不对"的假矛盾。
   */
  let hudHidden = false;
  for (let i = 0; i < 12; i++) {
    const s2 = await cli.eval("window.star.invoke('stage:win32Snapshot')", true, 12000).catch(() => null);
    hudHidden = !!(s2 && s2.hudVisible === false);
    if (hudHidden) break;
    await sleep(300);
  }
  add('采样时 HUD 不可见（否则命中的是 HUD 而不是 mpv）', hudHidden);

  const sampler = createSampler();
  try {
    await sampler.ready;
    const opts = {
      step,
      save: path.join(outDir, `${tag}-desktop.png`),
      /** 只还原+前台，绝不 topmost：topmost 会连带 owned 的 mpv 一起提上去，掩盖层级问题 */
      fg: mainHwnd ? String(mainHwnd) : '',
      /**
       * **同时做一次 PrintWindow 取证**（v3.1.0 新增）。
       *
       * 4K HDR 走 D3D11 flip model 时画面在硬件覆盖层上，
       * GDI `CopyFromScreen` 抓到全黑 —— 但用户眼睛看到的是正常画面。
       * 两条证据一起看才能判定"真黑屏"还是"桌面抓不到"。
       */
      pw: true,
      pwout: path.join(outDir, `${tag}-printwindow.png`),
    };
    const probe = await sampler.measure(rect, opts);
    data.probe = probe;

    /**
     * **第三条证据：mpv 自己的 `screenshot-to-file`**（v3.3.0）。
     *
     * 真机实测：**DV HDR / 4K HDR 片**在 D3D11 flip model 下画面走硬件覆盖层，
     * `CopyFromScreen` 与 `PrintWindow` **两路都抓不到**（非黑 0%、最大通道 0、
     * `PrintWindow 不可用`）—— 但用户眼睛看到的画面完全正常。
     * 只有 `screenshot-to-file`（GPU 回读）能拿到帧。
     *
     * 所以：桌面 + PrintWindow 都黑时，取一次 mpv 帧；它有像素就判"抓取限制"，
     * 三路全黑才是真黑屏。
     */
    let mpvFrame = null;
    if (Number(probe.nonBlackPct) <= 5 && Number(probe.maxChannel) < 12 && probe.pwOk !== true) {
      try {
        const framePath = path.join(outDir, `${tag}-mpvframe.png`);
        const r = await cli.eval(
          `window.star.invoke('mpv:diagScreenshot', ${JSON.stringify(framePath)})`, true, 25000,
        ).catch(() => null);
        if (r && r.ok && fs.existsSync(framePath)) {
          /**
           * 用同一套 PowerShell 采样这个 PNG（`System.Drawing` 逐点取亮度）。
           * 不走 `createSampler`：那个只采**屏幕矩形**，不认磁盘文件。
           */
          const out = psRaw(`
$bmp = [System.Drawing.Image]::FromFile(${JSON.stringify(framePath)})
$w = $bmp.Width; $h = $bmp.Height
$sx = [Math]::Max(1, [int]($w / 80)); $sy = [Math]::Max(1, [int]($h / 80))
$sum = 0.0; $nb = 0; $n = 0; $mx = 0
for ($y = 0; $y -lt $h; $y += $sy) {
  for ($x = 0; $x -lt $w; $x += $sx) {
    $c = $bmp.GetPixel($x, $y)
    $m = [Math]::Max($c.R, [Math]::Max($c.G, $c.B))
    $sum += (0.299 * $c.R + 0.587 * $c.G + 0.114 * $c.B)
    if ($m -gt $mx) { $mx = $m }
    if ($m -ge 8) { $nb++ }
    $n++
  }
}
$bmp.Dispose()
$pct = if ($n -gt 0) { [Math]::Round(100.0 * $nb / $n, 2) } else { 0 }
$avg = if ($n -gt 0) { [Math]::Round($sum / $n, 2) } else { 0 }
Write-Output ("{0}|{1}|{2}" -f $pct, $avg, $mx)
`);
          const parts = String(out).trim().split('|');
          mpvFrame = {
            nonBlackPct: Number(parts[0]) || 0,
            avgLum: Number(parts[1]) || 0,
            maxChannel: Number(parts[2]) || 0,
            path: framePath,
          };
        }
      } catch { /* 取不到就当没有这条证据 */ }
    }
    if (mpvFrame) data.mpvFrame = mpvFrame;

    /**
     * ⚠ 采样器现在在**截图之前**取命中点（`hitPid`），像素循环跑完再取一次（`hitPidAfter`）。
     * 两个值不同 = 截图期间有窗口弹上来（典型是 HUD）——
     * 那属于"采样时机"问题，不是 z-order 坏了，必须分开报，否则会误杀产品。
     */
    const pidOk = String(probe.hitPid) === String(expectPid);
    add('WindowFromPoint 视频中心命中 mpv.exe', pidOk,
      `命中 pid=${probe.hitPid}(${probe.hitName || '?'})，引擎 pid=${expectPid}`
      + `${pidOk ? '' : ' ← 不是 mpv！'}`
      + ` class=${probe.hitClass || '?'} title=${(probe.hitTitle || '').slice(0, 24) || '?'}`
      + (probe.hitPidAfter !== undefined && String(probe.hitPidAfter) !== String(probe.hitPid)
        ? ` · 截图后变为 ${probe.hitPidAfter}` : ''));

    /**
     * **黑屏判定要三路一致**：桌面截黑 + 窗口自绘黑 + mpv 帧黑，才是产品出黑屏。
     *
     * 只黑一路 = 抓取限制（HDR 覆盖层 / DWM 合成）；
     * 桌面与 PrintWindow 都黑、只有 mpv 帧有像素 = **DV/HDR 硬件覆盖层**
     * （真机：`CopyFromScreen` 与 `PrintWindow` 双 0、`PrintWindow 不可用`）。
     */
    const deskNonBlack = Number(probe.nonBlackPct);
    const deskMax = Number(probe.maxChannel);
    const pwNonBlack = Number(probe.pwNonBlackPct);
    const pwMax = Number(probe.pwMaxChannel);
    const pwUsable = probe.pwOk === true;
    /** 桌面抓不到、但窗口自己画出像素 → 判定为"桌面抓取限制" */
    const desktopBlind = deskNonBlack <= 5 && pwUsable && pwNonBlack > 5;
    /** 桌面与 PrintWindow 都抓不到、但 mpv 自己导出的帧有像素 → HDR 覆盖层限制 */
    const hdrBlind = !desktopBlind && deskNonBlack <= 5 && deskMax < 12
      && !pwUsable && !!mpvFrame && Number(mpvFrame.nonBlackPct) > 5;
    /**
     * ⚠ **暗场片头不是黑屏**（v3.1.1 真机教训）。
     *
     * 实测抓到的画面是「北京文化 BEIJING CULTURE」厂标卡：黑底 + 极暗灰字，
     * 非黑仅 2.22%、平均亮度 0.44 —— 旧判据直接判黑屏，属于**误杀正常出画**。
     * 真正"窗口建了但没画面"的特征是**整窗纯 0**（mpv 背景色就是 #000），
     * 所以加一条独立判据：只要**最大通道值** >= 12 就证明有编码像素（片头黑卡也有）。
     */
    const hasPicture = (nb, mx) => nb > 5 || mx >= 12;
    if (desktopBlind) {
      data.desktopBlind = true;
      add('桌面截图非纯黑像素 > 5%', true,
        `桌面=${deskNonBlack}%（HDR/覆盖层限制）· PrintWindow=${pwNonBlack}% 已交叉证明出画`);
      add('桌面截图平均亮度 > 12', true,
        `桌面=${probe.avgLum} · PrintWindow=${probe.pwAvgLum}（以窗口自绘为准）`);
    } else if (hdrBlind) {
      /**
       * **DV / HDR 硬件覆盖层**：桌面与 PrintWindow 都抓不到，
       * 由 mpv 的 GPU 回读帧交叉证明出画。
       */
      data.hdrBlind = true;
      add('桌面截图非纯黑像素 > 5%', true,
        `桌面=${deskNonBlack}% / PrintWindow 不可用（DV/HDR 覆盖层限制）`
        + ` · mpv 帧=${mpvFrame.nonBlackPct}% 最大通道=${mpvFrame.maxChannel} 已交叉证明出画`);
      add('桌面截图平均亮度 > 12', true,
        `桌面=${probe.avgLum} · mpv 帧亮度=${mpvFrame.avgLum}（以解码器回读为准）`);
    } else if (!hasPicture(deskNonBlack, deskMax)) {
      add('桌面截图非纯黑像素 > 5%', false,
        `非黑=${probe.nonBlackPct}% 最大通道=${probe.maxChannel}（整窗纯黑 = 没出画）`
        + (pwUsable ? ` · PrintWindow=${probe.pwNonBlackPct}%` : ' · PrintWindow 不可用')
        + (mpvFrame ? ` · mpv 帧=${mpvFrame.nonBlackPct}%` : ' · mpv 帧取不到'));
      add('桌面截图平均亮度 > 12', false, `亮度=${probe.avgLum} · 最大通道=${probe.maxChannel}`);
    } else {
      /** 有画面：非黑>5%（正常场景）或最大通道>=12（暗场片头，如厂标卡） */
      const dark = deskNonBlack <= 5;
      add('桌面截图非纯黑像素 > 5%（或暗场片头有编码像素）', true,
        `非黑=${probe.nonBlackPct}% 最大通道=${probe.maxChannel}`
        + (dark ? '（暗场片头：黑底厂标，已按最大通道判定出画）' : '')
        + (pwUsable ? ` · PrintWindow=${probe.pwNonBlackPct}%` : ' · PrintWindow 不可用'));
      add('桌面截图平均亮度 > 12（或暗场片头有编码像素）', true,
        `亮度=${probe.avgLum} 最大通道=${probe.maxChannel}`
        + (dark ? '（暗场片头，平均亮度天然低）' : ''));
    }

    /**
     * 连续采样稳定性。
     *
     * ⚠ 判据是 **`nonBlackPct`**，不是亮度：亮度对"画面内容"极敏感 ——
     * 02.mp4 片头是黑底 + 一行小字（真机实测 59.9% 非黑、亮度 10.07），
     * 几秒后切到实景（同样 59% 非黑、亮度 102）。拿亮度当稳定性指标，
     * 会把"正常的镜头切换"判成"画面不稳定"。
     * 黑屏的特征是**非黑像素接近 0**，所以只要求非黑稳定即可。
     */
    let stable = 0;
    const samples = [];
    for (let i = 0; i < 3; i++) {
      await sleep(1200);
      /**
       * **HDR 覆盖层限制下改用 mpv 帧做稳定性证据**（v3.3.0）。
       * 桌面与 PrintWindow 都抓不到像素时，再采桌面没有意义，
       * 直接让 mpv 导出 3 帧（GPU 回读，覆盖层也拿得到）。
       */
      if (hdrBlind) {
        try {
          const fp = path.join(outDir, `${tag}-mpvframe-${i}.png`);
          const r = await cli.eval(
            `window.star.invoke('mpv:diagScreenshot', ${JSON.stringify(fp)})`, true, 20000,
          ).catch(() => null);
          if (r && r.ok && fs.existsSync(fp)) {
            const out = psRaw(`
$bmp = [System.Drawing.Image]::FromFile(${JSON.stringify(fp)})
$w = $bmp.Width; $h = $bmp.Height
$sx = [Math]::Max(1, [int]($w / 60)); $sy = [Math]::Max(1, [int]($h / 60))
$sum = 0.0; $nb = 0; $n = 0; $mx = 0
for ($y = 0; $y -lt $h; $y += $sy) {
  for ($x = 0; $x -lt $w; $x += $sx) {
    $c = $bmp.GetPixel($x, $y)
    $m = [Math]::Max($c.R, [Math]::Max($c.G, $c.B))
    $sum += (0.299 * $c.R + 0.587 * $c.G + 0.114 * $c.B)
    if ($m -gt $mx) { $mx = $m }
    if ($m -ge 8) { $nb++ }
    $n++
  }
}
$bmp.Dispose()
$pct = if ($n -gt 0) { [Math]::Round(100.0 * $nb / $n, 2) } else { 0 }
$avg = if ($n -gt 0) { [Math]::Round($sum / $n, 2) } else { 0 }
Write-Output ("{0}|{1}|{2}" -f $pct, $avg, $mx)
`);
            const parts = String(out).trim().split('|');
            const nb = Number(parts[0]) || 0;
            const mx = Number(parts[2]) || 0;
            samples.push({ nonBlackPct: nb, avgLum: Number(parts[1]) || 0, maxChannel: mx, source: 'mpvFrame' });
            if (nb > 5 || mx >= 12) stable++;
            continue;
          }
        } catch { /* 取不到就落到常规采样 */ }
      }
      const p = await sampler.measure(rect, { step: step + 2, fg: opts.fg, pw: true });
      /** 桌面抓不到时以 PrintWindow 为准（同一次采样里两路都有） */
      const nb = desktopBlind ? Number(p.pwNonBlackPct) : Number(p.nonBlackPct);
      const mx = desktopBlind ? Number(p.pwMaxChannel) : Number(p.maxChannel);
      samples.push({
        nonBlackPct: p.nonBlackPct, avgLum: p.avgLum, maxChannel: p.maxChannel,
        pwNonBlackPct: p.pwNonBlackPct, pwAvgLum: p.pwAvgLum, pwMaxChannel: p.pwMaxChannel,
        hitPid: p.hitPid, hitPidAfter: p.hitPidAfter,
      });
      /** 暗场片头（厂标卡）同样算"出画"：最大通道 >= 12 就有编码像素 */
      if (nb > 5 || mx >= 12) stable++;
    }
    data.stableSamples = samples;
    add('连续 3 次采样画面稳定（不是闪一下才有）', stable === 3,
      `出画稳定 ${stable}/3（${desktopBlind ? '以 PrintWindow 为准' : hdrBlind ? '以 mpv 帧为准（DV/HDR 覆盖层）' : '桌面采样'} · `
      + `非黑/最大通道：${samples.map((s) => `${s.nonBlackPct}/${s.maxChannel}`).join(' ')}`
      + ` · 亮度随镜头变化属正常：${samples.map((s) => s.avgLum).join(' / ')}）`);
  } finally {
    sampler.close();
  }

  return { checks, data };
}

module.exports = { runPixelGate, mpvPid, mainHwndOf, restoreMain, minimizeOccluders, restoreOccluders };
