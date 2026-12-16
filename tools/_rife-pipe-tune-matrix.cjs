'use strict';
/**
 * 顺序跑一组应用内管线参数（v4.2.6）。
 *   node tools/_rife-pipe-tune-matrix.cjs tmp\tune-matrix.json [out.ndjson]
 * 每项字段：id, model, num, dir, flowW, gpuThread, pipe, sc, clip, mode, warmMs, winMs
 * 每项起一个干净 Electron 实例（_rife-pipe-tune.cjs），输出一行 JSON 追加到 out。
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const matrixFile = process.argv[2];
const outFile = process.argv[3] || path.join(ROOT, 'tmp', 'rife-tune-results.ndjson');
if (!matrixFile) { console.error('用法: node tools/_rife-pipe-tune-matrix.cjs <matrix.json> [out.ndjson]'); process.exit(2); }
const matrix = JSON.parse(fs.readFileSync(matrixFile, 'utf8'));

for (const item of matrix) {
  const env = { ...process.env, STARBASE_HIDE_WINDOWS: '1' };
  delete env.STARBASE_RIFE_MODEL; delete env.STARBASE_RIFE_MODEL_NUM; delete env.STARBASE_RIFE_MODEL_DIR;
  delete env.STARBASE_RIFE_FLOW_W; delete env.STARBASE_RIFE_GPU_THREAD; delete env.STARBASE_RIFE_PIPE;
  delete env.STARBASE_RIFE_SC; delete env.CLIP; delete env.MODE;
  env.STARBASE_RIFE_MODEL = item.model;
  env.STARBASE_RIFE_MODEL_NUM = String(item.num);
  env.STARBASE_RIFE_MODEL_DIR = item.dir;
  if (item.flowW) env.STARBASE_RIFE_FLOW_W = String(item.flowW);
  if (item.gpuThread !== undefined) env.STARBASE_RIFE_GPU_THREAD = String(item.gpuThread);
  if (item.pipe) env.STARBASE_RIFE_PIPE = String(item.pipe);
  if (item.sc !== undefined) env.STARBASE_RIFE_SC = String(item.sc);
  if (item.clip) env.CLIP = item.clip;
  if (item.mode) env.MODE = item.mode;
  env.WARM_MS = String(item.warmMs || 5000);
  env.WIN_MS = String(item.winMs || 10000);

  const t = Date.now();
  const r = spawnSync(process.execPath, [path.join(ROOT, 'tools', '_rife-pipe-tune.cjs')], {
    cwd: ROOT, env, encoding: 'utf8', timeout: 180000, windowsHide: true,
  });
  const lines = String(r.stdout || '').trim().split(/\r?\n/).filter((l) => l.startsWith('{'));
  let rec;
  try { rec = JSON.parse(lines[lines.length - 1] || '{}'); } catch { rec = { error: String(r.stdout || r.stderr || '').slice(0, 300) }; }
  rec.id = item.id || `${item.model}|${item.gpuThread}|${item.pipe}|${item.sc}`;
  rec.elapsedMs = Date.now() - t;
  fs.appendFileSync(outFile, JSON.stringify(rec) + '\n', 'utf8');
  console.log(`[${rec.id}] ${JSON.stringify({ flowW: rec.flowW, gpuThread: rec.gpuThread, pipe: rec.pipe, sc: rec.sc, playedRate: rec.playedRate, effDrop: rec.effDropDelta, rawDrops: rec.rawDrops, voDelayed: rec.voDelayed, gpuAvg: rec.gpuAvgPct, gpuPeak: rec.gpuPeakPct, effFps: rec.effRealFpsAvg, rampMs: rec.rampMs, vf: rec.vf, err: rec.error || null })}`);
}
console.log('DONE ' + matrix.length);
