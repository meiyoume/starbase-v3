'use strict';
/**
 * **修 electron-builder 25.1.8 的 `addWinAsarIntegrity` 写失败**（幂等）。
 *
 * 现场证据（真机实测，连续两次都挂同一步）：
 * ```
 * ⨯ UNKNOWN: unknown error, open 'release\win-unpacked\Starbase.exe'
 *   at writeFile → addWinAsarIntegrity (electronWin.ts:39)
 *   at beforeCopyExtraFiles (ElectronFramework.ts:83)
 * ```
 *
 * 逐项排除：
 *   · 没有任何进程占用该 exe（`Get-CimInstance` 扫 release 目录 = 0）
 *   · Defender 服务本身是停的（`Get-MpPreference` → 0x800106ba）
 *   · 同进程手工 `writeFileSync(exe, 同长度 buffer)` → **成功**
 *
 * 结论与本项目 `_patch-app-builder.cjs` 里那三处 rcedit 修复**同源**：
 * 这台机器上刚被 electron-builder 复制/写过的 188MB exe 需要「静置窗口」，
 * 紧接着的第二次写入会拿到 `UNKNOWN`。rcedit 那条靠 20 次 ×800ms 重试解决，
 * 这里给 `writeFile` 上同样的重试（指数退避 + 23 次，够 2 分钟量级）。
 */
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const FILE = path.join(ROOT, 'node_modules', 'app-builder-lib', 'out', 'electron', 'electronWin.js');

const BAD = 'await (0, promises_1.writeFile)(executablePath, Buffer.from(executable.generate()));';

const GOOD = [
  'const _buf = Buffer.from(executable.generate());',
  '    let _ok = false;',
  '    for (let _i = 0; _i < 23; _i++) {',
  '        try {',
  '            await (0, promises_1.writeFile)(executablePath, _buf);',
  '            _ok = true;',
  '            break;',
  '        } catch (_e) {',
  '            if (_i === 22) throw _e;',
  '            await new Promise((_r) => setTimeout(_r, 300 + _i * 200));',
  '        }',
  '    }',
  '    if (!_ok) throw new Error("addWinAsarIntegrity: writeFile 重试耗尽 " + executablePath);',
].join('\n    ');

if (!fs.existsSync(FILE)) {
  console.error('[patch-electronwin] 找不到 ' + FILE + '（先 npm i）');
  process.exit(2);
}

const src = fs.readFileSync(FILE, 'utf8');
if (src.includes('addWinAsarIntegrity: writeFile 重试耗尽')) {
  console.log('[patch-electronwin] 已修好，跳过');
  process.exit(0);
}
if (!src.includes(BAD)) {
  console.error('[patch-electronwin] 找不到待修行 —— 版本可能变了，请人工核对：' + FILE);
  process.exit(3);
}
fs.writeFileSync(FILE, src.replace(BAD, GOOD), 'utf8');
console.log('[patch-electronwin] 已给 addWinAsarIntegrity 的 writeFile 加上重试');
