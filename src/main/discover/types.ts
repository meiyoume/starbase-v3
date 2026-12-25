/**
 * **豆瓣发现大厅数据层的解析部分**（纯函数）。
 *
 * 为什么把解析单独拆出来：`service.ts` 要做网络、缓存、代理三件事，
 * 全塞在一起这段逻辑就没法在 `npm test` 里跑（离线单测不能建连）。
 * 这里全是**纯函数**，输入是接口原文，输出是统一结构 —— 可以拿真实
 * 接口的响应片段当夹具逐条断言（`tests/discover-douban.test.ts`）。
 *
 * 类型定义放在 `src/shared/discover.ts`（渲染层也要用），这里只 re-export。
 */
import type {
  DiscoverCategory, DiscoverItem, DiscoverSort, DiscoverSubjectDetail,
} from '../../shared/discover';
import { decodeHtmlEntities } from '../../shared/html-entities';

export type {
  DiscoverCategory, DiscoverItem, DiscoverListPage, DiscoverSort, DiscoverSubjectDetail,
} from '../../shared/discover';
export {
  CATEGORY_LABEL, DISCOVER_CATEGORIES, DISCOVER_SORTS, SORT_LABEL,
} from '../../shared/discover';

/**
 * 分类 → 豆瓣 `search_subjects` 的 `tag`。
 *
 * 实测（tools/_probe-douban2.cjs）：
 *   `tag=综艺` movie 5 / tv 5 条都有数据
 *   `tag=动画` movie 有数据、**tv 为 0 条** → 动漫固定走 movie 类型
 *   `tag=热门` 两类都有
 */
export const CATEGORY_TAG: Readonly<Record<DiscoverCategory, string>> = {
  movie: '热门',
  tv: '热门',
  show: '综艺',
  anime: '动画',
  top: '豆瓣高分',
};

/** 分类 → `search_subjects` 的 `type`（综艺归 tv，其余归 movie） */
export function categoryType(cat: DiscoverCategory): 'movie' | 'tv' {
  if (cat === 'tv' || cat === 'show') return 'tv';
  return 'movie';
}

/** 榜单接口的 `type` 数字码（豆瓣自己的分类号） */
export const CHART_TYPE: Readonly<Record<'movie' | 'tv' | 'anime', number>> = {
  movie: 11,   // 剧情
  tv: 32,      // 电视剧
  anime: 25,   // 动画
};

/** 豆瓣移动端 Rexxar 集合映射（对齐安卓 v5.0.3，绕开桌面 /j/* 403 登录跳转限制） */
export const REXXAR_COLLECTION: Readonly<Record<DiscoverCategory, string>> = {
  movie: 'movie_hot_gaia',
  tv: 'tv_hot',
  show: 'tv_variety_show',
  anime: 'tv_animation',
  top: 'movie_top250',
};

/** 解析豆瓣移动端 Rexxar `subject_collection/{col}/items` 响应 */
export function parseRexxarCollection(raw: unknown): DiscoverItem[] {
  const obj = raw as { subject_collection_items?: unknown } | null;
  const arr = obj && Array.isArray(obj.subject_collection_items) ? obj.subject_collection_items : [];
  const out: DiscoverItem[] = [];
  const seen = new Set<string>();
  for (const s of arr) {
    const o = s as Record<string, unknown>;
    const id = str(o.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const title = str(o.title).trim();
    if (!title) continue;
    const rating = (o.rating && typeof o.rating === 'object') ? (o.rating as Record<string, unknown>) : null;
    const pic = (o.pic && typeof o.pic === 'object') ? (o.pic as Record<string, unknown>) : null;
    const cover = (o.cover && typeof o.cover === 'object') ? (o.cover as Record<string, unknown>) : null;
    const poster = str(pic?.normal) || str(pic?.large) || str(cover?.url) || str(o.cover_url);
    const cardSub = str(o.card_subtitle);
    const subParts = cardSub.split('/').map((p) => p.trim()).filter(Boolean);
    const year = yearOf(o.year, o.release_date, subParts[0]);
    const region = subParts.length >= 2 && /^(19|20)\d{2}/.test(subParts[0] ?? '') ? subParts[1]! : '';
    const genresRaw = subParts.length >= 3 && /^(19|20)\d{2}/.test(subParts[0] ?? '') ? subParts[2]! : '';
    const genres = genresRaw ? genresRaw.split(/\s+/).filter(Boolean).slice(0, 4) : [];
    const rawUrl = str(o.url);
    const url = rawUrl.startsWith('https://movie.douban.com/subject/')
      ? rawUrl
      : `https://movie.douban.com/subject/${id}/`;
    out.push({
      id,
      title,
      score: num(rating?.value),
      votes: num(rating?.count),
      year,
      region,
      genres,
      poster,
      url,
      actors: strArr(o.actors).slice(0, 10),
    });
  }
  return out;
}

/** 字符串安全取值（豆瓣在不同接口里字段类型不稳定） */
function str(v: unknown): string {
  return typeof v === 'string' ? v : (typeof v === 'number' ? String(v) : '');
}

function strArr(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
}

function num(v: unknown): number {
  const n = typeof v === 'number' ? v : parseFloat(str(v));
  return Number.isFinite(n) ? n : 0;
}

/** 从任意候选里抠出 4 位年份 */
export function yearOf(...candidates: readonly unknown[]): string {
  for (const c of candidates) {
    const m = /(19|20)\d{2}/.exec(str(c));
    if (m) return m[0];
  }
  return '';
}

/**
 * 解析 `search_subjects`。
 *
 * 真实结构（tools/_probe-douban.cjs 实测）：
 * ```json
 * {"subjects":[{"id":"37154591","title":"浪浪山小妖怪","rate":"7.6",
 *   "url":"https://movie.douban.com/subject/37154591/",
 *   "cover":"https://img2.doubanio.com/view/photo/s_ratio_poster/public/p2937582871.jpg",
 *   "cover_x":6000,"cover_y":8888,"is_new":false,"playable":false,"episodes_info":""}]}
 * ```
 */
export function parseSearchSubjects(raw: unknown): DiscoverItem[] {
  const obj = raw as { subjects?: unknown } | null;
  const arr = obj && Array.isArray(obj.subjects) ? obj.subjects : [];
  const out: DiscoverItem[] = [];
  const seen = new Set<string>();
  for (const s of arr) {
    const o = s as Record<string, unknown>;
    const id = str(o.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const title = str(o.title).trim();
    if (!title) continue;
    out.push({
      id, title,
      score: num(o.rate),
      votes: 0,
      year: yearOf(o.episodes_info, o.title),
      region: '',
      genres: [],
      poster: str(o.cover),
      url: str(o.url) || `https://movie.douban.com/subject/${id}/`,
      actors: [],
    });
  }
  return out;
}

/**
 * 解析 `chart/top_list`（榜单，字段最全）。
 *
 * ```json
 * {"id":"1292052","title":"肖申克的救赎","cover_url":"https://img3.doubanio.com/...",
 *  "url":"https://movie.douban.com/subject/1292052/","actors":[...],
 *  "release_date":"2026-08-28","regions":["美国"],"types":["犯罪","剧情"],
 *  "score":"9.7","vote_count":3371885,"rank":1}
 * ```
 */
export function parseChartTopList(raw: unknown): DiscoverItem[] {
  const arr = Array.isArray(raw) ? raw : [];
  const out: DiscoverItem[] = [];
  const seen = new Set<string>();
  for (const s of arr) {
    const o = s as Record<string, unknown>;
    const id = str(o.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const title = str(o.title).trim();
    if (!title) continue;
    out.push({
      id, title,
      score: num(o.score),
      votes: num(o.vote_count),
      year: yearOf(o.release_date),
      region: strArr(o.regions).join(' / '),
      genres: strArr(o.types),
      poster: str(o.cover_url),
      url: str(o.url) || `https://movie.douban.com/subject/${id}/`,
      actors: strArr(o.actors).slice(0, 10),
    });
  }
  return out;
}

/**
 * 解析 `subject_suggest`（搜索建议）。
 *
 * ```json
 * {"title":"流浪地球","img":"https://img3.doubanio.com/...","sub_title":"流浪地球",
 *  "year":"2019","url":"https://movie.douban.com/subject/26266893/?suggest=...",
 *  "id":"26266893","type":"movie"}
 * ```
 * ⚠ `url` 带 `?suggest=` 查询串，`id` 才是干净主键 —— 统一用 `id` 重建 url。
 */
export function parseSuggest(raw: unknown): DiscoverItem[] {
  const arr = Array.isArray(raw) ? raw : [];
  const out: DiscoverItem[] = [];
  const seen = new Set<string>();
  for (const s of arr) {
    const o = s as Record<string, unknown>;
    const id = str(o.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const title = decodeHtmlEntities(str(o.title).trim());
    if (!title) continue;
    /**
     * **保留外文原名**（v4.2.1）。
     *
     * `sub_title` 在豆瓣里有三种形态：
     *  · 与 `title` 相同（纯中文片的常态）→ 不当作原名；
     *  · 外文原名（`The Wandering Earth`）→ 收录，字幕检索用它；
     *  · 多语言名用 `/` 或 `|` 分隔 → 取第一段。
     *
     * ⚠ 必须解码 HTML 实体：法语片名 `J&#39;écris ton nom` 不解码的话
     * 拿去检索 OpenSubtitles 必然 0 条（真机实测）。
     */
    const subRaw = decodeHtmlEntities(str(o.sub_title).trim());
    let originalTitle = '';
    if (subRaw && subRaw !== title) {
      const first = subRaw.split(/[\/|]/)[0]?.trim() ?? '';
      /** 必须含 ≥3 个拉丁字母才算"外文名"（排除 `第1季` 这类噪声） */
      if (first && /[A-Za-z]{3}/.test(first)) originalTitle = first;
    }
    out.push({
      id, title,
      ...(originalTitle ? { originalTitle } : {}),
      score: 0, votes: 0,
      year: yearOf(o.year),
      region: '', genres: [], actors: [],
      poster: str(o.img),
      url: `https://movie.douban.com/subject/${id}/`,
    });
  }
  return out;
}

/**
 * 解析 `subject_abstract`（详情）。
 *
 * ```json
 * {"r":0,"subject":{"id":"1292052","title":"肖申克的救赎 …（1994)",
 *   "release_year":"1994","actors":[...],"directors":[...],"types":["犯罪","剧情"],
 *   "rate":"9.7","duration":"142分钟","region":"美国",
 *   "short_comment":{"content":"...","author":"..."},"is_tv":false}}
 * ```
 */
export function parseSubjectAbstract(raw: unknown, fallbackPoster = ''): DiscoverSubjectDetail | null {
  const o = (raw as { subject?: unknown } | null)?.subject as Record<string, unknown> | undefined;
  if (!o) return null;
  const id = str(o.id);
  if (!id) return null;
  const sc = (o.short_comment ?? {}) as Record<string, unknown>;
  return {
    id,
    title: str(o.title).trim(),
    score: num(o.rate),
    year: yearOf(o.release_year, o.title),
    region: str(o.region),
    genres: strArr(o.types),
    actors: strArr(o.actors).slice(0, 10),
    directors: strArr(o.directors).slice(0, 6),
    duration: str(o.duration),
    quote: str(sc.content).trim(),
    poster: fallbackPoster,
    url: `https://movie.douban.com/subject/${id}/`,
  };
}

/* ============================================================
   排序 / 去重
   ============================================================ */

export function sortItems(items: readonly DiscoverItem[], sort: DiscoverSort): DiscoverItem[] {
  const copy = [...items];
  if (sort === 'score') {
    /** 无评分（0）沉底，**不要让它冒充低分** */
    return copy.sort((a, b) => (b.score || -1) - (a.score || -1));
  }
  if (sort === 'new') {
    return copy.sort((a, b) => Number(b.year || 0) - Number(a.year || 0));
  }
  /** 热度：票数优先，没有票数时退回评分（搜索接口没有票数） */
  return copy.sort((a, b) => (b.votes - a.votes) || (b.score - a.score));
}

/** 合并多批条目并按 id 去重（保持先到的顺序） */
export function mergeUnique(...lists: readonly (readonly DiscoverItem[])[]): DiscoverItem[] {
  const seen = new Set<string>();
  const out: DiscoverItem[] = [];
  for (const list of lists) {
    for (const it of list) {
      if (seen.has(it.id)) continue;
      seen.add(it.id);
      out.push(it);
    }
  }
  return out;
}

/* ============================================================
   缓存判定（纯函数）
   ============================================================ */

export const DISCOVER_CACHE_TTL_MS = 30 * 60 * 1000;

export interface CacheEntry<T> {
  readonly at: number;
  readonly value: T;
}

export function cacheFresh<T>(entry: CacheEntry<T> | undefined, now: number, ttl = DISCOVER_CACHE_TTL_MS): boolean {
  if (!entry) return false;
  return now - entry.at < ttl;
}

/* ============================================================
   海报 URL
   ============================================================ */

/**
 * 海报地址归一：统一到 `s_ratio_poster`（2:3 竖版）。
 * 详情接口有时给 `l_ratio_poster`（大图、非 2:3），统一回 s_ratio 才能让
 * 海报墙网格不被撑变形。
 */
export function normalizePoster(url: string): string {
  const u = url.trim();
  if (!u) return '';
  return u
    .replace(/\/view\/photo\/[lms]_ratio_poster\//, '/view/photo/s_ratio_poster/')
    .replace(/^http:\/\//i, 'https://');
}

/** 该 URL 是不是豆瓣图床（决定要不要走主进程代理） */
export function isDoubanImage(url: string): boolean {
  try {
    const h = new URL(url).hostname.toLowerCase();
    return h.endsWith('doubanio.com') || h.endsWith('douban.com');
  } catch {
    return false;
  }
}
