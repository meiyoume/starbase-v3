'use strict';
/**
 * **常驻 PowerShell 像素采样器**（一次性诊断核心组件）。
 *
 * 前几版每次采样都 `powershell -File xxx.ps1` 起新进程 ——
 * `Add-Type` 现场编译 C# 要 30 秒，整条时间轴只采到 2 个点，等于没测。
 *
 * 这一版让 PowerShell **常驻**：只在启动时 Add-Type 一次，
 * 之后从 stdin 读一行 JSON（矩形 + 是否保存），回一行 JSON（非黑占比/亮度/命中 PID）。
 * 采样间隔从 30 秒降到 ~60ms。
 */
const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');

const SRC = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public class Px {
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  /**
   * PrintWindow：让**窗口自己**把内容画到给定 DC。
   * 4K HDR 走 D3D11 flip model 时，画面在硬件覆盖层上，
   * GDI 的 CopyFromScreen 抓不到（全黑），但 PrintWindow 能拿到。
   * 用它做交叉取证，避免把"桌面抓不到"误判成"产品黑屏"。
   */
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);

  /**
   * ⚠ **IntPtr 绝不跨 PowerShell 边界往返**。
   * 实测：$h = [Px]::At(...) 在窗口为 0 时得到 $null，
   * 再传回 PidOf($h) 直接抛「无法将 null 值转换为 IntPtr」，
   * 整个采样返回 {"ok":false}，下游全是 undefined。
   * 所以这里全部用 **int 坐标进、基础类型出**，句柄只在 C# 内部活着。
   */
  static IntPtr At(int x, int y) { return WindowFromPoint(new POINT { X = x, Y = y }); }
  public static long HwndAt(int x, int y) { return At(x, y).ToInt64(); }
  /**
   * ⚠ 返回 **int** 不是 uint：PowerShell 5.1 的 ConvertTo-Json 在有序字典里
   * 会把 UInt32 序列化成 null（实测），下游拿到的就是 undefined。
   */
  public static int PidAt(int x, int y) {
    IntPtr h = At(x, y);
    if (h == IntPtr.Zero) return 0;
    uint pid; GetWindowThreadProcessId(h, out pid); return unchecked((int)pid);
  }
  public static string ClassAt(int x, int y) {
    IntPtr h = At(x, y); if (h == IntPtr.Zero) return "";
    var sb = new StringBuilder(256); GetClassName(h, sb, 256); return sb.ToString();
  }
  public static string TitleAt(int x, int y) {
    IntPtr h = At(x, y); if (h == IntPtr.Zero) return "";
    var sb = new StringBuilder(256); GetWindowText(h, sb, 256); return sb.ToString();
  }
  public static bool VisibleAt(int x, int y) {
    IntPtr h = At(x, y); return h != IntPtr.Zero && IsWindowVisible(h);
  }
}
'@
[Px]::SetProcessDPIAware() | Out-Null
[Console]::Out.WriteLine('READY')
while ($null -ne ($line = [Console]::In.ReadLine())) {
  if ($line.Trim() -eq '') { continue }
  try {
    $r = $line | ConvertFrom-Json
    if ($r.fg -and "$($r.fg)" -ne '' -and "$($r.fg)" -ne '0') {
      $h = [IntPtr][int64]$r.fg
      # 只激活/还原，绝不 topmost（topmost 会连带 owned 的 mpv 一起提上去）
      if ([Px]::IsIconic($h)) { [Px]::ShowWindow($h, 9) | Out-Null }
      [Px]::SetForegroundWindow($h) | Out-Null
    }
    $x = [int]$r.x; $y = [int]$r.y; $w = [int]$r.w; $hh = [int]$r.h
    $cx = $x + [int]($w / 2); $cy = $y + [int]($hh / 2)
    # ⚠ 命中点必须在**截图之前**取：像素循环用 GetPixel 很慢（44k 次 ≈ 1~2 秒），
    # 期间 HUD 可能弹出、窗口可能被别的程序盖住 —— 事后取的点就不是"截图那一帧"的真相了。
    $hitPid = [Px]::PidAt($cx, $cy)
    $hitClass = [Px]::ClassAt($cx, $cy)
    $hitTitle = [Px]::TitleAt($cx, $cy)
    $hitVisible = [Px]::VisibleAt($cx, $cy)
    $bmp = New-Object System.Drawing.Bitmap $w, $hh
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.CopyFromScreen($x, $y, 0, 0, (New-Object System.Drawing.Size $w, $hh))
    if ("$($r.out)" -ne '') { $bmp.Save($r.out, [System.Drawing.Imaging.ImageFormat]::Png) }
    # ---- PrintWindow 交叉取证（v3.1.0）----
    # 4K HDR 走 D3D11 flip model 时，画面进的是硬件覆盖层，GDI CopyFromScreen 拿到全黑，
    # 但用户眼睛看到的是正常画面。用 PrintWindow(PW_RENDERFULLCONTENT) 再取一份：
    #   两者都黑 → 真黑屏；PrintWindow 有像素 → 只是桌面抓不到，不能判产品失败。
    # step 必须在 PrintWindow 循环之前定义：原来定义在下面，
    # 导致 pw 分支里 py += null 永远不前进 -- 一旦 PrintWindow 成功就是死循环。
    $step = [int]$r.step; if ($step -le 0) { $step = 4 }
    $pwOk = $false; $pwNonBlack = 0; $pwMean = 0.0; $pwMax = 0
    if ($hitPid -ne 0 -and "$($r.pw)" -eq '1') {
      try {
        $hwin = [Px]::At($cx, $cy)
        if ($hwin -ne [IntPtr]::Zero) {
          $pb = New-Object System.Drawing.Bitmap $w, $hh
          $pg = [System.Drawing.Graphics]::FromImage($pb)
          $hdc = $pg.GetHdc()
          $pwOk = [Px]::PrintWindow($hwin, $hdc, 2)
          $pg.ReleaseHdc($hdc)
          $pg.Dispose()
          $n = 0; $s2 = 0.0; $t2 = 0; $mx2 = 0
          for ($py = 0; $py -lt $hh; $py += $step) {
            for ($px = 0; $px -lt $w; $px += $step) {
              $c = $pb.GetPixel($px, $py)
              $lum2 = (0.299 * $c.R + 0.587 * $c.G + 0.114 * $c.B)
              $s2 += $lum2; $t2++
              if ($c.R -gt $mx2) { $mx2 = $c.R }
              if ($c.G -gt $mx2) { $mx2 = $c.G }
              if ($c.B -gt $mx2) { $mx2 = $c.B }
              if ($c.R -gt 8 -or $c.G -gt 8 -or $c.B -gt 8) { $n++ }
            }
          }
          $pwMax = $mx2
          $pwNonBlack = if ($t2 -gt 0) { [math]::Round(100.0 * $n / $t2, 2) } else { 0 }
          $pwMean = if ($t2 -gt 0) { [math]::Round($s2 / $t2, 2) } else { 0 }
          if ("$($r.pwout)" -ne '') { $pb.Save($r.pwout, [System.Drawing.Imaging.ImageFormat]::Png) }
          $pb.Dispose()
        }
      } catch { $pwOk = $false }
    }
    $nonBlack = 0; $sum = 0.0; $total = 0; $maxc = 0
    for ($py = 0; $py -lt $hh; $py += $step) {
      for ($px = 0; $px -lt $w; $px += $step) {
        $c = $bmp.GetPixel($px, $py)
        $sum += (0.299 * $c.R + 0.587 * $c.G + 0.114 * $c.B); $total++
        if ($c.R -gt $maxc) { $maxc = $c.R }
        if ($c.G -gt $maxc) { $maxc = $c.G }
        if ($c.B -gt $maxc) { $maxc = $c.B }
        if ($c.R -gt 8 -or $c.G -gt 8 -or $c.B -gt 8) { $nonBlack++ }
      }
    }
    $g.Dispose(); $bmp.Dispose()
    $hitName = '?'
    if ($hitPid -ne 0) { try { $hitName = (Get-Process -Id $hitPid -ErrorAction Stop).ProcessName } catch { $hitName = '?' } }
    $res = [ordered]@{
      ok = $true
      hitPid = $hitPid
      hitName = $hitName
      hitClass = $hitClass
      hitTitle = $hitTitle
      hitVisible = $hitVisible
      # 循环结束再取一次：两次不同就说明"截图后画面被盖了"，能直接定位遮挡者
      hitPidAfter = [Px]::PidAt($cx, $cy)
      nonBlackPct = [math]::Round(100.0 * $nonBlack / [math]::Max(1,$total), 2)
      avgLum = [math]::Round($sum / [math]::Max(1,$total), 2)
      # 最大通道值：区分「纯黑窗口（0）」与「暗场画面（厂标/片头有像素）」的关键判据
      maxChannel = $maxc
      # PrintWindow 交叉取证（只有请求时才做）：两者都黑才是真黑屏
      pwOk = $pwOk
      pwNonBlackPct = $pwNonBlack
      pwAvgLum = $pwMean
      pwMaxChannel = $pwMax
    }
    [Console]::Out.WriteLine(($res | ConvertTo-Json -Compress))
  } catch {
    [Console]::Out.WriteLine('{"ok":false,"err":"' + ($_.Exception.Message -replace '"','' -replace '[\r\n]',' ') + '"}')
  }
}
`;

/** 常驻采样器句柄 */
function createSampler() {
  const tmp = path.join(__dirname, '..', 'tmp', 'sampler');
  fs.mkdirSync(tmp, { recursive: true });
  const ps1 = path.join(tmp, '_sampler.ps1');
  /**
   * ⚠ **必须写 UTF-8 BOM**。
   *
   * PowerShell 5.1 的 `-File` 在**没有 BOM** 时按系统 ANSI（这里是 GBK）解码。
   * 脚本里有中文注释，GBK 解码会把 UTF-8 的双字节序列拆成"半个汉字 + 吃掉后面的
   * 引号/换行"，于是下一行代码被并进注释 —— 本轮实测：`$hitPid = [Px]::PidAt(...)`
   * 整行消失，`hitPid` 恒为 null，而它下面的 `$hitClass` 却正常，看起来像"某个 API 坏了"。
   * 加 BOM 后 PowerShell 才按 UTF-8 读。
   */
  fs.writeFileSync(ps1, '\ufeff' + SRC, 'utf8');

  const proc = spawn('powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ps1],
    { windowsHide: true });

  let buf = '';
  const waiters = [];
  proc.stdout.on('data', (b) => {
    buf += b.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      if (line === 'READY') { ready.resolve(); continue; }
      const w = waiters.shift();
      if (!w) continue;
      try { w.resolve(JSON.parse(line)); } catch (e) { w.reject(e); }
    }
  });
  const ready = {};
  ready.p = new Promise((res, rej) => { ready.resolve = res; ready.reject = rej; });

  return {
    ready: ready.p,
    async measure(rect, { save = '', step = 4, fg = '', pw = false, pwout = '' } = {}) {
      const res = new Promise((resolve, reject) => waiters.push({ resolve, reject }));
      proc.stdin.write(JSON.stringify({
        ...rect, out: save, step, fg: String(fg || ''),
        pw: pw ? '1' : '0', pwout: String(pwout || ''),
      }) + '\n');
      return res;
    },
    close() { try { proc.stdin.end(); } catch { /* */ } try { proc.kill(); } catch { /* */ } },
  };
}

module.exports = { createSampler };
