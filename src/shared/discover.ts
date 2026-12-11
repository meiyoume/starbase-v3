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
/**
 * **结果排序**（v3.1.1：有效/高清/较新优先，失效沉底）。
 *
 * 排序键（依次比较）：
 *  ① 已失效（点过且确认打不开）沉底；
 *  ② 清晰度档位：原盘 > 4K > 蓝光 > 1080P > 720P > 无标注；
 *  ③ 发布时间倒序；
 *  ④ 源顺序（稳定排序）。
 *
 * 为什么必须显式排失效：公共源按发布时间倒序返回，同一批被取消的分享
 * 经常连着排在最前面（真机实测「伟大的长征」前 5 条有 4 条死链）。
 */
export function sortPanResources(
  items: readonly PanResource[],
  deadIds: readonly string[] = [],
): PanResource[] {
  const idx = new Map<string, number>();
  items.forEach((it, i) => idx.set(it.shareId, i));
  const dead = new Set(deadIds);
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
    /** 纯年份 → 记为 year 并继续往后看（后面通常是技术串，会被下一步截断） */
    if (/^(19|20)\d{2}$/.test(p)) {
      year = Number(p);
      break;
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


