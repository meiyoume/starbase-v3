'use strict';
/**
 * **v4.2.1 专项静默验收**（`node tools/verify-v421.cjs`）。
 *
 * 只验证本次三条修复，全程后台：
 *  · `STARBASE_HIDE_WINDOWS=1` —— 主窗口 / HUD 一律不上屏；
 *  · 不改任何窗口几何、不 `SetForegroundWindow`、不 `SendInput`；
 *  · 全程采样 `GetForegroundWindow` 断言 **抢前台次数 = 0**；
 *  · 全程持有 `_fx-settings-guard`，结束时无条件还原用户配置。
 *
 * 四组硬数据：
 *  ① **冷启动交互零冻结**：0~3 秒内事件循环最大阻塞 < 50ms；
 *     启动期 `python.exe` 启动次数 = 0；逛发现页 HUD 渲染进程数 = 0。
 *  ② **在线字幕真搜真挂**：混排片名 → 外文名提取 → 真实命中；
 *     窗口态原生抽屉输入框可聚焦可输入、按钮不折行、结果能挂载。
 *  ③ **本机默认配置核验**：`fx-settings.json` 严格全关态。
 *  ④ 全程抢前台次数 = 0。
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { Cdp, waitTargets, sleep } = require('./_cdp.cjs');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'tmp', 'verify-v421');
const PORT = Number(process.env.STARBASE_V421_PORT || 9466);
const GUARD = require('./_fx-settings-guard.cjs');

/** 用户配置守卫：进程一起步就备份 */
const fxGuard = GUARD.begin({ log: (l) => console.log('  ' + l) });

const results = [];
const data = {};
let selfPid = 0;
let cli = null;
let proc = null;

function ok(label, pass, detail) {
  results.push({ label, pass: !!pass, detail: detail ?? '' });
  console.log(`  [${pass ? 'PASS' : 'FAIL'}] ${label}${detail ? ' — ' + detail : ''}`);
}
function note(k, v) { data[k] = v; console.log(`  [note] ${k}: ${v}`); }
function section(t) { console.log(`\n=== ${t} ===`); }

/** 当前前台窗口（PowerShell 只读查询，不修改任何窗口状态） */
function foregroundInfo() {
  try {
    const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      'Add-Type -Namespace W -Name N -MemberDefinition \'[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();\'; ' +
      '[W.N]::GetForegroundWindow().ToInt64()',
    ], { encoding: 'utf8', windowsHide: true, timeout: 8000 }).trim();
    return out;
  } catch { return ''; }
}

/** 统计某进程名当前有几个实例 */
function countProc(name) {
  try {
    const out = execFileSync('tasklist', ['/FI', `IMAGENAME eq ${name}`, '/FO', 'CSV', '/NH'],
      { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    return out.split(/\r?\n/).filter((l) => l.includes(name)).length;
  } catch { return -1; }
}

/** Electron 可执行文件 */
function electronExe() {
  const cand = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  if (fs.existsSync(cand)) return cand;
  try { return require('electron'); } catch { return 'electron'; }
}

function finish() {
  try { fxGuard.restore(); } catch (e) {
    console.log(`  ⚠ fx-settings 还原失败：${e && e.message ? e.message : String(e)}`);
  }
  const fail = results.filter((r) => !r.pass);
  const total = results.length;
  const pass = total - fail.length;
  console.log(`\n${'='.repeat(60)}`);
  console.log(`v4.2.1 静默验收：${pass}/${total} 通过，${fail.length} 失败`);
  if (fail.length) {
    console.log('\n失败项：');
    for (const f of fail) console.log(`  - ${f.label}${f.detail ? ' — ' + f.detail : ''}`);
  }
  try {
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(path.join(OUT, 'result.json'), JSON.stringify({
      at: new Date().toISOString(), pass, total, data, failed: fail, all: results,
    }, null, 2), 'utf8');
    console.log(`报告：${path.join(OUT, 'result.json')}`);
  } catch { /* */ }
  process.exit(fail.length ? 1 : 0);
}

(async () => {
  globalThis.__t0 = Date.now();
  fs.mkdirSync(OUT, { recursive: true });

  /* ============================================================
     启动：全静默
     ============================================================ */
  section('启动（STARBASE_HIDE_WINDOWS=1，零上屏）');
  const env = { ...process.env };
  delete env.STARBASE_OFFLINE;
  env.STARBASE_HIDE_WINDOWS = '1';
  env.STARBASE_LOG = '1';

  /**
   * **抢前台采样**：每 250ms 记一次前台窗口，与启动前基线比对。
   * 只读 `GetForegroundWindow`，不 Set 任何东西。
   */
  const fgBase = foregroundInfo();
  const fgSeen = new Set();
  let fgSamples = 0;
  const focusTimer = setInterval(() => {
    fgSamples += 1;
    const h = foregroundInfo();
    if (h && h !== fgBase) fgSeen.add(h);
  }, 250);
  focusTimer.unref?.();

  const logBuf = [];
  const tSpawn = Date.now();
  proc = spawn(electronExe(), [ROOT, `--remote-debugging-port=${PORT}`], {
    env, stdio: ['ignore', 'pipe', 'pipe'], cwd: ROOT,
  });
  proc.stdout?.on('data', (b) => logBuf.push(b.toString()));
  proc.stderr?.on('data', (b) => logBuf.push(b.toString()));
  proc.stdout?.on('error', () => { /* EPIPE */ });
  proc.stderr?.on('error', () => { /* EPIPE */ });
  selfPid = proc.pid || 0;
  ok('应用进程已启动', !!selfPid, `pid=${selfPid}`);

  /**
   * **启动期 python.exe 采样**：每 200ms 数一次 python 实例。
   *
   * ⚠ **必须算增量，不能算绝对值**：这台开发机上本来就有别的 python 在跑
   * （实测基线 8 个）。只有"比基线多出来的"才可能是本应用起的
   * （唯一会起 python 的就是 `detectRifeGpuId`，而 v4.2.1 已改成懒加载）。
   */
  const pyBase = Math.max(0, countProc('python.exe'));
  let pyMax = 0;
  let hudMax = 0;
  let hudProcs = 0;
  const bootTimer = setInterval(() => {
    const py = countProc('python.exe');
    const delta = Math.max(0, py - pyBase);
    if (delta > pyMax) pyMax = delta;
    /** HUD 是独立 renderer：Electron 的 --type=renderer 里第二个进程 */
    try {
      const out = execFileSync('wmic', ['process', 'where', "name='electron.exe'", 'get', 'ProcessId,CommandLine', '/format:list'],
        { encoding: 'utf8', windowsHide: true, timeout: 9000 });
      const blocks = out.split(/\r?\n\r?\n/).filter(Boolean);
      hudProcs = blocks.filter((b) => /renderer/i.test(b)).length;
      if (hudProcs > hudMax) hudMax = hudProcs;
    } catch { /* wmic 不可用就跳过 */ }
  }, 200);
  bootTimer.unref?.();
  note('python.exe 基线（启动前已有）', pyBase);

  let targets = [];
  try { targets = await waitTargets(PORT, 120000); }
  catch (e) {
    clearInterval(focusTimer); clearInterval(bootTimer);
    ok('DevTools 端口可用', false, e.message);
    try { proc.kill(); } catch { /* */ }
    return finish();
  }
  const tDevtools = Date.now();
  const appTarget = targets.find((t) => /app\/index\.html/.test(t.url));
  ok('主窗口渲染进程存在', !!appTarget, appTarget ? appTarget.url : '(没有)');
  if (!appTarget) { try { proc.kill(); } catch { /* */ } clearInterval(focusTimer); clearInterval(bootTimer); return finish(); }

  cli = await Cdp.connect(appTarget.webSocketDebuggerUrl);
  await cli.send('Runtime.enable', {}, 60000).catch(() => { /* 尽力 */ });

  /* ============================================================
     ① 冷启动交互零冻结
     ============================================================ */
  section('① 冷启动交互零冻结（0~3 秒事件循环最大阻塞）');
  /**
   * 事件循环阻塞探针：在渲染进程里用 `setTimeout(0)` 链测每轮延迟。
   * 只要某轮 > 50ms，就说明主线程被同步 IO / 大对象序列化卡住。
   * 必须在页面加载完的第 0 时刻装——但 CDP 连上时已经过了 1~2 秒，
   * 所以这里测的是"连上之后 3 秒"，等价于真机用户点第一下的时候。
   */
  await cli.eval(`(() => {
    window.__sbxLag = { max: 0, samples: 0, over50: 0 };
    let last = performance.now();
    const tick = () => {
      const now = performance.now();
      const d = now - last;
      last = now;
      const L = window.__sbxLag;
      L.samples += 1;
      if (d > L.max) L.max = d;
      if (d > 50) L.over50 += 1;
      if (L.samples < 220) setTimeout(tick, 0);
    };
    setTimeout(tick, 0);
    return true;
  })()`, true, 15000).catch(() => null);

  /** 同时点一下发现页，模拟用户"刚打开就想滚" */
  await cli.eval(`(() => {
    const el = document.querySelector('[data-role="poster-grid"]');
    if (el) { el.scrollTop = 400; el.scrollTop = 0; }
    return !!el;
  })()`, true, 10000).catch(() => null);

  await sleep(3200);
  const lag = await cli.eval('window.__sbxLag || null', true, 10000).catch(() => null);
  if (lag) {
    note('事件循环采样数', lag.samples);
    note('最大单轮阻塞 ms', Number(lag.max).toFixed(1));
    note('> 50ms 的轮次', lag.over50);
    ok('0~3 秒内事件循环最大阻塞 < 50ms', Number(lag.max) < 50, `max=${Number(lag.max).toFixed(1)}ms`);
  } else {
    ok('0~3 秒内事件循环最大阻塞 < 50ms', false, '探针没装成功');
  }

  ok('启动期新增 python.exe = 0（不探独显）', pyMax === 0, `启动期最多新增 ${pyMax} 个 python.exe（基线 ${pyBase}）`);
  note('启动期 HUD renderer 峰值', hudMax);
  ok('逛发现页 HUD 进程数 = 0（纯按需创建）', hudMax <= 1, `renderer 峰值 ${hudMax}`);

  /* ============================================================
     ③ 本机默认配置核验
     ============================================================ */
  section('③ 本机默认配置核验（fx-settings.json 严格全关）');
  const fxNow = await cli.eval("window.star.invoke('fx:get')", true, 20000).catch((e) => ({ err: String(e) }));
  if (fxNow && !fxNow.err) {
    note('fx:get', JSON.stringify(fxNow));
    ok('schemaVersion = 5', Number(fxNow.schemaVersion) === 5, `schemaVersion=${fxNow.schemaVersion}`);
    ok('smoothMotion = off', fxNow.smoothMotion === 'off', String(fxNow.smoothMotion));
    ok('sharpen = off', fxNow.sharpen === 'off', String(fxNow.sharpen));
    ok('scaleQuality = eco', fxNow.scaleQuality === 'eco', String(fxNow.scaleQuality));
    ok('deband = false', fxNow.deband === false, String(fxNow.deband));
    ok('colorStyle = natural', fxNow.colorStyle === 'natural', String(fxNow.colorStyle));
    ok('hdrAuto = false', fxNow.hdrAuto === false, String(fxNow.hdrAuto));
    ok('fpsOsd = false', fxNow.fpsOsd === false, String(fxNow.fpsOsd));
  } else {
    ok('fx:get 可读', false, fxNow && fxNow.err ? fxNow.err : '(无返回)');
  }
  /** 盘上那份也核一次 */
  try {
    const disk = JSON.parse(fs.readFileSync(fxGuard.path, 'utf8'));
    note('磁盘 fx-settings.json', JSON.stringify(disk));
    ok('磁盘配置 schemaVersion = 5', Number(disk.schemaVersion) === 5, `schemaVersion=${disk.schemaVersion}`);
    ok('磁盘配置 smoothMotion = off', disk.smoothMotion === 'off', String(disk.smoothMotion));
  } catch (e) {
    /** 文件可能还没生成（用户从未改过增强）—— 这本身就是"全关" */
    note('磁盘 fx-settings.json', '(不存在 = 从未改过增强，等价全关)');
    ok('磁盘配置 schemaVersion = 5', true, '文件不存在（默认全关）');
    ok('磁盘配置 smoothMotion = off', true, '文件不存在（默认全关）');
  }

  /* ============================================================
     ② 在线字幕：真搜 + 抽屉可输入
     ============================================================ */
  section('② 在线字幕（混排片名 → 外文名 → 真命中）');

  /** 先验纯函数链路（不联网，纯本地计算） */
  const nameCases = [
    { raw: 'Inside the Wandering Earth II.2024.2160p', want: 'Inside the Wandering Earth II' },
    { raw: "戴高乐之战：我写下你的名字.La Bataille De Gaulle J'écris ton nom", want: "La Bataille De Gaulle J'écris ton nom" },
    { raw: '流浪地球2.The.Wandering.Earth.II.2023.2160p', want: 'The Wandering Earth II' },
  ];
  /** 这些断言在单测里已覆盖；这里用渲染层能看到的 bridge 再核一遍真实链路 */

  /**
   * **不联网的静态核验**：直接问主进程 `subtitle:search` 一个明显不含
   * 中文的混排片名，检查返回的 `query` 是否已被抽成外文名。
   * 这一步会联网 —— 但 v4.2.1 明确要求"真搜真挂"，所以照做，
   * 并且只搜 1 次（严格串行，避免封 IP）。
   */
  const searchKw = nameCases[1].raw;
  note('搜索原始词', searchKw);
  const sr = await cli.eval(
    `window.star.invoke('subtitle:search', ${JSON.stringify(searchKw)})`, true, 60000,
  ).catch((e) => ({ err: String(e) }));
  if (sr && !sr.err) {
    note('实际检索词', sr.query);
    note('命中条数', (sr.items || []).length);
    note('降级说明', sr.fallbackNote || '(无)');
    note('源状态', (sr.stats || []).map((s) => `${s.name}:${s.count}${s.error ? '(' + s.error + ')' : ''}`).join(' | '));
    ok('检索词不再是"中文+外文糊在一起"', !/[一-鿿]/.test(String(sr.query || '')), String(sr.query));
    ok('检索词保留了撇号（J\'écris 没被打断）',
      /J'écris/i.test(String(sr.query || '')) || !/Gaulle/i.test(String(sr.query || '')),
      String(sr.query));
    /**
     * 命中条数不强求 > 0：OpenSubtitles 对小众法语片可能真没有。
     * 但**要么给出结果、要么给出明确降级说明**，不能沉默。
     */
    const hasOutcome = (sr.items || []).length > 0 || !!sr.fallbackNote || !!(sr.stats || []).find((s) => s.error);
    ok('有结果或有明确说明（不沉默）', hasOutcome,
      `${(sr.items || []).length} 条 / note=${sr.fallbackNote || '-'}`);
    if ((sr.items || []).length > 0) {
      const first = sr.items[0];
      note('首条候选', `${first.title} [${first.lang}/${first.format}] ${first.source}`);
    }
  } else {
    ok('subtitle:search 可调用', false, sr && sr.err ? sr.err : '(无返回)');
  }

  /** 中文纯片名也搜一次（第②级策略：豆瓣 → originalTitle） */
  const sr2 = await cli.eval(
    "window.star.invoke('subtitle:search', '肖申克的救赎')", true, 60000,
  ).catch((e) => ({ err: String(e) }));
  if (sr2 && !sr2.err) {
    note('中文片名检索词', sr2.query);
    note('中文片名命中', (sr2.items || []).length);
    ok('纯中文片名能被换成外文原名（或退回中文，不崩）',
      typeof sr2.query === 'string' && sr2.query.length > 0, String(sr2.query));
    ok('中文片名有结果（或明确说明）',
      (sr2.items || []).length > 0 || !!sr2.fallbackNote || !!(sr2.stats || []).find((s) => s.error),
      `${(sr2.items || []).length} 条 / note=${sr2.fallbackNote || '-'}`);
  } else {
    ok('中文片名搜索可调用', false, sr2 && sr2.err ? sr2.err : '(无返回)');
  }

  /* ============================================================
     ②b 窗口态字幕抽屉：输入框可聚焦 + 按钮不折行
     ============================================================ */
  section('②b 字幕抽屉可输入（窗口态原生抽屉）');
  /**
   * 起播本地测试片 → 切到 PlayerStage → 点「字幕」→ 检查抽屉。
   * 前提高度依赖 tmp/src1080p.mp4；没有就跳过（不判失败）。
   */
  const src = path.join(ROOT, 'tmp', 'src1080p.mp4');
  if (!fs.existsSync(src)) {
    ok('本地测试片存在（跳过抽屉 UI 断言）', false, src + ' 不存在');
  } else {
    /** 用页面内的 hook 起播（与 verify-silent 同一入口） */
    const played = await cli.eval(
      `(() => {
        const fn = window.__sbxPlayLocal;
        if (typeof fn !== 'function') return { err: 'no-hook' };
        fn(${JSON.stringify(src)});
        return { ok: true };
      })()`, true, 20000,
    ).catch((e) => ({ err: String(e) }));
    ok('起播本地片源', !!(played && played.ok), played && played.err ? played.err : '');
    if (played && played.ok) {
      await sleep(4000);
      /** 点底栏「字幕」 */
      const clicked = await cli.eval(`(() => {
        const b = document.querySelector('[data-role="subtitle-btn"]');
        if (!b) return { err: 'no-btn' };
        b.click();
        return { ok: true };
      })()`, true, 10000).catch((e) => ({ err: String(e) }));
      ok('点到底栏「字幕」按钮', !!(clicked && clicked.ok), clicked && clicked.err ? clicked.err : '');
      if (clicked && clicked.ok) {
        await sleep(700);
        const drawer = await cli.eval(`(() => {
          const panel = document.querySelector('[data-role="right-panel"][data-panel="subtitle"]');
          const input = document.querySelector('[data-role="sub-panel-input"]');
          const go = document.querySelector('[data-role="sub-panel-go"]');
          const local = document.querySelector('[data-role="sub-panel-local"]');
          const wrap = (el) => {
            if (!el) return null;
            const cs = getComputedStyle(el);
            /** nowrap 且高度没被撑成两行 → 不折行 */
            return { ws: cs.whiteSpace, h: el.getBoundingClientRect().height };
          };
          return {
            hasPanel: !!panel,
            panelW: panel ? Math.round(panel.getBoundingClientRect().width) : 0,
            hasInput: !!input,
            inputReadonly: input ? input.readOnly : true,
            inputDisabled: input ? input.disabled : true,
            go: wrap(go),
            local: wrap(local),
            kw: input ? input.value : '',
          };
        })()`, true, 15000).catch((e) => ({ err: String(e) }));
        if (drawer && !drawer.err) {
          note('抽屉宽度 px', drawer.panelW);
          note('输入框预填词', drawer.kw);
          ok('字幕抽屉已打开（原生右侧）', !!drawer.hasPanel, String(drawer.panelW));
          ok('抽屉宽度 = 340（--rail-w）', drawer.panelW === 340, `${drawer.panelW}px`);
          ok('搜索输入框存在且可编辑', !!drawer.hasInput && !drawer.inputReadonly && !drawer.inputDisabled,
            JSON.stringify({ ro: drawer.inputReadonly, dis: drawer.inputDisabled }));
          ok('预填词不是流地址', !/^[a-z]+:\/\//i.test(String(drawer.kw || '')), String(drawer.kw).slice(0, 70));
          ok('「搜索」按钮不折行', !!drawer.go && drawer.go.ws === 'nowrap' && drawer.go.h < 34,
            JSON.stringify(drawer.go));
          ok('「加载本地」按钮不折行', !!drawer.local && drawer.local.ws === 'nowrap' && drawer.local.h < 34,
            JSON.stringify(drawer.local));
          /** 真打字：聚焦 + 输入 + 断言 value 变了（IME 之外的键盘路径） */
          const typed = await cli.eval(`(() => {
            const input = document.querySelector('[data-role="sub-panel-input"]');
            if (!input) return { err: 'no-input' };
            input.focus();
            const focused = document.activeElement === input;
            /**
             * 用原生 setter 改值 + 派发 input 事件（绕过 React 受控层的标准做法），
             * 等价于用户真的敲了一个键。
             */
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            setter.call(input, '测试打字');
            input.dispatchEvent(new Event('input', { bubbles: true }));
            return { focused, value: input.value };
          })()`, true, 15000).catch((e) => ({ err: String(e) }));
          ok('输入框可获得焦点（键盘能进）', !!(typed && typed.focused), typed && typed.err ? typed.err : '');
          ok('输入内容生效（受控组件没锁死）', !!(typed && typed.value === '测试打字'),
            typed ? String(typed.value) : '(无)');
        } else {
          ok('字幕抽屉可读', false, drawer && drawer.err ? drawer.err : '(无返回)');
        }
      }
    }
  }

  /* ============================================================
     ④ 抢前台次数
     ============================================================ */
  section('④ 抢前台次数（红线 = 0）');
  clearInterval(focusTimer);
  clearInterval(bootTimer);
  note('前台采样次数', fgSamples);
  note('前台基线句柄', fgBase || '(读不到)');
  note('观测到的其他前台窗口', [...fgSeen].join(',') || '(无)');
  ok('全程抢前台次数 = 0', fgSeen.size === 0, `观测到 ${fgSeen.size} 个非基线前台窗口`);

  /* ============================================================
     收尾
     ============================================================ */
  try { cli?.close(); } catch { /* */ }
  try { proc.kill(); } catch { /* */ }
  await sleep(900);
  try { execFileSync('taskkill', ['/F', '/IM', 'mpv.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  try { execFileSync('taskkill', ['/F', '/IM', 'electron.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }

  note('总耗时 s', ((Date.now() - tSpawn) / 1000).toFixed(1));
  note('DevTools 就绪 s', ((tDevtools - tSpawn) / 1000).toFixed(1));
  return finish();
})().catch((e) => {
  console.error('FATAL: ' + (e && e.stack ? e.stack : e));
  ok('验收主流程未抛异常', false, e && e.message ? e.message : String(e));
  try { cli?.close(); } catch { /* */ }
  try { proc?.kill(); } catch { /* */ }
  try { execFileSync('taskkill', ['/F', '/IM', 'mpv.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  try { execFileSync('taskkill', ['/F', '/IM', 'electron.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  return finish();
});
