import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import type { QuarkAccountStatus, QuarkEntry, QuarkListing, ShareEpisode, SharePlayResult } from '../../shared/ipc-contract';
import { formatErrorMessage } from '../../shared/format-error';
import { bridge } from './bridge';

export interface QuarkPageProps {
  readonly onPlayed: (r: { title: string; episodes: readonly ShareEpisode[]; index: number; total: number }) => void;
  /**
   * **点击视频那一瞬间就切到舞台**（0ms 响应）。
   *
   * 真机账单：点 `02.mp4` 到会话就绪要 861ms，这期间界面停在文件列表上
   * 一动不动 —— 用户感受就是"点了没反应"。这个回调让 App 立刻把界面
   * 切到播放页并显示加载态，取流在后台继续。
   */
  readonly onOpening?: (title: string) => void;
  /** 解析失败/超时：退回网盘列表（App 负责清 `parsing` 与 `playing`） */
  readonly onOpenFailed?: () => void;
  /** 解析成功：加载层收起（App 负责清 `parsing`） */
  readonly onOpenSettled?: () => void;
  readonly onToast: (text: string, kind?: 'info' | 'error') => void;
  /** 错误出口（登录类会自动挂「立即扫码登录」动作，见 App 的 pushError） */
  readonly onError?: (err: unknown, extra?: string) => void;
  /** 顶栏命令条里输入的搜索词（非链接）——由 App 传进来，本页不自带输入框 */
  readonly searchSeed?: string;
  readonly onSearchSeedUsed?: () => void;
  /** 自增触发重新拉状态与目录（登录完成后由 App 推高） */
  readonly reloadSeed?: number;
  /** 拉起夸克扫码登录（状态栏「重新扫码」与失效提示共用） */
  readonly onLoginClick?: () => void;
}

/* ============================================================
   文件类型图标 —— 线性、统一线宽、低饱和
   ============================================================ */

function IconFolder(): JSX.Element {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3.5 7.5A2 2 0 0 1 5.5 5.5h3.6l2 2.4h7.4a2 2 0 0 1 2 2v8.6a2 2 0 0 1-2 2H5.5a2 2 0 0 1-2-2z" />
    </svg>
  );
}
function IconVideo(): JSX.Element {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="5.5" width="18" height="13" rx="2.4" />
      <path d="M10.5 9.6l4.4 2.4-4.4 2.4z" fill="currentColor" stroke="none" />
    </svg>
  );
}
function IconSubtitle(): JSX.Element {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="5.5" width="18" height="13" rx="2.4" />
      <path d="M6.5 14.6h4M13 14.6h4.5" />
    </svg>
  );
}
function IconFile(): JSX.Element {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <path d="M14 3.5H7a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8.5z" />
      <path d="M14 3.5V8.5h5" />
    </svg>
  );
}

/**
 * 夸克网盘页 —— **现代私有媒体库**。
 *
 * 结构（只有两块，不再三张卡叠罗汉）：
 *  ① 一条紧凑状态栏：头像 + 昵称 + 会员标 + 细容量条 + 右侧刷新/搜索/退出图标；
 *  ② 一个干净的文件浏览器：面包屑、类型图标、右对齐大小/时间、悬停浮现播放键。
 *
 * ⚠ **这里没有"粘贴分享链接"输入框** —— 顶栏那一个已经是全局入口
 * （用户实测两个一样的输入框，纯属重复）。这里只留一个"粘贴链接"小按钮，
 * 点它把焦点送回顶栏命令条。
 */
export function QuarkPage(props: QuarkPageProps): JSX.Element {
  const [status, setStatus] = useState<QuarkAccountStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [kw, setKw] = useState('');
  const [listing, setListing] = useState<QuarkListing | null>(null);
  const [searchHits, setSearchHits] = useState<QuarkEntry[] | null>(null);
  const [hoverId, setHoverId] = useState<string | null>(null);
  /** 搜索框是否展开（默认收起，保持状态栏只有一行） */
  const [searchOpen, setSearchOpen] = useState(false);
  /**
   * 下一次列目录**是否绕过缓存**。
   *
   * 主进程侧有 30 秒目录热缓存（返回上级秒开）；点「刷新」必须跳过它，
   * 否则用户看到的是旧列表。用 ref 而不是 state：它只在"触发一次请求"
   * 的瞬间有意义，不该参与渲染。
   */
  const forceRefreshRef = useRef(false);

  const refreshStatus = useCallback(async () => {
    try {
      const st = await bridge().invoke('quark:status');
      setStatus(st);
      return st;
    } catch {
      setStatus({ loggedIn: false, nickname: '', vip: false, usedBytes: -1, totalBytes: -1, reason: '夸克模块没就绪' });
      return null;
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void refreshStatus(); }, [refreshStatus]);

  /**
   * **恢复上次浏览的目录**（从播放页「← 返回网盘」回来时不能把用户踢回根目录）。
   *
   * 为什么用 sessionStorage 而不是组件状态：`QuarkPage` 在起播时会被卸载
   * （App 路由切到 PlayerStage），组件 state 全丢。sessionStorage 跟着窗口会话走，
   * 正好符合"这次浏览上下文"的语义 —— 关掉软件就清空，不会残留旧的路径。
   */
  const LAST_DIR_KEY = 'starbase.quark.lastDir';

  /**
   * 已登录才去列目录（优先恢复上次位置）。
   *
   * ⚠ **这里绝不能做成"失败就重试"的循环**。
   * 旧版在接口 400 时被 useEffect 反复触发，屏幕中央叠了 6 条一模一样的 Toast ——
   * 用户实测的"报错叠罗汉"就是这么来的。现在：只跑一次，失败就落到空态。
   */
  const [dirLoaded, setDirLoaded] = useState(false);
  /**
   * `reloadSeed` 变一次 → 重新拉状态 + 重新列目录。
   * 登录成功、点「刷新」、吸收到新 Cookie 之后都靠它驱动，不靠"失败自动重试"。
   */
  useEffect(() => {
    if (props.reloadSeed === undefined) return;
    setDirLoaded(false);
    void refreshStatus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.reloadSeed]);

  useEffect(() => {
    if (!status?.loggedIn || dirLoaded) return;
    setDirLoaded(true);
    void (async () => {
      let startFid = '0';
      try {
        const saved = window.sessionStorage.getItem(LAST_DIR_KEY);
        if (saved && saved.trim()) startFid = saved.trim();
      } catch { /* */ }
      try {
        /** 手动「刷新」→ 绕过 30 秒目录热缓存；其它情况走缓存（返回上级瞬间完成） */
        const force = forceRefreshRef.current;
        forceRefreshRef.current = false;
        const r = await bridge().invoke('quark:list', startFid, { force });
        if (r.ok) {
          setListing(r.data);
          return;
        }
        /**
         * 上次记的目录可能已经被删/改名了 → 退回根目录，
         * 不要把用户卡在一个注定打不开的路径上。
         * 只有**退回根也失败**时才算真错误（那才可能真是登录失效）。
         */
        if (startFid !== '0') {
          const root = await bridge().invoke('quark:list', '0');
          if (root.ok) { setListing(root.data); return; }
        }
        /** 登录失效那类错误统一定向到「立即扫码登录」出口 */
        if (props.onError) { props.onError({ message: r.error.message, code: r.error.code }, '夸克登录已失效，请重新扫码'); return; }
        props.onToast(r.error.message, 'error');
      } catch (e) {
        if (props.onError) props.onError(e);
        else props.onToast(formatErrorMessage(e), 'error');
      }
    })();
    // props.onToast 由父组件保证稳定；这里只在登录态首次变 true 时跑一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status?.loggedIn, dirLoaded]);

  async function doLogin(): Promise<void> {
    /** 父组件给了统一出口就走它（会同时刷新目录）；否则退回页内自处理 */
    if (props.onLoginClick) { props.onLoginClick(); return; }
    setBusy('正在打开夸克登录窗口…');
    try {
      const r = await bridge().invoke('quark:login');
      if (r.ok) {
        setStatus(r.data);
        setDirLoaded(false);
        props.onToast(`已登录：${r.data.nickname}`);
      } else {
        props.onToast(r.error.message, 'error');
      }
    } catch (e) {
      props.onToast(formatErrorMessage(e), 'error');
    } finally {
      setBusy('');
    }
  }

  async function doLogout(): Promise<void> {
    setBusy('正在退出登录…');
    try {
      await bridge().invoke('quark:logout');
      setStatus({ loggedIn: false, nickname: '', vip: false, usedBytes: -1, totalBytes: -1, reason: '已退出登录' });
      setListing(null);
      setSearchHits(null);
      setDirLoaded(false);
      props.onToast('已退出夸克登录');
    } finally {
      setBusy('');
    }
  }

  async function openDir(fid: string): Promise<void> {
    /**
     * **进目录也要立刻给反馈**（不能干等 1.5s 同域间隔）。
     *
     * 主进程侧已经加了 30 秒目录热缓存（返回上级瞬间完成），
     * 但"第一次进"仍要走网络，所以这里同步清掉旧列表并挂一个轻量加载态，
     * 用户看到的是"确实点进去了、正在列目录"。
     */
    setListing(null);
    setSearchHits(null);
    setBusy('正在列目录…');
    try {
      const r = await bridge().invoke('quark:list', fid);
      if (!r.ok) {
        setBusy('');
        if (props.onError) { props.onError({ message: r.error.message, code: r.error.code }, '夸克登录已失效，请重新扫码'); return; }
        props.onToast(r.error.message, 'error');
        return;
      }
      setListing(r.data);
      /** 记住当前位置（起播后返回时靠它恢复） */
      try { window.sessionStorage.setItem(LAST_DIR_KEY, fid || '0'); } catch { /* */ }
      setBusy('');
    } catch (e) {
      setBusy('');
      if (props.onError) props.onError(e);
      else props.onToast(formatErrorMessage(e), 'error');
    }
  }

  /**
   * **带超时的 invoke**（起播专用）。
   *
   * 为什么需要：`try/finally` 只能覆盖"promise 会 settle"的情况。
   * 如果主进程那条链**永久挂起**（引擎互斥等待、上游请求卡住），
   * `await` 就永远不返回 —— `finally` 也就永远不执行，
   * 左下角那个「正在打开…」会一直转下去（用户实测就是这么卡住的）。
   *
   * 超时后抛错，由调用方的 `catch/finally` 收尾，**保证 UI 一定能复位**。
   */
  async function invokeWithTimeout(
    channel: 'quark:playFile',
    fid: string,
    ms = 25000,
  ): Promise<
    | { readonly ok: true; readonly data: SharePlayResult }
    | { readonly ok: false; readonly error: { readonly message: string; readonly code: string } }
  > {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      return await Promise.race([
        bridge().invoke(channel, fid) as unknown as Promise<
          { ok: true; data: SharePlayResult } | { ok: false; error: { message: string; code: string } }
        >,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('起播超时（25 秒没有响应），请重试一次')), ms);
        }),
      ]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  async function playEntry(e: QuarkEntry): Promise<void> {
    if (e.isDir) { await openDir(e.fid); return; }
    if (!e.isVideo) { props.onToast('这个文件不是视频', 'error'); return; }
    /**
     * **先切界面，再取流**（0ms 响应）。
     *
     * 这里的 `onOpening` 是同步的 React setState，点击那一帧就切到舞台；
     * 后面的 `quark:playFile` 是几百毫秒的网络链（861ms 实测）。
     */
    props.onOpening?.(e.name);
    setBusy('正在解析夸克原画流…');
    try {
      const r = await invokeWithTimeout('quark:playFile', e.fid);
      if (!r.ok) {
        setBusy('');
        /**
         * **失败必须退回列表**：否则用户留在一个永远转圈的加载层上。
         * 顺序同样是"先复位状态，再弹错误"（见下面 finally 的说明）。
         */
        props.onOpenFailed?.();
        const err = { message: r.error.message || '播放失败', code: r.error.code || 'UNKNOWN' };
        if (props.onError) { props.onError(err, '夸克登录已失效，请重新扫码'); return; }
        props.onToast(err.message, 'error');
        return;
      }
      const d = r.data;
      props.onOpenSettled?.();
      props.onPlayed({ title: d.title, episodes: d.episodes, index: d.index, total: d.total });
    } catch (err) {
      setBusy('');
      props.onOpenFailed?.();
      if (props.onError) props.onError(err);
      else props.onToast(formatErrorMessage(err), 'error');
    } finally {
      /** 再兜一次：正常路径、抛异常、返回 `{ok:false}` 三条都要清 */
      setBusy('');
    }
  }

  async function doSearch(): Promise<void> {
    const q = kw.trim();
    if (!q) { setSearchHits(null); return; }
    try {
      const r = await bridge().invoke('quark:search', q);
      if (!r.ok) { props.onToast(r.error.message, 'error'); return; }
      setSearchHits(r.data);
    } catch (e) {
      props.onToast(formatErrorMessage(e), 'error');
    }
  }

  /** 顶栏命令条送来的搜索词：填进搜索框、展开它、立刻搜 */
  useEffect(() => {
    const seed = props.searchSeed?.trim();
    if (!seed) return;
    setKw(seed);
    setSearchOpen(true);
    void (async () => {
      try {
        const r = await bridge().invoke('quark:search', seed);
        if (r.ok) setSearchHits(r.data);
        else props.onToast(r.error.message, 'error');
      } catch (e) {
        props.onToast(formatErrorMessage(e), 'error');
      } finally {
        props.onSearchSeedUsed?.();
      }
    })();
    // 只在 seed 变化时跑；回调由父组件保证稳定
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.searchSeed]);

  /** 把焦点送回顶栏那条唯一的命令条（不在这里再造一个输入框） */
  function focusTopbar(): void {
    const el = document.querySelector<HTMLInputElement>('input[data-role="command-bar"]');
    if (el) { el.focus(); el.select(); }
  }

  /* ---------------- 渲染 ---------------- */

  if (loading) {
    return (
      <div className="grid h-full place-items-center">
        <div className="flex items-center gap-2.5 text-[12.5px]" style={{ color: 'var(--ink-mute)' }}>
          <span className="stage-spinner stage-spinner--sm" style={{ borderTopColor: 'var(--accent)' }} />
          正在读取夸克账号状态…
        </div>
      </div>
    );
  }

  // ① 未登录：只给一张引导卡（不做假界面）
  if (!status?.loggedIn) {
    return (
      <div className="grid h-full place-items-center p-8">
        <div className="max-w-[420px] text-center">
          <div className="mb-4 flex justify-center">
            <div className="grid h-12 w-12 place-items-center rounded-2xl"
              style={{ background: 'var(--accent-soft)', color: 'var(--accent-hover)' }}>
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none"
                stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                <path d="M7 18h10a3.5 3.5 0 0 0 .4-6.98A5.5 5.5 0 0 0 6.6 9.2 4 4 0 0 0 7 18z" />
              </svg>
            </div>
          </div>
          <div className="mb-1.5 text-[16px] font-semibold">连接你的夸克网盘</div>
          <p className="mb-5 text-[12.5px] leading-relaxed" style={{ color: 'var(--ink-mute)' }}>
            登录后可直接播放网盘里的影片，也能用顶栏粘贴分享链接开播。
            <br />
            凭证用 Windows 系统加密保存在本机，不会明文落盘。
          </p>
          <button className="btn btn-primary mx-auto" disabled={!!busy} onClick={() => void doLogin()}>
            {busy || '用夸克 App 扫码登录'}
          </button>
          {status?.reason ? (
            <p className="mt-3 text-[11.5px]" style={{ color: 'var(--ink-mute)' }}>{status.reason}</p>
          ) : null}
        </div>
      </div>
    );
  }

  // ② 已登录
  const used = status.usedBytes >= 0 ? fmtBytes(status.usedBytes) : '—';
  const total = status.totalBytes >= 0 ? fmtBytes(status.totalBytes) : '—';
  const pct = status.totalBytes > 0 ? Math.min(100, (status.usedBytes / status.totalBytes) * 100) : 0;
  const entries = searchHits ?? listing?.entries ?? [];
  const crumbs = listing?.crumbs ?? [{ fid: '0', name: '我的网盘' }];

  return (
    <div className="flex h-full min-h-0 flex-col" data-role="quark-panel">
      {/* ============ ① 单行状态栏 ============ */}
      <div className="flex shrink-0 items-center gap-3 px-4" data-role="quark-statusbar" style={{ height: 52 }}>
        {/* 头像 */}
        <div className="grid h-7 w-7 shrink-0 place-items-center rounded-full text-[11px] font-semibold"
          style={{ background: 'var(--surface-hover)', color: 'var(--ink-soft)' }}>
          {(status.nickname || '夸')[0]}
        </div>

        {/* 昵称 + 会员 */}
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="max-w-[150px] truncate text-[12.5px] font-medium">{status.nickname || '夸克用户'}</span>
          {status.vip ? (
            <span className="tag tag-accent shrink-0">VIP</span>
          ) : (
            <span className="shrink-0 text-[10.5px]" style={{ color: 'var(--ink-mute)' }}>普通</span>
          )}
          {/*
            **状态刷新中**：本地凭证好着，只是这次没问到远端（网络抖动/接口 500）。
            这时仍然是已登录 —— 只在角落轻提示，绝不退回扫码页。
          */}
          {status.stale ? (
            <span className="shrink-0 text-[10.5px]" title={status.reason || '状态刷新中'}
              style={{ color: 'var(--ink-mute)' }}>
              · 状态刷新中
            </span>
          ) : null}
        </div>

        {/* 细容量条 */}
        <div className="flex shrink-0 items-center gap-1.5">
          <div className="h-[3px] w-16 overflow-hidden rounded-full" style={{ background: 'var(--line-strong)' }}>
            <div className="h-full rounded-full"
              style={{ width: `${pct}%`, background: 'var(--accent)', opacity: 0.85 }} />
          </div>
          <span className="text-[10.5px] tabular-nums" style={{ color: 'var(--ink-mute)' }}>
            {used} / {total}
          </span>
        </div>

        <div className="flex-1" />

        {/* 搜索（点图标才展开，保持一行） */}
        {searchOpen ? (
          <label className="search-flat" style={{ width: 190 }}>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none"
              stroke="var(--ink-mute)" strokeWidth="1.9" strokeLinecap="round">
              <circle cx="11" cy="11" r="6.5" />
              <path d="M16 16l4.5 4.5" />
            </svg>
            <input
              autoFocus
              className="min-w-0 flex-1 bg-transparent text-[11.5px] outline-none"
              style={{ color: 'var(--ink)' }}
              placeholder="搜索我的网盘"
              value={kw}
              onChange={(e) => setKw(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) void doSearch();
                if (e.key === 'Escape') setSearchOpen(false);
              }}
            />
            {searchHits ? (
              <button data-role="search-clear" className="shrink-0 text-[10.5px]" style={{ color: 'var(--ink-mute)' }}
                onClick={() => { setSearchHits(null); setKw(''); }}>清除</button>
            ) : null}
          </label>
        ) : null}

        <div className="flex shrink-0 items-center gap-0.5">
          <button className="btn btn-ghost h-7 w-7 px-0" title="粘贴分享链接（聚焦顶栏）"
            onClick={focusTopbar}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none"
              stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
              <path d="M10 13a5 5 0 0 0 7.1 0l2.4-2.4a5 5 0 0 0-7.1-7.1L11 5" />
              <path d="M14 11a5 5 0 0 0-7.1 0L4.5 13.4a5 5 0 0 0 7.1 7.1L13 19" />
            </svg>
          </button>
          <button className="btn btn-ghost h-7 w-7 px-0" title="搜索网盘"
            onClick={() => setSearchOpen((v) => !v)}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none"
              stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
              <circle cx="11" cy="11" r="6.5" />
              <path d="M16 16l4.5 4.5" />
            </svg>
          </button>
          <button className="btn btn-ghost h-7 w-7 px-0" title="刷新状态与目录（绕过缓存）"
            onClick={() => {
              /**
               * 手动刷新必须**绕过 30 秒目录缓存**，否则用户点了「刷新」
               * 看到的还是旧列表（"点了没反应"）。
               */
              forceRefreshRef.current = true;
              setDirLoaded(false);
              void refreshStatus();
            }}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none"
              stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
              <path d="M20 11.5a8 8 0 1 0-2.4 5.7" />
              <path d="M20.4 4.6v4.4h-4.4" />
            </svg>
          </button>
          {/*
            **常驻文字按钮「重新扫码」**。
            用户实测：登录一失效，界面上就只剩看不懂的极简小图标，找不到重新登录的入口。
            所以这里不用图标 —— 直接写清楚「重新扫码」，任何状态下都可见、可点。
          */}
          <button
            className="btn btn-ghost h-7 shrink-0 px-2 text-[11.5px]"
            style={{ color: 'var(--accent-hover)' }}
            title="退出当前账号并重新扫码登录"
            onClick={() => void doLogin()}
          >
            重新扫码
          </button>
          <button className="btn btn-ghost h-7 w-7 px-0" title="退出登录"
            onClick={() => void doLogout()}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none"
              stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
              <path d="M15 5.5H6.5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2H15" />
              <path d="M18 12H9.5M18 12l-3-3M18 12l-3 3" />
            </svg>
          </button>
        </div>
      </div>

      <div className="hairline mx-4 shrink-0" />

      {/* ============ ② 文件浏览器 ============ */}
      <div className="flex min-h-0 flex-1 flex-col">
        {/* 面包屑 */}
        <div className="flex shrink-0 items-center gap-1 px-4 pb-1.5 pt-2.5 text-[12px]">
          {crumbs.map((c, i) => {
            const last = i === crumbs.length - 1;
            return (
              <span key={c.fid} className="flex min-w-0 items-center gap-1">
                <button
                  data-crumb-fid={c.fid}
                  data-role="crumb"
                  className="max-w-[190px] truncate rounded px-1 py-0.5 transition-colors"
                  style={{ color: last ? 'var(--ink)' : 'var(--ink-soft)', fontWeight: last ? 600 : 400 }}
                  onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--surface-hover)'; }}
                  onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent'; }}
                  onClick={() => void openDir(c.fid)}
                >
                  {c.name}
                </button>
                {!last ? <span style={{ color: 'var(--ink-mute)' }}>/</span> : null}
              </span>
            );
          })}
          {searchHits ? (
            <span className="ml-1 text-[10.5px]" style={{ color: 'var(--ink-mute)' }}>· 搜索结果</span>
          ) : null}
        </div>

        {entries.length === 0 ? (
          /* 优雅空态：不是死黑框，是一句人话 + 一个动作 */
          <div className="grid flex-1 place-items-center">
            <div className="text-center">
              <div className="mb-3 flex justify-center" style={{ color: 'var(--ink-mute)', opacity: 0.55 }}>
                <svg width="34" height="34" viewBox="0 0 24 24" fill="none"
                  stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M3.5 7.5A2 2 0 0 1 5.5 5.5h3.6l2 2.4h7.4a2 2 0 0 1 2 2v8.6a2 2 0 0 1-2 2H5.5a2 2 0 0 1-2-2z" />
                </svg>
              </div>
              <div className="mb-1 text-[13px]">{searchHits ? '没搜到匹配的文件' : '这个目录是空的'}</div>
              <div className="text-[11.5px]" style={{ color: 'var(--ink-mute)' }}>
                {searchHits
                  ? '换个关键词试试'
                  : '把影片放进夸克网盘就会出现在这里，或者用顶栏粘贴分享链接直接开播'}
              </div>
            </div>
          </div>
        ) : (
          <div className="min-h-0 flex-1 overflow-auto px-2 pb-4">
            {entries.map((e) => {
              const playable = e.isVideo;
              const hot = hoverId === e.fid;
              return (
                <div
                  key={e.fid}
                  className="file-row"
                  data-hot={hot}
                  data-fid={e.fid}
                  data-kind={e.isDir ? 'dir' : e.isVideo ? 'video' : 'file'}
                  onMouseEnter={() => setHoverId(e.fid)}
                  onMouseLeave={() => setHoverId((v) => (v === e.fid ? null : v))}
                  /**
                   * **整行单击即进入**（文件夹进目录 / 视频起播）。
                   *
                   * 用户明确要求「文件夹单击即可进入，无需卡顿双击」：
                   * 双击在真机上还有个副作用 —— 第一下就已经触发了 `playEntry`，
                   * 第二下又触发一次，等于**同时起了两条链路**。
                   */
                  onClick={() => void playEntry(e)}
                >
                  {/* 类型图标 */}
                  <span className="grid h-6 w-6 shrink-0 place-items-center"
                    style={{ color: e.isDir || e.isVideo ? 'var(--ink-soft)' : 'var(--ink-mute)' }}>
                    {e.isDir ? <IconFolder /> : e.isVideo ? <IconVideo /> : e.isSubtitle ? <IconSubtitle /> : <IconFile />}
                  </span>

                  {/* 名字 */}
                  <button
                    className="min-w-0 flex-1 truncate text-left text-[12.5px]"
                    style={{ color: e.isDir || e.isVideo ? 'var(--ink)' : 'var(--ink-soft)' }}
                    title={e.name}
                    onClick={(ev) => { ev.stopPropagation(); void playEntry(e); }}
                  >
                    {e.name}
                  </button>

                  {/* 大小 / 时间：右对齐、等宽数字 */}
                  <span className="w-20 shrink-0 text-right text-[10.5px] tabular-nums"
                    style={{ color: 'var(--ink-mute)' }}>
                    {e.isDir ? '' : fmtBytes(e.sizeBytes)}
                  </span>
                  <span className="hidden w-24 shrink-0 text-right text-[10.5px] tabular-nums sm:block"
                    style={{ color: 'var(--ink-mute)' }}>
                    {e.modifiedAt > 0 ? fmtDate(e.modifiedAt) : ''}
                  </span>

                  {/* 悬停浮现播放键（视频才有） */}
                  <span className="grid w-7 shrink-0 place-items-center">
                    {playable ? (
                      <button
                        className="grid h-6 w-6 place-items-center rounded-full transition-opacity"
                        style={{
                          background: 'var(--accent-soft)',
                          color: 'var(--accent-hover)',
                          opacity: hot ? 1 : 0,
                        }}
                        title={`播放 ${e.name}`}
                        onClick={(ev) => { ev.stopPropagation(); void playEntry(e); }}
                      >
                        <svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor">
                          <path d="M8 5l11 7-11 7z" />
                        </svg>
                      </button>
                    ) : null}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {busy ? (
        <div className="flex shrink-0 items-center gap-2 px-4 pb-2 text-[11.5px]" style={{ color: 'var(--ink-mute)' }}>
          <span className="stage-spinner stage-spinner--sm" />
          {busy}
        </div>
      ) : null}
    </div>
  );
}

function fmtBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${u[i]}`;
}

function fmtDate(ms: number): string {
  try {
    const d = new Date(ms);
    const p = (n: number): string => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  } catch {
    return '';
  }
}
