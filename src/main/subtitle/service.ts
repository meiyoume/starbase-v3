/**
 * **字幕服务**（v4.2.0）。
 *
 * 职责：
 *  ① **在线搜索**：OpenSubtitles legacy REST（本机实测唯一"零死链全自动"源）；
 *  ② **在线挂载**：下载 `.gz` → gunzip → 转 UTF-8 → 落盘 → `mpv sub-add`；
 *  ③ **本地字幕**：文件选择 / zip 解包挑最佳 / GB18030·GBK·UTF-16→UTF-8 转码；
 *  ④ **字幕延迟**：读写 mpv `sub-delay`。
 *
 * ## 在线源的最终结论（2026-12-13 本机严格串行探活 20 个候选）
 *
 * **采用：OpenSubtitles legacy REST** —— 零 key、零 cookie、零人机验证，
 * 搜索 + 下载 + 解压全链路实测通过（108308B / 1743 cue / 11680 中文字符）。
 * 细节见 `opensubtitles.ts` 文件头。
 *
 * **排除的真实原因**（不是"懒得接"，每条都本机打过）：
 *  · SubHD（+6 镜像）：搜索真实可用（37 条），但下载需
 *    **Cloudflare Turnstile + 微信关注公众号验证** → 人工门槛，不满足全自动；
 *  · zimuku.org：首页即「网站防火墙」验证码墙；
 *  · zimuku.net：跳到 `phara-tlb.com/zokvisitor` 广告跳转链；
 *  · 伪射手 assrt.net / 迅雷影音 sub.xmp.sandai.net / subtitlecat：`ECONNRESET`；
 *  · 迅雷 oracle / podnapisi：`ENOTFOUND`（域名不解析）；
 *  · A4K / yysub：连接超时（10.6~10.7s）；
 *  · subdl / OpenSubtitles 新 API：`not_authorized`（需要 key）；
 *  · OpenSubtitles XML-RPC：`401 Unauthorized`。
 *
 * 所以在线部分**只有一个源**，但它是真的能用的 —— 这比接十个点了必失败的源强。
 */
import { createHash } from 'node:crypto';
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
import type { RateLimitedHttpClient } from '../net/http-client';
import { decodeHtmlEntities } from '../../shared/html-entities';
import { rlog } from '../log/runtime-log';

/** 单条字幕文件大小上限（16MB）—— 再大就不是字幕了 */
const MAX_SUBTITLE_BYTES = 16 * 1024 * 1024;
/** zip 包大小上限（64MB）*/
const MAX_ZIP_BYTES = 64 * 1024 * 1024;

/** 最近一次挂载的记录（渲染层显示"当前字幕来自哪"） */
let lastPath = '';
let lastLabel = '';
/** 上一次在线搜索的原始条目（`mountOnline` 按 id 回捞，避免二次搜索） */
let lastEntries = new Map<string, OsEntry>();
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

  /** 年份之后的全部技术垃圾先切掉（保留年份本身） */
  let year = '';
  const tech = /\b((?:19|20)\d{2})\b[\s\S]*$/;
  const m = tech.exec(s);
  if (m) { year = m[1]!; s = s.slice(0, m.index); }

  /** 集号 */
  s = s
    .replace(/\bS\d{1,2}E\d{1,3}\b/gi, ' ')
    .replace(/\bE(?:P)?\d{1,3}\b/gi, ' ')
    .replace(/第\s*\d{1,3}\s*[集话話期]/g, ' ')
    .replace(/(^|[\s._-])\d{1,3}(?:v\d)?($|[\s._-])/g, ' ');

  s = s.replace(/[._]+/g, ' ').replace(/\s+/g, ' ').trim();

  /**
   * **画质/编码/发布组尾巴必须再洗一遍**（v4.2.0）。
   *
   * 上面只切了「年份之后」的部分，但真实文件名有两种排列：
   *  · `The.Movie.2026.2160p.WEB-DL`       → 年份在后，已被 tech regex 切掉；
   *  · `Breaking.Bad.S01E05.1080p.mkv`     → **没有年份**，`1080p/CAM/BluRay`
   *    这些词全留了下来，拿去检索必然跑偏（实测搜不到东西）。
   * 所以这里再按"技术词"逐段剔除，不管它出现在哪。
   */
  s = s
    .split(/\s+/)
    .filter((tok) => {
      const t = tok.toLowerCase();
      if (!t) return false;
      if (/^\d{3,4}[pi]$/.test(t)) return false;                       // 1080p / 2160i
      if (/^(4k|8k|uhd|hdr|hdr10|dv|dovi|sdr|3d|imax)$/.test(t)) return false;
      if (/^(bluray|blu-ray|bdrip|brrip|webrip|web-dl|webdl|hdtv|dvdrip|dvdscr|remux|cam|ts|tc|hdrip)$/.test(t)) return false;
      if (/^(x264|x265|h264|h265|hevc|avc|av1|10bit|8bit|hq)$/.test(t)) return false;
      if (/^(aac|ac3|dts|ddp?5?1|truehd|atmos|flac|mp3|dd5?1|ddp)$/.test(t)) return false;
      if (/^(proper|repack|remastered|internal|limited|extended|unrated|directors?\.?cut)$/.test(t)) return false;
      if (/^(yts|yify|rarbg|flux|ntg|framestor|sm737|intent|tgv)$/.test(t)) return false;
      if (/^\[/.test(t) || /^\]/.test(t)) return false;                // [YTS.GG - YTS.BZ] 这类
      if (/^-/.test(t)) return false;                                  // -GROUP 尾巴
      if (/^\d{1,3}$/.test(t)) return false;                           // 裸数字（集号残留）
      return true;
    })
    .join(' ')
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
  const TECH = /^(?:\d{3,4}[pi]|4k|8k|uhd|hdr\w*|dv|dovi|sdr|3d|imax|bluray|blu-ray|bdrip|brrip|webrip|web-dl|webdl|hdtv|dvdrip|dvdscr|remux|cam|ts|tc|hdrip|x264|x265|h264|h265|hevc|avc|av1|10bit|8bit|aac|ac3|dts|ddp?\d?|truehd|atmos|flac|mp3|proper|repack|remastered|internal|extended|unrated|yts|yify|rarbg|flux|ntg)$/i;

  let best = '';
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
    /**
     * ⚠ **首尾的纯数字必须剪掉**：`流浪地球2.The.Wandering.Earth.II` 按 CJK 段
     * 切分后第一段是 `2.The.Wandering.Earth.II` —— 那个 `2` 是中文片名的一部分
     * （"流浪地球2"），带进检索词会变成 `2 The Wandering Earth II`，实测 0 条。
     */
    while (words.length && /^\d+$/.test(words[0]!)) words.shift();
    /** 至少 2 个词才算"片名"，单词多半是发布组/编码（`DTSHD`） */
    if (words.length < 2) continue;
    const cleaned = words.join(' ').trim();
    if (cleaned.length > best.length) best = cleaned;
  }
  return best;
}

/* ============================================================
   ④ 在线搜索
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

/**
 * **在线搜索**（v4.2.1：带零结果自动降级）。
 *
 * 严格 `STARBASE_OFFLINE=1` 离线硬闸：为真时**一个网络请求都不发**。
 *
 * 降级链（每一级都只在上一级 0 条时才跑，省配额）：
 *  ① 首选词 + 年份 → `chi/zht`
 *  ② 去掉年份 → `chi/zht`
 *  ③ 英文原声字幕 `eng`（界面明确标「英文」+ 提示"未找到中文字幕"）
 */
export async function searchOnline(
  keyword: string,
  opts: {
    lookup?: ((kw: string) => Promise<{ title: string; year?: string; originalTitle?: string } | null>) | null;
  } = {},
): Promise<SubtitleSearchResult & { resolved?: ResolveNameResult }> {
  const offline = isOffline();
  const cleaned = cleanKeyword(keyword);
  if (!cleaned) {
    return {
      query: '', sources: [], items: [],
      stats: [{ id: 'opensubtitles', name: 'OpenSubtitles', ok: false, count: 0, elapsedMs: 0, error: '搜索词为空' }],
      offlineBlocked: offline,
    };
  }
  if (offline) {
    return {
      query: cleaned, sources: [], items: [],
      stats: [{ id: 'opensubtitles', name: 'OpenSubtitles', ok: false, count: 0, elapsedMs: 0, error: '离线模式（STARBASE_OFFLINE=1）不允许联网搜索' }],
      offlineBlocked: true,
    };
  }

  const resolved = await resolveEnglishName(opts.lookup ?? null, cleaned);
  const c = httpClient(false);
  const extra = resolved.translated ? [cleaned] : [];

  /* ---- 第 ① 级：首选词 + 年份 ---- */
  let { items, stat, entries } = await searchOpenSubtitles(c, resolved.query, {
    year: resolved.year,
    extraNames: extra,
    offline,
  });
  let usable = items.filter((x) => x.score >= MIN_USEFUL_SCORE);
  let fallback = '';

  /* ---- 第 ② 级：去年份再搜一次（年份写错/豆瓣年份不准很常见） ---- */
  if (!usable.length && resolved.year) {
    rlog('subtitle', `「${resolved.query} ${resolved.year}」0 条 → 去掉年份重搜`);
    const r2 = await searchOpenSubtitles(c, resolved.query, { extraNames: extra, offline });
    if (r2.items.some((x) => x.score >= MIN_USEFUL_SCORE)) {
      items = r2.items; stat = r2.stat; entries = r2.entries;
      usable = r2.items.filter((x) => x.score >= MIN_USEFUL_SCORE);
      fallback = '去掉年份后命中';
    }
  }

  /* ---- 第 ③ 级：中文 0 条 → 拉英文原声字幕（界面标明并提示） ---- */
  if (!usable.length) {
    rlog('subtitle', `「${resolved.query}」中文字幕 0 条 → 拉英文原声字幕兜底`);
    const r3 = await searchOpenSubtitles(c, resolved.query, {
      ...(resolved.year ? { year: resolved.year } : {}),
      extraNames: extra,
      offline,
      langs: 'eng',
    });
    const engOk = r3.items.filter((x) => x.score >= MIN_USEFUL_SCORE);
    if (engOk.length) {
      items = r3.items; stat = r3.stat; entries = r3.entries;
      usable = engOk;
      fallback = '自动源暂无中文字幕，以下为英文原声';
    }
  }

  /** 缓存原始条目，`mountOnline(id)` 直接回捞，避免二次搜索 */
  lastEntries = new Map(entries.map((e) => [String(e.IDSubtitleFile || ''), e]));

  /**
   * **中文优先：有中字时只给中字/双语**（v4.2.2）。
   *
   * `chi/zht` 检索本身可能夹带英文条目（OpenSubtitles 的语言标记偶尔不准，
   * 也可能同一片的中英条混排）。用户点「在线搜字幕」想要的是**中文字幕**；
   * 列表里混一堆 `英文` 只会让他挑错。所以：
   *   · 有「简体/繁体/双语」→ 只保留这些（外加文件名带 `chs&eng`/`双语`
   *     被标成「未知」的漏网条目）；
   *   · 一条中文都没有 → 原样返回英文，并在 `fallbackNote` 里
   *     明确告诉用户"以下为英文原声"（界面在列表顶部显示）。
   */
  const isChinese = (x: { lang: string; title: string }): boolean => {
    const l = String(x.lang || '');
    if (l === '简体' || l === '繁体' || l === '双语') return true;
    /** 语言标记缺失/不认识的，看文件名里的中文字幕后缀 */
    return /(chs|cht|sc|tc|简|繁|中字|中英|双语|雙語|chs\s*[&+_]\s*eng)/i.test(String(x.title || ''));
  };
  const chineseOnly = usable.filter(isChinese);
  if (chineseOnly.length) {
    usable = chineseOnly;
    /** 原来标成「去掉年份后命中」的提示保留；不覆盖 */
  } else if (usable.length) {
    /** 一条中文都没有 → 这是"英文原声兜底"，界面要醒目标出 */
    fallback = fallback || '自动源暂无中文字幕，以下为英文原声';
  }

  let err = stat.error;
  if (stat.ok && !usable.length) err = '这个片名没有可用字幕，换个写法（比如加英文名）再试';
  else if (stat.ok && fallback) err = '';
  rlog('subtitle', `在线搜字幕「${cleaned}」→ 检索词「${resolved.query}」${resolved.year ? ` (${resolved.year})` : ''}：${stat.count} 条，可用 ${usable.length} 条${fallback ? `（${fallback}）` : ''}`);

  return {
    query: resolved.query,
    sources: ['OpenSubtitles'],
    items: usable,
    stats: [{
      ...stat,
      count: usable.length,
      error: err,
    }],
    offlineBlocked: false,
    ...(fallback ? { fallbackNote: fallback } : {}),
    resolved,
  };
}

/**
 * **在线挂载**：按候选 id 下载 → 解压 → 转 UTF-8 → 落盘。
 *
 * `mpv sub-add` 由 IPC 层在拿到 `path` 后立刻执行（0ms 热挂载）。
 */
export async function mountOnline(id: string): Promise<SubtitleMountResult | { error: string }> {
  if (isOffline()) return { error: '离线模式（STARBASE_OFFLINE=1）不允许联网下载字幕' };
  const key = String(id || '').trim();
  if (!key) return { error: '没有指定要下载的字幕' };
  const entry = lastEntries.get(key);
  if (!entry) return { error: '这条字幕的搜索记录已过期，请重新搜索' };

  const r = await downloadOpenSubtitle(httpClient(false), entry);
  if ('error' in r) return r;
  /**
   * **可读轨名**（v4.2.2）：`简体 · 在线` 而不是 `在线 · OpenSubtitles · chi`。
   * 轨名要显示在字幕菜单里，越短越清楚（语言在前，用户一眼就能挑）。
   */
  const lang = langLabel(String(entry.SubLanguageID || ''));
  const label = `${lang} · 在线`;
  return prepareFromBytes(r.name, r.bytes, label);
}

/** 供 IPC 层在"没有搜索结果"时仍能挂载（例如界面直接给了 download link） */
export function peekEntry(id: string): OsEntry | undefined {
  return lastEntries.get(String(id || '').trim());
}

/* ============================================================
   ⑤ 夸克分享包内自带外挂字幕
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

