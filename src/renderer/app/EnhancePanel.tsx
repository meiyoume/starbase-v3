import { memo, useCallback, useEffect, useRef, useState, type JSX } from 'react';
import type { FxEngine, FxSettings, ColorStyle, ScaleQuality, SharpenLevel, SmoothMotionMode } from '../../shared/types';
import type { FxHardwareInfo, FxFpsInfo } from '../../shared/ipc-contract';
import { bridge } from './bridge';
import { shortGpuName } from '../../shared/gpu-detect';
import {
  COLOR_LABELS, SCALE_HINTS, SCALE_LABELS, SHARPEN_LABELS,
  SMOOTH_MOTION_HINTS, SMOOTH_MOTION_LABELS,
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
/** 补帧 4 档（v3.8.0：目标帧率档），顺序即界面顺序，与 HUD 面板完全一致 */
const SMOOTH_ORDER: readonly SmoothMotionMode[] = ['off', 'cinema2x', 'fps60', 'adaptive'];

/**
 * 引擎 preference → 中文（v3.8.1，与 `ENGINE_LABELS` 对齐但含「自动」）。
 *
 * **诚实命名**：没有"显卡光流"这种假档了。`rife` 只有运行时存在才出现。
 * `gpu-smooth` 老老实实叫"GPU 防抖"，并标注"+0 帧"。
 */
const ENGINE_PREF_LABELS: Readonly<Record<FxEngine, string>> = {
  auto: '自动选择',
  'cpu-mci': 'CPU 补帧',
  'gpu-smooth': 'GPU 防抖',
  rife: '显卡 AI',
};

/** 引擎胶囊的副文案（说清"有没有新增帧数"，避免用户误以为防抖也是 60 帧） */
const ENGINE_PREF_HINTS: Readonly<Record<FxEngine, string>> = {
  auto: '按硬件与片源自动选（真补帧优先）',
  'cpu-mci': '真 CPU 光流插帧（MVTools 多线程，1080P/4K 均可）',
  'gpu-smooth': 'GPU 合成器做平滑，不新增帧数，4K 也流畅',
  rife: 'VapourSynth + RIFE 显卡 AI 补帧（需内置运行时）',
};

/**
 * **引擎行的单行短副文案**（v4.0.4）。
 *
 * 旧版写「当前生效：CPU 光流补帧」，在 320px 的窄列里折成三行、
 * 还会被截成「当前...」。这里映射到 5 个汉字的短句，永远单行。
 * key 是 `fx:fps.engineLabel`（`ENGINE_LABELS` 的中文值）。
 */
const ENGINE_SHORT_HINT: Readonly<Record<string, string>> = {
  '显卡 AI 补帧': '当前：显卡 AI',
  'CPU 光流补帧': '当前：CPU 补帧',
  'GPU 防抖平滑': '当前：GPU 防抖',
  关闭: '已关闭',
};

/**
 * **分段胶囊**（模块级，v3.8.1 提出来）。
 *
 * ⚠ 原来 `Pill`/`Row` 定义在 `EnhancePanel` **函数体内部** —— 每次渲染都是
 * 一个新的组件类型，React 会把整棵子树**卸载重建**：DOM 节点被整批替换。
 * 后果有两个，真机都能看到：
 * · 点一下面板，所有胶囊的真实 DOM 都换了一遍，`transition-colors` 每帧重来，
 *   视觉上闪一下；验收脚本拿到的旧节点已成孤儿，`getAttribute('data-on')`
 *   永远读回点击前的 `'false'`（假红）。
 * · 输入焦点/`title` 悬停态每次点击都会丢。
 * 提到模块作用域后组件类型稳定，React 只做属性更新 —— 节点原地不动。
 *
 * `k` 会写成 `data-k`（v3.7.1）：真机门禁按它定位按钮，
 * 与 HUD 的 `[data-role="fx-opt"][data-k]` 同一套选择器，两端可共用断言。
 */
function Pill(p: {
  on: boolean; onClick: () => void; children: string; title?: string; k?: string;
}): JSX.Element {
  return (
    <button
      data-role="fx-opt"
      data-k={p.k}
      /** ⚠ 必须显式字符串：React 对 `data-*={false}` 会**整条属性省略**，
       *  验收里 `getAttribute('data-on')` 读回 null 就会误判"没生效"。 */
      data-on={p.on ? 'true' : 'false'}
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
}

/**
 * **一行设置项**：标题 + 可选副文案 + 右侧胶囊组（模块级，同上）。
 *
 * ⚠ v3.8.1 改了取舍：v3.7.1 为了防面板"呼吸"写死了单行 + 省略号，
 * 结果 320px 抽屉里副文案全被截成 `当前...`、`4K 上最轻，几...` ——
 * 用户投诉"看不全、被截断"。现在改成**允许自然换行、不截断**：
 *  · 副文案最多两行（`maxHeight` 控制），不会无限长；
 *  · 面板整体高度变化用 `minHeight` 兜底，按钮不抖；
 *  · 文案短的档位视觉高度不变，长的才多占一行（可接受，胜过看不清）。
 */
function Row(p: { title: string; hint?: string; children: JSX.Element | JSX.Element[] }): JSX.Element {
  return (
    <div className="flex items-start justify-between gap-3 py-2" style={{ minHeight: 46 }}>
      <div className="min-w-0 flex-1">
        <div className="text-[12.5px] font-medium" style={{ color: CINEMA.ink }}>{p.title}</div>
        {p.hint ? (
          <div
            className="mt-0.5 text-[11px] leading-[1.45]"
            style={{
              color: CINEMA.inkMute,
              whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxHeight: 32, overflow: 'hidden',
            }}
            title={p.hint}
          >{p.hint}</div>
        ) : null}
      </div>
      <div className="flex shrink-0 flex-wrap items-center justify-end gap-1">{p.children}</div>
    </div>
  );
}

export const EnhancePanel = memo(function EnhancePanel(props: EnhancePanelProps): JSX.Element {
  const [fx, setFx] = useState<FxSettings | null>(null);
  /** 真实帧率全量信息（v3.8.0：原片/输出/+X 帧/引擎） */
  const [fps, setFps] = useState<FxFpsInfo | null>(null);
  /** 硬件检测结果（v3.8.0） */
  const [hw, setHw] = useState<FxHardwareInfo | null>(null);
  const [busy, setBusy] = useState('');
  /** 按住对比原画：按下时临时清空增强，松手恢复（v3.8.0） */
  const [comparing, setComparing] = useState(false);
  /** 按住对比前的那套设置（松手要原样恢复 —— 见 startCompare 注释） */
  const savedRef = useRef<Partial<FxSettings> | null>(null);
  /**
   * **防回写锁**（v3.8.1）：用户刚点的选择在 3 秒内不许被后台轮询覆盖。
   *
   * 旧实现 1.5 秒轮询 `fx:get`，用户点了按钮、主进程还在下发中，
   * 轮询回来的旧配置把刚亮起的胶囊又灭掉 —— 真机上就是"点了半天没反应"。
   */
  const optimisticUntil = useRef(0);

  const refreshFps = useCallback(async (): Promise<void> => {
    try {
      const r = await bridge().invoke('fx:fps');
      setFps(r);
    } catch { /* 没在播 */ }
  }, []);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const s = await bridge().invoke('fx:get');
        if (alive && Date.now() > optimisticUntil.current) setFx(s);
      } catch { /* */ }
      try {
        const h = await bridge().invoke('fx:hardware');
        if (alive) setHw(h);
      } catch { /* 硬件检测失败按核显处理 */ }
      await refreshFps();
    })();
    /** 帧率/丢帧是实时量，1 秒刷一次（v4.0.2：与 OSD 的 500ms 采样同一份数据） */
    const t = window.setInterval(() => { void refreshFps(); }, 1000);
    /**
     * **主进程改写配置 → 立刻采纳**（v3.8.1）。
     *
     * 熔断降档、4K 硬保护都会推 `evt:fx`。这是**权威值**，
     * 必须无条件覆盖本地乐观态（否则界面会一直亮着已经跑不起来的档位）。
     */
    const off = bridge().on('evt:fx', (s) => {
      if (!alive) return;
      optimisticUntil.current = 0;
      setFx(s);
    });
    return () => { alive = false; window.clearInterval(t); try { off(); } catch { /* */ } };
  }, [refreshFps]);

  /**
   * **0ms 乐观更新**（v3.8.1 核心修复）。
   *
   * 点按钮的**同一帧**就把新值合进 `fx`（`setFx` 是同步调度，浏览器下一帧就重绘），
   * 完全不 `await` 主进程 —— 用户看到的是"手一按，高亮立刻变"。
   * 之后 `fx:set` 只是把结果落盘/下发，慢一点也影响不到手感。
   */
  const apply = useCallback((patch: Partial<FxSettings>, label: string): void => {
    /** ① 0ms 乐观更新：先合成本地状态 */
    setFx((old) => (old ? { ...old, ...patch } : old));
    optimisticUntil.current = Date.now() + 3000;
    setBusy(label);
    void (async () => {
      try {
        const r = await bridge().invoke('fx:set', patch);
        /**
         * ⚠ **绝不拿 `r.settings` 覆盖本地乐观态**（v3.8.1 关键）。
         *
         * `fx:set` 是"合并最新 + 立刻返回"，返回值里的 `settings` 是
         * **主进程此刻的配置**；用户快速连点时它可能还是上一版（worker 还没跑完），
         * 拿它 `setFx` 就会把刚点亮的胶囊又灭掉 —— 真机实测：点击响应 4ms
         * 但 `data-on` 全部回退成 false，用户看到"点了没反应"。
         *
         * 真正被改写（4K 硬保护 / 熔断降级）时主进程会推 `evt:fx`，
         * 那个通道里才 `setFx` 权威值 + 解锁。这里只管成功/失败提示。
         */
        if (r.failed.length) {
          props.onToast(`「${label}」部分设置未生效：${r.failed.map((f) => f.name).join('、')}`, 'error');
        }
        void refreshFps();
      } catch (e) {
        props.onToast(e instanceof Error ? e.message : String(e), 'error');
        /** 请求本身失败（通道断了）→ 拉真实值兜底 */
        try {
          const real = await bridge().invoke('fx:get');
          setFx(real);
          optimisticUntil.current = 0;
        } catch { /* */ }
      } finally {
        setBusy('');
      }
    })();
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
   * **按住对比原画**（v3.8.0）。
   *
   * 按下瞬间把所有增强项清零（锐化/色彩/超分/去色带/补帧全关、shader 清空），
   * 松手立刻恢复当前设置 —— 1 秒内完成肉眼对照。
   * `onPointerUp` 之外还挂了 `onPointerLeave` / `onPointerCancel`：
   * 用户按住后把鼠标拖出按钮范围（很常见）也必须恢复，否则会卡在原画状态。
   */
  const startCompare = useCallback(async (): Promise<void> => {
    if (comparing) return;
    /**
     * ⚠ **原值必须从主进程现取，不能用渲染层的 `fx`**（v3.8.0 真机）。
     *
     * `fx:set` 之后渲染层的 `fx` 靠事件异步回传，可能还停在上一版；
     * 用它当"原值"会让松手恢复成错的配置（真机实测：按住对比后松手，
     * 画面永远停在原画，用户以为增强坏了）。
     * 主进程是唯一真相源，直接问它。
     */
    let base = fx;
    try { base = await bridge().invoke('fx:get') as FxSettings; } catch { /* 取不到就用 state */ }
    if (!base) return;
    savedRef.current = {
      sharpen: base.sharpen, colorStyle: base.colorStyle, scaleQuality: base.scaleQuality,
      deband: base.deband, smoothMotion: base.smoothMotion,
    };
    setComparing(true);
    try {
      await bridge().invoke('fx:set', {
        sharpen: 'off', colorStyle: 'natural', scaleQuality: 'eco',
        deband: false, smoothMotion: 'off',
      });
    } catch { /* 对比失败就当没按 */ }
  }, [comparing, fx]);

  const endCompare = useCallback(async (): Promise<void> => {
    if (!comparing) return;
    setComparing(false);
    const saved = savedRef.current;
    savedRef.current = null;
    if (!saved) return;
    try { await bridge().invoke('fx:set', saved); } catch { /* 恢复失败由 refresh 兜底 */ }
  }, [comparing]);


  if (!fx) {
    return (
      <div className="p-4 text-[12px]" style={{ color: CINEMA.inkSoft }}>正在读取画面设置…</div>
    );
  }

  /**
   * **状态卡两行文案**（v3.8.1）。
   *
   * 第 1 行的判决顺序（先看用户是否开了，再看实际有没有真补帧）：
   * ```
   * 降级      黄  「已保护降级 · 4K 片源不跑 CPU 软补帧…」+ 原因
   * 真补帧    绿  「真补帧生效 · 24.0 → 60.0 fps (+36) · 丢帧 0」
   * 防抖      蓝  「GPU 防抖平滑 · 原片 24.0 fps（不新增帧数）· 丢帧 0」
   * 未开启    灰  「未开启 · 原片 24.0 fps · 丢帧 0」
   * ```
   * 第 2 行固定是 `引擎：xxx · 硬件：RTX 4060（独显）`，显卡名走简写。
   */
  const srcF = fps?.sourceFps ?? 0;
  const outF = fps?.outputFps ?? 0;
  const dlt = fps?.deltaFrames ?? 0;
  const drp = fps?.droppedFrames ?? 0;
  const realSmooth = !!fps && fps.smoothMotion && dlt >= 2;
  /**
   * **「补帧已开、但首帧率还没采出来」**（v4.2.1 真机根治）。
   *
   * `estimated-vf-fps` 要等 mpv 真出几帧才有值，`dlt` 那一瞬间恒为 0。
   * 旧实现只看 `realSmooth = dlt >= 2`，于是这一两秒里落到 `lightMode` 分支，
   * 把「显卡 AI 补帧」错标成「GPU 防抖平滑（不新增帧数）」——
   * 用户点开补帧看到"不新增帧数"，第一反应就是"这功能坏了"（真机截图）。
   *
   * 判据：用户开了补帧（`smoothMotion !== 'off'`）+ 引擎确实是真补帧
   *（`rife` / `cpu-mci`）+ 还没采到帧率差 → 说"正在启动…（采样中）"。
   */
  const engineIsReal = fps?.engine === 'rife' || fps?.engine === 'cpu-mci';
  const warmingUp = fx.smoothMotion !== 'off' && engineIsReal && !realSmooth && dlt < 2;
  const lightMode = fx.smoothMotion !== 'off' && !realSmooth && !warmingUp;

  let statusTone: 'ok' | 'light' | 'off' | 'warn' = 'off';
  let statusDot: string = '#7b848f';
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
    const what = fx.engine === 'cpu-mci' || fps?.engine === 'cpu-mci'
      ? 'CPU 补帧'
      : `显卡 AI 补帧`;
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

  /**
   * 第 2 行：**白话计算方式**（v4.1.0）。
   *
   * 旧文案 `引擎：CPU 光流补帧 · 硬件：RTX 4060（独显）` 术语堆叠，
   * 用户要读两遍才知道"到底谁在算"。现在直接说人话：
   *   · 显卡 AI  → `当前计算：显卡 AI（RTX 4060 独显）`
   *   · CPU     → `当前计算：CPU 多线程`，**有独显时**再附一句"这台有独显，可切显卡 AI 更快"
   * 引擎判定仍取 `fps.engineLabel`（实际生效值），不用挂载时的静态快照。
   */
  const engineLabelNow = fps?.engineLabel
    || (fx.smoothMotion === 'off' ? '' : ENGINE_PREF_LABELS[fx.engine] || fx.engine);
  const gpuShort = hw ? shortGpuName(hw.gpuName) : '';
  const hasDiscrete = !!hw && hw.tier === 'discrete';
  let computeText = '当前计算：未启用';
  if (engineLabelNow === '显卡 AI 补帧') {
    computeText = gpuShort
      ? `当前计算：显卡 AI（${gpuShort}${hasDiscrete ? ' 独显' : ''}）`
      : '当前计算：显卡 AI';
  } else if (engineLabelNow === 'CPU 光流补帧' || engineLabelNow === 'CPU 多线程') {
    /** CPU 档：有独显时补一句提示，别让用户以为机器只有 CPU 能算 */
    computeText = hasDiscrete
      ? `当前计算：CPU 多线程 · 这台有 ${gpuShort} 独显，切显卡 AI 更快`
      : '当前计算：CPU 多线程';
  } else if (engineLabelNow === 'GPU 防抖平滑') {
    computeText = gpuShort ? `当前计算：显卡防抖（${gpuShort}）` : '当前计算：显卡防抖';
  }
  const statusLine2 = computeText;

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

      {/*
        ============ 统一状态卡（v3.8.1 重做） ============
        旧版是三条各自 `height:30; nowrap; ellipsis` 的单行横幅，320px 抽屉里
        每条都被截成 `原片 24.0 fps → 补帧 60.0 fp...`，用户根本看不清结论。
        现在合成**一张两行卡**：允许自然换行、不写死高度，一眼能读完。
        第 1 行 = 补帧结论（彩色圆点：绿=真补帧 / 蓝=防抖 / 灰=未开 / 黄=降级）
        第 2 行 = 引擎 + 硬件（显卡名简写，绝不溢出）
      */}
      <div
        data-role="fx-status-card"
        data-state={statusTone}
        className="mb-2 rounded-lg px-2.5 py-2 text-[11.5px] leading-[1.5]"
        style={{
          background: CINEMA.fpsBg,
          border: '1px solid ' + statusBorder,
        }}
      >
        <div className="flex items-start gap-1.5" data-role="fx-status-line1">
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
            className="tabular-nums"
            style={{ color: CINEMA.ink, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}
          >{statusLine1}</span>
        </div>
        <div
          data-role="fx-status-line2"
          className="mt-0.5"
          style={{ color: CINEMA.inkSoft, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}
        >{statusLine2}</div>
      </div>

      <Row title="真补帧档位" hint={SMOOTH_MOTION_HINTS[fx.smoothMotion]}>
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

      {/*
        引擎偏好（v3.8.1 措辞重做；v3.8.2 修"文案自相矛盾"）。
        旧标题「补帧引擎」+ hint「当前生效：……」在 320px 里折成三行、
        且被截断成 `当前...`。现在标题短、hint 走完整句子（允许换行）。
        只列**真实可用**的引擎：`rife` 需要 `assets/vs` 运行时，
        没有时 `fx:hardware` 不会返回它，这里也就不会渲染。

        ⚠ **「当前生效」必须读 `fps.engineLabel`，不能读 `hw.activeLabel`**
        （v3.8.2 真机）。`hw` 是**组件挂载时**取一次的静态快照，
        之后引擎怎么变它都不更新；而顶部状态卡读的是 `fx:fps` 的实时值。
        两者不同源就会出现真机那种错乱：
        ```
        状态卡：引擎：GPU 防抖平滑          ← 实时，对
        引擎行：当前生效：CPU 光流补帧       ← 挂载时的旧值，错
        ```
        现在两条都读 `fps?.engineLabel`（同一个 `lastEngine`），
        取不到时才退到"按偏好显示"，绝不出现两个"当前生效"。
      */}
      <Row
        title="引擎"
        hint={fps?.engineLabel
          ? ENGINE_SHORT_HINT[fps.engineLabel] ?? '当前：' + fps.engineLabel
          : (fx.smoothMotion === 'off' ? '已关闭' : '自动')}
      >
        {(['auto', ...((hw?.availableEngines ?? ['cpu-mci', 'gpu-smooth']).filter((e) => e !== 'off'))] as FxEngine[])
          .map((e) => (
            <Pill
              key={e}
              k={`eng-${e}`}
              on={fx.engine === e}
              title={ENGINE_PREF_HINTS[e] || ENGINE_PREF_LABELS[e]}
              onClick={() => void apply({ engine: e }, `引擎·${ENGINE_PREF_LABELS[e]}`)}
            >{ENGINE_PREF_LABELS[e]}</Pill>
          ))}
      </Row>

      {/* 左上角帧率浮标（v4.1.0：副文案去 Markdown 反引号，直接给看得懂的样例） */}
      <Row title="左上角帧率" hint="角标显示：24 → 60 fps (+36) / 24 fps · 防抖">
        <Pill k="osd-off" on={!fx.fpsOsd} onClick={() => void apply({ fpsOsd: false }, '关闭帧率浮标')}>关</Pill>
        <Pill k="osd-on" on={fx.fpsOsd} onClick={() => void apply({ fpsOsd: true }, '开启帧率浮标')}>开</Pill>
      </Row>

      <Row title="清晰度锐化" hint="CAS 着色器，毛发/文字/轮廓清晰度立竿见影">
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

      <Row title="色彩风格" hint={fx.colorStyle === 'warm' ? '色温矩阵 + 高光暖化（R−B 明显上升）' : undefined}>
        {COLOR_ORDER.map((lv) => (
          <Pill
            key={lv}
            k={lv}
            on={fx.colorStyle === lv}
            onClick={() => void apply({ colorStyle: lv }, COLOR_LABELS[lv])}
          >{COLOR_LABELS[lv]}</Pill>
        ))}
      </Row>

      {/* HDR：副文案按**开关 + 片源**双条件显示（v4.0.4）
          旧版只看 `sourceFps > 0`，于是关着 HDR 也写着「生效中」—— 假文案。 */}
      <Row
        title="HDR 自动防发灰"
        hint={!fx.hdrAuto
          ? '已关闭（使用标准色调映射）'
          : (hw && fps && fps.sourceFps > 0
            ? '防发灰生效中（tone-mapping=bt.2446a）'
            : '已开启 · 播 HDR 影片时自动生效')}
      >
        <Pill k="off" on={!fx.hdrAuto} onClick={() => void apply({ hdrAuto: false }, '关闭 HDR 优化')}>关</Pill>
        <Pill k="on" on={fx.hdrAuto} onClick={() => void apply({ hdrAuto: true }, '开启 HDR 优化')}>开</Pill>
      </Row>

      <div className="mt-1 flex items-center justify-between border-t pt-2" style={{ borderColor: CINEMA.line }}>
        <span className="text-[11px]" style={{ color: busy ? CINEMA.accent : CINEMA.inkMute }}>
          {busy ? `正在应用「${busy}」…` : (comparing ? '原画对比中（松手恢复）' : '改动立刻生效，不用重新起播')}
        </span>
        <div className="flex items-center gap-1">
          {/*
            **按住对比原画**（v3.8.0）：按下清空全部增强，松手恢复。
            三个事件都挂 —— 用户把鼠标拖出按钮范围也必须恢复，
            否则会卡在"原画"状态（那看起来就像"增强全失效了"）。
          */}
          <button
            data-role="fx-compare"
            className="btn btn-ghost h-7 px-2 text-[11px]"
            style={comparing ? { color: CINEMA.accent, borderColor: CINEMA.accent } : undefined}
            onPointerDown={() => void startCompare()}
            onPointerUp={() => void endCompare()}
            onPointerLeave={() => void endCompare()}
            onPointerCancel={() => void endCompare()}
          >
            按住对比原画
          </button>
          <button
            data-role="fx-reset"
            className="btn btn-ghost h-7 px-2 text-[11px]"
            onClick={() => void reset()}
          >
            恢复默认
          </button>
        </div>
      </div>
    </div>
  );
});
