'use strict';
/**
 * 生成 V3 品牌图标（纯 Node，无第三方依赖）：
 *   靛蓝→天蓝 135° 渐变圆角底 + 白色四角星芒
 * 产出：build/icon.ico（16/32/48/64/128/256）+ build/icon.png(512) + assets/icon.png(256)
 *
 * 渲染方式：4× 超采样后盒式降采样（抗锯齿），PNG 用 zlib 手写编码，
 * ICO 容器直接嵌 PNG（Vista+ 支持）。
 */
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const ROOT = path.join(__dirname, '..');
const SS = 4; // 超采样倍数

/** 135° 渐变：左上 #4F46E5 → 右下 #38BDF8 */
const C0 = [79, 70, 229];
const C1 = [56, 189, 248];

function lerp(a, b, t) { return a + (b - a) * t; }

/** 点到圆角矩形的带符号距离（<0 在内部） */
function sdRoundRect(px, py, w, h, r) {
  const cx = Math.abs(px - w / 2) - (w / 2 - r);
  const cy = Math.abs(py - h / 2) - (h / 2 - r);
  const dx = Math.max(cx, 0); const dy = Math.max(cy, 0);
  return Math.hypot(dx, dy) + Math.min(Math.max(cx, cy), 0) - r;
}

/** 四角星芒：|x|^p + |y|^p <= 1（凹边星形）；p 越大星臂越粗壮 */
function starAlpha(px, py, cx, cy, R) {
  const x = Math.abs(px - cx) / R;
  const y = Math.abs(py - cy) / R;
  const p = 0.60;
  const v = Math.pow(x, p) + Math.pow(y, p);
  /** v<=edge 在内；留一点过渡做抗锯齿 */
  const edge = 1.0;
  return v <= edge ? 1 : Math.max(0, 1 - (v - edge) * 30);
}

function render(size) {
  const W = size * SS;
  const rgba = Buffer.alloc(W * W * 4, 0);
  const pad = 0.055 * W;
  const box = W - pad * 2;
  const radius = box * 0.235;

  for (let y = 0; y < W; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      /** 渐变参数：沿 135° 方向投影 */
      const t = Math.min(1, Math.max(0, ((x / W) + (y / W)) / 2));
      let r = lerp(C0[0], C1[0], t);
      let g = lerp(C0[1], C1[1], t);
      let b = lerp(C0[2], C1[2], t);

      const d = sdRoundRect(x + 0.5 - pad, y + 0.5 - pad, box, box, radius);
      const cov = Math.min(1, Math.max(0, 0.5 - d));
      if (cov <= 0) continue;

      /** 内层高光：顶部 20% 轻微提亮，让渐变不死板 */
      if (y < W * 0.5) {
        const k = (1 - y / (W * 0.5)) * 0.10;
        r = lerp(r, 255, k); g = lerp(g, 255, k); b = lerp(b, 255, k);
      }

      /** 白色四角星芒（居中略偏上） */
      const sa = starAlpha(x, y, W / 2, W * 0.485, W * 0.315);
      if (sa > 0) {
        r = lerp(r, 255, sa); g = lerp(g, 255, sa); b = lerp(b, 255, sa);
      }

      rgba[i] = Math.round(r); rgba[i + 1] = Math.round(g);
      rgba[i + 2] = Math.round(b); rgba[i + 3] = Math.round(cov * 255);
    }
  }

  /** 盒式降采样 */
  const out = Buffer.alloc(size * size * 4, 0);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let a = 0; let r = 0; let g = 0; let b = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const i = (((y * SS + sy) * W) + (x * SS + sx)) * 4;
          const al = rgba[i + 3] / 255;
          a += al;
          r += rgba[i] * al; g += rgba[i + 1] * al; b += rgba[i + 2] * al;
        }
      }
      const n = SS * SS;
      const o = (y * size + x) * 4;
      if (a <= 0) continue;
      out[o] = Math.round(r / a); out[o + 1] = Math.round(g / a);
      out[o + 2] = Math.round(b / a); out[o + 3] = Math.round((a / n) * 255);
    }
  }
  return out;
}

/* ---------------- 最小 PNG 编码器 ---------------- */
function crc32(buf) {
  let c; const table = crc32.t || (crc32.t = (() => {
    const t = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c;
    }
    return t;
  })());
  let crc = -1;
  for (let i = 0; i < buf.length; i++) crc = table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ -1) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const body = Buffer.concat([t, data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function encodePng(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  /** 每行前加 filter=0 */
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0)),
  ]);
}

/* ---------------- ICO 容器（嵌 PNG） ---------------- */
function buildIco(entries) {
  const head = Buffer.alloc(6);
  head.writeUInt16LE(0, 0); head.writeUInt16LE(1, 2); head.writeUInt16LE(entries.length, 4);
  const dir = Buffer.alloc(16 * entries.length);
  let offset = 6 + 16 * entries.length;
  entries.forEach((e, i) => {
    const o = i * 16;
    dir[o] = e.size >= 256 ? 0 : e.size;
    dir[o + 1] = e.size >= 256 ? 0 : e.size;
    dir[o + 2] = 0; dir[o + 3] = 0;
    dir.writeUInt16LE(1, o + 4);   // planes
    dir.writeUInt16LE(32, o + 6);  // bpp
    dir.writeUInt32BE(0, o + 8);
    dir.writeUInt32LE(e.png.length, o + 8);
    dir.writeUInt32LE(offset, o + 12);
    offset += e.png.length;
  });
  return Buffer.concat([head, dir, ...entries.map((e) => e.png)]);
}

/* ---------------- 输出 ---------------- */
const sizes = [16, 32, 48, 64, 128, 256];
const buildDir = path.join(ROOT, 'build');
fs.mkdirSync(buildDir, { recursive: true });

const pngs = {};
for (const s of sizes) pngs[s] = encodePng(s, render(s));

const ico = buildIco(sizes.map((s) => ({ size: s, png: pngs[s] })));
fs.writeFileSync(path.join(buildDir, 'icon.ico'), ico);

const big = encodePng(512, render(512));
fs.writeFileSync(path.join(buildDir, 'icon.png'), big);

fs.mkdirSync(path.join(ROOT, 'assets'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'assets', 'icon.png'), pngs[256]);
fs.writeFileSync(path.join(ROOT, 'assets', 'tray.png'), pngs[32]);

console.log('icon.ico  ' + ico.length + ' 字节 / ' + sizes.join(',') + 'px');
console.log('icon.png  ' + big.length + ' 字节 / 512px');
console.log('assets/icon.png + assets/tray.png');
