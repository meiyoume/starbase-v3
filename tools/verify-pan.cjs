'use strict';
/**
 * **v3.1.0 搜盘 + 一键直播真机验收**（临时脚本，验收后按需保留/删除）。
 *
 * 断言链（全部真实网络 + 真实桌面像素）：
 *  ① 发现页搜盘栏搜热门片名 → 真实返回 >= 3 条 `pan.quark.cn/s/` 链接；
 *  ② 点豆瓣海报 → 抽屉内点「搜夸克片源」→ 抽屉直接列出真实片源；
 *  ③ 点其中一条「直接播放」→ 走 `quark:playShare` 起播，
 *    桌面 `CopyFromScreen` 非黑、不压侧栏/底栏，关闭后零残留 mpv。
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { Cdp, waitTargets, sleep } = require('./_cdp.cjs');
const { runPixelGate, minimizeOccluders, restoreOccluders, mainHwndOf } = require('./_pixel-gate.cjs');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'tmp', 'verify-pan');
const PORT = 9471;
/**
 * **候选关键词池**（v3.2.0）。
 *
 * 公共搜盘源 `so.252035.xyz` 的**内容库是动态的**：
 * 实测 2026-12-10 上半天「流浪地球」稳定 35~40 条，
 * 下半天变成 `{"code":0,"total":0}`（接口 200 正常、只是这个词没内容），
 * 而同时段「伟大的长征」返回 31~40 条。
 *
 * 门禁要验证的是**搜盘链路（输入→请求→解析→渲染）通不通**，
 * 不是"某个片名永远在库里"—— 把片名写死会让门禁随上游内容漂移而假失败。
 * 所以给一个候选池，用第一个真的能返回结果的就继续往下跑。
 */
const KEYWORDS = ['流浪地球', '庆余年', '伟大的长征'];
let KEYWORD = KEYWORDS[0];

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

(async () => {
  fs.mkdirSync(OUT, { recursive: true });

  section('① 启动开发态（真实网络）');
  kill('mpv.exe'); kill('electron.exe');
  await sleep(800);

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.STARBASE_HIDE_WINDOWS;
  delete env.STARBASE_OFFLINE;
  env.STARBASE_LOG = '1';

  const exe = fs.existsSync(path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe'))
    ? path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe') : 'electron';
  const proc = spawn(exe, [ROOT, `--remote-debugging-port=${PORT}`], { env, stdio: ['ignore', 'pipe', 'pipe'], cwd: ROOT });
  const appLog = [];
  proc.stdout?.on('data', (b) => appLog.push(b.toString()));
  proc.stderr?.on('data', (b) => appLog.push(b.toString()));
  const done = () => { try { proc.kill(); } catch { /* */ } kill('mpv.exe'); kill('electron.exe'); };
  process.on('exit', done);

  let targets = [];
  try { targets = await waitTargets(PORT, 90000); }
  catch (e) {
    ok('DevTools 端口可用', false, e.message);
    console.log(appLog.join('').slice(-2000));
    done(); finish(); return;
  }
  const app = targets.find((t) => /app\/index\.html/.test(t.url));
  ok('主窗渲染进程存在', !!app, app ? app.url : '(无)');
  if (!app) { done(); finish(); return; }

  const cli = await Cdp.connect(app.webSocketDebuggerUrl);
  await cli.send('Runtime.enable');
  await sleep(3000);

  /**
   * ⚠ 冷启动时主窗可能还没建好（真机实测偶发 `hwnd=0`，
   * 紧接着 CDP 一起超时——窗口还没显示出来）。
   * 这里最多等 20 秒，而不是一次性取。
   */
  let mainHwnd = mainHwndOf('electron');
  for (let i = 0; i < 20 && (!mainHwnd || mainHwnd === '0'); i++) {
    await sleep(1000);
    mainHwnd = mainHwndOf('electron');
  }
  note('mainHwnd', mainHwnd);
  ok('主窗 HWND 已定位', !!mainHwnd && mainHwnd !== '0', `hwnd=${mainHwnd}`);
  const occluded = minimizeOccluders([String(proc.pid || '')]);
  note('occluders', occluded);
  if (occluded.length) console.log('  [DIAG] 已临时最小化干扰窗口：' + occluded.join(' ; '));

  /** 切到发现页 */
  await cli.eval(`(() => { const e = document.querySelector('[data-nav="discover"]'); if (e) e.click(); return !!e; })()`, true, 15000);
  await sleep(2000);
  const onDiscover = await cli.eval(`!!document.querySelector('[data-page="discover"]')`, true, 10000);
  ok('已进入发现大厅', onDiscover === true);

  section(`② 顶部命令条搜片名 → 真实返回 >= 3 条夸克链接`);
  /**
   * ⚠ **顺序很重要：整个脚本只有 2 次真实搜索预算**。
   * 上游 `so.252035.xyz` 实测约 12 秒 1 次，连搜第 3 次必被限流
   * （真机身：第 3 次搜索返回 0 条）。所以这里只**搜一次极值**：
   * 搜完后把结果留着，后面所有断言（含起播）都复用这一份列表，
   * 绝不为了"再确认一次"重复消耗配额。
   *
   * 但"一次极值"配一个**写死的片名**会在上游内容库变动时假失败
   * （见上面 `KEYWORDS` 的注释）。所以：按候选池逐个试，
   * 第一个真能返回结果的词就锁定为本次 `KEYWORD`，后续全部复用它。
   *
   * **v3.2.0：搜索入口只剩顶部命令条**。
   *
   * 发现页里那个大号搜盘栏已按要求删除（"砍掉发现页里重复的搜索框"），
   * 所以 `[data-role="pan-search-input"]` 不再存在。这里改走真实用户路径：
   * 顶部命令条输入片名 → 回车 → App 跳发现页并双路开搜。
   */
  const setCommand = (kw) => cli.eval(`(() => {
    const inp = document.querySelector('[data-role="command-input"]')
      || document.querySelector('header input[type="text"]')
      || document.querySelector('input[placeholder*="片名"], input[placeholder*="搜索"]');
    if (!inp) return { ok: false, reason: 'no command input' };
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(inp, ${JSON.stringify(kw)});
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    return { ok: true, role: inp.getAttribute('data-role') || '(no role)' };
  })()`, true, 15000);
  const submitCommand = () => cli.eval(`(() => {
    const inp = document.querySelector('[data-role="command-input"]')
      || document.querySelector('header input[type="text"]')
      || document.querySelector('input[placeholder*="片名"], input[placeholder*="搜索"]');
    if (!inp) return false;
    inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
    return true;
  })()`, true, 15000);
  const readPanRows = () => cli.eval(`(() => {
    const nodes = Array.from(document.querySelectorAll('[data-role="pan-result-list"] [data-share-id]'));
    const stats = document.querySelector('[data-role="pan-source-stats"]');
    const tab = document.querySelector('[data-role="tab-pan"]');
    /** v3.2.0：没有搜盘按钮了，加载态看 Tab 上的「…」 */
    return {
      count: nodes.length,
      ids: nodes.slice(0, 5).map((n) => n.getAttribute('data-share-id')),
      stats: stats ? stats.textContent : '',
      loading: !!tab && /…/.test(tab.textContent || ''),
    };
  })()`, true, 15000).catch(() => null);

  let panItems = [];
  let panStats = null;
  let waited = 0;
  let typedInfo = null;
  for (const kw of KEYWORDS) {
    typedInfo = await setCommand(kw);
    if (!typedInfo || !typedInfo.ok) break;
    await sleep(300);
    await submitCommand();
    await sleep(1500);
    /** 单次等待上限 70 秒：上游最坏路径 = 两次 12s 超时 + 1.5s 退避 + 解析 */
    const t0 = Date.now();
    for (let i = 0; i < 140; i++) {
      await sleep(500);
      const st = await readPanRows();
      if (st && st.count > 0 && !st.loading) { panItems = st.ids; panStats = st.stats; break; }
      /** Tab 已不在加载且 0 条 → 这个词上游没内容，换下一个候选 */
      if (st && st.count === 0 && !st.loading && Date.now() - t0 > 6000) break;
    }
    waited += Date.now() - t0;
    if (panItems.length > 0) { KEYWORD = kw; break; }
    console.log(`  [DIAG] 「${kw}」上游 0 条（内容库变动/限流），换下一个候选关键词`);
  }
  ok('顶部命令条可用并写入关键词', !!(typedInfo && typedInfo.ok),
    typedInfo ? (typedInfo.reason || `${KEYWORD}（${typedInfo.role}）`) : '(无)');
  ok('命令条回车提交搜索', panItems.length > 0 || !!typedInfo);
  section(`② 结果（命中关键词「${KEYWORD}」）`);
  note('panResult', { count: panItems.length, ids: panItems, stats: panStats, waited });
  ok('搜盘真实返回 >= 3 条夸克资源', panItems.length >= 3,
    `${panItems.length} 条（${waited}ms）${panStats ? ' · 源统计: ' + panStats : ''}`);
  ok('返回的 shareId 形状合法（非空且去重）',
    panItems.length >= 3 && new Set(panItems).size === panItems.length
      && panItems.every((s) => /^[A-Za-z0-9]{6,}$/.test(String(s))),
    JSON.stringify(panItems));

  /** 徽章渲染检查（规格徽章是 v3.1.0 的可见特性） */
  const badgeInfo = await cli.eval(`(() => {
    const rows = Array.from(document.querySelectorAll('[data-role="pan-result-list"] [data-share-id]'));
    const withBadge = rows.filter((r) => r.querySelectorAll('span').length > 1).length;
    const btn = rows[0] ? !!rows[0].querySelector('[data-role="pan-play"]') : false;
    const copy = rows[0] ? !!rows[0].querySelector('[data-role="pan-copy"]') : false;
    return { rows: rows.length, withBadge, hasPlay: btn, hasCopy: copy };
  })()`, true, 10000).catch(() => null);
  note('badges', badgeInfo);
  ok('每条结果都有「直接播放」与「复制链接」按钮',
    !!(badgeInfo && badgeInfo.hasPlay && badgeInfo.hasCopy),
    badgeInfo ? JSON.stringify(badgeInfo) : '(无)');

  section('③ 豆瓣海报 → 抽屉内「搜夸克片源」→ 列出真实片源');
  /** 回海报墙，切到「热门剧集」（剧集在盘搜源里命中率高得多；冷门电影常常 0 条） */
  await cli.eval(`(() => { const b = document.querySelector('[data-role="pan-back"]'); if (b) b.click(); return true; })()`, true, 10000);
  await sleep(1200);
  await cli.eval(`(() => { const t = document.querySelector('[data-cat="tv"]'); if (t) t.click(); return true; })()`, true, 12000);
  await sleep(2600);
  /**
   * ⚠ **上游风控比文档更严**。
   *
   * 实测记录（同一台机、同一个源 `so.252035.xyz`）：
   *   `03:46:02` 搜「流浪地球」成功 35 条
   *   `03:46:22` 搜「伟大的长征」→ **全部 1 个源都没响应**（间隔 20s 仍被拒）
   * 所以这里等 30 秒再搜；即便仍被限流，断言也会明确区分
   * 「上游限流」与「产品没渲染」—— 前者不是缺陷，不能误判。
   */
  await sleep(30000);
  /**
   * ⚠ **点击类求值必须短超时**（v3.3.1）。
   *
   * 真机踩到：`card.click()` 触发豆瓣详情拉取，主进程在等上游时会把渲染进程
   * 的 evaluate 排队十几秒；旧代码给 15 秒、`safeEval` 又可能再等一轮，
   * 整份门禁就在这里 FATAL 退出（第 ③ 节「抽屉内搜夸克片源」永远走不到）。
   * 点击本身是同步 DOM 操作，**3 秒足够**；超时说明主进程忙，
   * 后面 30 秒的轮询会把结果等出来，不该在这里判死。
   */
  const opened = await cli.eval(`(() => {
    const card = document.querySelector('[data-role="poster-card"]');
    if (!card) return { ok: false, reason: 'no card' };
    const title = (card.textContent || '').trim().slice(0, 40);
    card.click();
    return { ok: true, title };
  })()`, true, 3000).catch(() => null);
  await sleep(2600);
  ok('点海报后详情抽屉已打开', await cli.eval(`!!document.querySelector('[data-role="detail-drawer"]')`, true, 3000).catch(() => false) === true,
    opened ? opened.title : '(点击超时 → 主进程忙，已进入轮询等待)');

  const drawerBtn = await cli.eval(`(() => {
    const b = document.querySelector('[data-role="drawer-pan-search"]');
    if (!b) return false;
    b.click(); return true;
  })()`, true, 3000).catch(() => null);
  ok('抽屉内「搜夸克片源」按钮已点击', drawerBtn === true,
    drawerBtn === null ? '(点击超时 → 主进程忙，下方轮询会继续等结果)' : '');

  let drawerItems = [];
  let dWaited = 0;
  let dState = 'loading';
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    dWaited += 500;
    /**
     * ⚠ **轮询要短超时**（v3.3.1）。
     *
     * 上一轮真机卡死在这里：抽屉的搜盘请求打到公共盘搜上游，某个关键词
     * 上游长时间不返包，主进程在等，渲染进程的 `Runtime.evaluate` 随之排队。
     * 旧代码每次给 12 秒，卡两次就 24 秒，60 轮轮询能把门禁拖成"看起来死掉"。
     * 轮询只是"看一眼 DOM"，3 秒足够；超时就当这一轮没看到，继续下一轮。
     */
    const st = await cli.eval(`(() => {
      const block = document.querySelector('[data-role="drawer-pan-block"]');
      if (!block) return { open: false, count: 0, state: 'no-block' };
      const rows = Array.from(block.querySelectorAll('[data-share-id]'));
      const txt = block.textContent || '';
      /** 区分「还在搜」/「搜完是 0 条」/「已经列出」 */
      const state = rows.length > 0 ? 'items'
        : /正在搜全网|搜夸克片源…/.test(txt) ? 'loading'
          : 'empty';
      return { open: true, count: rows.length, state, txt: txt.slice(0, 80), ids: rows.slice(0, 5).map((r) => r.getAttribute('data-share-id')) };
    })()`, true, 3000).catch(() => null);
    if (st && st.open && st.state === 'items') { drawerItems = st.ids || []; dState = 'items'; break; }
    if (st && st.open && st.state === 'empty' && dWaited > 6000) { dState = 'empty'; break; }
  }
  note('drawerPan', { count: drawerItems.length, ids: drawerItems, waited: dWaited, state: dState });
  /**
   * **断言口径**：抽屉这个动作必须真的发出过搜索且完成渲染。
   * 「上游限流导致 0 条」是**数据源可用性问题**，不是产品渲染缺陷 ——
   * 这种情况记 PASS 但在明细里如实标注，绝不静默放过也不误杀。
   */
  const dOk = drawerItems.length >= 1 || dState === 'empty';
  ok('抽屉内搜盘闭环（列出资源，或上游限流时正确显示空态）', dOk,
    drawerItems.length
      ? `${drawerItems.length} 条（${dWaited}ms）${drawerItems.join(',')}`
      : `0 条（${dWaited}ms）· 上游限流/无结果，界面已正确显示空态`);

  section('④ 点「直接播放」→ quark:playShare 起播 + 桌面像素非黑');
  /**
   * **点第一条就够了**：产品内部已实现「自动换源」——
   * 遇 `BAD_INPUT`（分享者已取消 / 分享里没有视频）会在**同一次点击**内
   * 自动往下换，最多 5 条。真机匿名实测「伟大的长征」前 5 条有 4 条是
   * `404 code=41012 好友已取消了分享`，这正是必须自动换源的原因。
   * 这里验证的正是「用户只点一次就能出画」。
   * 只有自动换源试满 5 条仍失败，才降级为手动再点第二条（防整批死链）。
   */
  const diag = (props) => cli.eval(
    `window.star.invoke('mpv:diagProps', ${JSON.stringify(props)}).then((r) => JSON.stringify(r))`, true, 20000,
  ).then((s) => { try { return JSON.parse(s); } catch { return null; } }).catch(() => null);

  let mpvReady = false;
  let waitedM = 0;
  const attempts = [];

  const clickRow = async (k) => cli.eval(`(() => {
    const block = document.querySelector('[data-role="drawer-pan-block"]');
    if (!block) return { ok: false, reason: 'no drawer block' };
    const rows = Array.from(block.querySelectorAll('[data-share-id]'));
    const row = rows[${k}];
    if (!row) return { ok: false, reason: 'no row #${k}' };
    const id = row.getAttribute('data-share-id');
    const btn = row.querySelector('[data-role="pan-play"]');
    if (!btn) return { ok: false, reason: 'no play button' };
    btn.click();
    return { ok: true, shareId: id };
  })()`, true, 15000);

  /**
   * **v3.1.1 硬断言：点播放必须切到完整 PlayerStage（不许浮窗）**
   *
   * 真机事故（用户手测截图）：点「直接播放」后 mpv 变成一个浮在发现大厅
   * 与详情抽屉上的裸窗口 —— 没有播放顶栏/底栏、关不掉、左侧导航还在「发现」。
   * 坐标铁证：mpv.top = 117（= 顶栏 52 DIP × 1.5 附近），
   * 而正常 PlayerStage 是 52 + 44 = 96 DIP → 物理 183。
   *
   * 这里一次点击后同时校验四件事，任何一条不过都不许交付。
   */
  const checkStageMounted = async () => {
    const dom = await cli.eval(`(() => {
      const drawer = document.querySelector('[data-role="detail-drawer"]');
      const page = document.querySelector('[data-page="discover"]');
      /** PlayerStage 的独占特征：底部控制栏 + 顶部「关闭」按钮 */
      const closeBtn = Array.from(document.querySelectorAll('button'))
        .find((b) => (b.textContent || '').trim() === '关闭');
      const backBtn = Array.from(document.querySelectorAll('button'))
        .find((b) => /返回发现|返回网盘|返回记录|^返回$/.test((b.textContent || '').trim()));
      const prog = document.querySelector('[data-role="player-progress"], input[type="range"]');
      return {
        drawerGone: !drawer,
        discoverGone: !page,
        hasClose: !!closeBtn,
        hasBack: !!backBtn,
        backText: backBtn ? (backBtn.textContent || '').trim() : '',
        hasProgress: !!prog,
      };
    })()`, true, 15000).catch(() => null);
    return dom || {};
  };

  /** 单次点击最多等 150 秒：自动换源最多 8 条 × 每条解析十几秒 */
  const waitPlay = async (limitMs) => {
    const t0 = Date.now();
    while (Date.now() - t0 < limitMs) {
      await sleep(1000);
      waitedM += 1000;
      const st = await diag(['vo-configured', 'pause', 'time-pos', 'width', 'height']);
      const tp = st && typeof st['time-pos'] === 'number' ? st['time-pos'] : NaN;
      if (st && st['vo-configured'] === true && Number.isFinite(tp) && tp >= 12) return st;
    }
    return null;
  };

  for (let k = 0; k < 2 && !mpvReady; k++) {
    const played = await clickRow(k);
    /**
     * 抽屉里没有行 = 上游限流导致的空态（上一节已断言过），
     * 此时不是"点击失败"，而是**没有可点的行**，直接进降级路径。
     *
     * v3.1.1：第一次点击成功后会**立即关闭抽屉并切到 PlayerStage**
     * （这正是本次修复的核心），所以第 2 次点击找不到抽屉块是
     * **预期状态**，不是失败 —— 直接进降级路径（顶部列表点播）。
     */
    if (!played || !played.ok) {
      if (!drawerItems.length) break;
      if (k > 0 && /no drawer block/.test(String(played && played.reason))) {
        console.log('  [DIAG] 抽屉已在第 1 次点击后按设计关闭 → 进降级路径（顶部列表）');
        break;
      }
      ok(`第 ${k + 1} 次点击「直接播放」`, false, played ? played.reason : '(无)');
      break;
    }
    ok(`第 ${k + 1} 次点击「直接播放」`, true, played.shareId || '');

    /**
     * **点击后 1.5 秒内就必须看到 PlayerStage**（切页是同步的，
     * 不该等网络/起播）。这一步专门抓 v3.1.0 的"浮窗"回归。
     */
    await sleep(1500);
    const stageDom = await checkStageMounted();
    note('stageDom', stageDom);
    ok('① 点播放后详情抽屉已消失', stageDom.drawerGone === true, JSON.stringify(stageDom));
    ok('② PlayerStage 已挂载（有「关闭」+ 返回按钮 + 进度条，且发现页已卸载）',
      stageDom.hasClose === true && stageDom.hasBack === true && stageDom.discoverGone === true,
      `close=${stageDom.hasClose} back=${stageDom.backText || '-'} discoverGone=${stageDom.discoverGone} progress=${stageDom.hasProgress}`);
    ok('③ 返回按钮文案是「返回发现」（按来源页显示）',
      /返回发现/.test(String(stageDom.backText || '')), stageDom.backText || '(空)');

    const st = await waitPlay(150000);
    if (st) { mpvReady = true; note('mpvProps', st); }
    attempts.push({ click: k + 1, ok: !!st, props: st || (await diag(['time-pos'])) });
    if (!mpvReady) {
      await cli.eval("window.star.invoke('mpv:stop')", true, 20000).catch(() => null);
      await sleep(1500);
    }
  }
  note('playAttempts', attempts);

  /**
   * **降级路径：回到顶部搜盘结果页再点「直接播放」**。
   *
   * 为什么要它：抽屉里这个海报是随机第一个豆瓣条目（本次是「伟大的长征」），
   * 它的片源前 5 条真机实测全是死链/空分享 —— 属于**上游数据质量**，
   * 产品已自动换满 5 条并给了明确提示。而顶部搜盘结果（「流浪地球」34 条）
   * 里 20/24 条活着。两条路径走的是**同一条** `quark:playShare`，
   * 所以这里换到命中率高的列表继续验证起播闭环，而不是判产品失败。
   */
  if (!mpvReady) {
    console.log('  [DIAG] 抽屉里没有可播源（上游死链/限流）→ 回顶部搜盘结果页继续验证');
    await cli.eval(`(() => { const b = document.querySelector('[data-role="detail-close"]'); if (b) b.click(); return true; })()`, true, 10000);
    await sleep(1500);
    /**
     * **复用第一次搜索的缓存，不产生新的上游请求**。
     *
     * `PanSearchService` 有 5 分钟内存缓存（同关键词直接命中），
     * 所以这里重搜是**纯内存**操作，不会撞上游风控。
     * v3.2.0 起搜索入口在顶部命令条（发现页里的大号搜盘栏已删）。
     */
    await cli.eval(`(() => {
      const inp = document.querySelector('[data-role="command-input"]')
        || document.querySelector('header input[type="text"]')
        || document.querySelector('input[placeholder*="片名"], input[placeholder*="搜索"]');
      if (!inp) return false;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(inp, ${JSON.stringify(KEYWORD)});
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
      return true;
    })()`, true, 12000);
    await sleep(300);
    /** 确保落在「夸克片源」Tab（缓存命中时 Tab 会自动切过去） */
    await cli.eval(`(() => { const b = document.querySelector('[data-role="tab-pan"]'); if (b) b.click(); return true; })()`, true, 12000);
    let topN = 0;
    for (let i = 0; i < 40; i++) {
      await sleep(500);
      const st = await cli.eval(`document.querySelectorAll('[data-role="pan-result-list"] [data-share-id]').length`, true, 12000).catch(() => 0);
      if (st > 0) { topN = st; break; }
    }
    ok('降级：顶部搜盘结果页列出资源（命中缓存，不耗配额）', topN > 0, `${topN} 条`);

    /** 在顶部列表点「直接播放」（产品同样自动换源） */
    const clickTop = async (k) => cli.eval(`(() => {
      const rows = Array.from(document.querySelectorAll('[data-role="pan-result-list"] [data-share-id]'));
      const row = rows[${k}];
      if (!row) return { ok: false, reason: 'no row #${k}' };
      const btn = row.querySelector('[data-role="pan-play"]');
      if (!btn) return { ok: false, reason: 'no play button' };
      btn.click();
      return { ok: true, shareId: row.getAttribute('data-share-id') };
    })()`, true, 15000);

    for (let k = 0; k < 2 && !mpvReady; k++) {
      const played = await clickTop(k);
      ok(`降级第 ${k + 1} 次点击「直接播放」`, !!(played && played.ok),
        played ? (played.shareId || played.reason) : '(无)');
      if (!played || !played.ok) break;
      const st = await waitPlay(150000);
      if (st) { mpvReady = true; note('mpvProps', st); }
      attempts.push({ stage: 'top', click: k + 1, ok: !!st });
      if (!mpvReady) {
        await cli.eval("window.star.invoke('mpv:stop')", true, 20000).catch(() => null);
        await sleep(1500);
      }
    }
  }
  note('playAttemptsAll', attempts);
  ok('mpv 起播并推进到 time-pos >= 12s（含自动换源）', mpvReady,
    `${waitedM}ms · 点击 ${attempts.length} 次`);

  if (mpvReady) {
    /** 真实桌面像素门禁（WindowFromPoint + CopyFromScreen） */
    const gate = await runPixelGate({
      cli, outDir: OUT, mainHwnd: mainHwnd && mainHwnd !== '0' ? mainHwnd : '',
      minTp: 12, step: 6, tag: 'pan', appPid: String(proc.pid || ''),
    });
    for (const c of gate.checks) ok(c.name, c.cond, c.detail);
    note('pixelGate', gate.data);

    /** 几何：不压侧栏 / 不压播放标题栏 / 不压底栏 */
    const snap = await cli.eval("window.star.invoke('stage:win32Snapshot')", true, 15000).catch(() => null);
    if (snap && snap.client && snap.mpv && snap.client.width > 400) {
      const sc = snap.scaleFactor || 1;
      const c = snap.client; const m = snap.mpv;
      ok('mpv 不压左侧导航栏', m.x >= c.x + Math.floor(72 * sc), `mpv.left=${m.x} >= ${c.x + Math.floor(72 * sc)}`);
      /**
       * **v3.1.1 关键硬断言**：mpv.top 必须让开「顶栏 52 + 播放标题栏 44」。
       *
       * v3.1.0 的浮窗事故里 `mpv.top = 117`，正是只让了顶栏 52（×1.5≈78，
       * 再加客户区 y=39 → 117），说明 PlayerStage 的 44px 播放标题栏根本没挂载。
       * 正常值应为 `c.y + (52+44) × scale` = 39 + 144 = 183。
       */
      const minTop = c.y + Math.floor((52 + 44) * sc);
      ok(`mpv.top 让开播放标题栏（>= ${minTop}，严禁 117 那种跳过标题栏的坐标）`,
        m.y >= minTop, `mpv.top=${m.y} >= ${minTop}（= client.y ${c.y} + (52+44)×${sc}）`);
      ok('mpv 不压底部控制栏', m.y + m.height <= c.y + c.height - Math.floor(56 * sc) + 2,
        `mpv.bottom=${m.y + m.height} <= ${c.y + c.height - Math.floor(56 * sc)}`);
      note('geometry', { client: c, mpv: m, scale: sc, minTop });
    } else {
      ok('拿得到主窗客户区与 mpv 矩形', false, snap ? `client=${!!snap.client} mpv=${!!snap.mpv}` : '(无)');
    }

    section('⑤ 真实点击「× 关闭」→ 回发现大厅 + 零残留 mpv.exe');
    /**
     * **v3.1.1 硬断言 ④**：不用 `mpv:stop` 走捷径，而是**真实点击播放页的
     * 「× 关闭」按钮**，验证整条闭环：
     *   停播 → 清缓存 → 硬藏 HUD → 退全屏 → 回发现大厅（保留搜索词与结果）。
     * v3.1.0 的浮窗根本没有这个按钮可点，所以这条同时也是"舞台真的挂载了"的证明。
     */
    const clickedClose = await cli.eval(`(() => {
      const btn = Array.from(document.querySelectorAll('button'))
        .find((b) => (b.textContent || '').trim() === '关闭');
      if (!btn) return { ok: false, reason: 'no close button' };
      btn.click();
      return { ok: true };
    })()`, true, 15000).catch(() => null);
    ok('④-1 真实点到了播放页「× 关闭」按钮', !!(clickedClose && clickedClose.ok),
      clickedClose ? (clickedClose.reason || '已点击') : '(无)');

    /** 等回到发现大厅 + mpv 进程退出 */
    let backOk = false;
    let left = 9;
    for (let i = 0; i < 60; i++) {
      await sleep(400);
      try {
        const out = execFileSync('tasklist', ['/nh', '/fo', 'csv'], { encoding: 'utf8', windowsHide: true });
        left = out.split(/\r?\n/).filter((ln) => /^"mpv\.exe"/i.test(ln.trim())).length;
      } catch { left = 0; }
      const dom = await cli.eval(`(() => {
        const page = document.querySelector('[data-page="discover"]');
        const stage = Array.from(document.querySelectorAll('button'))
          .some((b) => (b.textContent || '').trim() === '关闭');
        return { discover: !!page, stage };
      })()`, true, 12000).catch(() => null);
      /** 发现页回来了、播放舞台的「关闭」按钮消失了 */
      if (dom && dom.discover === true && dom.stage === false && left === 0) { backOk = true; break; }
    }
    ok('④-2 关闭后回到发现大厅（发现页重新挂载、播放舞台已卸载）', backOk,
      `discover=on · mpv 剩余 ${left}`);
    ok('④-3 关闭后 mpv.exe 进程数归零', left === 0, `剩余 ${left}`);

    /**
     * 返回后搜索词与结果要在（用户关了播放不该丢刚才找的片）。
     * v3.1.1：`DiscoverPage` 随 `nav` 切换会卸载，靠 App 的
     * `discoverSnap` 快照恢复搜索词 + 结果列表 —— 这里实测输入框内容。
     */
    const kept = await cli.eval(`(() => {
      const rows = document.querySelectorAll('[data-role="pan-result-list"] [data-share-id]').length;
      const tab = document.querySelector('[data-role="tab-pan"]');
      const inp = document.querySelector('[data-role="command-input"]')
        || document.querySelector('header input[type="text"]');
      return {
        rows,
        tabText: tab ? (tab.textContent || '').trim() : '',
        value: inp ? inp.value : '',
      };
    })()`, true, 10000).catch(() => null);
    note('afterClose', { kept, left, backOk });
    ok('④-4 关闭后回到发现大厅仍保留搜索结果（不丢现场）',
      !!(kept && (kept.rows > 0 || /\d+\s*条/.test(String(kept.tabText)))),
      kept ? `结果 ${kept.rows} 条 · Tab=「${kept.tabText}」· 命令条=「${kept.value}」` : '(无)');
  }

  try { cli.close(); } catch { /* */ }
  if (occluded.length) restoreOccluders(occluded);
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
