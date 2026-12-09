import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import type { QuarkCacheConfig, QuarkCacheStats } from '../../shared/ipc-contract';
import type { ThemeMode } from '../../shared/types';
import { bridge } from './bridge';

export interface SettingsPanelProps {
  readonly theme: ThemeMode;
  readonly onTheme: (t: ThemeMode) => void;
  readonly onToast: (text: string, kind?: 'info' | 'error') => void;
  /** 选择本地视频播放（顶栏已不再放这个入口，收进这里） */
  readonly onOpenLocal?: () => void;
  /** 启动默认首页（持久化在 localStorage） */
  readonly home: 'discover' | 'quark' | 'live';
  readonly onHome: (h: 'discover' | 'quark' | 'live') => void;
}

/** 启动默认首页的可选项（顺序即界面顺序） */
const HOME_OPTIONS: readonly { key: 'discover' | 'quark' | 'live'; label: string; hint: string }[] = [
  { key: 'discover', label: '发现大厅', hint: '豆瓣热门海报墙（默认）' },
  { key: 'quark', label: '夸克网盘', hint: '直接看自己的网盘文件' },
  { key: 'live', label: '电视台直播', hint: '央视 18 台 + 精选卫视' },
];

const MB = 1024 * 1024;
/** 上限可选档位（滑杆用，避免用户拖出 3.7GB 这种怪值） */
const CAP_STEPS = [512, 768, 1024, 1536, 2048, 3072, 4096];

export function SettingsPanel(props: SettingsPanelProps): JSX.Element {
  const [info, setInfo] = useState<{ version: string; electron: string; platform: string } | null>(null);
  const [mpvOk, setMpvOk] = useState<boolean | null>(null);
  const [cfg, setCfg] = useState<QuarkCacheConfig | null>(null);
  const [stats, setStats] = useState<QuarkCacheStats | null>(null);
  const [dirDraft, setDirDraft] = useState('');
  const [busy, setBusy] = useState('');
  const [autoSaved, setAutoSaved] = useState('');
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const i = await bridge().invoke('app:info');
        if (!alive) return;
        setInfo({ version: i.version, electron: i.electron, platform: i.platform });
        setMpvOk(i.mpv.ok);
      } catch {
        if (alive) props.onToast('拿不到应用信息', 'error');
      }
      try {
        const c = await bridge().invoke('quark:cacheConfig');
        if (!alive) return;
        setCfg(c);
        setDirDraft(c.dir);
      } catch { /* 夸克没起来时静默 */ }
    })();
    return () => { alive = false; };
  }, [props]);

  /** 缓存占用每 2 秒刷一次（只在设置页打开时跑） */
  useEffect(() => {
    let alive = true;
    const tick = async (): Promise<void> => {
      try {
        const s = await bridge().invoke('quark:cacheStats');
        if (alive) setStats(s);
      } catch { /* */ }
    };
    void tick();
    const t = setInterval(() => { void tick(); }, 2000);
    return () => { alive = false; clearInterval(t); };
  }, []);

  const applyCfg = useCallback(async (patch: Partial<QuarkCacheConfig>) => {
    try {
      const next = await bridge().invoke('quark:setCacheConfig', patch);
      setCfg(next);
      setDirDraft(next.dir);
      const s = await bridge().invoke('quark:cacheStats');
      setStats(s);
      setAutoSaved('已保存');
      if (saveTimer.current) clearTimeout(saveTimer.current);
      saveTimer.current = setTimeout(() => setAutoSaved(''), 1600);
      return next;
    } catch (e) {
      props.onToast(e instanceof Error ? e.message : String(e), 'error');
      return null;
    }
  }, [props]);

  async function applyDir(): Promise<void> {
    const d = dirDraft.trim();
    if (!d || d === cfg?.dir) return;
    // 绝对路径 + 不能是盘根（盘根会被当缓存目录清理）
    if (!/^[a-zA-Z]:[\\/]/.test(d)) {
      props.onToast('请填绝对路径，例如 D:\\星幕缓存', 'error');
      return;
    }
    if (/^[a-zA-Z]:[\\/]?$/.test(d)) {
      props.onToast('不能直接用盘根，请填一个子目录，例如 D:\\星幕缓存', 'error');
      return;
    }
    setBusy('正在切换缓存目录（旧目录会被清空）…');
    try {
      const next = await applyCfg({ dir: d });
      if (next) props.onToast('缓存目录已切换');
    } finally {
      setBusy('');
    }
  }

  async function cleanLocalNow(): Promise<void> {
    setBusy('正在清理本地临时缓存…');
    try {
      const r = await bridge().invoke('quark:cleanLocal');
      if (r.ok) {
        props.onToast(r.data.freedBytes > 0 ? `已释放 ${fmtBytes(r.data.freedBytes)}` : '本地没有临时缓存');
        const s = await bridge().invoke('quark:cacheStats');
        setStats(s);
      } else {
        props.onToast(r.error.message, 'error');
      }
    } finally {
      setBusy('');
    }
  }

  async function cleanCloudNow(): Promise<void> {
    setBusy('正在清理云端 /星幕缓存/ …');
    try {
      const r = await bridge().invoke('quark:cleanCloud');
      if (r.ok) {
        props.onToast(r.data.deleted + r.data.failed === 0
          ? '云端没有待清理的临时文件'
          : `云端已删 ${r.data.deleted} 项${r.data.failed ? `，${r.data.failed} 项下次重试` : ''}`);
      } else {
        props.onToast(r.error.message, 'error');
      }
    } finally {
      setBusy('');
    }
  }

  const capMb = cfg ? Math.round(cfg.maxBytes / MB) : 0;

  return (
    <div className="mx-auto max-w-3xl overflow-y-auto p-6">

      {/* ---------------- 外观主题（设计稿：两张可点的主题预览卡） ---------------- */}
      <section className="mb-6">
        <h2 className="mb-2.5 px-1 text-[12px] font-semibold uppercase tracking-wider" style={{ color: 'var(--ink-mute)' }}>
          外观主题
        </h2>
        <div className="card grid grid-cols-2 gap-3.5 p-4" style={{ background: 'var(--bg)' }}>
          <button
            className="rounded-xl border p-3.5 text-left transition-all"
            style={{
              borderColor: props.theme === 'light' ? 'var(--accent)' : 'var(--line)',
              boxShadow: props.theme === 'light' ? '0 0 0 2px var(--accent-soft)' : 'none',
              background: props.theme === 'light' ? 'color-mix(in srgb, var(--accent-soft) 40%, transparent)' : 'transparent',
            }}
            onClick={() => props.onTheme('light')}
          >
            {/* 浅色缩略图 */}
            <div className="mb-2.5 flex h-14 gap-2 rounded-lg border p-2"
              style={{ background: '#f8fafc', borderColor: '#e2e8f0' }}>
              <div className="w-4 rounded border" style={{ background: '#fff', borderColor: '#e2e8f0' }} />
              <div className="flex flex-1 items-center justify-center rounded border"
                style={{ background: '#fff', borderColor: '#e2e8f0' }}>
                <div className="h-2 w-8 rounded-full" style={{ background: '#2563eb' }} />
              </div>
            </div>
            <div className="text-[13px] font-semibold" style={{ color: 'var(--ink)' }}>白天白色（默认）</div>
            <div className="mt-0.5 text-[11px]" style={{ color: 'var(--ink-soft)' }}>通透清爽，适合日常明亮环境</div>
          </button>

          <button
            className="rounded-xl border p-3.5 text-left transition-all"
            style={{
              borderColor: props.theme === 'dark' ? 'var(--accent)' : 'var(--line)',
              boxShadow: props.theme === 'dark' ? '0 0 0 2px var(--accent-soft)' : 'none',
              background: props.theme === 'dark' ? 'color-mix(in srgb, var(--accent-soft) 40%, transparent)' : 'transparent',
            }}
            onClick={() => props.onTheme('dark')}
          >
            {/* 深色缩略图 */}
            <div className="mb-2.5 flex h-14 gap-2 rounded-lg border p-2"
              style={{ background: '#0b0d12', borderColor: 'rgba(255,255,255,.1)' }}>
              <div className="w-4 rounded border" style={{ background: '#11151e', borderColor: 'rgba(255,255,255,.1)' }} />
              <div className="flex flex-1 items-center justify-center rounded border"
                style={{ background: '#181d29', borderColor: 'rgba(255,255,255,.1)' }}>
                <div className="h-2 w-8 rounded-full" style={{ background: '#3b82f6' }} />
              </div>
            </div>
            <div className="text-[13px] font-semibold" style={{ color: 'var(--ink)' }}>影院暗黑</div>
            <div className="mt-0.5 text-[11px]" style={{ color: 'var(--ink-soft)' }}>深邃沉浸，适合夜间专注观影</div>
          </button>
        </div>
      </section>

      {/*
        **本地视频入口**（从顶栏移下来的）。
        顶栏要保持纯粹 —— 日常路径是拖放文件进窗口，需要主动选时才来这里。
      */}
      {props.onOpenLocal ? (
        <section className="mb-6">
          <h2 className="mb-2.5 px-1 text-[12px] font-semibold uppercase tracking-wider" style={{ color: 'var(--ink-mute)' }}>
            本地播放
          </h2>
          <div className="card flex items-center justify-between gap-4 p-4" style={{ background: 'var(--bg)' }}>
            <div>
              <div className="text-[13px] font-semibold" style={{ color: 'var(--ink)' }}>本地视频播放</div>
              <div className="mt-0.5 text-[12px]" style={{ color: 'var(--ink-soft)' }}>也支持直接将视频文件拖入窗口</div>
            </div>
            <button
              className="btn h-8 shrink-0 px-3 text-[12px]"
              onClick={() => props.onOpenLocal?.()}
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none"
                stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h3.2l1.8 2.2h8A2.5 2.5 0 0 1 21 9.7v7.3a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17z" />
              </svg>
              <span>选择视频文件…</span>
            </button>
          </div>
        </section>
      ) : null}

      {/* ---------------- 启动默认首页 ---------------- */}
      <section className="mb-6">
        <h2 className="mb-2.5 px-1 text-[12px] font-semibold uppercase tracking-wider" style={{ color: 'var(--ink-mute)' }}>
          启动默认首页
        </h2>
        <div className="card grid grid-cols-3 gap-2.5 p-3" style={{ background: 'var(--bg)' }}>
          {HOME_OPTIONS.map((o) => {
            const active = props.home === o.key;
            return (
              <button
                key={o.key}
                data-role="home-option"
                data-home={o.key}
                data-active={active}
                className="rounded-xl border p-3 text-left transition-all"
                style={{
                  borderColor: active ? 'var(--accent)' : 'var(--line)',
                  boxShadow: active ? '0 0 0 2px var(--accent-soft)' : 'none',
                  background: active ? 'color-mix(in srgb, var(--accent-soft) 40%, transparent)' : 'transparent',
                }}
                onClick={() => props.onHome(o.key)}
              >
                <div className="text-[13px] font-semibold" style={{ color: active ? 'var(--accent)' : 'var(--ink)' }}>
                  {o.label}
                </div>
                <div className="mt-0.5 text-[11px]" style={{ color: 'var(--ink-soft)' }}>{o.hint}</div>
              </button>
            );
          })}
        </div>
        <div className="mt-1.5 px-1 text-[11px]" style={{ color: 'var(--ink-mute)' }}>
          下次启动时直接进这一页；播放中不会被自动跳走
        </div>
      </section>

      {/* ---------------- 夸克播放缓存（设计稿：分组行卡片） ---------------- */}
      <section className="mb-6">
        <h2 className="mb-2.5 flex items-center gap-2 px-1 text-[12px] font-semibold uppercase tracking-wider"
          style={{ color: 'var(--ink-mute)' }}>
          <span>夸克滚动缓存与清理</span>
          {autoSaved ? <span className="text-[11px] normal-case" style={{ color: 'var(--accent)' }}>{autoSaved}</span> : null}
        </h2>
        <div className="card divide-y overflow-hidden" style={{ background: 'var(--bg)', borderColor: 'var(--line)' }}>

          {/* 缓存目录 */}
          <div className="flex items-center justify-between gap-4 p-4" style={{ borderColor: 'var(--line)' }}>
            <div className="min-w-0">
              <div className="text-[13px] font-medium" style={{ color: 'var(--ink)' }}>本地缓存目录</div>
              <div className="mt-0.5 truncate font-mono text-[12px]" style={{ color: 'var(--ink-soft)' }}>
                {cfg?.dir ?? '读取中…'}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <input
                className="input h-8 w-52 font-mono text-[11.5px]"
                value={dirDraft}
                onChange={(e) => setDirDraft(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') void applyDir(); }}
                placeholder="D:\星幕缓存"
              />
              <button className="btn h-8 px-3 text-[12px]" disabled={!!busy || dirDraft.trim() === (cfg?.dir ?? '')}
                onClick={() => void applyDir()}>
                更改目录
              </button>
            </div>
          </div>

          {/* 上限 */}
          <div className="p-4" style={{ borderColor: 'var(--line)' }}>
            <div className="mb-2 flex items-center justify-between">
              <div className="text-[13px] font-medium" style={{ color: 'var(--ink)' }}>滚动缓存上限</div>
              <span className="text-[13px] font-semibold tabular-nums" style={{ color: 'var(--accent)' }}>
                {capMb ? (capMb >= 1024 ? `${(capMb / 1024).toFixed(1)} GB` : `${capMb} MB`) : '—'}
              </span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {CAP_STEPS.map((mb) => {
                const active = capMb === mb;
                return (
                  <button
                    key={mb}
                    className={active ? 'btn btn-primary h-7 px-2.5 text-[11.5px]' : 'btn h-7 px-2.5 text-[11.5px]'}
                    disabled={!!busy}
                    onClick={() => void applyCfg({ maxBytes: mb * MB })}
                  >
                    {mb >= 1024 ? `${mb / 1024} GB` : `${mb} MB`}
                  </button>
                );
              })}
            </div>
            <div className="mt-1.5 text-[11px]" style={{ color: 'var(--ink-mute)' }}>
              默认 1.5 GB；首尾各 8MB 索引永远保留，只淘汰播放位置之前的旧块
            </div>
          </div>

          {/* 云端自动清理开关 */}
          <div className="flex items-center justify-between gap-4 p-4" style={{ borderColor: 'var(--line)' }}>
            <div className="min-w-0">
              <div className="text-[13px] font-medium" style={{ color: 'var(--ink)' }}>
                退播 60 秒自动清理云端 /星幕缓存/
              </div>
              <div className="mt-0.5 text-[12px]" style={{ color: 'var(--ink-soft)' }}>
                仅清理本软件转存的白名单临时文件，绝不碰你网盘里原有的文件
              </div>
            </div>
            <button
              className="relative h-6 w-11 shrink-0 rounded-full p-0.5 transition-colors"
              style={{ background: cfg?.autoCleanCloud ? 'var(--accent)' : 'var(--line-strong)' }}
              disabled={!cfg || !!busy}
              aria-label="自动清理云端缓存"
              onClick={() => void applyCfg({ autoCleanCloud: !(cfg?.autoCleanCloud ?? true) })}
            >
              <span
                className="block h-5 w-5 rounded-full bg-white shadow transition-transform"
                style={{ transform: cfg?.autoCleanCloud ? 'translateX(20px)' : 'translateX(0)' }}
              />
            </button>
          </div>

          {/* 占用 + 清理 */}
          <div className="flex flex-wrap items-center gap-2 p-4" style={{ borderColor: 'var(--line)' }}>
            <div className="min-w-0 text-[12px] tabular-nums" style={{ color: 'var(--ink-soft)' }}>
              当前占用 {stats ? fmtBytes(stats.totalBytes) : '—'}
              {stats ? ` / ${fmtBytes(stats.maxBytes)}` : ''}
              {stats && stats.chunks > 0 ? ` · ${stats.chunks} 块（锁定 ${stats.pinnedChunks}）` : ''}
              {stats && stats.inflight > 0 ? ` · 上游连接 ${stats.inflight}` : ''}
            </div>
            <div className="flex-1" />
            <button className="btn h-8 px-3 text-[12px]" disabled={!!busy} onClick={() => void cleanLocalNow()}>
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none"
                stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <path d="M4 7h16M9.5 7V5h5v2M6.5 7l1 12h9l1-12" />
              </svg>
              立即清理本地缓存
            </button>
            <button className="btn h-8 px-3 text-[12px]" disabled={!!busy} onClick={() => void cleanCloudNow()}>
              立即清理云端
            </button>
          </div>
          {busy ? <div className="px-4 pb-3 text-[12px]" style={{ color: 'var(--ink-soft)' }}>{busy}</div> : null}
        </div>
      </section>

      {/* ---------------- 关于 ---------------- */}
      <section>
        <h2 className="mb-2.5 px-1 text-[12px] font-semibold uppercase tracking-wider" style={{ color: 'var(--ink-mute)' }}>
          关于
        </h2>
        <div className="card flex items-center justify-between gap-4 p-4" style={{ background: 'var(--bg)' }}>
          <div>
            <div className="text-[13px] font-semibold" style={{ color: 'var(--ink)' }}>关于星幕影院 V3</div>
            <div className="mt-0.5 text-[12px]" style={{ color: 'var(--ink-soft)' }}>
              v{info?.version ?? '—'} · Electron {info?.electron ?? '—'} + mpv + Win32 FFI
            </div>
            <div className="mt-0.5 text-[11px]" style={{ color: 'var(--ink-mute)' }}>
              {info?.platform ?? '—'} · 播放内核 {mpvOk === null ? '检测中…' : mpvOk ? 'mpv 就绪' : 'mpv 未找到'}
            </div>
          </div>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" className="shrink-0"
            style={{ color: 'var(--ok)' }} stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 3l7.5 3v6c0 4.4-3.1 7.9-7.5 9-4.4-1.1-7.5-4.6-7.5-9V6z" />
            <path d="M8.8 12l2.2 2.2 4.2-4.4" />
          </svg>
        </div>
      </section>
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
