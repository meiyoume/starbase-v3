import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import type { ShareBrowsePage } from '../../shared/ipc-contract';
import { isRealDeadShare } from '../../shared/discover';
import { formatErrorMessage } from '../../shared/format-error';
import { bridge } from './bridge';
import { useStore } from '../store/create-store';
import { shareBrowserActions, shareBrowserStore } from '../store/share-browser-store';
import { libraryActions } from '../store/library-store';
import { uiActions } from '../store/ui-store';
import type { PlayOrigin } from '../store/playback-store';

export interface ShareBrowserModalProps {
  readonly onPlayEpisode: (opts: {
    readonly page: ShareBrowsePage;
    readonly index: number;
    readonly mediaTitle: string;
    readonly origin: PlayOrigin;
  }) => void;
}

function fmtSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes >= 1024 ** 3) return `${(bytes / (1024 ** 3)).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${Math.round(bytes / (1024 ** 2))} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

/**
 * **夸克分享选集 / 文件夹浏览弹窗**（v4.4.0，对齐安卓版搜片选集体验）。
 *
 * 解决痛点：
 *  1. 搜出多集/多文件夹剧集（如《凡人修仙传》根目录含 `001-176` 子文件夹与 `177~205` 正片）时，
 *     不再盲目直播第 177 集，而是完整展示文件夹与集数列表；
 *  2. 点击文件夹按需懒加载（5 分钟热缓存），面包屑一键回上级，超过 10 条自带即时筛选框；
 *  3. 遇到失效源绝不后台静默乱切线路，明确提示并提供手动「换下一条源」与「关闭/Esc 立即取消」。
 */
export const ShareBrowserModal = memo(function ShareBrowserModal(props: ShareBrowserModalProps): JSX.Element | null {
  const { onPlayEpisode } = props;
  const open = useStore(shareBrowserStore, (s) => s.open);
  const loading = useStore(shareBrowserStore, (s) => s.loading);
  const error = useStore(shareBrowserStore, (s) => s.error);
  const title = useStore(shareBrowserStore, (s) => s.title);
  const mediaTitle = useStore(shareBrowserStore, (s) => s.mediaTitle);
  const origin = useStore(shareBrowserStore, (s) => s.origin);
  const rawText = useStore(shareBrowserStore, (s) => s.rawText);
  const page = useStore(shareBrowserStore, (s) => s.page);
  const candidates = useStore(shareBrowserStore, (s) => s.candidates);
  const candidateIndex = useStore(shareBrowserStore, (s) => s.candidateIndex);

  const [filter, setFilter] = useState('');

  useEffect(() => {
    setFilter('');
  }, [page?.pdirFid, page?.shareId, open]);

  /** 声明模态锁（避免 Airspace 盖住弹窗、避免 Esc 误关播放） */
  useEffect(() => {
    if (!open) return;
    void bridge().invoke('stage:setModalOpen', true).catch(() => { /* */ });
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        shareBrowserActions.close();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      void bridge().invoke('stage:setModalOpen', false).catch(() => { /* */ });
    };
  }, [open]);

  const browseDir = useCallback(async (opts: {
    readonly pdirFid: string;
    readonly folderName?: string;
    readonly crumbs?: readonly { readonly fid: string; readonly name: string }[];
    readonly noAutoUnwrap?: boolean;
    readonly force?: boolean;
  }) => {
    const cur = shareBrowserStore.getState();
    const p = cur.page;
    const seq = shareBrowserActions.beginDirLoad();
    try {
      const r = await bridge().invoke('quark:browseShare', p ? {
        shareId: p.shareId,
        passcode: p.passcode,
        stoken: p.stoken,
        pdirFid: opts.pdirFid,
        ...(opts.folderName ? { folderName: opts.folderName } : {}),
        ...(opts.crumbs ? { crumbs: opts.crumbs } : { crumbs: p.crumbs }),
        ...(opts.noAutoUnwrap ? { noAutoUnwrap: true } : {}),
        ...(opts.force ? { force: true } : {}),
      } : {
        rawText: cur.rawText,
        ...(opts.force ? { force: true } : {}),
      });
      if (!shareBrowserActions.isCurrent(seq)) return;
      if (!r.ok) {
        shareBrowserActions.setError(seq, r.error.message);
        return;
      }
      shareBrowserActions.setPage(seq, r.data);
    } catch (e) {
      if (!shareBrowserActions.isCurrent(seq)) return;
      shareBrowserActions.setError(seq, formatErrorMessage(e));
    }
  }, []);

  /** 手动切下一条候选源（仅在用户主动点击时触发） */
  const openNextCandidate = useCallback(async () => {
    const cur = shareBrowserStore.getState();
    if (!cur.candidates.length) return;
    const nextIdx = cur.candidateIndex + 1;
    if (nextIdx >= cur.candidates.length) {
      uiActions.pushToast('已经是最后一条候选源了', 'info');
      return;
    }
    const cand = cur.candidates[nextIdx]!;
    const raw = cand.password ? `${cand.url} 提取码：${cand.password}` : cand.url;
    const seq = shareBrowserActions.openShare({
      rawText: raw,
      title: cand.title,
      mediaTitle: cur.mediaTitle,
      origin: cur.origin,
      candidates: cur.candidates,
      candidateIndex: nextIdx,
      knownDead: cur.knownDead,
    });
    try {
      const r = await bridge().invoke('quark:browseShare', { rawText: raw });
      if (!shareBrowserActions.isCurrent(seq)) return;
      if (!r.ok) {
        if (isRealDeadShare(r.error)) libraryActions.markPanDead([cand.shareId]);
        shareBrowserActions.setError(seq, r.error.message);
        return;
      }
      if (!r.data.folders.length && !r.data.videos.length) {
        libraryActions.markPanDead([cand.shareId]);
        shareBrowserActions.setError(seq, '这条分享里没有可播放的视频');
        return;
      }
      shareBrowserActions.setPage(seq, r.data);
    } catch (e) {
      if (!shareBrowserActions.isCurrent(seq)) return;
      shareBrowserActions.setError(seq, formatErrorMessage(e));
    }
  }, []);

  const crumbs = page?.crumbs ?? [];
  const canGoUp = crumbs.length > 1;
  const hasNextCandidate = candidates.length > 1 && candidateIndex + 1 < candidates.length;

  const goBackOrClose = useCallback(() => {
    if (page && page.crumbs.length > 1) {
      const parent = page.crumbs[page.crumbs.length - 2]!;
      const nextCrumbs = page.crumbs.slice(0, -1);
      void browseDir({ pdirFid: parent.fid, crumbs: nextCrumbs, noAutoUnwrap: true });
      return;
    }
    shareBrowserActions.close();
  }, [page, browseDir]);

  const kw = filter.trim().toLowerCase();
  const shownFolders = useMemo(() => {
    const list = page?.folders ?? [];
    if (!kw) return list;
    return list.filter((f) => f.name.toLowerCase().includes(kw));
  }, [page?.folders, kw]);

  const shownVideos = useMemo(() => {
    const list = page?.videos ?? [];
    const indexed = list.map((v, idx) => ({ v, idx }));
    if (!kw) return indexed;
    return indexed.filter(({ v }) => v.name.toLowerCase().includes(kw));
  }, [page?.videos, kw]);

  if (!open) return null;

  const headerTitle = (title || page?.shareTitle || '夸克分享').trim();
  const folderCount = page?.folders.length ?? 0;
  const videoCount = page?.videos.length ?? 0;
  const metaParts: string[] = [];
  if (page?.author) metaParts.push(page.author);
  if (page) {
    if (folderCount > 0) metaParts.push(`${folderCount} 个文件夹`);
    metaParts.push(`${videoCount} 集`);
  }
  const showFilter = !!page && (folderCount + videoCount > 10);

  return (
    <div
      data-role="share-browser-modal"
      className="fixed inset-0 z-[60] flex items-center justify-center p-4"
      style={{ background: 'rgba(6, 8, 14, 0.56)', backdropFilter: 'blur(3px)' }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) shareBrowserActions.close();
      }}
    >
      <div
        className="flex max-h-[82vh] w-full max-w-[560px] flex-col overflow-hidden rounded-2xl shadow-2xl"
        style={{ background: 'var(--surface)', border: '1px solid var(--line)', color: 'var(--ink)' }}
      >
        {/* 头部：对齐安卓版「← 返回上级 · 标题/副标题 · × 关闭」 */}
        <div
          className="flex shrink-0 items-start gap-2.5 px-4 pb-3 pt-4"
          style={{ borderBottom: '1px solid var(--line)' }}
        >
          <button
            type="button"
            data-role="share-browser-back"
            className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition-colors"
            style={{ background: 'var(--surface-2)', color: 'var(--ink)' }}
            title={canGoUp ? '返回上一级文件夹' : '关闭'}
            onClick={goBackOrClose}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none"
              stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M19 12H5M12 19l-7-7 7-7" />
            </svg>
          </button>

          <div className="min-w-0 flex-1">
            <div
              className="line-clamp-2 text-[15px] font-bold leading-snug"
              style={{ color: 'var(--ink)' }}
              title={headerTitle}
            >
              {headerTitle}
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[12px]" style={{ color: 'var(--ink-mute)' }}>
              {metaParts.length ? (
                <span data-role="share-browser-meta">{metaParts.join(' · ')}</span>
              ) : (
                <span>{loading ? '正在读取分享目录…' : '选择要播放的集数或文件夹'}</span>
              )}
              {loading && page ? (
                <span style={{ color: 'var(--accent)' }}>· 正在打开…</span>
              ) : null}
            </div>
          </div>

          <button
            type="button"
            data-role="share-browser-close"
            className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition-colors"
            style={{ background: 'var(--surface-2)', color: 'var(--ink-soft)' }}
            title="关闭 (Esc)"
            onClick={() => shareBrowserActions.close()}
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none"
              stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </button>
        </div>

        {/* 面包屑路径条（进入子文件夹后显示，一键跳转任意层级） */}
        {crumbs.length > 1 ? (
          <div
            data-role="share-browser-crumbs"
            className="flex shrink-0 flex-wrap items-center gap-1 px-4 py-2 text-[12px]"
            style={{ background: 'var(--surface-2)', borderBottom: '1px solid var(--line)' }}
          >
            {crumbs.map((c, idx) => {
              const last = idx === crumbs.length - 1;
              return (
                <span key={`${c.fid}-${idx}`} className="inline-flex items-center gap-1">
                  {idx > 0 ? <span style={{ color: 'var(--ink-mute)' }}>›</span> : null}
                  <button
                    type="button"
                    disabled={last}
                    className="max-w-[200px] truncate rounded px-1.5 py-0.5 transition-colors"
                    style={{
                      color: last ? 'var(--ink)' : 'var(--accent)',
                      fontWeight: last ? 600 : 500,
                      cursor: last ? 'default' : 'pointer',
                    }}
                    onClick={() => {
                      if (last) return;
                      void browseDir({
                        pdirFid: c.fid,
                        crumbs: crumbs.slice(0, idx + 1),
                        noAutoUnwrap: true,
                      });
                    }}
                  >
                    {c.name}
                  </button>
                </span>
              );
            })}
          </div>
        ) : null}

        {/* 集数/文件名快速筛选框（超过 10 条时显示） */}
        {showFilter ? (
          <div className="shrink-0 px-4 pt-2.5">
            <div
              className="flex items-center gap-2 rounded-xl px-3 py-1.5"
              style={{ background: 'var(--surface-2)', border: '1px solid var(--line)' }}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                strokeWidth="2" strokeLinecap="round" style={{ color: 'var(--ink-mute)' }}>
                <circle cx="11" cy="11" r="7" /><path d="M20 20l-3.5-3.5" />
              </svg>
              <input
                data-role="share-browser-filter"
                className="min-w-0 flex-1 bg-transparent text-[12.5px] outline-none"
                style={{ color: 'var(--ink)' }}
                placeholder="输入集数或关键词快速筛选，如 001、177、4K…"
                value={filter}
                onChange={(e) => setFilter(e.currentTarget.value)}
              />
              {filter ? (
                <button
                  type="button"
                  className="text-[11px]"
                  style={{ color: 'var(--ink-mute)' }}
                  onClick={() => setFilter('')}
                >清空</button>
              ) : null}
            </div>
          </div>
        ) : null}

        {/* 主体列表 */}
        <div className="min-h-[220px] flex-1 overflow-y-auto px-4 py-3">
          {loading && !page ? (
            <div className="flex flex-col items-center justify-center gap-3 py-14 text-center">
              <span className="stage-spinner" />
              <div className="text-[13px] font-medium" style={{ color: 'var(--ink)' }}>
                正在读取夸克分享目录…
              </div>
              <div className="text-[11.5px]" style={{ color: 'var(--ink-mute)' }}>
                只读不转存，马上列出全部文件夹与集数
              </div>
              <button
                type="button"
                data-role="share-browser-cancel"
                className="mt-1 rounded-lg px-3.5 py-1.5 text-[12px]"
                style={{ background: 'var(--surface-2)', color: 'var(--ink-soft)', border: '1px solid var(--line)' }}
                onClick={() => shareBrowserActions.close()}
              >
                取消 (Esc)
              </button>
            </div>
          ) : error && !page ? (
            <div className="flex flex-col items-center justify-center gap-3 py-12 text-center">
              <div className="text-[13.5px] font-semibold" style={{ color: 'var(--ink)' }}>
                这条分享暂时打不开
              </div>
              <div className="max-w-sm text-[12px]" style={{ color: 'var(--ink-mute)' }}>
                {error}
              </div>
              <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
                {rawText ? (
                  <button
                    type="button"
                    data-role="share-browser-retry"
                    className="rounded-lg px-3 py-1.5 text-[12px]"
                    style={{ background: 'var(--surface-2)', color: 'var(--ink)', border: '1px solid var(--line)' }}
                    onClick={() => void browseDir({ pdirFid: '0', force: true })}
                  >重试</button>
                ) : null}
                {hasNextCandidate ? (
                  <button
                    type="button"
                    data-role="share-browser-next-candidate"
                    className="rounded-lg px-3.5 py-1.5 text-[12px] font-medium"
                    style={{ background: 'var(--accent)', color: '#fff' }}
                    onClick={() => void openNextCandidate()}
                  >
                    换下一条源（{candidateIndex + 2}/{candidates.length}）
                  </button>
                ) : null}
                <button
                  type="button"
                  className="rounded-lg px-3 py-1.5 text-[12px]"
                  style={{ background: 'var(--surface-2)', color: 'var(--ink-soft)', border: '1px solid var(--line)' }}
                  onClick={() => shareBrowserActions.close()}
                >关闭</button>
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              {error ? (
                <div
                  className="rounded-xl px-3 py-2 text-[12px]"
                  style={{ background: 'rgba(239,68,68,.1)', color: '#ef4444', border: '1px solid rgba(239,68,68,.25)' }}
                >
                  {error}
                </div>
              ) : null}

              {/* 子文件夹列表（如 001-176） */}
              {shownFolders.map((f) => (
                <button
                  key={f.fid}
                  type="button"
                  data-role="share-browser-folder"
                  data-folder-fid={f.fid}
                  disabled={loading}
                  className="flex w-full items-center gap-3 rounded-xl px-3.5 py-3 text-left transition-colors"
                  style={{
                    background: 'var(--surface-2)',
                    border: '1px solid var(--line)',
                    opacity: loading ? 0.65 : 1,
                  }}
                  onClick={() => void browseDir({ pdirFid: f.fid, folderName: f.name })}
                >
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                    strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"
                    className="shrink-0" style={{ color: 'var(--accent)' }}>
                    <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
                  </svg>
                  <span className="min-w-0 flex-1 truncate text-[13.5px] font-medium" style={{ color: 'var(--ink)' }}>
                    {f.name}
                  </span>
                  <span className="shrink-0 text-[12px]" style={{ color: 'var(--ink-mute)' }}>
                    文件夹 ›
                  </span>
                </button>
              ))}

              {/* 视频文件列表 */}
              {shownVideos.map(({ v, idx }) => (
                <button
                  key={v.fid}
                  type="button"
                  data-role="share-browser-video"
                  data-video-index={idx}
                  disabled={loading}
                  className="flex w-full items-center gap-3 rounded-xl px-3.5 py-3 text-left transition-colors"
                  style={{
                    background: 'var(--surface-2)',
                    border: '1px solid var(--line)',
                    opacity: loading ? 0.65 : 1,
                  }}
                  onClick={() => {
                    if (!page) return;
                    onPlayEpisode({
                      page,
                      index: idx,
                      mediaTitle,
                      origin,
                    });
                  }}
                >
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                    strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"
                    className="shrink-0" style={{ color: 'var(--ink-soft)' }}>
                    <rect x="3" y="5" width="18" height="14" rx="2" />
                    <path d="M3 10h18M8 5l2 5M14 5l2 5" />
                  </svg>
                  <span className="min-w-0 flex-1 truncate text-[13.5px]" style={{ color: 'var(--ink)' }} title={v.name}>
                    {v.name}
                  </span>
                  {v.subtitleName ? (
                    <span
                      className="shrink-0 rounded px-1.5 py-0.5 text-[10.5px]"
                      style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
                    >字幕</span>
                  ) : null}
                  {v.sizeBytes > 0 ? (
                    <span className="shrink-0 text-[12px] tabular-nums" style={{ color: 'var(--ink-mute)' }}>
                      {fmtSize(v.sizeBytes)}
                    </span>
                  ) : null}
                </button>
              ))}

              {!loading && shownFolders.length === 0 && shownVideos.length === 0 ? (
                <div className="flex flex-col items-center gap-2 py-10 text-center text-[12.5px]" style={{ color: 'var(--ink-mute)' }}>
                  <div>{kw ? `没有匹配「${filter}」的文件夹或剧集` : '当前文件夹下没有可播放的视频'}</div>
                  {canGoUp && !kw ? (
                    <button
                      type="button"
                      className="rounded-lg px-3 py-1 text-[12px]"
                      style={{ background: 'var(--surface-2)', color: 'var(--ink)', border: '1px solid var(--line)' }}
                      onClick={goBackOrClose}
                    >返回上一级</button>
                  ) : null}
                </div>
              ) : null}
            </div>
          )}
        </div>

        {/* 底部栏：有其他候选源时提供手动切源入口（不自动静默跳源） */}
        {page && hasNextCandidate ? (
          <div
            className="flex shrink-0 items-center justify-between px-4 py-2.5 text-[11.5px]"
            style={{ background: 'var(--surface-2)', borderTop: '1px solid var(--line)', color: 'var(--ink-mute)' }}
          >
            <span>集数不全或画质不满意？可手动切换下一条分享源</span>
            <button
              type="button"
              data-role="share-browser-switch-source"
              className="shrink-0 rounded-lg px-2.5 py-1 font-medium"
              style={{ background: 'var(--surface)', color: 'var(--accent)', border: '1px solid var(--line)' }}
              onClick={() => void openNextCandidate()}
            >
              换下一条源 ({candidateIndex + 2}/{candidates.length})
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
});
