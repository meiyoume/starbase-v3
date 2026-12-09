'use strict';
/**
 * ═══════════════════════════════════════════════════════════════════════
 *  **阶段 2 真机验收**（`npm run verify:stage2`）
 * ═══════════════════════════════════════════════════════════════════════
 *
 * **全程 100% 离线**：本进程起两个本地服务（都在 127.0.0.1，随机端口）
 *   ① mock 夸克 API（账号/目录/分享/转存/直链/删除，含各种风控场景）
 *   ② mock CDN（真 Range 响应 + 可注入 403，并统计**并发连接数**）
 *
 * 然后启动**真实的** `electron .`，把夸克端点用 `STARBASE_QUARK_ENDPOINT`
 * 指向 mock（主进程有硬闸：非回环一律忽略；且必须在 STARBASE_OFFLINE=1 下），
 * 用 CDP 走**真实用户路径**：
 *
 *   夸克页 → 粘贴一整段分享文案 → （不弹确认框）→ 只转存这一集
 *   → 本地流代理 → mpv 真解码出画面 → seek → 切集 → 停播 → 退出
 *
 * 硬验收（每条都对应一个真实会翻车的地方）：
 *   ① 从**桌面像素**判断"真出画面"，不拿"接口 200 / 定位到窗口"当通过
 *   ② 播放中往前 + 往回 seek，之后仍出画面（滚动缓存/透明重拉）
 *   ③ 上游并发 ≤ 2（QUARK_MAX_CONCURRENCY），且确实发生了多次上游请求
 *   ④ 多集只转存 1 个文件；60 秒内切回来**不再转存**（复用云端现成文件）
 *   ⑤ 直链 403 → 静默续签 1 次，画面不中断
 *   ⑥ 停播后本地会话缓存目录**真的不存在**（fs.existsSync === false）
 *   ⑦ 云端清理只删本软件转存的 fid（cf- 前缀），用户原有文件一个没少
 *   ⑧ 凭证文件加密落盘，且**不含明文 Cookie 片段**
 *   ⑨ 退出后 mpv.exe 进程数 = 0
 */
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const SHOTS = path.join(ROOT, 'shots');
fs.mkdirSync(SHOTS, { recursive: true });

const MPV_EXE = path.join(ROOT, 'assets', 'mpv', 'mpv.exe');
const ELECTRON_EXE = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
/**
 * 用**大视频**（≥16MB / ≥4 个 4MB 块）。
 * 阶段 1 那段 590KB 只占 1 个块 → seek 永远命中缓存，
 * 上游并发 / 直链续签 / 多块 Range 一条都测不到（假绿）。
 */
const TESTVIDEO = path.join(SHOTS, 'testvideo-big.mp4');
const TESTVIDEO_FALLBACK = path.join(SHOTS, 'testvideo.mp4');

const nw = require(path.join(ROOT, 'dist', 'main', 'win32', 'native-window.js'));
const grab = require('./_grab.cjs');
const { Cdp, waitTargets, sleep } = require('./_cdp.cjs');

const DEBUG_PORT = 9435;

/* ============================================================
   断言框架
   ============================================================ */

let pass = 0, fail = 0;
const results = [];
function ok(name, cond, extra = '') {
  const good = !!cond;
  if (good) pass++; else fail++;
  results.push({ name, good, extra });
  console.log(`  ${good ? '✓' : '✗'} ${name}${extra ? '  ' + extra : ''}`);
  return good;
}
function section(t) { console.log('\n' + t); }

/* ============================================================
   进程表（tasklist，不派生 powershell —— 阶段 1 的踩坑）
   ============================================================ */
function listProcs(names) {
  try {
    const out = execFileSync('tasklist', ['/FO', 'CSV', '/NH'], {
      encoding: 'utf8', timeout: 30000, windowsHide: true,
    });
    const want = new Set(names.map((n) => n.toLowerCase()));
    const pids = [];
    for (const line of out.split(/\r?\n/)) {
      const m = line.match(/^"([^"]+)","(\d+)"/);
      if (m && want.has(m[1].toLowerCase())) pids.push(Number(m[2]));
    }
    return pids;
  } catch { return []; }
}

/* ============================================================
   测试素材：真 mp4 字节（≥16MB，才能覆盖多块 Range / 淘汰 / 续签）
   ============================================================ */
const videoPath = fs.existsSync(TESTVIDEO) ? TESTVIDEO : TESTVIDEO_FALLBACK;
if (!fs.existsSync(videoPath)) {
  console.error('缺少测试视频：' + TESTVIDEO + '\n先跑 node tools/_make-testvideo-big.cjs');
  process.exit(2);
}
const VIDEO_BYTES = fs.readFileSync(videoPath);
const TOTAL = VIDEO_BYTES.length;
const VIDEO_MD5 = crypto.createHash('md5').update(VIDEO_BYTES).digest('hex');
/** 这个视频覆盖多少个 4MB 缓存块（验收要据此判断"是不是真的会多块 Range"） */
const TOTAL_CHUNKS = Math.ceil(TOTAL / (4 * 1024 * 1024));

/* ============================================================
   ① mock CDN：真 Range + 并发观测 + 可注入 403
   ============================================================ */

const cdn = { active: 0, maxActive: 0, requests: 0, fail403: 0, servedBytes: 0 };

function startCdn() {
  const srv = http.createServer((req, res) => {
    cdn.requests++;
    cdn.active++;
    if (cdn.active > cdn.maxActive) cdn.maxActive = cdn.active;
    const done = () => { cdn.active = Math.max(0, cdn.active - 1); };
    res.on('close', done);
    res.on('finish', done);

    if (cdn.fail403 > 0) {
      cdn.fail403--;
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('signature expired');
      return;
    }

    const rh = String(req.headers.range || '');
    const m = /^bytes=(\d*)-(\d*)$/.exec(rh.trim());
    let start = 0, end = TOTAL - 1;
    if (m) {
      if (m[1] === '') {
        const n = parseInt(m[2] || '0', 10);
        start = Math.max(0, TOTAL - n);
      } else {
        start = parseInt(m[1], 10);
        if (m[2]) end = Math.min(TOTAL - 1, parseInt(m[2], 10));
      }
    }
    if (!Number.isFinite(start) || start < 0) start = 0;
    if (!Number.isFinite(end) || end >= TOTAL) end = TOTAL - 1;
    if (start > end) { res.writeHead(416); res.end(); return; }

    const body = VIDEO_BYTES.subarray(start, end + 1);
    cdn.servedBytes += body.length;
    res.writeHead(206, {
      'Content-Type': 'video/mp4',
      'Content-Length': String(body.length),
      'Content-Range': `bytes ${start}-${end}/${TOTAL}`,
      'Accept-Ranges': 'bytes',
    });
    res.end(body);
  });
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }));
  });
}

/* ============================================================
   ② mock 夸克 API
   ============================================================ */

const SHARE_ID = 'aBcD1234efGh';
const PASSCODE = 'x7k9';
const STOKEN = 'stoken-mock-0001';

const api = {
  hits: new Map(),
  saveCalls: 0,
  deletedFids: [],
  cloudFiles: new Map(),
  /** 用户原有文件（**绝不能被删**） */
  userFiles: new Map([
    ['user-own-1', { fid: 'user-own-1', name: '我的家庭录像.mp4', size: 1234 }],
    ['user-own-2', { fid: 'user-own-2', name: '别动我.mp4', size: 5678 }],
  ]),
  cacheDirFid: 'dir-xingmu',
  cacheDirReady: false,
  nextFid: 1,
};

const SHARE_ENTRIES = [
  { fid: 'sf-ep1', name: '星幕测试剧.S01E01.1080p.mp4', size: TOTAL, file_type: 1, share_fid_token: 'tok-ep1' },
  { fid: 'sf-ep2', name: '星幕测试剧.S01E02.1080p.mp4', size: TOTAL, file_type: 1, share_fid_token: 'tok-ep2' },
  { fid: 'sf-sub', name: '星幕测试剧.S01E01.chs.srt', size: 1200, file_type: 1, share_fid_token: 'tok-sub' },
  { fid: 'sf-ad', name: '加群看全集.mp4', size: 3 * 1024 * 1024, file_type: 1, share_fid_token: 'tok-ad' },
  { fid: 'sf-img', name: '封面.jpg', size: 88 * 1024, file_type: 1, share_fid_token: 'tok-img' },
];

function json(res, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function entryOf(f) {
  return { fid: f.fid, file_name: f.name, file_type: 1, size: f.size, updated_at: Date.now() };
}

function startApi(cdnPort) {
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    /**
     * **剥掉 `/1/clouddrive` 前缀再匹配**。
     *
     * 真实夸克的 drive-pc 接口全部挂在 `/1/clouddrive/` 之下
     * （`/1/clouddrive/account/info`、`/1/clouddrive/file/sort` …）。
     * 生产代码已经统一带上前缀，所以 mock 侧要"按裸路径匹配"，
     * 否则所有断言都会因为路径对不上而假红/假绿 ——
     * 这层归一化让 mock 既接受带前缀（生产形态）也接受裸路径（老用例）。
     */
    const raw = u.pathname;
    const p = raw.startsWith('/1/clouddrive/') ? raw.slice('/1/clouddrive'.length) : raw;
    /** 命中计数按"归一化后的裸路径"记，断言里引用的也是裸路径 */
    api.hits.set(p, (api.hits.get(p) || 0) + 1);
    if (p !== raw) api.hits.set(raw, (api.hits.get(raw) || 0) + 1);

    // ---- 账号信息（登录态校验；auth.ts 的 verify 就打这里）----
    if (p === '/account/info') {
      const cookie = String(req.headers.cookie || '');
      const hasA = /(^|;\s*)__pus=/.test(cookie);
      const hasB = /(^|;\s*)__puus=/.test(cookie);
      if (!hasA || !hasB) return json(res, { code: 31001, message: 'not login' });
      return json(res, {
        code: 0,
        data: {
          nickname: '星幕测试账号', member_type: '1',
          used_size: 3 * 1024 * 1024 * 1024, total_size: 10 * 1024 * 1024 * 1024,
          member_id: 'mock-member-1',
        },
      });
    }

    // ---- 会员与容量（独立接口，与 account/info 分离）----
    if (p === '/member') {
      const cookie = String(req.headers.cookie || '');
      if (!/(^|;\s*)__pus=/.test(cookie)) return json(res, { code: 31001, message: 'not login' });
      return json(res, {
        code: 0,
        data: {
          member_type: '1',
          use_capacity: 3 * 1024 * 1024 * 1024,
          total_capacity: 10 * 1024 * 1024 * 1024,
        },
      });
    }

    // ---- 登录页（离线验收时登录窗口加载这个本地页，绝不访问外网）----
    if (p === '/login') {
      const html = '<!doctype html><meta charset="utf-8"><title>夸克扫码登录（离线测试页）</title>'
        + '<body style="font-family:system-ui;padding:40px"><h2>离线测试登录页</h2>'
        + '<p>自动化验收不连外网。真实扫码请直接在软件里操作。</p></body>';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(html) });
      res.end(html);
      return;
    }

    // ---- 分享换 stoken ----
    if (p.endsWith('/share/sharepage/token')) {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        let j = {};
        try { j = JSON.parse(body || '{}'); } catch { /* */ }
        if (j.pwd_id !== SHARE_ID) return json(res, { code: 41001, message: '分享不存在' });
        if ((j.passcode || '') !== PASSCODE) return json(res, { code: 41004, message: '提取码错误' });
        return json(res, { code: 0, data: { stoken: STOKEN } });
      });
      return;
    }

    // ---- 分享目录 ----
    if (p.endsWith('/share/sharepage/detail')) {
      if (u.searchParams.get('stoken') !== STOKEN) return json(res, { code: 41002, message: 'stoken 无效' });
      return json(res, { code: 0, data: { list: SHARE_ENTRIES } });
    }

    // ---- 转存（**必须带 share_fid_token**，真夸克少了就失败）----
    if (p.endsWith('/share/sharepage/save')) {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        api.saveCalls++;
        let j = {};
        try { j = JSON.parse(body || '{}'); } catch { /* */ }
        const fids = Array.isArray(j.fid_list) ? j.fid_list : [];
        const toks = Array.isArray(j.fid_token_list) ? j.fid_token_list : [];
        if (!fids.length) return json(res, { code: 40001, message: '没有要转存的文件' });
        if (toks.length !== fids.length || toks.some((t) => !t)) {
          return json(res, { code: 40002, message: 'share_fid_token 缺失' });
        }
        const out = [];
        for (let i = 0; i < fids.length; i++) {
          const src = SHARE_ENTRIES.find((e) => e.fid === fids[i]);
          if (!src) return json(res, { code: 40003, message: '分享里没有 ' + fids[i] });
          if (src.share_fid_token !== toks[i]) return json(res, { code: 40004, message: 'token 不匹配' });
          const fid = 'cf-' + (api.nextFid++);
          api.cloudFiles.set(fid, { fid, name: src.name, size: src.size, dirFid: String(j.to_pdir_fid || '') });
          out.push({ fid, file_name: src.name, pdir_fid: String(j.to_pdir_fid || '') });
        }
        return json(res, { code: 0, data: { list: out } });
      });
      return;
    }

    // ---- 列目录 ----
    if (p === '/file/sort') {
      const pdir = u.searchParams.get('pdir_fid') || '0';
      const list = [];
      if (pdir === '0') {
        for (const f of api.userFiles.values()) list.push(entryOf(f));
        if (api.cacheDirReady) {
          list.push({ fid: api.cacheDirFid, file_name: '星幕缓存', file_type: 0, size: 0, updated_at: Date.now() });
        }
      } else if (pdir === api.cacheDirFid) {
        for (const f of api.cloudFiles.values()) list.push(entryOf(f));
      }
      return json(res, { code: 0, data: { list } });
    }

    // ---- 建目录 ----
    if (p === '/file' && req.method === 'POST') {
      req.on('data', () => { /* drain */ });
      req.on('end', () => {
        api.cacheDirReady = true;
        return json(res, { code: 0, data: { fid: api.cacheDirFid } });
      });
      return;
    }

    // ---- 直链（每次换一个签名，模拟真实过期）----
    if (p === '/file/download') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        let j = {};
        try { j = JSON.parse(body || '{}'); } catch { /* */ }
        const fid = (Array.isArray(j.fids) ? j.fids[0] : '') || '';
        const meta = api.cloudFiles.get(fid) || api.userFiles.get(fid);
        if (!meta) return json(res, { code: 40010, message: '文件不存在' });
        const sig = 'sig-' + crypto.randomBytes(6).toString('hex');
        const url = `http://127.0.0.1:${cdnPort}/d/${fid}?sig=${sig}`;
        return json(res, {
          code: 0,
          data: {
            list: [{
              fid, file_name: meta.name, size: meta.size, md5: VIDEO_MD5,
              download_url: url,
              video_list: [
                { video_id: 'hd', label: '1080P', width: 1920, height: 1080, video_url: url },
                { video_id: 'sd', label: '720P', width: 1280, height: 720, video_url: url },
              ],
            }],
          },
        });
      });
      return;
    }

    // ---- 删除（记下 fid，验收要证明只删自己的）----
    if (p === '/file/delete') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        let j = {};
        try { j = JSON.parse(body || '{}'); } catch { /* */ }
        const list = Array.isArray(j.filelist) ? j.filelist : [];
        for (const f of list) api.deletedFids.push(f);
        for (const f of list) api.cloudFiles.delete(f);
        return json(res, { code: 0, data: { task_id: '' } });
      });
      return;
    }

    if (p === '/file/search') return json(res, { code: 0, data: { list: [] } });

    return json(res, { code: 40400, message: 'mock 没有这个接口：' + p });
  });
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }));
  });
}

/* ============================================================
   像素归属 + 截屏
   ============================================================ */

const ourPids = new Set();
let ourHwnds = [];

function pixelOwner(x, y) {
  const r = nw.windowFromPointRoot(x, y);
  if (!r) return { hwnd: 0n, pid: -1, ours: false };
  return { ...r, ours: ourPids.has(r.pid) };
}

async function shotVerified(x, y, w, h, file, opts = {}) {
  const attempts = opts.attempts ?? 4;
  const px = Math.round(x + w / 2);
  const py = Math.round(y + h / 2);
  let last = '';
  for (let i = 0; i < attempts; i++) {
    const r = grab.capture(x, y, w, h);
    if (!r.ok) { last = '抓屏失败: ' + (r.error || ''); await sleep(200); continue; }
    const own = opts.checkOwner === false ? { ours: true, pid: -1 } : pixelOwner(px, py);
    if (own.ours) {
      const st = grab.stats(r.bgra, r.width, r.height, { step: 2 });
      if (file) grab.writePng(r.bgra, r.width, r.height, file);
      return { ok: true, width: r.width, height: r.height, stats: st, owner: own, file };
    }
    last = `中心点 (${px},${py}) 的像素属于 pid=${own.pid}，不是本应用`;
    await sleep(250);
  }

  /**
   * **兜底：直接 `PrintWindow` 抓目标窗口自身**。
   *
   * 屏幕上盖着第三方全屏窗口时（实测本机 `GameViewer.exe` 常驻在
   * 顶层，pid=1580），`BitBlt(SRCCOPY)` 从屏幕 DC 拷到的是**遮挡者**的像素，
   * 归属核对永远失败 —— 那时报"未通过"是在测环境，不是在测产品。
   * `PrintWindow(PW_RENDERFULLCONTENT)` 走 DWM 重定向面，抓的是
   * **窗口自己合成出来的内容**，不受遮挡影响。
   *
   * 注意：这时 `owner` 标记为 `occluded`，结果里带着遮挡者 pid，
   * 报告里能一眼看出"这块是被谁挡住的"。
   */
  if (opts.windowHwnd) {
    const w2 = grab.captureWindow(opts.windowHwnd, w, h);
    if (w2.ok) {
      const st = grab.stats(w2.bgra, w2.width, w2.height, { step: 2 });
      if (file) grab.writePng(w2.bgra, w2.width, w2.height, file.replace(/\.png$/, '-window.png'));
      const blockedBy = /pid=(\d+)/.exec(last);
      return {
        ok: true, width: w2.width, height: w2.height, stats: st,
        owner: { hwnd: opts.windowHwnd, pid: -1, ours: true },
        file, occluded: true, occludedBy: blockedBy ? Number(blockedBy[1]) : -1, note: last,
      };
    }
    return { ok: false, reason: last + '；PrintWindow 也失败：' + (w2.error || '') };
  }
  return { ok: false, reason: last || '未知原因' };
}

/* ============================================================
   前台拉起（AttachThreadInput 借权限；绝不用 mouse_event）
   —— 与阶段 1 同一套，只在本脚本里，不写进业务代码
   ============================================================ */

let focusFns = null;
function focusNative() {
  if (focusFns) return focusFns;
  const koffi = require(path.join(ROOT, 'node_modules', 'koffi'));
  const u = koffi.load('user32.dll');
  const k32 = koffi.load('kernel32.dll');
  focusFns = {
    GetCurrentThreadId: k32.func('GetCurrentThreadId', 'uint32', []),
    GetWindowThreadProcessId: u.func('GetWindowThreadProcessId', 'uint32', ['void*', '_Out_ uint32*']),
    AttachThreadInput: u.func('AttachThreadInput', 'bool', ['uint32', 'uint32', 'bool']),
    ShowWindow: u.func('ShowWindow', 'bool', ['void*', 'int']),
    BringWindowToTop: u.func('BringWindowToTop', 'bool', ['void*']),
    SetForegroundWindow: u.func('SetForegroundWindow', 'bool', ['void*']),
    SetActiveWindow: u.func('SetActiveWindow', 'void*', ['void*']),
    SetFocus: u.func('SetFocus', 'void*', ['void*']),
  };
  return focusFns;
}

function focusApp(mainHwnd) {
  if (!mainHwnd) return;
  const f = focusNative();
  let attached = false;
  let fgTid = 0;
  const ourTid = f.GetCurrentThreadId();
  try {
    const fg = nw.getForegroundWindow();
    const holder = [0];
    if (fg) fgTid = f.GetWindowThreadProcessId(fg, holder) || holder[0];
    if (fgTid && fgTid !== ourTid) attached = !!f.AttachThreadInput(ourTid, fgTid, true);
    f.ShowWindow(mainHwnd, 9);      // SW_RESTORE
    f.BringWindowToTop(mainHwnd);
    f.SetForegroundWindow(mainHwnd);
    f.SetActiveWindow(mainHwnd);
    f.SetFocus(mainHwnd);
  } catch (e) {
    console.log('  focusApp 出错: ' + (e instanceof Error ? e.message : String(e)));
  } finally {
    if (attached) {
      try { f.AttachThreadInput(ourTid, fgTid, false); } catch { /* */ }
    }
  }
}

/** 本应用（主窗 / mpv / HUD）是否在前台 */
function isOurWindow(h) {
  if (!h) return false;
  const root = nw.getRoot(h);
  return ourHwnds.some((x) => x && (x === h || x === root));
}

async function focusAppViaCdp(cdp) {
  try { await cdp.send('Page.bringToFront', {}, 5000); } catch { /* */ }
  try { await cdp.eval('window.focus()', false); } catch { /* */ }
}

/* ============================================================
   本地 HTTP 工具（给流代理发 Range 请求，统计上游调用次数）
   ============================================================ */
function httpRange(url, rangeHeader, timeoutMs = 15000) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(url); } catch (e) { resolve({ status: 0, bytes: 0, error: 'bad url: ' + url }); return; }
    const req = http.request({
      host: u.hostname, port: u.port, path: u.pathname + u.search, method: 'GET',
      headers: { Range: rangeHeader },
    }, (res) => {
      let n = 0;
      res.on('data', (c) => { n += c.length; });
      res.on('end', () => resolve({ status: res.statusCode, bytes: n, headers: res.headers }));
    });
    req.on('error', (e) => resolve({ status: 0, bytes: 0, error: e.message }));
    req.setTimeout(timeoutMs, () => { req.destroy(new Error('timeout')); });
    req.end();
  });
}

/* ============================================================
   主流程
   ============================================================ */

let myPid = 0;
let cli = null;
let cdnSrv = null;
let apiSrv = null;
let appProc = null;

(async () => {
  const t0 = Date.now();
  console.log('════════════════════════════════════════════════════════');
  console.log('  星幕影院 V3 · 阶段 2 真机验收（本地 mock 夸克 + 真 mpv 出画）');
  console.log('════════════════════════════════════════════════════════');

  /* ---------------- ⓿ 前置 ---------------- */
  section('⓿ 前置条件');
  ok('彩色测试视频存在且够大（mpv 能真解码 + 覆盖多块 Range）', TOTAL_CHUNKS >= 4,
    `${(TOTAL / 1048576).toFixed(1)} MB / ${TOTAL_CHUNKS} 个 4MB 块 / md5 ${VIDEO_MD5.slice(0, 8)}…`);
  ok('mpv.exe 存在', fs.existsSync(MPV_EXE));
  const initOk = nw.initNative();
  ok('koffi 原生模块初始化', initOk, initOk ? '' : (nw.nativeStatus().reason || ''));
  if (!initOk) return finish(t0);
  grab.ensureDpiAware();

  if (listProcs(['mpv.exe']).length > 0) {
    console.log('  ⚠ 已有 mpv.exe 在跑，先清掉，避免污染"零残留"断言');
    try { execFileSync('taskkill', ['/F', '/IM', 'mpv.exe'], { timeout: 15000, windowsHide: true }); } catch { /* */ }
    await sleep(1000);
  }

  /* ---------------- 本地 mock 服务 ---------------- */
  section('① 本地 mock 服务（夸克 API + CDN，全在 127.0.0.1）');
  const cdnB = await startCdn();
  cdnSrv = cdnB.srv;
  ok('mock CDN 已起（真 Range 响应）', cdnB.port > 0, `127.0.0.1:${cdnB.port}`);
  const apiB = await startApi(cdnB.port);
  apiSrv = apiB.srv;
  ok('mock 夸克 API 已起', apiB.port > 0, `127.0.0.1:${apiB.port}`);

  /* ---------------- 启动真实应用 ---------------- */
  section('② 真实启动应用（离线硬闸 + 夸克端点/login 页都指向本地 mock）');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  env.STARBASE_OFFLINE = '1';
  env.STARBASE_QUARK_ENDPOINT = `http://127.0.0.1:${apiB.port}`;
  // 让主进程把内部日志打到 stdout（失败时唯一的线索来源）
  env.STARBASE_LOG = '1';
  // 登录窗口加载本地测试页，绝不访问夸克官网（生产不带这个变量 → 官方登录页）
  env.STARBASE_QUARK_LOGIN_URL = `http://127.0.0.1:${apiB.port}/login`;

  const userDataDir = path.join(SHOTS, 'verify2-userdata');
  try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch { /* */ }

  appProc = spawn(ELECTRON_EXE, [
    ROOT,
    `--remote-debugging-port=${DEBUG_PORT}`,
    `--user-data-dir=${userDataDir}`,
  ], { env, stdio: ['ignore', 'pipe', 'pipe'], cwd: ROOT });
  myPid = appProc.pid;
  ourPids.add(myPid);

  const appLog = [];
  appProc.stdout?.on('data', (b) => appLog.push(b.toString()));
  appProc.stderr?.on('data', (b) => appLog.push(b.toString()));

  ok('应用进程已启动', !!myPid, `pid=${myPid}`);

  let targets = [];
  try {
    targets = await waitTargets(DEBUG_PORT, 45000);
  } catch (e) {
    ok('DevTools 端口可用', false, e.message);
    console.log(appLog.join('').slice(-3000));
    return finish(t0);
  }
  const appTarget = targets.find((t) => /app\/index\.html/.test(t.url));
  ok('主窗口渲染进程存在', !!appTarget, appTarget ? appTarget.url : '(没有)');
  if (!appTarget) { console.log(appLog.join('').slice(-3000)); return finish(t0); }

  cli = await Cdp.connect(appTarget.webSocketDebuggerUrl);
  await cli.send('Runtime.enable');
  await sleep(1500);

  let mainHwnd = null;
  for (let i = 0; i < 30 && !mainHwnd; i++) {
    mainHwnd = nw.findWindowByPid(myPid);
    if (!mainHwnd) await sleep(300);
  }
  ok('主窗口 HWND 已定位', !!mainHwnd);
  if (!mainHwnd) return finish(t0);
  ourHwnds = [mainHwnd];

  const logAll = () => appLog.join('');
  ok('主进程确认使用本地 mock 端点（不是真实夸克域）',
    logAll().includes('夸克端点已指向本地 mock'),
    logAll().includes('夸克端点已指向本地 mock') ? '' : '日志里没有该行');

  /* ---------------- ③ 登录链路 ---------------- */
  section('③ 登录链路（真 Cookie 采集 + 先验证再加密落盘）');

  // 开登录窗口（不 await：它会一直等到登录完成）
  const loginPromise = cli.eval("window.star.invoke('quark:login')", true)
    .catch((e) => ({ ok: false, error: { message: String(e && e.message) } }));

  // 找登录窗口的 target：不是 app/index 也不是 hud/index
  let loginTarget = null;
  for (let i = 0; i < 40 && !loginTarget; i++) {
    await sleep(400);
    try {
      const t2 = await waitTargets(DEBUG_PORT, 3000);
      loginTarget = t2.find((t) => !/app\/index\.html/.test(t.url) && !/hud\/index\.html/.test(t.url));
    } catch { /* 继续等 */ }
  }
  ok('登录窗口已打开（独立分区 persist:quark-auth）', !!loginTarget,
    loginTarget ? loginTarget.url.slice(0, 80) : '(没有)');

  /**
   * 往**登录窗口所在分区**写 mock 登录 Cookie。
   *
   * 用 CDP `Network.setCookie`（在登录窗口 target 上执行）—— 它落到的就是
   * `persist:quark-auth` 的 cookie jar，所以 auth.ts 的
   * `session.cookies.get({domain:'quark.cn'})` 读到的是**真的** cookie，
   * 「先验证再加密落盘 + 自动关窗」整条链都是真跑的。
   *
   * 注意 `_UP_A` 特意放在 `drive-pc.quark.cn` 子域 ——
   * 这正是"只按 pan.quark.cn 采集会漏字段"的那个坑。
   */
  let cookieSet = 0;
  if (loginTarget) {
    const loginCdp = await Cdp.connect(loginTarget.webSocketDebuggerUrl);
    await loginCdp.send('Network.enable').catch(() => { /* */ });
    for (const c of [
      { name: '__pus', value: 'MOCKPUSVALUE123456', domain: '.quark.cn' },
      { name: '__puus', value: 'MOCKPUUSVALUE98765', domain: '.quark.cn' },
      { name: '_UP_A', value: 'MOCKUPAVALUE5555', domain: 'drive-pc.quark.cn' },
      { name: 'b-user-id', value: 'mock-user-1', domain: '.quark.cn' },
    ]) {
      try {
        const r = await loginCdp.send('Network.setCookie', {
          name: c.name, value: c.value, domain: c.domain, path: '/', secure: false,
        });
        if (r && (r.success === true || r.success === undefined)) cookieSet++;
      } catch { /* 个别字段名被拒也不影响其它 */ }
    }
    ok('mock 登录 Cookie 已写入登录分区', cookieSet >= 3, `${cookieSet}/4 个`);
  }

  let loginRes = null;
  try {
    loginRes = await Promise.race([loginPromise, sleep(35000).then(() => null)]);
  } catch { /* */ }
  const loggedIn = !!(loginRes && loginRes.ok && loginRes.data && loginRes.data.loggedIn);
  ok('登录流程走通（真 Cookie → 验证 → 落盘 → 自动关窗）', loggedIn,
    loggedIn ? `昵称 ${loginRes.data.nickname}` : JSON.stringify(loginRes || '(超时)').slice(0, 200));

  // 凭证文件：必须存在、必须不是明文
  const credPath = path.join(userDataDir, 'quark-credentials.enc');
  const credExists = fs.existsSync(credPath);
  ok('凭证文件已加密落盘（quark-credentials.enc）', credExists,
    credExists ? `${fs.statSync(credPath).size} 字节` : '(缺失)');
  if (credExists) {
    const asText = fs.readFileSync(credPath).toString('latin1');
    const leaks = ['MOCKPUSVALUE', 'MOCKPUUSVALUE', 'MOCKUPAVALUE', '__pus=', '__puus=', '_UP_A=']
      .filter((s) => asText.includes(s));
    ok('凭证文件里没有明文 Cookie 片段', leaks.length === 0,
      leaks.length ? '泄漏: ' + leaks.join(',') : '');
    ok('凭证文件不是明文 JSON', !(asText.trimStart().startsWith('{') && asText.includes('cookie')));
  }
  // 登录窗自动关闭（不再有非 app/hud 的 target）
  {
    let still = null;
    for (let i = 0; i < 10 && !still; i++) {
      await sleep(300);
      try {
        const t3 = await waitTargets(DEBUG_PORT, 2000);
        still = t3.find((t) => !/app\/index\.html/.test(t.url) && !/hud\/index\.html/.test(t.url)) || null;
      } catch { /* */ }
    }
    ok('登录成功后自动关闭登录窗口', !still, still ? '还开着: ' + still.url.slice(0, 60) : '');
  }

  /* ---------------- ④ 粘贴即播 ---------------- */
  section('④ 粘贴分享链接 → 不弹确认框 → 只转存 1 集 → 真 mpv 出画');

  // 打开夸克页（真实点击左侧栏图标）
  /**
   * 侧栏标签现在是「网盘」（不再是「夸克」）——
   * 这里按 `data-nav` 定位，标签怎么改都不影响脚本，
   * 并且**把点击结果断言出来**，避免找不到元素时静默继续。
   */
  const clickedNav = await cli.eval(`(() => {
    const el = document.querySelector('.nav-item[data-nav="quark"]')
      || Array.from(document.querySelectorAll('.nav-item')).find((e) => /网盘|夸克/.test(e.textContent || ''));
    if (el) el.click();
    return !!el;
  })()`);
  await sleep(1500);
  ok('左栏「网盘」入口可点', clickedNav);
  /**
   * 已登录态落点用 `data-role="quark-panel"` 检测：
   * 夸克页现在是「单行状态栏 + 文件列表」，旧的 `.card` 容器已经不在了。
   */
  const onQuarkPage = await cli.eval("!!document.querySelector('[data-role=quark-panel]')");
  ok('夸克页已打开（已登录态：粘贴框 + 账号概览）', onQuarkPage);

  const shareText = '我用夸克网盘给你分享了「星幕测试剧 全12集」，点击链接或复制整段内容，打开「夸克APP」即可获取。\n'
    + `链接：https://pan.quark.cn/s/${SHARE_ID}\n提取码：${PASSCODE}\n`
    + '（本消息由测试脚本生成，不涉及任何真实分享）';

  /**
   * **走真实界面入口**：把文案填进顶部全局粘贴框 + 回车。
   *
   * 为什么不直接 `invoke('quark:playShare')`：
   * 那样只有主进程在干活，渲染层的 `playing` 永远是 false ——
   * 播放页不挂载、右侧选集栏不出现，等于跳过了一半链路（假绿）。
   * 这里用 React 认可的方式设值（原生 setter + input 事件），再发真键盘回车。
   */
  const beforeSave = api.saveCalls;
  const typed = await cli.eval(`(() => {
    const inp = document.querySelector('.app-chrome input');
    if (!inp) return { ok: false, reason: '找不到顶部粘贴框' };
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(inp, ${JSON.stringify(shareText)});
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    inp.focus();
    return { ok: true, len: inp.value.length };
  })()`);
  ok('顶部全局粘贴框可写入（真实界面入口）', !!(typed && typed.ok),
    typed && typed.ok ? `${typed.len} 字符` : (typed && typed.reason) || '');

  // 真键盘回车（Enter 的 VK = 13）
  await cli.send('Input.dispatchKeyEvent', {
    type: 'rawKeyDown', key: 'Enter', code: 'Enter',
    windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
  });
  await cli.send('Input.dispatchKeyEvent', {
    type: 'char', key: 'Enter', code: 'Enter', text: '\r', unmodifiedText: '\r',
    windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
  });
  await cli.send('Input.dispatchKeyEvent', {
    type: 'keyUp', key: 'Enter', code: 'Enter',
    windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
  });

  // 等渲染层把界面切到播放页（这一条本身就是"用户少一步"的证据）
  let enteredPlayer = false;
  for (let i = 0; i < 90 && !enteredPlayer; i++) {
    await sleep(400);
    enteredPlayer = await cli.eval("!!document.querySelector('.stage-surface')");
  }
  ok('回车后界面自动进入播放页（.stage-surface 挂载）', enteredPlayer);

  const playState = await cli.eval("window.star.invoke('quark:playMeta')", true).catch(() => null);
  ok('粘贴即播生效（已建立夸克播放会话）', !!playState,
    playState ? `第 ${playState.index + 1}/${playState.total} 集` : '');

  const dialogCount = await cli.eval("document.querySelectorAll('[role=dialog], .modal, .confirm-dialog').length");
  ok('没有弹确认框（一次粘贴直接开播）', dialogCount === 0, `dialog 元素 ${dialogCount} 个`);

  const saveDelta = api.saveCalls - beforeSave;
  ok('只转存了 1 个文件（多集不整部转存）', saveDelta === 1, `save 调用 ${saveDelta} 次`);
  ok('广告小视频与图片被过滤（云端只有 1 个正片）',
    api.cloudFiles.size === 1 && ![...api.cloudFiles.values()].some((f) => /加群|\.jpg/.test(f.name)),
    `${[...api.cloudFiles.values()].map((f) => f.name).join(', ')}`);

  let epCount = 0;
  for (let i = 0; i < 25 && epCount < 2; i++) {
    await sleep(300);
    epCount = await cli.eval(
      "Array.from(document.querySelectorAll('aside button')).filter(b=>/E\\d|星幕测试剧/.test(b.textContent||'')).length");
  }
  ok('右侧选集栏列出了多集（不进目录页也能选集）', epCount >= 2, `选集按钮 ${epCount} 个`);

  const mpvPids = listProcs(['mpv.exe']);
  ok('mpv.exe 子进程在跑', mpvPids.length > 0, 'pid=' + mpvPids.join(','));
  if (mpvPids[0]) ourPids.add(mpvPids[0]);

  let mpvHwnd = null;
  for (let i = 0; i < 30 && !mpvHwnd; i++) {
    if (mpvPids[0]) mpvHwnd = nw.findWindowByPid(mpvPids[0]);
    if (!mpvHwnd) await sleep(250);
  }
  ok('mpv 窗口已定位（按 pid 精确找）', !!mpvHwnd);
  ourHwnds = [mainHwnd, mpvHwnd].filter(Boolean);

  await focusApp(mainHwnd);
  await focusAppViaCdp(cli);
  await sleep(700);

  await cli.eval(`(() => {
    const el = document.querySelector('.stage-surface');
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return window.star.invoke('stage:setVideoRect', { left: r.left, top: r.top, width: r.width, height: r.height });
  })()`, true);
  await sleep(1200);

  let state1 = null;
  for (let i = 0; i < 30; i++) {
    await sleep(500);
    state1 = await cli.eval("window.star.invoke('mpv:state')", true);
    if (state1 && state1.positionSec > 0.6 && state1.width > 0) break;
  }
  ok('mpv 真在解码（时间在推进 + 拿到分辨率）',
    !!(state1 && state1.positionSec > 0.6 && state1.width > 0),
    state1 ? `${state1.positionSec.toFixed(2)}s / ${state1.width}x${state1.height}` : '');

  const mpvB = mpvHwnd ? nw.getVisibleBounds(mpvHwnd) : null;
  ok('mpv 窗口有真实尺寸', !!(mpvB && mpvB.width > 200 && mpvB.height > 100),
    mpvB ? `${mpvB.x},${mpvB.y} ${mpvB.width}x${mpvB.height}` : '');

  if (mpvB) {
    await sleep(1200);
    const s1 = await shotVerified(mpvB.x, mpvB.y, mpvB.width, mpvB.height,
      path.join(SHOTS, 'v3s2-1-playing.png'), { windowHwnd: mpvHwnd });
    if (!s1.ok) {
      ok('夸克播放画面截屏（像素归属已核对）', false, s1.reason);
    } else {
      if (s1.occluded) {
        console.log(`  ⚠ 屏幕被第三方窗口（pid=${s1.occludedBy}）遮挡，已改用 PrintWindow 抓 mpv 窗口自身`);
      }
      console.log(`  非黑 ${s1.stats.nonBlackPct}%  彩色 ${s1.stats.coloredPct}%  平均亮度 ${s1.stats.avgLum}`);
      ok('夸克视频真出画面（非黑 > 50%）', s1.stats.nonBlackPct > 50, `${s1.stats.nonBlackPct}%`);
      ok('夸克画面是彩色的（不是黑屏/静态图）', s1.stats.coloredPct > 8, `${s1.stats.coloredPct}%`);
    }
  }

  /* ---------------- ⑤ 并发 ≤ 2 ---------------- */
  section('⑤ 上游并发严格 ≤ 2（QUARK_MAX_CONCURRENCY）');
  ok('mock CDN 观测到的最大并发 ≤ 2', cdn.maxActive <= 2, `峰值 ${cdn.maxActive}（请求 ${cdn.requests} 次）`);
  ok('确实发生了多次上游请求（不是"没并发"的假绿）', cdn.requests >= 2, `${cdn.requests} 次`);
  /**
   * 峰值 1 是**正确**的（甚至更好）：滚动缓存是"按需一块一块要"，
   * 播放线程吃本地/单块时本来就只有 1 路；`≤2` 是**上限**而不是"必须打满 2 路"。
   * 所以这里只断言"没超上限"，并且明确把实测峰值打出来给人看。
   */
  ok('峰值没有超过 2（1 路也算合格，2 是上限不是目标）', cdn.maxActive >= 1 && cdn.maxActive <= 2,
    `峰值 ${cdn.maxActive}`);
  const meta1 = await cli.eval("window.star.invoke('quark:playMeta')", true);
  ok('主进程自报的上游连接数 ≤ 2', !!(meta1 && meta1.inflight <= 2),
    meta1 ? `inflight=${meta1.inflight} 缓存=${(meta1.cacheBytes / 1048576).toFixed(1)}MB` : '(没拿到 playMeta)');
  ok('画质档第一档是「原画（会员直链）」',
    !!(meta1 && meta1.qualities && meta1.qualities[0] && meta1.qualities[0].label.includes('原画')),
    meta1 ? meta1.qualities.map((q) => q.label).join(' / ') : '');

  /* ---------------- ⑥ seek ---------------- */
  section('⑥ 播放中 seek（往前 / 往回都不卡死）');
  const dur = (state1 && state1.durationSec) || 0;
  const target = dur > 6 ? Math.min(dur - 1.5, 6) : Math.max(1, dur * 0.6);
  await cli.eval(`window.star.invoke('mpv:seek', ${target})`, true);
  await sleep(2500);
  const state2 = await cli.eval("window.star.invoke('mpv:state')", true);
  ok('往前 seek 后继续正常播放', !!(state2 && state2.positionSec >= target - 1.5),
    state2 ? `${state2.positionSec.toFixed(2)}s（目标 ${target.toFixed(1)}s）` : '');

  /**
   * **截屏前必须重新把应用拿到前台。**
   *
   * 前面那些 CDP 调用、mpv 重建窗口、HUD 显示都会让前台跑到别处去
   * （实测抢到 pid=1580 的无关窗口上 → 像素归属核对失败 → 假红）。
   * 阶段 1 已经踩过同一个坑，这里每次都重新拉一次。
   */
  const refocus = async () => {
    /**
     * **mpv 是独立窗口**，只把主窗口拉到前台，mpv 仍然可能被别的窗口压住
     * （实测中心点像素属于 pid=1580 的无关窗口 → 归属核对失败 → 假红）。
     * 这里把主窗外加 mpv 一起拉，顺序是主窗先、mpv 后（mpv 是主窗的 owned window，
     * 拉主窗会把它带上来，但显式拉一次更稳）。
     */
    focusApp(mainHwnd);
    await focusAppViaCdp(cli);
    await sleep(500);
    if (mpvHwnd) {
      try { nw.showWindow(mpvHwnd, nw.SW_SHOWNOACTIVATE); } catch { /* */ }
      await sleep(200);
    }
    if (!isOurWindow(nw.getForegroundWindow())) {
      focusApp(mainHwnd);
      await sleep(400);
    }
  };
  await refocus();

  if (mpvB) {
    const s2 = await shotVerified(mpvB.x, mpvB.y, mpvB.width, mpvB.height,
      path.join(SHOTS, 'v3s2-2-after-seek.png'), { windowHwnd: mpvHwnd });
    if (s2.ok) {
      ok('seek 之后画面仍非黑 + 彩色', s2.stats.nonBlackPct > 50 && s2.stats.coloredPct > 8,
        `非黑 ${s2.stats.nonBlackPct}% 彩色 ${s2.stats.coloredPct}%`);
    } else { ok('seek 之后截屏', false, s2.reason); }
  } else { ok('seek 之后截屏', false, '没有 mpv 窗口几何'); }

  await cli.eval("window.star.invoke('mpv:seek', 0.8)", true);
  await sleep(2200);
  const state3 = await cli.eval("window.star.invoke('mpv:state')", true);
  ok('往回 seek 后仍能继续播（没有 EOF/卡死）',
    !!(state3 && state3.positionSec > 0.5 && !state3.eof),
    state3 ? `${state3.positionSec.toFixed(2)}s eof=${state3.eof}` : '');
  await refocus();
  if (mpvB) {
    const s3 = await shotVerified(mpvB.x, mpvB.y, mpvB.width, mpvB.height,
      path.join(SHOTS, 'v3s2-3-back-seek.png'), { windowHwnd: mpvHwnd });
    if (s3.ok) {
      ok('往回 seek 之后画面正常', s3.stats.nonBlackPct > 50 && s3.stats.coloredPct > 8,
        `非黑 ${s3.stats.nonBlackPct}% 彩色 ${s3.stats.coloredPct}%`);
    } else { ok('往回 seek 截屏', false, s3.reason); }
  } else { ok('往回 seek 截屏', false, '没有 mpv 窗口几何'); }

  /* ---------------- ⑦ 切集 + 60 秒内复用 ---------------- */
  section('⑦ 切集只转存当前集 + 60 秒内切回来不重复转存');
  try {
    const before = api.saveCalls;
    /**
     * **真实点击右侧选集栏**（不是 invoke）。这样切集走的是用户点的那条路，
     * 也顺带证明选集栏确实渲染出了每一集。
     */
    const clicked = await cli.eval(`(() => {
      const btns = Array.from(document.querySelectorAll('aside button'));
      const hit = btns.find((b) => /E02|S01E02/.test(b.textContent || ''));
      if (!hit) return { ok: false, reason: '选集栏里没有第 2 集按钮：' + btns.map(b => (b.textContent||'').slice(0,20)).join(' | ') };
      hit.click();
      return { ok: true, text: (hit.textContent || '').trim().slice(0, 40) };
    })()`);
    ok('真实点击选集栏里的第 2 集', !!(clicked && clicked.ok),
      clicked && clicked.ok ? clicked.text : (clicked && clicked.reason) || '');

    // 等切换完成（转存 1.5s + 直链 1.5s + mpv 换源；给足 30 秒）
    let sw1 = null;
    for (let i = 0; i < 75; i++) {
      await sleep(400);
      sw1 = await cli.eval("window.star.invoke('quark:playMeta')", true).catch(() => null);
      if (sw1 && sw1.index === 1) break;
    }
    ok('已切到第 2 集（索引 = 1）', !!(sw1 && sw1.index === 1), sw1 ? `index=${sw1.index}` : '');
    const afterEp2 = api.saveCalls;
    ok('切集产生 1 次转存（只存当前这集）', afterEp2 - before === 1, `${afterEp2 - before} 次`);
    await sleep(2500);

    // 再点回第 1 集（60 秒窗口内）
    const clicked2 = await cli.eval(`(() => {
      const btns = Array.from(document.querySelectorAll('aside button'));
      const hit = btns.find((b) => /E01|S01E01/.test(b.textContent || ''));
      if (!hit) return { ok: false, reason: '选集栏里没有第 1 集按钮' };
      hit.click();
      return { ok: true };
    })()`);
    ok('真实点击选集栏里的第 1 集', !!(clicked2 && clicked2.ok));

    let sw2 = null;
    for (let i = 0; i < 40; i++) {
      await sleep(400);
      sw2 = await cli.eval("window.star.invoke('quark:playMeta')", true).catch(() => null);
      if (sw2 && sw2.index === 0) break;
    }
    ok('已切回第 1 集（索引 = 0）', !!(sw2 && sw2.index === 0), sw2 ? `index=${sw2.index}` : '');
    const afterBack = api.saveCalls;
    ok('60 秒内切回来**不再转存**（复用云端现成文件）', afterBack === afterEp2,
      `转存次数仍为 ${afterBack}`);
    await sleep(2000);
  } catch (e) {
    ok('切集 / 60 秒复用这一段', false, String(e && e.message).slice(0, 160));
  }

  /* ---------------- ⑧ 直链 403 → 静默续签 1 次 ---------------- */
  section('⑧ 直链 403 → 静默续签 1 次（画面不中断）');
  try {
    /**
     * 起点：**先停播（把会话清掉），再建一个干净会话，然后主动打代理**。
     *
     * 为什么不能直接打"正在播的会话"：mpv 的预读窗口会把整片都读进本地缓存
     * （实测 18MB 的片子，缓存直接等于全片），任何 Range 都命中本地 →
     * 打不到上游 → "续签 0 次 / CDN 请求 0 次"（连续两次假红）。
     *
     * 停播后再起播会建**新的空会话**，但 mpv 立刻又会开始预读。
     * 所以这里用「停播 → 起播 → 立刻打探针」的窗口：探针比预读先到。
     * 探针取的是靠后一段（避开尾部 8MB 索引锁定区）。
     */
    await cli.eval("window.star.invoke('mpv:stop')", true, 30000).catch(() => { /* */ });
    await sleep(1500);

    cdn.fail403 = 1;   // 上膛：下一次 CDN 请求返回 403（模拟直链签名过期）
    const beforeReq = cdn.requests;
    const beforeDl = api.hits.get('/file/download') || 0;
    const beforeSave = api.saveCalls;

    // 重新起播（空缓存会话）
    const rp = await cli.eval("window.star.invoke('quark:selectEpisode', 0)", true, 60000);
    ok('重建一个空缓存会话', !!(rp && rp.ok),
      rp && rp.ok ? `第 ${rp.data.index + 1} 集` : JSON.stringify(rp).slice(0, 140));

    // 诊断通道拿当前会话的本地流地址
    const url = await cli.eval("window.star.invoke('quark:streamUrl')", true);
    ok('拿到当前会话的本地流地址', !!url,
      url ? url.replace(/\/s\/[0-9a-f]+/, '/s/<token>') : '(null)');

    if (url) {
      // 打一个靠后的小区间（不碰尾部 8MB 索引锁定区）
      const probeStart = Math.max(0, TOTAL - (12 * 1024 * 1024));
      const probeEnd = Math.min(TOTAL - 1, probeStart + 131071);
      const resp = await httpRange(url, `bytes=${probeStart}-${probeEnd}`, 30000);
      ok('直接请求本地流代理拿到了数据（403 → 续签 → 成功）',
        resp.status === 206 && resp.bytes > 0,
        `HTTP ${resp.status} / ${(resp.bytes / 1024).toFixed(0)} KB @ ${probeStart}${resp.error ? ' / ' + resp.error : ''}`);
    } else {
      ok('直接请求本地流代理拿到了数据（403 → 续签 → 成功）', false, '没有流地址');
    }

    const dlDelta = (api.hits.get('/file/download') || 0) - beforeDl;
    const reqDelta = cdn.requests - beforeReq;
    ok('403 之后自动续签了直链（多要了一次 download_url）', dlDelta >= 1, `续签 ${dlDelta} 次`);
    ok('403 之后继续向上游拉数据（没有停在失败上）', reqDelta >= 2, `CDN 请求 ${reqDelta} 次`);
    ok('这一段没有多转存（没有多余的云盘写）', api.saveCalls === beforeSave,
      `转存次数 ${api.saveCalls}（前 ${beforeSave}）`);

    const meta2 = await cli.eval("window.star.invoke('quark:playMeta')", true);
    ok('续签后上游并发仍 ≤ 2', !!(meta2 && meta2.inflight <= 2), meta2 ? `inflight=${meta2.inflight}` : '');
  } catch (e) {
    ok('直链 403 续签这一段', false, String(e && e.message).slice(0, 160));
  }

  /* ---------------- ⑨ 停播 → 本地缓存零残留 ---------------- */
  section('⑨ 停止播放 → 本地会话缓存目录真的不存在');
  try {
    const cfg = await cli.eval("window.star.invoke('quark:cacheConfig')", true).catch(() => null);
    const dir = cfg ? cfg.dir : '';
    const sessBefore = listSessionDirs(dir);
    ok('停播前存在会话缓存目录（说明真有落盘）', sessBefore.length > 0,
      `${sessBefore.length} 个：${sessBefore.slice(0, 2).join(',')}`);
    const bytesBefore = dirBytes(dir);
    ok('停播前缓存里确有字节', bytesBefore > 0, `${(bytesBefore / 1048576).toFixed(1)} MB`);

    await cli.eval("window.star.invoke('mpv:stop')", true);
    let sessAfter = sessBefore;
    for (let i = 0; i < 20; i++) {
      await sleep(200);
      sessAfter = listSessionDirs(dir);
      if (sessAfter.length === 0) break;
    }
    ok('停播后会话缓存目录全部删除（fs.existsSync === false）', sessAfter.length === 0,
      sessAfter.length ? '残留: ' + sessAfter.join(',') : `0 个（原 ${sessBefore.length} 个）`);
    const bytesAfter = dir ? dirBytes(dir) : 0;
    ok('缓存根目录里没有任何残留字节', bytesAfter === 0, `${bytesAfter} 字节`);
  } catch (e) {
    ok('停播零残留这一段', false, String(e && e.message).slice(0, 160));
  }

  /* ---------------- ⑩ 云端白名单 ---------------- */
  section('⑩ 云端清理白名单（绝不碰用户原有文件）');
  try {
    /**
     * `cleanCloud` 要真正走一次云盘写（受 2s 写间隔约束）+ 批量删除。
     * 但这里还有个陷阱：**它会等一个 2 秒写窗口**，而刚才那次 403 探针
     * 之后又发生过转存，所以最坏要等 2~4 秒；再加上限速客户端的 1.5s 同域间隔。
     * 直接给 60 秒，并且失败时把真实原因打出来（不要只说"超时"）。
     */
    let cr = null;
    try {
      cr = await cli.eval("window.star.invoke('quark:cleanCloud')", true, 60000);
    } catch (e) {
      ok('手动清理云端返回成功', false, 'CDP: ' + String(e && e.message).slice(0, 100));
    }
    if (cr) {
      ok('手动清理云端返回成功', !!(cr && cr.ok), cr ? JSON.stringify(cr.data || cr).slice(0, 140) : '');
    }

    /**
     * 失败时把**为什么**打到报告里（只说"超时"没法定位）。
     * 顺手把上游状态打出来：如果 inflight > 0，说明清理请求是被 mpv 的预读
     * 占着并发槽给堵住的 —— 那才是真正的原因。
     */
    if (!cr || !cr.ok || (cr.data && cr.data.deleted === 0)) {
      const diag = await cli.eval("window.star.invoke('quark:cacheStats')", true, 15000).catch(() => null);
      const logTail = logAll().split('\n').filter((l) => /\[cloud\]/.test(l)).slice(-4).join(' ‖ ');
      console.log('    诊断：upstream=' + JSON.stringify(diag) + '\n    云日志：' + logTail);
    }

    const deleted = api.deletedFids.slice();
    ok('云端确实发生了删除（不是空跑）', deleted.length > 0, `${deleted.length} 个 fid`);
    const foreign = deleted.filter((f) => !f.startsWith('cf-'));
    ok('删除请求里**没有任何**用户原有 fid', foreign.length === 0,
      foreign.length ? '越界: ' + foreign.join(',') : '全部 cf- 前缀（本软件转存的）');
    const stillThere = ['user-own-1', 'user-own-2'].filter((f) => !api.userFiles.has(f));
    ok('mock 云端里用户原有文件一个都没少', stillThere.length === 0,
      stillThere.length ? '丢了: ' + stillThere.join(',') : '2 个都还在');
  } catch (e) {
    ok('云端白名单这一段', false, String(e && e.message).slice(0, 160));
  }

  /* ---------------- ⑪ 退出 → mpv 零残留 ---------------- */
  section('⑪ 退出应用 → mpv.exe 零残留');
  {
    try { appProc.kill(); } catch { /* */ }
    let left = 0;
    for (let i = 0; i < 30; i++) {
      await sleep(300);
      left = listProcs(['mpv.exe']).length;
      if (left === 0) break;
    }
    ok('退出后 mpv.exe 进程数 = 0', left === 0, `残留 ${left} 个`);
  }

  console.log('\n  应用日志尾部（最近 40 行，定位失败必看）:');
  const all = appLog.join('').split(/\r?\n/).filter(Boolean);
  console.log('  ' + (all.length ? all.slice(-40).join('\n  ') : '(空 —— 说明主进程没往 stdout 打日志)'));
  const tail = all.filter((l) => /quark|stream|cloud|mpv|play/i.test(l)).slice(-20);
  if (tail.length) {
    console.log('\n  其中 quark/stream/cloud/mpv/play 相关:');
    console.log('  ' + tail.join('\n  '));
  }

  return finish(t0);
})().catch((e) => {
  console.error('\n验收脚本异常: ' + (e && e.stack ? e.stack : e));
  try { cleanup(); } catch { /* */ }
  process.exit(2);
});

/* ============================================================
   工具
   ============================================================ */

function listSessionDirs(root) {
  if (!root || !fs.existsSync(root)) return [];
  try {
    return fs.readdirSync(root).filter((n) => /^sess-[0-9a-f]{8,}$/i.test(n));
  } catch { return []; }
}

function dirBytes(dir) {
  if (!dir || !fs.existsSync(dir)) return 0;
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let names = [];
    try { names = fs.readdirSync(cur); } catch { continue; }
    for (const n of names) {
      const p = path.join(cur, n);
      try {
        const st = fs.statSync(p);
        if (st.isDirectory()) stack.push(p); else total += st.size;
      } catch { /* */ }
    }
  }
  return total;
}

let cleaned = false;
function taskkill(args) {
  // stderr 一律吞掉：进程本来就不存在时 taskkill 会往 stderr 打一行，
  // 那是正常情况（"零残留"就是没进程可杀），不该污染验收输出。
  try {
    execFileSync('taskkill', args, { timeout: 20000, windowsHide: true, stdio: 'ignore' });
  } catch { /* 没这个进程 = 好事 */ }
}

function cleanup() {
  if (cleaned) return;
  cleaned = true;
  try { if (cli) cli.close(); } catch { /* */ }
  try { if (cdnSrv) cdnSrv.close(); } catch { /* */ }
  try { if (apiSrv) apiSrv.close(); } catch { /* */ }
  taskkill(['/F', '/IM', 'mpv.exe']);
}

function finish(t0) {
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  cleanup();
  // 只清本脚本起的这棵进程树（不碰用户其它 Electron 应用）
  if (appProc && appProc.pid) taskkill(['/T', '/F', '/PID', String(appProc.pid)]);

  console.log('\n════════════════════════════════════════════════════════');
  console.log(`  阶段 2 验收结果： ${pass} 通过 / ${fail} 失败   用时 ${secs}s`);
  console.log('════════════════════════════════════════════════════════');
  const bad = results.filter((r) => !r.good);
  if (bad.length) {
    console.log('\n未通过项:');
    for (const b of bad) console.log(`  ✗ ${b.name}${b.extra ? '  ' + b.extra : ''}`);
  }
  console.log(`\n  截图目录: ${SHOTS}`);
  process.exit(fail === 0 ? 0 : 1);
}
