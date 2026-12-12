'use strict';
/**
 * **PNG 解码 + 像素统计**（零依赖，验收公共模块）。
 *
 * mpv `screenshot-to-file` 输出 **16-bit RGBA PNG**，所以必须自己解：
 * 支持 8/16-bit、RGB/RGBA、filter 0–4（非隔行）。
 * 16-bit 取高字节降到 8-bit（统计口径一致即可，不需要完整 16 位精度）。
 */

const zlib = require('node:zlib');

/** @returns {{width:number,height:number,channels:number,data:Buffer}|null} */
function decodePng(buf) {
  let pos = 8;
  let w = 0, h = 0, bitDepth = 0, colorType = 0;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0);
      h = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (!w || !h) return null;
  if ((bitDepth !== 8 && bitDepth !== 16) || (colorType !== 2 && colorType !== 6)) return null;

  const channels = colorType === 6 ? 4 : 3;
  const bps = bitDepth / 8;
  const bpp = channels * bps;
  const stride = w * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const un = Buffer.alloc(w * h * bpp);

  let p = 0;
  for (let y = 0; y < h; y++) {
    const filter = raw[p++];
    const line = raw.subarray(p, p + stride);
    p += stride;
    const prev = y > 0 ? un.subarray((y - 1) * stride, y * stride) : Buffer.alloc(stride);
    const cur = un.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      let v = line[x];
      if (filter === 1) v = (v + a) & 255;
      else if (filter === 2) v = (v + b) & 255;
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 255;
      else if (filter === 4) {
        const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
        const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        v = (v + pr) & 255;
      }
      cur[x] = v;
    }
  }

  if (bps === 2) {
    const out = Buffer.alloc(w * h * channels);
    for (let i = 0; i < w * h; i++) {
      for (let k = 0; k < channels; k++) out[i * channels + k] = un[i * bpp + k * 2];
    }
    return { width: w, height: h, channels, data: out };
  }
  return { width: w, height: h, channels, data: un };
}

/** 全图 RGB 均值 */
function meanRGB(img) {
  const { width, height, channels, data } = img;
  const n = width * height;
  let sr = 0, sg = 0, sb = 0;
  for (let i = 0; i < n; i++) {
    const o = i * channels;
    sr += data[o]; sg += data[o + 1]; sb += data[o + 2];
  }
  return { r: sr / n, g: sg / n, b: sb / n };
}

/**
 * **边缘锐度**：中心像素与左右 ±2px 邻居的拉普拉斯绝对差均值。
 *
 * 越锐利的画面局部反差越大，这个值就越高。每 4px 采样一次（够稳且快）。
 */
function edgeSharpness(img) {
  const { width: w, height: h, channels: ch, data } = img;
  let sum = 0, cnt = 0;
  const step = 4;
  for (let y = step; y < h - step; y += step) {
    for (let x = step; x < w - step; x += step) {
      const o = (y * w + x) * ch;
      const l = (y * w + x - 2) * ch;
      const r = (y * w + x + 2) * ch;
      for (let k = 0; k < 3; k++) {
        sum += Math.abs(2 * data[o + k] - data[l + k] - data[r + k]);
        cnt++;
      }
    }
  }
  return cnt > 0 ? sum / cnt : 0;
}

module.exports = { decodePng, meanRGB, edgeSharpness };
