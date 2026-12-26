/**
 * **全屏 HUD 字幕菜单组件**（Phase 4 从 Hud.tsx 独立抽离）。
 *
 * 修复与改进：
 *  - 延迟归零直接传 `0`（避免浮点误差与陈旧 state 偏移）；
 *  - 0 结果时优先展示 `noResultNote || fallbackNote`；
 *  - 聚焦/失焦/提交/Esc/卸载严格成对恢复 `hudTypingFocus(false)`。
 */
import { useEffect, useRef, useState, type JSX } from 'react';
import type { MediaTrack } from '../../shared/types';
import type { SubtitleCandidate } from '../../shared/subtitle';

export interface SharedSubtitleMenuProps {
  readonly subTracks: readonly MediaTrack[];
  readonly title: string;
  readonly onCloseMenu: () => void;
}

export function SharedSubtitleMenu(props: SharedSubtitleMenuProps): JSX.Element {
  const { subTracks, title, onCloseMenu } = props;
  const [subSearchOpen, setSubSearchOpen] = useState(false);
  const [subKeyword, setSubKeyword] = useState('');
  const [subSearching, setSubSearching] = useState(false);
  const [subResults, setSubResults] = useState<readonly SubtitleCandidate[]>([]);
  const [subSearchMsg, setSubSearchMsg] = useState('');
  const [subMountingId, setSubMountingId] = useState('');
  const [subDelay, setSubDelay] = useState(0);
  const [subLastLabel, setSubLastLabel] = useState('');
  const [subFallback, setSubFallback] = useState('');
  const inputRef = useRef<HTMLInputElement | null>(null);
  const searchSeqRef = useRef(0);

  /** 换片时立刻清空旧片搜索词与结果，防止在片 2 里残存片 1 的关键词 */
  useEffect(() => {
    setSubKeyword('');
    setSubResults([]);
    setSubSearchMsg('');
    setSubFallback('');
    let alive = true;
    void window.hud.subtitleState()
      .then((s) => { if (alive) { setSubDelay(s.delaySec); setSubLastLabel(s.lastLabel); } })
      .catch(() => { /* 读不到就保持 0 */ });
    return () => { alive = false; };
  }, [title]);

  useEffect(() => () => {
    void window.hud.hudTypingFocus(false).catch(() => { /* */ });
  }, []);

  /** 打破全屏 HUD WS_EX_NOACTIVATE 焦点死锁：先请主进程放开焦点，再下一帧显式聚焦输入框 */
  const focusSearchInput = (): void => {
    void window.hud.hudTypingFocus(true)
      .then(() => {
        window.requestAnimationFrame(() => { inputRef.current?.focus(); });
      })
      .catch(() => { /* */ });
  };

  const runSubSearch = async (): Promise<void> => {
    let kw = subKeyword.trim() || title.trim();
    if (!kw) {
      try { kw = String((await window.hud.snapshot())?.title ?? '').trim(); } catch { /* 主进程忙 */ }
    }
    if (!kw) { setSubSearchMsg('先填一个片名'); return; }
    if (!subKeyword.trim()) setSubKeyword(kw);
    const seq = ++searchSeqRef.current;
    setSubSearching(true);
    setSubSearchMsg('');
    try {
      const r = await window.hud.subtitleSearch(kw);
      if (seq !== searchSeqRef.current) return;
      setSubResults(r.items);
      setSubFallback(String(r.fallbackNote || ''));
      if (r.offlineBlocked) {
        setSubSearchMsg('离线模式（STARBASE_OFFLINE=1）下不能联网搜字幕');
      } else if (!r.items.length) {
        const why = r.noResultNote || r.fallbackNote || r.stats.find((s) => s.error)?.error || '没有搜到可用字幕，换个片名再试';
        setSubSearchMsg(why);
      } else {
        const note = r.fallbackNote ? ` · ${r.fallbackNote}` : '';
        setSubSearchMsg(`「${r.query}」命中 ${r.items.length} 条${note}`);
      }
    } catch (e) {
      if (seq === searchSeqRef.current) setSubSearchMsg(e instanceof Error ? e.message : '搜索失败');
    } finally {
      if (seq === searchSeqRef.current) setSubSearching(false);
    }
  };

  const mountSub = async (c: SubtitleCandidate): Promise<void> => {
    setSubMountingId(c.id);
    setSubSearchMsg('');
    try {
      const r = await window.hud.subtitleMountOnline(c.id);
      if (!r.ok) { setSubSearchMsg(r.error.message); return; }
      setSubDelay(r.data.delaySec);
      setSubLastLabel(`在线 · ${c.lang} ${c.format}`);
      setSubSearchMsg('已挂载并选中');
      onCloseMenu();
    } catch (e) {
      setSubSearchMsg(e instanceof Error ? e.message : '挂载失败');
    } finally {
      setSubMountingId('');
    }
  };

  const pickLocalSubtitle = async (): Promise<void> => {
    setSubSearchMsg('');
    try {
      const r = await window.hud.subtitlePickLocal(title);
      if (!r.ok) { setSubSearchMsg(r.error.message); return; }
      setSubDelay(r.data.delaySec);
      setSubLastLabel(`本地 · ${r.data.ext}${r.data.converted ? `（${r.data.encoding}→UTF-8）` : ''}`);
      onCloseMenu();
    } catch (e) {
      setSubSearchMsg(e instanceof Error ? e.message : '加载失败');
    }
  };

  const setDelayValue = async (targetSec: number): Promise<void> => {
    try {
      const r = await window.hud.subtitleSetDelay(targetSec);
      if (r.ok) setSubDelay(r.data);
    } catch { /* 延迟调不了不影响播放 */ }
  };

  return (
    <>
      {subTracks.length ? (
        subTracks.map((t) => (
          <button
            key={t.id}
            className="hud-menu__item"
            data-checked={t.selected}
            data-role="sub-track"
            onClick={() => { void window.hud.setTrack('sub', t.id); onCloseMenu(); }}
          >
            <span>{t.title || t.lang || `字幕 ${t.id}`}{t.external ? '（外挂）' : ''}</span>
            {t.selected ? <span>✓</span> : null}
          </button>
        ))
      ) : (
        <button className="hud-menu__item" disabled>这条视频没有内封字幕</button>
      )}
      {subTracks.length ? (
        <button
          className="hud-menu__item"
          data-checked={!subTracks.some((t) => t.selected)}
          data-role="sub-off"
          onClick={() => { void window.hud.setTrack('sub', 0); onCloseMenu(); }}
        >
          <span>关闭字幕</span>
          {!subTracks.some((t) => t.selected) ? <span>✓</span> : null}
        </button>
      ) : null}

      <div className="hud-menu__note" style={{ display: 'flex', gap: 6, marginTop: 6 }}>
        <button
          className="hud-btn"
          data-role="sub-search-toggle"
          style={{
            flex: 1, fontSize: 11.5, whiteSpace: 'nowrap',
            ...(subSearchOpen || subSearching ? { borderColor: '#5b9cff', color: '#5b9cff' } : {}),
          }}
          onClick={() => {
            setSubSearchOpen(true);
            if (!subKeyword.trim()) setSubKeyword(title);
            void runSubSearch();
          }}
        >{subSearching ? '搜索中…' : '🔍 一键搜字幕'}</button>
        <button
          className="hud-btn"
          data-role="sub-pick-local"
          style={{ flex: 1, fontSize: 11.5, whiteSpace: 'nowrap' }}
          onClick={() => void pickLocalSubtitle()}
        >📂 加载本地</button>
      </div>

      {subSearchOpen ? (
        <div data-role="sub-search-box" style={{ marginTop: 6 }}>
          <div style={{ display: 'flex', gap: 6 }}>
            <input
              ref={inputRef}
              data-role="sub-search-input"
              className="hud-sub-input"
              placeholder="片名（中文也行，会自动换英文原名）"
              value={subKeyword}
              spellCheck={false}
              autoComplete="off"
              onPointerDown={() => { focusSearchInput(); }}
              onChange={(e) => setSubKeyword(e.currentTarget.value)}
              onFocus={() => { void window.hud.hudTypingFocus(true); }}
              onBlur={() => { void window.hud.hudTypingFocus(false); }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void runSubSearch();
                  void window.hud.hudTypingFocus(false);
                }
                if (e.key === 'Escape') {
                  e.stopPropagation();
                  setSubSearchOpen(false);
                  void window.hud.hudTypingFocus(false);
                }
              }}
              style={{
                flex: 1, minWidth: 0, height: 28, borderRadius: 7, padding: '0 8px',
                background: 'rgba(255,255,255,.08)', border: '1px solid rgba(255,255,255,.12)',
                color: '#fff', fontSize: 11.5, outline: 'none',
              }}
            />
            <button
              className="hud-btn"
              data-role="sub-search-go"
              style={{ flexShrink: 0, fontSize: 11.5, whiteSpace: 'nowrap' }}
              disabled={subSearching}
              onPointerDown={(e) => { e.preventDefault(); }}
              onClick={() => {
                void runSubSearch();
                void window.hud.hudTypingFocus(false);
              }}
            >{subSearching ? '搜索中…' : '搜索'}</button>
          </div>
          {subSearchMsg ? (
            <div
              data-role="sub-search-msg"
              style={{ marginTop: 5, fontSize: 10.5, lineHeight: 1.45, opacity: .78 }}
            >{subSearchMsg}</div>
          ) : null}
          {subResults.length ? (
            <div style={{ marginTop: 5 }}>
              {subFallback ? (
                <div
                  data-role="sub-fallback"
                  style={{
                    marginBottom: 4, padding: '4px 7px', borderRadius: 6,
                    background: 'rgba(251,191,36,.16)', border: '1px solid rgba(251,191,36,.36)',
                    color: '#fbd38d', fontSize: 10, lineHeight: 1.45,
                  }}
                >⚠ {subFallback}</div>
              ) : null}
              <div style={{ maxHeight: 132, overflowY: 'auto' }}>
                {subResults.map((c) => (
                  <button
                    key={c.id}
                    className="hud-menu__item"
                    data-role="sub-result"
                    data-sub-id={c.id}
                    disabled={subMountingId === c.id}
                    onClick={() => void mountSub(c)}
                    title={c.title}
                  >
                    <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {subMountingId === c.id ? '正在下载…' : c.title}
                    </span>
                    <span style={{ flexShrink: 0, fontSize: 10, opacity: .7 }}>
                      {c.lang} · {c.format}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      <div
        className="hud-menu__note"
        data-role="sub-delay-row"
        style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 8, paddingTop: 6, borderTop: '1px solid rgba(255,255,255,.08)' }}
      >
        <button
          className="hud-btn"
          data-role="sub-delay-minus"
          style={{ flex: 'none', minWidth: 46, fontSize: 11, whiteSpace: 'nowrap' }}
          onClick={() => void setDelayValue(subDelay - 0.5)}
        >−0.5s</button>
        <button
          className="hud-btn"
          data-role="sub-delay-reset"
          title="点一下把字幕延迟归零"
          style={{
            flex: 1, fontSize: 11.5, whiteSpace: 'nowrap',
            ...(Math.abs(subDelay) > 0.001 ? { borderColor: '#5b9cff', color: '#5b9cff' } : {}),
          }}
          onClick={() => void setDelayValue(0)}
        >{subDelay === 0 ? '同步 0.0s' : `${subDelay > 0 ? '+' : ''}${subDelay.toFixed(1)}s`}</button>
        <button
          className="hud-btn"
          data-role="sub-delay-plus"
          style={{ flex: 'none', minWidth: 46, fontSize: 11, whiteSpace: 'nowrap' }}
          onClick={() => void setDelayValue(subDelay + 0.5)}
        >+0.5s</button>
      </div>
      {subLastLabel ? (
        <div style={{ marginTop: 4, fontSize: 10, opacity: .5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          当前：{subLastLabel}
        </div>
      ) : null}
    </>
  );
}
