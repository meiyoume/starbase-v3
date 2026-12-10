import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DiscoverCategory, DiscoverItem, DiscoverSort, DiscoverSubjectDetail, PanResource, PanSearchResult, PanSourceStat } from '../../shared/discover';
import {
  CATEGORY_LABEL, DISCOVER_CATEGORIES, DISCOVER_SORTS, SORT_LABEL,
  beautifyMediaTitle, cleanDoubanTitle, searchKeywordCandidates, sortPanResources,
} from '../../shared/discover';
import { formatErrorMessage } from '../../shared/format-error';
import { formatClock as clock } from '../../shared/library';
import { bridge } from './bridge';
import { PanResultList, PanSourcesDialog } from './PanSearch';

export interface DiscoverPageProps {
  readonly onToast: (text: string, kind?: 'info' | 'error') => void;
  /** 打开网盘并按片名搜索（详情面板动作 1） */
  readonly onFindInQuark: (title: string) => void;
  /** 聚焦顶栏命令条并提示粘贴链接（详情面板动作 2） */
  readonly onAskPasteLink: (title: string) => void;
  /** 外部塞进来的搜索词（顶栏命令条回车时） */
  readonly searchSeed?: string;
  readonly onSearchSeedUsed?: () => void;
  /** 收藏状态变化（让"记录"页同步） */
  readonly onFavoritesChanged?: () => void;
  readonly favoriteIds?: readonly string[];
  /** 「继续观看」横条用：最近一条观看记录（有才显示） */
  readonly resume?: { title: string; atSec: number; durationSec: number } | null;
  /** 点「继续观看」→ 续播 */
  readonly onResume?: () => void;
  /** 点「继续观看」卡片右上角的「×」→ 删掉这条记录（失效卡片清理用） */
  readonly onResumeDismiss?: () => void;
  /**
   * **在发现页点「直接播放」**（v3.1.1）。
   *
   * 必须由 App 处理，因为切换播放舞台是 App 的状态机职责：
   * 关抽屉 → `nav='quark'` + `playing=true`（挂载 PlayerStage）→ 起播 → 记录来源页。
   * 本组件自己起播会导致 mpv 浮在发现页上、没有播放顶栏与底栏、关不掉
   * （v3.1.0 手测的严重缺陷）。
   */
  readonly onPlayPan?: (req: PlayPanRequest) => void;
  /**
   * **已知失效的 shareId**（由 App 持有，跨页面共享）。
   *
   * v3.1.0 把它放在本组件 state 里，导致两个问题：
   *  ① 切到播放页再回来就丢失；
   *  ② 起播逻辑在 App 层无法登记/读取同一个集合。
   * 现在只作为**只读输入**，写入统一走 `onPanDead`。
   */
  readonly knownDead?: readonly string[];
  /** 登记新增的失效 shareId（App 做去重与持久化） */
  readonly onPanDead?: (ids: readonly string[]) => void;
  /**
   * **页面状态快照（v3.1.1）**。
   *
   * 从发现大厅点播 → `nav` 切到 `quark` → 本组件被**卸载**，state 全丢。
   * 用户关掉播放回来必须还在刚才的搜索结果上（这是明确的产品要求），
   * 所以把搜索词/结果/搜索模式提到 App 里存一份，重新挂载时原样恢复。
   */
  readonly snapshot?: DiscoverPageSnapshot | null;
  readonly onSnapshot?: (s: DiscoverPageSnapshot) => void;
}

/** 发现页需要跨挂载保留的状态（只存可序列化的展示数据） */
export interface DiscoverPageSnapshot {
  readonly panKw: string;
  readonly panResult: PanSearchResult | null;
  readonly query: string;
  readonly resultTab: 'pan' | 'douban';
}

/** 发现页发起播盘的请求（App 据此走完整舞台闭环） */
export interface PlayPanRequest {
  readonly item: PanResource;
  /** 候选池（自动换源用） */
  readonly pool: readonly PanResource[];
  /** 已知失效的 shareId（换源时跳过） */
  readonly knownDead: readonly string[];
  /** 来源页（App 记录，供「← 返回发现」） */
  readonly origin: 'discover';
}

/**
 * **发现大厅**：豆瓣真实热门海报墙。
 *
 * 关键实现点（都是真机踩出来的）：
 *  ① **海报必须走主进程代理**。豆瓣图床防盗链：带
 *     `Referer: https://movie.douban.com/` → 200；空 Referer → 418；
 *     错误 Referer → 403。所以 `<img src="https://img3.doubanio.com/...">`
 *     从 `star://app` 里加载一定裂图，`referrerPolicy="no-referrer"`
 *     只会让它变成 418。这里先 `discover:posters` 批量拿 `data:` URL。
 *  ② **失败必须有优雅降级封面**：拿不到图时画一块渐变 + 片名首字，
 *     绝不留破图图标。
 *  ③ 数据懒加载：进页面才请求，空态/错误态给白话提示 + 重试按钮。
 */
export function DiscoverPage(props: DiscoverPageProps): JSX.Element {
  const [cat, setCat] = useState<DiscoverCategory>('movie');
  const [sort, setSort] = useState<DiscoverSort>('hot');
  const [items, setItems] = useState<readonly DiscoverItem[]>([]);
  const [posters, setPosters] = useState<Record<string, string>>({});
  const [nextStart, setNextStart] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [detail, setDetail] = useState<DiscoverSubjectDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  /** 搜索模式（关键词）——非空时覆盖分类列表 */
  const [query, setQuery] = useState(props.snapshot?.query ?? '');
  /**
   * **搜索结果双 Tab**（v3.1.1）、`pan` = 全网夸克片源（能直接播），`douban` = 豆瓣影片（海报墙）。
   *
   * ⚠ **默认值必须是 `douban`，不能是 `pan`**：
   * 从侧栏点进「发现」时既没有搜盘结果也没有搜盘态，
   * 若默认落 `pan`，下面 `resultTab === 'pan' && (panResult || panLoading || panError)`
   * 为假 → 落到空态分支 → **海报墙整块不渲染**（成品验收实测 `卡片数=0`）。
   * 只有顶栏命令条送搜索词进来（`searchSeed` effect / 一键直搜）才主动切到 `pan`。
   */
  const [resultTab, setResultTab] = useState<'pan' | 'douban'>(props.snapshot?.resultTab ?? 'douban');
  /**
   * `runPanSearch` 定义在后面，但 seed effect 要调它 → 用 ref 间接调用，
   * 避免把整个组件拖成 TDZ 顺序敏感。
   */
  const runPanSearchRef = useRef<((kw: string) => void) | null>(null);
  const reqSeq = useRef(0);

  /* ---- v3.1.0：公共夸克搜盘 ---- */
  /** 搜盘输入框内容（与豆瓣搜索 `query` 分开：两者是不同数据源） */
  const [panKw, setPanKw] = useState(props.snapshot?.panKw ?? '');
  /** 非 null 表示正在显示搜盘结果视图 */
  const [panResult, setPanResult] = useState<PanSearchResult | null>(props.snapshot?.panResult ?? null);
  const [panLoading, setPanLoading] = useState(false);
  const [panError, setPanError] = useState('');
  const [sourcesOpen, setSourcesOpen] = useState(false);
  /** 抽屉内嵌搜盘的状态（与顶部结果页互不干扰） */
  const [drawerPan, setDrawerPan] = useState<PanSearchResult | null>(null);
  const [drawerPanLoading, setDrawerPanLoading] = useState(false);
  const [drawerPanError, setDrawerPanError] = useState('');
  const panSeq = useRef(0);
  const drawerPanSeq = useRef(0);
  /**
   * **已知失效标记**：由 App 持有并作为只读输入传入（v3.1.1）。
   *
   * 放在本组件 state 里会被"切到播放页再回来"清空，而 App 层的起播/换源
   * 又需要读同一个集合 → 必须提升。写入统一走 `props.onPanDead`。
   */
  const panDead = props.knownDead ?? [];

  const loadPosters = useCallback(async (list: readonly DiscoverItem[]) => {
    const urls = list.map((x) => x.poster).filter(Boolean);
    if (!urls.length) return;
    try {
      const map = await bridge().invoke('discover:posters', urls);
      if (map && typeof map === 'object') {
        setPosters((prev) => ({ ...prev, ...map }));
      }
    } catch { /* 海报拿不到就走降级封面，不影响列表 */ }
  }, []);

  const loadList = useCallback(async (opts: { force?: boolean; append?: boolean } = {}) => {
    const seq = ++reqSeq.current;
    if (opts.append) setLoadingMore(true);
    else { setLoading(true); setError(''); }
    try {
      const start = opts.append ? nextStart : 0;
      const r = await bridge().invoke('discover:list', cat, sort, start, opts.force ? { force: true } : undefined);
      /** 竞态保护：用户连点分类时，只认最后一次请求 */
      if (seq !== reqSeq.current) return;
      if (!r.ok) {
        setError(r.error.message);
        if (!opts.append) setItems([]);
        return;
      }
      const merged = opts.append ? [...items, ...r.data.items] : [...r.data.items];
      setItems(merged);
      setNextStart(r.data.nextStart);
      setHasMore(r.data.hasMore);
      void loadPosters(r.data.items);
    } catch (e) {
      if (seq === reqSeq.current) setError(formatErrorMessage(e));
    } finally {
      if (seq === reqSeq.current) { setLoading(false); setLoadingMore(false); }
    }
  }, [cat, sort, nextStart, items, loadPosters]);

  const runSearch = useCallback(async (q: string) => {
    const kw = q.trim();
    if (!kw) return;
    const seq = ++reqSeq.current;
    setLoading(true);
    setError('');
    try {
      const r = await bridge().invoke('discover:search', kw);
      if (seq !== reqSeq.current) return;
      if (!r.ok) { setError(r.error.message); setItems([]); return; }
      setItems(r.data);
      setHasMore(false);
      setNextStart(r.data.length);
      void loadPosters(r.data);
    } catch (e) {
      if (seq === reqSeq.current) setError(formatErrorMessage(e));
    } finally {
      if (seq === reqSeq.current) setLoading(false);
    }
  }, [loadPosters]);

  /** 首次进入 + 分类/排序变化 */
  useEffect(() => {
    if (query) return;
    void loadList();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cat, sort]);

  /**
   * **挂载时上报快照（v3.1.1）**：切去播放页前由 App 记住这些状态，
   * 关掉播放回到发现大厅时原样恢复（搜索词 + 结果列表 + 当前 Tab）。
   */
  useEffect(() => {
    props.onSnapshot?.({ panKw, panResult, query, resultTab });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panKw, panResult, query, resultTab]);

  /**
   * **恢复快照后补拉豆瓣列表**：`panResult` 能原样还原（纯内存数据），
   * 但豆瓣海报墙是分页请求的结果，不重新拉就是空列表 ——
   * 用户切到「豆瓣影片」Tab 会看到空白，看起来像丢了结果。
   */
  const restoredRef = useRef(false);
  useEffect(() => {
    if (restoredRef.current) return;
    const seed = (props.snapshot?.query ?? '').trim();
    if (!seed) return;
    restoredRef.current = true;
    void runSearch(seed);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * 顶栏命令条送来的搜索词（v3.1.1：**同时搜豆瓣与搜盘**）。
   *
   * v3.1.0 只搜豆瓣 —— 用户从顶栏输片名进来，看到的是海报墙，
   * 完全不知道下面还有可播的夸克片源。现在一次入口双路开搜，
   * 并用 `resultTab` 突出「全网夸克片源」。
   */
  useEffect(() => {
    const seed = (props.searchSeed ?? '').trim();
    if (!seed) return;
    setQuery(seed);
    void runSearch(seed);
    /**
     * 搜盘也用**清洗后的片名**（`懦夫 Coward (2026)` → `懦夫`），
     * 命中率显著更高；同时把输入框填上，用户能继续手改。
     */
    const kw = cleanDoubanTitle(seed) || seed;
    setPanKw(kw);
    runPanSearchRef.current?.(kw);
    /** 默认落在「夸克片源」Tab —— 用户搜片的第一诉求是"能不能看" */
    setResultTab('pan');
    props.onSearchSeedUsed?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.searchSeed]);

  const openDetail = useCallback(async (it: DiscoverItem) => {
    setDetailLoading(true);
    /** 先塞一个占位详情，面板立刻出现（体感 0ms），再补真实数据 */
    setDetail({
      id: it.id, title: it.title, score: it.score, year: it.year,
      region: it.region, genres: it.genres, actors: it.actors,
      directors: [], duration: it.duration ?? '', quote: it.quote ?? '',
      poster: it.poster, url: it.url,
    });
    try {
      const r = await bridge().invoke('discover:detail', it.id, it.poster);
      if (r.ok) {
        setDetail({ ...r.data, poster: r.data.poster || it.poster });
        /** 详情海报也走代理 */
        if (r.data.poster) void loadPosters([{ ...it, poster: r.data.poster }]);
      }
    } catch { /* 详情拿不到就展示列表里已有的字段 */ }
    finally { setDetailLoading(false); }
  }, [loadPosters]);

  const favIds = useMemo(() => new Set(props.favoriteIds ?? []), [props.favoriteIds]);
  const isFav = useCallback((it: DiscoverItem) => favIds.has(`douban|${it.id}`), [favIds]);

  const toggleFav = useCallback(async (it: DiscoverItem, ev?: React.MouseEvent) => {
    ev?.stopPropagation();
    try {
      const r = await bridge().invoke('library:toggleFavorite', {
        title: it.title,
        subjectId: it.id,
        poster: it.poster,
        score: it.score,
        year: it.year,
        sourceType: 'quark',
        fid: '', filePath: '', dirFid: '', shareKey: '',
      });
      props.onToast(r.favorited ? `已收藏《${it.title}》` : `已取消收藏《${it.title}》`);
      props.onFavoritesChanged?.();
    } catch (e) {
      props.onToast(formatErrorMessage(e), 'error');
    }
  }, [props]);

  const posterOf = (it: DiscoverItem): string => posters[it.poster] ?? '';

  /* ============================================================
     v3.1.0：搜盘动作
     ============================================================ */

  /**
   * 搜盘（顶部搜盘栏）。
   *
   * 用递增序号丢弃过期响应 —— 用户连打几个词时，
   * 先发的慢请求绝不能覆盖后发的快请求结果（真机实测过这个竞态）。
   */
  const runPanSearch = useCallback(async (kwRaw: string, force = false) => {
    const kw = kwRaw.trim();
    if (!kw) return;
    /** 在执行搜索时切到「夸克片源」Tab（否则结果存在却不显示） */
    setResultTab('pan');
    const seq = ++panSeq.current;
    setPanKw(kw);
    setPanLoading(true);
    setPanError('');
    try {
      const r = await bridge().invoke('discover:panSearch', kw, force ? { force: true } : undefined);
      if (seq !== panSeq.current) return;
      if (r.ok) setPanResult(r.data);
      else { setPanError(r.error.message); setPanResult(null); }
    } catch (e) {
      if (seq !== panSeq.current) return;
      setPanError(formatErrorMessage(e));
      setPanResult(null);
    } finally {
      if (seq === panSeq.current) setPanLoading(false);
    }
  }, []);
  /** 让 seed effect（定义在上面）能调到最新实现 */
  runPanSearchRef.current = (kw: string) => { void runPanSearch(kw); };

  /**
   * **在发现页点「直接播放」= 交给 App 走完整舞台闭环**（v3.1.1 重构点）。
   *
   * ⚠ v3.1.0 的致命缺陷：这里直接 `quark:playShare` 起播，但 `nav` 仍是 `'discover'`
   * → `PlayerStage` 从未挂载 → `stageRef` 为 null → 渲染层从不上报舞台矩形
   * → 主进程只能走 `safeVideoDip()` 兜底（top=52），mpv 变成一个
   * **浮在海报墙/抽屉上、没有播放顶栏与底栏、关不掉的悬浮窗**。
   *
   * 现在：`props.onPlayPan` 由 App 提供，它负责
   *  ① 立刻关抽屉  ② 切到 PlayerStage（`nav='quark'`, `playing=true`）
   *  ③ 带自动换源地起播  ④ 记录来源页供「← 返回发现」使用。
   * 本组件**不再自己发 `quark:playShare`**。
   */
  const requestPlay = useCallback((item: PanResource, pool?: readonly PanResource[]) => {
    const list = pool && pool.length ? pool : [item];
    if (!props.onPlayPan) {
      /** 没有接线时明确告知，绝不自己起播（那正是 v3.1.0 的坑） */
      props.onToast('播放舞台未就绪，请重开应用再试', 'error');
      return;
    }
    props.onPlayPan({
      item,
      pool: list,
      /** 点过但失败的，交给 App 的换源逻辑跳过 */
      knownDead: panDead,
      /** 从哪个页面发起的（App 据此决定返回按钮文案与落点） */
      origin: 'discover',
    });
  }, [props, panDead]);

  /**
   * **抽屉内搜盘：先清洗片名，<3 条再补搜合并**（v3.1.1）。
   *
   * 真机对比（公共源 `so.252035.xyz`）：
   *   · `黑球 La bola negra (2026)` → **0 条**
   *   · 清洗成 `黑球` → 5~30 条
   * 所以先用 `cleanDoubanTitle` 的纯净中文名搜；不足 3 条才依次用
   * 原英文名/完整标题补搜（上游约 12 秒 1 次，必须省着用）。
   */
  const runDrawerPan = useCallback(async (title: string) => {
    const cands = searchKeywordCandidates(title);
    if (!cands.length) return;
    const seq = ++drawerPanSeq.current;
    setDrawerPanLoading(true);
    setDrawerPanError('');

    /** 按 shareId 合并去重，保持先到先得（第 1 个候选的结果优先） */
    const merged = new Map<string, PanResource>();
    const stats: PanSourceStat[] = [];
    let lastQuery = cands[0]!;

    try {
      for (let i = 0; i < cands.length; i++) {
        const kw = cands[i]!;
        lastQuery = kw;
        const r = await bridge().invoke('discover:panSearch', kw);
        if (seq !== drawerPanSeq.current) return;
        if (r.ok) {
          for (const it of r.data.items) if (!merged.has(it.shareId)) merged.set(it.shareId, it);
          stats.push(...r.data.sources);
        } else if (i === 0) {
          /** 第一个候选就失败（限流/网络）→ 直接把原因显示出来 */
          setDrawerPanError(r.error.message);
          setDrawerPan(null);
          return;
        }
        /** 已经够 3 条就不补搜，省上游配额 */
        if (merged.size >= 3) break;
      }
      const items = sortPanResources([...merged.values()]);
      setDrawerPan({
        query: lastQuery,
        items,
        sources: stats,
        cached: false,
      });
    } catch (e) {
      if (seq !== drawerPanSeq.current) return;
      setDrawerPanError(formatErrorMessage(e));
      setDrawerPan(null);
    } finally {
      if (seq === drawerPanSeq.current) setDrawerPanLoading(false);
    }
  }, []);

  /** 关抽屉时清空抽屉内的搜盘结果（避免下次打开看到上一部片的资源） */
  const closeDetail = useCallback(() => {
    setDetail(null);
    setDrawerPan(null);
    setDrawerPanError('');
    setDrawerPanLoading(false);
    drawerPanSeq.current += 1;
  }, []);

  return (
    /**
     * ⚠ **`relative` 是必需的，不是装饰**。
     *
     * `DetailDrawer` 用 `absolute inset-0` 定位，会去找**最近的定位祖先**。
     * 少了 `relative`，这个祖先会一路往上找到窗口根节点 ——
     * 抽屉于是从窗口最顶沿开始铺，**盖到系统的最小化/最大化/关闭按钮上**
     * （真机实测：右上角 `— □ ×` 压在抽屉标题上）。
     * 加上之后抽屉严格限制在本页容器内，也就是顶栏下方。
     */
    <div className="relative flex h-full min-h-0 flex-col" data-page="discover">
      {/*
        ---------------- 极简顶栏（v3.2.0 重构） ----------------

        真机反馈：「顶部堆了 4 层横栏 + 两个重复搜索框 + 继续观看露出种子名」。

        现在这里**只有一层**：
          · 左：柔和胶囊分类（热门电影 / 剧集 / 综艺 / 动漫 / 豆瓣高分）
          · 右：极简排序切换（热度·评分·最新）+ 一个轻量「搜盘源」图标
        搜索入口只剩顶部命令条那一个 —— 本页不再放大号搜盘栏。
      */}
      <div
        className="app-chrome flex shrink-0 flex-wrap items-center gap-2 px-6 py-3"
        style={{ borderBottom: '1px solid var(--line)', background: 'var(--surface)' }}
        data-role="discover-nav"
      >
        <div className="flex flex-wrap items-center gap-1">
          {DISCOVER_CATEGORIES.map((x) => (
            <button
              key={x}
              data-cat={x}
              data-active={!query && cat === x}
              className="rounded-full px-3 py-1.5 text-[12.5px] font-medium transition-all"
              style={{
                background: !query && cat === x ? 'var(--accent-soft)' : 'transparent',
                color: !query && cat === x ? 'var(--accent)' : 'var(--ink-soft)',
                border: '1px solid ' + (!query && cat === x ? 'var(--accent-line)' : 'transparent'),
              }}
              onClick={() => { setQuery(''); setCat(x); }}
            >{CATEGORY_LABEL[x]}</button>
          ))}
        </div>

        <div className="flex-1" />

        <div className="flex items-center gap-0.5 rounded-full p-0.5"
          style={{ background: 'var(--surface-2)', border: '1px solid var(--line)' }}>
          {DISCOVER_SORTS.map((s) => (
            <button
              key={s}
              data-sort={s}
              data-active={sort === s}
              className="rounded-full px-2.5 py-1 text-[11.5px] transition-colors"
              style={{
                background: sort === s ? 'var(--surface)' : 'transparent',
                color: sort === s ? 'var(--ink)' : 'var(--ink-mute)',
                boxShadow: sort === s ? '0 1px 3px rgba(0,0,0,.10)' : 'none',
              }}
              onClick={() => setSort(s)}
            >{SORT_LABEL[s]}</button>
          ))}
        </div>

        {/* 搜盘源管理：一个轻量图标，不再占一整行 */}
        <button
          data-role="pan-sources-btn"
          className="ml-0.5 grid h-7 w-7 place-items-center rounded-full transition-colors"
          style={{ color: 'var(--ink-mute)' }}
          title="管理搜盘源"
          onClick={() => setSourcesOpen(true)}
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none"
            stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <ellipse cx="12" cy="6" rx="7.5" ry="3" />
            <path d="M4.5 6v6c0 1.7 3.4 3 7.5 3s7.5-1.3 7.5-3V6" />
            <path d="M4.5 12v6c0 1.7 3.4 3 7.5 3s7.5-1.3 7.5-3v-6" />
          </svg>
        </button>
      </div>

      {/* ---------------- 继续观看（有记录才显示，紧凑卡片） ---------------- */}
      {props.resume ? (
        <ResumeCard
          resume={props.resume}
          onResume={() => props.onResume?.()}
          onDismiss={() => props.onResumeDismiss?.()}
        />
      ) : null}


      {/*
        ---------------- 搜索结果双 Tab（v3.1.1） ----------------
        从顶栏命令条搜片名进来时，同时开搜豆瓣与夸克片源，
        用两个 Tab 明确分开：Tab 上直接带条数，用户一眼看到"有几条能播"。
      */}
      {panResult || panLoading || panError || query ? (
        <div className="app-chrome flex shrink-0 items-center gap-1.5 px-4 py-2" data-role="result-tabs">
          <button
            data-role="tab-pan"
            data-active={resultTab === 'pan'}
            className="rounded-lg px-2.5 py-1.5 text-[12.5px] font-medium transition-colors"
            style={{
              background: resultTab === 'pan' ? 'var(--accent)' : 'var(--surface-2)',
              color: resultTab === 'pan' ? '#fff' : 'var(--ink-soft)',
              border: '1px solid ' + (resultTab === 'pan' ? 'var(--accent)' : 'var(--line)'),
            }}
            onClick={() => setResultTab('pan')}
          >
            全网夸克片源（{panResult ? panResult.items.length : panLoading ? '…' : 0} 条）
          </button>
          {/*
            **一键直搜**（v3.1.1）：搜盘还没跑过时（只有豆瓣搜了），
            Tab 上显示「一键直搜」而不是空条数 —— 点了就用清洗后的片名开搜，
            用户不用自己找按钮。
          */}
          {!panResult && !panLoading ? (
            <button
              data-role="tab-pan-search"
              className="rounded-lg px-2 py-1 text-[11.5px]"
              style={{ background: 'var(--surface-2)', color: 'var(--accent)', border: '1px solid var(--accent-line)' }}
              title="用清洗后的片名搜夸克网盘（命中率更高）"
              onClick={() => {
                const kw = cleanDoubanTitle(panKw || query) || (panKw || query);
                setPanKw(kw);
                setResultTab('pan');
                void runPanSearch(kw);
              }}
            >一键直搜</button>
          ) : null}
          <button
            data-role="tab-douban"
            data-active={resultTab === 'douban'}
            className="rounded-lg px-2.5 py-1.5 text-[12.5px] font-medium transition-colors"
            style={{
              background: resultTab === 'douban' ? 'var(--accent)' : 'var(--surface-2)',
              color: resultTab === 'douban' ? '#fff' : 'var(--ink-soft)',
              border: '1px solid ' + (resultTab === 'douban' ? 'var(--accent)' : 'var(--line)'),
            }}
            onClick={() => setResultTab('douban')}
          >
            豆瓣影片（{items.length} 条）
          </button>
          <div className="flex-1" />
          {resultTab === 'douban' && query ? (
            <button
              className="rounded-lg px-2.5 py-1.5 text-[12px]"
              style={{ background: 'var(--surface-2)', color: 'var(--ink-soft)', border: '1px solid var(--line)' }}
              onClick={() => { setQuery(''); setItems([]); setPanResult(null); setPanError(''); }}
            >‹ 返回热门海报墙</button>
          ) : null}
        </div>
      ) : null}

      {/*
        搜盘结果视图：**只有真有搜盘数据（结果/加载中/错误）时才显示**。
        `resultTab === 'pan'` 但没有数据时不走这里 —— 落到下面的海报墙，
        否则从侧栏进发现页会看到整块空白（成品验收实测 `卡片数=0`）。
      */}
      {resultTab === 'pan' && (panResult || panLoading || panError) ? (
        <div className="flex min-h-0 flex-1 flex-col" data-page="pan-results">
          <div className="flex shrink-0 items-center gap-2 px-4 py-2">
            <button
              data-role="pan-back"
              className="rounded-lg px-2.5 py-1.5 text-[12px]"
              style={{ background: 'var(--surface-2)', color: 'var(--ink-soft)', border: '1px solid var(--line)' }}
              onClick={() => { setPanResult(null); setPanError(''); setResultTab('douban'); }}
            >‹ 返回热门海报墙</button>
            <span className="text-[12px]" style={{ color: 'var(--ink-soft)' }}>
              搜「{panResult?.query || panKw}」· {panResult ? panResult.items.length : 0} 条
              {panResult?.cached ? ' · 缓存' : ''}
            </span>
            <div className="flex-1" />
            {panResult && panResult.sources.length ? (
              <span className="text-[11px] tabular-nums" style={{ color: 'var(--ink-mute)' }} data-role="pan-source-stats">
                {panResult.sources.map((s) => `${s.name} ${s.ok ? s.count : '×'}`).join(' · ')}
              </span>
            ) : null}
            <button
              className="rounded-md px-2 py-1 text-[11px]"
              style={{ background: 'var(--surface-2)', color: 'var(--ink-soft)' }}
              onClick={() => void runPanSearch(panKw, true)}
            >强刷</button>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">
            <PanResultList
              result={panResult}
              loading={panLoading}
              error={panError}
              onPlay={(it) => requestPlay(it, panResult?.items)}
              onToast={props.onToast}
              deadIds={panDead}
              onRetry={() => void runPanSearch(panKw, true)}
            />
          </div>
        </div>
      ) : (
        /**
         * 兜底分支 = 豆瓣海报墙。
         *
         * 包括两种进入方式：`resultTab === 'douban'`（用户切 Tab），
         * 以及 `resultTab === 'pan'` 但还没有搜盘数据（刚进发现页）——
         * 两种都该看到海报墙，绝不显示空白。
         */
        <>
      {/* 搜索态提示条（分类/排序已在顶部那一层，这里不再重复堆一条横栏） */}
      {query ? (
        <div className="flex shrink-0 items-center gap-2 px-6 pt-3">
          <span className="text-[12px]" style={{ color: 'var(--ink-soft)' }}>
            搜索「{query}」· {items.length} 条
          </span>
          <button
            className="rounded-md px-2 py-1 text-[11.5px]"
            style={{ background: 'var(--surface-2)', color: 'var(--ink-soft)' }}
            onClick={() => { setQuery(''); void loadList(); }}
          >
            回到热门
          </button>
        </div>
      ) : null}

      {/* ---------------- 海报墙（v3.2.0：加宽留白 + 细腻投影） ---------------- */}
      <div className="app-scroll min-h-0 flex-1 overflow-y-auto px-6 py-5" data-role="poster-grid">
        {loading ? (
          <div className="grid grid-cols-2 gap-5 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
            {Array.from({ length: 12 }).map((_, i) => (
              <div key={i} className="animate-pulse">
                <div className="rounded-xl" style={{ aspectRatio: '2 / 3', background: 'var(--surface-2)' }} />
                <div className="mt-2 h-3 rounded" style={{ width: '72%', background: 'var(--surface-2)' }} />
              </div>
            ))}
          </div>
        ) : error ? (
          <div className="grid h-full place-items-center">
            <div className="max-w-md text-center">
              <div className="text-[14px] font-medium" style={{ color: 'var(--ink)' }}>
                豆瓣数据暂时没取到
              </div>
              <div className="mt-1.5 text-[12.5px]" style={{ color: 'var(--ink-soft)' }}>{error}</div>
              <button
                className="mt-3 rounded-lg px-3.5 py-1.5 text-[12.5px] font-medium"
                style={{ background: 'var(--accent)', color: '#fff' }}
                onClick={() => { setError(''); void loadList({ force: true }); }}
              >
                重试
              </button>
            </div>
          </div>
        ) : items.length === 0 ? (
          <div className="grid h-full place-items-center">
            <div className="text-center text-[13px]" style={{ color: 'var(--ink-soft)' }}>
              这个分类暂时没有条目，换个分类看看。
            </div>
          </div>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-5 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
              {items.map((it) => (
                <PosterCard
                  key={it.id}
                  item={it}
                  src={posterOf(it)}
                  favorited={isFav(it)}
                  onClick={() => void openDetail(it)}
                  onToggleFav={(ev) => void toggleFav(it, ev)}
                />
              ))}
            </div>
            {hasMore ? (
              <div className="mt-5 flex justify-center">
                <button
                  data-role="load-more"
                  className="rounded-lg px-4 py-2 text-[12.5px] font-medium"
                  style={{ background: 'var(--surface-2)', color: 'var(--ink-soft)' }}
                  disabled={loadingMore}
                  onClick={() => void loadList({ append: true })}
                >
                  {loadingMore ? '加载中…' : '加载更多'}
                </button>
              </div>
            ) : null}
          </>
        )}
      </div>
        </>
      )}

      {/* ---------------- 详情抽屉 ---------------- */}
      {detail ? (
        <DetailDrawer
          detail={detail}
          loading={detailLoading}
          src={posters[detail.poster] ?? ''}
          favorited={favIds.has(`douban|${detail.id}`)}
          onClose={closeDetail}
          onToggleFav={() => void toggleFav({
            id: detail.id, title: detail.title, score: detail.score, year: detail.year,
            region: detail.region, genres: detail.genres, actors: detail.actors,
            poster: detail.poster, url: detail.url, votes: 0,
          })}
          onFindInQuark={() => props.onFindInQuark(detail.title)}
          /** v3.1.0：抽屉内嵌搜盘 —— 直接在下面列出可播资源 */
          pan={{
            result: drawerPan,
            loading: drawerPanLoading,
            error: drawerPanError,
            onSearch: () => void runDrawerPan(detail.title),
            onPlay: (it) => requestPlay(it, drawerPan?.items),
            deadIds: panDead,
            /**
             * 「切到全宽结果页查看全部 N 条」：把抽屉结果搬到顶部结果视图，
             * 抽屉关掉，用户看到完整列表（不用在 420px 宽里挤）。
             */
            onSeeAll: drawerPan
              ? () => {
                const r = drawerPan;
                closeDetail();
                setPanKw(r.query);
                setPanResult(r);
                setPanError('');
              }
              : undefined,
            /** 清洗后的关键词（让用户知道实际搜的是哪个词） */
            cleanKw: cleanDoubanTitle(detail.title),
          }}
          onAskPaste={() => { props.onAskPasteLink(detail.title); setDetail(null); }}
        />
      ) : null}

      {/* ---------------- 搜盘源管理弹窗 ---------------- */}
      <PanSourcesDialog open={sourcesOpen} onClose={() => setSourcesOpen(false)} onToast={props.onToast} />
    </div>
  );
}

/* ============================================================
   继续观看卡片（v3.2.0）
   ============================================================ */

/**
 * **紧凑的「继续观看」卡片**。
 *
 * 真机反馈：原来是一整条僵硬的横幅，而且直接显示种子名
 * `The.Incredible.Hulk.2008.2160p.BluRay.REMUX...`，又长又难看。
 * 现在：`beautifyMediaTitle` 剥掉技术后缀 → 干净片名 + `4K` 小标签
 * + 细蓝色进度条 + 时间，圆角微阴影 + 播放角标。
 */
function ResumeCard(props: {
  resume: { title: string; atSec: number; durationSec: number };
  onResume: () => void;
  /** 「×」清掉这条续播记录（v3.3.1：失效卡片要能一键删掉，不用跑去记录页） */
  onDismiss?: () => void;
}): JSX.Element {
  const { title, year, tag4k } = beautifyMediaTitle(props.resume.title);
  const dur = props.resume.durationSec > 0 ? props.resume.durationSec : 0;
  const pct = dur > 0 ? Math.min(100, (props.resume.atSec / dur) * 100) : 0;

  return (
    <div className="shrink-0 px-6 pt-4">
      {/*
        ⚠ 外层不能是 <button>：右上角的「×」也是按钮，按钮不能嵌按钮
        （React 会警告、点击事件也会被内层吞掉）。改成带 role 的 div，
        键盘可访问性用 tabIndex + onKeyDown 补上。
      */}
      <div
        data-role="resume-card"
        role="button"
        tabIndex={0}
        className="group relative flex w-full max-w-[520px] cursor-pointer items-stretch gap-3 overflow-hidden rounded-xl px-3 py-2.5 text-left transition-all"
        style={{
          background: 'var(--surface)',
          boxShadow: '0 2px 12px rgba(15,23,42,.09), 0 1px 3px rgba(15,23,42,.05)',
        }}
        onClick={props.onResume}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); props.onResume(); }
        }}
      >
        {/* 播放角标 */}
        <div className="grid h-11 w-11 shrink-0 place-items-center rounded-lg"
          style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
            <path d="M8 5l11 7-11 7z" />
          </svg>
        </div>

        <div className="min-w-0 flex-1 pr-5">
          <div className="flex items-center gap-1.5">
            <span className="min-w-0 truncate text-[12.5px] font-medium" style={{ color: 'var(--ink)' }}>
              {title || '继续观看'}
            </span>
            {tag4k ? (
              <span className="shrink-0 rounded px-1 py-[1px] text-[9.5px] font-semibold"
                style={{ background: 'var(--accent-soft)', color: 'var(--accent)', border: '1px solid var(--accent-line)' }}>
                4K
              </span>
            ) : null}
            {year ? (
              <span className="shrink-0 text-[10.5px] tabular-nums" style={{ color: 'var(--ink-mute)' }}>{year}</span>
            ) : null}
          </div>
          {/* 细进度条 */}
          <div className="mt-1.5 h-[3px] w-full overflow-hidden rounded-full" style={{ background: 'var(--line-strong)' }}>
            <div className="h-full rounded-full" style={{ width: `${pct}%`, background: 'var(--accent)' }} />
          </div>
          <div className="mt-1 text-[10.5px] tabular-nums" style={{ color: 'var(--ink-mute)' }}>
            看到 {clock(props.resume.atSec)}{dur > 0 ? ` / ${clock(dur)}` : ''} · 点击继续
          </div>
        </div>

        {props.onDismiss ? (
          <button
            data-role="resume-dismiss"
            type="button"
            title="不看这条了，删掉记录"
            aria-label="删除这条继续观看记录"
            className="absolute right-1 top-1 grid h-6 w-6 place-items-center rounded-full opacity-0 transition-opacity hover:opacity-100 focus:opacity-100 group-hover:opacity-100"
            style={{ background: 'var(--line-strong)', color: 'var(--ink-mute)' }}
            onClick={(e) => {
              /** 必须掐断冒泡，否则会同时触发整张卡片的「继续播放」 */
              e.stopPropagation();
              props.onDismiss?.();
            }}
          >
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6"
              strokeLinecap="round">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        ) : null}
      </div>
    </div>
  );
}

/* ============================================================
   海报卡片
   ============================================================ */

function PosterCard(props: {
  item: DiscoverItem;
  src: string;
  favorited: boolean;
  onClick: () => void;
  onToggleFav: (ev: React.MouseEvent) => void;
}): JSX.Element {
  const { item, src } = props;
  const [broken, setBroken] = useState(false);
  const showFallback = !src || broken;

  return (
    <div
      data-subject-id={item.id}
      data-role="poster-card"
      className="group cursor-pointer"
      onClick={props.onClick}
    >
      <div
        className="relative overflow-hidden rounded-xl transition-all duration-200 group-hover:-translate-y-1"
        style={{
          aspectRatio: '2 / 3',
          background: 'var(--surface-2)',
          /* v3.2.0：去掉生硬灰框，改用细腻投影 + 悬停加深 */
          boxShadow: '0 2px 10px rgba(15,23,42,.10), 0 1px 3px rgba(15,23,42,.06)',
        }}
      >
        {showFallback ? (
          /* **优雅降级封面**：渐变 + 片名首字，绝不留破图 */
          <div
            className="grid h-full w-full place-items-center"
            style={{ background: 'linear-gradient(150deg, var(--surface-2), var(--surface-hover))' }}
          >
            <span className="text-[26px] font-semibold" style={{ color: 'var(--ink-mute)' }}>
              {item.title.slice(0, 1)}
            </span>
          </div>
        ) : (
          <img
            src={src}
            alt={item.title}
            className="h-full w-full object-cover"
            loading="lazy"
            onError={() => setBroken(true)}
          />
        )}

        {/* 评分角标（右上，毛玻璃小徽章） */}
        {item.score > 0 ? (
          <span
            className="absolute right-2 top-2 rounded-full px-1.5 py-0.5 text-[10.5px] font-semibold tabular-nums"
            style={{
              background: 'rgba(10,12,16,.58)',
              color: '#fcd34d',
              backdropFilter: 'blur(8px) saturate(1.2)',
              border: '1px solid rgba(255,255,255,.16)',
            }}
          >
            {item.score.toFixed(1)}
          </span>
        ) : null}

        {/* 收藏心形（悬停出现） */}
        <button
          data-role="fav-toggle"
          data-favorited={props.favorited}
          title={props.favorited ? '取消收藏' : '收藏'}
          className="absolute left-1.5 top-1.5 grid h-7 w-7 place-items-center rounded-full opacity-0 transition-opacity group-hover:opacity-100"
          style={{
            background: 'rgba(15,23,42,.55)',
            backdropFilter: 'blur(4px)',
            opacity: props.favorited ? 1 : undefined,
          }}
          onClick={props.onToggleFav}
        >
          <svg width="14" height="14" viewBox="0 0 24 24"
            fill={props.favorited ? '#f43f5e' : 'none'}
            stroke={props.favorited ? '#f43f5e' : '#fff'}
            strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.6l-1-1a5.5 5.5 0 0 0-7.8 7.8l1 1L12 21l7.8-7.6 1-1a5.5 5.5 0 0 0 0-7.8z" />
          </svg>
        </button>
      </div>

      <div className="mt-1.5 truncate text-[12.5px] font-medium" style={{ color: 'var(--ink)' }} title={item.title}>
        {item.title}
      </div>
      <div className="truncate text-[11px]" style={{ color: 'var(--ink-mute)' }}>
        {[item.year, item.region].filter(Boolean).join(' · ') || ' '}
      </div>
    </div>
  );
}

/* ============================================================
   详情抽屉
   ============================================================ */

function DetailDrawer(props: {
  detail: DiscoverSubjectDetail;
  src: string;
  loading: boolean;
  favorited: boolean;
  onClose: () => void;
  onToggleFav: () => void;
  onFindInQuark: () => void;
  /** v3.1.0：抽屉内嵌搜盘（详情下方直接列出可播资源） */
  pan: {
    readonly result: PanSearchResult | null;
    readonly loading: boolean;
    readonly error: string;
    readonly onSearch: () => void;
    readonly onPlay: (item: PanResource) => void;
    /** 点过但没能起播的分享（行上标「已失效」） */
    readonly deadIds: readonly string[];
    /** 「切到全宽结果页查看全部 N 条」 */
    readonly onSeeAll?: () => void;
    /** 清洗后的检索词（让用户知道实际搜的是什么） */
    readonly cleanKw?: string;
  };
  onAskPaste: () => void;
}): JSX.Element {
  const d = props.detail;
  /** 抽屉内搜盘是否已展开（点过「搜夸克片源」才显示列表，避免一打开就发请求） */
  const [panOpened, setPanOpened] = useState(false);
  return (
    <div className="absolute inset-0 z-30 flex justify-end" data-role="detail-drawer">
      {/* 遮罩 */}
      <div
        className="absolute inset-0"
        style={{ background: 'rgba(15,23,42,.28)' }}
        onClick={props.onClose}
      />
      <aside
        className="relative flex h-full w-full max-w-[420px] flex-col overflow-hidden"
        style={{ background: 'var(--bg)', borderLeft: '1px solid var(--line)', boxShadow: '-8px 0 28px rgba(15,23,42,.10)' }}
      >
        {/* 头部：海报 + 关键信息 */}
        <div className="flex shrink-0 gap-3 p-4">
          <div
            className="shrink-0 overflow-hidden rounded-xl"
            style={{ width: 92, aspectRatio: '2 / 3', background: 'var(--surface-2)', border: '1px solid var(--line)' }}
          >
            {props.src ? (
              <img src={props.src} alt={d.title} className="h-full w-full object-cover" />
            ) : (
              <div className="grid h-full w-full place-items-center text-[22px] font-semibold" style={{ color: 'var(--ink-mute)' }}>
                {d.title.slice(0, 1)}
              </div>
            )}
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-start gap-2">
              <div className="min-w-0 flex-1 text-[15px] font-semibold leading-snug" style={{ color: 'var(--ink)' }}>
                {d.title}
              </div>
              <button
                data-role="detail-close"
                className="grid h-7 w-7 shrink-0 place-items-center rounded-full"
                style={{ color: 'var(--ink-mute)' }}
                title="关闭"
                onClick={props.onClose}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
                  <path d="M6 6l12 12M18 6L6 18" />
                </svg>
              </button>
            </div>
            {d.score > 0 ? (
              <div className="mt-1 flex items-baseline gap-1">
                <span className="text-[18px] font-bold tabular-nums" style={{ color: '#f59e0b' }}>
                  {d.score.toFixed(1)}
                </span>
                <span className="text-[11px]" style={{ color: 'var(--ink-mute)' }}>豆瓣评分</span>
              </div>
            ) : (
              <div className="mt-1 text-[11.5px]" style={{ color: 'var(--ink-mute)' }}>暂无评分</div>
            )}
            <div className="mt-1.5 text-[11.5px] leading-relaxed" style={{ color: 'var(--ink-soft)' }}>
              {[d.year, d.region, d.duration].filter(Boolean).join(' · ')}
            </div>
            {d.genres.length ? (
              <div className="mt-1.5 flex flex-wrap gap-1">
                {d.genres.map((g) => (
                  <span key={g} className="rounded px-1.5 py-0.5 text-[10.5px]"
                    style={{ background: 'var(--surface-2)', color: 'var(--ink-soft)' }}>{g}</span>
                ))}
              </div>
            ) : null}
          </div>
        </div>

        {/* 简介 / 主演 */}
        <div className="app-scroll min-h-0 flex-1 overflow-y-auto px-4 pb-3">
          {props.loading ? (
            <div className="text-[11.5px]" style={{ color: 'var(--ink-mute)' }}>正在补全详情…</div>
          ) : null}
          {d.quote ? (
            <blockquote
              className="mb-3 rounded-lg px-3 py-2 text-[12px] leading-relaxed"
              style={{ background: 'var(--surface-2)', color: 'var(--ink-soft)' }}
            >
              {d.quote}
            </blockquote>
          ) : null}
          {d.directors && d.directors.length ? (
            <Field label="导演" value={d.directors.join(' / ')} />
          ) : null}
          {d.actors.length ? <Field label="主演" value={d.actors.join(' / ')} /> : null}
          {d.genres.length ? <Field label="类型" value={d.genres.join(' / ')} /> : null}
          {d.region ? <Field label="地区" value={d.region} /> : null}
          {d.duration ? <Field label="片长" value={d.duration} /> : null}
        </div>

        {/*
          动作按钮（v3.1.1 重排）：
          ① 「搜夸克片源」独占一行（主操作，要够显眼）；
          ② 其余 3 个改成**两列紧凑小按钮**——v3.1.0 是 4 个大宽按钮竖排，
             吃掉大半个抽屉，下面只剩 ~1 条结果可露。
        */}
        <div className="shrink-0 border-t p-3" style={{ borderColor: 'var(--line)' }}>
          <button
            data-role="drawer-pan-search"
            className="w-full rounded-lg px-3 py-2 text-[12.5px] font-medium"
            style={{ background: 'var(--accent)', color: '#fff' }}
            onClick={() => {
              setPanOpened(true);
              props.pan.onSearch();
            }}
          >
            {props.pan.loading ? '正在搜全网夸克片源…' : '搜夸克片源'}
          </button>
          <div className="mt-2 grid grid-cols-3 gap-1.5">
            <button
              data-role="find-in-quark"
              className="truncate rounded-lg px-1.5 py-1.5 text-[11.5px]"
              style={{ background: 'var(--surface-2)', color: 'var(--ink)' }}
              onClick={props.onFindInQuark}
              title="在我的网盘中找此片"
            >网盘中找</button>
            <button
              data-role="ask-paste"
              className="truncate rounded-lg px-1.5 py-1.5 text-[11.5px]"
              style={{ background: 'var(--surface-2)', color: 'var(--ink)' }}
              onClick={props.onAskPaste}
              title="粘贴夸克分享链接开播"
            >粘贴开播</button>
            <button
              data-role="detail-fav"
              data-favorited={props.favorited}
              className="truncate rounded-lg px-1.5 py-1.5 text-[11.5px]"
              style={{
                background: props.favorited ? 'color-mix(in srgb, #f43f5e 12%, transparent)' : 'var(--surface-2)',
                color: props.favorited ? '#e11d48' : 'var(--ink)',
              }}
              onClick={props.onToggleFav}
            >{props.favorited ? '已收藏' : '收藏'}</button>
          </div>
        </div>

        {/*
          抽屉内嵌搜盘结果（v3.1.1：把下方整块空间留给列表）。
          可滚动区域占满剩余高度，默认能露出 5~6 条；顶部给「看全部 N 条」。
        */}
        {panOpened ? (
          <div
            data-role="drawer-pan-block"
            className="flex min-h-0 flex-1 flex-col border-t px-3 pb-3 pt-2"
            style={{ borderColor: 'var(--line)' }}
          >
            <div className="mb-1.5 flex shrink-0 flex-wrap items-center gap-1.5">
              <span className="text-[11.5px]" style={{ color: 'var(--ink-soft)' }}>
                {props.pan.result
                  ? `${props.pan.result.items.length} 条可播资源`
                  : props.pan.loading ? '正在搜索…' : '搜夸克片源'}
              </span>
              {props.pan.cleanKw ? (
                <span className="truncate text-[10.5px]" style={{ color: 'var(--ink-mute)' }} title={`检索词：${props.pan.cleanKw}`}>
                  · {props.pan.cleanKw}
                </span>
              ) : null}
              <div className="flex-1" />
              {props.pan.result && props.pan.result.items.length > 0 && props.pan.onSeeAll ? (
                <button
                  data-role="drawer-pan-see-all"
                  className="rounded px-1.5 py-0.5 text-[11px]"
                  style={{ color: 'var(--accent)' }}
                  onClick={props.pan.onSeeAll}
                >看全部 {props.pan.result.items.length} 条 ›</button>
              ) : null}
              <button
                className="rounded px-1.5 py-0.5 text-[11px]"
                style={{ color: 'var(--ink-mute)' }}
                onClick={() => setPanOpened(false)}
              >收起</button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto">
              <PanResultList
                result={props.pan.result}
                loading={props.pan.loading}
                error={props.pan.error}
              onPlay={props.pan.onPlay}
              onToast={() => { /* 抽屉内不额外弹 Toast，主区域已有提示 */ }}
              deadIds={props.pan.deadIds}
              compact
              onRetry={props.pan.onSearch}
            />
            </div>
          </div>
        ) : null}
      </aside>
    </div>
  );
}

function Field(props: { label: string; value: string }): JSX.Element {
  return (
    <div className="mb-2 flex gap-2 text-[12px] leading-relaxed">
      <span className="shrink-0" style={{ color: 'var(--ink-mute)', width: 32 }}>{props.label}</span>
      <span className="min-w-0 flex-1" style={{ color: 'var(--ink-soft)' }}>{props.value}</span>
    </div>
  );
}
