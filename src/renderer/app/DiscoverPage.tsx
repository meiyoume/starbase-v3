import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  DiscoverCategory, DiscoverItem, DiscoverSort, DiscoverSubjectDetail,
  PanResource, PanSearchResult, PanSourceStat,
} from '../../shared/discover';
import {
  CATEGORY_LABEL, DISCOVER_CATEGORIES, DISCOVER_SORTS, SORT_LABEL,
  cleanDoubanTitle, rankPanResources, searchKeywordCandidates,
} from '../../shared/discover';
import { formatErrorMessage } from '../../shared/format-error';
import type { HistoryEntry } from '../../shared/library';
import { WatchPartyHomeBanner } from './WatchPartyPill';
import { bridge } from './bridge';
import { PanResultList, PanSourcesDialog } from './PanSearch';
import { posterSrc } from './poster-src';
import { bumpRender } from './perf-probe';
import { HeroBanner } from './discover/HeroBanner';
import { PosterCard, ResumeCard } from './discover/PosterCard';
import { DetailDrawer } from './discover/DetailDrawer';

/** v4.2.7 Keep-Alive：稳定 props 时父级重渲染不牵动整面海报墙 */
export const DiscoverPageMemo = memo(DiscoverPage);

export interface DiscoverPageProps {
  readonly onToast: (text: string, kind?: 'info' | 'error') => void;
  /** 打开网盘并按片名搜索（详情面板动作 1） */
  readonly onFindInQuark: (title: string) => void;
  /** 聚焦顶栏命令条并提示粘贴链接（详情面板动作 2） */
  readonly onAskPasteLink: (title: string) => void;
  /** 外部塞进来的搜索请求（顶栏命令条回车时），带 `seq` 支持同词重搜 */
  readonly searchSeed?: { kw: string; seq: number };
  readonly onSearchSeedUsed?: () => void;
  /** 外部要求打开「搜盘源管理」弹窗 */
  readonly openSourcesSignal?: number;
  /** 收藏状态变化（让"记录"页同步） */
  readonly onFavoritesChanged?: () => void;
  readonly favoriteIds?: readonly string[];
  /** 「继续观看」横条用：最近一条观看记录（有才显示） */
  readonly resume?: { title: string; atSec: number; durationSec: number } | null;
  readonly onResume?: () => void;
  readonly onResumeDismiss?: () => void;
  /** 继续观看横排：多条记录，每张卡可单独续播或移除 */
  readonly resumeList?: readonly HistoryEntry[];
  readonly onResumeEntry?: (h: HistoryEntry) => void;
  readonly onRemoveResumeEntry?: (h: HistoryEntry) => void;
  /** 在发现页点「直接播放」→ 交给 App 走完整舞台闭环 */
  readonly onPlayPan?: (req: PlayPanRequest) => void;
  /** 已知失效的 shareId（由 App 持有，跨页面共享） */
  readonly knownDead?: readonly string[];
  readonly onPanDead?: (ids: readonly string[]) => void;
  /** 页面状态快照（跨挂载保留） */
  readonly snapshot?: DiscoverPageSnapshot | null;
  readonly onSnapshot?: (s: DiscoverPageSnapshot) => void;
  /** Keep-Alive：播放页「回到首页」推递增号，清空抽屉/搜索/滚动回到干净大厅 */
  readonly resetSignal?: number;
  /** Keep-Alive：非当前 Tab 时不跑轮播定时器 */
  readonly activeRef?: { current: boolean };
}

export interface DiscoverPageSnapshot {
  readonly panKw: string;
  readonly panResult: PanSearchResult | null;
  readonly query: string;
  readonly resultTab: 'pan' | 'douban';
  readonly detail?: DiscoverSubjectDetail | null;
  readonly drawerPan?: PanSearchResult | null;
  readonly panOpened?: boolean;
  readonly reset?: boolean;
}

export interface PlayPanRequest {
  readonly item: PanResource;
  readonly pool: readonly PanResource[];
  readonly knownDead: readonly string[];
  readonly origin: 'discover';
  /** 发现页权威片名（豆瓣详情名 / 当前搜索词），防止分享包内 `2026.2160p...mkv` 覆盖片名 */
  readonly mediaTitle?: string;
  /** `browse` = 强制打开选集/文件夹浏览器；默认 `auto` = 单集电影直播、多集/多文件夹弹选集 */
  readonly mode?: 'auto' | 'browse';
}

const posterOf = (it: DiscoverItem): string => posterSrc(it.poster);

/**
 * **发现大厅**：豆瓣真实热门海报墙 + 公共夸克搜盘 + 详情抽屉。
 *
 * 海报统一经 `star://poster?u=…` 二进制直出，避免 base64 重渲染抖动。
 */
export function DiscoverPage(props: DiscoverPageProps): JSX.Element {
  bumpRender('DiscoverPage');
  const { onToast, onFavoritesChanged, onPlayPan } = props;

  const [cat, setCat] = useState<DiscoverCategory>('movie');
  const [sort, setSort] = useState<DiscoverSort>('hot');
  const [items, setItems] = useState<readonly DiscoverItem[]>([]);
  const [nextStart, setNextStart] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [detail, setDetail] = useState<DiscoverSubjectDetail | null>(props.snapshot?.detail ?? null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [query, setQuery] = useState(props.snapshot?.query ?? '');
  /** 默认落 `douban`（非 `pan`），确保进页始终显示海报墙 */
  const [resultTab, setResultTab] = useState<'pan' | 'douban'>(props.snapshot?.resultTab ?? 'douban');

  const runPanSearchRef = useRef<((kw: string) => void) | null>(null);
  const reqSeq = useRef(0);
  const detailSeq = useRef(0);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const nextStartRef = useRef(nextStart);
  nextStartRef.current = nextStart;
  const queryRef = useRef(query);
  queryRef.current = query;

  /* ---- 公共夸克搜盘 ---- */
  const [panKw, setPanKw] = useState(props.snapshot?.panKw ?? '');
  const [panResult, setPanResult] = useState<PanSearchResult | null>(props.snapshot?.panResult ?? null);
  const [panLoading, setPanLoading] = useState(false);
  const [panMoreLoading, setPanMoreLoading] = useState(false);
  const [panError, setPanError] = useState('');
  const [sourcesOpen, setSourcesOpen] = useState(false);

  const [drawerPan, setDrawerPan] = useState<PanSearchResult | null>(props.snapshot?.drawerPan ?? null);
  const [drawerPanLoading, setDrawerPanLoading] = useState(false);
  const [drawerPanError, setDrawerPanError] = useState('');
  const [panOpened, setPanOpened] = useState<boolean>(props.snapshot?.panOpened ?? false);
  const [drawerPanMoreLoading, setDrawerPanMoreLoading] = useState(false);

  const panSeq = useRef(0);
  const drawerPanSeq = useRef(0);
  const panSearchId = useRef(0);
  const drawerSearchId = useRef(0);
  const panSearchSeq = useRef(0);
  const nextPanSearchId = useCallback((): number => ++panSearchSeq.current, []);
  const [panStreaming, setPanStreaming] = useState(false);
  const [drawerPanStreaming, setDrawerPanStreaming] = useState(false);
  const panDead = props.knownDead ?? [];

  const loadList = useCallback(async (opts: {
    force?: boolean;
    append?: boolean;
    cat?: DiscoverCategory;
    sort?: DiscoverSort;
  } = {}) => {
    const seq = ++reqSeq.current;
    const targetCat = opts.cat ?? cat;
    const targetSort = opts.sort ?? sort;
    if (opts.append) setLoadingMore(true);
    else { setLoading(true); setError(''); }
    try {
      const start = opts.append ? nextStartRef.current : 0;
      const r = await bridge().invoke(
        'discover:list',
        targetCat,
        targetSort,
        start,
        opts.force ? { force: true } : undefined,
      );
      if (seq !== reqSeq.current) return;
      if (!r.ok) {
        setError(r.error.message);
        if (!opts.append) setItems([]);
        return;
      }
      const merged = opts.append ? [...itemsRef.current, ...r.data.items] : [...r.data.items];
      setItems(merged);
      setNextStart(r.data.nextStart);
      setHasMore(r.data.hasMore);
      if (!opts.append) performance.mark('sbx:list');
    } catch (e) {
      if (seq === reqSeq.current) setError(formatErrorMessage(e));
    } finally {
      if (seq === reqSeq.current) { setLoading(false); setLoadingMore(false); }
    }
  }, [cat, sort]);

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
    } catch (e) {
      if (seq === reqSeq.current) setError(formatErrorMessage(e));
    } finally {
      if (seq === reqSeq.current) setLoading(false);
    }
  }, []);

  useEffect(() => { performance.mark('sbx:mount'); }, []);

  /** 「回到首页」重置：Keep-Alive 下清空详情抽屉/搜盘/滚动；原在搜索态则恢复热门海报墙 */
  useEffect(() => {
    if (!props.resetSignal) return;
    const hadQuery = Boolean(queryRef.current);
    detailSeq.current += 1;
    panSeq.current += 1;
    drawerPanSeq.current += 1;
    panSearchId.current = 0;
    drawerSearchId.current = 0;
    setDetail(null);
    setDetailLoading(false);
    setDrawerPan(null);
    setPanResult(null);
    setPanKw('');
    setQuery('');
    setPanOpened(false);
    setResultTab('douban');
    setPanLoading(false);
    setDrawerPanLoading(false);
    setPanStreaming(false);
    setDrawerPanStreaming(false);
    setPanError('');
    setDrawerPanError('');
    const g = document.querySelector('[data-role="poster-grid"]');
    if (g) g.scrollTop = 0;
    if (hadQuery) void loadList();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.resetSignal]);

  useEffect(() => {
    if (query) return;
    const scroller = document.querySelector('[data-page="discover"]');
    if (scroller) scroller.scrollTop = 0;
    void loadList();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cat, sort]);

  /** 上报快照（返回上一层可原样恢复详情抽屉与搜盘结果） */
  useEffect(() => {
    props.onSnapshot?.({
      panKw, panResult, query, resultTab,
      detail, drawerPan, panOpened,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panKw, panResult, query, resultTab, detail, drawerPan, panOpened]);

  /** 恢复快照后补拉豆瓣搜索列表 */
  const restoredRef = useRef(false);
  useEffect(() => {
    if (restoredRef.current) return;
    const seed = (props.snapshot?.query ?? '').trim();
    if (!seed) return;
    restoredRef.current = true;
    void runSearch(seed);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** 顶栏命令条搜索词：依赖 `seq`，同词亦可重搜 */
  useEffect(() => {
    const seed = (props.searchSeed?.kw ?? '').trim();
    if (!seed) return;
    setQuery(seed);
    void runSearch(seed);
    const kw = cleanDoubanTitle(seed) || seed;
    setPanKw(kw);
    runPanSearchRef.current?.(kw);
    setResultTab('pan');
    props.onSearchSeedUsed?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.searchSeed?.seq]);

  useEffect(() => {
    if (!props.openSourcesSignal) return;
    setSourcesOpen(true);
  }, [props.openSourcesSignal]);

  /** 打开详情抽屉（带 `detailSeq` 竞态保护，防止慢请求覆盖新片详情） */
  const openDetail = useCallback(async (it: DiscoverItem) => {
    const seq = ++detailSeq.current;
    setDetailLoading(true);
    setDetail({
      id: it.id, title: it.title, score: it.score, year: it.year,
      region: it.region, genres: it.genres, actors: it.actors,
      directors: [], duration: it.duration ?? '', quote: it.quote ?? '',
      poster: it.poster, url: it.url,
    });
    try {
      const r = await bridge().invoke('discover:detail', it.id, it.poster);
      if (seq !== detailSeq.current) return;
      if (r.ok) {
        setDetail({ ...r.data, poster: r.data.poster || it.poster });
      }
    } catch { /* 详情拿不到就展示列表里已有的字段 */ }
    finally {
      if (seq === detailSeq.current) setDetailLoading(false);
    }
  }, []);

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
      onToast(r.favorited ? `已收藏《${it.title}》` : `已取消收藏《${it.title}》`);
      onFavoritesChanged?.();
    } catch (e) {
      onToast(formatErrorMessage(e), 'error');
    }
  }, [onToast, onFavoritesChanged]);

  const resumeRows: readonly HistoryEntry[] = props.resumeList ?? [];

  /* ============================================================
     搜盘动作
     ============================================================ */
  const runPanSearch = useCallback(async (kwRaw: string, force = false) => {
    const kw = cleanDoubanTitle(kwRaw) || kwRaw.trim();
    if (!kw) return;
    setResultTab('pan');
    const seq = ++panSeq.current;
    const sid = nextPanSearchId();
    panSearchId.current = sid;
    setPanKw(kw);
    /** 切新词或强刷时立即清空旧列表，避免屏幕上滞留上一部片的结果让用户误以为卡死 */
    if (force || kw !== panKw) setPanResult(null);
    setPanLoading(true);
    setPanStreaming(false);
    setPanError('');
    try {
      const r = await bridge().invoke('discover:panSearch', kw, { ...(force ? { force: true } : {}), searchId: sid });
      if (seq !== panSeq.current) return;
      if (r.ok) setPanResult(r.data);
      else { setPanError(r.error.message); setPanResult(null); }
    } catch (e) {
      if (seq !== panSeq.current) return;
      setPanError(formatErrorMessage(e));
      setPanResult(null);
    } finally {
      if (seq === panSeq.current) { setPanLoading(false); setPanStreaming(false); }
    }
  }, [nextPanSearchId]);
  runPanSearchRef.current = (kw: string) => { void runPanSearch(kw); };

  /** 流式搜盘订阅 */
  useEffect(() => {
    const off = bridge().on('evt:panPartial', (p) => {
      if (!p || !p.searchId) return;
      if (p.searchId === panSearchId.current) {
        setPanResult({
          query: p.query, items: p.items, sources: p.sources, cached: !!p.cached,
          ...(p.weak ? { weak: true } : {}), remainingSources: 0,
        });
        setPanStreaming(!p.done);
        if (p.items.length) setPanLoading(false);
        return;
      }
      if (p.searchId === drawerSearchId.current) {
        setDrawerPan({
          query: p.query, items: p.items, sources: p.sources, cached: !!p.cached,
          ...(p.weak ? { weak: true } : {}),
        });
        setDrawerPanStreaming(!p.done);
        if (p.items.length) setDrawerPanLoading(false);
      }
    });
    return off;
  }, []);

  const searchMorePan = useCallback(async (kwRaw: string) => {
    const kw = cleanDoubanTitle(kwRaw) || String(kwRaw || '').trim() || panKw;
    if (!kw || panMoreLoading) return;
    setPanMoreLoading(true);
    try {
      const r = await bridge().invoke('discover:panSearchMore', kw);
      if (r.ok) setPanResult((prev) => r.data ?? prev);
      else onToast(r.error.message, 'error');
    } catch (e) {
      onToast(formatErrorMessage(e), 'error');
    } finally {
      setPanMoreLoading(false);
    }
  }, [panKw, panMoreLoading, onToast]);

  /** 在发现页点「打开播放 / 选集」= 交给 App 走浏览选集或完整舞台闭环 */
  const requestPlay = useCallback((item: PanResource, pool?: readonly PanResource[], mode: 'auto' | 'browse' = 'auto') => {
    const list = pool && pool.length ? pool : [item];
    if (!onPlayPan) {
      onToast('播放舞台未就绪，请重开应用再试', 'error');
      return;
    }
    const hint = cleanDoubanTitle(detail?.title || '') || cleanDoubanTitle(panKw || '') || undefined;
    onPlayPan({
      item,
      pool: list,
      knownDead: panDead,
      origin: 'discover',
      ...(hint ? { mediaTitle: hint } : {}),
      ...(mode === 'browse' ? { mode } : {}),
    });
  }, [onPlayPan, onToast, panDead, detail?.title, panKw]);

  /* ============================================================
     Hero 轮播
     ============================================================ */
  const [heroIdx, setHeroIdx] = useState(0);
  const [heroPaused, setHeroPaused] = useState(false);
  const heroList = useMemo(() => items.slice(0, 3), [items]);
  useEffect(() => { setHeroIdx(0); }, [cat, sort, query]);

  const detailOpenRef = useRef(false);
  detailOpenRef.current = detail !== null;
  const heroRef = useRef<HTMLDivElement | null>(null);
  const heroInViewRef = useRef(true);
  useEffect(() => {
    const el = heroRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') { heroInViewRef.current = true; return undefined; }
    const io = new IntersectionObserver((es) => {
      const e = es[es.length - 1];
      if (e) heroInViewRef.current = e.isIntersecting;
    }, { threshold: 0.01 });
    io.observe(el);
    return () => io.disconnect();
  }, [heroList.length > 0, query, loading, error]);

  useEffect(() => {
    if (heroList.length < 2) return undefined;
    const t = window.setInterval(() => {
      if (props.activeRef && !props.activeRef.current) return;
      if (!heroInViewRef.current) return;
      if (heroPaused || detailOpenRef.current) return;
      setHeroIdx((i) => (i + 1) % heroList.length);
    }, 8000);
    return () => window.clearInterval(t);
  }, [heroList.length, heroPaused, props.activeRef]);

  const heroSearchPan = useCallback((it: DiscoverItem) => {
    const kw = cleanDoubanTitle(it.title) || it.title;
    setPanKw(kw);
    void runPanSearch(kw);
  }, [runPanSearch]);

  /** 抽屉内搜盘：每轮候选分配独立 `searchId`，并保留 `remainingSources` */
  const runDrawerPan = useCallback(async (title: string) => {
    const cands = searchKeywordCandidates(title).slice(0, 2);
    if (!cands.length) return;
    const seq = ++drawerPanSeq.current;
    setDrawerPanLoading(true);
    setDrawerPanStreaming(false);
    setDrawerPanError('');

    const merged = new Map<string, PanResource>();
    const stats: PanSourceStat[] = [];
    let lastQuery = cands[0]!;
    let weak = false;
    let lastRemaining = 0;

    const flush = (): void => {
      if (seq !== drawerPanSeq.current) return;
      const ranked = rankPanResources([...merged.values()], [], lastQuery);
      setDrawerPan({
        query: lastQuery,
        items: ranked.items,
        sources: [...stats],
        cached: false,
        remainingSources: lastRemaining,
        ...(weak || ranked.weak ? { weak: true } : {}),
      });
    };

    try {
      for (let i = 0; i < cands.length; i++) {
        const kw = cands[i]!;
        lastQuery = kw;
        const sid = nextPanSearchId();
        drawerSearchId.current = sid;
        const r = await bridge().invoke('discover:panSearch', kw, { searchId: sid });
        if (seq !== drawerPanSeq.current) return;
        if (r.ok) {
          for (const it of r.data.items) if (!merged.has(it.shareId)) merged.set(it.shareId, it);
          stats.push(...r.data.sources);
          if (r.data.weak) weak = true;
          if (typeof r.data.remainingSources === 'number') lastRemaining = r.data.remainingSources;
          if (merged.size > 0) flush();
          const allFailed = r.data.sources.length > 0 && r.data.sources.every((s) => !s.ok);
          if (merged.size === 0 && allFailed) {
            flush();
            break;
          }
        } else if (i === 0) {
          setDrawerPanError(r.error.message);
          setDrawerPan(null);
          return;
        }
        if (merged.size >= 3) break;
      }
      flush();
    } catch (e) {
      if (seq !== drawerPanSeq.current) return;
      setDrawerPanError(formatErrorMessage(e));
      setDrawerPan(null);
    } finally {
      if (seq === drawerPanSeq.current) { setDrawerPanLoading(false); setDrawerPanStreaming(false); }
    }
  }, [nextPanSearchId]);

  const searchMoreDrawer = useCallback(async () => {
    const kw = drawerPan?.query || '';
    if (!kw || drawerPanMoreLoading) return;
    setDrawerPanMoreLoading(true);
    try {
      const r = await bridge().invoke('discover:panSearchMore', kw);
      if (r.ok) setDrawerPan(r.data);
      else onToast(r.error.message, 'error');
    } catch (e) {
      onToast(formatErrorMessage(e), 'error');
    } finally {
      setDrawerPanMoreLoading(false);
    }
  }, [drawerPan, drawerPanMoreLoading, onToast]);

  /** 关抽屉时重置抽屉搜盘/展开/流式状态并作废在途请求 */
  const closeDetail = useCallback(() => {
    detailSeq.current += 1;
    drawerPanSeq.current += 1;
    drawerSearchId.current = 0;
    setDetail(null);
    setDetailLoading(false);
    setDrawerPan(null);
    setDrawerPanError('');
    setDrawerPanLoading(false);
    setDrawerPanStreaming(false);
    setPanOpened(false);
  }, []);

  /** 返回热门海报墙（清搜索词/搜盘态并重新拉取当前分类热门列表） */
  const backToHotWall = useCallback(() => {
    setQuery('');
    setPanResult(null);
    setPanError('');
    setResultTab('douban');
    void loadList();
  }, [loadList]);

  return (
    <div className="relative flex h-full min-h-0 flex-col" data-page="discover">
      {/* 极简顶栏 */}
      <div
        className="app-chrome flex shrink-0 flex-wrap items-center gap-2 px-6 py-3"
        style={{ borderBottom: '1px solid var(--line)', background: 'var(--surface)' }}
        data-role="discover-nav"
      >
        <div className="seg">
          {DISCOVER_CATEGORIES.map((x) => (
            <button
              key={x}
              data-cat={x}
              data-on={!query && cat === x}
              onClick={() => {
                const hadQuery = Boolean(query);
                setQuery('');
                setResultTab('douban');
                setCat(x);
                if (hadQuery && cat === x) void loadList({ cat: x });
              }}
            >{CATEGORY_LABEL[x]}</button>
          ))}
        </div>

        <div className="flex-1" />

        <div className="sorts">
          {DISCOVER_SORTS.map((s) => (
            <button
              key={s}
              data-sort={s}
              data-on={sort === s}
              onClick={() => setSort(s)}
            >{SORT_LABEL[s]}</button>
          ))}
        </div>

        <button
          data-role="pan-sources-btn"
          className="icon-btn sm"
          style={{ color: 'var(--text-3)' }}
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

      {/* 搜索结果双 Tab */}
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
              onClick={backToHotWall}
            >‹ 返回热门海报墙</button>
          ) : null}
        </div>
      ) : null}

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
            {panStreaming ? (
              <span className="text-[11px]" style={{ color: 'var(--accent)' }} data-role="pan-streaming">
                已找到 {panResult ? panResult.items.length : 0} 条，正在继续补充更多源…
              </span>
            ) : null}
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
              onBrowse={(it) => requestPlay(it, panResult?.items, 'browse')}
              onToast={onToast}
              deadIds={panDead}
              onRetry={() => void runPanSearch(panKw, true)}
              onSearchMore={() => void searchMorePan(panKw)}
              remainingSources={panResult?.remainingSources}
              searchingMore={panMoreLoading}
            />
          </div>
        </div>
      ) : (
        <div className="app-scroll min-h-0 flex-1 overflow-y-auto" data-role="poster-grid">
          <div className="page">
            <WatchPartyHomeBanner />
            {resumeRows.length > 0 ? (
              <div className="pt-2" data-role="resume-row">
                <div className="sec-h" style={{ marginBottom: 12 }}>
                  <h3 style={{ fontSize: 17 }}>
                    继续观看 <small>{resumeRows.length} 部进行中</small>
                  </h3>
                </div>
                <div className="row-scroll">
                  {resumeRows.map((h) => (
                    <ResumeCard
                      key={h.id}
                      entry={h}
                      poster={posterSrc(h.poster)}
                      onResume={() => props.onResumeEntry?.(h)}
                      onDismiss={() => props.onRemoveResumeEntry?.(h)}
                    />
                  ))}
                </div>
              </div>
            ) : props.resume ? (
              <div className="pt-2" data-role="resume-row">
                <ResumeCard
                  resume={props.resume}
                  onResume={() => props.onResume?.()}
                  onDismiss={() => props.onResumeDismiss?.()}
                />
              </div>
            ) : null}

            {query ? (
              <div className="mb-4 flex items-center gap-3 rounded-2xl px-5 py-4"
                style={{ background: 'linear-gradient(120deg, var(--accent-soft), transparent 70%)', border: '1px solid var(--line)' }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 18, fontWeight: 700, color: 'var(--text)' }}>搜索「{query}」</div>
                  <div style={{ fontSize: 12.5, color: 'var(--text-2)', marginTop: 2 }}>
                    豆瓣影片 {items.length} 条 · 也可以直接在全网夸克片源里搜这个片名
                  </div>
                </div>
                <button
                  type="button"
                  className="btn btn-primary"
                  data-role="search-pan-direct"
                  onClick={() => { const kw = cleanDoubanTitle(query) || query; setPanKw(kw); void runPanSearch(kw); }}
                >一键直搜夸克片源</button>
                <button
                  type="button"
                  className="btn"
                  onClick={() => { setQuery(''); void loadList(); }}
                >回到热门</button>
              </div>
            ) : null}

            {loading ? (
              <div className="skel" style={{ height: 340, borderRadius: 26 }} />
            ) : error ? (
              <div className="empty">
                <div className="e-ic">
                  <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                    <circle cx="12" cy="12" r="9.5" /><path d="M12 16v-4M12 8h.01" />
                  </svg>
                </div>
                <b>豆瓣数据暂时没取到</b>
                <div style={{ fontSize: 12.5, marginTop: 4 }}>{error}</div>
                <button
                  type="button"
                  className="btn btn-primary"
                  style={{ marginTop: 14 }}
                  onClick={() => { setError(''); void loadList({ force: true }); }}
                >重试</button>
              </div>
            ) : items.length === 0 ? (
              <div className="empty">
                <div className="e-ic">
                  <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                    <circle cx="11" cy="11" r="7.5" /><path d="m20.5 20.5-4.2-4.2" />
                  </svg>
                </div>
                <b>{query ? `豆瓣里没找到「${query}」` : '这个分类暂时没有条目'}</b>
                <div style={{ fontSize: 12.5, marginTop: 4 }}>
                  {query ? '换个片名试试，或者只留「片名」两个字' : '换个分类看看'}
                </div>
              </div>
            ) : (
              <>
                {!query && heroList.length > 0 ? (
                  <HeroBanner
                    rootRef={heroRef}
                    list={heroList}
                    idx={heroIdx}
                    paused={heroPaused}
                    posterOf={posterOf}
                    onIdx={setHeroIdx}
                    onPause={setHeroPaused}
                    onPlayPan={heroSearchPan}
                    onDetail={openDetail}
                    onToggleFav={toggleFav}
                    favorited={isFav}
                  />
                ) : null}

                <section className="sec" style={{ marginTop: 34 }}>
                  <div className="sec-h">
                    <h3>
                      {query ? '搜索结果' : CATEGORY_LABEL[cat]}
                      <small>{items.length} 部</small>
                    </h3>
                  </div>
                  <div className="posters">
                    {items.map((it, i) => (
                      <PosterCard
                        key={it.id}
                        item={it}
                        src={posterOf(it)}
                        favorited={isFav(it)}
                        delayMs={Math.min(i, 14) * 30}
                        onSelect={openDetail}
                        onToggleFav={toggleFav}
                        onPlayPan={heroSearchPan}
                      />
                    ))}
                  </div>
                  {hasMore ? (
                    <div style={{ display: 'flex', justifyContent: 'center', marginTop: 36 }}>
                      <button
                        type="button"
                        data-role="load-more"
                        className="btn"
                        disabled={loadingMore}
                        onClick={() => void loadList({ append: true })}
                      >
                        {loadingMore ? '加载中…' : '加载更多'}
                      </button>
                    </div>
                  ) : null}
                </section>
              </>
            )}
          </div>
        </div>
      )}

      {detail ? (
        <DetailDrawer
          detail={detail}
          loading={detailLoading}
          src={posterSrc(detail.poster)}
          favorited={favIds.has(`douban|${detail.id}`)}
          onClose={closeDetail}
          onToggleFav={() => void toggleFav({
            id: detail.id, title: detail.title, score: detail.score, year: detail.year,
            region: detail.region, genres: detail.genres, actors: detail.actors,
            poster: detail.poster, url: detail.url, votes: 0,
          })}
          onFindInQuark={() => props.onFindInQuark(detail.title)}
          pan={{
            result: drawerPan,
            loading: drawerPanLoading,
            error: drawerPanError,
            onSearch: () => void runDrawerPan(detail.title),
            onPlay: (it) => requestPlay(it, drawerPan?.items),
            onBrowse: (it) => requestPlay(it, drawerPan?.items, 'browse'),
            deadIds: panDead,
            onSearchMore: () => void searchMoreDrawer(),
            remainingSources: drawerPan?.remainingSources,
            searchingMore: drawerPanMoreLoading,
            streaming: drawerPanStreaming,
            onSeeAll: drawerPan
              ? () => {
                const r = drawerPan;
                closeDetail();
                setPanKw(r.query);
                setPanResult(r);
                setPanError('');
                setResultTab('pan');
              }
              : undefined,
            cleanKw: cleanDoubanTitle(detail.title),
            opened: panOpened,
            onOpenChange: setPanOpened,
          }}
          onAskPaste={() => { props.onAskPasteLink(detail.title); closeDetail(); }}
        />
      ) : null}

      <PanSourcesDialog open={sourcesOpen} onClose={() => setSourcesOpen(false)} onToast={onToast} />
    </div>
  );
}
