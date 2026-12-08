'use strict';
/**
 * 看看屏幕上到底压着谁（诊断用，只读，不动任何窗口）。
 *
 *   node tools/_diag-occluder.cjs
 *
 * 对每个可见顶层窗口打印：pid / 进程名 / 是否 TOPMOST / 几何 / 是否覆盖屏幕中心。
 * 用于判断"像素归属不是本应用"到底是产品问题还是第三方全屏窗口遮挡。
 */
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const nw = require(path.join(ROOT, 'dist', 'main', 'win32', 'native-window.js'));

function procName(pid) {
  try {
    const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
      encoding: 'utf8', timeout: 10000, windowsHide: true,
    });
    const m = /^"([^"]+)"/.exec(out.trim());
    return m ? m[1] : '?';
  } catch { return '?'; }
}

nw.initNative();
const cursor = nw.getCursorPos();
const fg = nw.getForegroundWindow();
console.log(`前台窗口 hwnd=${String(fg)}  光标=(${cursor.x},${cursor.y})`);

// 中心点归属
const center = nw.windowFromPointRoot(Math.round(1280), Math.round(720));
if (center) console.log(`屏幕中心 (1280,720) 属于 pid=${center.pid}（${procName(center.pid)}） hwnd=${String(center.hwnd)}`);

// 枚举所有可见顶层窗口
const koffi = require(path.join(ROOT, 'node_modules', 'koffi'));
const u = koffi.load('user32.dll');
const EnumWindows = u.func('EnumWindows', 'bool', ['void*', 'intptr']);
const IsWindowVisible = u.func('IsWindowVisible', 'bool', ['void*']);
const GetWindowThreadProcessId = u.func('GetWindowThreadProcessId', 'uint32', ['void*', '_Out_ uint32*']);
const GetWindowTextW = u.func('GetWindowTextW', 'int', ['void*', 'void*', 'int']);

const list = [];
const cb = koffi.register((hwnd) => {
  if (!IsWindowVisible(hwnd)) return true;
  const holder = [0];
  const pid = GetWindowThreadProcessId(hwnd, holder) || holder[0];
  const b = nw.getVisibleBounds(hwnd);
  if (!b || b.width < 400 || b.height < 300) return true;
  const buf = Buffer.alloc(512);
  try { GetWindowTextW(hwnd, buf, 240); } catch { /* */ }
  const title = buf.toString('utf16le').replace(/\0.*$/s, '');
  list.push({ hwnd, pid, name: procName(pid), title, b, ex: nw.getExStyle(hwnd) });
  return true;
}, 'intptr');

try { EnumWindows(cb, 0); } catch (e) { console.log('枚举失败: ' + e.message); }
try { koffi.unregister(cb); } catch { /* */ }

console.log('\n可见的大窗口（宽>400 高>300）：');
for (const w of list) {
  const topmost = (w.ex & nw.WS_EX_TOPMOST) !== 0;
  const coversCenter = 1280 >= w.b.x && 1280 < w.b.x + w.b.width && 720 >= w.b.y && 720 < w.b.y + w.b.height;
  console.log(
    `  pid=${String(w.pid).padStart(6)} ${w.name.padEnd(20)} `
    + `topmost=${topmost ? 'Y' : 'n'} ${String(w.b.x).padStart(5)},${String(w.b.y).padStart(4)} `
    + `${String(w.b.width).padStart(5)}x${String(w.b.height).padStart(5)} `
    + `中心=${coversCenter ? 'Y' : 'n'}  "${w.title.slice(0, 40)}"  hwnd=${String(w.hwnd)}`);
}
