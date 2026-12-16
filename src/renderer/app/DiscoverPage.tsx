import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DiscoverCategory, DiscoverItem, DiscoverSort, DiscoverSubjectDetail, PanResource, PanSearchResult, PanSourceStat } from '../../shared/discover';
import {
  CATEGORY_LABEL, DISCOVER_CATEGORIES, DISCOVER_SORTS, SORT_LABEL,
  beautifyMediaTitle, cleanDoubanTitle, rankPanResources, searchKeywordCandidates,
} from '../../shared/discover';
import { formatErrorMessage } from '../../shared/format-error';
import { formatClock as clock, formatWatchedAt, type HistoryEntry } from '../../shared/library';
import { bridge } from './bridge';
import { PanResultList, PanSourcesDialog } from './PanSearch';
import { posterSrc } from './poster-src';
import { bumpRender } from './perf-probe';

/** v4.2.7 Keep-Alive：稳定 props 时父级重渲染不牵动整面海报墙 */
export const DiscoverPageMemo = memo(DiscoverPage);

export interface DiscoverPageProps {
  readonly onToast: (text: string, kind?: 'info' | 'error') => void;
  /** 打开网盘并按片名搜索（详情面板动作 1） */
  readonly onFindInQuark: (title: string) => void;
  /** 聚焦顶栏命令条并提示粘贴链接（详情面板动作 2） */
  readonly onAskPasteLink: (title: string) => void;
  /**
   * **外部塞进来的搜索请求**（顶栏命令条回车时）。
   *
   * v4.0.0：从裸字符串改成 `{ kw, seq }` —— 旧写法用户连着搜同一个片名
   * （或对同一部片点两次「搜夸克片源」）时 `setState('繁花')` 与当前值相同，
   * React 直接 bail out 不重渲染，搜索压根没再发。带 `seq` 后只比对 `seq`，
   * 同词也能重搜。
   */
  readonly searchSeed?: { kw: string; seq: number };
  readonly onSearchSeedUsed?: () => void;
  /**
   * **外部要求打开「搜盘源管理」弹窗**（v4.0.0）。
   *
   * 左侧栏「快捷 → 搜盘源管理」推一个递增数字，本组件看到变化就
   * `setSourcesOpen(true)` —— 用户点一下弹窗直接出来，不再只弹 Toast。
   */
  readonly openSourcesSignal?: number;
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
   * **继续观看横排（v3.4.0）**：多条记录，每张卡可单独续播或移除。
   * 为空时整行不渲染。
   */
  readonly resumeList?: readonly HistoryEntry[];
  readonly onResumeEntry?: (h: HistoryEntry) => void;
  readonly onRemoveResumeEntry?: (h: HistoryEntry) => void;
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
  /** v4.2.7 Keep-Alive：播放页「回到首页」推递增号，本页清空抽屉/搜索/滚动回到干净大厅 */
  readonly resetSignal?: number;
  /** v4.2.7 Keep-Alive：非当前 Tab 时不跑轮播定时器（用稳定 ref，避免 prop 变化触发重渲染） */
  readonly activeRef?: { current: boolean };
}

/**
 * 发现页需要跨挂载保留的状态（只存可序列化的展示数据）。
 *
 * **v4.1.0 扩展**：从详情抽屉点「直接播放」进播放页后，用户点
 * 「← 返回上一层」必须**原封不动**回到刚才那个电影的抽屉 + 搜盘结果，
 * 可以立刻换另一条源播 —— 不用重新找片、重新搜。所以把
 * `detail`（详情对象）/ `drawerPan`（抽屉里的搜盘结果）/ `panOpened`
 * （抽屉里搜盘区是否展开）一起存进来。
 */
export interface DiscoverPageSnapshot {
  readonly panKw: string;
  readonly panResult: PanSearchResult | null;
  readonly query: string;
  readonly resultTab: 'pan' | 'douban';
  /** 当前打开的详情抽屉（null = 没开）；v4.1.0 */
  readonly detail?: DiscoverSubjectDetail | null;
  /** 抽屉里的搜盘结果（换源用）；v4.1.0 */
  readonly drawerPan?: PanSearchResult | null;
  /** 抽屉内「搜盘」区是否已展开；v4.1.0 */
  readonly panOpened?: boolean;
  /** 首页重置标记：为 true 时忽略上面所有状态，回到干净首页；v4.1.0 */
  readonly reset?: boolean;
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
 *     只会让它变成 418。
 *     v4.2.1 起 `<img>` 直接指 `star://poster?u=…`（主进程二进制直出），
 *     不再经 `discover:posters` 搬 base64 字符串。
 *  ② **失败必须有优雅降级封面**：拿不到图时画一块渐变 + 片名首字，
 *     绝不留破图图标。
 *  ③ 数据懒加载：进页面才请求，空态/错误态给白话提示 + 重试按钮。
 */
export function DiscoverPage(props: DiscoverPageProps): JSX.Element {
  bumpRender('DiscoverPage');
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
  /** 「继续从其他源搜更多」进行中（v4.0.2） */
  const [panMoreLoading, setPanMoreLoading] = useState(false);
  const [panError, setPanError] = useState('');
  const [sourcesOpen, setSourcesOpen] = useState(false);
  /** 抽屉内嵌搜盘的状态（与顶部结果页互不干扰） */
  const [drawerPan, setDrawerPan] = useState<PanSearchResult | null>(props.snapshot?.drawerPan ?? null);
  const [drawerPanLoading, setDrawerPanLoading] = useState(false);
  const [drawerPanError, setDrawerPanError] = useState('');
  /** 抽屉内「搜盘」区是否展开（v4.1.0：提到本层，返回上一层才能恢复） */
  const [panOpened, setPanOpened] = useState<boolean>(props.snapshot?.panOpened ?? false);
  /** 抽屉内的「继续从其他源搜更多」（v4.0.2） */
  const [drawerPanMoreLoading, setDrawerPanMoreLoading] = useState(false);
  const panSeq = useRef(0);
  const drawerPanSeq = useRef(0);
  /**
   * **流式搜盘首包计时**（v4.2.5）：`searchId` 与两个 `seq` 各走一套编号，
   * 主进程推送的 `evt:panPartial` 靠它认领"这是不是我现在等的这一轮"。
   */
  /** v4.2.7：主结果页与抽屉共用同一个 searchId 序列，避免两套计数器撞号 */
  const panSearchId = useRef(0);
  const drawerSearchId = useRef(0);
  const panSearchSeq = useRef(0);
  const nextPanSearchId = useCallback((): number => ++panSearchSeq.current, []);
  const [panStreaming, setPanStreaming] = useState(false);
  const [drawerPanStreaming, setDrawerPanStreaming] = useState(false);
  /**
   * **已知失效标记**：由 App 持有并作为只读输入传入（v3.1.1）。
   *
   * 放在本组件 state 里会被"切到播放页再回来"清空，而 App 层的起播/换源
   * 又需要读同一个集合 → 必须提升。写入统一走 `props.onPanDead`。
   */
  const panDead = props.knownDead ?? [];

  /**
   * **海报不再走 IPC**（v4.2.1）。
   *
   * 旧实现：`discover:posters` 拿 `data:image/...;base64,...` → `setPosters`
   * → React 重渲染整面海报墙；同一批图 `<img>` 又已经指向 `star://poster`，
   * 于是**每张海报送两遍**（一遍 base64 字符串、一遍二进制流），主线程被
   * `setPosters` 反复触发重渲染，真机表现就是「刚打开卡一下」。
   *
   * 现在统一只走 `star://poster`：`<img src>` 直接指自定义协议，
   * Chromium 自己请求、自己缓存，主进程命中内存/磁盘直接吐字节，
   * 渲染层一个字节都不收、一次重渲染都不多。
   */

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
      if (!opts.append) performance.mark('sbx:list');
    } catch (e) {
      if (seq === reqSeq.current) setError(formatErrorMessage(e));
    } finally {
      if (seq === reqSeq.current) { setLoading(false); setLoadingMore(false); }
    }
  }, [cat, sort, nextStart, items]);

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

  /** 首次进入 + 分类/排序变化 */
  useEffect(() => {
    performance.mark('sbx:mount');
  }, []);

  /** 「回到首页」重置：Keep-Alive 下本页不卸载，必须主动清空详情抽屉/搜盘/滚动 */
  useEffect(() => {
    if (!props.resetSignal) return;
    setDetail(null);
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.resetSignal]);

  useEffect(() => {
    if (query) return;
    void loadList();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cat, sort]);

  /**
   * **上报快照**（v3.1.1；v4.1.0 扩到详情抽屉）。
   *
   * 切去播放页前由 App 记住这些状态；从详情抽屉点「直接播放」后
   * 点「← 返回上一层」，要原封不动回到同一个电影的抽屉 + 搜盘列表，
   * 所以 `detail` / `drawerPan` / `panOpened` 一并上报。
   */
  useEffect(() => {
    props.onSnapshot?.({
      panKw, panResult, query, resultTab,
      detail,
      drawerPan,
      panOpened,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panKw, panResult, query, resultTab, detail, drawerPan, panOpened]);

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
    const seed = (props.searchSeed?.kw ?? '').trim();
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
    /**
     * ⚠ **依赖 `seq` 而不是 `kw`**（v4.0.0）。
     *
     * 只依赖字符串时，用户连着搜同一个片名（或对同一部片点两次
     * 「搜夸克片源」）`searchSeed` 值不变 → effect 不跑 → "同词再搜不生效"。
     * `seq` 每次请求都递增，所以同词也一定会重新搜。
     */
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.searchSeed?.seq]);

  /**
   * **外部要求打开「搜盘源管理」**（v4.0.0）。信号是递增数字，
   * 任何一次增长都直接弹窗。
   */
  useEffect(() => {
    if (!props.openSourcesSignal) return;
    setSourcesOpen(true);
  }, [props.openSourcesSignal]);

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
      }
    } catch { /* 详情拿不到就展示列表里已有的字段 */ }
    finally { setDetailLoading(false); }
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
      props.onToast(r.favorited ? `已收藏《${it.title}》` : `已取消收藏《${it.title}》`);
      props.onFavoritesChanged?.();
    } catch (e) {
      props.onToast(formatErrorMessage(e), 'error');
    }
  }, [props]);

  /**
   * 海报地址（v4.2.1）：**唯一走 `star://poster` 二进制直出**。
   *
   * 渲染层不再持有任何 base64 海报（`discover:posters` 运行时调用已删）。
   * 已经是 `data:`/`blob:`/`file:` 的原值由 `posterSrc` 直通，
   * 兼容历史记录与离线注入。
   */
  const posterOf = (it: DiscoverItem): string => posterSrc(it.poster);

  /**
   * **继续观看的行数据**（v3.4.0）：优先用 App 传下来的完整记录列表；
   * 没有就退回旧的单条 `resume`（保持向后兼容）。
   */
  const resumeRows: readonly HistoryEntry[] = props.resumeList ?? [];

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
    /** 入口统一清洗（v4.0.0）：冒号副标题/年份括号/英文尾巴都不该带进关键词 */
    const kw = cleanDoubanTitle(kwRaw) || kwRaw.trim();
    if (!kw) return;
    /** 在执行搜索时切到「夸克片源」Tab（否则结果存在却不显示） */
    setResultTab('pan');
    const seq = ++panSeq.current;
    const sid = nextPanSearchId();
    panSearchId.current = sid;
    setPanKw(kw);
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
  }, []);
  /** 让 seed effect（定义在上面）能调到最新实现 */
  runPanSearchRef.current = (kw: string) => { void runPanSearch(kw); };

  /**
   * **流式搜盘订阅**（v4.2.5）：主进程每拿到一批就推 `evt:panPartial`。
   *
   * 顶栏搜盘与抽屉内搜盘各用一个 `searchId`，互不认领；
   * 收到就整表替换（推的是合并后的全量）→ 已显示条目不会闪、滚动条不动。
   */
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

  /** 继续从其他源搜更多（v4.0.2）：严格串行不变，只打上次没轮到的源 */
  const searchMorePan = useCallback(async (kwRaw: string) => {
    const kw = cleanDoubanTitle(kwRaw) || String(kwRaw || '').trim() || panKw;
    if (!kw || panMoreLoading) return;
    setPanMoreLoading(true);
    try {
      const r = await bridge().invoke('discover:panSearchMore', kw);
      if (r.ok) setPanResult((prev) => r.data ?? prev);
      else props.onToast(r.error.message, 'error');
    } catch (e) {
      props.onToast(formatErrorMessage(e), 'error');
    } finally {
      setPanMoreLoading(false);
    }
  }, [panKw, panMoreLoading, props]);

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
  const requestPlay = useCallback((item: PanResource, pool?: readonly PanResource[]) => {    const list = pool && pool.length ? pool : [item];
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

  /* ============================================================
     Hero 轮播（v3.4.0）
     ============================================================ */

  /**
   * **Hero 的前 3 部**：就是当前分类的真实豆瓣热门前三条。
   *
   * 不造假数据；列表不足时 Hero 不渲染，直接退回纯海报墙。
   * 切分类/排序/搜索时索引归零，避免"上一类的第 3 部"留在画面里。
   */
  const [heroIdx, setHeroIdx] = useState(0);
  const [heroPaused, setHeroPaused] = useState(false);
  const heroList = useMemo(() => items.slice(0, 3), [items]);
  useEffect(() => { setHeroIdx(0); }, [cat, sort, query]);

  /**
   * 抽屉是否打开（给 8 秒轮播的 interval 读）。
   * 用 ref 而不是把 `detail` 塞进依赖：否则每开一次抽屉都会重建定时器。
   */
  const detailOpenRef = useRef(false);
  detailOpenRef.current = detail !== null;
  /** v4.2.7：Hero 不在视口（滚到海报墙/切走 Tab）时不轮播，避免隐藏区域空转重渲染 */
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

  /** 8 秒自动轮播；悬停 / 抽屉打开 / 不足 2 条时跳过这一拍（不重建定时器） */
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

  /** Hero「搜片源开播」：清洗片名 → 全网搜盘 */
  const heroSearchPan = useCallback((it: DiscoverItem) => {
    const kw = cleanDoubanTitle(it.title) || it.title;
    setPanKw(kw);
    void runPanSearch(kw);
  }, [runPanSearch]);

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
    /** 最多 2 轮：第 1 轮纯净中文名，不够 3 条才补 1 轮完整标题 */
    const cands = searchKeywordCandidates(title).slice(0, 2);
    if (!cands.length) return;
    const seq = ++drawerPanSeq.current;
    const sid = nextPanSearchId();
    drawerSearchId.current = sid;
    setDrawerPanLoading(true);
    setDrawerPanStreaming(false);
    setDrawerPanError('');

    /** 按 shareId 合并去重，保持先到先得（第 1 个候选的结果优先） */
    const merged = new Map<string, PanResource>();
    const stats: PanSourceStat[] = [];
    let lastQuery = cands[0]!;
    let weak = false;

    /** **先到先显**（v4.0.0）：一到货就推给界面，不等整轮跑完；v4.0.3 带相关性重排 */
    const flush = (): void => {
      if (seq !== drawerPanSeq.current) return;
      const ranked = rankPanResources([...merged.values()], [], lastQuery);
      setDrawerPan({
        query: lastQuery,
        items: ranked.items,
        sources: [...stats],
        cached: false,
        ...(weak || ranked.weak ? { weak: true } : {}),
      });
    };

    try {
      for (let i = 0; i < cands.length; i++) {
        const kw = cands[i]!;
        lastQuery = kw;
        const r = await bridge().invoke('discover:panSearch', kw, { searchId: sid });
        if (seq !== drawerPanSeq.current) return;
        if (r.ok) {
          for (const it of r.data.items) if (!merged.has(it.shareId)) merged.set(it.shareId, it);
          stats.push(...r.data.sources);
          if (r.data.weak) weak = true;
          /** ≥1 条立刻上屏，用户不用盯着空白等第二轮 */
          if (merged.size > 0) flush();
          /**
           * **源站超时/限流/网络错误就立刻收手**（v4.0.1）。
           * 真机教训：第一轮超时后再拿带 `(2026)` 的候选词打第二次，
           * 只是多等一次超时、多烧一次配额。此时界面该说的是"点重试"，
           * 而不是偷偷换词。只有「200 OK 但真 0 条」才值得换词补搜。
           */
          const allFailed = r.data.sources.length > 0 && r.data.sources.every((s) => !s.ok);
          if (merged.size === 0 && allFailed) {
            flush();
            break;
          }
        } else if (i === 0) {
          /** 第一个候选就失败（限流/网络）→ 直接把原因显示出来 */
          setDrawerPanError(r.error.message);
          setDrawerPan(null);
          return;
        }
        /** 已经够 3 条就不补搜，省上游配额 */
        if (merged.size >= 3) break;
      }
      /** 收尾落一次：0 条也要落，界面才会显示「没找到」而不是一直转圈 */
      flush();
    } catch (e) {
      if (seq !== drawerPanSeq.current) return;
      setDrawerPanError(formatErrorMessage(e));
      setDrawerPan(null);
    } finally {
      if (seq === drawerPanSeq.current) { setDrawerPanLoading(false); setDrawerPanStreaming(false); }
    }
  }, []);

  /** 抽屉内「继续从其他源搜更多」（v4.0.2） */
  const searchMoreDrawer = useCallback(async () => {
    const kw = drawerPan?.query || '';
    if (!kw || drawerPanMoreLoading) return;
    setDrawerPanMoreLoading(true);
    try {
      const r = await bridge().invoke('discover:panSearchMore', kw);
      if (r.ok) setDrawerPan(r.data);
      else props.onToast(r.error.message, 'error');
    } catch (e) {
      props.onToast(formatErrorMessage(e), 'error');
    } finally {
      setDrawerPanMoreLoading(false);
    }
  }, [drawerPan, drawerPanMoreLoading, props]);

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
        <div className="seg">
          {DISCOVER_CATEGORIES.map((x) => (
            <button
              key={x}
              data-cat={x}
              data-on={!query && cat === x}
              onClick={() => { setQuery(''); setCat(x); }}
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

        {/* 搜盘源管理：一个轻量图标，不再占一整行 */}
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

      {/*
        ---------------- 继续观看 ----------------
        ⚠ **v3.5.1 起移入 `.app-scroll > .page` 内部**，不再钉在顶部。

        旧结构把它放在滚动容器**外面**并且 `shrink-0`，等于永久占掉
        顶部约 140px —— 窗口一矮，海报墙的可视区域就被压到几乎没有，
        用户看到的就是"完全不能往下滚"。现在它跟着整页一起滚，
        既不挡海报，也不再吃掉固定高度。
      */}

      {/* ---------------- 搜索结果双 Tab（v3.1.1） ---------------- */}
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
              onToast={props.onToast}
              deadIds={panDead}
              onRetry={() => void runPanSearch(panKw, true)}
              onSearchMore={() => void searchMorePan(panKw)}
              remainingSources={panResult?.remainingSources}
              searchingMore={panMoreLoading}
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
      {/* ---------------- 海报墙 + Hero（v3.4.0 设计稿） ---------------- */}
      <div className="app-scroll min-h-0 flex-1 overflow-y-auto" data-role="poster-grid">
        <div className="page">
          {/*
            继续观看（v3.5.1：移进滚动区内）。
            跟着整页滚，不再 `shrink-0` 钉死占掉顶部 140px。
          */}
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

          {/* 搜索态提示条 */}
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
                <svg {...{ width: 28, height: 28, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' as const }}>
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
                <svg {...{ width: 28, height: 28, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' as const }}>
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
              {/* Hero 轮播：当前分类真实热门前 3 部 */}
              {!query && heroList.length > 0 ? (
                <HeroBanner
                  rootRef={heroRef}
                  list={heroList}
                  idx={heroIdx}
                  paused={heroPaused}
                  posterOf={posterOf}
                  onIdx={(i) => setHeroIdx(i)}
                  onPause={(p) => setHeroPaused(p)}
                  onPlayPan={(it) => heroSearchPan(it)}
                  onDetail={(it) => void openDetail(it)}
                  onToggleFav={(it, ev) => void toggleFav(it, ev)}
                  favorited={(it) => isFav(it)}
                />
              ) : null}

              {/* 分类/排序已经在顶部那层；这里只放标题 + 海报网格 */}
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
                      onClick={() => void openDetail(it)}
                      onToggleFav={(ev) => void toggleFav(it, ev)}
                      onPlayPan={() => heroSearchPan(it)}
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
        </>
      )}

      {/* ---------------- 详情抽屉 ---------------- */}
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
          /** v3.1.0：抽屉内嵌搜盘 —— 直接在下面列出可播资源 */
          pan={{
            result: drawerPan,
            loading: drawerPanLoading,
            error: drawerPanError,
            onSearch: () => void runDrawerPan(detail.title),
            onPlay: (it) => requestPlay(it, drawerPan?.items),
            deadIds: panDead,
            onSearchMore: () => void searchMoreDrawer(),
            remainingSources: drawerPan?.remainingSources,
            searchingMore: drawerPanMoreLoading,
            /** 流式补充中（v4.2.5）：抽屉里也显示「正在补充更多源…」 */
            streaming: drawerPanStreaming,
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
            /** v4.1.0：搜盘区展开状态由本层持有（返回上一层要恢复） */
            opened: panOpened,
            onOpenChange: setPanOpened,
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
 * **「继续观看」卡片**（v3.4.0：横排布局，走设计稿的 `.cw` 结构）。
 *
 * 两种入参：
 *  · `entry` —— 真实历史记录（新的横排路径，带来源/相对时间/圆角小海报）；
 *  · `resume` —— 旧的单条精简结构（向后兼容，仍保留 `beautifyMediaTitle`）。
 *
 * 片名必须经过 `beautifyMediaTitle` 清洗：真机反馈"首页露出种子名
 * `The.Incredible.Hulk.2008.2160p.BluRay...` 又长又难看"。
 */
function ResumeCard(props: {
  resume?: { title: string; atSec: number; durationSec: number };
  entry?: HistoryEntry;
  /** 小海报（豆瓣图，走主进程代理后的 data URL） */
  poster?: string;
  onResume: () => void;
  /** 「×」清掉这条续播记录（v3.3.1：失效卡片要能一键删掉，不用跑去记录页） */
  onDismiss?: () => void;
}): JSX.Element {
  const raw = props.entry?.title ?? props.resume?.title ?? '';
  const { title, tag4k } = beautifyMediaTitle(raw);
  const atSec = props.entry?.currentTime ?? props.resume?.atSec ?? 0;
  const dur = (props.entry?.duration ?? props.resume?.durationSec ?? 0) || 0;
  const pct = props.entry
    ? Math.min(100, Math.max(0, props.entry.percent))
    : (dur > 0 ? Math.min(100, (atSec / dur) * 100) : 0);
  const when = props.entry ? formatWatchedAt(props.entry.updatedAt) : '';
  const src = props.entry
    ? (props.entry.sourceType === 'local' ? '本地视频'
      : props.entry.sourceType === 'quark-share' ? '夸克分享'
        : '夸克网盘')
    : '';

  return (
    /*
      ⚠ 外层不能是 <button>：右上角的「×」也是按钮，按钮不能嵌按钮
      （React 会警告、点击事件也会被内层吞掉）。改成带 role 的 div，
      键盘可访问性用 tabIndex + onKeyDown 补上。
    */
    <div
      data-role="resume-card"
      role="button"
      tabIndex={0}
      className="cw group"
      onClick={props.onResume}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); props.onResume(); }
      }}
    >
      {/* 小海报（圆角 10） */}
      <div className="cw-art" style={{ background: 'var(--bg-sunk)' }}>
        {props.poster ? (
          <img src={props.poster} alt="" />
        ) : (
          <div style={{ width: '100%', height: '100%', display: 'grid', placeItems: 'center', background: 'linear-gradient(135deg, #e9edf5, #d7deea)', color: '#7b8598' }}>
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2ZM14 2v6h6" />
              <path d="m10 11.5 4.5 2.5-4.5 2.5v-5Z" />
            </svg>
          </div>
        )}
        <div className="pl">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
            <path d="M8 5l11 7-11 7z" />
          </svg>
        </div>
      </div>

      <div style={{ minWidth: 0, flex: 1 }}>
        <div className="cw-t" title={title || '继续观看'}
          style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{title || '继续观看'}</span>
          {tag4k ? (
            <span style={{ flex: 'none', fontSize: 9.5, fontWeight: 700, padding: '0 5px', borderRadius: 5, lineHeight: '15px', background: 'var(--accent-soft)', color: 'var(--accent)' }}>
              4K
            </span>
          ) : null}
        </div>
        {src ? (
          <div className="cw-s">
            <span>{src}</span>
            <span className="dot-sep" />
            <span>{dur > 0 ? `看到 ${clock(atSec)} / ${clock(dur)}` : '点击继续'}</span>
          </div>
        ) : null}
        <div className="prog">
          <i style={{ width: `${pct}%` }} />
        </div>
        <div className="cw-foot">
          <span>已看 {Math.round(pct)}%</span>
          <span>{when || '点击继续'}</span>
        </div>
      </div>

      {props.onDismiss ? (
        <button
          data-role="resume-dismiss"
          type="button"
          title="不看这条了，删掉记录"
          aria-label="删除这条继续观看记录"
          className="group-hover:opacity-100"
          style={{
            position: 'absolute', right: 6, top: 6, width: 24, height: 24,
            display: 'grid', placeItems: 'center', borderRadius: '50%',
            background: 'var(--bg-sunk)', color: 'var(--text-3)',
            border: 0, cursor: 'pointer', opacity: 0, transition: 'opacity 150ms',
          }}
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
  );
}

/* ============================================================
   Hero 轮播（v3.4.0）
   ============================================================ */

/** 一组柔和的主题色（与设计稿 PAL 同族，按索引轮转） */
const HERO_PAL: ReadonlyArray<readonly [string, string]> = [
  ['#1e3a8a', '#60a5fa'], ['#7c2d12', '#fb923c'], ['#134e4a', '#2dd4bf'],
  ['#4c1d95', '#c084fc'], ['#831843', '#f472b6'], ['#1f2937', '#94a3b8'],
];

/** 把 hex 往白色混一点，做 Hero 的淡染底色 */
function tint(hex: string, amount: number): string {
  const h = (x: string): number[] => [1, 3, 5].map((i) => parseInt(x.slice(i, i + 2), 16));
  try {
    const a = h(hex);
    return `rgb(${a.map((v) => Math.round(v * (1 - amount) + 255 * amount)).join(',')})`;
  } catch { return hex; }
}

/**
 * **340px 高的 Hero 轮播**。
 *
 * 数据是当前分类的真实豆瓣热门前 3 部（不造假）。结构照设计稿：
 *  · 左侧：今日推荐胶囊 + 片名 + 英文名 + 评分/年份/类型/地区/时长 + 两行简介 + 3 个按钮；
 *  · 右侧：3 张真实海报叠卡（点击切到那一部）；
 *  · 右上：进度条分页器（8 秒一条，悬停暂停）；
 *  · 背景：柔和主题色渐变 + 两个光斑 + 点阵网格。
 */
function HeroBanner(props: {
  list: readonly DiscoverItem[];
  idx: number;
  paused: boolean;
  posterOf: (it: DiscoverItem) => string;
  onIdx: (i: number) => void;
  onPause: (p: boolean) => void;
  onPlayPan: (it: DiscoverItem) => void;
  onDetail: (it: DiscoverItem) => void;
  onToggleFav: (it: DiscoverItem, ev: React.MouseEvent) => void;
  favorited: (it: DiscoverItem) => boolean;
  rootRef?: { current: HTMLDivElement | null };
}): JSX.Element {
  const cur = props.list[Math.min(props.idx, props.list.length - 1)]!;
  const [c1, c2] = HERO_PAL[(props.idx + props.list.length) % HERO_PAL.length]!;
  const order = props.list.map((_, k) => (props.idx + k) % props.list.length);
  const fav = props.favorited(cur);

  return (
    <div
      className="hero"
      data-role="hero"
      ref={props.rootRef}
      data-paused={props.paused}
      style={{
        ['--hero-t1' as string]: tint(c2, 0.82),
        ['--hero-glow' as string]: c2,
        background: `linear-gradient(110deg, var(--bg) 28%, ${tint(c2, 0.82)} 100%)`,
      }}
      onMouseEnter={() => props.onPause(true)}
      onMouseLeave={() => props.onPause(false)}
    >
      <div className="hero-grid" />
      <div className="hero-glow" />
      <div className="hero-glow two" />

      <div className="hero-info" key={cur.id}>
        <div className="hero-tag">
          <i style={{ background: c1 }} />
          今日推荐 · {cur.genres[0] ?? '热门'}
        </div>
        <h1>{cur.title}</h1>
        <div className="hero-en">{cur.year}{cur.region ? ` · ${cur.region}` : ''}</div>
        <div className="hero-meta">
          {cur.score > 0 ? (
            <>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontWeight: 700, color: 'var(--text)' }}>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="var(--gold)">
                  <path d="M12 2.5l2.94 5.96 6.56.95-4.75 4.63 1.12 6.54L12 17.5l-5.87 3.08 1.12-6.54L2.5 9.41l6.56-.95z" />
                </svg>
                {cur.score.toFixed(1)}
              </span>
              <span className="dot-sep" />
            </>
          ) : null}
          <span>{cur.year}</span>
          {cur.genres.length ? <><span className="dot-sep" /><span>{cur.genres.slice(0, 2).join(' / ')}</span></> : null}
          {cur.duration ? <><span className="dot-sep" /><span>{cur.duration}</span></> : null}
        </div>
        {cur.quote ? <p className="hero-syn">{cur.quote}</p> : null}
        <div className="hero-btns">
          <button type="button" className="btn btn-dark btn-lg" data-role="hero-play" onClick={() => props.onPlayPan(cur)}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
              <path d="M7 4.5v15a1 1 0 0 0 1.5.86l12.5-7.5a1 1 0 0 0 0-1.72L8.5 3.64A1 1 0 0 0 7 4.5Z" />
            </svg>
            搜片源开播
          </button>
          <button type="button" className="btn btn-lg" onClick={() => props.onDetail(cur)}>查看详情</button>
          <button
            type="button"
            className="btn btn-lg btn-icon"
            data-role="hero-fav"
            title={fav ? '取消收藏' : '收藏'}
            style={fav ? { color: '#ef4444' } : undefined}
            onClick={(ev) => props.onToggleFav(cur, ev)}
          >
            <svg width="17" height="17" viewBox="0 0 24 24" fill={fav ? '#ef4444' : 'none'}
              stroke={fav ? '#ef4444' : 'currentColor'} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z" />
            </svg>
          </button>
        </div>
      </div>

      {/* 右侧 3 张叠卡（真实海报） */}
      <div className="hero-stack">
        {order.map((fi, k) => {
          const it = props.list[fi]!;
          const src = props.posterOf(it);
          return (
            <button
              key={it.id}
              type="button"
              className={`hp p${k}`}
              data-role="hero-card"
              title={it.title}
              onClick={() => { if (k === 0) props.onDetail(it); else props.onIdx(fi); }}
            >
              {src ? <img src={src} alt={it.title} loading="lazy" decoding="async" /> : (
                <div style={{ width: '100%', height: '100%', display: 'grid', placeItems: 'center', background: tint(c2, 0.5), fontSize: 28, fontWeight: 700, color: '#fff' }}>
                  {it.title.slice(0, 1)}
                </div>
              )}
            </button>
          );
        })}
      </div>

      {/* 分页器 */}
      <div className="hero-pager">
        {props.list.map((_, i) => (
          <button key={i} type="button" data-on={i === props.idx} title={`第 ${i + 1} 部`} onClick={() => props.onIdx(i)} />
        ))}
      </div>
    </div>
  );
}

/* ============================================================
   海报卡片
   ============================================================ */

/**
 * **海报卡**（v4.2.0：`memo`）。
 *
 * 发现页一屏 40~50 张，父级只要有任何一个 state 变了（搜索词、tab、
 * 抽屉开关……）就会把全部卡片重算一遍 props 并 diff DOM。
 * `memo` 之后只有 `item` / `src` / `favorited` 真的变了的那一张才重渲染 ——
 * 依赖父级把 `onClick` / `onToggleFav` 这些回调 `useCallback` 稳定化（已做）。
 */
const PosterCard = memo(function PosterCard(props: {
  item: DiscoverItem;
  src: string;
  favorited: boolean;
  /** 入场动画延迟（设计稿：前 15 张逐张 30ms） */
  delayMs?: number;
  onClick: () => void;
  onToggleFav: (ev: React.MouseEvent) => void;
  /** 悬停播放键 → 直接搜片源开播 */
  onPlayPan?: () => void;
}): JSX.Element {
  const { item, src } = props;
  const [broken, setBroken] = useState(false);
  const showFallback = !src || broken;

  return (
    <div
      data-subject-id={item.id}
      data-role="poster-card"
      className="pc"
      style={{ animationDelay: `${props.delayMs ?? 0}ms` }}
      onClick={props.onClick}
    >
      <div className="pc-art">
        {/*
          ⚠ 海报 img **不要加 loading="lazy"**。
          海报是主进程代理回来的 data:image/...;base64，字节已在内存里，
          懒加载省不掉任何请求，只会让视口外的图等到滚动才解码 ——
          真机表现就是"往下滚一格闪一下"。一次性解码反而更快也更稳。
        */}
        {showFallback ? (
          /* **优雅降级封面**：渐变 + 片名首字，绝不留破图 */
          <div style={{ width: '100%', height: '100%', display: 'grid', placeItems: 'center', background: 'linear-gradient(150deg, var(--bg-soft), var(--bg-sunk))' }}>
            <span style={{ fontSize: 26, fontWeight: 600, color: 'var(--text-3)' }}>{item.title.slice(0, 1)}</span>
          </div>
        ) : (
          <img
            src={src}
            alt={item.title}
            decoding="async"
            onError={() => setBroken(true)}
          />
        )}

        {/* 评分徽章：**左上、白底**（设计稿 `.pc-rate`） */}
        {item.score > 0 ? (
          <span className="pc-rate">
            <svg width="11" height="11" viewBox="0 0 24 24" fill="var(--gold)">
              <path d="M12 2.5l2.94 5.96 6.56.95-4.75 4.63 1.12 6.54L12 17.5l-5.87 3.08 1.12-6.54L2.5 9.41l6.56-.95z" />
            </svg>
            {item.score.toFixed(1)}
          </span>
        ) : null}

        {/* 收藏心形：**右上**（悬停出现 / 已收藏常驻） */}
        <button
          data-role="fav-toggle"
          data-favorited={props.favorited}
          data-on={props.favorited}
          title={props.favorited ? '取消收藏' : '收藏'}
          className="pc-fav"
          onClick={props.onToggleFav}
        >
          <svg width="15" height="15" viewBox="0 0 24 24"
            fill={props.favorited ? '#ef4444' : 'none'}
            stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z" />
          </svg>
        </button>

        {/* 悬停：柔暗 + 圆形播放键 */}
        <div className="pc-hover">
          <span
            role="button"
            tabIndex={-1}
            title="搜片源开播"
            onClick={(e) => { e.stopPropagation(); props.onPlayPan?.(); }}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
              <path d="M7 4.5v15a1 1 0 0 0 1.5.86l12.5-7.5a1 1 0 0 0 0-1.72L8.5 3.64A1 1 0 0 0 7 4.5Z" />
            </svg>
          </span>
        </div>
      </div>

      <div className="pc-t" title={item.title}>{item.title}</div>
      <div className="pc-m">
        {[item.year, item.genres.slice(0, 1).join(''), item.region.split(' / ')[0]].filter(Boolean).join(' · ') || ' '}
      </div>
    </div>
  );
});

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
    /** 继续从其他源搜更多（v4.0.2） */
    readonly onSearchMore?: () => void;
    readonly remainingSources?: number;
    readonly searchingMore?: boolean;
    /** 流式补充中（v4.2.5）：首批已上屏，后面还有源在补齐 */
    readonly streaming?: boolean;
    /** 「切到全宽结果页查看全部 N 条」 */
    readonly onSeeAll?: () => void;
    /** 清洗后的检索词（让用户知道实际搜的是什么） */
    readonly cleanKw?: string;
    /** 搜盘区是否已展开（v4.1.0：受控，跨挂载恢复用） */
    readonly opened?: boolean;
    readonly onOpenChange?: (v: boolean) => void;
  };
  onAskPaste: () => void;
}): JSX.Element {
  const d = props.detail;
  /**
   * 抽屉内搜盘是否已展开（点过「搜夸克片源」才显示列表，避免一打开就发请求）。
   *
   * **v4.1.0：改为受控**。状态提到 `DiscoverPage` 层（`props.pan.opened`），
   * 才能随快照跨挂载恢复 —— 否则从抽屉起播再「返回上一层」，
   * 搜盘列表会被重置成收起态，用户得重新点一次搜。
   */
  const panOpened = props.pan.opened ?? false;
  const setPanOpened = props.pan.onOpenChange ?? ((): void => { /* 未受控时降级 */ });
  return (
    /**
     * **浮动圆角抽屉（v3.4.0）**。
     *
     * ⚠ 顶部不再贴着窗口上沿：`.drawer` 的 `top` 是
     * `calc(var(--topbar-h) + 12px)` = 76px，**严格落在 64px 顶栏之下**。
     * 这是设计稿的硬要求（避开 Windows 右上角的 `— □ ×`），
     * 单测/真机验收都会比对这条。
     *
     * 结构照设计稿：染色渐变头（海报 + 评分块 + 标签）→ 4 个动作键
     * → 2 列元信息 → 简介 → 夸克片源卡列表。
     */
    <>
      <div className="scrim" data-on="true" onClick={props.onClose} />
      <aside className="drawer" data-on="true" data-role="detail-drawer">
        <button type="button" className="icon-btn sm dr-close" title="关闭" data-role="detail-close" onClick={props.onClose}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
            <path d="M18 6 6 18M6 6l12 12" />
          </svg>
        </button>

        <div className="dr-scroll">
          {/* 头部：柔和染色渐变 + 海报 + 评分 */}
          <div
            className="dr-head"
            style={{
              ['--hero-t1' as string]: 'var(--bg-soft)',
              background: 'linear-gradient(180deg, var(--accent-soft), var(--bg) 88%)',
            }}
          >
            <div className="dr-top">
              <div className="dr-poster">
                {props.src ? (
                  <img src={props.src} alt={d.title} />
                ) : (
                  <div style={{ width: '100%', height: '100%', display: 'grid', placeItems: 'center', fontSize: 30, fontWeight: 700, color: 'var(--text-3)', background: 'var(--bg-sunk)' }}>
                    {d.title.slice(0, 1)}
                  </div>
                )}
              </div>
              <div className="dr-info">
                <h2>{d.title}</h2>
                <div className="en">{[d.year, d.region].filter(Boolean).join(' · ')}</div>
                <div className="rate-box">
                  {d.score > 0 ? (
                    <>
                      <div className="rate-num">{d.score.toFixed(1)}</div>
                      <div>
                        <div style={{ display: 'flex', gap: 2 }}>
                          {Array.from({ length: 5 }).map((_, i) => {
                            const on = d.score / 2 > i;
                            return (
                              <svg key={i} width="14" height="14" viewBox="0 0 24 24"
                                fill={on ? 'var(--gold)' : 'var(--line-strong)'}>
                                <path d="M12 2.5l2.94 5.96 6.56.95-4.75 4.63 1.12 6.54L12 17.5l-5.87 3.08 1.12-6.54L2.5 9.41l6.56-.95z" />
                              </svg>
                            );
                          })}
                        </div>
                        <small>豆瓣评分</small>
                      </div>
                    </>
                  ) : (
                    <div style={{ fontSize: 13, color: 'var(--text-3)' }}>暂无评分</div>
                  )}
                </div>
                {d.genres.length ? (
                  <div className="dr-tags">
                    {d.genres.map((g) => (
                      <span key={g} className="tag">{g}</span>
                    ))}
                    {d.duration ? <span className="tag blue">{d.duration}</span> : null}
                  </div>
                ) : null}
              </div>
            </div>
          </div>

          <div className="dr-body">
            {/* 4 个紧凑横排动作键 */}
            <div className="dr-acts">
              <button
                type="button"
                className="btn btn-primary"
                data-role="drawer-pan-search"
                onClick={() => { setPanOpened(true); props.pan.onSearch(); }}
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                  <circle cx="11" cy="11" r="7.5" /><path d="m20.5 20.5-4.2-4.2" />
                </svg>
                {props.pan.loading ? '搜索中…' : '搜夸克片源'}
              </button>
              <button type="button" className="btn" data-role="find-in-quark" onClick={props.onFindInQuark}>
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                  <path d="M17.5 19H8a6 6 0 1 1 5.7-7.9h.3a4 4 0 0 1 3.5-2.1 5 5 0 0 1 0 10Z" />
                </svg>
                网盘中找
              </button>
              <button type="button" className="btn" data-role="ask-paste" onClick={props.onAskPaste}>
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                  <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
                  <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
                </svg>
                粘贴开播
              </button>
              <button
                type="button"
                className="btn btn-icon"
                data-role="detail-fav"
                data-favorited={props.favorited}
                title={props.favorited ? '取消收藏' : '收藏'}
                style={props.favorited ? { color: '#ef4444' } : undefined}
                onClick={props.onToggleFav}
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill={props.favorited ? '#ef4444' : 'none'}
                  stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z" />
                </svg>
              </button>
            </div>

            {/* 夸克片源卡列表（v4.0.3：紧跟动作键，点完「搜夸克片源」不用滚动就能看到） */}
            {panOpened ? (
              <div data-role="drawer-pan-block" className="pan">
                <div className="pan-h">
                  <b>
                    全网夸克片源
                    {props.pan.result ? (
                      <span style={{ fontWeight: 500, fontSize: 13, color: 'var(--text-3)' }}>（{props.pan.result.items.length} 条）</span>
                    ) : null}
                  </b>
                  <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
                    {props.pan.cleanKw ? (
                      <span style={{ fontSize: 11, color: 'var(--text-3)' }} title={`检索词：${props.pan.cleanKw}`}>{props.pan.cleanKw}</span>
                    ) : null}
                    {props.pan.result && props.pan.result.items.length > 0 && props.pan.onSeeAll ? (
                      <button
                        type="button"
                        data-role="drawer-pan-see-all"
                        className="link"
                        onClick={props.pan.onSeeAll}
                      >看全部 {props.pan.result.items.length} 条 ›</button>
                    ) : null}
                    <button type="button" className="link" onClick={() => setPanOpened(false)}>收起</button>
                  </div>
                </div>
                <div style={{ maxHeight: 380, overflowY: 'auto' }}>
                  {props.pan.streaming ? (
                    <div data-role="drawer-pan-streaming" style={{ fontSize: 11.5, color: 'var(--accent)', padding: '2px 4px 6px' }}>
                      已找到 {props.pan.result ? props.pan.result.items.length : 0} 条，正在继续补充更多源…
                    </div>
                  ) : null}
                  <PanResultList
                    result={props.pan.result}
                    loading={props.pan.loading}
                    error={props.pan.error}
                    onPlay={props.pan.onPlay}
                    onToast={() => { /* 抽屉内不额外弹 Toast，主区域已有提示 */ }}
                    deadIds={props.pan.deadIds}
                    compact
                    onRetry={props.pan.onSearch}
                    onSearchMore={props.pan.onSearchMore}
                    remainingSources={props.pan.remainingSources}
                    searchingMore={props.pan.searchingMore}
                  />
                </div>
              </div>
            ) : (
              <div className="pan">
                <div className="pan-hint">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                    <circle cx="12" cy="12" r="9.5" /><path d="M12 16v-4M12 8h.01" />
                  </svg>
                  <span>点「搜夸克片源」会按速度逐源搜索可用夸克片源，命中率更高；也可以把分享链接粘贴到顶部命令栏，回车即播。</span>
                </div>
              </div>
            )}

            {/* 2 列元信息表（v4.0.3：挪到片源卡之后，不挡即时可见性） */}
            <dl className="meta-grid">
              {d.directors && d.directors.length ? (
                <div><dt>导演</dt><dd title={d.directors.join(' / ')}>{d.directors.join(' / ')}</dd></div>
              ) : null}
              <div><dt>地区</dt><dd>{d.region || '—'}</dd></div>
              {d.actors.length ? (
                <div style={{ gridColumn: 'span 2' }}><dt>主演</dt><dd title={d.actors.join(' / ')}>{d.actors.join(' / ')}</dd></div>
              ) : null}
              <div><dt>类型</dt><dd>{d.genres.join(' / ') || '—'}</dd></div>
              <div><dt>片长</dt><dd>{d.duration || '—'}</dd></div>
            </dl>

            {props.loading ? (
              <div style={{ fontSize: 11.5, color: 'var(--text-3)', marginTop: 12 }}>正在补全详情…</div>
            ) : null}

            {d.quote ? <p className="syn">{d.quote}</p> : null}
          </div>
        </div>
      </aside>
    </>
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
