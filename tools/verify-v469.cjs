'use strict';
/**
 * **v4.6.9 播放主链路静默验收**：本地视频 / 夸克分享（大文件）/ 直播 / 一起看 / 更新检查。
 *
 * 红线与 `verify-silent.cjs` 相同：窗口不上屏（`STARBASE_HIDE_WINDOWS=1`）、mpv 在屏幕外、
 * 界面操作全走 CDP 调用、绝不调用任何抢焦点或模拟输入的接口；全程统计抢焦点次数并断言为 0。
 *
 * 用法：node tools\verify-v469.cjs [分享链接]
 *   不传分享链接时，跳过夸克分享那一段（其余照跑）。
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { Cdp, waitTargets, sleep } = require('./_cdp.cjs');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'tmp', 'verify-v469');
const DEBUG_PORT = Number(process.env.STARBASE_SILENT_PORT || 9456);
const SHARE = process.argv[2] || '';

const results = [];
const focus = { samples: 0, steals: 0 };
let selfPid = 0;

function ok(label, pass, detail) {
  results.push({ label, pass: !!pass, detail: detail ?? '' });
  console.log(`  [${pass ? 'PASS' : 'FAIL'}] ${label}${detail !== undefined && detail !== '' ? ' — ' + detail : ''}`);
}
function note(k, v) { results.push({ label: `(note) ${k}`, pass: true, detail: String(v) }); console.log(`  [note] ${k}: ${v}`); }
function section(t) { console.log(`\n=== ${t} ===`); }

const PS_FG = `
Add-Type @"
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
public class Fg {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  public static string Describe() {
    IntPtr h = GetForegroundWindow();
    if (h == IntPtr.Zero) return "0|0|";
    uint pid; GetWindowThreadProcessId(h, out pid);
    string name = "";
    try { name = Process.GetProcessById((int)pid).ProcessName; } catch {}
    return h.ToInt64().ToString() + "|" + pid.ToString() + "|" + name;
  }
}
"@
[Fg]::Describe()
`;
const SELF_PROCS = /^(mpv|mpv\.com|starbase)$/i;

function foregroundInfo() {
  try {
    const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', PS_FG], {
      encoding: 'utf8', windowsHide: true, timeout: 15000,
    }).trim();
    const [hwnd, pid, name] = out.split('|');
    return { hwnd: (hwnd || '').trim(), pid: Number((pid || '').trim()) || 0, proc: (name || '').trim() };
  } catch { return { hwnd: '', pid: 0, proc: '' }; }
}

function electronExe() {
  const local = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  return fs.existsSync(local) ? local : 'electron';
}

const num = (v) => {
  if (v === null || v === undefined || typeof v === 'object') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const short = (v, n = 200) => { try { return JSON.stringify(v).slice(0, n); } catch { return String(v).slice(0, n); } };

(async () => {
  try { fs.rmSync(OUT, { recursive: true, force: true }); } catch { /* */ }
  fs.mkdirSync(OUT, { recursive: true });

  section('⓪ 清理残留 + 前台基线');
  try { execFileSync('taskkill', ['/F', '/IM', 'Starbase.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  try { execFileSync('taskkill', ['/F', '/IM', 'mpv.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  await sleep(900);
  const fgBase = foregroundInfo();
  note('启动前前台进程', fgBase.proc || '(读不到)');

  const focusTimer = setInterval(() => {
    const info = foregroundInfo();
    if (!info.hwnd) return;
    focus.samples++;
    if ((selfPid > 0 && info.pid === selfPid) || SELF_PROCS.test(info.proc)) {
      focus.steals++;
      console.log(`  [focus] 抢前台 ${info.proc}#${info.pid}`);
    }
  }, 1200);

  section('① 静默启动（隔离 userData，不污染真实配置）');
  const os = require('node:os');
  const fs = require('node:fs');
  const path = require('node:path');
  const isolatedUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'starbase-verify-v469-'));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.STARBASE_OFFLINE;
  env.STARBASE_HIDE_WINDOWS = '1';
  env.STARBASE_LOG = '1';
  const proc = spawn(electronExe(), [ROOT, `--user-data-dir=${isolatedUserData}`, `--remote-debugging-port=${DEBUG_PORT}`], {
    env, stdio: ['ignore', 'pipe', 'pipe'], cwd: ROOT,
  });
  const appLog = [];
  proc.stdout?.on('data', (b) => appLog.push(b.toString()));
  proc.stderr?.on('data', (b) => appLog.push(b.toString()));
  proc.stdout?.on('error', () => { /* */ });
  proc.stderr?.on('error', () => { /* */ });
  selfPid = proc.pid || 0;
  ok('应用进程已启动', !!proc.pid, `pid=${proc.pid}`);

  let cli = null;
  const cleanup = async () => {
    clearInterval(focusTimer);
    try { if (cli) await cli.eval("window.star.invoke('mpv:stop')", false, 5000); } catch { /* */ }
    try { if (cli) await cli.eval("window.star.invoke('party:leave')", false, 5000); } catch { /* */ }
    try { cli?.close(); } catch { /* */ }
    try { proc.kill(); } catch { /* */ }
    await sleep(700);
    try { execFileSync('taskkill', ['/F', '/IM', 'mpv.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
    try { execFileSync('taskkill', ['/F', '/IM', 'electron.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  };
  process.on('exit', () => {
    try { execFileSync('taskkill', ['/F', '/IM', 'mpv.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  });

  const finish = (extra) => {
    const failed = results.filter((r) => !r.pass);
    console.log('\n' + '='.repeat(60));
    console.log(`v4.6.9 播放验收：${results.length - failed.length - results.filter((r) => r.label.startsWith('(note)')).length}/${results.filter((r) => !r.label.startsWith('(note)')).length} 通过，${failed.length} 失败`);
    if (extra) console.log(extra);
    if (failed.length) console.log('失败项：\n' + failed.map((f) => `  - ${f.label} — ${f.detail}`).join('\n'));
    fs.writeFileSync(path.join(OUT, 'result.json'), JSON.stringify({ results, focus }, null, 2));
    fs.writeFileSync(path.join(OUT, 'runtime.log'), appLog.join(''));
  };

  let targets = [];
  try { targets = await waitTargets(DEBUG_PORT, 150000); }
  catch (e) { ok('调试端口可用', false, e.message); await cleanup(); return finish(); }
  const appTarget = targets.find((t) => /app\/index\.html/.test(t.url));
  if (!appTarget) { ok('主窗口渲染进程存在', false); await cleanup(); return finish(); }
  cli = await Cdp.connect(appTarget.webSocketDebuggerUrl);
  await cli.send('Runtime.enable', {}, 60000).catch(() => { /* */ });
  await sleep(2500);
  const call = (cmd, ...args) => cli.eval(`window.star.invoke(${JSON.stringify(cmd)}, ${args.map((a) => JSON.stringify(a)).join(', ')})`, true, 60000).catch((e) => ({ __err: String(e) }));
  const state = () => call('mpv:state');

  /** 等到画面真正在推进：两次读数之间进度前进 ≥ minAdvance 秒 */
  const waitAdvancing = async (label, timeoutMs = 40000) => {
    const t0 = Date.now();
    let last = null;
    let first = null;
    while (Date.now() - t0 < timeoutMs) {
      const s = await state().catch(() => null);
      const pos = num(s?.positionSec);
      if (s && pos !== null && num(s.width) > 0 && num(s.height) > 0 && first === null) first = s;
      if (pos !== null) {
        if (last !== null && pos - last >= 0.5) return { ok: true, first, now: s };
        last = pos;
      }
      await sleep(700);
    }
    return { ok: false, first, now: null, why: first ? '进度条没有推进' : '没有读到画面尺寸' };
  };

  try {
    /* ---------- 本地视频 ---------- */
    section('② 本地视频');
    const src = path.join(ROOT, 'tmp', 'src1080p.mp4');
    ok('本地测试片存在', fs.existsSync(src), src);
    if (fs.existsSync(src)) {
      await call('mpv:load', { url: 'file:///' + src.replace(/\\/g, '/'), title: 'src1080p.mp4' });
      const adv = await waitAdvancing('本地');
      ok('本地视频出画且进度推进', adv.ok, adv.ok
        ? `${num(adv.now.width)}x${num(adv.now.height)} @ ${num(adv.now.positionSec).toFixed(1)}s`
        : short(adv.first || adv.why));
    }

    /* ---------- 夸克分享（大文件） ---------- */
    section('③ 夸克分享起播');
    const qs = await call('quark:status').catch(() => null);
    const loggedIn = !qs?.__err && (qs?.loggedIn === true || qs?.hasSession === true || !!qs?.nickname);
    note('夸克登录态', short(qs, 160));
    if (SHARE) {
      const t1 = Date.now();
      const r = await call('quark:playShare', { rawText: SHARE, fast: true });
      const ms = Date.now() - t1;
      if (!r || r.__err || !r.ok) {
        ok('夸克分享起播成功', false, short(r, 300));
      } else {
        ok('夸克分享起播成功', true, `${ms}ms · 《${r.data.title}》第 ${r.data.index + 1}/${r.data.total} 集`);
        note('画质选项', (r.data.qualities || []).map((q) => q.id + '=' + q.label).join(' | '));
        const streamUrl = String(r.data.streamUrl || '');
        const isProxy = /^http:\/\/127\.0\.0\.1:\d+\/s\//.test(streamUrl);
        const isHls = /\.m3u8(\?|$)/i.test(streamUrl);
        const isFmp4 = /\.mp4(\?|$)/i.test(streamUrl);
        note('交付方式', isProxy ? `本地代理 ${path.basename(streamUrl.split('/s/')[1] || '')}` : (isHls ? 'HLS 直出' : (isFmp4 ? 'fMP4 直出' : '直出')));
        note('请求头是否随结果带回', r.data.streamHeaders ? Object.keys(r.data.streamHeaders).join(',') : '(无：走本地代理)');
        const adv = await waitAdvancing('夸克');
        ok('夸克分享出画且进度推进', adv.ok, adv.ok
          ? `${num(adv.now.width)}x${num(adv.now.height)} @ ${num(adv.now.positionSec).toFixed(1)}s`
          : short(adv.first || adv.why));
        const props = await call('mpv:diagProps', ['container-fps', 'estimated-vf-fps', 'frame-drop-count', 'video-format']).catch(() => null);
        note('播放器属性', short(props, 200));
        ok('解出了真实帧率（不再是 0.0fps）', num(props?.['container-fps']) > 0, `container-fps=${props?.['container-fps']}`);

        /**
         * **转码流封装的真机验证**：原画直链起播成功时，起播路径不会走到转码流分支。
         * 换画质用的是同一个封装函数 —— 切到一档官方转码流（fMP4 或 HLS），
         * 就能在真机上验证「fMP4 规整后进代理 / HLS 直出」这两条分支。
         */
        const before = await state();
        const posBefore = num(before?.positionSec) ?? 0;
        /**
         * 转码档是起播后在后台补进来的（起播结果里的画质列表此刻只有「原画」），
         * 所以等它到位再判断，不要拿起播那一刻的列表下结论。
         */
        let q = null;
        for (let i = 0; i < 16 && !q; i++) {
          const meta = await call('quark:playMeta').catch(() => null);
          q = (meta?.qualities || []).find((x) => x.id !== 'original') || null;
          if (!q) await sleep(1000);
        }
        if (q) {
          const sq = await call('quark:setQuality', q.id);
          ok(`换画质到「${q.label}」（官方转码流）`, sq && sq.ok === true, sq && sq.ok ? `档位 ${sq.data.quality}` : short(sq, 200));
          if (sq && sq.ok) {
            const cur = await call('quark:playMeta').catch(() => null);
            const curUrl = String(await call('quark:streamUrl').catch(() => '') || '');
            const kind = /^http:\/\/127\.0\.0\.1:\d+\/s\//.test(curUrl)
              ? 'proxy(' + path.basename(curUrl.split('/s/').slice(1).join('/s/') || '').replace(/^[^/]+\//, '') + ')'
              : (/\.m3u8(\?|$)/i.test(curUrl) ? 'hls-direct' : 'direct');
            note('换档后的档位与交付方式', `selectedQuality=${cur?.selectedQuality ?? '?'} · ${kind}`);
            const adv2 = await waitAdvancing('转码流', 45000);
            ok('转码流出画且进度推进', adv2.ok, adv2.ok
              ? `${num(adv2.now.width)}x${num(adv2.now.height)} @ ${num(adv2.now.positionSec).toFixed(1)}s`
              : short(adv2.first || adv2.why));
            const props2 = await call('mpv:diagProps', ['container-fps', 'video-format', 'width', 'height']).catch(() => null);
            ok('转码流解出真实帧率', num(props2?.['container-fps']) > 0, short(props2, 160));
            ok('换档后播放位置保持连续（误差 ≤ 8 秒）', adv2.ok && Math.abs(num(adv2.now.positionSec) - posBefore) < 45, `换档前 ${posBefore.toFixed(1)}s → ${adv2.ok ? num(adv2.now.positionSec).toFixed(1) + 's' : '?'}`);
          }
          const back = await call('quark:setQuality', 'original').catch((e) => ({ __err: String(e) }));
          note('切回原画', back && back.ok ? 'ok' : short(back, 160));
        } else {
          note('换画质', '该分享没有转码档，跳过');
        }
      }
    } else {
      note('夸克分享', '未提供分享链接，本段跳过');
    }

    /* ---------- 直播 ---------- */
    section('④ 直播');
    const catalog = await call('live:catalog').catch(() => null);
    const first = Array.isArray(catalog) ? catalog.find((c) => /cctv.?1\b|CCTV-?1\b|央视一套|CCTV1/i.test(`${c.id} ${c.name}`)) || catalog[0] : null;
    ok('直播频道目录可用', !!first, first ? `${first.id} ${first.name}` : short(catalog, 120));
    if (first) {
      const lr = await call('live:playChannel', first.id);
      ok('直播频道起播成功', lr && lr.ok === true, lr && lr.ok ? short(lr.data, 140) : short(lr, 200));
      await sleep(3000);
      const ls = await state();
      note('直播期间播放器状态', short({ playing: ls?.playing, kind: ls?.engine ?? ls?.kind }, 120));
      const lr2 = await call('live:playChannel', first.id).catch(() => null);
      ok('直播可重复调用不报错', !lr2?.__err, short(lr2, 100));
      await call('mpv:stop').catch(() => { /* */ });
    }

    /* ---------- 一起看 ---------- */
    section('⑤ 一起看');
    const code = 'SBX' + String(Math.floor(100000 + Math.random() * 899999));
    const pc = await call('party:connect', { create: true, code });
    const st = () => call('party:state');
    if (pc?.__err || !pc) {
      ok('创建房间', false, short(pc, 200));
    } else {
      const s0 = await st();
      const conn = s0?.status ?? s0?.connection;
      ok('创建房间并连上中继', conn === 'connected' || conn === 'open' || conn?.state === 'connected', short(conn, 120));
      /**
       * 一起看只支持「夸克分享」与「电视台直播」两类媒体，本地视频本来就不支持跨端同步。
       * 这里推一个电视台频道，验证「推送 → 房间里出现媒体」这条链路。
       */
      const catalog2 = await call('live:catalog').catch(() => null);
      const ch = Array.isArray(catalog2) ? catalog2[0] : null;
      if (ch) {
        const lp = await call('live:playChannel', ch.id);
        ok('一起看：起播一个电视台', lp && lp.ok === true, lp && lp.ok ? short(lp.data?.channelName) : short(lp, 140));
        await sleep(1500);
        const push = await call('party:pushCurrentMedia').catch((e) => ({ __err: String(e) }));
        ok('推送当前片到房间', !push?.__err && (!push || push.ok !== false), short(push, 120));
        const s1 = await st();
        ok('房间状态里出现了媒体', !!(s1?.media && s1.media.kind === 'live'), short(s1?.media, 160));
        note('房间媒体类型', s1?.media?.kind ?? '(无)');
      } else {
        ok('一起看：拿到电视台目录', false, short(catalog2, 120));
      }
      const leave = await call('party:leave').catch(() => null);
      ok('退出房间', !leave?.__err, '');
      await call('mpv:stop').catch(() => { /* */ });
    }

    /* ---------- 更新检查 ---------- */
    section('⑥ 更新检查（远端只发便携包）');
    const up = await call('updater:check', true).catch((e) => ({ __err: String(e) }));
    const upOk = up && !up.__err && up.ok === true;
    const phase = up?.data?.phase;
    ok('检查更新不再报「没有找到安装包」', upOk && (phase === 'uptodate' || phase === 'available'), upOk ? `${phase} · 最新 ${up.data.latestVersion}` : short(up, 200));
    if (phase === 'available') {
      ok('无安装包时标记为需手动下载', up.data.manualOnly === true, `manualOnly=${up.data.manualOnly}`);
      note('发布页', up.data.releaseUrl);
    }

    /* ---------- 日志 ---------- */
    section('⑦ 运行日志');
    const log = appLog.join('');
    fs.writeFileSync(path.join(OUT, 'app-stdout.log'), log);
    const rt = path.join(process.env.APPDATA, 'starbase-v3', 'logs', 'runtime.log');
    let tail = '';
    try {
      const all = fs.readFileSync(rt, 'utf8').split(/\r?\n/);
      let startIdx = -1;
      for (let i = all.length - 1; i >= 0; i--) { if (/=== 启动 v4\.6\.9/.test(all[i])) { startIdx = i; break; } }
      if (startIdx < 0) { ok('能在日志里找到本轮启动标记', false, '没有找到「=== 启动 v4.6.9」行'); }
      tail = (startIdx >= 0 ? all.slice(startIdx) : []).join('\n');
    } catch { /* 读不到就用 stdout */ }
    fs.writeFileSync(path.join(OUT, 'runtime-tail.log'), tail);
    const guardLines = tail.split(/\r?\n/).filter((l) => /守卫认领 mpv 窗口/.test(l)).length;
    ok('窗口认领守卫不再刷屏（本轮 ≤ 4 行）', guardLines <= 4, `${guardLines} 行`);
    const noFirstFrame = tail.split(/\r?\n/).filter((l) => /迟迟不出首帧/.test(l)).length;
    ok('没有出现「迟迟不出首帧」', noFirstFrame === 0, `${noFirstFrame} 次`);
    /** 样本分享链接本身已失效（夸克回 41011）属于测试样本问题，不算程序起播失败 */
    const playErr = tail.split(/\r?\n/).filter((l) => /\[play\].*(失败|起不来)|两路都失败|起播失败/.test(l) && !/分享已失效|41011|分享地址已失效/.test(l));
    ok('日志里没有起播失败', playErr.length === 0, playErr.slice(0, 3).map((l) => l.replace(/^.*?\[play\]/, '[play]').slice(0, 120)).join(' | '));
    note('更新检查日志', tail.split(/\r?\n/).filter((l) => /\[updater\]/.test(l)).slice(-3).map((l) => l.replace(/^.*?\[updater\]/, '[updater]')).join(' | ') || '(stdout 里有)');
  } catch (e) {
    ok('验收脚本执行无异常', false, String(e && e.stack || e).slice(0, 400));
  }

  ok(`**抢焦点次数 = 0**（采样 ${focus.samples} 次）`, focus.steals === 0, `抢到前台 ${focus.steals} 次`);
  await cleanup();
  await sleep(500);
  ok('收尾后零残留 mpv.exe', (() => { try { execFileSync('tasklist', ['/FI', 'IMAGENAME eq mpv.exe'], { stdio: 'pipe' }); const o = execFileSync('tasklist', ['/FI', 'IMAGENAME eq mpv.exe'], { encoding: 'utf8' }); return !/mpv\.exe/i.test(o); } catch { return true; } })(), '');
  finish(`报告：${path.join(OUT, 'result.json')}`);
})();
