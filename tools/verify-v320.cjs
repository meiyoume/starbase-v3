'use strict';
/**
 * **v3.2.0 真机验收**（性能 / 手感 / 颜值）。
 *
 * 五条硬断言（全部真机实测，不达标不许交付）：
 *  ① 单集播放 `mpv.width` 占满舞台全宽（右侧**没有** 280px 黑边）
 *  ② 进度条容器真实 DOM `getBoundingClientRect().height >= 16`
 *  ③ 真实鼠标点进度条 50% 位置 → `time-pos` 精准跳到片长约 50%
 *  ④ 4K 视频读 `hwdec-current` 与 `frame-drop-count` 并汇报
 *  ⑤ 直播页真实出画状态 + CCTV-1 真实诊断
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { Cdp, waitTargets, sleep } = require('../tools/_cdp.cjs');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'tmp', 'verify32');
const PORT = 9551;

let pass = 0, fail = 0;
const failures = [];
const data = {};
function ok(name, cond, detail) {
  if (cond) { pass++; console.log(`  [PASS] ${name}${detail ? '  | ' + detail : ''}`); }
  else { fail++; failures.push(name + (detail ? ' :: ' + detail : '')); console.log(`  [FAIL] ${name}${detail ? '  | ' + detail : ''}`); }
  return !!cond;
}
function section(t) { console.log('\n' + '-'.repeat(66) + '\n  ' + t + '\n' + '-'.repeat(66)); }
const note = (k, v) => { data[k] = v; };
const kill = (n) => { try { execFileSync('taskkill', ['/F', '/IM', n], { stdio: 'ignore', windowsHide: true }); } catch { } };

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  section('① 启动开发态');
  kill('mpv.exe'); kill('electron.exe');
  await sleep(800);

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE; delete env.STARBASE_HIDE_WINDOWS; delete env.STARBASE_OFFLINE;
  env.STARBASE_LOG = '1';
  const exe = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  const proc = spawn(exe, [ROOT, `--remote-debugging-port=${PORT}`], { env, stdio: ['ignore', 'pipe', 'pipe'], cwd: ROOT });
  const appLog = [];
  proc.stdout?.on('data', (b) => appLog.push(b.toString()));
  proc.stderr?.on('data', (b) => appLog.push(b.toString()));
  const done = () => { try { proc.kill(); } catch { } kill('mpv.exe'); kill('electron.exe'); };
  process.on('exit', done);

  const targets = await waitTargets(PORT, 90000);
  const app = targets.find((t) => /app\/index\.html/.test(t.url));
  ok('主窗渲染进程存在', !!app, app ? app.url : '(无)');
  if (!app) { done(); finish(); return; }
  const cli = await Cdp.connect(app.webSocketDebuggerUrl);
  await cli.send('Runtime.enable');
  await sleep(3500);

  /* ============ ① 单集播放：全宽（无 280px 黑边） ============ */
  section('② 单集播放：mpv 必须占满舞台全宽（修 420px 黑边）');
  const local = path.join(ROOT, 'shots', 'testvideo-big.mp4');
  if (!fs.existsSync(local)) {
    ok('测试视频存在', false, local);
  } else {
    /**
     * ⚠ **必须走真实的用户路径**（v3.2.0 验收脚本前两版踩到）。
     *
     * 第一版直接调 `mpv:load` —— 只起播 mpv，不进 App 状态机：
     * `setNav('quark')` / `setPlaying(true)` 都没发生 → `showingStage=false`
     * → `PlayerStage` 不挂载 → 不上报 `railOccupies`、更没有进度条。
     * 第二版用 `new File([...])` 合成 drop —— 但 `webUtils.getPathForFile`
     * 只认真实磁盘文件，合成 File 拿不到路径，`playLocal` 根本不被调用。
     *
     * 现在用 App 暴露的 `window.__sbxPlayLocal` —— 它就是拖放/选择文件
     * 调用的**同一个 `playLocal()`**，覆盖的仍是真实路径。
     */
    const fileName = path.basename(local);
    const url = 'file:///' + local.replace(/\\/g, '/');
    const started = await cli.eval(
      `(window.__sbxPlayLocal ? (window.__sbxPlayLocal(${JSON.stringify(local)}, ${JSON.stringify(fileName)}), 'playLocal') : 'missing')`,
      true, 20000,
    ).catch(() => null);
    note('startVia', started);
    if (started !== 'playLocal') {
      console.log('  [DIAG] window.__sbxPlayLocal 不可用，回退 mpv:load（几何断言会跳过 App 层同步）');
      await cli.eval(`window.star.invoke('mpv:load', {url: ${JSON.stringify(url)}})`, true, 30000).catch(() => null);
    }

    /** 等起播（并确认 PlayerStage 真的挂载了） */
    let st = null;
    let stageMounted = false;
    for (let i = 0; i < 45; i++) {
      await sleep(700);
      const raw = await cli.eval("window.star.invoke('mpv:state').then(r=>JSON.stringify(r))", true, 12000).catch(() => null);
      try { st = JSON.parse(raw || '{}'); } catch { st = null; }
      stageMounted = !!(await cli.eval(`!!document.querySelector('[data-role="progress-hit"]')`, true, 8000).catch(() => false));
      if (st && st.ready && st.positionSec > 1.5 && stageMounted) break;
    }
    ok('本地视频已起播', !!(st && st.ready && st.positionSec > 1), st ? `t=${st.positionSec}` : '(无)');
    ok('PlayerStage 已挂载（进度条热区存在）', stageMounted, stageMounted ? 'progress-hit 已渲染' : '未挂载');
    await sleep(2000);

    const snap = await cli.eval("window.star.invoke('stage:win32Snapshot')", true, 15000).catch(() => null);
    note('singleSnap', snap);
    if (snap && snap.client && snap.mpv) {
      const sc = snap.scaleFactor || 1;
      const stageFullW = snap.client.width - Math.floor(72 * sc);
      const gap = stageFullW - snap.mpv.width;
      note('fullWidth', { client: snap.client, mpv: snap.mpv, scale: sc, stageFullW, gap });
      /**
       * 允许 ≤24px 的取整误差（1.5 倍缩放下的 floor/ceil）。
       * 关键是不可能再出现 420px（= 280 × 1.5）的缺口。
       */
      ok('mpv 宽度占满舞台全宽（右侧无 280px 黑边）', Math.abs(gap) <= 24,
        `舞台全宽=${stageFullW} mpv 宽=${snap.mpv.width} 缺口=${gap}px（旧缺陷是 420px）`);
    } else {
      ok('拿得到 mpv 窗口矩形', false, snap ? '字段缺失' : '(无)');
    }

    /* ============ ② 进度条热区高度 ============ */
    section('③ 进度条热区 >= 16px + 50% 点击跳转');
    /** 先切到播放页（PlayerStage 才渲染进度条） */
    await cli.eval(`(() => { const b = Array.from(document.querySelectorAll('button')).find(x => (x.textContent||'').trim() === '关闭'); return !!b; })()`, true, 8000).catch(() => null);

    const hit = await cli.eval(`(() => {
      const el = document.querySelector('[data-role="progress-hit"]');
      if (!el) return { found: false };
      const r = el.getBoundingClientRect();
      return { found: true, height: Math.round(r.height * 10) / 10, width: Math.round(r.width), left: r.left, top: r.top };
    })()`, true, 12000).catch(() => null);
    note('progressHit', hit);
    ok('进度条热区真实高度 >= 16px', !!(hit && hit.found && hit.height >= 16),
      hit && hit.found ? `${hit.height}px × ${hit.width}px（旧实现 3px）` : '(没找到 progress-hit)');

    /* ============ ③ 真实点击 50% ============ */
    if (hit && hit.found && st && st.durationSec > 20) {
      const dur = st.durationSec;
      const beforeTp = st.positionSec;
      /** 用 CDP 派发真实鼠标事件（不是 JS click） */
      const cx = Math.round(hit.left + hit.width * 0.5);
      const cy = Math.round(hit.top + hit.height / 2);
      await cli.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button: 'left', clickCount: 1 });
      await cli.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx, y: cy, button: 'left', clickCount: 1 });
      await sleep(2200);
      const raw2 = await cli.eval("window.star.invoke('mpv:state').then(r=>JSON.stringify(r))", true, 12000).catch(() => null);
      let st2 = null; try { st2 = JSON.parse(raw2 || '{}'); } catch { /* */ }
      const target = dur * 0.5;
      const got = st2 ? st2.positionSec : NaN;
      note('seek50', { dur, beforeTp, target, got, cx, cy });
      ok('点击进度条 50% → time-pos 跳到约 50%',
        Number.isFinite(got) && Math.abs(got - target) <= Math.max(4, dur * 0.05),
        `目标≈${target.toFixed(1)}s 实际=${Number.isFinite(got) ? got.toFixed(1) : '?'}s（点击前 ${beforeTp.toFixed(1)}s，坐标 ${cx},${cy}）`);
    } else {
      ok('点击进度条 50% → time-pos 跳到约 50%', false,
        !hit || !hit.found ? '没有进度条' : `片长不足（${st ? st.durationSec : '?'}s）`);
    }

    /* ============ ④ 解码器与丢帧 ============ */
    section('④ 4K 解码：hwdec-current / frame-drop-count');
    const props = await cli.eval(
      `window.star.invoke('mpv:diagProps', ['hwdec-current','hwdec','frame-drop-count','decoder-frame-drop-count','width','height','demuxer-cache-duration','video-params/gamma']).then(r=>JSON.stringify(r))`,
      true, 20000,
    ).catch(() => null);
    let pj = null; try { pj = JSON.parse(props || '{}'); } catch { /* */ }
    note('engineProps', pj);
    const hw = pj && typeof pj['hwdec-current'] === 'string' ? pj['hwdec-current'] : '';
    /** d3d11va / d3d11 / dxva2 / vaapi 都算硬解；`no` 或空是软解 */
    const hwOk = !!hw && hw !== 'no';
    ok('hwdec-current 真实命中硬解（不是软解）', hwOk,
      `hwdec-current=${hw || '(空)'} · 请求=${pj ? pj.hwdec : '?'}`);
    ok('拿到丢帧计数（供汇报）', !!(pj && (pj['frame-drop-count'] !== undefined)),
      `frame-drop-count=${pj ? pj['frame-drop-count'] : '?'} · decoder=${pj ? pj['decoder-frame-drop-count'] : '?'} · ${pj ? pj.width + '×' + pj.height : '?'}`);

    await cli.eval("window.star.invoke('mpv:stop')", true, 20000).catch(() => null);
    await sleep(1200);
  }

  /* ============ ⑤ 直播 ============ */
  section('⑤ 直播：CCTV-1 真实诊断 + 出画/限播状态');
  await cli.eval(`(() => { const e = document.querySelector('[data-nav="live"]'); if (e) e.click(); return !!e; })()`, true, 15000);
  await sleep(3000);
  /** 静默卡死判定要求页面存活 ≥9 秒，先给足时间再开始轮询 */
  await sleep(10000);

  let cctvVideo = null;
  let embedDiag = null;
  let restrictedCard = false;
  /**
   * 最长等 70 秒：CCTV 页面加载 3~5s + 隔离脚本 + 限播识别要连续两次命中，
   * 自动顺延还可能换台重来一轮（每轮 ~9s）。20×2.5s=50s 不够。
   */
  for (let i = 0; i < 28; i++) {
    await sleep(2500);
    const ts = await waitTargets(PORT, 10000).catch(() => []);
    const cctv = ts.find((t) => /tv\.cctv\.com/.test(t.url));
    embedDiag = await cli.eval("window.star.invoke('live:embedDiag')", true, 15000).catch(() => null);
    if (cctv) {
      try {
        const c = await Cdp.connect(cctv.webSocketDebuggerUrl);
        await c.send('Runtime.enable');
        cctvVideo = await c.eval(`(() => {
          const vs = Array.from(document.querySelectorAll('video'));
          const v = vs[0] || null;
          return {
            flashKilled: !!window.__sbxFlashKilled,
            isFlashPlayer: window.isFlashPlayer,
            readyState: v ? v.readyState : -1,
            networkState: v ? v.networkState : -1,
            currentTime: v ? Math.round(v.currentTime * 10) / 10 : -1,
            videoWidth: v ? v.videoWidth : 0,
            videoHeight: v ? v.videoHeight : 0,
            paused: v ? v.paused : null,
          };
        })()`, true, 12000).catch(() => null);
        c.close();
      } catch { /* */ }
    }
    restrictedCard = !!(await cli.eval(`!!document.querySelector('[data-role="live-restricted"]')`, true, 8000).catch(() => false));
    if (cctvVideo && (cctvVideo.readyState >= 2 && cctvVideo.currentTime > 1)) break;
    if (restrictedCard) break;
  }
  note('cctvVideo', cctvVideo);
  note('embedDiag', embedDiag);
  note('restrictedCard', restrictedCard);

  const tookOver = !!(cctvVideo && cctvVideo.flashKilled && cctvVideo.isFlashPlayer === false);
  ok('Flash 伪装在主世界生效（flashKilled=true 且 isFlashPlayer=false）', tookOver,
    cctvVideo ? `flashKilled=${cctvVideo.flashKilled} isFlashPlayer=${cctvVideo.isFlashPlayer}` : '(没连上 CCTV 视图)');

  const playingNow = !!(cctvVideo && cctvVideo.readyState >= 2 && cctvVideo.currentTime > 1);
  const limitedNow = !!(embedDiag && embedDiag.restricted);
  /**
   * 二选一必须成立：**要么真出画，要么如实识别为限播并给状态卡**。
   * 绝不能"黑屏 + 什么提示都没有"。
   */
  ok('直播闭环：真实出画，或如实识别限播并给出状态卡',
    playingNow || (limitedNow && restrictedCard),
    playingNow
      ? `出画 readyState=${cctvVideo.readyState} currentTime=${cctvVideo.currentTime}s ${cctvVideo.videoWidth}×${cctvVideo.videoHeight}`
      : limitedNow
        ? `服务端限播（${(embedDiag && embedDiag.restrictionText) || '已识别'}）· 状态卡=${restrictedCard ? '已显示' : '未显示'}`
        : `既未出画也未识别限播（readyState=${cctvVideo ? cctvVideo.readyState : '?'}）`);
  if (limitedNow && restrictedCard) {
    note('restrictedText', (embedDiag && embedDiag.restrictionText) || '');
  }

  await cli.eval("window.star.invoke('live:stop')", true, 20000).catch(() => null);
  await sleep(1000);

  try { cli.close(); } catch { /* */ }
  fs.writeFileSync(path.join(OUT, 'app.log'), appLog.join(''), 'utf8');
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
})().catch((e) => { console.log('FATAL', e && e.stack || e); try { kill('mpv.exe'); kill('electron.exe'); } catch { } process.exit(1); });
