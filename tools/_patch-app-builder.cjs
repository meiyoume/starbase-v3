'use strict';
/**
 * **修 electron-builder 25.1.8 打包必炸的 bug**（幂等）。
 *
 * 现场证据（真机实测，三次都挂在同一步）：
 *   rcedit-x64.exe <Starbase.exe> ... --set-version-string OriginalFilename ''
 *   → Fatal error: Unable to commit changes
 *
 * 逐项二分过：
 *   · 只 `--set-file-version`      → 成功
 *   · 只 `--set-icon`              → 成功
 *   · `OriginalFilename "Starbase.exe"` → 成功
 *   · `OriginalFilename ""`        → 失败
 *
 * 即：**空串版本资源会让这版 rcedit 直接放弃写入**，而
 * `app-builder-lib/out/winPackager.js` 里那行是硬编码的空串：
 *
 *   args.push("--set-version-string", "InternalName", internalName,
 *             "--set-version-string", "OriginalFilename", "");
 *
 * 它每次打包都会带上内部名，所以这个分支**必然**走到 —— 也就是
 * 在这台机器上 `electron-builder --win` 对任何项目都打不出成品。
 * 这里把那半句改成 `path.basename(file)`（真实 exe 文件名），
 * 既修掉崩溃，也让版本资源里的原始文件名是正确值。
 */
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const FILE = path.join(ROOT, 'node_modules', 'app-builder-lib', 'out', 'winPackager.js');

/**
 * 修 ①：版本资源里的 `OriginalFilename` 被硬编码成空串。
 *       这版 rcedit 对空串会直接 `Unable to commit changes`。
 */
const BAD1 = '"--set-version-string", "InternalName", internalName, "--set-version-string", "OriginalFilename", ""';
const GOOD1 = '"--set-version-string", "InternalName", internalName, "--set-version-string", "OriginalFilename", require("path").basename(file)';

/**
 * 修 ②：传给 rcedit 的是**相对路径**（`release\win-unpacked\Starbase.exe`），
 *       rcedit-x64 2.6.0 对"带反斜杠的相对路径"处理有 bug ——
 *       同一个文件换成绝对路径就成功，相对路径必失败（已逐项二分确认）。
 *       这里把 file 参数强制转成绝对路径。
 */
const BAD2 = 'const args = [\n            file,';
const GOOD2 = 'const args = [\n            require("path").resolve(file),';

/**
 * 修 ③：rcedit 在内层重试（3 次）是**连续直接跑**的，而这台机器上
 *       刚被 electron-builder 写过的 188MB exe 需要一个"静置窗口"才能提交
 *       版本资源 —— 实测同一命令前 5 次全 `Unable to commit changes`，
 *       第 6 次成功。所以把重试次数拉到 20，并在每次之间 sleep 800ms。
 *       成功与否只看 exit code，20 次还失败就是真失败。
 */
const BAD3 = 'await (0, builder_util_1.executeAppBuilder)(["rcedit", "--args", JSON.stringify(args)], undefined /* child-process */, {}, 3 /* retry three times */);';
const GOOD3 = [
  'for (let _i = 0; _i < 20; _i++) {',
  '                try {',
  '                    await (0, builder_util_1.executeAppBuilder)(["rcedit", "--args", JSON.stringify(args)], undefined /* child-process */, {}, 1);',
  '                    break;',
  '                } catch (_e) {',
  '                    if (_i === 19) throw _e;',
  '                    await new Promise((_r) => setTimeout(_r, 800));',
  '                }',
  '            }',
].join('\n            ');

if (!fs.existsSync(FILE)) {
  console.error('[patch-builder] 找不到 ' + FILE + '（先 npm i）');
  process.exit(2);
}

const src = fs.readFileSync(FILE, 'utf8');
let out = src;
let patched = 0;

if (!out.includes(GOOD1)) {
  if (!out.includes(BAD1)) {
    console.error('[patch-builder] 找不到 ① 待修行 —— 版本可能变了，请人工核对：' + FILE);
    process.exit(3);
  }
  out = out.replace(BAD1, GOOD1);
  patched++;
}

if (!out.includes(GOOD2)) {
  if (!out.includes(BAD2)) {
    console.error('[patch-builder] 找不到 ② 待修行 —— 版本可能变了，请人工核对：' + FILE);
    process.exit(4);
  }
  out = out.replace(BAD2, GOOD2);
  patched++;
}

if (!out.includes(GOOD3)) {
  if (!out.includes(BAD3)) {
    console.error('[patch-builder] 找不到 ③ 待修行 —— 版本可能变了，请人工核对：' + FILE);
    process.exit(5);
  }
  out = out.replace(BAD3, GOOD3);
  patched++;
}

if (patched === 0) {
  console.log('[patch-builder] 三处都已修好，跳过');
  process.exit(0);
}

fs.writeFileSync(FILE, out, 'utf8');
console.log('[patch-builder] 已修 ' + patched + ' 处（winPackager.js）');
