import type { JSX } from 'react';
import { useEffect, useState } from 'react';
import type { PlaybackState } from '../../shared/types';
import type { HudMenuKind, LivePlayMeta, LiveQuality, ShareEpisode } from '../../shared/ipc-contract';
import { bridge } from './bridge';
import { ProgressBar, VolumeSlider } from './ProgressBar';
import { useOptimisticBool } from './use-optimistic';

export interface PlayerStageProps {
  readonly stageRef: React.RefObject<HTMLDivElement>;
  readonly state: PlaybackState | null;
  readonly title: string;
  readonly fullscreen: boolean;
  readonly rightOpen: boolean;
  readonly onToggleRight: () => void;
  readonly onExitFullscreen: () => void;
  readonly onToast: (text: string, kind?: 'info' | 'error') => void;
  /** 「打开本地视频」轻量入口 */
  readonly onOpenLocal?: () => void;
  /** 直播态（直播页自带舞台，这里仅保留兼容） */
  readonly live?: LivePlayMeta | null;
  /**
   * **返回网盘**（不踢回根目录，保留浏览上下文）。
   * 由 App 实现：停播 → 清缓存 → 切回网盘页（QuarkPage 自己保留 listing 状态）。
   */
  readonly onBack?: () => void;
  /**
   * **关闭播放**（顶部「× 关闭」/ Esc）。
   * 与 `onBack` 是同一条闭环：停播 → 清缓存 → 硬藏 HUD → 回网盘目录浏览。
   */
  readonly onClose?: () => void;
  /**
   * 当前是本地视频（顶部按钮显示「返回」而不是「返回网盘」）。
   *
   * ⚠ **只在没有 `origin` 时才参与文案判定**（v3.1.1）：
   * App 传的是 `episodes.length === 0`，而搜盘起播在解析完成前
   * `episodes` 恒为空 —— 若让 `local` 抢先，从发现大厅点播会显示「返回」
   * 而不是「返回发现」（真机验收抓到的实际表现）。
   */
  readonly local?: boolean;
  /**
   * **进入播放前的来源页**（v3.1.1）。
   *
   * `discover` → 顶部按钮显示「← 返回发现」，点它 / 「× 关闭」/ Esc
   * 都回发现大厅（保留搜索词与结果列表）；`library` → 「← 返回记录」。
   * 不传或 `quark` 时沿用原来的「← 返回网盘」。
   */
  readonly origin?: 'quark' | 'discover' | 'library';
  /** 剧集/同目录影片（抽屉内容） */
  readonly episodes?: readonly ShareEpisode[];
  readonly epIndex?: number;
  readonly onSelectEpisode?: (i: number) => void;
  /**
   * **解析中**（已切到舞台、还没拿到可播放地址）。
   *
   * 点击视频那一刻界面就切过来，中央显示「正在解析夸克原画流…」；
   * mpv 窗口一起来会精确盖住这块区域，加载层随即消失。
   */
  readonly parsing?: boolean;
}

/**
 * **点播影院壳子**（夸克 / 本地视频）。
 *
 * 设计目标：**和直播页同一套深色舞台语言**，消除"网盘列表 → 播放器"的割裂感。
 *
 *   ┌──────────────────────────────────────────────┐
 *   │ ← 返回网盘 · 片名 · 原画/缓冲                  │  ← 顶部信息条（与直播顶栏同质感）
 *   ├──────────────────────────────────┬───────────┤
 *   │                                  │ 选集抽屉   │
 *   │        纯黑舞台（mpv 在这里）      │ 可一键收起 │
 *   │      加载时显示居中精致文案        │           │
 *   ├──────────────────────────────────┴───────────┤
 *   │  播放 · 进度 · 音量 · 倍速/画质/音轨/字幕 · 全屏 │  ← 底部控制栏
 *   └──────────────────────────────────────────────┘
 *
 * 两个关键点：
 *  ① **无闪烁过渡**：mpv 是独立原生窗口，`ready` 为 false 时它还没出画面。
 *     这段时间舞台里显示"正在解析/缓冲"的居中文案（由 App 传入的 `stageHint` 驱动），
 *     等 `state.ready === true` 才把文案收掉 —— 用户看不到突兀的原生黑窗闪跳。
 *  ② **油管式返回**：顶部 `← 返回网盘` 走 App 的 `onBack`，保留网盘浏览位置。
 */
export function PlayerStage(props: PlayerStageProps): JSX.Element {
  const { state } = props;
  const pos = state?.positionSec ?? 0;
  const dur = state?.durationSec ?? 0;
  const ready = !!state?.ready;
  const episodes = props.episodes ?? [];
  const showRail = props.rightOpen && episodes.length > 1;
  /**
   * **乐观更新**（v3.2.0）：暂停/静音这两个按钮按下时立刻翻转图标，
   * 不再等一个 IPC 来回（原来实测点完 300~500ms 图标才变，
   * 用户感觉"点了没反应"）。
   */
  const pausedUI = useOptimisticBool(!!state?.paused);
  const mutedUI = useOptimisticBool(!!state?.muted);
  /**
   * **超大码率原盘提示**（v3.2.0）：分辨率 ≥ 2500 宽（2K/4K）时给「切流畅档」入口。
   * 只按分辨率判断（不猜码率）：2500 宽以上基本都是 4K/2K 原盘，
   * 1080P 的片就算码率高也一般能硬解，不打扰用户。
   */
  const bigBitrate = (state?.width ?? 0) >= 2500;
  /**
   * 顶部返回按钮的文案/提示：按来源页区分（v3.1.1）。
   * 用户在发现大厅找到片子，点进去看，回来当然回发现大厅 —— 不是"网盘"。
   */
  const backLabel = props.origin === 'discover' ? '返回发现'
    : props.origin === 'library' ? '返回记录'
      : props.local ? '返回'
        : '返回网盘';
  const backTitle = props.origin === 'discover' ? '返回发现大厅（保留刚才的搜索与结果）'
    : props.origin === 'library' ? '返回观看记录'
      : '返回网盘（保留刚才浏览的位置）';

  /* ============================================================
     v3.3.0：画质档位（真能切、看得见、有反馈）
     ============================================================ */

  /**
   * 夸克画质档位 + 当前档。
   *
   * **轮询 + 事件双通道**：
   *  · `quark:playMeta` 轮询 2.5s —— 覆盖"起播时只有原画、转码档后到"的场景
   *    （后台 `file/v2/play` 补拉完成后列表会从 1 项变成 N 项）；
   *  · `evt:quarkQuality` 事件 —— 到货那一刻立刻刷新，不等下一次轮询。
   */
  const [qc, setQc] = useState<{
    qualities: readonly { id: string; label: string }[];
    selected: string;
  }>({ qualities: [], selected: 'original' });
  useEffect(() => {
    let alive = true;
    const tick = async (): Promise<void> => {
      try {
        const m = await bridge().invoke('quark:playMeta');
        if (!alive || !m) return;
        setQc({ qualities: m.qualities, selected: m.selectedQuality });
      } catch { /* 没在播夸克 */ }
    };
    void tick();
    const t = window.setInterval(() => { void tick(); }, 2500);
    const off = bridge().on('evt:quarkQuality', (u) => {
      if (!alive) return;
      setQc({ qualities: u.qualities, selected: u.selectedQuality });
    });
    return () => { alive = false; window.clearInterval(t); try { off(); } catch { /* */ } };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** 当前档的中文名（原画就显示「原画」） */
  const curQualityLabel = (() => {
    if (!qc.qualities.length) return localQualityLabel(state);
    const hit = qc.qualities.find((q) => q.id === qc.selected);
    if (!hit) return '原画';
    /** 「原画（会员直链）」太长，底栏只留「原画」 */
    return hit.label.replace(/（.*?）/g, '');
  })();

  /**
   * **挑一个"流畅档"**：优先 1080P → 720P → 最低的一档。
   *
   * 为什么不选 480P：1080P/720P 在这个场景（4K 原盘卡顿）已经是
   * "能流畅播 + 还看得清"的平衡点；再低用户会立刻觉得糊。
   * 若已经在流畅档，则返回 null —— 按钮文案变成「切回原画」。
   */
  const smoothTarget = (() => {
    const others = qc.qualities.filter((q) => q.id !== 'original');
    if (!others.length) return null;
    const find = (re: RegExp): { id: string; label: string } | undefined =>
      others.find((q) => re.test(q.label));
    return find(/1080|超清/) ?? find(/720|高清/) ?? others[others.length - 1] ?? null;
  })();
  /** 当前是否已在某个转码档（是 → 按钮变成「切回原画」） */
  const onTranscode = qc.selected !== 'original' && qc.qualities.length > 1;

  const [switching, setSwitching] = useState('');
  /**
   * **中央瞬态「播放/暂停」图标**（v3.3.0）。
   *
   * 状态真正翻转就浮一次（320ms 后开始淡出、520ms 移除），
   * 每次点击画面 / 按空格 / 点底栏按钮都会有反馈。
   */
  const [pauseFlash, setPauseFlash] = useState<{ paused: boolean; on: boolean } | null>(null);
  useEffect(() => {
    const paused = !!state?.paused;
    setPauseFlash({ paused, on: true });
    const t1 = window.setTimeout(() => setPauseFlash((f) => (f ? { ...f, on: false } : f)), 320);
    const t2 = window.setTimeout(() => setPauseFlash(null), 520);
    return () => { window.clearTimeout(t1); window.clearTimeout(t2); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state?.paused]);

  const switchQuality = async (id: string, label: string): Promise<void> => {
    if (switching) return;
    setSwitching(label);
    props.onToast(`正在切换至 ${label}…`);
    try {
      const r = await bridge().invoke('quark:setQuality', id);
      if (!r.ok) { props.onToast(r.error.message, 'error'); return; }
      setQc((old) => ({ ...old, selected: r.data.quality }));
      props.onToast(`已切换至 ${label}（从 ${fmt(r.data.positionSec)} 继续）`);
    } catch (e) {
      props.onToast(e instanceof Error ? e.message : String(e), 'error');
    } finally {
      setSwitching('');
    }
  };


  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* ================= 顶部操作栏（44px，紧贴顶栏下方、与舞台同宽） ================= */}
      <div
        className="app-chrome flex shrink-0 items-center gap-3 px-3"
        style={{
          height: 44,
          background: 'var(--surface)',
          borderBottom: '1px solid var(--line)',
        }}
      >
        {/* 左：清晰的「← 返回网盘 / 返回发现 / 返回记录」按钮 + 加粗片名 */}
        <button
          className="flex h-8 shrink-0 items-center gap-1.5 rounded-lg border px-2.5 text-[12px] font-medium transition-colors"
          style={{
            background: 'var(--bg)',
            borderColor: 'var(--line)',
            color: 'var(--ink)',
          }}
          onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--surface-hover)'; }}
          onMouseLeave={(e) => { e.currentTarget.style.background = 'var(--bg)'; }}
          title={backTitle}
          onClick={() => props.onBack?.()}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none"
            stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
            <path d="M15 6l-6 6 6 6" />
          </svg>
          {backLabel}
        </button>

        <div
          className="min-w-0 flex-1 truncate text-[13px] font-semibold"
          style={{ color: 'var(--ink)' }}
          title={props.title}
        >
          {shortTitle(props.title) || '未命名影片'}
        </div>

        {/* 右：清晰度 + 真实分辨率 → 选集 → 显眼「× 关闭」 */}
        <div className="flex shrink-0 items-center gap-1.5">
          {!ready ? (
            <span
              className="hidden items-center gap-1.5 rounded-md px-2 py-0.5 text-[11px] sm:inline-flex"
              style={{ background: 'var(--surface-2)', color: 'var(--ink-soft)' }}
            >
              <span className="stage-spinner stage-spinner--sm" style={{ borderTopColor: 'var(--accent)' }} />
              缓冲中
            </span>
          ) : (
            <span
              className="hidden items-center gap-1.5 rounded-md px-2 py-0.5 text-[11px] font-medium tabular-nums sm:inline-flex"
              style={{ background: 'var(--surface-2)', color: 'var(--ink-soft)' }}
            >
              <span style={{ color: 'var(--accent)' }}>{localQualityLabel(state)}</span>
              {(state?.width ?? 0) > 0 ? (
                <span>{state!.width}×{state!.height}</span>
              ) : null}
              {episodes.length > 1 ? (
                <span style={{ color: 'var(--ink-mute)' }}>
                  第 {(props.epIndex ?? 0) + 1}/{episodes.length} 集
                </span>
              ) : null}
            </span>
          )}

          {/* 选集抽屉切换（只有多集才显示） */}
          {episodes.length > 1 ? (
            <button
              className="btn btn-ghost h-8 w-8 shrink-0 px-0"
              data-active={props.rightOpen}
              title={props.rightOpen ? '收起选集' : '展开选集'}
              onClick={props.onToggleRight}
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none"
                stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                <rect x="3" y="4.5" width="18" height="15" rx="2.5" />
                <path d="M15 4.5v15" />
              </svg>
            </button>
          ) : null}

          {/* **关闭播放**：显眼、悬停微红，点击立刻停播 + 清缓存 + 回网盘 */}
          <button
            data-role="stage-close"
            className="flex h-8 shrink-0 items-center gap-1.5 rounded-lg border px-2.5 text-[12px] font-medium transition-colors"
            style={{
              background: 'var(--bg)',
              borderColor: 'var(--line)',
              color: 'var(--ink-soft)',
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.background = 'color-mix(in srgb, var(--live) 12%, transparent)';
              e.currentTarget.style.borderColor = 'color-mix(in srgb, var(--live) 34%, transparent)';
              e.currentTarget.style.color = 'var(--live)';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.background = 'var(--bg)';
              e.currentTarget.style.borderColor = 'var(--line)';
              e.currentTarget.style.color = 'var(--ink-soft)';
            }}
            title="关闭播放（Esc）"
            onClick={() => props.onClose?.()}
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none"
              stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
            关闭
          </button>
        </div>
      </div>

      {/* ================= 舞台 + 选集抽屉 ================= */}
      <div className="flex min-h-0 flex-1">
        <div className="stage-pad flex min-w-0 flex-1 flex-col">
          <div className="stage-frame relative min-h-0 flex-1">
            {/*
              ⚠ 定位靠 Tailwind 的 `.absolute .inset-0`；
              `.stage-surface` 里绝不能写 `position: relative`（会把 `.absolute` 覆盖掉，
              `inset-0` 随即失效、高度塌成 0）。已由单测钉死。

              `onDoubleClick`：窗口态双击画面进全屏（第四层输入收口 —— 渲染层这层
              在 mpv 还没盖上来时仍有效，比如加载态、或 mpv 窗口还没显示的那几百毫秒）。
            */}
            <div
              ref={props.stageRef}
              className="stage-surface absolute inset-0"
              onDoubleClick={() => { void bridge().invoke('stage:toggleFullscreen'); }}
            />

            {/* **首帧前的精致加载态**（在原生层下面，mpv 出画面就被盖住） */}
            {!ready ? (
              <div className="pointer-events-none absolute inset-0 grid place-items-center">
                <div className="text-center">
                  <div className="mb-4 flex items-center justify-center">
                    <span className="stage-spinner" />
                  </div>
                  <div className="mb-1.5 text-[13px] font-medium"
                    style={{ color: 'rgba(255,255,255,.82)' }}>
                    {props.parsing ? '正在解析夸克原画流…' : stageHint(props.title)}
                  </div>
                  <div className="text-[11.5px]" style={{ color: 'rgba(255,255,255,.4)' }}>
                    {props.parsing ? '马上就好，正在拿这条视频的直链' : '原画直链已就绪，等待首帧'}
                  </div>
                </div>
              </div>
            ) : null}

            {/*
              **中央瞬态「播放/暂停」图标**（v3.3.0）。
              每次状态真正翻转就浮一次，450ms 自动淡出，`pointerEvents:none` 不拦点击。
              ⚠ 它画在舞台里、mpv 之下 —— 窗口态 mpv 会盖住它。这是刻意的：
              窗口态点画面走 mpv 自己的 `MBTN_LEFT`，视觉反馈由底栏图标承担；
              中央图标主要服务"全屏 HUD"那一路（HUD 里另有一份）。
              这里保留是为了加载态与内嵌态也能有反馈。
            */}
            {pauseFlash ? (
              <div
                data-role="stage-pause-flash"
                className="pointer-events-none absolute inset-0 grid place-items-center"
              >
                <div
                  className="grid place-items-center rounded-full"
                  style={{
                    width: 84, height: 84,
                    background: 'rgba(12,14,18,.62)',
                    border: '1px solid rgba(255,255,255,.16)',
                    boxShadow: '0 10px 40px rgba(0,0,0,.45)',
                    color: '#fff', fontSize: 34, lineHeight: 1,
                    opacity: pauseFlash.on ? 1 : 0,
                    transform: pauseFlash.on ? 'scale(1)' : 'scale(.86)',
                    transition: 'opacity .18s ease, transform .18s ease',
                  }}
                >{pauseFlash.paused ? '❚❚' : '▶'}</div>
              </div>
            ) : null}
          </div>
        </div>

        {/* 选集抽屉：与直播右栏同一套材质 */}        {showRail ? (
          <aside
            className="app-chrome flex w-[260px] shrink-0 flex-col"
            style={{ borderLeft: '1px solid var(--line)', background: 'var(--surface)' }}
          >
            <div className="flex items-center justify-between px-3 pb-1.5 pt-3">
              <div className="text-[12px] font-semibold">
                选集 <span className="text-[10.5px]" style={{ color: 'var(--ink-mute)' }}>共 {episodes.length} 集</span>
              </div>
              <button className="btn btn-ghost h-6 w-6 px-0" title="收起选集"
                onClick={props.onToggleRight}>
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none"
                  stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                  <path d="M9 6l6 6-6 6" />
                </svg>
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-auto px-1.5 pb-3 pt-1">
              {episodes.map((e, i) => (
                /*
                 * 用 `<button>` 而不是 `<div>`：键盘可聚焦、语义正确，
                 * 也和直播页的频道卡片保持一致（同一个 `.ch-card` 视觉）。
                 */
                <button
                  key={e.fid}
                  type="button"
                  className="ch-card"
                  data-active={i === (props.epIndex ?? 0)}
                  title={e.name}
                  onClick={() => props.onSelectEpisode?.(i)}
                >
                  <span className="ch-index">{i + 1}</span>
                  <span className="min-w-0 flex-1 truncate text-left text-[12px]">{e.name}</span>
                  {e.subtitleName ? <span className="tag shrink-0">字幕</span> : null}
                </button>
              ))}
            </div>
          </aside>
        ) : null}
      </div>

      {/* ================= 底部控制栏（56px，无边框渐变，紧贴舞台） ================= */}
      <div
        className="app-chrome flex shrink-0 flex-col justify-center gap-1 px-3"
        style={{
          height: 'var(--bottombar-h)',
          background: 'linear-gradient(180deg, var(--surface) 0%, var(--bg) 100%)',
        }}
      >
        {/* 进度条（v3.2.0：20px 热区 + PointerCapture 拖动 + 悬停时间气泡） */}
        <ProgressBar
          positionSec={pos}
          durationSec={dur}
          onSeek={(sec) => void bridge().invoke('mpv:seek', sec)}
          onSeekPreview={(sec) => void bridge().invoke('mpv:seek', sec)}
        />

        <div className="flex items-center gap-1">
          <button
            className="btn btn-ghost h-8 px-0"
            title="播放/暂停 (空格)"
            data-role="play-pause-btn"
            style={{ width: 36, minWidth: 36, minHeight: 32 }}
            onClick={() => {
              /** 0ms 翻转图标，IPC 在后台跑（不 await） */
              pausedUI.toggle();
              void bridge().invoke('mpv:togglePause');
            }}>
            <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor">
              {pausedUI.value ? <path d="M8 5l11 7-11 7z" /> : <path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" />}
            </svg>
          </button>
          {/*
            **一次 IPC 完成相对跳转**（v3.2.0）：原来 `seekBy` 先 `await mpv:state`
            再发 `mpv:seek`，两次往返 ≈ 300ms，连点还会互相覆盖。
            现在走 `mpv:seekBy`，由 mpv 原生 `seek <delta> relative` 算落点。
          */}
          <button className="btn btn-ghost h-8 px-2 text-[11.5px]"
            onClick={() => void bridge().invoke('mpv:seekBy', -5)}>−5s</button>
          <button className="btn btn-ghost h-8 px-2 text-[11.5px]"
            onClick={() => void bridge().invoke('mpv:seekBy', 5)}>+5s</button>

          <span className="ml-1 text-[11px] tabular-nums" style={{ color: 'var(--ink-soft)' }}>
            {fmt(pos)} / {dur > 0 ? fmt(dur) : '--:--'}
          </span>

          <span className="mx-1 min-w-0 flex-1" />

          {/* 音量 */}
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none"
            stroke="var(--ink-mute)" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
            <path d="M11 5L6.5 9H3v6h3.5L11 19z" />
            <path d="M15.5 8.8a4.5 4.5 0 0 1 0 6.4" />
          </svg>
          <VolumeSlider
            value={state?.volume ?? 100}
            onChange={(v) => void bridge().invoke('mpv:setVolume', v as never)}
          />
          <button className="btn btn-ghost h-8 w-8 px-0" title="静音"
            onClick={() => {
              /** 0ms 翻转图标 */
              const next = !mutedUI.value;
              mutedUI.set(next);
              void bridge().invoke('mpv:setMuted', next);
            }}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none"
              stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
              <path d="M11 5L6.5 9H3v6h3.5L11 19z" />
              {mutedUI.value ? (
                <path d="M16 9.5l5 5M21 9.5l-5 5" />
              ) : (
                <path d="M15.5 8.8a4.5 4.5 0 0 1 0 6.4" />
              )}
            </svg>
          </button>

          {/* HUD 菜单入口（走 HUD：mpv 是原生窗口，会盖住主窗口 HTML） */}
          <button className="btn btn-ghost h-8 px-2 text-[11.5px]" title="倍速"
            onClick={() => void openMenu('speed')}>{fmtSpeed(state?.speed ?? 1)}</button>
          {/*
            **画质按钮**：直接显示当前档位名（v3.3.0）。
            原来写死「画质」—— 用户根本不知道自己现在看的是哪一档。
            只有 1 档时标「·单档」，点开菜单会明确说明"该影片暂无转码档"。
          */}
          <button
            className="btn btn-ghost h-8 px-2 text-[11.5px]"
            data-role="quality-btn"
            data-selected={qc.selected}
            title={qc.qualities.length > 1
              ? `当前 ${curQualityLabel}（共 ${qc.qualities.length} 档）`
              : '画质（该影片只有原画一档）'}
            onClick={() => void openMenu('quality')}
          >
            {curQualityLabel}{qc.qualities.length <= 1 ? '·单档' : ''}
          </button>
          {/*
            **「切流畅档」= 真的切一跳，不是打开菜单**（v3.3.0 核心修复）。
            真机反馈："点不点都没区别"—— 旧实现只是 `openMenu('quality')`，
            而菜单里只有「原画」一项，用户点了自然什么都没发生。
            现在：直接调 `quark:setQuality` 切到 1080P/720P 转码档并续播。
            没有转码档时按钮灰置，点击给出明确中文提示（绝不静默）。
          */}
          {bigBitrate ? (
            <button
              data-role="quality-suggest"
              className="btn h-8 rounded-lg px-2 text-[11px] font-medium"
              style={{
                background: 'var(--accent-soft)',
                color: 'var(--accent)',
                border: '1px solid var(--accent-line)',
                opacity: switching ? 0.6 : 1,
              }}
              title={onTranscode
                ? '切回原画（最高画质）'
                : smoothTarget
                  ? `切到 ${smoothTarget.label} 流畅档并续播`
                  : '该影片暂无夸克转码流畅档'}
              onClick={() => {
                if (switching) return;
                if (onTranscode) { void switchQuality('original', '原画'); return; }
                if (!smoothTarget) {
                  props.onToast('该影片暂无夸克转码流畅档，仅支持原画', 'error');
                  return;
                }
                void switchQuality(smoothTarget.id, smoothTarget.label);
              }}
            >{switching ? '切换中…' : onTranscode ? '切回原画' : '切流畅档'}</button>
          ) : null}
          {/*
            **「增强」入口**（v3.3.0）：补帧 / 锐化 / 超分 / 去色带 / 色彩 / HDR。
            弹窗画在 HUD 上（mpv 原生窗口会盖住这一层）。
          */}
          <button
            className="btn btn-ghost h-8 px-2 text-[11.5px]"
            data-role="enhance-btn"
            title="画面增强（Windows 丝滑补帧 / 锐化 / 超分 / 去色带 / 色彩 / HDR）"
            onClick={() => void openMenu('enhance')}
          >增强</button>
          <button className="btn btn-ghost h-8 px-2 text-[11.5px]" title="音轨"
            onClick={() => void openMenu('audio')}>音轨</button>
          <button className="btn btn-ghost h-8 px-2 text-[11.5px]" title="字幕"
            onClick={() => void openMenu('subtitle')}>字幕</button>

          <button className="btn btn-ghost h-8 w-8 px-0"
            title={props.rightOpen ? '收起选集' : '展开选集'}
            onClick={props.onToggleRight}>
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none"
              stroke="currentColor" strokeWidth="1.7" strokeLinecap="round">
              <rect x="3" y="4.5" width="18" height="15" rx="2.5" />
              <path d="M15 4.5v15" />
            </svg>
          </button>
          {/* 全屏：克制的图标按钮（用户明确不喜欢实心蓝块） */}
          <button className="btn btn-ghost h-8 w-8 px-0" title="全屏"
            onClick={() => void bridge().invoke('stage:setFullscreen', true)}>
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none"
              stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />
            </svg>
          </button>
        </div>
      </div>
    </div>
  );
}

/* ---------------- 小工具 ---------------- */

async function openMenu(kind: HudMenuKind): Promise<void> {
  await bridge().invoke('ui:openHudMenu', {
    kind, anchorDip: { left: 0, top: 0, width: 0, height: 0 } as never,
  });
}

function fmt(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '00:00';
  const s = Math.floor(sec % 60);
  const m = Math.floor((sec / 60) % 60);
  const h = Math.floor(sec / 3600);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function fmtSpeed(r: number): string {
  return Math.abs(r - 1) < 0.01 ? '倍速' : `${r}×`;
}

function shortTitle(p: string): string {
  const base = String(p || '').replace(/^.*[\\/]/, '');
  return base.length > 56 ? base.slice(0, 54) + '…' : base;
}

/** 首帧前的加载文案（分阶段，让等待有"进度感"） */
function stageHint(title: string): string {
  const t = String(title || '');
  if (!t) return '正在准备播放…';
  if (/\.(mp4|mkv|avi|mov|webm|ts|m2ts|flv|wmv|m4v)$/i.test(t)) return '正在打开本地视频…';
  return '正在解析夸克原画直链…';
}

/**
 * 分辨率 → 档位文案。
 *
 * ⚠ **必须同时看宽和高**：影院宽银幕影片高度被裁得很低，
 * 只看高度会把 `3840×1608` 判成 1080P（用户截图实锤）。
 * 3840 宽的片子在观感上就是 4K，档位标签必须认这个。
 */
function localQualityLabel(s: PlaybackState | null): string {
  const w = s?.width ?? 0;
  const h = s?.height ?? 0;
  if (w >= 3800 || h >= 2100) return '4K';
  if (w >= 2500 || h >= 1400) return '2K';
  if (w >= 1900 || h >= 1000) return '1080P';
  if (w >= 1200 || h >= 700) return '720P';
  if (h >= 540) return '高清';
  if (w > 0 || h > 0) return '标清';
  return '原画';
}

/** 直播画质菜单（保留导出，HUD 有自己的实现；这里不再使用） */
export function LiveQualityMenu(_p: {
  live: LivePlayMeta;
  current?: LiveQuality | undefined;
  onToast: (text: string, kind?: 'info' | 'error') => void;
}): JSX.Element {
  return <></>;
}
