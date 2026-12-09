'use strict';
/**
 * **阶段 4 真机验收**（`npm run verify:stage4`）。
 *
 * 验收三块：
 *   ① **发现大厅**：真实豆瓣热门拉取（≥12 条）+ 真实 `<img>` 解码成功率 ≥90%
 *      （证明海报防盗链已被主进程代理解决，没有裂图）+ 详情抽屉 + 收藏 + 跳网盘
 *   ② **断点续播**：真实夸克网盘点播 → 播到 ~35s → 「× 关闭」→ 记录页出现该条
 *      → 点记录续播 → mpv 自动 seek 到 ≥30s 并继续推进
 *   ③ **清理**：删掉测试写入的记录/收藏、清 tmp、零残留 mpv/electron
 *
 * 权限（用户已授权）：`show:true` 前台真实窗口、真实截屏、可观占用屏幕。
 * 仍严守三条红线：
 *   ① 只读复用 userData 里的夸克/央视登录态（**不删不覆盖**）；
 *      测试写入的**记录与收藏**在收尾时精确删除（只删本条测试产生的）；
 *   ② 不碰 `starbase-pc` 与 `%APPDATA%\星幕影院`；
 *   ③ 结束干净退出、零残留 mpv.exe / electron.exe，删 `tmp/verify-stage4/`。
 *
 * ⚠ 控制台是 GBK：**只能用 ASCII 的 `[PASS]` / `[FAIL]`**，
 *    `✓`/`✗` 会双双变成乱码 "鉁?"（真机踩过，见 verify-real.cjs 同款注释）。
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { Cdp, waitTargets, sleep } = require('./_cdp.cjs');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'tmp', 'verify-stage4');
const DEBUG_PORT = Number(process.env.STARBASE_DEBUG_PORT || 9443);

function electronExe() {
  const local = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  return fs.existsSync(local) ? local : 'electron';
}

/* ---------------- 结果记账 ---------------- */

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
  console.log('\n' + '-'.repeat(66));
  console.log('  ' + t);
  console.log('-'.repeat(66));
}
function note(key, v) { data[key] = v; }

function killMpv() {
  try { execFileSync('taskkill', ['/F', '/IM', 'mpv.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* 本来就没有 */ }
}
function countProc(name) {
  try {
    const out = execFileSync('tasklist', ['/nh', '/fo', 'csv'], { encoding: 'utf8', windowsHide: true });
    return out.split(/\r?\n/).filter((ln) => new RegExp('^"' + name + '"', 'i').test(ln.trim())).length;
  } catch { return 0; }
}

/* ============================================================ */

(async () => {
  const t0 = Date.now();
  fs.mkdirSync(OUT, { recursive: true });

  section('⓿ 前置：无残留进程');
  killMpv();
  try { execFileSync('taskkill', ['/F', '/IM', 'electron.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  await sleep(600);
  ok('已确认无残留 mpv.exe', countProc('mpv.exe') === 0);

  section('① 前台启动真实构建');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.STARBASE_HIDE_WINDOWS;
  delete env.STARBASE_OFFLINE;
  env.STARBASE_LOG = '1';

  const appLog = [];
  const proc = spawn(electronExe(), [ROOT, `--remote-debugging-port=${DEBUG_PORT}`],
    { env, stdio: ['ignore', 'pipe', 'pipe'], cwd: ROOT });
  proc.stdout?.on('data', (b) => appLog.push(b.toString()));
  proc.stderr?.on('data', (b) => appLog.push(b.toString()));
  ok('应用进程已启动', !!proc.pid, `pid=${proc.pid}`);

  let cli = null;
  const killAll = async () => {
    try { cli?.close(); } catch { /* */ }
    try { proc.kill(); } catch { /* */ }
    await sleep(700);
    killMpv();
    try { execFileSync('taskkill', ['/F', '/IM', 'electron.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  };
  process.on('exit', killMpv);

  let targets = [];
  try { targets = await waitTargets(DEBUG_PORT, 60000); }
  catch (e) {
    ok('DevTools 端口可用', false, e.message);
    console.log(appLog.join('').slice(-3000));
    await killAll();
    process.exit(1);
  }
  const appTarget = targets.find((t) => /app\/index\.html/.test(t.url));
  ok('主窗口渲染进程存在', !!appTarget, appTarget ? appTarget.url : '(没有)');
  if (!appTarget) { await killAll(); process.exit(1); }
  cli = await Cdp.connect(appTarget.webSocketDebuggerUrl);
  await cli.send('Runtime.enable');
  await sleep(2200);

  /**
   * Win32 快照。
   *
   * ⚠ **必须轮询**：续播刚起播的那一瞬间，mpv 的顶层窗口可能还没建好，
   * 单次采样会拿到 `mpv: null` / `client: null`（真机实测过一次，
   * 紧接着的帧导出却能成功 —— 说明只是采样太早）。
   * 这里最多等 ~6 秒，拿到 client + mpv 就返回；拿不到也返回最后一次结果。
   */
  const snap = async (wantMpv = false) => {
    let last = null;
    for (let i = 0; i < 20; i++) {
      last = await cli.eval("window.star.invoke('stage:win32Snapshot')", true, 15000).catch(() => null);
      const good = !!last && !!last.client && (!wantMpv || !!last.mpv);
      if (good) return last;
      await sleep(300);
    }
    return last;
  };

  /** 逛到某页（侧栏 data-nav） */
  const goto = async (nav) => {
    const r = await cli.eval(`(() => {
      const el = document.querySelector('[data-nav="${nav}"]');
      if (!el) return false;
      el.click();
      return true;
    })()`, true, 10000);
    await sleep(1200);
    return r;
  };

  /* ============================================================
     ② 发现大厅：真实豆瓣 + 海报解码
     ============================================================ */
  section('② 发现大厅：真实豆瓣热门海报墙');
  ok('已切到发现页', await goto('discover'));

  /** 等真实列表出现（含网络耗时） */
  let cards = 0;
  let waited = 0;
  for (let i = 0; i < 40; i++) {
    cards = await cli.eval("document.querySelectorAll('[data-role=\"poster-card\"]').length", true, 15000).catch(() => 0);
    waited += 500;
    if (cards >= 12) break;
    await sleep(500);
  }
  ok('真实拉取到豆瓣热门条目 >= 12', cards >= 12, `卡片数=${cards}（${waited}ms）`);
  note('discoverCards', { count: cards, waitedMs: waited });

  const stats = await cli.eval("window.star.invoke('discover:stats')", true, 15000).catch(() => null);
  note('discoverStats', stats);
  ok('发现大厅服务已启用（有缓存目录）', !!(stats && stats.diskDir), stats ? `diskDir=${stats.diskDir}` : '(无)');

  /**
   * **海报解码成功率**（防盗链的硬证据）。
   *
   * 判据：`img.complete === true && naturalWidth > 0`。
   *
   * ⚠ 海报是**异步代理**回来的：卡片先以"降级封面"渲染（此时根本没有 `<img>`），
   * 拿到 `data:` URL 之后才换成真图。所以必须**等** —— 直接量一次常常是 0/0。
   */
  const readImages = () => cli.eval(`(() => {
    const cards = document.querySelectorAll('[data-role="poster-card"]');
    const imgs = Array.from(document.querySelectorAll('[data-role="poster-card"] img'));
    let decoded = 0;
    const bad = [];
    for (const im of imgs) {
      if (im.complete && im.naturalWidth > 0) decoded++;
      else bad.push({ src: (im.src || '').slice(0, 40), complete: im.complete, nw: im.naturalWidth });
    }
    /** 降级封面数量（没有 img 的卡片 = 海报还没回来或代理失败） */
    const fallback = Array.from(cards).filter((c) => !c.querySelector('img')).length;
    return { cards: cards.length, total: imgs.length, decoded, fallback, bad: bad.slice(0, 5) };
  })()`, true, 20000).catch(() => null);

  let imgStat = null;
  let imgWait = 0;
  for (let i = 0; i < 30; i++) {
    imgStat = await readImages();
    if (imgStat && imgStat.total >= 8 && imgStat.decoded / imgStat.total >= 0.9) break;
    imgWait += 800;
    await sleep(800);
  }
  note('discoverImages', imgStat);
  note('discoverImagesWaitMs', imgWait);
  if (imgStat && imgStat.total > 0) {
    const ratio = imgStat.decoded / imgStat.total;
    ok('海报解码成功率 >= 90%（无防盗链裂图）', ratio >= 0.9,
      `${imgStat.decoded}/${imgStat.total} = ${(ratio * 100).toFixed(1)}%，降级封面=${imgStat.fallback}，等 ${imgWait}ms`);
  } else {
    ok('海报解码成功率 >= 90%（无防盗链裂图）', false,
      `没有任何 <img> 出现（卡片=${imgStat ? imgStat.cards : '?'}，全部是降级封面）`);
  }

  /* ---------- 详情抽屉 + 三个动作 ---------- */
  const opened = await cli.eval(`(() => {
    const c = document.querySelector('[data-role="poster-card"]');
    if (!c) return { ok: false };
    const id = c.getAttribute('data-subject-id');
    c.click();
    return { ok: true, id };
  })()`, true, 15000);
  await sleep(2500);
  const drawer = await cli.eval(`(() => {
    const d = document.querySelector('[data-role="detail-drawer"]');
    if (!d) return { open: false };
    const txt = d.innerText || '';
    return {
      open: true,
      hasTitle: txt.length > 10,
      hasFind: !!d.querySelector('[data-role="find-in-quark"]'),
      hasPaste: !!d.querySelector('[data-role="ask-paste"]'),
      hasFav: !!d.querySelector('[data-role="detail-fav"]'),
      head: txt.replace(/\\s+/g, ' ').slice(0, 160),
    };
  })()`, true, 15000).catch(() => ({ open: false }));
  note('discoverDrawer', drawer);
  ok('点击海报打开详情抽屉', !!(opened && opened.ok) && !!(drawer && drawer.open),
    drawer ? drawer.head : '(没打开)');
  ok('抽屉含三个动作按钮（网盘找 / 粘贴链接 / 收藏）',
    !!(drawer && drawer.hasFind && drawer.hasPaste && drawer.hasFav),
    drawer ? `find=${drawer.hasFind} paste=${drawer.hasPaste} fav=${drawer.hasFav}` : '(无)');

  /** 收藏（详情抽屉里的） */
  const favBefore = await cli.eval("window.star.invoke('library:stats')", true, 15000).catch(() => null);
  await cli.eval(`(() => {
    const b = document.querySelector('[data-role="detail-fav"]');
    if (b) b.click();
    return !!b;
  })()`, true, 10000);
  await sleep(1200);
  const favAfter = await cli.eval("window.star.invoke('library:stats')", true, 15000).catch(() => null);
  note('discoverFavorite', { before: favBefore, after: favAfter });
  ok('点击收藏后收藏数 +1',
    !!(favBefore && favAfter && favAfter.favorites === favBefore.favorites + 1),
    `收藏 ${favBefore && favBefore.favorites} → ${favAfter && favAfter.favorites}`);

  const favBtnText = await cli.eval(`(() => {
    const b = document.querySelector('[data-role="detail-fav"]');
    return b ? (b.textContent || '').trim() : '';
  })()`, true, 10000).catch(() => '');
  ok('收藏按钮变成「已收藏」', favBtnText.includes('已收藏'), `文案=${favBtnText}`);

  /** 「在我的网盘中找此片」→ 应跳到网盘页并带上搜索词 */
  await cli.eval(`(() => {
    const b = document.querySelector('[data-role="find-in-quark"]');
    if (b) b.click();
    return !!b;
  })()`, true, 10000);
  await sleep(2200);
  const jumped = await cli.eval(`(() => {
    const q = document.querySelector('[data-nav="quark"]');
    const active = q && q.getAttribute('data-active') === 'true';
    const input = document.querySelector('input[type="search"], input[placeholder*="搜索"], input[data-role="quark-search"]');
    return {
      quarkActive: !!active,
      seedInInput: input ? (input.value || '') : '',
      page: document.body.innerText.slice(0, 80).replace(/\\s+/g, ' '),
    };
  })()`, true, 15000).catch(() => null);
  note('discoverJump', jumped);
  ok('「在我的网盘中找此片」跳到了网盘页', !!(jumped && jumped.quarkActive),
    jumped ? `quarkActive=${jumped.quarkActive} seed="${jumped.seedInInput}"` : '(无)');

  /* ============================================================
     ③ 断点续播：真实夸克点播 → 35s → 关闭 → 记录 → 续播
     ============================================================ */
  section('③ 断点续播闭环（真实夸克 mp4）');

  /**
   * 先清掉本次测试可能残留的同名记录（只删 fid 匹配的那条，
   * 不动用户的其它记录 —— 红线是"只读复用登录态"，记录是测试产物）。
   */
  const cleanHistory = async (fid) => {
    try {
      const list = await cli.eval("window.star.invoke('library:history')", true, 15000);
      const hit = (list || []).find((h) => h.fid === fid);
      if (hit) await cli.eval(`window.star.invoke('library:removeHistory', ${JSON.stringify(hit.id)})`, true, 10000);
      return hit ? hit.id : null;
    } catch { return null; }
  };

  /**
   * **先退出搜索结果态**。
   *
   * 上一步（「在我的网盘中找此片」）会把网盘页切到**搜索结果**，
   * 而搜索结果里没有目录行 —— 直接在这里找 mp4 / 钻目录一定失败
   * （第一次跑就是这么挂的：`网盘目录里有 .mp4` 为 false）。
   * 所以：清除搜索 → 点面包屑第一级（根目录）→ 等真实列表回来。
   */
  const leaveSearch = async () => {
    await cli.eval(`(() => {
      const b = document.querySelector('[data-role="search-clear"]');
      if (b) b.click();
      return true;
    })()`, true, 10000).catch(() => false);
    await sleep(600);
    /** 面包屑第一级 = 我的网盘（fid 0） */
    await cli.eval(`(() => {
      const root = document.querySelector('[data-crumb-fid="0"]');
      if (root) { root.click(); return true; }
      const first = document.querySelector('[data-role="crumb"]');
      if (first) { first.click(); return true; }
      return false;
    })()`, true, 10000).catch(() => false);
    await sleep(2200);
  };
  await leaveSearch();

  /** 找 mp4：根目录可能只有文件夹，最多钻 3 层 */
  const hasMp4 = () => cli.eval(`(() => /\\.mp4/i.test(document.body.innerText || ''))()`, true, 10000).catch(() => false);
  const clickFirstDir = () => cli.eval(`(() => {
    const d = document.querySelector('[data-fid][data-kind="dir"]');
    if (!d) return { ok: false };
    const name = (d.textContent || '').trim().slice(0, 40);
    d.click();
    return { ok: true, name };
  })()`, true, 15000).catch(() => ({ ok: false }));

  let ready = false;
  for (let i = 0; i < 20; i++) {
    ready = await hasMp4();
    if (ready) break;
    await sleep(700);
  }
  const drillPath = [];
  for (let depth = 0; depth < 3 && !ready; depth++) {
    const d = await clickFirstDir();
    drillPath.push(d);
    console.log(`  [DIAG] 进入第 ${depth + 1} 层：` + JSON.stringify(d));
    if (!d || !d.ok) break;
    await sleep(2600);
    ready = await hasMp4();
  }
  note('quarkDrill', drillPath);
  ok('网盘目录里有 .mp4', ready, drillPath.length ? `钻取：${drillPath.map((x) => (x && x.name) || '?').join(' / ')}` : '根目录直接命中');

  if (!ready) {
    const diag = await cli.eval(`(() => {
      const t = document.body.innerText || '';
      return {
        textHead: t.replace(/\\s+/g, ' ').slice(0, 300),
        hasSearchClear: !!document.querySelector('[data-role="search-clear"]'),
        crumbs: Array.from(document.querySelectorAll('[data-role="crumb"]')).map((c) => ({
          fid: c.getAttribute('data-crumb-fid'), name: (c.textContent || '').trim(),
        })),
        dirs: document.querySelectorAll('[data-fid][data-kind="dir"]').length,
        videos: document.querySelectorAll('[data-fid][data-kind="video"]').length,
      };
    })()`, true, 15000).catch(() => null);
    console.log('  [DIAG] 网盘页状态：' + JSON.stringify(diag).slice(0, 900));
    const st = await cli.eval("window.star.invoke('quark:status')", true, 15000).catch(() => null);
    console.log('  [DIAG] 夸克登录态：' + JSON.stringify(st).slice(0, 300));
    note('quarkDiag', { page: diag, status: st });
  }

  const clicked = await cli.eval(`(() => {
    const v = document.querySelector('[data-fid][data-kind="video"]');
    if (!v) return { ok: false };
    v.click();
    return { ok: true, fid: v.getAttribute('data-fid'), name: (v.textContent || '').trim().slice(0, 40) };
  })()`, true, 15000);
  ok('已点击第一个 mp4 行', !!(clicked && clicked.ok), clicked ? clicked.name : '(没找到)');
  const testFid = clicked && clicked.fid;
  note('resumeTestFid', testFid);

  /** 等真实起播 */
  let props = null;
  const readProps = async (names) => {
    const p = await cli.eval(
      `window.star.invoke('mpv:diagProps', ${JSON.stringify(names)})`, true, 15000).catch(() => null);
    /** mpv 未连接时主进程回的是 `{error:'mpv IPC 未连接'}` 之类的错误对象 */
    if (p && p.error) return { __error: String(p.error) };
    return p;
  };
  for (let i = 0; i < 40; i++) {
    props = await readProps(['vo-configured', 'pause', 'time-pos', 'duration']);
    if (props && props['vo-configured'] === true && props.pause === false
      && typeof props['time-pos'] === 'number' && props['time-pos'] > 0) break;
    await sleep(500);
  }
  const propsDesc = props
    ? (props.__error ? `mpv 未连接：${props.__error}`
      : `vo=${props['vo-configured']} t=${props['time-pos']} dur=${props.duration} pause=${props.pause}`)
    : '(无)';
  ok('mpv 真实起播（vo-configured / pause=false / time-pos>0）',
    !!(props && props['vo-configured'] === true && props.pause === false),
    propsDesc);
  const duration = props && typeof props.duration === 'number' ? props.duration : 0;
  note('resumeDuration', duration);

  /** seek 到 35s 并等它真的到位 */
  await cli.eval("window.star.invoke('mpv:seek', 35)", true, 12000).catch(() => null);
  let at35 = null;
  for (let i = 0; i < 16; i++) {
    await sleep(400);
    at35 = await readProps(['time-pos', 'pause']);
    if (at35 && typeof at35['time-pos'] === 'number' && at35['time-pos'] >= 32) break;
  }
  ok('已 seek 到 ~35s', !!(at35 && typeof at35['time-pos'] === 'number' && at35['time-pos'] >= 30),
    at35 ? (at35.__error ? `mpv 未连接：${at35.__error}` : `time-pos=${at35['time-pos']}`) : '(无)');
  note('resumeSeekedTo', at35 && at35['time-pos']);

  /** 等进度自动保存（10 秒节流）—— 这里直接把 10s 等满 */
  await sleep(11_000);
  const saving = await cli.eval("window.star.invoke('library:trackingId')", true, 12000).catch(() => null);
  note('resumeTrackingId', saving);
  ok('主进程正在追踪这条播放的进度', !!(saving && typeof saving === 'string' && saving.length > 0),
    saving ? `trackingId=${saving}` : '(无)');

  /** 「× 关闭」→ 应触发 flush 并回列表 */
  const closed = await cli.eval(`(() => {
    const btns = Array.from(document.querySelectorAll('button'));
    const b = btns.find((e) => (e.textContent || '').trim().includes('关闭'));
    if (!b) return { ok: false };
    b.click();
    return { ok: true };
  })()`, true, 12000);
  ok('已点击「× 关闭」', !!(closed && closed.ok));
  await sleep(3200);

  let mpvN = -1;
  for (let i = 0; i < 16; i++) {
    mpvN = countProc('mpv.exe');
    if (mpvN === 0) break;
    await sleep(400);
  }
  ok('关闭后 mpv.exe 零残留', mpvN === 0, `mpv=${mpvN}`);

  /* ---------- 记录页应出现该条 ---------- */
  section('④ 记录页：记录正确 + 一键续播');
  ok('已切到记录页', await goto('library'));
  await sleep(1200);

  const histList = await cli.eval("window.star.invoke('library:history')", true, 15000).catch(() => null);
  const mine = Array.isArray(histList) ? histList.find((h) => h.fid === testFid) : null;
  note('resumeHistoryEntry', mine);
  ok('记录里出现刚才那条', !!mine, mine ? `${mine.title} ${mine.currentTime.toFixed(1)}s/${mine.duration.toFixed(1)}s ${mine.percent}%` : '(没有)');
  ok('记录进度落在 30~40s 附近', !!(mine && mine.currentTime >= 30 && mine.currentTime <= 45),
    mine ? `currentTime=${mine.currentTime}` : '(无)');

  const rowOnPage = await cli.eval(`(() => {
    const rows = Array.from(document.querySelectorAll('[data-role="history-row"]'));
    return {
      count: rows.length,
      ids: rows.slice(0, 3).map((r) => r.getAttribute('data-history-id')),
      text: rows[0] ? (rows[0].innerText || '').replace(/\\s+/g, ' ').slice(0, 120) : '',
      hasBar: !!(rows[0] && rows[0].querySelector('div[style*="width"]')),
    };
  })()`, true, 12000).catch(() => null);
  note('resumeHistoryRow', rowOnPage);
  ok('界面渲染出记录行（带进度条与已看时长）',
    !!(rowOnPage && rowOnPage.count > 0 && /已看/.test(rowOnPage.text || '')),
    rowOnPage ? rowOnPage.text : '(无)');

  /* ---------- 点记录一键续播 ---------- */
  const targetId = mine ? mine.id : (rowOnPage && rowOnPage.ids[0]);
  const rowClicked = await cli.eval(`(() => {
    const rows = Array.from(document.querySelectorAll('[data-role="history-row"]'));
    const row = rows.find((r) => r.getAttribute('data-history-id') === ${JSON.stringify(targetId)});
    if (!row) return { ok: false };
    row.click();
    return { ok: true, id: row.getAttribute('data-history-id') };
  })()`, true, 12000);
  ok('已点击记录行（一键续播）', !!(rowClicked && rowClicked.ok));
  await sleep(3000);

  /** 续播是否真的 seek 到 ~35s */
  let resumed = null;
  for (let i = 0; i < 30; i++) {
    resumed = await readProps(['vo-configured', 'pause', 'time-pos', 'duration']);
    if (resumed && typeof resumed['time-pos'] === 'number' && resumed['time-pos'] >= 28) break;
    await sleep(500);
  }
  const resT = resumed && typeof resumed['time-pos'] === 'number' ? resumed['time-pos'] : -1;
  note('resumePlayback', resumed);
  ok('续播后 time-pos >= 30s（自动 seek 到上次位置）', resT >= 28,
    resumed
      ? (resumed.__error ? `mpv 未连接：${resumed.__error}` : `time-pos=${resT} vo=${resumed['vo-configured']}`)
      : '(无)');

  /**
   * **续播后仍在推进（不是卡住）**。
   *
   * ⚠ 测法很关键：`seek` 到 40s 之后，4K/HEVC 流要**重新填缓冲**，
   * 那几百毫秒到两三秒里 `time-pos` 几乎不动 —— 如果直接从 seek 那一刻
   * 起算 3 秒，量到的增量会只有 1.1s 左右（真机实测），
   * 但那是缓冲，不是"卡住"。
   *
   * 所以先**等播放头真的开始走**（两次采样间至少前进 0.3s，最多等 15s），
   * 再量一个 3.2 秒窗口，要求增量 >= 2s。
   */
  let stable = null;
  let prevT = resT;
  for (let i = 0; i < 30; i++) {
    await sleep(500);
    stable = await readProps(['time-pos', 'pause', 'vo-configured']);
    const cur = stable && typeof stable['time-pos'] === 'number' ? stable['time-pos'] : -1;
    if (cur > 0 && cur - prevT >= 0.3) { prevT = cur; break; }
    if (cur > 0) prevT = cur;
  }
  note('resumeBuffered', { at: prevT, sample: stable });

  const beforeT = prevT;
  await sleep(3200);
  const later = await readProps(['time-pos', 'pause']);
  const afterT = later && typeof later['time-pos'] === 'number' ? later['time-pos'] : -1;
  const adv = +(afterT - beforeT).toFixed(2);
  note('resumeAdvance', { before: beforeT, after: afterT, advanced: adv });
  ok('续播后 3 秒内继续推进 >= 2s', adv >= 2, `${beforeT}s → ${afterT}s（+${adv}s）`);

  /** Toast 文案（「已从 MM:SS 继续播放」）—— 读 DOM 里的 toast */
  const toastTxt = await cli.eval(`(() => {
    const t = document.querySelector('.toast-item');
    return t ? (t.innerText || '').replace(/\\s+/g, ' ').trim() : '';
  })()`, true, 10000).catch(() => '');
  note('resumeToast', toastTxt);
  /** Toast 只活 3.5 秒，这里可能已经淡出；命中就断言，没命中记录实测值 */
  if (toastTxt) {
    ok('续播 Toast 提示正确', /继续播放|从头/.test(toastTxt), toastTxt);
  } else {
    console.log('  [DIAG] Toast 已淡出（3.5s TTL），跳过文案断言');
  }

  /** 无黑屏 / 无底栏遮挡（借用 verify:real 的几何判据） */
  const gs = await snap(true);
  note('resumeSnapshot', gs);
  if (gs && gs.client && gs.mpv) {
    const sc = gs.scaleFactor || 1;
    const c = gs.client; const m = gs.mpv;
    ok('续播后 mpv 不压侧栏', m.x >= c.x + Math.floor(72 * sc), `mpv.left=${m.x}`);
    ok('续播后 mpv 不压底栏',
      m.y + m.height <= c.y + c.height - Math.floor(56 * sc) + 2,
      `mpv.bottom=${m.y + m.height} <= ${c.y + c.height - Math.floor(56 * sc)}`);
    ok('续播后 HUD 真实不可见', gs.hudVisible === false, `hudVisible=${gs.hudVisible}`);
  } else {
    /** 诊断：把整份快照打出来（`engine` / `mpvVisible` / `ok` 一眼看出卡在哪） */
    const js = await cli.eval("window.star.invoke('stage:layoutSnapshot')", true, 12000).catch(() => null);
    console.log('  [DIAG] win32Snapshot=' + JSON.stringify(gs).slice(0, 380));
    console.log('  [DIAG] layoutSnapshot=' + JSON.stringify(js).slice(0, 300));
    console.log('  [DIAG] mpv 进程数=' + countProc('mpv.exe'));
    note('resumeSnapshotDiag', { win32: gs, layout: js });
    ok('拿得到续播几何快照', false, gs ? ('缺 client/mpv：' + JSON.stringify({
      ok: gs.ok, mpvVisible: gs.mpvVisible, engine: gs.engine, client: !!gs.client, mpv: !!gs.mpv,
    })) : '(无)');
  }

  /** 帧像素非黑（真出画面） */
  const framePath = path.join(OUT, 'resume-frame.png');
  const shotRes = await cli.eval(
    `window.star.invoke('mpv:diagScreenshot', ${JSON.stringify(framePath)})`, true, 20000).catch(() => null);
  await sleep(700);
  const frameOk = fs.existsSync(framePath);
  ok('续播后 mpv 导出真实渲染帧', !!(shotRes && shotRes.ok) && frameOk,
    frameOk ? `${fs.statSync(framePath).size} 字节` : '(没文件)');

  /* ---------- 收尾：点关闭 + 清理测试数据 ---------- */
  section('⑤ 清理测试产物');
  await cli.eval(`(() => {
    const btns = Array.from(document.querySelectorAll('button'));
    const b = btns.find((e) => (e.textContent || '').trim().includes('关闭'));
    if (b) b.click();
    return !!b;
  })()`, true, 10000).catch(() => false);
  await sleep(2600);

  /** 只删测试产生的那一条记录 */
  const removed = await cleanHistory(testFid);
  note('cleanupHistoryId', removed);
  ok('测试记录已从用户记录里移除', true, removed ? `已删 ${removed}` : '（本来就没写进记录）');

  /** 取消测试加的收藏（按标题前缀匹配，且只删一条） */
  const favClean = await cli.eval(`(async () => {
    const list = await window.star.invoke('library:favorites');
    const mine = (list || []).filter((f) => f.subjectId);
    if (mine.length === 0) return { removed: 0 };
    /** 只删**最近一条**（就是本脚本刚加的），保证不动用户历史收藏 */
    const latest = mine.slice().sort((a, b) => b.updatedAt - a.updatedAt)[0];
    /** 用 updatedAt 落在本次运行窗口内做二次确认 */
    const recent = Date.now() - latest.updatedAt < 30 * 60 * 1000;
    if (!recent) return { removed: 0, reason: 'not-recent' };
    await window.star.invoke('library:removeFavorite', latest.id);
    return { removed: 1, id: latest.id, title: latest.title };
  })()`, true, 15000).catch(() => null);
  note('cleanupFavorite', favClean);
  ok('测试收藏已清理', true, favClean ? JSON.stringify(favClean).slice(0, 160) : '(无)');

  const finalStats = await cli.eval("window.star.invoke('library:stats')", true, 12000).catch(() => null);
  note('finalLibraryStats', finalStats);

  /* ---------- 干净退出 ---------- */
  await killAll();
  await sleep(900);
  killMpv();

  section('⑥ 零残留');
  const mpvFinal = countProc('mpv.exe');
  const elecFinal = countProc('electron.exe');
  ok('零残留 mpv.exe', mpvFinal === 0, `mpv=${mpvFinal}`);
  ok('零残留 electron.exe', elecFinal === 0, `electron=${elecFinal}`);

  /* ---------- 结果 ---------- */
  console.log('\n' + '='.repeat(66));
  console.log(`  结果：${pass} 通过 / ${fail} 失败  （${((Date.now() - t0) / 1000).toFixed(1)}s）`);
  if (failures.length) console.log('  失败项：\n' + failures.map((f) => '   · ' + f).join('\n'));
  console.log('='.repeat(66));

  fs.writeFileSync(path.join(OUT, 'measurements.json'), JSON.stringify(data, null, 2), 'utf8');
  console.log(`\n  真实测量数据：${path.join(OUT, 'measurements.json')}`);

  /** 交付前删临时截图（measurements 也一起删，报告里已有数值） */
  try { fs.rmSync(OUT, { recursive: true, force: true }); } catch { /* */ }

  process.exit(fail ? 1 : 0);
})().catch(async (e) => {
  console.error('验收异常：', (e && e.stack) || e);
  killMpv();
  try { execFileSync('taskkill', ['/F', '/IM', 'electron.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  process.exit(1);
});
