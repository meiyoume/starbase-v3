import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DiscoverCategory, DiscoverItem, DiscoverSort, DiscoverSubjectDetail } from '../../shared/discover';
import { CATEGORY_LABEL, DISCOVER_CATEGORIES, DISCOVER_SORTS, SORT_LABEL } from '../../shared/discover';
import { formatErrorMessage } from '../../shared/format-error';
import { formatClock as clock } from '../../shared/library';
import { bridge } from './bridge';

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
  const [query, setQuery] = useState('');
  const reqSeq = useRef(0);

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

  /** 顶栏命令条送来的搜索词 */
  useEffect(() => {
    const seed = (props.searchSeed ?? '').trim();
    if (!seed) return;
    setQuery(seed);
    void runSearch(seed);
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
      {/* ---------------- 继续观看（有记录才显示） ---------------- */}
      {props.resume ? (
        <button
          data-role="resume-bar"
          className="app-chrome mx-4 mt-2.5 flex shrink-0 items-center gap-3 rounded-xl px-3 py-2 text-left"
          style={{ background: 'var(--accent-soft)', border: '1px solid var(--accent-line)' }}
          onClick={() => props.onResume?.()}
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" className="shrink-0"
            style={{ color: 'var(--accent)' }} stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="12" r="9" />
            <path d="M10 8.5l6 3.5-6 3.5z" fill="currentColor" stroke="none" />
          </svg>
          <span className="min-w-0 flex-1 truncate text-[12.5px]" style={{ color: 'var(--ink)' }}>
            继续观看 · {props.resume.title}
          </span>
          <span className="shrink-0 text-[11.5px] tabular-nums" style={{ color: 'var(--accent)' }}>
            {clock(props.resume.atSec)} / {clock(props.resume.durationSec)}
          </span>
        </button>
      ) : null}

      {/* ---------------- 顶部：分类 Tab + 排序 ---------------- */}
      <div
        className="app-chrome flex shrink-0 flex-wrap items-center gap-2 px-4 py-2.5"
        style={{ borderBottom: '1px solid var(--line)', background: 'var(--surface)' }}
      >
        <div className="flex flex-wrap items-center gap-1">
          {DISCOVER_CATEGORIES.map((c) => (
            <button
              key={c}
              data-cat={c}
              data-active={!query && cat === c}
              className="rounded-lg px-2.5 py-1.5 text-[12.5px] font-medium transition-colors"
              style={{
                background: !query && cat === c ? 'var(--accent-soft)' : 'transparent',
                color: !query && cat === c ? 'var(--accent)' : 'var(--ink-soft)',
                border: '1px solid ' + (!query && cat === c ? 'var(--accent-line)' : 'transparent'),
              }}
              onClick={() => { setQuery(''); setCat(c); }}
            >
              {CATEGORY_LABEL[c]}
            </button>
          ))}
        </div>

        <div className="flex-1" />

        {/* 搜索态提示 */}
        {query ? (
          <div className="flex items-center gap-2">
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
        ) : (
          <div className="flex items-center gap-1">
            {DISCOVER_SORTS.map((s) => (
              <button
                key={s}
                data-sort={s}
                data-active={sort === s}
                className="rounded-md px-2 py-1 text-[11.5px] transition-colors"
                style={{
                  background: sort === s ? 'var(--surface-2)' : 'transparent',
                  color: sort === s ? 'var(--ink)' : 'var(--ink-mute)',
                }}
                onClick={() => setSort(s)}
              >
                {SORT_LABEL[s]}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* ---------------- 海报墙 ---------------- */}
      <div className="app-scroll min-h-0 flex-1 overflow-y-auto px-4 py-4" data-role="poster-grid">
        {loading ? (
          <div className="grid grid-cols-2 gap-3.5 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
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
            <div className="grid grid-cols-2 gap-3.5 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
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

      {/* ---------------- 详情抽屉 ---------------- */}
      {detail ? (
        <DetailDrawer
          detail={detail}
          loading={detailLoading}
          src={posters[detail.poster] ?? ''}
          favorited={favIds.has(`douban|${detail.id}`)}
          onClose={() => setDetail(null)}
          onToggleFav={() => void toggleFav({
            id: detail.id, title: detail.title, score: detail.score, year: detail.year,
            region: detail.region, genres: detail.genres, actors: detail.actors,
            poster: detail.poster, url: detail.url, votes: 0,
          })}
          onFindInQuark={() => props.onFindInQuark(detail.title)}
          onSearchWebQuark={() => {
            /** 用系统浏览器搜「片名 夸克网盘」——用户找到分享链接复制回来即可开播 */
            const q = encodeURIComponent(`${detail.title} 夸克网盘`);
            void bridge().invoke('app:openExternal', `https://www.bing.com/search?q=${q}`)
              .then((r) => {
                if (r.ok) props.onToast('已在浏览器打开搜索，找到分享链接后复制回来');
                else props.onToast(r.error.message, 'error');
              })
              .catch(() => props.onToast('打开浏览器失败', 'error'));
          }}
          onAskPaste={() => { props.onAskPasteLink(detail.title); setDetail(null); }}
        />
      ) : null}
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
        className="relative overflow-hidden rounded-xl transition-transform duration-200 group-hover:-translate-y-0.5"
        style={{
          aspectRatio: '2 / 3',
          background: 'var(--surface-2)',
          boxShadow: '0 1px 3px rgba(15,23,42,.06)',
          border: '1px solid var(--line)',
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

        {/* 评分角标（右上） */}
        {item.score > 0 ? (
          <span
            className="absolute right-1.5 top-1.5 rounded-md px-1.5 py-0.5 text-[11px] font-semibold tabular-nums"
            style={{ background: 'rgba(15,23,42,.72)', color: '#fbbf24', backdropFilter: 'blur(4px)' }}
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
  onSearchWebQuark: () => void;
  onAskPaste: () => void;
}): JSX.Element {
  const d = props.detail;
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

        {/* 动作按钮 */}
        <div className="shrink-0 space-y-2 border-t p-3" style={{ borderColor: 'var(--line)' }}>
          <button
            data-role="find-in-quark"
            className="w-full rounded-lg px-3 py-2 text-[12.5px] font-medium"
            style={{ background: 'var(--accent)', color: '#fff' }}
            onClick={props.onFindInQuark}
          >
            在我的网盘中找此片
          </button>
          {/**
           * **「去全网搜夸克片源」**：网盘里没有时的下一步。
           * 用系统浏览器搜「片名 夸克网盘」，用户找到分享链接复制回来，
           * 顶栏命令条粘一下就开播（配合下面的剪贴板监听，切回来会自动提示）。
           */}
          <button
            data-role="search-web-quark"
            className="w-full rounded-lg px-3 py-2 text-[12.5px] font-medium"
            style={{ background: 'var(--surface-2)', color: 'var(--ink)' }}
            onClick={props.onSearchWebQuark}
          >
            去全网搜夸克片源
          </button>
          <div className="flex gap-2">
            <button
              data-role="ask-paste"
              className="min-w-0 flex-1 rounded-lg px-3 py-2 text-[12.5px] font-medium"
              style={{ background: 'var(--surface-2)', color: 'var(--ink)' }}
              onClick={props.onAskPaste}
            >
              粘贴链接开播
            </button>
            <button
              data-role="detail-fav"
              data-favorited={props.favorited}
              className="shrink-0 rounded-lg px-3 py-2 text-[12.5px] font-medium"
              style={{
                background: props.favorited ? 'color-mix(in srgb, #f43f5e 12%, transparent)' : 'var(--surface-2)',
                color: props.favorited ? '#e11d48' : 'var(--ink)',
              }}
              onClick={props.onToggleFav}
            >
              {props.favorited ? '已收藏' : '收藏'}
            </button>
          </div>
        </div>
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
