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
