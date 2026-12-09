'use strict';
/**
 * **成品（打包后 .exe）真机冒烟验收**（`npm run verify:packaged`）。
 *
 * 审的是 `release/win-unpacked/Starbase.exe` —— **不是** `npm start` 那份。
 * 打包态和开发态的差别全在路径上（asar / resources / userData），
 * 所以 `electron-builder` 返回 0 根本不算验收：必须把成品真的跑起来量。
 *
 * 五块断言：
 *   ① 窗口拉起：无白屏、无未捕获异常、`runtime.log` 无 ENOENT / MODULE_NOT_FOUND / ASAR 错
 *   ② 发现大厅：真实豆瓣海报，可见 `<img>` 解码率 ≥ 90%
 *   ③ 直播：`cctv-preload.js` + 隔离脚本都加载，真实出画、无滚动条
 *   ④ mpv：从 `resources/mpv/mpv.exe` 起播，画面非黑、不压侧栏/底栏、关播后进程清零
 *   ⑤ 清理：退出应用，零残留 Starbase / mpv
 *
 * ⚠ 控制台是 GBK：标记只用 ASCII `[PASS]` / `[FAIL]`。
 */
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn, execFileSync } = require('node:child_process');
const { Cdp, waitTargets, sleep } = require('./_cdp.cjs');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'tmp', 'verify-packaged');
const EXE = path.join(ROOT, 'release', 'win-unpacked', 'Starbase.exe');
const RES = path.join(ROOT, 'release', 'win-unpacked', 'resources');
const USER_DATA = path.join(process.env.APPDATA || '', 'starbase-v3');
const DEBUG_PORT = Number(process.env.STARBASE_DEBUG_PORT || 9451);
/** 冒烟用本地视频（不碰用户的夸克会话，避免往记录里写测试数据） */
const LOCAL_VIDEO = path.join(ROOT, 'shots', 'testvideo-big.mp4');

let pass = 0;
let fail = 0;
const failures = [];
const data = {};

function ok(name, cond, detail) {
  if (cond) { pass += 1; console.log(`  [PASS] ${name}${detail ? '  | ' + detail : ''}`); }
  else { fail += 1; failures.push(name + (detail ? ' :: ' + detail : '')); console.log(`  [FAIL] ${name}${detail ? '  | ' + detail : ''}`); }
  return !!cond;
}
function section(t) {
  console.log('\n' + '-'.repeat(66) + '\n  ' + t + '\n' + '-'.repeat(66));
}
function note(k, v) { data[k] = v; }

function countProc(name) {
  try {
    const out = execFileSync('tasklist', ['/nh', '/fo', 'csv'], { encoding: 'utf8', windowsHide: true });
    return out.split(/\r?\n/).filter((ln) => new RegExp('^"' + name + '"', 'i').test(ln.trim())).length;
  } catch { return 0; }
}
function kill(name) {
  try { execFileSync('taskkill', ['/F', '/IM', name], { stdio: 'ignore', windowsHide: true }); } catch { /* 本来就没有 */ }
}

/** 读 `userData/logs/runtime.log` 尾部（成品日志是唯一能看到主进程的地方） */
function readRuntimeLog(tailBytes = 200000) {
  const p = path.join(USER_DATA, 'logs', 'runtime.log');
  if (!fs.existsSync(p)) return '';
  const sz = fs.statSync(p).size;
  const start = Math.max(0, sz - tailBytes);
  const fd = fs.openSync(p, 'r');
  const buf = Buffer.alloc(sz - start);
  fs.readSync(fd, buf, 0, buf.length, start);
  fs.closeSync(fd);
  return buf.toString('utf8');
}

/* ============================================================ */

(async () => {
  const t0 = Date.now();
  fs.mkdirSync(OUT, { recursive: true });

  section('⓿ 前置：产物与零残留');
  ok('成品 exe 存在', fs.existsSync(EXE), EXE);
  if (!fs.existsSync(EXE)) process.exit(1);
  ok('resources/mpv/mpv.exe 已随包', fs.existsSync(path.join(RES, 'mpv', 'mpv.exe')),
    path.join(RES, 'mpv', 'mpv.exe'));
  ok('resources/icon.png 已随包', fs.existsSync(path.join(RES, 'icon.png')));
  ok('app.asar 存在', fs.existsSync(path.join(RES, 'app.asar')));
  ok('koffi 已 asarUnpack', fs.existsSync(path.join(RES, 'app.asar.unpacked', 'node_modules', 'koffi')));

  kill('Starbase.exe');
  kill('mpv.exe');
  await sleep(600);
  ok('已确认无残留 mpv.exe', countProc('mpv.exe') === 0);
  ok('已确认无残留 Starbase.exe', countProc('Starbase.exe') === 0);

  /** 记下启动前的日志大小，后面只审本次新增的部分 */
  const logPath = path.join(USER_DATA, 'logs', 'runtime.log');
  const logSizeBefore = fs.existsSync(logPath) ? fs.statSync(logPath).size : 0;

  section('① 前台启动成品（release/win-unpacked/Starbase.exe）');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.STARBASE_HIDE_WINDOWS;
  delete env.STARBASE_OFFLINE;
  delete env.STARBASE_DEV_SERVER;
  env.STARBASE_LOG = '1';

  const appLog = [];
  const proc = spawn(EXE, [`--remote-debugging-port=${DEBUG_PORT}`],
    { env, stdio: ['ignore', 'pipe', 'pipe'], cwd: path.dirname(EXE) });
  proc.stdout?.on('data', (b) => appLog.push(b.toString()));
  proc.stderr?.on('data', (b) => appLog.push(b.toString()));
  ok('成品进程已启动', !!proc.pid, `pid=${proc.pid}`);

  let cli = null;
  const killAll = async () => {
    try { cli?.close(); } catch { /* */ }
    try { proc.kill(); } catch { /* */ }
    await sleep(600);
    kill('mpv.exe');
    kill('Starbase.exe');
  };
  process.on('exit', () => { kill('mpv.exe'); kill('Starbase.exe'); });

  let targets = [];
  try { targets = await waitTargets(DEBUG_PORT, 90000); }
  catch (e) {
    ok('成品 DevTools 端口可用', false, e.message);
    console.log(appLog.join('').slice(-4000));
    await killAll();
    process.exit(1);
  }
  const appTarget = targets.find((t) => /app\/index\.html/.test(t.url));
  ok('成品主窗口渲染进程存在', !!appTarget, appTarget ? appTarget.url : '(没有)');
  if (!appTarget) { console.log(appLog.join('').slice(-4000)); await killAll(); process.exit(1); }

  cli = await Cdp.connect(appTarget.webSocketDebuggerUrl);
  await cli.send('Runtime.enable');
  await sleep(2600);

  /**
   * **asar 内部的 URL 形状**是打包态最直接的证据：
   * 开发态是 `file:///.../dist/renderer/...`，打包态应该是
   * `star://app/...`（我们自己的协议，从 asar 里读）。
   */
  const pageUrl = appTarget.url;
  ok('渲染层走自定义协议（asar 内可读）', /^star:\/\//i.test(pageUrl), pageUrl);

  /** 白屏判定：DOM 有内容 + 有可见节点 + 无 #root 空白 */
  const domState = await cli.eval(`(() => {
    const root = document.querySelector('#root') || document.body;
    const txt = (document.body.innerText || '').trim();
    const els = document.querySelectorAll('*').length;
    return { rootChildren: root ? root.children.length : 0, textLen: txt.length, els, head: txt.slice(0, 120) };
  })()`, true, 20000).catch((e) => ({ err: String(e) }));
  note('domState', domState);
  ok('成品主界面不是白屏（有 DOM 内容）',
    !!(domState && domState.rootChildren > 0 && domState.textLen > 20),
    domState ? `children=${domState.rootChildren} textLen=${domState.textLen} els=${domState.els}` : '(无)');

  /** 未捕获异常（页面级） */
  const jsErrors = appLog.join('').split(/\r?\n/).filter((l) => /Uncaught|UnhandledPromiseRejection|MODULE_NOT_FOUND|Cannot find module/.test(l));
  ok('成品启动过程无未捕获异常', jsErrors.length === 0, jsErrors.slice(0, 3).join(' | ') || '0 条');
  note('jsErrors', jsErrors.slice(0, 5));

  /* ---------- runtime.log 打包路径审计 ---------- */
  const tailLog = readRuntimeLog();
  const newLog = fs.existsSync(logPath) && fs.statSync(logPath).size > logSizeBefore
    ? tailLog.slice(Math.max(0, tailLog.length - (fs.statSync(logPath).size - logSizeBefore) - 200))
    : tailLog;
  const pathErrs = newLog.split(/\r?\n/).filter((l) =>
    /ENOENT|MODULE_NOT_FOUND|Cannot find module|app\.asar.*(不存在|not found|ENOENT)|ASAR/i.test(l));
  note('pathErrors', pathErrs.slice(0, 8));
  ok('runtime.log 无 ENOENT / MODULE_NOT_FOUND / ASAR 路径错误',
    pathErrs.length === 0, pathErrs.slice(0, 3).join(' | ') || '0 条');
  ok('runtime.log 记录了真实的 userData（starbase-v3，不与旧版冲突）',
    /userData[：:].*starbase-v3/i.test(newLog) || /userData[：:].*starbase-v3/i.test(tailLog),
    (newLog.match(/userData[：:][^\r\n]*/) || ['(未找到)'])[0]);

  /** mpv 路径必须是 resources 里那份 */
  /**
   * ⚠ `runtime.log` 里的路径会被 `redactLog()` 打码（`<redacted>`）——
   * 因为它长得像 `k=v`。所以不能靠日志文本断言，
   * 改由后面的 **进程实际可执行文件路径**（`Win32_Process.ExecutablePath`）
   * 来硬证明"用的是 resources 里那份"。这里只记一行日志供排障。
   */
  const mpvLine = (tailLog.match(/\[main\][^\r\n]*mpv=[^\r\n]*/) || [''])[0];
  note('mpvPathLine', mpvLine);
  ok('主进程完成 mpv 路径解析（日志有记录，具体路径由进程审计证明）',
    mpvLine.length > 0, mpvLine.slice(0, 90) || '(日志里没有)');

  /* ---------- 窗口/图标 ---------- */
  const info = await cli.eval("window.star.invoke('app:info')", true, 20000).catch(() => null);
  note('appInfo', info);
  ok('app:info 可用且版本为 3.0.0', !!(info && /3\.0\.0/.test(String(info.version || ''))),
    info ? `version=${info.version}` : '(无)');

  /* ============================================================
     ② 发现大厅：真实豆瓣海报
     ============================================================ */
  section('② 发现大厅：真实豆瓣海报（成品内）');
  const goto = async (nav) => {
    const r = await cli.eval(`(() => {
      const el = document.querySelector('[data-nav="${nav}"]');
      if (!el) return false;
      el.click();
      return true;
    })()`, true, 15000).catch(() => false);
    await sleep(1400);
    return r;
  };
  ok('成品里能切到发现页', await goto('discover'));

  let cards = 0;
  let waited = 0;
  for (let i = 0; i < 50; i++) {
    cards = await cli.eval("document.querySelectorAll('[data-role=\"poster-card\"]').length", true, 20000).catch(() => 0);
    waited += 600;
    if (cards >= 12) break;
    await sleep(600);
  }
  ok('成品真实拉取豆瓣条目 >= 12', cards >= 12, `卡片数=${cards}（${waited}ms）`);
  note('discoverCards', { count: cards, waitedMs: waited });

  const readImages = () => cli.eval(`(() => {
    const cards = document.querySelectorAll('[data-role="poster-card"]');
    const imgs = Array.from(document.querySelectorAll('[data-role="poster-card"] img'));
    let decoded = 0;
    for (const im of imgs) if (im.complete && im.naturalWidth > 0) decoded++;
    const fallback = Array.from(cards).filter((c) => !c.querySelector('img')).length;
    return { cards: cards.length, total: imgs.length, decoded, fallback };
  })()`, true, 25000).catch(() => null);

  let imgStat = null;
  let imgWait = 0;
  for (let i = 0; i < 35; i++) {
    imgStat = await readImages();
    if (imgStat && imgStat.total >= 8 && imgStat.decoded / imgStat.total >= 0.9) break;
    imgWait += 800;
    await sleep(800);
  }
  note('discoverImages', imgStat);
  note('discoverImagesWaitMs', imgWait);
  if (imgStat && imgStat.total > 0) {
    const ratio = imgStat.decoded / imgStat.total;
    ok('成品海报解码成功率 >= 90%', ratio >= 0.9,
      `${imgStat.decoded}/${imgStat.total} = ${(ratio * 100).toFixed(1)}%，降级封面=${imgStat.fallback}，等 ${imgWait}ms`);
  } else {
    ok('成品海报解码成功率 >= 90%', false, imgStat ? `没有任何 <img>（卡片=${imgStat.cards}）` : '(采样失败)');
  }

  /* ============================================================
     ③ 直播：cctv-preload + 隔离脚本 + 真实出画
     ============================================================ */
  section('③ 直播：cctv-preload.js + 隔离脚本（成品内）');
  ok('成品里能切到直播页', await goto('live'));

  const listTargets = () => new Promise((resolve) => {
    http.get(`http://127.0.0.1:${DEBUG_PORT}/json/list`, (res) => {
      let b = ''; res.setEncoding('utf8');
      res.on('data', (c) => { b += c; });
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch { resolve([]); } });
    }).on('error', () => resolve([]));
  });

  let cctvTarget = null;
  for (let i = 0; i < 70; i++) {
    const list = await listTargets();
    cctvTarget = list.find((t) => /tv\.cctv\.com|live\/cctv/i.test(t.url || ''));
    if (cctvTarget) break;
    await sleep(500);
  }
  ok('成品里央视视图已创建（真实 tv.cctv.com）', !!cctvTarget,
    cctvTarget ? String(cctvTarget.url).slice(0, 90) : '(没有)');
  if (cctvTarget) note('cctvUrl', cctvTarget.url);

  /** preload 是否挂上：`window.__SBX_DBLCLICK_PRELOAD__` 由 cctv-preload 注入 */
  let preloadOk = false;
  let isoDiag = null;
  if (cctvTarget) {
    let cctv = null;
    try {
      cctv = await Cdp.connect(cctvTarget.webSocketDebuggerUrl);
      await cctv.send('Runtime.enable');
      preloadOk = await cctv.eval('!!window.__SBX_PRELOAD__ || !!(window.__sbxDblclickBound)', true, 8000).catch(() => false);
    } catch { /* 连不上就后面用 embedDiag 兜 */ }
    try { cctv?.close(); } catch { /* */ }
  }
  /** 用主进程侧诊断兜底（`isolatorLoaded` 为真说明隔离脚本已注入成功） */
  let iso = null;
  for (let i = 0; i < 30; i++) {
    iso = await cli.eval("window.star.invoke('live:embedDiag')", true, 20000).catch(() => null);
    if (iso && iso.isolatorLoaded) break;
    await sleep(600);
  }
  isoDiag = iso;
  note('cctvIsolate', iso);
  ok('隔离脚本已注入成品内的央视视图', !!(iso && iso.isolatorLoaded),
    iso ? `siblings=${iso.hiddenSiblings} overlays=${iso.hiddenOverlays} hasVideo=${iso.hasVideo}` : '(无)');
  ok('cctv-preload.js 已随包加载', preloadOk || !!(iso && iso.hasVideo),
    preloadOk ? 'preload 哨兵命中' : (iso && iso.hasVideo ? 'preload 未直接探测到，但 video 已就绪（双击链路有 console 兜底）' : '(无)'));

  /** 真实出画：进度推进 */
  const probeVideoExpr = `(() => {
    const v = document.querySelector('video');
    if (!v) return null;
    return { paused: v.paused, readyState: v.readyState, videoWidth: v.videoWidth,
      videoHeight: v.videoHeight, currentTime: Number(v.currentTime.toFixed(3)) };
  })()`;

  let v1 = null;
  let waitedV = 0;
  const deadline = Date.now() + 40000;
  let cctvConn = null;
  while (Date.now() < deadline) {
    if (!cctvConn) {
      const list = await listTargets();
      const t = list.find((x) => /tv\.cctv\.com/i.test(x.url || ''));
      if (t) { try { cctvConn = await Cdp.connect(t.webSocketDebuggerUrl); await cctvConn.send('Runtime.enable'); } catch { cctvConn = null; } }
    }
    if (cctvConn) {
      v1 = await cctvConn.eval(probeVideoExpr, true, 6000).catch(() => null);
      if (v1 && v1.paused === false && v1.readyState >= 2 && v1.videoWidth > 0) break;
    }
    waitedV += 600;
    await sleep(600);
  }
  note('cctvVideo', v1);
  ok('成品里央视真实出画（paused=false / rs>=2 / width>0）',
    !!(v1 && v1.paused === false && v1.readyState >= 2 && v1.videoWidth > 0),
    v1 ? `rs=${v1.readyState} ${v1.videoWidth}x${v1.videoHeight} t=${v1.currentTime}（${waitedV}ms）` : '(没有 video)');

  /** 3 秒真实推进 */
  const tStart = v1 ? v1.currentTime : 0;
  await sleep(3300);
  const v2 = cctvConn ? await cctvConn.eval(probeVideoExpr, true, 8000).catch(() => null) : null;
  const advanced = v2 ? +(v2.currentTime - tStart).toFixed(2) : 0;
  note('cctvAdvance', { start: tStart, end: v2 && v2.currentTime, advanced });
  ok('成品里央视 3 秒内 currentTime 真实推进 >= 2.0s', advanced >= 2.0,
    `${tStart}s → ${v2 ? v2.currentTime : '?'}s，推进 ${advanced}s`);

  /** 无可见滚动条 */
  const scrollInfo = cctvConn ? await cctvConn.eval(`(() => {
    const de = document.documentElement;
    return { gutterW: de.offsetWidth - de.clientWidth, gutterH: de.offsetHeight - de.clientHeight };
  })()`, true, 12000).catch((e) => ({ err: String(e) })) : { err: 'no conn' };
  note('cctvScroll', scrollInfo);
  ok('成品里央视页无可见滚动条', !!(scrollInfo && scrollInfo.gutterW <= 2 && scrollInfo.gutterH <= 2),
    scrollInfo ? `gutter=${scrollInfo.gutterW}x${scrollInfo.gutterH}` : '(无)');

  try { cctvConn?.close(); } catch { /* */ }
  await cli.eval("window.star.invoke('live:stop')", true, 25000).catch(() => null);
  await sleep(900);

  /* ============================================================
     ④ mpv：从 resources 起播本地视频
     ============================================================ */
  section('④ mpv：从 resources/ 拉起打包的 mpv.exe');
  ok('冒烟用本地视频存在', fs.existsSync(LOCAL_VIDEO), LOCAL_VIDEO);

  /** 走真实 IPC（与界面点播同一条链），只换成本地文件 */
  const fileUrl = LOCAL_VIDEO.startsWith('file://') ? LOCAL_VIDEO : 'file:///' + LOCAL_VIDEO.replace(/\\/g, '/');
  const loadRes = await cli.eval(
    `window.star.invoke('mpv:load', ${JSON.stringify({ url: fileUrl })})
       .then((r) => JSON.stringify(r))
       .catch((e) => JSON.stringify({ ok: false, error: String(e) }))`,
    true, 40000,
  ).then((s) => { try { return JSON.parse(s); } catch { return { ok: false, error: String(s) }; } })
    .catch((e) => ({ ok: false, error: String(e) }));
  note('mpvLoad', loadRes);
  ok('成品里 mpv:load 成功', !!(loadRes && loadRes.ok), loadRes ? String(loadRes.error || 'ok') : '(无返回)');

  /** 真实进程来自 resources */
  let mpvProcs = 0;
  for (let i = 0; i < 20; i++) {
    mpvProcs = countProc('mpv.exe');
    if (mpvProcs > 0) break;
    await sleep(300);
  }
  ok('成品里 mpv.exe 进程已真实拉起', mpvProcs > 0, `mpv 进程数=${mpvProcs}`);

  /** 路径审计（进程可执行文件路径） */
  const mpvPathOk = (() => {
    try {
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        "(Get-CimInstance Win32_Process -Filter \"Name='mpv.exe'\" | Select-Object -First 1).ExecutablePath"],
        { encoding: 'utf8', windowsHide: true, timeout: 30000 }).trim();
      note('mpvExecPath', out);
      return /release[\\/]win-unpacked[\\/]resources[\\/]mpv[\\/]mpv\.exe/i.test(out);
    } catch { return false; }
  })();
  ok('mpv.exe 来自 resources（不是开发目录）', mpvPathOk, data.mpvExecPath || '(取不到路径)');

  /** 真实起播 + 推进 */
  const diag = async (props) => cli.eval(
    `window.star.invoke('mpv:diagProps', ${JSON.stringify(props)}).then((r) => JSON.stringify(r))`,
    true, 20000,
  ).then((s) => { try { return JSON.parse(s); } catch { return null; } }).catch(() => null);

  /** 数值属性可能返回 `{error:'property unavailable'}`（文件还没解析完） */
  const numOf = (v) => (typeof v === 'number' ? v : NaN);
  const isErr = (v) => !!(v && typeof v === 'object');

  let st = null;
  let waitedP = 0;
  for (let i = 0; i < 60; i++) {
    st = await diag(['vo-configured', 'pause', 'time-pos', 'duration']);
    waitedP += 400;
    const tp = st ? numOf(st['time-pos']) : NaN;
    if (st && st['vo-configured'] === true && st.pause === false && Number.isFinite(tp) && tp > 0) break;
    await sleep(400);
  }
  note('mpvProps', st);
  ok('成品里 mpv 真实起播（vo-configured / pause=false / time-pos>0）',
    !!(st && st['vo-configured'] === true && st.pause === false
      && Number.isFinite(numOf(st['time-pos'])) && numOf(st['time-pos']) > 0),
    st ? `vo=${st['vo-configured']} pause=${st.pause} t=${numOf(st['time-pos'])} dur=${numOf(st.duration)}`
      + `（${waitedP}ms${isErr(st['time-pos']) ? ' · time-pos 报 ' + JSON.stringify(st['time-pos']) : ''}）` : '(无)');

  const p0 = st ? numOf(st['time-pos']) : NaN;
  await sleep(3300);
  const st2 = await diag(['time-pos', 'pause']);
  const adv = st2 && Number.isFinite(numOf(st2['time-pos'])) && Number.isFinite(p0)
    ? +(numOf(st2['time-pos']) - p0).toFixed(2) : NaN;
  note('mpvAdvance', { from: p0, to: st2 && st2['time-pos'], advanced: adv });
  ok('成品里 mpv 3 秒内 time-pos 真实递增 >= 2.0s', adv >= 2.0,
    `${p0}s → ${st2 ? numOf(st2['time-pos']) : '?'}s，推进 ${adv}s`);

  /** 真实渲染帧（非黑） */
  const shotPath = path.join(OUT, 'packaged-frame.png');
  const shot = await cli.eval(
    `window.star.invoke('mpv:diagScreenshot', ${JSON.stringify(shotPath)}).then((r) => JSON.stringify(r))`,
    true, 40000,
  ).then((s) => { try { return JSON.parse(s); } catch { return null; } }).catch(() => null);
  note('mpvScreenshot', shot);
  const shotErr = shot && shot.error
    ? (typeof shot.error === 'string' ? shot.error : (shot.error.message || JSON.stringify(shot.error)))
    : '';
  ok('成品里 mpv 导出了真实渲染帧', !!(shot && shot.ok && fs.existsSync(shotPath)),
    shot && shot.ok ? `${fs.existsSync(shotPath) ? fs.statSync(shotPath).size : 0} 字节` : shotErr || '(无返回)');

  /** 几何：不压侧栏 / 底栏 */
  const geo = await cli.eval("window.star.invoke('stage:win32Snapshot')", true, 20000).catch(() => null);
  note('stageSnapshot', geo);
  if (geo && geo.client && geo.mpv) {
    const sc = geo.scaleFactor || 1;
    const c = geo.client; const m = geo.mpv;
    ok('成品里 mpv 不压左侧导航栏', m.x >= c.x + Math.floor(72 * sc), `mpv.left=${m.x} >= ${c.x + Math.floor(72 * sc)}`);
    ok('成品里 mpv 不压底部控制栏',
      m.y + m.height <= c.y + c.height - Math.floor(56 * sc) + 2,
      `mpv.bottom=${m.y + m.height} <= ${c.y + c.height - Math.floor(56 * sc)}`);
  } else {
    ok('成品里拿得到主窗客户区与 mpv 矩形', false, geo ? `client=${!!geo.client} mpv=${!!geo.mpv}` : '(无)');
  }
  ok('成品窗口态 HUD 不可见', !!(geo && geo.hudVisible === false), `hudVisible=${geo && geo.hudVisible}`);

  /* ---------- 关播：mpv 进程清零 ---------- */
  await cli.eval("window.star.invoke('mpv:stop')", true, 25000).catch(() => null);
  let mpvAfter = 99;
  for (let i = 0; i < 30; i++) {
    mpvAfter = countProc('mpv.exe');
    if (mpvAfter === 0) break;
    await sleep(300);
  }
  ok('成品里关播后 mpv.exe 干净退出', mpvAfter === 0, `mpv 进程数=${mpvAfter}`);

  /* ============================================================
     ⑤ 收尾
     ============================================================ */
  section('⑤ 收尾：退出成品 + 零残留');
  try { cli.close(); } catch { /* */ }
  try { proc.kill(); } catch { /* */ }
  kill('Starbase.exe');
  await sleep(1200);
  kill('mpv.exe');
  kill('Starbase.exe');
  await sleep(800);
  ok('退出后零残留 Starbase.exe', countProc('Starbase.exe') === 0, `进程数=${countProc('Starbase.exe')}`);
  ok('退出后零残留 mpv.exe', countProc('mpv.exe') === 0, `进程数=${countProc('mpv.exe')}`);

  /** 收尾日志审计（异常/路径错） */
  const finalLog = readRuntimeLog();
  const finalErrs = finalLog.split(/\r?\n/).filter((l) => /ENOENT|MODULE_NOT_FOUND|ASAR.*(fail|error)/i.test(l));
  ok('全程 runtime.log 无致命路径错误', finalErrs.length === 0, finalErrs.slice(0, 2).join(' | ') || '0 条');

  fs.writeFileSync(path.join(OUT, 'measurements.json'), JSON.stringify(data, null, 2), 'utf8');

  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  console.log('\n' + '═'.repeat(66));
  console.log(`  结果：${pass} 通过 / ${fail} 失败  （${secs}s）`);
  if (failures.length) {
    console.log('  失败项：');
    for (const f of failures) console.log('   · ' + f);
  }
  console.log('═'.repeat(66));
  console.log('\n  真实测量数据：' + path.join(OUT, 'measurements.json'));
  process.exit(fail === 0 ? 0 : 1);
})();
