import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react';
import type { MediaTrack } from '../../shared/types';
import type { SubtitleCandidate, SubtitleState } from '../../shared/subtitle';
import { decodeHtmlEntities } from '../../shared/html-entities';
import { bridge } from './bridge';

/**
 * **「字幕」原生右侧抽屉**（v4.2.1）。
 *
 * 为什么必须有这个抽屉：窗口态原来只能弹 HUD 浮层，而 HUD 是
 * `focusable: false` 的透明覆盖窗 —— 鼠标点得进去，**键盘输入不行**
 * （输入法、光标、退格全都没反应），真机截图里就是"搜索框点开打不了字"。
 * 主窗口自己的 HTML 就没有这个限制：它本来就是可聚焦的正常窗口。
 *
 * 四段结构（与全屏 HUD 菜单同口径，用户学一次就够）：
 *   ① 已加载的字幕轨 + 「关闭字幕」
 *   ② 在线搜字幕：输入框（自动预填清洗后的片名）+ 「搜索」「加载本地」单行按钮
 *   ③ 搜索结果：可滚动列表，行内「加载」按钮
 *   ④ 同步微调：`−0.5s` / 当前值（点击归零）/ `+0.5s`
 *
 * ⚠ 按钮一律 `whitespace-nowrap`：340px 抽屉里「加载本地」被折成两行
 * 是上一版的真机截图问题之一。
 */

const CINEMA = {
  ink: '#eef2f8',
  inkSoft: '#9aa4b5',
  inkMute: '#7d8798',
  line: 'rgba(255,255,255,.08)',
  pillOff: 'rgba(255,255,255,.08)',
  pillLine: 'rgba(255,255,255,.12)',
  accent: '#5b9cff',
  ok: '#4ade80',
} as const;

export interface SubtitlePanelProps {
  /** 当前片名（用于预填搜索框；主进程已清洗过，不会是流地址） */
  readonly title: string;
  /** 当前集数索引（切集但片名相同时仍需刷新内封轨/外挂轨） */
  readonly epIndex?: number;
  readonly onToast: (text: string, kind?: 'info' | 'error') => void;
  readonly onClose: () => void;
}

/**
 * 本进程内已经自动搜过的片名（抽屉关掉再开不重复烧上游配额）。
 * 用户手动点「搜索」不受限。
 */
const autoSearched = new Set<string>();

export function SubtitlePanel(props: SubtitlePanelProps): JSX.Element {
  const [tracks, setTracks] = useState<readonly MediaTrack[]>([]);
  const [tracksLoaded, setTracksLoaded] = useState(false);
  const [kw, setKw] = useState('');
  const [searching, setSearching] = useState(false);
  const [results, setResults] = useState<readonly SubtitleCandidate[]>([]);
  const [msg, setMsg] = useState('');
  const [mountingId, setMountingId] = useState('');
  const [delay, setDelay] = useState(0);
  const [lastLabel, setLastLabel] = useState('');
  /** 英文原声兜底说明（`fallbackNote`）；非空时列表顶部挂醒目提示 */
  const [fallbackNote, setFallbackNote] = useState('');
  /** 用户手动改过输入框就不再自动覆写（避免打字打一半被片名盖掉） */
  const kwTouched = useRef(false);
  /** 已为哪部片触发过「开抽屉一键自动搜」（避免切集不重搜或打字每键重搜） */
  const autoTriggeredForRef = useRef('');
  /** 搜索请求序号，丢弃乱序晚到的旧响应 */
  const searchSeqRef = useRef(0);
  const alive = useRef(true);

  const subTracks = tracks.filter((t) => t.type === 'sub');

  /** 拉轨道 + 字幕状态（打开抽屉或切集换片时刷新） */
  useEffect(() => {
    alive.current = true;
    searchSeqRef.current += 1;
    setTracksLoaded(false);
    setResults([]);
    setFallbackNote('');
    setMsg('');
    kwTouched.current = false;
    setKw(String(props.title || '').trim());
    void bridge().invoke('mpv:tracks')
      .then((list) => { if (alive.current) setTracks(list); })
      .catch(() => { /* 还没起播就没有轨道 */ })
      .finally(() => { if (alive.current) setTracksLoaded(true); });
    void bridge().invoke('subtitle:state')
      .then((s: SubtitleState) => {
        if (!alive.current) return;
        setDelay(s.delaySec);
        setLastLabel(s.lastLabel);
      })
      .catch(() => { /* 读不到就保持 0 */ });
    return () => { alive.current = false; };
  }, [props.title, props.epIndex]);

  /** 预填片名（只在用户没动过输入框时） */
  useEffect(() => {
    if (kwTouched.current) return;
    const t = String(props.title || '').trim();
    if (!t) return;
    setKw((prev) => (prev.trim() ? prev : t));
  }, [props.title]);

  const runSearch = useCallback(async (overrideQuery?: string): Promise<void> => {
    const q = (overrideQuery ?? kw).trim() || String(props.title || '').trim();
    if (!q) { setMsg('先填一个片名'); return; }
    if (!kw.trim()) { kwTouched.current = true; setKw(q); }
    autoSearched.add(q);
    const seq = ++searchSeqRef.current;
    setSearching(true);
    setMsg('');
    try {
      const r = await bridge().invoke('subtitle:search', q);
      if (!alive.current || seq !== searchSeqRef.current) return;
      setResults(r.items);
      setFallbackNote(String(r.fallbackNote || ''));
      if (r.offlineBlocked) {
        setMsg('离线模式下不能联网搜字幕');
      } else if (!r.items.length) {
        setMsg(r.noResultNote || r.fallbackNote || r.stats.find((s) => s.error)?.error || '没有搜到可用字幕，换个写法（比如加英文名）再试');
      } else {
        /** 降级说明必须显示 —— 否则用户以为拿到的是中文字幕（v4.2.1） */
        const note = r.fallbackNote ? ` · ${r.fallbackNote}` : '';
        setMsg(`「${r.query}」命中 ${r.items.length} 条${note}`);
      }
    } catch (e) {
      if (alive.current && seq === searchSeqRef.current) setMsg(e instanceof Error ? e.message : '搜索失败');
    } finally {
      if (alive.current && seq === searchSeqRef.current) setSearching(false);
    }
  }, [kw, props.title]);

  /**
   * **一键搜字幕（窗口态）**（v4.2.5）：
   * 仅在打开抽屉/换片且轨道刚加载完时按片名自动触发一次；
   * 刻意不把 `kw` 放进依赖，防止 0 结果后用户在输入框每敲一个字就全网搜一次。
   */
  useEffect(() => {
    if (!tracksLoaded || searching || results.length) return;
    const t = String(props.title || '').trim();
    if (!t) return;
    if (autoTriggeredForRef.current === t) return;
    /** 仅当已选中外挂轨或明确中文轨时才跳过自动搜中字（AMZN/iTunes MKV 默认选中内封英字时照常自动搜中字） */
    const hasChineseOrExtSub = tracks.some((x) => {
      if (x.type !== 'sub' || !x.selected) return false;
      if (x.external) return true;
      const meta = `${x.lang || ''} ${x.title || ''}`.toLowerCase();
      return /chi|zho|zh|chs|cht|中文|简|繁|双语/.test(meta);
    });
    if (hasChineseOrExtSub) return;
    if (autoSearched.has(t)) return;
    autoTriggeredForRef.current = t;
    void runSearch(t);
  }, [tracksLoaded, searching, results.length, props.title, tracks, runSearch]);

  /** 挂载在线字幕（下载 → 转码 → 热挂载并选中，约 1 秒） */  const mountOnline = useCallback(async (c: SubtitleCandidate): Promise<void> => {
    setMountingId(c.id);
    setMsg('');
    try {
      const r = await bridge().invoke('subtitle:mountOnline', c.id);
      if (!alive.current) return;
      if (!r.ok) { setMsg(r.error.message); return; }
      setDelay(r.data.delaySec);
      setLastLabel(`在线 · ${c.lang} ${c.format}`);
      setMsg('已挂载并选中');
      /** 轨道列表变了（多了一条外挂轨），重拉一次让「已加载」段落同步 */
      void bridge().invoke('mpv:tracks').then((l) => { if (alive.current) setTracks(l); }).catch(() => { /* */ });
    } catch (e) {
      if (alive.current) setMsg(e instanceof Error ? e.message : '挂载失败');
    } finally {
      if (alive.current) setMountingId('');
    }
  }, []);

  const pickLocal = useCallback(async (): Promise<void> => {
    setMsg('');
    try {
      const r = await bridge().invoke('subtitle:pickLocal', String(props.title || ''));
      if (!alive.current) return;
      if (!r.ok) { setMsg(r.error.message); return; }
      setDelay(r.data.delaySec);
      setLastLabel(`本地 · ${r.data.ext}${r.data.converted ? `（${r.data.encoding}→UTF-8）` : ''}`);
      setMsg(`已加载本地字幕 ${r.data.ext}`);
      void bridge().invoke('mpv:tracks').then((l) => { if (alive.current) setTracks(l); }).catch(() => { /* */ });
    } catch (e) {
      if (alive.current) setMsg(e instanceof Error ? e.message : '加载失败');
    }
  }, [props.title]);

  const setDelayBy = useCallback(async (next: number): Promise<void> => {
    try {
      const r = await bridge().invoke('subtitle:setDelay', next);
      if (r.ok && alive.current) setDelay(r.data);
    } catch { /* 延迟调不了不影响播放 */ }
  }, []);

  const selectTrack = useCallback(async (id: number): Promise<void> => {
    try {
      const r = await bridge().invoke('mpv:setTrack', 'sub', id);
      if (!r.ok) { setMsg(r.error.message); return; }
      setTracks((prev) => prev.map((t) => (t.type === 'sub' ? { ...t, selected: t.id === id } : t)));
    } catch (e) { setMsg(e instanceof Error ? e.message : '切换失败'); }
  }, []);

  /**
   * **清洗后的中文片名**（v4.2.2）：专业站检索框和标题都用它。
   *
   * 不能把 `http://127.0.0.1:...` 或 `.2024.2160p.WEB-DL` 这类噪声带过去
   * —— 那些站的搜索框会直接 0 结果。只保留片名的可读部分。
   */
  const cleanName = useMemo(() => {
    let s = decodeHtmlEntities(String(props.title || '')).trim();
    s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/^.*[\\/]/, '');
    s = s.replace(/\.(mp4|mkv|avi|mov|webm|ts|m2ts|flv|wmv|m4v)$/i, '');
    s = s.replace(/[(\[（【]\s*(?:19|20)\d{2}\s*[)\]）】][\s\S]*$/, '');
    s = s.replace(/\b(?:19|20)\d{2}\b[\s\S]*$/, '');
    s = s.replace(/\b(?:4k|8k|2160p|1080p|720p|uhd|hdr\w*|dolby|dv|bluray|blu-ray|webrip|web-dl|webdl|hdtv|dvdrip|remux|x26[45]|h\.?26[45]|hevc|aac|ac3|dts|atmos)\b[\s\S]*$/i, '');
    return s.replace(/[._]+/g, ' ').replace(/[\s\-–—:|｜/／(\[（【]+$/g, '').replace(/\s+/g, ' ').trim();
  }, [props.title]);

  /**
   * **专业字幕站直达**（v4.2.2）。
   *
   * 自动源（OpenSubtitles）对小众片/新片经常真没有中字，这时候最高效的
   * 路径是让用户自己去专业中字站搜一眼。三个站都是**免登录**的搜索页，
   * 直接把清洗后的片名拼进 query。
   *
   * 走 `app:openExternal`（主进程只放行 https，且不抢焦点 —— 系统浏览器）。
   */
  const openProSite = useCallback((site: 'subhd' | 'zimuku' | 'assrt') => {
    const q = cleanName || String(props.title || '').trim();
    if (!q) { setMsg('还没有片名，先搜一次'); return; }
    const enc = encodeURIComponent(q);
    const url = site === 'subhd'
      ? `https://subhd.tv/search/${enc}`
      : site === 'zimuku'
        ? `https://zimuku.org/search?q=${enc}`
        : `https://assrt.net/sub/?searchword=${enc}`;
    void bridge().invoke('app:openExternal', url).catch(() => { /* 浏览器没起来就算了 */ });
    setMsg(`已在浏览器打开 ${site === 'subhd' ? 'SubHD' : site === 'zimuku' ? '字幕库' : '伪射手 (Assrt)'} 搜索「${q}」`);
  }, [cleanName, props.title]);

  /**
   * **拖放字幕文件直接热挂载**（v4.2.2）。
   *
   * 用户从资源管理器把 `.srt/.ass/.ssa/.vtt/.zip` 拖到抽屉（或整个播放舞台，
   * 由 `PlayerStage` 转发同名事件）→ 这里 `subtitle:mountPath` 一次
   * 完成"解压 zip → 转 UTF-8 → `sub-add select <可读轨名>`"。
   */
  const [dropBusy, setDropBusy] = useState(false);
  const onDropFiles = useCallback(async (files: readonly File[]): Promise<void> => {
    const f = files.find((x) => /\.(srt|ass|ssa|vtt|zip)$/i.test(x.name));
    if (!f) { setMsg('只支持 .srt / .ass / .ssa / .vtt / .zip'); return; }
    const p = bridge().pathForFile(f) || '';
    if (!p) { setMsg('拿不到这个文件的路径，换「加载本地字幕文件」试试'); return; }
    setDropBusy(true);
    setMsg('');
    try {
      const r = await bridge().invoke('subtitle:mountPath', p, `拖入 · ${f.name.replace(/\.[^.]+$/, '')}`);
      if (!alive.current) return;
      if (!r.ok) { setMsg(r.error.message); return; }
      setDelay(r.data.delaySec);
      setLastLabel(`拖入 · ${r.data.ext}${r.data.converted ? `（${r.data.encoding}→UTF-8）` : ''}`);
      setMsg(`已挂载「${f.name}」${r.data.converted ? `（${r.data.encoding} → UTF-8）` : ''}`);
      void bridge().invoke('mpv:tracks').then((l) => { if (alive.current) setTracks(l); }).catch(() => { /* */ });
    } catch (e) {
      if (alive.current) setMsg(e instanceof Error ? e.message : '挂载失败');
    } finally {
      if (alive.current) setDropBusy(false);
    }
  }, []);

  const [dragOver, setDragOver] = useState(false);

  /**
   * **接住 `PlayerStage` 转发过来的拖放**（v4.2.2）。
   *
   * 用户把字幕拖到播放画面上时，事件落在 `PlayerStage` 的舞台容器上；
   * 那边只负责"打开抽屉 + 广播"，真正的挂载在这里做
   * （只有本组件知道怎么刷新轨道列表和延迟读数）。
   */
  useEffect(() => {
    const win = window as unknown as { __sbxPendingDropSubtitle?: File[] };
    const pending = win.__sbxPendingDropSubtitle;
    if (pending && pending.length) {
      delete win.__sbxPendingDropSubtitle;
      void onDropFiles(pending);
    }
    const onDropEvent = (e: Event): void => {
      const detail = (e as CustomEvent<{ files?: File[] }>).detail;
      const files = detail?.files ?? [];
      if (files.length) void onDropFiles(files);
    };
    window.addEventListener('sbx:drop-subtitle', onDropEvent);
    return () => window.removeEventListener('sbx:drop-subtitle', onDropEvent);
  }, [onDropFiles]);

  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      style={{ color: CINEMA.ink }}
      data-role="sub-panel"
      data-drop={dragOver ? 'over' : undefined}
      /**
       * **拖放热挂载**（v4.2.2）：`preventDefault` 必须写在 dragover 上，
       * 否则浏览器不会派发 drop（HTML5 DnD 的老规矩）。
       */
      onDragOver={(e) => {
        if (!e.dataTransfer?.types?.includes('Files')) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        if (!dragOver) setDragOver(true);
      }}
      onDragLeave={() => { if (dragOver) setDragOver(false); }}
      onDrop={(e) => {
        e.preventDefault();
        setDragOver(false);
        const files = Array.from(e.dataTransfer?.files ?? []);
        if (files.length) void onDropFiles(files);
      }}
    >
      {/* ---- 顶栏 ---- */}
      <div className="flex items-center justify-between px-3 pb-1.5 pt-3">
        <div className="text-[12px] font-semibold">字幕</div>
        <button
          className="btn btn-ghost h-6 w-6 px-0"
          data-role="sub-panel-close"
          title="收起字幕面板"
          style={{ whiteSpace: 'nowrap' }}
          onClick={props.onClose}
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none"
            stroke="currentColor" strokeWidth="2" strokeLinecap="round">
            <path d="M9 6l6 6-6 6" />
          </svg>
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-auto px-2.5 pb-3">
        {/* ================= ① 已加载字幕轨 ================= */}
        <div data-role="sub-panel-tracks" style={{ marginBottom: 10 }}>
          <div style={SEC_TITLE}>已加载</div>
          {subTracks.length ? (
            <>
              {subTracks.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  className="ch-card"
                  data-role="sub-panel-track"
                  data-active={t.selected}
                  title={t.title || t.lang || `字幕 ${t.id}`}
                  style={{ whiteSpace: 'nowrap' }}
                  onClick={() => void selectTrack(t.id)}
                >
                  <span className="min-w-0 flex-1 truncate text-left text-[12px]">
                    {t.title || t.lang || `字幕 ${t.id}`}{t.external ? '（外挂）' : ''}
                  </span>
                  {t.selected ? <span style={{ color: CINEMA.accent }}>✓</span> : null}
                </button>
              ))}
              <button
                type="button"
                className="ch-card"
                data-role="sub-panel-off"
                data-active={!subTracks.some((t) => t.selected)}
                style={{ whiteSpace: 'nowrap' }}
                onClick={() => void selectTrack(0)}
              >
                <span className="min-w-0 flex-1 truncate text-left text-[12px]">关闭字幕</span>
                {!subTracks.some((t) => t.selected) ? <span style={{ color: CINEMA.accent }}>✓</span> : null}
              </button>
            </>
          ) : (
            <div style={{ fontSize: 11.5, color: CINEMA.inkMute, padding: '2px 2px 4px' }}>
              这条视频没有内封字幕，试试在线搜
            </div>
          )}
        </div>

        {/* ================= ② 在线搜字幕 ================= */}
        <div data-role="sub-panel-search">
          <div style={SEC_TITLE}>在线搜字幕</div>
          <div style={{ display: 'flex', gap: 6, alignItems: 'stretch' }}>
            <input
              data-role="sub-panel-input"
              className="hud-sub-input"
              placeholder="片名（中文也行，会自动换原名）"
              value={kw}
              spellCheck={false}
              autoComplete="off"
              onChange={(e) => { kwTouched.current = true; setKw(e.currentTarget.value); }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); void runSearch(); }
              }}
              style={{
                flex: 1, minWidth: 0, height: 30, borderRadius: 8, padding: '0 9px',
                background: CINEMA.pillOff, border: `1px solid ${CINEMA.pillLine}`,
                color: '#fff', fontSize: 12, outline: 'none',
              }}
            />
            <button
              type="button"
              className="btn btn-ghost"
              data-role="sub-panel-go"
              disabled={searching}
              style={{ flex: 'none', height: 30, padding: '0 12px', fontSize: 12, whiteSpace: 'nowrap' }}
              onClick={() => void runSearch()}
            >{searching ? '搜索中…' : '搜索'}</button>
          </div>
          <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
            <button
              type="button"
              className="btn btn-ghost"
              data-role="sub-panel-local"
              style={{ flex: 1, height: 28, fontSize: 11.5, whiteSpace: 'nowrap' }}
              onClick={() => void pickLocal()}
            >加载本地字幕文件</button>
          </div>
          {msg ? (
            <div
              data-role="sub-panel-msg"
              style={{ marginTop: 6, fontSize: 10.5, lineHeight: 1.5, color: CINEMA.inkSoft }}
            >{msg}</div>
          ) : null}
        </div>

        {/* ================= ③ 搜索结果 ================= */}
        {results.length ? (
          <div data-role="sub-panel-results" style={{ marginTop: 8 }}>
            <div style={SEC_TITLE}>搜索结果 {results.length} 条</div>
            {/*
              **英文原声兜底时必须在列表顶部醒目标明**（v4.2.2）。
              自动源没有中字时我们拉的是 `eng` 字幕 —— 用户点「加载」前
              必须知道拿到的是什么，否则看片时发现"字幕是英文的"才反应过来。
            */}
            {fallbackNote ? (
              <div
                data-role="sub-panel-fallback"
                style={{
                  marginBottom: 6, padding: '6px 8px', borderRadius: 8,
                  background: 'rgba(251,191,36,.14)', border: '1px solid rgba(251,191,36,.34)',
                  color: '#fbd38d', fontSize: 10.5, lineHeight: 1.5,
                }}
              >⚠ {fallbackNote}</div>
            ) : null}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              {results.map((c) => (
                <div
                  key={c.id}
                  data-role="sub-panel-result"
                  data-sub-id={c.id}
                  style={{
                    display: 'flex', alignItems: 'center', gap: 8,
                    padding: '6px 8px', borderRadius: 8,
                    background: CINEMA.pillOff, border: `1px solid ${CINEMA.pillLine}`,
                  }}
                >
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div
                      title={c.title}
                      style={{
                        fontSize: 11.5, lineHeight: 1.35,
                        overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                      }}
                    >{c.title}</div>
                    <div style={{ display: 'flex', gap: 5, marginTop: 3, alignItems: 'center' }}>
                      <span style={badge(LANG_TONE[c.lang] ?? CINEMA.pillOff)}>{c.lang}</span>
                      <span style={badge(CINEMA.pillOff)}>{c.format}</span>
                      <span style={{ fontSize: 9.5, color: CINEMA.inkMute, whiteSpace: 'nowrap' }}>{c.source}</span>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    data-role="sub-panel-load"
                    disabled={mountingId === c.id}
                    style={{
                      flex: 'none', height: 26, padding: '0 10px', fontSize: 11.5,
                      whiteSpace: 'nowrap',
                      ...(mountingId === c.id ? { opacity: 0.7 } : { borderColor: CINEMA.accent, color: CINEMA.accent }),
                    }}
                    onClick={() => void mountOnline(c)}
                  >{mountingId === c.id ? '加载中' : '加载'}</button>
                </div>
              ))}
            </div>
          </div>
        ) : null}

        {/* ================= ④ 同步微调 ================= */}
        <div
          data-role="sub-panel-delay"
          style={{
            display: 'flex', alignItems: 'center', gap: 6,
            marginTop: 12, paddingTop: 8, borderTop: `1px solid ${CINEMA.line}`,
          }}
        >
          <div style={{ ...SEC_TITLE, margin: 0, flex: 'none', paddingRight: 4 }}>同步微调</div>
          <button
            type="button"
            className="btn btn-ghost"
            data-role="sub-panel-delay-minus"
            style={{ flex: 'none', height: 26, padding: '0 9px', fontSize: 11.5, whiteSpace: 'nowrap' }}
            onClick={() => void setDelayBy(delay - 0.5)}
          >−0.5s</button>
          <button
            type="button"
            className="btn btn-ghost"
            data-role="sub-panel-delay-reset"
            title="点一下把字幕延迟归零"
            style={{
              flex: 1, height: 26, fontSize: 11.5, whiteSpace: 'nowrap',
              ...(Math.abs(delay) > 0.001 ? { borderColor: CINEMA.accent, color: CINEMA.accent } : {}),
            }}
            onClick={() => void setDelayBy(0)}
          >{delay === 0 ? '0.0s' : `${delay > 0 ? '+' : ''}${delay.toFixed(1)}s`}</button>
          <button
            type="button"
            className="btn btn-ghost"
            data-role="sub-panel-delay-plus"
            style={{ flex: 'none', height: 26, padding: '0 9px', fontSize: 11.5, whiteSpace: 'nowrap' }}
            onClick={() => void setDelayBy(delay + 0.5)}
          >+0.5s</button>
        </div>
        {lastLabel ? (
          <div
            data-role="sub-panel-last"
            style={{
              marginTop: 6, fontSize: 10, color: CINEMA.inkMute,
              overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
            }}
          >当前：{lastLabel}</div>
        ) : null}

        {/*
          ================= ⑤ 中文字幕专业站直达（v4.2.2）=================
          自动源对小众片/新片经常真没有中字；这时候最省事的是让用户
          自己去专业中字站搜一眼。三个站都是免登录搜索页，
          片名用**清洗后的**中文名（不带 .2024.2160p 这类噪声）。
          走 `app:openExternal` → 系统浏览器，不在应用内开窗、不抢焦点。
        */}
        <div
          data-role="sub-panel-pro"
          style={{ marginTop: 10, paddingTop: 8, borderTop: `1px solid ${CINEMA.line}` }}
        >
          <div style={SEC_TITLE}>中文字幕站（{cleanName || '先搜一次'}）</div>
          <div style={{ display: 'flex', gap: 5 }}>
            {([
              ['subhd', 'SubHD'],
              ['zimuku', '字幕库'],
              ['assrt', '伪射手'],
            ] as const).map(([k, label]) => (
              <button
                key={k}
                type="button"
                className="btn btn-ghost"
                data-role="sub-panel-pro-link"
                data-site={k}
                style={{ flex: 1, height: 26, fontSize: 11, whiteSpace: 'nowrap', padding: '0 4px' }}
                onClick={() => openProSite(k)}
              >{label}</button>
            ))}
          </div>
          <div style={{ marginTop: 5, fontSize: 9.5, lineHeight: 1.5, color: CINEMA.inkMute }}>
            也可以把 .srt / .ass / .zip 直接拖进这里或播放画面
          </div>
        </div>
      </div>
    </div>
  );
}
const SEC_TITLE: React.CSSProperties = {
  fontSize: 10.5,
  color: '#7d8798',
  letterSpacing: '.02em',
  padding: '0 2px 5px',
};

/** 语言徽章配色：简体偏绿、双语偏蓝、英文偏灰、繁体偏紫 */
const LANG_TONE: Record<string, string> = {
  简体: 'rgba(74,222,128,.18)',
  繁体: 'rgba(167,139,250,.18)',
  双语: 'rgba(91,156,255,.18)',
  英文: 'rgba(255,255,255,.10)',
};

function badge(bg: string): React.CSSProperties {
  return {
    flex: 'none',
    height: 16,
    padding: '0 5px',
    borderRadius: 4,
    background: bg,
    fontSize: 9.5,
    lineHeight: '16px',
    color: '#cfd8e6',
    whiteSpace: 'nowrap',
  };
}
