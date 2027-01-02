import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { JSX } from 'react';
import type { DiscoverItem } from '../../shared/discover';
import { bridge } from './bridge';
import { posterSrc } from './poster-src';

/* ============================================================
   图标
   ============================================================ */
const S = {
  width: 17,
  height: 17,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.8,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
};

function IcSearch(): JSX.Element {
  return (
    <svg {...S}>
      <circle cx="11" cy="11" r="7.5" />
      <path d="m20.5 20.5-4.2-4.2" />
    </svg>
  );
}
function IcLink(): JSX.Element {
  return (
    <svg {...S}>
      <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
      <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
    </svg>
  );
}
function IcX(): JSX.Element {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="2.2" strokeLinecap="round">
      <path d="M18 6 6 18M6 6l12 12" />
    </svg>
  );
}
function IcPlay(): JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
      <path d="M7 4.5v15a1 1 0 0 0 1.5.86l12.5-7.5a1 1 0 0 0 0-1.72L8.5 3.64A1 1 0 0 0 7 4.5Z" />
    </svg>
  );
}
function IcStar(): JSX.Element {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="#f5a524">
      <path d="M12 2.5l2.94 5.96 6.56.95-4.75 4.63 1.12 6.54L12 17.5l-5.87 3.08 1.12-6.54L2.5 9.41l6.56-.95z" />
    </svg>
  );
}
function IcSparkle(): JSX.Element {
  return (
    <svg {...S}>
      <path d="M12 3c.6 4.2 3 6.6 7.2 7.2-4.2.6-6.6 3-7.2 7.2-.6-4.2-3-6.6-7.2-7.2C9 9.6 11.4 7.2 12 3Z" />
    </svg>
  );
}

export interface CmdBarProps {
  readonly value: string;
  readonly onChange: (v: string) => void;
  /** 回车（链接直接开播 / 关键词去发现页搜） */
  readonly onSubmit: (text: string) => void;
  /** 点豆瓣结果 → 去发现页看详情 */
  readonly onSearch: (query: string) => void;
  /** 点「一键直搜夸克片源」 */
  readonly onPanDirect: (query: string) => void;
  readonly inputRef?: { current: HTMLInputElement | null };
}

/** 最近搜索（localStorage，最多 6 条） */
const RECENT_KEY = 'starbase.recentSearch';
function readRecent(): string[] {
  try {
    const raw = window.localStorage.getItem(RECENT_KEY);
    const arr = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string').slice(0, 6) : [];
  } catch { return []; }
}
function pushRecent(q: string): void {
  const v = q.trim();
  if (!v || /^https?:\/\//i.test(v)) return;
  try {
    const next = [v, ...readRecent().filter((x) => x !== v)].slice(0, 6);
    window.localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch { /* 隐私模式写不进就算了 */ }
}

const QUARK_SHARE_RE = /pan\.quark\.cn\/s\//;

/**
 * **顶栏命令搜索栏**（v3.4.0）。
 *
 * 三种输入：
 *  ① 夸克分享链接（或任意 http 链接）→ 回车直接开播，并弹出「检测到分享链接」卡；
 *  ② 关键词 → 防抖 380ms 打豆瓣搜索，浮层里给「豆瓣结果 / 一键直搜夸克片源」；
 *  ③ 空输入聚焦 → 最近搜索标签 + 快速操作。
 *
 * 快捷键：`Ctrl+K` 聚焦（App 里注册）、`Esc` 清空并失焦。
 */
export const CmdBar = memo(function CmdBar(props: CmdBarProps): JSX.Element {
  const localRef = useRef<HTMLInputElement | null>(null);
  const ref = props.inputRef ?? localRef;
  const [focus, setFocus] = useState(false);
  const [hits, setHits] = useState<readonly DiscoverItem[]>([]);
  const [loading, setLoading] = useState(false);
  /** **默认不选中任何联想项**（v4.0.0）：用户打的字必须原样提交，只有按 ↑↓ 才算"选了一条" */
  const [hl, setHl] = useState(-1);
  const [pasteHint, setPasteHint] = useState('');
  const [recent, setRecent] = useState<string[]>(() => readRecent());
  const timer = useRef<number | null>(null);
  /**
   * **联想结果内存缓存**（v3.7.0）：同词重复输入不再打豆瓣。
   *
   * 豆瓣 `subject_suggest` 对高频打字很敏感（真机实测：连打几个字就被限流返回空）。
   * 缓存 2 分钟足够覆盖"删除又输回来"这类来回操作。
   */
  const hitsCache = useRef(new Map<string, { at: number; data: readonly DiscoverItem[] }>());
  /**
   * **在飞请求的取消令牌**（v3.7.0）：过期请求的结果不许覆盖新结果。
   */
  const reqSeq = useRef(0);

  const q = props.value.trim();
  const quarkLink = QUARK_SHARE_RE.test(q);
  /* v5.2.0：含中文前缀的夸克分享文案也算链接，避免误打豆瓣搜索 */
  const isLink = /^https?:\/\//i.test(q) || quarkLink;
  const blurTimerRef = useRef<number | null>(null);
  useEffect(() => () => {
    if (blurTimerRef.current !== null) window.clearTimeout(blurTimerRef.current);
  }, []);

  /**
   * 关键词 → 豆瓣联想。
   *
   * **防抖 550ms**（v3.7.0，原来 380ms）：380ms 内每敲一个字就打一次豆瓣，
   * 打字快的人一次输入能打 4~6 次请求，很容易触发风控返回空列表 ——
   * 用户看到的就是"搜索有时搜不出来"。550ms 让一次连续输入只打 1 次。
   *
   * 另外：
   *  · 命中内存缓存 → 直接出结果，不打外网；
   *  · 序号令牌保证过期响应不覆盖新结果（否则会出现"删了字结果还在"）。
   */
  useEffect(() => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    if (!q || isLink || q.length < 1) { setHits([]); setLoading(false); return undefined; }

    const cached = hitsCache.current.get(q);
    if (cached && Date.now() - cached.at < 120_000) {
      setHits(cached.data);
      setLoading(false);
      return undefined;
    }

    setLoading(true);
    const mySeq = ++reqSeq.current;
    timer.current = window.setTimeout(() => {
      bridge().invoke('discover:search', q)
        .then((r) => {
          if (mySeq !== reqSeq.current) return;
          const data = r.ok ? r.data.slice(0, 5) : [];
          hitsCache.current.set(q, { at: Date.now(), data });
          setHits(data);
        })
        .catch(() => { if (mySeq === reqSeq.current) setHits([]); })
        .finally(() => { if (mySeq === reqSeq.current) setLoading(false); });
    }, 550);
    return () => { if (timer.current !== null) window.clearTimeout(timer.current); };
  }, [q, isLink]);

  const submit = useCallback((text: string) => {
    const v = text.trim();
    if (!v) return;
    pushRecent(v);
    setRecent(readRecent());
    props.onSubmit(v);
    /** **提交后清空输入**（v4.0.0）：上次的词不该挂在那儿，下次 Ctrl+K 应该是干净的 */
    props.onChange('');
    setPasteHint('');
    setFocus(false);
    ref.current?.blur();
  }, [props, ref]);

  const pickRecent = useCallback((v: string) => {
    submit(v);
  }, [submit]);

  /**
   * **从剪贴板直接开播**（v4.0.0）。
   *
   * 原来这里是个假按钮：点一下 `submit('打开网盘')` 把「打开网盘」当关键词搜去了。
   * 现在真的读剪贴板：有夸克分享链接 → 填进输入框立刻开播；
   * 没有 → 聚焦输入框并提示按 Ctrl+V（浏览器剪贴板权限被拒也走这条路）。
   */
  const pasteFromClipboard = useCallback((): void => {
    void (async () => {
      let text = '';
      try { text = await navigator.clipboard.readText(); } catch { text = ''; }
      const m = text.match(/https?:\/\/pan\.quark\.cn\/s\/[^\s"'，。<>()【】]+/);
      if (m) {
        const pwdM = text.match(/(?:提取码|提取碼|密码|密碼|访问码|口令)\s*[:：=]?\s*([0-9a-zA-Z]{4})(?![0-9a-zA-Z])/);
        const payload = pwdM ? `${m[0]} 提取码：${pwdM[1]}` : m[0];
        props.onChange(payload);
        setPasteHint('');
        setFocus(false);
        window.setTimeout(() => submit(payload), 0);
        return;
      }
      setPasteHint('剪贴板里没有夸克分享链接 · 按 Ctrl+V 粘贴到输入框');
      ref.current?.focus();
    })();
  }, [props, ref, submit]);

  const showPop = focus && (isLink || q.length > 0 || true);

  const rows = useMemo(() => hits, [hits]);

  return (
    <div className="cmd app-no-drag" data-focus={focus} data-role="cmd-bar">
      <div className="cmd-box">
        {isLink ? <IcLink /> : <IcSearch />}
        <input
          ref={ref}
          data-role="command-bar"
          placeholder="粘贴夸克分享链接回车开播，或搜索影片…"
          value={props.value}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => { props.onChange(e.target.value); setHl(-1); setPasteHint(''); }}
          onFocus={() => {
            if (blurTimerRef.current !== null) { window.clearTimeout(blurTimerRef.current); blurTimerRef.current = null; }
            setFocus(true);
          }}
          onBlur={() => {
            if (blurTimerRef.current !== null) window.clearTimeout(blurTimerRef.current);
            blurTimerRef.current = window.setTimeout(() => { blurTimerRef.current = null; setFocus(false); }, 140);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
              /** **只有明确选了联想项才用联想项**，否则一律提交用户自己打的字 */
              if (rows.length > 0 && hl >= 0 && hl < rows.length && !isLink) {
                const hit = rows[hl];
                if (hit) { props.onSearch(hit.title); props.onChange(''); setFocus(false); e.currentTarget.blur(); return; }
              }
              submit(props.value);
              return;
            }
            if (e.key === 'Escape') { props.onChange(''); setFocus(false); e.currentTarget.blur(); return; }
            if (e.key === 'ArrowDown' && rows.length) {
              e.preventDefault(); setHl((i) => Math.min(rows.length - 1, i + 1));
            }
            if (e.key === 'ArrowUp' && rows.length) {
              e.preventDefault(); setHl((i) => Math.max(-1, i - 1));
            }
          }}
          onPaste={(e) => {
            const t = e.clipboardData.getData('text');
            if (QUARK_SHARE_RE.test(t)) {
              e.preventDefault();
              props.onChange(t);
              /** 粘贴即开播：用户粘链接的意图就是播放，不需要再按一次回车 */
              window.setTimeout(() => submit(t), 0);
            }
          }}
        />
        {props.value ? (
          <button
            type="button"
            className="icon-btn sm"
            style={{ width: 24, height: 24, color: 'var(--text-3)' }}
            title="清空"
            onClick={() => { props.onChange(''); ref.current?.focus(); }}
          >
            <IcX />
          </button>
        ) : (
          <span className="kbd">Ctrl K</span>
        )}
      </div>

      <div className="cmd-pop" data-role="cmd-pop">
        {/* ① 检测到夸克分享链接 */}
        {quarkLink ? (
          <button type="button" className="link-card" data-role="link-detected" onMouseDown={(e) => e.preventDefault()} onClick={() => submit(props.value)}>
            <span className="pi-ic" style={{ width: 34, height: 34, borderRadius: 10, display: 'grid', placeItems: 'center' }}>
              <IcPlay />
            </span>
            <span style={{ minWidth: 0, flex: 1, textAlign: 'left' }}>
              <span className="pi-t" style={{ display: 'block' }}>检测到夸克分享链接</span>
              <span className="pi-s" style={{ display: 'block' }}>回车立即播放 · 多集自动列出选集</span>
            </span>
            <span className="go"><IcPlay /></span>
          </button>
        ) : null}

        {/* ② 空输入：最近搜索 + 快速操作 */}
        {!q && !isLink ? (
          <>
            {recent.length > 0 ? (
              <>
                <div className="pop-label">最近搜索</div>
                <div className="chips">
                  {recent.map((r) => (
                    <button key={r} type="button" className="chip" data-role="recent-chip" onMouseDown={(e) => e.preventDefault()} onClick={() => pickRecent(r)}>
                      {r}
                    </button>
                  ))}
                </div>
              </>
            ) : null}
            <div className="pop-label">快速操作</div>
            <button type="button" className="pop-item" onMouseDown={(e) => e.preventDefault()}
              onClick={() => { props.onSearch(''); props.onChange(''); setFocus(false); }}>
              <span className="pi-ic"><IcSparkle /></span>
              <span style={{ minWidth: 0 }}>
                <span className="pi-t" style={{ display: 'block' }}>打开发现大厅</span>
                <span className="pi-s" style={{ display: 'block' }}>豆瓣热门 · 海报墙</span>
              </span>
            </button>
            <button type="button" className="pop-item" data-role="paste-clipboard" onMouseDown={(e) => e.preventDefault()} onClick={pasteFromClipboard}>
              <span className="pi-ic"><IcLink /></span>
              <span style={{ minWidth: 0 }}>
                <span className="pi-t" style={{ display: 'block' }}>粘贴夸克分享链接</span>
                <span className="pi-s" style={{ display: 'block' }}>读取剪贴板 · 有链接直接开播</span>
              </span>
            </button>
            {pasteHint ? (
              <div className="pop-label" data-role="paste-hint">{pasteHint}</div>
            ) : null}
          </>
        ) : null}

        {/* ③ 关键词：豆瓣结果 + 一键直搜 */}
        {q && !isLink ? (
          <>
            {loading ? <div className="pop-label">正在豆瓣搜索…</div> : null}
            {rows.length > 0 ? (
              <>
                <div className="pop-label">豆瓣结果</div>
                {rows.map((r, i) => (
                  <button
                    key={r.id}
                    type="button"
                    className="pop-item"
                    data-hl={i === hl}
                    data-role="cmd-hit"
                    onMouseEnter={() => setHl(i)}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => { props.onSearch(r.title); props.onChange(''); setFocus(false); }}
                  >
                    <span className="pi-ic" style={{ width: 30, height: 44, borderRadius: 6, padding: 0, overflow: 'hidden' }}>
                      {r.poster ? (
                        <img src={posterSrc(r.poster)} alt="" loading="lazy" decoding="async" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                      ) : null}
                    </span>
                    <span style={{ minWidth: 0, flex: 1 }}>
                      <span className="pi-t" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.title}</span>
                        {r.score > 0 ? (
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 2, fontSize: 11.5, color: 'var(--text-3)' }}>
                            <IcStar />{r.score.toFixed(1)}
                          </span>
                        ) : null}
                      </span>
                      <span className="pi-s" style={{ display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {[r.year, r.region, r.genres.slice(0, 2).join(' / ')].filter(Boolean).join(' · ')}
                      </span>
                    </span>
                  </button>
                ))}
              </>
            ) : (!loading ? (
              <div className="pop-label">豆瓣没有匹配结果，直接去搜夸克片源 ↓</div>
            ) : null)}
            <button type="button" className="pop-item" data-role="pan-direct" onMouseDown={(e) => e.preventDefault()}
              onClick={() => { props.onPanDirect(q); setFocus(false); }}>
              <span className="pi-ic" style={{ background: 'var(--accent)', color: '#fff' }}><IcSparkle /></span>
              <span style={{ minWidth: 0, flex: 1 }}>
                <span className="pi-t" style={{ display: 'block' }}>一键直搜夸克片源「{q}」</span>
                <span className="pi-s" style={{ display: 'block' }}>多源并发聚合 · 命中即可直接播放</span>
              </span>
              <span className="go">↵</span>
            </button>
          </>
        ) : null}
      </div>
    </div>
  );
});
