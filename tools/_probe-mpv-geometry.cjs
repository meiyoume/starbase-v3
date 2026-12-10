'use strict';
/**
 * **重测：mpv `--geometry` 的像素语义**（这次 PowerShell 声明 DPI-aware）。
 *
 * 上一轮 533x400@67,67 = 800x600@100,100 ÷ 1.5 —— 典型的
 * **非 DPI-aware 进程被系统虚拟化**，量出来的不是真物理像素。
 * 这次先 `SetProcessDPIAware()`，同时用真实的 `GetDpiForWindow` 读窗口 DPI。
 */
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const MPV = path.join(ROOT, 'assets', 'mpv', 'mpv.exe');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const psRaw = (s) => execFileSync('powershell.exe',
  ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', s],
  { encoding: 'utf8', windowsHide: true, maxBuffer: 1 << 20 }).trim();

function measure(pid) {
  const out = psRaw(`
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class GP2 {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr h);
  public static string Find(uint pid) {
    SetProcessDPIAware();
    string res = "";
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p != pid) return true;
      if (!IsWindowVisible(h)) return true;
      RECT r; if (!GetWindowRect(h, out r)) return true;
      int w = r.Right - r.Left, hh = r.Bottom - r.Top;
      if (w < 40 || hh < 40) return true;
      res += w + "x" + hh + "@" + r.Left + "," + r.Top + " dpi=" + GetDpiForWindow(h) + ";";
      return true;
    }, IntPtr.Zero);
    return res;
  }
}
"@
[GP2]::Find(${pid})
`);
  return out;
}

(async () => {
  for (const geo of ['800x600+100+100', '1200x900+200+150']) {
    const proc = spawn(MPV, [
      '--idle=yes', '--force-window=yes', '--no-border', '--no-config',
      '--no-osc', '--no-input-default-bindings', '--no-input-builtin-bindings',
      '--title=geomprobe', '--geometry=' + geo,
    ], { stdio: 'ignore', windowsHide: false });

    await sleep(2600);
    const out = measure(proc.pid);
    const m = out.match(/(\d+)x(\d+)@(-?\d+),(-?\d+) dpi=(\d+)/);
    if (!m) { console.log(`geometry=${geo} → 量不到窗口（${out}）`); }
    else {
      const [w, h, x, y, dpi] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])];
      const scale = dpi / 96;
      console.log(`geometry=${geo}  →  真实物理 ${w}x${h}@${x},${y}  dpi=${dpi}（${(scale * 100).toFixed(0)}%）`);
      const req = geo.match(/(\d+)x(\d+)\+(-?\d+)\+(-?\d+)/).slice(1).map(Number);
      console.log(`   请求 ${req[0]}x${req[1]}+${req[2]}+${req[3]}`
        + ` → 物理判定: ${Math.abs(w - req[0]) <= 4 && Math.abs(h - req[1]) <= 4 ? '✅ 一致（物理像素）' : `❌ ${w}≠${req[0]}`}`
        + ` / 逻辑判定: ${Math.abs(w - req[0] * scale) <= 6 ? `✅ 一致（逻辑×${scale}）` : `❌ ${w}≠${Math.round(req[0] * scale)}`}`
        + ` / 位置: ${Math.abs(x - req[2]) <= 4 ? '物理一致' : Math.abs(x - req[2] * scale) <= 6 ? `逻辑一致(×${scale})` : `都不符(${x})`}`);
    }
    try { proc.kill(); } catch { /* */ }
    await sleep(600);
    try { execFileSync('taskkill', ['/F', '/IM', 'mpv.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
    await sleep(500);
  }
  process.exit(0);
})();
