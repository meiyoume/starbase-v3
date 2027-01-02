import { memo, useCallback, useEffect, useRef, useState, type JSX } from 'react';
import type { QuarkAccountStatus, QuarkEntry, QuarkListing, ShareEpisode, SharePlayResult } from '../../shared/ipc-contract';
import { formatErrorMessage } from '../../shared/format-error';
import { playbackActions } from '../store/playback-store';
import { uiActions } from '../store/ui-store';
import { bridge } from './bridge';

/** v4.2.7 Keep-Alive：稳定 props 时父级重渲染不牵动本页 */
export const QuarkPageMemo = memo(QuarkPage);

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
  const [crumbStack, setCrumbStack] = useState<readonly { fid: string; name: string }[]>(() => {
    try {
      const raw = window.sessionStorage.getItem('sbx:quark:lastCrumbs');
      if (raw) {
        const parsed = JSON.parse(raw) as Array<{ fid?: string; name?: string }>;
        if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((c) => typeof c.fid === 'string' && typeof c.name === 'string')) {
          return parsed as { fid: string; name: string }[];
        }
      }
    } catch { /* */ }
    return [{ fid: '0', name: '我的网盘' }];
  });
  const [searchHits, setSearchHits] = useState<QuarkEntry[] | null>(null);
  const forceRefreshRef = useRef(false);
  const dirSeqRef = useRef(0);
  const searchSeqRef = useRef(0);
  const openingRef = useRef(false);
  const prevReloadSeedRef = useRef(props.reloadSeed);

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
   * `reloadSeed` 变化时重新拉状态 + 重新列目录；跳过首次挂载初始值，避免双发 `quark:status`。
   */
  useEffect(() => {
    if (props.reloadSeed === undefined || props.reloadSeed === prevReloadSeedRef.current) return;
    prevReloadSeedRef.current = props.reloadSeed;
    setDirLoaded(false);
    void refreshStatus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.reloadSeed]);

  useEffect(() => {
    if (!status?.loggedIn || dirLoaded) return;
    setDirLoaded(true);
    const seq = ++dirSeqRef.current;
    void (async () => {
      let startFid = '0';
      try {
        const saved = window.sessionStorage.getItem(LAST_DIR_KEY);
        if (saved && saved.trim()) startFid = saved.trim();
      } catch { /* */ }
      try {
        const force = forceRefreshRef.current;
        forceRefreshRef.current = false;
        const r = await bridge().invoke('quark:list', startFid, { force });
        if (seq !== dirSeqRef.current) return;
        if (r.ok) {
          setListing(r.data);
          setSearchHits(null);
          /* v5.0.3：刷新当前子目录时保留真实多层面包屑，不被后端默认「当前目录」覆盖 */
          setCrumbStack((prev) => (prev.length > 1 && prev[prev.length - 1]?.fid === startFid ? prev : r.data.crumbs));
          return;
        }
        if (startFid !== '0') {
          const root = await bridge().invoke('quark:list', '0');
          if (seq !== dirSeqRef.current) return;
          if (root.ok) {
            try { window.sessionStorage.setItem(LAST_DIR_KEY, '0'); } catch { /* */ }
            setListing(root.data);
            setCrumbStack(root.data.crumbs);
            return;
          }
        }
        if (props.onError) { props.onError({ message: r.error.message, code: r.error.code }, '夸克登录已失效，请重新扫码'); return; }
        props.onToast(r.error.message, 'error');
      } catch (e) {
        if (seq !== dirSeqRef.current) return;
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
      try {
        window.sessionStorage.removeItem(LAST_DIR_KEY);
        window.sessionStorage.removeItem('sbx:quark:lastCrumbs');
      } catch { /* */ }
      setStatus({ loggedIn: false, nickname: '', vip: false, usedBytes: -1, totalBytes: -1, reason: '已退出登录' });
      setListing(null);
      setCrumbStack([{ fid: '0', name: '我的网盘' }]);
      setSearchHits(null);
      setDirLoaded(false);
      uiActions.bumpQuarkReload();
      props.onToast('已退出夸克登录');
    } finally {
      setBusy('');
    }
  }

  async function openDir(fid: string, folderName?: string): Promise<void> {
    const seq = ++dirSeqRef.current;
    const prevListing = listing;
    setListing(null);
    setSearchHits(null);
    setBusy('正在列目录…');
    try {
      const r = await bridge().invoke('quark:list', fid);
      if (seq !== dirSeqRef.current) return;
      if (!r.ok) {
        setListing(prevListing);
        setBusy('');
        if (props.onError) { props.onError({ message: r.error.message, code: r.error.code }, '夸克登录已失效，请重新扫码'); return; }
        props.onToast(r.error.message, 'error');
        return;
      }
      setListing(r.data);
      const targetFid = fid || '0';
      setCrumbStack((prev) => {
        let next: readonly { fid: string; name: string }[];
        if (targetFid === '0') {
          next = [{ fid: '0', name: '我的网盘' }];
        } else {
          const existing = prev.findIndex((c) => c.fid === targetFid);
          next = existing >= 0 ? prev.slice(0, existing + 1) : [...prev, { fid: targetFid, name: folderName || '当前目录' }];
        }
        try { window.sessionStorage.setItem('sbx:quark:lastCrumbs', JSON.stringify(next)); } catch { /* */ }
        return next;
      });
      try { window.sessionStorage.setItem(LAST_DIR_KEY, targetFid); } catch { /* */ }
      setBusy('');
    } catch (e) {
      if (seq !== dirSeqRef.current) return;
      setListing(prevListing);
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
    req: string | import('../../shared/ipc-contract').OwnFilePlayRequest,
    ms = 25000,
  ): Promise<
    | { readonly ok: true; readonly data: SharePlayResult }
    | { readonly ok: false; readonly error: { readonly message: string; readonly code: string } }
  > {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      return await Promise.race([
        bridge().invoke(channel, req) as unknown as Promise<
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
    if (e.isDir) { await openDir(e.fid, e.name); return; }
    if (!e.isVideo) { props.onToast('这个文件不是视频', 'error'); return; }
    if (openingRef.current) return;
    openingRef.current = true;
    props.onOpening?.(e.name);
    const playSeq = playbackActions.currentPlaySession();
    setBusy('正在解析夸克原画流…');
    try {
      const curDir = listing?.fid || crumbStack[crumbStack.length - 1]?.fid || '0';
      const curDirName = crumbStack[crumbStack.length - 1]?.name || '';
      const useListingSiblings = !searchHits && Boolean(listing && listing.entries.some((it) => it.fid === e.fid));
      /* v5.0.3：网盘搜索结果透传真实 pdirFid，确保搜索起播也能自动加载同目录全部选集 */
      const targetPdir = useListingSiblings ? curDir : (e.pdirFid || '0');
      const r = await invokeWithTimeout('quark:playFile', {
        fid: e.fid,
        pdirFid: targetPdir,
        ...(useListingSiblings && curDirName ? { dirName: curDirName } : {}),
        ...(useListingSiblings && crumbStack.length > 0 ? { crumbs: crumbStack } : {}),
        fileName: e.name,
        ...(useListingSiblings && listing ? { siblings: listing.entries } : {}),
      });
      if (playSeq !== playbackActions.currentPlaySession()) return;
      if (!r.ok) {
        setBusy('');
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
      if (playSeq !== playbackActions.currentPlaySession()) return;
      props.onOpenFailed?.();
      if (props.onError) props.onError(err);
      else props.onToast(formatErrorMessage(err), 'error');
    } finally {
      openingRef.current = false;
      setBusy('');
    }
  }

  async function doSearch(): Promise<void> {
    const q = kw.trim();
    if (!q) { setSearchHits(null); return; }
    const seq = ++searchSeqRef.current;
    try {
      const r = await bridge().invoke('quark:search', q);
      if (seq !== searchSeqRef.current) return;
      if (!r.ok) { props.onToast(r.error.message, 'error'); return; }
      setSearchHits(r.data);
    } catch (e) {
      if (seq !== searchSeqRef.current) return;
      props.onToast(formatErrorMessage(e), 'error');
    }
  }

  /** 顶栏命令条送来的搜索词：填进搜索框并立刻搜（带 seq 竞态保护） */
  useEffect(() => {
    const seed = props.searchSeed?.trim();
    if (!seed) return;
    setKw(seed);
    const seq = ++searchSeqRef.current;
    void (async () => {
      try {
        const r = await bridge().invoke('quark:search', seed);
        if (seq !== searchSeqRef.current) return;
        if (r.ok) setSearchHits(r.data);
        else props.onToast(r.error.message, 'error');
      } catch (e) {
        if (seq !== searchSeqRef.current) return;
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

  // ① 未登录：设计稿的扫码登录卡（左二维码 + 右权益说明）
  if (!status?.loggedIn) {
    return (
      <div className="app-scroll h-full overflow-y-auto" data-role="quark-login-card">
        <div className="login-wrap">
          <div className="login-card">
            {/* 二维码占位：真实扫码由主进程拉起夸克登录页，这里只做视觉引导 */}
            <button
              type="button"
              className="qr"
              title="点击用夸克 App 扫码登录"
              onClick={() => void doLogin()}
            >
              <div style={{ width: '100%', height: '100%', display: 'grid', placeItems: 'center', background: 'var(--bg-soft)', borderRadius: 12, color: 'var(--text-3)' }}>
                <div style={{ textAlign: 'center' }}>
                  <svg width="46" height="46" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
                    <path d="M4 4h5v5H4V4Zm11 0h5v5h-5V4ZM4 15h5v5H4v-5Zm13 3h1m2-3v1m-6 1v3m3-9v1" />
                  </svg>
                  <div style={{ fontSize: 12, marginTop: 8 }}>点击拉起夸克扫码</div>
                </div>
              </div>
              <div className="qr-logo">
                <div>
                  <svg viewBox="0 0 24 24">
                    <path d="M12 1.5c.9 6 4.5 9.6 10.5 10.5-6 .9-9.6 4.5-10.5 10.5C11.1 16.5 7.5 12.9 1.5 12 7.5 11.1 11.1 7.5 12 1.5Z" />
                  </svg>
                </div>
              </div>
            </button>

            <div>
              <span className="tag blue">夸克网盘</span>
              <h2 style={{ marginTop: 12 }}>连接你的夸克网盘</h2>
              <p className="lead">登录后可直接播放网盘里的影片，也能用顶栏粘贴分享链接开播。</p>
              <div className="checks">
                <div>
                  <span className="ck">
                    <svg className="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round"><path d="M20 6 9 17l-5-5" /></svg>
                  </span>
                  支持顶部粘贴分享链接开播，多集自动列选集
                </div>
                <div>
                  <span className="ck">
                    <svg className="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round"><path d="M20 6 9 17l-5-5" /></svg>
                  </span>
                  边下边看的滚动缓存，退播后自动清理临时文件
                </div>
                <div>
                  <span className="ck">
                    <svg className="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round"><path d="M20 6 9 17l-5-5" /></svg>
                  </span>
                  原画直链播放，4K / 原盘也能流畅拖动
                </div>
              </div>
              <button className="btn btn-primary btn-lg" disabled={!!busy} onClick={() => void doLogin()}>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                  <path d="M4 4h5v5H4V4Zm11 0h5v5h-5V4ZM4 15h5v5H4v-5Zm13 3h1m2-3v1m-6 1v3m3-9v1" />
                </svg>
                {busy || '用夸克 App 扫码登录'}
              </button>
              <div className="secure">
                <svg className="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />
                </svg>
                凭证用 Windows 系统加密保存在本机，不会明文落盘。
              </div>
              {status?.reason ? (
                <p style={{ marginTop: 12, fontSize: 11.5, color: 'var(--text-3)' }}>{status.reason}</p>
              ) : null}
            </div>
          </div>
        </div>
      </div>
    );
  }

  // ② 已登录
  const used = status.usedBytes >= 0 ? fmtBytes(status.usedBytes) : '—';
  const total = status.totalBytes >= 0 ? fmtBytes(status.totalBytes) : '—';
  const pct = status.totalBytes > 0 ? Math.min(100, (status.usedBytes / status.totalBytes) * 100) : 0;
  const entries = searchHits ?? listing?.entries ?? [];
  const crumbs = crumbStack.length ? crumbStack : (listing?.crumbs ?? [{ fid: '0', name: '我的网盘' }]);

  return (
    <div className="app-scroll h-full overflow-y-auto" data-role="quark-panel">
      <div className="page">
        {/* ============ ① 账号横幅（渐变卡 + 容量条） ============ */}
        <div className="cloud-head" data-role="quark-statusbar">
          <div className="avatar">{(status.nickname || '夸')[0]}</div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <h2>
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {status.nickname || '夸克用户'}
              </span>
              {status.vip ? <span className="vip">VIP</span> : <span className="tag">普通</span>}
            </h2>
            <p>
              夸克网盘已连接
              {status.stale ? ' · 状态刷新中' : ''}
              {status.reason && status.stale ? `（${status.reason}）` : ''}
            </p>
          </div>

          <div className="cap-big">
            <div>
              <span>已用 {used}</span>
              <span className="muted">共 {total}</span>
            </div>
            <div className="cap"><i style={{ width: `${pct}%` }} /></div>
          </div>

          <div style={{ display: 'flex', gap: 6, marginLeft: 12 }}>
            <button className="btn btn-sm" title="刷新状态与目录（绕过缓存）"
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
              刷新
            </button>
            <button
              className="btn btn-sm"
              title="退出当前账号并重新扫码登录"
              onClick={() => void doLogin()}
            >重新扫码</button>
            <button className="btn btn-sm btn-danger" title="退出登录" onClick={() => void doLogout()}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none"
                stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9" />
              </svg>
              退出
            </button>
          </div>
        </div>

        {/* ============ ② 面包屑 + 页内微搜索 ============ */}
        <div className="cloud-bar">
          <div className="crumbs">
            {searchHits ? (
              <button type="button">搜索「{kw}」 · {entries.length} 个结果</button>
            ) : (
              crumbs.map((c, i) => {
                const last = i === crumbs.length - 1;
                return (
                  <span key={c.fid} style={{ display: 'inline-flex', alignItems: 'center' }}>
                    {i > 0 ? (
                      <svg className="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                        <path d="m9 18 6-6-6-6" />
                      </svg>
                    ) : null}
                    <button
                      data-crumb-fid={c.fid}
                      data-role="crumb"
                      style={{ maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                      onClick={() => void openDir(c.fid)}
                    >{c.name}{last ? '' : ''}</button>
                  </span>
                );
              })
            )}
          </div>

          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <label className="mini-search">
              <svg className="ic" viewBox="0 0 24 24" fill="none"
                stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
                <circle cx="11" cy="11" r="6.5" />
                <path d="M16 16l4.5 4.5" />
              </svg>
              <input
                placeholder="搜索我的网盘"
                value={kw}
                onChange={(e) => setKw(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) void doSearch();
                  if (e.key === 'Escape') { setSearchHits(null); setKw(''); }
                }}
              />
              {searchHits ? (
                <button data-role="search-clear" type="button" style={{ color: 'var(--text-3)', fontSize: 11 }}
                  onClick={() => { setSearchHits(null); setKw(''); }}>清除</button>
              ) : null}
            </label>
            <button className="btn btn-sm" style={{ height: 36 }} title="粘贴分享链接（聚焦顶栏）" onClick={focusTopbar}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none"
                stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                <path d="M10 13a5 5 0 0 0 7.1 0l2.4-2.4a5 5 0 0 0-7.1-7.1L11 5" />
                <path d="M14 11a5 5 0 0 0-7.1 0L4.5 13.4a5 5 0 0 0 7.1 7.1L13 19" />
              </svg>
              粘贴分享链接
            </button>
          </div>
        </div>

        {/* ============ ③ 文件表（圆角 + 彩色图标块） ============ */}
        {entries.length === 0 ? (
          <div className="ft">
            <div className="empty">
              <div className="e-ic">
                <svg className="ic" viewBox="0 0 24 24" fill="none"
                  stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
                </svg>
              </div>
              <b>{busy && !searchHits ? '正在加载目录…' : searchHits ? '没搜到匹配的文件' : '这个目录是空的'}</b>
              <div style={{ fontSize: 12.5 }}>
                {busy && !searchHits
                  ? '请稍候，正在拉取最新文件列表'
                  : searchHits
                    ? '换个关键词试试'
                    : '把影片放进夸克网盘就会出现在这里，或者用顶栏粘贴分享链接直接开播'}
              </div>
            </div>
          </div>
        ) : (
          <div className="ft">
            <div className="ft-row head">
              <span>名称</span>
              <span>大小</span>
              <span>修改时间</span>
              <span />
            </div>
            {entries.map((e) => {
              const kind = e.isDir ? 'folder' : e.isVideo ? 'video' : e.isSubtitle ? 'other' : 'other';
              return (
                <div
                  key={e.fid}
                  className="ft-row"
                  data-fid={e.fid}
                  data-kind={e.isDir ? 'dir' : e.isVideo ? 'video' : 'file'}
                  onClick={() => void playEntry(e)}
                >
                  <div className="ft-name">
                    {e.isVideo && e.thumbnail ? (
                      <span className="f-thumb">
                        <img
                          src={e.thumbnail}
                          alt=""
                          loading="lazy"
                          decoding="async"
                          onError={(ev) => { ev.currentTarget.style.display = 'none'; }}
                        />
                        <IconVideo />
                      </span>
                    ) : (
                      <span className={`f-ic ${kind}`}>
                        {e.isDir ? <IconFolder /> : e.isVideo ? <IconVideo /> : e.isSubtitle ? <IconSubtitle /> : <IconFile />}
                      </span>
                    )}
                    <b title={e.name}>{e.name}</b>
                  </div>
                  <span className="ft-size">{e.isDir ? `${'' }—` : fmtBytes(e.sizeBytes)}</span>
                  <span className="ft-date">{e.modifiedAt > 0 ? fmtDate(e.modifiedAt) : ''}</span>
                  <div className="ft-acts">
                    {e.isVideo ? (
                      <button
                        className="btn btn-sm btn-dark"
                        title={`播放 ${e.name}`}
                        onClick={(ev) => { ev.stopPropagation(); void playEntry(e); }}
                      >
                        <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor">
                          <path d="M8 5l11 7-11 7z" />
                        </svg>
                        播放
                      </button>
                    ) : e.isDir ? (
                      <button className="btn btn-sm btn-ghost" onClick={(ev) => { ev.stopPropagation(); void playEntry(e); }}>
                        打开
                        <svg className="ic" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                          <path d="m9 18 6-6-6-6" />
                        </svg>
                      </button>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {busy ? (
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '10px 2px', fontSize: 11.5, color: 'var(--text-3)' }}>
            <span className="stage-spinner stage-spinner--sm" />
            {busy}
          </div>
        ) : null}
      </div>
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
