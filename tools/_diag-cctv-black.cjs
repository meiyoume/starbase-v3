'use strict';
/**
 * **CCTV 黑屏现场取证**（v4.1.0 第一二项的前置诊断）。
 *
 * 全程静默：`STARBASE_HIDE_WINDOWS=1` + CDP，不抢焦点、不弹窗、不动鼠标。
 *
 * 对 CCTV-1 / 2 / 7 / 13 逐台采集：
 *   ① 主进程 `live:embedDiag()`（viewVisible / viewBounds / blackoutCount / hasVideo）
 *   ② 内嵌页 `<video>` 快照：readyState / paused / currentTime / buffered.length / videoWidth
 *   ③ `<video>` → `<html>` **每一层祖先**的 display / visibility / opacity / 尺寸
 *   ④ `live:captureFrame()` 的 PNG 像素统计（非黑像素占比）
 *   ⑤ 若设了 `STARBASE_CCTV_NO_ISOLATE=1`，同一遍再来一次做对照
 *
 * 用法：
 *   set STARBASE_CCTV_CHANNELS=cctv1,cctv2,cctv7,cctv13
 *   set STARBASE_CCTV_NO_ISOLATE=1        （可选，隔离脚本对照）
 *   node tools\_diag-cctv-black.cjs
 *
 * 输出：`tmp/diag-cctv-black-<ts>.json` + 控制台摘要
 */
const path = require('node:path');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const http = require('node:http');
const { Cdp, waitTargets, sleep } = require('./_cdp.cjs');
const { decodePng } = require('./_png-stats.cjs');

const ROOT = path.join(__dirname, '..');
const PORT = 9571;
const OUT_DIR = path.join(ROOT, 'tmp');

const CHANNELS = (process.env.STARBASE_CCTV_CHANNELS || 'cctv1,cctv2,cctv7,cctv13')
  .split(',').map((s) => s.trim()).filter(Boolean);
const NO_ISOLATE = process.env.STARBASE_CCTV_NO_ISOLATE === '1';
/** 每台观察窗口（毫秒）：起播后连续采样这么久 */
const WATCH_MS = Number(process.env.STARBASE_CCTV_WATCH_MS || 14000);
/** 采样间隔 */
const TICK_MS = 1000;

function httpGetJson(url) {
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

function killAll() {
  for (const img of ['electron.exe', 'mpv.exe', 'Starbase.exe']) {
    try { spawnSync('taskkill', ['/F', '/IM', img], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  }
}

function fgPid() {
  try {
    const ps = spawnSync('powershell', ['-NoProfile', '-Command',
      "Add-Type -Namespace W -Name U -MemberDefinition '[DllImport(\"user32.dll\")] public static extern System.IntPtr GetForegroundWindow(); [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(System.IntPtr h, out uint p);'; [uint32]$p=0; [void][W.U]::GetWindowThreadProcessId([W.U]::GetForegroundWindow(),[ref]$p); $p"],
      { encoding: 'utf8', windowsHide: true, timeout: 8000 });
    return Number(String(ps.stdout || '').trim());
  } catch { return -1; }
}

/**
 * 前台窗口快照：PID + 进程名 + 窗口标题。
 *
 * 只比 PID 会误判：任何**别的程序**在这段时间把窗口拿到前台，PID 也会变。
 * 带上进程名才能回答"到底是我们的窗口抢了前台，还是用户在干别的事"。
 */
function fgSnapshot() {
  try {
    const ps = spawnSync('powershell', ['-NoProfile', '-Command',
      "Add-Type -Namespace W -Name U -MemberDefinition '[DllImport(\"user32.dll\")] public static extern System.IntPtr GetForegroundWindow(); [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(System.IntPtr h, out uint p); [DllImport(\"user32.dll\")] public static extern int GetWindowTextW(System.IntPtr h, System.Text.StringBuilder s, int n);'; $h=[W.U]::GetForegroundWindow(); [uint32]$p=0; [void][W.U]::GetWindowThreadProcessId($h,[ref]$p); $sb=New-Object System.Text.StringBuilder 256; [void][W.U]::GetWindowTextW($h,$sb,256); $n=''; try { $n=(Get-Process -Id $p -ErrorAction Stop).ProcessName } catch {}; \"$p|$n|$($sb.ToString())\""],
      { encoding: 'utf8', windowsHide: true, timeout: 8000 });
    const s = String(ps.stdout || '').trim();
    const [pid, name, title] = s.split('|');
    return { pid: Number(pid) || -1, name: name || '', title: title || '' };
  } catch { return { pid: -1, name: '', title: '' }; }
}
/** 已知会抢前台的自家进程名（大小写不敏感） */
const OWN_PROCS = ['electron', 'starbase', 'mpv'];
const isOwn = (name) => OWN_PROCS.some((o) => name.toLowerCase().includes(o));

/** PNG base64 → 非黑像素占比 / RGB 均值 */
function pngStats(b64) {
  try {
    const img = decodePng(Buffer.from(b64, 'base64'));
    if (!img) return null;
    const { width, height, channels, data } = img;
    const n = width * height;
    let nonBlack = 0, sr = 0, sg = 0, sb = 0;
    for (let i = 0; i < n; i++) {
      const o = i * channels;
      const r = data[o], g = data[o + 1], b = data[o + 2];
      sr += r; sg += g; sb += b;
      if (r > 18 || g > 18 || b > 18) nonBlack++;
    }
    return {
      width, height,
      nonBlackRatio: +(nonBlack / n).toFixed(4),
      meanR: +(sr / n).toFixed(1),
      meanG: +(sg / n).toFixed(1),
      meanB: +(sb / n).toFixed(1),
    };
  } catch { return null; }
}

/**
 * **页面内画布取像素**（绕开隐藏窗口拿不到合成表面的限制）。
 *
 * `webContents.capturePage()` 在 `STARBASE_HIDE_WINDOWS=1` 下稳定报
 * `Current display surface not available for capture` —— 窗口从没上屏，
 * Chromium 没有可捕获的表面。但 `<video>` 的**解码帧**是真在的
 * （`readyState=4` + `currentTime` 推进已证明），
 * 所以直接在页面里 `drawImage` 到 canvas 再 `getImageData`。
 * `src` 是 `blob:https://tv.cctv.com/...`，与页面同源，不会污染画布。
 */
const CANVAS_PIXEL_EXPR = `(() => {
  const all = Array.from(document.querySelectorAll('video'));
  if (!all.length) return { ok: false, reason: 'no-video' };
  all.sort((a, b) => {
    const aa = a.getBoundingClientRect(), ab = b.getBoundingClientRect();
    if (b.readyState !== a.readyState) return b.readyState - a.readyState;
    return ab.width * ab.height - aa.width * aa.height;
  });
  const v = all[0];
  if (!v.videoWidth || !v.videoHeight) return { ok: false, reason: 'no-frame', vw: v.videoWidth, vh: v.videoHeight };
  const w = Math.min(320, v.videoWidth);
  const h = Math.max(1, Math.round(v.videoHeight * (w / v.videoWidth)));
  try {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(v, 0, 0, w, h);
    const d = ctx.getImageData(0, 0, w, h).data;
    const n = w * h;
    let nonBlack = 0, sr = 0, sg = 0, sb = 0;
    for (let i = 0; i < n; i++) {
      const o = i * 4, r = d[o], g = d[o + 1], b = d[o + 2];
      sr += r; sg += g; sb += b;
      if (r > 18 || g > 18 || b > 18) nonBlack++;
    }
    return {
      ok: true, width: w, height: h,
      nonBlackRatio: +(nonBlack / n).toFixed(4),
      meanR: +(sr / n).toFixed(1), meanG: +(sg / n).toFixed(1), meanB: +(sb / n).toFixed(1),
      srcKind: (v.currentSrc || '').slice(0, 5),
    };
  } catch (e) { return { ok: false, reason: 'draw-failed: ' + String(e && e.message).slice(0, 120) }; }
})()`;

/** 在内嵌页里跑的表达式：video 快照 + 每层祖先样式 */
const SNAPSHOT_EXPR = `(() => {
  const pick = () => {
    const all = Array.from(document.querySelectorAll('video'));
    if (!all.length) return null;
    // 取面积最大且 readyState 最高的那个（央视页面有多个 <video> 做预加载）
    all.sort((a, b) => {
      const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
      const aa = ra.width * ra.height, ab = rb.width * rb.height;
      if (b.readyState !== a.readyState) return b.readyState - a.readyState;
      return ab - aa;
    });
    return all[0];
  };
  const v = pick();
  const vinfo = (x) => {
    const rr = x.getBoundingClientRect();
    const c = getComputedStyle(x);
    return {
      readyState: x.readyState, paused: x.paused, currentTime: +x.currentTime.toFixed(2),
      videoWidth: x.videoWidth, videoHeight: x.videoHeight,
      rect: { x: Math.round(rr.x), y: Math.round(rr.y), w: Math.round(rr.width), h: Math.round(rr.height) },
      display: c.display, visibility: c.visibility, opacity: c.opacity, zIndex: c.zIndex,
    };
  };
  const videos = Array.from(document.querySelectorAll('video')).map(vinfo);
  const loginMask = (() => {
    const els = Array.from(document.querySelectorAll('div,section,aside,ul'));
    for (let i = 0; i < els.length && i < 400; i++) {
      const e = els[i];
      const rr = e.getBoundingClientRect();
      if (rr.width * rr.height < 50000 || rr.width < 120) continue;
      const c = getComputedStyle(e);
      if (c.display === 'none' || c.visibility === 'hidden' || Number(c.opacity) < 0.5) continue;
      const t = (e.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 100);
      if (/扫码登录|请先登录|登录后|开通会员|VIP|试看/.test(t) && e.children.length < 40) {
        return { found: true, text: t.slice(0, 80), cls: String(e.className || '').slice(0, 60) };
      }
    }
    return { found: false };
  })();
  if (!v) return { has: false, videoCount: document.querySelectorAll('video').length, videos, loginMask };
  const r = v.getBoundingClientRect();
  const cs = getComputedStyle(v);
  // 每层祖先
  const chain = [];
  let p = v.parentElement;
  let n = 0;
  while (p && n < 64) {
    const c = getComputedStyle(p);
    const pr = p.getBoundingClientRect();
    chain.push({
      tag: p.tagName.toLowerCase(),
      id: p.id || '',
      cls: (p.className && String(p.className).slice(0, 60)) || '',
      display: c.display,
      visibility: c.visibility,
      opacity: c.opacity,
      width: Math.round(pr.width),
      height: Math.round(pr.height),
      overflow: c.overflow,
      zIndex: c.zIndex,
    });
    p = p.parentElement;
    n++;
  }
  const htmlC = getComputedStyle(document.documentElement);
  const bodyC = getComputedStyle(document.body);
  return {
    has: true,
    videoCount: document.querySelectorAll('video').length,
    videos, loginMask,
    videoId: v.id || '',
    videoSrc: (v.currentSrc || v.src || '').slice(0, 200),
    readyState: v.readyState,
    networkState: v.networkState,
    paused: v.paused,
    ended: v.ended,
    currentTime: +v.currentTime.toFixed(2),
    duration: Number.isFinite(v.duration) ? +v.duration.toFixed(2) : null,
    videoWidth: v.videoWidth,
    videoHeight: v.videoHeight,
    buffered: v.buffered.length ? +v.buffered.end(v.buffered.length - 1).toFixed(2) : 0,
    bufferedRanges: v.buffered.length,
    muted: v.muted,
    volume: v.volume,
    selfStyle: { display: cs.display, visibility: cs.visibility, opacity: cs.opacity, width: Math.round(r.width), height: Math.round(r.height) },
    chainDepth: chain.length,
    chain,
    doc: {
      htmlDisplay: htmlC.display, htmlVisibility: htmlC.visibility, htmlOpacity: htmlC.opacity,
      bodyDisplay: bodyC.display, bodyVisibility: bodyC.visibility, bodyOpacity: bodyC.opacity,
      url: location.href.slice(0, 200),
      readyState: document.readyState,
    },
  };
})()`;

(async () => {
  if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR, { recursive: true });
  killAll();
  await sleep(800);

  const baseFg = fgSnapshot();
  console.log(`基线前台：pid=${baseFg.pid} name=${baseFg.name} title=${baseFg.title.slice(0, 50)}`);

  /**
   * **全程前台采样器**（每 500ms 一次）。
   *
   * 只记"结束时 PID 变没变"会漏掉"抢了又还回来"；也不能把用户自己切窗口
   * 算到我们头上。所以每次采样都带进程名，只统计**自家进程**成为前台的事件。
   */
  const fgSamples = [];
  const fgTimer = setInterval(() => {
    const s = fgSnapshot();
    fgSamples.push({ t: Date.now(), ...s, own: isOwn(s.name) });
  }, 500);
  fgTimer.unref?.();

  const exe = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  const env = { ...process.env, STARBASE_HIDE_WINDOWS: '1', STARBASE_LOG: '1' };
  if (NO_ISOLATE) env.STARBASE_CCTV_NO_ISOLATE = '1';
  const proc = require('node:child_process').spawn(
    fs.existsSync(exe) ? exe : 'electron',
    [ROOT, `--remote-debugging-port=${PORT}`],
    { env, cwd: ROOT, stdio: 'ignore', windowsHide: true },
  );
  proc.on('error', () => { /* */ });

  let targets = null;
  for (let i = 0; i < 150 && !targets; i++) {
    try {
      const l = await httpGetJson(`http://127.0.0.1:${PORT}/json/list`);
      if (Array.isArray(l) && l.find((x) => /app\/index\.html/.test(x.url))) targets = l;
    } catch { /* */ }
    if (!targets) await sleep(200);
  }
  if (!targets) { console.log('FAIL 连不上主窗口'); killAll(); process.exit(1); }

  let mainT = targets.find((x) => /app\/index\.html/.test(x.url));
  /** 主窗口可能重载过，重新找 */
  const findMain = async () => {
    for (let i = 0; i < 30; i++) {
      try {
        const l = await httpGetJson(`http://127.0.0.1:${PORT}/json/list`);
        const t = l.find((x) => /app\/index\.html/.test(x.url));
        if (t) return t;
      } catch { /* */ }
      await sleep(200);
    }
    return null;
  };
  const findEmbed = async (budgetMs = 20000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < budgetMs) {
      try {
        const l = await httpGetJson(`http://127.0.0.1:${PORT}/json/list`);
        /** 只要 **page** 类型的央视直播页；央视页面里还有 yangshipin 等广告 iframe，
         *  误连到 iframe 会读到广告里的 <video>，结论全错 */
        const t = l.find((x) =>
          x.type === 'page'
          && /cctv\.com|\/live\/cctv/i.test(x.url)
          && !/app\/index\.html/.test(x.url));
        if (t) return t;
      } catch { /* */ }
      await sleep(300);
    }
    return null;
  };

  const cli = await Cdp.connect(mainT.webSocketDebuggerUrl);
  /** 等 React 挂完 bridge */
  for (let i = 0; i < 60; i++) {
    const ok = await cli.eval('typeof window.star !== "undefined" && !!window.star.invoke').catch(() => false);
    if (ok) break;
    await sleep(250);
  }

  const report = {
    at: new Date().toISOString(),
    noIsolate: NO_ISOLATE,
    watchMs: WATCH_MS,
    channels: [],
    focusStolen: false,
  };

  for (const slug of CHANNELS) {
    const id = `cctv:${slug}`;
    const rec = { slug, id, at: new Date().toISOString(), play: null, samples: [], embedDiag: null, final: null, errors: [] };

    // ① 切台
    const tCall = Date.now();
    const playRes = await cli.eval(
      `window.star.invoke('live:playChannel', ${JSON.stringify(id)})`, true, 60000,
    ).catch((e) => ({ ok: false, error: String(e && e.message) }));
    rec.play = { ms: Date.now() - tCall, res: playRes };

    // ② 找到内嵌页 CDP target
    const emb = await findEmbed(20000);
    rec.embTarget = emb ? String(emb.url).slice(0, 200) : null;
    if (!emb) {
      rec.errors.push('找不到内嵌页 CDP target');
    } else {
      let ec = null;
      try { ec = await Cdp.connect(emb.webSocketDebuggerUrl); } catch (e) { rec.errors.push('连内嵌页失败 ' + String(e && e.message)); }

      if (ec) {
        const t0 = Date.now();
        let last = null;
        while (Date.now() - t0 < WATCH_MS) {
          const s = await ec.eval(SNAPSHOT_EXPR, false, 12000).catch((e) => ({ err: String(e && e.message) }));
          const d = await cli.eval(`window.star.invoke('live:embedDiag')`, true, 12000).catch(() => null);
          /**
           * 像素证明走**页面内 canvas**（隐藏窗口下 capturePage 必失败）。
           * 仍保留一次 `live:captureFrame` 用于对照：它能成功就说明窗口是可见的。
           */
          const px = await ec.eval(CANVAS_PIXEL_EXPR, false, 12000).catch(() => null);
          const sbx = await ec.eval(`window.__SBX__&&window.__SBX__.calls?window.__SBX__.calls():null`, false, 8000).catch(() => null);
          const mut = await ec.eval(`window.__SBX__&&window.__SBX__.mut?window.__SBX__.mut():null`, false, 8000).catch(() => null);
          const meta = await cli.eval(`window.star.invoke('live:playMeta')`, true, 12000).catch(() => null);
          const cap = await cli.eval(`window.star.invoke('live:captureFrame')`, true, 20000).catch(() => null);
          const pixels = cap && cap.pngBase64 ? pngStats(cap.pngBase64) : null;
          const sample = {
            tMs: Date.now() - t0,
            video: s && s.has ? {
              readyState: s.readyState, paused: s.paused, ended: s.ended,
              currentTime: s.currentTime, videoWidth: s.videoWidth, videoHeight: s.videoHeight,
              buffered: s.buffered, bufferedRanges: s.bufferedRanges,
              src: s.videoSrc, muted: s.muted,
            } : { has: false, videoCount: s && s.videoCount, err: s && s.err },
            chainDepth: s && s.chainDepth,
            sbxCalls: sbx,
            mut,
            videos: s && s.videos,
            loginMask: s && s.loginMask,
            meta: meta && typeof meta === 'object' ? {
              qualityId: meta.qualityId,
              loggedIn: meta.loggedIn,
              videoWidth: meta.videoWidth,
              videoHeight: meta.videoHeight,
              qualities: meta.qualities,
            } : null,
            diag: d ? {
              viewVisible: d.viewVisible, viewBounds: d.viewBounds,
              hasVideo: d.hasVideo, blackoutCount: d.blackoutCount,
              hiddenSiblings: d.hiddenSiblings, hiddenOverlays: d.hiddenOverlays,
              restricted: d.restricted, isolation: d.isolatorLoaded,
              pageUrl: (d.pageUrl || '').slice(0, 160),
            } : null,
            /** 页面画布取像素（主证据） */
            canvasPixels: px,
            /** capturePage 取像素（隐藏窗口下必然为 null，留作对照） */
            pixels,
          };
          rec.samples.push(sample);
          last = { s, d, pixels };
          await sleep(TICK_MS);
        }
        rec.embedDiag = last && last.d;
        rec.final = last && last.s;
        ec.close && ec.close();
      }
    }

    report.channels.push(rec);
    const f = rec.samples[rec.samples.length - 1];
    console.log(`--- ${slug} ---`);
    console.log('  play:', rec.play && rec.play.ms + 'ms', rec.play && rec.play.res && rec.play.res.ok);
    if (f) {
      console.log('  video:', JSON.stringify(f.video));
      console.log('  videos:', JSON.stringify(f.videos));
      console.log('  loginMask:', JSON.stringify(f.loginMask));
      console.log('  meta:', JSON.stringify(f.meta));
      console.log('  diag :', JSON.stringify(f.diag));
      console.log('  canvas:', JSON.stringify(f.canvasPixels));
      console.log('  capturePage:', JSON.stringify(f.pixels));
      console.log('  chainDepth:', f.chainDepth, 'sbxCalls:', f.sbxCalls);
    }
    if (rec.errors.length) console.log('  errors:', rec.errors.join(' | '));
  }

  // ③ 祖先链诊断：只打印最终每台的异常层
  for (const rec of report.channels) {
    const s = rec.final;
    if (!s || !s.chain) continue;
    const bad = s.chain.filter((c) =>
      c.display === 'none' || c.visibility === 'hidden' || c.visibility === 'collapse'
      || Number(c.opacity) < 0.99 || c.width < 2 || c.height < 2);
    console.log(`\n[${rec.slug}] 祖先链 ${s.chainDepth} 层，异常层 ${bad.length} 个:`);
    for (const b of bad) console.log('   ', JSON.stringify(b));
    console.log(`   doc: ${JSON.stringify(s.doc)}`);
  }

  const steals = fgSamples.filter((s) => s.own && s.pid !== baseFg.pid);
  report.focusStolen = steals.length > 0;
  report.focusSteals = steals;
  report.focusSamples = fgSamples.length;
  report.focusBaseline = baseFg;
  clearInterval(fgTimer);
  console.log(`\n抢前台次数 = ${steals.length}（全程采样 ${fgSamples.length} 次，只统计自家进程成为前台）`);
  if (steals.length) {
    for (const s of steals.slice(0, 5)) console.log(`   抢前台: pid=${s.pid} name=${s.name} title=${(s.title || '').slice(0, 60)}`);
  }

  const outFile = path.join(OUT_DIR, `diag-cctv-black-${Date.now()}.json`);
  fs.writeFileSync(outFile, JSON.stringify(report, null, 2), 'utf8');
  console.log('报告已写入 ' + outFile);

  await cli.eval("window.star.invoke('app:quit')").catch(() => null);
  await sleep(1200);
  try { cli.close(); } catch { /* */ }
  try { proc.kill(); } catch { /* */ }
  killAll();
  process.exit(0);
})().catch((e) => {
  console.log('FATAL ' + (e && e.stack ? e.stack : e));
  killAll();
  process.exit(1);
});
