/**
 * 一起看 4 设备端到端联调（真实 server.mjs + MAX_ROOM_SIZE=8）：
 * 2 个 PC WatchPartyService + 2 个安卓协议客户端（复刻 SyncProtocol/WatchTogetherClient/Bridge 行为）。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { WatchPartyService } from '../src/main/watch-party/service';
import { NodeWebSocket, type WsLike } from '../src/main/watch-party/ws-client';
import {
  encodeStarbaseSyncInvite,
  type WatchPartyMedia,
  type WatchPartyRemoteEvent,
} from '../src/shared/watch-party';

const ROOT = resolve(__dirname, '..');
const SECRET = 'e2e-sync-secret-4dev';
const TEST_TIMEOUT = 20_000;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(fn: () => T | undefined | false, timeout = 4000, label = 'condition'): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v as T;
    if (Date.now() - t0 > timeout) throw new Error(`timeout waiting for ${label}`);
    await sleep(15);
  }
}

interface Relay {
  child: ChildProcess;
  url: string;
  stop: () => void;
}

async function startRelay(): Promise<Relay> {
  const serverPath = join(ROOT, 'server', 'watch-together', 'server.mjs');
  const child = spawn(process.execPath, [serverPath], {
    cwd: ROOT,
    env: { ...process.env, HOST: '127.0.0.1', PORT: '0', SYNC_SECRET: SECRET, MAX_ROOM_SIZE: '8' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const port = await new Promise<number>((res, rej) => {
    let buf = '';
    let err = '';
    const timer = setTimeout(() => rej(new Error(`relay start timeout: ${err}`)), 8000);
    child.stdout?.on('data', (d) => {
      buf += String(d);
      const m = /WATCH_TOGETHER_LISTENING port=(\d+)/.exec(buf);
      if (m) { clearTimeout(timer); res(Number(m[1])); }
    });
    child.stderr?.on('data', (d) => { err += String(d); });
    child.on('exit', (c) => { clearTimeout(timer); rej(new Error(`relay exited ${c}: ${err}`)); });
  });
  return {
    child,
    url: `ws://127.0.0.1:${port}/sync`,
    stop: () => { try { child.kill(); } catch { /* */ } },
  };
}

const EP1: WatchPartyMedia = {
  kind: 'quark-share',
  title: '测试剧',
  shareId: 'ShareEpTest01',
  passcode: '6688',
  pdirFid: 'dir-season-1',
  crumbs: [{ fid: 'dir-season-1', name: 'Season 1' }],
  episodeIndex: 2,
  episodeFid: 'src-fid-ep03',
  episodeName: '测试剧.S01E03.1080p.mp4',
};
const EP2: WatchPartyMedia = {
  ...EP1,
  episodeIndex: 3,
  episodeFid: 'src-fid-ep04',
  episodeName: '测试剧.S01E04.1080p.mp4',
};
const EP3: WatchPartyMedia = {
  ...EP1,
  episodeIndex: 4,
  episodeFid: 'src-fid-ep05',
  episodeName: '测试剧.S01E05.1080p.mp4',
};
const OLD_EP: WatchPartyMedia = {
  ...EP1,
  title: '上一场旧片',
  shareId: 'OldShare0001',
  pdirFid: '0',
  crumbs: [],
  episodeIndex: 0,
  episodeFid: 'old-fid-01',
  episodeName: '旧片01.mp4',
};

function toAndroidWire(m: WatchPartyMedia): Record<string, unknown> | null {
  if (m.kind === 'quark-share') {
    return {
      kind: 'quark_share',
      shareUrl: `https://pan.quark.cn/s/${m.shareId}`,
      passcode: m.passcode,
      title: m.title,
      episodeName: m.episodeName || '',
      sourceShareFid: m.episodeFid || '',
      episodeIndex: m.episodeIndex,
    };
  }
  if (m.kind === 'live') return { kind: 'live_channel', channelId: m.channelId, channelName: m.title };
  return null;
}

interface MemberWire {
  clientId: string;
  nickname: string;
  mode: 'watching' | 'idle';
  buffering: boolean;
}

interface SnapState {
  media: Record<string, unknown> | null;
  playing: boolean;
  basePosMs: number;
  speed: number;
  serverTime: number;
  seq: number;
  members: MemberWire[];
}

/** 复刻安卓 WatchTogetherClient + Bridge 的协议侧行为（JVM 侧另有纯 Kotlin 单测） */
class SimAndroid {
  readonly clientId = `android-${randomBytes(6).toString('hex')}`;
  ws: WebSocket | null = null;
  members: MemberWire[] = [];
  lastSeq = -1;
  connected = false;
  joined = false;
  watching = false;
  currentMedia: WatchPartyMedia | null = null;
  snap: SnapState | null = null;
  localPlaying = false;
  localPosMs = 0;
  localAtMs = 0;
  busy = false;
  pendingJoin: { media: WatchPartyMedia; startPosMs: number } | null = null;
  autoJoins: Array<{ media: WatchPartyMedia; startPosMs: number; at: number }> = [];
  applied: Array<{ op: string; at: number; basePosMs: number }> = [];
  autoSwitches: WatchPartyMedia[] = [];
  errors: string[] = [];
  sent: Array<Record<string, unknown>> = [];
  private onSnapshot?: (snap: SnapState) => void;

  constructor(readonly nickname: string) {}

  async join(url: string, roomId: string): Promise<SnapState> {
    this.ws = new WebSocket(url);
    this.sent = [];
    await new Promise<void>((res, rej) => {
      this.ws!.once('open', () => res());
      this.ws!.once('error', rej);
    });
    const snapPromise = new Promise<SnapState>((res) => { this.onSnapshot = res; });
    this.ws.on('message', (raw) => this.onMessage(String(raw)));
    this.ws.on('close', () => { this.connected = false; });
    this.ws.on('error', () => { /* close follows */ });
    this.connected = true;
    this.send({
      type: 'enter',
      v: 1,
      roomId,
      clientId: this.clientId,
      secret: SECRET,
      nickname: this.nickname,
      mode: this.watching ? 'watching' : 'idle',
    });
    const snap = await Promise.race([
      snapPromise,
      sleep(5000).then(() => { throw new Error('android join timeout'); }),
    ]);
    this.joined = true;
    return snap;
  }

  send(obj: Record<string, unknown>): void {
    this.sent.push({ ...obj, __at: Date.now() });
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(obj));
  }

  private expectedMs(s: SnapState | null): number {
    if (!s) return 0;
    if (!s.playing) return s.basePosMs;
    return s.basePosMs + Math.max(0, Date.now() - s.serverTime) * s.speed;
  }

  private currentPositionMs(): number {
    if (!this.localPlaying) return this.localPosMs;
    return this.localPosMs + Math.max(0, Date.now() - this.localAtMs);
  }

  private onMessage(raw: string): void {
    let msg: Record<string, unknown>;
    try { msg = JSON.parse(raw) as Record<string, unknown>; } catch { return; }
    const type = String(msg['type'] || '');
    if (type === 'pong' || type === 'ack') {
      if (type === 'ack') this.lastSeq = Math.max(this.lastSeq, Number(msg['seq'] || 0));
      return;
    }
    if (type === 'error') {
      this.errors.push(String(msg['code'] || msg['message'] || 'error'));
      return;
    }
    if (type === 'state_snapshot') {
      const snap: SnapState = {
        media: (msg['media'] as Record<string, unknown> | null) ?? null,
        playing: msg['playing'] === true,
        basePosMs: Number(msg['basePosMs'] || 0),
        speed: Number(msg['speed'] || 1),
        serverTime: Number(msg['serverTime'] || Date.now()),
        seq: Number(msg['seq'] || 0),
        members: Array.isArray(msg['members']) ? (msg['members'] as MemberWire[]) : [],
      };
      this.members = snap.members;
      this.snap = snap;
      this.lastSeq = Math.max(this.lastSeq, snap.seq);
      this.onSnapshot?.(snap);
      const peerWatching = snap.members.find((m) => m.clientId !== this.clientId && m.mode === 'watching');
      if (!this.watching && peerWatching && snap.media) {
        const media = decodeWireMedia(snap.media);
        if (media) this.scheduleAutoJoin(media, this.expectedMs(snap));
      }
      return;
    }
    if (type === 'peer_status') {
      this.members = Array.isArray(msg['members']) ? (msg['members'] as MemberWire[]) : [];
      if (this.snap) this.snap = { ...this.snap, members: this.members };
      return;
    }
    if (type === 'peer_watching') {
      const media = decodeWireMedia(msg['media']);
      if (!this.watching && media && !sameMedia(media, this.currentMedia)) {
        this.scheduleAutoJoin(media, this.expectedMs(this.snap));
      }
      return;
    }
    if (type === 'state') {
      const seq = Number(msg['seq'] || 0);
      if (seq <= this.lastSeq) return;
      this.lastSeq = seq;
      const members = Array.isArray(msg['members']) ? (msg['members'] as MemberWire[]) : this.members;
      this.members = members;
      const snap: SnapState = {
        media: (msg['media'] as Record<string, unknown> | null) ?? null,
        playing: msg['playing'] === true,
        basePosMs: Number(msg['basePosMs'] || 0),
        speed: Number(msg['speed'] || 1),
        serverTime: Number(msg['serverTime'] || Date.now()),
        seq,
        members,
      };
      this.snap = snap;
      const from = (msg['from'] ?? {}) as Record<string, unknown>;
      const fromId = String(from['clientId'] || '');
      const op = String(msg['op'] || '');
      if (fromId === this.clientId) return;
      const media = decodeWireMedia(msg['media']);
      if (media && !sameMedia(media, this.currentMedia)) {
        if (this.watching) {
          this.currentMedia = media;
          this.autoSwitches.push(media);
          this.localPlaying = snap.playing;
          this.localPosMs = snap.playing ? this.expectedMs(snap) : snap.basePosMs;
          this.localAtMs = Date.now();
        } else if (op === 'media_change' || op === 'play') {
          this.scheduleAutoJoin(media, this.expectedMs(snap));
        }
        return;
      }
      if (!this.watching || !media) return;
      if (op === 'pause') {
        this.localPlaying = false;
        this.localPosMs = snap.basePosMs;
        this.localAtMs = Date.now();
      } else if (op === 'play') {
        this.localPlaying = true;
        this.localPosMs = snap.playing ? this.expectedMs(snap) : snap.basePosMs;
        this.localAtMs = Date.now();
      } else if (op === 'seek') {
        this.localPlaying = snap.playing;
        this.localPosMs = snap.playing ? this.expectedMs(snap) : snap.basePosMs;
        this.localAtMs = Date.now();
      } else if (op === 'speed') {
        this.localPlaying = snap.playing;
        this.localPosMs = snap.playing ? this.expectedMs(snap) : snap.basePosMs;
        this.localAtMs = Date.now();
      } else if (op === 'media_change') {
        if (!this.localPlaying) this.localPlaying = snap.playing;
      }
      this.applied.push({ op, at: Date.now(), basePosMs: snap.basePosMs });
    }
  }

  private scheduleAutoJoin(media: WatchPartyMedia, startPosMs: number): void {
    if (this.busy) { this.pendingJoin = { media, startPosMs }; return; }
    void this.runAutoJoin(media, startPosMs);
  }

  private async runAutoJoin(media: WatchPartyMedia, startPosMs: number): Promise<void> {
    this.busy = true;
    this.autoJoins.push({ media, startPosMs, at: Date.now() });
    await sleep(40); // 模拟解析分享/转存耗时
    if (!this.connected) { this.busy = false; return; }
    const snap = this.snap;
    /* 真实安卓在协程里用最新 state 计算起播点：media_change 后紧跟的 play 进度会生效 */
    const latestPos = snap && snap.media && sameMedia(decodeWireMedia(snap.media), media)
      ? this.expectedMs(snap)
      : startPosMs;
    this.watching = true;
    this.currentMedia = media;
    this.localPlaying = snap?.playing ?? true;
    this.localPosMs = this.localPlaying ? latestPos : latestPos;
    this.localAtMs = Date.now();
    this.send({ type: 'presence', mode: 'watching' });
    this.busy = false;
    const next = this.pendingJoin;
    this.pendingJoin = null;
    if (next && !sameMedia(next.media, this.currentMedia)) void this.runAutoJoin(next.media, next.startPosMs);
  }

  localStartMedia(media: WatchPartyMedia, posMs: number): void {
    this.watching = true;
    this.currentMedia = media;
    this.localPlaying = true;
    this.localPosMs = posMs;
    this.localAtMs = Date.now();
    this.send({ type: 'presence', mode: 'watching' });
    this.send({ type: 'media_change', media: toAndroidWire(media), playing: true });
    this.send({ type: 'play', positionMs: posMs, speed: 1 });
  }

  localSwitchMedia(media: WatchPartyMedia, posMs: number): void {
    this.currentMedia = media;
    this.localPlaying = true;
    this.localPosMs = posMs;
    this.localAtMs = Date.now();
    this.send({ type: 'media_change', media: toAndroidWire(media), playing: true });
    this.send({ type: 'play', positionMs: posMs, speed: 1 });
  }

  localPause(): void {
    const pos = Math.round(this.currentPositionMs());
    this.localPlaying = false;
    this.localPosMs = pos;
    this.localAtMs = Date.now();
    this.send({ type: 'pause', positionMs: pos });
  }

  localPlay(): void {
    const pos = Math.round(this.currentPositionMs());
    this.localPlaying = true;
    this.localPosMs = pos;
    this.localAtMs = Date.now();
    this.send({ type: 'play', positionMs: pos, speed: 1 });
  }

  localSeek(posMs: number): void {
    this.localPosMs = posMs;
    this.localAtMs = Date.now();
    this.send({ type: 'seek', positionMs: posMs });
  }

  localSpeed(speed: number): void {
    this.send({ type: 'speed', speed });
  }

  disconnect(): void {
    this.connected = false;
    this.joined = false;
    try { this.ws?.close(); } catch { /* */ }
    this.ws = null;
  }

  async reconnect(url: string, roomId: string): Promise<SnapState> {
    this.autoJoins = [];
    this.applied = [];
    if (this.watching) {
      /* 安卓重连后由 PlayerScreen/桥接重建当前媒体 */
      const media = this.currentMedia;
      this.watching = false;
      this.currentMedia = null;
      const snap = await this.join(url, roomId);
      if (media) {
        this.watching = true;
        this.currentMedia = media;
        this.localPlaying = true;
        this.localPosMs = this.expectedMs(snap);
        this.localAtMs = Date.now();
        this.send({ type: 'presence', mode: 'watching' });
      }
      return snap;
    }
    return this.join(url, roomId);
  }
}

function sameMedia(a: WatchPartyMedia | null, b: WatchPartyMedia | null): boolean {
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === 'quark-share' && b.kind === 'quark-share') {
    if (a.shareId !== b.shareId) return false;
    if (a.episodeFid && b.episodeFid) return a.episodeFid === b.episodeFid;
    if (a.episodeName && b.episodeName) return a.episodeName === b.episodeName;
    return a.episodeIndex === b.episodeIndex;
  }
  if (a.kind === 'live' && b.kind === 'live') return a.channelId === b.channelId;
  return a.kind === 'local' && b.kind === 'local' && a.title === b.title;
}

function decodeWireMedia(raw: unknown): WatchPartyMedia | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (o['kind'] === 'quark_share') {
    const m = /pan\.quark\.cn\/s\/([A-Za-z0-9]+)/i.exec(String(o['shareUrl'] || ''));
    if (!m?.[1]) return null;
    return {
      kind: 'quark-share',
      title: String(o['title'] || ''),
      shareId: m[1],
      passcode: String(o['passcode'] || ''),
      episodeIndex: Number(o['episodeIndex'] || 0),
      ...(o['sourceShareFid'] ? { episodeFid: String(o['sourceShareFid']) } : {}),
      ...(o['episodeName'] ? { episodeName: String(o['episodeName']) } : {}),
    };
  }
  if (o['kind'] === 'live_channel') {
    return { kind: 'live', channelId: String(o['channelId'] || ''), title: String(o['channelName'] || '') };
  }
  return null;
}

interface PcHarness {
  svc: WatchPartyService;
  dir: string;
  events: WatchPartyRemoteEvent[];
  controls: Array<{ action: string; at: number; targetSec: number; paused: boolean }>;
  sent: Array<Record<string, unknown> & { __at: number }>;
  player: {
    media: WatchPartyMedia | null;
    playing: boolean;
    posSec: number;
    at: number;
    speed: number;
  };
  positionNow: () => number;
  followRoomMedia: (media: WatchPartyMedia, opts?: { readyDelayMs?: number }) => Promise<void>;
  dispose: () => void;
}

function makePc(root: string, nick: string, opts: { autoFollow?: boolean } = {}): PcHarness {
  const autoFollow = opts.autoFollow !== false;
  const dir = mkdtempSync(join(root, 'pc-'));
  const events: WatchPartyRemoteEvent[] = [];
  const controls: PcHarness['controls'] = [];
  const sent: PcHarness['sent'] = [];
  class TrackedWs implements WsLike {
    private readonly inner: NodeWebSocket;
    constructor(url: string) {
      this.inner = new NodeWebSocket(url);
    }
    get readyState(): number { return this.inner.readyState; }
    send(data: string): void {
      try { sent.push({ ...(JSON.parse(data) as Record<string, unknown>), __at: Date.now() }); } catch { /* */ }
      this.inner.send(data);
    }
    close(code?: number, reason?: string): void { this.inner.close(code, reason); }
    addEventListener(type: 'open' | 'message' | 'error' | 'close', fn: (ev: { readonly data?: unknown }) => void): void {
      this.inner.addEventListener(type, fn);
    }
  }
  let svcRef: WatchPartyService | null = null;
  const player: PcHarness['player'] = { media: null, playing: false, posSec: 0, at: Date.now(), speed: 1 };
  const positionNow = (): number => {
    if (!player.playing) return player.posSec;
    return player.posSec + Math.max(0, (Date.now() - player.at) / 1000) * player.speed;
  };
  const followRoomMedia = async (media: WatchPartyMedia, opts?: { readyDelayMs?: number }): Promise<void> => {
    await sleep(opts?.readyDelayMs ?? 40);
    const pb = svcRef?.getState().playback;
    const target = pb
      ? Math.max(0, pb.positionSec + (pb.paused ? 0 : ((Date.now() + svcRef!.getState().clockOffsetMs - pb.serverTime) / 1000) * pb.speed))
      : 0;
    player.media = media;
    player.playing = !pb?.paused;
    player.posSec = target;
    player.at = Date.now();
    player.speed = pb?.speed ?? 1;
    /* 真实 PC 起播后会调用 notifyLocalMedia(startSec) 再等首帧对齐；同片在抑制窗内不会反弹 media_change */
    svcRef?.notifyLocalMedia(media, { positionSec: target, paused: !player.playing, speed: player.speed });
    svcRef?.syncAfterRemoteMediaReady();
  };
  const svc = new WatchPartyService({
    userDataDir: dir,
    wsImpl: TrackedWs as unknown as new (url: string) => WsLike,
    log: () => { /* */ },
    onRemoteEvent: (ev) => {
      events.push(ev);
      if (autoFollow && ev.kind === 'sync-media' && ev.media) {
        const media = ev.media;
        setTimeout(() => {
          void followRoomMedia(media);
        }, 0);
      }
    },
    onRemoteControl: (c) => {
      controls.push({ action: c.action, at: Date.now(), targetSec: c.targetPositionSec, paused: c.playback.paused });
      if (c.action === 'pause') {
        player.playing = false;
        player.posSec = c.targetPositionSec;
        player.at = Date.now();
      } else if (c.action === 'play' || c.action === 'seek' || c.action === 'heartbeat') {
        player.playing = !c.playback.paused;
        player.posSec = c.targetPositionSec;
        player.at = Date.now();
        player.speed = c.playback.speed;
      }
    },
  });
  svcRef = svc;
  return {
    svc,
    dir,
    events,
    controls,
    sent,
    player,
    positionNow,
    followRoomMedia,
    dispose: () => { svc.dispose(); try { rmSync(dir, { recursive: true, force: true }); } catch { /* */ } },
  };
}

function inviteFor(relay: Relay, roomId: string, nick: string): string {
  return encodeStarbaseSyncInvite({ serverUrl: relay.url, secret: SECRET, roomId, inviterName: nick });
}

async function connectPc(h: PcHarness, relay: Relay, roomId: string, nick: string): Promise<void> {
  const r = await h.svc.connect({ code: inviteFor(relay, roomId, nick), nick });
  if (!r.ok) throw new Error(`PC connect failed: ${r.error.message}`);
}

const tempRoot = mkdtempSync(join(tmpdir(), 'sb-wp-e2e-'));
const harnesses: PcHarness[] = [];
let relay: Relay;

function newPc(nick: string, opts: { autoFollow?: boolean } = {}): PcHarness {
  const h = makePc(tempRoot, nick, opts);
  harnesses.push(h);
  return h;
}
function newPhone(nick: string): SimAndroid {
  return new SimAndroid(nick);
}

beforeAll(async () => {
  relay = await startRelay();
});

afterAll(() => {
  try { relay?.stop(); } catch { /* */ }
  for (const h of harnesses) h.dispose();
  try { rmSync(tempRoot, { recursive: true, force: true }); } catch { /* */ }
});

describe('一起看 4 设备端到端联调（真实 server.mjs / MAX_ROOM_SIZE=8）', () => {
  it('4 台设备同房成功、成员列表均为 4 且保留观影/待机态', async () => {
    const roomId = 'Room4DevJoin01';
    const pc1 = newPc('我方电脑');
    const pc2 = newPc('对方电脑');
    const ph1 = newPhone('我方手机');
    const ph2 = newPhone('对方手机');
    await Promise.all([
      connectPc(pc1, relay, roomId, '我方电脑'),
      connectPc(pc2, relay, roomId, '对方电脑'),
      ph1.join(relay.url, roomId),
      ph2.join(relay.url, roomId),
    ]);
    for (const c of [pc1, pc2]) {
      await waitFor(() => c.svc.getState().members.length === 4, 4000, 'pc members=4');
      expect(c.svc.getState().members).toHaveLength(4);
    }
    await waitFor(() => ph1.members.length === 4 && ph2.members.length === 4, 4000, 'phone members=4');
    expect(ph1.members.map((m) => m.nickname).sort()).toEqual(['对方手机', '对方电脑', '我方手机', '我方电脑'].sort());
    expect(ph2.members).toHaveLength(4);
    /* PC 端成员解析必须保留 mode，供 UI 显示 正在观影 / 在线待机 */
    const members = pc1.svc.getState().members as Array<Record<string, unknown>>;
    expect(members.every((m) => m['mode'] === 'idle' || m['mode'] === 'watching')).toBe(true);
    for (const x of [pc1, pc2]) x.svc.leave();
    ph1.disconnect();
    ph2.disconnect();
  }, TEST_TIMEOUT);

  it('PC 先播片再入房（房间残留旧媒体 + 其它设备待机）→ 推送当前片与真实进度，手机端挂起旧片被纠正', async () => {
    const roomId = 'RoomStalePush01';
    const phone = newPhone('待机手机');
    const oldPc = newPc('旧片电脑');
    const pc = newPc('先播电脑');
    await phone.join(relay.url, roomId);
    /* 制造房间残留旧媒体：旧片电脑播过 OLD_EP，随后离场/待机，room.state.media 仍残留 */
    await connectPc(oldPc, relay, roomId, '旧片电脑');
    oldPc.svc.notifyLocalMedia(OLD_EP, { positionSec: 10, paused: false, speed: 1 });
    await waitFor(() => phone.currentMedia && sameMedia(phone.currentMedia, OLD_EP), 3000, 'phone joins old ep');
    oldPc.svc.leave();
    await sleep(80);
    await waitFor(() => phone.members.length === 1, 3000, 'old pc left');

    /* 待机手机重置为 idle，与真实“旧媒体残留在房间”一致 */
    phone.watching = false;
    phone.currentMedia = null;
    phone.localPlaying = false;
    phone.autoJoins = [];
    phone.send({ type: 'presence', mode: 'idle' });
    await sleep(60);

    /* PC 已在本机播放 EP1 到 42s，然后才进房（此时房间里只有待机手机 + 旧 media） */
    pc.svc.notifyLocalMedia(EP1, { positionSec: 42, paused: false, speed: 1 });
    await connectPc(pc, relay, roomId, '先播电脑');

    await waitFor(
      () => phone.autoJoins.some((j) => sameMedia(j.media, EP1)),
      3000,
      'phone auto join EP1',
    );
    const join = phone.autoJoins.find((j) => sameMedia(j.media, EP1))!;
    expect(join.media.title).toBe('测试剧');
    expect(join.startPosMs).toBeGreaterThanOrEqual(41_000);
    expect(join.startPosMs).toBeLessThanOrEqual(46_000);
    expect(pc.svc.getState().media && sameMedia(pc.svc.getState().media, EP1)).toBe(true);

    pc.svc.leave();
    oldPc.svc.leave();
    phone.disconnect();
  }, TEST_TIMEOUT);

  it('PC 先开播再入空房 → 手机端收到同一集并带当前播放秒数（非 0）', async () => {
    const roomId = 'RoomPcFirst0001';
    const pc = newPc('先播电脑');
    const phone = newPhone('手机待机');
    await phone.join(relay.url, roomId);
    pc.svc.notifyLocalMedia(EP1, { positionSec: 42, paused: false, speed: 1 });
    await connectPc(pc, relay, roomId, '先播电脑');
    await waitFor(() => phone.autoJoins.some((j) => sameMedia(j.media, EP1)), 3000, 'phone auto join');
    const join = phone.autoJoins.find((j) => sameMedia(j.media, EP1))!;
    expect(join.startPosMs).toBeGreaterThanOrEqual(41_000);
    expect(join.startPosMs).toBeLessThanOrEqual(46_000);
    const mediaChange = pc.sent.find((m) => m['type'] === 'media_change');
    const play = pc.sent.find((m) => m['type'] === 'play');
    expect(mediaChange).toBeTruthy();
    expect(play).toBeTruthy();
    expect(Number(play?.['positionMs'])).toBeGreaterThanOrEqual(41_000);
    pc.svc.leave();
    phone.disconnect();
  }, TEST_TIMEOUT);

  it('手机开播夸克多文件夹剧集 → PC 端拉起同一集；暂停/继续/拖动/切集 1 秒内精准同步且零回声', async () => {
    const roomId = 'RoomPhoneFirst1';
    const pc = newPc('电脑');
    const phone = newPhone('手机');
    const phone2 = newPhone('手机2');
    await connectPc(pc, relay, roomId, '电脑');
    await phone.join(relay.url, roomId);
    await phone2.join(relay.url, roomId);

    const t0 = Date.now();
    phone.localStartMedia(EP2, 35_000);
    await waitFor(() => pc.events.some((e) => e.kind === 'sync-media' && e.media && sameMedia(e.media, EP2)), 1500, 'pc sync-media EP2');
    const syncEv = pc.events.find((e) => e.kind === 'sync-media' && e.media && sameMedia(e.media, EP2))!;
    expect(syncEv.media?.kind).toBe('quark-share');
    if (syncEv.media?.kind === 'quark-share') {
      expect(syncEv.media.episodeFid).toBe(EP2.episodeFid);
      expect(syncEv.media.episodeName).toBe(EP2.episodeName);
      expect(syncEv.media.episodeIndex).toBe(EP2.episodeIndex);
    }
    await waitFor(() => pc.player.media && sameMedia(pc.player.media, EP2), 2000, 'pc player opens EP2');
    await waitFor(() => pc.controls.some((c) => c.action === 'play' || c.action === 'seek'), 1500, 'pc aligned');

    /* 手机暂停 → PC 1 秒内收到 pause */
    const tPause = Date.now();
    phone.localPause();
    await waitFor(() => pc.controls.some((c) => c.action === 'pause' && c.at >= tPause), 1000, 'pc pause <1s');
    expect(pc.player.playing).toBe(false);

    /* 手机继续 → PC 1 秒内收到 play */
    const tPlay = Date.now();
    phone.localPlay();
    await waitFor(() => pc.controls.some((c) => c.action === 'play' && c.at >= tPlay), 1000, 'pc play <1s');
    expect(pc.player.playing).toBe(true);

    /* 手机拖进度到 120s → PC 1 秒内 seek */
    const tSeek = Date.now();
    phone.localSeek(120_000);
    await waitFor(() => pc.controls.some((c) => c.action === 'seek' && c.at >= tSeek && Math.abs(c.targetSec - 120) < 1.5), 1000, 'pc seek <1s');

    /* PC 拖进度到 200s（用户显式动作 force=true）→ 手机 1 秒内应用 seek */
    const tPcSeek = Date.now();
    pc.svc.notifyLocalControl('seek', { positionSec: 200, paused: false, speed: 1 }, { force: true });
    await waitFor(() => phone.applied.some((a) => a.op === 'seek' && a.at >= tPcSeek && Math.abs(a.basePosMs - 200_000) < 1500), 1000, 'phone seek <1s');

    /* PC 暂停 → 手机 1 秒内应用 pause，且手机不回发 pause/play 形成回声 */
    const sentBefore = phone.sent.length;
    const tPcPause = Date.now();
    pc.svc.notifyLocalControl('pause', { positionSec: 200, paused: true, speed: 1 }, { force: true });
    await waitFor(() => phone.applied.some((a) => a.op === 'pause' && a.at >= tPcPause), 1000, 'phone pause <1s');
    await sleep(300);
    const phoneEcho = phone.sent.slice(sentBefore).filter((m) => m['type'] === 'pause' || m['type'] === 'play' || m['type'] === 'seek');
    expect(phoneEcho).toHaveLength(0);

    /* 手机切集到 EP3 → PC 收到新片 sync-media 且不反弹旧片 */
    const pcSentBefore = pc.sent.length;
    phone.localSwitchMedia(EP3, 5_000);
    await waitFor(() => pc.events.some((e) => e.kind === 'sync-media' && e.media && sameMedia(e.media, EP3)), 1500, 'pc sync-media EP3');
    await sleep(300);
    const pcEcho = pc.sent.slice(pcSentBefore).filter((m) => m['type'] === 'media_change');
    expect(pcEcho).toHaveLength(0);

    pc.svc.leave();
    phone.disconnect();
    phone2.disconnect();
  }, TEST_TIMEOUT);

  it('两台待机设备上下线/断线重连 → 两台观影设备零误停、零断同步', async () => {
    const roomId = 'RoomIdleChurn01';
    const pcWatch = newPc('观影电脑');
    const phoneWatch = newPhone('观影手机');
    const pcIdle = newPc('待机电脑', { autoFollow: false });
    const phoneIdle = newPhone('待机手机');
    await connectPc(pcWatch, relay, roomId, '观影电脑');
    await phoneWatch.join(relay.url, roomId);
    await connectPc(pcIdle, relay, roomId, '待机电脑');
    await phoneIdle.join(relay.url, roomId);

    /* 观影电脑开播 → 观影手机与两台待机设备自动跟随；把待机设备重置为 idle（模拟未加入观影） */
    pcWatch.svc.notifyLocalMedia(EP1, { positionSec: 100, paused: false, speed: 1 });
    await waitFor(() => phoneWatch.currentMedia && sameMedia(phoneWatch.currentMedia, EP1), 2000, 'phoneWatch joins');
    await waitFor(() => pcIdle.svc.getState().members.length === 4, 2000, '4 members');
    pcWatch.player.media = EP1;
    pcWatch.player.playing = true;
    pcWatch.player.posSec = pcWatch.positionNow();

    /* 让待机手机明确保持 idle 且退出观影态（模拟真实待机设备未播片） */
    phoneIdle.watching = false;
    phoneIdle.currentMedia = null;
    phoneIdle.localPlaying = false;
    if (phoneIdle.ws && phoneIdle.ws.readyState === WebSocket.OPEN) {
      phoneIdle.send({ type: 'presence', mode: 'idle' });
    }
    /* 待机电脑：清掉自动跟随造成的光标，保持 idle；重新连接一次得到干净状态 */
    pcIdle.svc.leave();
    await connectPc(pcIdle, relay, roomId, '待机电脑');
    pcIdle.player.media = null;
    pcIdle.player.playing = false;

    const controlsBefore = pcWatch.controls.length;
    const appliedBefore = phoneWatch.applied.length;

    /* 待机设备先后断线 */
    phoneIdle.disconnect();
    pcIdle.svc.leave();
    await sleep(250);
    expect(pcWatch.svc.getState().members.length).toBeLessThanOrEqual(2);
    expect(pcWatch.player.playing).toBe(true);
    expect(phoneWatch.localPlaying).toBe(true);

    /* 待机设备重连（idle） */
    await phoneIdle.reconnect(relay.url, roomId);
    await connectPc(pcIdle, relay, roomId, '待机电脑');
    await sleep(300);
    await waitFor(() => pcWatch.svc.getState().members.length === 4, 3000, '4 members again');
    expect(phoneWatch.localPlaying).toBe(true);
    expect(pcWatch.player.playing).toBe(true);
    const pauseOrSeekOnPc = pcWatch.controls.slice(controlsBefore).filter((c) => c.action === 'pause' || c.action === 'seek');
    const pauseOrSeekOnPhone = phoneWatch.applied.slice(appliedBefore).filter((a) => a.op === 'pause' || a.op === 'seek');
    expect(pauseOrSeekOnPc).toHaveLength(0);
    expect(pauseOrSeekOnPhone).toHaveLength(0);

    /* 观影电脑断线重连（本机仍在播 EP1）→ 自动跟随房间、保持 playing 且成员态回到 watching */
    pcWatch.svc.leave();
    await sleep(100);
    await connectPc(pcWatch, relay, roomId, '观影电脑');
    await sleep(300);
    expect(pcWatch.svc.getState().media && sameMedia(pcWatch.svc.getState().media, EP1)).toBe(true);
    expect(pcWatch.svc.getState().playback?.paused).toBe(false);
    const selfMember = pcWatch.svc.getState().members.find((m) => m.id === pcWatch.svc.getState().clientId) as
      | (Record<string, unknown> | undefined);
    expect(selfMember?.['mode']).toBe('watching');
    await waitFor(() => pcWatch.player.media && sameMedia(pcWatch.player.media, EP1), 1500, 'pcWatch follows media');

    /* 重连后拉进度仍同步：手机拖到 300s → 电脑 1 秒内响应 */
    const tSeek = Date.now();
    phoneWatch.localSeek(300_000);
    await waitFor(
      () => pcWatch.controls.some((c) => c.action === 'seek' && c.at >= tSeek && Math.abs(c.targetSec - 300) < 2),
      1000,
      'post-reconnect seek <1s',
    );

    pcWatch.svc.leave();
    pcIdle.svc.leave();
    phoneWatch.disconnect();
    phoneIdle.disconnect();
  }, TEST_TIMEOUT);

  it('跨端粘贴 STARBASE-SYNC:// 口令无条件覆盖旧 legacy 配置并落盘；显式本地控制不被抑制窗吞掉', async () => {
    const dir = mkdtempSync(join(tempRoot, 'legacy-'));
    writeFileSync(join(dir, 'watch-party.json'), JSON.stringify({
      serverUrl: 'ws://127.0.0.1:18920',
      serverToken: 'old-legacy-token',
      protocol: 'legacy',
      stableClientId: 'pc-legacytest001',
      nick: '旧配置',
      lastRoomCode: 'TPPP5E',
      autoReconnect: true,
      savedRooms: [{ code: 'TPPP5E', label: '旧房间', serverUrl: 'ws://127.0.0.1:18920', serverToken: 'old-legacy-token', protocol: 'legacy', lastUsedAt: 1, pinned: true }],
    }), 'utf8');
    const events: WatchPartyRemoteEvent[] = [];
    const sent: Array<Record<string, unknown>> = [];
    class Ws implements WsLike {
      private readonly inner: NodeWebSocket;
      constructor(url: string) { this.inner = new NodeWebSocket(url); }
      get readyState(): number { return this.inner.readyState; }
      send(d: string): void { try { sent.push(JSON.parse(d) as Record<string, unknown>); } catch { /* */ } this.inner.send(d); }
      close(c?: number, r?: string): void { this.inner.close(c, r); }
      addEventListener(t: 'open' | 'message' | 'error' | 'close', fn: (ev: { readonly data?: unknown }) => void): void { this.inner.addEventListener(t, fn); }
    }
    const svc = new WatchPartyService({
      userDataDir: dir,
      wsImpl: Ws as unknown as new (url: string) => WsLike,
      log: () => { /* */ },
      onRemoteEvent: (e) => events.push(e),
    });
    const roomId = 'RoomInviteOver01';
    const invite = encodeStarbaseSyncInvite({ serverUrl: relay.url, secret: SECRET, roomId, inviterName: '新口令' });
    const r = await svc.connect({ code: invite, nick: '新配置' });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.data.serverUrl).toBe(relay.url);
      expect(r.data.serverToken).toBe(SECRET);
      expect(r.data.protocol).toBe('starbase-sync');
      expect(r.data.roomCode).toBe(roomId);
      expect(r.data.lastRoomCode).toBe(roomId);
    }
    /* 重新加载确认落盘 */
    const reloaded = new WatchPartyService({ userDataDir: dir, log: () => { /* */ } });
    expect(reloaded.getState().serverUrl).toBe(relay.url);
    expect(reloaded.getState().serverToken).toBe(SECRET);
    expect(reloaded.getState().protocol).toBe('starbase-sync');
    expect(reloaded.getState().lastRoomCode).toBe(roomId);

    /* 远端 pause 落入抑制窗后，显式本地 pause（用户点击/空格）仍必须发出 */
    svc.notifyLocalMedia(EP1, { positionSec: 10, paused: false, speed: 1 });
    const phone = newPhone('对端');
    await phone.join(relay.url, roomId);
    await waitFor(() => phone.currentMedia && sameMedia(phone.currentMedia, EP1), 3000, 'phone joins EP1');
    phone.localPause();
    await waitFor(() => svc.getState().playback?.paused === true, 1000, 'pc remote pause applied');
    expect(svc.isApplyingRemoteControl()).toBe(true);
    const before = sent.filter((m) => m['type'] === 'play').length;
    svc.notifyLocalControl('play', { positionSec: 12, paused: false, speed: 1 }, { force: true });
    expect(sent.filter((m) => m['type'] === 'play').length).toBe(before + 1);
    svc.leave();
    phone.disconnect();
    svc.dispose();
    reloaded.dispose();
    rmSync(dir, { recursive: true, force: true });
  }, TEST_TIMEOUT);
});
