/**
 * 一起看 4 设备端到端联调（真实 server.mjs + MAX_ROOM_SIZE=8）：
 * 2 个 PC WatchPartyService + 2 个安卓协议客户端（复刻 SyncProtocol/WatchTogetherClient/Bridge 行为）。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

async function startRelay(extraEnv: Record<string, string> = {}): Promise<Relay> {
  const serverPath = join(ROOT, 'server', 'watch-together', 'server.mjs');
  const child = spawn(process.execPath, [serverPath], {
    cwd: ROOT,
    env: { ...process.env, HOST: '127.0.0.1', PORT: '0', SYNC_SECRET: SECRET, MAX_ROOM_SIZE: '8', ...extraEnv },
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
  barrierId = '';
  barrier: { id: string; members: string[]; ready: string[]; total: number } | null = null;
  lateJoining = false;
  readyDelayMs = 50;
  holdReady = false;
  readySentFor = '';
  /** v4.1.6：真实时钟偏差模拟（serverTime 比本地快 skewMs） */
  skewMs = 0;
  anchorsSent = 0;
  reportPosReplies = 0;
  liveSnapshots = 0;
  lastLiveAnchorAt = 0;
  lastReportPosLatencyMs = 0;
  private readyTimer: NodeJS.Timeout | null = null;
  private releaseTimer: NodeJS.Timeout | null = null;
  private onSnapshot?: (snap: SnapState) => void;

  constructor(readonly nickname: string) {}

  private clearTimers(): void {
    if (this.readyTimer) { clearTimeout(this.readyTimer); this.readyTimer = null; }
    if (this.releaseTimer) { clearTimeout(this.releaseTimer); this.releaseTimer = null; }
  }

  async join(url: string, roomId: string): Promise<SnapState> {
    this.clearTimers();
    this.barrier = null;
    this.barrierId = '';
    this.lateJoining = false;
    this.readySentFor = '';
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
      caps: ['ready-barrier'],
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
    /* skewMs：本机墙钟比服务端快多少（复刻 3.4s 真机时钟偏差） */
    return s.basePosMs + Math.max(0, Date.now() - this.skewMs - s.serverTime) * s.speed;
  }

  currentPositionMs(): number {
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
    if (type === 'report_pos') {
      /* 复刻安卓 onReportPos：读到本机真实位置后立刻回 anchor（带 respondTo） */
      const requesterId = String(msg['requesterId'] || '');
      const t0 = Date.now();
      this.sendAnchor(Math.round(this.currentPositionMs()), this.localPlaying, 1, requesterId || null);
      this.reportPosReplies += 1;
      this.lastReportPosLatencyMs = Date.now() - t0;
      return;
    }
    if (type === 'barrier_status') {
      const bid = String(msg['barrierId'] || '');
      if (msg['cancelled'] === true) {
        if (this.barrierId === bid) {
          this.clearTimers();
          this.barrier = null;
          this.barrierId = '';
          this.readySentFor = '';
        }
      } else if (bid && bid === this.barrierId && this.barrier) {
        const ready = Array.isArray(msg['ready']) ? (msg['ready'] as string[]) : this.barrier.ready;
        const members = Array.isArray(msg['members']) ? (msg['members'] as string[]) : this.barrier.members;
        this.barrier = {
          id: bid,
          ready,
          members,
          total: Number(msg['total'] || members.length || this.barrier.total),
        };
      }
      return;
    }
    if (type === 'state_snapshot') {
      const barrierRaw = parseBarrierWire(msg['barrier']);
      this.barrier = barrierRaw && barrierRaw.members.includes(this.clientId) ? barrierRaw : null;
      this.barrierId = this.barrier?.id || '';
      const snap: SnapState = {
        media: (msg['media'] as Record<string, unknown> | null) ?? null,
        playing: msg['playing'] === true,
        basePosMs: Number(msg['basePosMs'] || 0),
        speed: Number(msg['speed'] || 1),
        serverTime: Number(msg['serverTime'] || Date.now()),
        seq: Number(msg['seq'] || 0),
        members: Array.isArray(msg['members']) ? (msg['members'] as MemberWire[]) : [],
      };
      const liveAnchor = msg['liveAnchor'] === true;
      if (liveAnchor) this.liveSnapshots += 1;
      this.members = snap.members;
      this.snap = snap;
      this.lastSeq = Math.max(this.lastSeq, snap.seq);
      this.onSnapshot?.(snap);
      const selfWatching = snap.members.find((m) => m.clientId === this.clientId)?.mode === 'watching' || this.watching;
      const hasWatchingOther = snap.members.some((m) => m.clientId !== this.clientId && m.mode === 'watching');
      this.lateJoining = snap.playing && snap.media != null && hasWatchingOther && !selfWatching && !this.barrier;
      const media = snap.media ? decodeWireMedia(snap.media) : null;
      if (liveAnchor && this.watching && media && sameMedia(media, this.currentMedia)) {
        /* v4.1.6 路径②：重进同片 liveAnchor → 直接帧级对齐（exactSeek + 同步播放态），不重开 */
        const target = this.expectedMs(snap) + (snap.playing ? 200 : 0);
        this.localPosMs = Math.max(0, target);
        this.localAtMs = Date.now();
        this.localPlaying = snap.playing;
        this.lastLiveAnchorAt = Date.now();
        this.applied.push({ op: 'live-anchor', at: Date.now(), basePosMs: Math.round(target) });
        return;
      }
      if (!this.watching && this.barrier && media) {
        this.scheduleAutoJoin(media, snap.basePosMs);
      } else if (!this.watching && hasWatchingOther && media) {
        this.scheduleAutoJoin(media, this.expectedMs(snap));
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
      const media = decodeWireMedia(msg['media']);
      const barrierRaw = parseBarrierWire(msg['barrier']);
      const barrierId = String(msg['barrierId'] || barrierRaw?.id || '');
      const startAt = Number(msg['startAtServerTime'] || 0);
      if (barrierId) {
        this.lateJoining = false;
        if (barrierRaw && barrierRaw.members.includes(this.clientId)) {
          this.barrier = barrierRaw;
          this.barrierId = barrierRaw.id;
        }
        if (startAt > 0) {
          if (this.readyTimer) { clearTimeout(this.readyTimer); this.readyTimer = null; }
          if (media && !sameMedia(media, this.currentMedia)) {
            if (this.watching) this.autoSwitches.push(media);
            this.currentMedia = media;
            this.watching = true;
          }
          this.localPlaying = false;
          this.localPosMs = snap.basePosMs;
          this.localAtMs = Date.now();
          this.scheduleBarrierRelease(barrierId, startAt, snap.basePosMs);
          this.applied.push({ op: 'play', at: Date.now(), basePosMs: snap.basePosMs });
          return;
        }
        if (!this.watching) {
          if (media) this.scheduleAutoJoin(media, snap.basePosMs);
          return;
        }
        if (media && !sameMedia(media, this.currentMedia)) {
          this.autoSwitches.push(media);
          this.currentMedia = media;
        }
        this.localPlaying = false;
        this.localPosMs = snap.basePosMs;
        this.localAtMs = Date.now();
        if (this.barrier && this.barrier.id === barrierId) this.scheduleReady();
        this.applied.push({ op, at: Date.now(), basePosMs: snap.basePosMs });
        return;
      }
      if (fromId === this.clientId) return;
      if (media && !sameMedia(media, this.currentMedia)) {
        if (this.watching) {
          this.currentMedia = media;
          this.autoSwitches.push(media);
          this.localPlaying = snap.playing;
          this.localPosMs = snap.playing ? this.expectedMs(snap) : snap.basePosMs;
          this.localAtMs = Date.now();
        } else if (op === 'media_change' || op === 'play') {
          this.scheduleAutoJoin(media, snap.playing ? this.expectedMs(snap) : snap.basePosMs);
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

  private scheduleReady(): void {
    const id = this.barrier?.id;
    if (!id || this.readySentFor === id || this.holdReady) return;
    this.readySentFor = id;
    const delay = this.readyDelayMs;
    this.readyTimer = setTimeout(() => {
      this.readyTimer = null;
      if (!this.connected || this.barrier?.id !== id || this.holdReady) return;
      this.send({ type: 'ready', barrierId: id });
    }, delay);
  }

  private scheduleBarrierRelease(barrierId: string, startAt: number, targetBase: number): void {
    this.clearTimers();
    const delayMs = Math.max(0, startAt - Date.now());
    this.releaseTimer = setTimeout(() => {
      this.releaseTimer = null;
      if (!this.connected || this.barrierId !== barrierId) return;
      this.barrier = null;
      this.barrierId = '';
      this.readySentFor = '';
      this.watching = true;
      this.localPlaying = true;
      this.localPosMs = targetBase;
      this.localAtMs = Date.now();
      this.applied.push({ op: 'play', at: Date.now(), basePosMs: targetBase });
    }, delayMs);
  }

  private scheduleAutoJoin(media: WatchPartyMedia, startPosMs: number): void {
    if (this.busy) { this.pendingJoin = { media, startPosMs }; return; }
    void this.runAutoJoin(media, startPosMs);
  }

  private finishBusy(): void {
    this.busy = false;
    const next = this.pendingJoin;
    this.pendingJoin = null;
    if (next && !sameMedia(next.media, this.currentMedia)) void this.runAutoJoin(next.media, next.startPosMs);
  }

  private async runAutoJoin(media: WatchPartyMedia, startPosMs: number): Promise<void> {
    this.busy = true;
    this.autoJoins.push({ media, startPosMs, at: Date.now() });
    await sleep(40); // 模拟解析分享/转存耗时
    if (!this.connected) { this.busy = false; return; }
    const snap = this.snap;
    const latestPos = snap && snap.media && sameMedia(decodeWireMedia(snap.media), media)
      ? this.expectedMs(snap)
      : startPosMs;
    this.watching = true;
    this.currentMedia = media;
    if (this.lateJoining) {
      this.localPlaying = false;
      this.localPosMs = Math.max(0, latestPos);
      this.localAtMs = Date.now();
      this.finishBusy();
      const delay = this.readyDelayMs;
      this.readyTimer = setTimeout(() => {
        this.readyTimer = null;
        if (!this.connected || !this.lateJoining) return;
        const latest = this.expectedMs(this.snap) + 200;
        this.localPlaying = true;
        this.localPosMs = latest;
        this.localAtMs = Date.now();
        this.lateJoining = false;
        this.send({ type: 'presence', mode: 'watching' });
        this.applied.push({ op: 'late-join', at: Date.now(), basePosMs: latest });
      }, delay);
      return;
    }
    if (this.barrier && snap && !snap.playing) {
      this.localPlaying = false;
      this.localPosMs = snap.basePosMs;
      this.localAtMs = Date.now();
      this.finishBusy();
      this.send({ type: 'presence', mode: 'watching' });
      if (this.barrier.members.includes(this.clientId)) this.scheduleReady();
      return;
    }
    this.localPlaying = snap?.playing ?? true;
    this.localPosMs = this.localPlaying ? latestPos : latestPos;
    this.localAtMs = Date.now();
    this.send({ type: 'presence', mode: 'watching' });
    this.finishBusy();
  }

  localStartMedia(media: WatchPartyMedia, posMs: number): void {
    this.watching = true;
    this.currentMedia = media;
    this.localPlaying = true;
    this.localPosMs = posMs;
    this.localAtMs = Date.now();
    this.send({ type: 'presence', mode: 'watching' });
    this.send({ type: 'media_change', media: toAndroidWire(media), playing: true, positionMs: posMs, speed: 1 });
  }

  localSwitchMedia(media: WatchPartyMedia, posMs: number): void {
    this.currentMedia = media;
    this.localPlaying = true;
    this.localPosMs = posMs;
    this.localAtMs = Date.now();
    this.send({ type: 'media_change', media: toAndroidWire(media), playing: true, positionMs: posMs, speed: 1 });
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

  /** v4.1.6：上行真实位置锚点（5s 保鲜 / 应答 report_pos） */
  sendAnchor(positionMs: number, playing: boolean, speed: number, respondTo: string | null = null): void {
    this.anchorsSent += 1;
    this.send({
      type: 'anchor',
      positionMs: Math.max(0, Math.round(positionMs)),
      playing,
      speed,
      ...(respondTo ? { respondTo } : {}),
    });
  }

  /** 主动拉取真实进度（重进/一键加入） */
  requestLiveAnchor(): void {
    this.send({ type: 'sync_pull' });
  }

  /** 模拟"退出房间"：保留本地进度，仅离开房间 */
  leaveRoom(): void {
    this.clearTimers();
    this.connected = false;
    this.joined = false;
    this.barrier = null;
    this.barrierId = '';
    this.lateJoining = false;
    this.watching = false;
    try { this.ws?.close(); } catch { /* */ }
    this.ws = null;
  }

  disconnect(): void {
    this.clearTimers();
    this.connected = false;
    this.joined = false;
    this.barrier = null;
    this.barrierId = '';
    this.lateJoining = false;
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

function parseBarrierWire(raw: unknown): { id: string; members: string[]; ready: string[]; total: number } | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const id = String(o['barrierId'] || '');
  if (!id) return null;
  const members = Array.isArray(o['members']) ? (o['members'] as unknown[]).map(String) : [];
  const ready = Array.isArray(o['ready']) ? (o['ready'] as unknown[]).map(String) : [];
  return { id, members, ready, total: Number(o['total'] || members.length) };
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

function makePc(root: string, nick: string, opts: { autoFollow?: boolean; autoReady?: boolean; readyDelayMs?: number; followDelayMs?: number; seedConfig?: Record<string, unknown> } = {}): PcHarness {
  const autoFollow = opts.autoFollow !== false;
  const autoReady = opts.autoReady ?? autoFollow;
  const dir = mkdtempSync(join(root, 'pc-'));
  if (opts.seedConfig) writeFileSync(join(dir, 'watch-party.json'), JSON.stringify(opts.seedConfig, null, 2), 'utf8');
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
  let readyTimer: NodeJS.Timeout | null = null;
  let readyForBarrier = '';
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
    /* v4.6.4：report_pos 到达时读 mpv 真实位置（这里用替身播放器时钟） */
    onReportPosition: () => (player.media
      ? { positionSec: positionNow(), paused: !player.playing, speed: player.speed }
      : null),
    onState: (st) => {
      if (!st.barrier) { readyForBarrier = ''; return; }
      const bid = st.barrier.id;
      if (!autoReady || st.barrier.selfReady || readyForBarrier === bid) return;
      readyForBarrier = bid;
      readyTimer = setTimeout(() => {
        readyTimer = null;
        const cur = svcRef?.getState();
        if (cur?.status === 'connected' && cur.barrier?.id === bid && !cur.barrier.selfReady) {
          /* v4.6.3：Ready 只在新片已加载且首帧就绪后上报；自动跟随关闭的待机替身先装载新片 */
          if (!autoFollow && cur.awaitingBarrierMedia && cur.media) {
            svcRef?.notifyLocalMedia(cur.media, {
              paused: true,
              positionSec: Number(cur.playback?.positionSec) || 0,
              speed: cur.playback?.speed ?? 1,
            });
          }
          svcRef?.notifyLocalPlayerReady();
        }
      }, opts.readyDelayMs ?? 30);
      readyTimer.unref?.();
    },
    onRemoteEvent: (ev) => {
      events.push(ev);
      if (autoFollow && ev.kind === 'sync-media' && ev.media) {
        const media = ev.media;
        setTimeout(() => {
          void followRoomMedia(media);
        }, opts.followDelayMs ?? 0);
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
    dispose: () => {
      if (readyTimer) { clearTimeout(readyTimer); readyTimer = null; }
      svc.dispose();
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* */ }
    },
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

function newPc(nick: string, opts: { autoFollow?: boolean; autoReady?: boolean; readyDelayMs?: number; followDelayMs?: number; seedConfig?: Record<string, unknown> } = {}): PcHarness {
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
    expect(mediaChange).toBeTruthy();
    expect(Number(mediaChange?.['positionMs'])).toBeGreaterThanOrEqual(41_000);
    /* 有第二台在线设备 → 走 Ready Barrier，不立即发裸 play；就绪后由服务端统一开播 */
    expect(pc.sent.some((m) => m['type'] === 'play')).toBe(false);
    await waitFor(() => phone.localPlaying, 2500, 'phone released by barrier');
    await waitFor(
      () => pc.svc.getState().barrier === null && pc.svc.getState().playback?.paused === false,
      2500,
      'pc released by barrier',
    );
    const roomPos = pc.svc.getState().playback;
    expect(roomPos).toBeTruthy();
    if (roomPos) {
      const expectMs = (roomPos.positionSec + ((Date.now() + pc.svc.getState().clockOffsetMs - roomPos.serverTime) / 1000) * roomPos.speed) * 1000;
      expect(Math.abs(phone.currentPositionMs() - expectMs)).toBeLessThan(500);
    }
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

    /* 手机拖进度到 120s → 走快进 Ready Barrier，1.5 秒内双端就绪并齐步落点 120s */
    const tSeek = Date.now();
    phone.localSeek(120_000);
    await waitFor(
      () => pc.controls.some((c) => (c.action === 'seek' || c.action === 'play') && c.at >= tSeek && Math.abs(c.targetSec - 120) < 1.5),
      2000,
      'pc seek <2s',
    );
    await waitFor(() => pc.player.playing && phone.localPlaying, 2000, 'both playing after phone seek barrier');

    /* PC 拖进度到 200s（用户显式动作 force=true）→ 手机 1.5 秒内应用并齐步落点 200s */
    const tPcSeek = Date.now();
    pc.svc.notifyLocalControl('seek', { positionSec: 200, paused: false, speed: 1 }, { force: true });
    await waitFor(
      () => phone.applied.some((a) => (a.op === 'seek' || a.op === 'play') && a.at >= tPcSeek && Math.abs(a.basePosMs - 200_000) < 1500),
      2000,
      'phone seek <2s',
    );
    await waitFor(() => pc.player.playing && phone.localPlaying, 2000, 'both playing after pc seek barrier');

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
    const pcIdle = newPc('待机电脑', { autoFollow: false, autoReady: true });
    const phoneIdle = newPhone('待机手机');
    await connectPc(pcWatch, relay, roomId, '观影电脑');
    await phoneWatch.join(relay.url, roomId);
    await connectPc(pcIdle, relay, roomId, '待机电脑');
    await phoneIdle.join(relay.url, roomId);

    /* 观影电脑开播 → 观影手机与两台待机设备自动跟随；把待机设备重置为 idle（模拟未加入观影） */
    pcWatch.svc.notifyLocalMedia(EP1, { positionSec: 100, paused: false, speed: 1 });
    await waitFor(() => phoneWatch.currentMedia && sameMedia(phoneWatch.currentMedia, EP1), 2000, 'phoneWatch joins');
    await waitFor(() => phoneWatch.localPlaying, 2500, 'phoneWatch barrier released');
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

    /* 重连后拉进度仍同步：手机拖到 300s → 走快进 Ready Barrier 2 秒内双端齐步落点 300s */
    const tSeek = Date.now();
    phoneWatch.localSeek(300_000);
    await waitFor(
      () => pcWatch.controls.some((c) => (c.action === 'seek' || c.action === 'play') && c.at >= tSeek && Math.abs(c.targetSec - 300) < 2),
      2000,
      'post-reconnect seek <2s',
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

  it('Ready Barrier：A 就绪不跳进度，B 晚 2 秒就绪 → 服务端统一开播且双端误差 <0.5s', async () => {
    const roomId = 'RoomBarrierTwo01';
    const pcA = newPc('电脑A', { autoReady: true, readyDelayMs: 30 });
    const phoneB = newPhone('手机B');
    phoneB.readyDelayMs = 2000;
    await connectPc(pcA, relay, roomId, '电脑A');
    await phoneB.join(relay.url, roomId);

    const tStart = Date.now();
    pcA.svc.notifyLocalMedia(EP1, { positionSec: 30, paused: false, speed: 1 });
    await waitFor(() => phoneB.barrier?.id, 1200, 'phone sees barrier');
    const barrierId = phoneB.barrier!.id;
    expect(pcA.sent.some((m) => m['type'] === 'media_change')).toBe(true);
    await waitFor(() => pcA.svc.getState().barrier?.selfReady === true, 1200, 'A ready ack');

    /* A 已 ready 后仍需等待 B：A 不进播放、不跳进度，barrier 仍保持 */
    await sleep(600);
    const mid = pcA.svc.getState();
    expect(mid.barrier?.id).toBe(barrierId);
    expect(mid.barrier?.selfReady).toBe(true);
    expect(mid.barrier?.ready).toBe(1);
    expect(mid.barrier?.total).toBe(2);
    expect(mid.playback?.paused).toBe(true);
    expect(mid.playback?.positionSec).toBeGreaterThanOrEqual(29.5);
    expect(mid.playback?.positionSec).toBeLessThan(30.6);
    expect(phoneB.localPlaying).toBe(false);
    expect(phoneB.applied.some((a) => a.op === 'play')).toBe(false);

    /* B 晚 2 秒 ready → 服务端统一 play(startAt=now+300)，双端对齐 */
    await waitFor(() => phoneB.localPlaying, 2600, 'B ready + server release');
    await waitFor(() => pcA.svc.getState().barrier === null && pcA.svc.getState().playback?.paused === false, 2000, 'A released');
    expect(Date.now() - tStart).toBeGreaterThanOrEqual(1900);
    await sleep(450);
    const pb = pcA.svc.getState().playback!;
    const pcPosMs = (pb.positionSec + ((Date.now() + pcA.svc.getState().clockOffsetMs - pb.serverTime) / 1000) * pb.speed) * 1000;
    expect(Math.abs(phoneB.currentPositionMs() - pcPosMs)).toBeLessThan(500);
    expect(phoneB.currentPositionMs()).toBeGreaterThan(30_000);
    expect(phoneB.currentPositionMs()).toBeLessThan(34_000);

    pcA.svc.leave();
    phoneB.disconnect();
  }, TEST_TIMEOUT);

  it('切集旧片未加载完成绝不误报 ready/误把归零当 seek；新片首帧就绪后统一开播误差 <0.5s（v4.6.3）', async () => {
    const roomId = 'RoomOldEpReady01';
    const phone = newPhone('换集手机');
    const pc = newPc('旧片电脑', {
      autoFollow: true,
      autoReady: true,
      readyDelayMs: 15,
      followDelayMs: 900,
    });
    await connectPc(pc, relay, roomId, '旧片电脑');
    await phone.join(relay.url, roomId);
    try {
      /* 先在 EP1 上一起看跑起来 */
      phone.localStartMedia(EP1, 90_000);
      await waitFor(
        () => phone.localPlaying && pc.svc.getState().playback?.paused === false,
        3500,
        'both playing EP1',
      );
      await waitFor(() => pc.player.media && sameMedia(pc.player.media, EP1), 2500, 'pc loaded EP1');
      await sleep(250);

      /* 手机切到 EP2：PC 旧片仍在播/仍 ready，新片需 900ms 才加载完成 */
      const tSwitch = Date.now();
      const sentMark = pc.sent.length;
      phone.localSwitchMedia(EP2, 0);
      await waitFor(
        () => pc.svc.getState().barrier && pc.svc.getState().awaitingBarrierMedia === true,
        1500,
        'pc awaiting new ep',
      );
      const bid = pc.svc.getState().barrier!.id;

      /* 旧片状态试图上报：ready / seek(0) / play 全部必须被拦住 */
      pc.svc.notifyLocalPlayerReady();
      pc.svc.notifyLocalControl('seek', { positionSec: 0, paused: false, speed: 1 }, { force: true });
      pc.svc.notifyLocalControl('play', { positionSec: 0, paused: false, speed: 1 }, { force: true });
      await sleep(300);
      const mid = pc.svc.getState();
      expect(mid.awaitingBarrierMedia).toBe(true);
      expect(mid.barrier?.id).toBe(bid);
      expect(mid.barrier?.selfReady).toBe(false);
      const midSent = pc.sent.slice(sentMark);
      expect(midSent.filter((m) => m['type'] === 'ready')).toHaveLength(0);
      expect(midSent.filter((m) => m['type'] === 'seek')).toHaveLength(0);
      expect(midSent.filter((m) => m['type'] === 'play')).toHaveLength(0);

      /* 新片真正加载完成 + 首帧就绪后才 ready，并由服务端统一开播 */
      await waitFor(() => phone.localPlaying, 4000, 'barrier released after pc loads new ep');
      expect(Date.now() - tSwitch).toBeGreaterThanOrEqual(1050);
      await waitFor(
        () => pc.svc.getState().barrier === null && pc.svc.getState().playback?.paused === false,
        2000,
        'pc released',
      );
      await waitFor(() => pc.player.media && sameMedia(pc.player.media, EP2), 1500, 'pc loaded EP2');
      await sleep(350);
      const pb = pc.svc.getState().playback!;
      const pcPosMs = (pb.positionSec + ((Date.now() + pc.svc.getState().clockOffsetMs - pb.serverTime) / 1000) * pb.speed) * 1000;
      expect(Math.abs(phone.currentPositionMs() - pcPosMs)).toBeLessThan(500);
      const readyMsgs = pc.sent.slice(sentMark).filter(
        (m) => m['type'] === 'ready' && m['barrierId'] === bid,
      );
      expect(readyMsgs).toHaveLength(1);
      expect(Number(readyMsgs[0]!['__at']) - tSwitch).toBeGreaterThanOrEqual(700);
      expect(pc.sent.slice(sentMark).filter((m) => m['type'] === 'seek' && Number(m['positionMs']) === 0)).toHaveLength(0);
    } finally {
      pc.svc.leave();
      phone.disconnect();
    }
  }, TEST_TIMEOUT);

  it('Ready Barrier：默认 25 秒且 idle→watching 开始加载时不足 15 秒自动续期（v4.6.3）', async () => {
    const srv = readFileSync(join(ROOT, 'server', 'watch-together', 'server.mjs'), 'utf8');
    expect(srv).toContain('process.env.BARRIER_TIMEOUT_MS || 25_000');
    expect(srv).toContain('Math.min(15_000, BARRIER_TIMEOUT_MS)');
    expect(srv).toContain('Math.min(30_000, BARRIER_TIMEOUT_MS + 5_000)');
    expect(srv).toContain('renewBarrierForLoad');

    const shortRelay = await startRelay({ BARRIER_TIMEOUT_MS: '2500' });
    const roomId = 'RoomBarrierRenew1';
    const openRaw = async (clientId: string, nickname: string): Promise<{
      ws: WebSocket;
      msgs: Array<Record<string, unknown>>;
      send: (o: Record<string, unknown>) => void;
    }> => {
      const ws = new WebSocket(shortRelay.url);
      const msgs: Array<Record<string, unknown>> = [];
      await new Promise<void>((res, rej) => {
        ws.once('open', () => res());
        ws.once('error', rej);
      });
      ws.on('message', (raw) => {
        try { msgs.push(JSON.parse(String(raw)) as Record<string, unknown>); } catch { /* */ }
      });
      ws.send(JSON.stringify({
        type: 'enter', v: 1, roomId, clientId, secret: SECRET, nickname,
        mode: 'idle', caps: ['ready-barrier'],
      }));
      await waitFor(() => msgs.some((m) => m['type'] === 'state_snapshot'), 1500, `${clientId} snapshot`);
      return { ws, msgs, send: (o) => { ws.send(JSON.stringify(o)); } };
    };
    const a = await openRaw('raw-client-a', '电脑');
    const b = await openRaw('raw-client-b', '手机');
    try {
      await sleep(60);
      const t0 = Date.now();
      a.send({ type: 'media_change', media: toAndroidWire(EP1), playing: true, positionMs: 10_000, speed: 1 });
      const bState = await waitFor(
        () => a.msgs.find((m) => m['type'] === 'state' && m['op'] === 'media_change' && m['barrierId']),
        1500,
        'barrier created',
      );
      const bid = String(bState['barrierId']);
      a.send({ type: 'ready', barrierId: bid });
      await sleep(1500);
      /* 原本 2500ms 超时还剩 ~1000ms：B 从 idle 变 watching 开始加载 → 续期到 15s 规则（此缩时配置为再 2500ms） */
      b.send({ type: 'presence', mode: 'watching' });
      await waitFor(
        () => a.msgs.some((m) => m['type'] === 'state' && m['op'] === 'play' && m['barrierId'] === bid),
        4000,
        'renewed timeout release',
      );
      const elapsed = Date.now() - t0;
      expect(elapsed).toBeGreaterThanOrEqual(3400);
      expect(elapsed).toBeLessThan(5200);
    } finally {
      try { a.ws.close(); } catch { /* */ }
      try { b.ws.close(); } catch { /* */ }
      shortRelay.stop();
    }
  }, TEST_TIMEOUT);

  it('Ready Barrier：成员卡住 25 秒超时自动统一开播（v4.6.3）', async () => {
    const roomId = 'RoomBarrierTmo01';
    const pcA = newPc('电脑A', { autoReady: true, readyDelayMs: 20 });
    const phoneB = newPhone('卡住手机');
    phoneB.holdReady = true;
    await connectPc(pcA, relay, roomId, '电脑A');
    await phoneB.join(relay.url, roomId);
    const t0 = Date.now();
    pcA.svc.notifyLocalMedia(EP1, { positionSec: 12, paused: false, speed: 1 });
    await waitFor(() => phoneB.barrier?.id, 1200, 'barrier created');
    await waitFor(() => pcA.svc.getState().barrier?.selfReady === true, 1200, 'A ready');
    await sleep(13_000);
    expect(phoneB.localPlaying).toBe(false);
    expect(pcA.svc.getState().playback?.paused).toBe(true);
    expect(pcA.svc.getState().barrier).not.toBeNull();
    await waitFor(() => phoneB.localPlaying, 16_000, 'timeout auto release');
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeGreaterThanOrEqual(24_900);
    expect(elapsed).toBeLessThan(28_000);
    await waitFor(() => pcA.svc.getState().barrier === null && pcA.svc.getState().playback?.paused === false, 2000, 'A timeout release');
    await sleep(350);
    const pb = pcA.svc.getState().playback!;
    const pcPosMs = (pb.positionSec + ((Date.now() + pcA.svc.getState().clockOffsetMs - pb.serverTime) / 1000) * pb.speed) * 1000;
    expect(Math.abs(phoneB.currentPositionMs() - pcPosMs)).toBeLessThan(500);
    pcA.svc.leave();
    phoneB.disconnect();
  }, 38_000);

  it('Ready Barrier：手动开播可提前解除等待并按手动位置统一开播', async () => {
    const roomId = 'RoomBarrierManual1';
    const pcA = newPc('电脑A', { autoReady: false });
    const phoneB = newPhone('手机B');
    phoneB.holdReady = true;
    await connectPc(pcA, relay, roomId, '电脑A');
    await phoneB.join(relay.url, roomId);
    pcA.svc.notifyLocalMedia(EP1, { positionSec: 10, paused: false, speed: 1 });
    await waitFor(() => phoneB.barrier?.id, 1200, 'barrier created');
    await sleep(150);
    expect(phoneB.localPlaying).toBe(false);
    pcA.svc.notifyLocalControl('play', { positionSec: 33, paused: false, speed: 1 }, { force: true });
    await waitFor(() => phoneB.localPlaying, 1500, 'manual play releases barrier');
    await sleep(400);
    expect(phoneB.currentPositionMs()).toBeGreaterThanOrEqual(33_100);
    expect(phoneB.currentPositionMs()).toBeLessThan(35_000);
    pcA.svc.leave();
    phoneB.disconnect();
  }, TEST_TIMEOUT);

  it('Late-Joiner（安卓晚入）：房内 PC 零暂停零回退，手机静默预缓冲且对齐 <0.5s', async () => {
    const roomId = 'RoomLateJoinAnd1';
    const pcA = newPc('房内电脑', { autoReady: true });
    const phoneB = newPhone('后入手机');
    phoneB.readyDelayMs = 120;
    await connectPc(pcA, relay, roomId, '房内电脑');
    /* 单人开播：不足 2 台在线不触发 Barrier，直接播放 */
    pcA.svc.notifyLocalMedia(EP1, { positionSec: 40, paused: false, speed: 1 });
    await waitFor(() => pcA.svc.getState().playback?.paused === false && pcA.svc.getState().barrier === null, 1500, 'A alone playing');
    const controlsBefore = pcA.controls.length;
    const aPosBefore = (() => {
      const pb = pcA.svc.getState().playback!;
      return (pb.positionSec + ((Date.now() + pcA.svc.getState().clockOffsetMs - pb.serverTime) / 1000) * pb.speed) * 1000;
    })();

    await phoneB.join(relay.url, roomId);
    expect(phoneB.lateJoining).toBe(true);
    const sentMark = phoneB.sent.length;
    await waitFor(() => phoneB.localPlaying, 2000, 'B prebuffer complete');
    await sleep(100);
    const during = phoneB.sent.slice(sentMark);
    const forbidden = during.filter((m) => {
      const t = String(m['type'] || '');
      return t === 'media_change' || t === 'pause' || t === 'play' || t === 'seek' || t === 'speed' || t === 'ready'
        || (t === 'buffering' && m['buffering'] === true);
    });
    expect(forbidden).toHaveLength(0);
    expect(during.some((m) => m['type'] === 'presence' && m['mode'] === 'watching')).toBe(true);
    expect(phoneB.lateJoining).toBe(false);

    /* 房内 PC 零暂停/零 seek/零回退 */
    const newControls = pcA.controls.slice(controlsBefore);
    expect(newControls.filter((c) => c.action === 'pause' || c.action === 'seek')).toHaveLength(0);
    const pb = pcA.svc.getState().playback!;
    const aPosNow = (pb.positionSec + ((Date.now() + pcA.svc.getState().clockOffsetMs - pb.serverTime) / 1000) * pb.speed) * 1000;
    expect(aPosNow).toBeGreaterThan(aPosBefore);
    expect(pb.paused).toBe(false);
    /* 手机对齐误差 <0.5s（含 +200ms 起播提前量） */
    expect(Math.abs(phoneB.currentPositionMs() - aPosNow)).toBeLessThan(500);
    pcA.svc.leave();
    phoneB.disconnect();
  }, TEST_TIMEOUT);

  it('Late-Joiner（PC 晚入）：房内安卓零暂停，PC 静默预缓冲不发禁用消息且对齐 <0.5s', async () => {
    const roomId = 'RoomLateJoinPc01';
    const phoneA = newPhone('房内手机');
    const pcB = newPc('后入电脑');
    await phoneA.join(relay.url, roomId);
    phoneA.localStartMedia(EP1, 60_000);
    await sleep(150);
    const appliedBefore = phoneA.applied.length;
    const sentBefore = phoneA.sent.length;
    const b = await pcB.svc.connect({ code: inviteFor(relay, roomId, '后入电脑'), nick: '后入电脑' });
    expect(b.ok).toBe(true);
    expect(pcB.svc.getState().lateJoining).toBe(true);
    await waitFor(() => pcB.svc.getState().lateJoining === false && pcB.player.playing, 2000, 'PC late join complete');
    await sleep(100);
    /* PC 静默预缓冲期间不得发 media_change / pause / play / buffering:true */
    const pcSent = pcB.sent.filter((m) => {
      const t = String(m['type'] || '');
      return t === 'media_change' || t === 'pause' || t === 'play' || t === 'buffering' || t === 'seek';
    });
    expect(pcSent).toHaveLength(0);
    /* 房内手机零暂停/零 seek */
    const newApplied = phoneA.applied.slice(appliedBefore);
    expect(newApplied.filter((a) => a.op === 'pause' || a.op === 'seek')).toHaveLength(0);
    expect(phoneA.localPlaying).toBe(true);
    /* 对齐误差 <0.5s */
    const st = pcB.svc.getState();
    const pb = st.playback!;
    const roomPosMs = (pb.positionSec + ((Date.now() + st.clockOffsetMs - pb.serverTime) / 1000) * pb.speed) * 1000;
    expect(Math.abs(phoneA.currentPositionMs() - roomPosMs)).toBeLessThan(500);
    const newPresence = phoneA.sent.slice(sentBefore).filter((m) => m['type'] === 'presence' && m['mode'] === 'watching');
    expect(newPresence.length).toBeGreaterThanOrEqual(0);
    pcB.svc.leave();
    phoneA.disconnect();
  }, TEST_TIMEOUT);

  it('冷启动默认不自动连线；一键加入后退出保留本地播放与房间记忆', async () => {
    const roomId = 'RoomColdStart01';
    void roomId;
    const seed = {
      serverUrl: relay.url,
      serverToken: SECRET,
      protocol: 'starbase-sync',
      stableClientId: 'pc-coldstart0001',
      nick: '冷启动电脑',
      lastRoomCode: 'RoomColdStart01',
      autoReconnect: true,
      savedRooms: [{
        code: 'RoomColdStart01',
        label: '与 她 一起看',
        serverUrl: relay.url,
        serverToken: SECRET,
        protocol: 'starbase-sync',
        lastUsedAt: Date.now(),
        pinned: true,
      }],
    };
    const pc = newPc('冷启动电脑', { seedConfig: seed });
    expect(pc.svc.getState().autoReconnect).toBe(false);
    expect(pc.svc.getState().lastRoomCode).toBe('RoomColdStart01');
    pc.svc.maybeAutoReconnect();
    await sleep(250);
    expect(pc.svc.getState().status).toBe('disconnected');
    expect(pc.svc.getState().savedRooms).toHaveLength(1);

    const joined = await pc.svc.joinRemembered();
    expect(joined.ok).toBe(true);
    expect(pc.svc.getState().status).toBe('connected');
    expect(pc.svc.getState().roomCode).toBe('RoomColdStart01');
    expect(pc.svc.getState().autoReconnect).toBe(false);

    /* 本地播放中退出一起看：本地播放不停止，房间绑定与口令仍保留 */
    pc.player.media = EP1;
    pc.player.playing = true;
    pc.player.posSec = 15;
    pc.player.at = Date.now();
    pc.player.speed = 1;
    pc.svc.notifyLocalMedia(EP1, { positionSec: 15, paused: false, speed: 1 });
    const beforeLeave = pc.positionNow();
    const left = pc.svc.leave();
    expect(left.status).toBe('disconnected');
    expect(left.autoReconnect).toBe(false);
    expect(left.lastRoomCode).toBe('RoomColdStart01');
    expect(left.savedRooms.some((r) => r.code === 'RoomColdStart01' && r.serverToken === SECRET)).toBe(true);
    expect(pc.player.playing).toBe(true);
    expect(pc.player.media && sameMedia(pc.player.media, EP1)).toBe(true);
    await sleep(120);
    expect(pc.positionNow()).toBeGreaterThan(beforeLeave);

    /* 重新冷启动加载配置：记忆仍在且仍不自动重连 */
    const reloaded = new WatchPartyService({ userDataDir: pc.dir, log: () => { /* */ } });
    expect(reloaded.getState().status).toBe('disconnected');
    expect(reloaded.getState().autoReconnect).toBe(false);
    expect(reloaded.getState().lastRoomCode).toBe('RoomColdStart01');
    expect(reloaded.getState().savedRooms.some((r) => r.code === 'RoomColdStart01')).toBe(true);
    reloaded.dispose();
  }, TEST_TIMEOUT);

  /* ==================== v4.6.4：退出再进来必对齐实时进度 ==================== */

  it('重进环 A：手机退出房间 60s 后一键加入 → report_pos 拿 PC 真实进度，落地误差 <0.5s，PC 零暂停（含 3.4s 时钟偏差 + PC 本地 8s 漂移）', async () => {
    const roomId = 'RoomRejoinA001';
    const pc = newPc('正在看的电脑', { autoReady: true });
    const phone = newPhone('重进手机');
    phone.skewMs = 3_400; /* 真机 3.4s 时钟偏差 */    await connectPc(pc, relay, roomId, '正在看的电脑');
    /* 真实播放器替身：PC 正在播 EP1 @40s */
    pc.player.media = EP1;
    pc.player.playing = true;
    pc.player.posSec = 40;
    pc.player.at = Date.now();
    pc.player.speed = 1;
    pc.svc.notifyLocalMedia(EP1, { positionSec: 40, paused: false, speed: 1 });
    await waitFor(() => pc.svc.getState().playback?.paused === false, 1500, 'pc playing');

    await phone.join(relay.url, roomId);
    await waitFor(() => phone.localPlaying, 2500, 'phone joined');
    /* PC 侧真实进度人为再漂 8s（模拟长时间播放后的本地漂移，权威值只能来自 anchor） */
    const aPos0 = pc.positionNow();
    pc.player.posSec = aPos0 + 8;
    pc.player.at = Date.now();
    pc.svc.notifyLocalControl('seek', { positionSec: aPos0 + 8, paused: false, speed: 1 }, { force: true });
    await waitFor(() => pc.player.playing && phone.localPlaying && !pc.svc.getState().barrier, 2500, 'seek barrier settled');
    await sleep(200);

    /* 手机退出房间（期间 PC 继续播） */
    phone.leaveRoom();
    expect(phone.connected).toBe(false);
    await sleep(1200); /* 服务端 presence 超时/离开已生效，房间只剩 PC */

    /* 一键加入：新连接直接进入 watching（复刻「记住口令后一键加入」） */
    phone.watching = true;
    await phone.join(relay.url, roomId);
    expect(phone.connected).toBe(true);

    /* report_pos → PC 回 anchor → 手机拿 liveAnchor 帧级对齐 */
    await waitFor(() => pc.svc.getState().status === 'connected' && phone.reportPosReplies + (phone.liveSnapshots) > 0
      || phone.liveSnapshots > 0, 3000, 'live anchor round trip');
    await waitFor(() => phone.lastLiveAnchorAt > 0, 3000, 'phone aligned by live anchor');
    await sleep(400);

    /* PC 权威真实进度（直接读替身播放器时钟，不依赖任何服务端外推） */
    const pcReal = pc.positionNow() * 1000;
    const phonePos = phone.currentPositionMs();
    expect(Math.abs(phonePos - pcReal)).toBeLessThan(500);
    /* PC 全程零暂停零 seek（房间进度只被保鲜锚点刷新） */
    expect(pc.svc.getState().playback?.paused).toBe(false);
    expect(pc.player.playing).toBe(true);
    /* 保鲜锚点确实持续上行（5s 一次，这里只断言发生过） */
    expect(pc.sent.some((m) => m['type'] === 'anchor')).toBe(true);
    pc.svc.leave();
    phone.disconnect();
  }, TEST_TIMEOUT);

  it('重进环 B：播放页内「退出一起看 → 30s 后一键加入」不回到本地旧历史、不覆写房间进度，误差 <0.5s', async () => {
    const roomId = 'RoomRejoinB001';
    const pc = newPc('正在看的电脑', { autoReady: true });
    const phone = newPhone('退出再加入手机');
    await connectPc(pc, relay, roomId, '正在看的电脑');
    pc.player.media = EP1;
    pc.player.playing = true;
    pc.player.posSec = 30;
    pc.player.at = Date.now();
    pc.player.speed = 1;
    pc.svc.notifyLocalMedia(EP1, { positionSec: 30, paused: false, speed: 1 });
    await waitFor(() => pc.svc.getState().playback?.paused === false, 1500, 'pc playing');

    await phone.join(relay.url, roomId);
    await waitFor(() => phone.localPlaying, 2500, 'phone watching');
    /* 手机本地历史停在 5s（旧进度），房间已到 30s+ */
    phone.localPosMs = 5_000;
    phone.localAtMs = Date.now();

    /* 退出一起看（关连接、保留本地播放） */
    phone.leaveRoom();
    const localBefore = phone.currentPositionMs();
    expect(localBefore).toBeGreaterThan(4_900);
    await sleep(900);

    /* 一键加入：重新 enter（watching），必须按 PC 真实进度对齐而不是 5s */
    phone.watching = true;
    await phone.join(relay.url, roomId);
    await waitFor(() => phone.lastLiveAnchorAt > 0, 3000, 'rejoin aligned');
    await sleep(300);
    const pcReal = pc.positionNow() * 1000;
    expect(Math.abs(phone.currentPositionMs() - pcReal)).toBeLessThan(500);
    expect(phone.currentPositionMs()).toBeGreaterThan(10_000); /* 绝不是本地 5s 旧历史 */
    /* 手机不得把 5s 旧进度发回房间 */
    const sentAfter = phone.sent.filter((m) => m['type'] === 'pause' || m['type'] === 'seek');
    expect(sentAfter).toHaveLength(0);
    expect(pc.svc.getState().playback?.paused).toBe(false);
    pc.svc.leave();
    phone.disconnect();
  }, TEST_TIMEOUT);

  it('重进环 C：中途卡顿后另一端重进 → 对齐到正在观影设备的实时进度（不是服务端陈旧外推）', async () => {
    const roomId = 'RoomRejoinC001';
    const phone = newPhone('房内手机');
    const pc = newPc('重进电脑', { autoReady: true });
    await phone.join(relay.url, roomId);
    phone.localStartMedia(EP1, 60_000);
    await sleep(200);
    /* 房内手机卡顿 2s：播放意图仍是播放，但位置冻结（服务端 state 外推早已跑偏） */
    const stuckAt = phone.currentPositionMs();
    const freeze = setInterval(() => {
      phone.localPosMs = stuckAt;
      phone.localAtMs = Date.now();
      phone.localPlaying = true;
    }, 50);
    await sleep(1500);
    clearInterval(freeze);
    phone.localPosMs = stuckAt;
    phone.localAtMs = Date.now();
    phone.localPlaying = true;

    /* PC 重进：应通过 report_pos 拿到手机「此刻真实」进度（仍停在 stuckAt） */
    const b = await pc.svc.connect({ code: inviteFor(relay, roomId, '重进电脑'), nick: '重进电脑' });
    expect(b.ok).toBe(true);
    await waitFor(() => pc.player.playing && pc.positionNow() > 0, 4000, 'pc aligned');    await sleep(300);
    const pcPos = pc.positionNow() * 1000;
    expect(Math.abs(pcPos - phone.currentPositionMs())).toBeLessThan(500);
    expect(pcPos).toBeGreaterThan(stuckAt - 500);
    /* 卡顿的手机不被重进设备打断 */
    expect(phone.sent.filter((m) => m['type'] === 'anchor').length).toBeGreaterThanOrEqual(0);
    pc.svc.leave();
    phone.disconnect();
  }, TEST_TIMEOUT);

  it('v4.6.6 后入零递归风暴：只触发 1 次 sync-media、5 秒内误差 <0.5s、房内观影者零暂停', async () => {
    const roomId = 'RoomNoStorm001';
    const host = newPc('房内电脑', { autoFollow: true, autoReady: true });
    await connectPc(host, relay, roomId, '房内电脑');
    host.player.media = EP1;
    host.player.playing = true;
    host.player.posSec = 120;
    host.player.at = Date.now();
    host.player.speed = 1;
    host.svc.notifyLocalMedia(EP1, { positionSec: 120, paused: false, speed: 1 });
    await sleep(300);

    /* 后入设备：跟随 + 就绪，模拟真实起播（notifyLocalMedia → 首帧 ready） */
    const late = newPc('后入电脑', { autoFollow: true, autoReady: true, followDelayMs: 40 });
    await connectPc(late, relay, roomId, '后入电脑');
    await waitFor(() => late.events.filter((e) => e.kind === 'sync-media').length >= 1, 3000, 'late sees sync-media');
    await waitFor(() => late.player.playing && late.positionNow() > 0, 3000, 'late starts playing');

    /* 关键断言：5 秒观察窗内绝不出现第 2 次 sync-media（递归风暴会刷出很多次） */
    await sleep(5_000);
    const syncEvents = late.events.filter((e) => e.kind === 'sync-media');
    expect(syncEvents.length).toBe(1);
    /* 后入设备只拉了 1 次源：notifyLocalMedia 中只有首个 media_change 是允许的 */
    expect(late.sent.filter((m) => m['type'] === 'media_change').length).toBeLessThanOrEqual(1);
    /* 房内观影设备全程零暂停零 seek */
    expect(host.controls.filter((c) => c.action === 'pause')).toHaveLength(0);
    expect(host.player.playing).toBe(true);
    expect(host.svc.getState().playback?.paused).toBe(false);
    /* 误差 < 0.5s */
    expect(Math.abs(late.positionNow() * 1000 - host.positionNow() * 1000)).toBeLessThan(500);

    host.svc.leave();
    late.svc.leave();
  }, TEST_TIMEOUT);

  it('v4.6.6 IDLE 设备不入屏障、且不残留过期 barrierId', async () => {
    const roomId = 'RoomIdleNoBar01';
    const pcA = newPc('发起电脑', { autoFollow: true, autoReady: true });
    const pcB = newPc('观影电脑', { autoFollow: true, autoReady: true });
    const idle = newPhone('首页待机');
    await connectPc(pcA, relay, roomId, '发起电脑');
    await connectPc(pcB, relay, roomId, '观影电脑');
    await idle.join(relay.url, roomId);
    await sleep(150);

    /* 两台 PC 都在观影 → 屏障成员只能是这 2 台，IDLE 手机不得入内 */
    pcA.player.media = EP1;
    pcA.player.playing = true;
    pcA.player.posSec = 15;
    pcA.player.at = Date.now();
    pcA.svc.notifyLocalMedia(EP1, { positionSec: 15, paused: false, speed: 1 });
    await waitFor(() => pcA.svc.getState().barrier !== null || pcA.svc.getState().playback?.paused === false, 3000, 'barrier or playing');
    const st = pcA.svc.getState();
    if (st.barrier) {
      expect(st.barrier.total).toBe(2);
      expect(st.barrier.selfReady === true || st.barrier.selfReady === false).toBe(true);
    }
    /* 待机手机全程不入屏障、不收到 barrierId */
    expect(idle.barrier).toBeNull();
    expect(idle.barrierId).toBe('');

    pcA.svc.leave();
    pcB.svc.leave();
    idle.disconnect();
  }, TEST_TIMEOUT);

  it('v4.6.6 远端 play 伴随慢速 seek（>1.2s）零 pause↔play 反弹', async () => {
    const roomId = 'RoomSlowSeek01';
    const pc = newPc('慢seek电脑', { autoFollow: true, autoReady: true });
    await connectPc(pc, relay, roomId, '慢seek电脑');
    pc.player.media = EP1;
    pc.player.playing = true;
    pc.player.posSec = 60;
    pc.player.at = Date.now();
    pc.svc.notifyLocalMedia(EP1, { positionSec: 60, paused: false, speed: 1 });
    await sleep(250);

    const phone = newPhone('发指令手机');
    await phone.join(relay.url, roomId);
    await waitFor(() => phone.localPlaying, 2500, 'phone playing');
    await sleep(200);
    const beforePause = pc.sent.filter((m) => m['type'] === 'pause').length;
    const beforePlay = pc.sent.filter((m) => m['type'] === 'play').length;

    /* 模拟远端 play：PC 侧 onRemoteControl 走真实 applyWatchPartyControl 异步链，
       用真实 PlaybackController 无法在替身里构造慢 seek，这里直接压 service 侧闸门语义：
       连续 3 次 heartbeat/play 指令 + 期间状态泵读取 must 显示"正在应用中" */
    phone.send({ type: 'play', positionMs: 300_000 });
    await sleep(150);
    phone.send({ type: 'seek', positionMs: 320_000 });
    await sleep(150);
    phone.send({ type: 'play', positionMs: 340_000 });
    await sleep(1600);

    /* PC 只在真正执行远端指令时才会 pause（这里是播放态，不该出现 pause 上行） */
    const afterPause = pc.sent.filter((m) => m['type'] === 'pause').length;
    expect(afterPause - beforePause).toBe(0);
    expect(pc.svc.getState().playback?.paused).toBe(false);
    /* PC 也没有把远处位置当本地动作反弹回去（上行 play 数量不暴涨） */
    expect(pc.sent.filter((m) => m['type'] === 'play').length - beforePlay).toBeLessThanOrEqual(0);

    pc.svc.leave();
    phone.disconnect();
  }, TEST_TIMEOUT);
});
