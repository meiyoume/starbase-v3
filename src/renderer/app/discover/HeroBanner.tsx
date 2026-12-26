import type { DiscoverItem } from '../../../shared/discover';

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

export interface HeroBannerProps {
  readonly list: readonly DiscoverItem[];
  readonly idx: number;
  readonly paused: boolean;
  readonly posterOf: (it: DiscoverItem) => string;
  readonly onIdx: (i: number) => void;
  readonly onPause: (p: boolean) => void;
  readonly onPlayPan: (it: DiscoverItem) => void;
  readonly onDetail: (it: DiscoverItem) => void;
  readonly onToggleFav: (it: DiscoverItem, ev: React.MouseEvent) => void;
  readonly favorited: (it: DiscoverItem) => boolean;
  readonly rootRef?: { current: HTMLDivElement | null };
}

/**
 * **340px 高的 Hero 轮播**。
 *
 * 数据是当前分类的真实豆瓣热门前 3 部（不造假）。
 */
export function HeroBanner(props: HeroBannerProps): JSX.Element {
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
        background: `linear-gradient(110deg, var(--bg) 28%, color-mix(in srgb, var(--bg) 82%, ${c2}) 100%)`,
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
