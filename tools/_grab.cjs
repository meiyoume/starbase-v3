'use strict';
/**
 * **真机截屏 / 像素统计 / PNG 编码**（验收专用测量工具）。
 *
 * 为什么不直接用 ffmpeg 的 gdigrab：
 *  · gdigrab 进程不是 Per-Monitor V2，125%/150% 屏上会按 DIP 缩放，坐标全错；
 *  · 我们要的是"桌面上真正显示出来的像素"，必须在**本进程**（已 Per-Monitor V2）
 *    里用 GDI `BitBlt(SRCCOPY)` 从屏幕 DC 拷，坐标才是物理像素、尺寸才 1:1。
 *
 * 对外三个能力：
 *   capture(x, y, w, h)      → { width, height, bgra }（物理像素，顶行在前）
 *   captureWindow(hwnd)      → 用 PrintWindow(PW_RENDERFULLCONTENT) 抓单个窗口
 *   stats(bgra, w, h, opts)  → 非黑占比 / 彩色占比 / 平均亮度 / 分块亮度
 *   writePng(bgra, w, h, p)  → 写 PNG（自己搓的，零依赖）
 */
const koffi = require('koffi');
const zlib = require('node:zlib');
const fs = require('node:fs');

/* ---------------- 原生 ---------------- */

let libs = null;

function native() {
  if (libs) return libs;

  const user32 = koffi.load('user32.dll');
  const gdi32 = koffi.load('gdi32.dll');

  const BMIH = koffi.struct('SBXG_BITMAPINFOHEADER', {
    biSize: 'uint32',
    biWidth: 'int32',
    biHeight: 'int32',
    biPlanes: 'uint16',
    biBitCount: 'uint16',
    biCompression: 'uint32',
    biSizeImage: 'uint32',
    biXPelsPerMeter: 'int32',
    biYPelsPerMeter: 'int32',
    biClrUsed: 'uint32',
    biClrImportant: 'uint32',
  });

  libs = {
    BMIH,
    GetDC: user32.func('GetDC', 'void*', ['void*']),
    ReleaseDC: user32.func('ReleaseDC', 'int', ['void*', 'void*']),
    PrintWindow: user32.func('PrintWindow', 'bool', ['void*', 'void*', 'uint32']),
    SetProcessDpiAwarenessContext: user32.func('SetProcessDpiAwarenessContext', 'bool', ['intptr']),
    GetSystemMetrics: user32.func('GetSystemMetrics', 'int', ['int']),

    CreateCompatibleDC: gdi32.func('CreateCompatibleDC', 'void*', ['void*']),
    CreateCompatibleBitmap: gdi32.func('CreateCompatibleBitmap', 'void*', ['void*', 'int', 'int']),
    SelectObject: gdi32.func('SelectObject', 'void*', ['void*', 'void*']),
    DeleteObject: gdi32.func('DeleteObject', 'bool', ['void*']),
    DeleteDC: gdi32.func('DeleteDC', 'bool', ['void*']),
    BitBlt: gdi32.func('BitBlt', 'bool', ['void*', 'int', 'int', 'int', 'int', 'void*', 'int', 'int', 'uint32']),
    GetDIBits: gdi32.func('GetDIBits', 'int', ['void*', 'void*', 'uint32', 'uint32', 'void*', 'SBXG_BITMAPINFOHEADER*', 'uint32']),
  };

  // 幂等：已经设过会返回 false（ERROR_INVALID_PARAMETER），无所谓
  try { libs.SetProcessDpiAwarenessContext(-4); } catch { /* */ }
  return libs;
}

/** 确保 DPI 感知（koffi 首次加载 dll 前调用最有效；窗口已建则可能失败，忽略） */
function ensureDpiAware() {
  try { native(); } catch { /* */ }
}

/* ---------------- 截屏 ---------------- */

/**
 * 抓屏幕上一块**物理像素**矩形。
 * @returns {{ok:boolean, width?:number, height?:number, bgra?:Buffer, error?:string}}
 */
function capture(x, y, w, h) {
  const n = native();
  const W = Math.max(1, Math.round(w));
  const H = Math.max(1, Math.round(h));
  const X = Math.round(x);
  const Y = Math.round(y);

  let screenDc = null, memDc = null, bmp = null, old = null;
  try {
    screenDc = n.GetDC(null);
    if (!screenDc) return { ok: false, error: 'GetDC(NULL) 返回空' };
    memDc = n.CreateCompatibleDC(screenDc);
    if (!memDc) return { ok: false, error: 'CreateCompatibleDC 失败' };
    bmp = n.CreateCompatibleBitmap(screenDc, W, H);
    if (!bmp) return { ok: false, error: 'CreateCompatibleBitmap 失败' };
    old = n.SelectObject(memDc, bmp);

    // SRCCOPY = 0x00CC0020
    const blt = n.BitBlt(memDc, 0, 0, W, H, screenDc, X, Y, 0x00cc0020);
    if (!blt) return { ok: false, error: 'BitBlt 失败（坐标可能超出桌面范围）' };

    const bih = {
      biSize: 40, biWidth: W, biHeight: -H, // 负高 = 顶行在前
      biPlanes: 1, biBitCount: 32, biCompression: 0,
      biSizeImage: W * H * 4, biXPelsPerMeter: 0, biYPelsPerMeter: 0,
      biClrUsed: 0, biClrImportant: 0,
    };
    const buf = Buffer.alloc(W * H * 4);
    const lines = n.GetDIBits(memDc, bmp, 0, H, buf, bih, 0);
    if (lines !== H) return { ok: false, error: `GetDIBits 只拿到 ${lines}/${H} 行` };

    return { ok: true, width: W, height: H, bgra: buf };
  } catch (e) {
    return { ok: false, error: 'capture 抛异常: ' + (e && e.message ? e.message : String(e)) };
  } finally {
    try { if (old) n.SelectObject(memDc, old); } catch { /* */ }
    try { if (bmp) n.DeleteObject(bmp); } catch { /* */ }
    try { if (memDc) n.DeleteDC(memDc); } catch { /* */ }
    try { if (screenDc) n.ReleaseDC(null, screenDc); } catch { /* */ }
  }
}

/**
 * 抓**单个窗口**的内容（PrintWindow + PW_RENDERFULLCONTENT=2）。
 *
 * 用途：`BitBlt` 抓屏幕对 flip-model swapchain 有时会拿到黑图；
 * `PrintWindow` 走 DWM 重定向面，能拿到窗口自己的合成结果。两条路交叉验证。
 */
function captureWindow(hwnd, visibleW, visibleH) {
  const n = native();
  const W = Math.max(1, Math.round(visibleW));
  const H = Math.max(1, Math.round(visibleH));
  let screenDc = null, memDc = null, bmp = null, old = null;
  try {
    screenDc = n.GetDC(null);
    memDc = n.CreateCompatibleDC(screenDc);
    bmp = n.CreateCompatibleBitmap(screenDc, W, H);
    old = n.SelectObject(memDc, bmp);
    const okPw = n.PrintWindow(hwnd, memDc, 2); // PW_RENDERFULLCONTENT
    const bih = {
      biSize: 40, biWidth: W, biHeight: -H,
      biPlanes: 1, biBitCount: 32, biCompression: 0,
      biSizeImage: W * H * 4, biXPelsPerMeter: 0, biYPelsPerMeter: 0,
      biClrUsed: 0, biClrImportant: 0,
    };
    const buf = Buffer.alloc(W * H * 4);
    const lines = n.GetDIBits(memDc, bmp, 0, H, buf, bih, 0);
    return { ok: lines === H, width: W, height: H, bgra: buf, printWindow: !!okPw, lines };
  } catch (e) {
    return { ok: false, error: 'captureWindow 抛异常: ' + (e && e.message ? e.message : String(e)) };
  } finally {
    try { if (old) n.SelectObject(memDc, old); } catch { /* */ }
    try { if (bmp) n.DeleteObject(bmp); } catch { /* */ }
    try { if (memDc) n.DeleteDC(memDc); } catch { /* */ }
    try { if (screenDc) n.ReleaseDC(null, screenDc); } catch { /* */ }
  }
}

/* ---------------- 像素统计 ---------------- */

/**
 * @param {Buffer} bgra
 * @param {number} w
 * @param {number} h
 * @param {{step?:number, darkCut?:number}} [opts] step=抽样步长（像素），越大越快
 */
function stats(bgra, w, h, opts = {}) {
  const step = Math.max(1, opts.step | 0 || 1);
  const darkCut = typeof opts.darkCut === 'number' ? opts.darkCut : 18;
  let n = 0, nonBlack = 0, colored = 0, sum = 0, maxLum = 0, minLum = 255;
  const hist = new Uint32Array(32); // 亮度直方图（32 桶）
  for (let y = 0; y < h; y += step) {
    for (let x = 0; x < w; x += step) {
      const i = (y * w + x) * 4;
      const b = bgra[i], g = bgra[i + 1], r = bgra[i + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      sum += lum; n++;
      if (lum > maxLum) maxLum = lum;
      if (lum < minLum) minLum = lum;
      if (lum >= darkCut) nonBlack++;
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      if (mx - mn > 28 && lum > 30) colored++;
      hist[Math.min(31, lum / 8 | 0)]++;
    }
  }
  const pct = (v) => +(v / n * 100).toFixed(1);
  return {
    sampled: n,
    nonBlackPct: pct(nonBlack),
    coloredPct: pct(colored),
    avgLum: +(sum / n).toFixed(1),
    maxLum: Math.round(maxLum),
    minLum: Math.round(minLum),
    /** 亮度集中度：直方图里最大的那桶占多少（残条通常是"暗且集中"） */
    peakBinPct: pct(Math.max(...hist)),
    peakBin: hist.indexOf(Math.max(...hist)),
    hist: Array.from(hist),
  };
}

/** 逐行亮度（判断"画面是否上下均匀/中间是否被盖"） */
function rowLum(bgra, w, h) {
  const out = [];
  for (let y = 0; y < h; y++) {
    let s = 0;
    for (let x = 0; x < w; x += Math.max(1, w >> 6)) {
      const i = (y * w + x) * 4;
      s += 0.299 * bgra[i + 2] + 0.587 * bgra[i + 1] + 0.114 * bgra[i];
    }
    out.push(+(s / Math.ceil(w / Math.max(1, w >> 6))).toFixed(1));
  }
  return out;
}

/* ---------------- PNG 编码（零依赖） ---------------- */

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf, start = 0, end = buf.length) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'ascii');
  const body = Buffer.concat([head, data]);
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(body, 4, body.length), 0);
  return Buffer.concat([body, tail]);
}

/** bgra → PNG 文件（RGB8，去掉 alpha） */
function writePng(bgra, w, h, file) {
  const stride = w * 3;
  const raw = Buffer.alloc((stride + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (stride + 1)] = 0; // filter: None
    const src = y * w * 4;
    const dst = y * (stride + 1) + 1;
    for (let x = 0; x < w; x++) {
      raw[dst + x * 3] = bgra[src + x * 4 + 2];
      raw[dst + x * 3 + 1] = bgra[src + x * 4 + 1];
      raw[dst + x * 3 + 2] = bgra[src + x * 4];
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 2;  // color type: truecolor
  ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  fs.writeFileSync(file, png);
  return png.length;
}

/** 一步到位：抓 → 统计 → 存图 */
function shot(x, y, w, h, file) {
  const r = capture(x, y, w, h);
  if (!r.ok) return { ok: false, error: r.error };
  const st = stats(r.bgra, r.width, r.height, { step: 2 });
  if (file) writePng(r.bgra, r.width, r.height, file);
  return { ok: true, width: r.width, height: r.height, stats: st, file };
}

module.exports = {
  ensureDpiAware, capture, captureWindow, stats, rowLum, writePng, shot,
};
