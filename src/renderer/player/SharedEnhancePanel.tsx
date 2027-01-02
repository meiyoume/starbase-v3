/**
 * **补帧面板**（窗口右侧抽屉与全屏 HUD 共用的单一真源）。
 *
 * v4.6.7 起产品只保留**纯 CPU 多核补帧**（VapourSynth + MVTools）：
 * 面板只有四样东西 —— 当前帧率状态、补帧档位、帧率浮标开关、恢复默认。
 * GPU 硬件信息卡、引擎切换、锐化/超分/去色带、色彩风格、HDR 映射、
 * 按住对比原画全部移除。
 */
import { memo, useCallback, useEffect, useRef, useState, type JSX } from 'react';
import type { FxSettings, SmoothMotionMode } from '../../shared/types';
import type { FxFpsInfo } from '../../shared/ipc-contract';
import { SMOOTH_MOTION_HINTS, SMOOTH_MOTION_LABELS } from '../../shared/fx-settings';
import type { FxPanelBridge } from './player-bridge';

export interface SharedEnhancePanelProps {
  readonly variant: 'drawer' | 'hud';
  readonly api: FxPanelBridge;
  readonly active?: boolean;
  readonly onToast?: (text: string, kind?: 'info' | 'error') => void;
  readonly onClose?: () => void;
  readonly onFxChange?: (s: FxSettings) => void;
}

const CINEMA = {
  ink: '#eef2f8',
  inkSoft: '#9aa4b5',
  inkMute: '#7d8798',
  line: 'rgba(255,255,255,.08)',
  pillOff: 'rgba(255,255,255,.08)',
  pillLine: 'rgba(255,255,255,.12)',
  pillOn: '#3b6cf6',
  pillOnHud: '#5b9cff',
  accent: '#5b9cff',
  fpsBg: 'rgba(255,255,255,.06)',
} as const;

const SMOOTH_ORDER: readonly SmoothMotionMode[] = ['off', 'cinema2x', 'fps60', 'adaptive'];

function Pill(p: {
  on: boolean;
  onClick: () => void;
  children: string;
  title?: string;
  k?: string;
  hud?: boolean;
}): JSX.Element {
  const onColor = p.hud ? CINEMA.pillOnHud : CINEMA.pillOn;
  return (
    <button
      data-role="fx-opt"
      data-k={p.k}
      data-on={p.on ? 'true' : 'false'}
      style={{
        borderRadius: p.hud ? 7 : 8,
        padding: p.hud ? '3px 8px' : '4px 8px',
        fontSize: p.hud ? 11 : 11.5,
        fontWeight: 500,
        cursor: 'pointer',
        background: p.on ? onColor : CINEMA.pillOff,
        color: p.on ? '#fff' : (p.hud ? 'rgba(255,255,255,.82)' : CINEMA.inkSoft),
        border: '1px solid ' + (p.on ? onColor : CINEMA.pillLine),
        transition: 'background-color 120ms, border-color 120ms, color 120ms',
      }}
      title={p.title}
      onClick={p.onClick}
    >{p.children}</button>
  );
}

function Row(p: {
  title: string;
  hint?: string;
  hud?: boolean;
  children: JSX.Element | JSX.Element[];
}): JSX.Element {
  return (
    <div
      style={{
        display: 'flex',
        alignItems: p.hud ? 'center' : 'flex-start',
        justifyContent: 'space-between',
        gap: p.hud ? 8 : 12,
        padding: p.hud ? '4px 0' : '8px 0',
        minHeight: p.hud ? undefined : 46,
      }}
    >
      <div style={{ minWidth: 0, flex: 1 }}>
        <div style={{ fontSize: p.hud ? 12 : 12.5, fontWeight: p.hud ? 400 : 500, color: CINEMA.ink }}>{p.title}</div>
        {p.hint ? (
          <div
            style={{
              marginTop: 2,
              fontSize: p.hud ? 10.5 : 11,
              lineHeight: 1.45,
              color: p.hud ? 'rgba(255,255,255,.6)' : CINEMA.inkMute,
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
              maxHeight: 32,
              overflow: 'hidden',
            }}
            title={p.hint}
          >{p.hint}</div>
        ) : null}
      </div>
      <div style={{ display: 'flex', flexShrink: 0, flexWrap: 'wrap', alignItems: 'center', justifyContent: 'flex-end', gap: 4 }}>
        {p.children}
      </div>
    </div>
  );
}

export const SharedEnhancePanel = memo(function SharedEnhancePanel(props: SharedEnhancePanelProps): JSX.Element {
  const isHud = props.variant === 'hud';
  const active = props.active !== false;
  const { api, onToast, onFxChange } = props;

  const [fx, setFx] = useState<FxSettings | null>(null);
  const [fps, setFps] = useState<FxFpsInfo | null>(null);
  const [busy, setBusy] = useState('');
  const [fxError, setFxError] = useState('');

  const optimisticUntil = useRef(0);
  const inflightFxRef = useRef(0);

  const refreshFps = useCallback(async (): Promise<void> => {
    try {
      setFps(await api.fxFps());
    } catch { /* 没在播 */ }
  }, [api]);

  /** 静态信息 + 权威事件订阅 */
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const s = await api.fxGet();
        if (alive && Date.now() > optimisticUntil.current) {
          setFx(s);
          onFxChange?.(s);
        }
      } catch { /* */ }
    })();
    const off = api.onFx((s) => {
      if (!alive) return;
      /** 仍有更晚的 fxSet 在途时，忽略前一次的异步回声，防止连点 48→60 时 UI 回弹闪烁 */
      if (inflightFxRef.current > 0 && Date.now() < optimisticUntil.current) return;
      optimisticUntil.current = 0;
      setFx(s);
      onFxChange?.(s);
    });
    return () => { alive = false; try { off(); } catch { /* */ } };
  }, [api, onFxChange]);

  /** 仅在可见/展开时 1000ms 轮询实时帧率（隐藏态 0 IPC） */
  useEffect(() => {
    if (!active) return;
    let alive = true;
    const tick = async (): Promise<void> => {
      if (!alive) return;
      await refreshFps();
      if (!alive) return;
      if (isHud && Date.now() > optimisticUntil.current) {
        try {
          const s = await api.fxGet();
          if (alive && s && Date.now() > optimisticUntil.current) {
            setFx(s);
            onFxChange?.(s);
          }
        } catch { /* */ }
      }
    };
    void tick();
    const t = window.setInterval(() => { void refreshFps(); }, 1000);
    return () => { alive = false; window.clearInterval(t); };
  }, [active, api, isHud, onFxChange, refreshFps]);

  const fxRef = useRef<FxSettings | null>(fx);
  fxRef.current = fx;

  /** 0ms 乐观更新 + 异步下发；失败时按后端真实 settings 回滚 UI（使用 fxRef 防 StrictMode 批处理跳过 onFxChange） */
  const apply = useCallback((patch: Partial<FxSettings>, label: string): void => {
    const optimisticNext = fxRef.current ? { ...fxRef.current, ...patch } : null;
    if (optimisticNext) {
      fxRef.current = optimisticNext;
      setFx(optimisticNext);
      onFxChange?.(optimisticNext);
    } else {
      setFx((old) => (old ? { ...old, ...patch } : old));
    }
    optimisticUntil.current = Date.now() + 3000;
    inflightFxRef.current += 1;
    setBusy(label);
    void (async () => {
      try {
        const r = await api.fxSet(patch);
        const bad = r.failed ?? [];
        if (bad.length) {
          const msg = isHud
            ? `有 ${bad.length} 项没生效：${bad.map((f) => f.name).join(' / ')}`
            : `「${label}」部分设置未生效：${bad.map((f) => f.name).join('、')}`;
          setFxError(msg);
          onToast?.(msg, 'error');
          /* 补帧/滤镜失败必须用后端实际生效配置回滚 UI，不能一直亮着“已开启” */
          if (r.settings) {
            optimisticUntil.current = Date.now() - 1;
            setFx(r.settings);
            onFxChange?.(r.settings);
          }
        } else {
          setFxError('');
        }
        void refreshFps();
      } catch (e) {
        console.warn('[fx] fxSet 失败:', e);
        const msg = e instanceof Error ? e.message : String(e);
        setFxError(isHud ? `设置没送出去：${msg}` : msg);
        onToast?.(msg, 'error');
        try {
          const real = await api.fxGet();
          setFx(real);
          onFxChange?.(real);
          optimisticUntil.current = 0;
        } catch { /* */ }
      } finally {
        inflightFxRef.current = Math.max(0, inflightFxRef.current - 1);
        if (inflightFxRef.current === 0) setBusy('');
      }
    })();
  }, [api, isHud, onFxChange, onToast, refreshFps]);

  const reset = useCallback(async (): Promise<void> => {
    optimisticUntil.current = Date.now() + 3000;
    setBusy('恢复默认');
    try {
      const r = await api.fxReset();
      optimisticUntil.current = 0;
      setFx(r.settings);
      onFxChange?.(r.settings);
      setFxError('');
      onToast?.('补帧已恢复默认设置');
      void refreshFps();
    } catch (e) {
      console.warn('[fx] fxReset 失败:', e);
      const msg = e instanceof Error ? e.message : String(e);
      setFxError(`恢复默认失败：${msg}`);
      onToast?.(msg, 'error');
    } finally {
      setBusy('');
    }
  }, [api, onFxChange, onToast, refreshFps]);

  if (!fx) {
    return (
      <div style={{ padding: 14, fontSize: 12, color: CINEMA.inkSoft }}>正在读取补帧设置…</div>
    );
  }

  const srcF = fps?.sourceFps ?? 0;
  const outF = fps?.outputFps ?? 0;
  const realF = fps?.realFps ?? 0;
  const dlt = fps?.deltaFrames ?? 0;
  const drp = fps?.droppedFrames ?? 0;
  const realSmooth = !!fps && fps.smoothMotion && dlt >= 2;
  const warmingUp = fx.smoothMotion !== 'off' && !realSmooth && dlt < 2 && fps?.smoothSkippedByHighFps !== true;

  let statusDot = '#7b848f';
  let statusBorder: string = CINEMA.pillLine;
  let statusLine1 = '';
  if (fps?.downgradeReason) {
    statusDot = '#ffc45e'; statusBorder = 'rgba(255,196,94,.34)';
    statusLine1 = `已保护降级 · ${fps.downgradeReason}`;
  } else if (fps?.smoothSkippedByHighFps) {
    statusDot = '#5b9cff'; statusBorder = 'rgba(91,156,255,.32)';
    statusLine1 = `已是高帧率片源（${srcF.toFixed(1)} fps），无需补帧`;
  } else if (realSmooth) {
    statusDot = '#3ddc84'; statusBorder = 'rgba(61,220,132,.32)';
    statusLine1 = `补帧生效 · ${srcF.toFixed(1)} → ${outF.toFixed(1)} fps (+${Math.round(dlt)}) · 丢帧 ${Math.round(drp)}`;
  } else if (warmingUp) {
    statusDot = '#5b9cff'; statusBorder = 'rgba(91,156,255,.32)';
    statusLine1 = srcF > 0
      ? `正在启动 CPU 补帧（采样中）… · 原片 ${srcF.toFixed(1)} fps`
      : '正在启动 CPU 补帧（采样中）…';
  } else {
    statusDot = '#7b848f'; statusBorder = CINEMA.pillLine;
    statusLine1 = srcF > 0
      ? `未开启 · 原片 ${srcF.toFixed(1)} fps · 丢帧 ${Math.round(drp)}`
      : '未开启 · 起播后显示实时帧率';
  }
  const statusLine2 = realF > 0 && realSmooth
    ? `实时输出 ${realF.toFixed(1)} fps · 补帧走 CPU 多核（无需显卡）`
    : '补帧走 CPU 多核（VapourSynth + MVTools，无需显卡）';

  return (
    <div
      data-role={isHud ? 'hud-enhance-panel' : 'enhance-panel'}
      style={{
        width: '100%',
        maxWidth: '100%',
        boxSizing: 'border-box',
        padding: isHud ? '6px 8px' : 12,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: isHud ? 6 : 4 }}>
        <div style={{ fontSize: isHud ? 12 : 13, fontWeight: 600, color: CINEMA.ink }}>补帧</div>
        {!isHud && props.onClose ? (
          <button className="btn btn-ghost h-6 px-2 text-[11px]" onClick={props.onClose}>关闭</button>
        ) : null}
      </div>

      {/* 状态卡 */}
      <div
        data-role="fx-status"
        style={{
          display: 'flex', alignItems: 'flex-start', gap: isHud ? 7 : 9,
          padding: isHud ? '6px 8px' : '9px 11px',
          borderRadius: isHud ? 8 : 10,
          background: CINEMA.fpsBg,
          border: '1px solid ' + statusBorder,
          marginBottom: isHud ? 4 : 8,
        }}
      >
        <span
          style={{
            width: 7, height: 7, borderRadius: 4, marginTop: 5, flexShrink: 0,
            background: statusDot, boxShadow: `0 0 0 3px ${statusDot}22`,
          }}
        />
        <div style={{ minWidth: 0, flex: 1 }}>
          <div
            style={{
              fontSize: isHud ? 11 : 11.5, lineHeight: 1.45, color: CINEMA.ink,
              whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
            }}
            title={statusLine1}
          >{statusLine1}</div>
          <div
            style={{
              marginTop: 2, fontSize: isHud ? 10 : 10.5, lineHeight: 1.45,
              color: CINEMA.inkMute, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
            }}
            title={statusLine2}
          >{statusLine2}</div>
        </div>
      </div>

      {fxError ? (
        <div
          data-role="fx-error"
          style={{
            marginBottom: isHud ? 4 : 8, padding: '5px 8px', borderRadius: 7,
            fontSize: 10.5, lineHeight: 1.4, color: '#ffb4b4',
            background: 'rgba(255,80,80,.10)', border: '1px solid rgba(255,80,80,.26)',
          }}
        >{fxError}</div>
      ) : null}

      <Row hud={isHud} title="补帧档位" hint={busy || SMOOTH_MOTION_HINTS[fx.smoothMotion]}>
        {SMOOTH_ORDER.map((m) => (
          <Pill
            key={m}
            k={m}
            hud={isHud}
            on={fx.smoothMotion === m}
            onClick={() => apply({ smoothMotion: m }, SMOOTH_MOTION_LABELS[m])}
          >{SMOOTH_MOTION_LABELS[m]}</Pill>
        ))}
      </Row>

      <Row hud={isHud} title="显示实时帧率" hint="画面左上角小角标（原片 → 输出帧率 · 丢帧）">
        <Pill
          k="osd-off"
          hud={isHud}
          on={!fx.fpsOsd}
          onClick={() => apply({ fpsOsd: false }, '关闭帧率浮标')}
        >关</Pill>
        <Pill
          k="osd-on"
          hud={isHud}
          on={fx.fpsOsd}
          onClick={() => apply({ fpsOsd: true }, '开启帧率浮标')}
        >开</Pill>
      </Row>

      <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: isHud ? 2 : 6 }}>
        <button
          data-role="fx-reset"
          className={isHud ? '' : 'btn btn-ghost h-7 px-3 text-[11px]'}
          style={isHud ? {
            fontSize: 11, padding: '3px 9px', borderRadius: 7, cursor: 'pointer',
            background: CINEMA.pillOff, color: 'rgba(255,255,255,.82)',
            border: '1px solid ' + CINEMA.pillLine,
          } : undefined}
          disabled={!!busy}
          onClick={() => { void reset(); }}
        >恢复默认</button>
      </div>
    </div>
  );
});
