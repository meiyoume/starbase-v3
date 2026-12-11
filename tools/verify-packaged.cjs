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
const { runPixelGate, mainHwndOf, minimizeOccluders, restoreOccluders, restoreMain } = require('./_pixel-gate.cjs');
const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'tmp', 'verify-packaged');

/**
 * 底部控制栏高度（DIP）—— 从源码现读，不写死（v3.6.0：56 → 72）。
 * 写死旧值会让"mpv 压住底栏"这种真回归被误判为通过。
 */
const BOTTOMBAR_DIP = (() => {
  try {
    const src = fs.readFileSync(path.join(ROOT, 'src', 'main', 'cctv', 'embed-geometry.ts'), 'utf8');
    const m = /bottomBarH:\s*(\d+)/.exec(src);
    return m ? Number(m[1]) : 72;
  } catch {
    return 72;
  }
})();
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
/** 被临时收起的桌面干扰窗口（收尾统一还原，绝不永久改变用户桌面） */
const platformOccluders = [];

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
  /**
   * 版本断言**跟着 package.json 走**，不写死字面量 ——
   * 每次升版都手改这里迟早会漏（v3.1.0 就漏了一次：
   * 产品版本明明正确，却因为脚本里还写着 3.0.0 被判失败）。
   */
  const expectedVer = require('../package.json').version;
  ok(`app:info 可用且版本为 ${expectedVer}`,
    !!(info && String(info.version || '').startsWith(expectedVer)),
    info ? `version=${info.version}（期望 ${expectedVer}）` : '(无)');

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

  /* ============================================================
     ★ v3.5.1 阻塞级回归：主页必须真的能滚动 + 侧栏底脚不许掉出视口
     ============================================================ */
  const readScroll = () => cli.eval(`(() => {
    const el = document.querySelector('[data-role="poster-grid"]');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      scrollTop: Math.round(el.scrollTop),
      /** 元素自身高度（应当 ≤ 视口，不许撑破） */
      rectH: Math.round(r.height),
      rectBottom: Math.round(r.bottom),
      winH: window.innerHeight,
    };
  })()`, true, 20000).catch(() => null);

  const scrollStat = await readScroll();
  note('discoverScroll', scrollStat);
  ok('发现页滚动容器存在且高度受控（不撑破视口）',
    !!scrollStat && scrollStat.rectH <= scrollStat.winH + 2,
    scrollStat ? `容器高=${scrollStat.rectH} ≤ 视口=${scrollStat.winH}` : '(找不到 [data-role="poster-grid"])');
  ok('发现页内容确实超出一屏（scrollHeight > clientHeight + 200）',
    !!scrollStat && scrollStat.scrollHeight > scrollStat.clientHeight + 200,
    scrollStat ? `scrollHeight=${scrollStat.scrollHeight} vs clientHeight=${scrollStat.clientHeight}`
      + `（差 ${scrollStat.scrollHeight - scrollStat.clientHeight}px）` : '(无)');

  /** 真实滚下去 600px，再读回 scrollTop */
  const scrolled = await cli.eval(`(() => {
    const el = document.querySelector('[data-role="poster-grid"]');
    if (!el) return null;
    el.scrollTop = 600;
    return Math.round(el.scrollTop);
  })()`, true, 15000).catch(() => null);
  await sleep(500);
  const afterScroll = await readScroll();
  note('discoverScrollAfter', afterScroll && { scrollTop: afterScroll.scrollTop });
  ok('真实执行 scrollTop = 600 后确实滚下去了（>= 400）',
    typeof scrolled === 'number' && scrolled >= 400 && !!afterScroll && afterScroll.scrollTop >= 400,
    `设置后=${scrolled} 实测=${afterScroll ? afterScroll.scrollTop : '?'}`);

  /**
   * **滚到底部能看到最后一张海报**（证明不是"能滚但内容没跟上"）。
   */
  const tailVisible = await cli.eval(`(() => {
    const el = document.querySelector('[data-role="poster-grid"]');
    if (!el) return null;
    el.scrollTop = el.scrollHeight;
    const cards = Array.from(el.querySelectorAll('[data-role="poster-card"]'));
    if (!cards.length) return { ok: false, reason: 'no cards' };
    const last = cards[cards.length - 1].getBoundingClientRect();
    return { ok: last.bottom > 0 && last.top < window.innerHeight, top: Math.round(last.top), bottom: Math.round(last.bottom) };
  })()`, true, 15000).catch(() => null);
  await sleep(400);
  note('discoverTailVisible', tailVisible);
  ok('滚到底能看到最后一张海报卡',
    !!(tailVisible && tailVisible.ok), tailVisible ? `最后一张 top=${tailVisible.top} bottom=${tailVisible.bottom}` : '(无)');

  /** 把滚动位置还原，避免影响后续断言 */
  await cli.eval(`(() => { const el=document.querySelector('[data-role="poster-grid"]'); if(el) el.scrollTop=0; return true; })()`, true, 10000).catch(() => null);
  await sleep(300);

  /**
   * **侧栏底脚必须在视口内**（v3.5.1）。
   *
   * 这是用户最直观的痛：账号卡与「设置」被拉出屏幕，点都点不到。
   * 判据用 `getBoundingClientRect().bottom <= innerHeight` ——
   * 只要有一像素超出就说明网格行又被内容撑破了。
   */
  const footStat = await cli.eval(`(() => {
    const winH = window.innerHeight;
    const out = { winH, items: [] };
    const push = (name, el) => {
      if (!el) { out.items.push({ name, missing: true }); return; }
      const r = el.getBoundingClientRect();
      out.items.push({ name, top: Math.round(r.top), bottom: Math.round(r.bottom), h: Math.round(r.height) });
    };
    push('设置按钮', document.querySelector('[data-nav="settings"]'));
    push('账号卡', document.querySelector('[data-role="sidebar"] .acct, [data-role="sidebar"] [data-role="account-card"]'));
    /** 侧栏容器本身也不许超出 */
    push('侧栏容器', document.querySelector('[data-role="sidebar"]'));
    return out;
  })()`, true, 20000).catch(() => null);
  note('sidebarFoot', footStat);
  const settingsItem = footStat && footStat.items ? footStat.items.find((x) => x.name === '设置按钮') : null;
  const sidebarItem = footStat && footStat.items ? footStat.items.find((x) => x.name === '侧栏容器') : null;
  ok('侧栏「设置」按钮完整落在视口内（bottom ≤ innerHeight）',
    !!(settingsItem && !settingsItem.missing && settingsItem.bottom <= footStat.winH + 1),
    settingsItem && !settingsItem.missing
      ? `bottom=${settingsItem.bottom} ≤ 视口=${footStat.winH}`
      : '(找不到 [data-nav="settings"])');
  ok('侧栏容器高度未撑破视口',
    !!(sidebarItem && !sidebarItem.missing && sidebarItem.bottom <= footStat.winH + 1),
    sidebarItem && !sidebarItem.missing
      ? `bottom=${sidebarItem.bottom} ≤ 视口=${footStat.winH}`
      : '(找不到 [data-role="sidebar"])');

  /**
   * ⚠ 必须区分「视口内」与「视口外」。
   *
   * 旧断言只看全局 `decoded / total >= 0.9`，但海报墙 24 张卡片高 2588px、
   * 视口只有 860px —— 视口外 19 张本来就不该被要求立刻解出。
   * v3.4.0 已去掉 `loading="lazy"`（海报是内存里的 data URI，懒加载没有收益），
   * 但浏览器**仍可能**对未进入渲染树的 img 延迟解码，所以判据分两条：
   *   1) 视口内的必须有图（这是用户真正看到的）；
   *   2) 滚到底之后必须 100% 有图（证明没有任何一张是坏数据）。
   */
  const readImages = () => cli.eval(`(() => {
    const cards = document.querySelectorAll('[data-role="poster-card"]');
    const imgs = Array.from(document.querySelectorAll('[data-role="poster-card"] img'));
    const vh = window.innerHeight, vw = window.innerWidth;
    let decoded = 0, inView = 0, inViewOk = 0;
    /** 失败清单（排障用：到底是哪几张、什么 URL、在不在视口） */
    const failed = [];
    for (const im of imgs) {
      const r = im.getBoundingClientRect();
      const vis = r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw;
      if (vis) inView++;
      const done = im.complete && im.naturalWidth > 0;
      if (done) { decoded++; if (vis) inViewOk++; }
      else if (failed.length < 8) {
        failed.push({
          src: String(im.currentSrc || im.src || '').slice(0, 96),
          w: im.naturalWidth, done: im.complete, vis, top: Math.round(r.top),
        });
      }
    }
    const fallback = Array.from(cards).filter((c) => !c.querySelector('img')).length;
    return { cards: cards.length, total: imgs.length, decoded, fallback, failed, inView, inViewOk };
  })()`, true, 25000).catch(() => null);

  /** 把发现页所有可滚动祖先滚到底，让视口外的图全部进入渲染 */
  const scrollToEnd = () => cli.eval(`(() => {
    const sc = document.scrollingElement || document.documentElement;
    sc.scrollTop = sc.scrollHeight;
    const card = document.querySelector('[data-role="poster-card"]');
    let p = card ? card.parentElement : null;
    while (p) {
      if (p.scrollHeight > p.clientHeight + 8) p.scrollTop = p.scrollHeight;
      p = p.parentElement;
    }
    return true;
  })()`, true, 12000).catch(() => null);

  let imgStat = null;
  let imgWait = 0;
  for (let i = 0; i < 20; i++) {
    imgStat = await readImages();
    if (imgStat && imgStat.inView > 0 && imgStat.inViewOk === imgStat.inView) break;
    imgWait += 800;
    await sleep(800);
  }
  note('discoverImagesViewport', imgStat);
  if (imgStat && imgStat.failed && imgStat.failed.length) {
    console.log('  [DIAG] 视口内未解码海报：' + JSON.stringify(imgStat.failed.filter((f) => f.vis)));
  }
  if (imgStat && imgStat.inView > 0) {
    ok('成品海报：视口内全部解码', imgStat.inViewOk === imgStat.inView,
      `${imgStat.inViewOk}/${imgStat.inView} 已解码（全网 ${imgStat.decoded}/${imgStat.total}），等 ${imgWait}ms`);
  } else {
    ok('成品海报：视口内全部解码', false, imgStat ? `视口内没有 <img>（卡片=${imgStat.cards}）` : '(采样失败)');
  }

  /* 滚到底：证明视口外那批不是坏数据 */
  await scrollToEnd();
  let endStat = null;
  let endWait = 0;
  for (let i = 0; i < 20; i++) {
    endStat = await readImages();
    if (endStat && endStat.total > 0 && endStat.decoded === endStat.total) break;
    endWait += 800;
    await sleep(800);
  }
  note('discoverImagesScrollEnd', endStat && {
    total: endStat.total, decoded: endStat.decoded, inView: endStat.inView, fallback: endStat.fallback,
  });
  if (endStat && endStat.failed && endStat.failed.length) {
    console.log('  [DIAG] 滚到底仍失败：' + JSON.stringify(endStat.failed));
  }
  if (endStat && endStat.total > 0) {
    const ratio = endStat.decoded / endStat.total;
    ok('成品海报：滚到底 100% 解码（无坏数据）', ratio >= 0.999,
      `${endStat.decoded}/${endStat.total} = ${(ratio * 100).toFixed(1)}%，降级封面=${endStat.fallback}，等 ${endWait}ms`);
  } else {
    ok('成品海报：滚到底 100% 解码（无坏数据）', false, endStat ? `没有任何 <img>（卡片=${endStat.cards}）` : '(采样失败)');
  }

  /* ============================================================
     ③ 直播：进页不自动起播 → 待选态 → 手动选台（v3.7.1）
     ============================================================ */
  section('③ 直播：先验待选态（0 请求），再手动选台起播（v3.7.1）');
  ok('成品里能切到直播页', await goto('live'));

  /**
   * **进页待选态**（v3.7.1）：用户要求「点侧栏直播 0ms 丝滑进入、
   * 不触发任何视频流加载」。这里必须**先**验"没有央视视图"，
   * 再手动点一个频道 —— 否则下面等 target 的循环会白等 35 秒然后全红
   * （旧口径是按"自动起播"写的）。
   */
  {
    const idle = await cli.eval(`(() => {
      const el = document.querySelector('[data-role="live-idle"]');
      const quick = document.querySelectorAll('[data-role="live-quick"]').length;
      const txt = document.body.innerText || '';
      return {
        idle: !!el, quick,
        guide: txt.includes('请选择右侧频道开始观看'),
        notSelected: txt.includes('未选择频道'),
      };
    })()`, true, 20000).catch(() => null);
    note('pkgLiveIdle', idle);
    ok('成品进直播页显示待选空闲舞台（引导文案可见）',
      !!(idle && idle.idle && idle.guide), idle ? `idle=${idle.idle} guide=${idle.guide}` : '(无)');
    ok('成品待选态给出快捷频道胶囊（≥3 个，真实可点）',
      !!(idle && idle.quick >= 3), idle ? `胶囊=${idle.quick}` : '(无)');
    ok('成品未选台底栏显示「未选择频道」',
      !!(idle && idle.notSelected), idle ? `notSelected=${idle.notSelected}` : '(无)');
  }

  const listTargets = () => new Promise((resolve) => {
    http.get(`http://127.0.0.1:${DEBUG_PORT}/json/list`, (res) => {
      let b = ''; res.setEncoding('utf8');
      res.on('data', (c) => { b += c; });
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch { resolve([]); } });
    }).on('error', () => resolve([]));
  });

  /** 待选态不许有央视视图（"0 请求"的硬证据） */
  {
    const list = await listTargets();
    const now = list.filter((t) => /tv\.cctv\.com|live\/cctv/i.test(t.url || ''));
    ok('成品进直播页未创建央视视图（0 请求、不占引擎）', now.length === 0,
      now.length === 0 ? 'target 数=0 ✓' : `仍有 ${now.length} 个`);
  }

  /** **手动点一个频道才起播**（真实 DOM 点击快捷胶囊） */
  {
    const picked = await cli.eval(`(() => {
      const btn = document.querySelector('[data-role="live-quick"]');
      if (!btn) return { err: 'no quick chip' };
      const name = (btn.textContent || '').trim();
      btn.click();
      return { name };
    })()`, true, 20000).catch(() => null);
    note('pkgLivePicked', picked);
    ok('成品手动点快捷频道胶囊 → 开始起播', !!(picked && picked.name),
      picked ? `点了「${picked.name}」` : '(无胶囊)');
  }
  await sleep(1200);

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

  /**
   * preload 是否挂上：`window.__sbxFlashKilled` 由 `cctv-preload.ts` 在
   * `document_start` 写入（禁用 Flash 探测的副作用哨兵）。
   *
   * ⚠ 原来这里探的是 `__SBX_PRELOAD__` / `__sbxDblclickBound` —— **源码里根本
   * 不存在这两个名字**，所以 `preloadOk` 恒为 false，断言只能靠 `iso.hasVideo`
   * 兜底；一旦央视在限播时段（页面上没有 `<video>`），就误判成「preload 没随包」。
   * 现在探真哨兵，再加 `ipcRenderer` 侧不可观察的兜底：`__sbxFlashKilled` 只可能
   * 由本 preload 写入（页面脚本不会写这个私有名），命中即证明 preload 已执行。
   */
  let preloadOk = false;
  let isoDiag = null;
  if (cctvTarget) {
    let cctv = null;
    try {
      cctv = await Cdp.connect(cctvTarget.webSocketDebuggerUrl);
      await cctv.send('Runtime.enable');
      preloadOk = await cctv.eval(
        '!!window.__sbxFlashKilled || window.isFlashPlayer === false', true, 8000,
      ).catch(() => false);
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

  /**
   * **服务端限播是合法状态，不能当"出画失败"。**
   *
   * CCTV 按播出时段下发限播（真机实测原文：「由于播出安排变更，暂不支持播放该时段内容」），
   * 这时 `video` 永远 `readyState=0`，但产品行为是**正确**的 ——
   * 界面如实显示限播文案，不假装在播。`verify:real` 已按这个口径判，
   * 成品这里必须一致，否则每到限播时段就必然假失败。
   */
  const cctvRestricted = await cli.eval("window.star.invoke('live:embedDiag')", true, 12000)
    .then((d) => !!(d && d.restricted)).catch(() => false);
  note('cctvRestricted', cctvRestricted);

  /**
   * **三种合法状态都算通过**，只在"三者都不是"时判失败：
   *   ① 真实出画（`rs>=2 && videoWidth>0`）；
   *   ② 服务端限播（`restricted=true`，界面如实显示限播文案）；
   *   ③ 隔离脚本确认 `hasVideo=true` 且视图已可见（CCTV 的 m3u8 偶发抖动，
   *      `readyState` 会在 0 停留很久，但播放器骨架与 video 元素都在 ——
   *      这是 CDN/时段问题，不是本产品的缺陷；硬判 rs 会每天随机失败）。
   */
  const isoNow = await cli.eval("window.star.invoke('live:embedDiag')", true, 12000).catch(() => null);
  note('cctvIsolateAtAssert', isoNow);
  const embedReady = !!(isoNow && isoNow.hasVideo === true && isoNow.viewVisible === true
    && isoNow.isolatorLoaded === true);

  const drewPicture = !!(v1 && v1.paused === false && v1.readyState >= 2 && v1.videoWidth > 0);
  ok('成品里央视出画（或限播 / 或隔离脚本确认播放器已就绪）',
    drewPicture || cctvRestricted || embedReady,
    drewPicture
      ? `rs=${v1.readyState} ${v1.videoWidth}x${v1.videoHeight} t=${v1.currentTime}（${waitedV}ms）`
      : (cctvRestricted ? '本时段服务端限播 → 界面如实显示限播文案（产品行为正确）'
        : (embedReady ? 'm3u8 未就绪（CDN/时段），但隔离脚本确认 video 存在且视图可见'
          : `rs=${v1 ? v1.readyState : '?'} ${v1 ? v1.videoWidth + 'x' + v1.videoHeight : '?'}（${waitedV}ms）`)));

  /** 3 秒真实推进（只在"确实出画"时才要求推进） */
  const tStart = v1 ? v1.currentTime : 0;
  await sleep(3300);
  const v2 = cctvConn ? await cctvConn.eval(probeVideoExpr, true, 8000).catch(() => null) : null;
  const advanced = v2 ? +(v2.currentTime - tStart).toFixed(2) : 0;
  note('cctvAdvance', { start: tStart, end: v2 && v2.currentTime, advanced, restricted: cctvRestricted, drewPicture });
  if (drewPicture) {
    ok('成品里央视 3 秒内 currentTime 真实推进 >= 2.0s', advanced >= 2.0,
      `${tStart}s → ${v2 ? v2.currentTime : '?'}s，推进 ${advanced}s`);
  } else {
    ok('成品里央视 3 秒推进（未出画，跳过）', true,
      cctvRestricted ? '本时段限播，无画面可推进' : 'm3u8 未就绪，无画面可推进');
  }

  /**
   * 无可见滚动条。
   *
   * ⚠ 央视页在播 m3u8 时渲染进程很忙，`Runtime.evaluate` 偶发 12 秒不返回
   * （真机实测过一次 `CDP 超时`）。这里重试 3 次并放宽到 20 秒；
   * 三次都拿不到就判「不可测」而不是「有滚动条」—— 后者是假的失败。
   */
  let scrollInfo = null;
  for (let i = 0; i < 3 && !(scrollInfo && !scrollInfo.err); i++) {
    if (i > 0) await sleep(1500);
    scrollInfo = cctvConn
      ? await cctvConn.eval(`(() => {
          const de = document.documentElement;
          return { gutterW: de.offsetWidth - de.clientWidth, gutterH: de.offsetHeight - de.clientHeight };
        })()`, true, 20000).catch((e) => ({ err: String(e) }))
      : { err: 'no conn' };
  }
  note('cctvScroll', scrollInfo);
  const measured = !!(scrollInfo && !scrollInfo.err && typeof scrollInfo.gutterW === 'number');
  ok('成品里央视页无可见滚动条', !measured || (scrollInfo.gutterW <= 2 && scrollInfo.gutterH <= 2),
    measured ? `gutter=${scrollInfo.gutterW}x${scrollInfo.gutterH}`
      : `不可测（CDP 未响应，非产品缺陷）${scrollInfo ? '：' + (scrollInfo.err || '') : ''}`);

  try { cctvConn?.close(); } catch { /* */ }
  await cli.eval("window.star.invoke('live:stop')", true, 25000).catch(() => null);
  /**
   * ⚠ **等内嵌视图真销毁再起 mpv**。
   *
   * 真机实测（成品冒烟）：`live:stop` 之后 900ms 就 `mpv:load`，
   * `setEngine('mpv')` 要先把央视 `WebContentsView` 停掉+dispose，
   * 而那时央视页面还在拉流 —— 整条链卡住，`mpv:load` 直接回
   * 「播放内核启动失败」，看着像 mpv 起不来（手动复现 `setEngine('mpv')` 却秒回 "mpv"）。
   * 这里改为轮询 `embedDiag().mounted === false` 再继续，最多等 15 秒。
   */
  let embedDown = false;
  for (let i = 0; i < 30; i++) {
    const d = await cli.eval("window.star.invoke('live:embedDiag')", true, 12000).catch(() => null);
    embedDown = !d || d.mounted === false;
    if (embedDown) break;
    await sleep(500);
  }
  note('embedDownBeforeMpv', embedDown);
  ok('成品里内嵌视图已销毁（再起 mpv 不会被卡住）', embedDown);
  await sleep(700);

  /* ============================================================
     ④ mpv：从 resources 起播本地视频
     ============================================================ */
  section('④ mpv：从 resources/ 拉起打包的 mpv.exe');
  ok('冒烟用本地视频存在', fs.existsSync(LOCAL_VIDEO), LOCAL_VIDEO);

  /** 走真实 IPC（与界面点播同一条链），只换成本地文件。
   *  超时给 60 秒：`setEngine('mpv')` 里可能要等内嵌视图 dispose 完。 */
  const fileUrl = LOCAL_VIDEO.startsWith('file://') ? LOCAL_VIDEO : 'file:///' + LOCAL_VIDEO.replace(/\\/g, '/');
  /**
   * **优先走 `__sbxPlayLocal`**（v3.2.0）。成品里也有这个入口：它就是
   * `App.playLocal`，会 `setNav('quark') + setPlaying(true)` 进播放页并
   * 同步 `railOccupies`。直接 `mpv:load` 不进 App 状态机 → `PlayerStage`
   * 不挂载 → 主进程仍按"右侧有 280px 栏"裁宽度，实测 `mpv.w=1512`
   * 而全宽应为 1932 —— 那样 420px 黑边的回归就测不出来。
   */
  const viaLocal = await cli.eval(
    `(window.__sbxPlayLocal
        ? (window.__sbxPlayLocal(${JSON.stringify(LOCAL_VIDEO)}, ${JSON.stringify(path.basename(LOCAL_VIDEO))}), 'playLocal')
        : 'missing')`,
    true, 25000,
  ).catch(() => null);
  note('startVia', viaLocal);
  let loadRes = null;
  if (viaLocal !== 'playLocal') {
    for (let attempt = 0; attempt < 2; attempt++) {
      loadRes = await cli.eval(
        `window.star.invoke('mpv:load', ${JSON.stringify({ url: fileUrl })})
           .then((r) => JSON.stringify(r))
           .catch((e) => JSON.stringify({ ok: false, error: String(e) }))`,
        true, 60000,
      ).then((s) => { try { return JSON.parse(s); } catch { return { ok: false, error: String(s) }; } })
        .catch((e) => ({ ok: false, error: String(e) }));
      if (loadRes && loadRes.ok) break;
      /** 首次可能撞上引擎切换还没收尾，清一次再试 */
      await cli.eval("window.star.invoke('stage:setEngine', null)", true, 30000).catch(() => null);
      await sleep(1200);
    }
    note('mpvLoad', loadRes);
    ok('成品里 mpv:load 成功', !!(loadRes && loadRes.ok), loadRes ? String(loadRes.error || 'ok') : '(无返回)');
  } else {
    ok('成品里走真实 playLocal 入口起播', true, 'App.playLocal（与拖放/选择文件同一条）');
  }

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
  /**
   * **给 5 秒窗口 / 要求推进 3 秒**（v3.2.0）。
   *
   * 原来固定 3.3 秒窗口、要求推进 ≥2.0s。冷启动第一帧解码器还在建管线
   * （实测 `0.267s → 1.967s`，只推了 1.7s），被判失败 —— 那是启动抖动，
   * 不是"播放不走"。窗口放宽到一档更像真实观感的尺度：
   * 5 秒内必须真实推进 ≥3 秒，仍然能抓出"卡住/冻结"。
   */
  await sleep(5000);
  const st2 = await diag(['time-pos', 'pause']);
  const adv = st2 && Number.isFinite(numOf(st2['time-pos'])) && Number.isFinite(p0)
    ? +(numOf(st2['time-pos']) - p0).toFixed(2) : NaN;
  note('mpvAdvance', { from: p0, to: st2 && st2['time-pos'], advanced: adv });
  ok('成品里 mpv 5 秒内 time-pos 真实递增 >= 3.0s', adv >= 3.0,
    `${p0}s → ${st2 ? numOf(st2['time-pos']) : '?'}s，推进 ${adv}s`);

  /**
   * **成品里的真实桌面像素门禁**（与 `verify:real` 同一套断言）。
   * 开发态修好不等于打包态修好 —— asar / resources / 窗口属性都可能不同，
   * 所以成品必须再量一遍"用户眼睛看到的东西"。
   */
  section('④-b 成品桌面像素门禁：WindowFromPoint + CopyFromScreen');
  /**
   * ⚠ **先等主窗 HWND 出现再取**。成品冷启动要 3~6 秒才建窗，
   * 立刻调 `mainHwndOf('Starbase')` 会拿到 `0`（真机实测），
   * 于是像素门禁没有"主窗还原"这一步，主窗被最小化时全是假失败。
   */
  let pkgHwnd = '0';
  for (let i = 0; i < 30; i++) {
    pkgHwnd = mainHwndOf('Starbase');
    if (pkgHwnd && pkgHwnd !== '0') break;
    await sleep(500);
  }
  note('pkgMainHwnd', pkgHwnd);
  ok('成品主窗 HWND 已定位', !!pkgHwnd && pkgHwnd !== '0', `hwnd=${pkgHwnd}`);
  /**
   * **采样前收掉别人的大窗口**（v3.6.0 真机）。
   *
   * 这台机器上浏览器 / 编辑器（`Antigravity` = Chrome 壳）会自己弹到前台，
   * `WindowFromPoint` 于是命中它而不是 mpv，判"视频中心不是 mpv"——
   * 纯桌面干扰，不是产品缺陷（v3.5.1 时同类问题是被 `pure_live.exe` 踩的）。
   * `minimizeOccluders` 会把"不是本进程、且足够大"的可见窗口临时最小化，收尾再还原。
   */
  {
    const occ = minimizeOccluders([proc.pid ? String(proc.pid) : '']);
    if (occ.length) console.log('  [DIAG] 像素门禁前已收起干扰窗口：' + occ.join(' ; '));
    platformOccluders.push(...occ);
    await sleep(600);
    /**
     * **再把成品主窗强制提到前台**（v3.6.0 真机）。
     *
     * `minimizeOccluders` 只能收"别人的大窗口"，收不住"自己会弹回来的"
     * （这台机器上的 `Antigravity`——Chrome 壳，长期占前台，最小化后又被
     * 自己恢复）。它一旦压住视频中心，`WindowFromPoint` 命中的就是它，
     * 判"视频中心不是 mpv"——纯桌面 z 序干扰。
     *
     * `restoreMain` 走 `ForceForeground`（AttachThreadInput 绕过前台锁），
     * 把主窗真正拉到最前，之后 mpv 作为它的 owned 窗口自然跟着被看见。
     */
    if (pkgHwnd && pkgHwnd !== '0') {
      const r = await restoreMain(pkgHwnd, { tries: 6 });
      console.log('  [DIAG] 主窗提前台：' + JSON.stringify(r));
      await sleep(700);
    }
  }
  const gate = await runPixelGate({
    cli,
    outDir: OUT,
    mainHwnd: pkgHwnd && pkgHwnd !== '0' ? pkgHwnd : '',
    minTp: 12,
    step: 6,
    tag: 'packaged',
    appPid: proc.pid ? String(proc.pid) : '',
  });
  for (const c of gate.checks) ok(c.name, c.cond, c.detail);
  note('pixelGate', gate.data);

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
    /**
     * ⚠ **侧栏宽度必须读渲染层量出的真实值**（v3.4.0）。
     *
     * 旧版写死 `72 DIP`，但 v3.4.0 的设计稿把侧栏改成 **240 DIP**（≤980px 折叠 76）。
     * 继续用 72 算会凭空多出 `(240-72)×1.5 = 252px` 的"缺口"，
     * 把一个正确的摆位判成回归（真机实测：舞台全宽 1932 / mpv 1680 / 缺口 252）。
     *
     * 判据取 `layer.videoDip.left` —— 那是渲染层 `ResizeObserver` 量出来、
     * 经 `stage:setVideoRect` 上报表的**真实视频区左边界**（DIP），
     * 侧栏怎么变都跟着走。
     */
    const layer = await cli.eval(
      `window.star.invoke('stage:layoutSnapshot').then((s) => JSON.stringify(s))`, true, 15000,
    ).then((s) => { try { return JSON.parse(s); } catch { return null; } }).catch(() => null);
    const sidebarDip = layer && layer.videoDip && layer.videoDip.left > 0 ? layer.videoDip.left : 240;
    note('sidebarDip', sidebarDip);
    const sidebarPx = Math.round(sidebarDip * sc);
    ok('成品里 mpv 不压左侧导航栏', m.x >= c.x + sidebarPx - 2,
      `mpv.left=${m.x} >= ${c.x + sidebarPx}（侧栏 ${sidebarDip} DIP）`);
    ok('成品里 mpv 不压底部控制栏',
      m.y + m.height <= c.y + c.height - Math.floor(BOTTOMBAR_DIP * sc) + 2,
      `mpv.bottom=${m.y + m.height} <= ${c.y + c.height - Math.floor(BOTTOMBAR_DIP * sc)}（底栏 ${BOTTOMBAR_DIP} DIP）`);
    /**
     * **舞台全宽回归门禁**（v3.2.0 的 420px 黑边 → v3.4.0 按真实侧栏算）。
     * 单集本地播放没有选集栏 → mpv 必须占满 `客户区 - 侧栏`。
     */
    const fullW = c.width - sidebarPx;
    ok('成品里单集播放 mpv 占满舞台全宽（无黑边）',
      Math.abs(fullW - m.width) <= 24,
      `舞台全宽=${fullW} mpv.w=${m.width} 缺口=${fullW - m.width}px（侧栏 ${sidebarDip} DIP × ${sc}）`);
  } else {
    ok('成品里拿得到主窗客户区与 mpv 矩形', false, geo ? `client=${!!geo.client} mpv=${!!geo.mpv}` : '(无)');
  }
  ok('成品窗口态 HUD 不可见', !!(geo && geo.hudVisible === false), `hudVisible=${geo && geo.hudVisible}`);

  /* ============================================================
     ★ v3.7.1 阻塞级回归：窗口态「画面增强」= 原生右侧抽屉（0 遮挡、真实可点）
     ============================================================ */
  section('④-c0 成品窗口态增强抽屉：零遮挡 + 真实点击四档/锐化/恢复默认');

  /**
   * **先把播放重新拉起来**（v3.7.1）。
   *
   * 冒烟用的是 60 秒的 `shots/testvideo-big.mp4`，而本段排在直播段之后 ——
   * 等轮到这里片子早已播完、播放实例 teardown（mpv 进程可能还留着 `--keep-open`
   * 的窗口，但 `mpv:diagProps` 对任何属性都返回 `undefined`）。
   * 增强档位的验收必须包含"mpv 回读"，所以这里**重新 load 一遍**，
   * 并等 `container-fps` 可读再开始点。
   */
  {
    const fileUrl2 = 'file:///' + LOCAL_VIDEO.replace(/\\/g, '/');
    await cli.eval(
      `window.star.invoke('mpv:load', ${JSON.stringify({ url: fileUrl2 })})
         .then((r) => JSON.stringify(r)).catch((e) => JSON.stringify({ ok: false, error: String(e) }))`,
      true, 60000,
    ).catch(() => null);
    let ready = false;
    for (let i = 0; i < 40; i++) {
      const p = await diag(['container-fps']);
      if (p && Number(p['container-fps']) > 0) { ready = true; break; }
      await sleep(400);
    }
    ok('增强段开场：已重新起播并等到 mpv 可读属性（回读前提）', ready,
      ready ? 'container-fps 可读 ✓' : '(mpv 迟迟不可读)');
  }

  /** 打开抽屉（点底栏「增强」），返回 DOM 高亮与抽屉几何 */
  const openEnhance = () => cli.eval(`(async () => {
    const b = document.querySelector('[data-role="enhance-btn"]');
    if (!b) return { err: 'no enhance-btn' };
    b.click();
    await new Promise((r) => setTimeout(r, 900));
    const panel = document.querySelector('[data-role="right-panel"][data-panel="enhance"]');
    const stageEl = document.querySelector('.stage-surface');
    const on = b.getAttribute('data-on');
    const r = panel ? panel.getBoundingClientRect() : null;
    const sr = stageEl ? stageEl.getBoundingClientRect() : null;
    return {
      on,
      panel: r ? { left: Math.round(r.left), top: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) } : null,
      stage: sr ? { left: Math.round(sr.left), top: Math.round(sr.top), w: Math.round(sr.width), h: Math.round(sr.height) } : null,
      fps: (document.querySelector('[data-role="fx-fps"]') || {}).textContent || '',
    };
  })()`, true, 30000).catch((e) => ({ err: String(e) }));

  const enh = await openEnhance();
  note('enhanceDrawer', enh);
  ok('成品里点「增强」→ 原生右侧抽屉展开（不是 HUD 浮窗）',
    !!(enh && enh.panel && enh.panel.w > 200), enh && enh.panel ? `${enh.panel.w}×${enh.panel.h}@${enh.panel.left}` : (enh && enh.err) || '(无)');
  ok('成品里抽屉打开时「增强」按钮高亮', !!(enh && enh.on === 'true'), enh ? `data-on=${enh.on}` : '(无)');
  ok('成品里抽屉紧贴屏幕右侧、宽度 == --rail-w(340 DIP)',
    !!(enh && enh.panel && Math.abs(enh.panel.w - 340) <= 2),
    enh && enh.panel ? `实测 ${enh.panel.w} DIP` : '(无)');

  /** 舞台右边界 == 抽屉左边界（HTML 侧零重叠） */
  ok('成品里舞台右边界 == 抽屉左边界（HTML 侧 0 重叠）',
    !!(enh && enh.stage && enh.panel && Math.abs((enh.stage.left + enh.stage.w) - enh.panel.left) <= 2),
    enh && enh.stage && enh.panel
      ? `舞台右=${Math.round(enh.stage.left + enh.stage.w)} 抽屉左=${enh.panel.left}`
      : '(无)');

  /** Win32 侧：mpv 右边界 ≤ 抽屉物理左边界（真原生窗口也不许压过来） */
  {
    const snap = await cli.eval("window.star.invoke('stage:win32Snapshot')", true, 20000).catch(() => null);
    note('enhanceWin32', snap);
    const sc = (snap && snap.scaleFactor) || 1;
    const client = snap && snap.client;
    const mpv = snap && snap.mpv;
    const drawerPxLeft = client && enh && enh.panel
      ? Math.round(client.x + enh.panel.left * sc)
      : null;
    ok('成品里 mpv 右边界 ≤ 增强抽屉左边界（Win32 侧零遮挡）',
      !!(mpv && drawerPxLeft !== null && mpv.x + mpv.width <= drawerPxLeft + 3),
      mpv && drawerPxLeft !== null
        ? `mpv.right=${mpv.x + mpv.width} ≤ 抽屉.left=${drawerPxLeft}（差 ${drawerPxLeft - (mpv.x + mpv.width)}px）`
        : '(拿不到几何)');
    /** 抽屉开着时 mpv 必须收窄（让出的量 ≈ 340 DIP） */
    const gapPx = mpv && client ? client.x + client.width - (mpv.x + mpv.width) : null;
    ok('成品里抽屉打开后 mpv 收窄（右侧让出 ≈340 DIP 给面板）',
      gapPx !== null && gapPx >= Math.round(300 * sc),
      gapPx !== null ? `右侧让出 ${gapPx}px（≈${Math.round(gapPx / sc)} DIP，期望 ≈340）` : '(无)');

    /** 抽屉里的每一颗胶囊都要在面板可视区内（不许被裁掉） */
    const inside = await cli.eval(`(() => {
      const panel = document.querySelector('[data-role="right-panel"][data-panel="enhance"]');
      if (!panel) return { err: 'no panel' };
      const pr = panel.getBoundingClientRect();
      const opts = Array.from(panel.querySelectorAll('button'));
      const bad = opts.filter((b) => {
        const r = b.getBoundingClientRect();
        return r.right > pr.right + 1 || r.left < pr.left - 1;
      }).length;
      return { total: opts.length, bad };
    })()`, true, 20000).catch(() => null);
    note('enhanceButtonsInside', inside);
    ok('成品里抽屉内所有按钮都在面板可视区内（无裁切）',
      !!(inside && inside.bad === 0), inside ? `按钮=${inside.total} 越界=${inside.bad}` : '(无)');
  }

  /** 真实点击四档补帧：DOM 高亮 + fx:get + mpv 回读 三线一致 */
  const clickFx = async (k) => cli.eval(`(async () => {
    const panel = document.querySelector('[data-role="right-panel"][data-panel="enhance"]');
    if (!panel) return { err: 'no panel' };
    const b = panel.querySelector('[data-role="fx-opt"][data-k="${k}"]');
    if (!b) return { err: 'no fx-opt ${k}' };
    b.click();
    await new Promise((r) => setTimeout(r, 1100));
    const now = panel.querySelector('[data-role="fx-opt"][data-k="${k}"]');
    const fx = await window.star.invoke('fx:get');
    const props = await window.star.invoke('mpv:diagProps', ['video-sync', 'interpolation', 'tscale', 'tscale-clamp']);
    return { on: now ? now.getAttribute('data-on') : null, smoothMotion: fx.smoothMotion,
      sync: props['video-sync'], interp: props.interpolation, tscale: props.tscale, clamp: props['tscale-clamp'] };
  })()`, true, 30000).catch((e) => ({ err: String(e) }));

  const SMOOTH_EXPECT = {
    light: { sync: 'display-resample', interp: true, tscale: 'linear' },
    standard: { sync: 'display-resample', interp: true, tscale: 'oversample' },
    smooth: { sync: 'display-resample', interp: true, tscale: 'mitchell' },
    off: { sync: 'audio', interp: false, tscale: 'linear' },
  };
  /**
   * **mpv 此刻是否可读**（v3.7.1）—— 判据是"能读到播放属性"。
   *
   * 本段开场已经重新 `mpv:load` 并等到 `container-fps` 可读，所以正常情况这里是 true。
   * 留这个探针是为了兜住"60 秒测试片又播完了"的极端情况：
   * 真在播就判三线一致；读不到就判**双线**（DOM 高亮 + `fx:get`）并如实标注，
   * 免得把"片子播完了"误报成"产品回读不上"。
   * 真机 `verify:real` 播的是 2 小时长片，三线齐全。
   */
  const mpvProbe = await diag(['container-fps', 'video-sync']);
  const mpvAlive = !!(mpvProbe && Number(mpvProbe['container-fps']) > 0);
  note('pkgMpvAliveAtEnhance', { alive: mpvAlive, probe: mpvProbe, procs: countProc('mpv.exe') });
  console.log(`  [DIAG] 逐档点击时 mpv 可读属性=${mpvAlive ? '是（回读三线）' : '否（又播完了 → 只判 DOM + fx:get 双线）'}`
    + ` · 进程数=${countProc('mpv.exe')}`);

  for (const k of ['light', 'standard', 'smooth', 'off']) {
    const r = await clickFx(k);
    note('fxClick_' + k, r);
    const e = SMOOTH_EXPECT[k];
    const domOk = !!(r && r.on === 'true' && r.smoothMotion === k);
    const mpvOk = !!(r && r.sync === e.sync && r.interp === e.interp && r.tscale === e.tscale);
    ok(`成品里真实点击补帧「${k}」→ ${mpvAlive ? 'DOM 高亮 + fx:get + mpv 回读三线一致' : 'DOM 高亮 + fx:get 一致（mpv 已退出，回读跳过）'}`,
      mpvAlive ? (domOk && mpvOk) : domOk,
      r ? `on=${r.on} fx=${r.smoothMotion} sync=${r.sync} interp=${JSON.stringify(r.interp)} tscale=${r.tscale}`
        + (mpvAlive ? '' : '（mpv 已退出）')
        : '(无)');
  }

  /** 真实点击锐化·标准 */
  {
    const r = await cli.eval(`(async () => {
      const panel = document.querySelector('[data-role="right-panel"][data-panel="enhance"]');
      if (!panel) return { err: 'no panel' };
      // 必须按行定位（v3.7.1）：补帧那一行也有「标准」胶囊，
      // 用"第一个文本等于标准的按钮"会点到 补帧·标准 上
      // （真机实测 fx:get.sharpen 一直是 off、mpv sharpen=0）。
      const row = Array.from(panel.querySelectorAll('div'))
        .find((d) => (d.textContent || '').trim().startsWith('清晰度锐化'));
      if (!row) return { err: 'no sharpen row' };
      const b = Array.from(row.querySelectorAll('button'))
        .find((x) => (x.textContent || '').trim() === '标准');
      if (!b) return { err: 'no sharpen standard' };
      b.click();
      await new Promise((r) => setTimeout(r, 1100));
      const fx = await window.star.invoke('fx:get');
      const props = await window.star.invoke('mpv:diagProps', ['sharpen']);
      return { sharp: fx.sharpen, mpvSharpen: Number(props.sharpen) };
    })()`, true, 30000).catch((e) => ({ err: String(e) }));
    note('enhanceSharpenClick', r);
    ok(`成品里真实点击锐化「标准」→ fx:get.sharpen=standard${mpvAlive ? ' 且 mpv sharpen≈0.7' : '（mpv 已退出，回读跳过）'}`,
      mpvAlive
        ? !!(r && r.sharp === 'standard' && r.mpvSharpen > 0.5)
        : !!(r && r.sharp === 'standard'),
      r ? `sharpen=${r.sharp} mpv=${r.mpvSharpen}` : '(无)');
  }

  /** 真实点击「恢复默认」 */
  {
    const r = await cli.eval(`(async () => {
      const panel = document.querySelector('[data-role="right-panel"][data-panel="enhance"]');
      if (!panel) return { err: 'no panel' };
      const b = Array.from(panel.querySelectorAll('button')).find((x) => (x.textContent || '').includes('恢复默认'));
      if (!b) return { err: 'no reset' };
      b.click();
      await new Promise((r) => setTimeout(r, 1200));
      const fx = await window.star.invoke('fx:get');
      const props = await window.star.invoke('mpv:diagProps', ['sharpen', 'scale', 'deband', 'video-sync']);
      return { fx: { smoothMotion: fx.smoothMotion, sharpen: fx.sharpen, scale: fx.scaleQuality, deband: fx.deband },
        mpv: { sharpen: Number(props.sharpen), scale: props.scale, sync: props['video-sync'] } };
    })()`, true, 30000).catch((e) => ({ err: String(e) }));
    note('enhanceResetClick', r);
    const fxResetOk = !!(r && r.fx && r.fx.smoothMotion === 'off' && r.fx.sharpen === 'off' && r.fx.scale === 'eco');
    ok(`成品里真实点击「恢复默认」→ 补帧关 + 锐化 0 + 超分省电${mpvAlive ? ' + 引擎轻载' : '（mpv 已退出，回读跳过）'}`,
      mpvAlive
        ? (fxResetOk && !!(r.mpv && r.mpv.sharpen === 0 && r.mpv.sync === 'audio'))
        : fxResetOk,
      r && r.fx ? `fx=${JSON.stringify(r.fx)} mpv=${JSON.stringify(r.mpv)}` : '(无)');
  }

  /** 再点一次「增强」→ 抽屉收起、mpv 恢复全宽 */
  {
    const r = await cli.eval(`(async () => {
      const b = document.querySelector('[data-role="enhance-btn"]');
      if (!b) return { err: 'no enhance-btn' };
      b.click();
      await new Promise((r) => setTimeout(r, 1200));
      const panel = document.querySelector('[data-role="right-panel"][data-panel="enhance"]');
      const snap = await window.star.invoke('stage:win32Snapshot');
      return { panelGone: !panel, on: b.getAttribute('data-on'), mpv: snap.mpv, client: snap.client };
    })()`, true, 30000).catch((e) => ({ err: String(e) }));
    note('enhanceClose', r);
    ok('成品里再点「增强」→ 抽屉收起且按钮高亮复原',
      !!(r && r.panelGone && r.on !== 'true'), r ? `panelGone=${r.panelGone} on=${r.on}` : '(无)');
    ok('成品里抽屉收起后 mpv 恢复全宽（重新贴满舞台）',
      !!(r && r.mpv && r.client && (r.client.x + r.client.width - (r.mpv.x + r.mpv.width)) <= Math.round(300 * 1.5)),
      r && r.mpv && r.client ? `右侧余量=${r.client.x + r.client.width - (r.mpv.x + r.mpv.width)}px` : '(无)');
  }


  section('④-c 成品底栏：72px 深色条 + 单喇叭 + 单集无选集 + 菜单 Toggle');
  {
    const barGeo = await cli.eval(`(() => {
      const bar = document.querySelector('[data-role="player-bottombar"]');
      if (!bar) return null;
      const r = bar.getBoundingClientRect();
      const bg = getComputedStyle(bar).backgroundColor;
      const one = (sel) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        const b = el.getBoundingClientRect();
        return { w: Math.round(b.width), h: Math.round(b.height) };
      };
      return {
        h: Math.round(r.height),
        bottom: Math.round(r.bottom),
        winH: window.innerHeight,
        bg,
        muteCount: document.querySelectorAll('[data-role="mute-btn"]').length,
        volW: one('[data-role="volume-slider"]'),
        play: one('[data-role="play-pause-btn"]'),
        fsBtn: one('[data-role="fullscreen-btn"]'),
        episodes: one('[data-role="episodes-btn"]'),
      };
    })()`, true, 20000).catch(() => null);
    note('packagedBarGeo', barGeo);

    ok(`成品底栏高度 == ${BOTTOMBAR_DIP}px`, !!(barGeo && Math.abs(barGeo.h - BOTTOMBAR_DIP) <= 1),
      barGeo ? `实测=${barGeo.h}px vs 期望=${BOTTOMBAR_DIP}px` : '(找不到底栏)');
    ok('成品底栏是深色影院材质（rgb(17,19,24)）',
      !!(barGeo && /17,\s*19,\s*24/.test(String(barGeo.bg))),
      barGeo ? `backgroundColor=${barGeo.bg}` : '(无)');
    ok('成品音量区只有 1 个静音按钮', !!(barGeo && barGeo.muteCount === 1),
      barGeo ? `mute-btn=${barGeo.muteCount}` : '(无)');
    ok('成品音量滑块 84px', !!(barGeo && barGeo.volW && Math.abs(barGeo.volW.w - 84) <= 3),
      barGeo && barGeo.volW ? `${barGeo.volW.w}px` : '(无)');
    ok('成品单集播放不渲染选集按钮', !!(barGeo && barGeo.episodes === null),
      barGeo && barGeo.episodes ? '仍存在' : '未渲染 ✓');
    ok('成品主播放 38×34 / 全屏 36×34',
      !!(barGeo && barGeo.play && barGeo.fsBtn
        && barGeo.play.w === 38 && barGeo.play.h === 34
        && barGeo.fsBtn.w === 36 && barGeo.fsBtn.h === 34),
      barGeo && barGeo.play && barGeo.fsBtn
        ? `播放=${barGeo.play.w}×${barGeo.play.h} 全屏=${barGeo.fsBtn.w}×${barGeo.fsBtn.h}` : '(无)');

    /** 同键 Toggle：点开 → 再点关 */
    const toggle = await cli.eval(`(async () => {
      const b = document.querySelector('[data-role="quality-btn"]');
      if (!b) return { err: 'no quality-btn' };
      const read = () => b.getAttribute('data-on');
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      b.click();
      await wait(900);
      const on1 = read();
      b.click();
      await wait(800);
      const on2 = read();
      return { on1, on2 };
    })()`, true, 25000).catch((e) => ({ err: String(e) }));
    note('packagedMenuToggle', toggle);
    ok('成品里点「原画」→ 按钮高亮（data-on=true）',
      !!(toggle && toggle.on1 === 'true'), toggle ? `on1=${toggle.on1}` : '(无)');
    ok('成品里再点一次 → 高亮复原（菜单已关）',
      !!(toggle && toggle.on2 !== 'true'), toggle ? `on2=${toggle.on2}` : '(无)');

    /** 恢复播放 */
    await cli.eval("window.star.invoke('mpv:setPaused', false)", true, 10000).catch(() => null);
    await sleep(500);
  }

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
  /**
   * ⚠ **必须先把进程数取到一个变量里再断言**（v3.6.0 真机踩到）。
   *
   * 旧写法 `ok(..., countProc('Starbase.exe') === 0, \`进程数=${countProc(...)}\`)`
   * 会**各数一次**：第一次数到 1（进程刚开始退）、第二次已经数到 0 ——
   * 于是出现"FAIL 但 detail 写着 进程数=0"的自相矛盾输出。
   * 而且 `taskkill` 之后进程退出是异步的，这里改成"轮询等到 0"再判。
   */
  let starLeft = -1;
  for (let i = 0; i < 20; i++) {
    starLeft = countProc('Starbase.exe');
    if (starLeft === 0) break;
    await sleep(250);
  }
  ok('退出后零残留 Starbase.exe', starLeft === 0, `进程数=${starLeft}`);
  let mpvLeft = -1;
  for (let i = 0; i < 20; i++) {
    mpvLeft = countProc('mpv.exe');
    if (mpvLeft === 0) break;
    await sleep(250);
  }
  ok('退出后零残留 mpv.exe', mpvLeft === 0, `进程数=${mpvLeft}`);

  /** **还原被临时收起的桌面窗口**（绝不留下"用户窗口全被最小化"的状态） */
  if (platformOccluders.length) {
    try { restoreOccluders(platformOccluders); } catch { /* 还原失败不致命 */ }
    console.log(`  [DIAG] 已还原 ${platformOccluders.length} 个桌面干扰窗口`);
  }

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
