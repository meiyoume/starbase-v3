import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { bumpRender } from './perf-probe';
import type { DipRect, PlaybackState, ThemeMode } from '../../shared/types';
import { dipRect, volume as mkVolume } from '../../shared/types';
import type { LivePlayMeta, ShareEpisode } from '../../shared/ipc-contract';
import { bridge } from './bridge';
import { Sidebar, type NavKey } from './Sidebar';
import { CmdBar } from './CmdBar';
import { PlayerStage, type PlayerRightPanel } from './PlayerStage';
import { SettingsPanel } from './SettingsPanel';
import { Placeholder } from './Placeholder';
import { QuarkPageMemo as QuarkPage } from './QuarkPage';
import { LivePageMemo as LivePage } from './LivePage';
import { DiscoverPageMemo as DiscoverPage, type DiscoverPageSnapshot, type PlayPanRequest } from './DiscoverPage';
import { isRealDeadShare } from '../../shared/discover';
import type { PanResource } from '../../shared/discover';
import { HistoryPageMemo as HistoryPage } from './HistoryPage';
import type { HistoryEntry, FavoriteEntry } from '../../shared/library';
import { decideResume, explainResumeFailure, formatClock } from '../../shared/library';
import { normalizeShareKey } from '../../shared/share-link';
import { formatErrorMessage, isAuthError } from '../../shared/format-error';
import {
  EMPTY_TOAST_STATE, TOAST_TTL_MS,
  clearToasts as clearToastState, expireToast, pushToast as pushToastState,
  type ToastItem, type ToastState,
} from './toast-store';

export type Toast = ToastItem;

export interface AppState {
  readonly nav: NavKey;
  readonly theme: ThemeMode;
  readonly playing: boolean;
  readonly title: string;
}

const NAV_TITLE: Record<NavKey, string> = {
  discover: '发现',
  quark: '网盘',
  live: '直播',
  library: '记录',
  settings: '设置',
};

/** 顶栏副标题（设计稿的「页面意图」一行小字） */
const NAV_SUBTITLE: Record<NavKey, string> = {
  discover: '豆瓣热门 · 海报墙',
  quark: '夸克网盘 · 原画直连',
  live: '央视频道 · 卫视直播',
  library: '继续观看 · 我的收藏',
  settings: '外观 · 播放 · 缓存',
};

export function App(): JSX.Element {
  bumpRender('App');
  /**
   * **启动默认首页**（设置里可选，存在 localStorage）。
   *
   * 读不到 / 值非法一律回落 `discover`（发现大厅是默认首页）。
   * 用惰性初始化，避免首帧先渲染 discover 再跳走（会闪一下）。
   */
  const [home, setHomeState] = useState<'discover' | 'quark' | 'live'>(() => {
    try {
      const v = window.localStorage.getItem('starbase.home');
      if (v === 'quark' || v === 'live' || v === 'discover') return v;
    } catch { /* 隐私模式读不到就用默认 */ }
    return 'discover';
  });
  const setHome = useCallback((h: 'discover' | 'quark' | 'live') => {
    setHomeState(h);
    try { window.localStorage.setItem('starbase.home', h); } catch { /* */ }
  }, []);
  const [nav, setNav] = useState<NavKey>(home);
  /** v4.2.7：量化 Tab 切换渲染耗时（verify:human 硬指标 <25ms） */
  const navRenderedRef = useRef<NavKey>(home);
  useLayoutEffect(() => {
    if (navRenderedRef.current === nav) return;
    navRenderedRef.current = nav;
    const p = (window as unknown as { __SBX_PERF__?: { navSwitchStart: number; lastNavRenderMs: number } }).__SBX_PERF__;
    if (p) p.lastNavRenderMs = p.navSwitchStart > 0 ? Math.max(0, performance.now() - p.navSwitchStart) : -1;
  }, [nav]);
  /**
   * 剪贴板 effect 需要调 `runCommand`，但后者依赖一大串回调、定义在下面。
   * 用 ref 间接调用，避免把 `runCommand` 拖进 effect 依赖导致反复重绑。
   */
  const runCommandRef = useRef<((text: string) => void) | null>(null);
  /**
   * **默认浅色（白天白）**。
   *
   * 上一版默认深色，用户反馈"过于压抑"——白天的桌面软件应该是亮的。
   * 深色保留在左下角的主题切换里，夜里想用随时切。
   * 首帧由 `main.tsx` 从 localStorage 读回来，避免闪一帧另一套配色。
   */
  const [theme, setTheme] = useState<ThemeMode>('light');
  /**
   * **有新版本待处理**（v3.5.0）：驱动侧栏「设置」旁的小圆点。
   *
   * 订阅 `evt:updateState` 全量快照：只有 `available` / `downloaded` 两个
   * 相位才置真 —— 检查中、已是最新、网络异常都保持静默（不打扰）。
   */
  const [updateReady, setUpdateReady] = useState(false);
  /** 点播（夸克/本地视频）是否在播 —— **不再用它当路由门禁** */
  const [playing, setPlaying] = useState(false);
  /**
   * **解析中**：已切到舞台但还没拿到可播放地址。
   *
   * 点击那一刻就该切界面（0ms 响应），而不是干等 861ms 的取流链路。
   * 与 `playing` 同时为真时，舞台显示「正在解析夸克原画流…」加载层。
   */
  const [parsing, setParsing] = useState(false);
  const [title, setTitle] = useState('');
  const [toasts, setToastState] = useState<ToastState>(EMPTY_TOAST_STATE);
  const [fullscreen, setFullscreen] = useState(false);
  /**
   * **右侧栏互斥态**（v3.7.1）：`none` / `episodes`（选集）/ `enhance`（画面增强）。
   *
   * 增强面板从 HUD 浮窗迁到主窗口原生抽屉后，两者不能再各占一份状态 ——
   * 一个 `rightPanel` 同时决定"渲染哪个抽屉"和"mpv 要让出多少宽度"，
   * 面板与画面之间不可能重叠。
   */
  const [rightPanel, setRightPanel] = useState<PlayerRightPanel>('episodes');
  /**
   * **顶层只保存"离散"播放状态**（v4.2.0 性能核心）。
   *
   * 旧实现 `b.on('evt:state', (s) => setMpvState(s))` 把整包塞进顶层 state：
   * `positionSec` 每 250ms 变一次 → **整个 App 树每秒重渲染 4~10 次**
   *（v4.2.0 前是 10Hz）。Sidebar / CmdBar / 选集 / 增强面板 /
   * 海报墙全在每次重渲染里被 diff 一遍，真机表现就是"播放时鼠标都发飘"。
   *
   * 现在只有**离散字段**（playing / paused / ready / durationSec /
   * width / height / volume / muted / speed）变化才更新顶层；
   * 高频的 `positionSec` 交给 `LiveProgressStrip` 独立订阅（只重绘 2 个节点）。
   *
   * `durationSec` 保留在顶层：它是"离散"的（只在起播/切集时变一次），
   * 而选集抽屉/进度条长度都要读它。
   */
  const [mpvState, setMpvState] = useState<PlaybackState | null>(null);
  /**
   * 高频进度（v4.2.0）：**不进 React state**，只存 ref 供需要时读取。
   *
   * 需要它的地方只有 `ProgressBar`（它自己订阅 `evt:state`）与"续播落点"这类
   * 一次性读取（走 `mpv:state` IPC 拿最新值即可）。存 ref 是为了让
   * `useCallback` 里的回调能读到最新进度而不产生依赖。
   */
  const positionRef = useRef(0);
  /** 当前播放的夸克剧集列表（本地视频时为空） */
  const [episodes, setEpisodes] = useState<readonly ShareEpisode[]>([]);
  const [epIndex, setEpIndex] = useState(0);
  /** 正在切换的集下标（v4.0.2）：0ms 高亮 + 行内转圈；失败回退 */
  const [epPending, setEpPending] = useState<number | null>(null);
  /** 切集点击序号：连点时只让最后一次的结果落地（旧的失败不覆盖新的高亮） */
  const epSwitchSeq = useRef(0);
  /** 当前直播（央视/卫视/自定义）；点播时 null */
  const [liveMeta, setLiveMeta] = useState<LivePlayMeta | null>(null);
  /** 顶部全局粘贴框（任意页面可用） */
  const [globalPaste, setGlobalPaste] = useState('');
  /** 命令栏输入框（Ctrl+K 聚焦用） */
  const cmdInputRef = useRef<HTMLInputElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  /** v4.2.7 Keep-Alive：直播页与点播页同时挂着各自的舞台，不能用同一个 ref */
  const liveStageRef = useRef<HTMLDivElement | null>(null);
  /** 已经访问过的 Tab（Keep-Alive：切走只 display:none，滚动与内部状态全保留） */
  const visitedTabsRef = useRef<Set<NavKey>>(new Set());
  /** 自动消失计时器（同时只允许一条，所以只需要一个句柄） */
  const toastTimer = useRef<number | null>(null);
  /** 顶栏命令条里输入的"非链接"文本 → 交给夸克页当搜索词 */
  const [quarkSearchSeed, setQuarkSearchSeed] = useState('');
  /** 每次自增 → 让 QuarkPage 重新拉状态与目录（登录完成后用） */
  const [quarkReloadSeed, setQuarkReloadSeed] = useState(0);
  /** 当前 nav 的最新值（给异步回调读，避免闭包读到旧值） */
  const navRef = useRef<NavKey>(nav);
  navRef.current = nav;
  /**
   * **发现页的搜索请求**（v4.0.0：从裸字符串改成 `{ kw, seq }`）。
   *
   * 为什么必须带 `seq`：旧实现是 `useState('')`，DiscoverPage 靠
   * 「seed 非空且与上次不同」触发搜索。用户连着搜同一个片名（或对同一部片
   * 点两次「搜夸克片源」）时，`setDiscoverSearchSeed('繁花')` 与当前值相同，
   * **React 直接 bail out 不重渲染** —— 搜索压根没再发。真机表现就是
   * 「同词再搜不生效」。
   *
   * 现在每次请求都递增 `seq`，DiscoverPage 只比对 `seq`，同一片名也能重搜。
   */
  const [discoverSearchSeed, setDiscoverSearchSeed] = useState<{ kw: string; seq: number }>({ kw: '', seq: 0 });
  const seedSeqRef = useRef(0);
  /** 统一的入队函数：即使同一个词也保证 `seq` 变化 */
  const pushDiscoverSearch = useCallback((kw: string): void => {
    const k = String(kw || '').trim();
    if (!k) return;
    seedSeqRef.current += 1;
    setDiscoverSearchSeed({ kw: k, seq: seedSeqRef.current });
  }, []);
  /**
   * **从左侧栏「快捷 → 搜盘源管理」直接打开源管理弹窗**（v4.0.0）。
   *
   * 旧实现只 `setNav('discover')` + 弹一句 Toast「在发现页右侧的
   * 『搜盘源管理』里配置片源」—— 用户点了以为坏掉了。现在用递增信号
   * 让 DiscoverPage 自己把 `sourcesOpen` 置 `true`。
   */
  const [openSourcesSignal, setOpenSourcesSignal] = useState(0);
  /**
   * **进入播放前的来源页**（v3.1.1）。
   *
   * 为什么必须有：v3.1.0 里从发现页点播放只是起播了 mpv，
   * `nav` 仍是 `discover` → PlayerStage 没挂载 → mpv 变成浮在海报墙上的
   * 无顶栏/无底栏/关不掉的悬浮窗。现在每次进播放都记录来源，
   * 「← 返回…」按钮文案与「关闭/Esc 后回哪一页」都由它决定。
   */
  const [playOrigin, setPlayOrigin] = useState<'quark' | 'discover' | 'library'>('quark');
  const playOriginRef = useRef<'quark' | 'discover' | 'library'>('quark');
  playOriginRef.current = playOrigin;
  /**
   * **已知失效的 shareId**（v3.1.1：从 DiscoverPage 提升到 App）。
   *
   * 为什么提升：起播（含自动换源）现在由 App 做，失效标记必须由同一层持有；
   * 而且 DiscoverPage 会随 `nav` 切换卸载，放它自己的 state 会丢。
   * 只在**上游真的回失效错误码**时写入 —— 正常起播的链接绝不进这个集合
   * （v3.1.0 手测的「正在正常起播却被标已失效」就是这个集合被误写导致的）。
   */
  const panDeadRef = useRef<readonly string[]>([]);
  const [panDead, setPanDead] = useState<readonly string[]>([]);
  /**
   * **发现页状态快照**（v3.1.1）。
   *
   * 点播时 `nav` 切到 `quark`，`DiscoverPage` 被卸载 —— 搜索词与结果列表
   * 都会丢。用户明确要求"关掉播完回发现大厅，保留刚才的搜索词与结果"，
   * 所以由 App 存一份，重新挂载时传回去。
   */
  const [discoverSnap, setDiscoverSnap] = useState<DiscoverPageSnapshot | null>(null);
  /** v4.2.7 Keep-Alive：「回到首页」递增此号让常驻发现页清空抽屉/搜索/滚动 */
  const [discoverResetSignal, setDiscoverResetSignal] = useState(0);
  /** v4.2.7：用 ref 告知发现页是否可见，避免 nav 变化改变 prop 把整面海报墙重渲染 */
  const discoverActiveRef = useRef(nav === 'discover');
  discoverActiveRef.current = nav === 'discover';
  /**
   * **播放会话号**（v4.1.0）：每次「退出播放 / 回首页」递增。
   *
   * 退出时停播/清缓存全部扔后台异步跑；万一用户立刻点了下一部，
   * 旧任务回来看到序号变了就**不敢再动新会话的 mpv / 缓存**。
   */
  const playSessionSeqRef = useRef(0);
  const markPanDead = useCallback((ids: readonly string[]) => {
    if (!ids.length) return;
    const next = [...new Set([...panDeadRef.current, ...ids])];
    panDeadRef.current = next;
    setPanDead(next);
  }, []);
  /** 记录页刷新种子（收藏/记录变化时 +1） */
  const [librarySeed, setLibrarySeed] = useState(0);
  /** 收藏 id 集合（发现页心形按钮据此显示已收藏） */
  const [favoriteIds, setFavoriteIds] = useState<readonly string[]>([]);

  /**
   * **关闭播放的转发 ref**。
   *
   * 为什么用 ref：`backToQuark` 定义在下面（依赖一大堆 state 与回调），
   * 而键盘 effect 定义在上面。直接在 effect 里引用会踩 TDZ
   * （`Cannot access 'backToQuark' before initialization`）。
   * 用 ref 转发既避免了这个顺序问题，又不会让键盘监听每次重建。
   */
  const closePlaybackRef = useRef<() => void>(() => { /* 待挂载后填 */ });
  /** Toast 行内动作的转发 ref（`resume-restart` 等非登录类动作） */
  const pushToastActionRef = useRef<(() => void) | null>(null);
  /** 央视登录（LivePage 内部负责，这里留转发口给 Toast 动作） */
  const openCctvLoginRef = useRef<() => Promise<void>>(async () => { /* 待挂载 */ });

  const clearToasts = useCallback(() => {
    if (toastTimer.current !== null) {
      window.clearTimeout(toastTimer.current);
      toastTimer.current = null;
    }
    setToastState(clearToastState());
  }, []);

  /**
   * **全局 Toast 管理器**（用户实测的"6 条报错叠罗汉"就是这里没有约束）。
   *
   * 判定逻辑全在 `toast-store.ts`（纯函数、可单测）；这里只负责挂定时器：
   *  ① 同一句话 **5 秒内**重复出现 → 不叠新条，只把计数 +1 并重置消失计时；
   *  ② **同时最多 1 条**（新的直接顶掉旧的）；
   *  ③ 3.5 秒自动淡出；
   *  ④ 位置在**顶部居中、顶栏下方 12px** —— 不压状态栏按钮，也不压底部控制条。
   *
   * `action` 是登录类提示的行内出口（例如「立即扫码登录」），
   * 避免"提示要重新登录，但满界面找不到按钮"。
   */
  const pushToast = useCallback((
    text: string,
    kind: 'info' | 'error' = 'info',
    action?: ToastItem['action'],
  ) => {
    let aliveId = 0;
    setToastState((prev) => {
      const next = pushToastState(prev, text, kind, Date.now(), action);
      aliveId = next.items[0]!.id;
      return next;
    });
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => {
      // 只移除这一条（若已被新条顶掉，id 不匹配自然无事）
      setToastState((prev) => expireToast(prev, aliveId));
    }, TOAST_TTL_MS);
  }, []);

  /**
   * **登录类错误的统一出口**。
   *
   * 把 `AUTH` 类错误一律挂上「立即扫码登录」，其它错误原样弹。
   *
   * ⚠⚠ 文案一律走 `formatErrorMessage()` —— 这是 `[object Object] ×2` 的根治点：
   * 调用方可能传 `{ message, code }` 这种普通对象，`String(obj)` 就是 `"[object Object]"`。
   * `formatErrorMessage` 会逐层挖出 `message` / `error` / `detail`，永远返回人话。
   */
  const pushError = useCallback((err: unknown, extra?: string) => {
    const msg = formatErrorMessage(err);
    if (isAuthError(err, msg)) {
      pushToast(extra ?? '夸克登录已失效，请重新扫码', 'error', { label: '立即扫码登录', kind: 'quark-login' });
      return;
    }
    pushToast(msg, 'error');
  }, [pushToast]);

  useEffect(() => () => {
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
  }, []);

  /* ---------------- 主题 ---------------- */
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    /** 持久化（首帧由 main.tsx 读回来，避免深色模式闪一帧浅色） */
    try { window.localStorage.setItem('starbase.theme', theme); } catch { /* */ }
    /**
     * **通知主进程切系统标题栏按钮配色**。
     * 无边框窗口右上角那三个按钮是系统画的，颜色只能由主进程 `setTitleBarOverlay` 换；
     * 不通知的话，浅色主题下会出现"看不见的按钮"。
     */
    void bridge().invoke('app:theme', theme).catch(() => { /* 主进程没就绪 */ });
  }, [theme]);

  /* ---------------- 事件订阅 ---------------- */
  useEffect(() => {
    const b = bridge();
    /**
     * **`evt:state` 按"离散字段指纹"过滤后再进 state**（v4.2.0）。
     *
     * 指纹刻意**不含 `positionSec`**：进度每 250ms 变一次，
     * 但界面只需要 `ProgressBar` 独立组件知道它（见 `LiveProgressStrip`）。
     * 只要 playing/paused/尺寸/音量/时长这些离散值没变，就直接 return，
     * React 一次重渲染都不会发生 —— 播放期间主页面重渲染次数降到 0。
     */
    let lastDiscrete = '';
    const offState = b.on('evt:state', (s) => {
      positionRef.current = s.positionSec ?? 0;
      const key = [
        s.playing ? 1 : 0, s.paused ? 1 : 0, s.ready ? 1 : 0,
        Math.round(s.durationSec ?? 0),
        s.width ?? 0, s.height ?? 0,
        s.volume ?? 0, s.muted ? 1 : 0, s.speed ?? 1,
      ].join('|');
      if (key === lastDiscrete) return;
      lastDiscrete = key;
      /**
       * ⚠ 只覆盖离散字段，`positionSec` / `rawSubDelay` 等高频字段
       * 用上一次的值兜住 —— 否则 `PlayerStage` 的进度条会跳回旧位置。
       */
      setMpvState((prev) => ({ ...s, positionSec: prev?.positionSec ?? s.positionSec }));
    });
    const offFs = b.on('evt:fullscreen', (f) => {
      setFullscreen(f.fullscreen);
      document.body.dataset.fullscreen = f.fullscreen ? '1' : '0';
    });
    /**
     * 主进程推来的错误：登录类自动挂「立即扫码登录」动作，其余原样。
     * （`evt:error` 只带文本，所以这里按文本判 AUTH —— 与 api.ts 的中文口径一致）
     */
    const offErr = b.on('evt:error', (m) => {
      if (/登录状态已失效|重新扫码登录|还没登录夸克/.test(m)) {
        pushToast('夸克登录已失效，请重新扫码', 'error', { label: '立即扫码登录', kind: 'quark-login' });
        return;
      }
      pushToast(m, 'error');
    });
    /**
     * **主进程请求关闭播放**（窗口态 Esc）。
     *
     * 全屏态的 Esc 在主进程里已经处理（只退全屏）；只有"窗口态且在播"
     * 才会推这条事件。走到同一条 `backToQuark` 闭环：停播 + 清缓存 + 切回列表。
     */
    const offClose = b.on('evt:closePlayback', () => { closePlaybackRef.current(); });
    /**
     * **更新状态 → 侧栏红点**（v3.5.0）。
     * 只有"真的准备好让用户动手"的两个相位才点亮：
     * `available`（有新版本待下载）/ `downloaded`（已下好待安装）。
     * 检查中、已是最新、网络异常一律不亮 —— 不打扰是硬要求。
     */
    const offUpd = b.on('evt:updateState', (s) => {
      setUpdateReady(s.phase === 'available' || s.phase === 'downloaded');
    });
    /** 挂载时补拉一次，避免错过启动静默检查推来的那一条 */
    void b.invoke('updater:state')
      .then((s) => setUpdateReady(s.phase === 'available' || s.phase === 'downloaded'))
      .catch(() => { /* 更新服务未就绪 */ });
    return () => { offState(); offFs(); offErr(); offClose(); offUpd(); };
  }, [pushToast]);

  /* ---------------- 视频区上报 ----------------
   * mpv 是**独立原生窗口**，内嵌（央视）是主窗口的 `WebContentsView` —— 两者都不知道
   * 自己该在哪，由渲染层量出视频区的 DIP 矩形上报。
   * 每次布局变化（窗口 resize / 侧栏折叠 / 全屏进出）都要报一次。
   *
   * ⚠ 只有**当前路由真的在显示播放器**时才上报：
   * 否则切到别的页面后会把上一次的尺寸继续喂给 mpv/内嵌视图，
   * 让它们停在旧位置（表现为"切走了但画面上还盖着一块"）。
   *
   * ⚠ 量到"整窗"时**必须丢弃**：那几乎一定是量错了元素（拿到 body/#root），
   * 用它 `setBounds` 就会让内嵌视图物理盖住左导航、顶栏和右侧频道栏 ——
   * 用户实测的"侧边栏、顶栏、频道栏全部点不到"就是这么来的。
   */
  const reportVideoRect = useCallback(async () => {
    const el = (navRef.current === 'live' ? liveStageRef.current : stageRef.current);
    if (!el) return;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return;
    /**
     * 防御性丢弃：`(0,0)` + 接近整窗尺寸 = 量到的不是舞台。
     * 这一层夹在渲染侧，比"等主进程回一句失败"更早止血。
     */
    const cw = window.innerWidth;
    const ch = window.innerHeight;
    if (r.left <= 0.5 && r.top <= 0.5 && r.width >= cw - 2 && r.height >= ch - 2) {
      console.warn('[app] 视频区量测等于整窗，已丢弃（测量对象不对）');
      return;
    }
    const rect: DipRect = dipRect(r.left, r.top, r.width, r.height);
    try {
      await bridge().invoke('stage:setVideoRect', rect);
    } catch { /* 主进程还没就绪时忽略 */ }
  }, []);

  const showingStage = nav === 'live' || (nav === 'quark' && playing);
  /**
   * **右侧栏是否真的占位**（v3.2.0 根治 280px 黑边；v3.7.1 纳入增强抽屉）。
   *
   * 真机事故：单集电影播放时右侧空出 `280 × 1.5 = 420px` 黑边。
   * 根因：`StageCoordinator.railOpen` 默认 `true`，而**只有 `LivePage` 上报**
   * `stage:setRailOpen`；`PlayerStage` 从不上报，于是播放单集（`episodes <= 1`
   * → `showRail === false`，右侧栏根本不渲染）时，主进程仍按"换了 280px
   * 频道栏"去裁 mpv 宽度。实测 `舞台全宽 1932，mpv 宽 1512，缺口 420px`。
   *
   * 口径必须与 `PlayerStage` 的 `panel === 'episodes'` **完全一致**，
   * v3.7.1 起 `enhance` 抽屉同样占位（它就是要在右侧切开 320px，
   * mpv 收窄到左边 —— 面板与画面零重叠）。主进程按 `rail-w` 裁宽度，
   * 而增强抽屉 320 < 340，天然落在"让出量"之内，不会反向压到面板。
   */
  const railOccupies = nav === 'live'
    ? false
    : rightPanel === 'episodes'
      ? episodes.length > 1
      : rightPanel === 'enhance' || rightPanel === 'subtitle';

  useEffect(() => {
    if (!showingStage) return;
    /**
     * 首帧量测要靠 rAF：刚切到直播页时 `stageRef` 才挂上，
     * 同步读 `getBoundingClientRect()` 可能拿到"还没排版"的中间值。
     * 再加一次 160ms 兜底，覆盖 flex + 圆角过渡期间的那一帧抖动。
     */
    let alive = true;
    /**
     * **先同步右侧栏占位状态，再量矩形**。
     *
     * `clampForMpv` 在 setVideoRect 里就会用它裁宽度，所以顺序不能反：
     * 先告诉主进程"右边到底有没有 280px 栏"，它再按正确宽度摆 mpv。
     * `LivePage` 自己也会上报（它有自己的开合状态），这里只管播放页。
     */
    const syncRail = (): void => {
      if (nav !== 'quark') return;
      try { void bridge().invoke('stage:setRailOpen', railOccupies).catch(() => { /* 主进程没就绪 */ }); } catch { /* */ }
    };
    syncRail();
    const report = (): void => { if (alive) void reportVideoRect(); };
    const raf = window.requestAnimationFrame(() => {
      report();
      window.setTimeout(report, 160);
    });
    const onResize = (): void => { report(); };
    window.addEventListener('resize', onResize);
    const ro = new ResizeObserver(() => { report(); });
    const targetEl = nav === 'live' ? liveStageRef.current : stageRef.current;
    if (targetEl) ro.observe(targetEl);
    return () => {
      alive = false;
      window.cancelAnimationFrame(raf);
      window.removeEventListener('resize', onResize);
      ro.disconnect();
    };
  }, [reportVideoRect, nav, playing, fullscreen, rightPanel, showingStage, railOccupies]);

  /* ---------------- 热键（主窗口焦点下） ---------------- */
  /**
   * **把「用户正在输入框里打字」上报给主进程**（v4.0.0）。
   *
   * 为什么必须上报：`before-input-event` 在**页面之前**执行，
   * 主进程那边只看得到键码、看不到 DOM 焦点。旧实现里它在播放中
   * 无条件吞掉 `f / m / 空格 / 方向键`——用户在顶栏搜索框打 `f`
   * 就切了全屏、打 `m` 就静音、按空格就暂停，字一个也打不进去。
   *
   * 这里用 `focusin / focusout` 捕获阶段监听（能拿到 contenteditable），
   * 任何输入类元素获焦就 `true`、失焦就 `false`。
   */
  useEffect(() => {
    const isEditable = (t: EventTarget | null): boolean => {
      const el = t as HTMLElement | null;
      if (!el || !el.tagName) return false;
      const tag = el.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
      /** contenteditable（含 `contenteditable="true"` / 空串两种写法） */
      return el.isContentEditable === true;
    };
    let last = false;
    const report = (typing: boolean): void => {
      if (typing === last) return;
      last = typing;
      void bridge().invoke('ui:typingFocus', typing).catch(() => { /* 通道断了不影响输入 */ });
    };
    const onIn = (e: FocusEvent): void => report(isEditable(e.target));
    const onOut = (e: FocusEvent): void => {
      /** 焦点移到另一个输入框时不该先报 false（会闪一下） */
      const next = e.relatedTarget;
      report(isEditable(next));
    };
    document.addEventListener('focusin', onIn, true);
    document.addEventListener('focusout', onOut, true);
    return () => {
      document.removeEventListener('focusin', onIn, true);
      document.removeEventListener('focusout', onOut, true);
    };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const tag = (e.target as HTMLElement)?.tagName;
      const typing = tag === 'INPUT' || tag === 'TEXTAREA';
      /**
       * **`Ctrl+K` 聚焦命令栏**（设计稿要求，任何页面都可用，输入框里也生效）。
       * 这是唯一的"全局抢占"快捷键 —— 其余快捷键在输入框里一律让路。
       */
      if ((e.ctrlKey || e.metaKey) && (e.key === 'k' || e.key === 'K')) {
        e.preventDefault();
        cmdInputRef.current?.focus();
        cmdInputRef.current?.select();
        return;
      }
      /**
       * **`Alt 1~4` 切页**（设计稿在侧栏悬停时展示，真实接通）。
       * 全屏播放时禁用 —— 那会儿切页会打断正在放的片子。
       */
      if (e.altKey && !typing && !fullscreen) {
        const map: Record<string, NavKey> = { '1': 'discover', '2': 'quark', '3': 'live', '4': 'library' };
        const target = map[e.key];
        if (target) { e.preventDefault(); goto(target); return; }
      }
      if (typing) return;
      const b = bridge();
      const k = e.key;
      if (k === ' ') { e.preventDefault(); void b.invoke('mpv:togglePause'); return; }
      if (k === 'Escape') {
        e.preventDefault();
        /**
         * **Esc 两段语义只在主进程实现一次**（`actEscape()`：菜单 → 全屏 →
         * 关闭播放），这里只转发。真机踩过的坑：主进程 `before-input-event`
         * **先于**页面执行，它已经退过全屏、React 的 `fullscreen` 还没重渲染，
         * 这里再判一遍就落到"关闭播放"分支 —— 按一次 Esc 视频直接没了。
         */
        void b.invoke('stage:escape');
        return;
      }
      if (k === 'f' || k === 'F') { e.preventDefault(); void b.invoke('stage:setFullscreen', !fullscreen); return; }
      if (k === 'm' || k === 'M') {
        e.preventDefault();
        const cur = mpvState?.muted ?? false;
        void b.invoke('mpv:setMuted', !cur);
        return;
      }
      /**
       * **v4.0.4：快进/快退统一 ±10s**。
       *
       * 这里原本还是 ±5s，和 mpv 侧 `sb-seek ±10`、HUD ±10 不一致 ——
       * 同一台机器上「键盘左右」和「底栏快进」跳不同距离，用户会觉得是 bug。
       * 直接走 `mpv:seekBy`（主进程按活跃引擎分派），四层输入彻底归一。
       */
      if (k === 'ArrowLeft') { e.preventDefault(); void b.invoke('mpv:seekBy', -10); return; }
      if (k === 'ArrowRight') { e.preventDefault(); void b.invoke('mpv:seekBy', 10); return; }
      if (k === 'ArrowUp') { e.preventDefault(); void nudgeVolume(5); return; }
      if (k === 'ArrowDown') { e.preventDefault(); void nudgeVolume(-5); return; }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [fullscreen, mpvState, playing]);

  async function seekBy(delta: number): Promise<void> {
    const b = bridge();
    const st = await b.invoke('mpv:state');
    const target = Math.max(0, st.positionSec + delta);
    await b.invoke('mpv:seek', target);
  }

  async function nudgeVolume(delta: number): Promise<void> {
    const b = bridge();
    const st = await b.invoke('mpv:state');
    await b.invoke('mpv:setVolume', mkVolume(st.volume + delta));
  }

  /* ============================================================
     播放清理
     ============================================================ */

  /**
   * **彻底停掉一切播放**（点播 + 直播 + 原生窗口）。
   *
   * 这是"切页必须释放"的唯一实现点：内嵌 `WebContentsView` 与 mpv 都是
   * **主窗口上的原生子窗口**，它们不随 React 路由卸载而消失 ——
   * 留着就会盖在新页面上、并且拦截鼠标（用户实测的"侧边栏点不动"）。
   */
  const stopEverything = useCallback(async (why: string) => {
    const b = bridge();
    /**
     * **第一步必须是"立刻隐藏"**，而且不 await。
     *
     * `live:stop` 内部要停 mpv、清本地缓存、排云端清理，那条链可能几百毫秒；
     * 这段时间里 `WebContentsView` 还浮在原位置拦截鼠标 ——
     * 用户点了侧边栏感觉像"界面死了"。隐藏是同步的、零成本的止血动作，
     * 必须抢在所有清理之前发出去。
     */
    void b.invoke('live:hideNow').catch(() => { /* 主进程没就绪 */ });
    /**
     * **同时硬藏透明 HUD**。
     *
     * 用户实锤：从直播切到网盘后，视频区原位置留着一个带 Win11 圆角灰边框与投影的
     * 透明大矩形，能透出底下的网盘内容，但框内所有元素点不动 ——
     * 那是 Layer 2 的 `HudWindow` 没被藏起来（它比 `WebContentsView` 更"隐形"，
     * 因为它本来就是全透明的，只在系统给它描边时才看得见）。
     * 两条通道并行发，谁也不等谁，保证切页第一帧两个原生层都让开。
     */
    void b.invoke('stage:hideHud').catch(() => { /* */ });
    try { await b.invoke('mpv:stop'); } catch { /* */ }
    try { await b.invoke('live:stop'); } catch { /* */ }
    try { await b.invoke('quark:cleanLocal'); } catch { /* */ }
    // 退播时顺手把全屏退掉，否则回到别的页面还是全屏黑块
    try { await b.invoke('stage:setFullscreen', false); } catch { /* */ }
    setPlaying(false);
    setEpisodes([]);
    setEpIndex(0);
    setLiveMeta(null);
    console.log('[app] 已停止全部播放（' + why + '）');
  }, []);

  /**
   * **切页**：无条件立刻改 nav，然后（如果是离开播放页）销毁媒体层。
   *
   * 顺序是刻意的：
   *   ① 先 `setNav` —— 界面**立即**响应，绝不被任何 await 拖住
   *      （旧版就是"在播时 nav 被 playing 门禁压住"，看起来像侧栏锁死）；
   *   ② 再异步停播 —— 停播慢一点没关系，界面已经切走了。
   */
  const goto = useCallback((next: NavKey) => {
    const leavingLive = navRef.current === 'live' && next !== 'live';
    const leavingPlayback = !(next === 'live' || (next === 'quark' && playing));
    const perf = (window as unknown as { __SBX_PERF__?: { navSwitchStart: number } }).__SBX_PERF__;
    if (perf) perf.navSwitchStart = performance.now();
    setNav(next);
    /**
     * **切页必须清空旧页的错误**。
     * 用户实测：夸克接口 400 那几条报错跟着切到直播页，还挡在底栏上 ——
     * 旧页面的错误对当前页面没有意义，一律在这里抹掉。
     */
    clearToasts();
    /**
     * **只要离开播放态，就先同步发一条硬藏 HUD**。
     *
     * 不能只在 `stopEverything()` 里发：那条分支带条件（`playing || liveMeta`），
     * 而"直播页看完切到网盘、此时 playing 已是 false"恰好不满足 —— 于是
     * HUD 留了下来，变成那块点不动的透明灰框。这里**无条件**发，幂等且廉价。
     */
    if (leavingPlayback) {
      void bridge().invoke('stage:hideHud').catch(() => { /* 主进程没就绪 */ });
    }
    // 离开直播页，或离开播放态 → 立刻销毁媒体层
    if (leavingLive || (leavingPlayback && (playing || liveMeta))) {
      void stopEverything('切到 ' + next);
    }
  }, [clearToasts, playing, liveMeta, stopEverything]);

  /* ---------------- 本地视频播放 ---------------- */
  const openLocalVideo = useCallback(async () => {
    try {
      const picked = await bridge().invoke('ui:pickLocalVideo');
      if (picked.canceled || !picked.path) return;
      await playLocal(picked.path, picked.name ?? '');
    } catch (e) {
      pushError(e);
    }
  }, [pushToast]);

  const playLocal = useCallback(async (filePath: string, name: string, startSec = 0) => {
    /**
     * **片名兜底**（v4.2.1）：调用方没给名字就从路径剥文件名。
     * 绝不能让 `title` 为空 —— 字幕搜索框要靠它预填，空着等于让用户重打一遍。
     */
    const shown = String(name || '').trim()
      || String(filePath || '').replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '');
    try {
      setPlayOrigin('quark');
      setNav('quark');
      setPlaying(true);
      setTitle(shown);
      setEpisodes([]);
      setEpIndex(0);
      setLiveMeta(null);
      // 文件路径要转成 file:// URL（mpv 认 file 协议）
      const url = filePath.startsWith('file://') ? filePath : 'file:///' + filePath.replace(/\\/g, '/');
      /**
       * **续播位置直接交给 mpv**（v4.0.0）。
       *
       * 旧实现在起播后 `setTimeout(900ms)` 再 `mpv:seek` —— 900ms 是拍脑袋的：
       * 首帧没出来时 seek 会被丢掉，出来晚于 900ms 又会跳帧闪一下。
       * `startSec` 由 `load()` 内部的 `seekAfterLoaded` 在 loadfile 完成时精确落位。
       *
       * v4.2.1：**显式传 `title`** —— 否则 mpv 侧的 `titleCache` 会拿到
       * `file:///C:/...` 整串（旧实现正是这样漏出去的）。
       */
      const r = await bridge().invoke('mpv:load', startSec > 0
        ? { url, title: shown, startSec }
        : { url, title: shown });
      if (!r.ok) throw new Error(r.error ?? '播放失败');
      // 起播后重报一次视频区（mpv 窗口刚出现，尺寸要贴合）
      setTimeout(() => { void reportVideoRect(); }, 260);
      setTimeout(() => { void reportVideoRect(); }, 700);
    } catch (e) {
      setPlaying(false);
      pushToast(`打不开这个视频：${formatErrorMessage(e)}`, 'error');
    }
  }, [pushToast, reportVideoRect]);

  /**
   * **本地播放入口挂到 window**（仅用于自动化验收）。
   *
   * 为什么不走合成 `drop` 事件：Electron 的 `webUtils.getPathForFile`
   * 只认真实磁盘文件，`new File([...])` 合成出来的拿不到路径 ——
   * 于是 `playLocal` 根本不被调用，`nav` 停在原地、`PlayerStage` 不挂载
   * （v3.2.0 验收脚本第一版就这样连锁假失败 3 条）。
   *
   * 这里暴露的是**与拖放/选择文件完全同一个函数**，不是旁路，
   * 所以验收覆盖的仍是真实路径。生产环境无副作用（只是一个引用）。
   */
  useEffect(() => {
    (window as unknown as { __sbxPlayLocal?: (p: string, n: string) => Promise<void> }).__sbxPlayLocal = playLocal;
    return () => {
      try { delete (window as unknown as { __sbxPlayLocal?: unknown }).__sbxPlayLocal; } catch { /* */ }
    };
  }, [playLocal]);

  /**
   * 夸克起播后的回调（QuarkPage 调）。
   *
   * 注意：**mpv 已经在主进程里起播了**（quark:playShare 内部串了 stage.play），
   * 这里只负责把界面切到播放页 + 填选集栏 + 重报视频区。
   */
  const onQuarkPlayed = useCallback((r: {
    title: string; episodes: readonly ShareEpisode[]; index: number; total: number;
    resumeHint?: {
      resume: boolean; atSec: number; percent: number;
      currentTime: number; duration: number; reason: 'too-early' | 'finished' | 'invalid' | '';
    };
  }) => {
    /** 从网盘/顶栏链接起播 → 返回落点是网盘（v3.1.1 来源页） */
    setPlayOrigin('quark');
    setPlaying(true);
    setTitle(r.title);
    setEpisodes(r.episodes);
    setEpIndex(r.index);
    setLiveMeta(null);
    setTimeout(() => { void reportVideoRect(); }, 260);
    setTimeout(() => { void reportVideoRect(); }, 700);
    /**
     * **续播提示**：用户要求「已从 MM:SS 继续播放」+ 一个可点的「从头播放」。
     * `action.kind` 由 Toast 渲染层分派（`resume-restart` 会真的 seek 到 0）。
     */
    const h = r.resumeHint;
    if (h && h.resume) {
      pushToast(`已从 ${formatClock(h.atSec)} 继续播放`, 'info', { label: '从头播放', kind: 'resume-restart' });
      pushToastActionRef.current = () => { void bridge().invoke('mpv:seek', 0).catch(() => { /* */ }); };
    } else if (h && h.reason === 'finished') {
      pushToast('上次已看完，这次从头开始');
    }
    setLibrarySeed((n) => n + 1);
  }, [reportVideoRect, pushToast]);

  /**
   * **0ms 进入舞台**（点击即响应，不等网络）。
   *
   * 真机账单：点 `02.mp4` → 会话就绪 **861ms**，这期间界面停在文件列表上
   * 一动不动，用户以为"点了没反应"（实际是在解析）。
   *
   * 现在点击那一刻**同步**切到播放页并显示「正在解析夸克原画流…」，
   * 真正的取流在后台继续；成功则原地换成画面，失败则退回列表并报错。
   * 语义上 `playing` 为真、`parsing` 也为真 —— 两者都真时舞台显示加载层，
   * 播放器坐标照常上报（mpv 窗口一起来就能贴合）。
   */
  const enterStagePending = useCallback((title: string) => {
    setPlaying(true);
    setParsing(true);
    setTitle(title);
    setEpisodes([]);
    setEpIndex(0);
    setEpPending(null);
    setLiveMeta(null);
    setTimeout(() => { void reportVideoRect(); }, 120);
  }, [reportVideoRect]);

  /** 解析失败/用户取消：退回网盘列表（不碰播放器，本来就没起播） */
  const leaveStagePending = useCallback(() => {
    setParsing(false);
    setPlaying(false);
    setEpisodes([]);
    setEpIndex(0);
    setEpPending(null);
  }, []);

  /** 解析成功：加载层收起，画面接管 */
  const settleStagePending = useCallback(() => { setParsing(false); }, []);

  /** 切集（选集栏点击）：0ms 响应，失败回退 */
  const selectEpisode = useCallback(async (i: number) => {
    const mySeq = ++epSwitchSeq.current;
    const prev = epIndex;
    /**
     * **点击那一刻就动**（v4.0.2）：高亮目标集 + 行内转圈 + 白话提示。
     * 旧实现要等 `quark:selectEpisode` 走完转存/直链（5~8 秒）才 setEpIndex，
     * 用户看到的是"点了没反应 / 点第 4 集还播第 1 集"。
     */
    setEpIndex(i);
    setEpPending(i);
    pushToast(`正在切换至第 ${i + 1} 集…`);
    try {
      const r = await bridge().invoke('quark:selectEpisode', i);
      if (mySeq !== epSwitchSeq.current) return;
      if (!r.ok) {
        setEpIndex(prev);
        pushToast(r.error.message, 'error');
        return;
      }
      setEpIndex(r.data.index);
      setTitle(r.data.title);
      setEpisodes(r.data.episodes);
      pushToast(`已切到第 ${r.data.index + 1} 集`);
      setTimeout(() => { void reportVideoRect(); }, 300);
    } catch (e) {
      if (mySeq !== epSwitchSeq.current) return;
      setEpIndex(prev);
      pushError(e);
    } finally {
      if (mySeq === epSwitchSeq.current) setEpPending(null);
    }
  }, [epIndex, pushToast, pushError, reportVideoRect]);

  /**
   * **返回网盘**（影院壳子的 `← 返回网盘`）。
   *
   * 三条要求，缺一条就是"割裂感"：
   *  ① 立刻停播（mpv 窗口要收掉，不能留在屏幕上）；
   *  ② 清本地缓存（不把几个 G 留在盘上）；
   *  ③ **不重置网盘浏览上下文** —— `QuarkPage` 只在 `nav==='quark' && !playing`
   *     时才渲染，它自己的 `listing` state 会随卸载丢失。
   *     所以这里把"刚才在哪"记进 sessionStorage，QuarkPage 挂载时读回来。
   */
  const backToQuark = useCallback(async () => {
    const b = bridge();
    /**
     * **顺序同样重要**：先同步硬藏 HUD（零成本止血），再停播、清缓存、退全屏。
     * 少了 `stage:hideHud`，那块透明浮层可能留在原地 —— 它虽然看不见，
     * 但会拦鼠标（与切页那条是同一类问题）。
     */
    void b.invoke('stage:hideHud').catch(() => { /* */ });
    try { await b.invoke('mpv:stop'); } catch { /* */ }
    try { await b.invoke('quark:cleanLocal'); } catch { /* */ }
    try { await b.invoke('stage:setFullscreen', false); } catch { /* */ }
    setPlaying(false);
    setEpIndex(0);
  }, []);

  /** 键盘 effect 里通过 ref 调它（避免 TDZ，见 closePlaybackRef 的说明） */
  /** ⚠ 实际赋值在 `exitPlaybackToOrigin` 定义之后（手机顺序：必须先有函数） */

  /**
   * **直接拉起夸克扫码登录**（Toast 动作 / 状态栏按钮共用同一个出口）。
   *
   * 统一在这里做，是因为用户实测反馈「提示要重新登录，但满界面找不到按钮」：
   * 现在无论从哪个入口（提示条、状态栏、设置），都走这一个函数，
   * 一定弹窗、一定给反馈。
   */
  const openQuarkLogin = useCallback(async () => {
    clearToasts();
    try {
      const r = await bridge().invoke('quark:login');
      if (!r.ok) {
        pushToast(r.error.message, 'error');
        return;
      }
      pushToast(`已登录：${r.data.nickname || '夸克用户'}`);
      /** 登录成功后必须把目录/状态拉一次（新 Cookie 已落盘） */
      setQuarkReloadSeed((n) => n + 1);
    } catch (e) {
      pushError(e);
    }
  }, [clearToasts, pushToast]);

  /**
   * **顶栏命令条的双模分流**。
   *
   *  ① 夸克分享链接（`pan.quark.cn/s/` 或任何 http(s)）→ **保持原有"回车直接开播"**
   *  ② 普通片名关键词 → **自动切到发现大厅展示搜索结果**（阶段 4 新增）
   *     同时在发现页给一个「搜我的网盘」出口，不强迫用户改习惯
   *
   * 为什么普通词不再直接搜网盘：夸克的文件名搜索对中文片名的召回很差
   * （实测「流浪地球」在文件名模糊匹配下经常 0 结果），先用豆瓣找到准确片名，
   * 再带着准确片名去网盘搜，命中率高得多。
   */
  const runCommand = useCallback(async (text: string) => {
    const raw = text.trim();
    if (!raw) return;
    /** ① 链接 → 直接开播 */
    if (/pan\.quark\.cn\/s\//.test(raw) || /^https?:\/\//i.test(raw)) {
      try {
        /**
         * ⚠ **必须先同步挂载 PlayerStage**（v3.5.0 修）。
         *
         * 旧写法只 `setNav('quark')`：`playing` 仍是 false，`PlayerStage`
         * 根本没渲染 → `stageRef` 为 null → 渲染层从不上报舞台矩形 →
         * 主进程只能拿 `safeMpvDip()` 的兜底盒子摆 mpv。
         * 而 mpv 那一下已经按自己的默认几何建了窗 —— 于是"在没舞台的时候起播"，
         * 表现为跳出一个不贴合界面的独立大窗。
         *
         * 与 `startPanPlayback` 完全同一套顺序：先挂舞台、再起播，
         * 中间不留任何 await 的空档。
         */
        setPlayOrigin('discover');
        setNav('quark');
        setPlaying(true);
        setParsing(true);
        setTitle('');
        setEpisodes([]);
        setEpIndex(0);
        setLiveMeta(null);
        clearToasts();
        /** 舞台一挂上就开始上报矩形（120/260/700ms 连续三次，与播放页同节奏） */
        setTimeout(() => { void reportVideoRect(); }, 120);
        setTimeout(() => { void reportVideoRect(); }, 260);
        setTimeout(() => { void reportVideoRect(); }, 700);
        const r = await bridge().invoke('quark:playShare', { rawText: raw });
        if (!r.ok) {
          /** 起播失败要把舞台收掉，否则留一块空舞台 + 解析中遮罩 */
          setPlaying(false);
          setParsing(false);
          pushToast(r.error.message, 'error');
          return;
        }
        setGlobalPaste('');
        setParsing(false);
        onQuarkPlayed({
          title: r.data.title, episodes: r.data.episodes,
          index: r.data.index, total: r.data.total,
        });
        pushToast(r.data.total > 1 ? `共 ${r.data.total} 集，从第 ${r.data.index + 1} 集开始` : '开始播放');
      } catch (e) {
        setPlaying(false);
        setParsing(false);
        pushError(e);
      }
      return;
    }
    /** ② 普通关键词 → 发现大厅搜索 */
    clearToasts();
    setGlobalPaste('');
    pushDiscoverSearch(raw);
    setNav('discover');
    pushToast(`正在豆瓣搜索「${raw}」`);
  }, [clearToasts, onQuarkPlayed, pushDiscoverSearch, pushToast, pushError, reportVideoRect]);

  /** 让剪贴板 effect 调到最新的 `runCommand` */
  runCommandRef.current = (t: string) => { void runCommand(t); };

  /**
   * **发现页点「直接播放」→ 走完整播放舞台闭环**（v3.1.1 的核心修复）。
   *
   * v3.1.0 的严重缺陷：发现页自己调 `quark:playShare` 起播，但 `nav` 还是
   * `'discover'` → `PlayerStage` 从未挂载 → `stageRef` 为 null →
   * 渲染层从不上报舞台矩形 → 主进程只能走 `safeVideoDip()`（top=52）→
   * mpv 变成一个**浮在海报墙/抽屉上、没有播放顶栏与底栏、ESC 也关不掉**的窗口。
   *
   * 现在的顺序（每一步都必须同步发生，不能被 await 拖住）：
   *  ① `setPlayOrigin('discover')` —— 记来源，供「← 返回发现」与关闭后回跳；
   *  ② `setNav('quark')` + `setPlaying(true)` + `setParsing(true)`
   *     —— **第一帧就挂载 PlayerStage**，`stageRef` 立即有值；
   *  ③ 抽屉由 DiscoverPage 卸载（`nav` 已不是 discover），无需额外指令；
   *  ④ 再异步起播（带自动换源）。渲染层 `reportVideoRect` 会在 120/260/700ms
   *     连续上报，mpv 窗口一出现就被摆到 `top = 52+44` 的舞台矩形里。
   */
  const startPanPlayback = useCallback(async (req: PlayPanRequest) => {
    const { item, pool, knownDead } = req;
    setPlayOrigin('discover');
    setNav('quark');
    setPlaying(true);
    setParsing(true);
    setTitle(item.title);
    setEpisodes([]);
    setEpIndex(0);
    setLiveMeta(null);
    clearToasts();
    /** 舞台挂载后立刻开始上报矩形（与 enterStagePending 同一套节奏） */
    setTimeout(() => { void reportVideoRect(); }, 60);
    setTimeout(() => { void reportVideoRect(); }, 200);

    /**
     * **自动换源**（沿用 v3.1.0 的判定，但移到了 App 这一层，
     * 这样"关抽屉 + 切舞台"永远是第一步，不会被起播耗时拖住）。
     */
    const MAX_TRIES = 8;
    const startAt = Math.max(0, pool.findIndex((x) => x.shareId === item.shareId));
    const order: PanResource[] = [];
    for (let k = 0; k < pool.length; k++) order.push(pool[(startAt + k) % pool.length]!);

    const tried: string[] = [];
    const dead: string[] = [];
    let lastErr = '';
    for (const cand of order) {
      if (tried.length >= MAX_TRIES) break;
      if (tried.includes(cand.shareId)) continue;
      /** 已知失效跳过（用户点的那条除外 —— 那是他在「再试一次」） */
      if (knownDead.includes(cand.shareId) && cand.shareId !== item.shareId) continue;
      tried.push(cand.shareId);
      if (tried.length > 1) pushToast(`这条片源用不了，正在换第 ${tried.length} 条…`);
      try {
        const rawText = cand.password ? `${cand.url} 提取码：${cand.password}` : cand.url;
        const r = await bridge().invoke('quark:playShare', { rawText, fast: true });
        if (r.ok) {
          setParsing(false);
          setTitle(r.data.title || cand.title);
          setEpisodes(r.data.episodes);
          setEpIndex(r.data.index);
          setTimeout(() => { void reportVideoRect(); }, 260);
          setTimeout(() => { void reportVideoRect(); }, 700);
          pushToast('已开始播放');
          setLibrarySeed((n) => n + 1);
          /** 中途确认失效的登记到 App 层（下次搜到会沉底，且不再重试） */
          markPanDead(dead);
          /** ⚠ 成功时不把"没试过的"或"被跳过的"算失效 —— 只记 dead 里真正失败的 */
          return;
        }
        if (r.error.code !== 'BAD_INPUT') {
          lastErr = r.error.message;
          break;
        }
        /**
         * **只有"真的失效/真的没视频"才登记为死链**（v3.1.1 修复误标）。
         *
         * 判据来自主进程 `looksLikeDeadShare`：只有上游回
         * `41012 好友已取消了分享` / `41031` / 裸 404 时才转成 BAD_INPUT
         * （见 `api.ts` 的 shareToken）。而"分享里没有可播视频"虽然也是
         * BAD_INPUT，但它**不代表链接失效** —— 用户看到的「已失效」标签
         * 必须只给真失效，否则正在正常起播的链接也会被标死。
         */
        if (isRealDeadShare(r.error)) dead.push(cand.shareId);
      } catch (e) {
        lastErr = formatErrorMessage(e);
        break;
      }
    }
    /** 全部失败 → 退出舞台、回发现页并说明原因（绝不留一个黑舞台） */
    setParsing(false);
    setPlaying(false);
    setEpisodes([]);
    setEpIndex(0);
    setNav('discover');
    markPanDead(dead);
    pushToast(lastErr || `这 ${tried.length} 条片源都打不开，换个片名再搜一次`, 'error');
  }, [clearToasts, markPanDead, pushToast, reportVideoRect]);

  /**
   * **退出播放并回到来源页**（顶部「← 返回上一层」/「× 关闭」/ Esc 共用）。
   *
   * **0ms 界面响应**（v4.1.0）：旧实现 `await mpv:stop`（含 `dispose` 600ms
   * 优雅退出）→ `await quark:cleanLocal`（删磁盘缓存）→ 才 `setPlaying(false)`，
   * 用户点返回后要等 1~2 秒界面才切。现在顺序反过来：
   *
   *   ① 同步 `stage:hideHud`（零成本止血）
   *   ② **立刻** `setPlaying(false)` + 切路由 → 这一帧就完成，用户看不到延迟
   *   ③ 停播 / 清缓存 / 退全屏全部扔后台，带 `playSessionSeq` 序号：
   *      用户若立刻点了下一部，新片起播时序号已递增，旧的后台任务
   *      **绝不敢再动新会话的 mpv / 缓存**。
   */
  const exitPlaybackToOrigin = useCallback(async () => {
    const origin = playOriginRef.current;
    const b = bridge();
    /** ① 同步硬藏 HUD（零成本止血） */
    void b.invoke('stage:hideHud').catch(() => { /* */ });
    /** ② 界面立刻切走 —— 这一行之前不能有任何 await */
    setPlaying(false);
    setParsing(false);
    setEpIndex(0);
    if (origin === 'discover') {
      setNav('discover');
    } else if (origin === 'library') {
      setNav('library');
    } else {
      setNav('quark');
    }
    setLibrarySeed((n) => n + 1);
    /**
     * ③ 后台收尾（不 await）。`playSeq` 是本次退出的会话号：
     * 主进程侧 `mpv:stop` 自带"新会话优先"保护（见 ipc.ts 的 stopSeq），
     * 这里再包一层只为把三件事并发发出去，缩短短尾时间。
     */
    const seq = ++playSessionSeqRef.current;
    void (async () => {
      try { await b.invoke('mpv:stop'); } catch { /* */ }
      if (seq !== playSessionSeqRef.current) return; /* 用户已点新片 → 别清它的缓存 */
      try { await b.invoke('quark:cleanLocal'); } catch { /* */ }
      try { await b.invoke('stage:setFullscreen', false); } catch { /* */ }
    })();
  }, []);

  /**
   * **回到首页**（播放页顶栏「⌂ 回到首页」，v4.1.0）。
   *
   * 与「返回上一层」的区别：这里**不保留任何上下文** ——
   * 停播、清空搜索词、关闭详情抽屉，直接落到发现大厅主页面。
   */
  const goHomeFromPlayback = useCallback(() => {
    const b = bridge();
    void b.invoke('stage:hideHud').catch(() => { /* */ });
    setPlaying(false);
    setParsing(false);
    setEpIndex(0);
    /**
     * 清搜索/抽屉上下文，落到干净首页：
     * 把快照重置成"空"再切 nav，DiscoverPage 重新挂载时读到的就是空白态。
     */
    setDiscoverSnap(null);
    setDiscoverResetSignal((n) => n + 1);
    setNav('discover');
    const seq = ++playSessionSeqRef.current;
    void (async () => {
      try { await b.invoke('mpv:stop'); } catch { /* */ }
      if (seq !== playSessionSeqRef.current) return;
      try { await b.invoke('quark:cleanLocal'); } catch { /* */ }
      try { await b.invoke('stage:setFullscreen', false); } catch { /* */ }
    })();
  }, []);

  /** 让键盘 Esc /「× 关闭」/ evt:closePlayback 都回到**来源页**（v3.1.1） */
  closePlaybackRef.current = () => { void exitPlaybackToOrigin(); };

  /** 从发现页/收藏跳去网盘按片名搜索（详情面板动作 1） */
  const findInQuark = useCallback((titleMain: string) => {
    const t = titleMain.trim();
    if (!t) return;
    clearToasts();
    setNav('quark');
    setQuarkSearchSeed(t);
    pushToast(`正在网盘搜索「${t}」`);
  }, [clearToasts, pushToast]);

  /** 详情面板动作 2：聚焦顶栏命令条并提示粘贴 */
  const askPasteLink = useCallback(() => {
    const el = document.querySelector<HTMLInputElement>('[data-role="command-bar"]');
    if (el) { el.focus(); el.select(); }
    pushToast('把这部片的夸克分享链接粘贴到顶部命令条，回车即可播放');
  }, [pushToast]);

  /**
   * **从记录页一键续播**。
   *
   * 三条来源各自走最合适的入口：
   *   · `quark`       → `quark:playFile(fid)`（主进程内部已做续播判定与 seek）
   *   · `quark-share` → `quark:playShare({ rawText: shareKey })`（重新解析）
   *   · `local`       → `mpv:load` + 起播后 seek
   *
   * 不在这里重算阈值 —— 主进程 `playPrepared` 已经统一判定（`decideResume`）。
   */
  const resumeFromHistory = useCallback(async (
    h: HistoryEntry,
    /** 从哪一页点的续播（决定「← 返回…」与关闭后的落点） */
    from: 'quark' | 'discover' | 'library' = 'library',
  ) => {
    clearToasts();
    setPlayOrigin(from);
    const want = decideResume(h.currentTime, h.duration);
    const at = want.action === 'resume' ? want.atSec : 0;
    try {
      if (h.sourceType === 'local' && h.filePath) {
        /** 续播位置走 `mpv:load({ startSec })`（v4.0.0：删掉 900ms 拍脑袋 seek） */
        await playLocal(h.filePath, h.title, at);
        if (at > 0) {
          pushToast(`已从 ${formatClock(at)} 继续播放`, 'info', { label: '从头播放', kind: 'resume-restart' });
        }
        pushToast(`正在播放 ${h.title}`);
        return;
      }
      setNav('quark');
      enterStagePending(h.title);
      /**
       * **裸 `shareId` 自动补全**（v3.3.1）。
       *
       * v3.3.0 的历史记录里 `shareKey` 存的是裸 id（`0123456789ab`），
       * 直接喂给 `quark:playShare` 会被解析器拒掉 → 卡片点了必然没反应。
       * 主进程侧也有兜底，但这里先规整一次，日志里能看出是旧数据。
       */
      const shareKey = h.shareKey ? normalizeShareKey(h.shareKey) : '';
      const useShare = h.sourceType === 'quark-share' && Boolean(shareKey);
      if (!useShare && !h.fid) {
        leaveStagePending();
        setNav(from === 'discover' ? 'discover' : from === 'quark' ? 'quark' : 'library');
        pushToast(`「${h.title}」缺少播放信息，无法续播。可以点卡片右上角 × 清掉这条记录。`, 'error');
        return;
      }
      /**
       * **分享续播统一走快速路径**（v3.7.0 真机根因）。
       *
       * 旧实现漏传 `fast: true`，与发现页一键起播（`fast: true`）走了两条路：
       * 大合集分享会**展开全目录**再挑集 —— 慢、且更容易撞风控/超时，
       * 真机表现就是首页点「继续观看」报"网络有点问题"。
       * 这里与发现页完全对齐。
       */
      let r = useShare
        ? await bridge().invoke('quark:playShare', { rawText: shareKey, fast: true })
        : await bridge().invoke('quark:playFile', h.fid);
      /**
       * **分享路失败 → 有 fid 就用云盘直连兜底**（v3.7.0）。
       *
       * 分享解析可能因临时限流/风控失败，但只要当初转存的文件还在自己网盘里，
       * `playFile(fid)` 能直接秒播 —— 没必要让用户重找片源。
       * 仅当分享失败**不是**"分享本身失效"（那种 fid 也没意义/或 fid 也死了）时兜底。
       */
      if (!r.ok && useShare && h.fid && !/41012|41031|41008|41010|41011/.test(`${r.error?.detail ?? ''} ${r.error?.message ?? ''}`)) {
        const viaOwn = await bridge().invoke('quark:playFile', h.fid).catch(() => null);
        if (viaOwn && viaOwn.ok) {
          pushToast('分享解析没成功，已用云盘里的同一份文件起播', 'info');
          r = viaOwn;
        }
      }
      if (!r.ok) {
        leaveStagePending();
        setNav(from === 'discover' ? 'discover' : from === 'quark' ? 'quark' : 'library');
        pushToast(explainResumeFailure(r.error, h.title), 'error');
        return;
      }
      settleStagePending();
      onQuarkPlayed({
        title: r.data.title, episodes: r.data.episodes,
        index: r.data.index, total: r.data.total,
        ...(r.data.resumeHint ? { resumeHint: r.data.resumeHint } : {}),
      });
      /** `onQuarkPlayed` 会把来源设成 quark，这里按实际来源页覆盖回来 */
      setPlayOrigin(from);
    } catch (e) {
      leaveStagePending();
      pushError(e);
    }
  }, [clearToasts, enterStagePending, leaveStagePending, playLocal, onQuarkPlayed, pushError, pushToast, settleStagePending]);

  /** 收藏卡片点击：能直接续播就续播，否则带去网盘搜 */
  const resumeFromFavorite = useCallback(async (f: FavoriteEntry) => {
    if (f.fid || f.shareKey || f.filePath) {
      await resumeFromHistory({
        id: f.id, title: f.title, sourceType: f.sourceType,
        fid: f.fid, filePath: f.filePath, dirFid: f.dirFid, shareKey: f.shareKey,
        currentTime: 0, duration: 0, percent: 0, poster: f.poster, updatedAt: f.updatedAt,
      });
      return;
    }
    findInQuark(f.title);
  }, [resumeFromHistory, findInQuark]);

  /**
   * **发现页「继续观看」横排的数据**（v3.4.0：从一条扩到多条）。
   *
   * 取有实际进度（0.5% ~ 95%）的记录，最多 6 条。`librarySeed` 变化时重取，
   * 所以看完一段回到发现页，卡片上的时间点会自动更新。
   * 记录为空 → `resumeList` 为空 → 整行不渲染。
   */
  const [resumeEntry, setResumeEntry] = useState<HistoryEntry | null>(null);
  const [resumeList, setResumeList] = useState<readonly HistoryEntry[]>([]);
  useEffect(() => {
    void bridge().invoke('library:history')
      .then((list) => {
        const alive = list.filter((h) => h.percent > 0.5 && h.percent < 95).slice(0, 6);
        setResumeList(alive);
        setResumeEntry(alive[0] ?? null);
      })
      .catch(() => { setResumeList([]); setResumeEntry(null); });
  }, [librarySeed]);
  const resumeBar = useMemo(() => (resumeEntry
    ? { title: resumeEntry.title, atSec: resumeEntry.currentTime, durationSec: resumeEntry.duration }
    : null), [resumeEntry]);

  /**
   * **清掉这条「继续观看」记录**（v3.3.1）。
   *
   * 失效的分享（作者删了/换码了）会永远占着首页 C 位，点进去只报错。
   * 卡片右上角「×」直接删历史记录并刷新横条：先乐观清空 UI，
   * 再让 `librarySeed` 触发重新拉取（拿到下一条有效记录）。
   */
  const dismissResumeEntry = useCallback(() => {
    const cur = resumeEntry;
    if (!cur) return;
    setResumeEntry(null);
    void bridge().invoke('library:removeHistory', cur.id)
      .then((removed) => {
        if (removed === false) {
          setResumeEntry(cur);
          pushToast('删除失败，请稍后再试', 'error');
        } else {
          pushToast('已从「继续观看」移除');
        }
        setLibrarySeed((n) => n + 1);
      })
      .catch(() => {
        /** 删失败就把卡片放回去，别让用户以为删成功了 */
        setResumeEntry(cur);
        setLibrarySeed((n) => n + 1);
        pushToast('删除失败，请稍后再试', 'error');
      });
  }, [resumeEntry, pushToast]);

  /* ---------------- 拖拽视频 ---------------- */
  useEffect(() => {
    const onDrop = (e: DragEvent): void => {
      e.preventDefault();
      const f = e.dataTransfer?.files?.[0];
      if (!f) return;
      /**
       * **Electron 32+ 没有 `File.path` 了**（实测 `'path' in new File([], 'x') === false`）。
       * 老写法 `(f as File & {path?:string}).path` 永远 undefined，
       * 表现为"拖进去毫无反应，只弹一句拿不到路径"。
       * 正确做法：preload 里的 `webUtils.getPathForFile(file)`。
       */
      const p = bridge().pathForFile(f) || (f as File & { path?: string }).path || '';
      if (!p) {
        pushToast('拖进来的文件拿不到路径，请改用「选择本地视频」按钮', 'error');
        return;
      }
      void playLocal(p, f.name);
    };
    const onOver = (e: DragEvent): void => { e.preventDefault(); };
    window.addEventListener('drop', onDrop);
    window.addEventListener('dragover', onOver);
    return () => {
      window.removeEventListener('drop', onDrop);
      window.removeEventListener('dragover', onOver);
    };
  }, [playLocal, pushToast]);

  /* ---------------- 收藏 id（发现页心形状态） ---------------- */
  useEffect(() => {
    void bridge().invoke('library:favorites')
      .then((list) => setFavoriteIds(list.map((f) => f.id)))
      .catch(() => { /* 未启用时静默 */ });
  }, [librarySeed]);

  /**
   * **窗口获焦时识别剪贴板里的夸克分享链接**。
   *
   * 典型路径：在浏览器/群里看到「pan.quark.cn/s/xxx」，复制 → 切回软件，
   * 立刻弹一条「检测到夸克分享链接 / 立即播放」，点一下就开播。
   *
   * 三条纪律：
   *  ① **只在非播放态提示**（`playing` 时不打扰正在看的片子）；
   *  ② **同一条链接只提示一次**（`lastClipboardRef` 去重，切来切去不会反复弹）；
   *  ③ 读剪贴板失败一律静默（无权限 / 隐私模式是常态，不能因此报错）。
   */
  const lastClipboardRef = useRef<string>('');
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onFocus = (): void => {
      if (playing) return;
      void (async () => {
        try {
          const text = await navigator.clipboard.readText();
          if (!text || !/pan\.quark\.cn\/s\//.test(text)) return;
          const m = text.match(/https?:\/\/pan\.quark\.cn\/s\/[^\s"'，。]+/);
          if (!m) return;
          const link = m[0];
          if (link === lastClipboardRef.current) return;   // 同一条不重复打扰
          lastClipboardRef.current = link;
          pushToast('检测到夸克分享链接', 'info', {
            label: '立即播放',
            kind: 'resume-restart',
          });
          /** Toast 的行内动作走全局单槽；`runCommand` 在后面才定义，用 ref 间接调用 */
          pushToastActionRef.current = () => { runCommandRef.current?.(link); };
        } catch { /* 读不到剪贴板就算了 */ }
      })();
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [playing, pushToast]);

  /* ---------------- 退出全屏 ---------------- */
  const exitFullscreen = useCallback(async () => {
    try { await bridge().invoke('stage:setFullscreen', false); } catch { /* */ }
  }, []);

  const navTitle = useMemo(() => NAV_TITLE[nav], [nav]);
  const navSubtitle = useMemo(() => NAV_SUBTITLE[nav], [nav]);

  /* ---------------- 子组件回调稳定化（v4.2.0） ----------------
   * `Sidebar` / `CmdBar` / `EnhancePanel` / `PosterCard` / `PanResultList`
   * 都上了 `React.memo`；但 memo 只做浅比较 —— 父级每次渲染新建一个箭头函数，
   * props 引用就变了，memo 完全失效。这里把这些回调全部 `useCallback` 固定，
   * 播放期间只要离散状态没变，这些子树**一次都不会重渲染**。
   */
  const cbOpenLocal = useCallback(() => { void openLocalVideo(); }, [openLocalVideo]);
  /** 「搜盘源管理」：切到发现页并推一个递增信号（v4.0.0） */
  const cbPanManage = useCallback(() => {
    setNav('discover');
    setOpenSourcesSignal((n) => n + 1);
  }, []);
  /** 侧栏宽度上报（v3.4.0 几何护栏铁律：240 / 76 两态都要实时回报） */
  const cbSidebarWidth = useCallback((w: number) => {
    void bridge().invoke('stage:setSidebarWidth', w).catch(() => { /* 主进程没就绪 */ });
  }, []);
  const cbCmdSubmit = useCallback((t: string) => { void runCommand(t); }, [runCommand]);
  const cbCmdSearch = useCallback((q: string) => {
    pushDiscoverSearch(q);
    setNav('discover');
  }, [pushDiscoverSearch]);
  const cbCmdPanDirect = useCallback((q: string) => {
    pushDiscoverSearch(q);
    setNav('discover');
    pushToast(`正在全网搜「${q}」的夸克片源`);
  }, [pushDiscoverSearch, pushToast]);
  /** v4.2.7：Tab 改成 Keep-Alive 后这些 props 必须引用稳定，否则藏着的页也会跟着重渲染 */
  const cbLiveState = useCallback((m: LivePlayMeta | null) => { setLiveMeta(m); }, []);
  const cbRequestFullscreen = useCallback(() => {
    void bridge().invoke('stage:setFullscreen', true);
  }, []);
  const cbQuarkSeedUsed = useCallback(() => setQuarkSearchSeed(''), []);
  const cbOpenQuarkLogin = useCallback(() => { void openQuarkLogin(); }, [openQuarkLogin]);
  const cbSearchSeedUsed = useCallback(() => {
    setDiscoverSearchSeed({ kw: '', seq: seedSeqRef.current });
  }, []);
  const cbFavoritesChanged = useCallback(() => {
    setLibrarySeed((n) => n + 1);
    void bridge().invoke('library:favorites')
      .then((list) => setFavoriteIds(list.map((f) => f.id)))
      .catch(() => { /* */ });
  }, []);
  const cbResumeEntry = useCallback((h: HistoryEntry) => { void resumeFromHistory(h, 'discover'); }, [resumeFromHistory]);
  const cbRemoveResumeEntry = useCallback((h: HistoryEntry) => {
    setResumeList((prev) => prev.filter((x) => x.id !== h.id));
    void bridge().invoke('library:removeHistory', h.id)
      .then((ok) => {
        pushToast(ok ? `已移除「${h.title}」` : '删除失败，请稍后再试', ok ? 'info' : 'error');
        setLibrarySeed((n) => n + 1);
      })
      .catch(() => { pushToast('删除失败，请稍后再试', 'error'); setLibrarySeed((n) => n + 1); });
  }, [pushToast]);
  const cbResume = useCallback(() => {
    if (resumeEntry) void resumeFromHistory(resumeEntry, 'discover');
  }, [resumeEntry, resumeFromHistory]);
  const cbPlayPan = useCallback((req: PlayPanRequest) => { void startPanPlayback(req); }, [startPanPlayback]);
  const cbHistoryResume = useCallback((h: HistoryEntry) => { void resumeFromHistory(h); }, [resumeFromHistory]);
  const cbHistoryResumeFav = useCallback((f: FavoriteEntry) => { void resumeFromFavorite(f); }, [resumeFromFavorite]);

  /* ============================================================
     渲染
     ------------------------------------------------------------
     路由结构（**nav 是唯一真相**，playing 只影响"哪一页内部显示舞台"）：
       nav === 'live'                → LivePage（自带左舞台 + 右频道栏）
       nav === 'quark' && playing    → PlayerStage（点播舞台）
       nav === 'quark'               → QuarkPage
       nav === 'settings'            → SettingsPanel
       其它                          → Placeholder
     ============================================================ */
  return (
    <div className="app-shell" style={{ background: 'var(--bg)' }}>
      <Sidebar
        nav={nav}
        onNav={goto}
        theme={theme}
        onTheme={setTheme}
        onOpenLocal={cbOpenLocal}
        onPanManage={cbPanManage}
        /**
         * **实时上报侧栏宽度**（v3.4.0 几何护栏铁律）。
         * 主进程的 `safeVideoDip()` / `clampEmbedRect` 都读这个值；
         * 240 常规 / 76 折叠两种态下视频区左边界永远贴合侧栏右边缘。
         */
        onWidthChange={cbSidebarWidth}
        updateReady={updateReady}
      />

      {/*
        ⚠ `min-h-0` + `overflow-hidden` 是**必须的**（v3.5.1 真机阻塞级缺陷）。
        少了 `min-h-0`，flex 子项的 `min-height` 默认是 `auto`——
        内容一高就拒绝收缩，把 `.app-shell` 的行撑破，发现页 `.app-scroll`
        随之变成 scrollHeight === clientHeight，**完全滚不动**。
        `overflow-hidden` 再兜一层：内容区永远不许把顶栏/侧栏挤出去。
      */}
      <main className="flex min-w-0 min-h-0 flex-1 flex-col overflow-hidden" style={{ background: 'var(--bg)' }}>
        {/* ---------------- 顶栏（64px，无边框，可拖动窗口）---------------- */}
        <header
          className="app-chrome app-drag top"
          style={{
            /**
             * **右侧必须给系统窗口按钮让位**。
             *
             * `titleBarOverlay` 把最小化/最大化/关闭画进我们的顶栏（右上角，
             * 约 138px 宽），它是**系统层、盖在 HTML 之上**的。
             * 顶栏右边如果直接顶到窗边，右侧内容就会被那三个按钮压住、
             * 点不到（旧版"右上角点不动"就是这个问题）。
             */
            paddingRight: 150,
          }}
        >
          {/* 左侧：页面标题 + 副标题 */}
          <div className="top-title">
            <b>{navTitle}</b>
            <span>{navSubtitle}</span>
          </div>

          {/* 中间：命令搜索栏（Ctrl+K 聚焦 / 粘链接直接开播 / 关键词联想） */}
          <CmdBar
            value={globalPaste}
            onChange={setGlobalPaste}
            onSubmit={cbCmdSubmit}
            onSearch={cbCmdSearch}
            onPanDirect={cbCmdPanDirect}
            inputRef={cmdInputRef}
          />

          <div />
        </header>

        {/* ---------------- 内容区 ---------------- */}
        <div className="flex min-h-0 flex-1">
          {/*
            `h-full min-h-0`（v3.5.1）：让每个页面（发现/网盘/记录/设置）
            的高度严格锁在内容区里，页面内部的 `.app-scroll` 才有确定的
            可用高度、才出得来得体的滚动条。
          */}
          <section className="h-full min-h-0 min-w-0 flex-1 overflow-hidden">
            {(() => { visitedTabsRef.current.add(nav); return null; })()}
            {/* Keep-Alive：访问过的 Tab 只 display:none，滚动位置/海报/搜索词原样保留 */}
            {visitedTabsRef.current.has('live') ? (
              <div data-keep-alive="live" style={{ display: nav === 'live' ? 'block' : 'none', height: '100%' }}>
                <LivePage
                  stageRef={liveStageRef}
                  onToast={pushToast}
                  onRequestFullscreen={cbRequestFullscreen}
                  fullscreen={fullscreen}
                  onState={cbLiveState}
                  liveMeta={liveMeta}
                  playback={mpvState}
                  visible={nav === 'live'}
                />
              </div>
            ) : null}
            {visitedTabsRef.current.has('quark') ? (
              <div data-keep-alive="quark" style={{ display: nav === 'quark' && !playing ? 'block' : 'none', height: '100%' }}>
                <QuarkPage
                  onPlayed={onQuarkPlayed}
                  onOpening={enterStagePending}
                  onOpenFailed={leaveStagePending}
                  onOpenSettled={settleStagePending}
                  onToast={pushToast}
                  onError={pushError}
                  searchSeed={quarkSearchSeed}
                  onSearchSeedUsed={cbQuarkSeedUsed}
                  reloadSeed={quarkReloadSeed}
                  onLoginClick={cbOpenQuarkLogin}
                />
              </div>
            ) : null}
            {nav === 'quark' && playing ? (
              <PlayerStage
                stageRef={stageRef}
                state={mpvState}
                title={title}
                fullscreen={fullscreen}
                rightPanel={rightPanel}
                onSetRightPanel={setRightPanel}
                onExitFullscreen={() => void exitFullscreen()}
                onToast={pushToast}
                onOpenLocal={() => void openLocalVideo()}
                onBack={() => void exitPlaybackToOrigin()}
                onGoHome={goHomeFromPlayback}
                onClose={() => void exitPlaybackToOrigin()}
                origin={playOrigin}
                local={episodes.length === 0}
                episodes={episodes}
                epIndex={epIndex}
                epPending={epPending}
                onSelectEpisode={(i) => void selectEpisode(i)}
                parsing={parsing}
              />
            ) : null}
            {visitedTabsRef.current.has('discover') ? (
              <div data-keep-alive="discover" style={{ display: nav === 'discover' ? 'block' : 'none', height: '100%' }}>
                <DiscoverPage
                  onToast={pushToast}
                  onFindInQuark={findInQuark}
                  onAskPasteLink={askPasteLink}
                  searchSeed={discoverSearchSeed}
                  openSourcesSignal={openSourcesSignal}
                  onSearchSeedUsed={cbSearchSeedUsed}
                  favoriteIds={favoriteIds}
                  onFavoritesChanged={cbFavoritesChanged}
                  resume={resumeBar}
                  resumeList={resumeList}
                  onResumeEntry={cbResumeEntry}
                  onRemoveResumeEntry={cbRemoveResumeEntry}
                  onResume={cbResume}
                  onResumeDismiss={dismissResumeEntry}
                  onPlayPan={cbPlayPan}
                  knownDead={panDead}
                  onPanDead={markPanDead}
                  snapshot={discoverSnap}
                  onSnapshot={setDiscoverSnap}
                  resetSignal={discoverResetSignal}
                  activeRef={discoverActiveRef}
                />
              </div>
            ) : null}
            {visitedTabsRef.current.has('library') ? (
              <div data-keep-alive="library" style={{ display: nav === 'library' ? 'block' : 'none', height: '100%' }}>
                <HistoryPage
                  onToast={pushToast}
                  reloadSeed={librarySeed}
                  onResume={cbHistoryResume}
                  onResumeFavorite={cbHistoryResumeFav}
                  onFindInQuark={findInQuark}
                />
              </div>
            ) : null}
            {nav === 'settings' ? (
              <SettingsPanel
                theme={theme}
                onTheme={setTheme}
                onToast={pushToast}
                onOpenLocal={() => void openLocalVideo()}
                home={home}
                onHome={(h) => { setHome(h); pushToast(`启动默认首页已设为「${h === 'discover' ? '发现大厅' : h === 'quark' ? '夸克网盘' : '电视台直播'}」`); }}
              />
            ) : nav !== 'live' && nav !== 'quark' && nav !== 'discover' && nav !== 'library' ? (
              <Placeholder
                nav={nav}
                onOpenLocal={() => void openLocalVideo()}
                onGoLive={() => goto('live')}
                onGoQuark={() => goto('quark')}
              />
            ) : null}
          </section>
        </div>
      </main>

      {/* Toast：**顶部居中、顶栏下方 12px**，同时最多一条，3.5 秒淡出 */}
      <div className="toast-wrap">
        {toasts.items.map((t) => (
          <div key={t.id} className="toast-item" data-kind={t.kind}>
            <span>{t.text}</span>
            {t.count > 1 ? (
              <span className="text-[10.5px] tabular-nums" style={{ color: 'var(--ink-mute)' }}>
                ×{t.count}
              </span>
            ) : null}
            {/*
              行内动作：登录失效时这里就是「立即扫码登录」。
              用户实测「提示要重新登录，但满界面找不到按钮」——
              所以出口必须长在提示条自己身上。
            */}
            {t.action ? (
              <button
                className="toast-action"
                data-action-kind={t.action.kind}
                onClick={() => {
                  /** 登录类走原有出口；其它动作走 ref 里注册的回调 */
                  if (t.action!.kind === 'quark-login') { void openQuarkLogin(); return; }
                  if (t.action!.kind === 'cctv-login') { void openCctvLoginRef.current(); return; }                  pushToastActionRef.current?.();
                  clearToasts();
                }}
              >
                {t.action.label}
              </button>
            ) : null}
          </div>
        ))}
      </div>
    </div>
  );
}
