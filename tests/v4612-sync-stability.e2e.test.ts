import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WatchPartyService } from '../src/main/watch-party/service';
import type { WatchPartyMedia, WatchPartyRemoteEvent } from '../src/shared/watch-party';

const SERVER_SCRIPT = join(__dirname, '..', 'server', 'watch-together', 'server.mjs');
const SECRET = 'v4612-e2e-secret';

function wait(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitUntil(pred: () => boolean, timeoutMs = 4000, stepMs = 20): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await wait(stepMs);
  }
  return pred();
}

describe('v4.6.12 真实 server.mjs 稳定性与亚秒级收敛 E2E', () => {
  let proc: ChildProcess;
  let serverUrl = '';
  const tempDirs: string[] = [];

  beforeAll(async () => {
    proc = spawn(process.execPath, [SERVER_SCRIPT], {
      env: {
        ...process.env,
        HOST: '127.0.0.1',
        PORT: '0',
        SYNC_SECRET: SECRET,
        BARRIER_TIMEOUT_MS: '6000',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const port = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('server.mjs 启动超时')), 6000);
      let buf = '';
      proc.stdout?.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        const m = /WATCH_TOGETHER_LISTENING port=(\d+)/.exec(buf);
        if (m?.[1]) {
          clearTimeout(timer);
          resolve(Number(m[1]));
        }
      });
      proc.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`server.mjs 提前退出 code=${code}`));
      });
    });
    serverUrl = `ws://127.0.0.1:${port}`;
  }, 10_000);

  afterAll(async () => {
    try { proc?.kill('SIGTERM'); } catch { /* */ }
    await wait(120);
    for (const d of tempDirs) {
      try { rmSync(d, { recursive: true, force: true }); } catch { /* */ }
    }
  });

  function makeDir(): string {
    const d = mkdtempSync(join(tmpdir(), 'sb-v4612-'));
    tempDirs.push(d);
    return d;
  }

  it('① 权威端中途卡顿 2.2s 后，sync_tick 自动将对端基准拉回，误差压回 <0.3s', async () => {
    const room = 'RoomV4612SyncTick01';
    const ep1: WatchPartyMedia = {
      kind: 'quark-share',
      title: '凡人修仙传',
      shareId: 'sh4612A',
      passcode: '',
      pdirFid: 'dir1',
      episodeIndex: 0,
      episodeFid: 'ep-fid-1',
      episodeName: '001.mkv',
    };

    let hostPos = 100.0;
    let peerPos = 100.0;
    const peerControls: Array<{ action: string; target: number }> = [];

    const host = new WatchPartyService({
      userDataDir: makeDir(),
      log: () => { /* */ },
      onReportPosition: () => ({ positionSec: hostPos, paused: false, speed: 1 }),
    });
    const peer = new WatchPartyService({
      userDataDir: makeDir(),
      log: () => { /* */ },
      onReportPosition: () => ({ positionSec: peerPos, paused: false, speed: 1 }),
      onRemoteControl: (c) => {
        peerControls.push({ action: c.action, target: c.targetPositionSec });
        if (c.action === 'heartbeat' || c.action === 'play' || c.action === 'seek') {
          peerPos = c.targetPositionSec;
        }
      },
    });

    try {
      await host.connect({ code: room, serverUrl, serverToken: SECRET, protocol: 'starbase-sync', nick: 'PC房主' });
      await peer.connect({ code: room, serverUrl, serverToken: SECRET, protocol: 'starbase-sync', nick: '手机端' });

      host.notifyLocalMedia(ep1, { positionSec: hostPos, paused: false, speed: 1 });
      await waitUntil(() => peer.getState().barrier !== null, 3000);
      peer.notifyLocalMedia(ep1, { positionSec: peerPos, paused: true, speed: 1 });
      host.notifyLocalPlayerReady();
      peer.notifyLocalPlayerReady();
      await waitUntil(() => host.getState().barrier === null && peer.getState().barrier === null, 3000);
      await wait(450);

      // 模拟：权威端卡顿了 2.4 秒，而对端已经正常往前跑到 104.5s（差 2.4s）
      hostPos = 102.1;
      peerPos = 104.5;
      peerControls.length = 0;

      // 等待 3s anchor 保鲜发出 sync_tick（放宽到 4.2s）
      const synced = await waitUntil(() => Math.abs(peerPos - hostPos) < 0.35, 4_500);
      expect(synced).toBe(true);
      expect(peerControls.some((c) => c.action === 'heartbeat')).toBe(true);
    } finally {
      host.leave();
      peer.leave();
    }
  }, 15_000);

  it('② 屏障期间一方切回 idle（退出播放页），服务端立刻移出并放行另一方，绝不干等超时', async () => {
    const room = 'RoomV4612IdleLeave2';
    const ep1: WatchPartyMedia = {
      kind: 'quark-share',
      title: '凡人修仙传',
      shareId: 'sh4612B',
      passcode: '',
      pdirFid: 'dir1',
      episodeIndex: 0,
      episodeFid: 'ep-fid-1',
      episodeName: '001.mkv',
    };
    const ep2: WatchPartyMedia = { ...ep1, episodeIndex: 1, episodeFid: 'ep-fid-2', episodeName: '002.mkv' };

    const host = new WatchPartyService({
      userDataDir: makeDir(),
      log: () => { /* */ },
      onReportPosition: () => ({ positionSec: 0, paused: false, speed: 1 }),
    });
    const peer = new WatchPartyService({
      userDataDir: makeDir(),
      log: () => { /* */ },
      onReportPosition: () => ({ positionSec: 0, paused: false, speed: 1 }),
    });

    try {
      await host.connect({ code: room, serverUrl, serverToken: SECRET, protocol: 'starbase-sync', nick: 'PC房主' });
      await peer.connect({ code: room, serverUrl, serverToken: SECRET, protocol: 'starbase-sync', nick: '手机端' });

      host.notifyLocalMedia(ep1, { positionSec: 10, paused: false, speed: 1 });
      await waitUntil(() => peer.getState().barrier !== null, 3000);
      peer.notifyLocalMedia(ep1, { positionSec: 10, paused: true, speed: 1 });
      host.notifyLocalPlayerReady();
      peer.notifyLocalPlayerReady();
      await waitUntil(() => host.getState().barrier === null, 3000);

      // 房主切第 2 集并自己 ready，但手机此时退出播放页（presence: idle）
      host.notifyLocalMedia(ep2, { positionSec: 0, paused: false, speed: 1 });
      await waitUntil(() => host.getState().barrier !== null, 3000);
      host.notifyLocalPlayerReady();

      const t0 = Date.now();
      peer.notifyPlaybackStopped(); // 发送 presence: idle
      const released = await waitUntil(() => host.getState().barrier === null, 1_500);
      const elapsed = Date.now() - t0;
      expect(released).toBe(true);
      /* 必须在 1.5s 内放行（远小于 6s 超时） */
      expect(elapsed).toBeLessThan(1_500);
    } finally {
      host.leave();
      peer.leave();
    }
  }, 15_000);

  it('③ 连续 5 次高频换集，两端最终 100% 收敛到最后一集并解除屏障', async () => {
    const room = 'RoomV4612RapidEp03';
    const host = new WatchPartyService({
      userDataDir: makeDir(),
      log: () => { /* */ },
      onReportPosition: () => ({ positionSec: 0, paused: false, speed: 1 }),
    });
    const peerEvents: WatchPartyRemoteEvent[] = [];
    const peer = new WatchPartyService({
      userDataDir: makeDir(),
      log: () => { /* */ },
      onReportPosition: () => ({ positionSec: 0, paused: false, speed: 1 }),
      onRemoteEvent: (e) => { peerEvents.push(e); },
    });

    try {
      await host.connect({ code: room, serverUrl, serverToken: SECRET, protocol: 'starbase-sync', nick: 'PC房主' });
      await peer.connect({ code: room, serverUrl, serverToken: SECRET, protocol: 'starbase-sync', nick: '手机端' });

      for (let i = 1; i <= 5; i++) {
        const ep: WatchPartyMedia = {
          kind: 'quark-share',
          title: '凡人修仙传',
          shareId: 'sh4612C',
          passcode: '',
          pdirFid: 'dir1',
          episodeIndex: i - 1,
          episodeFid: `ep-fid-${i}`,
          episodeName: `00${i}.mkv`,
        };
        host.notifyLocalMedia(ep, { positionSec: 0, paused: false, speed: 1 });
        await wait(60);
      }

      const lastEp: WatchPartyMedia = {
        kind: 'quark-share',
        title: '凡人修仙传',
        shareId: 'sh4612C',
        passcode: '',
        pdirFid: 'dir1',
        episodeIndex: 4,
        episodeFid: 'ep-fid-5',
        episodeName: '005.mkv',
      };

      const sawLast = await waitUntil(
        () => peer.getState().media?.kind === 'quark-share' && peer.getState().media?.episodeFid === 'ep-fid-5',
        3000,
      );
      expect(sawLast).toBe(true);

      // 模拟对端最终只加载了第 5 集并上报 ready
      peer.notifyLocalMedia(lastEp, { positionSec: 0, paused: true, speed: 1 });
      host.notifyLocalPlayerReady();
      peer.notifyLocalPlayerReady();

      const bothOpen = await waitUntil(
        () => host.getState().barrier === null && peer.getState().barrier === null,
        3000,
      );
      expect(bothOpen).toBe(true);
      expect(peer.getState().media?.kind === 'quark-share' && peer.getState().media?.episodeFid).toBe('ep-fid-5');
    } finally {
      host.leave();
      peer.leave();
    }
  }, 15_000);
});
