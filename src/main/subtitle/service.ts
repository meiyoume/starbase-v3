/**
 * **字幕服务**（v4.2.3 重构）。
 *
 * 职责：
 *  ① **在线搜索**：三源合并（迅雷 / IMDb 精确通道 / OpenSubtitles 关键词），
 *     全部结果过「片名相关性硬闸」，**0 错片**；
 *  ② **在线挂载**：按候选 id 回捞直链 → 下载 → 解压 → 转 UTF-8 → 落盘 → `mpv sub-add`；
 *  ③ **本地字幕**：文件选择 / zip 解包挑最佳 / GB18030·GBK·UTF-16→UTF-8 转码；
 *  ④ **字幕延迟**：读写 mpv `sub-delay`。
 *
 * ## v4.2.3 为什么必须重构（真机反馈："搜出来全是错片"）
 *
 * 旧实现的错片根因不是"源少"，而是**评分当成了准入**：
 *
 * ```
 * scoreEntry(): 简体 +20 / srt +8 / 下载量 +10 / 年份 -4 …
 *               → 一部完全无关的片也能拿 38 分，越过 MIN_USEFUL_SCORE=0
 * ```
 *
 * 中文词在 OpenSubtitles 走全文模糊匹配（「肖申克的救赎」→ The.Odyssey.2026，
 * 「流浪地球」→ Dragon Ball Z），而错片同样是"简体 + srt + 高下载"，
 * 评分维度里没有一条能把它挡住。
 *
 * 现在的结构：
 *
 *   · **精确源不受相关性闸**：迅雷是按原始发布名建的库，IMDb 通道是按 ttId 查的，
 *     两者天然不会串片；它们的结果只需过「确实是中文」这一层。
 *   · **关键词源必过硬闸**：OpenSubtitles 的每条候选都要证明自己属于这部片
 *     （见 [passesRelevanceGate]）——证明不了就直接丢弃，**不再靠分数凑**。
 *   · **宁缺毋滥**：全部源过滤后为 0 条时，返回空列表 + 明确的下一步提示，
 *     绝不拿别的电影的字幕充数。
 *
 * ## 已排除的源（不是"懒得接"，每条都本机静默打过）
 *
 *  · 2.assrt.net / api.assrt.net：`ECONNRESET`（连接被 RST）；
 *  · 2.zimuku.org：`ENOTFOUND`；
 *  · SubHD（subhd.tv）：Cloudflare 验证码墙（Turnstile + 公众号验证，不能全自动）；
 *  · A4K（a4k.net）：连接超时（10.6s）。
 */
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { app } from 'electron';
import type {
  SubtitleCandidate, SubtitleMountResult, SubtitleSearchResult, SubtitleSourceStat, SubtitleState,
} from '../../shared/subtitle';
import {
  decodeToUtf8, extractZipEntry, isSubtitleFileName, isZip, listZipEntries, pickBestZipEntry, subtitleExtOf,
} from './codec';
import {
  MIN_USEFUL_SCORE, downloadOpenSubtitle, langLabel, makeSubtitleClient, searchOpenSubtitles,
  type OsEntry,
} from './opensubtitles';
import {
  clearXunleiEntries, downloadXunlei, peekXunleiName, peekXunleiUrl, rememberXunleiEntries, searchXunlei,
  type XunleiEntry,
} from './xunlei';
import {
  coreWords, extractEpisode, imdbNumeric, isChineseLang, isImdbId, normalizeTitle, parseStremioJson,
  parseSuggestJson, pickBestSuggestion, stremioLangLabel, suggestUrl,
  type ImdbHit, type StremioSub,
} from './imdb';
import type { RateLimitedHttpClient } from '../net/http-client';
import { decodeHtmlEntities } from '../../shared/html-entities';
import { rlog } from '../log/runtime-log';

/** 单条字幕文件大小上限（16MB）—— 再大就不是字幕了 */
const MAX_SUBTITLE_BYTES = 16 * 1024 * 1024;
/** zip 包大小上限（64MB）*/
const MAX_ZIP_BYTES = 64 * 1024 * 1024;
/** IMDb Suggest 超时 */
const SUGGEST_TIMEOUT_MS = 10_000;
/** 精确通道超时 */
const EXACT_TIMEOUT_MS = 15_000;
/** 迅雷同源查询最小间隔（ms），避免连打触发限流 */
const XUNLEI_GAP_MS = 1200;
/** Stremio 字幕直链允许域白名单（防 SSRF / 任意下载） */
const STREMIO_DOWNLOAD_HOST_SUFFIXES = [
  '.strem.io',
  '.opensubtitles.org',
  '.opensubtitles.com',
  '.subs5.strem.io',
  '.dl.opensubtitles.org',
];

function isAllowedStremioDownloadUrl(raw: string): boolean {
  let u: URL;
  try { u = new URL(String(raw || '')); } catch { return false; }
  if (u.protocol !== 'https:') return false;
  const h = u.hostname.toLowerCase();
  return STREMIO_DOWNLOAD_HOST_SUFFIXES.some((s) => h === s.slice(1) || h.endsWith(s));
}

function trimMap<K, V>(m: Map<K, V>, max: number): void {
  while (m.size > max) {
    const first = m.keys().next().value;
    if (first === undefined) break;
    m.delete(first);
  }
}

/** 最近一次挂载的记录（渲染层显示"当前字幕来自哪"） */
let lastPath = '';
let lastLabel = '';
/** 上一次在线搜索的原始条目（`mountOnline` 按 id 回捞，避免二次搜索） */
let lastEntries = new Map<string, OsEntry>();
/** Stremio 通道的 id → url（v4.2.3） */
const stremioUrlById = new Map<string, string>();
/** 惰性创建的 HTTP 客户端（冷启动零外网：构造时不发请求） */
let client: RateLimitedHttpClient | null = null;

function httpClient(offline?: boolean): RateLimitedHttpClient {
  if (!client) client = makeSubtitleClient(offline !== undefined ? { offline } : {});
  return client;
}

function isOffline(): boolean {
  return process.env.STARBASE_OFFLINE === '1';
}

/** 落盘目录（惰性创建，冷启动不碰盘） */
function subDir(): string {
  const d = join(app.getPath('userData'), 'subtitles');
  try { mkdirSync(d, { recursive: true }); } catch { /* 已存在 */ }
  return d;
}

/* ============================================================
   ① 落盘（编码转换的统一出口）
   ============================================================ */

/**
 * **写入 UTF-8 字幕并返回路径**。
 *
 * 文件名用「原名 + 字节长度 + 源编码」的 hash：同一个视频重复挂同一条字幕
 * 不会堆垃圾，换一条也不会互相覆盖。**一律 UTF-8 无 BOM**：
 * 部分 ASS 解析器会把 BOM 当正文首字符（真机见过 `\ufeff[Script Info]` 导致样式失效）。
 */
export function writeSubtitleFile(rawName: string, bytes: Uint8Array): { path: string; encoding: string; converted: boolean; ext: string } {
  const dec = decodeToUtf8(bytes);
  const ext0 = subtitleExtOf(rawName);
  const ext = (['.srt', '.ass', '.ssa', '.vtt'] as readonly string[]).includes(ext0) ? ext0 : '.srt';
  const h = createHash('sha1')
    .update(rawName)
    .update('|')
    .update(String(bytes.length))
    .update('|')
    .update(String(dec.encoding))
    .digest('hex')
    .slice(0, 16);
  const p = join(subDir(), `${h}${ext}`);
  writeFileSync(p, dec.text, 'utf8');
  return { path: p, encoding: dec.encoding, converted: dec.converted, ext };
}

/**
 * **把一段字节变成可挂载的字幕**（zip 则先挑最佳条目）。
 *
 * 在线下载与本地文件都走这里 —— 两条路的编码/解包逻辑完全一致。
 */
export function prepareFromBytes(
  rawName: string,
  bytes: Uint8Array,
  label: string,
): SubtitleMountResult | { error: string } {
  let name = rawName;
  let body = bytes;

  if (isZip(bytes)) {
    const entries = listZipEntries(bytes);
    const best = pickBestZipEntry(entries);
    if (!best) return { error: '压缩包里没有可用字幕（.srt/.ass/.ssa/.vtt）' };
    const picked = extractZipEntry(bytes, best.name);
    if (!picked || !picked.length) return { error: `解压「${best.name}」失败（可能用了不支持的压缩算法）` };
    name = best.name;
    body = picked;
  } else if (!isSubtitleFileName(name)) {
    /** 有些条目给的是裸 `.srt` 内容但名字没有扩展名 —— 按内容嗅探 */
    const looksLikeSub = /\d{1,2}:\d{2}:\d{2}[,.]\d{3}\s*-->/m.test(
      new TextDecoder('utf-8', { fatal: false }).decode(body.subarray(0, 4096)),
    );
    if (!looksLikeSub) return { error: `不认识的格式（${name || '无文件名'}）` };
    name = name + '.srt';
  }

  const w = writeSubtitleFile(name, body);
  lastPath = w.path;
  lastLabel = label;
  rlog('subtitle', `字幕就绪 ${w.path}（${w.encoding}${w.converted ? ' → UTF-8' : ''}，${body.length}B，来源：${label}）`);
  return {
    path: w.path, encoding: w.encoding, converted: w.converted, ext: w.ext,
    trackId: 0, delaySec: 0,
    /** 可读轨名给 mpv `sub-add` 用（v4.2.2：消灭哈希轨名） */
    ...(label ? { label } : {}),
  };
}

/**
 * **从一个磁盘文件里取出"最佳字幕"**（自身是字幕 → 直接用；是 zip → 解包挑最佳）。
 */
export function resolveSubtitleFromFile(filePath: string, videoStem = ''): { name: string; bytes: Uint8Array } | { error: string } {
  let st;
  try { st = statSync(filePath); } catch { return { error: '文件不存在或读不到' }; }
  if (!st.isFile()) return { error: '这不是一个文件' };

  if (isSubtitleFileName(filePath)) {
    if (st.size > MAX_SUBTITLE_BYTES) return { error: '字幕文件太大（超过 16MB）' };
    try { return { name: basename(filePath), bytes: new Uint8Array(readFileSync(filePath)) }; }
    catch (e) { return { error: `读文件失败：${e instanceof Error ? e.message : String(e)}` }; }
  }

  if (st.size > MAX_ZIP_BYTES) return { error: '压缩包太大（超过 64MB）' };
  let buf: Uint8Array;
  try { buf = new Uint8Array(readFileSync(filePath)); }
  catch (e) { return { error: `读文件失败：${e instanceof Error ? e.message : String(e)}` }; }

  if (!isZip(buf)) {
    const ext = extname(filePath).toLowerCase();
    return { error: `不支持的格式（${ext || '无扩展名'}）。请选字幕文件（.srt/.ass/.ssa/.vtt）或字幕压缩包（.zip）` };
  }

  const entries = listZipEntries(buf);
  const best = pickBestZipEntry(entries, videoStem);
  if (!best) return { error: '这个压缩包里没有可用字幕（.srt/.ass/.ssa/.vtt）' };
  const bytes = extractZipEntry(buf, best.name);
  if (!bytes || !bytes.length) return { error: `解压「${best.name}」失败（可能用了不支持的压缩算法）` };
  return { name: best.name, bytes };
}

/** **挂载本地字幕文件**（纯文件操作；`mpv sub-add` 由 IPC 层做） */
export function prepareLocalFile(filePath: string, videoStem = ''): SubtitleMountResult | { error: string } {
  const r = resolveSubtitleFromFile(filePath, videoStem);
  if ('error' in r) return r;
  return prepareFromBytes(r.name, r.bytes, `本地 · ${basename(filePath)}`);
}

/* ============================================================
   ② 字幕延迟
   ============================================================ */

export interface DelayHost {
  getSubDelay(): Promise<number>;
  setSubDelay(sec: number): Promise<number>;
}

export async function getDelay(host: DelayHost): Promise<number> {
  const v = await host.getSubDelay();
  return Math.round(v * 1000) / 1000;
}

export async function setDelay(host: DelayHost, sec: number): Promise<number> {
  const v = await host.setSubDelay(sec);
  return Math.round(v * 1000) / 1000;
}

export function stateOf(delaySec: number): SubtitleState {
  return { delaySec: Math.round(delaySec * 1000) / 1000, lastPath, lastLabel };
}

export function resetLast(): void {
  lastPath = '';
  lastLabel = '';
  lastEntries = new Map();
  stremioUrlById.clear();
  clearXunleiEntries();
}

/* ============================================================
   ③ 关键词清洗
   ============================================================ */

/**
 * **归一化搜索关键词**。
 *
 * 从 `The.Mosquito.Bowl.2026.2160p.WEB-DL...` 或 `02.mp4`（配剧名）里挖出可搜的词：
 *  · 去掉扩展名、年份之后的画质/编码/发布组垃圾；
 *  · 点/下划线分隔 → 空格；
 *  · 纯数字集号（`02` / `S01E05` / `第3集`）剥掉（那是集数，不是片名）；
 *  · 中文原样保留。
 */
export function cleanKeyword(raw: string, seriesName = ''): string {
  /**
   * **进来先解 HTML 实体**（v4.2.1）。
   *
   * 豆瓣的 `sub_title` 长这样：`La Bataille De Gaulle J&#39;écris ton nom`。
   * 不解码就直接送去 OpenSubtitles，撇号被当成字面量 `&#39;` →
   * 检索 0 条（真机实测）。这里作为**唯一入口**统一解码，
   * `resolveEnglishName` / `searchOnline` / HUD 预填都走它。
   */
  let s = decodeHtmlEntities(String(raw || '')).trim();
  s = s.replace(/^.*[\\/]/, '');
  s = s.replace(/\.(mp4|mkv|avi|mov|webm|ts|m2ts|rmvb|flv|wmv|m4v|srt|ass|ssa|vtt)$/i, '');

  /**
   * 年份之后的全部技术垃圾先切掉（保留年份本身）。
   * 必须优先匹配带括号年份 `(2026)` / `[2026]` / `（2026）`，避免切完在末尾留下残缺未闭合的 `(`！
   */
  let year = '';
  const bracketYear = /[(\[（【]\s*((?:19|20)\d{2})\s*[)\]）】][\s\S]*$/;
  const tech = /\b((?:19|20)\d{2})\b[\s\S]*$/;
  const bm = bracketYear.exec(s);
  if (bm) {
    year = bm[1]!;
    s = s.slice(0, bm.index);
  } else {
    const m = tech.exec(s);
    if (m) { year = m[1]!; s = s.slice(0, m.index); }
  }

  /** 先剥复合编码/音轨/中文标注词，避免 `H.264` 拆成孤立字母 `H`、`DDP5.1` 拆成 `DDP5` */
  s = s
    .replace(/\bH\.?26[45]\b/gi, ' ')
    .replace(/\bDDP?\s*5\.1\b/gi, ' ')
    .replace(/\bDD\+\b/gi, ' ')
    .replace(/\bDTS-?HD(?:\s*MA)?\b/gi, ' ')
    .replace(/\bWEB-?DL\b/gi, ' ')
    .replace(/\bBlu-?Ray\b/gi, ' ')
    .replace(/最新\d*K?高清完整版|高清完整版|国语中字|中英双字|内嵌中字|内封中字|高码率|无水印/g, ' ');

  /** 集号 */
  s = s
    .replace(/\bS\d{1,2}E\d{1,3}\b/gi, ' ')
    .replace(/\bE(?:P)?\d{1,3}\b/gi, ' ')
    .replace(/第\s*\d{1,3}\s*[集话話期]/g, ' ')
    .replace(/(^|[\s._-])\d{1,3}(?:v\d)?($|[\s._-])/g, ' ');

  s = s
    .replace(/[._]+/g, ' ')
    .replace(/\(\s*\)|（\s*）|\[\s*\]|【\s*】/g, ' ')
    .replace(/[\s\-–—:|｜/／(\[（【]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  /**
   * **画质/编码/发布组尾巴必须再洗一遍**（v4.2.0）。
   */
  s = s
    .split(/\s+/)
    .filter((tok) => {
      const t = tok.toLowerCase();
      if (!t) return false;
      if (/^[(\[（【)\]）】\-–—:|｜/／]+$/.test(t)) return false;       // 孤立括号/分隔符
      if (/^\d{3,4}[pi]$/.test(t)) return false;                       // 1080p / 2160i
      if (/^(4k|8k|uhd|hdr|hdr10|hdr10\+|dv|dovi|sdr|3d|imax)$/.test(t)) return false;
      if (/^(bluray|blu-ray|bdrip|brrip|webrip|web-dl|webdl|web|hdtv|dvdrip|dvdscr|remux|cam|ts|tc|hdrip)$/.test(t)) return false;
      if (/^(x264|x265|h264|h265|hevc|avc|av1|10bit|8bit|hq|h)$/.test(t)) return false;
      if (/^(aac|ac3|eac3|dts|dtshd|hdma|ddp?5?1?|truehd|atmos|flac|mp3|dd5?1|ddp|2audios|3audios)$/.test(t)) return false;
      if (/^(amzn|nf|netflix|dsnp|atvp|hmax|it|itunes|ma|hulu|pcok)$/.test(t)) return false;
      if (/^(proper|repack|remastered|internal|limited|extended|unrated|directors?\.?cut)$/.test(t)) return false;
      if (/^(yts|yify|rarbg|flux|ntg|framestor|sm737|intent|tgv|qshan)$/.test(t)) return false;
      if (/^\[/.test(t) || /^\]/.test(t)) return false;                // [YTS.GG - YTS.BZ] 这类
      if (/^-/.test(t)) return false;                                  // -GROUP 尾巴
      if (/^\d{1,3}$/.test(t)) return false;                           // 裸数字（集号残留）
      return true;
    })
    .join(' ')
    .replace(/[\s\-–—:|｜/／(\[（【]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  /** 剩太短（例如只剩 "02"）就用剧名兜 */
  const meaningful = s.replace(/[^\p{L}\p{N}]/gu, '');
  if (meaningful.length < 2) {
    const sn = String(seriesName || '').trim();
    if (sn) return cleanKeyword(sn);
  }
  if (year && s && !/\b(?:19|20)\d{2}\b/.test(s)) return `${s} ${year}`.trim();
  return s;
}

/** 从清洗后的关键词里拆出「片名」与「年份」 */
export function splitQueryYear(q: string): { query: string; year: string } {
  const s = String(q || '').trim();
  const m = /\b((?:19|20)\d{2})\b/.exec(s);
  if (!m) return { query: s, year: '' };
  const year = m[1]!;
  const rest = (s.slice(0, m.index) + ' ' + s.slice(m.index + 4)).replace(/\s+/g, ' ').trim();
  return { query: rest, year };
}

const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff]/;

/** 是否含中文（决定要不要先换英文原名 —— 中文词在 OpenSubtitles 会全文乱匹配） */
export function hasCjk(s: string): boolean {
  return CJK_RE.test(String(s || ''));
}

/**
 * **从"中英/中法混排"的片名里拆出外文名**（v4.2.1）。
 *
 * 真实文件名长这样：
 *  · `戴高乐之战：我写下你的名字.La Bataille De Gaulle J'écris ton nom`
 *  · `Inside the Wandering Earth II.2024.2160p`
 *  · `流浪地球2.The.Wandering.Earth.II.2023.2160p`
 *
 * 旧实现把中英两段**糊在一起**送去检索 —— OpenSubtitles 对混合串走全文
 * 模糊匹配，实测基本 0 条或全是无关片。
 *
 * 这里的做法：
 *  ① 按「CJK 段 / 非 CJK 段」切开；
 *  ② 非 CJK 段里挑**最长的、含 ≥4 个拉丁字母、且不是技术词的**片段；
 *  ③ 把它当首选检索词，中文段只用来"推断年份/兜底"。
 *
 * 返回空串表示"没有可用外文名"（纯中文片名的情况）。
 */
export function extractLatinTitle(raw: string): string {
  const s = String(raw || '');
  if (!s) return '';
  /**
   * 按"连续的非 CJK 字符"切段。中文标点（：、·《》）也算分界。
   * 用 A-Za-z 与常见西欧重音字符（é è ç ö 等）作为"外文"判据 ——
   * 法语片名 `J'écris` 里的 é 必须保住。
   */
  const segs = s.split(/[\u3400-\u4dbf\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]+/);
  const TECH = /^(?:\d{3,4}[pi]|4k|8k|uhd|hdr\w*|dv|dovi|sdr|3d|imax|bluray|blu-ray|bdrip|brrip|webrip|web-dl|webdl|web|hdtv|dvdrip|dvdscr|remux|cam|ts|tc|hdrip|x264|x265|h264|h265|hevc|avc|av1|10bit|8bit|aac|ac3|eac3|dts|dtshd|hdma|ddp?\d?|truehd|atmos|flac|mp3|amzn|nf|netflix|dsnp|atvp|hmax|itunes|proper|repack|remastered|internal|extended|unrated|yts|yify|rarbg|flux|ntg|qshan|2audios|audios)$/i;

  let bestMulti = '';
  let bestSingle = '';
  for (const seg0 of segs) {
    const seg = seg0
      .replace(/[._]+/g, ' ')
      .replace(/\b(?:19|20)\d{2}\b/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!seg) continue;
    /** 必须含连续 ≥4 个拉丁字母（排除 `II` / `vs` / 纯数字） */
    if (!/[A-Za-z\u00c0-\u024f]{4,}/.test(seg)) continue;
    const words = seg.split(' ').filter((w) => w && !TECH.test(w) && !/^\[|\]$|^-/.test(w));
    while (words.length && /^\d+$/.test(words[0]!)) words.shift();
    if (words.length >= 2) {
      const cleaned = words.join(' ').trim();
      if (cleaned.length > bestMulti.length) bestMulti = cleaned;
    } else if (words.length === 1) {
      /** 允许高辨识度单词英文片名（如 Wicker / Whalefall / Dune），排除全大写缩写/发布组词 */
      const w = words[0]!.trim();
      if (w.length >= 4 && /^[A-Za-z\u00c0-\u024f'’-]+$/.test(w) && !/^[A-Z]{2,}$/.test(w)) {
        if (w.length > bestSingle.length) bestSingle = w;
      }
    }
  }
  return bestMulti || bestSingle;
}

/* ============================================================
   ④ 相关性硬闸（v4.2.3 的核心）
   ============================================================ */

/**
 * **一条关键词源候选是否真的属于这部片**。
 *
 * 这是 v4.2.3 修「搜出来全是错片」的核心。规则（任一不满足即拒）：
 *
 *  ① **核心词命中**：目标的片名核心词（去停用词）里，
 *     **至少有一个**出现在候选的 `SubFileName / MovieReleaseName / MovieName` 里。
 *     中文名走中文核心词，英文名走拉丁核心词。
 *  ② **年份不能差太远**：已知目标年份时，候选若带年份且相差 > 2 年 → 拒。
 *     （同名重拍片：`The.Wandering.Earth` 与 `The.Wandering.Earth.II` 靠这条分开）
 *  ③ **衍生片/花絮**：候选名里带 `Cast Interviews` / `Behind the Scenes` /
 *     `Trailer` / `花絮` / `预告` → 拒。
 *
 * ## 为什么不能用"评分 ≥ 某阈值"代替
 *
 * 错片也能拿到 38 分（简体 +20、srt +8、下载量 +10）。评分是**排序**用的，
 * 拿它当**准入**就是把门交给"这部片有没有中文"这种和剧情无关的属性。
 * 现在的分工：硬闸负责"是不是这部片"，评分只负责"同一部片里哪条更好"。
 */
export interface RelevanceTarget {
  /** 目标中文名核心词（可空） */
  readonly cjkWords?: readonly string[];
  /** 目标拉丁名（英文原名）核心词 */
  readonly latinWords?: readonly string[];
  /** 目标年份（4 位；空串 = 不知道） */
  readonly year?: string;
  /** 完整片名（用于"整串包含"这层更强判定） */
  readonly fullTitles?: readonly string[];
}

/** 从原始关键词里造一个相关性目标 */
export function makeRelevanceTarget(rawKeyword: string, latinTitle = '', year = ''): RelevanceTarget {
  const raw = decodeHtmlEntities(String(rawKeyword || ''));
  /**
   * **中文冒号/间隔号副标题要拆开取词**（v4.2.5 真机）。
   *
   * `戴高乐之战：我写下你的名字` 这类片名，正确字幕的文件名经常只写
   * 主标题（`戴高乐之战.2024...srt`）。旧实现虽然靠 `normalizeTitle`
   * 把标点变成空格后拿到了主标题，但只要上游片名用了 `·` / `—` /
   * 半角冒号等变体，就可能整串保留、只拿副标题去匹配，主标题反而
   * 进不了核心词 → 正确字幕被硬闸误杀。这里显式把每个分段都并入。
   */
  const parts = [raw, ...raw.split(/[：:·•・—–|｜/／]+/)].map((s) => s.trim()).filter(Boolean);
  const cjkSet = new Set<string>();
  for (const p of parts) {
    if (!hasCjk(p)) continue;
    for (const w of coreWords(p)) if (CJK_RE.test(w)) cjkSet.add(w);
  }
  const cjkOnly = [...cjkSet];
  const latinWords = latinTitle ? coreWords(latinTitle) : [];
  const full: string[] = [];
  const cleaned = cleanKeyword(raw);
  if (cleaned) full.push(cleaned);
  /** 主标题也作为"整串包含"的强证据（副标题可能被字幕组省略） */
  const main = parts.find((p) => hasCjk(p) && p.length >= 2 && p !== raw);
  if (main && !full.includes(main)) full.push(main);
  if (latinTitle) full.push(latinTitle);
  return { cjkWords: cjkOnly, latinWords, year, fullTitles: full };
}

/** 归一化"用来做包含判断"的串（保留中日韩，去标点） */
function squash(s: string): string {
  return String(s || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, '');
}

/**
 * 明显是衍生内容的关键词。
 *
 * 判断前会先把 `.` / `_` / `-` 归一成空格（见 [passesRelevanceGate]）：
 * 真实字幕文件名是 `The.Shawshank.Redemption.Behind.the.Scenes.chs.srt`，
 * 用 `\s` 只匹配空格会把这条漏过去（实测）。
 */
const DERIVATIVE_RE = /\b(?:cast interviews?|behind the scenes?|making of|deleted scenes?|bloopers?|featurettes?|trailers?|teasers?|sample|the science of|discovery channel)\b|花絮|预告|幕后|混剪|解说|影评|片花|纪录片/i;

/* ---------------- 续集编号（"第几部"） ---------------- */

const ROMAN_INSTALLMENT: Record<string, number> = { ii: 2, iii: 3, iv: 4, v: 5, vi: 6 };
const WORD_INSTALLMENT: Record<string, number> = { two: 2, three: 3, four: 4, five: 5, six: 6 };

/**
 * **片名尾部的续集编号**（`流浪地球2` / `Dune Part Two` / `... Earth II`）。
 *
 * 为什么要它：`流浪地球2` 搜出来一大片 `流浪地球.2019`（第一部）。
 * 中文核心词不命中（`流浪地球2` ≠ `流浪地球`），但**拉丁核心词会命中**
 * （`Wandering` / `Earth` 是同一个 IP），于是第一部就混进来了。
 * 编号不一致 = 换了一部片，必须拒。
 */
export function titleInstallment(raw: string): number | null {
  const s = normalizeTitle(raw);
  if (!s) return null;
  const toks = s.split(' ').filter(Boolean);
  /** 剥离尾部 4 位上映年份（如 `流浪地球2 2023` → `流浪地球2`），避免续集硬闸被年份绕过 */
  while (toks.length > 1 && /^(?:19|20)\d{2}$/.test(toks[toks.length - 1] ?? '')) {
    toks.pop();
  }
  const last = toks[toks.length - 1] || '';
  if (ROMAN_INSTALLMENT[last]) return ROMAN_INSTALLMENT[last]!;
  if (WORD_INSTALLMENT[last]) return WORD_INSTALLMENT[last]!;
  if (/^[0-9]{1,2}$/.test(last)) {
    const n = Number(last);
    if (n >= 2 && n <= 9) return n;
  }
  /** `流浪地球2` / `沙丘2` —— 汉字紧邻一位数字（`1917` 这种纯数字片名不算） */
  if (/[\u4e00-\u9fff][0-9]$/.test(last)) {
    const n = Number(last.slice(-1));
    if (n >= 2 && n <= 9) return n;
  }
  const dj = /第([0-9]{1,2})[部季]/.exec(s);
  if (dj) {
    const n = Number(dj[1]);
    if (n >= 2 && n <= 9) return n;
  }
  return null;
}

/** 去掉尾部续集编号的基名（`流浪地球2` → `流浪地球`，`... Earth II` → `... earth`） */
export function baseTitle(raw: string): string {
  const s = normalizeTitle(raw);
  if (!s) return '';
  const toks = s.split(' ').filter(Boolean);
  while (toks.length > 1 && /^(?:19|20)\d{2}$/.test(toks[toks.length - 1] ?? '')) {
    toks.pop();
  }
  const last = toks[toks.length - 1] ?? '';
  if (ROMAN_INSTALLMENT[last] || WORD_INSTALLMENT[last] || /^[0-9]{1,2}$/.test(last)) {
    toks.pop();
  } else if (/[\u4e00-\u9fff][0-9]$/.test(last)) {
    toks[toks.length - 1] = last.slice(0, -1);
  }
  return toks.join(' ').trim();
}

/**
 * **候选里紧跟片名基词的那个编号**。
 *
 * 只认"基词后面紧邻"的数字/罗马数字 —— 全串扫数字会把
 * `...-简体中英01.ass` 的 `01` 当成第一部（实测踩过），
 * 也会把年份 `2019` 的 `20` 当成编号（所以带 `(?![0-9])`）。
 */
function installmentNear(hayRaw: string, bases: readonly string[]): number | null {
  const s = hayRaw.replace(/[._-]+/g, ' ').replace(/\s+/g, ' ');
  for (const base of bases) {
    const b = String(base || '').trim();
    if (b.length < 2) continue;
    const esc = b.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`${esc}\\s*(?:part\\s*)?([0-9]{1,2}|ii|iii|iv|v|vi|two|three|four|five|six)(?![0-9a-z])`, 'i');
    const m = re.exec(s);
    if (!m) continue;
    const tok = String(m[1] || '').toLowerCase();
    if (/^[0-9]{1,2}$/.test(tok)) {
      const n = Number(tok);
      if (n >= 2 && n <= 9) return n;
      continue;
    }
    if (ROMAN_INSTALLMENT[tok]) return ROMAN_INSTALLMENT[tok]!;
    if (WORD_INSTALLMENT[tok]) return WORD_INSTALLMENT[tok]!;
  }
  return null;
}

export interface RelevanceVerdict {
  readonly ok: boolean;
  /** 拒绝原因（诊断/日志用，最长一句） */
  readonly reason: string;
}

/**
 * **只做"衍生内容 / 哈希名"这一层的剔除**（精确通道用）。
 *
 * 走 IMDb ttId 的两条通道已经按 ID 锁死了片子，不需要再验片名
 * （片名字段可能是任意语言，硬验会误杀）；但花絮/预告/纯哈希名
 * 依旧要挡掉 —— 实测 Stremio 会返回 `Behind.the.Scenes` 这类条目。
 */
export function isDerivativeOrHash(name: string): boolean {
  const raw = String(name || '');
  const stem = raw.replace(/^.*[\\/]/, '').replace(/\.[a-z0-9]{2,5}$/i, '').trim();
  if (/^[0-9a-f]{16,}$/i.test(stem)) return true;
  return DERIVATIVE_RE.test(raw.replace(/[._-]+/g, ' '));
}

/**
 * **硬相关性判定**（纯函数，全量单测覆盖）。
 *
 * `haystacks` 是候选的若干名字字段（三者任一命中即可）。
 */
export function passesRelevanceGate(
  target: RelevanceTarget,
  haystacks: readonly string[],
): RelevanceVerdict {
  const hayRaw = haystacks.filter(Boolean).join(' ');
  const hay = squash(hayRaw);
  if (!hay) return { ok: false, reason: '候选没有片名/文件名' };

  /**
   * **纯哈希名直接拒**：`33F15E4CAB488B01F9B79E154342E9AA52F53EFA.ass`
   * 这种名字连片名都没有，只能靠"搜索词碰巧匹配到"混进来（实测混进
   * 流浪地球2 的结果里）。**除非里面有片名的整串/核心词**。
   */
  const stem = hayRaw.replace(/^.*[\\/]/, '').replace(/\.[a-z0-9]{2,5}$/i, '');
  if (/^[0-9a-f]{16,}$/i.test(stem.trim())) return { ok: false, reason: '纯哈希文件名，无法证明是这部片' };

  /**
   * ③ 衍生内容先拒。
   * 把 `.` `_` `-` 归一成空格再匹配 —— 字幕文件名几乎全是点分，
   * 不归一的话 `Behind.the.Scenes` 会漏过 `\b` 词边界。
   */
  const spaced = hayRaw.replace(/[._-]+/g, ' ');
  if (DERIVATIVE_RE.test(spaced)) return { ok: false, reason: '花絮/预告类条目' };

  const cjkWords = (target.cjkWords ?? []).filter((w) => w.length >= 2);
  const latinWords = (target.latinWords ?? []).filter((w) => w.length >= 3);

  /** ① 核心词命中：中文走子串，拉丁词必须按词边界匹配且多词片名要求命中 ≥2 词（防止 `sun` 匹配 `Sunset`） */
  let wordHit = false;
  let hitWord = '';
  for (const w of cjkWords) {
    /** 中文词直接子串判断（`流浪地球` 命中 `流浪地球2`） */
    if (hayRaw.includes(w)) { wordHit = true; hitWord = w; break; }
  }
  if (!wordHit && latinWords.length > 0) {
    const hayTokens = new Set(
      hayRaw
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .split(' ')
        .filter(Boolean),
    );
    const matchedLatin = latinWords.filter((w) => {
      const nw = w.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
      return nw.length >= 3 && hayTokens.has(nw);
    });
    const need = latinWords.length >= 2 ? Math.min(2, Math.ceil(latinWords.length * 0.6)) : 1;
    if (matchedLatin.length >= need) {
      wordHit = true;
      hitWord = matchedLatin[0]!;
    }
  }

  /**
   * **整串包含**：很强的证据（`The.Shawshank.Redemption.1994...` 里
   * 完整出现 `theshawshankredemption`）。整串命中可以直接放行，
   * 不必要求单核心词 —— 因为整串比任何一个词都更能证明是这部片。
   */
  let fullHit = false;
  for (const t of target.fullTitles ?? []) {
    const q = squash(t);
    if (q.length >= 4 && hay.includes(q)) { fullHit = true; break; }
  }

  if (!wordHit && !fullHit) {
    return { ok: false, reason: '片名核心词一个都没命中' };
  }

  /**
   * **② 续集编号必须对得上**（v4.2.3 实测补上）。
   *
   * `流浪地球2` 会搜出一大片 `流浪地球`（2019 第一部）：中文核心词不命中，
   * 但拉丁核心词 `Wandering`/`Earth` 命中（同一个 IP），第一部就这样混进来。
   * 所以当**目标是续集（第 N 部，N≥2）**时，候选必须能证明自己是第 N 部：
   * 要么紧跟片名基词的编号 = N，要么完整片名整串出现。两者都没有 → 疑似前作，拒。
   */
  const wantInst = titleInstallment(String(target.fullTitles?.[0] || target.cjkWords?.[0] || ''));
  if (wantInst && wantInst >= 2) {
    const bases = [
      baseTitle(String(target.fullTitles?.[0] || '')),
      baseTitle(String(target.fullTitles?.[1] || '')),
      baseTitle(String(target.latinWords?.join(' ') || '')),
      String(target.cjkWords?.[0] || ''),
    ].filter((b) => b.length >= 2);
    const got = installmentNear(hayRaw, bases);
    if (got !== wantInst && !fullHit) {
      return { ok: false, reason: got === null ? `没写第几部，疑似第 1 部（要第 ${wantInst} 部）` : `是第 ${got} 部，不是第 ${wantInst} 部` };
    }
  }

  /** ② 年份（候选带年份才算，且要求差 ≤ 2） */
  const wantYear = String(target.year || '');
  if (/^\d{4}$/.test(wantYear)) {
    const years = [...hayRaw.matchAll(/\b((?:19|20)\d{2})\b/g)].map((m) => Number(m[1]));
    if (years.length) {
      const near = years.some((y) => Math.abs(y - Number(wantYear)) <= 2);
      if (!near) {
        return { ok: false, reason: `年份对不上（目标 ${wantYear}，候选 ${years.slice(0, 3).join('/')}）` };
      }
    }
  }

  return { ok: true, reason: `命中「${hitWord || '完整片名'}」` };
}

/* ============================================================
   ⑤ 多源合并 + 排序
   ============================================================ */

/** 中文/双语优先 → 精确版本/IMDb → 格式 → 来源评分 */
export function sortCandidates(items: readonly SubtitleCandidate[]): SubtitleCandidate[] {
  const langRank = (lang: string): number => {
    if (lang === '简体') return 0;
    if (lang === '双语') return 1;
    if (lang === '繁体') return 2;
    if (lang === '英文') return 5;
    return 4;
  };
  const fmtRank = (fmt: string): number => {
    const f = String(fmt || '').toLowerCase();
    if (f === 'ass' || f === 'ssa') return 0;
    if (f === 'srt') return 1;
    return 3;
  };
  const srcRank = (src: string): number => {
    if (/迅雷/.test(src)) return 0;
    if (/OpenSubtitles/.test(src)) return 1;
    return 2;
  };
  return [...items].sort((a, b) => {
    const la = langRank(a.lang); const lb = langRank(b.lang);
    if (la !== lb) return la - lb;
    const sa = srcRank(a.source); const sb = srcRank(b.source);
    if (sa !== sb) return sa - sb;
    const fa = fmtRank(a.format); const fb = fmtRank(b.format);
    if (fa !== fb) return fa - fb;
    return b.score - a.score;
  });
}

/**
 * **去重**：标题归一化后完全相同（含同一条被两个源都返回）只留一条。
 * 保留排序靠前的那条（中文优先）。
 */
export function dedupeCandidates(items: readonly SubtitleCandidate[]): SubtitleCandidate[] {
  const seen = new Set<string>();
  const out: SubtitleCandidate[] = [];
  for (const it of items) {
    const key = `${normalizeTitle(it.title)}|${it.lang}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(it);
  }
  return out;
}

/* ============================================================
   ⑥ 精确 IMDb 通道
   ============================================================ */

/** 用 Suggest 拿 ttId；拿不到返回 null */
export async function resolveImdbId(
  c: RateLimitedHttpClient,
  title: string,
  year = '',
): Promise<{ hit: ImdbHit; stat: SubtitleSourceStat } | null> {
  const t0 = Date.now();
  const url = suggestUrl(title);
  if (!url) return null;
  if (isOffline()) return null;

  const r = await c.request(url, {
    headers: { 'User-Agent': 'StarbaseV3/4.2.3', Accept: 'application/json' },
    /** 建议接口给足超时（它偶尔慢） */
    hostKey: 'v3.sg.media-imdb.com',
  });
  if (!r.ok) return null;
  if (r.data.status !== 200) return null;
  let json: unknown;
  try { json = JSON.parse(r.data.text); } catch { return null; }
  const hit = pickBestSuggestion(parseSuggestJson(json), title, year);
  if (!hit) return null;
  return {
    hit,
    stat: {
      id: 'imdb', name: 'IMDb 精确检索', ok: true, count: 1,
      elapsedMs: Date.now() - t0, error: '',
    },
  };
}

/**
 * **Stremio OpenSubtitles v3**（按 ttId 精确命中）。
 *
 * 实测 `tt0816692` → 98 条、其中中文（zht）1 条，直链可直接下。
 * 剧集走 `/subtitles/series/<ttId>:<season>:<episode>.json`。
 */
export async function searchStremioExact(
  c: RateLimitedHttpClient,
  hit: ImdbHit,
  episode: { season: number; episode: number } | null,
): Promise<{ items: SubtitleCandidate[]; stat: SubtitleSourceStat; subs: StremioSub[] }> {
  const t0 = Date.now();
  const stat = (ok: boolean, count: number, error = ''): SubtitleSourceStat => ({
    id: 'stremio', name: 'OpenSubtitles (IMDb)', ok, count, elapsedMs: Date.now() - t0, error,
  });
  if (isOffline()) return { items: [], stat: stat(false, 0, '离线模式不允许联网搜索'), subs: [] };

  const id = String(hit.imdbId || '').trim();
  if (!isImdbId(id)) return { items: [], stat: stat(false, 0, '没有精确 IMDb ID'), subs: [] };

  const path = episode
    ? `series/${id}:${episode.season}:${episode.episode}`
    : `movie/${id}`;
  const url = `https://opensubtitles-v3.strem.io/subtitles/${path}.json`;
  const r = await c.request(url, {
    headers: { 'User-Agent': 'StarbaseV3/4.2.3', Accept: 'application/json' },
    hostKey: 'opensubtitles-v3.strem.io',
  });
  if (!r.ok) return { items: [], stat: stat(false, 0, r.error.message), subs: [] };
  if (r.data.status !== 200) return { items: [], stat: stat(false, 0, `上游返回 ${r.data.status}`), subs: [] };

  let json: unknown;
  try { json = JSON.parse(r.data.text); } catch { return { items: [], stat: stat(false, 0, '返回的不是 JSON'), subs: [] }; }
  const subs = parseStremioJson(json).filter((s) => !!s.url);
  const cn = subs.filter((s) => isChineseLang(String(s.lang || '')));

  const items: SubtitleCandidate[] = cn.map((s) => {
    const rawId = String(s.id || s.url || '').trim();
    const name = String(s.subtitleFileName || s.movieReleaseName || rawId);
    const key = `stremio:${rawId}`;
    if (s.url) stremioUrlById.set(key, String(s.url));
    return {
      id: key,
      title: name,
      source: 'OpenSubtitles (IMDb)',
      lang: stremioLangLabel(String(s.lang || ''), name),
      format: (() => {
        const m = /\.([a-z0-9]{2,5})$/i.exec(name);
        return m ? m[1]!.toLowerCase() : 'srt';
      })(),
      sizeBytes: 0,
      score: 60,
      detailUrl: '',
    };
  }).sort((a, b) => b.score - a.score);

  return { items, stat: stat(true, items.length), subs: cn };
}

/**
 * **OpenSubtitles legacy 精确 ID 端点**（`imdbid-` 代替模糊 `query-`）。
 *
 * 实测 `imdbid-0111161` → 8 条全是 `The.Shawshank.Redemption.1994...`，
 * 年份与片名 100% 吻合 —— 这就是"彻底消灭串片"的那条通道。
 */
export async function searchOpenSubtitlesByImdb(
  c: RateLimitedHttpClient,
  hit: ImdbHit,
): Promise<{ items: SubtitleCandidate[]; stat: SubtitleSourceStat; entries: OsEntry[] }> {
  const t0 = Date.now();
  const stat = (ok: boolean, count: number, error = ''): SubtitleSourceStat => ({
    id: 'opensubtitles-imdb', name: 'OpenSubtitles', ok, count, elapsedMs: Date.now() - t0, error,
  });
  if (isOffline()) return { items: [], stat: stat(false, 0, '离线模式不允许联网搜索'), entries: [] };

  const num = imdbNumeric(hit.imdbId);
  if (!num) return { items: [], stat: stat(false, 0, 'IMDb ID 不合法'), entries: [] };

  const url = `https://rest.opensubtitles.org/search/imdbid-${num}/sublanguageid-chi/zht`;
  const r = await c.request(url, {
    headers: {
      'User-Agent': 'StarbaseV3/4.2.3',
      'X-User-Agent': 'StarbaseV3',
      Accept: 'application/json',
    },
    hostKey: 'rest.opensubtitles.org',
  });
  if (!r.ok) return { items: [], stat: stat(false, 0, r.error.message), entries: [] };
  if (r.data.status !== 200) return { items: [], stat: stat(false, 0, `上游返回 ${r.data.status}`), entries: [] };

  let arr: unknown;
  try { arr = JSON.parse(r.data.text); } catch { return { items: [], stat: stat(false, 0, '返回的不是 JSON'), entries: [] }; }
  if (!Array.isArray(arr)) return { items: [], stat: stat(false, 0, '返回结构不是数组'), entries: [] };

  const entries = (arr as OsEntry[]).slice(0, 40);
  const items: SubtitleCandidate[] = [];
  for (const e of entries) {
    const id = String(e.IDSubtitleFile || '').trim();
    const link = String(e.SubDownloadLink || '').trim();
    const name = String(e.SubFileName || '').trim();
    if (!id || !link || !name) continue;
    items.push({
      id,
      title: name,
      source: 'OpenSubtitles',
      lang: langLabel(String(e.SubLanguageID || '')),
      format: (() => {
        const f = String(e.SubFormat || '').toLowerCase().trim();
        if (f) return f;
        const m = /\.([a-z0-9]{2,5})$/i.exec(name);
        return m ? m[1]!.toLowerCase() : 'srt';
      })(),
      sizeBytes: Number(e.SubSize || 0) || 0,
      /** 精确 ID 命中给高分（同片内的排序仍按语言/格式优先） */
      score: 80,
      detailUrl: `https://www.opensubtitles.org/en/subtitles/${id}`,
    });
  }
  return { items, stat: stat(true, items.length), entries };
}

/* ============================================================
   ⑦ 线程解析（片名 → 检索词）
   ============================================================ */

export interface ResolveNameResult {
  /** 实际用于检索的英文原名（换不出来就退回原词） */
  readonly query: string;
  /** 年份 */
  readonly year: string;
  /** 是否换成了英文原名 */
  readonly translated: boolean;
}

/**
 * **片名 → 首选检索词**（v4.2.1 的 3 级策略第一、二级）。
 *
 * 顺序：
 *  ① 原串里本身带外文名（`Inside the Wandering Earth II.2024`）→
 *     直接抽外文名，**不再把中文和外文糊在一起搜**；
 *  ② 纯中文名 → 走豆瓣 `lookup` 取 `originalTitle + year`；
 *  ③ 豆瓣也没给原名 → 退回中文词本身（OpenSubtitles 的全文匹配虽然会偏，
 *     但至少不是 0 条，且后面的年份过滤能挡掉大部分无关片）。
 *
 * `lookup` 由 IPC 层注入（那里有 `DiscoverService`），保持本模块可单测。
 */
export async function resolveEnglishName(
  lookup: ((kw: string) => Promise<{ title: string; year?: string; originalTitle?: string } | null>) | null,
  keyword: string,
): Promise<ResolveNameResult> {
  const cleaned = cleanKeyword(keyword);

  /**
   * **第 ① 级：原串自带外文名**。
   * 注意要在 `splitQueryYear` 之前做 —— 外文名里本身可能带年份。
   */
  const latin = extractLatinTitle(keyword) || extractLatinTitle(cleaned);
  const { query, year } = splitQueryYear(cleaned);
  if (latin && latin.length >= 4) {
    return { query: latin, year, translated: true };
  }

  /** 纯中文才需要查豆瓣 */
  if (!lookup || !hasCjk(query)) return { query, year, translated: false };

  try {
    const hit = await lookup(query);
    if (!hit) return { query, year, translated: false };
    const orig = String(hit.originalTitle || '').trim();
    if (orig && /[A-Za-z]{3}/.test(orig)) {
      return {
        query: orig.replace(/[\/|]/g, ' ').replace(/\s+/g, ' ').trim(),
        year: year || hit.year || '',
        translated: true,
      };
    }
    /** 第 ③ 级：豆瓣也没给原名 → 用中文词 + 豆瓣年份（年份过滤能救回不少） */
    return { query, year: year || hit.year || '', translated: false };
  } catch { return { query, year, translated: false }; }
}

/* ============================================================
   ⑧ 在线搜索（多源合并 + 硬闸）
   ============================================================ */

export interface SearchOnlineOptions {
  readonly lookup?: ((kw: string) => Promise<{ title: string; year?: string; originalTitle?: string } | null>) | null;
  /** 注入的搜索实现（全量单测用；默认走真网络） */
  readonly deps?: {
    readonly searchXunleiImpl?: typeof searchXunlei;
    readonly searchOpenSubtitlesImpl?: typeof searchOpenSubtitles;
    readonly resolveImdbIdImpl?: typeof resolveImdbId;
    readonly searchStremioExactImpl?: typeof searchStremioExact;
    readonly searchOpenSubtitlesByImdbImpl?: typeof searchOpenSubtitlesByImdb;
    readonly client?: RateLimitedHttpClient;
  };
}

/**
 * **在线搜索**（v4.2.3：三源合并 + 硬相关性闸）。
 *
 * 流程：
 *  1. 解析出「中文原名 + 英文原名 + 年份」；
 *  2. **并行**打三类源：
 *     · 迅雷（原始文件名 + 清洗中文名 + 英文名，最多 3 个查询词）；
 *     · IMDb Suggest → ttId → Stremio v3（按 ID 精确）；
 *     · IMDb Suggest → ttId → OpenSubtitles `imdbid-`（按 ID 精确）；
 *     · OpenSubtitles 关键词（兜底，**必过硬闸**）；
 *  3. 合并去重 → 中文优先排序 → 返回。
 *
 * 全部过滤后为 0 条时 `items` 为空、`noResultNote` 给出明确的下一步提示，
 * **绝不返回别的电影的字幕**。
 */
export async function searchOnline(
  keyword: string,
  opts: SearchOnlineOptions = {},
): Promise<SubtitleSearchResult & { resolved?: ResolveNameResult }> {
  const offline = isOffline();
  const cleaned = cleanKeyword(keyword);
  if (!cleaned) {
    return {
      query: '', sources: [], items: [],
      stats: [{ id: 'xunlei', name: '迅雷字幕', ok: false, count: 0, elapsedMs: 0, error: '搜索词为空' }],
      offlineBlocked: offline,
    };
  }
  if (offline) {
    return {
      query: cleaned, sources: [], items: [],
      stats: [
        { id: 'xunlei', name: '迅雷字幕', ok: false, count: 0, elapsedMs: 0, error: '离线模式不允许联网搜索' },
        { id: 'stremio', name: 'OpenSubtitles (IMDb)', ok: false, count: 0, elapsedMs: 0, error: '离线模式不允许联网搜索' },
        { id: 'opensubtitles', name: 'OpenSubtitles', ok: false, count: 0, elapsedMs: 0, error: '离线模式不允许联网搜索' },
      ],
      offlineBlocked: true,
    };
  }

  const d = opts.deps ?? {};
  const c = d.client ?? httpClient(false);
  /** 传原始 keyword 给 resolveEnglishName，避免 `中文 (2026) English Title` 在 cleanKeyword 时先丢失外文名 */
  const resolved = await resolveEnglishName(opts.lookup ?? null, keyword);
  const episode = extractEpisode(keyword);

  /**
   * 相关性目标：中文核心词（原始关键词）+ 拉丁核心词（解析后的原名）+ 年份。
   * 关键词源（OpenSubtitles query-）必须过这个闸。
   */
  const target = makeRelevanceTarget(cleaned, resolved.query, resolved.year);

  /** 迅雷的查询词：原始文件名（带发布组，利于精确匹配）+ 清洗名 + 英文名，去重 */
  const rawStem = String(keyword || '').replace(/^.*[\\/]/, '').replace(/\.(mkv|mp4|avi|mov|webm|ts|m2ts)$/i, '').trim();
  const xunleiQueries = [...new Set([rawStem, cleaned, resolved.query].filter((x) => x && x.length >= 2))].slice(0, 3);

  const runXunlei = d.searchXunleiImpl ?? searchXunlei;
  const runOs = d.searchOpenSubtitlesImpl ?? searchOpenSubtitles;
  const runResolve = d.resolveImdbIdImpl ?? resolveImdbId;
  const runStremio = d.searchStremioExactImpl ?? searchStremioExact;
  const runOsImdb = d.searchOpenSubtitlesByImdbImpl ?? searchOpenSubtitlesByImdb;

  /**
   * **串行 vs 并行**：字幕站对并发很敏感（1500~2500ms 同域间隔已经在
   * `RateLimitedHttpClient` 里了）。真正并行的只有"不同域"的那几条，
   * 迅雷的三个查询词串行（同一域，间隔由客户端保证）。
   */
  const stats: SubtitleSourceStat[] = [];
  const collected: SubtitleCandidate[] = [];

  /**
   * **跨域并发**（v4.2.5）：迅雷 / IMDb / OpenSubtitles 三个域互不相干，
   * 旧实现串行 await 导致"迅雷 3 个查询词跑完才轮到 IMDb"，总耗时 8~12 秒。
   * 同域请求仍由各源自己的串行队列/限速器保证（不并发打同一个站）。
   */
  const imdbP = (async () => {
    const out = {
      stats: [] as SubtitleSourceStat[],
      items: [] as SubtitleCandidate[],
      enFallback: [] as SubtitleCandidate[],
      entries: new Map<string, OsEntry>(),
    };
    const imdbRes = await runResolve(c, resolved.query, resolved.year).catch(() => null);
    if (!imdbRes) return out;
    out.stats.push(imdbRes.stat);
    const [stremio, osImdb] = await Promise.all([
      runStremio(c, imdbRes.hit, episode).catch(() => ({ items: [], stat: { id: 'stremio', name: 'OpenSubtitles (IMDb)', ok: false, count: 0, elapsedMs: 0, error: '通道异常' }, subs: [] })),
      runOsImdb(c, imdbRes.hit).catch(() => ({ items: [], stat: { id: 'opensubtitles-imdb', name: 'OpenSubtitles', ok: false, count: 0, elapsedMs: 0, error: '通道异常' }, entries: [] })),
    ]);
    out.stats.push(stremio.stat, osImdb.stat);
    /** 精确通道：已按 ttId 锁片，只剔花絮/预告/哈希名 */
    const cleanAll = [...stremio.items, ...osImdb.items].filter((x) => !isDerivativeOrHash(x.title));
    out.items.push(...cleanAll.filter((x) => /简体|繁体|双语/.test(x.lang)));
    out.enFallback.push(...cleanAll.filter((x) => x.lang === '英文'));
    for (const e of osImdb.entries) out.entries.set(String(e.IDSubtitleFile || ''), e);
    return out;
  })();

  const kwP = (async () => {
    const out = {
      stats: [] as SubtitleSourceStat[],
      items: [] as SubtitleCandidate[],
      enFallback: [] as SubtitleCandidate[],
      entries: new Map<string, OsEntry>(),
      note: '',
    };
    const emptyOs = {
      items: [] as SubtitleCandidate[],
      stat: { id: 'opensubtitles', name: 'OpenSubtitles', ok: false, count: 0, elapsedMs: 0, error: '通道异常' } as SubtitleSourceStat,
      entries: [] as OsEntry[],
    };
    let r = await runOs(c, resolved.query, {
      ...(resolved.year ? { year: resolved.year } : {}),
      extraNames: resolved.translated ? [cleaned] : [],
      offline,
    }).catch(() => emptyOs);
    out.stats.push(r.stat);
    /** 2026 新片在 OpenSubtitles 常挂电影节前一年份：带 movieyear 0 条时自动去年份补查一次（仍过相关性硬闸） */
    if (!r.items.length && resolved.year && !offline) {
      const r2 = await runOs(c, resolved.query, {
        extraNames: resolved.translated ? [cleaned] : [],
        offline,
      }).catch(() => emptyOs);
      if (r2.items.length) {
        r = r2;
        out.stats.push(r2.stat);
      }
    }
    /**
     * **硬闸**：逐条证明"是不是这部片"。
     * 这是「搜出来全是错片」的根治点 —— 没过闸的一条都不留。
     */
    let rejected = 0;
    const passed: SubtitleCandidate[] = [];
    for (const item of r.items) {
      const e = r.entries.find((x) => String(x.IDSubtitleFile || '') === item.id);
      const hay = [item.title, String(e?.MovieReleaseName || ''), String(e?.MovieName || '')];
      const v = passesRelevanceGate(target, hay);
      if (v.ok) passed.push(item);
      else rejected++;
    }
    if (rejected) rlog('subtitle', `OpenSubtitles 关键词源：${rejected} 条因相关性不符被丢弃`);
    out.items.push(...passed.filter((x) => /简体|繁体|双语/.test(x.lang)));
    out.enFallback.push(...passed.filter((x) => x.lang === '英文'));
    for (const e of r.entries) out.entries.set(String(e.IDSubtitleFile || ''), e);
    if (!passed.length && r.items.length) out.note = `已过滤 ${rejected} 条无关影片的字幕`;
    return out;
  })();

  /** ① 迅雷（中文第一源） */
  let xunleiEntries: XunleiEntry[] = [];
  const xunleiEnFallback: SubtitleCandidate[] = [];
  {
    const perQuery: SubtitleCandidate[] = [];
    let okAny = false;
    let lastErr = '';
    /** 迅雷条目 id → 原始条目（回捞时还要看它的 `name`/`languages`） */
    const byId = new Map<string, XunleiEntry>();
    for (let qi = 0; qi < xunleiQueries.length; qi++) {
      const q = xunleiQueries[qi]!;
      if (qi > 0 && !offline) {
        await new Promise((r) => setTimeout(r, XUNLEI_GAP_MS));
      }
      const r = await runXunlei(q, { wantNames: [cleaned, resolved.query].filter(Boolean), offline });
      stats.push({ ...r.stat, name: r.stat.name });
      if (r.stat.ok) okAny = true;
      if (r.stat.error) lastErr = r.stat.error;
      xunleiEntries = xunleiEntries.concat(r.entries);
      for (const e of r.entries) {
        const id = `xunlei:${String(e.gcid || e.cid || '').trim() || String(e.name || '').trim()}`;
        byId.set(id, e);
      }
      perQuery.push(...r.items);
    }
    let xlRejected = 0;
    const cn: SubtitleCandidate[] = [];
    for (const x of perQuery) {
      const e = byId.get(x.id);
      const hay = [x.title, String(e?.name || '')];
      const v = passesRelevanceGate(target, hay);
      if (!v.ok) { xlRejected++; continue; }
      if (/简体|繁体|双语/.test(x.lang)) cn.push(x);
      else if (x.lang === '英文') xunleiEnFallback.push(x);
    }
    if (xlRejected) rlog('subtitle', `迅雷字幕：${xlRejected} 条因相关性不符被丢弃`);
    collected.push(...cn);
    if (!okAny) {
      stats.push({ id: 'xunlei', name: '迅雷字幕', ok: false, count: 0, elapsedMs: 0, error: lastErr || '全部查询词都没成' });
    }
  }

  /** ② + ③ 等并行任务收口（与迅雷同时开跑，这里只等结果） */
  const [imdbPart, kwPart] = await Promise.all([imdbP, kwP]);
  stats.push(...imdbPart.stats, ...kwPart.stats);
  collected.push(...imdbPart.items, ...kwPart.items);
  /** 精确通道 + 关键词源的条目合并保留（带上限 LRU 淘汰，防止并发搜索互踩） */
  for (const [k, v] of imdbPart.entries) lastEntries.set(k, v);
  for (const [k, v] of kwPart.entries) lastEntries.set(k, v);
  trimMap(lastEntries, 400);
  trimMap(stremioUrlById, 400);
  const keywordFallbackNote = kwPart.note;

  rememberXunleiEntries(xunleiEntries);

  /** ④ 合并 → 去重 → 排序；若 0 条中字，用同片英文字幕兜底（2026 新片实用救场） */
  let items = dedupeCandidates(collected);
  let fallbackEnUsed = false;
  if (!items.length) {
    const enAll = dedupeCandidates([...imdbPart.enFallback, ...kwPart.enFallback, ...xunleiEnFallback]);
    if (enAll.length) {
      items = enAll;
      fallbackEnUsed = true;
    }
  }
  items = sortCandidates(items);

  const okSources = [...new Set(stats.filter((s) => s.ok && s.count > 0).map((s) => s.name))];
  const totalRaw = stats.reduce((n, s) => n + s.count, 0);

  let note = '';
  if (fallbackEnUsed) {
    note = `暂未找到《${cleaned}》的在线中文字幕，已为你列出同片英文字幕（也可点下方「去中文站」手动下载）。`;
  } else if (!items.length) {
    note = keywordFallbackNote
      ? `未找到《${cleaned}》的在线中文字幕（${keywordFallbackNote}）。可修改关键词，或点下方「去中文站」下载后直接把字幕文件拖进窗口。`
      : `未找到《${cleaned}》的在线中文字幕。可修改关键词（试试英文原名），或点下方「去中文站」下载后直接把字幕文件拖进窗口。`;
  }

  rlog('subtitle', `在线搜字幕「${cleaned}」→ 原始 ${totalRaw} 条 → 可用 ${items.length} 条（源：${okSources.join('/') || '无'}）`);

  return {
    query: resolved.query,
    sources: okSources,
    items,
    stats,
    offlineBlocked: false,
    ...(note ? { noResultNote: note, fallbackNote: note } : {}),
    resolved,
  };
}

/* ============================================================
   ⑨ 在线挂载
   ============================================================ */

/**
 * **在线挂载**：按候选 id 回捞直链 → 下载 → 转 UTF-8 → 落盘。
 *
 * 三类候选的 id 前缀区分来源：
 *  · `xunlei:<gcId>` → 迅雷直链；
 *  · `stremio:<id>`  → Stremio 直链；
 *  · 其它（纯数字）  → OpenSubtitles，走 `SubDownloadLink` + gunzip。
 */
export async function mountOnline(id: string): Promise<SubtitleMountResult | { error: string }> {
  if (isOffline()) return { error: '离线模式（STARBASE_OFFLINE=1）不允许联网下载字幕' };
  const key = String(id || '').trim();
  if (!key) return { error: '没有指定要下载的字幕' };

  /** ① 迅雷 */
  if (key.startsWith('xunlei:')) {
    const url = peekXunleiUrl(key);
    if (!url) return { error: '这条字幕的搜索记录已过期，请重新搜索' };
    const name = peekXunleiName(key) || 'xunlei.srt';
    const r = await downloadXunlei(url, name);
    if ('error' in r) return r;
    return prepareFromBytes(r.name, r.bytes, '简体 · 迅雷');
  }

  /** ② Stremio */
  if (key.startsWith('stremio:')) {
    const url = stremioUrlById.get(key);
    if (!url) return { error: '这条字幕的搜索记录已过期，请重新搜索' };
    if (!isAllowedStremioDownloadUrl(url)) {
      return { error: `字幕下载地址不在允许域（${url.slice(0, 60)}）` };
    }
    const r = await httpClient(false).request(url, {
      headers: { 'User-Agent': 'StarbaseV3/4.2.3', Accept: '*/*' },
    });
    if (!r.ok) return { error: r.error.message };
    if (r.data.status !== 200) return { error: `下载返回 ${r.data.status}` };
    if (!r.data.rawBytes.length) return { error: '下载到 0 字节' };
    if (r.data.rawBytes.length > MAX_SUBTITLE_BYTES) return { error: '字幕文件超过 16MB' };
    let rawBytes: Uint8Array = r.data.rawBytes;
    if (rawBytes.length > 2 && rawBytes[0] === 0x1f && rawBytes[1] === 0x8b) {
      try { rawBytes = new Uint8Array(gunzipSync(rawBytes)); } catch { /* 保持原文 */ }
    }
    const extMatch = /\.(srt|ass|ssa|vtt)(?:\?|$)/i.exec(url);
    let ext = extMatch ? extMatch[1]!.toLowerCase() : '';
    if (!ext) {
      const head = new TextDecoder('utf-8').decode(rawBytes.subarray(0, 256)).trimStart();
      if (/^\[Script Info\]/i.test(head)) ext = 'ass';
      else if (/^WEBVTT\b/i.test(head)) ext = 'vtt';
      else ext = 'srt';
    }
    return prepareFromBytes(`stremio-${key.slice(8)}.${ext}`, rawBytes, '在线 · IMDb');
  }

  /** ③ OpenSubtitles */
  const entry = lastEntries.get(key);
  if (!entry) return { error: '这条字幕的搜索记录已过期，请重新搜索' };

  const r = await downloadOpenSubtitle(httpClient(false), entry);
  if ('error' in r) return r;
  const lang = langLabel(String(entry.SubLanguageID || ''));
  const label = `${lang} · 在线`;
  return prepareFromBytes(r.name, r.bytes, label);
}

/** 供 IPC 层在"没有搜索结果"时仍能挂载 */
export function peekEntry(id: string): OsEntry | undefined {
  return lastEntries.get(String(id || '').trim());
}

/* ============================================================
   ⑩ 夸克分享包内自带外挂字幕
   ============================================================ */

/**
 * **从夸克分享转存出来的字幕字节 → 本地可挂载字幕**（v4.2.0）。
 *
 * 调用点在 `ipc.ts` 的起播成功路径：`quark.takeBundledSubtitle()` 拿到
 * 网盘 fid 后，`quark.downloadOwnFile(fid)` 取字节，再走这里落盘。
 * **全程在后台跑，不阻塞首帧** —— 字幕晚 200ms 出来用户无感，
 * 但首帧卡 200ms 用户会以为卡了。
 */
export function prepareBundled(bytes: { name: string; bytes: Uint8Array }): SubtitleMountResult | { error: string } {
  return prepareFromBytes(bytes.name, bytes.bytes, `分享包内 · ${bytes.name}`);
}
