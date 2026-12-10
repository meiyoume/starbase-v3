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
}

export interface PanSourceStat {
  readonly id: string;
  readonly name: string;
  readonly ok: boolean;
  readonly count: number;
  /** 失败原因（超时 / HTTP 502 / 解析失败…），成功时为空 */
  readonly error: string;
  readonly ms: number;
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

