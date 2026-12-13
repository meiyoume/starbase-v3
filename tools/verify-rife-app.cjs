/**
 * RIFE 应用内实测（v4.0.1 · 静默：零抢焦点 / 零动鼠标 / 零弹窗）。
 *
 *  ① 静默启动 + 本地 4K 起播
 *  ② 强制 `engine=rife` + `fps60` → 读 fx:fps 的真实输出帧率与丢帧
 *  ③ 再切 `cinema2x` → 应落到 48fps
 *  ④ 退出，零残留
 */
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const { spawn, execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const PORT = 9471;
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
    req.setTimeout(4000, () => req.destroy(new Error('timeout')));
  });
}
function countMpv() {
  try {
    const out = execFileSync('tasklist', ['/nh', '/fo', 'csv', '/FI', 'IMAGENAME eq mpv.exe'], {
      encoding: 'utf8', windowsHide: true, timeout: 3000,
    });
    return out.split(/\r?\n/).filter((l) => /^"mpv\.exe"/i.test(l)).length;
  } catch { return 0; }
}

(async () => {
  const results = [];
  const data = {};
  const ok = (label, pass, detail) => {
    results.push({ label, pass, detail: detail ?? '' });
    console.log(`  [${pass ? 'PASS' : 'FAIL'}] ${label}${detail ? ' — ' + detail : ''}`);
  };
  const cleanup = () => {
    for (const img of ['electron.exe', 'mpv.exe', 'Starbase.exe']) {
      try { execFileSync('taskkill', ['/F', '/IM', img], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
    }
  };

  cleanup();
  await sleep(800);

  const src = path.join(ROOT, 'tmp', 'src4k.mp4');
  if (!fs.existsSync(src)) { console.log('缺少 tmp/src4k.mp4'); process.exit(2); }
  const exeOverride = process.env.V400_EXE || '';
  const exe = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');

  const proc = exeOverride
    ? spawn(exeOverride, [`--remote-debugging-port=${PORT}`], {
      env: { ...process.env, STARBASE_HIDE_WINDOWS: '1', STARBASE_LOG: '1' },
      cwd: path.dirname(exeOverride), stdio: 'ignore',
    })
    : spawn(fs.existsSync(exe) ? exe : 'electron', [ROOT, `--remote-debugging-port=${PORT}`], {
      env: { ...process.env, STARBASE_HIDE_WINDOWS: '1', STARBASE_LOG: '1' },
      cwd: ROOT, stdio: 'ignore',
    });
  proc.on('error', () => { /* */ });

  let list = null;
  let t = null;
  for (let i = 0; i < 150 && !t; i++) {
    try { list = await getJson(`http://127.0.0.1:${PORT}/json/list`); } catch { list = null; }
    t = list && list.find((x) => /app\/index\.html/.test(x.url));
    if (!t) await sleep(800);
  }
  if (!list) { console.log('FAIL 端口起不来'); cleanup(); process.exit(1); }
  if (!t) { console.log('FAIL 无主窗口'); cleanup(); process.exit(1); }

  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r, j) => {
    ws.addEventListener('open', () => r(), { once: true });
    ws.addEventListener('error', () => j(new Error('ws')), { once: true });
  });
  let id = 1;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    let m;
    try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  });
  const send = (method, params = {}, timeout = 60000) => new Promise((res, rej) => {
    const myId = id++;
    const tm = setTimeout(() => { pending.delete(myId); rej(new Error('timeout ' + method)); }, timeout);
    pending.set(myId, (m) => { clearTimeout(tm); res(m.result); });
    ws.send(JSON.stringify({ id: myId, method, params }));
  });
  const ev = async (expr, timeout = 60000) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true, userGesture: true }, timeout);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result && r.result.value;
  };

  const hw = await ev("window.star.invoke('fx:hardware')").then((r) => (r && r.ok ? r.data : r)).catch(() => null);
  ok('fx:hardware 报告有 RIFE 运行时', !!(hw && Array.isArray(hw.availableEngines) && hw.availableEngines.includes('rife')),
    `tier=${hw && hw.tier} gpu=${hw && hw.gpuName} engines=${hw ? JSON.stringify(hw.availableEngines) : '?'}`);

  let ready = false;
  for (let i = 0; i < 40 && !ready; i++) {
    ready = await ev('typeof window.__sbxPlayLocal === "function"').catch(() => false);
    if (!ready) await sleep(500);
  }
  ok('渲染层就绪', ready);
  await ev(`window.__sbxPlayLocal(${JSON.stringify(src)}, 'rife4k.mp4').then(() => 'ok')`, 60000).catch(() => null);
  await sleep(6000);
  const st = await ev("window.star.invoke('mpv:state')").then((r) => (r && r.ok ? r.data : r)).catch(() => null);
  ok('4K 起播并出画', !!(st && st.width >= 2560), JSON.stringify({ w: st && st.width, h: st && st.height }));

  const probe = async (label, patch, expectFps) => {
    await ev(`window.star.invoke('fx:set', ${JSON.stringify(patch)})`, 40000).catch(() => null);
    /**
     * `estimated-vf-fps` 是**滑动平均**：RIFE 起手要加载模型 + 编译 shader，
     * 头十几秒会把均值拖到 30 以下。这里每 3 秒采样一次，最多 42 秒，
     * 取"最后两次都稳定"的值，同时把爬升曲线记进报告。
     */
    const series = [];
    let fps = null; let props = null; let vf = null;
    const cfgPath = path.join(process.env.APPDATA || '', 'starbase-v3', 'mpv', 'rife-config.json');
    const readCfg = () => { try { return fs.readFileSync(cfgPath, 'utf8'); } catch { return ''; } };
    const cfgNow = readCfg();
    const env = await ev("window.star.invoke('mpv:diagProps', ['display-fps','video-sync','hwdec','gpu-api','container-fps'])")
      .then((r) => (r && r.ok ? r.data : r)).catch(() => null);
    for (let i = 0; i < 14; i++) {
      await sleep(3000);
      fps = await ev("window.star.invoke('fx:fps')").then((r) => (r && r.ok ? r.data : r)).catch(() => null);
      const v = Number(fps && fps.outputFps);
      series.push(`${Number.isFinite(v) ? v.toFixed(1) : 0}[cfg:${readCfg()}]`);
      props = await ev("window.star.invoke('mpv:diagProps', ['estimated-vf-fps','container-fps','frame-drop-count'])")
        .then((r) => (r && r.ok ? r.data : r)).catch(() => null);
      vf = await ev("window.star.invoke('mpv:diagProps', ['vf'])").then((r) => (r && r.ok ? r.data : r)).catch(() => null);
      if (series.length >= 3) {
        const [a, b] = [series[series.length - 2], series[series.length - 1]].map((s) => Number(String(s).split('[')[0]));
        if (Math.abs(b - a) < 1.5 && b >= expectFps - 2) break;
      }
    }
    const out = fps && Number(fps.outputFps);
    const dropped = fps && Number(fps.droppedFrames);
    const hasVs = JSON.stringify(vf || {}).includes('vapoursynth');
    /** 稳态丢帧：等帧率爬到位后 5s 抹掉爬升期，再看 8 秒里有没有继续丢 */
    await sleep(5000);
    const dropA = Number(dropped) || 0;
    await sleep(8000);
    const fps2 = await ev("window.star.invoke('fx:fps')").then((r) => (r && r.ok ? r.data : r)).catch(() => null);
    const dropB = Number(fps2 && fps2.droppedFrames) || 0;
    const steadyDrops = Math.max(0, dropB - dropA);
    data[label] = { fps, props, series, env, cfgNow, cfgEnd: readCfg(), steadyDrops, vf: JSON.stringify(vf || {}).slice(0, 200) };
    ok(`【${label}】输出帧率 ≥ ${expectFps}`, Number.isFinite(out) && out >= expectFps - 2,
      `output=${out && out.toFixed(1)} source=${fps && fps.sourceFps} 曲线=${series.join(' → ')} 总丢帧=${dropped} 稳态丢帧=${steadyDrops} 引擎=${fps && fps.engineLabel}`);
    ok(`【${label}】vf 挂的是 vapoursynth（不是 minterpolate）`, hasVs, JSON.stringify(vf || {}).slice(0, 120));
    ok(`【${label}】稳态丢帧 ≤ 8（≈1 帧/秒以内，偶发不算雪崩）`, steadyDrops <= 8, `总丢帧=${dropped} → 稳态 ${steadyDrops}（8s）`);
    console.log(`    env=${JSON.stringify(env)} cfg起=${cfgNow} cfg终=${readCfg()}`);
    void props;
  };

  console.log('\n=== ② 4K + 60 帧（强制 rife）===');
  await probe('4K60', { smoothMotion: 'fps60', engine: 'rife' }, 55);

  console.log('\n=== ③ 4K + 2× 影院（48fps）===');
  await probe('4K2x', { smoothMotion: 'cinema2x', engine: 'rife' }, 44);

  console.log('\n=== ④ 收尾 ===');
  await ev("window.star.invoke('app:quit')", 8000).catch(() => null);
  for (let i = 0; i < 60 && countMpv() > 0; i++) await sleep(100);
  ok('退出后零残留 mpv', countMpv() === 0, `${countMpv()} 个`);
  try { ws.close(); } catch { /* */ }
  await sleep(300);
  try { proc.kill(); } catch { /* */ }
  cleanup();

  const fail = results.filter((r) => !r.pass);
  console.log(`\n${'='.repeat(56)}`);
  console.log(`RIFE 应用内实测：${results.length - fail.length}/${results.length} 通过，${fail.length} 失败`);
  if (fail.length) for (const f of fail) console.log(`  - ${f.label} — ${f.detail}`);
  try { fs.writeFileSync(path.join(ROOT, 'tmp', 'rife-app.json'), JSON.stringify({ results, data }, null, 2), 'utf8'); } catch { /* */ }
  process.exit(fail.length ? 1 : 0);
})().catch((e) => {
  console.log('FATAL: ' + (e && e.stack ? e.stack : e));
  for (const img of ['electron.exe', 'mpv.exe']) {
    try { execFileSync('taskkill', ['/F', '/IM', img], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  }
  process.exit(1);
});
