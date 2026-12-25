/**
 * v4.6.17 回归测试：
 *  1. 换集防回弹保护窗（beginLocalMediaSwitch / notifyLocalMedia 期间在途旧集 play/pause/seek/snapshot 绝不把本机拽回上一集）；
 *  2. 直播跨端台名/ID 归一（cctv5plus → cctv5+，不与 cctv5 碰撞；cctvjilu → cctv9；cctvchild → cctv14；cctv4k → cctv16）；
 *  3. 直播一起看不进点播屏障暂停（收到 live_channel 屏障立刻放行/回报 ready，不冻结直播流）。
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  isSameWatchPartyMedia,
  normalizeLiveChannelKey,
  type WatchPartyMedia,
  type WatchPartyRemoteEvent,
} from '../src/shared/watch-party';
import { WatchPartyService } from '../src/main/watch-party/service';

class MockWs {
  static instances: MockWs[] = [];
  readyState = 0;
  readonly sent: Record<string, unknown>[] = [];
  private readonly listeners = new Map<string, Set<(ev: { data?: unknown }) => void>>();

  constructor(public readonly url: string) {
    MockWs.instances.push(this);
    queueMicrotask(() => {
      this.readyState = 1;
      this.emit('open', {});
    });
  }

  addEventListener(type: string, fn: (ev: { data?: unknown }) => void): void {
    let set = this.listeners.get(type);
    if (!set) { set = new Set(); this.listeners.set(type, set); }
    set.add(fn);
  }

  send(raw: string): void {
    try { this.sent.push(JSON.parse(raw) as Record<string, unknown>); } catch { /* */ }
  }

  close(): void {
    this.readyState = 3;
    this.emit('close', {});
  }

  serverPush(obj: Record<string, unknown>): void {
    this.emit('message', { data: JSON.stringify(obj) });
  }

  private emit(type: string, ev: { data?: unknown }): void {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const fn of [...set]) fn(ev);
  }
}

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), 'sb-v4617-'));
}

describe('① 跨端直播频道键归一（normalizeLiveChannelKey & isSameWatchPartyMedia）', () => {
  it('cctv5plus 精准匹配 CCTV-5+ 且绝不误撞 CCTV-5', () => {
    expect(normalizeLiveChannelKey('cctv:cctv5plus')).toBe('cctv5+');
    expect(normalizeLiveChannelKey('CCTV-5+ 体育赛事')).toBe('cctv5+');
    expect(normalizeLiveChannelKey('cctv:cctv5')).toBe('cctv5');
    expect(normalizeLiveChannelKey('CCTV-5 体育')).toBe('cctv5');
    expect(normalizeLiveChannelKey('cctv:cctv5plus')).not.toBe(normalizeLiveChannelKey('cctv:cctv5'));
  });

  it('非数字央视官网 slug 与中文台名精准互认（9/14/16）', () => {
    expect(normalizeLiveChannelKey('cctv:cctvjilu')).toBe('cctv9');
    expect(normalizeLiveChannelKey('CCTV-9 纪录')).toBe('cctv9');
    expect(normalizeLiveChannelKey('cctv:cctvchild')).toBe('cctv14');
    expect(normalizeLiveChannelKey('CCTV-14 少儿')).toBe('cctv14');
    expect(normalizeLiveChannelKey('cctv:cctv4k')).toBe('cctv16');
    expect(normalizeLiveChannelKey('CCTV-16 奥林匹克')).toBe('cctv16');
  });

  it('isSameWatchPartyMedia 跨端直播支持 channelId 与 title 交叉匹配', () => {
    const pcMedia: WatchPartyMedia = { kind: 'live', channelId: 'cctv:cctvjilu', title: 'CCTV-9 纪录' };
    const androidMedia: WatchPartyMedia = { kind: 'live', channelId: 'live_hash_9', title: 'CCTV-9 纪录' };
    const pcOnlyId: WatchPartyMedia = { kind: 'live', channelId: 'cctv:cctvjilu', title: '' };
    expect(isSameWatchPartyMedia(pcMedia, androidMedia)).toBe(true);
    expect(isSameWatchPartyMedia(pcOnlyId, androidMedia)).toBe(true);
    expect(
      isSameWatchPartyMedia(
        { kind: 'live', channelId: 'cctv:cctv5plus', title: 'CCTV-5+ 体育赛事' },
        { kind: 'live', channelId: 'cctv:cctv5', title: 'CCTV-5 体育' },
      ),
    ).toBe(false);
  });
});

describe('② 换集防回弹保护窗：点下一集绝不被在途旧集包拽回上一集', () => {
  it('beginLocalMediaSwitch 与 notifyLocalMedia 后，收到对端旧集 play/pause/snapshot 不触发 sync-media 回弹', async () => {
    MockWs.instances = [];
    const dir = makeTempDir();
    const events: WatchPartyRemoteEvent[] = [];
    const svc = new WatchPartyService({
      userDataDir: dir,
      wsImpl: MockWs as never,
      onRemoteEvent: (ev) => events.push(ev),
    });

    try {
      const ep1: WatchPartyMedia = {
        kind: 'quark-share', title: '凡人修仙传', shareId: 'sh123', passcode: '',
        episodeIndex: 0, episodeFid: 'ep-1', episodeName: 'S01E01.mp4',
      };
      const ep2: WatchPartyMedia = {
        kind: 'quark-share', title: '凡人修仙传', shareId: 'sh123', passcode: '',
        episodeIndex: 1, episodeFid: 'ep-2', episodeName: 'S01E02.mp4',
      };

      const joinP = svc.connect({
        code: 'RoomGuardTest01',
        serverUrl: 'ws://127.0.0.1:18999/sync',
        serverToken: 'sec',
        protocol: 'starbase-sync',
      });
      await new Promise((r) => setTimeout(r, 10));
      const ws = MockWs.instances[0]!;
      const enterMsg = ws.sent.find((m) => m['type'] === 'enter');
      const myId = String(enterMsg?.['clientId'] || 'pc-self');
      ws.serverPush({
        type: 'state_snapshot',
        roomId: 'RoomGuardTest01',
        seq: 10,
        serverNow: Date.now(),
        playing: true,
        basePosMs: 120_000,
        speed: 1,
        serverTime: Date.now(),
        media: {
          kind: 'quark_share', shareUrl: 'https://pan.quark.cn/s/sh123', passcode: '',
          title: '凡人修仙传', episodeName: 'S01E01.mp4', sourceShareFid: 'ep-1', episodeIndex: 0,
        },
        members: [
          { clientId: myId, nickname: 'PC', mode: 'watching' },
          { clientId: 'phone-1', nickname: '手机', mode: 'watching' },
        ],
      });
      await joinP;
      svc.notifyLocalMedia(ep1, { positionSec: 120, paused: false });
      events.length = 0;

      /* 用户点击下一集（t=0，开始转存第 2 集前即开启防回弹窗） */
      svc.beginLocalMediaSwitch();
      /* 转存期间对端发来旧第 1 集的在途 pause 与 liveAnchor 快照 */
      ws.serverPush({
        type: 'state',
        op: 'pause',
        seq: 11,
        from: { clientId: 'phone-1', nickname: '手机' },
        playing: false,
        basePosMs: 121_000,
        speed: 1,
        serverTime: Date.now(),
        media: {
          kind: 'quark_share', shareUrl: 'https://pan.quark.cn/s/sh123', passcode: '',
          title: '凡人修仙传', episodeName: 'S01E01.mp4', sourceShareFid: 'ep-1', episodeIndex: 0,
        },
      });
      ws.serverPush({
        type: 'state_snapshot',
        liveAnchor: true,
        roomId: 'RoomGuardTest01',
        seq: 12,
        serverNow: Date.now(),
        playing: true,
        basePosMs: 122_000,
        speed: 1,
        serverTime: Date.now(),
        media: {
          kind: 'quark_share', shareUrl: 'https://pan.quark.cn/s/sh123', passcode: '',
          title: '凡人修仙传', episodeName: 'S01E01.mp4', sourceShareFid: 'ep-1', episodeIndex: 0,
        },
        members: [
          { clientId: myId, nickname: 'PC', mode: 'watching' },
          { clientId: 'phone-1', nickname: '手机', mode: 'watching' },
        ],
      });
      /* 第 2 集起播上报 media_change 后，又到一条迟到的旧第 1 集 play 包 */
      svc.notifyLocalMedia(ep2, { positionSec: 0, paused: false });
      ws.serverPush({
        type: 'state',
        op: 'play',
        seq: 13,
        from: { clientId: 'phone-1', nickname: '手机' },
        playing: true,
        basePosMs: 123_000,
        speed: 1,
        serverTime: Date.now(),
        media: {
          kind: 'quark_share', shareUrl: 'https://pan.quark.cn/s/sh123', passcode: '',
          title: '凡人修仙传', episodeName: 'S01E01.mp4', sourceShareFid: 'ep-1', episodeIndex: 0,
        },
      });

      const syncMediaEvents = events.filter((e) => e.kind === 'sync-media');
      expect(syncMediaEvents).toHaveLength(0);
      expect(svc.getState().media).toEqual(ep2);
    } finally {
      svc.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('③ 直播一起看：不进点播屏障暂停，同台即刻上报 ready', () => {
  it('直播频道收到带 barrier 的 state 时不触发 pause 也不进入 lateJoining', async () => {
    MockWs.instances = [];
    const dir = makeTempDir();
    const controls: string[] = [];
    const svc = new WatchPartyService({
      userDataDir: dir,
      wsImpl: MockWs as never,
      onRemoteControl: (opts) => controls.push(opts.action),
    });

    try {
      const joinP = svc.connect({
        code: 'LiveRoomTest001',
        serverUrl: 'ws://127.0.0.1:18999/sync',
        serverToken: 'sec',
        protocol: 'starbase-sync',
      });
      await new Promise((r) => setTimeout(r, 10));
      const ws = MockWs.instances[0]!;
      const enterMsg = ws.sent.find((m) => m['type'] === 'enter');
      const myId = String(enterMsg?.['clientId'] || 'pc-self');
      ws.serverPush({
        type: 'state_snapshot',
        roomId: 'LiveRoomTest001',
        seq: 1,
        serverNow: Date.now(),
        playing: true,
        basePosMs: 0,
        speed: 1,
        serverTime: Date.now(),
        media: null,
        members: [
          { clientId: myId, nickname: 'PC', mode: 'idle' },
          { clientId: 'phone-1', nickname: '手机', mode: 'watching' },
        ],
      });
      await joinP;

      svc.notifyLocalMedia({ kind: 'live', channelId: 'cctv:cctvjilu', title: 'CCTV-9 纪录' }, { paused: false, positionSec: 0 });
      ws.sent.length = 0;

      /* 服务端对 media_change 回发了点播风格的 barrier */
      ws.serverPush({
        type: 'state',
        op: 'media_change',
        seq: 2,
        from: { clientId: myId, nickname: 'PC' },
        playing: false,
        basePosMs: 0,
        speed: 1,
        serverTime: Date.now(),
        barrierId: 'b-live-1',
        barrier: { ready: [], members: [myId, 'phone-1'], timeoutMs: 25_000 },
        media: { kind: 'live_channel', channelId: 'cctv:cctvjilu', channelName: 'CCTV-9 纪录' },
      });

      expect(svc.getState().barrier).toBeNull();
      expect(svc.getState().lateJoining).toBe(false);
      expect(controls).not.toContain('pause');
      expect(ws.sent.some((m) => m['type'] === 'ready' && m['barrierId'] === 'b-live-1')).toBe(true);
    } finally {
      svc.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
