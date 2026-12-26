import { memo, useEffect, useState } from 'react';
import { beautifyMediaTitle, type DiscoverItem } from '../../../shared/discover';
import { formatClock as clock, formatWatchedAt, type HistoryEntry } from '../../../shared/library';

export interface ResumeCardProps {
  readonly resume?: { title: string; atSec: number; durationSec: number };
  readonly entry?: HistoryEntry;
  /** 小海报（豆瓣图，走主进程代理后的地址） */
  readonly poster?: string;
  readonly onResume: () => void;
  /** 「×」清掉这条续播记录 */
  readonly onDismiss?: () => void;
}

/**
 * **「继续观看」卡片**（横排布局 `.cw` 结构）。
 *
 * 片名统一经过 `beautifyMediaTitle` 清洗，避免种子名裸露。
 */
export function ResumeCard(props: ResumeCardProps): JSX.Element {
  const raw = props.entry?.title ?? props.resume?.title ?? '';
  const { title, tag4k } = beautifyMediaTitle(raw);
  const atSec = props.entry?.currentTime ?? props.resume?.atSec ?? 0;
  const dur = (props.entry?.duration ?? props.resume?.durationSec ?? 0) || 0;
  const pct = props.entry
    ? Math.min(100, Math.max(0, props.entry.percent))
    : (dur > 0 ? Math.min(100, (atSec / dur) * 100) : 0);
  const when = props.entry ? formatWatchedAt(props.entry.updatedAt) : '';
  const epLabel = props.entry?.episodeLabel?.trim() || '';
  const src = props.entry
    ? (props.entry.sourceType === 'local' ? '本地视频'
      : props.entry.sourceType === 'quark-share' ? '夸克分享'
        : '夸克网盘')
    : '';

  return (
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
          <div style={{ width: '100%', height: '100%', display: 'grid', placeItems: 'center', background: 'linear-gradient(135deg, var(--bg-soft), var(--bg-sunk))', color: 'var(--text-3)' }}>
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
            {epLabel ? (
              <>
                <span className="dot-sep" />
                <span data-role="resume-ep" style={{ color: 'var(--accent)', fontWeight: 600 }}>{epLabel}</span>
              </>
            ) : null}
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
          className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
          style={{
            position: 'absolute', right: 6, top: 6, width: 24, height: 24,
            display: 'grid', placeItems: 'center', borderRadius: '50%',
            background: 'var(--bg-sunk)', color: 'var(--text-3)',
            border: 0, cursor: 'pointer', transition: 'opacity 150ms',
          }}
          onClick={(e) => {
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

export interface PosterCardProps {
  readonly item: DiscoverItem;
  readonly src: string;
  readonly favorited: boolean;
  /** 入场动画延迟（设计稿：前 15 张逐张 30ms） */
  readonly delayMs?: number;
  /**
   * 稳定回调签名（Phase 4 修复）：由卡片内部把 `item` 回传给父级，
   * 避免父级 `.map()` 为每张卡片创建匿名箭头函数而击穿 `React.memo`。
   */
  readonly onSelect: (item: DiscoverItem) => void;
  readonly onToggleFav: (item: DiscoverItem, ev: React.MouseEvent) => void;
  readonly onPlayPan?: (item: DiscoverItem) => void;
}

/**
 * **海报卡**（`memo` + 稳定 item 回调）。
 */
export const PosterCard = memo(function PosterCard(props: PosterCardProps): JSX.Element {
  const { item, src } = props;
  const [broken, setBroken] = useState(false);
  useEffect(() => { setBroken(false); }, [src]);
  const showFallback = !src || broken;

  return (
    <div
      data-subject-id={item.id}
      data-role="poster-card"
      className="pc"
      style={{ animationDelay: `${props.delayMs ?? 0}ms` }}
      onClick={() => props.onSelect(item)}
    >
      <div className="pc-art">
        {/* 海报 img 不加 loading="lazy"（已由 star://poster 本地缓存直出，避免滚动闪白） */}
        {showFallback ? (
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

        {/* 评分徽章：左上 */}
        {item.score > 0 ? (
          <span className="pc-rate">
            <svg width="11" height="11" viewBox="0 0 24 24" fill="var(--gold)">
              <path d="M12 2.5l2.94 5.96 6.56.95-4.75 4.63 1.12 6.54L12 17.5l-5.87 3.08 1.12-6.54L2.5 9.41l6.56-.95z" />
            </svg>
            {item.score.toFixed(1)}
          </span>
        ) : null}

        {/* 收藏心形：右上 */}
        <button
          data-role="fav-toggle"
          data-favorited={props.favorited}
          data-on={props.favorited}
          title={props.favorited ? '取消收藏' : '收藏'}
          className="pc-fav"
          onClick={(ev) => props.onToggleFav(item, ev)}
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
            onClick={(e) => { e.stopPropagation(); props.onPlayPan?.(item); }}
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
