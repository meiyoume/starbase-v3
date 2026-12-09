import { useCallback, useEffect, useMemo, useState } from 'react';
import type { FavoriteEntry, HistoryEntry } from '../../shared/library';
import { SOURCE_LABEL, formatClock, formatWatchedAt } from '../../shared/library';
import { formatErrorMessage } from '../../shared/format-error';
import { bridge } from './bridge';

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
    <div className="flex h-full min-h-0 flex-col" data-page="library">
      {/* 顶部分段 + 清空 */}
      <div
        className="app-chrome flex shrink-0 items-center gap-2 px-4 py-2.5"
        style={{ borderBottom: '1px solid var(--line)', background: 'var(--surface)' }}
      >
        <div className="flex items-center gap-1">
          <SegBtn active={tab === 'history'} onClick={() => setTab('history')} label="最近观看" count={history.length} role="tab-history" />
          <SegBtn active={tab === 'favorites'} onClick={() => setTab('favorites')} label="我的收藏" count={favorites.length} role="tab-favorites" />
        </div>
        <div className="flex-1" />
        {tab === 'history' && history.length > 0 ? (
          confirmClear ? (
            <div className="flex items-center gap-1.5">
              <span className="text-[11.5px]" style={{ color: 'var(--ink-soft)' }}>确定清空全部记录？</span>
              <button
                data-role="confirm-clear"
                className="rounded-md px-2 py-1 text-[11.5px] font-medium"
                style={{ background: '#e11d48', color: '#fff' }}
                onClick={() => void clearAll()}
              >
                清空
              </button>
              <button
                className="rounded-md px-2 py-1 text-[11.5px]"
                style={{ background: 'var(--surface-2)', color: 'var(--ink-soft)' }}
                onClick={() => setConfirmClear(false)}
              >
                取消
              </button>
            </div>
          ) : (
            <button
              data-role="clear-history"
              className="rounded-md px-2 py-1 text-[11.5px]"
              style={{ background: 'var(--surface-2)', color: 'var(--ink-soft)' }}
              onClick={() => setConfirmClear(true)}
            >
              清空记录
            </button>
          )
        ) : null}
      </div>

      <div className="app-scroll min-h-0 flex-1 overflow-y-auto px-4 py-3">
        {error ? (
          <div className="py-8 text-center text-[12.5px]" style={{ color: '#dc2626' }}>{error}</div>
        ) : loading && empty ? (
          <div className="py-8 text-center text-[12.5px]" style={{ color: 'var(--ink-mute)' }}>正在读取…</div>
        ) : empty ? (
          <div className="grid h-full place-items-center">
            <div className="text-center text-[13px]" style={{ color: 'var(--ink-soft)' }}>
              {tab === 'history' ? '还没有观看记录，去网盘点开一部片吧。' : '还没有收藏，去发现大厅逛逛。'}
            </div>
          </div>
        ) : tab === 'history' ? (
          <div className="flex flex-col gap-1.5">
            {history.map((h) => (
              <HistoryRow key={h.id} entry={h}
                onResume={() => props.onResume(h)}
                onRemove={(ev) => void removeOne(h.id, ev)} />
            ))}
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-3.5 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
            {favorites.map((f) => (
              <FavCard key={f.id} fav={f}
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

function SegBtn(props: {
  active: boolean; onClick: () => void; label: string; count: number; role: string;
}): JSX.Element {
  return (
    <button
      data-role={props.role}
      data-active={props.active}
      className="rounded-lg px-2.5 py-1.5 text-[12.5px] font-medium transition-colors"
      style={{
        background: props.active ? 'var(--accent-soft)' : 'transparent',
        color: props.active ? 'var(--accent)' : 'var(--ink-soft)',
        border: '1px solid ' + (props.active ? 'var(--accent-line)' : 'transparent'),
      }}
      onClick={props.onClick}
    >
      {props.label}
      <span className="ml-1 text-[11px] tabular-nums" style={{ opacity: 0.7 }}>{props.count}</span>
    </button>
  );
}

/** 最近观看的一行 */
function HistoryRow(props: {
  entry: HistoryEntry;
  onResume: () => void;
  onRemove: (ev: React.MouseEvent) => void;
}): JSX.Element {
  const h = props.entry;
  const pct = Math.max(0, Math.min(100, h.percent));
  return (
    <div
      data-role="history-row"
      data-history-id={h.id}
      className="group flex cursor-pointer items-center gap-3 rounded-xl px-3 py-2.5 transition-colors"
      style={{ background: 'var(--surface-2)', border: '1px solid transparent' }}
      onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--surface-hover)'; e.currentTarget.style.borderColor = 'var(--line)'; }}
      onMouseLeave={(e) => { e.currentTarget.style.background = 'var(--surface-2)'; e.currentTarget.style.borderColor = 'transparent'; }}
      onClick={props.onResume}
    >
      {/* 缩略（有海报就显示，没有就首字） */}
      <div
        className="shrink-0 overflow-hidden rounded-lg"
        style={{ width: 40, height: 56, background: 'var(--surface)', border: '1px solid var(--line)' }}
      >
        {h.poster ? (
          <img src={h.poster} alt="" className="h-full w-full object-cover"
            onError={(e) => { (e.currentTarget as HTMLImageElement).style.display = 'none'; }} />
        ) : (
          <div className="grid h-full w-full place-items-center text-[15px] font-semibold" style={{ color: 'var(--ink-mute)' }}>
            {h.title.slice(0, 1)}
          </div>
        )}
      </div>

      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <div className="min-w-0 flex-1 truncate text-[13px] font-medium" style={{ color: 'var(--ink)' }} title={h.title}>
            {h.title}
          </div>
          <span
            className="shrink-0 rounded px-1.5 py-0.5 text-[10px]"
            style={{ background: 'var(--bg)', color: 'var(--ink-soft)' }}
          >
            {SOURCE_LABEL[h.sourceType] ?? h.sourceType}
          </span>
        </div>
        {/* 蓝色细进度条 */}
        <div className="mt-1.5 h-[3px] w-full overflow-hidden rounded-full" style={{ background: 'var(--line)' }}>
          <div className="h-full rounded-full" style={{ width: `${pct}%`, background: 'var(--accent)' }} />
        </div>
        <div className="mt-1 flex items-center gap-2 text-[11px] tabular-nums" style={{ color: 'var(--ink-mute)' }}>
          <span>已看 {formatClock(h.currentTime)} / {formatClock(h.duration)}</span>
          <span style={{ opacity: 0.5 }}>·</span>
          <span>{formatWatchedAt(h.updatedAt)}</span>
        </div>
      </div>

      <button
        data-role="remove-history"
        title="删除此条"
        className="grid h-7 w-7 shrink-0 place-items-center rounded-full opacity-0 transition-opacity group-hover:opacity-100"
        style={{ color: 'var(--ink-mute)' }}
        onClick={props.onRemove}
      >
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
          <path d="M6 6l12 12M18 6L6 18" />
        </svg>
      </button>
    </div>
  );
}

/** 收藏卡片 */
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
      className="group cursor-pointer"
      onClick={props.onOpen}
    >
      <div
        className="relative overflow-hidden rounded-xl transition-transform duration-200 group-hover:-translate-y-0.5"
        style={{ aspectRatio: '2 / 3', background: 'var(--surface-2)', border: '1px solid var(--line)' }}
      >
        {f.poster && !broken ? (
          <img src={f.poster} alt={f.title} className="h-full w-full object-cover" loading="lazy"
            onError={() => setBroken(true)} />
        ) : (
          <div className="grid h-full w-full place-items-center"
            style={{ background: 'linear-gradient(150deg, var(--surface-2), var(--surface-hover))' }}>
            <span className="text-[24px] font-semibold" style={{ color: 'var(--ink-mute)' }}>{f.title.slice(0, 1)}</span>
          </div>
        )}
        {f.score > 0 ? (
          <span className="absolute right-1.5 top-1.5 rounded-md px-1.5 py-0.5 text-[11px] font-semibold tabular-nums"
            style={{ background: 'rgba(15,23,42,.72)', color: '#fbbf24' }}>{f.score.toFixed(1)}</span>
        ) : null}
        <button
          data-role="unfav"
          title="取消收藏"
          className="absolute left-1.5 top-1.5 grid h-7 w-7 place-items-center rounded-full opacity-0 transition-opacity group-hover:opacity-100"
          style={{ background: 'rgba(15,23,42,.55)' }}
          onClick={props.onUnfav}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="#f43f5e" stroke="#f43f5e" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.6l-1-1a5.5 5.5 0 0 0-7.8 7.8l1 1L12 21l7.8-7.6 1-1a5.5 5.5 0 0 0 0-7.8z" />
          </svg>
        </button>
      </div>
      <div className="mt-1.5 truncate text-[12.5px] font-medium" style={{ color: 'var(--ink)' }} title={f.title}>{f.title}</div>
      <div className="flex items-center gap-1 text-[11px]" style={{ color: 'var(--ink-mute)' }}>
        <span className="truncate">{f.year || ' '}</span>
        <span className="flex-1" />
        <button
          className="shrink-0 rounded px-1 py-0.5 text-[10.5px] opacity-0 transition-opacity group-hover:opacity-100"
          style={{ background: 'var(--surface-2)', color: 'var(--accent)' }}
          onClick={(e) => { e.stopPropagation(); props.onFind(); }}
        >
          网盘找
        </button>
      </div>
    </div>
  );
}
