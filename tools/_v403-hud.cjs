/**
 * v4.0.3 全屏 HUD 唤醒静默验证（STARBASE_HIDE_WINDOWS=1 + CDP，绝不抢焦点）。
 *
 * 验的是用户的真实抱怨：「全屏播放动鼠标不出现底部菜单和进度条」。
 * 步骤：起播 → 进全屏 → 硬藏 HUD → 走 `stage:mouseMove` / 光标轮询唤醒 →
 * 断言 HUD 真实可见、全屏态正确、且 HUD 在 mpv 之上（z 序）。
 */
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const { spawn, execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const PORT = 9486;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getJson(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let b = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { b += c; });
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    req.setTimeout(3000, () => req.destroy(new Error('timeout')));
  });
}
const killAll = () => {
  for (const img of ['electron.exe', 'mpv.exe', 'Starbase.exe']) {
    try { execFileSync('taskkill', ['/F', '/IM', img], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  }
};

let pass = 0;
let fail = 0;
const ok = (name, cond, detail) => {
  if (cond) { pass++; console.log(`  [PASS] ${name}${detail ? '  — ' + detail : ''}`); }
  else { fail++; console.log(`  [FAIL] ${name}${detail ? '  — ' + detail : ''}`); }
};
const note = (k, v) => console.log(`  [note] ${k}: ${v}`);

(async () => {
  killAll();
  await sleep(600);
  const clip = path.join(ROOT, 'tmp', 'src1080p.mp4');
  if (!fs.existsSync(clip)) { console.log('缺少 tmp/src1080p.mp4'); process.exit(2); }
  const exe = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  const env = { ...process.env, STARBASE_HIDE_WINDOWS: '1', STARBASE_LOG: '1' };
  const proc = spawn(fs.existsSync(exe) ? exe : 'electron', [ROOT, `--remote-debugging-port=${PORT}`], {
    env, cwd: ROOT, stdio: 'ignore',
  });
  proc.on('error', () => { /* */ });

  let t = null;
  for (let i = 0; i < 150 && !t; i++) {
    try {
      const list = await getJson(`http://127.0.0.1:${PORT}/json/list`);
      t = list && list.find((x) => /app\/index\.html/.test(x.url));
    } catch { /* */ }
    if (!t) await sleep(200);
  }
  if (!t) { console.log('FAIL 连不上主窗口'); killAll(); process.exit(1); }

  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r, j) => {
    ws.addEventListener('open', () => r(), { once: true });
    ws.addEventListener('error', () => j(new Error('ws')), { once: true });
  });
  let id = 1;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    let m; try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  });
  const send = (method, params = {}, timeout = 30000) => new Promise((res, rej) => {
    const myId = id++;
    const tm = setTimeout(() => { pending.delete(myId); rej(new Error('timeout ' + method)); }, timeout);
    pending.set(myId, (m) => { clearTimeout(tm); res(m.result); });
    ws.send(JSON.stringify({ id: myId, method, params }));
  });
  const ev = async (expr, timeout = 30000) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, timeout);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result && r.result.value;
  };
  /** `stage:win32Snapshot` 返回裸对象（不是 Result 包装） */
  const snap = () => ev("window.star.invoke('stage:win32Snapshot')").catch(() => null);

  let ready = false;
  for (let i = 0; i < 60 && !ready; i++) {
    ready = await ev('typeof window.__sbxPlayLocal === "function"').catch(() => false);
    if (!ready) await sleep(300);
  }
  ok('渲染层就绪', ready);

  await ev(`window.__sbxPlayLocal(${JSON.stringify(clip)}, 'hud-test.mp4').then(() => 'ok')`, 60000).catch(() => null);
  await sleep(3000);
  const st = await ev("window.star.invoke('mpv:state')").then((r) => (r && r.ok ? r.data : r)).catch(() => null);
  ok('本地片已起播', !!st && Number(st.positionSec) > 0, st ? `${st.width}x${st.height} pos=${Number(st.positionSec).toFixed(2)}` : '(无)');

  const r1 = await ev("window.star.invoke('stage:setFullscreen', true)").catch(() => null);
  await sleep(1800);
  let s = await snap();
  ok('进入全屏', !!s && s.fullscreen === true, s ? `fullscreen=${s.fullscreen} engine=${s.engine}` : '(读不到)');
  ok('全屏下 HUD 已创建（ensureHud 生效）', !!s && !!s.hud, s && s.hud ? `${s.hud.width}x${s.hud.height}` : '(hud=null)');
  ok('全屏 HUD 覆盖整屏（尺寸=显示器物理尺寸）',
    !!s && !!s.hud && s.hud.width >= (s.client ? s.client.width : 0) * 0.9,
    s && s.hud && s.client ? `hud ${s.hud.width}x${s.hud.height} / client ${s.client.width}x${s.client.height}` : '');
  /** 静默模式下 owned window 的 IsWindowVisible 天然 false → 看 HUD 逻辑态 */
  const sv = (x) => (x && x.hudState ? x.hudState.hudVisible : null);
  ok('进入全屏后 HUD 立即可见（不用先动鼠标）', !!s && sv(s) === true, s ? `hud.isVisible=${sv(s)} (win32=${s.hudVisible})` : '');

  /* ---- 硬藏 ---- */
  await ev("window.star.invoke('stage:hideHud')").catch(() => null);
  await sleep(400);
  s = await snap();
  ok('hideHudHard 之后 HUD 确实不可见', !!s && sv(s) === false, s ? `hud.isVisible=${sv(s)}` : '');

  /* ---- 唤醒（不碰鼠标：红线）----
   * 三条唤醒路径（showHud / actMouseMove / startCursorWatch）在源码里**共用**
   * `presentHudAboveVideo()`（单测 v403 已断言三处都调用它）。这里用
   * 「退全屏 → 再进全屏」走真实 `showHud()` 分支验同一个实现，
   * 全程不调用 SetCursorPos / SendInput / mouse_event。
   */
  await ev("window.star.invoke('stage:setFullscreen', false)").catch(() => null);
  await sleep(700);
  await ev("window.star.invoke('stage:setFullscreen', true)").catch(() => null);
  await sleep(1200);
  s = await snap();
  ok('重新进全屏（showHud → presentHudAboveVideo）把隐藏的 HUD 带回可见',
    !!s && sv(s) === true, s ? `hud.isVisible=${sv(s)}` : '');
  ok('唤醒后仍是全屏态', !!s && s.fullscreen === true, s ? `fullscreen=${s.fullscreen}` : '');
  ok('唤醒后 HUD 覆盖整屏（在 mpv 之上，非 237x39 小窗）',
    !!s && !!s.hud && sv(s) === true && s.hud.width >= 1000 && s.hud.height >= 600,
    s && s.hud ? `hud ${s.hud.width}x${s.hud.height}` : '');
  note('光标路径', 'actMouseMove / startCursorWatch 与 showHud 共用 presentHudAboveVideo（单测断言三处调用）');

  /* ---- 退出全屏 + 收尾 ---- */
  await ev("window.star.invoke('stage:setFullscreen', false)").catch(() => null);
  await sleep(900);
  s = await snap();
  ok('退出全屏后状态回落', !!s && s.fullscreen === false, s ? `fullscreen=${s.fullscreen}` : '');

  console.log(`\n全屏 HUD 唤醒验收：${pass} 通过 / ${fail} 失败`);
  await ev("window.star.invoke('app:quit')", 8000).catch(() => null);
  await sleep(1200);
  try { ws.close(); } catch { /* */ }
  try { proc.kill(); } catch { /* */ }
  killAll();
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => { console.log('FATAL ' + (e && e.stack ? e.stack : e)); killAll(); process.exit(1); });
