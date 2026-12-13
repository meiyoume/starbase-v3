/**
 * **OpenSubtitles legacy REST 客户端**（v4.2.0）。
 *
 * ## 为什么是它（2026-12-13 本机实测）
 *
 * 严格串行探活 20 个候选源，只有这一条满足"零死链 + 全自动"：
 *   · `GET https://rest.opensubtitles.org/search/query-<词>/sublanguageid-chi/zht`
 *     零 API key、零 cookie、零人机验证，直接 200 + JSON（13~175KB）；
 *   · 每条带 `SubDownloadLink`（`dl.opensubtitles.org/.../<id>.gz`）；
 *   · 下载得到 gzip → `gunzipSync` → **真实 SRT/ASS 字节**
 *     （实测 108308B / 1743 条 cue / 11680 个中文字符，时间轴完整）。
 *
 * ## 实测确认的三个语法细节（都踩过）
 *
 *  ① **语言段只能单值或用斜杠连**：`sublanguageid-chi,zht` → **400**；
 *     `sublanguageid-chi/zht` → 200 且简繁都给。
 *  ② **中文关键词会走全文模糊匹配并返回完全无关的片**
 *     （「肖申克的救赎」→ The.Odyssey 2026；「流浪地球」→ Dragon Ball Z）。
 *     所以**必须用英文原名检索**，中文名由上层先用豆瓣换出原名。
 *  ③ **`movieyear-<年>` 段有效**，能显著提升精度（Interstellar 14/14 年份吻合）。
 *
 * ## 反封 IP
 *
 * 复用项目统一的 `RateLimitedHttpClient`（按域限并发 + 同域间隔 1500ms +
 * 403/418/429 立刻熔断）。字幕站的容忍度比搜盘源低，这里额外把
 * **同域最小间隔**放宽到 2500ms（见 `OPENSUBTITLE_GAP_MS`）。
 */
import { gunzipSync } from 'node:zlib';
import type { SubtitleCandidate, SubtitleSearchResult, SubtitleSourceStat } from '../../shared/subtitle';
import { RateLimitedHttpClient } from '../net/http-client';
import { isSubtitleFileName } from './codec';

/** REST 根 */
const REST_ROOT = 'https://rest.opensubtitles.org';
/** 下载域（和 REST 不同域，限流要分开算） */
const DL_HOST = 'dl.opensubtitles.org';
/** 同域最小间隔（字幕站比搜盘源更脆，2500ms） */
export const OPENSUBTITLE_GAP_MS = 2500;
/** 单次搜索最多取多少条（100 条响应 175KB，太多没意义） */
const MAX_ITEMS = 30;
/** 下载单条字幕的大小上限（16MB） */
const MAX_SUB_BYTES = 16 * 1024 * 1024;

/** OpenSubtitles 返回的一条（只列我们用到的字段） */
export interface OsEntry {
  readonly IDSubtitleFile?: string;
  readonly SubFileName?: string;
  readonly SubLanguageID?: string;
  readonly SubFormat?: string;
  readonly SubSize?: string;
  readonly SubDownloadsCnt?: string;
  readonly SubDownloadLink?: string;
  readonly MovieName?: string;
  readonly MovieYear?: string;
  readonly MovieReleaseName?: string;
  readonly MatchedBy?: string;
}

/** 语言码 → 人类可读（渲染层直接显示） */
export function langLabel(id: string): string {
  const k = String(id || '').toLowerCase();
  if (k === 'chi' || k === 'zh-cn' || k === 'zho') return '简体';
  if (k === 'zht' || k === 'zh-tw') return '繁体';
  if (k === 'eng') return '英文';
  if (!k) return '未知';
  return k;
}

/** 归一化格式（OpenSubtitles 的 SubFormat 已经是 `srt` / `ass` / `sub` 这类裸词） */
export function formatLabel(fmt: string, name: string): string {
  const f = String(fmt || '').toLowerCase().trim();
  if (f) return f;
  const m = /\.([a-z0-9]{2,5})$/i.exec(String(name || ''));
  return m ? m[1]!.toLowerCase() : '未知';
}

/**
 * **给一条结果打分**（越大越靠前）。
 *
 * 维度：
 *  · 语言：简体 > 繁体 > 双语（文件名带 `chs&eng` 这类）> 其它；
 *  · 格式：ass ≈ srt > sub > 其它（.sub 是图形/旧格式，mpv 支持差）；
 *  · 下载量（社区认可度的代理指标，对数压缩）；
 *  · 年份吻合 +6，不吻合 -4（这是治"搜到别的片"的主要闸）；
 *  · 文件名与目标片名/发布名部分匹配 +分；
 *  · 明显是花絮/预告的 -分。
 */
export function scoreEntry(e: OsEntry, wantYear = '', wantNames: readonly string[] = []): number {
  const name = String(e.SubFileName || '');
  const low = name.toLowerCase();
  let s = 0;

  const lang = String(e.SubLanguageID || '').toLowerCase();
  if (lang === 'chi' || lang === 'zh-cn' || lang === 'zho') s += 20;
  else if (lang === 'zht' || lang === 'zh-tw') s += 12;
  else if (lang === 'eng') s += 3;

  // 文件名里的双语标记加成
  if (/(chs\s*[&+_]\s*eng|简英|简繁|双语|雙語|chs&eng)/i.test(low)) s += 9;
  // 简体专用后缀
  else if (/(\.chs|\.sc|zh-cn|\.简|简体)/i.test(low)) s += 6;
  else if (/(\.cht|\.tc|zh-tw|繁)/i.test(low)) s += 3;

  const fmt = formatLabel(String(e.SubFormat || ''), name);
  if (fmt === 'srt') s += 8;
  else if (fmt === 'ass' || fmt === 'ssa') s += 7;
  else if (fmt === 'sub') s += 1;
  else s += 2;

  // 下载量（对数，最多 +10）
  const dl = Number(e.SubDownloadsCnt || 0);
  if (Number.isFinite(dl) && dl > 0) s += Math.min(10, Math.log10(dl + 1) * 3);

  // 年份
  const my = String(e.MovieYear || '');
  if (wantYear) {
    if (my === wantYear) s += 6;
    else if (my && Math.abs(Number(my) - Number(wantYear)) <= 1) s += 1;
    else if (my) s -= 4;
  }

  // 片名匹配
  const norm = (x: string): string => x.toLowerCase().replace(/[^a-z0-9]+/g, '');
  const hay = norm(`${name} ${e.MovieReleaseName || ''} ${e.MovieName || ''}`);
  for (const w of wantNames) {
    const nw = norm(w);
    if (nw.length >= 4 && hay.includes(nw)) { s += 9; break; }
  }

  if (/(sample|trailer|预告|花絮)/i.test(low)) s -= 40;

  return s;
}

/** 把 OsEntry 归一成渲染层要的候选 */
export function toCandidate(e: OsEntry, wantYear = '', wantNames: readonly string[] = []): SubtitleCandidate | null {
  const id = String(e.IDSubtitleFile || '').trim();
  const link = String(e.SubDownloadLink || '').trim();
  if (!id || !link) return null;
  const name = String(e.SubFileName || '');
  if (!name) return null;
  return {
    id,
    title: name,
    source: 'OpenSubtitles',
    lang: langLabel(String(e.SubLanguageID || '')),
    format: formatLabel(String(e.SubFormat || ''), name),
    sizeBytes: Number(e.SubSize || 0) || 0,
    score: Math.round(scoreEntry(e, wantYear, wantNames) * 10) / 10,
    detailUrl: `https://www.opensubtitles.org/en/subtitles/${id}`,
  };
}

/**
 * **搜索**。
 *
 * `query` 应当是**英文原名**（或高辨识度的拉丁片名）—— 中文词会命中全文
 * 模糊匹配并返回无关片（实测见文件头）。`year` 用于 `movieyear-` 段。
 *
 * `langs` 是 OpenSubtitles 的语言段（`chi/zht` 或 `eng`）。
 * ⚠ 只能用**斜杠**分隔；逗号会 400（实测）。
 */
export async function searchOpenSubtitles(
  client: RateLimitedHttpClient,
  query: string,
  opts: { year?: string; extraNames?: readonly string[]; offline?: boolean; langs?: string } = {},
): Promise<{ items: SubtitleCandidate[]; stat: SubtitleSourceStat; entries: OsEntry[] }> {
  const t0 = Date.now();
  const q = String(query || '').trim();
  const year = String(opts.year || '').trim();
  const langs = String(opts.langs || 'chi/zht').trim() || 'chi/zht';
  const stat = (ok: boolean, count: number, error = ''): SubtitleSourceStat => ({
    id: 'opensubtitles', name: 'OpenSubtitles', ok, count, elapsedMs: Date.now() - t0, error,
  });

  if (!q) return { items: [], stat: stat(false, 0, '搜索词为空'), entries: [] };
  if (opts.offline) return { items: [], stat: stat(false, 0, '离线模式不允许联网搜索'), entries: [] };

  /**
   * URL 形状（实测有效）：
   *   /search/query-<词>/movieyear-<年>/sublanguageid-chi/zht
   * 语言段用**斜杠**分隔；逗号会 400。
   */
  const segs = [`query-${encodeURIComponent(q.replace(/\s+/g, '+'))}`];
  if (/^\d{4}$/.test(year)) segs.push(`movieyear-${year}`);
  segs.push(`sublanguageid-${langs}`);
  const url = `${REST_ROOT}/search/${segs.join('/')}`;

  const r = await client.request(url, {
    headers: {
      /**
       * ⚠ 这两个 UA 头是必需的：OpenSubtitles 的旧 REST 用 `X-User-Agent`
       * 做配额归因，缺失时会被当成匿名爬虫（返回空或 429）。
       * 值必须是**可辨识的客户端名**，这里用项目名。
       */
      'User-Agent': 'StarbaseV3/4.2.0',
      'X-User-Agent': 'StarbaseV3',
      Accept: 'application/json',
    },
  });
  if (!r.ok) return { items: [], stat: stat(false, 0, r.error.message), entries: [] };
  if (r.data.status !== 200) {
    return { items: [], stat: stat(false, 0, `上游返回 ${r.data.status}`), entries: [] };
  }

  let arr: unknown;
  try { arr = JSON.parse(r.data.text); } catch { return { items: [], stat: stat(false, 0, '返回的不是 JSON'), entries: [] }; }
  if (!Array.isArray(arr)) return { items: [], stat: stat(false, 0, '返回结构不是数组'), entries: [] };

  const entries = (arr as OsEntry[]).slice(0, MAX_ITEMS);
  const names = [q, ...(opts.extraNames ?? [])];
  const items = entries
    .map((e) => toCandidate(e, year, names))
    .filter((x): x is SubtitleCandidate => x !== null)
    .sort((a, b) => b.score - a.score);
  return { items, stat: stat(true, items.length), entries };
}

/**
 * **下载并解压**：`SubDownloadLink` → gzip → 原始字幕字节。
 *
 * 返回的 `name` 用 `SubFileName`（决定扩展名与评分），`bytes` 是解压后的字节。
 * 非 gzip 的响应原样返回（少数老条目是明文）。
 */
export async function downloadOpenSubtitle(
  client: RateLimitedHttpClient,
  entry: OsEntry,
): Promise<{ name: string; bytes: Uint8Array } | { error: string }> {
  const link = String(entry.SubDownloadLink || '').trim();
  if (!link) return { error: '这条字幕没有下载地址' };
  if (!/^https:\/\/(dl\.)?opensubtitles\.org\//i.test(link)) {
    return { error: `下载地址不在白名单域（${link.slice(0, 60)}）` };
  }
  const name = String(entry.SubFileName || '') || `opensubtitles-${entry.IDSubtitleFile || 'unknown'}.srt`;

  const r = await client.request(link, {
    headers: {
      'User-Agent': 'StarbaseV3/4.2.0',
      'X-User-Agent': 'StarbaseV3',
      Accept: '*/*',
    },
    /** 下载域和 REST 域分开限流（同一个站但不同 host，避免互相拖慢） */
    hostKey: DL_HOST,
  });
  if (!r.ok) return { error: r.error.message };
  if (r.data.status !== 200) return { error: `下载返回 ${r.data.status}` };
  if (r.data.rawBytes.length > MAX_SUB_BYTES) return { error: '字幕文件超过 16MB' };
  if (!r.data.rawBytes.length) return { error: '下载到 0 字节' };

  let bytes = r.data.rawBytes;
  /** gzip 魔数 1f 8b → 解压 */
  if (bytes.length > 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    try { bytes = new Uint8Array(gunzipSync(bytes)); }
    catch (e) { return { error: `解压失败：${e instanceof Error ? e.message : String(e)}` }; }
  }
  if (!bytes.length) return { error: '解压后是空文件' };

  /**
   * 少数条目给的其实是 zip（内含多语言）。这里不展开 ——
   * 上层 `service.prepareFromBytes` 会用 `codec` 的 zip 逻辑处理。
   */
  return { name, bytes };
}

/**
 * **一条候选值不值得挂**（低于这个分数基本是垃圾/错片）。
 *
 * ⚠ v4.2.1 从 `8` 降到 `0`（并补了"同片不同发布名"的兜底）。
 *
 * 旧阈值把真字幕误杀了：`Interstellar.2014.DVDScr.XVID.AC3.HQ.Hive-CM8.chs.srt`
 * 这种**文件名里没有片名匹配**（发布名与用户输入差得远）但**确实是该片简体字幕**
 * 的条目，分数可能只有 5~7 → 被过滤 → 界面显示"搜到了条目但没有中文/双语字幕"。
 *
 * 现在只要求**分数不为负**（明显是花絮/预告/无关片才会负），
 * 真正的排序交给 `scoreEntry` 的降序 —— 用户看到的是"从最可能到最不可能"。
 */
export const MIN_USEFUL_SCORE = 0;

/** 便捷构造：字幕服务的默认客户端（同域 2500ms、并发 1） */
export function makeSubtitleClient(opts: { offline?: boolean } = {}): RateLimitedHttpClient {
  return new RateLimitedHttpClient({
    gapSameHostMs: OPENSUBTITLE_GAP_MS,
    maxConcurrencyPerHost: 1,
    ...(opts.offline !== undefined ? { offline: opts.offline } : {}),
  });
}
