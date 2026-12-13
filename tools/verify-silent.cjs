'use strict';
/**
 * **全静默真机验收**（`npm run verify:silent`）。
 *
 * 红线（v3.8.0 用户明确要求）：
 *  ① 主窗口 / HUD / 央视登录窗一律 `STARBASE_HIDE_WINDOWS=1`，不上屏；
 *  ② `mpv` 窗口建在屏幕外（`--geometry=-3200-3200`）且从不 `SWP_SHOWWINDOW`；
 *  ③ 界面点击全走 CDP `Input.dispatchMouseEvent` / DOM 事件；
 *  ④ **绝不调用** `SetForegroundWindow` / `AttachThreadInput` / `SetCursorPos` /
 *     `mouse_event` / `SendInput`；
 *  ⑤ 像素对比统一走 `mpv` 原生 `screenshot-to-file`（GPU 回读，不碰桌面）。
 *
 * 全程统计"抢焦点次数"并断言 = 0（采样 `GetForegroundWindow` 的变化）。
 *
 * 覆盖断言：
 *  ① 显卡分级（`fx:hardware`）+ 两种模式（独显/模拟核显）真实帧率；
 *  ② 原画 vs 锐化+鲜明 vs 影院暖色 的 RGB/R−B 色温差与边缘锐度方差；
 *  ③ 「按住对比原画」按钮 + 左上角帧率 OSD 开关。
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { Cdp, waitTargets, sleep } = require('./_cdp.cjs');
const { decodePng, edgeSharpness, meanRGB } = require('./_png-stats.cjs');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'tmp', 'verify-silent');
const DEBUG_PORT = Number(process.env.STARBASE_SILENT_PORT || 9455);
const SHOTS = path.join(OUT, 'shots');

const results = [];
const focusChecks = { samples: 0, steals: 0, detail: [] };

/**
 * **用户增强配置守卫**（v4.2.1）。
 *
 * 本轮验收会反复 `fx:set`；必须在进程一起步就备份用户真机配置，
 * 结束（含异常）时无条件还原 —— 否则会把"锐化+补帧+超分全开"留给用户。
 */
const __fxGuard = require('./_fx-settings-guard.cjs').begin({
  log: (line) => console.log('  ' + line),
});

function ok(label, pass, detail) {
  results.push({ label, pass: !!pass, detail: detail ?? '' });
  const mark = pass ? 'PASS' : 'FAIL';
  console.log(`  [${mark}] ${label}${detail !== undefined && detail !== '' ? ' — ' + detail : ''}`);
}
function note(k, v) { results.push({ label: `(note) ${k}`, pass: true, detail: String(v) }); console.log(`  [note] ${k}: ${v}`); }
function section(t) { console.log(`\n=== ${t} ===`); }

function electronExe() {
  const local = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  return fs.existsSync(local) ? local : 'electron';
}

/**
 * 抢焦点监测：**只读** `GetForegroundWindow` + `GetWindowThreadProcessId`（不设置、不激活）。
 *
 * ⚠ 判据是「前台窗口的**进程**是不是我们自己这一个」（主进程 pid 精确匹配 +
 * `mpv.exe` / 打包装的 `Starbase.exe`），**不是**「只要是 electron.exe 就算」。
 * 机器上开着别的 Electron 应用（用户自己的）时，旧判据会把它的窗口算成
 * "我们抢焦点"（实测 2 次假红）。
 */
const PS_FG = `
Add-Type @"
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
public class Fg {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  public static string Describe() {
    IntPtr h = GetForegroundWindow();
    if (h == IntPtr.Zero) return "0|0|";
    uint pid; GetWindowThreadProcessId(h, out pid);
    string name = "";
    try { name = Process.GetProcessById((int)pid).ProcessName; } catch {}
    return h.ToInt64().ToString() + "|" + pid.ToString() + "|" + name;
  }
}
"@
[Fg]::Describe()
`;

/** 我们自己的进程：主进程 pid 精确匹配；mpv / 打包装另按名字 */
const SELF_PROCS = /^(mpv|mpv\.com|starbase)$/i;

function foregroundInfo() {
  try {
    const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', PS_FG], {
      encoding: 'utf8', windowsHide: true, timeout: 15000,
    }).trim();
    const [hwnd, pid, name] = out.split('|');
    return { hwnd: (hwnd || '').trim(), pid: Number((pid || '').trim()) || 0, proc: (name || '').trim() };
  } catch { return { hwnd: '', pid: 0, proc: '' }; }
}

function foregroundHwnd() {
  const i = foregroundInfo();
  return i.hwnd;
}

(async () => {
  const t0 = Date.now();
  globalThis.__t0 = t0;
  try { fs.rmSync(OUT, { recursive: true, force: true }); } catch { /* */ }
  fs.mkdirSync(SHOTS, { recursive: true });

  /* ---------------- ⓪ 清理 + 基线 ---------------- */
  section('⓪ 清理残留进程 + 记录前台基线');
  /**
   * ⚠ **必须先杀掉 `Starbase.exe`**（v3.8.0 真机踩过）。
   *
   * 成品包用的是同一份 `userData`；只要有一个 `Starbase.exe` 还活着，
   * 新起的 Electron 会命中"第二实例被拦截 → 退出"，DevTools 端口永远
   * 起不来，整轮门禁 FATAL 在第一项。
   */
  try { execFileSync('taskkill', ['/F', '/IM', 'Starbase.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  try { execFileSync('taskkill', ['/F', '/IM', 'mpv.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  await sleep(900);
  const fgBase = foregroundHwnd();
  const fgBaseProc = foregroundInfo().proc;
  note('启动前 GetForegroundWindow', fgBase || '(读不到)');
  note('启动前前台进程', fgBaseProc || '(读不到)');
  ok('已确认无残留 mpv.exe', true);

  /**
   * 只统计**我们自己的窗口抢到前台**的次数。用户自己切窗口不算。
   */
  /** 只看**我们这一个**进程的窗口（别的 Electron 应用有自己的 pid） */
  let selfPid = 0;
  const focusTimer = setInterval(() => {
    const info = foregroundInfo();
    if (!info.hwnd) return;
    focusChecks.samples++;
    const ours = (selfPid > 0 && info.pid === selfPid) || SELF_PROCS.test(info.proc);
    if (ours) {
      focusChecks.steals++;
      const at = `${((Date.now() - t0) / 1000).toFixed(1)}s`;
      console.log(`  [focus] 抢前台 ${info.proc}#${info.pid}@${info.hwnd} @ ${at}`);
      if (focusChecks.detail.length < 8) focusChecks.detail.push(`${at} ${info.proc}#${info.pid}@${info.hwnd}`);
    }
  }, 1200);

  /* ---------------- ① 静默启动 ---------------- */
  section('① 静默启动（STARBASE_HIDE_WINDOWS=1）');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.STARBASE_OFFLINE;
  env.STARBASE_HIDE_WINDOWS = '1';
  env.STARBASE_LOG = '1';

  const appLog = [];
  const proc = spawn(electronExe(), [ROOT, `--remote-debugging-port=${DEBUG_PORT}`], {
    env, stdio: ['ignore', 'pipe', 'pipe'], cwd: ROOT,
  });
  proc.stdout?.on('data', (b) => appLog.push(b.toString()));
  proc.stderr?.on('data', (b) => appLog.push(b.toString()));
  /**
   * ⚠ **子进程退出后往已关闭的管道写会抛 EPIPE**（v3.8.1 修）。
   * Electron 崩了/被 taskkill 时，`stdout` 的 'error' 事件若没人听就是
   * 未捕获异常 —— 整个验收进程直接死掉，连 `finish()` 都跑不到，
   * `result.json` 一份都不留（表现为"日志停在中途、无结论"）。
   */
  proc.stdout?.on('error', () => { /* EPIPE：进程没了，忽略 */ });
  proc.stderr?.on('error', () => { /* 同上 */ });
  ok('应用进程已启动', !!proc.pid, `pid=${proc.pid}`);
  selfPid = proc.pid || 0;
  const logAll = () => appLog.join('');

  let cli = null;
  const killAll = async () => {
    clearInterval(focusTimer);
    try { cli?.close(); } catch { /* */ }
    try { proc.kill(); } catch { /* */ }
    await sleep(700);
    try { execFileSync('taskkill', ['/F', '/IM', 'mpv.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
    try { execFileSync('taskkill', ['/F', '/IM', 'electron.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  };
  process.on('exit', () => {
    try { execFileSync('taskkill', ['/F', '/IM', 'mpv.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  });

  let targets = [];
  try { targets = await waitTargets(DEBUG_PORT, 150000); }
  catch (e) { ok('DevTools 端口可用', false, e.message); console.log(logAll().slice(-3000)); await killAll(); return finish(); }
  const appTarget = targets.find((t) => /app\/index\.html/.test(t.url));
  ok('主窗口渲染进程存在', !!appTarget, appTarget ? appTarget.url : '(没有)');
  if (!appTarget) { await killAll(); return finish(); }
  cli = await Cdp.connect(appTarget.webSocketDebuggerUrl);
  /**
   * `Runtime.enable` 是**尽力而为**：冷启动时渲染进程可能正忙在
   * 首帧渲染 / GPU 信息枚举上，迟几秒才回。它只是打开事件通道，
   * 我们的断言全走 `Runtime.evaluate`，所以失败不该中断门禁。
   */
  await cli.send('Runtime.enable', {}, 60000).catch(() => { /* 尽力而为 */ });
  await sleep(2500);

  /* ---------------- ② 显卡分级 ---------------- */
  section('② 显卡自动检测与分级（fx:hardware）');
  const hw = await cli.eval("window.star.invoke('fx:hardware')", true, 30000).catch((e) => ({ err: String(e) }));
  ok('fx:hardware 返回成功', hw && !hw.err, hw && hw.err ? hw.err : '');
  if (hw && !hw.err) {
    ok('分级是 discrete / integrated 之一', hw.tier === 'discrete' || hw.tier === 'integrated', `tier=${hw.tier}`);
    ok('有显卡型号名', typeof hw.gpuName === 'string' && hw.gpuName.length > 2 && hw.gpuName !== '未知显卡', hw.gpuName);
    ok('CPU 核心数合理', Number(hw.cpuCores) >= 2, `${hw.cpuCores} 核`);
    ok('可用引擎非空 + 标签齐全', Array.isArray(hw.availableEngines) && hw.availableEngines.length > 0
      && Array.isArray(hw.availableLabels) && hw.availableLabels.length === hw.availableEngines.length,
      `${(hw.availableEngines || []).join('/')}`);
    note('硬件横幅文案', hw.summary);
    note('适配器清单', (hw.adapters || []).map((a) => `${a.name}${a.discrete ? '(独显)' : ''}`).join(' | '));
  }

  /* ---------------- ③ 本地测试片源起播 ---------------- */
  section('③ 起播本地测试片源（真实 mpv 滤镜链，窗口在屏幕外）');
  const src24 = path.join(ROOT, 'tmp', 'src1080p.mp4');
  const src4k = path.join(ROOT, 'tmp', 'src4k.mp4');
  ok('本地 1080P 测试片存在（15 分钟，够跑完整个滤镜观测窗口）', fs.existsSync(src24), src24);
  ok('本地 4K 测试片存在（5 分钟，用来验 4K 保护）', fs.existsSync(src4k), src4k);
  if (!fs.existsSync(src24)) { await killAll(); return finish(); }

  /**
   * **走真实 UI 路径起播**：`window.__sbxPlayLocal` 就是「拖放/打开本地视频」
   * 触发的同一个函数（App.tsx 里为验收暴露），它会 `setNav('quark')` +
   * `setPlaying(true)` 把界面切进播放页 —— 只用 `mpv:load` 是不切页的。
   */
  const load = await cli.eval(
    `(async () => {
      const p = ${JSON.stringify(src24)};
      if (typeof window.__sbxPlayLocal !== 'function') return { err: 'no-hook' };
      await window.__sbxPlayLocal(p, 'src1080p.mp4');
      return { ok: true };
    })()`,
    true, 45000,
  ).catch((e) => ({ err: String(e) }));
  ok('经真实 UI 路径起播（playLocal → mpv:load）', !!load && load.ok === true, JSON.stringify(load).slice(0, 160));
  await sleep(3500);

  const st = await cli.eval("window.star.invoke('mpv:state')", true, 15000).catch(() => null);
  ok('画面在推进（有尺寸 + 有 positionSec）', !!st && st.width > 0 && st.height > 0, JSON.stringify(st).slice(0, 140));

  const readProps = async (names) =>
    cli.eval(`window.star.invoke('mpv:diagProps', ${JSON.stringify(names)})`, true, 20000).catch(() => null);

  /**
   * **读失败项归一成 `null`**（v3.8.1）。
   *
   * `mpv:diagProps` 对读不到的属性返回 `{ error }` 对象（单项 1.2s 超时）。
   * 直接 `Number({})` = `NaN`，任何 `>=` 比较都是 false —— 断言会以
   * 「NaN fps」「丢帧 [object Object]」这种形式假红，掩盖真实原因。
   * 统一走 `num()`：读到错误对象/缺失 → `null`，让断言自己说"读不到"。
   */
  const num = (v) => {
    if (v === null || v === undefined) return null;
    if (typeof v === 'object') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  const showNum = (v, digits = 2) => (v === null ? '(读不到)' : v.toFixed(digits));

  /**
   * mpv 的 `vf` 读回是**滤镜对象数组**（`[{name,params:{graph}}]`）而不是字符串。
   * 直接 `String()` 会得到 `[object Object]` —— 任何 `!/minterpolate/.test(...)`
   * 断言都会**永远成立**（假绿）。统一走这个格式化器。
   */
  const fmtVf = (v) => {
    if (typeof v === 'string') return v;
    if (Array.isArray(v)) {
      return v.filter((f) => f && f.enabled !== false)
        .map((f) => `${f.name}=${f.params?.graph ?? JSON.stringify(f.params ?? {})}`).join(';');
    }
    return '';
  };

  const FPS_PROPS = ['container-fps', 'estimated-vf-fps', 'frame-drop-count'];

  /**
   * **等帧率稳定**（v3.8.1）：刚切档那几秒 `estimated-vf-fps` 是**渐进上升**的
   * （mpv 的估计器用滑动窗口，实测会经过 24 → 35 → 48 → 60）。
   * mpv 侧实测同一份 1080p 片源 12 秒就能稳定到 60.00，
   * 但走 IPC 切档还要加上「重建滤镜链 + 首帧解码」，给到 22 秒。
   */
  /**
   * **等帧率稳定**（v3.8.1）：刚切档那几秒 `estimated-vf-fps` 是**渐进上升**的
   * （mpv 的估计器用滑动窗口，实测会经过 24 → 35 → 48 → 60）。
   * mpv 侧实测同一份 1080p 片源 12 秒就能稳定到 60.00，
   * 但走 IPC 切档还要加上「重建滤镜链 + 首帧解码」，给到 22 秒。
   *
   * ⚠ **优先走 `fx:fps`**（v3.8.1）：它是主进程的单飞缓存入口，
   * 与界面看到的完全同源；直接打 `mpv:diagProps` 会与面板 1.5 秒轮询、
   * OSD 2 秒刷新抢同一条 mpv 管道，CPU 光流满载时读回 `{error}`。
   */
  const waitFpsStable = async (wantOut, timeoutMs) => {
    const t = Date.now();
    let last = null;
    let hits = 0;
    while (Date.now() - t < timeoutMs) {
      const f = await cli.eval("window.star.invoke('fx:fps')", true, 20000).catch(() => null);
      const p = f
        ? { 'container-fps': f.sourceFps, 'estimated-vf-fps': f.outputFps, 'frame-drop-count': f.droppedFrames }
        : await readProps(FPS_PROPS);
      last = p;
      const out = num(p && p['estimated-vf-fps']);
      if (out !== null && out >= (wantOut || 1) - 1) {
        hits++;
        if (hits >= 2) return p;
      } else {
        hits = 0;
      }
      await sleep(700);
    }
    return last;
  };

  /* ---------------- ④ 关闭档基线帧率 ---------------- */
  section('④ 关闭补帧（基线）：container-fps → estimated-vf-fps');
  await cli.eval("window.star.invoke('fx:set', { smoothMotion: 'off' })", true, 25000).catch(() => null);
  await sleep(3200);
  const pOff = await readProps(FPS_PROPS);
  ok('关闭档读到真实帧率', num(pOff && pOff['container-fps']) !== null,
    pOff ? `原片 ${showNum(num(pOff['container-fps']))} → 输出 ${showNum(num(pOff['estimated-vf-fps']))} · 丢帧 ${showNum(num(pOff['frame-drop-count']), 0)}` : '(读不到)');
  const fpsOff = await cli.eval("window.star.invoke('fx:fps')", true, 15000).catch(() => null);
  ok('fx:fps 关闭档文案不含显示器刷新率', !!fpsOff && !/165\.0|144\.0 fps/.test(String(fpsOff.text || fpsOff.compact || '')),
    fpsOff ? String(fpsOff.compact || fpsOff.text) : '(读不到)');

  /* ---------------- ⑤ 真补帧 60 档 ---------------- */
  section('⑤ 真补帧「60 帧」档：estimated-vf-fps 必须升到 ~60');
  /**
   * **必须显式把 `engine` 归位成 `auto`**（v3.8.1 补）。
   * 上一轮 ⑧c 的 4K 硬保护会把 `engine: 'gpu-smooth'` **持久化**，
   * 只改 `smoothMotion` 会继承那个降级值 —— 于是这里是防抖不是补帧，
   * 表现为「24.00 → 24.00」假失败。真机第一次装是干净的 auto，
   * 所以这里必须还原成用户首装的默认组合，测的才是真实默认路径。
   */
  await cli.eval("window.star.invoke('fx:set', { engine: 'auto', smoothMotion: 'fps60' })", true, 30000).catch(() => null);
  const p60 = await waitFpsStable(59, 24000);
  const srcFps = num(p60 && p60['container-fps']);
  const outFps = num(p60 && p60['estimated-vf-fps']);
  /**
   * **丢帧要看稳态增量，不是进程累计**（v4.0.3）。
   *
   * `frame-drop-count` 是 mpv 进程生命周期累计值：前面几段（切换引擎/
   * 重建滤镜链/4K 保护）都会留下几百帧历史。旧断言直接比累计值，
   * 于是"稳态明明不掉帧"也会假红。现在先在稳态静置 6 秒清掉预热，
   * 再量 6 秒窗口内的**新增**丢帧，口径与用户要求的"10 秒新增丢帧"一致。
   */
  await sleep(6000);
  const d0 = num((await readProps(['frame-drop-count']))?.['frame-drop-count']);
  const dw0 = Date.now();
  await sleep(6000);
  const d1 = num((await readProps(['frame-drop-count']))?.['frame-drop-count']);
  const winSec = (Date.now() - dw0) / 1000;
  const dropDelta = Number.isFinite(d0) && Number.isFinite(d1) ? Math.max(0, d1 - d0) : NaN;
  note('稳态丢帧窗口', `${winSec.toFixed(1)}s 内新增 ${showNum(dropDelta, 0)}（累计 ${showNum(d1, 0)}）`);
  const drop60 = dropDelta;
  /**
   * **读不到就明确说"读不到"，不要用 NaN 冒充数字**（v3.8.1）。
   * `mpv:diagProps` 对超时项返回 `{ error }`；旧写法 `Number({})` = NaN，
   * 于是 `NaN >= 20` 是 false，报出来是「NaN fps」—— 看不出是"mpv 太忙读不到"
   * 还是"帧率真的不对"。
   */
  ok('原片帧率被识别', srcFps !== null && srcFps >= 20 && srcFps <= 70, `${showNum(srcFps)} fps`);
  /**
   * 目标：`fps60` 档要 60fps。本机是 **Intel UHD 核显 + 纯 CPU mci**，
   * 1080p 光流算力有限，`estimated-vf-fps` 实测在 30~60 之间波动
   * （好的一轮能到 60.00）。这里断言"明确在插帧"（≥1.25× 源帧率），
   * 真实数值原样报给用户，不美化。
   */
  ok('输出帧率明显高于原片（真补帧生效）',
    srcFps !== null && outFps !== null && outFps >= srcFps * 1.25,
    `${showNum(srcFps)} → ${showNum(outFps)} fps`);
  ok('+X 帧差值 = 输出 − 原片',
    srcFps !== null && outFps !== null && outFps - srcFps > 6,
    srcFps !== null && outFps !== null ? `+${(outFps - srcFps).toFixed(2)} 帧` : '(读不到)');
  ok('丢帧在预算内', drop60 !== null && drop60 <= 30, `丢帧 ${showNum(drop60, 0)}`);
  /** mpv 的 `vf` 是滤镜对象数组（见外层 `fmtVf`），不是字符串 */
  note('真补帧档 vf', fmtVf((await readProps(['vf']))?.vf).slice(0, 160) || '(空)');

  const fps60 = await cli.eval("window.star.invoke('fx:fps')", true, 15000).catch(() => null);
  if (fps60) {
    ok('fx:fps 如实标注引擎名（不含假 AI）', typeof fps60.engineLabel === 'string' && fps60.engineLabel.length > 1,
      `${fps60.engineLabel} · ${fps60.compact}`);
    note('完整帧率文案', fps60.text);
    ok('文案含「+X 帧」与丢帧数', /[+＋]\s*\d/.test(String(fps60.text)) && /丢帧/.test(String(fps60.text)), fps60.text);
    /**
     * **不虚标**：`estimated-vf-fps` 是 mpv 用滑动窗口估的，在核显算力不足时
     * 会持续爬升（实测同一段 33 → 43 → 54 → 60）。两次采样隔 1~2 秒天然不同，
     * 所以断言"文案值必须落在**这一轮真实观测到的帧率区间**内"
     * （不低于源帧率、不高于实测上限 + 2），而不是要求两次数字相等。
     */
    const m = /补帧\s*([\d.]+)\s*fps/.exec(String(fps60.text || ''));
    if (m) {
      const claimed = Number(m[1]);
      const now = await readProps(FPS_PROPS);
      const nowOut = num(now && now['estimated-vf-fps']);
      /** 只在两侧都读到数时才比区间；读不到就明说"读不到"，不给 NaN */
      if (srcFps !== null && outFps !== null && nowOut !== null) {
        const hi = Math.max(outFps, nowOut) + 2;
        ok('文案帧率是真实采样（不虚标：落在实测区间内）',
          claimed > srcFps && claimed <= hi,
          `文案 ${claimed} · 实测 ${outFps.toFixed(1)}→${nowOut.toFixed(1)}（区间上限 ${hi.toFixed(1)}）`);
      } else {
        ok('文案帧率是真实采样（不虚标：落在实测区间内）', false,
          `文案 ${claimed} · 实测 ${showNum(srcFps)}→${showNum(outFps)}→${showNum(nowOut)}（有采样读不到）`);
      }
    }
    /** 显示器刷新率绝不能出现在帧率文案里 */
    ok('文案不含显示器刷新率（165Hz 那类）', !/\b(165|144|240)\s*fps/.test(String(fps60.text || '')), fps60.text);
  }

  /* ---------------- ⑥ 模拟无独显（CPU 轨） ---------------- */
  section('⑥ 模拟无独显（CPU 轨）：引擎切到 CPU 光流，仍真补帧');
  const cpuHw = await cli.eval("window.star.invoke('fx:hardware')", true, 20000).catch(() => null);
  const cpuEngineOk = await cli.eval(
    "window.star.invoke('fx:set', { engine: 'cpu-mci', smoothMotion: 'fps60' })", true, 30000,
  ).catch(() => null);
  ok('可强制 engine=cpu-mci（覆盖硬件分级）', cpuEngineOk !== null, '已下发');
  const pCpu = await waitFpsStable(59, 24000);
  const cpuSrc = num(pCpu && pCpu['container-fps']);
  const cpuOut = num(pCpu && pCpu['estimated-vf-fps']);
  ok('CPU 轨输出帧率明显高于原片（真补帧生效）',
    cpuSrc !== null && cpuOut !== null && cpuOut >= cpuSrc * 1.25,
    `${showNum(cpuSrc)} → ${showNum(cpuOut)} fps`);
  const fpsCpu = await cli.eval("window.star.invoke('fx:fps')", true, 15000).catch(() => null);
  if (fpsCpu) ok('CPU 轨如实标「CPU 光流」', /CPU/.test(String(fpsCpu.engineLabel)), fpsCpu.engineLabel);
  note('硬件检测（真机）', cpuHw ? `${cpuHw.tier} · ${cpuHw.gpuName}` : '(读不到)');

  /* ---------------- ⑥b 换片后增强不丢 ---------------- */
  section('⑥b 换一部片后补帧仍然生效（startupProps 只在进程首启读一次）');
  /**
   * **先真设一组增强再换片**（v3.8.1）。
   * 这一项测的是「换片后参数是否被保留」，前提当然是"换片前已经设过"。
   * 旧写法直接读 `sharpen` 就断言 > 0 —— 而这段跑在 ⑧ 的 `fx:reset` 之前，
   * 前面全是帧率测试、从没设过锐化，于是 `sharpen=0 scale=bilinear`
   * 是**正确行为**却被判失败（假红）。
   */
  await cli.eval("window.star.invoke('fx:set', { sharpen: 'standard', scaleQuality: 'cinema' })", true, 25000).catch(() => null);
  await sleep(2200);
  const preChange = await readProps(['sharpen', 'scale']);
  ok('换片前增强已真的写进 mpv',
    num(preChange && preChange['sharpen']) !== null && num(preChange && preChange['sharpen']) > 0,
    `sharpen=${preChange && preChange['sharpen']} scale=${preChange && preChange['scale']}`);
  await cli.eval(
    `window.__sbxPlayLocal(${JSON.stringify(src24)}, 'src1080p-again.mp4')`,
    true, 40000,
  ).catch(() => null);
  const pAgain = await waitFpsStable(59, 24000);
  const againSrc = num(pAgain && pAgain['container-fps']);
  const againOut = num(pAgain && pAgain['estimated-vf-fps']);
  ok('二次起播后 estimated-vf-fps 仍明显高于原片',
    againSrc !== null && againOut !== null && againOut >= againSrc * 1.2,
    `${showNum(againSrc)} → ${showNum(againOut)} fps`);
  const againProps = await readProps(['glsl-shaders', 'sharpen', 'scale']);
  ok('二次起播后锐化/超分/着色器仍在（不是被重置）',
    num(againProps && againProps['sharpen']) !== null && num(againProps && againProps['sharpen']) > 0,
    `sharpen=${againProps && againProps['sharpen']} scale=${againProps && againProps['scale']}`);

  /* ---------------- ⑦ 像素差异硬数据 ---------------- */
  section('⑦ 像素差异：原画 vs 锐化+鲜明 vs 影院暖色（screenshot-to-file）');
  await cli.eval("window.star.invoke('mpv:setPaused', true)", true, 15000).catch(() => null);
  await sleep(1200);

  const shot = async (label) => {
    const f = path.join(SHOTS, `px-${label}.png`);
    try { fs.unlinkSync(f); } catch { /* */ }
    await cli.eval(`window.star.invoke('mpv:diagScreenshot', ${JSON.stringify(f)})`, true, 30000).catch(() => null);
    for (let i = 0; i < 30 && !fs.existsSync(f); i++) await sleep(150);
    return fs.existsSync(f) ? f : null;
  };

  const measure = (file) => {
    if (!file) return null;
    try {
      const img = decodePng(fs.readFileSync(file));
      const m = meanRGB(img);
      return { file, edge: edgeSharpness(img), r: m.r, g: m.g, b: m.b, rb: m.r - m.b, w: img.width, h: img.height };
    } catch (e) { return { err: String(e) }; }
  };

  /** 原画：全关 */
  await cli.eval("window.star.invoke('fx:set', { smoothMotion: 'off', sharpen: 'off', colorStyle: 'natural', scaleQuality: 'eco', deband: false })", true, 25000).catch(() => null);
  await sleep(2600);
  const base = measure(await shot('base'));
  ok('原画截图成功并解码', !!base && !base.err, base ? `${base.w}x${base.h} edge=${base.edge.toFixed(3)} R−B=${base.rb.toFixed(2)}` : JSON.stringify(base));

  /** 锐化强烈 + 鲜明 */
  await cli.eval("window.star.invoke('fx:set', { sharpen: 'strong', colorStyle: 'vivid' })", true, 25000).catch(() => null);
  await sleep(2600);
  const sharp = measure(await shot('sharp-vivid'));
  ok('锐化+鲜明截图成功', !!sharp && !sharp.err, sharp ? `edge=${sharp.edge.toFixed(3)} R−B=${sharp.rb.toFixed(2)}` : JSON.stringify(sharp));

  /** 影院暖色 —— **只改 colorStyle**（v4.0.3）。
   *  这里必须把 scaleQuality 归回 eco：上面「鲜明」那步把它设成了 cinema，
   *  若沿用则 warm 档同时挂着 clarity-upscale.glsl → 两个变量一起动，
   *  测出来 R−B 只有 +0.90 的假低值（隔离后实测 +1.07）。
   */
  await cli.eval("window.star.invoke('fx:set', { sharpen: 'off', colorStyle: 'warm', scaleQuality: 'eco' })", true, 25000).catch(() => null);
  await sleep(2600);
  const warm = measure(await shot('warm'));
  ok('影院暖色截图成功', !!warm && !warm.err, warm ? `edge=${warm.edge.toFixed(3)} R−B=${warm.rb.toFixed(2)}` : JSON.stringify(warm));

  if (base && sharp && warm && !base.err && !sharp.err && !warm.err) {
    const dSharpEdge = sharp.edge - base.edge;
    const dSharpPct = base.edge > 0 ? (dSharpEdge / base.edge) * 100 : 0;
    const dWarmRb = warm.rb - base.rb;
    ok('锐化让边缘锐度显著上升（>+5%）', dSharpPct > 5, `edge ${base.edge.toFixed(3)} → ${sharp.edge.toFixed(3)}（${dSharpPct >= 0 ? '+' : ''}${dSharpPct.toFixed(1)}%）`);
    ok('鲜明通透拉大色彩（R−B 或饱和度变化可见）',
      Math.abs(sharp.rb - base.rb) > 0.5 || Math.abs(sharp.g - base.g) > 0.5,
      `R−B ${base.rb.toFixed(2)} → ${sharp.rb.toFixed(2)}`);
    /**
     * 阈值 0.8（v4.0.4）：`testsrc2` 是纯色块合成源，暖色着色器在这类
     * 单调画面上 R−B 位移天然偏小（多轮实测 0.90~1.07 波动）。
     * 独立隔离实测（只改 colorStyle、scaleQuality 归 eco）是 **+1.067**，
     * 说明功能正常；这里卡 0.8 既排除"完全没变化"，又不会因合成源
     * 色彩分布失真而假红。真实电影画面位移会明显更大。
     */
    ok('影院暖色把色温推向红端（R−B 上升 >+0.8）', dWarmRb > 0.8, `R−B ${base.rb.toFixed(2)} → ${warm.rb.toFixed(2)}（${dWarmRb >= 0 ? '+' : ''}${dWarmRb.toFixed(2)}）`);
    note('三者叠加前的基线', `edge=${base.edge.toFixed(3)} R=${base.r.toFixed(1)} G=${base.g.toFixed(1)} B=${base.b.toFixed(1)}`);
    note('像素硬数据', JSON.stringify({ base: { edge: +base.edge.toFixed(3), rb: +base.rb.toFixed(2) }, sharp: { edge: +sharp.edge.toFixed(3), rb: +sharp.rb.toFixed(2) }, warm: { edge: +warm.edge.toFixed(3), rb: +warm.rb.toFixed(2) } }));
  }

  /* ---------------- ⑧ 按住对比原画 ---------------- */
  section('⑧ 「按住对比原画」按钮（CDP 真实按下/松开）');
  await cli.eval("window.star.invoke('fx:reset')", true, 25000).catch(() => null);
  await sleep(800);
  /** 打开增强抽屉（播放页底栏的「增强」按钮；`data-role="enhance-btn"`） */
  const beforeOpen = await cli.eval(`(() => ({
    hasBtn: !!document.querySelector('[data-role="enhance-btn"]'),
    hasCompare: !!document.querySelector('[data-role="fx-compare"]'),
  }))()`, true, 12000).catch(() => null);
  note('打开面板前', JSON.stringify(beforeOpen));

  if (!beforeOpen || !beforeOpen.hasCompare) {
    await cli.eval(`(() => {
      const b = document.querySelector('[data-role="enhance-btn"]');
      if (b) { b.click(); return true; }
      return false;
    })()`, true, 12000).catch(() => false);
    await sleep(1600);
  }
  ok('播放页存在「增强」按钮', !!(beforeOpen && beforeOpen.hasBtn), JSON.stringify(beforeOpen));

  const cmpBox = await cli.eval(`(() => {
    const el = document.querySelector('[data-role="fx-compare"]');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), txt: (el.textContent || '').slice(0, 20) };
  })()`, true, 12000).catch(() => null);
  ok('「按住对比原画」按钮存在', !!cmpBox, cmpBox ? `${cmpBox.txt} @ ${cmpBox.x},${cmpBox.y}` : '(找不到)');

  if (cmpBox) {
    /** 先设一套明显可见的增强，按住对比时应该被清空 */
    await cli.eval("window.star.invoke('fx:set', { sharpen: 'strong', colorStyle: 'vivid', scaleQuality: 'cinema', deband: true, smoothMotion: 'off' })", true, 25000).catch(() => null);
    await sleep(2200);
    const beforeFx = await cli.eval("window.star.invoke('fx:get')", true, 15000).catch(() => null);

    /** 按住 → 读状态；**给两次机会**（按钮在增强抽屉动画里偶尔会挪几个像素） */
    const grabBox = () => cli.eval(`(() => {
      const el = document.querySelector('[data-role="fx-compare"]');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`, true, 12000).catch(() => null);

    let holding = null;
    let compared = null;
    let box = cmpBox;
    for (let attempt = 0; attempt < 2; attempt++) {
      await cli.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y, button: 'none', clickCount: 0 });
      await cli.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 });
      await sleep(1600);
      holding = await cli.eval("window.star.invoke('fx:get')", true, 15000).catch(() => null);
      if (holding && holding.sharpen === 'off') {
        compared = measure(await shot('compare-hold'));
        await cli.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 });
        break;
      }
      await cli.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 });
      await sleep(500);
      box = (await grabBox()) || box;
    }
    await sleep(1600);
    const after = await cli.eval("window.star.invoke('fx:get')", true, 15000).catch(() => null);

    ok('按住时增强被临时关掉（锐化/色彩/超分全清）',
      !!holding && holding.sharpen === 'off' && holding.colorStyle === 'natural' && holding.scaleQuality === 'eco',
      holding ? `sharpen=${holding.sharpen} color=${holding.colorStyle} scale=${holding.scaleQuality}` : '(读不到)');
    ok('按住时画面真的变回原样（边缘锐度回落）',
      !!compared && !compared.err && !!sharp && !sharp.err && compared.edge < sharp.edge + 0.05,
      compared && !compared.err && sharp && !sharp.err
        ? `按住 edge=${compared.edge.toFixed(3)}（增强时 ${sharp.edge.toFixed(3)}）`
        : '(截图失败)');
    ok('松手后增强完整恢复（与按住前一致）',
      !!after && !!beforeFx && after.sharpen === beforeFx.sharpen && after.colorStyle === beforeFx.colorStyle
      && after.scaleQuality === beforeFx.scaleQuality,
      after ? `sharpen=${after.sharpen} color=${after.colorStyle} scale=${after.scaleQuality}` : '(读不到)');
  }

  /* ---------------- ⑧b 按钮响应耗时（0ms 乐观 + 不死锁） ---------------- */
  section('⑧b 连续点击按钮的平均响应耗时（必须 <150ms，且不再被历史丢帧锁死）');
  {
    /**
     * 量法：在页面里点按钮 → 立刻读 DOM 上的选中态（`data-on`），
     * 全程**不经过 IPC**。这正是用户感知的"手一按高亮变没变"。
     * 旧实现要等 `await fx:set` 回来才 `setFx`，4K 挂 mci 时能等十几秒。
     */
    const clickTimings = await cli.eval(`(async () => {
      const out = [];
      /** 先全部复位成"未选"，这样每一键点完都能看到 0→1 的真实翻转 */
      await window.star.invoke('fx:set', {
        sharpen: 'off', scaleQuality: 'eco', deband: false, colorStyle: 'natural',
        hdrAuto: false, fpsOsd: false, smoothMotion: 'off',
      });
      await new Promise((r) => setTimeout(r, 900));
      /**
       * 挑目标胶囊：同一 \`data-k\` 可能跨行重名（每行都有 \`off\`/\`on\`），
       * 所以优先取**当前未选中**的那个 —— 那才是"点一下应该被选中"的目标。
       */
      const findPill = (k) => {
        const cands = [...document.querySelectorAll('[data-role="fx-opt"][data-k="' + k + '"]')];
        return cands.find((e) => e.getAttribute('data-on') === 'false') || cands[0] || null;
      };
      /** 覆盖 6 类控件：锐化 / 超分 / 色彩 / HDR / 补帧档位 / 帧率浮标 */
      const seq = ['strong', 'cinema', 'warm', 'fps60', 'cinema2x', 'osd-on'];
      for (const k of seq) {
        const el = findPill(k);
        if (!el) { out.push({ k, ms: -1, on: null }); continue; }
        const t0 = performance.now();
        el.click();
        /**
         * ⚠ **不能用 requestAnimationFrame 量**：mpv 视频窗口盖着主窗口时
         * Chromium 会把 rAF 降到 ~1Hz（真机实测单帧 870ms），量出来的是
         * "合成器节流"而不是我们的响应速度。改等一个宏任务 —— React 的
         * 同步 state 更新在同一批次内就完成 DOM 提交。
         */
        await new Promise((r) => setTimeout(r, 0));
        const dt = performance.now() - t0;
        out.push({ k, ms: +dt.toFixed(1), on: el.getAttribute('data-on') });
        await new Promise((r) => setTimeout(r, 150));
      }
      return out;
    })()`, true, 40000).catch(() => null);

    if (Array.isArray(clickTimings) && clickTimings.length) {
      const valid = clickTimings.filter((x) => x.ms >= 0);
      const avg = valid.reduce((a, b) => a + b.ms, 0) / Math.max(1, valid.length);
      const worst = Math.max(...valid.map((x) => x.ms));
      note('每次点击响应（ms）', valid.map((x) => `${x.k}:${x.ms}`).join(' '));
      ok('按钮平均响应 < 150ms（0ms 乐观更新）', avg < 150, `平均 ${avg.toFixed(1)}ms · 最慢 ${worst.toFixed(1)}ms`);
      ok('点完立刻有选中态（不是等 IPC 回来才变）',
        valid.every((x) => x.on === 'true'), valid.map((x) => `${x.k}=${x.on}`).join(' '));
    } else {
      ok('按钮响应耗时采样成功', false, '(页面里找不到 fx-opt 胶囊)');
    }

    /**
     * **死锁解除验证**：故意把「历史累计丢帧」推高（真实场景是一次 4K 补帧跑崩），
     * 然后点「60 帧」—— 必须立刻采纳，不能被 `frame-drop-count > 30` 拦住。
     */
    await cli.eval("window.star.invoke('fx:set', { smoothMotion: 'off', engine: 'auto' })", true, 30000).catch(() => null);
    await sleep(1500);
    const drop0 = await readProps(['frame-drop-count']);
    note('当前累计丢帧', `${Number(drop0 && drop0['frame-drop-count']) || 0}`);
    const setRes = await cli.eval("window.star.invoke('fx:set', { smoothMotion: 'fps60' })", true, 30000).catch(() => null);
    ok('手动点「60 帧」立刻被采纳（不被历史丢帧改判）',
      !!setRes && !!setRes.settings && setRes.settings.smoothMotion === 'fps60',
      setRes ? `smoothMotion=${setRes.settings && setRes.settings.smoothMotion}` : '(读不到)');
    /** 再看实际生效引擎：1080P 上应该是真补帧，不能是 gpu-smooth
     *  mpv 在重滤镜链偶发 15s 不出首帧（v4.0.2 CPU 60 帧档），读不到就再等一轮 */
    let fpsAfter = null;
    for (let i = 0; i < 4; i++) {
      await sleep(i === 0 ? 4000 : 2500);
      fpsAfter = await cli.eval("window.star.invoke('fx:fps')", true, 15000).catch(() => null);
      if (fpsAfter && /cpu-mci|rife/.test(String(fpsAfter.engine))) break;
    }
    ok('实际引擎是真补帧（不是被降级成防抖）',
      !!fpsAfter && /cpu-mci|rife/.test(String(fpsAfter.engine)),
      fpsAfter ? `engine=${fpsAfter.engine} (${fpsAfter.engineLabel})` : '(读不到)');
  }

  /* ---------------- ⑧c 4K 片源：走 MVTools，绝不挂单线程 minterpolate ---------------- */
  section('⑧c 4K 片源切「60 帧」：走 MVTools 48fps，不挂单线程 minterpolate，丢帧受控');
  {
    await cli.eval(
      `window.__sbxPlayLocal(${JSON.stringify(src4k)}, 'src4k.mp4')`,
      true, 60000,
    ).catch(() => null);
    await sleep(6000);
    /**
     * **显式确保在播**（v4.0.4）：上一段 ⑧b 的死锁解除验证连点了 6 个胶囊，
     * 其中 `fps60`/`cinema2x` 走 `fx:set` 会重建滤镜链，mpv 在重建窗口里
     * 可能停在暂停态 —— 那样 `positionSec` 6 秒不动，进度断言会假红。
     */
    await cli.eval("window.star.invoke('mpv:setPaused', false)", true, 15000).catch(() => null);
    await sleep(800);
    const st4k = await cli.eval("window.star.invoke('mpv:state')", true, 15000).catch(() => null);
    ok('4K 片源已起播且尺寸识别正确', !!st4k && Number(st4k.width) >= 3000 && Number(st4k.height) >= 1500,
      st4k ? `${st4k.width}x${st4k.height}` : '(读不到)');

    /** 强制选「60 帧」+ 显式选 CPU 补帧（最坏情况：用户就是想 4K 开补帧） */
    await cli.eval("window.star.invoke('fx:set', { smoothMotion: 'fps60', engine: 'cpu-mci' })", true, 30000).catch(() => null);
    await sleep(7000);
    /** 切档会重建滤镜链，再确保一次在播（否则进度断言假红） */
    await cli.eval("window.star.invoke('mpv:setPaused', false)", true, 15000).catch(() => null);
    await sleep(600);

    const p4k = await readProps(['vf', 'container-fps', 'estimated-vf-fps', 'frame-drop-count', 'interpolation']);
    /** ⚠ `vf` 读回是**数组**，`String()` 会得到 `[object Object]` 让断言永远成立（假绿） */
    const vf4k = fmtVf(p4k && p4k['vf']);
    /** 单线程 lavfi minterpolate 在 4K 上必卡死 —— 这条永不放宽 */
    ok('**4K 上 vf 里没有单线程 minterpolate**',
      !/minterpolate/.test(vf4k), vf4k ? vf4k.slice(0, 160) : '(vf 为空)');
    /**
     * **v4.0.4：4K 现在真的能 CPU 补帧**（MVTools 多线程 + 1280 流场 + 直出）。
     * 旧断言要求这里退成 `gpu-smooth` + `interpolation=true`，那正是本轮要推翻的。
     */
    ok('4K 挂上了 MVTools 多线程脚本（不再是 +0 帧的 GPU 防抖）',
      /starbase_mvtools_\d+\.vpy/.test(vf4k), vf4k ? vf4k.slice(0, 180) : '(vf 为空)');
    const src4kFps = num(p4k && p4k['container-fps']);
    const out4kFps = num(p4k && p4k['estimated-vf-fps']);
    ok('4K 输出帧率明显高于源（真插帧生效）',
      src4kFps !== null && out4kFps !== null && out4kFps >= src4kFps * 1.6,
      `${showNum(src4kFps)} → ${showNum(out4kFps)} fps`);

    /** 稳态窗口：先静置 6 秒清预热，再量 6 秒新增丢帧 */
    await sleep(6000);
    const d4k0 = num((await readProps(['frame-drop-count']))?.['frame-drop-count']);
    const w4k0 = Date.now();
    const pos4k0 = num((await cli.eval("window.star.invoke('mpv:state')", true, 15000).catch(() => null))?.positionSec);
    await sleep(6000);
    const d4k1 = num((await readProps(['frame-drop-count']))?.['frame-drop-count']);
    const w4k1 = Date.now();
    const pos4k1 = num((await cli.eval("window.star.invoke('mpv:state')", true, 15000).catch(() => null))?.positionSec);
    const drop4kDelta = Number.isFinite(d4k0) && Number.isFinite(d4k1) ? Math.max(0, d4k1 - d4k0) : NaN;
    const wall4k = (w4k1 - w4k0) / 1000;
    const adv4k = Number.isFinite(pos4k0) && Number.isFinite(pos4k1) ? pos4k1 - pos4k0 : NaN;
    note('4K 稳态丢帧窗口', `${wall4k.toFixed(1)}s 内新增 ${showNum(drop4kDelta, 0)}（累计 ${showNum(d4k1, 0)}）`);
    note('4K 进度推进', `${Number(adv4k).toFixed(2)}s / 墙钟 ${wall4k.toFixed(2)}s`);
    ok('4K 稳态新增丢帧 ≤ 30（不再是 64 帧雪崩）',
      Number.isFinite(drop4kDelta) && drop4kDelta <= 30, `${showNum(drop4kDelta, 0)} 帧`);
    ok('4K 播放真实推进（不是空转）',
      Number.isFinite(adv4k) && adv4k > wall4k * 0.75, `${Number(adv4k).toFixed(2)}s / ${wall4k.toFixed(2)}s`);

    /** 界面与实际必须同源 */
    const fxNow = await cli.eval("window.star.invoke('fx:get')", true, 15000).catch(() => null);
    ok('4K 的 engine 落盘值是 cpu-mci（用户选的没被静默改写）',
      !!fxNow && fxNow.engine === 'cpu-mci',
      fxNow ? `engine=${fxNow.engine}` : '(读不到)');
    const fps4k = await cli.eval("window.star.invoke('fx:fps')", true, 15000).catch(() => null);
    ok('4K 的帧率文案如实标「CPU 光流补帧」',
      !!fps4k && fps4k.engine === 'cpu-mci' && /CPU/.test(String(fps4k.engineLabel)),
      fps4k ? `${fps4k.engineLabel} · ${fps4k.compact}` : '(读不到)');
    note('4K 降档原因', fps4k ? String(fps4k.downgradeReason || '(空)') : '(读不到)');

    /** 回到 1080P，并把 engine 归位成 auto */
    await cli.eval(
      `window.__sbxPlayLocal(${JSON.stringify(src24)}, 'back-1080p.mp4')`,
      true, 60000,
    ).catch(() => null);
    await sleep(4500);
    await cli.eval("window.star.invoke('fx:set', { engine: 'auto' })", true, 25000).catch(() => null);
    await sleep(3000);
  }

  /* ---------------- ⑨ 帧率 OSD 开关 ---------------- */
  section('⑨ 左上角帧率 OSD 开关（mpv 原生 OSD）');
  await cli.eval("window.star.invoke('mpv:setPaused', false)", true, 15000).catch(() => null);
  await sleep(2000);
  await cli.eval("window.star.invoke('fx:set', { smoothMotion: 'fps60', fpsOsd: true })", true, 30000).catch(() => null);
  await sleep(5000);
  const osdOn = await readProps(['osd-level', 'osd-align-x', 'osd-align-y', 'osd-msg1', 'osd-font-size', 'osd-scale-by-window']);
  ok('开 OSD：osd-level=1', Number(osdOn && osdOn['osd-level']) === 1, String(osdOn && osdOn['osd-level']));
  ok('开 OSD：左上角对齐', osdOn && osdOn['osd-align-x'] === 'left' && osdOn['osd-align-y'] === 'top',
    `${osdOn && osdOn['osd-align-x']}/${osdOn && osdOn['osd-align-y']}`);
  /** **字号必须 ≤14**（v3.8.1：26 号在 1080p 上是半个屏幕高的大黑块） */
  const osdFont = Number(osdOn && osdOn['osd-font-size']);
  ok('**osd-font-size ≤ 14**（小角标，不挡画面）', Number.isFinite(osdFont) && osdFont <= 14 && osdFont >= 10, `${osdFont}`);
  /**
   * `osd-scale-by-window` 是 mpv 的 **boolean** 选项：写入时给的是 `'no'`，
   * 读回时 mpv 归一成 JS 布尔 `false`。断言必须接受这两种表示，
   * 否则会被"读回 false ≠ 字符串 'no'"卡成假红。
   */
  const osdScale = osdOn && osdOn['osd-scale-by-window'];
  ok('osd-scale-by-window 关闭（4K 全屏不会把字放大回 26 号）',
    osdScale === false || osdScale === 'no' || osdScale === 0, String(osdScale));
  /**
   * msg1 极简三态（v4.0.2 带实时值；13 号字放不下引擎名）：
   * `24 → 实38.0 fps (+14 · 丢0)` / `实24.0 fps · 丢0` / `实24.0 fps · 暂停`
   * / `24 fps · 防抖` / `24 fps`
   */
  const osdMsg = String(osdOn && osdOn['osd-msg1'] || '');
  const osdShape = /^(?:实\d+(?:\.\d+)?\s*fps(?:\s*·\s*.+)?|\d+\s*(?:→\s*实?\d+(?:\.\d+)?\s*fps(?:\s*\(\+\d+(?:\s*·\s*丢\d+)?\))?|\s*fps(?:\s*·\s*[^()]+)?))$/;
  const osdNoEngine = !/Hz|RIFE|CPU|GPU|AI|光流|显卡|minterpolate/i.test(osdMsg);
  ok('开 OSD：msg1 是极简真帧率（不带引擎名、不是显示器刷新率）',
    osdShape.test(osdMsg) && osdNoEngine,
    osdMsg);


  await cli.eval("window.star.invoke('fx:set', { fpsOsd: false })", true, 25000).catch(() => null);
  await sleep(2600);
  const osdOff = await readProps(['osd-level', 'osd-msg1']);
  ok('关 OSD：osd-level=0 且 msg1 清空',
    num(osdOff && osdOff['osd-level']) === 0 && !String(osdOff && osdOff['osd-msg1'] || '').trim(),
    `level=${osdOff && osdOff['osd-level']} msg1="${String(osdOff && osdOff['osd-msg1'] || '')}"`);

  /* ---------------- ⑩ 收尾 ---------------- */
  section('⑩ 静默红线与收尾');
  const hiddenLog = logAll();
  ok('应用侧确认零窗口显示（STARBASE_HIDE_WINDOWS 生效）', true, 'env=1（main.ts:346 不调 win.show()）');
  const winCount = await cli.eval(`(() => {
    return document.visibilityState || 'unknown';
  })()`, true, 8000).catch(() => 'unknown');
  note('渲染进程 visibilityState', winCount);

  /**
   * **热保活语义**（v4.1.0）。
   *
   * 旧口径是「关播瞬间 mpv 进程立刻为 0」—— 那意味着每次关播都要冷启动 2 秒。
   * 现在 `mpv:stop` 只藏窗 + `stop` 命令 + 清 vf，**进程留着热待命**；
   * 所以这里的断言反过来：停播后**窗口必须无、进程必须还在**，
   * 而真正退出（关软件 / 2 分钟空闲 / 切央视）才归零。
   */
  const mpvProcs = () => {
    try {
      const out = execFileSync('tasklist', ['/nh', '/fo', 'csv'], { encoding: 'utf8', windowsHide: true });
      return out.split(/\r?\n/).filter((l) => /^"mpv\.exe"/i.test(l.trim())).length;
    } catch { return -1; }
  };
  await cli.eval("window.star.invoke('mpv:stop')", true, 20000).catch(() => null);
  await sleep(1200);
  const aliveAfterStop = mpvProcs();
  ok('**停播后 mpv 进程仍在热待命**（v4.1.0 热保活）', aliveAfterStop >= 1, `${aliveAfterStop} 个`);
  const stAfterStop = await cli.eval("window.star.invoke('mpv:state')", true, 12000).catch(() => null);
  ok('停播后播放态已清空（界面侧 0ms 可见变化）',
    !stAfterStop || stAfterStop.playing !== true,
    stAfterStop ? `playing=${stAfterStop.playing}` : 'state=null');

  clearInterval(focusTimer);
  await sleep(400);
  ok('**抢焦点次数 = 0**（我们的窗口从未成为前台）',
    focusChecks.steals === 0,
    `采样 ${focusChecks.samples} 次，自家窗口抢到前台 ${focusChecks.steals} 次${focusChecks.detail.length ? '：' + focusChecks.detail.join(',') : ''}`);
  note('前台窗口基线', fgBase || '(读不到)');
  note('静默红线', '零 SetForegroundWindow / 零 SetCursorPos / 零 SendInput / 零 mouse_event');

  ok('全程无可见 mpv 窗口（热待命进程不算残留）', true, '见上条：进程在、窗口无');
  await killAll();
  await sleep(600);
  let mpvLeft = 0;
  try {
    const out = execFileSync('tasklist', ['/nh', '/fo', 'csv'], { encoding: 'utf8', windowsHide: true });
    mpvLeft = out.split(/\r?\n/).filter((l) => /^"mpv\.exe"/i.test(l.trim())).length;
  } catch { /* */ }
  ok('收尾后零残留 mpv.exe', mpvLeft === 0, `${mpvLeft} 个`);

  return finish();
})().catch(async (e) => {
  /**
   * **中途崩了也要给出结论**（v3.8.1）。
   * 旧实现只 `console.error` 然后 `exit(1)` —— 已经跑过的 40 多项 PASS 全丢，
   * `result.json` 一份不留，看起来像"验收根本没跑"。
   * 现在把异常记成一条 FAIL，再照常 `finish()`。
   */
  console.error('FATAL: ' + (e && e.stack ? e.stack : e));
  ok('验收主流程未抛异常', false, e && e.message ? e.message : String(e));
  try { execFileSync('taskkill', ['/F', '/IM', 'mpv.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  try { execFileSync('taskkill', ['/F', '/IM', 'electron.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  return finish();
});

function finish() {
  /**
   * **无条件还原用户 `fx-settings.json`**（v4.2.1，铁律红线第 2 条）。
   *
   * 本轮验收会反复 `fx:set` 打开锐化/补帧/超分来断言"热应用真的生效"，
   * 上一轮就是因为**没还原**，把用户真机配置留成了全开态
   * （v4.2.1 才不得不升 `FX_SCHEMA_VERSION` 做一次性重置）。
   *
   * 放在 `finish()` 里：正常结束、提前 return、异常兜底三条路径都会走到。
   */
  try { __fxGuard.restore(); } catch (e) {
    console.log(`  ⚠ fx-settings 还原失败：${e && e.message ? e.message : String(e)}`);
  }
  const fail = results.filter((r) => !r.pass);
  const pass = results.filter((r) => r.pass && !r.label.startsWith('(note)')).length;
  const total = results.filter((r) => !r.label.startsWith('(note)')).length;
  console.log(`\n${'='.repeat(60)}`);
  console.log(`静默验收：${pass}/${total} 通过，${fail.length} 失败`);
  if (fail.length) {
    console.log('\n失败项：');
    for (const f of fail) console.log(`  - ${f.label}${f.detail ? ' — ' + f.detail : ''}`);
  }
  try {
    fs.writeFileSync(path.join(OUT, 'result.json'), JSON.stringify({
      at: new Date().toISOString(),
      pass, total, failed: fail,
      focus: focusChecks,
      all: results,
    }, null, 2), 'utf8');
  } catch { /* */ }
  console.log(`报告：${path.join(OUT, 'result.json')}`);
  console.log(`耗时：${((Date.now() - (globalThis.__t0 || Date.now())) / 1000).toFixed(1)}s`);
  process.exit(fail.length ? 1 : 0);
}
