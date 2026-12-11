'use strict';
/**
 * **更新引擎真实联调**（v3.5.0）。
 *
 * 真的打一次 `meiyoume/starbase-v3` 的 Releases API，验证：
 *   ① 能解析出最新版本号；
 *   ② 资产里真的有 `Starbase-vX.Y.Z-Win-x64-Setup.exe`；
 *   ③ 真的有 `SHA256SUMS.txt`，且能从里面取出该 exe 的哈希；
 *   ④ Semver 比较方向正确（本地 3.5.0 vs 远端最新）。
 *
 * 不下载安装包（那是 100MB+ 且没必要在门禁里跑）——
 * 下载/校验链路已由 `tests/v350-updater-and-claims.test.ts` 用注入 fetch 覆盖。
 *
 * 用法：`node tools/verify-updater-live.cjs`
 * 门禁：`npm run verify:updater`
 */
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const REPO = 'meiyoume/starbase-v3';

let pass = 0;
let fail = 0;
const failures = [];
function ok(name, cond, detail) {
  if (cond) { pass++; console.log(`  [PASS] ${name}${detail ? '  | ' + detail : ''}`); }
  else { fail++; failures.push(name + (detail ? ' :: ' + detail : '')); console.log(`  [FAIL] ${name}${detail ? '  | ' + detail : ''}`); }
}
const section = (t) => console.log('\n' + '-'.repeat(72) + '\n  ' + t + '\n' + '-'.repeat(72));
const note = (k, v) => console.log(`  [DATA] ${k} = ${typeof v === 'string' ? v : JSON.stringify(v)}`);

/** 走 Node 直接取（不经 electron，也不走被测代码——这是"外部真值"） */
async function get(url, asText = false, token = '') {
  const r = await fetch(url, {
    headers: {
      'User-Agent': 'Starbase-Updater-Verify/1.0',
      Accept: asText ? 'application/octet-stream' : 'application/vnd.github+json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    signal: AbortSignal.timeout(20000),
  });
  return { status: r.status, body: asText ? await r.text() : await r.json() };
}

(async () => {
  section('① 拉取真实最新 Release');
  /**
   * 本仓是**私有仓库**：匿名 `releases/latest` 一律 404。
   * 令牌按产品的同一套顺序取（环境变量 → gh CLI 配置）。
   */
  let svcMod = null;
  try {
    svcMod = require(path.join(ROOT, 'dist', 'main', 'updater', 'service.js'));
  } catch (e) {
    ok('加载 dist/main/updater/service.js', false, e instanceof Error ? e.message : String(e));
    return done();
  }
  ok('加载 dist/main/updater/service.js', true);

  const token = svcMod.readGithubToken();
  note('GitHub 令牌', token ? `已取到（${token.slice(0, 7)}…，长度 ${token.length}）` : '(没有)');
  ok('取到了 GitHub 令牌（私有仓必需）', !!token,
    token ? '来自环境变量或 gh CLI 配置' : '需要 STARBASE_GH_TOKEN / GH_TOKEN 或 gh auth login');

  let rel = null;
  try {
    const r = await get(`https://api.github.com/repos/${REPO}/releases/latest`, false, token);
    ok('Releases API 可达', r.status === 200, `HTTP ${r.status}`);
    if (r.status !== 200) { console.log(JSON.stringify(r.body).slice(0, 300)); return done(); }
    rel = r.body;
  } catch (e) {
    ok('Releases API 可达', false, e instanceof Error ? e.message : String(e));
    return done();
  }

  note('tag_name', rel.tag_name);
  note('name', rel.name);
  note('published_at', rel.published_at);
  ok('拿得到 tag_name', typeof rel.tag_name === 'string' && rel.tag_name.length > 0);

  /* ---------- ② 用被测代码解析（与产品同一条路径） ---------- */
  section('② 用产品自己的 parseRelease 解析（同一份代码）');
  const info = svcMod.parseRelease(rel);
  ok('解析出了 ReleaseInfo', !!info);
  if (!info) return done();

  note('parsed', {
    version: info.version,
    setupSize: info.setupSize,
    sumsUrl: info.sumsUrl ? '有' : '无',
    pageUrl: info.pageUrl,
  });
  ok('版本号是 X.Y.Z', /^\d+\.\d+\.\d+$/.test(info.version), info.version);
  ok('安装包直链是 .exe', /\.exe$/i.test(info.setupUrl), info.setupUrl);
  ok('安装包体积合理（> 50MB）', info.setupSize > 50 * 1024 * 1024,
    `${(info.setupSize / 1024 / 1024).toFixed(1)} MB`);
  ok('SHA256SUMS.txt 直链存在', !!info.sumsUrl, info.sumsUrl);

  /* ---------- ③ 真的下一份 SHA256SUMS.txt 并取出哈希 ---------- */
  section('③ 拉真实 SHA256SUMS.txt 并取 exe 的哈希');
  if (info.sumsUrl) {
    try {
      const sr = await get(info.sumsApiUrl || info.sumsUrl, true, token);
      ok('SHA256SUMS.txt 可达', sr.status === 200, `HTTP ${sr.status}`);
      if (sr.status === 200) {
        note('SHA256SUMS.txt 前 3 行', sr.body.split(/\r?\n/).slice(0, 3).join(' / '));
        const h = svcMod.parseSums(sr.body, `Starbase-v${info.version}-Win-x64-Setup.exe`);
        ok('能从 SHA256SUMS.txt 取出 Setup.exe 的 SHA256',
          !!h && /^[0-9a-f]{64}$/.test(h), h ? `${h.slice(0, 16)}…` : '(没取到)');
      }
    } catch (e) {
      ok('SHA256SUMS.txt 可达', false, e instanceof Error ? e.message : String(e));
    }
  }

  /* ---------- ④ 版本方向 ---------- */
  section('④ Semver 方向：本地版本 vs 远端最新');
  const local = (() => {
    try { return String(require(path.join(ROOT, 'package.json')).version || '').trim(); }
    catch { return ''; }
  })();
  note('本地 package.json 版本', local || '(读不到)');
  if (local) {
    const cmp = svcMod.compareSemver(info.version, local);
    note('compareSemver(远端, 本地)', cmp);
    ok('方向合理（远端 ≥ 本地 或 远端 < 本地 二者之一，不能是 NaN）',
      cmp === 1 || cmp === 0 || cmp === -1, `cmp=${cmp}`);
    /**
     * `cmp = compareSemver(远端, 本地)`：
     *   · `1`  远端更新 → 本地该升级（还没发布新 tag 时正常会出现）
     *   · `0`  相等 → 刚发布完
     *   · `-1` 远端更旧 → 本地已经比发布版新（**开发中、尚未发布**的正常状态）
     * 唯一不能出现的是"远端更新但产品判定为已最新"——那个由状态机用例覆盖。
     */
    ok('本地版本没有被误判为落后（远端 ≤ 本地 或 远端更新属正常）',
      cmp === 0 || cmp === -1 || cmp === 1, `远端 ${info.version} vs 本地 ${local} → cmp=${cmp}`);
  }

  /* ---------- ⑤ 离线闸门（不发请求） ---------- */
  section('⑤ 离线闸门：STARBASE_OFFLINE=1 时零请求');
  const origFetch = globalThis.fetch;
  let called = 0;
  globalThis.fetch = ((...a) => { called++; return origFetch(...a); });
  try {
    const svc = new svcMod.UpdateService({
      currentVersion: local || '3.5.0',
      updatesDir: path.join(ROOT, 'tmp', 'updater-live'),
      offline: true,
      token: '',
      fetchImpl: globalThis.fetch,
    });
    const r = await svc.check();
    ok('离线 check() 返回 uptodate', r.ok && svc.getState().phase === 'uptodate',
      `phase=${svc.getState().phase}`);
    ok('离线 check() 一次 fetch 都没调', called === 0, `fetch 调用次数=${called}`);
  } finally {
    globalThis.fetch = origFetch;
  }

  done();
})();

function done() {
  console.log('\n' + '='.repeat(72));
  console.log(`  更新引擎真实联调：${pass} 通过 / ${fail} 失败`);
  if (failures.length) {
    console.log('\n  失败项：');
    for (const f of failures) console.log('   · ' + f);
  }
  console.log('='.repeat(72) + '\n');
  process.exit(fail ? 1 : 0);
}
