/**
 * **渲染性能探针**（v4.2.7，供 verify:human 硬指标量化）。
 * 只在组件函数体里累加计数，不触发任何 React 状态更新，开销可忽略。
 */
type PerfName = 'PlayerStage' | 'LiveProgressStrip' | 'App' | 'DiscoverPage' | 'HudProgress';

const counts: Record<PerfName, number> = {
  PlayerStage: 0, LiveProgressStrip: 0, App: 0, DiscoverPage: 0, HudProgress: 0,
};

export interface PerfProbe {
  counts: Record<PerfName, number>;
  navSwitchStart: number;
  lastNavRenderMs: number;
}

const w = (typeof window !== 'undefined' ? window : null) as (Window & { __SBX_PERF__?: PerfProbe }) | null;
if (w && !w.__SBX_PERF__) {
  w.__SBX_PERF__ = { counts, navSwitchStart: 0, lastNavRenderMs: -1 };
}

export function bumpRender(name: PerfName): void {
  counts[name] += 1;
  if (w) {
    const p = w.__SBX_PERF__;
    if (p) p.counts[name] = counts[name];
  }
}
