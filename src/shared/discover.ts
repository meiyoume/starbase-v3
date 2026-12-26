/**
 * **发现大厅的共享类型**（Main / Renderer 共用）。
 *
 * 为什么单独放 `shared/`：渲染层要展示这些结构，但**不能** import 主进程代码
 * （那会把 http-client / fs 一起打进渲染包，也会让 `npm run typecheck` 的
 * 两个 tsconfig 互相污染）。纯类型 + 纯常量放这里，解析逻辑留在主进程。
 */

/** 发现大厅的一个影视条目 */
export interface DiscoverItem {
  readonly id: string;
  readonly title: string;
  /**
   * **外文原名**（v4.2.1，来自豆瓣 `subject_suggest` 的 `sub_title`）。
   *
   * 豆瓣的 `title` 是中文名（`流浪地球`），`sub_title` 常带原名
   *（`The Wandering Earth`）。字幕检索必须用外文名 —— OpenSubtitles
   * 对中文词走全文模糊匹配，实测「流浪地球」返回 `Dragon Ball Z`。
   * 已做 HTML 实体解码（`J&#39;écris` → `J'écris`）。
   */
  readonly originalTitle?: string;
  /** 豆瓣评分；0 表示"暂无评分"（不要伪造成 0.0 分） */
  readonly score: number;
  /** 评分人数（榜单接口有，搜索接口没有） */
  readonly votes: number;
  readonly year: string;
  /** 地区可读文本（可能为空） */
  readonly region: string;
  readonly genres: readonly string[];
  readonly poster: string;
  readonly url: string;
  readonly actors: readonly string[];
  readonly directors?: readonly string[];
  readonly quote?: string;
  readonly duration?: string;
}

/** 分类：热门电影 / 热门剧集 / 热门综艺 / 动漫 / 豆瓣高分 */
export type DiscoverCategory = 'movie' | 'tv' | 'show' | 'anime' | 'top';

export type DiscoverSort = 'hot' | 'score' | 'new';

export const DISCOVER_CATEGORIES: readonly DiscoverCategory[] = ['movie', 'tv', 'show', 'anime', 'top'];
export const DISCOVER_SORTS: readonly DiscoverSort[] = ['hot', 'score', 'new'];

export const CATEGORY_LABEL: Readonly<Record<DiscoverCategory, string>> = {
  movie: '热门电影',
  tv: '热门剧集',
  show: '热门综艺',
  anime: '动漫',
  top: '豆瓣高分',
};

export const SORT_LABEL: Readonly<Record<DiscoverSort, string>> = {
  hot: '热度',
  score: '评分',
  new: '最新',
};

/** 一页列表（渲染层据此做"加载更多"） */
export interface DiscoverListPage {
  readonly items: readonly DiscoverItem[];
  readonly hasMore: boolean;
  readonly nextStart: number;
  /** 是否命中缓存（真机验收要能区分"真拉到"与"读缓存"） */
  readonly cached: boolean;
}

/** 条目详情 */
export interface DiscoverSubjectDetail {
  readonly id: string;
  readonly title: string;
  readonly score: number;
  readonly year: string;
  readonly region: string;
  readonly genres: readonly string[];
  readonly actors: readonly string[];
  readonly directors: readonly string[];
  readonly duration: string;
  readonly quote: string;
  readonly poster: string;
  readonly url: string;
}

/* ============================================================
   夸克搜盘（v3.1.0）
   ------------------------------------------------------------
   契约说明：内置源统一按 **PanSou 兼容协议**（`GET {endpoint}?kw=…`）
   取 JSON，再用 `parsePansou()` 归一。真机探活结论（2026-12-10 实测）：
   候选 8 个站点里只有 `so.252035.xyz` 的 REST 接口免登录免验证码且
   能稳定返回真实夸克链接；其余是空壳 SPA 或被 Cloudflare 拦。
   所以默认内置只放实测可用的源，其余靠「自定义源」扩展。
   ============================================================ */

/** 搜盘结果里的一条资源 */
export interface PanResource {
  /** 夸克分享 ID（`pan.quark.cn/s/<id>` 的那段），全局去重键 */
  readonly shareId: string;
  /** 完整分享链接（可能带 `?pwd=` 查询串） */
  readonly url: string;
  /** 4 位提取码（没有就是空串） */
  readonly password: string;
  /** 标题（来自源的 note/title，已清洗换行与多余空白） */
  readonly title: string;
  /** 规格徽章：4K / 蓝光 / 原盘 / 1080P / 合集 / 国语中字 … */
  readonly badges: readonly string[];
  /** 来源显示名 */
  readonly source: string;
  /** 源给的发布时间（原文，可能为空） */
  readonly publishedAt: string;
}

/** 单次搜盘的聚合结果 */
export interface PanSearchResult {
  readonly query: string;
  readonly items: readonly PanResource[];
  /** 每个源的命中/失败情况（界面显示"命中源统计"用） */
  readonly sources: readonly PanSourceStat[];
  /** 是否命中 5 分钟缓存 */
  readonly cached: boolean;
  /**
   * **整轮限流冷却剩余毫秒数**（v3.7.0）。
   *
   * 只有所有源都被明确限流（403 / 429）时才 > 0；界面据此显示
   * 「源站限流，X 秒后可重试」并禁用重试按钮。
   * 超时 / 5xx / 网络波动**绝不算限流**（那些重试就能好，见 `pan-search.ts`）。
   */
  readonly retryAfterMs?: number;
  /**
   * **实际用于检索的关键词**（v3.7.0 自动降级补搜）。
   *
   * 首选词 0 条时会用精简词再搜一次；这里回传最终生效的那个词，
   * 界面可提示「改成"流浪地球"搜到了」。
   */
  readonly usedQuery?: string;
  /**
   * **全部结果都只是"模糊关联"**（v4.0.3）。
   *
   * 没有任何一条标题真正包含片名（Tier 0/1），例如冷门片只被聚合站
   * 按分词糊出来一堆不相干资源。此时界面显示灰标
   * 「以下为模糊关联结果，可能非本片」，不假装是精确命中。
   */
  readonly weak?: boolean;
  /**
   * **还没查过的启用源数量**（v4.0.2）。
   *
   * > 0 时结果列表底部显示「继续从其他源搜更多」。默认只有一个内置源，
   * 所以这个按钮只在用户加了自定义源、或首轮预算没轮到后面的源时出现。
   */
  readonly remainingSources?: number;
}

export interface PanSourceStat {
  readonly id: string;
  readonly name: string;
  readonly ok: boolean;
  readonly count: number;
  /** 失败原因（超时 / HTTP 502 / 解析失败…），成功时为空 */
  readonly error: string;
  readonly ms: number;
  /** 该源被明确限流时的冷却剩余毫秒（v3.7.0；非限流失败为 0） */
  readonly retryAfterMs?: number;
}

/** 可配置的搜盘源 */
export interface PanSourceConfig {
  /** 稳定 id（内置源就是域名 key，自定义源由主进程生成） */
  readonly id: string;
  readonly name: string;
  /** 搜索接口地址；内置源支持 `{kw}` 占位，没有占位就自动拼 `?kw=` */
  readonly endpoint: string;
  readonly enabled: boolean;
  /** `builtin` 只读（只能改开关），`custom` 可删 */
  readonly kind: 'builtin' | 'custom';
}

/** 规格徽章的识别顺序（先命中先显示，避免"4K 蓝光 原盘"三连重复） */
export const PAN_BADGE_RULES = [
  { label: '原盘', re: /原盘|BDMV|ISO(?!\d)/i },
  { label: '4K', re: /4K|2160[Pp]|UHD/i },
  { label: '蓝光', re: /蓝光|Blu-?ray|BDRip|REMUX/i },
  { label: '1080P', re: /1080[Pp]/ },
  { label: '720P', re: /720[Pp]/ },
  { label: '杜比视界', re: /杜比视界|Dolby\s*Vision|DV(?![A-Za-z])/i },
  { label: 'HDR', re: /HDR(?:10)?(?![A-Za-z])/i },
  { label: '合集', re: /合集|全集|全\s*\d+\s*季|季全|打包/i },
  { label: '国语中字', re: /国语中字|国配|中字|简中|简体|字幕/i },
] as const;

/** 徽章标签联合类型（从规则表推导，避免维护两份字面量） */
export type PanBadgeLabel = (typeof PAN_BADGE_RULES)[number]['label'];

/* ============================================================
   豆瓣标题 → 搜盘关键词（v3.1.1）
   ============================================================ */

/** 中日韩统一表意文字（含扩展 A 与兼容区） */
const CJK_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/;

/* ============================================================
   搜盘结果相关性（v4.0.3）
   ============================================================ */

/**
 * 相关性档位：
 *  3 = 标题**完整包含**片名（忽略大小写/标点/年份/规格词）
 *  2 = 含片名核心词（去掉季集数字的片名，≥2 字）或英文原名
 *  1 = 仅模糊命中部分字（片名里的连续 2 字 / 一半字符）
 *  0 = 标题里根本没有片名的关键词（搜《突如其来》返回《攀登梅鲁峰》）
 */
export type PanTier = 0 | 1 | 2 | 3;

/** 规格/年份噪声：相关性判断前先剔掉，否则 "4K"、"2024" 会被误当片名 */
const PAN_TITLE_NOISE = /(?:19|20)\d{2}|2160p|1080p|720p|480p|4k|uhd|hdr|hevc|avc|x26[45]|h\.?26[45]|web-?dl|webrip|blu-?ray|bdrip|remux|aac|dts|ddp?|atmos|国语|粤语|中字|简中|繁中|双语|内封|内嵌|全集|合集|未删减|高清|超清|蓝光|原盘/gi;

function stripNoise(s: string): string {
  return String(s || '').replace(PAN_TITLE_NOISE, ' ');
}

/** 归一：小写 + 去标点/空白（中英混排都能对齐） */
export function normalizePanText(s: string): string {
  return stripNoise(s)
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

/** 片名核心词：去尾部季/集数字，取最长的那一段 */
export function panCoreWord(query: string): string {
  const norm = normalizePanText(query);
  if (!norm) return '';
  const noSeason = norm.replace(/\d+$/u, '');
  const base = noSeason.length >= 2 ? noSeason : norm;
  if (base.length <= 8) return base;
  return base.slice(0, 8);
}

/** 英文原名（query 里拉丁字母的那一段） */
function panLatin(query: string): string {
  const m = String(query || '').match(/[a-z][a-z0-9'’:.\-\s]+/i);
  const s = m ? normalizePanText(m[0]) : '';
  return s.length >= 3 ? s : '';
}

/** 最长公共子串长度（短串，直接 DP） */
function longestCommon(a: string, b: string): number {
  if (!a || !b) return 0;
  let best = 0;
  let prev = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    const cur = new Array<number>(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j++) {
      if (a[i - 1] === b[j - 1]) {
        cur[j] = (prev[j - 1] ?? 0) + 1;
        if (cur[j]! > best) best = cur[j]!;
      }
    }
    prev = cur;
  }
  return best;
}

/** 判断 title 里是否出现 query 的任意连续 n 字片段 */
function hasRun(title: string, query: string, n: number): boolean {
  if (query.length < n) return false;
  for (let i = 0; i + n <= query.length; i++) {
    if (title.includes(query.slice(i, i + n))) return true;
  }
  return false;
}

/** 单条结果的相关性档位 */
export function panRelevance(title: string, query: string): PanTier {
  const t = normalizePanText(title);
  const q = normalizePanText(query);
  if (!t || !q) return 0;
  if (t.includes(q)) return 3;
  const core = panCoreWord(query);
  if (core && core !== q && t.includes(core)) return 2;
  const latin = panLatin(query);
  if (latin && t.includes(latin)) return 2;
  /** 片名里连续 2 字出现，或命中一半以上字符 → 模糊关联 */
  if (hasRun(t, q, 2)) return 1;
  if (longestCommon(t, q) >= Math.max(2, Math.ceil(q.length / 2))) return 1;
  return 0;
}

/**
 * **按相关性 + 清晰度 + 新鲜度排序**（v4.0.3）。
 *
 * 相关性是第一权重：搜《突如其来》时，《攀登梅鲁峰》《金刚狼》这种
 * 标题里完全没有片名词的结果必须沉到最底（并在有真匹配时直接过滤掉）。
 */
export function sortPanResources(
  items: readonly PanResource[],
  deadIds: readonly string[] = [],
  query = '',
): PanResource[] {
  const idx = new Map<string, number>();
  items.forEach((it, i) => idx.set(it.shareId, i));
  const dead = new Set(deadIds);
  const queries = String(query || '').trim();
  const tierOf = (it: PanResource): PanTier => (queries ? panRelevance(`${it.title} ${it.badges.join(' ')}`, queries) : 3);
  const qualityRank = (it: PanResource): number => {
    const b = it.badges;
    if (b.includes('原盘')) return 5;
    if (b.includes('4K')) return 4;
    if (b.includes('蓝光')) return 3;
    if (b.includes('1080P')) return 2;
    if (b.includes('720P')) return 1;
    return 0;
  };
  return [...items].sort((a, b) => {
    const ra = tierOf(a);
    const rb = tierOf(b);
    if (ra !== rb) return rb - ra;
    const da = dead.has(a.shareId) ? 1 : 0;
    const db = dead.has(b.shareId) ? 1 : 0;
    if (da !== db) return da - db;
    const qa = qualityRank(a);
    const qb = qualityRank(b);
    if (qa !== qb) return qb - qa;
    const ta = Date.parse(a.publishedAt);
    const tb = Date.parse(b.publishedAt);
    const va = Number.isFinite(ta) ? ta : -Infinity;
    const vb = Number.isFinite(tb) ? tb : -Infinity;
    if (va !== vb) return vb - va;
    return (idx.get(a.shareId) ?? 0) - (idx.get(b.shareId) ?? 0);
  });
}

/**
 * **排序 + 垃圾过滤**（v4.0.3）。
 *
 * 存在 Tier ≥ 2 的真匹配时，Tier 0（标题毫无片名关键词）直接丢掉；
 * 全部都是 Tier 0（片名太冷门/源站只给了模糊结果）时不丢，但 `weak=true`，
 * 界面用灰标说明「以下为模糊关联结果，可能非本片」——不假装是精确命中。
 */
export function rankPanResources(
  items: readonly PanResource[],
  deadIds: readonly string[] = [],
  query = '',
): { items: PanResource[]; weak: boolean } {
  const sorted = sortPanResources(items, deadIds, query);
  const q = String(query || '').trim();
  if (!q) return { items: sorted, weak: false };
  const tiers = sorted.map((it) => panRelevance(`${it.title} ${it.badges.join(' ')}`, q));
  const hasGood = tiers.some((t) => t >= 2);
  if (!hasGood) return { items: sorted, weak: sorted.length > 0 };
  const kept = sorted.filter((_, i) => (tiers[i] ?? 0) >= 1);
  return { items: kept.length ? kept : sorted, weak: false };
}


/**
 * **这一条错误是否代表"分享真的失效了"**（v3.1.1，防误标「已失效」）。
 *
 * 主进程把两类情况都归进了 `BAD_INPUT`：
 *   · 分享被取消/过期（`code=41012`「好友已取消了分享」/ `41031` / 裸 404）—— **真失效**；
 *   · 分享还能打开但里面没有可播视频（纯文档/纯广告）—— **链接是活的**。
 *
 * 用户手测发现的误标就是这两类被混为一谈：视频明明起播了，
 * 结果行却被打上「已失效」。所以「已失效」标签只认第一类。
 *
 * 判据与主进程 `looksLikeDeadShare` 完全一致（都看 detail/message 里的码）。
 */
export function isRealDeadShare(err: { code: string; message: string; detail?: string }): boolean {
  if (err.code !== 'BAD_INPUT') return false;
  const s = `${err.detail ?? ''} ${err.message}`;
  /** 明确的失效业务码 */
  if (/41012|41031/.test(s)) return true;
  /** 裸 404（响应体没带业务码）：路径对但分享没了 */
  if (/status=404|HTTP 404|返回 404/.test(s)) return true;
  /** "分享里没有可播视频" → 链接活着，只是内容不是视频 */
  return false;
}

/**
 * 末尾年份括号：`(2026)` / `（2026）` / `[2026]` / `【2026】`。
 * ⚠ 不带 `g` 旗标：带 g 的正则对象有 `lastIndex` 状态，
 * 一旦将来有人拿它 `.test()` 就会在两次调用间抖动。
 */
const YEAR_TAIL_RE = /\s*[(（[【]\s*(?:19|20)\d{2}\s*[)）\]】]\s*$/;

/**
 * **把豆瓣标题清洗成适合搜盘的纯中文片名**（纯函数，主进程/渲染层共用）。
 *
 * 为什么必须有：豆瓣标题长这样 ——
 *   `懦夫 Coward (2026)` / `黑球 La bola negra (2026)` /
 *   `花样年华 In the Mood for Love (2000)` / `庆余年 第二季 (2024)`
 * 直接拿去搜盘，公共源的关键词匹配会**整体命中失败**（真机实测：
 * 「黑球 La bola negra (2026)」0 条，清洗成「黑球」后 5~30 条）。
 *
 * 清洗顺序（不可颠倒）：
 *  ① 去零宽/方向控制字符（豆瓣偶有）；
 *  ② 去末尾年份括号；
 *  ③ 去「第X季」「Season N」「S1」这类季数后缀；
 *  ④ 若有中文：从第一个中文字符开始，并切掉中文之后紧跟的外文尾巴
 *     → `花样年华 In the Mood for Love` 得 `花样年华`；
 *  ⑤ 收尾去掉首尾标点/连接号，压空白。
 *
 * ⚠ **纯英文片名原样返回**（`Oppenheimer` 保持不动）—— 不在这里猜"够不够短"，
 * 由调用方（`searchKeywordCandidates`）决定补搜策略。
 */
export function cleanDoubanTitle(raw: string): string {
  let s = String(raw || '');
  s = s.replace(/[\u200B-\u200F\u202A-\u202E\uFEFF]/g, '');
  /** 年份括号可能连写两层（`某某 (2024) (2025)`），循环剥到没有为止 */
  for (let i = 0; i < 3 && YEAR_TAIL_RE.test(s); i++) s = s.replace(YEAR_TAIL_RE, '');
  s = s.replace(/\s*(?:第\s*[一二三四五六七八九十百\d]+\s*季|Season\s*\d+|S\d{1,2})\s*$/gi, '');
  if (CJK_RE.test(s)) {
    const first = s.search(CJK_RE);
    if (first > 0) s = s.slice(first);
    /** 中文 + 空格 + 外文尾巴 → 只留中文那段 */
    const tail = s.match(/^(.*?[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF])\s+[A-Za-z\u00C0-\u024F].*$/);
    if (tail && tail[1]) s = tail[1];
  }
  /**
   * **冒号副标题只留主名**（v4.0.0）。
   *
   * `蚊子杯：最后一役 The Mosquito Bowl` → `蚊子杯`；`沙丘：第二部` → `沙丘`。
   * 副标题（无论中英文冒号）在盘搜里会把关键词拉长成整串，命中率反而暴跌。
   * ⚠ 只切"冒号前有中文"的标题：`Mission: Impossible` 这类纯外文名保持完整。
   */
  const colon = s.match(/^(.*?[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF])\s*[:：]\s*.+$/);
  if (colon && colon[1] && colon[1].trim().length >= 2) s = colon[1];
  s = s.replace(/^[\s:：·\-—–_]+/g, '').replace(/[\s:：·\-—–_]+$/g, '');
  return s.replace(/\s{2,}/g, ' ').trim();
}

/**
 * **一次搜索要用的关键词候选**（去重、保序）。
 *
 * 第 1 个是"最可能有结果"的清洗名，后面是补搜用的原英文名/完整标题。
 * 调用方约定：**先用第 1 个搜，结果 < 3 条时才依次追加后面的候选**，
 * 合并去重 —— 既提高命中率又不多烧上游配额（公共源实测约 12 秒 1 次）。
 */
export function searchKeywordCandidates(rawTitle: string): string[] {
  const raw = String(rawTitle || '').trim();
  const out: string[] = [];
  const push = (v: string): void => {
    const t = v.trim();
    if (!t || t.length > 60) return;
    if (out.some((x) => x.toLowerCase() === t.toLowerCase())) return;
    out.push(t);
  };
  push(cleanDoubanTitle(raw));
  /** 补搜候选：不带年份括号的完整标题（保留英文副标题） */
  push(raw.replace(/\s*[(（[【]\s*(?:19|20)\d{2}\s*[)）\]】]\s*$/g, '').trim());
  push(raw);
  return out;
}

/* ============================================================
   v3.2.0：种子文件名 → 干净片名（「继续观看」卡片用）
   ============================================================ */

/**
 * 技术标记词表（命中即从该位置往后整段丢弃）。
 *
 * 真机样本（用户截图里露出的那种）：
 * ```
 * The.Incredible.Hulk.2008.2160p.BluRay.REMUX.DV.HDR.HEVC.DTS-HD.MA.5.1-FGT.mkv
 * 流浪地球2.2023.2160p.WEB-DL.H265.10bit.DDP5.1-ZmWeb.mp4
 * ```
 * 特征：点/下划线分隔，尾部全是画质/编码/音轨/压制组 token。
 */
const TECH_TOKENS = [
  '2160p', '1080p', '720p', '480p', '4k', '8k', 'uhd',
  'bluray', 'blu-ray', 'bdrip', 'brrip', 'webrip', 'web-dl', 'webdl', 'hdtv', 'dvdrip', 'remux',
  'hdr', 'hdr10', 'hdr10+', 'dolby', 'dv', 'dovi', 'sdr',
  'hevc', 'h265', 'h264', 'x265', 'x264', 'avc', 'av1',
  'aac', 'ac3', 'dts', 'dts-hd', 'truehd', 'atmos', 'ddp', 'ddp5', 'dd5', 'flac', 'ma',
  '10bit', '8bit', 'hq', 'proper', 'repack', 'extended', 'uncut', 'remastered',
  'internal', 'limited', 'complete',
];

/**
 * **把种子/文件名美化成干净片名**。
 *
 * 输入输出示例（都在 `tests/title-beautify.test.ts` 里钉死）：
 * ```
 * The.Incredible.Hulk.2008.2160p.BluRay.REMUX.DV.HDR.HEVC.DTS-HD.MA.5.1-FGT.mkv
 *   → { title: 'The Incredible Hulk', year: 2008, tag4k: true }
 * 流浪地球2.2023.2160p.WEB-DL.H265.10bit.DDP5.1-ZmWeb.mp4
 *   → { title: '流浪地球2', year: 2023, tag4k: true }
 * ```
 *
 * 算法（保守，宁可少切也不切坏）：
 *  ① 去扩展名、去括号内年份（复用 `cleanDoubanTitle` 的年份逻辑）；
 *  ② 按 `. _` 切 token，**从第一个技术标记处截断**；
 *  ③ 同时丢弃「纯 4 位年份」token（但记下来当 `year`）；
 *  ④ 剩下的 token 用空格拼回；中文之间不加空格；
 *  ⑤ `4K` 标签看原串是否含 2160p/4K/UHD/REMUX。
 */
export function beautifyMediaTitle(raw: string): { title: string; year?: number; tag4k: boolean } {
  const src = String(raw || '').trim();
  if (!src) return { title: '', tag4k: false };

  /** ① 去扩展名（只认常见的，避免把片名里的"."当扩展名） */
  let s = src.replace(/\.(mkv|mp4|avi|mov|wmv|flv|ts|m2ts|rmvb|webm|m4v|mpg|mpeg)$/i, '');
  /**
   * 去掉**任意位置**的方括号压制组（`[YYeTs]` / `【某某字幕组】`）。
   * 真机踩到：原来只处理"尾部"，`庆余年 第二季 [YYeTs] 2160p` 这种
   * 方括号在中间的就漏了，标签留在显示名里。
   */
  s = s.replace(/\s*[[【][^\]】]{1,24}[\]】]\s*/g, ' ');
  /** 去尾部 `-FGT` 这类压制组后缀 */
  s = s.replace(/[-_]\s*[A-Za-z0-9]{2,12}$/, '');

  const tag4k = /(?:2160p|\b4k\b|\buhd\b|\bremux\b)/i.test(src);

  /** ② 切 token 并截断 */
  const parts = s.split(/[._\s]+/).filter(Boolean);
  const kept: string[] = [];
  let year: number | undefined;
  for (const p of parts) {
    const low = p.toLowerCase();
    /** 纯年份 → 若前面已有片名则截断；首词就是年份的片名（如《2012》《1917》）先保留 */
    if (/^(19|20)\d{2}$/.test(p)) {
      if (kept.length > 0) {
        year = Number(p);
        break;
      }
      kept.push(p);
      continue;
    }
    if (TECH_TOKENS.includes(low)) break;
    /** 形如 `DDP5`、`DD5.1`、`H265-10bit` 的组合词 */
    if (/^(?:ddp?|aac|ac3|dts|h)\.?\d/i.test(low) && /\d/.test(low)) break;
    kept.push(p);
  }

  let title = kept.join(' ');
  /**
   * ③ 中文片名后面跟着的**英文副标题整段丢弃**。
   *
   * `花样年华 In the Mood for Love 2000 1080p` → 截到年份时 kept 是
   * `['花样年华','In','the','Mood','for','Love']`，拼回后中文与英文粘在一起
   * 变成 `花样年华IntheMoodforLove`（真机单测抓到）。
   * 规则：出现第一个中文字符后，若后面还有纯 ASCII token，就从那里截断。
   */
  const CJK = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/;
  if (CJK.test(title)) {
    /** 找到最后一个中文字符的位置，从它之后截断 */
    let lastCjk = -1;
    for (let i = 0; i < title.length; i++) {
      if (CJK.test(title[i]!)) lastCjk = i;
    }
    if (lastCjk >= 0 && /[A-Za-z]{2,}/.test(title.slice(lastCjk + 1))) {
      title = title.slice(0, lastCjk + 1);
    }
    /** 中文之间不加空格（`流浪地球 2` → `流浪地球2` 更自然） */
    title = title.replace(/\s+/g, '');
  }
  /** ④ 兜底：全被切光就用原串（宁可丑也不空） */
  if (!title) title = cleanDoubanTitle(s) || s;
  title = title.replace(/\s{2,}/g, ' ').replace(/^[\s:：·\-—–_]+|[\s:：·\-—–_]+$/g, '').trim();

  return year !== undefined ? { title, year, tag4k } : { title, tag4k };
}


