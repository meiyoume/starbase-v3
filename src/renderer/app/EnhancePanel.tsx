import { useCallback, useEffect, useState, type JSX } from 'react';
import type { FxSettings, ColorStyle, ScaleQuality, SharpenLevel, SmoothMotionMode } from '../../shared/types';
import { bridge } from './bridge';
import {
  COLOR_LABELS, SCALE_HINTS, SCALE_LABELS, SHARPEN_LABELS,
  SMOOTH_MOTION_HINTS, SMOOTH_MOTION_LABELS, describeFps,
} from '../../shared/fx-settings';

/**
 * **「增强」画面面板**（v3.3.0）。
 *
 * 为什么不画在主窗口里：mpv 是原生窗口，按 Airspace 规则永远盖在 HTML 之上，
 * 主窗口里弹的 HTML 弹窗会被视频整块盖住、点都点不到 ——
 * 所以和倍速/画质菜单一样，**必须画在 HUD 上**。
 *
 * 交互取舍：
 *  · 每一项都是**点了立刻生效**（走 `fx:set` 热应用），没有"确定"按钮；
 *  · 分段按钮（锐化 4 档 / 超分 3 档 / 色彩 3 档）用 pill 组，一眼看清当前档；
 *  · 顶部实时显示帧率白话文案，让"补帧"这个开关的效果**看得见**；
 *  · 底部一个「恢复默认」。
 */
export interface EnhancePanelProps {
  readonly onToast: (text: string, kind?: 'info' | 'error') => void;
  readonly onClose: () => void;
}

/**
 * **影院暗色配色**（v3.7.2）。
 *
 * 这个面板属于播放器的一部分 —— 不管主软件是白天白还是暗黑主题，
 * 底色/文字/胶囊一律用同一套深邃影院色值，与全屏 HUD 菜单、
 * `.cinema-drawer`、`#111318` 的顶栏底栏是同一块玻璃。
 *
 * 旧实现吃 `var(--ink)` / `var(--surface-2)` / `var(--accent)`，
 * 白天模式下整个抽屉变成纯白，跟左边的黑舞台拼在一起像两个软件。
 */
const CINEMA = {
  /** 主文字 */
  ink: '#eef2f8',
  /** 副文字 / 说明 */
  inkSoft: '#9aa4b5',
  /** 更弱的说明文字 */
  inkMute: '#7d8798',
  /** 分割线 */
  line: 'rgba(255,255,255,.08)',
  /** 未选胶囊底 */
  pillOff: 'rgba(255,255,255,.08)',
  /** 未选胶囊描边 */
  pillLine: 'rgba(255,255,255,.12)',
  /** 选中胶囊（与 HUD 的 #3b6cf6 同源） */
  pillOn: '#3b6cf6',
  /** 强调色（忙碌提示） */
  accent: '#5b9cff',
  /** 帧率行底色 */
  fpsBg: 'rgba(255,255,255,.06)',
} as const;

const SHARPEN_ORDER: readonly SharpenLevel[] = ['off', 'light', 'standard', 'strong'];
const SCALE_ORDER: readonly ScaleQuality[] = ['eco', 'cinema', 'extreme'];
const COLOR_ORDER: readonly ColorStyle[] = ['natural', 'vivid', 'warm'];
/** 补帧 4 档（v3.7.0）：顺序即界面顺序，与 HUD 面板完全一致 */
const SMOOTH_ORDER: readonly SmoothMotionMode[] = ['off', 'light', 'standard', 'smooth'];

export function EnhancePanel(props: EnhancePanelProps): JSX.Element {
  const [fx, setFx] = useState<FxSettings | null>(null);
  const [fpsText, setFpsText] = useState('');
  const [busy, setBusy] = useState('');

  const refreshFps = useCallback(async (): Promise<void> => {
    try {
      const r = await bridge().invoke('fx:fps');
      setFpsText(r.text);
    } catch { /* 没在播 */ }
  }, []);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const s = await bridge().invoke('fx:get');
        if (alive) setFx(s);
      } catch { /* */ }
      await refreshFps();
    })();
    /** 帧率/丢帧是实时量，2 秒刷一次就够（用户看的是趋势） */
    const t = window.setInterval(() => { void refreshFps(); }, 2000);
    return () => { alive = false; window.clearInterval(t); };
  }, [refreshFps]);

  const apply = useCallback(async (patch: Partial<FxSettings>, label: string): Promise<void> => {
    setBusy(label);
    try {
      const r = await bridge().invoke('fx:set', patch);
      setFx(r.settings);
      /** 有属性写失败就如实说（老版本 mpv 可能没有 sharpen 之类） */
      if (r.failed.length) {
        props.onToast(`「${label}」部分设置未生效：${r.failed.map((f) => f.name).join('、')}`, 'error');
      }
      void refreshFps();
    } catch (e) {
      props.onToast(e instanceof Error ? e.message : String(e), 'error');
    } finally {
      setBusy('');
    }
  }, [props, refreshFps]);

  const reset = useCallback(async (): Promise<void> => {
    setBusy('恢复默认');
    try {
      const r = await bridge().invoke('fx:reset');
      setFx(r.settings);
      props.onToast('画面增强已恢复默认设置');
      void refreshFps();
    } catch (e) {
      props.onToast(e instanceof Error ? e.message : String(e), 'error');
    } finally {
      setBusy('');
    }
  }, [props, refreshFps]);

  /**
   * 一行设置项：标题 + 可选副文案 + 右侧胶囊组。
   *
   * ⚠ **行高必须恒定**（v3.7.1）：副文案随档位变化（「4K 上最轻，几乎不掉帧」
   * 与「最顺滑，负载最高」字数差得多），在 340px 抽屉里会一行变两行 ——
   * 整块面板高度跳一下，下面所有按钮跟着上下位移。用户看到的是面板"呼吸"，
   * 真机门禁则是"量好坐标再点"的几百毫秒里点偏到相邻档（实测点「柔和」
   * 落到「标准」，轨迹 `linear → oversample → oversample`）。
   * 现在固定单行 + 省略号：文案长的用 `title` 悬停看全。
   */
  const Row = (p: { title: string; hint?: string; children: JSX.Element | JSX.Element[] }): JSX.Element => (
    <div className="flex items-center justify-between gap-3 py-2">
      <div className="min-w-0">
        <div className="text-[12.5px] font-medium" style={{ color: CINEMA.ink }}>{p.title}</div>
        {p.hint ? (
          <div
            className="mt-0.5 text-[11px]"
            style={{
              color: CINEMA.inkMute,
              height: 15, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis',
            }}
            title={p.hint}
          >{p.hint}</div>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-1">{p.children}</div>
    </div>
  );

  /**
   * 分段胶囊。`k` 会写成 `data-k`（v3.7.1）—— 真机门禁按它定位按钮，
   * 与 HUD 的 `[data-role="fx-opt"][data-k]` 同一套选择器，两端可共用断言。
   */
  const Pill = (p: {
    on: boolean; onClick: () => void; children: string; title?: string; k?: string;
  }): JSX.Element => (
    <button
      data-role="fx-opt"
      data-k={p.k}
      data-on={p.on}
      className="rounded-lg px-2 py-1 text-[11.5px] font-medium transition-colors"
      style={{
        background: p.on ? CINEMA.pillOn : CINEMA.pillOff,
        color: p.on ? '#fff' : CINEMA.inkSoft,
        border: '1px solid ' + (p.on ? CINEMA.pillOn : CINEMA.pillLine),
      }}
      title={p.title}
      onClick={p.onClick}
    >{p.children}</button>
  );

  if (!fx) {
    return (
      <div className="p-4 text-[12px]" style={{ color: CINEMA.inkSoft }}>正在读取画面设置…</div>
    );
  }

  return (
    /**
     * 宽度**跟随父容器**（v3.7.1）：窗口态它挂在 340px 的原生右侧抽屉里，
     * 写死 380 会横向溢出、最右那颗胶囊被裁掉一半（真机点不到）。
     */
    <div data-role="enhance-panel" className="w-full box-border p-3">
      <div className="mb-1 flex items-center justify-between">
        <div className="text-[13px] font-semibold" style={{ color: CINEMA.ink }}>画面增强</div>
        <button
          className="btn btn-ghost h-6 px-2 text-[11px]"
          onClick={props.onClose}
        >关闭</button>
      </div>

      {/* 实时帧率：让"补帧"的效果看得见 */}
      <div
        data-role="fx-fps"
        className="mb-2 rounded-lg px-2.5 py-1.5 text-[11.5px] tabular-nums"
        style={{
          background: CINEMA.fpsBg, color: CINEMA.inkSoft,
          /**
           * **固定两行高 + 不换行**（v3.7.1）。
           *
           * 这段文案每 2 秒刷新（`24.0 fps → 165.0 fps（补帧已开）· 丢帧 0`），
           * 字数一变就会折行/收回一行 —— 下面所有胶囊整体上下位移几个像素，
           * 用户看到面板在"呼吸"，真机门禁"量好坐标再点击"那几百毫秒里
           * 正好被抖掉，点偏到相邻行（实测连点三档都不生效）。
           */
          height: 34, overflow: 'hidden', whiteSpace: 'nowrap',
          textOverflow: 'ellipsis', display: 'flex', alignItems: 'center',
        }}
        title={fpsText || '（未在播放，起播后显示实时帧率）'}
      >
        {fpsText || '（未在播放，起播后显示实时帧率）'}
      </div>

      <Row title="Windows 丝滑补帧" hint={SMOOTH_MOTION_HINTS[fx.smoothMotion]}>
        {SMOOTH_ORDER.map((lv) => (
          <Pill
            key={lv}
            k={lv}
            on={fx.smoothMotion === lv}
            title={SMOOTH_MOTION_HINTS[lv]}
            onClick={() => void apply({ smoothMotion: lv }, `补帧·${SMOOTH_MOTION_LABELS[lv]}`)}
          >{SMOOTH_MOTION_LABELS[lv]}</Pill>
        ))}
      </Row>

      <Row title="清晰度锐化" hint="对 1080P/720P 流畅档去糊最明显，几乎不吃 GPU">
        {SHARPEN_ORDER.map((lv) => (
          <Pill
            key={lv}
            k={lv}
            on={fx.sharpen === lv}
            onClick={() => void apply({ sharpen: lv }, `锐化·${SHARPEN_LABELS[lv]}`)}
          >{SHARPEN_LABELS[lv]}</Pill>
        ))}
      </Row>

      <Row title="画质超分" hint={SCALE_HINTS[fx.scaleQuality]}>
        {SCALE_ORDER.map((lv) => (
          <Pill
            key={lv}
            k={lv}
            on={fx.scaleQuality === lv}
            title={SCALE_HINTS[lv]}
            onClick={() => void apply({ scaleQuality: lv }, SCALE_LABELS[lv])}
          >{SCALE_LABELS[lv]}</Pill>
        ))}
      </Row>

      <Row title="暗部去色带" hint="消除暗场渐变里的块状噪点">
        <Pill k="off" on={!fx.deband} onClick={() => void apply({ deband: false }, '关闭去色带')}>关</Pill>
        <Pill k="on" on={fx.deband} onClick={() => void apply({ deband: true }, '开启去色带')}>开</Pill>
      </Row>

      <Row title="色彩风格">
        {COLOR_ORDER.map((lv) => (
          <Pill
            key={lv}
            k={lv}
            on={fx.colorStyle === lv}
            onClick={() => void apply({ colorStyle: lv }, COLOR_LABELS[lv])}
          >{COLOR_LABELS[lv]}</Pill>
        ))}
      </Row>

      <Row title="HDR 自动防发灰" hint="普通 SDR 屏看 HDR/DV 片不再泛白">
        <Pill k="off" on={!fx.hdrAuto} onClick={() => void apply({ hdrAuto: false }, '关闭 HDR 优化')}>关</Pill>
        <Pill k="on" on={fx.hdrAuto} onClick={() => void apply({ hdrAuto: true }, '开启 HDR 优化')}>开</Pill>
      </Row>

      <div className="mt-1 flex items-center justify-between border-t pt-2" style={{ borderColor: CINEMA.line }}>
        <span className="text-[11px]" style={{ color: busy ? CINEMA.accent : CINEMA.inkMute }}>
          {busy ? `正在应用「${busy}」…` : '改动立刻生效，不用重新起播'}
        </span>
        <button
          data-role="fx-reset"
          className="btn btn-ghost h-7 px-2 text-[11px]"
          onClick={() => void reset()}
        >
          恢复默认
        </button>
      </div>
    </div>
  );
}
