'use strict';
/**
 * **运行时证据：`npm test` 全程 0 非本地建连**。
 *
 *   node tools/audit-offline-runtime.mjs
 *
 * 做法：用 `--require` 一个 preload 把 `net.Socket.prototype.connect` 包一层，
 * 记录每次建连的目标 host:port。测试全在子进程里跑，用 NODE_OPTIONS 传 preload。
 *
 * 两个必须防的假证据（旧项目踩过）：
 *  ① NODE_OPTIONS 里的反斜杠被 cmd 吃掉 → MODULE_NOT_FOUND → "0 外连"是假的
 *     所以路径一律转正斜杠，而且**钩子加载时要写 MARK 文件**，跑完必须看到它
 *  ② 子进程崩了也算"0 外连" → 必须同时校验 `npm test` 自己全绿
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const TMP = path.join(process.env.TEMP || '.', 'starbase-v3-audit');
const LOG = path.join(TMP, 'net-targets.log');
const MARK = path.join(TMP, 'net-hook-loaded.log');
const PRELOAD = path.join(TMP, 'net-hook.cjs');

fs.mkdirSync(TMP, { recursive: true });
const optPath = PRELOAD.replace(/\\/g, '/');

fs.writeFileSync(PRELOAD, `
'use strict';
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const LOG = ${JSON.stringify(LOG)};
const MARK = ${JSON.stringify(MARK)};
const suite = path.basename(process.argv[1] || 'node');
try { fs.appendFileSync(MARK, 'loaded pid=' + process.pid + ' ' + suite + '\\n'); } catch (e) {}

const orig = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  try {
    const a = args[0];
    let host = ''; let port = 0;
    if (typeof a === 'object' && a) { host = a.host || ''; port = a.port || 0; }
    else if (typeof a === 'number') { port = a; if (typeof args[1] === 'string') host = args[1]; }
    else if (typeof a === 'string') { host = a; port = Number(args[1]) || 0; }
    const isLocal = /^(127\\.0\\.0\\.1|localhost|::1|0\\.0\\.0\\.0|\\.\\\\pipe\\\\.*|\\\\\\\\\\.\\\\pipe\\\\|.*\\.socket)$/i.test(host);
    if (host && !isLocal) {
      fs.appendFileSync(LOG, host + ':' + port + '\\t' + suite + '\\n');
    }
  } catch (e) {}
  return orig.apply(this, args);
};

// 也拦一下 fetch / http.request（有些库不走 net.Socket.connect 直接 socket）
try {
  const http = require('node:http');
  const https = require('node:https');
  for (const mod of [http, https]) {
    const origReq = mod.request;
    mod.request = function (...args) {
      try {
        let host = '';
        if (typeof args[0] === 'string') { try { host = new URL(args[0]).hostname; } catch (e) {} }
        else if (args[0] && typeof args[0] === 'object') { host = args[0].hostname || args[0].host || ''; }
        const isLocal = /^(127\\.0\\.0\\.1|localhost|::1|0\\.0\\.0\\.0)$/i.test(String(host));
        if (host && !isLocal) fs.appendFileSync(LOG, String(host) + '\\thttp.request\\n');
      } catch (e) {}
      return origReq.apply(this, args);
    };
  }
} catch (e) {}
`, 'utf8');

fs.writeFileSync(LOG, '', 'utf8');
fs.writeFileSync(MARK, '', 'utf8');

console.log('用 preload 记录所有非本地建连，跑 npm test ...');

const r = spawnSync('npm', ['test'], {
  cwd: ROOT,
  encoding: 'utf8',
  shell: true,
  maxBuffer: 64 * 1024 * 1024,
  env: { ...process.env, NODE_OPTIONS: `--require "${optPath}"`, STARBASE_OFFLINE: '1' },
});

const out = (r.stdout || '') + (r.stderr || '');
// vitest 输出带 ANSI 颜色码，必须剥掉再解析（否则 "Tests 117 passed" 匹配不到）
const plain = out.replace(/\u001b\[[0-9;]*m/g, '');
const passMatch = plain.match(/Tests\s+(\d+)\s+passed/);
const failMatch = plain.match(/Tests\s+.*?(\d+)\s+failed/);
const pass = passMatch ? Number(passMatch[1]) : 0;
const failed = failMatch ? Number(failMatch[1]) : 0;

const loaded = fs.readFileSync(MARK, 'utf8').split('\n').filter(Boolean).length;
const hits = fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean);

console.log(`npm test: 通过 ${pass} 项${failed ? ` · 失败 ${failed} 项` : ' · 全部通过'}`);
console.log(`钩子载入次数：${loaded} 个进程`);
console.log('');
console.log(`捕获到的非本地建连 ${hits.length} 个:`);
if (hits.length) {
  const uniq = [...new Set(hits)];
  for (const h of uniq.slice(0, 40)) console.log('  ' + h);
} else {
  console.log('  (无)');
}

let ok = true;
if (loaded < 1) {
  console.log('\n✗ 钩子没载入 —— 这份"0 外连"是假证据（NODE_OPTIONS 没传进去）');
  ok = false;
}
if (hits.length > 0) {
  console.log('\n✗ 有外网建连，离线审计失败');
  ok = false;
}
if (failed > 0 || pass === 0) {
  console.log('\n✗ 测试未全绿');
  ok = false;
}

if (ok) {
  console.log(`\n✓ ${loaded} 个测试进程全程零外网请求，且全绿`);
}
process.exit(ok ? 0 : 1);
