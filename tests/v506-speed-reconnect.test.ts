import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MpvEngine } from '../src/main/stage/mpv-engine';
import { PlaybackController } from '../src/main/playback/playback-controller';
import { WatchPartyService } from '../src/main/watch-party/service';
import type { WsEvent, WsLike } from '../src/main/watch-party/ws-client';

describe('v5.0.6 标称倍速隔离与一起看防掉线重连', () => {
  it('MpvEngine 软追帧只改 mpv 实际倍速，绝不污染对外 state.speed 且可完整复位', async () => {
    const eng = new MpvEngine({ mpvExePath: 'mpv.exe' });
    const setProps: Array<{ name: string; value: unknown }> = [];
    (eng as unknown as { setProp: (name: string, value: unknown) => Promise<void> }).setProp = async (name, value) => {
      setProps.push({ name, value });
    };

    await eng.setTransientSpeed(1.05);
    expect(eng.getState().speed).toBe(1);
    expect(eng.getActualSpeed()).toBe(1.05);
    expect(setProps.at(-1)).toEqual({ name: 'speed', value: 1.05 });

    /* 模拟 mpv 回报带浮点毛刺的 speed 属性事件，期间对外 state.speed 必须纹丝不动 */
    (eng as unknown as { applyProperty: (name: string, value: unknown) => void })
      .applyProperty('speed', 1.0499999523162842);
    expect(eng.getState().speed).toBe(1);
    expect(eng.getActualSpeed()).toBeCloseTo(1.05, 5);

    await eng.restoreNominalSpeed();
    expect(eng.getState().speed).toBe(1);
    expect(eng.getActualSpeed()).toBe(1);
    expect(setProps.at(-1)).toEqual({ name: 'speed', value: 1 });
  });

  it('PlaybackController 软追帧期间切集或退房自动复位 mpv 倍速，绝不把 1.05 写入标称倍速', async () => {
    const transientCalls: number[] = [];
    let restored = 0;
    let stateSpeed = 1;
    let actualSpeed = 1;
    const mpvMock = {
      getState: () => ({
        playing: true,
        paused: false,
        positionSec: 120,
        durationSec: 1200,
        bufferedSec: 180,
        volume: 100,
        muted: false,
        speed: stateSpeed,
        width: 3840,
        height: 2160,
        ready: true,
        fileLoaded: true,
        pausedForCache: false,
        seeking: false,
      }),
      getActualSpeed: () => actualSpeed,
      setSpeed: vi.fn(async (r: number) => {
        stateSpeed = r;
        actualSpeed = r;
        return r;
      }),
      setTransientSpeed: vi.fn(async (r: number) => {
        actualSpeed = r;
        transientCalls.push(r);
      }),
      restoreNominalSpeed: vi.fn(async () => {
        actualSpeed = stateSpeed;
        restored++;
      }),
      setPaused: vi.fn(async () => undefined),
      seek: vi.fn(async () => undefined),
    };
    const wpMock = {
      isConnected: () => true,
      getState: () => ({ status: 'connected', protocol: 'starbase-sync', barrier: null, lateJoining: false, awaitingBarrierMedia: false, playback: null }),
      beginRemoteControl: vi.fn(),
      endRemoteControl: vi.fn(),
      notifyLocalControl: vi.fn(),
      notifyLocalBuffering: vi.fn(),
      isApplyingRemoteControl: () => false,
      isAwaitingBarrierMedia: () => false,
      isHost: () => false,
    };
    const ctrl = new PlaybackController({
      mainWindow: { isDestroyed: () => true } as never,
      mpv: mpvMock as never,
      stage: { activeKind: () => 'mpv' } as never,
      fxController: {} as never,
      watchParty: wpMock as never,
      log: () => { /* */ },
    });

    /* 触发 320ms 偏差 → 进入 1.04x 极轻度无感微调（且房间传来旧版残留 1.05 会被自动归正为 1.0） */
    ctrl.applyWatchPartyControl({
      action: 'heartbeat',
      playback: { paused: false, positionSec: 120.32, speed: 1.05, serverTime: Date.now(), updatedBy: '对方' },
      targetPositionSec: 120.32,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(transientCalls).toEqual([1.04]);
    expect(mpvMock.setSpeed).not.toHaveBeenCalled();

    /* 此时断线/退出一起看必须立刻复位 mpv 实际倍速，且标称采样仍为 1 */
    ctrl.onWatchPartyDisconnected();
    expect(restored).toBeGreaterThanOrEqual(1);
    expect(actualSpeed).toBe(1);
    expect(ctrl.sampleReportPosition()?.speed).toBe(1);
  });

  it('MpvEngine.getLivePositionSec 按单调时钟外推当前播放毫秒，消除 IPC 采样滞后', async () => {
    const eng = new MpvEngine({ mpvExePath: 'mpv.exe' });
    (eng as unknown as { applyProperty: (name: string, value: unknown) => void }).applyProperty('idle-active', false);
    (eng as unknown as { applyProperty: (name: string, value: unknown) => void }).applyProperty('pause', false);
    (eng as unknown as { applyProperty: (name: string, value: unknown) => void }).applyProperty('duration', 1200);
    (eng as unknown as { applyProperty: (name: string, value: unknown) => void }).applyProperty('time-pos', 100.0);
    await new Promise((r) => setTimeout(r, 120));
    const live = eng.getLivePositionSec();
    expect(live).toBeGreaterThan(100.08);
    expect(live).toBeLessThan(100.5);
  });

  it('WatchPartyService 自动重连遇单次失败/断开不自杀，继续退避重试并最终恢复在线', async () => {
    vi.useFakeTimers();
    const dir = mkdtempSync(join(tmpdir(), 'sbx-wp-reconn-'));
    let attempt = 0;
    const sockets: FakeWs[] = [];

    class FakeWs implements WsLike {
      readyState = 0;
      readonly sent: string[] = [];
      private readonly listeners: Record<string, Array<(ev: WsEvent) => void>> = {
        open: [], message: [], error: [], close: [], activity: [],
      };
      readonly attemptIndex: number;

      constructor(_url: string) {
        this.attemptIndex = ++attempt;
        sockets.push(this);
        queueMicrotask(() => {
          if (this.attemptIndex === 2) {
            /* 第 1 次自动重连模拟网络瞬断：建连阶段直接 error + close */
            this.readyState = 3;
            this.emit('error', {});
            this.emit('close', { code: 1006, reason: 'net blip' });
            return;
          }
          this.readyState = 1;
          this.emit('open', {});
        });
      }

      addEventListener(type: 'open' | 'message' | 'error' | 'close' | 'activity', listener: (ev: WsEvent) => void): void {
        this.listeners[type]?.push(listener);
      }

      send(data: string): void {
        this.sent.push(data);
        const msg = JSON.parse(data) as Record<string, unknown>;
        if (msg['type'] === 'enter') {
          queueMicrotask(() => {
            this.emit('message', {
              data: JSON.stringify({
                type: 'state_snapshot',
                roomId: msg['roomId'],
                seq: 1,
                serverTime: Date.now(),
                serverNow: Date.now(),
                playing: false,
                basePosMs: 0,
                speed: 1.0499999523162842,
                media: null,
                members: [{ clientId: msg['clientId'], nickname: 'PC1', mode: 'idle', buffering: false }],
              }),
            });
          });
        }
      }

      close(code = 1000, reason = ''): void {
        if (this.readyState === 3) return;
        this.readyState = 3;
        this.emit('close', { code, reason });
      }

      forceDrop(): void {
        this.readyState = 3;
        this.emit('close', { code: 1006, reason: 'router nat reset' });
      }

      private emit(type: string, ev: WsEvent): void {
        for (const fn of [...(this.listeners[type] ?? [])]) fn(ev);
      }
    }

    try {
      const svc = new WatchPartyService({
        userDataDir: dir,
        wsImpl: FakeWs,
        log: () => { /* */ },
      });
      let disconnectedCount = 0;
      svc.setDisconnectedHandler(() => { disconnectedCount++; });

      const joinPromise = svc.connect({
        serverUrl: 'ws://127.0.0.1:8787',
        serverToken: 'tok-secret-1234',
        protocol: 'starbase-sync',
        code: 'RoomTest1234',
        nick: 'PC1',
      });
      await vi.advanceTimersByTimeAsync(50);
      const joined = await joinPromise;
      expect(joined.ok).toBe(true);
      expect(svc.getState().status).toBe('connected');
      expect(svc.getState().playback?.speed ?? 1).toBe(1);
      expect(attempt).toBe(1);

      /* 模拟路由器 NAT 静默断线 */
      const beforeDrop = disconnectedCount;
      sockets[0]!.forceDrop();
      expect(disconnectedCount).toBe(beforeDrop + 1);
      expect(svc.getState().status).toBe('reconnecting');

      /* 1.5s 后发起第 1 次重连（attempt #2），本次失败后必须保持 reconnecting 绝不放弃 */
      await vi.advanceTimersByTimeAsync(1_600);
      expect(attempt).toBe(2);
      expect(svc.getState().status).toBe('reconnecting');

      /* 再过 3s 发起第 2 次重连（attempt #3），成功恢复 connected */
      await vi.advanceTimersByTimeAsync(3_100);
      expect(attempt).toBe(3);
      expect(svc.getState().status).toBe('connected');

      svc.dispose();
    } finally {
      vi.useRealTimers();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
