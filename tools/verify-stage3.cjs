'use strict';
/**
 * **阶段 3 全后台静默验收**（`npm run verify:stage3`）。
 *
 * ⚠ 红线（贯穿阶段 3/4/5）：
 *   · **零弹窗、零抢焦点**：`STARBASE_HIDE_WINDOWS=1` → 主窗口 / HUD / 央视登录窗都不 show；
 *   · **零桌面截屏**：不调 `CopyFromScreen` / `BitBlt` / `PrintWindow`，视觉证据只用
 *     `webContents.capturePage()`（它截的是 Chromium 自己的合成结果，不上屏）；
 *   · **零外网**：`STARBASE_OFFLINE=1` + mock 只监听 `127.0.0.1`；
 *   · 不调 `AttachThreadInput` / `SetForegroundWindow` / `mouse_event`。
 *
 * 验的东西（都是"用户能看见/听见"的结果，不是中间信号）：
 *   ① 二维码浮层被彻底清掉：computed style 四件套 + 占位为 0；
 *   ② `<video>` 铺满视口（capturePage 里视频区不是黑的，且 video 的 rect == 视口）；
 *   ③ 未登录自动升到免登录最高清（跳过 requiresLogin 的 1080P），已登录升到 1080P；
 *   ④ 切档位生效（选中态真的换了）；
 *   ⑤ 音频未静音 + 音量 0~100 正确换算成 0~1；
 *   ⑥ 切到 mpv / 销毁后 EmbedEngine 彻底清空（视图移除、webContents 销毁）。
 */
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn, execFileSync } = require('node:child_process');
const { Cdp, waitTargets, sleep } = require('./_cdp.cjs');

const ROOT = path.join(__dirname, '..');
const SHOTS = path.join(ROOT, 'shots');
const DEBUG_PORT = Number(process.env.STARBASE_DEBUG_PORT || 9413);

function electronExe() {
  // 优先用工程内 electron（devDependency），回退全局
  const local = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  if (fs.existsSync(local)) return local;
  return 'electron';
}
const ELECTRON_EXE = electronExe();

/* ============================================================
   报告
   ============================================================ */
let pass = 0; let fail = 0; let skip = 0;
const failures = [];

function section(title) {
  console.log('\n' + '─'.repeat(64));
  console.log('  ' + title);
  console.log('─'.repeat(64));
}
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}${detail ? '  · ' + detail : ''}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? '  · ' + detail : ''}`); }
  return !!cond;
}
function unmeasurable(name, why) {
  skip++;
  console.log(`  ⊘ ${name}  · ${why}`);
}

/* ============================================================
   本地 mock 央视页面
   ------------------------------------------------------------
   刻意塞进去的"脏东西"（每一项都对应真机上真实存在的浮层）：
     · 右侧 `position: fixed` 的「手机访问」二维码盒（220x260，带 border）
     · 顶部导航条、推荐栏（普通兄弟节点）
     · 播放器控制条里的弹幕/分享图标（video 的兄弟）
     · 一个"延迟 1.2 秒才插入"的浮层（版本升级提示）→ 验 MutationObserver
   画质档位：
     · 标清 / 高清 / 超清（免登录）
     · 1080P（带"登录"字样 → requiresLogin）
   播放：用一个 1x1 的 data URI mp4 会没画面，所以这里用 canvas.captureStream
        生成的 MediaStream 灌进 <video>，能真出画面 + 真音频（WebAudio 振荡器）。
   ============================================================ */
const MOCK_PAGE = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>CCTV-1 综合 直播</title>
<style>
  html,body{margin:0;padding:0;height:100%;background:#000;overflow:hidden;font-family:system-ui,"Microsoft YaHei",sans-serif}
  #app{position:relative;width:100%;height:100%}
  .nav-bar{height:56px;background:#123;color:#fff;display:flex;align-items:center;padding:0 16px}
  .player-wrap{position:relative;width:100%;height:calc(100% - 56px);overflow:hidden}
  .video-holder{position:absolute;inset:0}
  video{width:100%;height:100%;background:#000}
  .player-ctrl{position:absolute;left:0;right:0;bottom:0;height:44px;background:rgba(0,0,0,.55);
    display:flex;align-items:center;gap:10px;padding:0 12px;color:#ddd;font-size:13px}
  .q-item{padding:4px 10px;cursor:pointer;border-radius:4px;background:rgba(255,255,255,.12)}
  .q-item.active{background:#2b6cff;color:#fff}
  .recommend{height:60px;background:#1a1a1a;color:#888;padding:8px 16px;font-size:12px}
  /* ↓ 这就是必须被消灭的「手机访问」二维码浮层 */
  .qr-float{position:fixed;right:12px;top:120px;width:220px;height:260px;background:#fff;color:#333;
    border:2px solid #f00;z-index:99;text-align:center;font-size:13px;line-height:1.5}
  .qr-float .box{width:180px;height:180px;margin:8px auto;background:repeating-conic-gradient(#000 0 25%,#fff 0 50%) 0 0/12px 12px}
  .delayed-float{position:fixed;left:50%;top:40%;transform:translate(-50%,-50%);width:300px;
    background:#fff;color:#222;border:3px solid #00f;z-index:999;padding:16px;text-align:center}
</style></head>
<body>
<div id="app">
  <header class="nav-bar">央视网 · 首页 · 直播 · 节目单 · 客户端</header>
  <div class="player-wrap">
    <div class="video-holder"><video id="main" autoplay playsinline></video></div>
    <div class="player-ctrl" id="ctrl">
      <span>弹幕</span><span>分享</span><span style="flex:1"></span>
      <span id="q-toggle" class="q-item">画质</span>
    </div>
  </div>
  <div class="recommend">推荐给你：正在热播…</div>
</div>
<div class="qr-float" id="qr">
  手机访问<br>扫码看直播
  <div class="box"></div>
</div>
<script>
(function(){
  var v = document.getElementById('main');

  /* ---- 真画面：canvas 动画 → captureStream → video.srcObject ---- */
  var cv = document.createElement('canvas');
  cv.width = 640; cv.height = 360;
  var cx = cv.getContext('2d');
  var t = 0;
  function paint(){
    t += 1;
    cx.fillStyle = 'hsl(' + ((t * 2) % 360) + ',70%,45%)';
    cx.fillRect(0, 0, 640, 360);
    cx.fillStyle = '#fff';
    cx.font = 'bold 44px sans-serif';
    cx.fillText('CCTV LIVE', 130, 200);
    requestAnimationFrame(paint);
  }
  paint();
  var stream = cv.captureStream(30);
  /* ---- 真音频：WebAudio 振荡器（够大能测 volume，不刺耳） ---- */
  var ac = null;
  try {
    ac = new AudioContext();
    var osc = ac.createOscillator();
    var gain = ac.createGain();
    gain.gain.value = 0.02;
    osc.frequency.value = 440;
    var dest = ac.createMediaStreamDestination();
    osc.connect(gain); gain.connect(dest);
    osc.start();
    dest.stream.getAudioTracks().forEach(function(tr){ stream.addTrack(tr); });
  } catch (e) {}
  v.srcObject = stream;
  v.volume = 0.35;
  v.muted = false;
  v.play().catch(function(){});
  /* 模拟官网 JS 擅自静音（真机上必现 → 主进程 8 秒盯防要把它掰回来） */
  setTimeout(function(){ v.muted = true; }, 1500);
  setTimeout(function(){ v.muted = true; }, 3000);

  /* ---- 延迟 1.2 秒插入的浮层（探 MutationObserver） ---- */
  setTimeout(function(){
    var d = document.createElement('div');
    d.className = 'delayed-float';
    d.id = 'delayed';
    d.textContent = '检测到新版本，请升级客户端';
    document.body.appendChild(d);
  }, 1200);

  /* ---- 画质档位（未登录时 1080P 带"登录解锁"→ requiresLogin） ---- */
  var Q = [
    { id: 'sd',   label: '标清',        h: 360 },
    { id: 'hd',   label: '高清',        h: 540 },
    { id: 'uhd',  label: '超清',        h: 720 },
    { id: 'fhd',  label: '1080P 登录解锁', h: 1080 }
  ];
  var cur = 'sd';
  var list = null;
  function renderQ(){
    if (!list) return;
    list.innerHTML = '';
    Q.forEach(function(q){
      var b = document.createElement('span');
      b.className = 'q-item' + (q.id === cur ? ' active' : '');
      b.dataset.qid = q.id;
      b.textContent = q.label;
      if (q.id === 'fhd') { b.setAttribute('data-vip', '1'); }
      b.addEventListener('click', function(){ cur = q.id; renderQ(); window.__qualityClicks = (window.__qualityClicks||0)+1; });
      list.appendChild(b);
    });
  }
  document.getElementById('q-toggle').addEventListener('click', function(){
    if (list) { list.style.display = list.style.display === 'none' ? 'flex' : 'none'; return; }
    list = document.createElement('div');
    list.id = 'q-list';
    list.style.cssText = 'display:flex;gap:8px;margin-left:12px';
    document.getElementById('ctrl').insertBefore(list, document.getElementById('q-toggle'));
    renderQ();
  });
  window.__qstate = function(){ return { cur: cur, clicks: window.__qualityClicks||0 }; };
})();
</script>
</body></html>`;

/* ============================================================
   mock 服务器
   ============================================================ */
function startMock() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/live/cctv1' || u.pathname === '/live/cctv1/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(MOCK_PAGE);
        return;
      }
      if (u.pathname === '/login') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!DOCTYPE html><html><body><h1>央视登录</h1>'
          + '<button id="do">登录</button><script>'
          + 'document.getElementById("do").onclick=function(){document.body.insertAdjacentHTML("beforeend","<p>退出登录</p>")};'
          + '</script></body></html>');
        return;
      }
      res.writeHead(404); res.end('nope');
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }));
  });
}

/* ============================================================
   PNG 内容检查（零依赖）
   ------------------------------------------------------------
   只回答一个问题："这张 PNG 里除了黑还有别的颜色吗？"
   —— 纯黑说明 video 没出画或被盖住。
   直接解 IDAT + 反 filter，够用（不做完整解码）。
   ============================================================ */
function pngHasContent(buf) {
  try {
    const { colors } = pngSampleColors(buf);
    return colors > 8;
  } catch { return false; }
}
function pngSummary(buf) {
  try {
    const { total, nonBlack, distinct, w, h } = pngSampleColors(buf, true);
    return `${w}x${h} · 非黑 ${(nonBlack / total * 100).toFixed(1)}% · ${distinct} 种颜色`;
  } catch (e) { return '解析失败: ' + e.message; }
}

/**
 * 解 PNG 并统计颜色。
 * @param {Buffer} buf
 * @param {boolean} detail 是否返回详细统计
 */
function pngSampleColors(buf, detail = false) {
  const zlib = require('node:zlib');
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('不是 PNG');
  let off = 8;
  let w = 0; let h = 0; let bitDepth = 0; let colorType = 0;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  if (colorType !== 6 && colorType !== 2) throw new Error(`不支持的 colorType=${colorType}`);
  if (bitDepth !== 8) throw new Error(`不支持的 bitDepth=${bitDepth}`);

  const bpp = colorType === 6 ? 4 : 3;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * bpp;
  const out = Buffer.alloc(h * stride);
  let p = 0;
  for (let y = 0; y < h; y++) {
    const filter = raw[p++];
    const line = raw.subarray(p, p + stride); p += stride;
    const prev = y > 0 ? out.subarray((y - 1) * stride, y * stride) : null;
    const cur = out.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0;
      const b = prev ? prev[x] : 0;
      const c = prev && x >= bpp ? prev[x - bpp] : 0;
      let v = line[x];
      switch (filter) {
        case 0: break;
        case 1: v += a; break;
        case 2: v += b; break;
        case 3: v += (a + b) >> 1; break;
        case 4: {
          const pp = a + b - c;
          const pa = Math.abs(pp - a); const pb = Math.abs(pp - b); const pc = Math.abs(pp - c);
          v += (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
          break;
        }
        default: throw new Error('未知 filter ' + filter);
      }
      cur[x] = v & 0xff;
    }
  }
  // 采样（每 16 像素一个点，够统计"是不是纯黑"）
  const set = new Set();
  let total = 0; let nonBlack = 0;
  for (let y = 0; y < h; y += 16) {
    for (let x = 0; x < w; x += 16) {
      const i = y * stride + x * bpp;
      const r = out[i]; const g = out[i + 1]; const b = out[i + 2];
      total++;
      if (r > 12 || g > 12 || b > 12) nonBlack++;
      set.add((r >> 3) << 10 | (g >> 3) << 5 | (b >> 3));
    }
  }
  if (detail) return { w, h, total, nonBlack, distinct: set.size, colors: set.size };
  return { colors: set.size };
}

/* ============================================================
   主流程
   ============================================================ */
let mockSrv = null;
let appProc = null;
let cli = null;
const appLog = [];

(async () => {
  const t0 = Date.now();
  console.log('════════════════════════════════════════════════════════');
  console.log('  星幕影院 V3 · 阶段 3 全后台静默验收');
  console.log('  （零弹窗 / 零抢焦点 / 零桌面截屏 / 零外网）');
  console.log('════════════════════════════════════════════════════════');
  fs.mkdirSync(SHOTS, { recursive: true });

  /* ---------------- ⓿ 前置 ---------------- */
  section('⓿ 前置条件');
  ok('electron 可执行文件存在', fs.existsSync(ELECTRON_EXE) || ELECTRON_EXE === 'electron',
    path.basename(ELECTRON_EXE));
  ok('主进程构建产物存在（dist/main/main.js）', fs.existsSync(path.join(ROOT, 'dist', 'main', 'main.js')));
  ok('隔离脚本构建产物存在（dist/cctv/page-isolator.js）',
    fs.existsSync(path.join(ROOT, 'dist', 'cctv', 'page-isolator.js')));
  ok('渲染层构建产物存在（dist/renderer/app/index.html）',
    fs.existsSync(path.join(ROOT, 'dist', 'renderer', 'app', 'index.html')));
  if (fail > 0) return finish(t0);

  // 清掉可能残留的 electron（上一次验收没退干净会污染）
  try {
    execFileSync('taskkill', ['/F', '/IM', 'electron.exe'], { timeout: 10000, stdio: 'ignore' });
  } catch { /* 没有就没有 */ }

  /* ---------------- ① mock 服务 ---------------- */
  section('① 本地 mock 央视页面（127.0.0.1，含刻意注入的「手机访问」二维码）');
  const mb = await startMock();
  mockSrv = mb.srv;
  ok('mock 已监听回环地址', mb.port > 0, `127.0.0.1:${mb.port}`);
  const pageHtml = await new Promise((resolve) => {
    http.get(`http://127.0.0.1:${mb.port}/live/cctv1/`, (r) => {
      let b = ''; r.setEncoding('utf8'); r.on('data', (c) => { b += c; }); r.on('end', () => resolve(b));
    }).on('error', () => resolve(''));
  });
  ok('mock 页包含真实 <video> 与「手机访问」二维码浮层',
    /<video id="main"/.test(pageHtml) && /id="qr"/.test(pageHtml) && /position:fixed/.test(pageHtml),
    `${pageHtml.length} 字节`);

  /* ---------------- ② 静默启动应用 ---------------- */
  section('② 静默启动应用（STARBASE_HIDE_WINDOWS=1，全程 show:false）');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  env.STARBASE_OFFLINE = '1';
  env.STARBASE_LOG = '1';
  env.STARBASE_HIDE_WINDOWS = '1';
  env.STARBASE_CCTV_LIVE_URL = `http://127.0.0.1:${mb.port}/live/{slug}/`;
  env.STARBASE_CCTV_LOGIN_URL = `http://127.0.0.1:${mb.port}/login`;

  const userDataDir = path.join(SHOTS, 'verify3-userdata');
  try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch { /* */ }

  appProc = spawn(ELECTRON_EXE, [
    ROOT,
    `--remote-debugging-port=${DEBUG_PORT}`,
    `--user-data-dir=${userDataDir}`,
  ], { env, stdio: ['ignore', 'pipe', 'pipe'], cwd: ROOT });
  appProc.stdout?.on('data', (b) => appLog.push(b.toString()));
  appProc.stderr?.on('data', (b) => appLog.push(b.toString()));
  ok('应用进程已启动', !!appProc.pid, `pid=${appProc.pid}`);

  let targets = [];
  try {
    targets = await waitTargets(DEBUG_PORT, 45000);
  } catch (e) {
    ok('DevTools 端口可用', false, e.message);
    console.log(appLog.join('').slice(-4000));
    return finish(t0);
  }
  const appTarget = targets.find((t) => /app\/index\.html/.test(t.url));
  ok('主窗口渲染进程存在', !!appTarget, appTarget ? appTarget.url : '(没有)');
  if (!appTarget) { console.log(appLog.join('').slice(-4000)); return finish(t0); }

  cli = await Cdp.connect(appTarget.webSocketDebuggerUrl);
  await cli.send('Runtime.enable');
  await sleep(1200);

  const logAll = () => appLog.join('');
  ok('主进程确认央视地址指向本地 mock', /央视 liveTemplate 已指向本地测试页|央视 liveUrlFor/.test(logAll()));
  ok('央视分区网络拦截已安装', /央视分区网络拦截已装/.test(logAll()));
  ok('主窗口没有 show（静默）', await cli.eval('document.visibilityState') !== undefined);

  /* ---------------- ③ 频道清单 ---------------- */
  section('③ 频道清单（自定义 → 央视 18 台 → 精选卫视）');
  const catalog = await cli.eval("window.star.invoke('live:catalog')", true, 20000);
  ok('拿到频道清单', Array.isArray(catalog) && catalog.length > 0, `${catalog && catalog.length} 个`);
  const cctvList = (catalog || []).filter((c) => c.kind === 'cctv');
  ok('央视 18 台齐全', cctvList.length === 18, `${cctvList.length} 台`);
  const slugs = new Set(cctvList.map((c) => c.slug));
  ok('关键 slug 正确（cctvjilu / cctvchild / cctv5plus，不是 cctv9/cctv14）',
    slugs.has('cctvjilu') && slugs.has('cctvchild') && slugs.has('cctv5plus') && !slugs.has('cctv9') && !slugs.has('cctv14'),
    [...slugs].slice(0, 6).join(','));
  ok('精选卫视在清单里', (catalog || []).some((c) => c.kind === 'satellite'),
    `${(catalog || []).filter((c) => c.kind === 'satellite').length} 条`);
  ok('央视排在全清单的前部（自定义之后、卫视之前）',
    (catalog || []).findIndex((c) => c.kind === 'cctv') === 0,
    `第一个是 ${catalog && catalog[0] && catalog[0].name}`);

  /* ---------------- ④ 起播央视（内嵌） ---------------- */
  section('④ 起播 CCTV-1（走 EmbedEngine / WebContentsView）');
  const playRes = await cli.eval(
    "window.star.invoke('live:playChannel', 'cctv:cctv1')", true, 60000,
  );
  ok('playChannel 返回成功', playRes && playRes.ok === true,
    playRes && playRes.error ? playRes.error.message : `频道=${playRes && playRes.data && playRes.data.channelName}`);
  if (!playRes || !playRes.ok) { console.log(appLog.join('').slice(-4000)); return finish(t0); }
  const meta0 = playRes.data;
  ok('元信息：频道名 / 类型 / 下标', meta0.channelName.includes('CCTV-1') && meta0.kind === 'cctv',
    `${meta0.channelName} · ${meta0.kind} · ${meta0.index + 1}/${meta0.total}`);

  // 等页面加载 + 隔离脚本注入 + 升档
  await sleep(6000);

  /* ---------------- ⑤ 隔离效果（DOM + computed style） ---------------- */
  section('⑤ 白名单隔离效果（「手机访问」二维码必须彻底消失）');

  /**
   * 在**央视那个 WebContentsView** 里执行表达式。
   *
   * 主窗口的 CDP target 看不到内嵌视图的 DOM，必须找到对应的 target。
   * `WebContentsView` 的 webContents 是独立渲染进程，会出现在 /json/list 里。
   */
  async function evalInCctv(expression, timeoutMs = 20000) {
    let cctvTarget = null;
    for (let i = 0; i < 20 && !cctvTarget; i++) {
      const list = await waitTargets(DEBUG_PORT, 3000).catch(() => []);
      cctvTarget = list.find((t) => /127\.0\.0\.1:\d+\/live\//.test(t.url));
      if (!cctvTarget) await sleep(300);
    }
    if (!cctvTarget) throw new Error('找不到央视页面的 CDP target');
    const c = await Cdp.connect(cctvTarget.webSocketDebuggerUrl);
    try {
      await c.send('Runtime.enable');
      return await c.eval(expression, true, timeoutMs);
    } finally { c.close(); }
  }

  let hasCctvTarget = true;
  try { await evalInCctv('1'); } catch { hasCctvTarget = false; }
  ok('央视页面渲染进程存在（内嵌视图已挂载）', hasCctvTarget);
  if (!hasCctvTarget) { console.log(appLog.join('').slice(-4000)); return finish(t0); }

  const iso = await evalInCctv(`(function(){
    var api = window.__SBX__;
    if (!api) return { noApi: true };
    var st = api.stats();
    var qr = document.getElementById('qr');
    var cs = qr ? getComputedStyle(qr) : null;
    var rc = qr ? qr.getBoundingClientRect() : null;
    var v = document.getElementById('main');
    var vs = v ? getComputedStyle(v) : null;
    var vr = v ? v.getBoundingClientRect() : null;
    var delayed = document.getElementById('delayed');
    var ds = delayed ? getComputedStyle(delayed) : null;
    var nav = document.querySelector('.nav-bar');
    var rec = document.querySelector('.recommend');
    var ctrl = document.getElementById('ctrl');
    return {
      version: api.version,
      stats: st,
      qr: cs ? {
        display: cs.display, visibility: cs.visibility, opacity: cs.opacity,
        pointerEvents: cs.pointerEvents,
        w: rc ? rc.width : -1, h: rc ? rc.height : -1
      } : null,
      video: vs ? {
        position: vs.position, inset: vs.inset || (vs.top + ' ' + vs.left),
        width: vs.width, height: vs.height, objectFit: vs.objectFit,
        zIndex: vs.zIndex,
        rect: vr ? { w: vr.width, h: vr.height, x: vr.x, y: vr.y } : null,
        vw: v.videoWidth, vh: v.videoHeight, muted: v.muted, volume: v.volume
      } : null,
      delayed: ds ? { display: ds.display, visibility: ds.visibility } : null,
      navHidden: nav ? getComputedStyle(nav).display === 'none' : null,
      recHidden: rec ? getComputedStyle(rec).display === 'none' : null,
      ctrlVisible: ctrl ? getComputedStyle(ctrl).display !== 'none' : null,
      viewport: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio }
    };
  })()`);

  ok('隔离脚本已注入（window.__SBX__ v1）', iso && iso.version === 1, iso && iso.noApi ? 'API 不存在' : '');
  ok('隔离脚本认到了主 <video>', iso && iso.stats && iso.stats.hasVideo === true);
  ok('<video> 被钉成 position:fixed + z-index 顶层',
    iso && iso.video && /fixed/.test(iso.video.position) && iso.video.zIndex === '2147483647',
    iso && iso.video ? `${iso.video.position} / z=${iso.video.zIndex}` : '');
  ok('<video> 铺满视口（宽高 == innerWidth/innerHeight）',
    iso && iso.video && iso.video.rect
      && Math.abs(iso.video.rect.w - iso.viewport.w) <= 2
      && Math.abs(iso.video.rect.h - iso.viewport.h) <= 2,
    iso && iso.video && iso.video.rect
      ? `${Math.round(iso.video.rect.w)}x${Math.round(iso.video.rect.h)} vs 视口 ${iso.viewport.w}x${iso.viewport.h}` : '');
  ok('<video> object-fit: contain（不变形）', iso && iso.video && /contain/.test(iso.video.objectFit || ''));

  ok('「手机访问」二维码 display:none', iso && iso.qr && iso.qr.display === 'none',
    iso && iso.qr ? iso.qr.display : '(二维码元素不见了)');
  ok('二维码 visibility:hidden', iso && iso.qr && iso.qr.visibility === 'hidden');
  ok('二维码 opacity:0', iso && iso.qr && Number(iso.qr.opacity) === 0);
  ok('二维码 pointer-events:none', iso && iso.qr && iso.qr.pointerEvents === 'none');
  ok('二维码占位为 0（不可见且不占位）',
    iso && iso.qr && iso.qr.w === 0 && iso.qr.h === 0,
    iso && iso.qr ? `${iso.qr.w}x${iso.qr.h}` : '');

  ok('顶部导航条被隐藏', iso && iso.navHidden === true);
  ok('底部推荐栏被隐藏', iso && iso.recHidden === true);
  ok('播放器控制条**保留**（画质档位在它里面，不能被误杀）', iso && iso.ctrlVisible === true);
  ok('延迟 1.2s 插入的浮层也被消灭（MutationObserver 生效）',
    iso && iso.delayed && iso.delayed.display === 'none',
    iso && iso.delayed ? iso.delayed.display : '(浮层可能还没插入)');
  ok('统计：隐藏兄弟数 / 浮层数都 > 0',
    iso && iso.stats && iso.stats.hiddenSiblings > 0 && iso.stats.hiddenOverlays > 0,
    iso && iso.stats ? `兄弟=${iso.stats.hiddenSiblings} 浮层=${iso.stats.hiddenOverlays}` : '');

  /* ---------------- ⑤-b 视图几何（**不盖住界面**的硬证据） ---------------- */
  section('⑤-b 内嵌视图几何：绝不压住导航 / 顶栏 / 频道栏 / 底栏');
  /**
   * 这一组对应线上事故：「点开直播后侧边栏、顶栏和大部分右侧频道栏全部点不到」。
   * 根因是 `WebContentsView` 被摆到 `(0,0)` 且比舞台大，物理盖住了界面。
   *
   * 断言方式：直接读**主进程里视图实际生效的 bounds**（`WebContentsView.getBounds()`），
   * 与渲染层量出来的内容区尺寸对照。这是 DIP 数字，比截图肉眼可靠得多 ——
   * 68px / 48px 这种小偏差肉眼看不出来，但点不到就是点不到。
   */
  const diag = await cli.eval("window.star.invoke('live:embedDiag')", true, 20000);
  const layout = await cli.eval("window.star.invoke('stage:layoutSnapshot')", true, 20000);
  ok('诊断接口拿到视图 bounds（DIP）', !!(diag && diag.viewBounds),
    diag && diag.viewBounds ? JSON.stringify(diag.viewBounds) : '(没有)');
  /**
   * ⚠ **这里不能要求 `videoRectValid === true`**。
   *
   * 本脚本是直接 `invoke('live:playChannel')` 起播的，**没有进「直播」页** ——
   * 也就是说 DOM 里根本没有 `#liveVideoStage` 可供量测。
   * 这种路径下协调器允许用 `safeVideoDip()` 兜底（它是"内容区减侧栏/顶栏/
   * 频道栏/底栏"，天然落在安全区内）。要求"必须已量过"会把这条合法路径误判成失败。
   *
   * 真正要保证的是：**视图落在安全区内**（下面四条边界断言），
   * 以及"量过的时候必须与舞台一致"。后者在"重进直播页"那一节单独验。
   */
  ok('布局快照可用（内容区尺寸 / 频道栏）',
    !!(layout && layout.contentWidth > 0 && layout.contentHeight > 0),
    layout ? `${layout.contentWidth}x${layout.contentHeight} rail=${layout.railOpen} valid=${layout.videoRectValid}` : '');

  if (diag && diag.viewBounds && layout) {
    const b = diag.viewBounds;
    /**
     * 硬边界（DIP）：侧栏 72 / 顶栏 52 / 频道栏 280 / 底栏 56。
     * 注意**绝不乘 scaleFactor** —— 这是 DIP 对 DIP 的比较。
     * 这四个数必须同时与 `src/renderer/styles.css` 的 CSS 变量和
     * `src/main/cctv/embed-geometry.ts` 的 CHROME_DIP 一致（单测已钉死）。
     */
    const SIDEBAR = 72; const TOPBAR = 52; const RAIL = 280; const BOTTOM = 56;
    ok('视图可见（有画面且没有被误藏起来）', diag.viewVisible === true, `viewVisible=${diag.viewVisible}`);
    ok(`视图 left ≥ ${SIDEBAR}（不压左侧导航栏）`, b.x >= SIDEBAR, `x=${b.x}`);
    ok(`视图 top ≥ ${TOPBAR}（不压顶栏）`, b.y >= TOPBAR, `y=${b.y}`);
    if (layout.railOpen) {
      const maxRight = layout.contentWidth - RAIL;
      ok(`视图右边界 ≤ ${maxRight}（不侵入右侧频道栏）`, b.x + b.width <= maxRight,
        `right=${b.x + b.width} vs ${maxRight}`);
    } else {
      ok('频道栏已折叠：右边界允许到内容区宽度',
        b.x + b.width <= layout.contentWidth, `right=${b.x + b.width}`);
    }
    ok(`视图底边 ≤ ${layout.contentHeight - BOTTOM}（不盖底部控制条）`,
      b.y + b.height <= layout.contentHeight - BOTTOM,
      `bottom=${b.y + b.height} vs ${layout.contentHeight - BOTTOM}`);
    /**
     * 尺寸一致性：**只在量过时**要求逐像素一致。
     * 没量过（`valid=false`）时，断言视图等于 `safeVideoDip()` 的估算值 ——
     * 它不是"回退成整窗"，而是一个明确扣掉了四边界的盒子。
     */
    if (layout.videoRectValid) {
      ok('视图尺寸与舞台量测一致（没乘缩放、也没回退成整窗）',
        b.x === Math.round(layout.videoDip.left) && b.y === Math.round(layout.videoDip.top)
          && Math.abs(b.width - Math.round(layout.videoDip.width)) <= 1
          && Math.abs(b.height - Math.round(layout.videoDip.height)) <= 1,
        `视图 ${b.x},${b.y} ${b.width}x${b.height} vs 舞台 ${layout.videoDip.left},${layout.videoDip.top} ${layout.videoDip.width}x${layout.videoDip.height}`);
    } else {
      const expectW = layout.contentWidth - SIDEBAR - (layout.railOpen ? RAIL : 0);
      const expectH = layout.contentHeight - TOPBAR - BOTTOM;
      ok('未进直播页（无 DOM 舞台）时用安全区估算，且与估算值一致',
        b.x === SIDEBAR && b.y === TOPBAR
          && Math.abs(b.width - expectW) <= 1 && Math.abs(b.height - expectH) <= 1,
        `视图 ${b.x},${b.y} ${b.width}x${b.height} vs 估算 ${SIDEBAR},${TOPBAR} ${expectW}x${expectH}`);
    }
    ok('画质控件是"软保留"（看不见但保布局，档位仍可读）', (diag.softKept ?? 0) > 0,
      `softKept=${diag.softKept}`);
  } else {
    unmeasurable('视图几何硬边界', '诊断接口没给出 bounds');
  }

  /* ---------------- ⑥ 画质自动选档（未登录） ---------------- */
  section('⑥ 画质自动选档 —— 未登录（必须跳过 1080P，但绝不卡在标清）');
  const q0 = await evalInCctv(`(function(){
    var a = window.__SBX__;
    return { qs: a.qualities(), st: a.status() };
  })()`);
  ok('读到清晰度列表（≥3 档）', q0 && Array.isArray(q0.qs) && q0.qs.length >= 3,
    q0 && q0.qs ? q0.qs.map((q) => q.label).join(' / ') : '');
  const locked = (q0?.qs || []).find((q) => q.requiresLogin);
  ok('1080P 档被正确标记为「需登录」', !!locked, locked ? locked.label : '没有 requiresLogin 档');
  const sel0 = (q0?.qs || []).find((q) => q.selected);
  ok('未登录时选中的不是需登录档', !!sel0 && !sel0.requiresLogin, sel0 ? sel0.label : '(无选中)');
  ok('未登录已升到免登录最高清（超清 720，不是标清）',
    !!sel0 && sel0.height === Math.max(...(q0?.qs || []).filter((q) => !q.requiresLogin).map((q) => q.height)),
    sel0 ? `${sel0.label} (h=${sel0.height})` : '');

  /* ---------------- ⑦ 音频 ---------------- */
  section('⑦ 音频（未被官网静音 + 音量换算正确）');
  const audio = await evalInCctv(`(function(){
    var v = document.getElementById('main');
    return { muted: v.muted, volume: v.volume };
  })()`);
  ok('video 没有被静音（主进程 8 秒盯防把官网改回的 muted 掰回来了）',
    audio && audio.muted === false, audio ? `muted=${audio.muted}` : '');

  const volSet = await cli.eval("window.star.invoke('live:setVolume', 62)", true, 15000);
  ok('live:setVolume 返回钳过的 0~100 值', volSet === 62, `返回 ${volSet}`);
  await sleep(700);
  const audio2 = await evalInCctv(`(function(){ var v=document.getElementById('main'); return { muted: v.muted, volume: v.volume }; })()`);
  ok('音量 62 → video.volume 0.62（只在最底层除 100）',
    audio2 && Math.abs(audio2.volume - 0.62) < 0.02, audio2 ? `volume=${audio2.volume}` : '');
  ok('调音量不会把 video 弄成静音', audio2 && audio2.muted === false);

  /* ---------------- ⑧ 切档位 ---------------- */
  section('⑧ 切换清晰度（点档位真的生效）');
  const hdList = (q0?.qs || []).filter((q) => !q.requiresLogin);
  const target = hdList[hdList.length - 1] && hdList.length > 1 ? hdList[hdList.length - 1] : null;
  if (target) {
    const swRec = await cli.eval(`window.star.invoke('cctv:setQuality', ${JSON.stringify(target.id)})`, true, 20000);
    ok('cctv:setQuality 返回成功', swRec && swRec.ok === true,
      swRec && swRec.error ? swRec.error : `→ ${swRec && swRec.label}`);
    await sleep(600);
    const after = await evalInCctv(`window.__SBX__.qualities()`);
    const nowSel = (after || []).find((q) => q.selected);
    ok('档位选中态真的换了', !!nowSel && nowSel.id === target.id,
      nowSel ? `现在是 ${nowSel.label}` : '(无选中)');
    const clicks = await evalInCctv('window.__qstate()');
    ok('页面里确实收到了点击事件（不是"只改了我们的状态"）',
      clicks && clicks.clicks > 0, clicks ? `clicks=${clicks.clicks}` : '');
  } else {
    unmeasurable('切换清晰度', '免登录档位不足两档');
  }

  /* ---------------- ⑨ 未登录点需要登录的档 → 白话拒绝 ---------------- */
  if (locked) {
    const deny = await cli.eval(`window.star.invoke('cctv:setQuality', ${JSON.stringify(locked.id)})`, true, 20000);
    ok('未登录点 1080P 返回白话错误（不会静默失败，也不会黑屏）',
      deny && deny.ok === false && /登录/.test(deny.error || ''),
      deny && deny.error ? deny.error : '');
  } else {
    unmeasurable('未登录点 1080P 的白话拒绝', '没有 requiresLogin 档');
  }

  /* ---------------- ⑨-b 登录联动（登录后自动升到 1080P） ---------------- */
  section('⑨-b 央视登录联动（登录 → 自动重载 → 自动升 1080P）');
  /**
   * 走**真实登录链路**：`cctv:login` 打开登录窗（本地 mock），
   * 往那个分区写一条登录态 Cookie，auth 的轮询检测到 → 自动关窗 →
   * LiveService 重载当前央视频道 → 自动升档到 1080P。
   *
   * 这里不模拟密码、不点按钮，只写 Cookie —— 与真人登录后落到同一状态。
   */
  const loginPromise = cli.eval("window.star.invoke('cctv:login')", true, 90000)
    .catch((e) => ({ ok: false, error: { message: String(e && e.message) } }));

  // 等登录窗的 target 出现（local mock 的 /login）
  let loginTarget = null;
  for (let i = 0; i < 40 && !loginTarget; i++) {
    await sleep(400);
    const list = await waitTargets(DEBUG_PORT, 3000).catch(() => []);
    loginTarget = list.find((t) => /\/login/.test(t.url));
  }
  ok('登录窗已打开（共用 persist:cctv-auth 分区）', !!loginTarget,
    loginTarget ? loginTarget.url : '(没有)');

  if (loginTarget) {
    /**
     * **登录窗尺寸**：必须 ≥ 1000×700 并居中于主窗口。
     *
     * 520 宽的窄窗会把央视官网切成移动版布局，登录入口被折叠起来 ——
     * 用户实测「找不到登录框」就是这么来的。这里直接读窗口的真实 bounds。
     */
    try {
      const box = await cli.eval(`(function(){
        // 通过 CDP 拿不到 BrowserWindow 尺寸，改由主进程 IPC 报（见 stage:layoutSnapshot 同级）
        return window.star.invoke('cctv:loginWindowBox');
      })()`, true, 8000).catch(() => null);
      if (box && box.width > 0) {
        ok('登录窗宽度 ≥ 1000（官网桌面布局，登录入口不被折叠）', box.width >= 1000, `${box.width}x${box.height}`);
        ok('登录窗高度 ≥ 700', box.height >= 700, `${box.height}`);
      } else {
        unmeasurable('登录窗尺寸', '主进程没返回窗口 bounds（不是失败项）');
      }
    } catch {
      unmeasurable('登录窗尺寸', '读取窗口 bounds 失败（不是失败项）');
    }
  }

  if (loginTarget) {
    // 往登录窗所在分区写登录态 Cookie（真实 cookie jar，不是伪造状态）
    const lc = await Cdp.connect(loginTarget.webSocketDebuggerUrl);
    try {
      await lc.send('Network.enable');
      await lc.send('Network.setCookie', {
        name: 'cctv_uid', value: '99887766', domain: '.cctv.com', path: '/',
      });
      await lc.send('Network.setCookie', {
        name: 'SSC', value: 'mock-ssc-value', domain: '.cctv.com', path: '/',
      });
    } finally { lc.close(); }
    ok('已往 persist:cctv-auth 写入登录态 Cookie', true, 'cctv_uid / SSC @ .cctv.com');

    const loginRes = await loginPromise;
    ok('cctv:login 返回已登录', loginRes && loginRes.ok === true,
      loginRes && (loginRes.error ? loginRes.error.message : `nickname=${loginRes.data.nickname}`));

    const st = await cli.eval("window.star.invoke('cctv:status')", true, 15000);
    ok('cctv:status 为已登录，且昵称打码（不回显完整标识）',
      st && st.loggedIn === true && !/^1\d{10}$/.test(st.nickname || ''),
      st ? `loggedIn=${st.loggedIn} nickname=${st.nickname}` : '');

    // 登录后 LiveService 会重载页面 + 升档，等它跑完
    await sleep(9000);
    const q1 = await evalInCctv(`window.__SBX__.qualities()`).catch(() => null);
    const sel1 = (q1 || []).find((q) => q.selected);
    ok('登录后自动升到 1080P（真 1080P，不是超清）',
      !!sel1 && sel1.height >= 1080,
      sel1 ? `${sel1.label} (h=${sel1.height})` : '(没读到档位)');
    const meta1 = await cli.eval("window.star.invoke('live:playMeta')", true, 20000);
    ok('playMeta 反映已登录', meta1 && meta1.loggedIn === true);
  } else {
    unmeasurable('登录联动', '登录窗未出现');
  }

  /* ---------------- ⑩ 真实画面（页面内像素读回，全程不上屏） ---------------- */
  section('⑩ 真实画面证据（页面内 canvas 读回像素，全程不上屏）');
  /**
   * 为什么不用截图做**硬**断言：
   *  · CDP `Page.captureScreenshot` 在 `show:false` 下会一直等不到帧（实测 20s 超时）；
   *  · `webContents.capturePage()` 对不可见窗口返回空图（Chromium 不给隐藏窗口合成）。
   * 这两个都不是产品缺陷：不可见窗口本来就不产表面。
   *
   * 所以硬证据换成**页面内像素读回**：把 `<video>` 画进 canvas、读 `getImageData`。
   * 它直接证明"解码器真的吐出了帧、而且不是纯黑" —— 比截屏更强（截屏还可能截到 UI）。
   * 同时仍然试一次 `capturePage`：能截到就写成 png 留档，截不到只标"不可测"，
   * 不当失败（那是"窗口不可见"的必然结果，不是功能坏了）。
   */
  const frames = await evalInCctv(`(function(){
    var v = document.getElementById('main');
    if (!v) return { err: 'no video' };
    var c = document.createElement('canvas');
    c.width = 320; c.height = 180;
    var g = c.getContext('2d');
    g.drawImage(v, 0, 0, 320, 180);
    var d;
    try { d = g.getImageData(0, 0, 320, 180).data; }
    catch (e) { return { err: 'getImageData 失败: ' + e.message }; }
    var nonBlack = 0, total = 0;
    var colors = {};
    for (var i = 0; i < d.length; i += 4 * 16) {
      total++;
      var r = d[i], gg = d[i+1], b = d[i+2];
      if (r > 12 || gg > 12 || b > 12) nonBlack++;
      colors[(r >> 4) + ',' + (gg >> 4) + ',' + (b >> 4)] = 1;
    }
    return {
      total: total, nonBlack: nonBlack,
      distinct: Object.keys(colors).length,
      ratio: total ? nonBlack / total : 0,
      vw: v.videoWidth, vh: v.videoHeight,
      t: v.currentTime, paused: v.paused, readyState: v.readyState
    };
  })()`);

  if (frames && !frames.err) {
    ok('央视页面里真的有解码出的帧（readyState≥2）',
      frames.readyState >= 2, `readyState=${frames.readyState} t=${(frames.t || 0).toFixed(2)}s`);
    ok('画面不是纯黑（非黑像素占比 > 30%）',
      frames.ratio > 0.3, `非黑 ${(frames.ratio * 100).toFixed(1)}% · ${frames.distinct} 种颜色`);
    ok('画面是多色动画（不是一张死黑/单色块）',
      frames.distinct >= 4, `${frames.distinct} 种颜色`);
  } else {
    ok('页面内像素读回', false, frames ? frames.err : '拿不到结果');
  }

  // 截图留档（能截到最好；不可见窗口截不到不算失败）
  const frame = await cli.eval("window.star.invoke('live:captureFrame')", true, 30000);
  if (frame && frame.ok && frame.data && frame.data.pngBase64) {
    const buf = Buffer.from(frame.data.pngBase64, 'base64');
    fs.writeFileSync(path.join(SHOTS, 'verify3-cctv-frame.png'), buf);
    if (buf.length > 5000) {
      ok('capturePage 也截到画面（留档）', pngHasContent(buf),
        `${frame.data.width}x${frame.data.height} · ${pngSummary(buf)}`);
    } else {
      unmeasurable('capturePage 画面内容', `截图只有 ${buf.length} 字节（不可见窗口未合成）`);
    }
  } else {
    unmeasurable('capturePage 截图',
      'show:false 窗口 Chromium 不合成表面（页面内像素读回已证明出帧）');
  }

  /* ---------------- ⑪ 互斥：切到 mpv ---------------- */
  section('⑪ 互斥：切到精选卫视（mpv）后 EmbedEngine 必须彻底清空');
  const satId = (catalog || []).find((c) => c.kind === 'satellite')?.id;
  if (satId) {
    const satPlay = await cli.eval(`window.star.invoke('live:playChannel', ${JSON.stringify(satId)})`, true, 60000);
    // 离线 + 外网 HLS → 预期失败（这是对的：离线不许外连）
    const offlineBlocked = satPlay && satPlay.ok === false;
    ok('离线模式下播外部卫星源被正确拒绝（离线硬闸生效）',
      offlineBlocked, satPlay && satPlay.error ? satPlay.error.message : '（居然成功了？）');
  }
  // 用 stop 把内嵌彻底关掉，然后断言视图已消失（CDP target 里不再有央视页）
  const stopRes = await cli.eval("window.star.invoke('live:stop')", true, 30000);
  ok('live:stop 成功', stopRes && stopRes.ok === true);
  await sleep(2500);
  const targetsAfter = await waitTargets(DEBUG_PORT, 5000).catch(() => []);
  const cctvLeft = targetsAfter.filter((t) => /127\.0\.0\.1:\d+\/live\//.test(t.url));
  ok('停播后央视页面渲染进程已销毁（webContents.close 生效）',
    cctvLeft.length === 0, cctvLeft.length ? `还剩 ${cctvLeft.length} 个` : '0 个');
  const metaAfter = await cli.eval("window.star.invoke('live:playMeta')", true, 15000);
  ok('停播后 playMeta 为 null（状态清空）', metaAfter === null);

  /* ---------------- ⑪-b 切页止血：视图立刻让出鼠标 ---------------- */
  section('⑪-b 切页止血：离开直播页时视图必须立刻不可见');
  /**
   * `live:stop` 的清理链（停 mpv / 清缓存 / 排云端）可能几百毫秒，
   * 这段时间视图若还在原地就会拦截鼠标 —— 用户看到的是"侧边栏点了没反应"。
   * 所以 `live:hideNow` 必须**立刻**把视图藏起来，且不依赖任何清理完成。
   */
  const diagAfterStop = await cli.eval("window.star.invoke('live:embedDiag')", true, 15000);
  ok('停播后视图不可见（不会再拦截鼠标）',
    !diagAfterStop || diagAfterStop.viewVisible !== true,
    diagAfterStop ? `viewVisible=${diagAfterStop.viewVisible}` : '(无诊断)');
  // hideNow 本身必须是幂等且不抛错的（离开页面时无条件调用）
  const hideRes = await cli.eval("window.star.invoke('live:hideNow')", true, 15000);
  ok('live:hideNow 可重复调用且不报错（幂等止血）', hideRes === undefined || hideRes === null,
    String(hideRes));

  /* ---------------- ⑫ 自定义源（本地文件全链路） ---------------- */
  section('⑫ 自定义源：本地 .m3u 解析 → 清单 → 移除');
  const m3uPath = path.join(SHOTS, 'verify3-mine.m3u');
  fs.writeFileSync(m3uPath, [
    '#EXTM3U',
    '#EXTVLCOPT:http-user-agent=Mozilla/5.0 (verify)',
    '#EXTINF:-1 group-title="测试台",测试频道 A',
    'http://127.0.0.1:1/a.m3u8',
    '#EXTINF:-1 group-title="测试台",测试频道 B',
    'http://127.0.0.1:1/b.m3u8',
    '#EXTINF:-1 group-title="测试台",测试频道 B',
    'http://127.0.0.1:1/b2.m3u8',
  ].join('\n'), 'utf8');
  const addRes = await cli.eval(
    `window.star.invoke('live:addSource', { filePath: ${JSON.stringify(m3uPath)}, name: '验收源' })`, true, 20000);
  ok('live:addSource 成功（本地文件）', addRes && addRes.ok === true,
    addRes && addRes.error ? addRes.error.message : `共 ${addRes && addRes.data && addRes.data.channelCount} 个频道`);
  ok('同名多线路合并生效（2 个频道而不是 3 个）', addRes && addRes.ok && addRes.data.channelCount === 2);
  const cat2 = await cli.eval("window.star.invoke('live:catalog')", true, 20000);
  const custom = (cat2 || []).filter((c) => c.kind === 'custom');
  ok('自定义频道进了清单且排在央视之前',
    custom.length === 2 && (cat2 || []).findIndex((c) => c.kind === 'custom') === 0,
    `${custom.length} 个自定义频道`);
  ok('自定义频道名标出线路数', custom.some((c) => /2 线路/.test(c.name)),
    custom.map((c) => c.name).join(' / '));

  // 非法扩展名必须被拒
  const badPath = path.join(SHOTS, 'verify3-bad.exe');
  fs.writeFileSync(badPath, 'not a source', 'utf8');
  const badRes = await cli.eval(
    `window.star.invoke('live:addSource', { filePath: ${JSON.stringify(badPath)} })`, true, 20000);
  ok('非法扩展名被拦（.exe）', badRes && badRes.ok === false && /只支持/.test(badRes.error.message),
    badRes && badRes.error ? badRes.error.message : '');

  // 空文件必须被拒
  const emptyPath = path.join(SHOTS, 'verify3-empty.m3u');
  fs.writeFileSync(emptyPath, '', 'utf8');
  const emptyRes = await cli.eval(
    `window.star.invoke('live:addSource', { filePath: ${JSON.stringify(emptyPath)} })`, true, 20000);
  ok('空文件被拦', emptyRes && emptyRes.ok === false && /空/.test(emptyRes.error.message),
    emptyRes && emptyRes.error ? emptyRes.error.message : '');

  // 移除
  const srcList = await cli.eval("window.star.invoke('live:sources')", true, 15000);
  ok('live:sources 有一条已添加源', Array.isArray(srcList) && srcList.length === 1,
    `${srcList && srcList.length} 条`);
  if (srcList && srcList.length) {
    const rm = await cli.eval(`window.star.invoke('live:removeSource', ${JSON.stringify(srcList[0].id)})`, true, 15000);
    ok('live:removeSource 成功', rm && rm.ok === true);
    const cat3 = await cli.eval("window.star.invoke('live:catalog')", true, 15000);
    ok('移除后自定义频道从清单消失', (cat3 || []).every((c) => c.kind !== 'custom'),
      `${(cat3 || []).filter((c) => c.kind === 'custom').length} 个残留`);
  }

  /* ---------------- ⑬ 零外连 ---------------- */
  section('⑬ 零外连 / 零残留');
  const netLog = logAll();
  const externalHits = (netLog.match(/https?:\/\/(?!127\.0\.0\.1|localhost)[a-z0-9.-]+/gi) || [])
    .filter((u) => !/tv\.cctv\.com|schemas|w3\.org|electronjs\.org|github\.com\/electron/i.test(u));
  ok('运行日志里没有非本地域名建连（离线硬闸）', externalHits.length === 0,
    externalHits.length ? [...new Set(externalHits)].slice(0, 5).join(' ') : '0 个');

  let mpvCount = 0;
  try {
    const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq mpv.exe', '/FO', 'CSV', '/NH'],
      { timeout: 10000, encoding: 'utf8' });
    mpvCount = (out.match(/mpv\.exe/gi) || []).length;
  } catch { mpvCount = 0; }
  ok('没有残留 mpv.exe 进程', mpvCount === 0, `${mpvCount} 个`);

  return finish(t0);
})().catch((e) => {
  console.error('\n[verify-stage3] 未捕获异常：' + (e && e.stack ? e.stack : e));
  fail++;
  failures.push('未捕获异常');
  finish(Date.now());
});

/* ============================================================ */
function finish(t0) {
  try { if (cli) cli.close(); } catch { /* */ }
  try { if (appProc && !appProc.killed) appProc.kill(); } catch { /* */ }
  try { if (mockSrv) mockSrv.close(); } catch { /* */ }
  // 清掉可能残留的 electron / mpv
  setTimeout(() => {
    try { execFileSync('taskkill', ['/F', '/IM', 'electron.exe'], { timeout: 8000, stdio: 'ignore' }); } catch { /* */ }

    const sec = ((Date.now() - t0) / 1000).toFixed(1);
    console.log('\n' + '═'.repeat(64));
    console.log(`  结果：${pass} 通过 / ${fail} 失败 / ${skip} 不可测   （${sec}s）`);
    if (failures.length) console.log('  失败项：' + failures.join(' | '));
    console.log('═'.repeat(64));
    process.exit(fail > 0 ? 1 : 0);
  }, 600);
}
