'use strict';
/**
 * **像素级画面验收（真机硬门禁）**。
 *
 * 为什么必须有它：`mpv screenshot-to-file` 是**解码器自证** ——
 * 它能把画面写到文件，但屏幕上那层可能因为 z-order / 空窗口 / swapchain 问题是黑的。
 * 历史事故：`--force-window=yes` 让 mpv 先建一个空窗口并显示，
 * 4K HEVC 首帧要 7~9 秒，这 7 秒里"进度在走、屏幕全黑"，
 * 而当时的验收只看 screenshot-to-file，**完全测不出来**。
 *
 * 三条互相独立的硬断言：
 *   ① `WindowFromPoint(视频中心)` 的 PID 必须等于 mpv.exe 的 PID
 *      —— 否则 mpv 被别的窗口压住了；
 *   ② 桌面级 `CopyFromScreen`（不是 PrintWindow、不是 screenshot-to-file）
 *      采到的非黑像素占比 > 5% 且平均亮度 > 12
 *      —— 这是"用户眼睛看到的东西"的唯一证据；
 *   ③ `time-pos >= 12s` 之后才判（避开片头黑场）。
 *
 * 用法：node tools/_verify-pixels.cjs [--exe=路径]
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { Cdp, waitTargets, sleep } = require('./_cdp.cjs');
const { runPixelGate, mainHwndOf } = require('./_pixel-gate.cjs');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'tmp', 'verify-pixels');
const PORT = 9480;

let pass = 0;
let fail = 0;
const failures = [];
const data = {};
function ok(name, cond, detail) {
  if (cond) { pass++; console.log(`  [PASS] ${name}${detail ? '  | ' + detail : ''}`); }
  else { fail++; failures.push(name + (detail ? ' :: ' + detail : '')); console.log(`  [FAIL] ${name}${detail ? '  | ' + detail : ''}`); }
  return !!cond;
}
function section(t) { console.log('\n' + '-'.repeat(66) + '\n  ' + t + '\n' + '-'.repeat(66)); }
const note = (k, v) => { data[k] = v; };

const kill = (n) => { try { execFileSync('taskkill', ['/F', '/IM', n], { stdio: 'ignore', windowsHide: true }); } catch { /* */ } };
const ps = (c) => { try { return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', c], { encoding: 'utf8', windowsHide: true, timeout: 30000 }).trim(); } catch { return ''; } };

const electronExe = () => {
  const p = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  return fs.existsSync(p) ? p : 'electron';
};

(async () => {
  fs.mkdirSync(OUT, { recursive: true });

  const exeArg = process.argv.find((a) => a.startsWith('--exe='));
  const PACKAGED = !!exeArg;
  const EXE = exeArg ? exeArg.slice(6) : electronExe();
  /**
   * ⚠ **参数顺序不能错**：开发态是 `electron.exe <应用目录> --remote-debugging-port=N`，
   * 打包态是 `Starbase.exe --remote-debugging-port=N`（没有目录参数）。
   * 早期写成 `ARGS.slice(1)` 把应用目录切掉了，electron 会把
   * `--remote-debugging-port=...` 当成应用路径，直接打印 usage 退出。
   */
  const ARGS = exeArg
    ? [`--remote-debugging-port=${PORT}`]
    : [ROOT, `--remote-debugging-port=${PORT}`];
  const PROC_NAME = exeArg ? 'Starbase.exe' : 'electron.exe';

  section('① 启动' + (PACKAGED ? '成品 exe' : '开发态') + ' + 点播真实 02.mp4');
  kill('mpv.exe'); kill(PROC_NAME);
  await sleep(700);

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.STARBASE_HIDE_WINDOWS;
  delete env.STARBASE_OFFLINE;
  env.STARBASE_LOG = '1';

  const proc = spawn(EXE, ARGS, { env, stdio: ['ignore', 'pipe', 'pipe'], cwd: exeArg ? path.dirname(EXE) : ROOT });
  const appLog = [];
  proc.stdout?.on('data', (b) => appLog.push(b.toString()));
  proc.stderr?.on('data', (b) => appLog.push(b.toString()));
  let exited = null;
  proc.on('exit', (code) => { exited = code; });
  const done = () => { try { proc.kill(); } catch { /* */ } kill('mpv.exe'); kill(PROC_NAME); };
  process.on('exit', done);

  let targets = [];
  try { targets = await waitTargets(PORT, PACKAGED ? 120000 : 90000); }
  catch (e) {
    /**
     * 起不来最常见的两种原因，日志必须打出来：
     *   · 进程当场退出（exit 非 0）—— 单实例锁 / 缺依赖；
     *   · 端口被占（上一次的实例没退干净）。
     */
    ok('DevTools 端口可用', false, e.message + `  exit=${exited}`);
    console.log('--- 进程输出（最后 2000 字）---');
    console.log(appLog.join('').slice(-2000));
    done(); finish(); return;
  }
  const app = targets.find((t) => /app\/index\.html/.test(t.url));
  ok('主窗口渲染进程存在', !!app, app ? app.url : '(无)');
  if (!app) {
    console.log('--- 进程输出（最后 2000 字）---');
    console.log(appLog.join('').slice(-2000));
    done(); finish(); return;
  }

  const cli = await Cdp.connect(app.webSocketDebuggerUrl);
  await cli.send('Runtime.enable');
  await sleep(2600);

  /** 真实激活主窗（不 topmost —— topmost 会连带 owned 的 mpv 一起提上去，掩盖层级问题） */
  const mainHwnd = ps(`$p = Get-Process ${PACKAGED ? 'Starbase' : 'electron'} -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1; if ($p) { $_.MainWindowHandle } else { 0 }`);
  if (mainHwnd && mainHwnd !== '0') {
    ps(`Add-Type @'
using System;
using System.Runtime.InteropServices;
public class AF { [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h,int n); [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h); }
'@
$h=[IntPtr]${mainHwnd}; [AF]::ShowWindow($h,9)|Out-Null; [AF]::SetForegroundWindow($h)|Out-Null; 'ok'`);
    await sleep(1000);
  }
  note('mainHwnd', mainHwnd);

  await cli.eval(`(() => { const e = document.querySelector('[data-nav="quark"]'); if (e) e.click(); return !!e; })()`, true, 20000);
  await sleep(2600);
  await cli.eval(`(() => { const b = document.querySelector('[data-role="search-clear"]'); if (b) b.click(); return true; })()`, true, 15000).catch(() => false);
  await sleep(900);
  await cli.eval(`(() => { const r = document.querySelector('[data-crumb-fid="0"]'); if (r) { r.click(); return true; } return false; })()`, true, 15000).catch(() => false);
  await sleep(3000);

  const hasMp4 = () => cli.eval(`(() => /\\.mp4/i.test(document.body.innerText || ''))()`, true, 15000).catch(() => false);
  for (let d = 0; d < 4; d++) {
    let ready = false;
    for (let i = 0; i < 20; i++) { ready = await hasMp4(); if (ready) break; await sleep(800); }
    if (ready) break;
    const r = await cli.eval(`(() => { const x = document.querySelector('[data-fid][data-kind="dir"]'); if (!x) return false; x.click(); return true; })()`, true, 20000).catch(() => false);
    if (!r) break;
    await sleep(2800);
  }
  const clicked = await cli.eval(`(() => {
    const rows = Array.from(document.querySelectorAll('[data-fid]'));
    const row = rows.find((r) => /\\.mp4/i.test(r.textContent || '') && r.getAttribute('data-kind') !== 'dir');
    if (!row) return null;
    row.click(); return true;
  })()`, true, 25000).catch(() => null);
  ok('已真实点击网盘里的 .mp4', !!clicked);
  if (!clicked) { done(); finish(); return; }

  const pid = await (async () => {
    for (let i = 0; i < 30; i++) {
      const p = ps("(Get-Process mpv -ErrorAction SilentlyContinue | Select-Object -First 1).Id");
      if (p) return p;
      await sleep(400);
    }
    return '';
  })();
  ok('mpv.exe 已拉起', !!pid, 'pid=' + pid);

  /* ---------- ②③④ 桌面像素门禁（与 verify:real / verify:packaged 同一实现） ---------- */
  const pkgHwnd = mainHwndOf(PACKAGED ? 'Starbase' : 'electron');
  const gate = await runPixelGate({
    cli, outDir: OUT, mainHwnd: pkgHwnd && pkgHwnd !== '0' ? pkgHwnd : '',
    minTp: 12, step: 6, tag: 'verify-pixels',
  });
  for (const c of gate.checks) ok(c.name, c.cond, c.detail);
  for (const [k, v] of Object.entries(gate.data)) note(k, v);

  /* ---------- ⑤ 关播清洁 ---------- */
  section('⑤ 关播：mpv 进程清零');
  await cli.eval("window.star.invoke('mpv:stop')", true, 25000).catch(() => null);
  let left = 9;
  for (let i = 0; i < 30; i++) {
    left = Number(ps("@(Get-Process mpv -ErrorAction SilentlyContinue).Count") || '0');
    if (left === 0) break;
    await sleep(300);
  }
  ok('关播后 mpv.exe 干净退出', left === 0, `剩余 ${left}`);

  try { cli.close(); } catch { /* */ }
  done();
  finish();

  function finish() {
    fs.writeFileSync(path.join(OUT, 'measurements.json'), JSON.stringify(data, null, 2), 'utf8');
    console.log('\n' + '═'.repeat(66));
    console.log(`  结果：${pass} 通过 / ${fail} 失败`);
    if (failures.length) { console.log('  失败项：'); for (const f of failures) console.log('   · ' + f); }
    console.log('═'.repeat(66));
    process.exit(fail === 0 ? 0 : 1);
  }
})();
