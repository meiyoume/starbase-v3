/**
 * **IMDb 精确 ID 解析**（v4.2.3 新增）。
 *
 * ## 为什么需要它
 *
 * v4.2.2 及以前的在线字幕只有一条 OpenSubtitles 关键词检索通道：
 *
 * ```
 * /search/query-<词>/sublanguageid-chi/zht
 * ```
 *
 * 这个端点对中文词会走**全文模糊匹配**，实测「肖申克的救赎」返回
 * `The.Odyssey.2026`、「流浪地球」返回 `Dragon Ball Z` —— 拿到全错的片，
 * 靠评分（语言 + 格式 + 下载量）根本救不回来，因为错片也是「简体 + srt + 高下载」。
 *
 * 正确做法是**先把片锁死**：拿到该片的 IMDb ID（`tt0111161`），
 * 再用只接受 ID 的端点检索。ID 精确、不存在"同名混淆"，这是根治。
 *
 * ## 免费、免 Key 的两级来源
 *
 * ① **IMDb Suggest API**（首选，快）：
 *    `https://v3.sg.media-imdb.com/suggestion/<首字母>/<片名>.json`
 *    返回 `d[]`，每条带 `id`（ttId）、`l`（片名）、`y`（年份）、`q`（类型）。
 *    实测 `Interstellar` → `tt0816692 / 2014 / feature`，
 *    `The Shawshank Redemption` → `tt0111161 / 1994 / feature`。
 *    纯中文词会 404（它的索引只有拉丁名），所以中文名必须先在
 *    上层换成英文原名再进来。
 *
 * ② **豆瓣条目页兜底**：外文名已由 `service.resolveEnglishName` 换出，
 *    但年份有时只有豆瓣知道。这里不再重复请求豆瓣（上层已有 `lookup`），
 *    只做「Suggest 命中项里挑最像的那一条」。
 *
 * ## 挑哪一条（防错片的第一道闸）
 *
 * Suggest 会返回一堆衍生条目（`Interstellar: Nolan's Odyssey`、
 * `The Shawshank Redemption: Behind the Scenes`）。挑选规则：
 *   · 类型优先 `feature` / `movie`，其次 `tvMovie`；
 *   · 片名归一化后**必须与查询词高度一致**（相等，或互为前缀且长度差 ≤ 2 个词）；
 *   · 已知年份时年份必须吻合（±1 年容忍发行年差异）。
 * 全部不满足就返回 null —— **宁可不给 ID，也不给错 ID**。
 */

/** Suggest 返回的一条 */
export interface ImdbSuggestion {
  readonly id?: string;
  readonly l?: string;
  readonly y?: number | string;
  readonly q?: string;
  readonly qid?: string;
  readonly rank?: number;
  readonly s?: string;
}

export interface ImdbHit {
  /** `tt0111161` */
  readonly imdbId: string;
  /** 规范片名（拉丁） */
  readonly title: string;
  /** 年份（`1994`，不知道就空串） */
  readonly year: string;
  /** IMDb 类型（`feature` / `tvSeries` …） */
  readonly kind: string;
}

/** 剧集标记（`S01E02`） */
export interface EpisodeMark {
  readonly season: number;
  readonly episode: number;
}

/* ============================================================
   ① 纯函数：解析 / 归一 / 挑选
   ============================================================ */

/** `tt0111161` → `0111161`（legacy REST 要的是纯数字） */
export function imdbNumeric(imdbId: string): string {
  return String(imdbId || '').trim().replace(/^tt/i, '').replace(/\D/g, '');
}

/** 是否合法 ttId */
export function isImdbId(s: string): boolean {
  return /^tt\d{6,9}$/i.test(String(s || '').trim());
}

/** 片名归一化（先 NFD 保留法/德/西语变音字母基础字母，再去标点、小写、压空格）—— 比较用 */
export function normalizeTitle(s: string): string {
  return String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[\u2018\u2019\u201c\u201d]/g, '')
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 英文停用词（比较核心词时剔除，避免 `The` / `of` 造成假匹配） */
const STOP_WORDS = new Set(['the', 'a', 'an', 'of', 'in', 'to', 'and', 'or', 'for', 'on', 'at', 'le', 'la', 'les', 'de', 'du', 'el', 'los']);

/**
 * **提取核心词**（去掉停用词与纯数字年份）。
 *
 * 例：`The Shawshank Redemption` → `['shawshank', 'redemption']`
 */
export function coreWords(title: string): string[] {
  return normalizeTitle(title)
    .split(' ')
    .filter((w) => w && !STOP_WORDS.has(w) && !/^(19|20)\d{2}$/.test(w));
}

/**
 * **从文件名/片名里提取剧集标记**：`S01E02` / `S1E2` / `1x02` / `第3集`。
 *
 * 剧集必须用它去查 `/subtitles/series/<ttId>:<season>:<episode>.json`，
 * 否则拿到的是整季打包字幕（时间轴对不上）。
 */
export function extractEpisode(raw: string): EpisodeMark | null {
  const s = String(raw || '');
  let m = /\bS(\d{1,2})\s*E(\d{1,3})\b/i.exec(s);
  if (m) return { season: Number(m[1]), episode: Number(m[2]) };
  m = /\b(\d{1,2})\s*x\s*(\d{1,3})\b/i.exec(s);
  if (m) return { season: Number(m[1]), episode: Number(m[2]) };
  m = /第\s*(\d{1,2})\s*季[^\d]{0,6}第\s*(\d{1,3})\s*[集话話]/u.exec(s);
  if (m) return { season: Number(m[1]), episode: Number(m[2]) };
  /* 单季剧集兜底：第23集 / EP23 / E023 默认归入第 1 季 */
  m = /第\s*(\d{1,3})\s*[集话話]/u.exec(s);
  if (m && Number(m[1]) > 0) return { season: 1, episode: Number(m[1]) };
  m = /(?:^|[^A-Za-z])E(?:P)?[\s._-]*(\d{1,3})(?![0-9])/i.exec(s);
  if (m && Number(m[1]) > 0) return { season: 1, episode: Number(m[1]) };
  return null;
}

/** Suggest 的 URL（首字母小写；纯中文/空串返回空） */
export function suggestUrl(title: string): string {
  const t = String(title || '').trim();
  if (!t) return '';
  const first = t[0]!;
  /** 首字母必须是 ASCII 字母/数字，中文没法用这个接口 */
  if (!/[a-z0-9]/i.test(first)) return '';
  return `https://v3.sg.media-imdb.com/suggestion/${encodeURIComponent(first.toLowerCase())}/${encodeURIComponent(t)}.json`;
}

/** 类型优先级（越小越优先） */
function kindRank(kind: string): number {
  const k = String(kind || '').toLowerCase();
  if (k === 'feature' || k === 'movie') return 0;
  if (k === 'tvseries' || k === 'tvminiseries') return 1;
  if (k === 'tvmovie' || k === 'tvspecial') return 2;
  if (k === 'video' || k === 'short') return 5;
  return 3;
}

/**
 * **从 Suggest 结果里挑最匹配的一条**。
 *
 * 防错片的核心逻辑都在这里，见文件头。返回 null 表示"没有可信命中"。
 */
export function pickBestSuggestion(
  list: readonly ImdbSuggestion[],
  wantTitle: string,
  wantYear = '',
): ImdbHit | null {
  const want = normalizeTitle(wantTitle);
  if (!want) return null;
  const wantWords = want.split(' ').filter(Boolean);
  const yr = /^\d{4}$/.test(String(wantYear || '')) ? String(wantYear) : '';

  const scored: Array<{ hit: ImdbHit; score: number }> = [];
  for (const s of list) {
    const id = String(s.id || '').trim();
    if (!isImdbId(id)) continue;
    const l = String(s.l || '').trim();
    if (!l) continue;
    const n = normalizeTitle(l);

    /**
     * **片名相似度**（硬门槛，不是加分项）。
     *  · 完全相等 → 100
     *  · 候选是查询的前缀，且词数差 ≤ 2 → 70（`Interstellar` vs `Interstellar Ella`）
     *  · 查询是候选的前缀，且词数差 ≤ 2 → 70
     *  · 否则**直接淘汰**（衍生片/花絮/别的电影全在这里被砍掉）
     */
    let sim = 0;
    if (n === want) sim = 100;
    else {
      const nw = n.split(' ').filter(Boolean);
      const prefix = n.startsWith(want + ' ') || want.startsWith(n + ' ');
      if (prefix && Math.abs(nw.length - wantWords.length) <= 2) sim = 70;
    }
    if (!sim) continue;

    let score = sim;
    score += Math.max(0, 20 - kindRank(String(s.q || s.qid || '')) * 6);

    const y = String(s.y ?? '').trim();
    if (yr && y) {
      const diff = Math.abs(Number(y) - Number(yr));
      /** 年份差 > 2 年直接淘汰：防止 2026 新片误锁定几十年前的同名老片 */
      if (Number.isFinite(diff) && diff > 2) continue;
      if (diff === 0) score += 30;
      else if (diff === 1) score += 12;
    }

    scored.push({
      hit: { imdbId: id, title: l, year: y, kind: String(s.q || s.qid || '') },
      score,
    });
  }

  if (!scored.length) return null;
  scored.sort((a, b) => b.score - a.score);
  return scored[0]!.hit;
}

/** 从 Suggest 的原始 JSON 里取 `d[]`（结构不对返回空数组） */
export function parseSuggestJson(json: unknown): ImdbSuggestion[] {
  const d = (json as { d?: unknown } | null)?.d;
  return Array.isArray(d) ? (d as ImdbSuggestion[]) : [];
}

/* ============================================================
   ② JSON 解析：两条精确通道
   ============================================================ */

/** Stremio v3 的一条 */
export interface StremioSub {
  readonly id?: string;
  readonly url?: string;
  readonly lang?: string;
  readonly SubEncoding?: string;
  readonly subtitleFileName?: string;
  readonly movieReleaseName?: string;
}

/** Stremio v3 响应里的 `subtitles[]` */
export function parseStremioJson(json: unknown): StremioSub[] {
  const arr = (json as { subtitles?: unknown } | null)?.subtitles;
  return Array.isArray(arr) ? (arr as StremioSub[]) : [];
}

/** Stremio 的语言码是否是中文（`zho/chi/zht/zh` 以及 `zh-cn` 这类变体） */
export function isChineseLang(lang: string): boolean {
  return /^(zho|chi|zht|zh|zh-cn|zh-tw|zh-hans|zh-hant)$/i.test(String(lang || '').trim());
}

/** Stremio 中文 → 简体/繁体/双语标签 */
export function stremioLangLabel(lang: string, fileName: string): string {
  const k = String(lang || '').toLowerCase();
  const name = String(fileName || '').toLowerCase();
  const simple = k === 'zho' || k === 'chi' || k === 'zh' || k === 'zh-cn'
    || /(?<![a-z])(chs|sc|zh-cn)(?![a-z])|简|简中/i.test(name);
  const trad = k === 'zht' || k === 'zh-tw' || /(?<![a-z])(cht|tc|zh-tw)(?![a-z])|繁|繁中/i.test(name);
  if (simple && trad) return '双语';
  if (trad) return '繁体';
  if (simple) return '简体';
  if (k === 'eng' || k === 'en' || /(?<![a-z])(eng|english)(?![a-z])/i.test(name)) return '英文';
  return '未知';
}
