import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import type { QuarkCacheConfig, QuarkCacheStats } from '../../shared/ipc-contract';
import type { ThemeMode, UpdateState } from '../../shared/types';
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
  const [updBusy, setUpdBusy] = useState('');
  const [autoSaved, setAutoSaved] = useState('');
  const onToastRef = useRef(props.onToast);
  onToastRef.current = props.onToast;
  const [upd, setUpd] = useState<UpdateState>({
    phase: 'idle', currentVersion: '', latestVersion: '', releaseTitle: '',
    releaseNotes: '', releaseUrl: '', publishedAt: '', assetSize: 0,
    downloadedBytes: 0, totalBytes: 0, percent: -1, bytesPerSec: 0,
    message: '', lastCheckedAt: 0,
  });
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
        if (alive) onToastRef.current('拿不到应用信息', 'error');
      }
      try {
        const c = await bridge().invoke('quark:cacheConfig');
        if (!alive) return;
        setCfg(c);
        setDirDraft(c.dir);
      } catch { /* 夸克没起来时静默 */ }
    })();
    return () => { alive = false; };
  }, []);

  /**
   * **更新状态订阅**（v3.5.0）。
   *
   * 挂载时先补拉一次 `updater:state`（避免错过之前的事件），
   * 之后靠 `evt:updateState` 全量快照驱动 —— 不需要自己合并增量。
   */
  useEffect(() => {
    let alive = true;
    void bridge().invoke('updater:state').then((s) => { if (alive) setUpd(s); }).catch(() => { /* 服务未就绪 */ });
    const off = bridge().on('evt:updateState', (s) => { if (alive) setUpd(s); });
    return () => { alive = false; off(); };
  }, []);

  const onCheck = useCallback(async () => {
    setUpdBusy('check');
    try {
      const r = await bridge().invoke('updater:check', false);
      setUpd((prev) => (r.ok ? r.data : { ...prev, phase: 'error', message: r.error.message }));
      if (r.ok) {
        if (r.data.phase === 'uptodate') onToastRef.current('已经是最新版本了');
        else if (r.data.phase === 'available') onToastRef.current(`发现新版本 v${r.data.latestVersion}`);
      } else {
        onToastRef.current(r.error.message, 'error');
      }
    } catch (e) {
      onToastRef.current(e instanceof Error ? e.message : '检查更新失败', 'error');
    } finally { setUpdBusy(''); }
  }, []);

  const onDownload = useCallback(async () => {
    setUpdBusy('download');
    try {
      const r = await bridge().invoke('updater:download');
      if (!r.ok) { setUpd((s) => ({ ...s, phase: 'error', message: r.error.message })); onToastRef.current(r.error.message, 'error'); }
      else onToastRef.current('下载完成，校验通过');
    } catch (e) {
      onToastRef.current(e instanceof Error ? e.message : '下载失败', 'error');
    } finally { setUpdBusy(''); }
  }, []);

  const onCancelDownload = useCallback(async () => {
    try { await bridge().invoke('updater:cancel'); } catch { /* 幂等 */ }
  }, []);

  const onInstall = useCallback(async () => {
    setUpdBusy('install');
    try {
      const r = await bridge().invoke('updater:install');
      if (!r.ok) { onToastRef.current(r.error.message, 'error'); setUpdBusy(''); return; }
      onToastRef.current('正在启动安装程序，应用即将退出…');
    } catch (e) {
      onToastRef.current(e instanceof Error ? e.message : '启动安装程序失败', 'error');
      setUpdBusy('');
    }
  }, []);

  /** 手动下载兜底：一律优先 CNB 国内发布页，速度最快 */
  const openManual = useCallback(async () => {
    const raw = (upd.releaseUrl || '').trim();
    const cnbBase = 'https://cnb.cool/meiyoume/starbase-v3/-/releases';
    const url = raw && raw.startsWith('https://cnb.cool/')
      ? raw
      : (upd.latestVersion ? `${cnbBase}/tag/v${upd.latestVersion.replace(/^v/i, '')}` : cnbBase);
    try { await bridge().invoke('app:openExternal', url); }
    catch { props.onToast('打开浏览器失败，地址：' + url, 'error'); }
  }, [props, upd.latestVersion, upd.releaseUrl]);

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
    <div className="app-scroll h-full overflow-y-auto">
      <div className="set-page">

      {/* ---------------- 外观主题（设计稿：两张可点的主题预览卡） ---------------- */}
      <div className="set-title">外观主题</div>
      <div className="set-card">
        <div className="theme-opts">
          <button
            type="button"
            className="topt"
            data-role="theme-light"
            data-on={props.theme === 'light'}
            onClick={() => props.onTheme('light')}
          >
            <div className="pv">
              <div className="s" style={{ background: '#fafbfc', borderRight: '1px solid #eceef2' }}>
                <i style={{ height: 8, background: '#e1e4ea' }} />
                <i style={{ height: 6, background: '#eef2ff' }} />
                <i style={{ height: 6, background: '#eceef2' }} />
                <i style={{ height: 6, background: '#eceef2' }} />
              </div>
              <div className="m" style={{ background: '#ffffff' }}>
                <i style={{ height: 26, background: '#f5f6f8' }} />
                <i style={{ height: 26, background: '#f5f6f8' }} />
                <i style={{ height: 26, background: '#f5f6f8' }} />
                <i style={{ height: 26, background: '#f5f6f8' }} />
              </div>
            </div>
            <b>白天白色</b>
            <span>通透清爽 · 默认</span>
          </button>

          <button
            type="button"
            className="topt"
            data-role="theme-dark"
            data-on={props.theme === 'dark'}
            onClick={() => props.onTheme('dark')}
          >
            <div className="pv">
              <div className="s" style={{ background: '#0e0f12', borderRight: '1px solid #23262d' }}>
                <i style={{ height: 8, background: '#2e323a' }} />
                <i style={{ height: 6, background: 'rgba(91,132,255,.25)' }} />
                <i style={{ height: 6, background: '#23262d' }} />
                <i style={{ height: 6, background: '#23262d' }} />
              </div>
              <div className="m" style={{ background: '#121317' }}>
                <i style={{ height: 26, background: '#1b1d23' }} />
                <i style={{ height: 26, background: '#1b1d23' }} />
                <i style={{ height: 26, background: '#1b1d23' }} />
                <i style={{ height: 26, background: '#1b1d23' }} />
              </div>
            </div>
            <b>影院暗黑</b>
            <span>深邃沉浸 · 夜间</span>
          </button>
        </div>
      </div>

      {/*
        **本地视频入口**（从顶栏移下来的）。
        顶栏要保持纯粹 —— 日常路径是拖放文件进窗口，需要主动选时才来这里。
      */}
      {props.onOpenLocal ? (
        <>
          <div className="set-title">本地播放</div>
          <div className="set-card">
            <div className="set-row">
              <div className="lbl">
                <b>本地视频播放</b>
                <span>也支持直接将视频文件拖入窗口</span>
              </div>
              <button className="btn" onClick={() => props.onOpenLocal?.()}>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none"
                  stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2ZM14 2v6h6M10 11.5l4.5 2.5-4.5 2.5v-5Z" />
                </svg>
                选择视频文件…
              </button>
            </div>
          </div>
        </>
      ) : null}

      {/* ---------------- 启动默认首页 ---------------- */}
      <div className="set-title">启动默认首页</div>
      <div className="set-card">
        <div className="set-row" style={{ gap: 10, flexWrap: 'wrap' }}>
          <div className="lbl">
            <b>打开软件后先看哪一页</b>
            <span>下次启动时直接进这一页；播放中不会被自动跳走</span>
          </div>
          <div className="seg">
            {HOME_OPTIONS.map((o) => (
              <button
                key={o.key}
                type="button"
                data-role="home-option"
                data-home={o.key}
                data-on={props.home === o.key}
                title={o.hint}
                onClick={() => props.onHome(o.key)}
              >{o.label}</button>
            ))}
          </div>
        </div>
      </div>

      {/* ---------------- 夸克滚动缓存与清理 ---------------- */}
      <div className="set-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        夸克滚动缓存与清理
        {autoSaved ? <span style={{ fontSize: 11.5, color: 'var(--accent)', fontWeight: 500 }}>{autoSaved}</span> : null}
      </div>
      <div className="set-card">
        {/* 默认画质策略（v5.1.0） */}
        <div className="set-row">
          <div className="lbl">
            <b>夸克默认播放画质</b>
            <span>默认走夸克官方 4K 流畅流（低网速秒开、拖动零卡顿）；播放时随时可一键切原画</span>
          </div>
          <div className="seg">
            <button
              type="button"
              data-on={!(cfg?.preferOriginal === true)}
              disabled={!!busy}
              onClick={() => void applyCfg({ preferOriginal: false })}
            >官方 4K 流畅流</button>
            <button
              type="button"
              data-on={cfg?.preferOriginal === true}
              disabled={!!busy}
              onClick={() => void applyCfg({ preferOriginal: true })}
            >原画（会员直链）</button>
          </div>
        </div>

        {/* 缓存目录 */}
        <div className="set-row">
          <div className="lbl">
            <b>本地缓存目录</b>
            <span className="mono" style={{ wordBreak: 'break-all' }}>{cfg?.dir ?? '读取中…'}</span>
          </div>
          <div style={{ display: 'flex', gap: 8, flex: 'none', alignItems: 'center' }}>
            <input
              className="input"
              style={{ width: 230 }}
              value={dirDraft}
              onChange={(e) => setDirDraft(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') void applyDir(); }}
              placeholder="D:\星幕缓存"
            />
            <button className="btn" disabled={!!busy || dirDraft.trim() === (cfg?.dir ?? '')}
              onClick={() => void applyDir()}>
              更改目录
            </button>
          </div>
        </div>

        {/* 上限 */}
        <div className="set-row" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div className="lbl">
              <b>滚动缓存上限</b>
              <span>默认 1.5 GB；首尾各 8MB 索引永远保留，只淘汰播放位置之前的旧块</span>
            </div>
            <span style={{ fontSize: 15, fontWeight: 700, color: 'var(--accent)', whiteSpace: 'nowrap' }}>
              {capMb ? (capMb >= 1024 ? `${(capMb / 1024).toFixed(1)} GB` : `${capMb} MB`) : '—'}
            </span>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {CAP_STEPS.map((mb) => {
              const active = capMb === mb;
              return (
                <button
                  key={mb}
                  className={active ? 'btn btn-sm btn-primary' : 'btn btn-sm'}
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
        <div className="set-row">
          <div className="lbl">
            <b>退播 60 秒自动清理云端 /星幕缓存/</b>
            <span>仅清理本软件转存的白名单临时文件，绝不碰你网盘里原有的文件</span>
          </div>
          <button
            type="button"
            className="toggle"
            data-on={!!cfg?.autoCleanCloud}
            disabled={!cfg || !!busy}
            aria-label="自动清理云端缓存"
            onClick={() => void applyCfg({ autoCleanCloud: !(cfg?.autoCleanCloud ?? true) })}
          />
        </div>

        {/* 占用 + 清理 */}
        <div className="set-row">
          <div className="cache-stat">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d="M22 12H2M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" />
            </svg>
            <span>
              当前占用 {stats ? fmtBytes(stats.totalBytes) : '—'}
              {stats ? ` / ${fmtBytes(stats.maxBytes)}` : ''}
              {stats && stats.chunks > 0 ? ` · ${stats.chunks} 块（锁定 ${stats.pinnedChunks}）` : ''}
              {stats && stats.inflight > 0 ? ` · 上游连接 ${stats.inflight}` : ''}
            </span>
          </div>
          <div style={{ flex: 1 }} />
          <button className="btn btn-sm" disabled={!!busy} onClick={() => void cleanLocalNow()}>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none"
              stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
            </svg>
            立即清理本地
          </button>
          <button className="btn btn-sm" disabled={!!busy} onClick={() => void cleanCloudNow()}>
            立即清理云端
          </button>
        </div>
        {busy ? <div className="set-row" style={{ fontSize: 12, color: 'var(--text-3)' }}>{busy}</div> : null}
      </div>

      {/* ---------------- 关于 ---------------- */}
      <div className="set-title">关于</div>
      <div className="set-card">
        <div className="about">
          <div className="logo" style={{ width: 56, height: 56, borderRadius: 16 }}>
            <svg viewBox="0 0 24 24" style={{ width: 28, height: 28 }}>
              <path d="M12 1.5c.9 6 4.5 9.6 10.5 10.5-6 .9-9.6 4.5-10.5 10.5C11.1 16.5 7.5 12.9 1.5 12 7.5 11.1 11.1 7.5 12 1.5Z" />
            </svg>
          </div>
          <div style={{ flex: 1 }}>
            <h4 style={{ fontSize: 17, fontWeight: 700, margin: 0, color: 'var(--text)' }}>星幕影院 V3</h4>
            <p style={{ fontSize: 12.5, color: 'var(--text-3)', margin: '2px 0 0', display: 'flex', alignItems: 'center', gap: 8 }}>
              v{info?.version ?? '—'} · Electron {info?.electron ?? '—'} + mpv + Win32 FFI
            </p>
            <p style={{ fontSize: 12, color: 'var(--text-3)', margin: '4px 0 0', display: 'flex', alignItems: 'center', gap: 8 }}>
              <span className="ok-dot" style={{ width: 7, height: 7, borderRadius: '50%', background: 'var(--ok)', display: 'inline-block' }} />
              {info?.platform ?? '—'} · 播放内核 {mpvOk === null ? '检测中…' : mpvOk ? 'mpv 就绪' : 'mpv 未找到'}
            </p>
          </div>
        </div>

        {/*
          ---------------- 更新（v3.5.0）----------------
          状态机七个相位全部有对应界面，不出现"卡在某个状态没反馈"：
           idle / checking / uptodate / available / downloading / downloaded / error
        */}
        <div className="upd" data-role="updater">
          <div className="upd-row">
            <div style={{ flex: 1, minWidth: 0 }}>
              <div className="upd-head">
                {updTitle(upd)}
              </div>
              <div className="upd-sub">{updSub(upd, info?.version)}</div>
            </div>
            {upd.phase === 'downloading' ? (
              <button className="btn btn-ghost" type="button" onClick={() => { void onCancelDownload(); }}>
                取消
              </button>
            ) : upd.phase === 'downloaded' ? (
              <button className="btn btn-primary" type="button" disabled={updBusy === 'install'} onClick={() => { void onInstall(); }}>
                {updBusy === 'install' ? '正在启动…' : '立即重启并安装'}
              </button>
            ) : upd.phase === 'available' ? (
              /** 远端只发了便携包时没有可自动安装的安装包，直接引导到发布页 */
              upd.manualOnly ? (
                <button className="btn btn-primary" type="button" onClick={() => { void openManual(); }}>
                  到发布页下载
                </button>
              ) : (
                <button className="btn btn-primary" type="button" disabled={updBusy === 'download'} onClick={() => { void onDownload(); }}>
                  立即下载更新
                </button>
              )
            ) : (
              <button
                className="btn btn-ghost"
                type="button"
                disabled={upd.phase === 'checking' || updBusy === 'check'}
                onClick={() => { void onCheck(); }}
              >
                {upd.phase === 'checking' || updBusy === 'check' ? '检查中…' : '检查更新'}
              </button>
            )}
          </div>

          {/* 下载进度条（只在下载中/下载完成时出现） */}
          {(upd.phase === 'downloading' || upd.phase === 'downloaded') && upd.percent >= 0 ? (
            <div className="upd-bar" data-role="updater-progress">
              <i style={{ width: `${Math.max(2, Math.min(100, upd.percent))}%` }} />
            </div>
          ) : null}

          {/* 更新要点摘要（有新版本时） */}
          {upd.phase === 'available' && upd.releaseNotes ? (
            <div className="upd-notes" data-role="updater-notes">{summarize(upd.releaseNotes)}</div>
          ) : null}

          {/* 手动下载兜底（网络受限 / 下载老是失败） */}
          {upd.phase === 'available' || upd.phase === 'error' || upd.phase === 'downloaded' ? (
            <button
              className="upd-link"
              type="button"
              onClick={() => { void openManual(); }}
            >
              打不开？在浏览器中手动下载
            </button>
          ) : null}
        </div>
      </div>
      </div>
    </div>
  );
}

/* ---------------- 更新卡片的小工具 ---------------- */

function updTitle(u: UpdateState): string {
  switch (u.phase) {
    case 'checking': return '正在检查更新…';
    case 'uptodate': return '已是最新版本';
    case 'available': return `发现新版本 v${u.latestVersion}`;
    case 'downloading': return `正在下载 v${u.latestVersion}`;
    case 'downloaded': return `v${u.latestVersion} 已就绪`;
    case 'error': {
      const m = u.message || '';
      if (/校验|损坏/.test(m)) return '安装包校验失败';
      if (/安装|启动/.test(m)) return '安装启动失败';
      if (/下载/.test(m)) return '下载失败';
      return '更新检查失败';
    }
    default: return '检查更新';
  }
}

function updSub(u: UpdateState, cur: string | undefined): string {
  const now = `当前 v${cur ?? u.currentVersion ?? '—'}`;
  switch (u.phase) {
    case 'checking': return now;
    case 'uptodate':
      return u.lastCheckedAt > 0 ? `${now} · 刚刚检查过` : now;
    case 'available': {
      const size = u.assetSize > 0 ? ` · 安装包 ${fmtBytes(u.assetSize)}` : '';
      const when = u.publishedAt ? ` · 发布于 ${u.publishedAt.slice(0, 10)}` : '';
      return `${now} → v${u.latestVersion}${size}${when}`;
    }
    case 'downloading': {
      const pct = u.percent >= 0 ? `${u.percent}%` : '';
      const done = `${fmtBytes(u.downloadedBytes)} / ${u.totalBytes > 0 ? fmtBytes(u.totalBytes) : '…'}`;
      const spd = u.bytesPerSec > 0 ? ` · ${fmtBytes(u.bytesPerSec)}/s` : '';
      return `${pct} ${done}${spd}`.trim();
    }
    case 'downloaded':
      return `${now} → v${u.latestVersion} · 校验通过，可以安装`;
    case 'error':
      return u.message || '网络异常，稍后再试';
    default:
      return now;
  }
}

/** 更新日志只取前 3 条有意义的行，避免把整篇 release note 塞进小卡片 */
function summarize(notes: string): string {
  const lines = notes.split(/\r?\n/)
    .map((x) => x.trim())
    .filter((x) => x && !x.startsWith('#') && !/^[-=]{3,}$/.test(x))
    .slice(0, 3)
    .map((x) => x.replace(/^[-*]\s*/, ''));
  return lines.join('\n');
}

function fmtBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${u[i]}`;
}
