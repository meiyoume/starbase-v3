import { useEffect } from 'react';
import type { DiscoverSubjectDetail, PanResource, PanSearchResult } from '../../../shared/discover';
import { PanResultList } from '../PanSearch';

export interface DetailDrawerProps {
  readonly detail: DiscoverSubjectDetail;
  readonly src: string;
  readonly loading: boolean;
  readonly favorited: boolean;
  readonly onClose: () => void;
  readonly onToggleFav: () => void;
  readonly onFindInQuark: () => void;
  /** 抽屉内嵌搜盘（详情下方直接列出可播资源） */
  readonly pan: {
    readonly result: PanSearchResult | null;
    readonly loading: boolean;
    readonly error: string;
    readonly onSearch: () => void;
    readonly onPlay: (item: PanResource) => void;
    readonly onBrowse?: (item: PanResource) => void;
    readonly deadIds: readonly string[];
    readonly onSearchMore?: () => void;
    readonly remainingSources?: number;
    readonly searchingMore?: boolean;
    readonly streaming?: boolean;
    readonly onSeeAll?: () => void;
    readonly cleanKw?: string;
    readonly opened?: boolean;
    readonly onOpenChange?: (v: boolean) => void;
  };
  readonly onAskPaste: () => void;
}

/**
 * **浮动圆角详情抽屉**。
 *
 * `.drawer` 的 `top` 严格落在顶栏下方（避开 Windows 右上角窗口按钮）。
 * 所有数据均经 `props` 传入，绝不直接引用父组件内部 state。
 */
export function DetailDrawer(props: DetailDrawerProps): JSX.Element {
  const d = props.detail;
  const panOpened = props.pan.opened ?? false;
  const setPanOpened = props.pan.onOpenChange ?? ((): void => { /* 未受控时降级 */ });

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault();
        props.onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [props.onClose]);

  return (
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

            {/* 夸克片源卡列表 */}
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
                    onBrowse={props.pan.onBrowse}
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

            {/* 2 列元信息表 */}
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
