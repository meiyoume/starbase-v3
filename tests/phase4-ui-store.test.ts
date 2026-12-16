import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createStore } from '../src/renderer/store/create-store';
import { playbackStore, playbackActions, liveMetaFingerprint } from '../src/renderer/store/playback-store';
import { uiStore, uiActions } from '../src/renderer/store/ui-store';
import type { PlaybackState } from '../src/shared/types';
import type { LivePlayMeta } from '../src/shared/ipc-contract';

const ROOT = join(__dirname, '..');
const readRaw = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');
const lineCount = (rel: string): number => readRaw(rel).split(/\r?\n/).length;

function makeMpvState(patch: Partial<PlaybackState> = {}): PlaybackState {
  return {
    playing: true,
    paused: false,
    ready: true,
    positionSec: 10,
    durationSec: 3600,
    width: 1920,
    height: 1080,
    volume: 80,
    muted: false,
    speed: 1,
    eof: false,
    title: 'Demo',
    ...patch,
  };
}

function makeLiveMeta(patch: Partial<LivePlayMeta> = {}): LivePlayMeta {
  return {
    channelId: 'cctv:cctv6',
    channelName: 'CCTV-6 电影',
    kind: 'cctv',
    index: 5,
    total: 20,
    qualityId: '1080p',
    qualities: [{ id: '1080p', label: '1080P', selected: true, requiresLogin: true }],
    volume: 70,
    muted: false,
    loggedIn: true,
    videoWidth: 1920,
    videoHeight: 1080,
    ...patch,
  };
}

describe('Phase 4 · 轻量 Store 行为与去重', () => {
  beforeEach(() => {
    playbackActions.resetAllForTest();
    uiActions.clearToasts();
  });

  it('createStore 在字段值未变时不触发订阅者重渲染', () => {
    const store = createStore({ count: 0, label: 'a' });
    let calls = 0;
    const off = store.subscribe(() => { calls += 1; });
    store.setState({ count: 0 });
    expect(calls).toBe(0);
    store.setState({ count: 1 });
    expect(calls).toBe(1);
    store.setState((prev) => ({ count: prev.count }));
    expect(calls).toBe(1);
    off();
  });

  it('playbackStore.applyMpvEvent 屏蔽纯 positionSec 4Hz 心跳，仅离散字段变化才通知', () => {
    let calls = 0;
    const off = playbackStore.subscribe(() => { calls += 1; });

    playbackActions.applyMpvEvent(makeMpvState({ positionSec: 10.0 }));
    expect(calls).toBe(1);
    expect(playbackActions.getLatestPositionSec()).toBe(10.0);

    // 连续 20 次纯进度推进：订阅者通知次数必须保持 1（零顶层重渲染）
    for (let i = 1; i <= 20; i++) {
      playbackActions.applyMpvEvent(makeMpvState({ positionSec: 10 + i * 0.25 }));
    }
    expect(calls).toBe(1);
    expect(playbackActions.getLatestPositionSec()).toBe(15);

    // 离散字段变化（paused: true）立刻触发一次通知
    playbackActions.applyMpvEvent(makeMpvState({ positionSec: 15.25, paused: true }));
    expect(calls).toBe(2);
    expect(playbackStore.getState().mpvState?.paused).toBe(true);
    off();
  });

  it('playbackStore.setLiveMeta 按完整指纹去重，相同 3s 轮询快照零通知', () => {
    let calls = 0;
    const off = playbackStore.subscribe(() => { calls += 1; });

    const m1 = makeLiveMeta();
    const m2 = makeLiveMeta();
    expect(liveMetaFingerprint(m1)).toBe(liveMetaFingerprint(m2));

    playbackActions.setLiveMeta(m1);
    expect(calls).toBe(1);
    playbackActions.setLiveMeta(m2);
    expect(calls).toBe(1);

    playbackActions.setLiveMeta(makeLiveMeta({ volume: 50 }));
    expect(calls).toBe(2);
    playbackActions.setLiveMeta(null);
    expect(calls).toBe(3);
    playbackActions.setLiveMeta(null);
    expect(calls).toBe(3);
    off();
  });

  it('统一 playSessionSeq 令牌单调递增，切片/退播即作废旧异步会话', () => {
    const s1 = playbackActions.enterPending('电影 A', 'discover');
    expect(playbackStore.getState().playing).toBe(true);
    expect(playbackStore.getState().parsing).toBe(true);
    expect(playbackStore.getState().playOrigin).toBe('discover');
    expect(playbackActions.currentPlaySession()).toBe(s1);

    const s2 = playbackActions.bumpPlaySession();
    expect(s2).toBeGreaterThan(s1);
    expect(playbackActions.currentPlaySession()).not.toBe(s1);
  });

  it('uiStore.pushError 将 AUTH 错误自动挂载「立即扫码登录」动作', () => {
    uiActions.pushError({ code: 'AUTH', message: '登录失效' });
    const items = uiStore.getState().toasts.items;
    expect(items.length).toBe(1);
    expect(items[0]?.action?.kind).toBe('quark-login');

    uiActions.pushError(new Error('普通网络超时'));
    const next = uiStore.getState().toasts.items;
    expect(next.length).toBe(1);
    expect(next[0]?.text).toContain('普通网络超时');
    expect(next[0]?.action).toBeUndefined();
  });
});

describe('Phase 4 · 瘦身规模与关键缺陷根治守卫', () => {
  it('四大巨型前端文件均已完成模块化瘦身', () => {
    expect(lineCount('src/renderer/app/EnhancePanel.tsx')).toBeLessThan(40);
    expect(lineCount('src/renderer/hud/Hud.tsx')).toBeLessThan(720);
    expect(lineCount('src/renderer/app/App.tsx')).toBeLessThan(600);
    expect(lineCount('src/renderer/app/DiscoverPage.tsx')).toBeLessThan(920);
  });

  it('深色主题持久化不再被初始化硬覆盖为 light', () => {
    const uiSrc = readRaw('src/renderer/store/ui-store.ts');
    expect(uiSrc).toContain("window.localStorage.getItem('starbase.theme')");
    expect(uiSrc).toContain('theme: readSavedTheme()');
    expect(readRaw('src/renderer/app/App.tsx')).not.toMatch(/useState<ThemeMode>\('light'\)/);
  });

  it('SharedEnhancePanel 修复按住对比原画异步竞态与卸载恢复', () => {
    const src = readRaw('src/renderer/player/SharedEnhancePanel.tsx');
    expect(src).toContain('compareSeqRef');
    expect(src).toContain('comparingRef');
    expect(src).toContain('if (!comparingRef.current || seq !== compareSeqRef.current || !base)');
    expect(src).toContain('if (comparingRef.current && savedRef.current)');
  });

  it('App 全局热键仅在播放态/直播态/全屏态拦截空格与方向键，且已删死函数 seekBy', () => {
    const src = readRaw('src/renderer/app/App.tsx');
    expect(src).toContain('const inPlayback = playing || fullscreen || nav === \'live\';');
    expect(src).toContain('if (!inPlayback) return;');
    expect(src).not.toContain('async function seekBy(');
    expect(src).not.toContain('visitedTabsRef.current.add(');
  });

  it('DiscoverPage 修复 8 项 UX 缺陷（返回重拉、看全部切 Tab、详情竞态、抽屉重置、独立 sid、稳定回调）', () => {
    const src = readRaw('src/renderer/app/DiscoverPage.tsx');
    // 1. 返回热门海报墙重拉列表
    expect(src).toContain('const backToHotWall = useCallback(');
    // 2. 搜索态点同分类重拉列表
    expect(src).toContain('if (hadQuery && cat === x) void loadList({ cat: x });');
    // 3. resetSignal 若原在搜索态则重拉热门列表
    expect(src).toContain('if (hadQuery) void loadList();');
    // 4. 抽屉「看全部」切到 pan Tab
    const seeAllAt = src.indexOf('onSeeAll:');
    expect(seeAllAt).toBeGreaterThan(-1);
    expect(src.slice(seeAllAt, seeAllAt + 300)).toContain("setResultTab('pan')");
    // 5. openDetail 带 detailSeq 竞态保护
    expect(src).toContain('const seq = ++detailSeq.current;');
    expect(src).toContain('if (seq !== detailSeq.current) return;');
    // 6. closeDetail 重置 panOpened 与 drawerPanStreaming
    const closeAt = src.indexOf('const closeDetail = useCallback');
    const closeBody = src.slice(closeAt, closeAt + 420);
    expect(closeBody).toContain('setPanOpened(false)');
    expect(closeBody).toContain('setDrawerPanStreaming(false)');
    // 7. runDrawerPan 保留 remainingSources 且每轮分配新 sid
    const drawerPanAt = src.indexOf('const runDrawerPan = useCallback');
    const drawerPanBody = src.slice(drawerPanAt, drawerPanAt + 2200);
    expect(drawerPanBody).toContain('remainingSources: lastRemaining');
    const loopAt = drawerPanBody.indexOf('for (let i = 0; i < cands.length; i++)');
    expect(drawerPanBody.slice(loopAt, loopAt + 300)).toContain('const sid = nextPanSearchId();');
    // 8. PosterCard 传稳定回调，删死函数 Field
    expect(src).toContain('onSelect={openDetail}');
    expect(src).toContain('onToggleFav={toggleFav}');
    expect(src).toContain('onPlayPan={heroSearchPan}');
    expect(src).not.toContain('function Field(');
  });

  it('QuarkPage 清除悬停整表重渲染、双发 status、并发重入与目录/搜索竞态', () => {
    const src = readRaw('src/renderer/app/QuarkPage.tsx');
    expect(src).not.toContain('hoverId');
    expect(src).not.toContain('searchOpen');
    expect(src).toContain('prevReloadSeedRef');
    expect(src).toContain('dirSeqRef');
    expect(src).toContain('searchSeqRef');
    expect(src).toContain('openingRef');
  });

  it('LivePage 增加切台序号保护、可取消限播轮询、visible 同步 railOpen 与节流音量', () => {
    const src = readRaw('src/renderer/app/LivePage.tsx');
    expect(src).toContain('const playSeqRef = useRef(0);');
    expect(src).toContain('if (seq !== playSeqRef.current || !visibleRef.current)');
    expect(src).toContain('[railOpen, props.visible]');
    expect(src).toContain('const pushVolume = useCallback(');
    expect(src).toContain('liveMetaFingerprint(');
  });
});
