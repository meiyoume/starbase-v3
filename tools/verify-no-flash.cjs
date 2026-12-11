'use strict';
/**
 * **v3.4.0 防「先蹦大窗」真机高频监测**（40ms 采样，独立于主进程）。
 *
 * 要证明的事只有一件：
 *   **mpv 窗口从出现的第一帧起，尺寸就不超过目标舞台，且从未越出主窗口。**
 *
 * 旧行为（v3.3.1）：`--force-window=no` 下 mpv 解出首帧才建窗，
 * 且按视频原始分辨率（4K → 2560×1072）在屏幕中央炸开，约 1 秒后才被
 * `SetWindowPos` 缩进舞台。用户看到的就是"点开视频先蹦一个大窗"。
 *
 * 本脚本的采样方式是**主进程之外的独立轮询**（Node 直连 koffi/User32，
 * 40ms 一次 `EnumWindows(mpvPid)` + `GetWindowRect`），所以：
 *   · 不受渲染层 rAF 节流影响；
 *   · 不会因为我们自己的摆位逻辑而"看见假象"。
 *
 * 断言（任一条不满足即 FAIL）：
 *   ① 窗口**首次出现**时，宽/高都不超过目标舞台 + 40px；
 *   ② 全程任意一次采样，宽/高都不超过目标舞台 + 40px；
 *   ③ 全程任意一次采样，窗口都不越出主窗口客户区（左右上下各 1px 容差）。
 *
 * 目标舞台尺寸从 `stage:win32Snapshot` 的 `client` + 已知 chrome 常量反算，
 * 并在起播**之前**先取一次（那时窗口还不存在，量到的是"舞台应有的矩形"）。
 *
 * 用法：
 *   node tools/verify-no-flash.cjs            # 用库里第一条 4K 记录真实起播
 *   node tools/verify-no-flash.cjs --keep     # 不清理临时目录
 *
 * 门禁：`npm run verify:no-flash`
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { Cdp, waitTargets, sleep } = require('./_cdp.cjs');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'tmp', 'verify-no-flash');
const PORT = Number(process.env.STARBASE_DEBUG_PORT || 9573);
const USERDATA = path.join(process.env.APPDATA || '', 'starbase-v3');
const HISTORY = path.join(USERDATA, 'library', 'history.json');

/** 采样间隔：40ms（用户要求的"高频"档位） */
const SAMPLE_MS = 40;
/** 起播后持续采样时长 */
const WATCH_MS = 9000;
/** 尺寸容差（子像素取整 + 边框差异） */
const SIZE_TOL = 40;
/** 位置容差 */
const POS_TOL = 1;

let pass = 0;
let fail = 0;
const failures = [];
const data = {};
function ok(name, cond, detail) {
  if (cond) { pass++; console.log(`  [PASS] ${name}${detail ? '  | ' + detail : ''}`); }
  else { fail++; failures.push(name + (detail ? ' :: ' + detail : '')); console.log(`  [FAIL] ${name}${detail ? '  | ' + detail : ''}`); }
  return !!cond;
}
const section = (t) => console.log('\n' + '-'.repeat(72) + '\n  ' + t + '\n' + '-'.repeat(72));
const note = (k, v) => { data[k] = v; console.log(`  [DATA] ${k} = ${typeof v === 'string' ? v : JSON.stringify(v)}`); };
const kill = (n) => { try { execFileSync('taskkill', ['/F', '/IM', n], { stdio: 'ignore', windowsHide: true }); } catch { /* */ } };

/* ============================================================
   PowerShell 侧 Win32（查 mpv 的属主链 / topmost / 样式）
   ============================================================ */

/** DPI 缩放（判定"顶栏 + 44px"时要把 DIP 换成物理像素） */
let SCALE_HINT = 1;

const W5_HEAD = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public class W5 {
  [StructLayout(LayoutKind.Sequential)]
  public struct R { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out R r);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll")] public static extern IntPtr GetTopWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  /**
   * **强制把窗口提到前台**（AttachThreadInput 绕过 Windows 前台锁）。
   *
   * 裸 SetForegroundWindow 在"当前前台不是本进程、且用户最近没有输入"时
   * 会被系统**静默拒绝**（返回 false 或直接无效）—— 自动化门禁每跑一次都会
   * 撞上这条，于是 mainHoldsFocus=false 假红（真机手点完全正常）。
   *
   * 标准绕过：把自己的线程输入队列挂到当前前台窗口的线程上，
   * 借它的"有前台权"身份调 SetForegroundWindow，再解绑。
   */
  public static bool ForceForeground(IntPtr h) {
    IntPtr fg = GetForegroundWindow();
    uint pidFg = 0;
    uint tidFg = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out pidFg) : 0;
    uint tidSelf = GetCurrentThreadId();
    bool attached = false;
    try {
      if (tidFg != 0 && tidFg != tidSelf) attached = AttachThreadInput(tidSelf, tidFg, true);
      BringWindowToTop(h);
      SetActiveWindow(h);
      bool r = SetForegroundWindow(h);
      return r;
    } catch { return false; } finally {
      if (attached) { try { AttachThreadInput(tidSelf, tidFg, false); } catch {} }
    }
  }

  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr SetActiveWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", EntryPoint="GetWindowLongPtrW")] public static extern IntPtr GetWindowLongPtr(IntPtr h, int idx);
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  /**
   * Per-Monitor V2 = -4。必须在任何窗口查询之前调用，否则 Windows 会对
   * GetWindowRect 做 DPI 虚拟化：150% 缩放下所有坐标被除以 1.5，
   * 1680x1044@620,201 会被读成 1120x696@413,134（本轮实测踩到）。
   */
  public static void MakeDpiAware() {
    try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch {}
    try { SetProcessDPIAware(); } catch {}
  }
  public static IntPtr FindTopByPid(uint pid) {
    IntPtr h = GetTopWindow(IntPtr.Zero);
    IntPtr best = IntPtr.Zero; int bestArea = -1;
    int guard = 0;
    while (h != IntPtr.Zero && guard++ < 20000) {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p == pid && IsWindowVisible(h)) {
        R r;
        if (GetWindowRect(h, out r)) {
          int w = r.Right - r.Left, hh = r.Bottom - r.Top;
          int area = w * hh;
          if (w >= 60 && hh >= 60 && area > bestArea) { bestArea = area; best = h; }
        }
      }
      h = GetWindow(h, 2);
    }
    return best;
  }
}
'@
[W5]::MakeDpiAware() | Out-Null
`;

/** 跑一段 PowerShell 并解析 JSON（失败返回 null） */
function psJson(body, timeoutMs = 30000) {
  const script = W5_HEAD + '\n' + body;
  try {
    const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8', timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024,
    }).trim();
    /** 只取最后一行 JSON（PowerShell 可能多打空行/警告） */
    const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const last = lines[lines.length - 1] || '{}';
    return JSON.parse(last);
  } catch (e) {
    try { console.log('  [PS] ' + (e && e.message ? e.message.split('\n')[0] : String(e))); } catch { /* */ }
    return null;
  }
}

/* ============================================================
   Win32：直接 koffi（与应用同一套，物理像素、DPI-aware）
   ============================================================ */
let win32 = null;
function loadWin32() {
  if (win32) return win32;
  const koffi = require('koffi');
  const user32 = koffi.load('user32.dll');

  const RECT = koffi.struct('SB_RECT', { left: 'int', top: 'int', right: 'int', bottom: 'int' });
  const POINT = koffi.struct('SB_POINT', { x: 'int', y: 'int' });

  /**
   * ⚠ **不用 `EnumWindows` + 回调**。
   *
   * koffi 的 proto/register 回调在不同版本里签名要求不一致
   * （实测 `koffi.register(fn, Proto)` 直接抛
   * `Unexpected EnumProcSB type, expected <callback> * type`），
   * 而且 40ms 高频采样下反复注册回调也会把 GC 压爆。
   *
   * 改用 `GetTopWindow` + `GetWindow(GW_HWNDNEXT)` 的**纯链式遍历**：
   * 零回调、零注册、每轮只做几次同步调用。
   */
  const GetTopWindow = user32.func('intptr_t __stdcall GetTopWindow(intptr_t h)');
  const GetWindow = user32.func('intptr_t __stdcall GetWindow(intptr_t h, uint32 cmd)');
  const GetWindowThreadProcessId = user32.func('uint32 __stdcall GetWindowThreadProcessId(intptr_t h, _Out_ uint32* pid)');
  const IsWindowVisible = user32.func('bool __stdcall IsWindowVisible(intptr_t h)');
  const GetWindowRect = user32.func('bool __stdcall GetWindowRect(intptr_t h, _Out_ SB_RECT* r)');
  const GetClientRectD = user32.func('bool __stdcall GetClientRect(intptr_t h, _Out_ SB_RECT* r)');
  const ClientToScreen = user32.func('bool __stdcall ClientToScreen(intptr_t h, _Out_ SB_POINT* p)');
  const SetProcessDPIAware = user32.func('bool __stdcall SetProcessDPIAware()');
  const GetWindowLong = user32.func('int32 __stdcall GetWindowLongW(intptr_t h, int idx)');
  try { SetProcessDPIAware(); } catch { /* 已经 aware */ }

  /** `GW_HWNDNEXT` */
  const GW_HWNDNEXT = 2;

  /** 取某个 pid 当前所有"大到可能是视频窗"的可见窗口 */
  function windowsOf(pid) {
    const out = [];
    const want = pid >>> 0;
    let h = 0n;
    try { h = GetTopWindow(0n); } catch { return out; }
    /** 上限 4000 个顶层窗，防止异常情况下无限跑 */
    for (let guard = 0; guard < 4000 && h; guard++) {
      try {
        const p = [0];
        GetWindowThreadProcessId(h, p);
        if (p[0] === want && IsWindowVisible(h)) {
          const r = {};
          if (GetWindowRect(h, r)) {
            const w = r.right - r.left;
            const hh = r.bottom - r.top;
            /** 太小的辅助窗不参与判定（mpv 会建 1x1 占位窗，那不是"大窗"） */
            if (w >= 40 && hh >= 40) {
              const style = GetWindowLong(h, -16) >>> 0;
              out.push({
                hwnd: Number(h),
                x: r.left, y: r.top, width: w, height: hh,
                /** `0x00C00000` = WS_CAPTION；无标题栏说明是我们配过样式的视频窗 */
                caption: (style & 0x00c00000) !== 0,
              });
            }
          }
        }
        h = GetWindow(h, GW_HWNDNEXT);
      } catch { break; }
    }
    return out;
  }

  /** 主窗客户区的物理矩形（与 `stage:win32Snapshot.client` 同口径） */
  function clientRect(hwnd) {
    const r = {};
    if (!GetClientRectD(hwnd, r)) return null;
    const p = { x: 0, y: 0 };
    if (!ClientToScreen(hwnd, p)) return null;
    return { x: p.x, y: p.y, width: r.right - r.left, height: r.bottom - r.top };
  }

  win32 = { windowsOf, clientRect };
  return win32;
}

/* ============================================================
   主流程
   ============================================================ */
async function main() {
  fs.mkdirSync(OUT, { recursive: true });

  /* ---------- 0) 库里挑一条 4K 记录（真实素材） ---------- */
  section('① 准备素材：库里挑一条 4K 记录');
  let entry = null;
  try {
    const list = JSON.parse(fs.readFileSync(HISTORY, 'utf8'));
    const arr = Array.isArray(list) ? list : [];
    entry = arr.find((h) => /2160p|4K|3840|UHD/i.test(`${h.title} ${h.filePath}`) && h.percent < 95)
      ?? arr.find((h) => h.percent < 95)
      ?? arr[0]
      ?? null;
  } catch { /* 没有历史记录就无法自动起播，后面的断言会如实报失败 */ }
  ok('能拿到一条可起播的历史记录', !!entry, entry ? `${String(entry.title).slice(0, 46)} @ ${Math.round(entry.percent)}%` : '(history.json 为空)');
  if (!entry) return finish();
  note('素材', String(entry.title).slice(0, 80));

  /* ---------- 1) 起应用 ---------- */
  section('② 启动应用（真实窗口，不隐藏）');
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

  const safeEval = async (expr, awaitPromise = true, timeout = 20000, tries = 3) => {
    for (let i = 0; i < tries; i++) {
      try { return await cli.eval(expr, awaitPromise, timeout); }
      catch { if (i === tries - 1) return null; await sleep(600); }
    }
    return null;
  };
  const invoke = (ch, args = []) => safeEval(
    `window.star.invoke(${JSON.stringify(ch)}${args.length ? ',' + args.map((a) => JSON.stringify(a)).join(',') : ''})`, true, 20000);

  const w = loadWin32();
  const mainSnap = await safeEval('window.star.invoke("stage:win32Snapshot")', true, 15000);
  ok('拿到主窗 Win32 快照', !!mainSnap && !!mainSnap.client,
    mainSnap && mainSnap.client ? `client=${mainSnap.client.width}x${mainSnap.client.height}` : '(null)');
  if (!mainSnap || !mainSnap.client) { done(); return finish(); }
  const client0 = mainSnap.client;
  note('主窗客户区（起播前）', client0);

  /* ---------- 2) 进网盘点开视频：真实点击 ---------- */
  section('③ 真实起播（从网盘走完整链路）');
  await safeEval(`(() => { const e=document.querySelector('[data-nav="quark"]'); if(e)e.click(); return !!e; })()`, true, 15000);
  await sleep(2600);

  /**
   * **先在云盘里找一条真实存在的视频**（v3.7.2）。
   *
   * 原实现只认根目录的 `.ft-row[data-kind="video"]`，根目录通常只有文件夹，
   * 于是回退到发现页「继续观看」卡 —— 那张卡指向的历史记录可能已失效
   * （真机：夸克 `file not found` 404/21001，重新转存拿回同一个死 fid），
   * 起播永远失败，把"防闪跳"结论一起污染。
   *
   * 这里用 `quark:list`（只读）找一条真视频，记下它的目录链，
   * 然后**在界面里点文件夹逐层进去、再点视频行** —— 起播仍是真实点击。
   */
  const videoPath = await (async () => {
    const listDir = async (fid) => {
      const r = await safeEval(`window.star.invoke('quark:list', ${JSON.stringify(fid)})`, true, 30000);
      return r && r.ok ? r.data : null;
    };
    const root = await listDir('0');
    if (!root) return null;
    const vids = (root.entries || []).filter((e) => e.isVideo);
    if (vids.length) {
      note('素材来源', '云盘根目录');
      return { dirs: [], dirFids: [], dirFid: '0', video: vids[0] };
    }
    /** 根目录没有视频 → 逐个子目录找（深度 2，足够覆盖"星幕缓存/临时影院"这类布局） */
    for (const d of (root.entries || []).filter((e) => e.isDir)) {
      const sub = await listDir(d.fid);
      if (!sub) continue;
      const vs = (sub.entries || []).filter((e) => e.isVideo);
      if (vs.length) {
        note('素材来源', `云盘 /${d.name}`);
        return { dirs: [d.name], dirFids: [d.fid], dirFid: d.fid, video: vs[0] };
      }
      for (const sd of (sub.entries || []).filter((e) => e.isDir)) {
        const s2 = await listDir(sd.fid);
        if (!s2) continue;
        const v2 = (s2.entries || []).filter((e) => e.isVideo);
        if (v2.length) {
          note('素材来源', `云盘 /${d.name}/${sd.name}`);
          return { dirs: [d.name, sd.name], dirFids: [d.fid, sd.fid], dirFid: sd.fid, video: v2[0] };
        }
      }
    }
    return null;
  })();
  if (videoPath) {
    note('云盘素材', `${videoPath.video.name} (${videoPath.video.sizeBytes} bytes)`);
    console.log(`  [DIAG] 云盘可用素材：${videoPath.dirs.length ? '/' + videoPath.dirs.join('/') + ' → ' : ''}${videoPath.video.name}`);
  }

  /** 在网盘页点开某一行：优先用 fid 精确定位（不受名字渲染差异影响），退化为名字包含 */
  const clickRow = async (kind, name, fid) => {
    const r = await safeEval(`(() => {
      const rows = Array.from(document.querySelectorAll('.ft-row[data-kind="${kind}"]'));
      let v = null;
      if (${fid ? JSON.stringify(fid) : 'null'}) {
        v = rows.find((x) => x.getAttribute('data-fid') === ${fid ? JSON.stringify(fid) : 'null'});
      }
      if (!v && ${name === null ? 'false' : 'true'}) {
        v = rows.find((x) => (x.textContent || '').includes(${name === null ? 'null' : JSON.stringify(name)}));
      }
      if (!v) v = rows[0];
      if (!v) return null;
      v.scrollIntoView({ block: 'center' });
      const b = v.getBoundingClientRect();
      return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2), txt: (v.textContent || '').trim().slice(0, 40), count: rows.length };
    })()`, true, 12000);
    return r || null;
  };

  /** 找一条能点的视频行（data-kind="video"）；找不到就退回「继续观看」卡 */
  const clickTarget = async (idx = 0) => {
    const r = await safeEval(`(() => {
      const list = Array.from(document.querySelectorAll('.ft-row[data-kind="video"]'));
      const v = list[${idx}]
        || document.querySelector('[data-role="history-row"]')
        || document.querySelector('[data-role="resume-card"]');
      if (!v) return null;
      const b = v.getBoundingClientRect();
      return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2), txt: (v.textContent || '').slice(0, 40), idx: ${idx}, count: list.length };
    })()`, true, 12000);
    return r || null;
  };

  /** 点一次（CDP 两段按下/抬起，clickCount=1） */
  const realClick = async (p) => {
    await cli.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y, button: 'none' });
    await sleep(60);
    await cli.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', clickCount: 1 });
    await cli.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: 'left', clickCount: 1 });
  };

  /**
   * **按目录链走进目标文件夹，再定位目标视频行**（真实点击文件夹）。
   * 抽成函数：第三次（最大化态）起播复用同一条路径，不再靠"继续观看"卡。
   */
  const navigateAndLocate = async () => {
    if (videoPath && videoPath.dirs.length) {
      for (let i = 0; i < videoPath.dirs.length; i++) {
        const name = videoPath.dirs[i];
        const fid = videoPath.dirFids ? videoPath.dirFids[i] : null;
        let row = null;
        for (let t = 0; t < 8; t++) {
          row = await clickRow('dir', name, fid);
          if (row) break;
          await sleep(500);
        }
        if (!row) { console.log(`  [DIAG] 界面上找不到文件夹「${name}」→ 退回当前目录找视频行`); break; }
        console.log(`  [DIAG] 进入文件夹「${row.txt}」（共 ${row.count} 个目录行）`);
        await realClick(row);
        await sleep(2400);
      }
    }
    /** 优先点**云盘里那条确认存在的视频**（fid 精确定位），否则退化为第一个视频行 */
    if (videoPath && videoPath.video) {
      const named = await clickRow('video', videoPath.video.name, videoPath.video.fid);
      if (named) return named;
    }
    return clickTarget();
  };

  let click = await navigateAndLocate();
  if (!click) {
    /** 网盘可能未登录/为空 —— 退回发现页的「继续观看」卡（同一套起播链路） */
    await safeEval(`(() => { const e=document.querySelector('[data-nav="discover"]'); if(e)e.click(); return !!e; })()`, true, 15000);
    await sleep(2200);
    const r = await safeEval(`(() => {
      const v = document.querySelector('[data-role="resume-card"]');
      if (!v) return null;
      const b = v.getBoundingClientRect();
      return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2), txt: (v.textContent || '').slice(0, 40) };
    })()`, true, 12000);
    click = r || null;
  }
  ok('找到可点击的起播入口', !!click, click ? `${click.txt} @ ${click.x},${click.y}` : '(没有入口)');
  if (!click) { done(); return finish(); }

  /**
   * **采样窗口**：从"鼠标按下"的那一瞬间开始，到首帧稳定后 2 秒。
   *
   * 采样必须在**点击之前**就开跑 —— 否则"窗口出现的第一帧"根本抓不到
   * （那正是这个 bug 的全部）。
   */
  const samples = [];
  let mpvPid = null;
  let stopped = false;

  const sampler = (async () => {
    const t0 = Date.now();
    let firstSeenAt = null;
    while (!stopped && Date.now() - t0 < WATCH_MS + 3000) {
      if (!mpvPid) {
        /** 还不知道 pid：从 tasklist 里捞（只在起播后前 4 秒内反复试） */
        try {
          const out = execFileSync('tasklist', ['/nh', '/fo', 'csv'], { encoding: 'utf8', windowsHide: true });
          const m = out.split(/\r?\n/).map((l) => l.trim()).find((l) => /^"mpv\.exe"/i.test(l));
          if (m) mpvPid = Number(m.split('","')[1]);
        } catch { /* */ }
      }
      if (mpvPid) {
        const list = w.windowsOf(mpvPid);
        const t = Date.now() - t0;
        if (list.length) {
          /** 取面积最大的那个（mpv 可能同时有占位窗） */
          const pick = list.slice().sort((a, b) => b.width * b.height - a.width * a.height)[0];
          if (firstSeenAt === null) { firstSeenAt = t; note('窗口首次出现（ms）', firstSeenAt); }
          samples.push({ t, ...pick });
        }
      }
      await sleep(SAMPLE_MS);
    }
  })();

  /**
   * **真实点击一次并等首帧稳定**。
   *
   * 起播失败时要能**换一条素材重试**：历史记录里躺着指向已删除分享的条目
   * （真机日志：`file not found`，上游 404/21001，重新转存还拿回同一个失效 fid），
   * 那种素材永远起不了播 —— 它跟"防闪跳有没有做对"毫无关系，
   * 拿它判失败会污染门禁结论。
   */
  const playOnce = async (target) => {
    await realClick(target);

    /** 等首帧稳定：`mpv:state` 有 width/height 且 time-pos 在推进 */
    let stableAt = null;
    const tClick = Date.now();
    let lastPos = -1;
    for (let i = 0; i < 60; i++) {
      await sleep(250);
      const st = await safeEval('window.star.invoke("mpv:state")', true, 8000);
      if (st && st.width > 0 && st.height > 0 && st.positionSec > lastPos + 0.05) {
        /** 连续两次推进才算稳定 */
        if (lastPos > 0) { stableAt = Date.now() - tClick; break; }
      }
      if (st) lastPos = st.positionSec;
    }
    return stableAt;
  };

  let stableAt = await playOnce(click);
  note('首帧稳定耗时（ms）', stableAt === null ? '未稳定' : stableAt);

  /**
   * 起播失败 → 换同目录的下一条视频（最多再试 2 条）。
   * 只在"确实没起播"时换：单条素材损坏/失效很常见，换一条往往就能过。
   */
  if (stableAt === null) {
    let triedIdx = Number.isFinite(click.idx) ? click.idx : 0;
    for (let attempt = 0; attempt < 2 && stableAt === null; attempt++) {
      triedIdx += 1;
      const next = await clickTarget(triedIdx);
      if (!next) { console.log('  [DIAG] 当前目录没有更多素材可换'); break; }
      console.log(`  [DIAG] 素材起播失败 → 换第 ${triedIdx + 1} 条：${next.txt}`);
      note('换素材重试', { idx: triedIdx, txt: next.txt });
      /** 关掉可能弹着的错误提示，避免挡住下一次点击 */
      await safeEval(`(() => { const b=document.querySelector('[data-role="toast-close"], [data-role="close-panel"]'); if(b)b.click(); return true; })()`, true, 8000);
      await sleep(700);
      stableAt = await playOnce(next);
      click = next;
      note('首帧稳定耗时（ms）', stableAt === null ? '未稳定' : stableAt);
    }
  }

  ok('起播后首帧稳定（画面在推进）', stableAt !== null,
    stableAt === null ? 'time-pos 没有推进（换过素材仍失败：库里素材可能都指向已删除的分享）' : `${stableAt}ms`);
  /** 稳定后再采 2 秒，然后收工 */
  await sleep(2000);
  stopped = true;
  await sampler.catch(() => { /* */ });

  /* ---------- 3) 判定 ---------- */
  section('④ 防闪跳判定（40ms 高频采样）');
  note('采样点数', samples.length);
  if (samples.length === 0) {
    ok('采到 mpv 窗口', false, '整个起播过程没有观察到 mpv 窗口');
    done();
    return finish();
  }

  /**
   * 目标舞台矩形：**起播后**从 `stage:win32Snapshot` 现取一次，
   * 直接用主进程算好的那个矩形对面（那是产品的真值来源）。
   * 用它而不是自己反算，避免"验收脚本和产品算法不一致"。
   */
  const snapAfter = await safeEval('window.star.invoke("stage:win32Snapshot")', true, 12000);  const mpvRect = snapAfter && snapAfter.mpv;
  const target = mpvRect || (snapAfter && snapAfter.client) || client0;
  note('目标舞台（主进程真值）', target);
  ok('拿到目标舞台矩形', !!target && target.width > 0, target ? `${target.width}x${target.height}@${target.x},${target.y}` : '(null)');

  /** DPI 缩放：`stage:geometry` 的 scaleFactor（判 44px 标题栏时用） */
  try {
    const g = await safeEval('window.star.invoke("stage:geometry")', true, 10000);
    if (g && g.scaleFactor > 0) SCALE_HINT = g.scaleFactor;
  } catch { /* 拿不到按 1 */ }
  note('DPI 缩放', SCALE_HINT);

  const tgtW = Number(target.width) || 0;
  const tgtH = Number(target.height) || 0;
  const client = (snapAfter && snapAfter.client) || client0;

  const first = samples[0];
  note('首帧窗口矩形', { x: first.x, y: first.y, width: first.width, height: first.height, atMs: first.t });
  note('首帧 vs 目标', `${first.width}x${first.height} vs ${tgtW}x${tgtH}`
    + `（宽差 ${first.width - tgtW}px，高差 ${first.height - tgtH}px）`);

  ok('① 窗口首次出现即不超目标 + 40px',
    first.width <= tgtW + SIZE_TOL && first.height <= tgtH + SIZE_TOL,
    `${first.width}x${first.height} vs 上限 ${tgtW + SIZE_TOL}x${tgtH + SIZE_TOL}`);

  const maxW = Math.max(...samples.map((s) => s.width));
  const maxH = Math.max(...samples.map((s) => s.height));
  const worstW = samples.find((s) => s.width === maxW);
  const worstH = samples.find((s) => s.height === maxH);
  note('全流程最大宽', `${maxW}px @ ${worstW ? worstW.t : '?'}ms（上限 ${tgtW + SIZE_TOL}）`);
  note('全流程最大高', `${maxH}px @ ${worstH ? worstH.t : '?'}ms（上限 ${tgtH + SIZE_TOL}）`);
  ok('② 全程无任何一帧超目标 + 40px',
    maxW <= tgtW + SIZE_TOL && maxH <= tgtH + SIZE_TOL);

  /** 越界判定：相对主窗客户区（左右上下各 1px 容差） */
  const out = samples.filter((s) => s.x < client.x - POS_TOL
    || s.y < client.y - POS_TOL
    || s.x + s.width > client.x + client.width + POS_TOL
    || s.y + s.height > client.y + client.height + POS_TOL);
  const worstOut = out.length
    ? out.reduce((a, b) => {
      const over = (s) => Math.max(
        client.x - s.x,
        client.y - s.y,
        s.x + s.width - (client.x + client.width),
        s.y + s.height - (client.y + client.height),
      );
      return over(b) > over(a) ? b : a;
    })
    : null;
  note('越界采样数', `${out.length} / ${samples.length}`);
  if (worstOut) {
    note('最大越界样本', {
      x: worstOut.x, y: worstOut.y, width: worstOut.width, height: worstOut.height, atMs: worstOut.t,
    });
  }
  ok('③ 全程从未越出主窗口', out.length === 0,
    out.length ? `${out.length} 次越界` : '0 次越界');

  /** 补一条人话结论 */
  const grew = maxW - tgtW;
  console.log(`\n  【结论】首帧 ${first.width}x${first.height} @ ${first.t}ms，目标 ${tgtW}x${tgtH}；`
    + `全程峰值 ${maxW}x${maxH}（比目标最多宽 ${grew > 0 ? '+' : ''}${grew}px）。`);

  /* ============================================================
     ⑤ v3.5.0：最大化态 + 二次连续播放 + 属主链 / topmost
     ============================================================ */
  section('⑤ v3.5.0 回归：最大化态起播 + 关播再起播');

  /**
   * 读一次 mpv 的真实 Win32 状态：几何 / 属主 / topmost / 样式。
   * 全部走 PowerShell 侧（koffi 在 Node 里枚举不了 mpv 的窗口）。
   */
  const mpvWin32 = async (tag) => {
    const r = psJson(`$p = @(Get-Process mpv -ErrorAction SilentlyContinue)
if ($p.Count -eq 0) { @{ found = $false } | ConvertTo-Json -Compress } else {
  $h = [W5]::FindTopByPid([uint32]$p[0].Id)
  if ($h -eq [IntPtr]::Zero) { @{ found = $false } | ConvertTo-Json -Compress } else {
    $r = New-Object W5+R
    [W5]::GetWindowRect($h, [ref]$r) | Out-Null
    $own = [W5]::GetWindow($h, 4)
    $ownPid = 0
    if ($own -ne [IntPtr]::Zero) { $tmp = [uint32]0; [W5]::GetWindowThreadProcessId($own, [ref]$tmp) | Out-Null; $ownPid = [int64]$tmp }
    $ex = [int64][W5]::GetWindowLongPtr($h, -20)
    $st = [int64][W5]::GetWindowLongPtr($h, -16)
    @{
      found = $true; hwnd = [int64]$h
      x = $r.Left; y = $r.Top; w = ($r.Right - $r.Left); h = ($r.Bottom - $r.Top)
      ownerPid = $ownPid
      topmost = (($ex -band 0x8) -ne 0)
      thick = (($st -band 0x40000) -ne 0)
      caption = (($st -band 0xc00000) -ne 0)
      maxbox = (($st -band 0x10000) -ne 0)
    } | ConvertTo-Json -Compress
  }
}`);
    note(`mpvWin32(${tag})`, r);
    return r || null;
  };

  /** 主窗的 pid + hwnd（属主链要比对） */
  const mainWin = psJson(`$p = Get-Process electron -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if (!$p) { @{ found = $false } | ConvertTo-Json -Compress } else {
  $tmp = [uint32]0
  [W5]::GetWindowThreadProcessId([IntPtr]$p.MainWindowHandle, [ref]$tmp) | Out-Null
  @{ found = $true; pid = [int64]$tmp; hwnd = [int64]$p.MainWindowHandle } | ConvertTo-Json -Compress
}`);
  note('主窗', mainWin);

  /** 判定一组几何：必须落在舞台内（左≥侧栏、上≥顶栏+44、下≤底栏上沿） */
  const judgeStage = (win, tag, stage) => {
    if (!win || !win.found) { ok(`${tag}：拿得到 mpv 窗口`, false, '(mpv 进程或窗口不存在)'); return; }
    const snap = stage || snapAfter || {};
    const mpvR = snap.mpv || {};
    const cliR = snap.client || client0;
    /**
     * 舞台目标 = 主进程算的 `snap.mpv`（产品真值）。
     * 这里额外验的是"**真的**贴合"，容差 2px —— 与守卫同口径。
     */
    const dx = Math.abs(win.x - (mpvR.x ?? win.x));
    const dy = Math.abs(win.y - (mpvR.y ?? win.y));
    const dw = Math.abs(win.w - (mpvR.width ?? win.w));
    const dh = Math.abs(win.h - (mpvR.height ?? win.h));
    ok(`${tag}：mpv 几何贴合舞台（误差 ≤ 2px）`,
      dx <= 2 && dy <= 2 && dw <= 2 && dh <= 2,
      `mpv=${win.x},${win.y} ${win.w}x${win.h} vs 舞台=${mpvR.x},${mpvR.y} ${mpvR.width}x${mpvR.height}`
      + `（差 ${dx}/${dy}/${dw}/${dh}px）`);

    /** 左边界 ≥ 侧栏；顶边界 ≥ 顶栏 + 44px 标题栏（用客户区坐标算） */
    ok(`${tag}：不压左侧栏（mpv.x ≥ 客户区 x）`,
      win.x >= cliR.x - 2, `mpv.x=${win.x} ≥ ${cliR.x}`);
    ok(`${tag}：不压顶栏 + 44px 播放标题栏`,
      win.y >= cliR.y + Math.round((64 + 44) * (SCALE_HINT || 1)) - 4,
      `mpv.y=${win.y} ≥ 客户区 y + 108DIP`);
    ok(`${tag}：不压底部控制栏`,
      win.y + win.h <= cliR.y + cliR.height + 2,
      `mpv.bottom=${win.y + win.h} ≤ ${cliR.y + cliR.height + 2}`);

    ok(`${tag}：属主链 = 主窗（切去别的软件时会一起沉下去）`,
      !!mainWin && win.ownerPid === mainWin.pid,
      `ownerPid=${win.ownerPid} vs 主窗 pid=${mainWin && mainWin.pid}`);
    ok(`${tag}：不是置顶窗（绝不压在别的软件上）`, win.topmost === false,
      `WS_EX_TOPMOST=${win.topmost}`);
    ok(`${tag}：已剥可撑大边框 / 标题 / 最大化按钮`,
      win.thick === false && win.caption === false && win.maxbox === false,
      `THICKFRAME=${win.thick} CAPTION=${win.caption} MAXBOX=${win.maxbox}`);
  };

  /** 第一次播放的窗口状态 */
  const win1 = await mpvWin32('第一次播放');
  judgeStage(win1, '第一次播放');

  /* ---- 关播 → 第二次起播 ---- */
  await invoke('mpv:stop', []);
  await sleep(2600);
  const afterStop = await psJson(`@{ n = @(Get-Process mpv -ErrorAction SilentlyContinue).Count } | ConvertTo-Json -Compress`);
  ok('关播后 mpv 进程已退出（零残留）', !!afterStop && afterStop.n === 0, `mpv 进程数=${afterStop && afterStop.n}`);

  /** 二次起播：走同一条"云盘目录 → 目标视频行"的真实点击路径 */
  await safeEval(`(() => { const e=document.querySelector('[data-nav="quark"]'); if(e)e.click(); return !!e; })()`, true, 15000);
  await sleep(2400);
  let click2 = await navigateAndLocate();
  if (!click2) {
    await safeEval(`(() => { const e=document.querySelector('[data-nav="discover"]'); if(e)e.click(); return !!e; })()`, true, 15000);
    await sleep(2000);
    click2 = await safeEval(`(() => {
      const v = document.querySelector('[data-role="resume-card"]');
      if (!v) return null;
      const b = v.getBoundingClientRect();
      return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2), txt: (v.textContent || '').slice(0, 40) };
    })()`, true, 12000);
  }
  ok('第二次起播：找到入口', !!click2, click2 ? `${click2.txt} @ ${click2.x},${click2.y}` : '(没有入口)');
  /** 判定用的"当前舞台真值"，随第二次起播更新 */
  let stageNow = snapAfter;

  if (click2) {
    /**
     * **把主窗切到最大化再起播** —— 这是用户实测"变成全屏大窗"的场景。
     *
     * 用 CDP 的 `Emulation.setDeviceMetricsOverride` 不行（那只改视口不改窗口），
     * 这里直接调产品自己的窗口控制：`stage:win32Snapshot` 之后用
     * Electron 主进程的 `maximize()`（通过 `ui:` 通道没有暴露，退而求其次
     * 用 CDP `Browser.setWindowBounds`，Chromium 110+ 支持）。
     */
    let maximized = false;
    try {
      const wf = await cli.send('Browser.getWindowForTarget');
      if (wf && wf.windowId) {
        await cli.send('Browser.setWindowBounds', { windowId: wf.windowId, bounds: { windowState: 'maximized' } });
        maximized = true;
      }
    } catch { /* 不支持就按普通窗口态跑，下面的断言仍有效 */ }
    note('主窗是否已最大化', maximized);
    await sleep(1500);

    const maxSnap = await safeEval('window.star.invoke("stage:win32Snapshot")', true, 12000);
    note('最大化后主窗客户区', maxSnap && maxSnap.client);

    await cli.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: click2.x, y: click2.y, button: 'none' });
    await sleep(60);
    await cli.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: click2.x, y: click2.y, button: 'left', clickCount: 1 });
    await cli.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: click2.x, y: click2.y, button: 'left', clickCount: 1 });

    /** 等首帧稳定（最大化后 4K 片首帧更久，给 15 秒） */
    let stable2 = null;
    let last2 = -1;
    for (let i = 0; i < 60; i++) {
      await sleep(250);
      const st = await safeEval('window.star.invoke("mpv:state")', true, 8000);
      if (st && st.width > 0 && st.height > 0 && st.positionSec > last2 + 0.05) {
        if (last2 > 0) { stable2 = true; break; }
      }
      if (st) last2 = st.positionSec;
    }
    ok('第二次起播（最大化态）首帧稳定', !!stable2, stable2 ? '画面在推进' : 'time-pos 没有推进');

    /** 给认领守卫留出收敛时间（每 100ms 复查，正常 1~2 秒内四项全齐） */
    await sleep(2400);
    const snapMax = await safeEval('window.star.invoke("stage:win32Snapshot")', true, 12000);
    note('第二次播放的舞台真值', snapMax && snapMax.mpv);
    if (snapMax && snapMax.mpv) stageNow = snapMax;
    const win2 = await mpvWin32('最大化态第二次播放');
    judgeStage(win2, '最大化态第二次播放', stageNow);
  }

  /**
   * **外部窗口防覆盖**：把主窗拉回前台，再看 mpv 会不会自己抢回来。
   *
   * 判据不能是"mpv 现在是不是前台"—— 起播后焦点本来就在 mpv 上，
   * 那是正常交互（用户刚点了播放）。真正要证的是：
   * **把焦点交给主窗之后，mpv 不会把焦点抢回去**（它没有独立置顶/抢焦点）。
   */
  const fgTest = await psJson(`$mpv = @(Get-Process mpv -ErrorAction SilentlyContinue)
$main = Get-Process electron -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if ($mpv.Count -eq 0 -or !$main) { @{ skip = $true } | ConvertTo-Json -Compress } else {
  $h = [W5]::FindTopByPid([uint32]$mpv[0].Id)
  $mh = [IntPtr]$main.MainWindowHandle
  $before = ([W5]::GetForegroundWindow() -eq $h)
  [W5]::ForceForeground($mh) | Out-Null
  Start-Sleep -Milliseconds 700
  $fg = [W5]::GetForegroundWindow()
  $mpvStole = ($fg -eq $h)
  $mainHolds = ($fg -eq $mh)
  $ex = [int64][W5]::GetWindowLongPtr($h, -20)
  @{ skip = $false; mpvWasFg = $before; mpvStoleFocus = $mpvStole; mainHoldsFocus = $mainHolds
     topmost = (($ex -band 0x8) -ne 0) } | ConvertTo-Json -Compress
}`);
  note('前台切换探测', fgTest);
  if (fgTest && !fgTest.skip) {
    ok('把焦点交给主窗后 mpv 不抢回来（不是抢焦点窗）',
      fgTest.mpvStoleFocus === false,
      `mpvStoleFocus=${fgTest.mpvStoleFocus}（切换前 mpvWasFg=${fgTest.mpvWasFg}）`);
    ok('主窗能正常拿到焦点（焦点链没被 mpv 卡住）',
      fgTest.mainHoldsFocus === true,
      `mainHoldsFocus=${fgTest.mainHoldsFocus}`);
    ok('mpv 始终不是置顶窗', fgTest.topmost === false, `WS_EX_TOPMOST=${fgTest.topmost}`);
  }

  done();
  return finish();
}

function finish() {
  try { fs.writeFileSync(path.join(OUT, 'result.json'), JSON.stringify(data, null, 2), 'utf8'); } catch { /* */ }
  console.log('\n' + '='.repeat(72));
  console.log(`  防闪跳真机监测：${pass} 通过 / ${fail} 失败`);
  if (fail) {
    console.log('  失败项：');
    for (const f of failures) console.log('    · ' + f);
  }
  console.log('='.repeat(72));
  process.exitCode = fail ? 1 : 0;
  /** 硬退出：koffi 注册的回调会让事件循环一直活着 */
  setTimeout(() => process.exit(fail ? 1 : 0), 300).unref();
}

main().catch((e) => {
  console.error('FATAL: ' + (e && e.stack ? e.stack : e));
  process.exitCode = 1;
  setTimeout(() => process.exit(1), 300).unref();
});
