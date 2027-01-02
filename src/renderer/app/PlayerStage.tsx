import type { JSX } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PlaybackState } from '../../shared/types';
import { dipRect } from '../../shared/types';
import { decodeHtmlEntities } from '../../shared/html-entities';
import type {
  AudioPresetMode, HudMenuKind, LivePlayMeta, LiveQuality, ShareBrowseContext, ShareBrowsePage, ShareEpisode, VideoAspectMode,
} from '../../shared/ipc-contract';
import type { HistoryEntry } from '../../shared/library';
import { bridge } from './bridge';
import { bumpRender } from './perf-probe';
import { EnhancePanel } from './EnhancePanel';
import { SubtitlePanel } from './SubtitlePanel';
import { PlayerSettingsPanel } from './PlayerSettingsPanel';
import {
  decideAutoSkip, readPlayerPrefs, readSeriesSkip, savePlayerPrefs, saveSeriesSkip, seriesSkipKey,
  type SeriesSkipConfig,
} from './player-prefs';
import { ProgressBar, VolumeSlider } from './ProgressBar';
import { LiveProgressStrip } from './LiveProgressStrip';
import { WatchPartyPill } from './WatchPartyPill';
import { useOptimisticBool } from './use-optimistic';
import {
  formatEpisodeTile,
  readEpisodeViewMode,
  saveEpisodeViewMode,
  type EpisodeViewMode,
} from '../player/episode-display';

/**
 * **右侧栏互斥态**（v3.7.1；v4.2.1 加 `subtitle`）。
 *
 * 窗口态的「画面增强」从透明 HUD 浮窗**迁回主窗口原生抽屉**：
 * mpv 是独立原生窗口，按 Airspace 规则永远盖在 HTML 之上，HUD 浮窗
 * 还要跟它抢 z 序（真机残留过"面板看得见、按钮点不动"）。
 * 原生抽屉 + mpv 让位是零冲突解：没有任何叠加，100% 可点。
 *
 * **字幕（v4.2.1）同理迁进原生抽屉**：HUD 是 `focusable: false` 的透明窗，
 * 鼠标点得进、键盘打不了字 —— 在线搜字幕的输入框在 HUD 上等于废的
 * （中文输入法完全不能用）。主窗口天然可聚焦，输入框在这里才真正好用。
 */
export type PlayerRightPanel = 'none' | 'episodes' | 'enhance' | 'subtitle' | 'settings';

export interface PlayerStageProps {
  readonly stageRef: React.RefObject<HTMLDivElement>;
  readonly state: PlaybackState | null;
  readonly title: string;
  readonly fullscreen: boolean;
  /** 当前右侧栏（互斥：无 / 选集 / 画面增强） */
  readonly rightPanel: PlayerRightPanel;
  readonly onSetRightPanel: (p: PlayerRightPanel) => void;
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
   * **回到首页**（v4.1.0 新增，与 `onBack` 语义分离）。
   *
   * `onBack` = 回到起播前的**精确位置**（含详情抽屉 + 抽屉里的搜盘列表），
   * 用户可以直接换另一条源接着播。
   * `onGoHome` = 停播 + 清空搜索/关闭抽屉，直接落**发现大厅主页面**。
   */
  readonly onGoHome?: () => void;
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
  /** 当前分享的文件夹上下文（支持右侧选集抽屉直接进入 001-176 等子文件夹） */
  readonly shareBrowse?: ShareBrowseContext | null;
  /** 从右侧选集抽屉切换到别的文件夹后起播其中某集 */
  readonly onPlayBrowsedEpisode?: (opts: {
    readonly page: ShareBrowsePage;
    readonly index: number;
    readonly mediaTitle?: string;
    readonly origin?: 'quark' | 'discover' | 'library';
  }) => void;
  /** 正在切换的集下标（v4.0.2）：0ms 高亮 + 行内转圈，不再干等 5~8 秒 */
  readonly epPending?: number | null;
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
  bumpRender('PlayerStage');
  const { state } = props;
  const pos = state?.positionSec ?? 0;
  const dur = state?.durationSec ?? 0;
  const ready = !!state?.ready;
  const episodes = props.episodes ?? [];
  /** 多集或含可切目录（子文件夹/多级面包屑）时显示选集抽屉，与 App.tsx 的 railOccupies 严格同源 */
  const canEpisodes = episodes.length > 1
    || Boolean(props.shareBrowse && (props.shareBrowse.folders.length > 0 || props.shareBrowse.crumbs.length > 1));
  /** 当前右侧栏；选集态在无选集且无文件夹时自动落回 none */
  const panel: PlayerRightPanel = props.rightPanel === 'episodes' && !canEpisodes
    ? 'none'
    : props.rightPanel;
  const showRail = panel === 'episodes';

  /* ---- 右侧选集抽屉的文件夹浏览态与视图偏好（v4.4.0 / v4.6.15 与全屏 HUD 统一） ---- */
  const [railBrowse, setRailBrowse] = useState<ShareBrowsePage | null>(null);
  const [railLoading, setRailLoading] = useState(false);
  const [railError, setRailError] = useState('');
  const [railFilter, setRailFilter] = useState('');
  const [railViewMode, setRailViewMode] = useState<EpisodeViewMode>(() => readEpisodeViewMode(episodes.length));
  const railSeqRef = useRef(0);
  const railListRef = useRef<HTMLDivElement | null>(null);

  /* ---- v5.1.0：画中画、截图、比例、音效、按剧片头片尾跳过、本地观影进度 ---- */
  const [pipOn, setPipOn] = useState(false);
  const [shotBusy, setShotBusy] = useState(false);
  const [playerPrefs, setPlayerPrefs] = useState(() => readPlayerPrefs());
  const skipKey = useMemo(
    () => seriesSkipKey(props.title, props.shareBrowse?.shareId),
    [props.title, props.shareBrowse?.shareId],
  );
  const [skipCfg, setSkipCfg] = useState<SeriesSkipConfig>(() => readSeriesSkip(skipKey));
  useEffect(() => { setSkipCfg(readSeriesSkip(skipKey)); }, [skipKey]);

  const [wpConnected, setWpConnected] = useState(false);
  useEffect(() => {
    let alive = true;
    void bridge().invoke('party:state')
      .then((s) => { if (alive) setWpConnected(s.status === 'connected'); })
      .catch(() => { /* */ });
    const off = bridge().on('evt:watchParty', (s) => {
      if (alive) setWpConnected(s.status === 'connected');
    });
    return () => { alive = false; try { off(); } catch { /* */ } };
  }, []);

  /** 本地观看历史进度映射（零网盘额外请求，严守防封号红线） */
  const [watchedMap, setWatchedMap] = useState<ReadonlyMap<string, { percent: number; duration: number }>>(() => new Map());
  useEffect(() => {
    let alive = true;
    void bridge().invoke('library:history')
      .then((list: readonly HistoryEntry[]) => {
        if (!alive || !Array.isArray(list)) return;
        const m = new Map<string, { percent: number; duration: number }>();
        for (const h of list) {
          const rec = { percent: Math.max(0, Math.min(100, Math.round(h.percent || 0))), duration: Number(h.duration) || 0 };
          if (h.episodeFid) m.set(`fid:${h.episodeFid}`, rec);
          if (h.fid) m.set(`fid:${h.fid}`, rec);
          if (h.episodeName) m.set(`name:${h.episodeName.trim().toLowerCase()}`, rec);
        }
        setWatchedMap(m);
      })
      .catch(() => { /* */ });
    return () => { alive = false; };
  }, [props.title, props.epIndex]);

  const watchedOf = useCallback((ep: { readonly fid: string; readonly name: string }): { percent: number; duration: number } | null => {
    return watchedMap.get(`fid:${ep.fid}`)
      ?? watchedMap.get(`name:${ep.name.trim().toLowerCase()}`)
      ?? null;
  }, [watchedMap]);

  /** 应用已保存的画面比例与音效模式（新集就绪时自动同步一次） */
  useEffect(() => {
    if (!ready) return;
    if (playerPrefs.aspect !== 'auto') {
      void bridge().invoke('mpv:setAspect', playerPrefs.aspect).catch(() => { /* */ });
    }
    if (playerPrefs.audioPreset !== 'standard') {
      void bridge().invoke('mpv:setAudioPreset', playerPrefs.audioPreset).catch(() => { /* */ });
    }
  }, [ready, props.title, props.epIndex, playerPrefs.aspect, playerPrefs.audioPreset]);

  /** 退播或进全屏时自动关闭画中画小窗 */
  useEffect(() => {
    if (props.fullscreen && pipOn) setPipOn(false);
  }, [props.fullscreen, pipOn]);
  useEffect(() => () => {
    void bridge().invoke('stage:setPip', false).catch(() => { /* */ });
  }, []);

  /** 自动跳过片头 / 片尾连播（一起看连接期间强制静音不介入） */
  const skipStateRef = useRef({ key: '', introDone: false, outroDone: false });
  const curEpKey = `${props.title}:${props.epIndex ?? 0}`;
  if (skipStateRef.current.key !== curEpKey) {
    skipStateRef.current = { key: curEpKey, introDone: false, outroDone: false };
  }
  const onSelectEpisodeRef = useRef(props.onSelectEpisode);
  onSelectEpisodeRef.current = props.onSelectEpisode;
  const onToastRef = useRef(props.onToast);
  onToastRef.current = props.onToast;
  useEffect(() => {
    if (skipCfg.introSec <= 0 && !skipCfg.autoNext) return;
    const hasNext = episodes.length > 1 && (props.epIndex ?? 0) < episodes.length - 1 && !!onSelectEpisodeRef.current;
    const off = bridge().on('evt:state', (s) => {
      if (!s.ready) return;
      /* v5.2.0：支持 outroSec === 0 时自然播完 EOF 自动连播下一集（mpv 开启 --keep-open=yes，播完会停在片尾） */
      if (
        skipCfg.autoNext
        && skipCfg.outroSec <= 0
        && hasNext
        && !wpConnected
        && !skipStateRef.current.outroDone
        && s.durationSec > 10
        && s.positionSec >= s.durationSec - 0.8
        && (!s.playing || s.paused)
      ) {
        skipStateRef.current.outroDone = true;
        const nextIdx = (props.epIndex ?? 0) + 1;
        onToastRef.current('本集已播完，自动连播下一集…');
        onSelectEpisodeRef.current?.(nextIdx);
        return;
      }
      if (!s.playing || s.paused) return;
      const decision = decideAutoSkip({
        posSec: s.positionSec,
        durSec: s.durationSec,
        introSec: skipCfg.introSec,
        outroSec: skipCfg.outroSec,
        autoNext: skipCfg.autoNext,
        hasNextEpisode: hasNext,
        watchPartyConnected: wpConnected,
        introHandled: skipStateRef.current.introDone,
        outroHandled: skipStateRef.current.outroDone,
      });
      if (decision === 'skip-intro') {
        skipStateRef.current.introDone = true;
        void bridge().invoke('mpv:seek', skipCfg.introSec);
        onToastRef.current(`已自动跳过片头（${fmt(skipCfg.introSec)}）`);
      } else if (decision === 'next-episode') {
        skipStateRef.current.outroDone = true;
        const nextIdx = (props.epIndex ?? 0) + 1;
        onToastRef.current('到达片尾，自动连播下一集…');
        onSelectEpisodeRef.current?.(nextIdx);
      }
    });
    return () => { try { off(); } catch { /* */ } };
  }, [skipCfg, wpConnected, episodes.length, props.epIndex]);

  const handleScreenshot = useCallback(async () => {
    if (shotBusy) return;
    setShotBusy(true);
    try {
      const r = await bridge().invoke('mpv:screenshot', props.title);
      if (!r.ok) {
        props.onToast(r.error.message, 'error');
        return;
      }
      props.onToast(r.data.copied ? '截图已保存到「图片/星幕截图」并复制到剪贴板' : `截图已保存：${r.data.path}`);
    } catch (e) {
      props.onToast(e instanceof Error ? e.message : String(e), 'error');
    } finally {
      setShotBusy(false);
    }
  }, [shotBusy, props]);

  const handleTogglePip = useCallback(async () => {
    const next = !pipOn;
    try {
      const r = await bridge().invoke('stage:setPip', next);
      if (!r.ok) {
        props.onToast(r.error.message, 'error');
        return;
      }
      setPipOn(r.data.pip);
      if (r.data.pip && panel !== 'none') props.onSetRightPanel('none');
      props.onToast(r.data.pip ? '已开启画中画置顶小窗' : '已退出画中画小窗');
    } catch (e) {
      props.onToast(e instanceof Error ? e.message : String(e), 'error');
    }
  }, [pipOn, panel, props]);

  const handleChangeAspect = useCallback(async (mode: VideoAspectMode) => {
    const next = savePlayerPrefs({ aspect: mode });
    setPlayerPrefs(next);
    const r = await bridge().invoke('mpv:setAspect', mode);
    if (!r.ok) props.onToast(r.error.message, 'error');
  }, [props]);

  const handleChangeAudioPreset = useCallback(async (preset: AudioPresetMode) => {
    const next = savePlayerPrefs({ audioPreset: preset });
    setPlayerPrefs(next);
    const r = await bridge().invoke('mpv:setAudioPreset', preset);
    if (!r.ok) props.onToast(r.error.message, 'error');
  }, [props]);

  const cycleAudioPreset = useCallback(() => {
    const order: readonly AudioPresetMode[] = ['standard', 'vocal', 'cinema'];
    const curIdx = order.indexOf(playerPrefs.audioPreset);
    const next = order[(curIdx + 1) % order.length]!;
    const label = next === 'vocal' ? '人声清晰' : next === 'cinema' ? '影院低音' : '标准音效';
    void handleChangeAudioPreset(next);
    props.onToast(`音效模式已切换为「${label}」`);
  }, [playerPrefs.audioPreset, handleChangeAudioPreset, props]);

  const audioPresetLabel = playerPrefs.audioPreset === 'vocal'
    ? '人声清晰'
    : playerPrefs.audioPreset === 'cinema' ? '影院低音' : '标准音效';

  const handleChangeSkip = useCallback((patch: Partial<SeriesSkipConfig>) => {
    setSkipCfg(saveSeriesSkip(skipKey, patch));
  }, [skipKey]);

  const switchRailViewMode = useCallback((next: EpisodeViewMode) => {
    setRailViewMode(next);
    saveEpisodeViewMode(next);
  }, []);

  useEffect(() => {
    railSeqRef.current += 1;
    setRailBrowse(null);
    setRailLoading(false);
    setRailError('');
    setRailFilter('');
  }, [props.shareBrowse?.shareId, props.shareBrowse?.pdirFid]);

  const browseRailDir = useCallback(async (opts: {
    readonly pdirFid: string;
    readonly folderName?: string;
    readonly crumbs?: readonly { readonly fid: string; readonly name: string }[];
    readonly noAutoUnwrap?: boolean;
  }) => {
    const base = railBrowse ?? props.shareBrowse;
    if (!base) return;
    const seq = ++railSeqRef.current;
    setRailLoading(true);
    setRailError('');
    try {
      const r = await bridge().invoke('quark:browseShare', {
        shareId: base.shareId,
        passcode: base.passcode,
        stoken: base.stoken,
        pdirFid: opts.pdirFid,
        ...(opts.folderName ? { folderName: opts.folderName } : {}),
        crumbs: opts.crumbs ?? base.crumbs,
        ...(opts.noAutoUnwrap ? { noAutoUnwrap: true } : {}),
      });
      if (seq !== railSeqRef.current) return;
      if (!r.ok) {
        setRailError(r.error.message);
        return;
      }
      setRailFilter('');
      if (props.shareBrowse && r.data.pdirFid === props.shareBrowse.pdirFid) {
        setRailBrowse(null);
      } else {
        setRailBrowse(r.data);
      }
    } catch (e) {
      if (seq !== railSeqRef.current) return;
      setRailError(e instanceof Error ? e.message : String(e));
    } finally {
      if (seq === railSeqRef.current) setRailLoading(false);
    }
  }, [railBrowse, props.shareBrowse]);

  const railCrumbs = railBrowse?.crumbs ?? props.shareBrowse?.crumbs ?? [];
  const railFolders = railBrowse?.folders ?? props.shareBrowse?.folders ?? [];
  const railVideos = railBrowse ? railBrowse.videos : episodes;
  const viewingOtherFolder = railBrowse !== null;
  const railKw = railFilter.trim().toLowerCase();
  const filteredRailFolders = useMemo(
    () => (railKw ? railFolders.filter((f) => f.name.toLowerCase().includes(railKw)) : railFolders),
    [railFolders, railKw],
  );
  const filteredRailVideos = useMemo(() => {
    const list = railVideos.map((v, i) => ({ v, i, fmt: formatEpisodeTile(v.name, i) }));
    if (!railKw) return list;
    return list.filter(
      ({ v, i, fmt }) => v.name.toLowerCase().includes(railKw)
        || fmt.cleanName.toLowerCase().includes(railKw)
        || fmt.shortBadge.toLowerCase().includes(railKw)
        || String(i + 1).includes(railKw),
    );
  }, [railVideos, railKw]);

  useEffect(() => {
    if (!showRail) return;
    const el = railListRef.current?.querySelector<HTMLElement>('[data-active="true"]');
    el?.scrollIntoView({ block: 'nearest' });
  }, [showRail, railViewMode, props.epIndex, viewingOtherFolder]);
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
  /**
   * **「← 返回上一层」的落点说明**（v4.1.0：按钮文案已固定，这里只做 title）。
   *
   * 用户在发现大厅从详情抽屉起播，回来必须回到**那个抽屉**（连带搜盘列表），
   * 才能直接换一条源接着播 —— 所以标题要写清"我的片源列表还在"。
   */
  const backTitle = props.origin === 'discover'
    ? '返回上一个位置（保留刚才的电影详情与搜盘片源）'
    : props.origin === 'library' ? '返回观看记录（保留刚才浏览的位置）'
      : '返回网盘（保留刚才浏览的目录与位置）';

  /**
   * **顶栏片名必须先解 HTML 实体**（v4.2.2）。
   *
   * 豆瓣来的片名带实体转义：`La Bataille De Gaulle J&#39;écris ton nom`
   * 真机顶栏里就是这串原始字符（截图实锤）。`decodeHtmlEntities` 在
   * 主进程的 `displayTitleOf` 里已经解过一次，但渲染层从 history /
   * 收藏 / 分享包名里拿到的 title 可能没走过那条路 —— 这里再兜一次。
   */
  const displayTitle = useMemo(() => decodeHtmlEntities(String(props.title || '')).trim(), [props.title]);
  const currentEpisodeFile = useMemo(() => {
    const idx = props.epIndex ?? 0;
    const ep = episodes[idx];
    return ep?.name ? ep.name.replace(/^.*[\\/]/, '').trim() : '';
  }, [episodes, props.epIndex]);
  const topbarTitle = currentEpisodeFile || shortTitle(displayTitle) || '未命名影片';
  const currentFolderTitle = useMemo(() => {
    const lastCrumb = railCrumbs.length > 0 ? railCrumbs[railCrumbs.length - 1]?.name : '';
    return lastCrumb || shortTitle(displayTitle) || '当前列表';
  }, [railCrumbs, displayTitle]);

  /* ============================================================
     v3.3.0：画质档位（真能切、看得见、有反馈）
     ============================================================ */

  /**
   * 夸克画质档位 + 当前档。
   *
   * **v4.2.0：从"无限 2.5s 轮询"改成"初始读一次 + 事件驱动 + 收敛即停"**。
   *
   * 旧实现在整个播放期间每 2.5 秒打一次 `quark:playMeta`，而它要跨进程拉
   * 剧集元数据 —— 播一部两小时的片子就是几千次无效 IPC。
   * 实际上只有一个场景需要轮询兜底：**起播时只有「原画」，后台补拉的
   * 转码档几秒后才到货**。所以：
   *   · 挂载/切集时读一次；
   *   · `evt:quarkQuality` 事件到达就立刻更新（主进程到货那一刻主动推）；
   *   · 若第一次读回来只有 ≤1 档（原画），**最多再补轮询 6 次（15 秒）**；
   *     拿到多档 或 15 秒到点 → 立刻停表，此后只靠事件。
   *   · 本地视频（没有夸克播放态）第一次就 `null` → 直接不启动轮询。
   */
  const [qc, setQc] = useState<{
    qualities: readonly { id: string; label: string }[];
    selected: string;
  }>({ qualities: [], selected: 'original' });
  useEffect(() => {
    let alive = true;
    void bridge().invoke('quark:playMeta')
      .then((m) => {
        if (!alive) return;
        if (m) setQc({ qualities: m.qualities, selected: m.selectedQuality });
        else setQc({ qualities: [], selected: 'original' });
      })
      .catch(() => { if (alive) setQc({ qualities: [], selected: 'original' }); });
    const off = bridge().on('evt:quarkQuality', (u) => {
      if (!alive) return;
      setQc({ qualities: u.qualities, selected: u.selectedQuality });
    });
    return () => {
      alive = false;
      try { off(); } catch { /* */ }
    };
  }, [props.title, props.epIndex, props.parsing]);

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
   * **增强按钮的小蓝点**（v4.2.0：**零定时器**）。
   *
   * 旧实现每 2.5 秒打一次 `fx:get`，只为算一个布尔值 —— 整个播放期间
   * 白烧几千次 IPC。现在：
   *   · 挂载时读 1 次拿初值；
   *   · 之后只靠 `evt:fx`（主进程在 `fx:set` 后主动推，含 HUD 里改的）；
   *   · 没有任何 setInterval。
   * 而且主进程在 `stage:hideHud` 等路径上也会推 `evt:fx`，不会漏。
   */
  const [fxDot, setFxDot] = useState(false);
  useEffect(() => {
    let alive = true;
    const apply = (s: { smoothMotion?: string } | null): void => {
      if (!alive || !s) return;
      setFxDot(Boolean(s.smoothMotion && s.smoothMotion !== 'off'));
    };
    void bridge().invoke('fx:get').then(apply).catch(() => { /* 没就绪 */ });
    const off = bridge().on('evt:fx', (s) => apply(s as { smoothMotion?: string } | null));
    return () => { alive = false; try { off(); } catch { /* */ } };
  }, []);
  /**
   * **中央瞬态「播放/暂停」图标**（v3.3.0）。
   *
   * 状态真正翻转就浮一次（320ms 后开始淡出、520ms 移除），
   * 每次点击画面 / 按空格 / 点底栏按钮都会有反馈。
   */
  const [pauseFlash, setPauseFlash] = useState<{ paused: boolean; on: boolean } | null>(null);
  const prevPausedRef = useRef<boolean | null>(null);
  useEffect(() => {
    const paused = !!state?.paused;
    const prev = prevPausedRef.current;
    prevPausedRef.current = paused;
    if (prev === null || prev === paused) return;
    setPauseFlash({ paused, on: true });
    const t1 = window.setTimeout(() => setPauseFlash((f) => (f ? { ...f, on: false } : f)), 320);
    const t2 = window.setTimeout(() => setPauseFlash(null), 520);
    return () => { window.clearTimeout(t1); window.clearTimeout(t2); };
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

  /* ============================================================
     v3.6.0：底栏菜单（同键 Toggle + 按按钮真实位置对齐）
     ============================================================ */

  /** 当前打开着的菜单；`null` = 没有菜单 */
  const [activeMenu, setActiveMenu] = useState<HudMenuKind | null>(null);
  /** v5.2.0：预览时间由 LiveProgressStrip DOM ref 直写（0 React 重渲染），保持回调签名稳定 */
  const setPreviewSec = useCallback((_sec: number | null): void => {}, []);
  /** 音量按钮徽标用的乐观值 */
  const volumeUI = state?.volume ?? 100;
  const mutedNow = mutedUI.value || volumeUI === 0;
  /** 补帧或锐化开着 → 增强按钮带小蓝点 */
  const fxActive = fxDot;

  /**
   * **打开/关闭菜单**（同键 Toggle）。
   *
   * `anchorDip` 传**被点按钮的真实矩形**（相对底栏/HUD 的左上角），
   * HUD 据此把菜单对齐到按钮正上方，而不是一律堆在最右边。
   *
   * ⚠ HUD 是**整块舞台大小的浮层**，主窗口的按钮坐标与 HUD 的坐标原点
   * 都取"内容区左上角"，所以这里直接用 `getBoundingClientRect()` 的值，
   * 不需要再换算 DIP（Electron 的 `getBoundingClientRect` 已经是 CSS 像素 = DIP）。
   */
  const toggleMenu = useCallback((kind: HudMenuKind, el: HTMLElement | null): void => {
    const isOpen = activeMenu === kind;
    setActiveMenu(isOpen ? null : kind);
    if (isOpen) {
      void bridge().invoke('ui:closeMenus');
      return;
    }
    const r = el?.getBoundingClientRect();
    const anchor = r
      ? dipRect(r.left, r.top, r.width, r.height)
      : dipRect(0, 0, 0, 0);
    void bridge().invoke('ui:openHudMenu', { kind, anchorDip: anchor, toggleOff: false });
  }, [activeMenu]);

  /**
   * **增强按钮（v3.7.1）**：窗口态切原生右侧抽屉，全屏态才走 HUD 浮层。
   *
   * 全屏时主窗口的 HTML 被 mpv 整块盖住，只能画在 HUD 上；
   * 窗口态有原生抽屉这条路，就不再依赖 HUD 的 z 序了 ——
   * 真机"面板看得见、按钮点不动"就是 HUD 与 mpv 抢 z 序造成的。
   */
  const toggleEnhance = useCallback((el: HTMLElement | null): void => {
    if (props.fullscreen) {
      toggleMenu('enhance', el);
      return;
    }
    if (activeMenu) {
      setActiveMenu(null);
      void bridge().invoke('ui:closeMenus');
    }
    if (panel === 'enhance') {
      void bridge().invoke('ui:closeMenus');
      props.onSetRightPanel('none');
      return;
    }
    props.onSetRightPanel('enhance');
  }, [activeMenu, panel, props, toggleMenu]);

  /**
   * **字幕按钮（v4.2.1）**：窗口态切原生右侧抽屉，全屏态才走 HUD 浮层。
   *
   * 与「增强」完全同口径 —— 窗口态必须用原生抽屉，因为 HUD 是
   * `focusable: false` 的透明窗：鼠标点得进，键盘（含中文输入法）打不了字，
   * 在线搜字幕的输入框在 HUD 上等于废的。
   */
  const toggleSubtitle = useCallback((el: HTMLElement | null): void => {
    if (props.fullscreen) {
      toggleMenu('subtitle', el);
      return;
    }
    if (activeMenu) {
      setActiveMenu(null);
      void bridge().invoke('ui:closeMenus');
    }
    if (panel === 'subtitle') {
      void bridge().invoke('ui:closeMenus');
      props.onSetRightPanel('none');
      return;
    }
    props.onSetRightPanel('subtitle');
  }, [activeMenu, panel, props, toggleMenu]);

  /**
   * **点底栏空白 / 顶栏 / 侧栏 → 秒关菜单**。
   *
   * 用一个 document 级 pointerdown 捕获阶段监听：菜单开着时，
   * 任何不是"菜单按钮本身"的点击都立刻关。HUD 那层的透明背景由
   * `hud:menuChanged(false)` + `ui:closeMenus` 那一路负责（见 Hud.tsx）。
   *
   * v4.0.3：**窗口态的「画面增强」面板同样点外即收** ——
   * 点面板内部或「增强」按钮本身不算"点外"，点视频区/底栏/侧栏都收。
   */
  const toggleSettings = useCallback((): void => {
    if (activeMenu) {
      setActiveMenu(null);
      void bridge().invoke('ui:closeMenus');
    }
    props.onSetRightPanel(panel === 'settings' ? 'none' : 'settings');
  }, [activeMenu, panel, props]);

  useEffect(() => {
    const sideOpen = panel === 'enhance' || panel === 'subtitle' || panel === 'settings';
    if (!activeMenu && !sideOpen) return;
    const onDown = (e: PointerEvent): void => {
      const t = e.target as HTMLElement | null;
      if (t && (t.closest('[data-role="watch-party-modal"]') || t.closest('[data-role="share-browser-modal"]') || t.closest('[data-role="pan-sources-dialog"]') || t.closest('[data-role="toast"]'))) return;
      if (activeMenu && !(t && t.closest('[data-menu-btn]'))) {
        setActiveMenu(null);
        void bridge().invoke('ui:closeMenus');
      }
      if (sideOpen) {
        if (t && (t.closest('[data-role="right-panel"]')
          || t.closest('[data-role="enhance-btn"]')
          || t.closest('[data-role="subtitle-btn"]')
          || t.closest('[data-role="settings-btn"]')
          || t.closest('[data-role="player-bottombar"]')
          || t.closest('[data-role="stage-topbar"]')
          || t.closest('[data-menu-btn]'))) return;
        props.onSetRightPanel('none');
      }
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [activeMenu, panel, props.onSetRightPanel]);

  const panelRef = useRef(panel);
  panelRef.current = panel;
  /** HUD 那边自己关了菜单（Esc / 点 HUD 空白 / 点视频画面）→ 窗口态高亮与增强/字幕/设置抽屉一起落下（保留选集栏） */
  useEffect(() => {
    const off = bridge().on('evt:closeMenu', () => {
      setActiveMenu(null);
      if (panelRef.current === 'enhance' || panelRef.current === 'subtitle' || panelRef.current === 'settings') {
        props.onSetRightPanel('none');
      }
    });
    return () => { try { off(); } catch { /* */ } };
  }, [props.onSetRightPanel]);

  /**
   * **把右侧功能抽屉开合同步给主进程**（v4.0.4 / v5.1.0）。
   */
  useEffect(() => {
    void bridge().invoke('stage:sidePanel', panel === 'enhance' || panel === 'subtitle' || panel === 'settings').catch(() => { /* */ });
  }, [panel]);

  return (
    <div className="flex h-full min-h-0 flex-col" style={{ background: '#000' }}>
      {/* ================= 顶部操作栏（44px：1:1 夸克极简哑光黑顶栏，无厚重边框，左右按钮显式 no-drag 100% 可点） ================= */}
      <div
        className="pbar-top app-drag shrink-0"
        data-role="stage-topbar"
        style={props.fullscreen ? undefined : { paddingRight: 148 }}
      >
        <div className="app-no-drag flex shrink-0 items-center gap-0.5">
        <button
          className="pt-btn"
          data-role="stage-back-prev"
          title={backTitle}
          onClick={() => props.onBack?.()}
        >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none"
              stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
              <path d="M15 6l-6 6 6 6" />
            </svg>
            返回上一层
          </button>
          <button
            className="pt-btn"
            data-role="stage-back-home"
            title="停止播放并回到发现大厅首页"
            onClick={() => props.onGoHome?.()}
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none"
              stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M4 10.5L12 4l8 6.5V20a1 1 0 0 1-1 1h-5v-6H10v6H5a1 1 0 0 1-1-1z" />
            </svg>
            回到首页
          </button>
          <span className="pt-sep" aria-hidden />
        </div>

        <div
          className="min-w-0 flex-1 truncate text-[13.5px] font-normal tracking-[0.01em]"
          style={{ color: '#e6eaf2' }}
          title={displayTitle ? `${displayTitle}${currentEpisodeFile && currentEpisodeFile !== displayTitle ? ` · ${currentEpisodeFile}` : ''}` : topbarTitle}
        >
          {currentEpisodeFile ? currentEpisodeFile : <>{shortTitle(displayTitle) || '未命名影片'}</>}
        </div>

        {/* 右：1:1 夸克极简图标区（一起看 · 低调分辨率 · 截图 · 画中画 · 侧栏开关 · |） */}
        <div className="app-no-drag flex shrink-0 items-center gap-1.5">
          <WatchPartyPill compact />
          {!ready ? (
            <span
              className="hidden items-center gap-1.5 px-1.5 text-[11px] sm:inline-flex"
              style={{ color: '#8f98a8' }}
            >
              <span className="stage-spinner stage-spinner--sm" style={{ borderTopColor: '#ffffff' }} />
              缓冲中
            </span>
          ) : (state?.width ?? 0) > 0 ? (
            <span
              className="hidden items-center gap-1.5 px-1 text-[10.5px] tabular-nums xl:inline-flex"
              style={{ color: '#5c6473' }}
            >
              <span>{curQualityLabel}</span>
              <span>{state!.width}×{state!.height}</span>
              {episodes.length > 1 ? (
                <span>{(props.epIndex ?? 0) + 1}/{episodes.length}</span>
              ) : null}
            </span>
          ) : null}

          <button
            className="pt-btn pt-btn--icon"
            data-role="screenshot-btn"
            disabled={!ready || shotBusy}
            title="截屏保存并复制到剪贴板 (S)"
            onClick={() => void handleScreenshot()}
          >
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none"
              stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
              <path d="M4 7.5h3l1.8-2.3h6.4L17 7.5h3A1.5 1.5 0 0 1 21.5 9v9.5A1.5 1.5 0 0 1 20 20H4a1.5 1.5 0 0 1-1.5-1.5V9A1.5 1.5 0 0 1 4 7.5z" />
              <circle cx="12" cy="13.5" r="3.4" />
            </svg>
          </button>

          <button
            className="pt-btn pt-btn--icon"
            data-role="pip-btn"
            data-active={pipOn}
            title={pipOn ? '退出画中画小窗' : '画中画置顶小窗'}
            onClick={() => void handleTogglePip()}
          >
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none"
              stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
              <rect x="3" y="4.5" width="18" height="15" rx="2.2" />
              <rect x="11.5" y="11" width="7" height="5.5" rx="1" fill="currentColor" stroke="none" />
            </svg>
          </button>

          <button
            className="pt-btn pt-btn--icon"
            data-active={panel !== 'none'}
            title={panel !== 'none' ? '收起右侧栏' : '展开右侧栏'}
            onClick={() => props.onSetRightPanel(panel !== 'none' ? 'none' : (canEpisodes ? 'episodes' : 'settings'))}
          >
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none"
              stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
              <rect x="3" y="4.5" width="18" height="15" rx="2.2" />
              <path d="M15 4.5v15" />
            </svg>
          </button>

          <span className="pt-sep" aria-hidden />
        </div>
      </div>

      {/* ================= 舞台 + 选集抽屉 ================= */}
      <div
        className="flex min-h-0 flex-1"
        /**
         * **拖入字幕文件自动挂载**（v4.2.2）。
         *
         * 用户从资源管理器把 `.srt/.ass/.ssa/.vtt/.zip` 拖到播放画面上
         * 是最自然的动作（PotPlayer/VLC 都这样）。这里只负责"接住 + 转给
         * 字幕抽屉的处理函数"：抽屉没开着就先打开它，再派发一个自定义
         * 事件让 `SubtitlePanel` 去调 `subtitle:mountPath`。
         *
         * `onDragOver` 必须 `preventDefault`，否则 drop 事件根本不会派发
         * （HTML5 DnD 规范要求）。
         */
        onDragOver={(e) => {
          if (!e.dataTransfer?.types?.includes('Files')) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = 'copy';
        }}
        onDrop={(e) => {
          const files = Array.from(e.dataTransfer?.files ?? []);
          if (!files.length) return;
          e.preventDefault();
          /** 有字幕类文件才接管（拖视频进来是另一条路，不抢）；必须阻止冒泡避免 window 监听把它当视频打开 */
          const sub = files.find((f) => /\.(srt|ass|ssa|vtt|zip)$/i.test(f.name));
          if (!sub) return;
          e.stopPropagation();
          /** 抽屉没开就先开：挂起待消费文件列表，避免抽屉未挂载就吞掉首次拖放 */
          if (panel !== 'subtitle') {
            (window as unknown as { __sbxPendingDropSubtitle?: File[] }).__sbxPendingDropSubtitle = files;
            props.onSetRightPanel('subtitle');
          } else {
            window.dispatchEvent(new CustomEvent('sbx:drop-subtitle', { detail: { files } }));
          }
        }}
      >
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

            {/* **首帧前的精致加载态**（含可立即点击的「取消并返回」，在原生层下面，mpv 出画面就被盖住） */}
            {!ready ? (
              <div className="pointer-events-none absolute inset-0 grid place-items-center">
                <div className="pointer-events-auto text-center">
                  <div className="mb-4 flex items-center justify-center">
                    <span className="stage-spinner" />
                  </div>
                  <div className="mb-1.5 text-[13px] font-medium"
                    style={{ color: 'rgba(255,255,255,.86)' }}>
                    {props.parsing ? '正在加载夸克官方播放流…' : stageHint(props.title)}
                  </div>
                  <div className="text-[11.5px]" style={{ color: 'rgba(255,255,255,.46)' }}>
                    {props.parsing ? '正在拉取 4K 官方流，随时可点击下方取消或按 Esc 返回' : '视频流已就绪，正在渲染首帧'}
                  </div>
                  {props.onBack ? (
                    <button
                      type="button"
                      data-role="stage-cancel-loading"
                      className="mt-4 inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-[12px] font-medium transition-colors"
                      style={{
                        background: 'rgba(255,255,255,.10)',
                        color: 'rgba(255,255,255,.90)',
                        border: '1px solid rgba(255,255,255,.16)',
                      }}
                      onClick={() => props.onBack?.()}
                    >
                      取消并返回 (Esc)
                    </button>
                  ) : null}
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

        {/* ================= 1:1 夸克式右侧分栏抽屉（播放列表 | 字幕 | 补帧 | 设置，互斥渲染） ================= */}
        {!props.fullscreen && showRail ? (
          <aside
            data-role="right-panel"
            data-panel="episodes"
            className="app-chrome cinema-drawer flex shrink-0 flex-col"
            style={{ width: 'var(--rail-w)' }}
          >
            <div className="qk-tabs">
              {canEpisodes ? (
                <button type="button" className="qk-tab" data-active={true} onClick={() => props.onSetRightPanel('episodes')}>播放列表</button>
              ) : null}
              <button type="button" className="qk-tab" data-active={false} onClick={() => props.onSetRightPanel('subtitle')}>字幕</button>
              <button type="button" className="qk-tab" data-active={false} onClick={() => props.onSetRightPanel('enhance')}>补帧</button>
              <button type="button" className="qk-tab" data-active={false} onClick={() => props.onSetRightPanel('settings')}>设置</button>
              <span className="flex-1" />
              <button type="button" className="btn btn-ghost h-6 w-6 px-0" title="收起右侧栏" onClick={() => props.onSetRightPanel('none')}>
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M9 6l6 6-6 6" /></svg>
              </button>
            </div>
            <div className="relative flex min-h-0 flex-1 flex-col">
                {/* 1:1 夸克选集头：上行「选集」，下行「[153-176] 文件夹名」+ 右侧「全部 / 视图切换」 */}
                <div className="px-4 pb-2 pt-3.5">
                  <div className="text-[14.5px] font-medium" style={{ color: '#f0f3f8' }}>选集</div>
                  <div className="mt-2 flex items-center justify-between gap-2">
                    <div className="min-w-0 flex-1 truncate text-[12.5px]" style={{ color: '#8a919f' }} title={currentFolderTitle}>
                      {currentFolderTitle}
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {railCrumbs.length > 1 ? (
                        <button
                          type="button"
                          className="qk-dir-trigger"
                          title="切换目录 / 查看全部文件夹"
                          onClick={() => {
                            const root = railCrumbs[0];
                            if (!root) return;
                            void browseRailDir({ pdirFid: root.fid, crumbs: [root], noAutoUnwrap: true });
                          }}
                        >
                          全部 ▾
                        </button>
                      ) : null}
                      <div className="rail-seg shrink-0" role="group" aria-label="选集视图">
                        <button
                          type="button"
                          className="rail-seg__btn"
                          data-role="rail-view-list"
                          data-on={railViewMode === 'list'}
                          onClick={() => switchRailViewMode('list')}
                          title="夸克卡片列表"
                        >列表</button>
                        <button
                          type="button"
                          className="rail-seg__btn"
                          data-role="rail-view-grid"
                          data-on={railViewMode === 'grid'}
                          onClick={() => switchRailViewMode('grid')}
                          title="紧凑网格视图"
                        >网格</button>
                      </div>
                    </div>
                  </div>
                </div>

                {/* 文件夹面包屑导航 */}
                {railCrumbs.length > 1 ? (
                  <div
                    data-role="rail-crumbs"
                    className="mx-3 mb-2 flex flex-wrap items-center gap-1 rounded-lg px-2 py-1 text-[11px]"
                    style={{ background: 'rgba(255,255,255,.04)', color: '#9aa4b4' }}
                  >
                    {railCrumbs.map((c, idx) => {
                      const last = idx === railCrumbs.length - 1;
                      return (
                        <span key={`${c.fid}-${idx}`} className="inline-flex items-center gap-1">
                          {idx > 0 ? <span style={{ color: '#64748b' }}>›</span> : null}
                          <button
                            type="button"
                            disabled={last || railLoading}
                            className="max-w-[140px] truncate rounded px-1.5 py-0.5 text-left"
                            style={{ color: last ? '#eef2f8' : '#7fb2ff', fontWeight: last ? 600 : 500 }}
                            onClick={() => {
                              if (last) return;
                              void browseRailDir({
                                pdirFid: c.fid,
                                crumbs: railCrumbs.slice(0, idx + 1),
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

                {railFolders.length + railVideos.length > 10 ? (
                  <div className="relative px-3 pb-2">
                    <input
                      data-role="rail-filter"
                      className="rail-search"
                      placeholder="筛选集数或文件夹，如 001 / 177…"
                      value={railFilter}
                      onChange={(e) => setRailFilter(e.currentTarget.value)}
                    />
                    {railFilter ? (
                      <button
                        type="button"
                        className="rail-search-clear"
                        onClick={() => setRailFilter('')}
                        title="清空筛选"
                      >✕</button>
                    ) : null}
                  </div>
                ) : null}

                {railLoading ? (
                  <div className="flex items-center gap-2 px-3.5 pb-2 text-[11.5px]" style={{ color: '#78aaff' }}>
                    <span className="ch-spin" aria-hidden />
                    正在读取文件夹…
                  </div>
                ) : null}
                {railError ? (
                  <div className="mx-3 mb-2 rounded-lg px-2.5 py-1.5 text-[11px]"
                    style={{ background: 'rgba(239,68,68,.14)', border: '1px solid rgba(239,68,68,.28)', color: '#fca5a5' }}>
                    {railError}
                  </div>
                ) : null}

                <div ref={railListRef} className="cinema-scroll min-h-0 flex-1 overflow-auto px-2.5 pb-3 pt-0.5">
                  {filteredRailFolders.length > 0 ? (
                    <div className="mb-2 flex flex-col gap-1.5 px-0.5">
                      {filteredRailFolders.map((f) => (
                        <button
                          key={f.fid}
                          type="button"
                          data-role="rail-folder"
                          data-folder-fid={f.fid}
                          disabled={railLoading}
                          className="ch-card rail-folder-card"
                          title={`打开文件夹：${f.name}`}
                          onClick={() => void browseRailDir({ pdirFid: f.fid, folderName: f.name })}
                        >
                          <span className="rail-folder-ic" aria-hidden>📁</span>
                          <span className="min-w-0 flex-1 truncate text-left text-[12.5px] font-medium">{f.name}</span>
                          <span className="shrink-0 text-[11px]" style={{ color: '#8fa0b8' }}>进入 ›</span>
                        </button>
                      ))}
                    </div>
                  ) : null}

                  {filteredRailVideos.length === 0 ? (
                    filteredRailFolders.length === 0 && !railLoading ? (
                      <div className="py-8 text-center text-[12px]" style={{ color: '#8f9bb0' }}>没有匹配的集数</div>
                    ) : null
                  ) : railViewMode === 'grid' ? (
                    <div className="rail-ep-grid px-0.5">
                      {filteredRailVideos.map(({ v: e, i, fmt: epFmt }) => {
                        const isCurrent = !viewingOtherFolder && (i === (props.epIndex ?? 0) || props.epPending === i);
                        const isPending = !viewingOtherFolder && props.epPending === i;
                        const watched = watchedOf(e);
                        const pct = isCurrent && dur > 0 ? Math.min(100, Math.round((pos / dur) * 100)) : (watched?.percent ?? 0);
                        return (
                          <button
                            key={e.fid}
                            type="button"
                            className="ch-card rail-ep-tile"
                            data-active={isCurrent}
                            data-pending={isPending ? 'true' : undefined}
                            title={pct > 0 ? `${e.name}（已观看 ${pct}%）` : e.name}
                            onClick={() => {
                              if (railBrowse && props.onPlayBrowsedEpisode) {
                                props.onPlayBrowsedEpisode({
                                  page: railBrowse,
                                  index: i,
                                  mediaTitle: props.title,
                                  origin: props.origin,
                                });
                                return;
                              }
                              props.onSelectEpisode?.(i);
                            }}
                          >
                            {isPending ? (
                              <span className="ch-spin" aria-hidden />
                            ) : (
                              <>
                                <span className="rail-ep-tile__num">{epFmt.shortBadge}</span>
                                {isCurrent ? (
                                  <span className="rail-eq" aria-hidden><i /><i /><i /></span>
                                ) : epFmt.miniTag ? (
                                  <span className="rail-ep-tile__tag">{epFmt.miniTag}</span>
                                ) : null}
                              </>
                            )}
                            {e.subtitleName && !isPending ? <span className="rail-sub-dot" title="含外挂字幕" /> : null}
                            {pct > 0 && !isCurrent ? (
                              <span className="rail-ep-tile__prog" style={{ width: `${Math.min(100, Math.max(8, pct))}%` }} />
                            ) : null}
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="flex flex-col gap-1">
                      {filteredRailVideos.map(({ v: e, i, fmt: epFmt }) => {
                        const isCurrent = !viewingOtherFolder && (i === (props.epIndex ?? 0) || props.epPending === i);
                        const isPending = !viewingOtherFolder && props.epPending === i;
                        const watched = watchedOf(e);
                        const pct = isCurrent && dur > 0 ? Math.min(100, Math.round((pos / dur) * 100)) : (watched?.percent ?? 0);
                        const epDur = isCurrent && dur > 0 ? dur : (e.durationSec || watched?.duration || 0);
                        return (
                          <button
                            key={e.fid}
                            type="button"
                            className="ch-card qk-ep-card"
                            data-active={isCurrent}
                            data-pending={isPending ? 'true' : undefined}
                            title={e.name}
                            onClick={() => {
                              if (railBrowse && props.onPlayBrowsedEpisode) {
                                props.onPlayBrowsedEpisode({
                                  page: railBrowse,
                                  index: i,
                                  mediaTitle: props.title,
                                  origin: props.origin,
                                });
                                return;
                              }
                              props.onSelectEpisode?.(i);
                            }}
                          >
                            {/* 1:1 夸克 96×54 16:9 真实视频封面（复用列表接口自带缩略图，零额外 API 请求，失败无缝退回集号暗影槽） */}
                            <span className="qk-ep-thumb">
                              {e.thumbnail ? (
                                <img
                                  src={e.thumbnail}
                                  alt=""
                                  loading="lazy"
                                  decoding="async"
                                  className="qk-ep-thumb__img"
                                  onError={(ev) => { ev.currentTarget.style.display = 'none'; }}
                                />
                              ) : null}
                              {isPending ? (
                                <span className="ch-spin relative z-[1]" aria-hidden />
                              ) : (
                                <span className="qk-ep-thumb__num">{epFmt.shortBadge}</span>
                              )}
                              {epDur > 0 ? (
                                <span className="qk-ep-thumb__dur">{fmt(epDur)}</span>
                              ) : null}
                            </span>
                            {/* 1:1 夸克右侧纵向对齐：上行文件名/蓝色声波，下行「已观看 XX%」 */}
                            <span className="qk-ep-body min-w-0 flex-1 text-left">
                              <span className="flex items-center gap-1.5">
                                {isCurrent && !isPending ? (
                                  <span className="rail-eq qk-ep-eq" data-paused={!!state?.paused} aria-hidden><i /><i /><i /></span>
                                ) : null}
                                <span className="qk-ep-title min-w-0 flex-1 truncate">{e.name.replace(/^.*[\\/]/, '')}</span>
                                {e.subtitleName ? <span className="tag shrink-0">字幕</span> : null}
                              </span>
                              <span className="qk-ep-meta block">
                                {pct > 0 ? `已观看 ${pct}%` : (isCurrent ? '正在播放' : '未观看')}
                              </span>
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* 1:1 夸克右下角悬浮定位当前集按钮 */}
                {!viewingOtherFolder && episodes.length > 4 ? (
                  <button
                    type="button"
                    className="qk-panel-fab"
                    title="定位当前播放集"
                    onClick={() => {
                      const el = railListRef.current?.querySelector<HTMLElement>('[data-active="true"]');
                      el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                    }}
                  >
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />
                      <circle cx="12" cy="12" r="2.2" fill="currentColor" stroke="none" />
                    </svg>
                  </button>
                ) : null}
              </div>
          </aside>
        ) : null}

        {!props.fullscreen && panel === 'enhance' ? (
          <aside
            data-role="right-panel"
            data-panel="enhance"
            className="app-chrome cinema-drawer flex shrink-0 flex-col"
            style={{ width: 'var(--rail-w)' }}
          >
            <div className="qk-tabs">
              {canEpisodes ? (
                <button type="button" className="qk-tab" data-active={false} onClick={() => props.onSetRightPanel('episodes')}>播放列表</button>
              ) : null}
              <button type="button" className="qk-tab" data-active={false} onClick={() => props.onSetRightPanel('subtitle')}>字幕</button>
              <button type="button" className="qk-tab" data-active={true} onClick={() => props.onSetRightPanel('enhance')}>补帧</button>
              <button type="button" className="qk-tab" data-active={false} onClick={() => props.onSetRightPanel('settings')}>设置</button>
              <span className="flex-1" />
              <button type="button" className="btn btn-ghost h-6 w-6 px-0" title="收起右侧栏" onClick={() => props.onSetRightPanel('none')}>
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M9 6l6 6-6 6" /></svg>
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-auto">
              <EnhancePanel onToast={props.onToast} onClose={() => props.onSetRightPanel('none')} />
            </div>
          </aside>
        ) : null}

        {!props.fullscreen && panel === 'subtitle' ? (
          <aside
            data-role="right-panel"
            data-panel="subtitle"
            className="app-chrome cinema-drawer flex shrink-0 flex-col"
            style={{ width: 'var(--rail-w)' }}
          >
            <div className="qk-tabs">
              {canEpisodes ? (
                <button type="button" className="qk-tab" data-active={false} onClick={() => props.onSetRightPanel('episodes')}>播放列表</button>
              ) : null}
              <button type="button" className="qk-tab" data-active={true} onClick={() => props.onSetRightPanel('subtitle')}>字幕</button>
              <button type="button" className="qk-tab" data-active={false} onClick={() => props.onSetRightPanel('enhance')}>补帧</button>
              <button type="button" className="qk-tab" data-active={false} onClick={() => props.onSetRightPanel('settings')}>设置</button>
              <span className="flex-1" />
              <button type="button" className="btn btn-ghost h-6 w-6 px-0" title="收起右侧栏" onClick={() => props.onSetRightPanel('none')}>
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M9 6l6 6-6 6" /></svg>
              </button>
            </div>
            <SubtitlePanel
              title={props.title}
              epIndex={props.epIndex ?? 0}
              onToast={props.onToast}
              onClose={() => props.onSetRightPanel('none')}
            />
          </aside>
        ) : null}

        {!props.fullscreen && panel === 'settings' ? (
          <aside
            data-role="right-panel"
            data-panel="settings"
            className="app-chrome cinema-drawer flex shrink-0 flex-col"
            style={{ width: 'var(--rail-w)' }}
          >
            <div className="qk-tabs">
              {canEpisodes ? (
                <button type="button" className="qk-tab" data-active={false} onClick={() => props.onSetRightPanel('episodes')}>播放列表</button>
              ) : null}
              <button type="button" className="qk-tab" data-active={false} onClick={() => props.onSetRightPanel('subtitle')}>字幕</button>
              <button type="button" className="qk-tab" data-active={false} onClick={() => props.onSetRightPanel('enhance')}>补帧</button>
              <button type="button" className="qk-tab" data-active={true} onClick={() => props.onSetRightPanel('settings')}>设置</button>
              <span className="flex-1" />
              <button type="button" className="btn btn-ghost h-6 w-6 px-0" title="收起右侧栏" onClick={() => props.onSetRightPanel('none')}>
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M9 6l6 6-6 6" /></svg>
              </button>
            </div>
            <PlayerSettingsPanel
              aspect={playerPrefs.aspect}
              audioPreset={playerPrefs.audioPreset}
              skipConfig={skipCfg}
              positionSec={pos}
              durationSec={dur}
              watchPartyConnected={wpConnected}
              onChangeAspect={(m) => void handleChangeAspect(m)}
              onChangeAudioPreset={(p) => void handleChangeAudioPreset(p)}
              onChangeSkip={handleChangeSkip}
              onToast={props.onToast}
              onClose={() => props.onSetRightPanel('none')}
            />
          </aside>
        ) : null}
      </div>

      {/*
        ================= 底部控制栏（72px，1:1 夸克极简纯黑影院底栏） =================
        ① 单行进度条：[ 03:46 ] ──── 纯白进度条 ──── [ 20:50 ]
        ② 左：播放/暂停 + 下一集 + 上一集 + ±10s；右：字幕 · 选集 · 倍速 · [4K/标准音效] · 音轨 · 补帧 · 音量 · 设置 · 全屏
      */}
      <div className="pbar shrink-0" data-role="player-bottombar">
        <LiveProgressStrip
          inline
          durationSec={dur}
          paused={!!state?.paused}
          playing={!!state?.playing}
          speed={state?.speed ?? 1}
          onPreviewSec={setPreviewSec}
          resetKey={`${props.title}:${props.epIndex ?? 0}`}
        />

        <div className="flex items-center gap-1">
          {/* 左：1:1 夸克极简双键（仅播放/暂停 + 下一集；键盘 ←/→ 仍支持 ±10s） */}
          <button
            className="pbtn pbtn--main"
            title="播放/暂停 (空格)"
            data-role="play-pause-btn"
            style={{ width: 38, minWidth: 38, minHeight: 34 }}
            onClick={() => {
              pausedUI.toggle();
              void bridge().invoke('mpv:togglePause');
            }}>
            <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
              {pausedUI.value ? <path d="M7.5 4.5l12.5 7.5-12.5 7.5z" /> : <path d="M6.5 4.5h3.8v15H6.5zM13.7 4.5h3.8v15h-3.8z" />}
            </svg>
          </button>
          {episodes.length > 1 && props.onSelectEpisode ? (
            <button
              className="pbtn"
              title="下一集"
              data-role="next-episode-btn"
              style={{ width: 36, minWidth: 36, padding: 0, color: '#ffffff' }}
              disabled={(props.epIndex ?? 0) >= episodes.length - 1 || props.epPending !== null}
              onClick={() => {
                const idx = (props.epIndex ?? 0) + 1;
                if (idx < episodes.length) props.onSelectEpisode?.(idx);
              }}
            >
              <svg width="19" height="19" viewBox="0 0 24 24" fill="currentColor">
                <path d="M5.5 18.2l9.2-6.2-9.2-6.2v12.4zM16.2 5.8v12.4h2.3V5.8h-2.3z" />
              </svg>
            </button>
          ) : null}
          <button
            className="pbtn pbtn--subtle"
            title="后退 10 秒 (←)"
            data-role="seek-back"
            onClick={() => void bridge().invoke('mpv:seekBy', -10)}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none"
              stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
              <path d="M11 12a7 7 0 1 0 2.1-5" />
              <path d="M11 4.5V9h-4.5" />
            </svg>
          </button>
          <button
            className="pbtn pbtn--subtle"
            title="前进 10 秒 (→)"
            data-role="seek-fwd"
            onClick={() => void bridge().invoke('mpv:seekBy', 10)}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none"
              stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
              <path d="M13 12a7 7 0 1 1-2.1-5" />
              <path d="M13 4.5V9h4.5" />
            </svg>
          </button>

          <span className="mx-1 min-w-0 flex-1" />

          {/* 右：1:1 夸克顺序（字幕 · 选集 · 倍速 · [4K / 标准音效] · 音轨 · 补帧 · 音量 · 设置 · 全屏） */}
          <button
            className="pbtn"
            data-menu-btn={props.fullscreen ? 'subtitle' : undefined}
            data-role="subtitle-btn"
            data-on={props.fullscreen ? activeMenu === 'subtitle' : panel === 'subtitle'}
            title="字幕（在线搜索 / 加载本地 / 同步微调）"
            onClick={(e) => toggleSubtitle(e.currentTarget)}
          >字幕</button>

          {canEpisodes ? (
            <button
              className="pbtn"
              data-role="episodes-btn"
              data-on={showRail}
              title={showRail ? '收起选集' : '展开选集'}
              onClick={() => props.onSetRightPanel(showRail ? 'none' : 'episodes')}
            >选集</button>
          ) : null}

          <button
            className="pbtn"
            data-menu-btn="speed"
            data-role="speed-btn"
            data-on={activeMenu === 'speed'}
            title="倍速"
            onClick={(e) => toggleMenu('speed', e.currentTarget)}
          >{fmtSpeed(state?.speed ?? 1)}</button>

          {/* 夸克式双行堆叠：上「4K / 原画」，下「标准音效 / 人声清晰 / 影院低音」 */}
          <div className="qk-quality-stack">
            <button
              className="qk-quality-main"
              data-menu-btn="quality"
              data-role="quality-btn"
              data-selected={qc.selected}
              data-on={activeMenu === 'quality'}
              title={qc.qualities.length > 1
                ? `当前 ${curQualityLabel}（共 ${qc.qualities.length} 档，含原画）`
                : `画质：${curQualityLabel}`}
              onClick={(e) => toggleMenu('quality', e.currentTarget)}
            >
              {curQualityLabel}
            </button>
            <button
              type="button"
              className="qk-sound-pill"
              data-role="audio-preset-btn"
              data-active={playerPrefs.audioPreset !== 'standard'}
              title="点击切换音效模式（标准音效 / 人声清晰 / 影院低音）"
              onClick={cycleAudioPreset}
            >
              {audioPresetLabel}
            </button>
          </div>

          <button
            className="pbtn"
            data-menu-btn="audio"
            data-role="audio-btn"
            data-on={activeMenu === 'audio'}
            title="音轨"
            onClick={(e) => toggleMenu('audio', e.currentTarget)}
          >音轨</button>

          <button
            className="pbtn"
            data-menu-btn={props.fullscreen ? 'enhance' : undefined}
            data-role="enhance-btn"
            data-on={props.fullscreen ? activeMenu === 'enhance' : panel === 'enhance'}
            title="补帧（CPU 多核补帧 / 实时帧率）"
            onClick={(e) => toggleEnhance(e.currentTarget)}
          >
            补帧
            {fxActive ? <span className="pbtn-dot" data-role="enhance-dot" /> : null}
          </button>

          <div className="pbar-sep" />

          <button
            className="pbtn"
            data-role="mute-btn"
            data-muted={mutedNow || volumeUI === 0}
            title={mutedNow || volumeUI === 0 ? '取消静音 (M)' : '静音 (M)'}
            style={{ width: 32, minWidth: 32, padding: 0 }}
            onClick={() => {
              const currentlySilent = mutedNow || volumeUI === 0;
              const next = !currentlySilent;
              mutedUI.set(next);
              void bridge().invoke('mpv:setMuted', next);
              if (!next && volumeUI === 0) {
                void bridge().invoke('mpv:setVolume', 50 as never);
              }
            }}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none"
              stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
              <path d="M11 5L6.5 9H3v6h3.5L11 19z" />
              {mutedNow || volumeUI === 0 ? (
                <path d="M16 9.5l5 5M21 9.5l-5 5" />
              ) : (
                <>
                  <path d="M15.5 8.8a4.5 4.5 0 0 1 0 6.4" />
                  <path d="M18.4 6.4a8.5 8.5 0 0 1 0 11.2" />
                </>
              )}
            </svg>
          </button>
          <VolumeSlider
            value={volumeUI}
            onChange={(v) => {
              if (v > 0 && mutedNow) {
                mutedUI.set(false);
                void bridge().invoke('mpv:setMuted', false);
              }
              void bridge().invoke('mpv:setVolume', v as never);
            }}
          />

          <button
            className="pbtn"
            data-role="settings-btn"
            data-on={panel === 'settings'}
            title="播放设置（默认画质 / 画面比例 / 音效 / 跳过片头片尾）"
            style={{ width: 32, minWidth: 32, padding: 0 }}
            onClick={() => toggleSettings()}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none"
              stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="12" cy="12" r="3" />
              <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
            </svg>
          </button>

          <button
            className="pbtn"
            data-role="fullscreen-btn"
            title="全屏 (F)"
            style={{ width: 36, minWidth: 36, minHeight: 34, padding: 0 }}
            onClick={() => void bridge().invoke('stage:setFullscreen', true)}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none"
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
  const clean = Math.round((Number(r) || 1) * 100) / 100;
  return Math.abs(clean - 1) < 0.01 ? '倍速' : `${clean}×`;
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
  return '正在加载夸克官方播放流…';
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
