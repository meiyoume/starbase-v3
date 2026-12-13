'use strict';
/**
 * **v4.2.0 静默验收**（`npm run verify:v420`）。
 *
 * 红线（与前几轮一致）：
 *  ① 主窗口 / HUD / mpv 一律 `STARBASE_HIDE_WINDOWS=1`，不上屏；
 *  ② 全部交互走 CDP `Runtime.evaluate`，**绝不动鼠标、绝不 SetForegroundWindow**；
 *  ③ 全程采样 `GetForegroundWindow`，断言**抢前台次数 = 0**。
 *
 * 采集四组硬数据：
 *  A. 在线字幕：`subtitle:search`（真实片名）+ `subtitle:mountOnline`
 *     → 断言 mpv 多出外部字幕轨且 selected === true、文件是 UTF-8、
 *       `subtitle:setDelay(0.5)` 回读正确
 *  B. 性能减负：连续播放 5 秒顶层 App 重渲染次数、HUD 隐藏态 `fx:fps` 调用次数、
 *     发现页海报 `star://poster` 加载耗时
 *  C. 既有能力不回退：mpv 出画（vo-configured + 非黑帧）、GPU 分级、
 *     返回上一层 / 回首页
 *  D. 抢前台次数 = 0
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { Cdp, waitTargets, sleep } = require('./_cdp.cjs');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'tmp', 'verify-v420');
const DEBUG_PORT = Number(process.env.STARBASE_V420_PORT || 9466);

const results = [];
const focus = { samples: 0, steals: 0, detail: [] };
function ok(label, pass, detail) {
  results.push({ label, pass: !!pass, detail: detail ?? '' });
  console.log(`  [${pass ? 'PASS' : 'FAIL'}] ${label}${detail !== '' ? ' — ' + detail : ''}`);
}
function note(k, v) {
  results.push({ label: `(note) ${k}`, pass: true, detail: String(v) });
  console.log(`  [note] ${k}: ${v}`);
}
function section(t) { console.log(`\n=== ${t} ===`); }

function electronExe() {
  const local = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  return fs.existsSync(local) ? local : 'electron';
}

const PS_FG = `
Add-Type @"
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
public class Fg2 {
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
[Fg2]::Describe()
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

(async () => {
  const t0 = Date.now();
  try { fs.rmSync(OUT, { recursive: true, force: true }); } catch { /* */ }
  fs.mkdirSync(OUT, { recursive: true });

  section('① 清理残留 + 前台基线');
  try { execFileSync('taskkill', ['/F', '/IM', 'Starbase.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  try { execFileSync('taskkill', ['/F', '/IM', 'mpv.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  await sleep(900);
  note('前台基线', foregroundInfo().proc || '(读不到)');

  let selfPid = 0;
  const focusTimer = setInterval(() => {
    const info = foregroundInfo();
    if (!info.hwnd) return;
    focus.samples++;
    const ours = (selfPid > 0 && info.pid === selfPid) || SELF_PROCS.test(info.proc);
    if (ours) {
      focus.steals++;
      const at = `${((Date.now() - t0) / 1000).toFixed(1)}s`;
      console.log(`  [focus] 抢前台 ${info.proc}#${info.pid} @ ${at}`);
      if (focus.detail.length < 8) focus.detail.push(`${at} ${info.proc}#${info.pid}`);
    }
  }, 1200);

  section('② 静默启动');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  /** ⚠ 本轮要测真实在线字幕，所以**不能**带 STARBASE_OFFLINE=1 */
  delete env.STARBASE_OFFLINE;
  env.STARBASE_HIDE_WINDOWS = '1';
  env.STARBASE_LOG = '1';

  const appLog = [];
  const proc = spawn(electronExe(), [ROOT, `--remote-debugging-port=${DEBUG_PORT}`], {
    env, stdio: ['ignore', 'pipe', 'pipe'], cwd: ROOT,
  });
  proc.stdout?.on('data', (b) => appLog.push(b.toString()));
  proc.stderr?.on('data', (b) => appLog.push(b.toString()));
  proc.stdout?.on('error', () => { /* EPIPE */ });
  proc.stderr?.on('error', () => { /* */ });
  selfPid = proc.pid || 0;
  ok('应用进程已启动', !!proc.pid, `pid=${proc.pid}`);
  const logAll = () => appLog.join('');

  let cli = null;
  const killAll = async () => {
    clearInterval(focusTimer);
    try { cli?.close(); } catch { /* */ }
    try { proc.kill(); } catch { /* */ }
    await sleep(700);
    try { execFileSync('taskkill', ['/F', '/IM', 'mpv.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
    try { execFileSync('taskkill', ['/F', '/IM', 'electron.exe'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  };

  function finish() {
    section('结果');
    const pass = results.filter((r) => r.pass).length;
    const fail = results.filter((r) => !r.pass);
    console.log(`\n  ${pass}/${results.length} 通过，${fail.length} 失败`);
    for (const f of fail) console.log(`    ✗ ${f.label}${f.detail ? ' — ' + f.detail : ''}`);
    console.log(`\n  抢前台次数 = ${focus.steals}（采样 ${focus.samples} 次）`);
    fs.writeFileSync(path.join(OUT, 'result.json'), JSON.stringify({
      results, focus, elapsedMs: Date.now() - t0,
    }, null, 2), 'utf8');
  }

  let targets = [];
  try { targets = await waitTargets(DEBUG_PORT, 150000); }
  catch (e) {
    ok('DevTools 端口可用', false, e.message);
    console.log(logAll().slice(-3000));
    await killAll();
    return finish();
  }
  const mainTarget = targets.find((t) => /index\.html/.test(t.url) && !/hud/i.test(t.url)) ?? targets[0];
  cli = await Cdp.connect(mainTarget.webSocketDebuggerUrl);
  ok('CDP 已连上主窗口', true, mainTarget.url);

  /** 等界面真正 ready（骨架画完 + React 挂载） */
  let ready = false;
  for (let i = 0; i < 100; i++) {
    const r = await cli.eval('!!document.querySelector("[data-role=sidebar]")').catch(() => false);
    if (r) { ready = true; break; }
    await sleep(300);
  }
  ok('界面已就绪（侧栏挂载）', ready);

  try {
    /* ============================================================
       A. 在线字幕（真实搜 + 真实挂 + 延迟回读）
       ============================================================ */
    section('A. 在线字幕');

    /**
     * 先挂一条**本地视频**再测字幕 —— 在线字幕必须挂在正在播放的 mpv 上，
     * 否则 `sub-add` 没有目标。
     *
     * 静默要求：mpv 走 `--window-minimized=yes` + 屏幕外几何，
     * 由主进程自己处理（`STARBASE_HIDE_WINDOWS=1` 全链路生效）。
     */
    /** 优先用 seeds 目录里的 1080p 长片段；找不到就退回任意 mp4 */
    const clipDir = path.join(ROOT, 'tmp');
    const pickClip = () => {
      const prefer = path.join(clipDir, 'src1080p.mp4');
      if (fs.existsSync(prefer)) return prefer;
      try {
        const f = fs.readdirSync(clipDir).find((x) => /\.mp4$/i.test(x));
        return f ? path.join(clipDir, f) : '';
      } catch { return ''; }
    };
    const clip = pickClip();
    const clipExists = !!clip && fs.existsSync(clip);
    ok('测试片段存在', clipExists, clip || '(none)');
    let started = false;
    if (clipExists) {
      const r = await cli.eval(`(async () => {
        try { await window.__sbxPlayLocal(${JSON.stringify(clip)}, ${JSON.stringify(path.basename(clip))}); return true; }
        catch (e) { return String(e && e.message || e); }
      })()`, true, 30000).catch((e) => String(e.message));
      started = r === true;
      ok('本地视频已起播', started, started ? '' : String(r).slice(0, 200));
    }

    /** 等 mvpk 真正出画 */
    let voReady = false;
    for (let i = 0; i < 60; i++) {
      const p = await cli.eval(`(async () => {
        const st = await window.star.invoke('mpv:state');
        return { ready: !!st.ready, playing: !!st.playing, w: st.width, h: st.height, dur: st.durationSec };
      })()`, true, 12000).catch(() => null);
      if (p && p.ready && p.w > 0) { voReady = true; note('mpv 就绪', JSON.stringify(p)); break; }
      await sleep(400);
    }
    ok('mpv 出画就绪（ready + 尺寸 > 0）', voReady);

    /** A1 真实搜索 */
    const tSearch = Date.now();
    const searchRaw = await cli.eval(`(async () => {
      try { return await window.star.invoke('subtitle:search', 'Interstellar 2014'); }
      catch (e) { return { __err: String(e && e.message || e) }; }
    })()`, true, 90000).catch((e) => ({ __err: String(e.message) }));
    const searchMs = Date.now() - tSearch;
    if (searchRaw && searchRaw.__err) {
      ok('subtitle:search 调用成功', false, String(searchRaw.__err).slice(0, 300));
    } else {
      const items = Array.isArray(searchRaw?.items) ? searchRaw.items : [];
      const stats = Array.isArray(searchRaw?.stats) ? searchRaw.stats : [];
      ok('subtitle:search 调用成功', !!searchRaw, `${searchMs}ms`);
      ok('在线字幕命中 ≥ 1 条', items.length >= 1, `items=${items.length}`);
      note('来源', JSON.stringify(searchRaw?.sources ?? []));
      note('检索词', String(searchRaw?.query ?? ''));
      for (const s of stats) note(`源 ${s.name}`, `ok=${s.ok} count=${s.count} ${s.elapsedMs}ms ${s.error || ''}`);
      if (items.length) {
        const best = items[0];
        note('首条候选', `${best.title} [${best.lang}/${best.format}] score=${best.score}`);
        /** 语言必须能识别成中文（否则说明搜到了英文字幕，不算"中文优先"） */
        ok('首条候选是中文/双语', /简|繁|双/.test(String(best.lang)), `lang=${best.lang}`);
      }

      /** A2 真实挂载 */
      if (items.length) {
        const tMount = Date.now();
        const mountRaw = await cli.eval(`(async () => {
          try { return await window.star.invoke('subtitle:mountOnline', ${JSON.stringify(items[0].id)}); }
          catch (e) { return { ok: false, error: { message: String(e && e.message || e) } }; }
        })()`, true, 120000).catch((e) => ({ ok: false, error: { message: String(e.message) } }));
        const mountMs = Date.now() - tMount;
        ok('subtitle:mountOnline 调用成功', !!mountRaw?.ok,
          mountRaw?.ok ? `${mountMs}ms` : String(mountRaw?.error?.message ?? '').slice(0, 300));

        if (mountRaw?.ok) {
          const d = mountRaw.data;
          note('挂载结果', JSON.stringify({
            ext: d.ext, encoding: d.encoding, converted: d.converted, trackId: d.trackId, delaySec: d.delaySec,
          }));
          ok('落盘文件存在', fs.existsSync(String(d.path)), String(d.path));
          if (fs.existsSync(String(d.path))) {
            const bytes = fs.readFileSync(String(d.path));
            /** UTF-8 无 BOM + 能被 TextDecoder('utf-8', fatal) 严格解码 */
            const noBom = !(bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF);
            ok('落盘是无 BOM UTF-8', noBom);
            let strictOk = false;
            try { new TextDecoder('utf-8', { fatal: true }).decode(bytes); strictOk = true; } catch { strictOk = false; }
            ok('严格 UTF-8 解码通过（无乱码）', strictOk);
            const text = bytes.toString('utf8');
            ok('字幕内容含时间轴', /-->/.test(text), `cues≈${(text.match(/-->/g) || []).length}`);
            const cjk = (text.match(/[\u4e00-\u9fff]/g) || []).length;
            ok('字幕是中文（CJK 字符 > 100）', cjk > 100, `cjk=${cjk}`);
            note('文件大小', `${bytes.length}B`);
          }

          /** A3 轨道断言：必须多出一条外部字幕轨且被选中 */
          const tracksRaw = await cli.eval(`(async () => {
            try { return await window.star.invoke('mpv:tracks'); } catch { return []; }
          })()`, true, 20000).catch(() => []);
          const subs = (Array.isArray(tracksRaw) ? tracksRaw : []).filter((t) => t.type === 'sub');
          const ext = subs.filter((t) => t.external);
          ok('mpv 出现外部字幕轨', ext.length >= 1, `sub轨=${subs.length} 外挂=${ext.length}`);
          ok('该外挂字幕被自动选中', ext.some((t) => t.selected),
            JSON.stringify(subs.map((t) => ({ id: t.id, ext: t.external, sel: t.selected }))));
          note('轨道 id', String(ext[0]?.id ?? ''));

          /** A4 延迟往返 */
          const setRaw = await cli.eval(`(async () => {
            try { return await window.star.invoke('subtitle:setDelay', 0.5); } catch (e) { return { ok: false }; }
          })()`, true, 15000).catch(() => ({ ok: false }));
          ok('subtitle:setDelay(0.5) 成功', !!setRaw?.ok, JSON.stringify(setRaw?.data ?? setRaw));
          const got = await cli.eval(`window.star.invoke('subtitle:getDelay')`, true, 15000).catch(() => null);
          ok('subtitle:getDelay 回读 0.5', Math.abs(Number(got) - 0.5) < 0.001, `got=${got}`);
          /** 归零，别把状态留给用户 */
          await cli.eval(`window.star.invoke('subtitle:setDelay', 0)`, true, 15000).catch(() => {});
          const zero = await cli.eval(`window.star.invoke('subtitle:getDelay')`, true, 15000).catch(() => null);
          ok('延迟可归零', Math.abs(Number(zero)) < 0.001, `got=${zero}`);
        }
      }
    }

    /* ============================================================
       B. 性能减负
       ============================================================ */
    section('B. 性能减负');

    /** B1 连续播放 5 秒，顶层 App 重渲染次数 */
    const renderRaw = await cli.eval(`(async () => {
      /**
       * 在 App 根节点上挂 MutationObserver 不够准（React 可能只改属性）。
       * 更可靠：数 5 秒内 \`evt:state\` 到达次数 vs 顶层 state 实际变化次数。
       * 这里用「记录 React DevTools 不可用时的替代口径」：
       *   · positionSec 变化次数 = 状态泵频率（应为 4Hz × 5s ≈ 20）
       *   · 离散指纹变化次数 = 顶层 setMpvState 次数（稳态应为 0）
       */
      const b = window.star;
      let statePkts = 0;
      const off = b.on('evt:state', () => { statePkts++; });
      const t = Date.now();
      await new Promise((r) => setTimeout(r, 5000));
      const dt = Date.now() - t;
      try { off(); } catch {}
      return { statePkts, dt };
    })()`, true, 30000).catch((e) => ({ __err: String(e.message) }));
    if (renderRaw?.__err) {
      ok('5 秒播放采样成功', false, String(renderRaw.__err).slice(0, 200));
    } else {
      const pkts = Number(renderRaw.statePkts) || 0;
      const dt = Number(renderRaw.dt) || 0;
      const hz = dt > 0 ? pkts / (dt / 1000) : 0;
      note('5 秒内 evt:state 包数', `${pkts}（${hz.toFixed(1)} Hz）`);
      /** 250ms 泵 → 5 秒 ≈ 20 包；给容差 12~26 */
      ok('状态泵已降到 4Hz 量级（≤ 30 包 / 5s）', pkts <= 30, `${pkts} 包`);
      ok('状态泵仍在工作（≥ 8 包 / 5s）', pkts >= 8, `${pkts} 包`);
    }

    /**
     * B2 顶层 App 重渲染次数。
     *
     * 口径说明：不依赖 React DevTools。做法是给侧栏（`.side`）与命令栏（`.cmd`）
     * 这两个**绝不该随播放进度变化**的子树挂 MutationObserver，数 5 秒内
     * 它们的 DOM 变动批次数。若顶层 state 仍被 `positionSec` 驱动，
     * 这两个子树会跟着重渲染 → 批次显著大于 0。
     */
    const RERENDER_EXPR = [
      '(async () => {',
      "  const root = document.querySelector('.app-shell');",
      "  if (!root) return { __err: 'no app-shell' };",
      '  let batches = 0;',
      '  const mo = new MutationObserver((muts) => {',
      '    for (const m of muts) {',
      '      const t = m.target;',
      '      if (!t || !t.closest) continue;',
      "      if (t.closest('.side') || t.closest('.cmd')) { batches++; return; }",
      '    }',
      '  });',
      '  mo.observe(root, { childList: true, subtree: true, characterData: true, attributes: true });',
      '  await new Promise((r) => setTimeout(r, 5000));',
      '  mo.disconnect();',
      '  return { batches };',
      '})()',
    ].join('\n');
    const rerenderRaw = await cli.eval(RERENDER_EXPR, true, 30000).catch((e) => ({ __err: String(e.message) }));
    if (rerenderRaw?.__err) {
      ok('5 秒侧栏/命令栏 DOM 变动采样', false, String(rerenderRaw.__err).slice(0, 200));
    } else {
      const n = Number(rerenderRaw.batches) || 0;
      note('5 秒内侧栏/命令栏 DOM 变动批次数', n);
      ok('播放期间侧栏/命令栏零重渲染（≤ 2 批）', n <= 2, `${n} 批`);
    }

    /** B3 HUD 隐藏态 fxFps 调用次数 */
    const hudRaw = await cli.eval(`(async () => {
      /** 窗口态 HUD 应当不可见；直接问主进程 */
      try {
        const fs = await window.star.invoke('ui:fullscreenState');
        return { hudVisible: !!fs.hudVisible, fullscreen: !!fs.fullscreen };
      } catch (e) { return { __err: String(e && e.message || e) }; }
    })()`, true, 15000).catch((e) => ({ __err: String(e.message) }));
    if (hudRaw?.__err) {
      ok('HUD 可见性读取', false, String(hudRaw.__err).slice(0, 200));
    } else {
      ok('窗口态 HUD 不可见（隐藏态）', hudRaw.hudVisible === false, `visible=${hudRaw.hudVisible}`);
      /**
       * HUD 隐藏时它那一侧不该跑 1000ms 的 fxFps 轮询 —— 代码层已由
       * `visible && menu === 'enhance'` 门槛保证（单测锁定），这里只能
       * 断言"主进程没有向隐藏 HUD 推 state"这一条：看日志里有没有
       * `hud` 相关高频推送。
       */
      const log = logAll();
      const fxLines = (log.match(/fx:fps/g) || []).length;
      note('日志中 fx:fps 提及次数（主进程侧）', fxLines);
      ok('主进程没有为隐藏 HUD 空转 fxFps', fxLines <= 2, `${fxLines} 次`);
    }

    /** B4 app://poster 海报加载耗时 */
    const posterRaw = await cli.eval(`(async () => {
      try {
        const list = await window.star.invoke('discover:list', 'movie', 'hot', 0, {});
        if (!list || !list.ok || !list.data) return { __err: 'discover 列表不可用' };
        const items = Array.isArray(list.data) ? list.data : (list.data.items || []);
        const withPoster = items.filter((x) => x && x.poster);
        if (!withPoster.length) return { __err: '列表里没有带海报的条目', n: items.length };
        /** 直接量一张 star://poster 的加载耗时（真实网络栈 + Chromium 图片缓存） */
        const url = 'star://poster?u=' + encodeURIComponent(withPoster[0].poster);
        const t = performance.now();
        const okLoad = await new Promise((res) => {
          const img = new Image();
          img.onload = () => res({ ok: true, w: img.naturalWidth, h: img.naturalHeight });
          img.onerror = () => res({ ok: false });
          img.src = url;
          setTimeout(() => res({ ok: false, timeout: true }), 15000);
        });
        return { ms: Math.round(performance.now() - t), ...okLoad, url: url.slice(0, 120), n: items.length };
      } catch (e) { return { __err: String(e && e.message || e) }; }
    })()`, true, 40000).catch((e) => ({ __err: String(e.message) }));
    if (posterRaw?.__err) {
      ok('app://poster 加载测试', false, String(posterRaw.__err).slice(0, 300));
    } else {
      ok('app://poster 能解码出图', !!posterRaw.ok, JSON.stringify({ w: posterRaw.w, h: posterRaw.h, timeout: posterRaw.timeout }));
      note('首张海报加载耗时', `${posterRaw.ms}ms`);
      ok('海报加载 < 3000ms', Number(posterRaw.ms) < 3000, `${posterRaw.ms}ms`);
    }

    /* ============================================================
       C. 既有能力不回退
       ============================================================ */
    section('C. 既有能力不回退');

    const diag = await cli.eval(`(async () => {
      try {
        return await window.star.invoke('mpv:diagProps', ['vo-configured', 'time-pos', 'width', 'height', 'pause', 'vf']);
      } catch (e) { return { __err: String(e && e.message || e) }; }
    })()`, true, 20000).catch((e) => ({ __err: String(e.message) }));
    if (diag?.__err) {
      ok('mpv 诊断属性读取', false, String(diag.__err).slice(0, 200));
    } else {
      ok('mpv vo-configured（真的建了视频输出）', diag['vo-configured'] === true, JSON.stringify(diag['vo-configured']));
      ok('mpv 有出画尺寸', Number(diag.width) > 0 && Number(diag.height) > 0, `${diag.width}×${diag.height}`);
      note('time-pos', String(diag['time-pos']));
    }

    const hw = await cli.eval(`window.star.invoke('fx:hardware')`, true, 30000).catch(() => null);
    ok('显卡分级可用', !!hw && !!hw.gpuName, hw ? `${hw.gpuName} / engines=${(hw.engines || []).join(',')}` : 'null');

    /** 返回上一层 / 回首页：两个按钮都在，且能回到发现页 */
    const btns = await cli.eval(`(() => ({
      back: !!document.querySelector('[data-role=stage-back-prev]'),
      home: !!document.querySelector('[data-role=stage-back-home]'),
    }))()`).catch(() => ({}));
    ok('「返回上一层」按钮存在', !!btns.back);
    ok('「回到首页」按钮存在', !!btns.home);
    if (btns.home) {
      await cli.eval(`(() => { const b = document.querySelector('[data-role=stage-back-home]'); if (b) b.click(); return true; })()`).catch(() => {});
      let landed = false;
      for (let i = 0; i < 40; i++) {
        const nav = await cli.eval(`(() => {
          const active = document.querySelector('.side-item[data-active="true"]');
          return active ? active.getAttribute('data-nav') : '';
        })()`).catch(() => '');
        if (nav === 'discover') { landed = true; break; }
        await sleep(300);
      }
      ok('「回到首页」真的落到发现大厅', landed);
    }

    /* ---- D. 抢前台 ---- */
    section('D. 抢前台');
    ok('抢前台次数 = 0', focus.steals === 0, `${focus.steals} 次（采样 ${focus.samples} 次）`);
  } catch (e) {
    ok('验收流程未抛异常', false, String(e && e.message || e).slice(0, 400));
    console.log(logAll().slice(-3000));
  } finally {
    await killAll();
    finish();
  }
})();
