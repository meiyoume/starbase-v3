import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import type { QuarkCacheConfig, QuarkCacheStats } from '../../shared/ipc-contract';
import type { ThemeMode } from '../../shared/types';
import { bridge } from './bridge';

export interface SettingsPanelProps {
  readonly theme: ThemeMode;
  readonly onTheme: (t: ThemeMode) => void;
  readonly onToast: (text: string, kind?: 'info' | 'error') => void;
}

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
    <div className="mx-auto max-w-3xl p-6">
      <h1 className="mb-1 text-[19px] font-semibold">设置</h1>
      <p className="muted mb-6 text-[12.5px]">
        缓存上限与目录改完立刻生效；云端 `/星幕缓存/` 里只有本软件转存的文件，删之前都会核对白名单账本。
      </p>

      <section className="card mb-4 p-5">
        <div className="mb-3 text-[14px] font-semibold">外观</div>
        <div className="flex gap-2">
          <button
            className={props.theme === 'light' ? 'btn btn-primary' : 'btn'}
            onClick={() => props.onTheme('light')}
          >
            浅色（默认）
          </button>
          <button
            className={props.theme === 'dark' ? 'btn btn-primary' : 'btn'}
            onClick={() => props.onTheme('dark')}
          >
            深色
          </button>
        </div>
      </section>

      {/* ---------------- 夸克播放缓存 ---------------- */}
      <section className="card mb-4 p-5">
        <div className="mb-1 flex items-center gap-2">
          <div className="text-[14px] font-semibold">夸克播放缓存</div>
          {autoSaved ? <span className="text-[11.5px]" style={{ color: 'var(--brand)' }}>{autoSaved}</span> : null}
        </div>
        <p className="muted mb-4 text-[12px] leading-relaxed">
          边下边看的滚动缓存。首尾各 8MB 永远保留（MP4 索引 / MKV 头），只淘汰播放位置之前的旧块；
          往回拖进度会自动透明重拉，不会花屏或断流。
        </p>

        {/* 缓存目录 */}
        <div className="mb-4">
          <div className="mb-1.5 text-[12.5px] font-medium">缓存目录</div>
          <div className="flex gap-2">
            <input
              className="min-w-0 flex-1 rounded-lg border px-3 py-1.5 font-mono text-[12px] outline-none"
              style={{ borderColor: 'var(--line)', background: 'var(--surface)' }}
              value={dirDraft}
              onChange={(e) => setDirDraft(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') void applyDir(); }}
              placeholder="例如 D:\星幕缓存"
            />
            <button className="btn shrink-0" disabled={!!busy || dirDraft.trim() === (cfg?.dir ?? '')}
              onClick={() => void applyDir()}>
              应用
            </button>
          </div>
          <div className="muted mt-1 text-[11.5px]">
            换目录会先把旧目录里的临时缓存全部删掉，再切过去（不占两份空间）。
          </div>
        </div>

        {/* 上限 */}
        <div className="mb-4">
          <div className="mb-1.5 flex items-baseline gap-2">
            <span className="text-[12.5px] font-medium">缓存上限</span>
            <span className="text-[12.5px] tabular-nums" style={{ color: 'var(--brand)' }}>
              {capMb ? (capMb >= 1024 ? `${(capMb / 1024).toFixed(1)} GB` : `${capMb} MB`) : '—'}
            </span>
            <span className="muted text-[11px]">（512MB ~ 4GB，默认 1.5GB）</span>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {CAP_STEPS.map((mb) => {
              const active = capMb === mb;
              return (
                <button
                  key={mb}
                  className={active ? 'btn btn-primary h-8 px-2.5 text-[12px]' : 'btn h-8 px-2.5 text-[12px]'}
                  disabled={!!busy}
                  onClick={() => void applyCfg({ maxBytes: mb * MB })}
                >
                  {mb >= 1024 ? `${mb / 1024} GB` : `${mb} MB`}
                </button>
              );
            })}
          </div>
        </div>

        {/* 云端自动清理开关 */}
        <div className="mb-4 flex items-start gap-3 rounded-lg p-3" style={{ background: 'var(--brand-soft, #eef2ff)' }}>
          <input
            id="auto-clean-cloud"
            type="checkbox"
            className="mt-0.5 h-4 w-4 shrink-0"
            checked={cfg?.autoCleanCloud ?? true}
            disabled={!cfg || !!busy}
            onChange={(e) => void applyCfg({ autoCleanCloud: e.target.checked })}
          />
          <label htmlFor="auto-clean-cloud" className="min-w-0 cursor-pointer">
            <div className="text-[12.5px] font-medium">退播自动清理云端 `/星幕缓存/`（默认开）</div>
            <div className="muted mt-0.5 text-[11.5px] leading-relaxed">
              切集/退播后等 60 秒再批量删；这 60 秒内切回来会直接复用云端文件，不会删了又传。
              只删本软件自己转存并记账的 fid，你网盘里原有的文件永远不动。
            </div>
          </label>
        </div>

        {/* 占用 + 清理按钮 */}
        <div className="flex flex-wrap items-center gap-2 border-t pt-3" style={{ borderColor: 'var(--line)' }}>
          <span className="muted text-[12px] tabular-nums">
            当前占用 {stats ? fmtBytes(stats.totalBytes) : '—'}
            {stats ? ` / ${fmtBytes(stats.maxBytes)}` : ''}
            {stats && stats.chunks > 0 ? ` · ${stats.chunks} 块（锁定 ${stats.pinnedChunks}）` : ''}
            {stats && stats.inflight > 0 ? ` · 上游连接 ${stats.inflight}` : ''}
          </span>
          <div className="flex-1" />
          <button className="btn h-8 px-3 text-[12px]" disabled={!!busy} onClick={() => void cleanLocalNow()}>
            立即清理全部临时缓存
          </button>
          <button className="btn h-8 px-3 text-[12px]" disabled={!!busy} onClick={() => void cleanCloudNow()}>
            立即清理云端
          </button>
        </div>
        {busy ? <div className="muted mt-2 text-[12px]">{busy}</div> : null}
      </section>

      <section className="card p-5">
        <div className="mb-3 text-[14px] font-semibold">关于</div>
        <dl className="grid grid-cols-[110px_1fr] gap-y-2 text-[13px]">
          <dt className="muted">版本</dt>
          <dd>{info?.version ?? '读取中…'}</dd>
          <dt className="muted">Electron</dt>
          <dd>{info?.electron ?? '—'}</dd>
          <dt className="muted">平台</dt>
          <dd>{info?.platform ?? '—'}</dd>
          <dt className="muted">播放内核</dt>
          <dd>
            {mpvOk === null ? '检测中…' : mpvOk ? 'mpv 就绪' : 'mpv 未找到'}
          </dd>
        </dl>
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
