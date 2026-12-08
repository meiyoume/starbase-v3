import { useCallback, useEffect, useState, type JSX } from 'react';
import type { QuarkAccountStatus, QuarkEntry, QuarkListing, ShareEpisode } from '../../shared/ipc-contract';
import { bridge } from './bridge';

export interface QuarkPageProps {
  readonly onPlayed: (r: { title: string; episodes: readonly ShareEpisode[]; index: number; total: number }) => void;
  readonly onToast: (text: string, kind?: 'info' | 'error') => void;
}

/**
 * 夸克网盘页。
 *
 * 三块（按用户打开这个页的顺序）：
 *  ① 未登录 → 一张**扫码登录引导卡**（不铺其他东西，避免误导）；
 *  ② 已登录 → 顶部「粘贴夸克分享链接，直接开播」大输入框（支持 Ctrl+V 自动触发解析）
 *     + 会员/空间概览；
 *  ③ 下方：面包屑 + 网盘搜索 + 文件列表（进目录/返回上一级/点视频直接播）。
 */
export function QuarkPage(props: QuarkPageProps): JSX.Element {
  const [status, setStatus] = useState<QuarkAccountStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [pasteText, setPasteText] = useState('');
  const [kw, setKw] = useState('');
  const [listing, setListing] = useState<QuarkListing | null>(null);
  const [searchHits, setSearchHits] = useState<QuarkEntry[] | null>(null);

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

  // 已登录才去列根目录
  useEffect(() => {
    if (!status?.loggedIn) return;
    void (async () => {
      const r = await bridge().invoke('quark:list', '0');
      if (r.ok) setListing(r.data);
      else props.onToast(r.error.message, 'error');
    })();
  }, [status?.loggedIn, props]);

  async function doLogin(): Promise<void> {
    setBusy('正在打开夸克登录窗口…');
    try {
      const r = await bridge().invoke('quark:login');
      if (r.ok) {
        setStatus(r.data);
        props.onToast(`已登录：${r.data.nickname}`);
      } else {
        props.onToast(r.error.message, 'error');
      }
    } catch (e) {
      props.onToast(e instanceof Error ? e.message : String(e), 'error');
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
      props.onToast('已退出夸克登录');
    } finally {
      setBusy('');
    }
  }

  /** 「粘贴即播」：贴入 → 解析 → 自动起播（不弹确认框） */
  async function playPasted(text: string): Promise<void> {
    const raw = text.trim();
    if (!raw) return;
    setBusy('正在解析分享链接…');
    try {
      const r = await bridge().invoke('quark:playShare', { rawText: raw });
      if (!r.ok) {
        props.onToast(r.error.message, 'error');
        return;
      }
      const d = r.data;
      setPasteText('');
      props.onPlayed({ title: d.title, episodes: d.episodes, index: d.index, total: d.total });
      props.onToast(d.total > 1 ? `共 ${d.total} 集，已从第 ${d.index + 1} 集开始播放` : '开始播放');
    } catch (e) {
      props.onToast(e instanceof Error ? e.message : String(e), 'error');
    } finally {
      setBusy('');
    }
  }

  async function openDir(fid: string): Promise<void> {
    const r = await bridge().invoke('quark:list', fid);
    if (!r.ok) { props.onToast(r.error.message, 'error'); return; }
    setSearchHits(null);
    setListing(r.data);
  }

  async function playEntry(e: QuarkEntry): Promise<void> {
    if (e.isDir) { await openDir(e.fid); return; }
    if (!e.isVideo) { props.onToast('这个文件不是视频', 'error'); return; }
    setBusy('正在打开…');
    try {
      const r = await bridge().invoke('quark:playFile', e.fid);
      if (!r.ok) { props.onToast(r.error.message, 'error'); return; }
      const d = r.data;
      props.onPlayed({ title: d.title, episodes: d.episodes, index: d.index, total: d.total });
      props.onToast('开始播放');
    } finally {
      setBusy('');
    }
  }

  async function doSearch(): Promise<void> {
    const q = kw.trim();
    if (!q) { setSearchHits(null); return; }
    const r = await bridge().invoke('quark:search', q);
    if (!r.ok) { props.onToast(r.error.message, 'error'); return; }
    setSearchHits(r.data);
  }

  /* ---------------- 渲染 ---------------- */

  if (loading) {
    return <div className="grid h-full place-items-center"><div className="muted text-[13px]">正在读取夸克账号状态…</div></div>;
  }

  // ① 未登录：只给一张引导卡
  if (!status?.loggedIn) {
    return (
      <div className="grid h-full place-items-center p-8">
        <div className="card max-w-[520px] p-8 text-center">
          <div className="mb-1 text-[17px] font-semibold">扫码登录夸克会员</div>
          <p className="muted mb-5 text-[13px] leading-relaxed">
            登录后可以用「粘贴分享链接直接开播」，以及浏览你自己的网盘。
            <br />
            凭证会用 Windows 系统加密保存在本机，不会明文写到硬盘上。
          </p>
          <button className="btn btn-primary" disabled={!!busy} onClick={() => void doLogin()}>
            {busy || '用夸克 App 扫码登录'}
          </button>
          {status?.reason ? <p className="muted mt-3 text-[12px]">{status.reason}</p> : null}
        </div>
      </div>
    );
  }

  // ② 已登录
  const used = status.usedBytes >= 0 ? fmtBytes(status.usedBytes) : '—';
  const total = status.totalBytes >= 0 ? fmtBytes(status.totalBytes) : '—';
  const pct = status.totalBytes > 0 ? Math.min(100, (status.usedBytes / status.totalBytes) * 100) : 0;
  const entries = searchHits ?? listing?.entries ?? [];

  return (
    <div className="flex h-full flex-col gap-3 overflow-auto p-5">
      {/* 粘贴即播 */}
      <div className="card p-4">
        <div className="mb-2 flex items-center gap-2">
          <div className="text-[14px] font-semibold">粘贴夸克分享链接，直接开播</div>
          <span className="rounded px-1.5 py-0.5 text-[11px]"
            style={{ background: 'var(--brand-soft, #eef2ff)', color: 'var(--brand, #4f46e5)' }}>
            会员直链
          </span>
        </div>
        <div className="flex gap-2">
          <input
            className="min-w-0 flex-1 rounded-lg border px-3 py-2 text-[13px] outline-none"
            style={{ borderColor: 'var(--line)', background: 'var(--surface)' }}
            placeholder="把微信/QQ 里复制的一整段夸克分享文案粘到这里（含提取码也行），回车即播"
            value={pasteText}
            onChange={(e) => setPasteText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) void playPasted(pasteText);
            }}
            /** Ctrl+V 粘完自动触发解析（用户少按一次回车） */
            onPaste={(e) => {
              const t = e.clipboardData.getData('text');
              if (/pan\.quark\.cn\/s\//.test(t)) {
                e.preventDefault();
                setPasteText(t);
                void playPasted(t);
              }
            }}
          />
          <button className="btn btn-primary shrink-0" disabled={!!busy || !pasteText.trim()}
            onClick={() => void playPasted(pasteText)}>
            开播
          </button>
        </div>
        {busy ? <div className="muted mt-2 text-[12px]">{busy}</div> : null}
      </div>

      {/* 账号概览 */}
      <div className="card flex items-center gap-4 p-4">
        <div className="grid h-10 w-10 shrink-0 place-items-center rounded-full text-[15px] font-bold text-white"
          style={{ background: 'var(--brand)' }}>
          {(status.nickname || '夸')[0]}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate text-[14px] font-semibold">{status.nickname || '夸克用户'}</span>
            {status.vip ? (
              <span className="rounded px-1.5 py-0.5 text-[11px]"
                style={{ background: '#fff7e6', color: '#ad6800' }}>VIP</span>
            ) : (
              <span className="muted text-[11px]">普通用户</span>
            )}
          </div>
          <div className="mt-1 flex items-center gap-2">
            <div className="h-1 w-40 overflow-hidden rounded-full" style={{ background: 'var(--line)' }}>
              <div className="h-full rounded-full" style={{ width: `${pct}%`, background: 'var(--brand)' }} />
            </div>
            <span className="muted text-[11.5px] tabular-nums">{used} / {total}</span>
          </div>
        </div>
        <button className="btn h-8 px-3 text-[12px]" onClick={() => void refreshStatus()}>刷新</button>
        <button className="btn h-8 px-3 text-[12px]" onClick={() => void doLogout()}>退出登录</button>
      </div>

      {/* 浏览 / 搜索 */}
      <div className="card flex min-h-0 flex-1 flex-col p-4">
        <div className="mb-3 flex items-center gap-2">
          {/* 面包屑 */}
          <div className="flex min-w-0 items-center gap-1 text-[12.5px]">
            {(listing?.crumbs ?? [{ fid: '0', name: '我的网盘' }]).map((c, i, arr) => (
              <span key={c.fid} className="flex items-center gap-1">
                <button className="truncate hover:underline" style={{ color: i === arr.length - 1 ? 'var(--ink)' : 'var(--brand)' }}
                  onClick={() => void openDir(c.fid)}>
                  {c.name}
                </button>
                {i < arr.length - 1 ? <span className="muted">/</span> : null}
              </span>
            ))}
            {searchHits ? <span className="muted ml-1">· 搜索结果</span> : null}
          </div>
          <div className="flex-1" />
          {listing && listing.fid !== '0' && !searchHits ? (
            <button className="btn h-7 px-2 text-[12px]" onClick={() => void openDir('0')}>返回根目录</button>
          ) : null}
          <input
            className="w-44 rounded-lg border px-2.5 py-1.5 text-[12.5px] outline-none"
            style={{ borderColor: 'var(--line)', background: 'var(--surface)' }}
            placeholder="搜索我的网盘"
            value={kw}
            onChange={(e) => setKw(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') void doSearch(); }}
          />
          <button className="btn h-7 px-2 text-[12px]" onClick={() => void doSearch()}>搜索</button>
          {searchHits ? (
            <button className="btn h-7 px-2 text-[12px]" onClick={() => { setSearchHits(null); setKw(''); }}>清除</button>
          ) : null}
        </div>

        {entries.length === 0 ? (
          <div className="muted grid flex-1 place-items-center text-[13px]">
            {searchHits ? '没搜到文件' : '这个目录是空的'}
          </div>
        ) : (
          <div className="min-h-0 flex-1 overflow-auto">
            {entries.map((e) => (
              <div
                key={e.fid}
                className="flex items-center gap-3 border-b px-1 py-2 text-[13px] last:border-b-0"
                style={{ borderColor: 'var(--line)' }}
              >
                <span className="w-5 shrink-0 text-center">{e.isDir ? '📁' : e.isVideo ? '🎬' : e.isSubtitle ? '💬' : '📄'}</span>
                <button
                  className="min-w-0 flex-1 truncate text-left hover:underline"
                  style={{ color: e.isVideo || e.isDir ? 'var(--ink)' : 'var(--ink-3, #98a2b3)' }}
                  title={e.name}
                  onClick={() => void playEntry(e)}
                >
                  {e.name}
                </button>
                <span className="muted shrink-0 text-[11.5px] tabular-nums">
                  {e.isDir ? '' : fmtBytes(e.sizeBytes)}
                </span>
              </div>
            ))}
          </div>
        )}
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
