import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FavoriteEntry, HistoryEntry } from '../../shared/library';
import { SOURCE_LABEL, formatClock, formatWatchedAt } from '../../shared/library';
import { formatErrorMessage } from '../../shared/format-error';
import { bridge } from './bridge';
import { posterSrc } from './poster-src';

/** v4.2.7 Keep-Alive：稳定 props 时父级重渲染不牵动本页 */
export const HistoryPageMemo = memo(HistoryPage);

export interface HistoryPageProps {
  readonly onToast: (text: string, kind?: 'info' | 'error') => void;
  /** 点击一条记录 → 一键续播 */
  readonly onResume: (entry: HistoryEntry) => void;
  /** 点击收藏 → 继续观看（有网盘定位时） */
  readonly onResumeFavorite: (fav: FavoriteEntry) => void;
  /** 顶栏命令条切到网盘搜片（收藏来自豆瓣时的兜底动作） */
  readonly onFindInQuark: (title: string) => void;
  /** 收藏变化（发现大厅收藏后会 +seed） */
  readonly reloadSeed?: number;
}

type Tab = 'history' | 'favorites';

/**
 * **记录页**：最近观看 + 我的收藏。
 *
 * 两件事必须准：
 *  ① 进度条与「已看 / 总长」直接用后端算好的 `percent` / `currentTime` /
 *     `duration`，**不在渲染层重算** —— 否则会和续播判定（主进程）打架。
 *  ② 清空记录要二次确认（这是不可撤销的破坏性操作）。
 */
export function HistoryPage(props: HistoryPageProps): JSX.Element {
  const [tab, setTab] = useState<Tab>('history');
  const [history, setHistory] = useState<readonly HistoryEntry[]>([]);
  const [favorites, setFavorites] = useState<readonly FavoriteEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [error, setError] = useState('');
  /**
   * **豆瓣海报代理缓存**（v4.0.3）。
   *
   * 记录页/收藏页直接 `<img src={豆瓣图床}>` 会被 Referer 校验打成 418 裂图；
   * 走 `discover:posters` 批量代理（主进程带正确的 Referer 取回并转 data: URL）。
   */
  const [posterMap, setPosterMap] = useState<Readonly<Record<string, string>>>({});
  const posterReq = useRef(new Set<string>());

  const reload = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [h, f] = await Promise.all([
        bridge().invoke('library:history'),
        bridge().invoke('library:favorites'),
      ]);
      setHistory(Array.isArray(h) ? h : []);
      setFavorites(Array.isArray(f) ? f : []);
    } catch (e) {
      setError(formatErrorMessage(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void reload(); }, [reload, props.reloadSeed]);

  /** 批量代理豆瓣海报（挂载/换页/记录变化时只补没拉过的） */
  useEffect(() => {
    const urls = [...new Set([
      ...history.map((h) => h.poster),
      ...favorites.map((f) => f.poster),
    ].filter((u): u is string => !!u && !posterReq.current.has(u)))].slice(0, 80);
    if (!urls.length) return;
    for (const u of urls) posterReq.current.add(u);
    void (async () => {
      try {
        const map = await bridge().invoke('discover:posters', urls);
        if (map && typeof map === 'object') setPosterMap((prev) => ({ ...prev, ...map }));
      } catch { /* 代理失败就保持占位，不弹错 */ }
    })();
  }, [history, favorites]);

  const clearAll = useCallback(async () => {
    try {
      const n = await bridge().invoke('library:clearHistory');
      setConfirmClear(false);
      props.onToast(n > 0 ? `已清空 ${n} 条观看记录` : '本来就没有记录');
      await reload();
    } catch (e) {
      props.onToast(formatErrorMessage(e), 'error');
    }
  }, [props, reload]);

  const removeOne = useCallback(async (id: string, ev: React.MouseEvent) => {
    ev.stopPropagation();
    try {
      await bridge().invoke('library:removeHistory', id);
      await reload();
    } catch (e) {
      props.onToast(formatErrorMessage(e), 'error');
    }
  }, [props, reload]);

  const unfav = useCallback(async (id: string, title: string, ev: React.MouseEvent) => {
    ev.stopPropagation();
    try {
      await bridge().invoke('library:removeFavorite', id);
      props.onToast(`已取消收藏《${title}》`);
      await reload();
    } catch (e) {
      props.onToast(formatErrorMessage(e), 'error');
    }
  }, [props, reload]);

  const empty = tab === 'history' ? history.length === 0 : favorites.length === 0;

  return (
    <div className="app-scroll h-full overflow-y-auto" data-page="library">
      <div className="page">
        {/* 顶部分段 + 清空（内联二次确认） */}
        <div className="app-chrome" style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '4px 0 18px' }}>
          <div className="seg">
            <button data-role="tab-history" data-on={tab === 'history'} onClick={() => setTab('history')}>
              最近观看 <span style={{ opacity: 0.6, fontSize: 11.5 }}>{history.length}</span>
            </button>
            <button data-role="tab-favorites" data-on={tab === 'favorites'} onClick={() => setTab('favorites')}>
              我的收藏 <span style={{ opacity: 0.6, fontSize: 11.5 }}>{favorites.length}</span>
            </button>
          </div>
          <div style={{ flex: 1 }} />
          {tab === 'history' && history.length > 0 ? (
            confirmClear ? (
              <div className="confirm">
                确定清空全部记录？
                <button
                  data-role="confirm-clear"
                  className="btn btn-sm"
                  style={{ background: 'var(--danger)', borderColor: 'transparent', color: '#fff', height: 28 }}
                  onClick={() => void clearAll()}
                >清空</button>
                <button
                  className="btn btn-sm btn-ghost"
                  style={{ height: 28 }}
                  onClick={() => setConfirmClear(false)}
                >取消</button>
              </div>
            ) : (
              <button
                data-role="clear-history"
                className="btn btn-sm btn-ghost"
                onClick={() => setConfirmClear(true)}
              >清空记录</button>
            )
          ) : null}
        </div>

        {error ? (
          <div className="empty" style={{ color: 'var(--danger)' }}>{error}</div>
        ) : loading && empty ? (
          <div className="empty">正在读取…</div>
        ) : empty ? (
          <div className="empty">
            <div className="e-ic">
              <svg className="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                <path d="M3 3v5h5M12 7v5l3.5 2" />
              </svg>
            </div>
            <b>{tab === 'history' ? '还没有观看记录' : '还没有收藏'}</b>
            <div style={{ fontSize: 12.5 }}>
              {tab === 'history' ? '去网盘点开一部片吧。' : '去发现大厅逛逛。'}
            </div>
          </div>
        ) : tab === 'history' ? (
          <div className="hist-list">
            {history.map((h) => (
              <HistoryRow key={h.id} entry={{ ...h, poster: posterSrc(posterMap[h.poster] || h.poster) }}
                onResume={() => props.onResume(h)}
                onRemove={(ev) => void removeOne(h.id, ev)} />
            ))}
          </div>
        ) : (
          <div className="posters">
            {favorites.map((f) => (
              <FavCard key={f.id} fav={{ ...f, poster: posterSrc(posterMap[f.poster] || f.poster) }}
                onOpen={() => props.onResumeFavorite(f)}
                onFind={() => props.onFindInQuark(f.title)}
                onUnfav={(ev) => void unfav(f.id, f.title, ev)} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

/** 最近观看的一行（设计稿 `.hr` 圆角大行） */
function HistoryRow(props: {
  entry: HistoryEntry;
  onResume: () => void;
  onRemove: (ev: React.MouseEvent) => void;
}): JSX.Element {
  const h = props.entry;
  const pct = Math.max(0, Math.min(100, h.percent));
  const isLocal = h.sourceType === 'local';
  return (
    <div
      data-role="history-row"
      data-history-id={h.id}
      className="hr"
      onClick={props.onResume}
    >
      {/* 缩略（有海报就显示，没有就首字 / 本地片用胶片图标） */}
      <div className={`hr-art ${!h.poster && isLocal ? 'local' : ''}`}>
        {h.poster ? (
          <img src={h.poster} alt="" loading="lazy" decoding="async"
            onError={(e) => { (e.currentTarget as HTMLImageElement).style.display = 'none'; }} />
        ) : (
          <div style={{ width: '100%', height: '100%', display: 'grid', placeItems: 'center', background: 'var(--bg-sunk)', color: 'var(--text-3)', fontWeight: 600 }}>
            {h.title.slice(0, 1)}
          </div>
        )}
      </div>

      <div className="hr-main">
        <div className="hr-t">
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={h.title}>{h.title}</span>
          <span className="tag">{SOURCE_LABEL[h.sourceType] ?? h.sourceType}</span>
        </div>
        <div className="hr-s">
          <span>{formatWatchedAt(h.updatedAt)}</span>
          <span className="dot-sep" />
          <span>{formatClock(h.currentTime)} / {formatClock(h.duration)}</span>
        </div>
        <div className="hr-prog">
          <div className="prog"><i style={{ width: `${pct}%` }} /></div>
          <span>{pct.toFixed(1)}%</span>
        </div>
      </div>

      <div className="hr-acts">
        <button
          className="btn btn-sm btn-dark"
          onClick={(e) => { e.stopPropagation(); props.onResume(); }}
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor">
            <path d="M7 4.5v15a1 1 0 0 0 1.5.86l12.5-7.5a1 1 0 0 0 0-1.72L8.5 3.64A1 1 0 0 0 7 4.5Z" />
          </svg>
          继续观看
        </button>
        <button
          data-role="remove-history"
          title="删除此条"
          className="btn btn-sm btn-icon btn-ghost"
          onClick={props.onRemove}
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
            <path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
          </svg>
        </button>
      </div>
    </div>
  );
}

/** 收藏卡片（与发现页海报卡同一套观感） */
function FavCard(props: {
  fav: FavoriteEntry;
  onOpen: () => void;
  onFind: () => void;
  onUnfav: (ev: React.MouseEvent) => void;
}): JSX.Element {
  const f = props.fav;
  const [broken, setBroken] = useState(false);
  return (
    <div
      data-favorite-id={f.id}
      data-role="fav-card"
      className="pc"
      onClick={props.onOpen}
    >
      <div className="pc-art">
        {f.poster && !broken ? (
          <img src={f.poster} alt={f.title} loading="lazy" decoding="async" onError={() => setBroken(true)} />
        ) : (
          <div style={{ width: '100%', height: '100%', display: 'grid', placeItems: 'center', background: 'linear-gradient(150deg, var(--bg-soft), var(--bg-sunk))' }}>
            <span style={{ fontSize: 24, fontWeight: 600, color: 'var(--text-3)' }}>{f.title.slice(0, 1)}</span>
          </div>
        )}
        {f.score > 0 ? (
          <span className="pc-rate">
            <svg width="11" height="11" viewBox="0 0 24 24" fill="var(--gold)">
              <path d="M12 2.5l2.94 5.96 6.56.95-4.75 4.63 1.12 6.54L12 17.5l-5.87 3.08 1.12-6.54L2.5 9.41l6.56-.95z" />
            </svg>
            {f.score.toFixed(1)}
          </span>
        ) : null}
        <button
          data-role="unfav"
          title="取消收藏"
          className="pc-fav"
          data-on="true"
          onClick={props.onUnfav}
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="#ef4444" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z" />
          </svg>
        </button>
        <div className="pc-hover">
          <span
            role="button"
            tabIndex={-1}
            title="继续观看"
            onClick={(e) => { e.stopPropagation(); props.onOpen(); }}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
              <path d="M7 4.5v15a1 1 0 0 0 1.5.86l12.5-7.5a1 1 0 0 0 0-1.72L8.5 3.64A1 1 0 0 0 7 4.5Z" />
            </svg>
          </span>
        </div>
      </div>
      <div className="pc-t" title={f.title}>{f.title}</div>
      <div className="pc-m" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis' }}>{f.year || ' '}</span>
        <button
          style={{ flex: 'none', fontSize: 10.5, color: 'var(--accent)', background: 'transparent', border: 0, cursor: 'pointer' }}
          onClick={(e) => { e.stopPropagation(); props.onFind(); }}
        >网盘找</button>
      </div>
    </div>
  );
}
