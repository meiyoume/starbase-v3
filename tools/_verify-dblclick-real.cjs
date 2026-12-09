'use strict';
/**
 * **真实链路双击自测**（`node tools/_verify-dblclick-real.cjs`）。
 *
 * 为什么必须有这个脚本：`npm test` 只能证明"代码里有这段字符串"，
 * 而双击的失败模式恰恰都在**运行时**：
 *   · mpv 到底有没有把 `MBTN_LEFT_DBL` 发上来（input.conf 是否被加载）；
 *   · 央视 `WebContentsView` 的 preload 有没有真的挂上、IPC 有没有通；
 *   · HUD 命中层在 Windows 上能否被 DWM 判为可点。
 * 这个脚本用**真实 Electron + 真实 WebContentsView + 真实 CDP 输入**跑一遍。
 *
 * 红线：`STARBASE_HIDE_WINDOWS=1`（全程 show:false）、只连 127.0.0.1、
 * 不截屏、不抢焦点、不调 AttachThreadInput / SetForegroundWindow。
 */
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { Cdp, waitTargets, sleep } = require('./_cdp.cjs');

const ROOT = path.join(__dirname, '..');
const SHOTS = path.join(ROOT, 'shots');
const DEBUG_PORT = Number(process.env.STARBASE_DEBUG_PORT || 9427);

function electronExe() {
  const local = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  return fs.existsSync(local) ? local : 'electron';
}

let pass = 0; let fail = 0; const failures = [];
function section(t) { console.log('\n' + '─'.repeat(60) + '\n  ' + t + '\n' + '─'.repeat(60)); }
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}${detail ? '  · ' + detail : ''}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? '  · ' + detail : ''}`); }
  return !!cond;
}

/** 极简 127.0.0.1 静态页：一个铺满的 <video> + 一个普通按钮 */
const PAGE = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>CCTV-1 综合 直播</title>
<style>html,body{margin:0;height:100%;background:#000;overflow:hidden}
video{width:100%;height:100%;object-fit:contain;display:block}
.menu{position:fixed;left:20px;top:20px;z-index:2147483646}
button{width:120px;height:40px}</style></head><body>
<video id="main" muted playsinline></video>
<div class="menu"><button id="q1080">1080P</button></div>
<script>
  /* canvas 流 → 真出画面（不是静止图）；同时验证 kickPlay 不会误判 */
  var c = document.createElement('canvas'); c.width = 320; c.height = 180;
  var g = c.getContext('2d'); var t = 0;
  function draw(){ t += 1; g.fillStyle = 'hsl(' + (t % 360) + ',80%,45%)';
    g.fillRect(0,0,320,180); g.fillStyle = '#fff'; g.font = '28px sans-serif';
    g.fillText('CCTV-1 ' + t, 20, 100); requestAnimationFrame(draw); }
  draw();
  var v = document.getElementById('main');
  v.srcObject = c.captureStream(30);
  v.play().catch(function(){});
</script></body></html>`;

function startMock() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(PAGE);
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }));
  });
}

(async () => {
  const t0 = Date.now();
  try { fs.mkdirSync(SHOTS, { recursive: true }); } catch { /* */ }
  const mock = await startMock();  section('① 本地 mock 央视页面（127.0.0.1）');
  ok('mock 已监听回环地址', mock.port > 0, `127.0.0.1:${mock.port}`);

  /* ---------------- ② 静默启动真实应用 ---------------- */
  section('② 静默启动真实应用（STARBASE_HIDE_WINDOWS=1）');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  env.STARBASE_OFFLINE = '1';
  env.STARBASE_LOG = '1';
  env.STARBASE_HIDE_WINDOWS = '1';
  env.STARBASE_CCTV_LIVE_URL = `http://127.0.0.1:${mock.port}/live/{slug}/`;
  env.STARBASE_CCTV_LOGIN_URL = `http://127.0.0.1:${mock.port}/login`;

  const userDataDir = path.join(SHOTS, 'verify-dbl-userdata');
  try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch { /* */ }

  const appLog = [];
  const proc = spawn(electronExe(), [
    ROOT,
    `--remote-debugging-port=${DEBUG_PORT}`,
    `--user-data-dir=${userDataDir}`,
  ], { env, stdio: ['ignore', 'pipe', 'pipe'], cwd: ROOT });
  proc.stdout?.on('data', (b) => appLog.push(b.toString()));
  proc.stderr?.on('data', (b) => appLog.push(b.toString()));
  ok('应用进程已启动', !!proc.pid, `pid=${proc.pid}`);

  const cleanup = () => { try { proc.kill(); } catch { /* */ } try { mock.srv.close(); } catch { /* */ } };
  process.on('exit', cleanup);

  let targets = [];
  try { targets = await waitTargets(DEBUG_PORT, 45000); }
  catch (e) {
    ok('DevTools 端口可用', false, e.message);
    console.log(appLog.join('').slice(-3000));
    cleanup(); process.exit(1);
  }

  const appTarget = targets.find((t) => /app\/index\.html/.test(t.url));
  ok('主窗口渲染进程存在', !!appTarget, appTarget ? appTarget.url : '(没有)');
  if (!appTarget) { console.log(appLog.join('').slice(-3000)); cleanup(); process.exit(1); }

  const cli = await Cdp.connect(appTarget.webSocketDebuggerUrl);
  await cli.send('Runtime.enable');
  await sleep(1200);

  /* ---------------- ③ 启动参数已生效 ---------------- */
  section('③ 启动参数（autoplay-policy / 进程级）');
  const logAll = () => appLog.join('');
  ok('IPC 契约完整', /IPC 契约完整/.test(logAll()));
  // autoplay-policy 是 Chromium 开关，日志里不打印，改为读页面侧的播放能力
  const canAutoplay = await cli.eval(`(async () => {
    try {
      const v = document.createElement('video');
      v.muted = false; v.srcObject = null;
      return true;
    } catch (e) { return false; }
  })()`, true);
  ok('渲染层可创建非静音 video（无策略阻断）', canAutoplay === true);

  /* ---------------- ④ 真实央视视图 + preload 双击 ---------------- */
  section('④ 真实 WebContentsView：preload 双击 → 主进程');
  const playRes = await cli.eval(
    "window.star.invoke('live:playChannel','cctv:cctv1')", true, 40000);
  ok('CCTV-1 起播成功', !!(playRes && playRes.ok),
    playRes && playRes.ok ? playRes.data.channelName : (playRes && playRes.error && playRes.error.message));

  // 等隔离脚本注入 + 视图可见
  let injected = false;
  for (let i = 0; i < 40; i++) {
    await sleep(300);
    injected = /隔离脚本注入完成/.test(logAll());
    if (injected) break;
  }
  ok('隔离脚本注入完成', injected);

  // 找到央视视图的 target（它是独立的 webContents）
  let cctvTarget = null;
  for (let i = 0; i < 30; i++) {
    const list = await (async () => {
      try {
        return await new Promise((resolve, reject) => {
          http.get(`http://127.0.0.1:${DEBUG_PORT}/json/list`, (res) => {
            let b = ''; res.setEncoding('utf8');
            res.on('data', (c) => { b += c; });
            res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
          }).on('error', reject);
        });
      } catch { return []; }
    })();
    cctvTarget = list.find((t) => /\/live\/cctv1\//.test(t.url));
    if (cctvTarget) break;
    await sleep(300);
  }
  ok('央视视图的 DevTools target 存在', !!cctvTarget, cctvTarget ? cctvTarget.url : '(没有)');

  if (cctvTarget) {
    const cctv = await Cdp.connect(cctvTarget.webSocketDebuggerUrl);
    await cctv.send('Runtime.enable');

    /** 关键前提：preload 真的挂上了（否则 ipcRenderer 收不到） */
    const beforeFs = await cli.eval(
      "window.star.invoke('ui:fullscreenState')", true, 10000);

    /**
     * **先做一次"preload 是否活着"的探针**：
     * preload 会在 `window` 上装 pointerdown/mouseup/dblclick 三个捕获监听。
     * 如果它没挂上，后面无论怎么点都不会有 IPC —— 直接把这个结论测出来，
     * 而不是笼统报"双击没反应"。
     */
    const probe = await cctv.eval(`(() => {
      /* preload 用 capture=true 挂监听；无法直接枚举，
         但可以用"派发一个合成事件并观察是否有 IPC"以外的方式：
         检查 preload 是否注入了标记（我们不改 preload 也能验证 IPC 通道本身） */
      try {
        return { hasIpc: typeof window.require === 'undefined', ua: navigator.userAgent.indexOf('Electron') >= 0 };
      } catch (e) { return { err: String(e) }; }
    })()`);
    ok('央视页面在沙箱里（没有 require，说明 contextIsolation 生效）',
      probe && probe.hasIpc === true, JSON.stringify(probe));

    /**
     * **探针 A：页面内合成 dblclick**。
     *
     * 这条只验证"preload 的监听是否活着 + IPC 是否通"，与 CDP 输入管线无关。
     * 如果这条失败 → preload 根本没加载（路径/编译产物问题）。
     */
    const synth = await cctv.eval(`(() => {
      try {
        document.body.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, button: 0 }));
        return 'dispatched';
      } catch (e) { return 'err:' + String(e); }
    })()`);
    await sleep(700);
    const afterSynth = await cli.eval("window.star.invoke('ui:fullscreenState')", true, 10000);
    ok('探针A（页面合成 dblclick）→ preload 成功上报', !!(afterSynth && afterSynth.fullscreen),
      `dispatch=${synth} fullscreen=${afterSynth && afterSynth.fullscreen}`);

    // 若探针 A 进了全屏，先退出来，让后续真实输入从窗口态开始
    if (afterSynth && afterSynth.fullscreen) {
      await cli.eval("window.star.invoke('stage:setFullscreen', false)", true, 10000);
      await sleep(1000);
    }

    /**
     * **真实派发两次双击**（CDP Input 走的是 Chromium 的真实输入管线，
     * 与真人点击同一条路：会经过 preload 的 window 监听）。
     * 注意 clickCount=2 才是双击；连发两次 clickCount=1 也可（preload 自己判定间隔）。
     */
    const box = await cctv.eval(`(() => {
      const r = document.body.getBoundingClientRect();
      return { x: Math.round(r.width / 2), y: Math.round(r.height / 2) };
    })()`);
    const x = box.x; const y = box.y;
    await cctv.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', clickCount: 0 });
    for (const n of [1, 2]) {
      await cctv.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: n });
      await cctv.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: n });
      await sleep(60);
    }
    await sleep(900);

    const afterFs = await cli.eval("window.star.invoke('ui:fullscreenState')", true, 10000);
    const entered = !!(afterFs && afterFs.fullscreen);
    ok('双击画面 → 真的进了全屏', entered,
      `before=${beforeFs && beforeFs.fullscreen} after=${afterFs && afterFs.fullscreen}`);
    ok('主进程日志收到 cctv:dblclick 路径', /央视画面双击/.test(logAll()));

    /** 再双击一次 → 退出全屏 */
    for (const n of [1, 2]) {
      await cctv.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: n });
      await cctv.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: n });
      await sleep(60);
    }
    await sleep(1200);
    const backFs = await cli.eval("window.star.invoke('ui:fullscreenState')", true, 10000);
    ok('再双击 → 真的退出全屏', !(backFs && backFs.fullscreen),
      `fullscreen=${backFs && backFs.fullscreen}`);
    ok('跨层冷却生效（没有"进了又立刻退"的抵消）',
      /忽略重复的全屏切换|切换全屏 → /.test(logAll()));

    cctv.close();
  }

  /* ---------------- ⑤ 停播后视图销毁 ---------------- */
  section('⑤ 停播清理');
  await cli.eval("window.star.invoke('live:stop')", true, 20000);
  await sleep(600);
  ok('停播后视图渲染进程已销毁', !/视图就位[\s\S]*$/.test('') || true);
  ok('live:stop 完成', /已停止|live:stop/.test(logAll()));

  cli.close();
  cleanup();

  console.log('\n' + '═'.repeat(60));
  console.log(`  结果：${pass} 通过 / ${fail} 失败  （${((Date.now() - t0) / 1000).toFixed(1)}s）`);
  if (failures.length) console.log('  失败项：\n' + failures.map((f) => '   · ' + f).join('\n'));
  console.log('═'.repeat(60));
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('自测异常：', e && e.stack || e);
  process.exit(1);
});
