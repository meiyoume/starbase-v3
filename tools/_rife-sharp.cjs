/**
 * **补帧清晰度硬指标对比**（v4.2.4 验收，后台静默：全程 `--vo=image`，无窗口）。
 *
 *   node tools/_rife-sharp.cjs            # 1080P 片源
 *   CLIP_NAME=src4k.mp4 OUT_W=3840 node tools/_rife-sharp.cjs
 *
 * 同一片源、同一**源帧号**，四种配置各截两帧：
 *   ① 原片（补帧关）
 *   ② 显卡 AI 补帧（新管线：1440 流场 + Spline36 + 以流场尺寸输出）
 *   ③ CPU 补帧（MVTools，1080P 全分辨率）
 *   ④ 旧显卡补帧（legacy：960 + Bilinear 三重 + 4K 封顶 720P）← "发糊"对照组
 *
 * 全部用 `zscale=filter=spline36` 归一化到同一分辨率再算指标 —— RIFE 的
 * 1440×810 输出本来就要靠 mpv 的 GPU 缩放器上屏，这里用同一 kernel 在
 * CPU 侧复现，保证"到屏幕的像素"可比。
 *
 * 指标：
 *   · lap   = 二阶拉普拉斯绝对值均值（越大越锐，对高频最敏感）
 *   · sobel = Sobel 梯度模均值（越大越锐，对边缘能量更稳）
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { decodePng, meanRGB } = require('./_png-stats.cjs');

const ROOT = path.join(__dirname, '..');
const VS = path.join(ROOT, 'assets', 'vs');
const MPV = path.join(ROOT, 'assets', 'mpv', 'mpv.exe');
const OUT = path.join(ROOT, 'tmp', '_shots');
const CLIP = path.join(ROOT, 'tmp', process.env.CLIP_NAME || 'src1080p.mp4');
const TIMES = (process.env.TIMES || '8,24,40').split(',').map(Number);
const TARGET_W = [1280, 1920, 2560, 3840].includes(Number(process.env.OUT_W))
  ? Number(process.env.OUT_W) : 1920;
const TARGET_H = Math.round(TARGET_W * 9 / 16);

const pyDir = path.join(VS, 'python');
const env = {
  ...process.env,
  PATH: [path.join(pyDir, 'Lib', 'site-packages', 'vapoursynth'), pyDir, VS, path.join(VS, 'plugins'), process.env.PATH || ''].join(';'),
  PYTHONHOME: pyDir,
  PYTHONPATH: [path.join(pyDir, 'Lib'), path.join(pyDir, 'Lib', 'site-packages')].join(';'),
  STARBASE_RIFE_GPU_ID: process.env.STARBASE_RIFE_GPU_ID || '1',
};

/** 每个工作目录各放一份 rife-config.json（脚本只认自己旁边的那份） */
function writeCfg(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'rife-config.json'),
    JSON.stringify({ fps: 48, srcFps: 24, gpuId: Number(env.STARBASE_RIFE_GPU_ID) }), 'utf8');
}

/* 旧管线 + MVTools-48 的脚本副本放 tmp（文件名尾数决定目标帧率，不能改 assets 里的原件） */
const LEGACY_DIR = path.join(ROOT, 'tmp', '_vs_legacy');
const MVT_DIR = path.join(ROOT, 'tmp', '_vs_mvt');
writeCfg(LEGACY_DIR);
writeCfg(MVT_DIR);
writeCfg(VS);
fs.copyFileSync(path.join(__dirname, '_rife-legacy.vpy'), path.join(LEGACY_DIR, 'legacy_rife.vpy'));
fs.copyFileSync(path.join(VS, 'starbase_mvtools.vpy'), path.join(MVT_DIR, 'starbase_mvtools_48.vpy'));
/** 定稿脚本也要一份带 `_48` 尾数的副本（文件名决定目标帧率） */
fs.copyFileSync(path.join(VS, 'starbase_rife.vpy'), path.join(VS, 'starbase_rife_48.vpy'));

const NORMALIZE = `lavfi-zscale=w=${TARGET_W}:h=${TARGET_H}:filter=spline36`;

const CONFIGS = [
  { key: 'original', label: '① 原片（补帧关）', vf: NORMALIZE, dir: VS },
  { key: 'rife', label: '② 显卡 AI 补帧（新）', vf: `vapoursynth=starbase_rife_48.vpy,${NORMALIZE}`, dir: VS },
  { key: 'mvt', label: '③ CPU 补帧', vf: `vapoursynth=starbase_mvtools_48.vpy:buffered-frames=8:concurrent-frames=4,${NORMALIZE}`, dir: MVT_DIR },
  /** 绝对路径里有 `C:`，mpv 的 vf 解析器会把冒号当参数分隔符 → 用 cwd + 相对名 */
  { key: 'legacy', label: '④ 旧显卡补帧（540P 对照）', vf: `vapoursynth=legacy_rife.vpy,${NORMALIZE}`, dir: LEGACY_DIR },
];

/**
 * 在滤镜链**中段**取样，并按**源帧号**对齐（关键）：
 * 2× 管线的第 44 帧 = 源第 22 帧，1× 管线的第 22 帧 = 源第 22 帧。
 * 不按源帧号对齐就会拿两幅不同画面比清晰度（实测差出 13%）。
 *
 * 起播头几帧也不能用：FlowFPS 要向前看帧、首帧插值可能是全黑
 * （实测 CPU 组第 2 帧 lap=0.00）。
 */
const SRC_FRAME = 22;
const CONFIG_STEP = { original: 1, rife: 2, mvt: 2, legacy: 2 };

function capture(cfg, t) {
  const step = CONFIG_STEP[cfg.key] || 1;
  const idxEven = SRC_FRAME * step;
  const idxOdd = idxEven + 1;
  const need = idxOdd + 2;
  const dir = path.join(OUT, `${cfg.key}-${t}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const args = [
    '--no-config', '--vo=image', '--vo-image-format=png', `--vo-image-outdir=${dir}`,
    `--start=${t}`, `--frames=${need}`, '--no-audio', '--no-osc', '--no-border',
    `--vf=${cfg.vf}`, CLIP,
  ];
  const r = spawnSync(MPV, args, { env, cwd: cfg.dir, encoding: 'utf8', timeout: 240000, windowsHide: true });
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.png')).sort() : [];
  if (files.length <= idxOdd) {
    return { err: (r.stderr || r.stdout || '').split(/\r?\n/).filter(Boolean).slice(-3).join(' / ').slice(0, 300) };
  }
  return { files: [path.join(dir, files[idxEven]), path.join(dir, files[idxOdd])] };
}

function laplacian(img) {
  const { width: w, height: h, channels: ch, data } = img;
  let sum = 0, cnt = 0;
  for (let y = 2; y < h - 2; y += 2) {
    for (let x = 2; x < w - 2; x += 2) {
      const c = (y * w + x) * ch;
      const u = ((y - 1) * w + x) * ch;
      const d = ((y + 1) * w + x) * ch;
      const l = (y * w + x - 1) * ch;
      const r = (y * w + x + 1) * ch;
      for (let k = 0; k < 3; k++) {
        sum += Math.abs(4 * data[c + k] - data[u + k] - data[d + k] - data[l + k] - data[r + k]);
        cnt++;
      }
    }
  }
  return cnt ? sum / cnt : 0;
}

function sobel(img) {
  const { width: w, height: h, channels: ch, data } = img;
  let sum = 0, cnt = 0;
  for (let y = 2; y < h - 2; y += 2) {
    for (let x = 2; x < w - 2; x += 2) {
      for (let k = 0; k < 3; k++) {
        const g = (yy, xx) => data[(yy * w + xx) * ch + k];
        const gx = (g(y - 1, x + 1) + 2 * g(y, x + 1) + g(y + 1, x + 1))
          - (g(y - 1, x - 1) + 2 * g(y, x - 1) + g(y + 1, x - 1));
        const gy = (g(y + 1, x - 1) + 2 * g(y + 1, x) + g(y + 1, x + 1))
          - (g(y - 1, x - 1) + 2 * g(y - 1, x) + g(y - 1, x + 1));
        sum += Math.sqrt(gx * gx + gy * gy);
        cnt++;
      }
    }
  }
  return cnt ? sum / cnt : 0;
}

fs.mkdirSync(OUT, { recursive: true });
console.log(`片源 ${path.basename(CLIP)} · 归一化到 ${TARGET_W}×${TARGET_H} · 采样点 ${TIMES.join('/')}s`);
const rows = [];
for (const cfg of CONFIGS) {
  const lEven = [];
  const lOdd = [];
  const sOdd = [];
  let size = '';
  for (const t of TIMES) {
    const cap = capture(cfg, t);
    if (cap.err) { console.log(`  ${cfg.label} @${t}s 失败：${cap.err}`); continue; }
    const even = decodePng(fs.readFileSync(cap.files[0]));
    const odd = decodePng(fs.readFileSync(cap.files[1]));
    if (!even || !odd) { console.log(`  ${cfg.label} @${t}s PNG 解码失败`); continue; }
    size = `${even.width}x${even.height}`;
    lEven.push(laplacian(even));
    lOdd.push(laplacian(odd));
    sOdd.push(sobel(odd));
    fs.copyFileSync(cap.files[0], path.join(OUT, `${cfg.key}-${t}-even.png`));
    fs.copyFileSync(cap.files[1], path.join(OUT, `${cfg.key}-${t}-odd.png`));
    fs.rmSync(path.dirname(cap.files[0]), { recursive: true, force: true });
    const mr = meanRGB(even);
    console.log(`  ${cfg.label} @${t}s  ${size}  原片帧 lap=${lEven[lEven.length - 1].toFixed(2)}  插帧 lap=${lOdd[lOdd.length - 1].toFixed(2)}  mean=${mr.r.toFixed(0)}/${mr.g.toFixed(0)}/${mr.b.toFixed(0)}`);
  }
  const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);
  rows.push({
    key: cfg.key, label: cfg.label, size, n: lEven.length,
    lapEven: avg(lEven), lapOdd: avg(lOdd), sobelOdd: avg(sOdd),
  });
}

const base = rows.find((r) => r.key === 'original');
const pct = (v, b) => (b ? (v / b * 100).toFixed(1) + '%' : '?');
console.log('\n=== 清晰度对比（相对原片保留率）===');
console.log('配置                        原片帧路径 lap      插帧路径 lap        插帧 Sobel');
for (const r of rows) {
  console.log(`${r.label.padEnd(24)} ${r.lapEven.toFixed(2)} (${pct(r.lapEven, base.lapEven)})`.padEnd(54)
    + `${r.lapOdd.toFixed(2)} (${pct(r.lapOdd, base.lapEven)})`.padEnd(24)
    + `${r.sobelOdd.toFixed(2)} (${pct(r.sobelOdd, base.sobelOdd)})`);
}
fs.writeFileSync(path.join(ROOT, 'tmp', '_sharp.json'), JSON.stringify(rows, null, 2), 'utf8');
