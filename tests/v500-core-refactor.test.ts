/**
 * v5.0.0 双端底层重构（PC 端）核心回归测试：
 *  1. 缓存进度条全链路（mpv demuxer-cache-time → IPC currentKey → ProgressBar/LiveProgressStrip & HudProgress/Hud）；
 *  2. DriftController 确定性四级纠偏、起播保护窗、快速收敛窗与动态 seek 提前量；
 *  3. SyncSessionFsm 显式 6 态有限状态机（mediaEpoch、防回弹、互斥清理）；
 *  4. MediaSessionOrchestrator 统一媒体会话编排（切集/历史续播/网盘/步进/远端同步与失败自动收尾）。
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DriftController } from '../src/main/watch-party/drift-controller';
import { SyncSessionFsm } from '../src/main/watch-party/sync-fsm';
import { MediaSessionOrchestrator } from '../src/main/session/media-session-orchestrator';
import { ok, fail, appError } from '../src/shared/types';
import type { WatchPartyMedia } from '../src/shared/watch-party';

const ROOT = join(__dirname, '..');
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');

describe('v5.0.0 · PC 全链路缓存进度条', () => {
  it('mpv-engine 观测 demuxer-cache-time 与 demuxer-cache-duration 并写入 bufferedSec', () => {
    const src = read('src/main/stage/mpv-engine.ts');
    expect(src).toContain("'demuxer-cache-time'");
    expect(src).toContain("'demuxer-cache-duration'");
    expect(src).toContain('bufferedSec:');
  });

  it('ipc 状态泵 currentKey 纳入 0.5s 量化 bufferedSec（暂停预缓存也可推进）', () => {
    const src = read('src/main/ipc.ts');
    expect(src).toContain('Math.round((s.bufferedSec ?? 0) * 2)');
  });

  it('窗口 ProgressBar 常驻挂载缓冲条且 LiveProgressStrip 命令式推送 setBufferedRatio', () => {
    const pb = read('src/renderer/app/ProgressBar.tsx');
    const strip = read('src/renderer/app/LiveProgressStrip.tsx');
    expect(pb).toContain('data-role="progress-buffered"');
    expect(pb).not.toMatch(/\{buffRatio > 0 \?[\s\S]{0,120}data-role="progress-buffered"/);
    expect(strip).toContain('setBufferedRatio');
    expect(strip).toContain('bufferedSec');
  });

  it('全屏 HudProgress 具备缓冲条且 Hud 零重渲染直写 setBuffered', () => {
    const hp = read('src/renderer/player/HudProgress.tsx');
    const hud = read('src/renderer/hud/Hud.tsx');
    expect(hp).toContain('data-role="hud-progress-buffered"');
    expect(hp).toContain('setBuffered');
    expect(hud).toContain('setBuffered');
    expect(hud).toContain('bufferedSec');
  });
});

describe('v5.0.0 · DriftController 确定性追帧状态机', () => {
  it('四级纠偏阶梯：死区 / 极温和 ±4% / 克制 ±5~7% / ≥750ms 实测时延硬跳 + 冷却', () => {
    const dc = new DriftController();
    const base = {
      nowMs: 10_000,
      localPaused: false,
      localSpeed: 1,
      roomPaused: false,
      roomSpeed: 1,
      isRateNudging: false,
    };

    // <220ms 死区纯原速不动
    expect(dc.evaluateHeartbeat({ ...base, localPosSec: 100.0, targetPosSec: 100.20 })).toEqual({ kind: 'none' });

    // 220–500ms 极温和 +4%
    const gentle = dc.evaluateHeartbeat({ ...base, localPosSec: 100.0, targetPosSec: 100.35 });
    expect(gentle.kind).toBe('nudge_speed');
    if (gentle.kind === 'nudge_speed') expect(gentle.factor).toBeCloseTo(1.04, 3);

    // 500–1250ms 平滑追平（±6~11%，不触发 HLS 硬跳抽搐）
    const fast = dc.evaluateHeartbeat({ ...base, localPosSec: 100.0, targetPosSec: 100.66 });
    expect(fast.kind).toBe('nudge_speed');
    if (fast.kind === 'nudge_speed') {
      expect(fast.factor).toBeGreaterThanOrEqual(1.06);
      expect(fast.factor).toBeLessThanOrEqual(1.11);
    }

    // 实测 4K seek 耗时 1100ms → 自动补齐 1.1s 落位提前量
    dc.recordSeekLatency(1_100);
    expect(dc.computeSeekLeadSec(1)).toBeCloseTo(1.1, 2);

    // ≥1250ms 硬跳并触发 3.5s 冷却
    const hard = dc.evaluateHeartbeat({ ...base, localPosSec: 100.0, targetPosSec: 101.4 });
    expect(hard.kind).toBe('hard_seek');
    if (hard.kind === 'hard_seek') expect(hard.targetSec).toBeCloseTo(102.5, 1);

    // 冷却期内 1300ms 不再重复硬跳或改速率
    const inCool = dc.evaluateHeartbeat({ ...base, nowMs: 11_000, localPosSec: 100.0, targetPosSec: 101.3 });
    expect(inCool).toEqual({ kind: 'none' });

    // 冷却结束 + 快速收敛窗内 ≥1050ms 一步跳齐
    dc.noteFastSync(14_000);
    const fastSeek = dc.evaluateHeartbeat({ ...base, nowMs: 14_500, localPosSec: 100.0, targetPosSec: 101.1 });
    expect(fastSeek.kind).toBe('hard_seek');
  });

  it('起播保护窗准确屏蔽 0.0s 瞬态 pause 与 seek，且同位置本地 seek 3s 内免重跳', () => {
    const dc = new DriftController();
    dc.reset(5_000);
    expect(dc.isStartupPauseGlitch({
      nowMs: 6_000, posSec: 0.2, paused: true, fileLoaded: true, seeking: false, pausedForCache: false,
    })).toBe(true);
    expect(dc.isStartupSeekGlitch({
      nowMs: 6_000, posSec: 0.0, paused: false, fileLoaded: true, seeking: false, pausedForCache: false,
    })).toBe(true);
    expect(dc.isStartupSeekGlitch({
      nowMs: 8_500, posSec: 10.0, paused: false, fileLoaded: true, seeking: false, pausedForCache: false,
    })).toBe(false);

    dc.noteLocalSeek(120, 10_000);
    expect(dc.isRecentSameLocalSeek(120.5, 11_500)).toBe(true);
    expect(dc.isRecentSameLocalSeek(150.0, 11_500)).toBe(false);
    expect(dc.isRecentSameLocalSeek(120.5, 14_000)).toBe(false);
  });
});

describe('v5.0.0 · SyncSessionFsm 显式有限状态机', () => {
  const ep1: WatchPartyMedia = {
    kind: 'quark-share', title: '剧集', shareId: 'sh1', passcode: '', episodeIndex: 0, episodeFid: 'f1', episodeName: 'E01.mp4',
  };
  const ep2: WatchPartyMedia = {
    kind: 'quark-share', title: '剧集', shareId: 'sh1', passcode: '', episodeIndex: 1, episodeFid: 'f2', episodeName: 'E02.mp4',
  };

  it('状态转移自动清理互斥状态，绝不产生 barrier + lateJoining + peerBufferingHold 并存', () => {
    const fsm = new SyncSessionFsm();
    fsm.transitionToConnectedIdle();
    fsm.enterLateJoin();
    expect(fsm.phase).toBe('late_joining');
    expect(fsm.lateJoining).toBe(true);

    // 切入屏障自动退出 lateJoining
    fsm.enterBarrier({
      id: 'b1', participants: ['a', 'b'], ready: ['a'], timeoutAt: 99_999, targetPosSec: 0, awaitingMedia: false,
    });
    expect(fsm.phase).toBe('barrier_waiting');
    expect(fsm.lateJoining).toBe(false);
    expect(fsm.barrier?.id).toBe('b1');

    // 本地切集递增 mediaEpoch 并自动清空屏障
    const epoch1 = fsm.beginLocalMediaSwitch(ep1, 10_000);
    expect(epoch1).toBe(1);
    expect(fsm.phase).toBe('loading_media');
    expect(fsm.barrier).toBeNull();
    expect(fsm.lateJoining).toBe(false);
  });

  it('本地切集防回弹：保护窗内拦截旧集，服务端确认新集后立即解锁', () => {
    const fsm = new SyncSessionFsm();
    fsm.transitionToConnectedIdle();
    fsm.beginLocalMediaSwitch(ep1, 10_000, 6_500);

    // 在途旧集 play/pause/snapshot 均拦截
    expect(fsm.isStaleMediaDuringLocalSwitch(ep1, ep2, 'play', 11_000)).toBe(true);
    expect(fsm.isStaleMediaDuringLocalSwitch(ep1, ep2, 'snapshot', 11_000)).toBe(true);
    // 服务端回传新集 ep2 放行并解除保护窗
    expect(fsm.isStaleMediaDuringLocalSwitch(ep2, ep2, 'media_change', 11_000)).toBe(false);
    fsm.confirmLocalSwitchAck(ep2, ep2, 11_000);
    expect(fsm.phase).toBe('synced');
    expect(fsm.isStaleMediaDuringLocalSwitch(ep1, ep2, 'media_change', 11_500)).toBe(false);
  });
});

describe('v5.0.0 · MediaSessionOrchestrator 统一媒体会话编排', () => {
  const mkPrep = (index = 0) => ({
    title: '凡人修仙传',
    streamUrl: 'http://127.0.0.1:1234/s/1',
    fid: `fid-${index}`,
    episodes: [
      { fid: 'fid-0', name: 'E01.mp4', sizeBytes: 100, episode: 1 },
      { fid: 'fid-1', name: 'E02.mp4', sizeBytes: 100, episode: 2 },
    ],
    index,
    total: 2,
  });

  it('精确区分 episode_switch / history_resume / drive_play 意图，且全部在 t=0 启用防回弹', async () => {
    const beginLocalMediaSwitch = vi.fn();
    const playPrepared = vi.fn(async (prep, _seq, _opts) => ok(prep));
    let seq = 0;
    const playback = {
      beginPendingSession: () => ++seq,
      isSessionCurrent: (s: number) => s === seq,
      playPrepared,
      syncWatchPartyWhenReady: vi.fn(),
      playLiveChannel: vi.fn(),
    } as never;
    const watchParty = {
      isApplyingRemoteMedia: () => false,
      beginLocalMediaSwitch,
      abortPendingSync: vi.fn(),
    } as never;

    const orch = new MediaSessionOrchestrator({ playback, watchParty, log: () => {} });

    await orch.runQuarkPlay('切集', async () => ok(mkPrep(1)), undefined, { intent: 'episode_switch' });
    expect(beginLocalMediaSwitch).toHaveBeenCalledTimes(1);
    expect(playPrepared).toHaveBeenLastCalledWith(expect.anything(), 1, { episodeSwitch: true });

    await orch.runQuarkPlay('历史续播', async () => ok(mkPrep(1)), undefined, { intent: 'history_resume' });
    expect(beginLocalMediaSwitch).toHaveBeenCalledTimes(2);
    expect(playPrepared).toHaveBeenLastCalledWith(expect.anything(), 2, { episodeSwitch: false });

    await orch.runQuarkPlay('网盘播放', async () => ok(mkPrep(0)), undefined, { intent: 'drive_play' });
    expect(beginLocalMediaSwitch).toHaveBeenCalledTimes(3);
    expect(playPrepared).toHaveBeenLastCalledWith(expect.anything(), 3, { episodeSwitch: false });
  });

  it('远端直播同步支持规范化跨端频道名匹配，失败必然调用 abortPendingSync', async () => {
    const abortPendingSync = vi.fn();
    const playLiveChannel = vi.fn(async (id: string) => (
      id === 'cctv:cctv5plus'
        ? ok({ channelId: id, channelName: 'CCTV-5+ 体育赛事', kind: 'cctv', index: 5, total: 18, qualityId: '', qualities: [], volume: 80, muted: false, loggedIn: false, videoWidth: 1920, videoHeight: 1080 })
        : fail(appError('NETWORK', '拉流失败'))
    ));
    const live = {
      catalog: () => [
        { id: 'cctv:cctv5', name: 'CCTV-5 体育', kind: 'cctv' },
        { id: 'cctv:cctv5plus', name: 'CCTV-5+ 体育赛事', kind: 'cctv' },
      ],
    } as never;
    const orch = new MediaSessionOrchestrator({
      playback: { playLiveChannel } as never,
      live,
      watchParty: { abortPendingSync } as never,
      log: () => {},
    });

    const rOk = await orch.executeRemoteMediaSync({ kind: 'live', title: 'CCTV5+', channelId: 'android-hash-5plus' });
    expect(rOk.ok).toBe(true);
    expect(playLiveChannel).toHaveBeenCalledWith('cctv:cctv5plus');
    expect(abortPendingSync).not.toHaveBeenCalled();

    const rFail = await orch.executeRemoteMediaSync({ kind: 'live', title: '未知频道', channelId: 'unknown-1' });
    expect(rFail.ok).toBe(false);
    expect(abortPendingSync).toHaveBeenCalledTimes(1);
  });
});
