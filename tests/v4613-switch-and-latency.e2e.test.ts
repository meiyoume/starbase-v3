import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { WatchPartyService } from '../src/main/watch-party/service';
import { PlaybackController } from '../src/main/playback/playback-controller';
import { QuarkService } from '../src/main/quark/service';
import { RateLimitedHttpClient } from '../src/main/net/http-client';
import { appError, fail, ok } from '../src/shared/types';
import type { PlaybackState } from '../src/shared/types';

const SERVER_SCRIPT = join(__dirname, '..', 'server', 'watch-together', 'server.mjs');
const SECRET = 'v4613-e2e-secret';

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

describe('v4.6.13 换集稳定性与高延迟同步收敛 E2E / 回归', () => {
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
    const d = mkdtempSync(join(tmpdir(), 'sb-v4613-'));
    tempDirs.push(d);
    return d;
  }

  it('① server.mjs 按最慢成员 RTT 动态放大屏障开播提前量（4G 高延迟 450ms → lead >= 650ms，低延迟保持 300ms）', async () => {
    const runScenario = async (roomId: string, peerRttMs: number): Promise<number> => {
      const a = new WebSocket(serverUrl);
      const b = new WebSocket(serverUrl);
      const msgsA: Array<Record<string, unknown>> = [];
      const msgsB: Array<Record<string, unknown>> = [];
      a.on('message', (d) => { try { msgsA.push(JSON.parse(d.toString())); } catch { /* */ } });
      b.on('message', (d) => { try { msgsB.push(JSON.parse(d.toString())); } catch { /* */ } });
      await Promise.all([
        new Promise<void>((res) => a.once('open', () => res())),
        new Promise<void>((res) => b.once('open', () => res())),
      ]);
      try {
        a.send(JSON.stringify({
          type: 'enter', v: 1, roomId, clientId: 'client_pc_0001', secret: SECRET,
          nickname: 'PC', mode: 'watching', caps: ['ready-barrier'], rttMs: 30,
        }));
        b.send(JSON.stringify({
          type: 'enter', v: 1, roomId, clientId: 'client_mb_0002', secret: SECRET,
          nickname: '手机', mode: 'watching', caps: ['ready-barrier'], rttMs: peerRttMs,
        }));
        await waitUntil(() => msgsA.some((m) => m['type'] === 'state_snapshot') && msgsB.some((m) => m['type'] === 'state_snapshot'), 2000);
        // 再通过 ping 上报一次 RTT
        b.send(JSON.stringify({ type: 'ping', clientTime: Date.now(), rttMs: peerRttMs }));
        await waitUntil(() => msgsB.some((m) => m['type'] === 'pong'), 2000);

        // 发起换集屏障
        a.send(JSON.stringify({
          type: 'media_change',
          playing: true,
          positionMs: 0,
          speed: 1,
          media: { kind: 'quark_share', shareUrl: 'https://pan.quark.cn/s/s1', title: '剧', episodeName: '01.mp4', sourceShareFid: 'f1', episodeIndex: 0 },
        }));
        await waitUntil(() => msgsA.some((m) => m['type'] === 'state' && !!m['barrierId']), 2000);
        const barrierMsg = msgsA.find((m) => m['type'] === 'state' && !!m['barrierId'])!;
        const bid = String(barrierMsg['barrierId']);
        a.send(JSON.stringify({ type: 'ready', barrierId: bid }));
        b.send(JSON.stringify({ type: 'ready', barrierId: bid }));
        await waitUntil(() => msgsA.some((m) => m['type'] === 'state' && m['op'] === 'play' && Number(m['startAtServerTime'] || 0) > 0), 2000);
        const release = msgsA.find((m) => m['type'] === 'state' && m['op'] === 'play' && Number(m['startAtServerTime'] || 0) > 0)!;
        return Number(release['startLeadMs'] || 0);
      } finally {
        a.close();
        b.close();
      }
    };

    const lowLead = await runScenario('RoomLeadLow00001', 25);
    const highLead = await runScenario('RoomLeadHigh0002', 450);
    expect(lowLead).toBe(300);
    // 450 * 1.15 + 160 = 678ms
    expect(highLead).toBeGreaterThanOrEqual(650);
    expect(highLead).toBeLessThanOrEqual(1200);
  }, 12_000);

  it('② WatchPartyService 连续同毫秒双发 play 去重（消除 mpv tick + IPC 重复广播）', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const svc = new WatchPartyService({
      userDataDir: makeDir(),
      log: () => { /* */ },
    });
    const priv = svc as unknown as {
      status: string;
      roomCode: string;
      activeProtocol: string;
      ws: { readyState: number; send: (s: string) => void };
      sendJson: (o: Record<string, unknown>) => void;
    };
    priv.status = 'connected';
    priv.roomCode = 'RoomDedupe01';
    priv.activeProtocol = 'starbase-sync';
    priv.ws = { readyState: 1, send: () => { /* */ } };
    priv.sendJson = (o) => { sent.push(o); };

    svc.notifyLocalControl('play', { positionSec: 42.1, paused: false, speed: 1 }, { force: true });
    svc.notifyLocalControl('play', { positionSec: 42.2, paused: false, speed: 1 }, { force: true });
    expect(sent.filter((m) => m['type'] === 'play').length).toBe(1);

    // 切换为 pause 必须立即放行，不被误去重
    svc.notifyLocalControl('pause', { positionSec: 42.3, paused: true, speed: 1 }, { force: true });
    expect(sent.filter((m) => m['type'] === 'pause').length).toBe(1);
  });

  it('③ PlaybackController 抑制起播瞬间 mpv 吐出 0.0s 导致的误报 seek pos=00:00，且屏障开播 <=500ms 不重 seek', async () => {
    const controls: Array<{ action: string; pos: number }> = [];
    const seeks: number[] = [];
    let curState: PlaybackState = {
      ready: true,
      playing: true,
      paused: false,
      positionSec: 138.6,
      durationSec: 1200,
      volume: 100,
      muted: false,
      speed: 1,
      width: 1920,
      height: 1080,
      fileLoaded: false,
      seeking: false,
      pausedForCache: false,
    };

    const fakeMpv = {
      getState: () => curState,
      setPaused: async (p: boolean) => { curState = { ...curState, paused: p }; },
      setSpeed: async (s: number) => { curState = { ...curState, speed: s }; return s; },
      seek: async (sec: number) => { seeks.push(sec); curState = { ...curState, positionSec: sec }; },
      onEvent: () => () => { /* */ },
    };
    const fakeWp = {
      isConnected: () => true,
      getState: () => ({ status: 'connected', protocol: 'starbase-sync', barrier: null, lateJoining: false, awaitingBarrierMedia: false, playback: null }),
      isApplyingRemoteControl: () => false,
      isHost: () => false,
      beginRemoteControl: () => { /* */ },
      endRemoteControl: () => { /* */ },
      notifyLocalBuffering: () => { /* */ },
      notifyLocalControl: (action: string, st: { positionSec: number }) => { controls.push({ action, pos: st.positionSec }); },
      getDriftTargetSec: () => null,
    };
    const ctrl = new PlaybackController({
      mainWindow: {} as never,
      mpv: fakeMpv as never,
      stage: { activeKind: () => 'mpv', setCenterOverlayActive: () => { /* */ } } as never,
      fxController: { stopAllWatches: () => { /* */ }, resetMediaSizeCache: () => { /* */ }, syncForCurrentMedia: async () => { /* */ } } as never,
      watchParty: fakeWp as never,
      log: () => { /* */ },
    });

    // 首帧建立基线 138.6s
    ctrl.onMpvStateTick(curState);
    // 下一帧 mpv 在 fileLoaded=false 时短暂吐出 0.0s → 绝不能上报 seek pos=00:00！
    curState = { ...curState, positionSec: 0, fileLoaded: false };
    ctrl.onMpvStateTick(curState);
    expect(controls.filter((c) => c.action === 'seek').length).toBe(0);

    // 屏障放行 play：当前位置 10.0s，目标 10.42s（差 420ms <= 500ms）→ 直接播不重 seek
    curState = { ...curState, paused: true, positionSec: 10.0, fileLoaded: true };
    ctrl.applyWatchPartyControl({
      action: 'play',
      playback: { paused: false, positionSec: 10.42, speed: 1, serverTime: Date.now(), updatedBy: '手机' },
      targetPositionSec: 10.42,
    });
    await wait(50);
    expect(seeks.length).toBe(0);
    expect(curState.paused).toBe(false);
  });

  it('④ QuarkService 转存遇过期 stoken/share_fid_token 时自动失效缓存、刷新令牌并重试成功', async () => {
    const dir = makeDir();
    const http = new RateLimitedHttpClient({ minIntervalMs: 0, maxRetries: 0 });
    const svc = new QuarkService({ userDataDir: dir, client: http, log: () => { /* */ } });

    let saveCalls = 0;
    let tokenCalls = 0;
    const seenStokens: string[] = [];
    const seenFidTokens: string[] = [];

    // 注入假 api 方法验证 refreshResolutionTokens 完整链路
    const api = svc.api as unknown as Record<string, unknown>;
    api['hasSession'] = () => true;
    api['shareTokenInfo'] = async () => {
      tokenCalls++;
      return ok({ stoken: `fresh-stoken-${tokenCalls}`, title: '凡人修仙传', author: 'up' });
    };
    api['shareDir'] = async (_sid: string, _st: string, pdir: string) => ok([
      {
        fid: 'ep-19', name: '019.mp4', isDir: false, sizeBytes: 1000, updatedAt: Date.now(),
        pdirFid: pdir, shareFidToken: `fresh-fid-tok-${tokenCalls}`,
      },
    ]);
    api['ensureDir'] = async () => ok('cache-dir-1');
    api['listDir'] = async () => ok([{ fid: 'cache-dir-1', name: '星幕缓存', isDir: true, sizeBytes: 0, updatedAt: Date.now(), pdirFid: '0' }]);
    api['saveShare'] = async (args: { stoken: string; fidTokenList?: Array<{ fid: string; share_fid_token: string }> }) => {
      saveCalls++;
      seenStokens.push(args.stoken);
      seenFidTokens.push(args.fidTokenList?.[0]?.share_fid_token ?? '');
      if (saveCalls === 1) {
        return fail(appError('NETWORK', 'stoken expired / invalid share_fid_token'));
      }
      return ok([{ fid: 'saved-cloud-19', name: '019.mp4' }]);
    };
    api['getDownloadUrl'] = async () => ok({
      url: 'https://cdn.example.com/019.mp4', fileName: '019.mp4', sizeBytes: 1000, transcode: [],
    });
    api['getPlayUrl'] = async () => fail(appError('NETWORK', 'unused'));

    // 模拟 20 分钟前打开过的浏览上下文与陈旧令牌
    const r = await svc.playShareFile({
      shareId: 'shExpired1',
      passcode: '',
      stoken: 'stale-stoken-old',
      shareTitle: '凡人修仙传',
      author: 'up',
      pdirFid: 'dir-s1',
      crumbs: [{ fid: '0', name: '根目录' }, { fid: 'dir-s1', name: 'Season 1' }],
      folders: [],
      videos: [{
        fid: 'ep-19', name: '019.mp4', sizeBytes: 1000, episode: 19, shareFidToken: 'stale-fid-tok-old',
      }],
      index: 0,
    });

    expect(r.ok).toBe(true);
    expect(saveCalls).toBe(2);
    expect(tokenCalls).toBe(1);
    expect(seenStokens).toEqual(['stale-stoken-old', 'fresh-stoken-1']);
    expect(seenFidTokens).toEqual(['stale-fid-tok-old', 'fresh-fid-tok-1']);
    await svc.dispose().catch(() => { /* */ });
  });
});
