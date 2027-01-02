import { memo, useCallback, useEffect, useRef, useState } from 'react';
import type { PanResource, PanSearchResult, PanSourceConfig } from '../../shared/discover';
import { sortPanResources } from '../../shared/discover';
import { formatErrorMessage } from '../../shared/format-error';
import { bridge } from './bridge';

/**
 * **公共夸克搜盘 UI**（v3.1.0）。
 *
 * 三个使用场景共用同一套组件：
 *  ① 发现页顶部搜盘栏（`PanSearchBar`）；
 *  ② 搜盘结果列表（`PanResultList`）—— 独立结果页与抽屉内嵌都用它；
 *  ③ 搜盘源管理弹窗（`PanSourcesDialog`）。
 *
 * 设计约束：
 *  · **不在组件里发任何外网请求**，一切都走 `discover:panSearch` 主进程通道
 *    （离线审计红线：渲染层不允许自己建连）；
 *  · 结果里的「直接播放」直连 `quark:playShare`，与顶栏粘链接开播是同一条链；
 *  · 所有颜色走 CSS 变量（`--accent` / `--surface` …），白天/暗黑自动跟随。
 */

/* ============================================================
   ① 搜盘输入条
   ============================================================ */

export interface PanSearchBarProps {
  readonly value: string;
  readonly onValue: (v: string) => void;
  readonly onSearch: () => void;
  readonly loading: boolean;
  readonly onOpenSources: () => void;
}

export function PanSearchBar(props: PanSearchBarProps): JSX.Element {
  return (
    <div className="app-chrome flex shrink-0 items-center gap-2 px-4 pb-1 pt-2.5" data-role="pan-search-bar">
      <div
        className="search-shell flex min-w-0 flex-1 items-center gap-2 rounded-xl px-3"
        style={{ height: 38, background: 'var(--surface-2)', border: '1px solid var(--line)' }}
      >
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" className="shrink-0"
          style={{ color: 'var(--ink-mute)' }} stroke="currentColor" strokeWidth="2" strokeLinecap="round">
          <circle cx="11" cy="11" r="7" />
          <path d="M20 20l-3.5-3.5" />
        </svg>
        <input
          data-role="pan-search-input"
          className="min-w-0 flex-1 bg-transparent text-[12.5px] outline-none"
          style={{ color: 'var(--ink)' }}
          placeholder="输入片名搜全网夸克片源，回车直接找片…"
          value={props.value}
          onChange={(e) => props.onValue(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') { e.preventDefault(); props.onSearch(); }
            if (e.key === 'Escape') { e.currentTarget.blur(); }
          }}
        />
        {props.value ? (
          <button
            className="shrink-0 rounded-md px-1.5 py-0.5 text-[11px]"
            style={{ color: 'var(--ink-mute)' }}
            onClick={() => props.onValue('')}
            title="清空"
          >
            ✕
          </button>
        ) : null}
      </div>

      <button
        data-role="pan-search-go"
        className="shrink-0 rounded-xl px-3.5 text-[12.5px] font-medium transition-opacity"
        style={{ height: 38, background: 'var(--accent)', color: '#fff', opacity: props.loading ? 0.6 : 1 }}
        disabled={props.loading}
        onClick={props.onSearch}
      >
        {props.loading ? '搜盘中…' : '搜盘'}
      </button>

      <button
        data-role="pan-sources-open"
        className="shrink-0 rounded-xl px-2.5 text-[12px]"
        style={{ height: 38, background: 'var(--surface-2)', color: 'var(--ink-soft)', border: '1px solid var(--line)' }}
        onClick={props.onOpenSources}
        title="搜盘源管理"
      >
        搜盘源
      </button>
    </div>
  );
}

/* ============================================================
   ② 结果列表
   ============================================================ */

export interface PanResultListProps {
  readonly result: PanSearchResult | null;
  readonly loading: boolean;
  readonly error: string;
  /** 点主按钮 → 单集直接播，多集/多文件夹弹出选集目录 */
  readonly onPlay: (item: PanResource) => void;
  /** 点标题或「选集」→ 始终打开选集/文件夹浏览器 */
  readonly onBrowse?: (item: PanResource) => void;
  readonly onToast: (text: string, kind?: 'info' | 'error') => void;
  /** 抽屉内嵌时压缩间距 */
  readonly compact?: boolean;
  readonly onRetry?: () => void;
  /**
   * **点过但没能起播的分享**（`BAD_INPUT` 类：已失效 / 没有视频）。
   *
   * 真机实测：搜盘源索引里有大量已被删除的分享，用户点「直接播放」
   * 只会看到一句提示 —— 不标记的话他会一条条重试同一条死链。
   * 标记后行上直接写「已失效」，并自动降权到列表末尾之外的行为由用户选择。
   */
  readonly deadIds?: readonly string[];
  /**
   * **继续从其他源搜更多**（v4.0.2）。
   * 只有存在"首轮没轮到的启用源"时才显示；点一次按同一套严格串行补搜。
   */
  readonly onSearchMore?: () => void;
  readonly remainingSources?: number;
  readonly searchingMore?: boolean;
}

/** 复制到剪贴板（带提取码，用户粘到别处也能用） */
function copyText(r: PanResource): string {
  return r.password ? `${r.url} 提取码：${r.password}` : r.url;
}

/**
 * **搜盘结果列表**（v4.2.0：`memo`）。
 *
 * 抽屉里可能有几十条结果，父级任何 state 变化（搜索词、loading 文案、
 * 收藏态……）都会整列重算。`memo` 后只有 `result` / `loading` / `error`
 * 或回调引用真的变了才重渲染。
 */
export const PanResultList = memo(function PanResultList(props: PanResultListProps): JSX.Element {
  const { result, loading, error } = props;
  const [copied, setCopied] = useState<string>('');
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => { if (copyTimer.current) clearTimeout(copyTimer.current); }, []);

  const doCopy = useCallback(async (r: PanResource) => {
    try {
      await navigator.clipboard.writeText(copyText(r));
      setCopied(r.shareId);
      if (copyTimer.current) clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopied(''), 1600);
    } catch {
      props.onToast('复制失败：系统剪贴板不可用', 'error');
    }
  }, [props]);

  if (loading && (!result || !result.items.length)) {
    return (
      <div className="flex flex-1 items-center justify-center p-8 text-[12.5px]" style={{ color: 'var(--ink-mute)' }}>
        正在按速度逐源搜索（先出结果先显示）…
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8">
        <div className="text-[13px]" style={{ color: 'var(--ink)' }}>搜盘失败</div>
        <div className="max-w-md text-center text-[12px]" style={{ color: 'var(--ink-mute)' }}>{error}</div>
        {props.onRetry ? (
          <button
            className="rounded-lg px-3 py-1.5 text-[12px]"
            style={{ background: 'var(--surface-2)', color: 'var(--ink)' }}
            onClick={props.onRetry}
          >重试</button>
        ) : null}
      </div>
    );
  }

  if (!result || !result.items.length) {
    /**
     * **限流 / 失败各自给可执行动作**（v3.7.0）。
     *
     * 旧界面 0 条时只有一句"换个片名试试"，限流、超时、真没资源全都长一样 ——
     * 用户不知道该等还是该换词。现在：
     *  · 源站限流 → 明确「X 秒后可重试」+ 禁用重试按钮；
     *  · 有源失败 → 「重试」立即可点（失败不进缓存，点了就真的重新打）；
     *  · 源全部成功但 0 条 → 换词建议。
     */
    const retryMs = result?.retryAfterMs ?? 0;
    const limited = retryMs > 0;
    const anyFail = !!result && result.sources.some((s) => !s.ok);
    /** **超时要单独说清楚**（v4.0.1）：源站此刻慢，不是"这部片没有" */
    const anyTimeout = !!result && result.sources.some((s) => /超时/.test(s.error || ''));
    return (
      /**
       * ⚠ **底部必须留足内边距**（v3.8.2 真机）。
       *
       * 旧实现是 `justify-center p-8`：内容短时居中没问题，但一旦加了
       * 「逐源状态」几行字，容器在抽屉里被 `overflow` 裁掉底部 ——
       * 用户看到的是"提示文字被切一半、重试按钮点不到"。
       *
       * 现在改成 `justify-start` + `pb-6`（24px 底部留白）+ `overflow-y-auto`：
       * 内容短就贴顶，内容多可以滚，按钮永远够得到。
       */
      <div
        className="flex flex-1 flex-col items-center justify-start gap-2 overflow-y-auto p-6 pb-6"
        data-role="pan-empty"
      >
        <div className="text-[13px]" style={{ color: 'var(--ink)' }}>
          {limited ? '搜盘源正在限流'
            : anyTimeout ? '源站响应超时，点击重试'
              : anyFail ? '这次没搜到（有源没响应）'
                : '没搜到可用的夸克资源'}
        </div>
        <div className="text-[12px] text-center" style={{ color: 'var(--ink-mute)' }}>
          {limited
            ? `源站限流，${Math.ceil(retryMs / 1000)} 秒后可重试`
            : anyTimeout
              ? '上游此刻太慢（已按 16 秒上限切断），不会再自动换词浪费配额'
              : anyFail
                ? '超时/故障的结果不会被缓存，现在点重试就会真的重新搜一次'
                : '换个片名试试，或者只留「片名」两个字'}
        </div>
        {result?.usedQuery ? (
          <div className="text-[11.5px]" style={{ color: 'var(--ink-mute)' }}>
            已自动用精简词「{result.usedQuery}」补搜过
          </div>
        ) : null}
        {/*
          **逐源明细**（v3.8.2）：把每个源的真实报错原样摊开 ——
          超时多少毫秒、HTTP 多少、被风控、还是真 0 条。
          旧实现只挤在一行 `源状态：A（超时（12000ms））· B（HTTP 502）`，
          在 320px 抽屉里被折成三行还被裁掉，用户根本看不清是哪个源坏了。
        */}
        {result?.sources?.length ? (
          <div
            data-role="pan-source-detail"
            className="mt-1 w-full max-w-[320px] rounded-lg px-2.5 py-2 text-[11px]"
            style={{ background: 'var(--surface-2)', color: 'var(--ink-mute)' }}
          >
            <div className="mb-1 font-medium" style={{ color: 'var(--ink)' }}>各源状态</div>
            {result.sources.map((s) => (
              <div key={s.id} className="flex items-start justify-between gap-2 py-0.5" data-role="pan-source-row">
                <span className="min-w-0 flex-1" style={{ wordBreak: 'break-word' }}>{s.name}</span>
                <span
                  className="shrink-0 tabular-nums"
                  style={{ color: s.ok ? '#3ddc84' : 'var(--ink-mute)' }}
                >
                  {s.ok ? `${s.count} 条` : (s.error || '失败')}
                </span>
              </div>
            ))}
          </div>
        ) : null}
        {props.onRetry ? (
          <button
            data-role="pan-retry"
            className="mt-1 rounded-lg px-3 py-1.5 text-[12px]"
            style={{
              background: 'var(--surface-2)', color: 'var(--ink)',
              opacity: limited ? 0.55 : 1,
            }}
            disabled={limited}
            onClick={props.onRetry}
          >{limited ? `限流中（${Math.ceil(retryMs / 1000)}s）` : '重试'}</button>
        ) : null}
      </div>
    );
  }

  const gap = props.compact ? 'gap-1.5' : 'gap-2';
  const dead = props.deadIds ?? [];
  /**
   * **渲染前重排**（v3.1.1）：有效/高清/较新优先，已失效沉底。
   *
   * 公共源按发布时间倒序返回，同一批被取消的分享常连着排在最前面
   * （真机实测「伟大的长征」前 5 条有 4 条死链）。不排的话用户每次都从死链开始点。
   */
  const ordered = sortPanResources(result.items, dead, result.query);

  return (
    <div className={`flex flex-col ${gap} ${props.compact ? 'p-0.5' : 'p-3'}`} data-role="pan-result-list">
      {/* v4.0.3：全是模糊命中时如实标注，不假装精确 */}
      {result.weak ? (
        <div
          data-role="pan-weak-hint"
          className="rounded-lg px-2.5 py-1.5 text-[11px]"
          style={{ background: 'var(--surface-2)', color: 'var(--ink-mute)', border: '1px dashed var(--line)' }}
        >
          以下为模糊关联结果，可能非本片
        </div>
      ) : null}
      {ordered.map((it) => {
        const isDead = dead.includes(it.shareId);
        return (
        <div
          key={it.shareId}
          data-share-id={it.shareId}
          data-dead={isDead ? '1' : '0'}
          className="app-chrome flex items-start gap-3 rounded-xl p-2.5"
          style={{
            background: 'var(--surface-2)',
            border: '1px solid var(--line)',
            opacity: isDead ? 0.55 : 1,
          }}
        >
          <div
            className="min-w-0 flex-1 cursor-pointer"
            onClick={() => (props.onBrowse ? props.onBrowse(it) : props.onPlay(it))}
            title="点击查看文件夹与选集"
          >
            <div className="truncate text-[12.5px] font-medium" style={{ color: 'var(--ink)' }} title={it.title}>
              {it.title}
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-1.5">
              {it.badges.map((b) => (
                <span
                  key={b}
                  className="rounded px-1.5 py-0.5 text-[10.5px] font-medium"
                  style={{ background: 'var(--accent-soft)', color: 'var(--accent)', border: '1px solid var(--accent-line)' }}
                >{b}</span>
              ))}
              {it.password ? (
                <span
                  className="rounded px-1.5 py-0.5 text-[10.5px] tabular-nums"
                  style={{ background: 'var(--surface)', color: 'var(--ink-soft)', border: '1px solid var(--line)' }}
                >提取码 {it.password}</span>
              ) : null}
              {isDead ? (
                <span
                  className="rounded px-1.5 py-0.5 text-[10.5px]"
                  style={{ background: 'var(--surface)', color: '#b91c1c', border: '1px solid #fecaca' }}
                >已失效</span>
              ) : null}
              <span className="text-[10.5px]" style={{ color: 'var(--ink-mute)' }}>{it.source}</span>
              {it.publishedAt ? (
                <span className="text-[10.5px] tabular-nums" style={{ color: 'var(--ink-mute)' }}>
                  {it.publishedAt.slice(0, 10)}
                </span>
              ) : null}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {props.onBrowse ? (
              <button
                data-role="pan-browse"
                className="rounded-lg px-2 py-1.5 text-[11.5px]"
                style={{ background: 'var(--surface)', color: 'var(--ink)', border: '1px solid var(--line)' }}
                onClick={() => props.onBrowse?.(it)}
                title="查看分享里的文件夹与全部集数"
              >选集</button>
            ) : null}
            <button
              data-role="pan-copy"
              className="rounded-lg px-2 py-1.5 text-[11.5px]"
              style={{ background: 'var(--surface)', color: 'var(--ink-soft)', border: '1px solid var(--line)' }}
              onClick={() => void doCopy(it)}
            >{copied === it.shareId ? '已复制' : '复制'}</button>
            <button
              data-role="pan-play"
              className="rounded-lg px-2.5 py-1.5 text-[11.5px] font-medium"
              style={{ background: 'var(--accent)', color: '#fff' }}
              onClick={() => props.onPlay(it)}
            >{isDead ? '再试一次' : '打开播放'}</button>
          </div>
        </div>
        );
      })}
      {props.remainingSources && props.remainingSources > 0 ? (
        <div className="flex justify-center pt-1">
          <button
            data-role="pan-search-more"
            className="rounded-lg px-3 py-1.5 text-[11.5px]"
            style={{ background: 'var(--surface)', color: 'var(--ink-soft)', border: '1px solid var(--line)' }}
            disabled={!!props.searchingMore}
            onClick={() => props.onSearchMore?.()}
          >{props.searchingMore
            ? '正在从其他源补搜…'
            : `继续从其他源搜更多（还有 ${props.remainingSources} 个源）`}</button>
        </div>
      ) : null}
    </div>
  );
});

/* ============================================================
   ③ 搜盘源管理弹窗
   ============================================================ */

export interface PanSourcesDialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onToast: (text: string, kind?: 'info' | 'error') => void;
}

export function PanSourcesDialog(props: PanSourcesDialogProps): JSX.Element | null {
  const [list, setList] = useState<readonly PanSourceConfig[]>([]);
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState('');
  const [endpoint, setEndpoint] = useState('https://');

  const onCloseRef = useRef(props.onClose);
  onCloseRef.current = props.onClose;
  const onToastRef = useRef(props.onToast);
  onToastRef.current = props.onToast;

  const reload = useCallback(async () => {
    try { setList(await bridge().invoke('discover:panSources')); }
    catch (e) { onToastRef.current(formatErrorMessage(e), 'error'); }
  }, []);

  useEffect(() => {
    if (props.open) void reload();
  }, [props.open, reload]);

  const persist = useCallback(async (next: readonly PanSourceConfig[], tip: string) => {
    setBusy(true);
    try {
      const r = await bridge().invoke('discover:savePanSources', next);
      if (r.ok) { setList(r.data); onToastRef.current(tip); }
      else onToastRef.current(r.error.message, 'error');
    } catch (e) {
      onToastRef.current(formatErrorMessage(e), 'error');
    } finally { setBusy(false); }
  }, []);

  /** v5.0.1 / v5.2.0：声明模态锁（仅依赖 props.open，彻底杜绝 DiscoverPage 8s 轮播触发重复请求与模态锁抖动） */
  useEffect(() => {
    if (!props.open) return;
    void bridge().invoke('stage:setModalOpen', true).catch(() => { /* */ });
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        onCloseRef.current();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      void bridge().invoke('stage:setModalOpen', false).catch(() => { /* */ });
    };
  }, [props.open]);

  if (!props.open) return null;

  const toggle = (id: string): void => {
    void persist(list.map((s) => (s.id === id ? { ...s, enabled: !s.enabled } : s)),
      '已更新搜盘源开关');
  };

  const remove = (id: string): void => {
    void persist(list.filter((s) => s.id !== id || s.kind === 'builtin'), '已删除该搜盘源');
  };

  const add = (): void => {
    const n = name.trim();
    const e = endpoint.trim();
    if (!n || !e) { props.onToast('名称和接口地址都要填', 'error'); return; }
    if (!/^https?:\/\//i.test(e)) { props.onToast('接口地址必须以 http:// 或 https:// 开头', 'error'); return; }
    const next: PanSourceConfig[] = [
      ...list,
      { id: `custom-${Date.now().toString(36)}`, name: n, endpoint: e, enabled: true, kind: 'custom' },
    ];
    void persist(next, `已添加搜盘源「${n}」`);
    setName('');
    setEndpoint('https://');
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center" style={{ background: 'rgba(0,0,0,0.42)' }}
      onClick={props.onClose}>
      <div
        data-role="pan-sources-dialog"
        className="app-chrome flex max-h-[80%] w-[560px] flex-col overflow-hidden rounded-2xl"
        style={{ background: 'var(--surface)', border: '1px solid var(--line)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex shrink-0 items-center justify-between px-4 py-3" style={{ borderBottom: '1px solid var(--line)' }}>
          <div>
            <div className="text-[13.5px] font-semibold" style={{ color: 'var(--ink)' }}>搜盘源管理</div>
            <div className="mt-0.5 text-[11px]" style={{ color: 'var(--ink-mute)' }}>
              内置源来自实测可用的公共接口；也可以加自己的 PanSou 兼容接口
            </div>
          </div>
          <button className="rounded-md px-2 py-1 text-[12px]" style={{ color: 'var(--ink-soft)' }} onClick={props.onClose}>关闭</button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
          {list.map((s) => (
            <div
              key={s.id}
              data-source-id={s.id}
              data-enabled={s.enabled}
              className="mb-2 flex items-center gap-3 rounded-lg p-2.5"
              style={{ background: 'var(--surface-2)', border: '1px solid var(--line)' }}
            >
              <button
                data-role="source-toggle"
                className="shrink-0 rounded-md px-2 py-1 text-[11px]"
                style={{
                  background: s.enabled ? 'var(--accent-soft)' : 'var(--surface)',
                  color: s.enabled ? 'var(--accent)' : 'var(--ink-mute)',
                  border: '1px solid ' + (s.enabled ? 'var(--accent-line)' : 'var(--line)'),
                }}
                onClick={() => toggle(s.id)}
              >{s.enabled ? '已启用' : '已停用'}</button>
              <div className="min-w-0 flex-1">
                <div className="truncate text-[12.5px]" style={{ color: 'var(--ink)' }}>
                  {s.name}
                  {s.kind === 'builtin' ? (
                    <span className="ml-1.5 text-[10.5px]" style={{ color: 'var(--ink-mute)' }}>内置</span>
                  ) : null}
                </div>
                <div className="truncate text-[10.5px]" style={{ color: 'var(--ink-mute)' }} title={s.endpoint}>{s.endpoint}</div>
              </div>
              {s.kind === 'custom' ? (
                <button
                  className="shrink-0 rounded-md px-2 py-1 text-[11px]"
                  style={{ color: '#e11d48' }}
                  onClick={() => remove(s.id)}
                >删除</button>
              ) : null}
            </div>
          ))}
        </div>

        <div className="shrink-0 px-4 py-3" style={{ borderTop: '1px solid var(--line)' }}>
          <div className="mb-2 text-[11.5px]" style={{ color: 'var(--ink-soft)' }}>新增自定义源（PanSou 兼容，支持 {'{kw}'} 占位）</div>
          <div className="flex gap-2">
            <input
              data-role="new-source-name"
              className="w-28 shrink-0 rounded-lg px-2 text-[12px] outline-none"
              style={{ height: 32, background: 'var(--surface-2)', color: 'var(--ink)', border: '1px solid var(--line)' }}
              placeholder="名称"
              value={name}
              onChange={(e) => setName(e.currentTarget.value)}
            />
            <input
              data-role="new-source-endpoint"
              className="min-w-0 flex-1 rounded-lg px-2 text-[12px] outline-none"
              style={{ height: 32, background: 'var(--surface-2)', color: 'var(--ink)', border: '1px solid var(--line)' }}
              placeholder="https://example.com/api/search?kw={kw}"
              value={endpoint}
              onChange={(e) => setEndpoint(e.currentTarget.value)}
            />
            <button
              data-role="new-source-add"
              className="shrink-0 rounded-lg px-3 text-[12px] font-medium"
              style={{ height: 32, background: 'var(--accent)', color: '#fff', opacity: busy ? 0.6 : 1 }}
              disabled={busy}
              onClick={add}
            >添加</button>
          </div>
          <div className="mt-2 flex justify-end">
            <button
              data-role="sources-reset"
              className="rounded-md px-2 py-1 text-[11px]"
              style={{ color: 'var(--ink-mute)' }}
              disabled={busy}
              onClick={() => void persist([], '已恢复默认搜盘源')}
            >恢复默认</button>
          </div>
        </div>
      </div>
    </div>
  );
}
