'use strict';
/**
 * **对照组探针**：只做一件事 —— 打开应用、进直播页、盯真实 CCTV-1 的 `<video>`。
 *
 * 用法：
 *   node tools/_probe-cctv.cjs            # 正常（注入隔离脚本）
 *   set STARBASE_CCTV_NO_ISOLATE=1 && node tools/_probe-cctv.cjs
 *
 * 用来判断"卡首帧"是我们的 DOM 手术导致的，还是官网自己起不来。
 * 全程前台可见（用户已授权），结束自动清理。
 */
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn, execFileSync } = require('node:child_process');
const { Cdp, waitTargets, sleep } = require('./_cdp.cjs');

const ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.STARBASE_DEBUG_PORT || 9455);
const NO_ISO = process.env.STARBASE_CCTV_NO_ISOLATE === '1';

function exe() {
  const p = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  return fs.existsSync(p) ? p : 'electron';
}
const listTargets = () => new Promise((resolve) => {
  http.get(`http://127.0.0.1:${PORT}/json/list`, (res) => {
    let b = ''; res.setEncoding('utf8');
    res.on('data', (c) => { b += c; });
    res.on('end', () => { try { resolve(JSON.parse(b)); } catch { resolve([]); } });
  }).on('error', () => resolve([]));
});

(async () => {
  console.log(`=== 对照组：隔离脚本 ${NO_ISO ? '【已禁用】' : '【开启】'} ===`);
  try { execFileSync('taskkill', ['/F', '/IM', 'mpv.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.STARBASE_HIDE_WINDOWS;
  delete env.STARBASE_OFFLINE;
  env.STARBASE_LOG = '1';

  const log = [];
  const proc = spawn(exe(), [ROOT, `--remote-debugging-port=${PORT}`], {
    env, stdio: ['ignore', 'pipe', 'pipe'], cwd: ROOT,
  });
  proc.stdout?.on('data', (b) => log.push(b.toString()));
  proc.stderr?.on('data', (b) => log.push(b.toString()));

  const done = () => {
    try { proc.kill(); } catch { /* */ }
    try { execFileSync('taskkill', ['/F', '/IM', 'electron.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  };
  process.on('exit', done);

  let targets = [];
  try { targets = await waitTargets(PORT, 60000); } catch (e) { console.log('端口没起来', e.message); done(); return; }
  const app = targets.find((t) => /app\/index\.html/.test(t.url));
  const cli = await Cdp.connect(app.webSocketDebuggerUrl);
  await cli.send('Runtime.enable');
  await sleep(2500);

  /** 进直播页 → 自动起播 */
  await cli.eval(`(() => {
    const els = Array.from(document.querySelectorAll('button,a,div'));
    const t = els.find((e) => (e.textContent || '').trim() === '直播' && e.getBoundingClientRect().left < 140);
    if (t) t.click();
    return !!t;
  })()`, true);

  let cctv = null;
  for (let i = 0; i < 60; i++) {
    const list = await listTargets();
    const t = list.find((x) => /tv\.cctv\.com/i.test(x.url || ''));
    if (t) { cctv = await Cdp.connect(t.webSocketDebuggerUrl); await cctv.send('Runtime.enable'); break; }
    await sleep(500);
  }
  if (!cctv) { console.log('央视视图没出现'); done(); return; }

  console.log('--- video 的真实父链（是否与 #player 连续）---');
  const vidChain = await cctv.eval(`(() => {
    const v = document.querySelector('video');
    if (!v) return { err: 'no video' };
    const out = [];
    let el = v; let g = 0;
    while (el && g++ < 20) {
      out.push({
        tag: el.tagName, id: (el.id || '').slice(0, 26),
        cls: (el.className || '').toString().slice(0, 34),
        sameAsPlayer: el.id === 'player',
        keep: el.getAttribute ? !!el.getAttribute('data-sbx-keep') : false,
      });
      el = el.parentElement;
    }
    return {
      chain: out,
      videoParentTag: v.parentElement ? v.parentElement.tagName : null,
      videoParentId: v.parentElement ? v.parentElement.id : null,
      playerIsAncestor: !!v.closest('#player'),
      playerChildCount: (document.querySelector('#player') || {}).children
        ? document.querySelector('#player').children.length : -1,
      playerHTML: (document.querySelector('#player') || {}).outerHTML
        ? document.querySelector('#player').outerHTML.slice(0, 220) : '',
    };
  })()`).catch((e) => ({ err: String(e) }));
  console.log(JSON.stringify(vidChain, null, 1).slice(0, 2600));

  console.log('--- 谁在隐藏 #player（扫所有含 visibility:hidden 的样式表规则）---');
  const chain = await cctv.eval(`(() => {
    const out = [];
    const start = document.querySelector('#player') || document.querySelector('video');
    let el = start;
    let guard = 0;
    while (el && guard++ < 24) {
      let st = null;
      try { st = getComputedStyle(el); } catch (e) { /* */ }
      out.push({
        tag: el.tagName,
        id: (el.id || '').slice(0, 30),
        cls: (el.className || '').toString().slice(0, 40),
        inline: (el.getAttribute && el.getAttribute('style') || '').slice(0, 90),
        display: st && st.display, vis: st && st.visibility, op: st && st.opacity,
        keepAttr: el.getAttribute ? !!el.getAttribute('data-sbx-keep') : false,
      });
      el = el.parentElement;
    }
    return out;
  })()`).catch((e) => ({ err: String(e) }));
  if (Array.isArray(chain)) {
    for (const c of chain) console.log('  ' + JSON.stringify(c));
  } else {
    console.log('  ' + JSON.stringify(chain));
  }
  const struct = await cctv.eval(`(() => {
    const out = { globals: [], playerNodes: [], playBtns: [], bodyText: '' };
    try {
      out.globals = Object.keys(window).filter((k) => /player|h5|prism|Live|video/i.test(k)).slice(0, 20);
    } catch (e) { /* */ }
    out.playerNodes = Array.from(document.querySelectorAll('[id*="player"],[class*="player"],[id*="Player"]'))
      .slice(0, 10)
      .map((e) => {
        const r = e.getBoundingClientRect();
        const st = getComputedStyle(e);
        return { id: e.id || '', cls: (e.className || '').toString().slice(0, 50),
          display: st.display, vis: st.visibility, w: Math.round(r.width), h: Math.round(r.height) };
      });
    out.playBtns = Array.from(document.querySelectorAll('[class*="play"],[id*="play"],button'))
      .slice(0, 12)
      .map((e) => {
        const r = e.getBoundingClientRect();
        return { id: e.id || '', cls: (e.className || '').toString().slice(0, 40),
          txt: (e.textContent || '').trim().slice(0, 24), w: Math.round(r.width), h: Math.round(r.height), tag: e.tagName };
      });
    out.bodyText = (document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 300);
    return out;
  })()`).catch((e) => ({ err: String(e) }));
  console.log(JSON.stringify(struct, null, 1).slice(0, 3000));

  /** 盯 40 秒，每 2 秒打一行状态 */
  for (let i = 0; i < 20; i++) {
    await sleep(2000);
    const r = await cctv.eval(`(() => {
      const v = document.querySelector('video');
      if (!v) return { noVideo: true };
      const st = getComputedStyle(v);
      /** 播放器自身的状态（官网 h5player 是全局对象） */
      const H = window.h5player || window.player || null;
      const api = H ? {
        keys: Object.keys(H).slice(0, 14),
        src: typeof H.getVideoInfo === 'function' ? (() => { try { return String(JSON.stringify(H.getVideoInfo())).slice(0, 200); } catch (e) { return 'err'; } })() : null,
        playUrl: H.playUrl || H.videoUrl || null,
        curTime: typeof H.currentTime === 'number' ? H.currentTime : null,
      } : null;
      return {
        rs: v.readyState, ns: v.networkState, paused: v.paused, muted: v.muted,
        t: Number(v.currentTime.toFixed(2)), w: v.videoWidth, h: v.videoHeight,
        display: st.display, rect: (() => { const q = v.getBoundingClientRect(); return [Math.round(q.width), Math.round(q.height)]; })(),
        buf: v.buffered.length, err: v.error ? v.error.code : null,
        src: (v.currentSrc || '').slice(0, 42),
        h5: api,
      };
    })()`).catch((e) => ({ evalErr: String(e) }));
    console.log(`  t+${(i + 1) * 2}s  ${JSON.stringify(r)}`);
    if (r && r.rs >= 2 && r.w > 0 && r.t > 1) { console.log('  >>> 真的出画了'); break; }
  }

  const hits = log.join('').split('\n').filter((l) => /隔离|isolate|黑底|kick|heal/i.test(l)).slice(-12);
  console.log('--- 播放器报错内容 ---');
  const errText = await cctv.eval(`(() => {
    const out = {};
    const e1 = document.querySelector('#error_msg_player');
    out.errorBox = e1 ? (e1.textContent || '').trim().slice(0, 200) : null;
    out.errorBoxStyle = e1 ? getComputedStyle(e1).display : null;
    /** 全局错误变量 */
    try {
      out.html5LiveYumList = Array.isArray(window.html5LiveYumList)
        ? window.html5LiveYumList.slice(0, 3) : String(window.html5LiveYumList).slice(0, 200);
    } catch (e) { /* */ }
    try {
      out.livePlayerVer = String(window.livePlayerVer).slice(0, 60);
      out.isUseNewLiveVdn = String(window.isUseNewLiveVdn);
      out.isLowDelayLivePlayer = String(window.isLowDelayLivePlayer);
      out.isFlashPlayer = String(window.isFlashPlayer);
      out.videoObj = window._videoObj ? Object.keys(window._videoObj).slice(0, 12) : null;
      out.videoObjErr = window._videoObj && window._videoObj.error
        ? { code: window._videoObj.error.code, msg: window._videoObj.error.message } : null;
    } catch (e) { /* */ }
    return out;
  })()`).catch((e) => ({ err: String(e) }));
  console.log(JSON.stringify(errText, null, 1).slice(0, 1800));

  /** **关键实验**：把 isFlashPlayer 掰成 false，看播放器能否走 HTML5 路径起播 */
  console.log('--- 实验：强制 isFlashPlayer=false ---');
  const forced = await cctv.eval(`(() => {
    const before = { isFlash: String(window.isFlashPlayer), ua: navigator.userAgent.slice(0, 60) };
    try {
      window.isFlashPlayer = false;
      /** 有些版本还会看这个 */
      window.isFlashPlayerForLive = false;
    } catch (e) { /* */ }
    return { before, after: String(window.isFlashPlayer) };
  })()`, true).catch((e) => ({ err: String(e) }));
  console.log(JSON.stringify(forced));

  /** 观察 8 秒，看是否有变化 */
  for (let i = 0; i < 4; i++) {
    await sleep(2000);
    const r = await cctv.eval(`(() => {
      const v = document.querySelector('video');
      return v ? { rs: v.readyState, ns: v.networkState, w: v.videoWidth, t: Number(v.currentTime.toFixed(2)) } : { noVideo: true };
    })()`).catch((e) => ({ err: String(e) }));
    console.log(`  强制后 t+${(i + 1) * 2}s  ${JSON.stringify(r)}`);
  }

  console.log('--- 主进程相关日志 ---');
  console.log(hits.join('\n'));

  done();
})();
