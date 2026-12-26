/**
 * **全屏 HUD「选集 / 切目录」面板**（v4.6.15 影院级统一设计）。
 *
 * 与窗口态右侧选集抽屉完全一致的交互与视觉：
 *  - 支持「网格 / 列表」一键切换（记忆偏好），集数多时一屏看清全部集号；
 *  - 点子文件夹只浏览目录（刷新面包屑与下级文件夹），选定具体集再起播；
 *  - 点击切集行内立即显示转圈并防连点自杀，切换成功自动收起；
 *  - 保留全部 `data-role` 钩子与 `hudTypingFocus(true)` 输入法聚焦逻辑。
 */
import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import type { ShareBrowseContext, ShareBrowsePage, ShareEpisode } from '../../shared/ipc-contract';
import {
  formatEpisodeTile,
  readEpisodeViewMode,
  saveEpisodeViewMode,
  type EpisodeViewMode,
} from './episode-display';

interface HudEpisodeBridge {
  selectEpisode(index: number): Promise<{ ok?: boolean; error?: { message?: string } }>;
  playBrowsedEpisode(index: number): Promise<{ ok?: boolean; error?: { message?: string } }>;
}
const hud = (): HudEpisodeBridge => (window as unknown as { hud: HudEpisodeBridge }).hud;

export interface HudEpisodesMenuProps {
  readonly episodes: readonly ShareEpisode[];
  readonly epIndex: number;
  readonly browse: ShareBrowseContext | null;
  readonly browsePage?: ShareBrowsePage | null;
  readonly onClose: () => void;
  readonly onSwitchDir: (pdirFid: string, crumbs: readonly { readonly fid: string; readonly name: string }[]) => Promise<void>;
  readonly dirVideos: readonly { readonly name: string; readonly fid?: string; readonly subtitleName?: string }[] | null;
  readonly dirLoading: boolean;
  readonly dirError?: string;
}

export function HudEpisodesPanel(props: HudEpisodesMenuProps): JSX.Element {
  const [filter, setFilter] = useState('');
  const [pendingIdx, setPendingIdx] = useState<number | null>(null);
  const [switchErr, setSwitchErr] = useState('');
  const eps = props.browsePage ? props.browsePage.videos : (props.dirVideos ?? props.episodes);
  const [viewMode, setViewMode] = useState<EpisodeViewMode>(() => readEpisodeViewMode(eps.length));
  const listRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      void window.hud.hudTypingFocus(false).catch(() => { /* */ });
    };
  }, []);

  const activeBrowse = props.browsePage ?? props.browse;
  const crumbs = activeBrowse?.crumbs ?? [];
  const folders = activeBrowse?.folders ?? [];
  const browsingOtherDir = props.browsePage !== null && props.browsePage !== undefined
    ? true
    : props.dirVideos !== null;

  const q = filter.trim().toLowerCase();
  const filteredFolders = useMemo(
    () => (q ? folders.filter((f) => f.name.toLowerCase().includes(q)) : folders),
    [folders, q],
  );
  const shown = useMemo(() => {
    const rows = eps.map((e, i) => ({
      name: e.name,
      i,
      hasSub: Boolean('subtitleName' in e && e.subtitleName),
      fmt: formatEpisodeTile(e.name, i),
    }));
    if (!q) return rows;
    return rows.filter(
      (r) => r.name.toLowerCase().includes(q)
        || r.fmt.cleanName.toLowerCase().includes(q)
        || r.fmt.shortBadge.toLowerCase().includes(q)
        || String(r.i + 1).includes(q),
    );
  }, [eps, q]);

  /* 打开面板或切视图时平滑滚到当前集 */
  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>('[data-current="1"]');
    el?.scrollIntoView({ block: 'center' });
  }, [viewMode, browsingOtherDir]);

  /* 切目录时清搜索词与旧错误 */
  useEffect(() => {
    setFilter('');
    setSwitchErr('');
    setPendingIdx(null);
  }, [activeBrowse?.pdirFid]);

  const toggleView = (next: EpisodeViewMode): void => {
    setViewMode(next);
    saveEpisodeViewMode(next);
  };

  const handlePick = (r: { readonly i: number }): void => {
    if (pendingIdx !== null) return;
    if (!browsingOtherDir && r.i === props.epIndex) {
      props.onClose();
      return;
    }
    setPendingIdx(r.i);
    setSwitchErr('');
    const task = browsingOtherDir
      ? (window as unknown as { hud: HudEpisodeBridge }).hud.playBrowsedEpisode(r.i)
      : hud().selectEpisode(r.i);
    void Promise.resolve(task)
      .then((res) => {
        if (!mountedRef.current) return;
        setPendingIdx(null);
        if (res && res.ok === false) {
          setSwitchErr(res.error?.message || '切集失败，请重试');
          return;
        }
        props.onClose();
      })
      .catch((e: unknown) => {
        if (!mountedRef.current) return;
        setPendingIdx(null);
        setSwitchErr(e instanceof Error ? e.message : '切集失败，请重试');
      });
  };

  const countText = browsingOtherDir
    ? `${folders.length > 0 ? `${folders.length} 目录 · ` : ''}共 ${eps.length} 集`
    : `第 ${props.epIndex + 1} / ${Math.max(1, props.episodes.length)} 集`;

  return (
    <div data-role="hud-episodes-panel" className="ep-panel">
      {/* 顶栏：标题 + 集数进度 + 网格/列表切换 + 收起 */}
      <div className="ep-head">
        <div className="ep-head__title">
          <span>选集</span>
          <span className="ep-head__meta">{countText}</span>
        </div>
        <div className="ep-seg" role="group" aria-label="选集视图">
          <button
            type="button"
            className="ep-seg__btn"
            data-role="hud-episodes-view-grid"
            data-on={viewMode === 'grid'}
            onClick={() => toggleView('grid')}
            title="网格视图"
          >网格</button>
          <button
            type="button"
            className="ep-seg__btn"
            data-role="hud-episodes-view-list"
            data-on={viewMode === 'list'}
            onClick={() => toggleView('list')}
            title="列表视图"
          >列表</button>
        </div>
        <button
          type="button"
          className="ep-close-btn"
          data-role="hud-episodes-close"
          onClick={props.onClose}
          title="收起选集"
        >✕</button>
      </div>

      {/* 面包屑路径 */}
      {crumbs.length > 1 ? (
        <div data-role="hud-episodes-crumbs" className="ep-crumbs">
          {crumbs.map((c, i) => {
            const active = i === crumbs.length - 1;
            return (
              <span key={`${c.fid}-${i}`} className="ep-crumb-wrap">
                {i > 0 ? <span className="ep-crumb-sep">›</span> : null}
                <button
                  type="button"
                  className="ep-crumb"
                  data-on={active}
                  data-role="hud-episodes-crumb"
                  disabled={active || props.dirLoading}
                  onClick={() => { void props.onSwitchDir(c.fid, crumbs.slice(0, i + 1)); }}
                  title={c.name}
                >{c.name}</button>
              </span>
            );
          })}
        </div>
      ) : null}

      {/* 搜索输入框：在 WS_EX_NOACTIVATE 全屏 HUD 下需 onPointerDown 提前解锁可聚焦，卸载归还焦点态 */}
      <div className="ep-search-wrap">
        <input
          className="ep-search"
          data-role="hud-episodes-filter"
          placeholder="筛选集数或文件夹，如 001 / 177…"
          value={filter}
          onPointerDown={(e) => {
            const el = e.currentTarget;
            void window.hud.hudTypingFocus(true).then(() => {
              requestAnimationFrame(() => { try { el.focus(); } catch { /* */ } });
            }).catch(() => { /* */ });
          }}
          onFocus={() => { void window.hud.hudTypingFocus(true).catch(() => { /* */ }); }}
          onBlur={() => { void window.hud.hudTypingFocus(false).catch(() => { /* */ }); }}
          onChange={(e) => setFilter(e.target.value)}
        />
        {filter ? (
          <button
            type="button"
            className="ep-search-clear"
            onClick={() => setFilter('')}
            title="清空筛选"
          >✕</button>
        ) : null}
      </div>

      {props.dirError || switchErr ? (
        <div className="ep-err">{props.dirError || switchErr}</div>
      ) : null}

      {/* 内容滚动区：子文件夹 + 集数（网格或列表） */}
      <div ref={listRef} data-role="hud-episodes-list" className="ep-scroll">
        {props.dirLoading ? (
          <div className="ep-empty">
            <span className="ep-spin" aria-hidden />
            <span>正在读取目录…</span>
          </div>
        ) : (
          <>
            {filteredFolders.length > 0 ? (
              <div data-role="hud-episodes-folders" className="ep-folders">
                {filteredFolders.map((f) => (
                  <button
                    key={f.fid}
                    type="button"
                    className="ep-folder-card"
                    data-role="hud-episodes-folder"
                    disabled={props.dirLoading || pendingIdx !== null}
                    onClick={() => { void props.onSwitchDir(f.fid, [...crumbs, { fid: f.fid, name: f.name }]); }}
                    title={`打开文件夹：${f.name}`}
                  >
                    <span className="ep-folder-ic" aria-hidden>📁</span>
                    <span className="ep-folder-name">{f.name}</span>
                    <span className="ep-folder-go">进入 ›</span>
                  </button>
                ))}
              </div>
            ) : null}

            {shown.length === 0 ? (
              filteredFolders.length === 0 ? (
                <div className="ep-empty">没有匹配的集数</div>
              ) : null
            ) : viewMode === 'grid' ? (
              <div className="ep-grid">
                {shown.map((r) => {
                  const isCurrent = !browsingOtherDir && r.i === props.epIndex;
                  const isPending = pendingIdx === r.i;
                  return (
                    <button
                      key={`${r.i}-${r.name}`}
                      type="button"
                      className="ep-tile"
                      data-role="hud-episode-row"
                      data-current={isCurrent ? '1' : '0'}
                      data-on={isCurrent}
                      data-pending={isPending ? '1' : '0'}
                      disabled={pendingIdx !== null && !isPending}
                      onClick={() => handlePick(r)}
                      title={r.name}
                    >
                      {isPending ? (
                        <span className="ep-spin" aria-hidden />
                      ) : (
                        <>
                          <span className="ep-tile__num">{r.fmt.shortBadge}</span>
                          {isCurrent ? (
                            <span className="ep-eq" aria-hidden><i /><i /><i /></span>
                          ) : r.fmt.miniTag ? (
                            <span className="ep-tile__tag">{r.fmt.miniTag}</span>
                          ) : null}
                        </>
                      )}
                      {r.hasSub && !isPending ? <span className="ep-sub-dot" title="含外挂字幕" /> : null}
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className="ep-list">
                {shown.map((r) => {
                  const isCurrent = !browsingOtherDir && r.i === props.epIndex;
                  const isPending = pendingIdx === r.i;
                  return (
                    <button
                      key={`${r.i}-${r.name}`}
                      type="button"
                      className="ep-row"
                      data-role="hud-episode-row"
                      data-current={isCurrent ? '1' : '0'}
                      data-on={isCurrent}
                      data-pending={isPending ? '1' : '0'}
                      disabled={pendingIdx !== null && !isPending}
                      onClick={() => handlePick(r)}
                      title={r.name}
                    >
                      <span className="ep-row__idx">
                        {isPending ? <span className="ep-spin" aria-hidden /> : r.fmt.shortBadge}
                      </span>
                      <span className="ep-row__name">{r.fmt.cleanName}</span>
                      {r.hasSub ? <span className="ep-row__tag">字幕</span> : null}
                      {isCurrent && !isPending ? (
                        <span className="ep-eq" aria-hidden><i /><i /><i /></span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
