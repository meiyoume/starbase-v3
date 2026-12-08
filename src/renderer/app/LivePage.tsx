import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react';
import type {
  AddLiveSourceInput, CctvAccountStatus, LiveChannel, LivePlayMeta, LiveQuality, LiveSourceRecord,
} from '../../shared/ipc-contract';
import { bridge } from './bridge';

export interface LivePageProps {
  /** 起播成功（主进程已真的起播）→ 切到播放页 */
  readonly onPlayed: (meta: LivePlayMeta) => void;
  readonly onToast: (text: string, kind?: 'info' | 'error') => void;
}

/**
 * 电视台直播页。
 *
 * 三块：
 *  ① **央视登录胶囊**：未登录「登录解锁 1080P」，已登录显示账号 + 退出。
 *  ② **源选择器**：自定义源 → 央视 18 台（默认首选）→ 精选卫视，
 *     右侧「+ 添加源」弹窗（贴网址 / 选本地文件 / 管理已添加源）。
 *  ③ **频道格**：按组分块，点一下直接起播（央视走内嵌、卫视/自定义走 mpv）。
 */
export function LivePage(props: LivePageProps): JSX.Element {
  const [cctv, setCctv] = useState<CctvAccountStatus | null>(null);
  const [catalog, setCatalog] = useState<LiveChannel[]>([]);
  const [sources, setSources] = useState<LiveSourceRecord[]>([]);
  const [active, setActive] = useState<LivePlayMeta | null>(null);
  const [busy, setBusy] = useState('');
  const [dialogOpen, setDialogOpen] = useState(false);
  const [srcUrl, setSrcUrl] = useState('');
  const [srcName, setSrcName] = useState('');
  const [qualityOpen, setQualityOpen] = useState(false);
  const pollRef = useRef<number | null>(null);

  const refresh = useCallback(async () => {
    try {
      const b = bridge();
      const [st, cat, src] = await Promise.all([
        b.invoke('cctv:status').catch(() => null),
        b.invoke('live:catalog').catch(() => [] as LiveChannel[]),
        b.invoke('live:sources').catch(() => [] as LiveSourceRecord[]),
      ]);
      if (st) setCctv(st);
      setCatalog(cat);
      setSources(src);
    } catch { /* 主进程没就绪 */ }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);

  /* 播放态轮询（2s）：画质档/真实分辨率/音频状态都在变化 */
  useEffect(() => {
    const tick = async (): Promise<void> => {
      try {
        const m = await bridge().invoke('live:playMeta');
        setActive(m);
      } catch { /* */ }
    };
    void tick();
    pollRef.current = window.setInterval(() => { void tick(); }, 2000);
    return () => {
      if (pollRef.current !== null) window.clearInterval(pollRef.current);
      pollRef.current = null;
    };
  }, []);

  /* ---------------- 播放 / 切台 ---------------- */

  const play = useCallback(async (ch: LiveChannel) => {
    if (!ch.available) { props.onToast('这个频道当前不可用', 'error'); return; }
    setBusy(`正在打开 ${ch.name}…`);
    try {
      const r = await bridge().invoke('live:playChannel', ch.id);
      if (!r.ok) { props.onToast(r.error.message, 'error'); return; }
      setActive(r.data);
      props.onPlayed(r.data);
      props.onToast(r.data.kind === 'cctv'
        ? (r.data.loggedIn ? '已登录，正在升到最高清…' : '正在起播（登录央视可解锁 1080P）')
        : `正在播放 ${ch.name}`);
    } catch (e) {
      props.onToast(e instanceof Error ? e.message : String(e), 'error');
    } finally {
      setBusy('');
    }
  }, [props]);

  const step = useCallback(async (delta: number) => {
    setBusy('正在切台…');
    try {
      const r = await bridge().invoke('live:stepChannel', delta);
      if (!r.ok) { props.onToast(r.error.message, 'error'); return; }
      setActive(r.data);
      props.onPlayed(r.data);
    } catch (e) {
      props.onToast(e instanceof Error ? e.message : String(e), 'error');
    } finally {
      setBusy('');
    }
  }, [props]);

  /* ---------------- 央视登录 ---------------- */

  const doLogin = useCallback(async () => {
    setBusy('正在打开央视登录窗口…（登录成功后会自动关闭）');
    try {
      const r = await bridge().invoke('cctv:login');
      if (!r.ok) { props.onToast(r.error.message, 'error'); return; }
      setCctv(r.data);
      props.onToast(`已登录央视：${r.data.nickname || '已登录'}，正在刷新并升到最高清`);
      // 登录后 Service 会重载当前频道；这里刷新一次状态即可
      const m = await bridge().invoke('live:playMeta');
      setActive(m);
      void refresh();
    } catch (e) {
      props.onToast(e instanceof Error ? e.message : String(e), 'error');
    } finally {
      setBusy('');
    }
  }, [props, refresh]);

  const doLogout = useCallback(async () => {
    setBusy('正在退出央视登录…');
    try {
      await bridge().invoke('cctv:logout');
      const st = await bridge().invoke('cctv:status');
      setCctv(st);
      props.onToast('已退出央视登录');
    } finally {
      setBusy('');
    }
  }, [props]);

  /* ---------------- 自定义源 ---------------- */

  const addUrl = useCallback(async () => {
    const url = srcUrl.trim();
    if (!url) return;
    setBusy('正在拉取并解析这个源…');
    try {
      const input: AddLiveSourceInput = { url, ...(srcName.trim() ? { name: srcName.trim() } : {}) };
      const r = await bridge().invoke('live:addSource', input);
      if (!r.ok) { props.onToast(r.error.message, 'error'); return; }
      props.onToast(`已添加「${r.data.name}」，共 ${r.data.channelCount} 个频道`);
      setSrcUrl('');
      setSrcName('');
      setDialogOpen(false);
      void refresh();
    } catch (e) {
      props.onToast(e instanceof Error ? e.message : String(e), 'error');
    } finally {
      setBusy('');
    }
  }, [props, refresh, srcName, srcUrl]);

  const addFile = useCallback(async () => {
    try {
      const picked = await bridge().invoke('live:pickSourceFile');
      if (picked.canceled || !picked.path) return;
      setBusy('正在解析本地源文件…');
      const input: AddLiveSourceInput = {
        filePath: picked.path,
        ...(srcName.trim() ? { name: srcName.trim() } : {}),
      };
      const r = await bridge().invoke('live:addSource', input);
      if (!r.ok) { props.onToast(r.error.message, 'error'); return; }
      props.onToast(`已添加「${r.data.name}」，共 ${r.data.channelCount} 个频道`);
      setSrcName('');
      setDialogOpen(false);
      void refresh();
    } catch (e) {
      props.onToast(e instanceof Error ? e.message : String(e), 'error');
    } finally {
      setBusy('');
    }
  }, [props, refresh, srcName]);

  const removeSource = useCallback(async (id: string, name: string) => {
    try {
      const r = await bridge().invoke('live:removeSource', id);
      if (!r.ok) { props.onToast(r.error.message, 'error'); return; }
      props.onToast(`已移除「${name}」`);
      void refresh();
    } catch (e) {
      props.onToast(e instanceof Error ? e.message : String(e), 'error');
    }
  }, [props, refresh]);

  /* ---------------- 画质 ---------------- */

  const setQuality = useCallback(async (q: LiveQuality) => {
    if (q.requiresLogin && !active?.loggedIn) {
      // 需要登录 → 直接唤起登录（这是产品要求的"点它就登录"）
      setQualityOpen(false);
      await doLogin();
      return;
    }
    setBusy(`正在切到 ${q.label}…`);
    try {
      const r = await bridge().invoke('cctv:setQuality', q.id);
      if (!r.ok) { props.onToast(r.error ?? '这一档切不了', 'error'); return; }
      props.onToast(`已切到 ${r.label || q.label}`);
      const m = await bridge().invoke('live:playMeta');
      setActive(m);
    } catch (e) {
      props.onToast(e instanceof Error ? e.message : String(e), 'error');
    } finally {
      setBusy('');
      setQualityOpen(false);
    }
  }, [active, doLogin, props]);

  /* ---------------- 分组渲染 ---------------- */

  const groups = useMemo(() => {
    const order: string[] = [];
    const map = new Map<string, LiveChannel[]>();
    for (const c of catalog) {
      const g = c.group || '其它';
      if (!map.has(g)) { map.set(g, []); order.push(g); }
      map.get(g)!.push(c);
    }
    return order.map((g) => ({ name: g, items: map.get(g) ?? [] }));
  }, [catalog]);

  const cctvCount = catalog.filter((c) => c.kind === 'cctv').length;
  const curQuality = active?.qualities.find((q) => q.id === active.qualityId)
    ?? active?.qualities.find((q) => q.selected);

  /* ---------------- 渲染 ---------------- */

  return (
    <div className="flex h-full flex-col gap-3 overflow-auto p-5">
      {/* ① 央视登录胶囊 + 当前频道状态 */}
      <div className="card flex flex-wrap items-center gap-3 p-4">
        <div className="grid h-9 w-9 shrink-0 place-items-center rounded-full text-[13px] font-bold text-white"
          style={{ background: cctv?.loggedIn ? '#0a7d4f' : 'var(--brand)' }}>
          {cctv?.loggedIn ? '央' : '锁'}
        </div>
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-[13.5px] font-semibold">
            {cctv?.loggedIn ? `央视已登录（${cctv.nickname || '已登录'}）` : '未登录央视'}
            {cctv?.loggedIn ? (
              <span className="rounded px-1.5 py-0.5 text-[11px]"
                style={{ background: '#e8f7ef', color: '#0a7d4f' }}>1080P / 蓝光已解锁</span>
            ) : null}
          </div>
          <div className="muted mt-0.5 text-[12px]">
            {cctv?.loggedIn
              ? '登录态保存在独立分区里，重启软件仍然有效。'
              : '登录央视官方账号后，央视频道会自动升到 1080P / 蓝光（免登录最高只有超清）。'}
          </div>
        </div>
        <div className="flex-1" />
        {cctv?.loggedIn ? (
          <button className="btn h-8 px-3 text-[12px]" onClick={() => void doLogout()}>退出登录</button>
        ) : (
          <button className="btn btn-primary h-8 px-3 text-[12px]" disabled={!!busy} onClick={() => void doLogin()}>
            登录解锁 1080P
          </button>
        )}
        <button className="btn h-8 px-3 text-[12px]" onClick={() => void refresh()}>刷新</button>
      </div>

      {/* 当前播放条（只有在播直播时才出现） */}
      {active ? (
        <div className="card flex flex-wrap items-center gap-2 p-3">
          <span className="rounded px-1.5 py-0.5 text-[11px]"
            style={{ background: 'var(--brand-soft, #eef2ff)', color: 'var(--brand, #4f46e5)' }}>
            {active.kind === 'cctv' ? '央视内嵌' : active.kind === 'satellite' ? '精选卫视' : '自定义源'}
          </span>
          <span className="text-[13.5px] font-semibold">{active.channelName}</span>
          <span className="muted text-[11.5px] tabular-nums">
            {active.index + 1}/{active.total}
            {active.videoWidth > 0 ? ` · ${active.videoWidth}×${active.videoHeight}` : ''}
            {curQuality ? ` · ${curQuality.label}` : ''}
            {active.muted ? ' · 已静音' : ''}
          </span>
          <div className="flex-1" />
          <button className="btn h-7 px-2 text-[12px]" onClick={() => void step(-1)}>上一台</button>
          <button className="btn h-7 px-2 text-[12px]" onClick={() => void step(1)}>下一台</button>

          {/* 画质菜单 */}
          {active.kind === 'cctv' ? (
            <div className="relative">
              <button className="btn h-7 px-2 text-[12px]" onClick={() => setQualityOpen((v) => !v)}>
                画质{curQuality ? ` · ${curQuality.label}` : ''}
              </button>
              {qualityOpen ? (
                <div className="card absolute right-0 z-20 mt-1 w-56 p-1"
                  style={{ background: 'var(--surface)' }}>
                  {active.qualities.length === 0 ? (
                    <div className="muted px-2 py-1.5 text-[12px]">播放器还没给出清晰度列表</div>
                  ) : (
                    active.qualities.map((q) => {
                      const locked = q.requiresLogin && !active.loggedIn;
                      const checked = q.id === active.qualityId || q.selected;
                      return (
                        <button
                          key={q.id}
                          className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[12.5px]"
                          style={{ background: checked ? 'var(--brand-soft, #eef2ff)' : 'transparent' }}
                          onClick={() => void setQuality(q)}
                        >
                          <span className="min-w-0 flex-1 truncate">{q.label}</span>
                          {locked ? <span className="shrink-0 text-[11px]" style={{ color: '#ad6800' }}>🔒 登录解锁</span> : null}
                          {checked && !locked ? <span className="shrink-0">✓</span> : null}
                        </button>
                      );
                    })
                  )}
                  {!active.loggedIn ? (
                    <button className="mt-1 w-full rounded px-2 py-1.5 text-left text-[12px]"
                      style={{ background: '#fff7e6', color: '#ad6800' }}
                      onClick={() => { setQualityOpen(false); void doLogin(); }}>
                      登录央视解锁 1080P / 蓝光 →
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {busy ? <div className="muted px-1 text-[12px]">{busy}</div> : null}

      {/* ② 源管理入口 */}
      <div className="card flex items-center gap-2 p-3">
        <div className="text-[13px] font-semibold">频道源</div>
        <span className="muted text-[11.5px]">
          自定义源 {sources.length} 个 · 央视 {cctvCount} 台 · 精选卫视 {catalog.filter((c) => c.kind === 'satellite').length} 条
        </span>
        <div className="flex-1" />
        <button className="btn btn-primary h-8 px-3 text-[12px]" onClick={() => setDialogOpen((v) => !v)}>
          + 添加源
        </button>
      </div>

      {/* 添加源弹窗（内嵌卡片，不用系统对话框） */}
      {dialogOpen ? (
        <div className="card p-4">
          <div className="mb-2 text-[13.5px] font-semibold">添加直播源</div>
          <div className="mb-2 flex gap-2">
            <input
              className="min-w-0 flex-1 rounded-lg border px-3 py-2 text-[12.5px] outline-none"
              style={{ borderColor: 'var(--line)', background: 'var(--bg, #fff)' }}
              placeholder="网络源地址：http(s)://…/iptv.m3u"
              value={srcUrl}
              onChange={(e) => setSrcUrl(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void addUrl(); }}
            />
            <input
              className="w-40 rounded-lg border px-3 py-2 text-[12.5px] outline-none"
              style={{ borderColor: 'var(--line)', background: 'var(--bg, #fff)' }}
              placeholder="显示名（可选）"
              value={srcName}
              onChange={(e) => setSrcName(e.target.value)}
            />
            <button className="btn btn-primary shrink-0" disabled={!!busy || !srcUrl.trim()} onClick={() => void addUrl()}>
              添加网址
            </button>
          </div>
          <div className="mb-3 flex items-center gap-2">
            <button className="btn h-8 px-3 text-[12px]" disabled={!!busy} onClick={() => void addFile()}>
              选择本地文件（.m3u / .m3u8 / .txt）
            </button>
            <span className="muted text-[11.5px]">单文件上限 64MB；支持 #EXTM3U、#EXTVLCOPT 逐台头、同名多线路、#genre# 分组</span>
          </div>
          {sources.length ? (
            <div>
              <div className="muted mb-1 text-[12px]">已添加的源</div>
              {sources.map((s) => (
                <div key={s.id} className="flex items-center gap-2 border-b py-1.5 text-[12.5px] last:border-b-0"
                  style={{ borderColor: 'var(--line)' }}>
                  <span className="shrink-0 rounded px-1.5 py-0.5 text-[10.5px]"
                    style={{ background: 'var(--line)' }}>{s.origin === 'url' ? '网址' : '文件'}</span>
                  <span className="min-w-0 flex-1 truncate" title={s.target}>{s.name}</span>
                  <span className="muted shrink-0 text-[11px]">{s.channelCount} 台</span>
                  {s.error ? <span className="shrink-0 text-[11px]" style={{ color: '#ad6800' }}>{s.error}</span> : null}
                  <button className="btn h-6 shrink-0 px-2 text-[11px]"
                    onClick={() => void removeSource(s.id, s.name)}>移除</button>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* ③ 频道格（按组分块） */}
      <div className="card min-h-0 flex-1 overflow-auto p-4">
        {groups.length === 0 ? (
          <div className="muted grid h-full place-items-center text-[13px]">没有可用的频道</div>
        ) : (
          groups.map((g) => (
            <div key={g.name} className="mb-4">
              <div className="mb-2 flex items-center gap-2">
                <div className="text-[12.5px] font-semibold">{g.name}</div>
                <span className="muted text-[11px]">{g.items.length} 个</span>
              </div>
              <div className="flex flex-wrap gap-2">
                {g.items.map((c) => (
                  <button
                    key={c.id}
                    className="flex w-[140px] shrink-0 items-center gap-2 rounded-lg border px-2.5 py-2 text-left"
                    style={{
                      borderColor: active?.channelId === c.id ? 'var(--brand)' : 'var(--line)',
                      background: active?.channelId === c.id ? 'var(--brand-soft, #eef2ff)' : 'var(--surface)',
                      opacity: c.available ? 1 : 0.45,
                    }}
                    title={c.name}
                    onClick={() => void play(c)}
                  >
                    <span className="grid h-7 w-7 shrink-0 place-items-center rounded-full text-[10.5px] font-bold text-white"
                      style={{ background: c.kind === 'cctv' ? '#c0392b' : c.kind === 'satellite' ? '#2c3e91' : '#5d6d7e' }}>
                      {c.short}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-[12px]">{c.name}</span>
                  </button>
                ))}
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
