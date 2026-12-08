'use strict';
/**
 * 从本地 electron 缓存 zip 解压到 node_modules/electron/dist，
 * 并写出 path.txt（electron 包靠它定位 exe）。
 *
 *   node tools/_install-electron.cjs
 *
 * 为什么手工做：这台机器 `npm install` 时 electron 的 postinstall 去
 * GitHub 拉二进制会 404（镜像路径对 33.4.11 不完整），
 * 但**旧项目早就把同一个 zip 下到本地缓存里了**（109.7 MB，PK 头正常）。
 * 直接用 fs 解压，不依赖任何外部下载。
 */
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const ZIP = 'C:/Users/meiyou/AppData/Local/electron/Cache/electron-v33.4.11-win32-x64.zip';
const DEST = path.join(ROOT, 'node_modules', 'electron', 'dist');
const PATH_TXT = path.join(ROOT, 'node_modules', 'electron', 'path.txt');

if (!fs.existsSync(ZIP)) { console.error('缓存 zip 不存在: ' + ZIP); process.exit(1); }

// 已经是完整安装就跳过
const exe = path.join(DEST, 'electron.exe');
if (fs.existsSync(exe)) {
  const sz = fs.statSync(exe).size;
  if (sz > 50 * 1024 * 1024) {
    console.log('已安装（electron.exe ' + (sz / 1048576).toFixed(1) + ' MB），跳过解压');
    if (!fs.existsSync(PATH_TXT)) fs.writeFileSync(PATH_TXT, 'electron.exe', 'utf8');
    process.exit(0);
  }
}

console.log('解压 ' + path.basename(ZIP) + ' → ' + DEST);
fs.mkdirSync(DEST, { recursive: true });

/**
 * 用 PowerShell 的 Expand-Archive？**不** —— 本机没有 7za，且 PS 处理大文件慢。
 * 用 Node 自带的 zlib 手工解 zip（只支持 deflate/store，electron 的 zip 就是这两种）。
 */
function extractZip(zipPath, destDir) {
  const buf = fs.readFileSync(zipPath);
  // 从尾部找 End of Central Directory (0x06054b50)
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 66000); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是合法 zip（找不到 EOCD）');

  const entryCount = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const central = [];
  for (let i = 0; i < entryCount; i++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error('中央目录损坏 @' + off);
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const uncompSize = buf.readUInt32LE(off + 24);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen);
    central.push({ method, compSize, uncompSize, localOff, name });
    off += 46 + nameLen + extraLen + commentLen;
  }

  const zlib = require('node:zlib');
  let files = 0, bytes = 0;
  for (const e of central) {
    // 本地头长度可能和中央目录不同（extra 字段），按本地头算数据起点
    const lNameLen = buf.readUInt16LE(e.localOff + 26);
    const lExtraLen = buf.readUInt16LE(e.localOff + 28);
    const dataOff = e.localOff + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(dataOff, dataOff + e.compSize);

    const outPath = path.join(destDir, e.name);
    if (e.name.endsWith('/')) { fs.mkdirSync(outPath, { recursive: true }); continue; }
    fs.mkdirSync(path.dirname(outPath), { recursive: true });

    let data;
    if (e.method === 0) data = raw;
    else if (e.method === 8) data = zlib.inflateRawSync(raw);
    else throw new Error('不支持的压缩方法 ' + e.method + ' @' + e.name);
    fs.writeFileSync(outPath, data);
    files++; bytes += data.length;
  }
  return { files, bytes };
}

const t0 = Date.now();
const r = extractZip(ZIP, DEST);
console.log(`解压完成: ${r.files} 文件 / ${(r.bytes / 1048576).toFixed(1)} MB / ${((Date.now() - t0) / 1000).toFixed(1)} 秒`);

// electron 包靠 path.txt 找 exe
fs.writeFileSync(PATH_TXT, 'electron.exe', 'utf8');

const st = fs.statSync(exe);
console.log(`electron.exe: ${(st.size / 1048576).toFixed(1)} MB`);
try {
  const v = execFileSync(exe, ['--version'], { encoding: 'utf8', timeout: 30000 });
  console.log('版本: ' + String(v).trim());
} catch (e) {
  console.log('⚠ --version 调用失败: ' + (e.stdout || e.message));
}
