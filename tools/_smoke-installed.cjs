'use strict';
/**
 * **安装目录静默冒烟**（v4.1.0 发布后校验）。
 *
 *   node tools\_smoke-installed.cjs
 *
 * 审的是**覆盖安装后的实物**：`%LOCALAPPDATA%\Programs\starbase-v3\Starbase.exe`。
 * 全程 `STARBASE_HIDE_WINDOWS=1` + CDP：不 show、不抢焦点、不动鼠标。
 *
 * 只验四件事：
 *   ① `FileVersion = 4.1.0`
 *   ② 主窗口渲染进程起来、`app/version` 报 4.1.0
 *   ③ 首屏 DOM 有内容（不是白屏）
 *   ④ 退出后 Starbase / mpv 零残留，抢前台 = 0
 */
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const { spawn, execFileSync, spawnSync } = require('node:child_process');
const { Cdp } = require('./_cdp.cjs');

const INSTALL = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'starbase-v3');
const EXE = path.join(INSTALL, 'Starbase.exe');
const PORT = 9577;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const getJson = (u) => new Promise((res, rej) => {
  const r = http.get(u, (s) => { let b = ''; s.setEncoding('utf8'); s.on('data', (c) => b += c); s.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); });
  r.on('error', rej); r.setTimeout(3000, () => r.destroy(new Error('t')));
});
const killAll = () => { for (const i of ['Starbase.exe', 'mpv.exe', 'electron.exe']) { try { spawnSync('taskkill', ['/F', '/IM', i], { stdio: 'ignore', windowsHide: true }); } catch { /* */ } } };
const count = (img) => {
  try {
    const out = execFileSync('tasklist', ['/nh', '/fi', `imagename eq ${img}`], { encoding: 'utf8', windowsHide: true });
    return out.split(/\r?\n/).filter((l) => l.toLowerCase().includes(img.toLowerCase())).length;
  } catch { return -1; }
};
function fgPid() {
  try {
    const ps = spawnSync('powershell', ['-NoProfile', '-Command',
      "Add-Type -Namespace W -Name U -MemberDefinition '[DllImport(\"user32.dll\")] public static extern System.IntPtr GetForegroundWindow(); [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(System.IntPtr h, out uint p);'; [uint32]$p=0; [void][W.U]::GetWindowThreadProcessId([W.U]::GetForegroundWindow(),[ref]$p); $p"],
      { encoding: 'utf8', windowsHide: true, timeout: 8000 });
    return Number(String(ps.stdout || '').trim()) || -1;
  } catch { return -1; }
}

const results = [];
const ok = (label, pass, detail = '') => {
  results.push({ label, pass, detail });
  console.log(`  [${pass ? 'PASS' : 'FAIL'}] ${label}${detail ? ' -- ' + detail : ''}`);
};

(async () => {
  if (!fs.existsSync(EXE)) { console.log('缺安装目录 ' + EXE); process.exit(1); }

  /**
   * **期望版本号从 package.json 读**（而不是写死在脚本里）。
   *
   * 写死的话每次发版都要改这个文件：忘了改就是两条假红（明明装对了），
   * 而且会让人误以为"覆盖安装没生效"。
   */
  const WANT = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).version;
  const st = execFileSync('powershell', ['-NoProfile', '-Command',
    `(Get-Item '${EXE.replace(/'/g, "''")}').VersionInfo.FileVersion`], { encoding: 'utf8', windowsHide: true }).trim();
  ok(`安装目录 FileVersion = ${WANT}`, st === WANT, st);

  killAll(); await sleep(600);
  const baseFg = fgPid();
  const proc = spawn(EXE, [`--remote-debugging-port=${PORT}`], {
    env: { ...process.env, STARBASE_HIDE_WINDOWS: '1' }, cwd: INSTALL, stdio: 'ignore', windowsHide: true,
  });
  proc.on('error', () => { /* */ });

  let main = null;
  for (let i = 0; i < 200 && !main; i++) {
    try { const l = await getJson(`http://127.0.0.1:${PORT}/json/list`); main = l.find((x) => /app\/index\.html/.test(x.url)); } catch { /* */ }
    if (!main) await sleep(200);
  }
  ok('主窗口渲染进程已起来', !!main, main ? main.url : '连不上 CDP');

  if (main) {
    const cli = await Cdp.connect(main.webSocketDebuggerUrl);
    let bridged = false;
    for (let i = 0; i < 80; i++) {
      bridged = await cli.eval('typeof window.star !== "undefined" && !!window.star.invoke').catch(() => false);
      if (bridged) break;
      await sleep(250);
    }
    ok('contextBridge 已就绪', bridged);

    const ver = await cli.eval("window.star.invoke('app:info')", true, 15000).catch(() => null);
    const verText = typeof ver === 'string' ? ver : (ver && (ver.version || (ver.data && ver.data.version)));
    ok(`app:info 报 ${WANT}`, String(verText || '').startsWith(WANT), String(verText || ''));

    /**
     * 首屏判定要**等骨架撤掉**：`STARBASE_HIDE_WINDOWS=1` 下窗口从不 show，
     * 但 React 首帧画完会撤 `#boot-splash` 并发 `ui:ready`。
     * 直接读会读到骨架本身（20 个节点 + 纯白底），判成白屏是假红。
     */
    let dom = null;
    for (let i = 0; i < 100; i++) {
      dom = await cli.eval(`(() => {
        const s = document.getElementById('boot-splash');
        return {
          nodes: document.querySelectorAll('*').length,
          splash: s ? (s.dataset.gone === 'true' ? 'gone' : 'visible') : 'removed',
          navText: (document.querySelector('[data-role="nav"]') || {}).innerText || '',
          bodyText: (document.body.innerText || '').trim().slice(0, 60),
          htmlBg: getComputedStyle(document.documentElement).backgroundColor,
        };
      })()`, true, 12000).catch(() => null);
      if (dom && dom.splash !== 'visible' && dom.nodes > 150) break;
      await sleep(200);
    }
    ok('首屏骨架已撤且大厅有内容（不是白屏）',
      !!dom && dom.splash !== 'visible' && dom.nodes > 150 && dom.bodyText.length > 0,
      dom ? `nodes=${dom.nodes} splash=${dom.splash} bg=${dom.htmlBg} text="${dom.bodyText}"` : '读不到 DOM');

    await cli.eval("window.star.invoke('app:quit')", true, 15000).catch(() => null);
    try { cli.close(); } catch { /* */ }
  }

  await sleep(2500);
  const leftStarbase = count('Starbase.exe');
  const leftMpv = count('mpv.exe');
  ok('退出后 Starbase.exe 归零', leftStarbase === 0, `${leftStarbase} 个`);
  ok('退出后 mpv.exe 归零', leftMpv === 0, `${leftMpv} 个`);
  ok('抢前台次数 = 0', fgPid() === baseFg, `基线 ${baseFg}`);

  killAll();
  const fails = results.filter((r) => !r.pass);
  console.log(`\n${results.length - fails.length}/${results.length} 通过`);
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.log('FATAL ' + (e && e.stack ? e.stack : e)); killAll(); process.exit(1); });
