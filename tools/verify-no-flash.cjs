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

  /** 找一条能点的视频行（data-kind="video"）；找不到就退回「继续观看」卡 */
  const clickTarget = async () => {
    const r = await safeEval(`(() => {
      const v = document.querySelector('.ft-row[data-kind="video"]')
        || document.querySelector('[data-role="history-row"]')
        || document.querySelector('[data-role="resume-card"]');
      if (!v) return null;
      const b = v.getBoundingClientRect();
      return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2), txt: (v.textContent || '').slice(0, 40) };
    })()`, true, 12000);
    return r || null;
  };
  let click = await clickTarget();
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

  /** 真实点击（CDP 两段按下/抬起，clickCount=1） */
  await cli.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: click.x, y: click.y, button: 'none' });
  await sleep(60);
  await cli.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: click.x, y: click.y, button: 'left', clickCount: 1 });
  await cli.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: click.x, y: click.y, button: 'left', clickCount: 1 });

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
  note('首帧稳定耗时（ms）', stableAt === null ? '未稳定' : stableAt);
  ok('起播后首帧稳定（画面在推进）', stableAt !== null, stableAt === null ? 'time-pos 没有推进' : `${stableAt}ms`);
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
  const snapAfter = await safeEval('window.star.invoke("stage:win32Snapshot")', true, 12000);
  const mpvRect = snapAfter && snapAfter.mpv;
  const target = mpvRect || (snapAfter && snapAfter.client) || client0;
  note('目标舞台（主进程真值）', target);
  ok('拿到目标舞台矩形', !!target && target.width > 0, target ? `${target.width}x${target.height}@${target.x},${target.y}` : '(null)');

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
