import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DipRect, PlaybackState, ThemeMode } from '../../shared/types';
import { dipRect, volume as mkVolume } from '../../shared/types';
import type { LivePlayMeta, ShareEpisode } from '../../shared/ipc-contract';
import { bridge, unwrap } from './bridge';
import { Sidebar, type NavKey } from './Sidebar';
import { PlayerStage } from './PlayerStage';
import { SettingsPanel } from './SettingsPanel';
import { Placeholder } from './Placeholder';
import { QuarkPage } from './QuarkPage';
import { LivePage } from './LivePage';

export interface Toast {
  readonly id: number;
  readonly text: string;
  readonly kind: 'info' | 'error';
}

export interface AppState {
  readonly nav: NavKey;
  readonly theme: ThemeMode;
  readonly playing: boolean;
  readonly title: string;
}

export function App(): JSX.Element {
  const [nav, setNav] = useState<NavKey>('discover');
  const [theme, setTheme] = useState<ThemeMode>('light');
  const [playing, setPlaying] = useState(false);
  const [title, setTitle] = useState('');
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [fullscreen, setFullscreen] = useState(false);
  const [railOpen, setRailOpen] = useState(true);
  const [rightRailOpen, setRightRailOpen] = useState(true);
  const [mpvState, setMpvState] = useState<PlaybackState | null>(null);
  /** 当前播放的夸克剧集列表（本地视频时为空） */
  const [episodes, setEpisodes] = useState<readonly ShareEpisode[]>([]);
  const [epIndex, setEpIndex] = useState(0);
  /** 当前直播（央视/卫视/自定义）；点播时 null */
  const [liveMeta, setLiveMeta] = useState<LivePlayMeta | null>(null);
  /** 顶部全局粘贴框（任意页面可用） */
  const [globalPaste, setGlobalPaste] = useState('');
  const stageRef = useRef<HTMLDivElement | null>(null);
  const toastSeq = useRef(1);

  const pushToast = useCallback((text: string, kind: 'info' | 'error' = 'info') => {
    const id = toastSeq.current++;
    setToasts((t) => [...t, { id, text, kind }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 3600);
  }, []);

  /* ---------------- 主题 ---------------- */
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  /* ---------------- 事件订阅 ---------------- */
  useEffect(() => {
    const b = bridge();
    const offState = b.on('evt:state', (s) => setMpvState(s));
    const offFs = b.on('evt:fullscreen', (f) => {
      setFullscreen(f.fullscreen);
      document.body.dataset.fullscreen = f.fullscreen ? '1' : '0';
    });
    const offErr = b.on('evt:error', (m) => pushToast(m, 'error'));
    return () => { offState(); offFs(); offErr(); };
  }, [pushToast]);

  /* ---------------- 视频区上报 ----------------
   * mpv 是**独立原生窗口**，它不知道自己该在哪 —— 由渲染层量出视频区的 DIP 矩形上报。
   * 每次布局变化（窗口 resize / 侧栏折叠 / 全屏进出）都要报一次。
   */
  const reportVideoRect = useCallback(async () => {
    const el = stageRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return;
    const rect: DipRect = dipRect(r.left, r.top, r.width, r.height);
    try {
      await bridge().invoke('stage:setVideoRect', rect);
    } catch { /* 主进程还没就绪时忽略 */ }
  }, []);

  useEffect(() => {
    void reportVideoRect();
    const onResize = (): void => { void reportVideoRect(); };
    window.addEventListener('resize', onResize);
    const ro = new ResizeObserver(() => { void reportVideoRect(); });
    if (stageRef.current) ro.observe(stageRef.current);
    return () => {
      window.removeEventListener('resize', onResize);
      ro.disconnect();
    };
  }, [reportVideoRect, railOpen, rightRailOpen, nav, playing, fullscreen]);

  /* ---------------- 热键（主窗口焦点下） ----------------
   * HUD 与 mpv 窗口各有自己的热键路径（HUD 在 hud 渲染进程里处理，
   * mpv 窗口的鼠标事件通过 input.conf → script-message 回来）。
   */
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if ((e.target as HTMLElement)?.tagName === 'INPUT') return;
      const b = bridge();
      const k = e.key;
      if (k === ' ') { e.preventDefault(); void b.invoke('mpv:togglePause'); return; }
      if (k === 'Escape') {
        e.preventDefault();
        if (fullscreen) { void b.invoke('stage:setFullscreen', false); }
        else { void b.invoke('ui:closeMenus'); }
        return;
      }
      if (k === 'f' || k === 'F') { e.preventDefault(); void b.invoke('stage:setFullscreen', !fullscreen); return; }
      if (k === 'm' || k === 'M') {
        e.preventDefault();
        const cur = mpvState?.muted ?? false;
        void b.invoke('mpv:setMuted', !cur);
        return;
      }
      if (k === 'ArrowLeft') { e.preventDefault(); void seekBy(-5); return; }
      if (k === 'ArrowRight') { e.preventDefault(); void seekBy(5); return; }
      if (k === 'ArrowUp') { e.preventDefault(); void nudgeVolume(5); return; }
      if (k === 'ArrowDown') { e.preventDefault(); void nudgeVolume(-5); return; }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [fullscreen, mpvState]);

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

  /* ---------------- 本地视频播放 ---------------- */
  const openLocalVideo = useCallback(async () => {
    try {
      const picked = await bridge().invoke('ui:pickLocalVideo');
      if (picked.canceled || !picked.path) return;
      await playLocal(picked.path, picked.name ?? '');
    } catch (e) {
      pushToast(e instanceof Error ? e.message : String(e), 'error');
    }
  }, [pushToast]);

  const playLocal = useCallback(async (filePath: string, name: string) => {
    try {
      setPlaying(true);
      setTitle(name);
      setEpisodes([]);
      setEpIndex(0);
      // 文件路径要转成 file:// URL（mpv 认 file 协议）
      const url = filePath.startsWith('file://') ? filePath : 'file:///' + filePath.replace(/\\/g, '/');
      const r = await bridge().invoke('mpv:load', { url });
      if (!r.ok) throw new Error(r.error ?? '播放失败');
      // 起播后重报一次视频区（mpv 窗口刚出现，尺寸要贴合）
      setTimeout(() => { void reportVideoRect(); }, 260);
      setTimeout(() => { void reportVideoRect(); }, 700);
    } catch (e) {
      setPlaying(false);
      pushToast(`打不开这个视频：${e instanceof Error ? e.message : String(e)}`, 'error');
    }
  }, [pushToast, reportVideoRect]);

  /**
   * 夸克起播后的回调（QuarkPage 调）。
   *
   * 注意：**mpv 已经在主进程里起播了**（quark:playShare 内部串了 stage.play），
   * 这里只负责把界面切到播放页 + 填选集栏 + 重报视频区。
   */
  const onQuarkPlayed = useCallback((r: {
    title: string; episodes: readonly ShareEpisode[]; index: number; total: number;
  }) => {
    setPlaying(true);
    setTitle(r.title);
    setEpisodes(r.episodes);
    setEpIndex(r.index);
    setLiveMeta(null);
    setTimeout(() => { void reportVideoRect(); }, 260);
    setTimeout(() => { void reportVideoRect(); }, 700);
  }, [reportVideoRect]);

  /** 切集（选集栏点击） */
  const selectEpisode = useCallback(async (i: number) => {
    try {
      const r = await bridge().invoke('quark:selectEpisode', i);
      if (!r.ok) { pushToast(r.error.message, 'error'); return; }
      setEpIndex(r.data.index);
      setTitle(r.data.title);
      setEpisodes(r.data.episodes);
      pushToast(`第 ${r.data.index + 1} 集`);
      setTimeout(() => { void reportVideoRect(); }, 300);
    } catch (e) {
      pushToast(e instanceof Error ? e.message : String(e), 'error');
    }
  }, [pushToast, reportVideoRect]);

  /** 顶部全局粘贴「粘贴即看」 */
  const playGlobalPaste = useCallback(async (text: string) => {
    const raw = text.trim();
    if (!raw) return;
    try {
      const r = await bridge().invoke('quark:playShare', { rawText: raw });
      if (!r.ok) { pushToast(r.error.message, 'error'); return; }
      setGlobalPaste('');
      onQuarkPlayed({
        title: r.data.title, episodes: r.data.episodes,
        index: r.data.index, total: r.data.total,
      });
      pushToast(r.data.total > 1 ? `共 ${r.data.total} 集，从第 ${r.data.index + 1} 集开始` : '开始播放');
    } catch (e) {
      pushToast(e instanceof Error ? e.message : String(e), 'error');
    }
  }, [onQuarkPlayed, pushToast]);

  /**
   * 直播起播后的回调（LivePage 调）。
   *
   * 与夸克的区别：直播**没有进度/时长/选集**，所以清空 `episodes`，
   * 片名用频道名。真正的起播已经在主进程做完（`live:playChannel`）。
   */
  const onLivePlayed = useCallback((meta: LivePlayMeta) => {
    setPlaying(true);
    setLiveMeta(meta);
    setTitle(meta.channelName);
    setEpisodes([]);
    setEpIndex(0);
    setTimeout(() => { void reportVideoRect(); }, 260);
    setTimeout(() => { void reportVideoRect(); }, 700);
  }, [reportVideoRect]);

  /** 停止播放（切集/退出播放页时清本地缓存 + 云端入队） */
  const stopQuark = useCallback(async () => {
    try { await bridge().invoke('mpv:stop'); } catch { /* */ }
    try { await bridge().invoke('quark:cleanLocal'); } catch { /* */ }
    if (liveMeta) {
      // 直播要真的 destroy 掉内嵌视图（只 stop 会留声音和一个核的 CPU）
      try { await bridge().invoke('live:stop'); } catch { /* */ }
    }
    setPlaying(false);
    setEpisodes([]);
    setEpIndex(0);
    setLiveMeta(null);
  }, [liveMeta]);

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

  /* ---------------- 退出全屏 ---------------- */
  const exitFullscreen = useCallback(async () => {
    try { await bridge().invoke('stage:setFullscreen', false); } catch { /* */ }
  }, []);

  const navTitle = useMemo(() => {
    switch (nav) {
      case 'discover': return '发现大厅';
      case 'quark': return '夸克网盘';
      case 'live': return '电视台直播';
      case 'library': return '观影记录与收藏';
      case 'settings': return '设置';
      default: return '';
    }
  }, [nav]);

  return (
    <div className="flex h-full w-full overflow-hidden">
      {/* 左侧栏：进入播放页自动收起（只留 64px 图标条） */}
      <Sidebar
        nav={nav}
        onNav={setNav}
        railOpen={railOpen && !playing}
        onToggleRail={() => setRailOpen((v) => !v)}
        collapsed={playing}
      />

      <main className="flex min-w-0 flex-1 flex-col">
        {/* 顶栏：全屏时整体隐藏（真 100% 画面） */}
        <header className="app-chrome flex h-14 shrink-0 items-center gap-3 border-b px-5"
          style={{ borderColor: 'var(--line)', background: 'var(--surface)' }}>
          <div className="shrink-0 text-[15px] font-semibold">{navTitle}</div>

          {/* 全局「粘贴即看」：任意页面贴入夸克分享文案，回车直接开播 */}
          <div className="mx-2 flex min-w-0 max-w-[620px] flex-1 items-center gap-2">
            <input
              className="min-w-0 flex-1 rounded-lg border px-3 py-1.5 text-[12.5px] outline-none"
              style={{ borderColor: 'var(--line)', background: 'var(--bg, #fff)' }}
              placeholder="粘贴夸克分享链接，回车直接开播"
              value={globalPaste}
              onChange={(e) => setGlobalPaste(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) void playGlobalPaste(globalPaste);
              }}
              onPaste={(e) => {
                const t = e.clipboardData.getData('text');
                if (/pan\.quark\.cn\/s\//.test(t)) {
                  e.preventDefault();
                  setGlobalPaste(t);
                  void playGlobalPaste(t);
                }
              }}
            />
          </div>

          <div className="flex-1" />
          {playing ? (
            <button className="btn h-8 px-3 text-[12px]" onClick={() => void stopQuark()}>停止播放</button>
          ) : null}
          <button className="btn" onClick={() => void openLocalVideo()}>选择本地视频</button>
          <button className="btn" onClick={() => setTheme(theme === 'light' ? 'dark' : 'light')}>
            {theme === 'light' ? '深色' : '浅色'}
          </button>
        </header>

        <div className="flex min-h-0 flex-1">
          {/* 主内容 */}
          <section className="min-w-0 flex-1 overflow-auto">
            {nav === 'settings' ? (
              <SettingsPanel
                theme={theme}
                onTheme={setTheme}
                onToast={pushToast}
              />
            ) : playing ? (
              <PlayerStage
                stageRef={stageRef}
                state={mpvState}
                title={title}
                fullscreen={fullscreen}
                rightOpen={rightRailOpen}
                onToggleRight={() => setRightRailOpen((v) => !v)}
                onExitFullscreen={() => void exitFullscreen()}
                onToast={pushToast}
                live={liveMeta}
                onLiveChange={setLiveMeta}
              />
            ) : nav === 'quark' ? (
              <QuarkPage onPlayed={onQuarkPlayed} onToast={pushToast} />
            ) : nav === 'live' ? (
              <LivePage onPlayed={onLivePlayed} onToast={pushToast} />
            ) : (
              <Placeholder nav={nav} onOpenLocal={() => void openLocalVideo()} />
            )}
          </section>

          {/* 右侧栏（选集/列表）：播放时可一键收起铺满。直播没有选集，不占位 */}
          {playing && rightRailOpen && !liveMeta ? (
            <aside className="app-chrome flex w-[300px] shrink-0 flex-col border-l p-4"
              style={{ borderColor: 'var(--line)', background: 'var(--surface)' }}>
              <div className="mb-2 flex items-center justify-between">
                <div className="text-[13px] font-semibold">
                  {episodes.length > 1 ? `选集（共 ${episodes.length} 集）` : '播放列表'}
                </div>
                <button className="btn h-7 px-2 text-[12px]" onClick={() => setRightRailOpen(false)}>收起</button>
              </div>

              {episodes.length > 1 ? (
                <div className="min-h-0 flex-1 overflow-auto">
                  {episodes.map((e, i) => (
                    <button
                      key={e.fid}
                      className="mb-0.5 flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12.5px]"
                      style={{
                        background: i === epIndex ? 'var(--brand-soft, #eef2ff)' : 'transparent',
                        color: i === epIndex ? 'var(--brand, #4f46e5)' : 'var(--ink)',
                        fontWeight: i === epIndex ? 600 : 400,
                      }}
                      title={e.name}
                      onClick={() => void selectEpisode(i)}
                    >
                      <span className="w-9 shrink-0 tabular-nums opacity-70">
                        {e.episode > 0 ? `E${String(e.episode).padStart(2, '0')}` : String(i + 1)}
                      </span>
                      <span className="min-w-0 flex-1 truncate">{e.name}</span>
                      {e.subtitleName ? <span className="shrink-0 text-[10.5px] opacity-60">字幕</span> : null}
                    </button>
                  ))}
                </div>
              ) : (
                <div className="muted text-[12px] leading-relaxed">
                  {episodes.length === 1
                    ? '单个视频（电影），没有其他集。'
                    : '本地视频没有选集列表。夸克分享里的剧集会显示在这里，切到哪一集才转存哪一集。'}
                </div>
              )}
            </aside>
          ) : null}
        </div>
      </main>

      {/* Toast */}
      <div className="pointer-events-none fixed bottom-5 left-1/2 z-50 flex -translate-x-1/2 flex-col items-center gap-2">
        {toasts.map((t) => (
          <div
            key={t.id}
            className="card pointer-events-auto px-4 py-2 text-[13px]"
            style={{
              borderColor: t.kind === 'error' ? '#f0b4b4' : 'var(--line)',
              color: t.kind === 'error' ? '#b42318' : 'var(--ink)',
            }}
          >
            {t.text}
          </div>
        ))}
      </div>
    </div>
  );
}
