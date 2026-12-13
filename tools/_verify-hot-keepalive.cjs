'use strict';
/**
 * **热保活专门验证**（v4.1.0，静默）。
 *
 *   node tools/_verify-hot-keepalive.cjs
 *
 * 只验一件事：`mpv:stop` 之后 **mpv.exe 进程必须还在**（窗口无），
 * 且第二次起播走的是**同一个进程**（pid 不变 → 证明真的复用了热进程）。
 * 全程 `STARBASE_HIDE_WINDOWS=1` + CDP，不抢焦点。
 */
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const { spawn, execFileSync, spawnSync } = require('node:child_process');
const { Cdp } = require('./_cdp.cjs');

const ROOT = path.join(__dirname, '..');
const PORT = 9575;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CLIP = path.join(ROOT, 'tmp', 'src1080p.mp4');

const getJson = (u) => new Promise((res, rej) => {
  const r = http.get(u, (s) => { let b = ''; s.setEncoding('utf8'); s.on('data', (c) => b += c); s.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); });
  r.on('error', rej); r.setTimeout(3000, () => r.destroy(new Error('t')));
});
const killAll = () => { for (const i of ['electron.exe', 'mpv.exe', 'Starbase.exe']) { try { spawnSync('taskkill', ['/F', '/IM', i], { stdio: 'ignore', windowsHide: true }); } catch { /* */ } } };

/** mpv.exe 进程 pid 列表 */
function mpvPids() {
  try {
    const out = execFileSync('tasklist', ['/nh', '/fo', 'csv'], { encoding: 'utf8', windowsHide: true });
    const pids = [];
    for (const line of out.split(/\r?\n/)) {
      const t = line.trim();
      if (!/^"mpv\.exe"/i.test(t)) continue;
      const cols = t.split('","').map((c) => c.replace(/^"|"$/g, ''));
      const pid = Number(cols[1]);
      if (Number.isFinite(pid)) pids.push(pid);
    }
    return pids;
  } catch { return []; }
}
function fgSnapshot() {
  try {
    const ps = spawnSync('powershell', ['-NoProfile', '-Command',
      "Add-Type -Namespace W -Name U -MemberDefinition '[DllImport(\"user32.dll\")] public static extern System.IntPtr GetForegroundWindow(); [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(System.IntPtr h, out uint p);'; [uint32]$p=0; [void][W.U]::GetWindowThreadProcessId([W.U]::GetForegroundWindow(),[ref]$p); $p"],
      { encoding: 'utf8', windowsHide: true, timeout: 8000 });
    return Number(String(ps.stdout || '').trim()) || -1;
  } catch { return -1; }
}

(async () => {
  if (!fs.existsSync(CLIP)) { console.log('缺测试片 ' + CLIP); process.exit(1); }
  killAll(); await sleep(800);
  const baseFg = fgSnapshot();
  let steals = 0;
  const fgTimer = setInterval(() => { if (fgSnapshot() !== baseFg) steals++; }, 700);
  fgTimer.unref?.();

  const exe = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  const proc = spawn(fs.existsSync(exe) ? exe : 'electron',
    [ROOT, `--remote-debugging-port=${PORT}`],
    { env: { ...process.env, STARBASE_HIDE_WINDOWS: '1', STARBASE_LOG: '1' }, cwd: ROOT, stdio: 'ignore', windowsHide: true });
  proc.on('error', () => { /* */ });

  let main = null;
  for (let i = 0; i < 150 && !main; i++) {
    try { const l = await getJson(`http://127.0.0.1:${PORT}/json/list`); main = l.find((x) => /app\/index\.html/.test(x.url)); } catch { /* */ }
    if (!main) await sleep(200);
  }
  if (!main) { console.log('FAIL 连不上主窗口'); killAll(); process.exit(1); }
  const cli = await Cdp.connect(main.webSocketDebuggerUrl);
  for (let i = 0; i < 80; i++) { if (await cli.eval('typeof window.star!=="undefined" && !!window.star.invoke').catch(() => false)) break; await sleep(250); }

  const results = [];
  const ok = (label, pass, detail = '') => {
    results.push({ label, pass, detail });
    console.log(`  [${pass ? 'PASS' : 'FAIL'}] ${label}${detail ? ' — ' + detail : ''}`);
  };
  console.log('=== 第一次起播（冷启动） ===');
  ok('起播前无 mpv.exe', mpvPids().length === 0, `${mpvPids().length} 个`);
  const t0 = Date.now();
  await cli.eval(`window.__sbxPlayLocal(${JSON.stringify(CLIP)}, 'hot-1.mp4')`, true, 60000).catch((e) => String(e && e.message));
  /** 与热启动同口径：只计"到出画"的耗时 */
  let coldReadyMs = -1;
  for (let i = 0; i < 150; i++) {
    const s = await cli.eval("window.star.invoke('mpv:state')", true, 8000).catch(() => null);
    if (s && s.playing === true && Number(s.positionSec) > 0.05) { coldReadyMs = Date.now() - t0; break; }
    await sleep(100);
  }
  const coldMs = Date.now() - t0;
  await sleep(1200);
  const pids1 = mpvPids();
  ok('起播后 mpv.exe 已启动', pids1.length === 1, `${pids1.length} 个 · 冷启动出画 ${coldReadyMs}ms（整链 ${coldMs}ms）`);
  const st1 = await cli.eval("window.star.invoke('mpv:state')", true, 15000).catch(() => null);
  ok('画面在推进', !!st1 && st1.playing === true && Number(st1.positionSec) > 0,
    st1 ? `pos=${Number(st1.positionSec).toFixed(2)}s → ${st1.width}x${st1.height}` : 'state=null');
  const pid1 = pids1[0] ?? -1;

  console.log('=== mpv:stop（热待命） ===');
  const t1 = Date.now();
  await cli.eval("window.star.invoke('mpv:stop')", true, 20000).catch(() => null);
  const ipcRoundtripMs = Date.now() - t1;
  /**
   * ⚠ **不能拿这个耗时当产品指标。**
   *
   * `cli.eval` 是 CDP `Runtime.evaluate` + `awaitPromise`：一次调用要跨
   * DevTools 协议 → `contextBridge`（冻结代理）→ 主进程 → 再原路返回，
   * 实测 400~600ms 起步（跟 mpv 毫无关系）。
   * 真正的 `mpv:stop` 耗时由主进程自己打点（`mpv:stop 完成 Xms`），
   * 从 runtime.log 里读那一行才是产品口径。
   */
  const stopLog = (() => {
    try {
      const p = path.join(process.env.APPDATA || '', 'starbase-v3', 'logs', 'runtime.log');
      const txt = fs.readFileSync(p, 'utf8');
      const m = [...txt.matchAll(/mpv:stop 完成 (\d+)ms（隐窗 (\d+)ms）/g)].pop();
      return m ? { total: Number(m[1]), hide: Number(m[2]) } : null;
    } catch { return null; }
  })();
  ok('**主进程 mpv:stop 耗时 < 50ms**（0ms 丝滑的真实口径）',
    !!stopLog && stopLog.total < 50,
    stopLog ? `${stopLog.total}ms（隐窗 ${stopLog.hide}ms）· CDP 往返 ${ipcRoundtripMs}ms 不计` : '读不到打点');
  const stopMs = stopLog ? stopLog.total : ipcRoundtripMs;
  await sleep(1200);
  const pidsAfterStop = mpvPids();
  ok('**停播后 mpv.exe 仍在（热待命）**', pidsAfterStop.length === 1 && pidsAfterStop[0] === pid1,
    `${pidsAfterStop.length} 个 · pid=${pidsAfterStop[0] ?? '-'}（原 ${pid1}）`);
  const st2 = await cli.eval("window.star.invoke('mpv:state')", true, 15000).catch(() => null);
  ok('播放态已清空', !st2 || st2.playing !== true, st2 ? `playing=${st2.playing}` : 'state=null');

  console.log('=== 第二次起播（应复用同一进程） ===');
  const t2 = Date.now();
  await cli.eval(`window.__sbxPlayLocal(${JSON.stringify(CLIP)}, 'hot-2.mp4')`, true, 60000).catch(() => null);
  /**
   * ⚠ **只计"到出画为止"的时间，不计 `playLocal` 的整条链路。**
   *
   * `__sbxPlayLocal` 里面还有：建本地流代理会话、探测文件尺寸、
   * 组 fx 链、写 startupProps……这些**冷热启动都一样**。
   * 热保活省的是 mpv 自己那一段（进程拉起 + Vulkan 初始化 + 首帧解码），
   * 所以要比的是"从发 load 到 state.playing / positionSec 推进"的耗时。
   */
  let warmReadyMs = -1;
  for (let i = 0; i < 100; i++) {
    const s = await cli.eval("window.star.invoke('mpv:state')", true, 8000).catch(() => null);
    if (s && s.playing === true && Number(s.positionSec) > 0.05) { warmReadyMs = Date.now() - t2; break; }
    await sleep(100);
  }
  const warmMs = Date.now() - t2;
  await sleep(1200);
  const pids2 = mpvPids();
  ok('**复用同一个 mpv.exe 进程**', pids2.length === 1 && pids2[0] === pid1,
    `${pids2.length} 个 · pid=${pids2[0] ?? '-'}（原 ${pid1}）`);
  ok('二次起播已出画', warmReadyMs > 0, warmReadyMs > 0 ? `出画 ${warmReadyMs}ms（整链 ${warmMs}ms）` : '超时未出画');
  ok('**热启动出画比冷启动快**（同口径：到出画为止）',
    coldReadyMs > 0 && warmReadyMs > 0 && warmReadyMs < coldReadyMs,
    `热 ${warmReadyMs}ms vs 冷 ${coldReadyMs}ms（节省 ${coldReadyMs - warmReadyMs}ms）`);
  const st3 = await cli.eval("window.star.invoke('mpv:state')", true, 15000).catch(() => null);
  ok('画面在推进', !!st3 && st3.playing === true && Number(st3.positionSec) > 0,
    st3 ? `pos=${Number(st3.positionSec).toFixed(2)}s` : 'state=null');

  console.log('=== 退出后真归零 ===');
  await cli.eval("window.star.invoke('app:quit')", true, 15000).catch(() => null);
  await sleep(2500);
  const pidsAfterQuit = mpvPids();
  ok('**关软件后 mpv.exe 归零**（热进程不残留）', pidsAfterQuit.length === 0, `${pidsAfterQuit.length} 个`);

  clearInterval(fgTimer);
  await sleep(400);
  ok('抢前台次数 = 0', steals === 0, `${steals} 次`);

  try { cli.close(); } catch { /* */ }
  try { proc.kill(); } catch { /* */ }
  killAll();

  const fails = results.filter((r) => !r.pass);
  console.log(`\n${results.length - fails.length}/${results.length} 通过${fails.length ? '（' + fails.length + ' 失败）' : ''}`);
  const out = path.join(ROOT, 'tmp', 'hot-keepalive', `result-${Date.now()}.json`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify({ coldReadyMs, warmReadyMs, coldMs, warmMs, stopMs, pid1, steals, results }, null, 2), 'utf8');
  console.log('报告：' + out);
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.log('FATAL ' + (e && e.stack ? e.stack : e)); killAll(); process.exit(1); });
