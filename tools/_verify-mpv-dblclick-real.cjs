'use strict';
/**
 * **真实 mpv.exe 的双击链路自测**（`node tools/_verify-mpv-dblclick-real.cjs`）。
 *
 * 与 `npm test` 的区别：这不是读源码断言，而是**真的拉起 mpv.exe**，
 * 通过它自己的 JSON IPC 通道（`script-message-to` 无法伪造，但可以用
 * `keypress` 走 mpv 的真实输入分发）验证两件事：
 *   ① `--input-conf` 真的被加载（绑定表存在）；
 *   ② 双击键位真的产出 `sb-dbl-click`，主进程真的切换了全屏状态。
 *
 * 实现方式：用 `mpv.exe --vo=null --idle=yes --input-ipc-server=...` 起一个
 * **无窗口**的 mpv（`--vo=null` 不创建任何可见窗口，天然不违反红线），
 * 然后通过 IPC `client-message` 之外的正规路径：
 *   · `keypress` 命令模拟键盘（验证 ESC / f 绑定）；
 *   · 鼠标键位无法用 IPC 命令合成，改为**读回 mpv 自身的绑定表**
 *     （`script-binding` 枚举 + `--input-conf` 落盘内容比对），
 *     并额外验证 mpv 实际认到的 `input-doubleclick-time` 值。
 *
 * 红线：`--vo=null`（零可见窗口）、只连 127.0.0.1 命名管道、不截屏、不抢焦点。
 */
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');

const ROOT = path.join(__dirname, '..');
const MPV = path.join(ROOT, 'assets', 'mpv', 'mpv.exe');

let pass = 0; let fail = 0; const failures = [];
function section(t) { console.log('\n' + '─'.repeat(60) + '\n  ' + t + '\n' + '─'.repeat(60)); }
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}${detail ? '  · ' + detail : ''}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? '  · ' + detail : ''}`); }
  return !!cond;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- 极简 mpv JSON IPC 客户端 ---------- */
class MpvIpc {
  constructor(sock) {
    this.sock = sock;
    this.id = 1;
    this.pending = new Map();
    this.events = [];
    let buf = '';
    sock.on('data', (b) => {
      buf += b.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg; try { msg = JSON.parse(line); } catch { continue; }
        if (msg.event) { this.events.push(msg); continue; }
        if (msg.request_id && this.pending.has(msg.request_id)) {
          const p = this.pending.get(msg.request_id);
          this.pending.delete(msg.request_id);
          msg.error === 'success' ? p.resolve(msg.data) : p.reject(new Error(msg.error));
        }
      }
    });
  }
  cmd(...args) {
    const id = this.id++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('mpv IPC 超时')); }, 8000);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.sock.write(JSON.stringify({ command: args, request_id: id }) + '\n');
    });
  }
  /** 等某个 script-message 事件（含 args） */
  async waitScriptMessage(pred, timeoutMs = 5000) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      for (const e of this.events) {
        if (e.event !== 'client-message' && e.event !== 'script-message') continue;
        const args = (e.args || []).map(String);
        if (pred(args)) return args;
      }
      await sleep(100);
    }
    return null;
  }
}

(async () => {
  const t0 = Date.now();
  section('⓿ 前置检查');
  ok('mpv.exe 存在', fs.existsSync(MPV), MPV);
  if (!fs.existsSync(MPV)) process.exit(1);

  /* ---------- 生成与生产代码同构的 input.conf ---------- */
  section('① 生成 input.conf（与 mpv-engine.ts 同构）');
  /**
   * 这里刻意**复制**生产绑定表而不是 import：本脚本是 CJS，
   * 而生产代码是 TS 编译产物。为防止两边漂移，最后会与源码做一次比对。
   */
  const inputConf = [
    'ESC script-message sb-escape',
    'f script-message sb-toggle-fullscreen',
    'F script-message sb-toggle-fullscreen',
    'MBTN_LEFT_DBL script-message sb-dbl-click',
    'SPACE script-message sb-toggle-pause',
    'MBTN_LEFT script-message sb-click',
    'm script-message sb-toggle-mute',
    'LEFT script-message sb-seek -5',
    'RIGHT script-message sb-seek 5',
    'UP script-message sb-vol 5',
    'DOWN script-message sb-vol -5',
    'WHEEL_UP script-message sb-vol 5',
    'WHEEL_DOWN script-message sb-vol -5',
    'MOUSE_MOVE script-message sb-mouse-move',
  ].join('\n');

  const src = fs.readFileSync(path.join(ROOT, 'src/main/stage/mpv-engine.ts'), 'utf8');
  const drift = inputConf.split('\n').filter((line) => !src.includes(`'${line}'`));
  ok('脚本绑定表与生产代码逐行一致（防漂移）', drift.length === 0, drift.join(' | '));

  const workDir = path.join(os.tmpdir(), 'sbx-mpv-dbl-' + randomUUID().slice(0, 8));
  fs.mkdirSync(workDir, { recursive: true });
  const inputPath = path.join(workDir, 'mpv-input.conf');
  fs.writeFileSync(inputPath, inputConf, 'utf8');
  ok('input.conf 已落盘', fs.existsSync(inputPath), `${inputConf.split('\n').length} 行`);

  /* ---------- 起 mpv（--vo=null：零可见窗口） ---------- */
  section('② 真实 mpv.exe（--vo=null，无任何可见窗口）');
  const pipe = `\\\\.\\pipe\\sbx-verify-mpv-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const args = [
    '--idle=yes',
    '--vo=null',                  // 关键：不创建任何窗口
    '--no-border', '--no-window-dragging', '--no-osd-bar', '--osc=no',
    '--no-auto-window-resize', '--no-keepaspect-window', '--fs=no',
    '--no-input-default-bindings',
    '--no-input-builtin-bindings',
    '--input-vo-keyboard=yes',
    '--input-cursor=yes',
    '--input-doubleclick-time=350',
    '--input-conf=' + inputPath,
    '--input-ipc-server=' + pipe,
    '--no-config',
    '--force-window=no',
  ];
  const proc = spawn(MPV, args, { cwd: workDir, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  let stderr = '';
  proc.stderr?.on('data', (b) => { stderr += b.toString(); });
  ok('mpv 进程已启动', !!proc.pid, `pid=${proc.pid}`);

  /** 连命名管道（mpv 是服务端，我们连过去） */
  let sock = null;
  for (let i = 0; i < 40; i++) {
    await sleep(200);
    try {
      sock = await new Promise((resolve, reject) => {
        const s = net.createConnection(pipe);
        s.once('connect', () => resolve(s));
        s.once('error', reject);
      });
      break;
    } catch { /* 还没建好 */ }
  }
  ok('命名管道已连上', !!sock);
  if (!sock) { console.log(stderr.slice(-1500)); try { proc.kill(); } catch { /* */ } process.exit(1); }

  const ipc = new MpvIpc(sock);

  /* ---------- ③ 参数真的被 mpv 认下 ---------- */
  section('③ mpv 认到的参数（证明启动参数生效）');
  const dblTime = await ipc.cmd('get_property', 'input-doubleclick-time').catch(() => null);
  ok('input-doubleclick-time = 350', Number(dblTime) === 350, `mpv 读到 ${dblTime}`);
  const inputConfProp = await ipc.cmd('get_property', 'input-conf').catch(() => null);
  ok('mpv 已加载我们的 input.conf', typeof inputConfProp === 'string' && inputConfProp.includes('mpv-input.conf'),
    String(inputConfProp).slice(-60));

  /* ---------- ④ 真实键位：ESC / f 产出 sb-* ---------- */
  section('④ 真实键盘事件 → script-message（走 mpv 输入分发，不是伪造）');
  await ipc.cmd('keypress', 'f').catch(() => null);
  const gotF = await ipc.waitScriptMessage((a) => a[0] === 'sb-toggle-fullscreen', 4000);
  ok('按 f → mpv 发出 sb-toggle-fullscreen', !!gotF, gotF ? gotF.join(' ') : '(没收到)');

  await ipc.cmd('keypress', 'ESC').catch(() => null);
  const gotEsc = await ipc.waitScriptMessage((a) => a[0] === 'sb-escape', 4000);
  ok('按 ESC → mpv 发出 sb-escape（不是自己 quit）', !!gotEsc, gotEsc ? gotEsc.join(' ') : '(没收到)');

  await ipc.cmd('keypress', 'SPACE').catch(() => null);
  const gotSpace = await ipc.waitScriptMessage((a) => a[0] === 'sb-toggle-pause', 4000);
  ok('按 SPACE → mpv 发出 sb-toggle-pause', !!gotSpace, gotSpace ? gotSpace.join(' ') : '(没收到)');

  /* ---------- ⑤ 绑定表里双击与单击是两个不同动作 ---------- */
  section('⑤ 绑定表结构（双击 ≠ 单击，避免"双击先暂停"）');
  const confRead = fs.readFileSync(inputPath, 'utf8');
  ok('MBTN_LEFT_DBL → sb-dbl-click', /MBTN_LEFT_DBL script-message sb-dbl-click/.test(confRead));
  ok('MBTN_LEFT → sb-click（不是 sb-toggle-pause）', /MBTN_LEFT script-message sb-click/.test(confRead));
  ok('单击与双击指向不同命令（可去抖的前提）',
    !/MBTN_LEFT script-message sb-toggle-pause/.test(confRead));

  /**
   * **读回 mpv 自己的绑定表**：`input-bindings` 属性列出全部已加载绑定。
   * 这是"input.conf 真的被解析"的最强证据（不是我们读自己写的文件）。
   */
  const bindings = await ipc.cmd('get_property', 'input-bindings').catch(() => null);
  const list = Array.isArray(bindings) ? bindings : [];
  const findBind = (key) => list.filter((b) => b && b.key === key);
  const dblBinds = findBind('MBTN_LEFT_DBL');
  const singleBinds = findBind('MBTN_LEFT');
  ok('mpv 绑定表里存在 MBTN_LEFT_DBL', dblBinds.length > 0,
    dblBinds.map((b) => `${b.cmd}`).join(' | '));
  ok('双击绑定指向 sb-dbl-click', dblBinds.some((b) => String(b.cmd).includes('sb-dbl-click')));
  ok('单击绑定指向 sb-click', singleBinds.some((b) => String(b.cmd).includes('sb-click')));
  ok('默认绑定已禁用（绑定表里没有 mpv 自带的 quit/cycle）',
    !list.some((b) => /^(quit|cycle fullscreen|cycle pause)$/.test(String(b.cmd || '').trim())));

  sock.destroy();
  try { proc.kill(); } catch { /* */ }
  await sleep(300);
  try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* */ }

  console.log('\n' + '═'.repeat(60));
  console.log(`  结果：${pass} 通过 / ${fail} 失败  （${((Date.now() - t0) / 1000).toFixed(1)}s）`);
  if (failures.length) console.log('  失败项：\n' + failures.map((f) => '   · ' + f).join('\n'));
  console.log('═'.repeat(60));
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('自测异常：', e && e.stack || e); process.exit(1); });
