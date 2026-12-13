/**
 * RIFE CLI 硬核实测（v4.0.1 · 不抢焦点、不弹窗）。
 *
 * 直接用 `assets/mpv/mpv.exe` + `assets/vs/starbase_rife.vpy` 静默播一段 4K 24fps，
 * 用 mpv 自己的 `--term-status-msg` 打出 `estimated-vf-fps` / `frame-drop-count`。
 *
 * 用法：node tools/verify-rife-cli.cjs [秒数]
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const VS = path.join(ROOT, 'assets', 'vs');
const MPV = path.join(ROOT, 'assets', 'mpv', 'mpv.exe');
const SRC = process.env.RIFE_SRC || path.join(ROOT, 'tmp', 'src4k.mp4');
const SECONDS = Number(process.argv[2] || 25);
const FPS = process.env.RIFE_FPS || '48';
const UHD = process.env.RIFE_UHD === '0' ? '0' : '1';
const MODEL = path.join(VS, 'models', 'rife-v4.6_ensembleFalse');

const out = [];
const say = (s) => { out.push(s); console.log(s); };

for (const [name, p] of [
  ['mpv.exe', MPV],
  ['starbase_rife.vpy', path.join(VS, 'starbase_rife.vpy')],
  ['RIFE.dll', path.join(VS, 'RIFE.dll')],
  ['python/VSScript.dll', path.join(VS, 'python', 'VSScript.dll')],
  ['model/flownet.bin', path.join(MODEL, 'flownet.bin')],
  ['model/flownet.param', path.join(MODEL, 'flownet.param')],
  ['测试片', SRC],
]) {
  say(`${fs.existsSync(p) ? 'OK  ' : 'MISS'} ${name}  ${p}`);
}
if (!fs.existsSync(SRC)) { say('缺少测试片，先生成 tmp/src4k.mp4'); process.exit(2); }

const pyDir = path.join(VS, 'python');
const env = {
  ...process.env,
  PATH: [path.join(pyDir, 'Lib', 'site-packages', 'vapoursynth'), pyDir, VS, process.env.PATH || ''].join(';'),
  PYTHONHOME: pyDir,
  PYTHONPATH: [path.join(pyDir, 'Lib'), path.join(pyDir, 'Lib', 'site-packages')].join(';'),
};

const args = [
  '--no-config',
  '--vo=gpu-next',
  '--gpu-context=d3d11',
  '--window-minimized=yes',
  '--no-audio',
  '--no-osc',
  '--frames=100000',
  '--term-status-msg=STAT ${estimated-vf-fps} | ${container-fps} | ${frame-drop-count} | ${time-pos}',
  '--vf=vapoursynth=starbase_rife.vpy',
  SRC,
];

fs.writeFileSync(path.join(VS, 'rife-config.json'), JSON.stringify({ fps: Number(FPS) || 0, srcFps: Number(process.env.RIFE_SRC_FPS || 24) }), 'utf8');
say(`\n启动 mpv：rifeFps=${FPS}（写 rife-config.json）cwd=${VS}`);
const proc = spawn(MPV, args, { cwd: VS, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
let last = '';
const statuses = [];
const errLines = [];
const eat = (b) => {
  for (const line of String(b).split(/\r?\n/)) {
    if (line.startsWith('STAT ')) {
      last = line.slice(5).trim();
      statuses.push(last);
    }
  }
};
proc.stdout.on('data', eat);
/** mpv 的状态行走 stderr（term-status-msg 打到终端） */
proc.stderr.on('data', (b) => {
  eat(b);
  const s = String(b);
  for (const line of s.split(/\r?\n/)) {
    if (!line.trim()) continue;
    errLines.push(line);
    if (/vapour|rife|error|fail|not found|cannot|libvapour/i.test(line)) say('[mpv] ' + line);
  }
  if (errLines.length > 60) errLines.splice(0, errLines.length - 60);
});

setTimeout(() => {
  try { proc.kill(); } catch { /* */ }
  say(`\n采样 ${statuses.length} 次，最后状态：${last || '(无)'}`);
  if (!statuses.length) say('mpv 最后几行输出：\n' + errLines.slice(-12).join('\n'));
  const nums = last.split('|').map((x) => Number(x.trim()));
  const [outFps, srcFps, drops] = nums;
  const ok = Number.isFinite(outFps) && Number.isFinite(srcFps) && outFps > srcFps * 1.4;
  say(`estimated-vf-fps=${outFps} 原片=${srcFps} 丢帧=${drops} → ${ok ? 'PASS（真补帧在跑）' : 'FAIL（没补上）'}`);
  fs.writeFileSync(path.join(ROOT, 'tmp', 'rife-cli.json'), JSON.stringify({ outFps, srcFps, drops, ok, tail: statuses.slice(-6) }, null, 2), 'utf8');
  process.exit(ok ? 0 : 1);
}, Math.max(6, SECONDS) * 1000);
