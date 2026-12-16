/**
 * **统一画面增强面板**（Phase 4 单一真源：窗口右侧抽屉与全屏 HUD 共用）。
 *
 * 修复与改进：
 *  1. 彻底消除 `EnhancePanel.tsx` 与 `Hud.tsx` 之间 ~530 行的双份重复实现；
 *  2. 修复「按住对比原画」`startCompare` / `endCompare` 异步竞态（松手早于 `fxGet()` 返回
 *     导致画质永久停在原画）以及组件卸载时未恢复原设置的缺陷；
 *  3. 仅在 `active !== false` 时运行 1000ms 实时帧率轮询（隐藏态 0 IPC）。
 */
import { memo, useCallback, useEffect, useRef, useState, type JSX } from 'react';
import type {
  ColorStyle, FxEngine, FxSettings, ScaleQuality, SharpenLevel, SmoothMotionMode,
} from '../../shared/types';
import type { FxFpsInfo, FxHardwareInfo } from '../../shared/ipc-contract';
import { shortGpuName, tierLabel } from '../../shared/gpu-detect';
import {
  COLOR_LABELS, SCALE_HINTS, SCALE_LABELS, SHARPEN_LABELS,
  SMOOTH_MOTION_HINTS, SMOOTH_MOTION_LABELS,
} from '../../shared/fx-settings';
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

const SHARPEN_ORDER: readonly SharpenLevel[] = ['off', 'light', 'standard', 'strong'];
const SCALE_ORDER: readonly ScaleQuality[] = ['eco', 'cinema', 'extreme'];
const COLOR_ORDER: readonly ColorStyle[] = ['natural', 'vivid', 'warm'];
const SMOOTH_ORDER: readonly SmoothMotionMode[] = ['off', 'cinema2x', 'fps60', 'adaptive'];

const ENGINE_PREF_LABELS: Readonly<Record<FxEngine, string>> = {
  auto: '自动选择',
  'cpu-mci': 'CPU 补帧',
  'gpu-smooth': 'GPU 防抖',
  rife: '显卡 AI',
};

const ENGINE_PREF_HINTS: Readonly<Record<FxEngine, string>> = {
  auto: '按硬件与片源自动选（真补帧优先）',
  'cpu-mci': '真 CPU 光流插帧（MVTools 多线程，1080P/4K 均可）',
  'gpu-smooth': 'GPU 合成器做平滑，不新增帧数，4K 也流畅',
  rife: 'VapourSynth + RIFE 显卡 AI 补帧（需内置运行时）',
};

const ENGINE_SHORT_HINT: Readonly<Record<string, string>> = {
  '显卡 AI 补帧': '当前：显卡 AI',
  'CPU 光流补帧': '当前：CPU 补帧',
  'GPU 防抖平滑': '当前：GPU 防抖',
  关闭: '已关闭',
};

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
  const [hw, setHw] = useState<FxHardwareInfo | null>(null);
  const [busy, setBusy] = useState('');
  const [fxError, setFxError] = useState('');
  const [comparing, setComparing] = useState(false);

  const savedRef = useRef<Partial<FxSettings> | null>(null);
  const comparingRef = useRef(false);
  const compareSeqRef = useRef(0);
  const optimisticUntil = useRef(0);
  const inflightFxRef = useRef(0);
  const fxRef = useRef<FxSettings | null>(null);
  fxRef.current = fx;

  const refreshFps = useCallback(async (): Promise<void> => {
    try {
      const r = await api.fxFps();
      setFps(r);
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
      try {
        const h = await api.fxHardware();
        if (alive) setHw(h);
      } catch { /* 按核显处理 */ }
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

  /** 卸载兜底：若在「按住对比原画」期间卸载，自动恢复原增强配置 */
  useEffect(() => () => {
    compareSeqRef.current += 1;
    if (comparingRef.current && savedRef.current) {
      const saved = savedRef.current;
      savedRef.current = null;
      comparingRef.current = false;
      void api.fxSet(saved).catch(() => { /* */ });
    }
  }, [api]);

  /** 0ms 乐观更新 + 异步下发（不拿返回 settings 回写覆盖本地乐观态） */
  const apply = useCallback((patch: Partial<FxSettings>, label: string): void => {
    setFx((old) => {
      const next = old ? { ...old, ...patch } : old;
      if (next) onFxChange?.(next);
      return next;
    });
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
      onToast?.('画面增强已恢复默认设置');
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

  /** 按住对比原画：序列号 + ref 守卫消除松手早于 fxGet() 返回导致的卡原画竞态 */
  const startCompare = useCallback(async (): Promise<void> => {
    if (comparingRef.current) return;
    comparingRef.current = true;
    const seq = ++compareSeqRef.current;
    setComparing(true);
    let base = fxRef.current;
    try { base = await api.fxGet(); } catch { /* 取不到就用 state */ }
    if (!comparingRef.current || seq !== compareSeqRef.current || !base) {
      if (seq === compareSeqRef.current) {
        comparingRef.current = false;
        setComparing(false);
      }
      return;
    }
    savedRef.current = {
      sharpen: base.sharpen, colorStyle: base.colorStyle, scaleQuality: base.scaleQuality,
      deband: base.deband, smoothMotion: base.smoothMotion,
    };
    try {
      await api.fxSet({
        sharpen: 'off', colorStyle: 'natural', scaleQuality: 'eco',
        deband: false, smoothMotion: 'off',
      });
    } catch { /* 对比失败就当没按 */ }
  }, [api]);

  const endCompare = useCallback(async (): Promise<void> => {
    if (!comparingRef.current) return;
    comparingRef.current = false;
    compareSeqRef.current += 1;
    setComparing(false);
    const saved = savedRef.current;
    savedRef.current = null;
    if (!saved) return;
    try { await api.fxSet(saved); } catch { /* 恢复失败由轮询兜底 */ }
  }, [api]);

  if (!fx) {
    return (
      <div style={{ padding: 14, fontSize: 12, color: CINEMA.inkSoft }}>正在读取画面设置…</div>
    );
  }

  const srcF = fps?.sourceFps ?? 0;
  const outF = fps?.outputFps ?? 0;
  const dlt = fps?.deltaFrames ?? 0;
  const drp = fps?.droppedFrames ?? 0;
  const realSmooth = !!fps && fps.smoothMotion && dlt >= 2;
  const engineIsReal = fps?.engine === 'rife' || fps?.engine === 'cpu-mci';
  const warmingUp = fx.smoothMotion !== 'off' && engineIsReal && !realSmooth && dlt < 2;
  const lightMode = fx.smoothMotion !== 'off' && !realSmooth && !warmingUp;

  let statusTone: 'ok' | 'light' | 'off' | 'warn' = 'off';
  let statusDot = '#7b848f';
  let statusBorder: string = CINEMA.pillLine;
  let statusLine1 = '';
  if (fps?.downgradeReason) {
    statusTone = 'warn'; statusDot = '#ffc45e'; statusBorder = 'rgba(255,196,94,.34)';
    statusLine1 = `已保护降级 · ${fps.downgradeReason}`;
  } else if (realSmooth) {
    statusTone = 'ok'; statusDot = '#3ddc84'; statusBorder = 'rgba(61,220,132,.32)';
    statusLine1 = `真补帧生效 · ${srcF.toFixed(1)} → ${outF.toFixed(1)} fps (+${Math.round(dlt)}) · 丢帧 ${Math.round(drp)}`;
  } else if (warmingUp) {
    statusTone = 'light'; statusDot = '#5b9cff'; statusBorder = 'rgba(91,156,255,.32)';
    const what = fx.engine === 'cpu-mci' || fps?.engine === 'cpu-mci' ? 'CPU 补帧' : '显卡 AI 补帧';
    statusLine1 = srcF > 0
      ? `正在启动${what}（采样中）… · 原片 ${srcF.toFixed(1)} fps`
      : `正在启动${what}（采样中）…`;
  } else if (lightMode) {
    statusTone = 'light'; statusDot = '#5b9cff'; statusBorder = 'rgba(91,156,255,.32)';
    statusLine1 = srcF > 0
      ? `GPU 防抖平滑 · 原片 ${srcF.toFixed(1)} fps（不新增帧数）· 丢帧 ${Math.round(drp)}`
      : 'GPU 防抖平滑（不新增帧数）· 起播后显示帧率';
  } else {
    statusTone = 'off'; statusDot = '#7b848f'; statusBorder = CINEMA.pillLine;
    statusLine1 = srcF > 0
      ? `未开启 · 原片 ${srcF.toFixed(1)} fps · 丢帧 ${Math.round(drp)}`
      : '未开启 · 起播后显示实时帧率';
  }

  const engineLabelNow = fps?.engineLabel
    || (fx.smoothMotion === 'off' ? '' : ENGINE_PREF_LABELS[fx.engine] || fx.engine);
  const gpuShort = hw ? shortGpuName(hw.gpuName) : '';
  const hasDiscrete = !!hw && hw.tier === 'discrete';
  let statusLine2: string;
  if (isHud) {
    const fxEngineText = engineLabelNow || '未启用';
    const fxHwText = hw ? `${gpuShort}（${tierLabel(hw.tier)}）` : '检测中…';
    statusLine2 = `引擎：${fxEngineText} · 硬件：${fxHwText}`;
  } else {
    let computeText = '当前计算：未启用';
    if (engineLabelNow === '显卡 AI 补帧') {
      computeText = gpuShort
        ? `当前计算：显卡 AI（${gpuShort}${hasDiscrete ? ' 独显' : ''}）`
        : '当前计算：显卡 AI';
    } else if (engineLabelNow === 'CPU 光流补帧' || engineLabelNow === 'CPU 多线程') {
      computeText = hasDiscrete
        ? `当前计算：CPU 多线程 · 这台有 ${gpuShort} 独显，切显卡 AI 更快`
        : '当前计算：CPU 多线程';
    } else if (engineLabelNow === 'GPU 防抖平滑') {
      computeText = gpuShort ? `当前计算：显卡防抖（${gpuShort}）` : '当前计算：显卡防抖';
    }
    statusLine2 = computeText;
  }

  const availEngines = (['auto', ...((hw?.availableEngines ?? ['cpu-mci', 'gpu-smooth']).filter((e) => e !== 'off'))] as FxEngine[]);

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
        <div style={{ fontSize: isHud ? 12 : 13, fontWeight: 600, color: CINEMA.ink }}>画面增强</div>
        {!isHud && props.onClose ? (
          <button className="btn btn-ghost h-6 px-2 text-[11px]" onClick={props.onClose}>关闭</button>
        ) : null}
      </div>

      {/* 统一两行状态卡 */}
      <div
        data-role="fx-status-card"
        data-state={statusTone}
        style={{
          background: CINEMA.fpsBg,
          border: '1px solid ' + statusBorder,
          borderRadius: 8,
          padding: isHud ? '6px 9px' : '8px 10px',
          marginBottom: 8,
          fontSize: 11.5,
          lineHeight: 1.5,
        }}
      >
        <div data-role="fx-status-line1" style={{ display: 'flex', alignItems: 'flex-start', gap: 6 }}>
          <span
            data-role="fx-status-dot"
            aria-hidden="true"
            style={{
              flex: '0 0 auto', width: 7, height: 7, borderRadius: 999,
              marginTop: 5, background: statusDot,
            }}
          />
          <span
            data-role="fx-status-summary"
            style={{ fontVariantNumeric: 'tabular-nums', color: CINEMA.ink, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}
          >{statusLine1}</span>
        </div>
        <div
          data-role="fx-status-line2"
          style={{
            marginTop: 2,
            color: isHud ? 'rgba(255,255,255,.78)' : CINEMA.inkSoft,
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
          }}
        >{statusLine2}</div>
      </div>

      <Row hud={isHud} title={isHud ? '真补帧' : '真补帧档位'} hint={SMOOTH_MOTION_HINTS[fx.smoothMotion]}>
        {SMOOTH_ORDER.map((lv) => (
          <Pill
            key={lv}
            k={lv}
            hud={isHud}
            on={fx.smoothMotion === lv}
            title={SMOOTH_MOTION_HINTS[lv]}
            onClick={() => apply({ smoothMotion: lv }, `补帧·${SMOOTH_MOTION_LABELS[lv]}`)}
          >{SMOOTH_MOTION_LABELS[lv]}</Pill>
        ))}
      </Row>

      <Row
        hud={isHud}
        title="引擎"
        hint={fps?.engineLabel
          ? (ENGINE_SHORT_HINT[fps.engineLabel] ?? '当前：' + fps.engineLabel)
          : (fx.smoothMotion === 'off' ? '已关闭' : '自动')}
      >
        {availEngines.map((e) => (
          <Pill
            key={e}
            k={isHud ? e : `eng-${e}`}
            hud={isHud}
            on={fx.engine === e}
            title={ENGINE_PREF_HINTS[e] || ENGINE_PREF_LABELS[e]}
            onClick={() => apply({ engine: e }, `引擎·${ENGINE_PREF_LABELS[e]}`)}
          >{ENGINE_PREF_LABELS[e]}</Pill>
        ))}
      </Row>

      <Row hud={isHud} title="左上角帧率" hint="角标显示：24 → 60 fps (+36) / 24 fps · 防抖">
        <Pill k={isHud ? 'off' : 'osd-off'} hud={isHud} on={!fx.fpsOsd} onClick={() => apply({ fpsOsd: false }, '关闭帧率浮标')}>关</Pill>
        <Pill k={isHud ? 'on' : 'osd-on'} hud={isHud} on={fx.fpsOsd} onClick={() => apply({ fpsOsd: true }, '开启帧率浮标')}>开</Pill>
      </Row>

      <Row hud={isHud} title="清晰度锐化" hint="CAS 着色器，毛发/文字/轮廓清晰度立竿见影">
        {SHARPEN_ORDER.map((lv) => (
          <Pill
            key={lv}
            k={lv}
            hud={isHud}
            on={fx.sharpen === lv}
            onClick={() => apply({ sharpen: lv }, `锐化·${SHARPEN_LABELS[lv]}`)}
          >{SHARPEN_LABELS[lv]}</Pill>
        ))}
      </Row>

      <Row hud={isHud} title="画质超分" hint={SCALE_HINTS[fx.scaleQuality]}>
        {SCALE_ORDER.map((lv) => (
          <Pill
            key={lv}
            k={lv}
            hud={isHud}
            on={fx.scaleQuality === lv}
            title={SCALE_HINTS[lv]}
            onClick={() => apply({ scaleQuality: lv }, SCALE_LABELS[lv])}
          >{SCALE_LABELS[lv]}</Pill>
        ))}
      </Row>

      <Row hud={isHud} title="暗部去色带" hint="消除暗场渐变里的块状噪点">
        <Pill k="off" hud={isHud} on={!fx.deband} onClick={() => apply({ deband: false }, '关闭去色带')}>关</Pill>
        <Pill k="on" hud={isHud} on={fx.deband} onClick={() => apply({ deband: true }, '开启去色带')}>开</Pill>
      </Row>

      <Row hud={isHud} title="色彩风格" hint={fx.colorStyle === 'warm' ? '色温矩阵 + 高光暖化（R−B 明显上升）' : undefined}>
        {COLOR_ORDER.map((lv) => (
          <Pill
            key={lv}
            k={lv}
            hud={isHud}
            on={fx.colorStyle === lv}
            onClick={() => apply({ colorStyle: lv }, COLOR_LABELS[lv])}
          >{COLOR_LABELS[lv]}</Pill>
        ))}
      </Row>

      <Row
        hud={isHud}
        title="HDR 自动防发灰"
        hint={!fx.hdrAuto
          ? '已关闭（使用标准色调映射）'
          : (fps && fps.sourceFps > 0
            ? '防发灰生效中（tone-mapping=bt.2446a）'
            : '已开启 · 播 HDR 影片时自动生效')}
      >
        <Pill k="off" hud={isHud} on={!fx.hdrAuto} onClick={() => apply({ hdrAuto: false }, '关闭 HDR 优化')}>关</Pill>
        <Pill k="on" hud={isHud} on={fx.hdrAuto} onClick={() => apply({ hdrAuto: true }, '开启 HDR 优化')}>开</Pill>
      </Row>

      {isHud && fxError ? (
        <div data-role="fx-error" style={{ fontSize: 11, color: '#ffb4a2', marginTop: 4, lineHeight: 1.4 }}>
          ⚠ {fxError}
        </div>
      ) : null}

      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          marginTop: isHud ? 6 : 4,
          paddingTop: isHud ? 6 : 8,
          borderTop: `1px solid ${CINEMA.line}`,
        }}
      >
        <span
          style={{
            fontSize: isHud ? 10.5 : 11,
            color: busy ? CINEMA.accent : (isHud ? 'rgba(255,255,255,.55)' : CINEMA.inkMute),
            minWidth: 0,
            lineHeight: 1.35,
          }}
        >
          {busy ? `正在应用「${busy}」…` : (comparing ? '原画对比中（松手恢复）' : '改动立刻生效，不用重新起播')}
        </span>
        <span style={{ display: 'flex', gap: isHud ? 6 : 4, flexShrink: 0 }}>
          <button
            className={isHud ? 'hud-btn' : 'btn btn-ghost h-7 px-2 text-[11px]'}
            data-role="fx-compare"
            style={comparing ? { borderColor: CINEMA.accent, color: CINEMA.accent } : undefined}
            onPointerDown={() => void startCompare()}
            onPointerUp={() => void endCompare()}
            onPointerLeave={() => void endCompare()}
            onPointerCancel={() => void endCompare()}
          >按住对比原画</button>
          <button
            className={isHud ? 'hud-btn' : 'btn btn-ghost h-7 px-2 text-[11px]'}
            data-role="fx-reset"
            onClick={() => void reset()}
          >恢复默认</button>
        </span>
      </div>
    </div>
  );
});
