'use strict';
// 校验：隔离脚本编译产物里，正则里的反斜杠必须完好（`\d` 不能变成 `d`）
const fs = require('node:fs');
const p = require('node:path').join(__dirname, '..', 'dist', 'cctv', 'page-isolator.js');
if (!fs.existsSync(p)) {
  console.error('缺少编译产物：' + p + '\n先跑 npm run build:isolator');
  process.exit(1);
}
const s = fs.readFileSync(p, 'utf8');
const checks = [
  { name: '没有 commonjs exports 外壳', ok: !/^exports\./m.test(s) && !/^module\.exports/m.test(s) },
  { name: 'QUALITY_WORDS 里 \\d 完好（1080P 正则）', ok: /1080P/.test(s) && /\\d/.test(s) },
  { name: 'LOGIN_HINTS 正则存在', ok: /登录\|登入\|VIP/.test(s) },
  { name: '固定定位判定 \\bfixed\\b 不是被吞成 fixed', ok: /'fixed'/.test(s) },
  { name: 'KEEP_ATTR 标记属性存在', ok: /data-sbx-keep/.test(s) },
  { name: 'z-index 顶层值存在', ok: /2147483647/.test(s) },
  { name: 'MutationObserver 存在', ok: /MutationObserver/.test(s) },
  { name: '对外 API __SBX__ 存在', ok: /__SBX__/.test(s) },
];
let bad = 0;
for (const c of checks) {
  console.log(`  ${c.ok ? '✓' : '✗'} ${c.name}`);
  if (!c.ok) bad++;
}
// 再确认没有被外层转义的痕迹：源码里应该能找到 `/\d/` 形态
const hasD = /\/\\d/.test(s) || /\[0-9\]/.test(s);
console.log(`  ${hasD ? '✓' : '✗'} 正则数字类完好（/\\d/ 或 [0-9]）`);
if (!hasD) bad++;
process.exit(bad ? 1 : 0);
