import { memo, useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react';
import type {
  AddLiveSourceInput, CctvAccountStatus, LiveChannel, LivePlayMeta, LiveQuality, LiveSourceRecord,
} from '../../shared/ipc-contract';
import type { PlaybackState } from '../../shared/types';
import { bridge } from './bridge';
import { liveMetaFingerprint } from '../store/playback-store';

/** v4.2.7 Keep-Alive：稳定 props 时父级重渲染不牵动本页 */
export const LivePageMemo = memo(LivePage);

export interface LivePageProps {
  /** 舞台 DOM（主进程据此摆 mpv / 内嵌视图） */
  readonly stageRef: React.RefObject<HTMLDivElement>;
  readonly onToast: (text: string, kind?: 'info' | 'error') => void;
  readonly onRequestFullscreen: () => void;
  readonly fullscreen: boolean;
  /** 播放态变化 → 通知 App（用于全屏/HUD 判定） */
  readonly onState: (meta: LivePlayMeta | null) => void;
  readonly liveMeta: LivePlayMeta | null;
  /** 点播状态（仅用于控制条上的播放/暂停图标；直播时通常为 null） */
  readonly playback?: PlaybackState | null;
  /** v4.2.7 Keep-Alive：隐藏页不轮询 playMeta（省掉无谓 IPC） */
  readonly visible?: boolean;
}

/**
 * **待选态快捷频道**（v3.7.1）。id 与 `cctv/channels.ts` 的 `'cctv:' + slug` 对齐。
 *
 * ⚠ 只从**真实清单**里挑（`pickQuickChannels`）：本仓库没有内置「湖南卫视」
 * （精选卫视那两条是公开 HLS 测试流，不是真台），写死一个不存在的 id
 * 只会得到一个永远灰着的假按钮 —— 宁可少一个，也不做点不动的胶囊。
 */
const QUICK_PREFERRED: ReadonlyArray<{ id: string; name: string }> = [
  { id: 'cctv:cctv2', name: 'CCTV-2 财经' },
  { id: 'cctv:cctv6', name: 'CCTV-6 电影' },
  { id: 'cctv:cctv13', name: 'CCTV-13 新闻' },
];

/** 从清单里挑出快捷胶囊：优先偏好列表，不足 4 个时用其它央视台补齐 */
function pickQuickChannels(list: readonly LiveChannel[]): LiveChannel[] {
  const out: LiveChannel[] = [];
  for (const p of QUICK_PREFERRED) {
    const hit = list.find((c) => c.id === p.id);
    if (hit && hit.available) out.push(hit);
  }
  if (out.length >= 4) return out.slice(0, 4);
  for (const c of list) {
    if (out.length >= 4) break;
    if (!c.available || c.kind !== 'cctv') continue;
    if (out.some((o) => o.id === c.id)) continue;
    out.push(c);
  }
  return out;
}

/** 分类（轻量文字 Tab，不做胶囊描边） */
type CatKey = 'all' | 'cctv' | 'satellite' | 'custom';
const CATS: ReadonlyArray<{ key: CatKey; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'cctv', label: '央视' },
  { key: 'satellite', label: '卫视' },
  { key: 'custom', label: '自定义' },
];

/**
 * **电视台直播 · 无缝影院工作台**。
 *
 * 布局（无任何"框套框"）：
 *   ┌──────────────────────────────┬───────────────┐
 *   │ 舞台：紧贴左侧主区，零内边距   │ 频道栏 270px  │
 *   │ （mpv / 内嵌视图精确盖住这块） │ 源 / 搜索 / Tab│
 *   ├──────────────────────────────┤ 频道行         │
 *   │ 56px 无边框渐变控制条         │               │
 *   └──────────────────────────────┴───────────────┘
 *
 * 三条关键行为：
 *  ① 舞台与界面**同底同色**，不用圆角厚边框把它框起来（用户明确要求）；
 *  ② 右侧频道栏可一键折叠，折叠后舞台占满宽度（尺寸变化会触发重报 videoRect）；
 *  ③ 所有控件都是"用户能看见的结果" —— 不做假按钮（未登录时登录入口一定可点）。
 */
export function LivePage(props: LivePageProps): JSX.Element {
  const [cctv, setCctv] = useState<CctvAccountStatus | null>(null);
  const [catalog, setCatalog] = useState<LiveChannel[]>([]);
  const [sources, setSources] = useState<LiveSourceRecord[]>([]);
  const [cat, setCat] = useState<CatKey>('all');
  const [kw, setKw] = useState('');
  const [railOpen, setRailOpen] = useState(true);
  const [busy, setBusy] = useState('');
  const [srcMenuOpen, setSrcMenuOpen] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [srcUrl, setSrcUrl] = useState('');
  const [srcName, setSrcName] = useState('');
  const [qualityOpen, setQualityOpen] = useState(false);
  /**
   * **直播页弹层点外即收**（v4.0.3）。三个下拉（画质 / 源列表 / 添加源）
   * 共用一条 document 捕获监听：点在 `[data-live-menu]` 之外就全收起。
   */
  useEffect(() => {
    if (!qualityOpen && !srcMenuOpen && !addOpen) return;
    const onDown = (e: PointerEvent): void => {
      const t = e.target as HTMLElement | null;
      if (t && t.closest('[data-live-menu]')) return;
      setQualityOpen(false);
      setSrcMenuOpen(false);
      setAddOpen(false);
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [qualityOpen, srcMenuOpen, addOpen]);
  /**
   * **服务端限播状态卡**（v3.2.0）。
   *
   * 真机实锤：CCTV-1 在当前时段确实被央视服务端限制
   * （`限播=由于播出安排变更，暂不支持播放该时段内容`），
   * 且 `video.readyState` 恒为 0 —— 这不是我们的代码问题，也不能"修"。
   * 但绝不能让用户对着黑屏发呆：这里存下受限频道 + 官方原话，
   * 渲染一张清晰的中文状态卡，并给「一键切到下一可播频道」按钮。
   */
  const [restrictedCh, setRestrictedCh] = useState<{ id: string; name: string; text: string } | null>(null);
  const hadRestrictedRef = useRef(false);
  /** Airspace 防遮挡：显示限播卡时藏起原生视图；关闭限播卡后立即重报矩形恢复原生视图防永久黑屏 */
  useEffect(() => {
    if (restrictedCh) {
      hadRestrictedRef.current = true;
      void bridge().invoke('live:hideNow').catch(() => { /* */ });
      return;
    }
    if (hadRestrictedRef.current) {
      hadRestrictedRef.current = false;
      const el = props.stageRef.current;
      if (el && props.visible !== false && props.liveMeta) {
        const r = el.getBoundingClientRect();
        if (r.width > 2 && r.height > 2) {
          void bridge().invoke('stage:setVideoRect', {
            left: r.left, top: r.top, width: r.width, height: r.height,
          } as never).catch(() => { /* */ });
        }
      }
    }
  }, [restrictedCh, props.stageRef, props.visible, props.liveMeta]);
  /**
   * **直播暂停态**（v4.0.4）：`null` = 未知/跟随 mpv，`true/false` = 央视
   * 内嵌 `<video>` 的实时状态。切台时重置成 null，避免上一个台的暂停态
   * 串到新台按钮图标上。
   */
  const [embedPaused, setEmbedPaused] = useState<boolean | null>(null);
  const pollRef = useRef<number | null>(null);
  const visibleRef = useRef<boolean>(props.visible !== false);
  visibleRef.current = props.visible !== false;
  /** 切台/离开直播页竞态令牌：快速连点或切走 Tab 时作废旧请求与限播轮询 */
  const playSeqRef = useRef(0);
  const lastMetaFpRef = useRef('');
  /** 音量滑条乐观值 + 30ms 节流 */
  const [localVol, setLocalVol] = useState<number | null>(null);
  const lastNonZeroVolRef = useRef<number>(70);
  const volTimerRef = useRef<number | null>(null);
  const pendingVolRef = useRef<number | null>(null);

  const active = props.liveMeta;
  const shownVolume = localVol ?? active?.volume ?? 100;
  if (shownVolume > 0) lastNonZeroVolRef.current = shownVolume;

  useEffect(() => {
    if (typeof active?.paused === 'boolean') setEmbedPaused(active.paused);
  }, [active?.paused]);

  useEffect(() => {
    setLocalVol(null);
  }, [active?.volume, active?.channelId]);

  useEffect(() => () => {
    if (volTimerRef.current !== null) window.clearTimeout(volTimerRef.current);
  }, []);

  const pushVolume = useCallback((v: number) => {
    const clamped = Math.max(0, Math.min(100, Math.round(v)));
    setLocalVol(clamped);
    pendingVolRef.current = clamped;
    if (volTimerRef.current !== null) return;
    volTimerRef.current = window.setTimeout(() => {
      volTimerRef.current = null;
      const target = pendingVolRef.current;
      pendingVolRef.current = null;
      if (target !== null) void bridge().invoke('live:setVolume', target).catch(() => { /* */ });
    }, 30);
  }, []);

  /* ---------------- 数据 ---------------- */
  const refresh = useCallback(async () => {
    try {
      const b = bridge();
      const [st, list, src] = await Promise.all([
        b.invoke('cctv:status').catch(() => null),
        b.invoke('live:catalog').catch(() => [] as LiveChannel[]),
        b.invoke('live:sources').catch(() => [] as LiveSourceRecord[]),
      ]);
      if (st) setCctv(st);
      setCatalog(list);
      setSources(src);
    } catch { /* 主进程没就绪 */ }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);

  /**
   * 频道栏开/关如实上报主进程；Keep-Alive 从点播返回直播页时重新同步，
   * 避免单集点播把 `railOpen` 置 false 后回来盖住 340px 频道栏。
   */
  useEffect(() => {
    if (props.visible === false) {
      playSeqRef.current += 1;
      setPendingChannel(null);
      setBusy('');
      setRestrictedCh(null);
      return;
    }
    void bridge().invoke('stage:setRailOpen', railOpen).catch(() => { /* 主进程没就绪 */ });
  }, [railOpen, props.visible]);

  /** v4.6.17：可见态或切台后补报舞台矩形，确保跨端一起看切入直播时 EmbedEngine/mpv 绝不黑屏 */
  useEffect(() => {
    if (props.visible === false) return;
    const pushRect = (): void => {
      const el = props.stageRef.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      if (r.width > 2 && r.height > 2) {
        void bridge().invoke('stage:setVideoRect', {
          left: r.left, top: r.top, width: r.width, height: r.height,
        } as never).catch(() => { /* */ });
      }
    };
    const raf = requestAnimationFrame(pushRect);
    const t1 = window.setTimeout(pushRect, 180);
    const t2 = window.setTimeout(pushRect, 480);
    return () => {
      cancelAnimationFrame(raf);
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, [props.visible, props.liveMeta?.channelId, props.stageRef]);

  /* 播放态轮询（3s 低频 + 隐藏页停轮询 + 指纹去重） */
  useEffect(() => {
    if (props.visible === false) return;
    let alive = true;
    const tick = async (): Promise<void> => {
      if (!alive) return;
      try {
        const m = await bridge().invoke('live:playMeta');
        if (!alive) return;
        const fp = liveMetaFingerprint(m);
        if (fp === lastMetaFpRef.current) return;
        lastMetaFpRef.current = fp;
        props.onState(m);
      } catch { /* */ }
    };
    void tick();
    pollRef.current = window.setInterval(() => { void tick(); }, 3000);
    return () => {
      alive = false;
      if (pollRef.current !== null) window.clearInterval(pollRef.current);
      pollRef.current = null;
    };
    // onState 是父组件给的稳定回调
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.visible]);

  /* ---------------- 播放 / 切台 ---------------- */
  const [pendingChannel, setPendingChannel] = useState<string | null>(null);
  const waitRestrictionRef = useRef<((id: string, ms: number, seq: number) => Promise<{ restricted: boolean; text: string }>) | null>(null);

  const play = useCallback(async (ch: LiveChannel) => {
    if (!ch.available) { props.onToast('这个频道当前不可用', 'error'); return; }
    const seq = ++playSeqRef.current;
    setPendingChannel(ch.id);
    setEmbedPaused(null);
    setRestrictedCh(null);
    setBusy(`正在连接 ${ch.name}…`);
    try {
      const el = props.stageRef.current;
      if (el) {
        const r = el.getBoundingClientRect();
        if (r.width > 2 && r.height > 2) {
          await bridge().invoke('stage:setVideoRect', {
            left: r.left, top: r.top, width: r.width, height: r.height,
          } as never).catch(() => { /* 主进程没就绪 */ });
        }
      }
      if (seq !== playSeqRef.current) return;
      const r = await bridge().invoke('live:playChannel', ch.id);
      if (seq !== playSeqRef.current) return;
      if (!r.ok) {
        props.onToast(`「${ch.name}」打不开：${r.error.message}`, 'error');
        return;
      }
      lastMetaFpRef.current = liveMetaFingerprint(r.data);
      props.onState(r.data);
      props.onToast(r.data.kind === 'cctv'
        ? (r.data.loggedIn ? '已登录，正在升到最高清…' : '正在起播（登录央视可解锁 1080P）')
        : `正在播放 ${r.data.channelName}`);
      if (ch.kind === 'cctv') {
        void (async () => {
          const lim = await (waitRestrictionRef.current?.(ch.id, 9000, seq) ?? Promise.resolve({ restricted: false, text: '' }));
          if (seq !== playSeqRef.current || !visibleRef.current) return;
          if (lim.restricted) {
            setRestrictedCh({ id: ch.id, name: ch.name, text: lim.text });
          } else {
            setRestrictedCh(null);
          }
        })();
      } else {
        setRestrictedCh(null);
      }
    } catch (e) {
      if (seq !== playSeqRef.current) return;
      props.onToast(`「${ch.name}」起播失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    } finally {
      if (seq === playSeqRef.current) {
        setPendingChannel(null);
        setBusy('');
      }
    }
  }, [props]);

  const step = useCallback(async (delta: number) => {
    const seq = ++playSeqRef.current;
    setEmbedPaused(null);
    setRestrictedCh(null);
    setBusy('正在切台…');
    try {
      const r = await bridge().invoke('live:stepChannel', delta);
      if (seq !== playSeqRef.current) return;
      if (!r.ok) { props.onToast(r.error.message, 'error'); return; }
      lastMetaFpRef.current = liveMetaFingerprint(r.data);
      props.onState(r.data);
      if (r.data.kind === 'cctv') {
        void (async () => {
          const lim = await (waitRestrictionRef.current?.(r.data.channelId, 9000, seq) ?? Promise.resolve({ restricted: false, text: '' }));
          if (seq !== playSeqRef.current || !visibleRef.current) return;
          if (lim.restricted) {
            setRestrictedCh({ id: r.data.channelId, name: r.data.channelName, text: lim.text });
          } else {
            setRestrictedCh(null);
          }
        })();
      }
    } catch (e) {
      if (seq !== playSeqRef.current) return;
      props.onToast(e instanceof Error ? e.message : String(e), 'error');
    } finally {
      if (seq === playSeqRef.current) setBusy('');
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
      const m = await bridge().invoke('live:playMeta');
      props.onState(m);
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
      const [st, m] = await Promise.all([
        bridge().invoke('cctv:status'),
        bridge().invoke('live:playMeta').catch(() => null),
      ]);
      setCctv(st);
      lastMetaFpRef.current = liveMetaFingerprint(m);
      props.onState(m);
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
      setSrcUrl(''); setSrcName(''); setAddOpen(false);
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
      setSrcName(''); setAddOpen(false);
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
      props.onState(m);
    } catch (e) {
      props.onToast(e instanceof Error ? e.message : String(e), 'error');
    } finally {
      setBusy('');
      setQualityOpen(false);
    }
  }, [active, doLogin, props]);

  /* ---------------- 过滤后的清单 ---------------- */
  const filtered = useMemo(() => {
    const q = kw.trim().toLowerCase();
    return catalog.filter((c) => {
      if (cat !== 'all' && c.kind !== cat) return false;
      if (!q) return true;
      return c.name.toLowerCase().includes(q) || c.group.toLowerCase().includes(q);
    });
  }, [catalog, cat, kw]);

  const curQuality = active?.qualities.find((q) => q.id === active.qualityId)
    ?? active?.qualities.find((q) => q.selected);

  /* ---------------- 限播判定（进页自动起播已于 v3.7.1 移除） ---------------- */
  /**
   * ⚠ v3.7.1：用户推翻旧需求「进直播页自动放 CCTV-1」，现在**选中频道才播**。
   *
   * 进页自动起播的 `useEffect` 与配套的 `autoStartedRef` / `busyRef` /
   * `catalogRef` / `autoPlayWithFallback` **全部删除** —— 它们唯一的调用方
   * 就是那个 effect。限播链路完整保留：手动点台命中限播 → 如实展示状态卡 →
   * 「一键切到下一可播频道」由状态卡按钮显式触发（走 `play`，不偷偷换台）。
   *
   * 保留这段注释是为了让后来的人知道：**不要**再把自动起播加回来。
   */

  /**
   * 轮询 `live:embedDiag()` 等限播提示出现。
   *
   * 为什么不用固定 sleep：真实官网从 `load` 到渲染出 `#error_msg_player`
   * 的耗时波动很大（实测 0.8s 到 4s+），固定等会让正常台白白多等几秒。
   */
  const waitForRestriction = useCallback(async (
    channelId: string,
    timeoutMs: number,
    seq: number,
  ): Promise<{ restricted: boolean; text: string }> => {
    const deadline = Date.now() + timeoutMs;
    /** 连续两次（约 0.8s）都读到限播才算数：播放器初始化瞬间的错误文本会闪一下 */
    let hits = 0;
    while (Date.now() < deadline) {
      if (seq !== playSeqRef.current || !visibleRef.current) {
        return { restricted: false, text: '' };
      }
      try {
        const d = await bridge().invoke('live:embedDiag');
        if (seq !== playSeqRef.current || !visibleRef.current) {
          return { restricted: false, text: '' };
        }
        if (d && d.restricted) {
          hits++;
          if (hits >= 2) {
            props.onToast(`央视提示：${d.restrictionText || '该频道当前时段限播'}`);
            return { restricted: true, text: d.restrictionText ?? '' };
          }
        } else {
          hits = 0;
          if (d && d.hasVideo && d.currentChannel === channelId) {
            const playing = await bridge().invoke('live:playMeta').catch(() => null);
            if (seq !== playSeqRef.current || !visibleRef.current) {
              return { restricted: false, text: '' };
            }
            if (playing && (playing.videoWidth ?? 0) > 0) return { restricted: false, text: '' };
          }
        }
      } catch { /* 主进程还没就绪 */ }
      await new Promise((r) => setTimeout(r, 400));
    }
    return { restricted: false, text: '' };
  }, [props]);
  /** 给 `play()` 用的间接入口（避免 TDZ） */
  waitRestrictionRef.current = waitForRestriction;

  /**
   * ⚠ **进页自动起播已在 v3.7.1 彻底移除**。
   *
   * 用户原话：「不要再一进直播页就自动放 CCTV-1，选中频道再播放」。
   * 旧实现挂着一个 `useEffect([catalog.length])`，清单一到货就
   * `autoPlayWithFallback(list)` 拉起第一台 —— 进页立刻发起央视请求、
   * 创建 WebContentsView、占满播放引擎，用户只是想看看频道列表也被强塞画面。
   *
   * 现在**点侧栏「直播」必须 0ms 丝滑进入、零卡顿、不触发任何视频流加载**：
   * 舞台显示「请选择右侧频道开始观看」待选引导，只有用户真的点了
   * 右侧频道行或快捷胶囊（`data-role="live-quick"`）才起播。
   *
   * 单测与门禁口径同步改成断言"本文件里没有自动起播 effect"
   * （见 `tests/v370-live-idle-and-panel.test.ts`）。
   */

  /* ---------------- 渲染 ---------------- */
  return (
    <div className="live">
      {/* ================= 左：舞台 + 控制条 ================= */}
      <div className="stage-pad live-main">
        {/* 舞台：mpv / 央视内嵌视图会精确盖住这块 */}
        <div className="stage-frame relative min-h-0 flex-1">
          {/*
            ⚠ `id="liveVideoStage"` 是**主进程摆内嵌视图的唯一依据**。
            它的 `getBoundingClientRect()` 就是允许播放的矩形（DIP）：
            已经天然扣掉了左导航 68px、顶栏 48px（不在本 `<section>` 内），
            以及右侧频道栏（本元素的父级 flex 已把 rail 挤出去）和底部控制条（sibling）。
            主进程还会再按 `clampEmbedRect` 做一次硬校验，双保险。

            ⚠ 它的定位靠 Tailwind 的 `.absolute .inset-0`。
            **`.stage-surface` 里绝不能写 `position: relative`** —— 会覆盖掉
            `.absolute`（styles.css 排在 utilities 之后），`inset-0` 随即失效，
            高度塌成 0，整条几何链路就废了（已由单测钉死）。
          */}
          <div
            id="liveVideoStage"
            ref={props.stageRef}
            className="stage-surface absolute inset-0"
            onDoubleClick={() => { void bridge().invoke('stage:toggleFullscreen'); }}
          />

          {/* 空态/连接中：画在原生视图之下，出画面就被盖住 */}
          {!active ? (
            <div
              data-role="live-idle"
              /**
               * **待选态要能点**（v3.7.1）：快捷频道胶囊是真实按钮。
               * 外层原本是 `pointer-events-none`，这里单独放开交互，
               * 其余透明区域仍不拦鼠标（视图起来后不会挡住双击进全屏）。
               */
              className={pendingChannel || busy ? 'pointer-events-none absolute inset-0 grid place-items-center' : 'absolute inset-0 grid place-items-center'}
            >
              <div className="text-center">
                {pendingChannel || busy ? (
                  <>
                    <div className="mb-3 flex items-center justify-center">
                      <span className="stage-spinner" />
                    </div>
                    <div className="mb-1.5 text-[13px] font-medium" style={{ color: 'rgba(255,255,255,.78)' }}>
                      {busy || '正在连接…'}
                    </div>
                    <div className="text-[11.5px]" style={{ color: 'rgba(255,255,255,.42)' }}>
                      正在加载频道页面并准备画面
                    </div>
                  </>
                ) : (
                  /**
                   * **未选台空闲舞台**（v3.7.1）。
                   *
                   * 克制的深色影院引导：精致电视图标 + 一句引导 + 四个快捷频道胶囊。
                   * 用户点胶囊或右侧频道行才起播 —— 进页 0 请求、0 卡顿。
                   */
                  <>
                    <div className="mb-5 flex items-center justify-center">
                      <svg width="56" height="56" viewBox="0 0 24 24" fill="none"
                        stroke="rgba(255,255,255,.34)" strokeWidth="1.15"
                        strokeLinecap="round" strokeLinejoin="round">
                        <rect x="2.5" y="6.5" width="19" height="12.5" rx="2.4" />
                        <path d="M8.5 3.2 12 6.4l3.5-3.2" />
                        <path d="M9.5 12.4l4.6 2.7-4.6 2.7z" fill="rgba(255,255,255,.20)" stroke="none" />
                      </svg>
                    </div>
                    <div className="mb-1.5 text-[14px] font-medium" style={{ color: 'rgba(255,255,255,.80)' }}>
                      请选择右侧频道开始观看
                    </div>
                    <div className="mb-4 text-[11.5px]" style={{ color: 'rgba(255,255,255,.34)' }}>
                      央视 18 台 · 精选卫视 · 自定义源　·　点台后立刻起播
                    </div>
                    <div className="flex flex-wrap items-center justify-center gap-2" data-role="live-quick-list">
                      {pickQuickChannels(catalog).map((qc) => (
                        <button
                          key={qc.id}
                          type="button"
                          data-role="live-quick"
                          data-channel={qc.id}
                          className="rounded-full px-3 py-1.5 text-[12px] font-medium transition-colors"
                          style={{
                            background: 'rgba(255,255,255,.07)',
                            border: '1px solid rgba(255,255,255,.14)',
                            color: 'rgba(255,255,255,.82)',
                            cursor: 'pointer',
                          }}
                          title={`播放 ${qc.name}`}
                          onClick={() => void play(qc)}
                        >{qc.name}</button>
                      ))}
                    </div>
                  </>
                )}
              </div>
            </div>
          ) : null}

          {/*
            **服务端限播状态卡**（v3.2.0）。
            真机实锤 CCTV-1 当前时段被央视限播（`readyState` 恒 0，官方原话
            「由于播出安排变更，暂不支持播放该时段内容」）。这不是代码问题，
            但绝不能让用户对着黑屏——给出清晰中文说明 + 一键切到下一可播频道。
            `pointer-events-auto` 是必须的：外层舞台是 pointer-events:none。
          */}
          {restrictedCh ? (
            <div
              data-role="live-restricted"
              className="absolute inset-0 grid place-items-center"
              style={{ background: 'rgba(12,14,18,.86)', pointerEvents: 'auto' }}
            >
              <div className="w-[min(440px,86%)] rounded-2xl p-5 text-center"
                style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: '0 18px 50px rgba(0,0,0,.45)' }}>
                <div className="mb-2 text-[15px] font-semibold" style={{ color: 'var(--ink)' }}>
                  {restrictedCh.name} 当前不可播
                </div>
                {/* v4.1.0：第一句必须是白话结论，不让用户看术语 */}
                <div className="mb-1 text-[12.5px] leading-relaxed" style={{ color: 'var(--ink-soft)' }}>
                  当前频道需要登录央视账号，或这个时段暂不可播。
                </div>
                {restrictedCh.text ? (
                  <div className="mb-3 rounded-lg px-2.5 py-1.5 text-[11.5px]"
                    style={{ background: 'var(--surface-2)', color: 'var(--ink-mute)' }}>
                    详情：{restrictedCh.text}
                  </div>
                ) : <div className="mb-3" />}
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <button
                    data-role="live-restricted-login"
                    className="shrink-0 whitespace-nowrap rounded-lg px-3 py-1.5 text-[12.5px] font-medium"
                    style={{ background: 'var(--accent)', color: '#fff' }}
                    onClick={() => { setRestrictedCh(null); void doLogin(); }}
                  >立即登录</button>
                  <button
                    data-role="live-restricted-next"
                    className="shrink-0 whitespace-nowrap rounded-lg px-3 py-1.5 text-[12.5px] font-medium"
                    style={{ background: 'var(--surface-2)', color: 'var(--ink)', border: '1px solid var(--line)' }}
                    onClick={() => {
                      const list = catalog.filter((c) => c.available);
                      const idx = list.findIndex((c) => c.id === restrictedCh.id);
                      const next = list[idx + 1] ?? list[0];
                      setRestrictedCh(null);
                      if (next) void play(next);
                    }}
                  >切换下一台</button>
                  <button
                    className="shrink-0 whitespace-nowrap rounded-lg px-3 py-1.5 text-[12.5px]"
                    style={{ background: 'var(--surface-2)', color: 'var(--ink-soft)', border: '1px solid var(--line)' }}
                    onClick={() => setRestrictedCh(null)}
                  >知道了</button>
                </div>
              </div>
            </div>
          ) : null}
        </div>

        {/* 底部控制条（56px）：圆角一体化条，文字与图标提对比度 */}
        <div
          className="app-chrome lctl shrink-0"
          data-role="live-control-bar"
          style={{ height: 'var(--bottombar-h)' }}
        >
          {/* 左组：播放/暂停 + 上下台 */}
          {/*
            v4.0.4：改走 `live:togglePause`（主进程按活跃引擎分派）。
            旧版直接 `mpv:togglePause` —— 央视播的是 WebContentsView 里的真实
            `<video>`，mpv 通道管不到它，点央视时按键完全没反应。
          */}
          <button
            className="btn btn-ghost h-9 w-9 shrink-0 px-0"
            title={embedPaused ? '播放' : '暂停'}
            data-role="live-pause-btn"
            onClick={() => {
              void (async () => {
                const r = await bridge().invoke('live:togglePause').catch(() => null);
                if (typeof r === 'boolean') setEmbedPaused(r);
              })();
            }}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
              {(embedPaused ?? !!props.playback?.paused)
                ? <path d="M8 5l11 7-11 7z" />
                : <path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" />}
            </svg>
          </button>
          <button className="btn btn-ghost h-8 w-8 shrink-0 px-0" title="上一个频道" onClick={() => void step(-1)}>
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none"
              stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
              <path d="M18.5 6.5v11L9.5 12z" />
              <path d="M5.5 6v12" />
            </svg>
          </button>
          <button className="btn btn-ghost h-8 w-8 shrink-0 px-0" title="下一个频道" onClick={() => void step(1)}>
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none"
              stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
              <path d="M5.5 6.5v11L14.5 12z" />
              <path d="M18.5 6v12" />
            </svg>
          </button>

          {/* 竖分割 */}
          <div className="mx-2 h-4 w-px shrink-0" style={{ background: 'var(--line)' }} />

          {/* 直播红点 + 台名 + 真实分辨率 */}
          {/*
            v4.0.4：`min-w-[140px]` + `flex-1` 撑住左组。
            旧版是 `min-w-0` 加一个纯占位弹性 div，右组音量滑条先把宽度
            吃光，台名被压到只剩「C..」。

            实测（684px 窄窗）：左组 140px 里名称只分到 55px（文字需要 79px）。
            两处根因：
              · 右组 `shrink-0` 先占满 391px，左组 `flex-1` 拿不到多余空间；
              · 分辨率徽标和台名挤在同一条 flex，徽标还 `shrink-0` 抢宽度。
            修法：左组 `min-w-[180px]` + `basis-0`（先保住台名），
            右组改 `min-w-0 shrink`（允许被压缩），徽标 `lg:` 才显示。
          */}
          <div className="flex min-w-[180px] flex-1 basis-0 items-center gap-2">
            {active || pendingChannel ? <span className="live-dot shrink-0" /> : null}
            <span
              className="min-w-0 flex-1 truncate text-[13px] font-semibold"
              style={{ color: 'var(--ink)' }}
              title={pendingChannel
                ? `正在连接 ${(catalog.find((c) => c.id === pendingChannel)?.name) ?? '频道'}…`
                : active ? active.channelName : '未选择频道'}
            >
              {pendingChannel
                ? `正在连接 ${(catalog.find((c) => c.id === pendingChannel)?.name) ?? '频道'}…`
                : active ? active.channelName : '未选择频道'}
            </span>
            {active && active.videoWidth > 0 ? (
              <span
                className="hidden shrink-0 rounded-md px-2 py-0.5 text-[11px] font-medium tabular-nums lg:inline-block"
                style={{ background: 'var(--surface-2)', color: 'var(--ink-soft)' }}
              >
                {active.videoWidth}×{active.videoHeight}
              </span>
            ) : null}
          </div>

          {/* 右组：音量、登录胶囊、画质、频道栏、全屏 —— 全部去边框
              v4.0.4：`min-w-0` + 允许收缩，窄窗时让出宽度给台名 */}
          <div className="flex min-w-0 items-center gap-1.5">
            {/* 音量 */}
            <button
              className="btn btn-ghost h-8 w-8 shrink-0 px-0"
              title={shownVolume === 0 ? '恢复音量' : '静音'}
              onClick={() => {
                const next = shownVolume === 0 ? (lastNonZeroVolRef.current || 70) : 0;
                setLocalVol(next);
                void bridge().invoke('live:setVolume', next);
              }}
            >
              {shownVolume === 0 ? (
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none"
                  stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M11 5L6.5 9H3v6h3.5L11 19z" />
                  <path d="M16 9.5l5 5M21 9.5l-5 5" />
                </svg>
              ) : (
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none"
                  stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M11 5L6.5 9H3v6h3.5L11 19z" />
                  <path d="M15.5 8.8a4.5 4.5 0 0 1 0 6.4" />
                </svg>
              )}
            </button>
            <input
              type="range" min={0} max={100} step={1}
              value={shownVolume}
              /* 76px 滑条在 684px 窄窗里太奢侈 —— 中屏以下收起，宽屏才露出滑条 */
              className="hidden w-[76px] shrink-0 accent-[var(--accent)] xl:block"
              aria-label="音量"
              onChange={(e) => pushVolume(Number(e.target.value))}
            />

            {/*
              央视登录胶囊（v4.1.0：**只在频道栏折叠时才出现**）。
              频道栏展开时右侧大横幅（`railOpen ? …` 那段）已经写着
              「登录央视可解锁 1080P」，底栏再塞一个超长胶囊纯属重复，
              还会把台名和分辨率挤烂。
              所有按钮统一 `whitespace-nowrap shrink-0`，杜绝文字折行冲出边框。
            */}
            {active?.kind === 'cctv' && !railOpen ? (
              cctv?.loggedIn ? (
                <button
                  className="flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-3 text-[12px] font-medium transition-colors"
                  style={{
                    background: 'var(--ok-soft)',
                    borderColor: 'color-mix(in srgb, var(--ok) 26%, transparent)',
                    color: 'var(--ok)',
                  }}
                  title="点击退出央视账号"
                  onClick={() => void doLogout()}
                >
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: 'var(--ok)' }} />
                  <span className="max-w-[84px] truncate">已登录 · 1080P</span>
                </button>
              ) : (
                <button
                  className="flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-3 text-[12px] font-medium transition-colors"
                  style={{
                    background: 'var(--accent-soft)',
                    borderColor: 'var(--accent-line)',
                    color: 'var(--accent)',
                  }}
                  disabled={!!busy}
                  title="登录央视解锁 1080P"
                  onClick={() => void doLogin()}
                >
                  {/* 微光星点（设计稿 Sparkles） */}
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none"
                    stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M12 4l1.5 3.8L17.3 9.3l-3.8 1.5L12 14.6l-1.5-3.8L6.7 9.3l3.8-1.5z" />
                  </svg>
                  <span className="hidden md:inline">登录 1080P</span>
                </button>
              )
            ) : null}

            {active?.kind === 'cctv' ? (
              <div className="relative" data-live-menu>
                <button
                  className="btn btn-ghost flex h-8 shrink-0 items-center gap-1 whitespace-nowrap px-2 text-[12px] font-medium"
                  onClick={() => setQualityOpen((v) => !v)}
                >
                  <span className="shrink-0">{curQuality ? curQuality.label : '画质'}</span>
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none"
                    className="shrink-0 opacity-70" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                    <path d="M6 9l6 6 6-6" />
                  </svg>
                </button>
                {qualityOpen ? (
                  <div data-live-menu className="card absolute bottom-full right-0 z-30 mb-2 w-48 p-1.5"
                    style={{ boxShadow: 'var(--shadow-pop)', background: 'var(--bg)' }}>
                    {active.qualities.length === 0 ? (
                      <div className="muted px-2 py-1.5 text-[12px]">播放器还没给出清晰度列表</div>
                    ) : active.qualities.map((q) => {
                      const locked = q.requiresLogin && !active.loggedIn;
                      const checked = q.id === active.qualityId || q.selected;
                      return (
                        <button key={q.id}
                          className="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-[12.5px]"
                          style={{ background: checked ? 'var(--accent-soft)' : 'transparent' }}
                          onClick={() => void setQuality(q)}>
                          <span className="min-w-0 flex-1 truncate font-medium">{q.label}</span>
                          {locked ? <span className="shrink-0 text-[10.5px]" style={{ color: 'var(--warn)' }}>需登录</span> : null}
                          {checked && !locked ? (
                            <svg width="13" height="13" viewBox="0 0 24 24" fill="none"
                              style={{ color: 'var(--accent)' }} stroke="currentColor" strokeWidth="2.4" strokeLinecap="round">
                              <path d="M5 13l4.5 4.5L19 7" />
                            </svg>
                          ) : null}
                        </button>
                      );
                    })}
                    {!active.loggedIn ? (
                      <button className="mt-1 w-full rounded-lg px-2 py-1.5 text-left text-[12px]"
                        style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
                        onClick={() => { setQualityOpen(false); void doLogin(); }}>
                        登录央视解锁 1080P / 蓝光 →
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}

            {/* 折叠/展开频道栏 */}
            <button className="btn btn-ghost h-8 w-8 shrink-0 px-0"
              title={railOpen ? '收起频道列表' : '展开频道列表'}
              onClick={() => setRailOpen((v) => !v)}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none"
                stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                <rect x="3" y="4.5" width="18" height="15" rx="2.5" />
                <path d="M15 4.5v15" />
                {railOpen ? <path d="M17.6 9.6l-2 2.4 2 2.4" /> : <path d="M16.4 9.6l2 2.4-2 2.4" />}
              </svg>
            </button>
            {/* 全屏：克制的图标按钮，不再是刺眼的实心蓝块 */}
            <button className="btn btn-ghost h-8 w-8 shrink-0 px-0" title="全屏" onClick={props.onRequestFullscreen}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none"
                stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />
              </svg>
            </button>
          </div>
        </div>
      </div>

      {/* ================= 右：频道面板 340px（圆角卡） ================= */}
      {railOpen ? (
        <aside
          className="chs"
          data-role="live-channel-rail"
          style={{ width: 'var(--rail-w)' }}
        >
          {/* 央视登录横幅（未登录才显示 —— 设计稿的琥珀色提示条） */}
          {active?.kind === 'cctv' && !active.loggedIn ? (
            <div style={{ padding: '12px 12px 0' }}>
              <div className="cctv-banner">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none"
                  stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M12 3c.6 4.2 3 6.6 7.2 7.2-4.2.6-6.6 3-7.2 7.2-.6-4.2-3-6.6-7.2-7.2C9 9.6 11.4 7.2 12 3Z" />
                </svg>
                <span>登录央视可解锁 <b>1080P / 蓝光</b>，凭证仅保存在本机</span>
                <button className="btn btn-sm" onClick={() => void doLogin()}>登录</button>
              </div>
            </div>
          ) : null}

          {/* 源选择下拉 + 加号（设计稿：h-8 圆角描边白底） */}
          <div className="flex items-center gap-2 px-3 pb-2 pt-3">
            <div className="relative min-w-0 flex-1" data-live-menu>
              <button
                className="flex h-8 w-full items-center gap-1 rounded-lg border pl-3 pr-7 text-left text-[12px] font-medium transition-colors"
                style={{
                  background: 'var(--bg)',
                  borderColor: 'var(--line)',
                  color: 'var(--ink)',
                }}
                onClick={() => setSrcMenuOpen((v) => !v)}
              >
                <span className="min-w-0 truncate">
                  {sources.length ? `${sources.length} 个自定义源` : '精选源 · 央视 + 卫视'}
                </span>
              </button>
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none"
                className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2"
                stroke="var(--ink-mute)" strokeWidth="2" strokeLinecap="round">
                <path d="M6 9l6 6 6-6" />
              </svg>
            </div>
            <button
              data-live-menu
              className="btn h-8 w-8 shrink-0 px-0"
              title="添加自定义直播源 (M3U / TXT)"
              style={{ background: 'var(--bg)', borderColor: 'var(--line)' }}
              onClick={() => setAddOpen((v) => !v)}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none"
                stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                <path d="M12 5v14M5 12h14" />
              </svg>
            </button>
          </div>

          {/* 源列表下拉 */}
          {srcMenuOpen ? (
            <div data-live-menu className="mx-3 mt-1 rounded-xl p-1.5"
              style={{ background: 'var(--surface-2)' }}>
              {sources.length === 0 ? (
                <div className="muted px-2 py-1.5 text-[11.5px]">还没添加自定义源</div>
              ) : sources.map((s) => (
                <div key={s.id} className="flex items-center gap-1.5 rounded-lg px-2 py-1.5">
                  <span className="tag shrink-0">{s.origin === 'url' ? '网址' : '文件'}</span>
                  <span className="min-w-0 flex-1 truncate text-[11.5px]" title={s.target}>{s.name}</span>
                  <span className="muted shrink-0 text-[10.5px]">{s.channelCount} 台</span>
                  <button className="btn btn-ghost h-6 px-1.5 text-[10.5px]"
                    onClick={() => void removeSource(s.id, s.name)}>移除</button>
                </div>
              ))}
            </div>
          ) : null}

          {/* 添加源表单 */}
          {addOpen ? (
            <div data-live-menu className="mx-3 mt-1 rounded-xl p-2.5" style={{ background: 'var(--surface-2)' }}>
              <input
                className="input mb-1.5 h-8 w-full text-[11.5px]"
                placeholder="http(s)://…/iptv.m3u"
                value={srcUrl}
                onChange={(e) => setSrcUrl(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void addUrl(); }}
              />
              <input
                className="input mb-2 h-8 w-full text-[11.5px]"
                placeholder="显示名（可选）"
                value={srcName}
                onChange={(e) => setSrcName(e.target.value)}
              />
              <div className="flex gap-1.5">
                <button className="btn btn-primary h-8 flex-1 text-[11.5px]"
                  disabled={!!busy || !srcUrl.trim()} onClick={() => void addUrl()}>添加网址</button>
                <button className="btn h-8 flex-1 text-[11.5px]" disabled={!!busy}
                  onClick={() => void addFile()}>选本地文件</button>
              </div>
              <div className="muted mt-1.5 text-[10.5px] leading-relaxed">
                支持 .m3u / .m3u8 / .txt，同名多线路、#genre# 分组
              </div>
            </div>
          ) : null}

          {/* 搜索：浅灰圆角框（设计稿：h-8 / 圆角 8px / surface-2 底） */}
          <div className="px-3 pb-2.5">
            <label className="search-flat" style={{ height: 32 }}>
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none"
                stroke="var(--ink-mute)" strokeWidth="1.9" strokeLinecap="round">
                <circle cx="11" cy="11" r="6.5" />
                <path d="M16 16l4.5 4.5" />
              </svg>
              <input
                className="min-w-0 flex-1 bg-transparent text-[12px] outline-none"
                style={{ color: 'var(--ink)' }}
                placeholder="搜台名 / 频道号"
                value={kw}
                onChange={(e) => setKw(e.target.value)}
              />
              {kw ? (
                <button
                  className="grid h-4 w-4 shrink-0 place-items-center rounded-full"
                  style={{ color: 'var(--ink-mute)' }}
                  title="清空"
                  onClick={() => setKw('')}
                >
                  <svg width="9" height="9" viewBox="0 0 24 24" fill="none"
                    stroke="currentColor" strokeWidth="2.6" strokeLinecap="round">
                    <path d="M6 6l12 12M18 6L6 18" />
                  </svg>
                </button>
              ) : null}
            </label>
          </div>

          {/* 分类：4 个轻量切换（设计稿：小圆角胶囊，选中用浅蓝底） */}
          <div
            className="mx-3 mb-2 flex items-center gap-1 border-b pb-2"
            style={{ borderColor: 'var(--line)' }}
          >
            {CATS.map((c) => (
              <button key={c.key} className="tab" data-active={cat === c.key}
                onClick={() => setCat(c.key)}>
                {c.label}
              </button>
            ))}
          </div>

          {/* 频道行（设计稿：h-10 / 圆角 8px / 在播浅蓝底 + 左侧 3px + 声波） */}
          <div className="chs-list">
            {filtered.length === 0 ? (
              <div className="muted grid h-24 place-items-center text-[12px]">没有匹配的频道</div>
            ) : filtered.map((c, i) => {
              const isPlaying = active?.channelId === c.id;
              const isPending = pendingChannel === c.id;
              return (
                <button
                  key={c.id}
                  className="ch-card"
                  data-active={isPlaying || isPending}
                  data-disabled={!c.available}
                  title={c.name}
                  onClick={() => void play(c)}
                >
                  <span className="ch-index">
                    {isPending ? <span className="stage-spinner stage-spinner--sm" /> : i + 1}
                  </span>
                  {/* 中性低饱和圆形徽标（不再是多彩渐变方块） */}
                  <span className="ch-logo">{c.short}</span>
                  {/*
                    **每行只留"序号 + 频道名"**。
                    用户实测：`C1` + `CCTV-1` + `央视` + `CCTV` 四个元素挤在一起，
                    而且"央视/卫视频道"已经在 Tab 里分好组了，行内再重复标两遍纯属噪音。
                    台标（c.short）自己就承担了"哪个台"的识别，不再单独铺一行小字。
                  */}
                  <span
                    className={`min-w-0 flex-1 truncate text-[13px] leading-tight ${
                      isPlaying || isPending ? 'font-semibold' : 'font-normal'
                    }`}
                  >
                    {c.name}
                  </span>
                  {/* 正在播 → 声波；否则什么都不贴 */}
                  {isPlaying ? (
                    <span className="sound-wave shrink-0" aria-label="正在播放">
                      <i /><i /><i />
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        </aside>
      ) : null}
    </div>
  );
}
