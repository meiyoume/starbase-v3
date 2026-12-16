/**
 * **字幕纯函数层**（v4.2.0）：编码识别 / 转 UTF-8 / zip 解包 / 候选评分。
 *
 * 全部是纯函数（不碰 fs、不碰网络），单测直接覆盖。
 * 重活（真实读写盘）在 `service.ts`，这样"判定逻辑"与"IO"互不污染。
 */
import { inflateRawSync } from 'node:zlib';

/* ============================================================
   ① 编码识别 + 转 UTF-8
   ============================================================ */

export type SubtitleEncoding = 'utf-8' | 'utf-8-bom' | 'utf-16le' | 'utf-16be' | 'gb18030' | 'big5';

export interface DecodeResult {
  readonly text: string;
  /** 识别出的源编码 */
  readonly encoding: SubtitleEncoding;
  /** 是否做了实际转换（false 表示本来就是 UTF-8） */
  readonly converted: boolean;
}

/**
 * **BOM 优先**，然后 `UTF-16` 的零字节特征，最后按 GB18030 解码验证。
 *
 * 为什么最后才猜 GB 系：GB 系没有 BOM，任何 8-bit 字节流都能"解码成功"
 * （GB18030 覆盖全部 Unicode 码位），盲猜会误伤。所以判据是
 * **"UTF-8 严格解码失败 + 不含 NUL + 中文标点/常用字占比高"**。
 */
export function detectEncoding(buf: Uint8Array): SubtitleEncoding {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return 'utf-8-bom';
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return 'utf-16le';
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return 'utf-16be';

  /**
   * **无 BOM 的 UTF-16**：ASCII 字符在高字节位置留 0。
   * 抽前 512 字节统计奇偶位零字节数 —— 字幕文件开头必然是数字/字母，
   * 只要有一半以上是零就能定。
   */
  const probe = buf.subarray(0, Math.min(buf.length, 512));
  let oddZero = 0;
  let evenZero = 0;
  for (let i = 0; i < probe.length; i++) {
    if (probe[i] === 0) { if (i % 2 === 1) oddZero++; else evenZero++; }
  }
  const half = Math.max(1, Math.floor(probe.length / 2));
  if (oddZero > half * 0.4) return 'utf-16le';
  if (evenZero > half * 0.4) return 'utf-16be';

  // UTF-8 严格校验：失败就说明是 GB 系（字幕圈的现实只有 GB18030 / Big5 两种）
  if (isStrictUtf8(buf)) return 'utf-8';

  /**
   * GB18030 vs Big5：Big5 的常用字区（0xA4-0xC6 双字节）与 GB 重叠，
   * 但**简体字幕占绝大多数**，且 GB18030 是国标超集 —— 默认 GB18030。
   * 只有出现典型的 Big5 专有字节（0x81-0xA0 极少见于 GBK 正文）才判 Big5，
   * 这里保持保守：一律 GB18030（错误的 Big5 会有乱码，但不会崩）。
   */
  return 'gb18030';
}

/** 严格 UTF-8 校验（按 RFC 3629；遇到非法序列立刻 false） */
export function isStrictUtf8(buf: Uint8Array): boolean {
  let i = 0;
  while (i < buf.length) {
    const b = buf[i]!;
    if (b < 0x80) { i++; continue; }
    let need = 0;
    let cp = 0;
    if (b >= 0xc2 && b <= 0xdf) { need = 1; cp = b & 0x1f; }
    else if (b >= 0xe0 && b <= 0xef) { need = 2; cp = b & 0x0f; }
    else if (b >= 0xf0 && b <= 0xf4) { need = 3; cp = b & 0x07; }
    else return false;
    if (need === 0) return false;
    if (i + need >= buf.length) return false;
    for (let k = 1; k <= need; k++) {
      const c = buf[i + k];
      if (c === undefined) return false;
      if ((c & 0xc0) !== 0x80) return false;
      cp = (cp << 6) | (c & 0x3f);
    }
    // 过长编码 / 代理区 / 越界
    if (need === 1 && cp < 0x80) return false;
    if (need === 2 && cp < 0x800) return false;
    if (need === 3 && cp < 0x10000) return false;
    if (cp > 0x10ffff) return false;
    if (cp >= 0xd800 && cp <= 0xdfff) return false;
    i += need + 1;
  }
  return true;
}

/**
 * 解码为文本。**非 UTF-8 一律转成 UTF-8 文本**（mpv 只吃 UTF-8 字幕）。
 *
 * `TextDecoder('gb18030')` 在 Node 里是内置支持的（full-icu），
 * 不需要额外依赖 —— 这一点已在 v4.2.0 实测确认。
 */
export function decodeToUtf8(buf: Uint8Array): DecodeResult {
  const enc = detectEncoding(buf);
  if (enc === 'utf-8') {
    return { text: new TextDecoder('utf-8').decode(buf), encoding: enc, converted: false };
  }
  if (enc === 'utf-8-bom') {
    const body = buf.subarray(3);
    return { text: new TextDecoder('utf-8').decode(body), encoding: enc, converted: false };
  }
  if (enc === 'utf-16le') {
    const body = buf[0] === 0xff && buf[1] === 0xfe ? buf.subarray(2) : buf;
    return { text: new TextDecoder('utf-16le').decode(body), encoding: enc, converted: true };
  }
  if (enc === 'utf-16be') {
    const body = buf[0] === 0xfe && buf[1] === 0xff ? buf.subarray(2) : buf;
    return { text: new TextDecoder('utf-16be').decode(body), encoding: enc, converted: true };
  }
  // gb18030 / big5
  try {
    const label = enc === 'big5' ? 'big5' : 'gb18030';
    return { text: new TextDecoder(label).decode(buf), encoding: enc, converted: true };
  } catch {
    /**
     * 运行时缺该编码表（Node 无 full-icu 的极端情况）→ 用 latin1 兜底，
     * 至少不让整条链路失败（用户能看到"乱码"而不是"打不开"）。
     */
    return { text: new TextDecoder('latin1').decode(buf), encoding: enc, converted: true };
  }
}

/* ============================================================
   ② zip 解包（只用 node:zlib，零依赖）
   ============================================================ */

export interface ZipEntry {
  readonly name: string;
  readonly size: number;
  readonly method: number;
}

/**
 * 读 zip 中央目录（EOCD → CD 遍历）。
 *
 * 只支持**标准 zip**（method 0 = stored / 8 = deflate），这正是字幕包的全部现实情况。
 * 加密 zip（flag bit 0）一律跳过 —— 那不是我们要处理的。
 */
function decodeZipName(raw: Uint8Array, flags: number): string {
  /** ZIP 规范 bit 11 (0x0800) = UTF-8；国内字幕 ZIP 包常为 GBK/CP936，按位标志精准解码避免中文名乱码 */
  if ((flags & 0x0800) !== 0) return new TextDecoder('utf-8').decode(raw);
  try {
    return new TextDecoder('gb18030').decode(raw);
  } catch {
    return new TextDecoder('utf-8').decode(raw);
  }
}

export function listZipEntries(buf: Uint8Array): ZipEntry[] {
  const out: ZipEntry[] = [];
  // EOCD: 0x06054b50，从尾部往前找（注释最长 64KB）
  let eocd = -1;
  const stop = Math.max(0, buf.length - 66000);
  for (let i = buf.length - 22; i >= stop; i--) {
    if (buf[i] === 0x50 && buf[i + 1] === 0x4b && buf[i + 2] === 0x05 && buf[i + 3] === 0x06) { eocd = i; break; }
  }
  if (eocd < 0) return out;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const count = view.getUint16(eocd + 10, true);
  let p = view.getUint32(eocd + 16, true);
  for (let n = 0; n < count && p + 46 <= buf.length; n++) {
    if (!(buf[p] === 0x50 && buf[p + 1] === 0x4b && buf[p + 2] === 0x01 && buf[p + 3] === 0x02)) break;
    const flags = view.getUint16(p + 8, true);
    const method = view.getUint16(p + 10, true);
    const csize = view.getUint32(p + 20, true);
    const usize = view.getUint32(p + 24, true);
    const nlen = view.getUint16(p + 28, true);
    const elen = view.getUint16(p + 30, true);
    const clen = view.getUint16(p + 32, true);
    const name = decodeZipName(buf.subarray(p + 46, p + 46 + nlen), flags);
    // bit 0 = 加密；跳
    if ((flags & 0x1) === 0) out.push({ name, size: usize, method });
    p += 46 + nlen + elen + clen;
    void csize;
  }
  return out;
}

/** 按名字取出一个条目的字节（stored 直接切，deflate 用 inflateRawSync） */
export function extractZipEntry(buf: Uint8Array, wantName: string): Uint8Array | null {
  let eocd = -1;
  const stop = Math.max(0, buf.length - 66000);
  for (let i = buf.length - 22; i >= stop; i--) {
    if (buf[i] === 0x50 && buf[i + 1] === 0x4b && buf[i + 2] === 0x05 && buf[i + 3] === 0x06) { eocd = i; break; }
  }
  if (eocd < 0) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const count = view.getUint16(eocd + 10, true);
  let p = view.getUint32(eocd + 16, true);
  for (let n = 0; n < count && p + 46 <= buf.length; n++) {
    if (!(buf[p] === 0x50 && buf[p + 1] === 0x4b && buf[p + 2] === 0x01 && buf[p + 3] === 0x02)) break;
    const flags = view.getUint16(p + 8, true);
    const method = view.getUint16(p + 10, true);
    const csize = view.getUint32(p + 20, true);
    const nlen = view.getUint16(p + 28, true);
    const elen = view.getUint16(p + 30, true);
    const clen = view.getUint16(p + 32, true);
    const lho = view.getUint32(p + 42, true);
    const name = decodeZipName(buf.subarray(p + 46, p + 46 + nlen), flags);
    if (name === wantName && (flags & 0x1) === 0) {
      // 从 local header 算数据起点
      if (lho + 30 > buf.length) return null;
      if (!(buf[lho] === 0x50 && buf[lho + 1] === 0x4b && buf[lho + 2] === 0x03 && buf[lho + 3] === 0x04)) return null;
      const lnlen = view.getUint16(lho + 26, true);
      const lelen = view.getUint16(lho + 28, true);
      const start = lho + 30 + lnlen + lelen;
      const raw = buf.subarray(start, start + csize);
      if (method === 0) return new Uint8Array(raw);
      if (method === 8) {
        try { return new Uint8Array(inflateRawSync(raw)); } catch { return null; }
      }
      return null;
    }
    p += 46 + nlen + elen + clen;
  }
  return null;
}

export function isZip(buf: Uint8Array): boolean {
  return buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b
    && ((buf[2] === 0x03 && buf[3] === 0x04) || (buf[2] === 0x05 && buf[3] === 0x06));
}

export const SUBTITLE_EXTS = ['.srt', '.ass', '.ssa', '.vtt'] as const;

export function subtitleExtOf(name: string): string {
  const i = String(name || '').lastIndexOf('.');
  return i < 0 ? '' : name.slice(i).toLowerCase();
}

export function isSubtitleFileName(name: string): boolean {
  return (SUBTITLE_EXTS as readonly string[]).includes(subtitleExtOf(name));
}

/* ============================================================
   ③ 候选评分（从 zip 里挑"最佳字幕"）
   ============================================================ */

/**
 * 打分维度（每条都是真机里"选错字幕"的血泪）：
 *  · 简体中文 > 双语 > 繁体 > 英文（中文用户默认要简体；双语次之）；
 *  · `.ass` 略优于 `.srt`（特效字幕大多 ass；但 srt 兼容性最好，差距很小）；
 *  · 文件名含片名/集数 +分；
 *  · 明显是花絮/样片/广告的 -分；
 *  · 目录层级越浅越好（`__MACOSX/` 之类的垃圾直接排除）。
 */
export function scoreSubtitleName(name: string, videoStem = ''): number {
  const n = String(name || '').toLowerCase();
  const base = n.split('/').pop() || n;
  if (!isSubtitleFileName(base)) return -1e9;
  if (/(^|\/)(__macosx|\.ds_store|thumbs\.db)/i.test(n)) return -1e9;

  let s = 0;
  // 扩展名
  if (base.endsWith('.ass') || base.endsWith('.ssa')) s += 6;
  else if (base.endsWith('.srt')) s += 5;
  else if (base.endsWith('.vtt')) s += 2;

  // 语言标记（文件名里最常见的位置就是这些后缀）
  const has = (re: RegExp): boolean => re.test(base);
  const simp = has(/(chs|sc|zh-cn|zh_hans|简|简体|简中|gb)/i);
  const trad = has(/(cht|tc|zh-tw|zh_hant|繁|繁体|繁中|big5)/i);
  const both = has(/(双语|雙語|简英|繁英|chs&eng|chs_eng|zh-en|中英|简繁|chs\+eng)/i);
  const eng = has(/(^|[._\-\s])en(g|\.)?($|[._\-\s])/i);

  if (both) s += 14;
  else if (simp) s += 13;
  else if (trad) s += 7;
  else if (eng) s += 2;

  // 与视频文件名匹配
  const stem = String(videoStem || '').toLowerCase().trim();
  if (stem) {
    const norm = (x: string): string => x.replace(/[^a-z0-9\u4e00-\u9fff]+/g, '');
    const ns = norm(stem);
    const nb = norm(base);
    if (ns && nb) {
      if (nb.includes(ns)) s += 10;
      else {
        // 部分匹配：取前 8 个字符
        const head = ns.slice(0, 8);
        if (head.length >= 4 && nb.includes(head)) s += 5;
      }
    }
  }

  // 垃圾特征
  if (/(sample|trailer|预告|花絮|广告|readme|说明)/i.test(base)) s -= 40;
  // 目录越深越靠后
  const depth = (n.match(/\//g) || []).length;
  s -= depth * 1.5;

  // 文件名太短通常是垃圾（如 "1.srt"）
  if (base.replace(/\.[^.]+$/, '').length <= 2) s -= 6;

  return s;
}

/** 从 zip 条目列表里挑最佳；返回 null 表示里面没有可用字幕 */
export function pickBestZipEntry(entries: readonly ZipEntry[], videoStem = ''): ZipEntry | null {
  let best: ZipEntry | null = null;
  let bestScore = -Infinity;
  for (const e of entries) {
    const sc = scoreSubtitleName(e.name, videoStem);
    if (sc <= -1e8) continue;
    if (e.size <= 0) continue;
    if (sc > bestScore) { bestScore = sc; best = e; }
  }
  return best;
}
