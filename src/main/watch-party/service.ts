/**
 * **星幕一起看（Watch Party）主进程服务**（v4.6.2）。
 *
 * 职责：
 *  1. 持久化房间记忆（`%APPDATA%/starbase-v3/watch-party.json`：昵称、稳定 clientId、最近房间码、置顶专属房间、自动重连开关）；
 *  2. 原生双协议互通：支持安卓手机版 ↔ 电脑版互通的 `starbase-sync` 协议（`STARBASE-SYNC://` + `wss://`）与电脑版 `legacy` 轻量中继；
 *  3. 维护长连接、断线指数退避重连与 3 采样最低 RTT NTP 时钟偏移测量；
 *  4. 双向播放同步与防回声抑制（远端指令生效窗口内绝不把状态反弹回去形成死循环）；
 *  5. 严格遵守 `STARBASE_OFFLINE=1` 离线审计红线：离线模式下拒绝任何非回环建连。
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { hostname } from 'node:os';
import { OFFLINE_ENV_KEY, LOOPBACK_HOSTS } from '../../shared/constants';
import { appError, fail, ok, type Result } from '../../shared/types';
import {
  DEFAULT_WATCH_PARTY_SERVER,
  DEFAULT_WATCH_PARTY_TOKEN,
  INITIAL_WATCH_PARTY_STATE,
  detectWatchPartyProtocol,
  formatWatchPartyInvite,
  fromStarbaseSyncMedia,
  generateStarbaseRoomId,
  isSameWatchPartyMedia,
  normalizeRoomCode,
  normalizeRoomCodeFor,
  parseWatchPartyInvite,
  predictPlaybackPosition,
  toStarbaseSyncMedia,
  type WatchPartyBarrier,
  type WatchPartyConfig,
  type WatchPartyJoinRequest,
  type WatchPartyMedia,
  type WatchPartyMember,
  type WatchPartyPlayback,
  type WatchPartyProtocol,
  type WatchPartyRemoteEvent,
  type WatchPartySavedRoom,
  type WatchPartyState,
  type WatchPartyStatus,
} from '../../shared/watch-party';
import { rlog } from '../log/runtime-log';
import { SyncSessionFsm } from './sync-fsm';
import { clearProxyCache, NodeWebSocket, type WsCtor, type WsLike } from './ws-client';

export interface WatchPartyServiceOptions {
  readonly userDataDir: string;
  readonly log?: (msg: string) => void;
  readonly onState?: (state: WatchPartyState) => void;
  readonly onRemoteEvent?: (ev: WatchPartyRemoteEvent) => void;
  readonly onRemoteControl?: (opts: {
    readonly action: 'play' | 'pause' | 'seek' | 'speed' | 'heartbeat';
    readonly playback: WatchPartyPlayback;
    readonly targetPositionSec: number;
    readonly actorNick: string;
  }) => void;
  /** 本机真实播放进度采样（5s anchor 保鲜与 report_pos 回包） */
  readonly onReportPosition?: () => { readonly positionSec: number; readonly paused: boolean; readonly speed: number; readonly nudging?: boolean } | null;
  /** v4.6.14：广播本机「我的网盘」片源前按需升级为夸克临时分享（不阻塞本地起播） */
  readonly resolveMediaForBroadcast?: (media: WatchPartyMedia) => Promise<WatchPartyMedia | null>;
  /** 屏障新建或二次 seek 刷新 ready 时通知播放器立刻复查就绪，防止 paused 停泵漏发 ready */
  readonly onBarrierActivated?: () => void;
  /** 测试可注入 WebSocket 构造器 */
  readonly wsImpl?: WsCtor;
}

const MAX_SAVED_ROOMS = 8;
const CLOCK_ANCHOR_PERF = performance.now();
const CLOCK_ANCHOR_EPOCH = Date.now();

/** 基于 performance.now() 的单调本地时钟（毫秒），避免系统时钟自动校准时偏移跳变 */
function localNowMs(): number {
  return CLOCK_ANCHOR_EPOCH + (performance.now() - CLOCK_ANCHOR_PERF);
}

function isLoopbackUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    const h = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    return LOOPBACK_HOSTS.includes(h);
  } catch {
    return false;
  }
}

function defaultNick(): string {
  try {
    const h = hostname().replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]/g, '').slice(0, 10);
    return h ? `观众_${h}` : '星幕观众';
  } catch {
    return '星幕观众';
  }
}

function fmtClockShort(sec: number): string {
  const s = Math.max(0, Math.floor(sec || 0));
  const hh = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return hh > 0 ? `${hh}:${pad(mm)}:${pad(ss)}` : `${pad(mm)}:${pad(ss)}`;
}

function generateStableClientId(): string {
  return `pc-${randomBytes(8).toString('hex')}`;
}

export class WatchPartyService {
  private readonly cfgPath: string;
  private readonly log: (m: string) => void;
  private readonly onState?: (s: WatchPartyState) => void;
  private readonly onRemoteEvent?: (ev: WatchPartyRemoteEvent) => void;
  private readonly onRemoteControl?: WatchPartyServiceOptions['onRemoteControl'];
  private onReportPosition?: WatchPartyServiceOptions['onReportPosition'];
  private resolveMediaForBroadcast?: WatchPartyServiceOptions['resolveMediaForBroadcast'];
  private onBarrierActivated?: () => void;
  private onDisconnected?: () => void;
  private readonly wsImpl: WsCtor;
  /** v4.6.14：网盘视频异步建临时分享的代次号（切集/停播/离房后作废旧回调） */
  private broadcastResolveSeq = 0;

  private config: WatchPartyConfig;
  private activeProtocol: WatchPartyProtocol = 'legacy';
  private status: WatchPartyStatus = 'disconnected';
  private error = '';
  private clientId = '';
  private roomCode = '';
  private hostId = '';
  /** v5.0.3：实时追踪与服务端 room.authorityId 对齐的权威时钟主节点 clientId */
  private authorityClientId = '';
  private hostOnly = false;
  private members: readonly WatchPartyMember[] = [];
  private media: WatchPartyMedia | null = null;
  private playback: WatchPartyPlayback | null = null;
  private rttMs = 0;
  private bestRttMs = Number.POSITIVE_INFINITY;
  private clockOffsetMs = 0;
  private clockSamples = 0;

  private ws: WsLike | null = null;
  private connSeq = 0;
  private wantConnected = false;
  private reconnectAttempt = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private syncDriftTimer: NodeJS.Timeout | null = null;
  private anchorTimer: NodeJS.Timeout | null = null;
  private lastReportPosAt = 0;
  private burstTimers: NodeJS.Timeout[] = [];
  private joinResolver: ((r: Result<WatchPartyState>) => void) | null = null;

  /** 防回声抑制窗口与版本去重 */
  private suppressControlUntil = 0;
  private suppressMediaUntil = 0;
  /** v5.0.0：显式有限状态机（集中管理 mediaEpoch、本地切集防回弹、屏障/后入/缓冲互等阶段） */
  private readonly fsm = new SyncSessionFsm();
  /** v4.6.6：远端控制异步链在飞计数（替代固定 850ms 窗口，慢 seek 也不会反弹） */
  private remoteControlInFlight = 0;
  /** v4.6.6：换画质/本地重载期间的漂移挂起截止时刻 */
  private driftSuspendUntil = 0;
  private lastAppliedRev = 0;
  private localMedia: WatchPartyMedia | null = null;
  private localHint: { positionSec: number; paused: boolean; speed: number; at: number } | null = null;
  private lastOutboundAt = 0;
  private barrier: { id: string; participants: Set<string>; ready: Set<string>; timeoutAt: number } | null = null;
  private awaitingBarrierMedia = false;
  private lateJoining = false;
  private barrierReleaseTimer: NodeJS.Timeout | null = null;
  private pendingMediaPlayAck = false;
  /** v4.6.6：正在拉起的远端片源；同片快照/播放指令只对齐进度，绝不重复拉片与 sync_pull */
  private pendingSyncMedia: WatchPartyMedia | null = null;
  /** v4.6.6：后入预缓冲安全超时，避免加载失败后永久卡在 lateJoining */
  private lateJoinTimer: NodeJS.Timeout | null = null;
  /** v4.6.11/v4.6.15：缓冲互等（防抖 1.8s 暂停、600ms 稳定恢复、6s 冷却、原地续播不前跳） */
  private readonly peerBufferingIds = new Set<string>();
  private pausedForPeerBuffering = false;
  private peerBufferingHoldSec = -1;
  private peerBufferGraceTimer: NodeJS.Timeout | null = null;
  private peerBufferResumeTimer: NodeJS.Timeout | null = null;
  private peerBufferSafetyTimer: NodeJS.Timeout | null = null;
  private peerBufferAnchorTimer: NodeJS.Timeout | null = null;
  private peerBufferCooldownUntil = 0;
  private localBufferingReported = false;
  private localBufferDebounceTimer: NodeJS.Timeout | null = null;
  private barrierTargetPosSec = -1;
  /** 直播跨台屏障暂未切到目标台时记住 ID，切台成功或失败后回报 ready / idle 放行 25s 屏障 */
  private pendingLiveBarrierId = '';
  /** 上次收到任意下行消息/协议心跳的单调时钟，用于 28s 假活连接探测 */
  private lastPongAtMs = 0;
  private wakeProbeTimer: NodeJS.Timeout | null = null;
  /** v5.0.7：记录建连握手估算的初始 RTT，消除首包 state_snapshot 漏算单程 RTT 误差 */
  private handshakeRttMs = 0;
  /** v5.0.7：记录刚完成一次后入切入的时刻，防止 2.5s 内重复 liveAnchor 连续打断 4K 解码 seek */
  private lastLateJoinDoneAtMs = 0;
  /** 服务端自动发起 report_pos 的预期时刻，1600ms 内避开 1.5s 节流不重发 sync_pull */
  private lastAutoPullExpectedAtMs = 0;
  private deferredSyncPullTimer: NodeJS.Timeout | null = null;
  /** 远端同步拉片在途引用计数（替代固定 20s 抑制窗超时反杀房间） */
  private remoteMediaApplyDepth = 0;
  /** v4.6.13：滑动窗口 NTP 样本（最近 8 次，取最低 RTT Top-3 中位数抗单次尖峰） */
  private clockWindow: Array<{ rtt: number; offset: number }> = [];
  /** v4.6.13：连续同毫秒重复 play/pause 去重（消除 mpv tick + ipc 双发） */
  private lastSentCtrl: { action: string; paused: boolean; posSec: number; at: number } | null = null;
  /** v4.6.13：屏障放行后 1.4s 补发一次真实出画锚点，确保对端立刻锁进 <0.3s */
  private postReleaseAnchorTimer: NodeJS.Timeout | null = null;

  constructor(opts: WatchPartyServiceOptions) {
    this.cfgPath = join(opts.userDataDir, 'watch-party.json');
    this.log = opts.log ?? ((m) => rlog('watch-party', m));
    this.onState = opts.onState;
    this.onRemoteEvent = opts.onRemoteEvent;
    this.onRemoteControl = opts.onRemoteControl;
    this.onReportPosition = opts.onReportPosition;
    this.resolveMediaForBroadcast = opts.resolveMediaForBroadcast;
    this.onBarrierActivated = opts.onBarrierActivated;
    this.wsImpl = opts.wsImpl ?? NodeWebSocket;
    this.config = this.loadConfig();
    this.activeProtocol = this.config.protocol;
  }

  /* ============================================================
     配置持久化（记忆房间号、稳定客户端 ID、昵称、自动重连）
     ============================================================ */

  private loadConfig(): WatchPartyConfig {
    const fallback: WatchPartyConfig = {
      serverUrl: DEFAULT_WATCH_PARTY_SERVER,
      serverToken: DEFAULT_WATCH_PARTY_TOKEN,
      protocol: 'starbase-sync',
      stableClientId: generateStableClientId(),
      nick: defaultNick(),
      lastRoomCode: '',
      autoReconnect: false,
      savedRooms: [],
    };
    try {
      if (!existsSync(this.cfgPath)) return fallback;
      const raw = JSON.parse(readFileSync(this.cfgPath, 'utf8')) as Partial<WatchPartyConfig>;
      const serverUrl = String(raw.serverUrl || '').trim().replace(/\/+$/, '') || DEFAULT_WATCH_PARTY_SERVER;
      const serverToken = String(raw.serverToken || '').trim() || DEFAULT_WATCH_PARTY_TOKEN;
      const rawProto = raw.protocol === 'legacy' || raw.protocol === 'starbase-sync' ? raw.protocol : undefined;
      const protocol = detectWatchPartyProtocol(serverUrl, rawProto);
      const rawClientId = String(raw.stableClientId || '').trim();
      const stableClientId = /^[A-Za-z0-9_-]{8,64}$/.test(rawClientId) ? rawClientId : fallback.stableClientId;
      const rooms: WatchPartySavedRoom[] = Array.isArray(raw.savedRooms)
        ? raw.savedRooms
          .filter((r): r is WatchPartySavedRoom => !!r && typeof r.code === 'string' && r.code.trim().length >= 4)
          .map((r) => {
            const rSrv = r.serverUrl ? String(r.serverUrl).trim().replace(/\/+$/, '') : '';
            const rRawProto = r.protocol === 'legacy' || r.protocol === 'starbase-sync' ? r.protocol : undefined;
            const rProto = detectWatchPartyProtocol(rSrv || serverUrl, rRawProto ?? (rSrv ? undefined : rawProto));
            const cleanCode = normalizeRoomCodeFor(r.code, rProto);
            return {
              code: cleanCode,
              label: String(r.label || '').trim().slice(0, 24) || `房间 ${cleanCode}`,
              ...(rSrv ? { serverUrl: rSrv } : {}),
              ...(r.serverToken ? { serverToken: String(r.serverToken).trim() } : {}),
              protocol: rProto,
              lastUsedAt: Number(r.lastUsedAt) || Date.now(),
              pinned: !!r.pinned,
            };
          })
          .filter((r) => r.code.length >= 4)
          .slice(0, MAX_SAVED_ROOMS)
        : [];
      const rawLast = String(raw.lastRoomCode || '').trim();
      const matchedLast = rooms.find((r) => r.code === rawLast || r.code === normalizeRoomCode(rawLast));
      const lastRoomCode = matchedLast
        ? matchedLast.code
        : normalizeRoomCodeFor(rawLast, protocol);
      return {
        serverUrl,
        serverToken,
        protocol,
        stableClientId,
        nick: String(raw.nick || '').trim().slice(0, 20) || fallback.nick,
        lastRoomCode,
        autoReconnect: false,
        savedRooms: rooms,
      };
    } catch {
      return fallback;
    }
  }

  private saveConfig(): void {
    try {
      mkdirSync(dirname(this.cfgPath), { recursive: true });
      const tmp = `${this.cfgPath}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.config, null, 2), 'utf8');
      renameSync(tmp, this.cfgPath);
    } catch (e) {
      this.log(`保存配置失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private rememberRoom(
    code: string,
    opts: {
      label?: string;
      serverUrl?: string;
      serverToken?: string;
      protocol?: WatchPartyProtocol;
      pinned?: boolean;
    } = {},
  ): void {
    const prevList = [...this.config.savedRooms];
    const proto = opts.protocol ?? this.activeProtocol ?? this.config.protocol;
    const clean = normalizeRoomCodeFor(code, proto);
    if (clean.length < 4) return;
    const idx = prevList.findIndex((r) => r.code === clean);
    const existing = idx >= 0 ? prevList[idx]! : null;
    const srv = opts.serverUrl || existing?.serverUrl;
    const tok = opts.serverToken !== undefined ? opts.serverToken : existing?.serverToken;
    const entryProto = opts.protocol ?? existing?.protocol ?? proto;
    const entry: WatchPartySavedRoom = {
      code: clean,
      label: (opts.label?.trim().slice(0, 24)) || existing?.label || `专属房间 ${clean}`,
      ...(srv ? { serverUrl: srv } : {}),
      ...(tok ? { serverToken: tok } : {}),
      protocol: entryProto,
      lastUsedAt: Date.now(),
      pinned: opts.pinned !== undefined ? opts.pinned : (existing?.pinned ?? prevList.length === 0),
    };
    if (idx >= 0) prevList.splice(idx, 1);
    prevList.unshift(entry);
    prevList.sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.lastUsedAt - a.lastUsedAt);
    this.config = {
      ...this.config,
      lastRoomCode: clean,
      savedRooms: prevList.slice(0, MAX_SAVED_ROOMS),
    };
    this.saveConfig();
  }

  private enrichRoomLabelWithPartner(partnerNick: string): void {
    if (!this.roomCode || !partnerNick) return;
    const cur = this.config.savedRooms.find((r) => r.code === this.roomCode);
    if (!cur) return;
    if (/^(专属房间|房间)\s+[A-Za-z0-9_-]+$/.test(cur.label)) {
      this.rememberRoom(this.roomCode, { label: `与 ${partnerNick} 一起看`, pinned: cur.pinned, protocol: cur.protocol });
      this.emitState();
    }
  }

  /* ============================================================
     对外只读快照 & 配置更新
     ============================================================ */

  getState(): WatchPartyState {
    const proto = this.status === 'disconnected' ? this.config.protocol : this.activeProtocol;
    return {
      status: this.status,
      error: this.error,
      serverUrl: this.config.serverUrl,
      serverToken: this.config.serverToken,
      protocol: proto,
      nick: this.config.nick,
      clientId: this.clientId,
      roomCode: this.roomCode,
      isHost: !!this.clientId && this.clientId === this.hostId,
      hostOnly: this.hostOnly,
      members: this.members,
      media: this.media,
      playback: this.playback,
      rttMs: Math.round(this.rttMs),
      clockOffsetMs: Math.round(this.clockOffsetMs),
      lastRoomCode: this.config.lastRoomCode,
      autoReconnect: this.config.autoReconnect,
      savedRooms: this.config.savedRooms,
      barrier: this.barrier ? {
        id: this.barrier.id,
        ready: this.barrier.ready.size,
        total: this.barrier.participants.size,
        selfReady: this.barrier.ready.has(this.clientId),
        timeoutAt: this.barrier.timeoutAt,
      } : null,
      lateJoining: this.lateJoining,
      awaitingBarrierMedia: this.awaitingBarrierMedia,
    };
  }

  isAwaitingBarrierMedia(): boolean {
    return this.awaitingBarrierMedia;
  }

  /** 注入"本机真实播放进度"采样器（PlaybackController 在 ipc.ts 里晚于服务构造） */
  setReportPositionProvider(fn: WatchPartyServiceOptions['onReportPosition']): void {
    this.onReportPosition = fn;
  }

  /** v4.6.14：挂载网盘视频广播前升级器（把 quark-drive 升级为跨账号可用的 quark-share） */
  setMediaBroadcastResolver(fn: WatchPartyServiceOptions['resolveMediaForBroadcast']): void {
    this.resolveMediaForBroadcast = fn;
  }

  /** 注入屏障激活回调，供播放器即时触发就绪检测（避免暂停停泵漏发 ready） */
  setBarrierActivatedHandler(fn: (() => void) | undefined): void {
    this.onBarrierActivated = fn;
  }

  /** v5.0.6：注入断线/退出房间回调，及时清除软追帧并复位 mpv 标称倍速 */
  setDisconnectedHandler(fn: (() => void) | undefined): void {
    this.onDisconnected = fn;
  }

  /**
   * v5.0.6：系统休眠唤醒/锁屏恢复时立即探活或跳过退避重连，
   * 避免睡眠期间断掉的半开 TCP 在恢复后干等 28s 甚至卡死。
   */
  probeOrReconnectOnWake(): void {
    if (!this.wantConnected || !this.roomCode || !this.config.serverUrl) return;
    if (this.status === 'reconnecting') {
      if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
      this.reconnectAttempt = 0;
      clearProxyCache();
      this.wpLog('系统唤醒：跳过退避，立即重连房间');
      void this.openSocket(
        this.config.serverUrl,
        this.config.serverToken,
        this.activeProtocol,
        'join',
        this.roomCode,
        this.config.nick,
        undefined,
        true,
      ).catch(() => { /* */ });
      return;
    }
    if (this.status === 'connected' && this.ws && this.ws.readyState === 1) {
      const ws = this.ws;
      const prevRx = this.lastPongAtMs;
      const curSeq = this.connSeq;
      if (this.activeProtocol === 'starbase-sync') {
        const curRtt = this.effectiveRttMs();
        this.sendJson({
          type: 'ping',
          clientTime: localNowMs(),
          ...(curRtt > 0 ? { rttMs: Math.round(curRtt) } : {}),
        });
      } else {
        this.sendJson({ type: 'ping', t0: localNowMs() });
      }
      if (this.wakeProbeTimer) clearTimeout(this.wakeProbeTimer);
      this.wakeProbeTimer = setTimeout(() => {
        this.wakeProbeTimer = null;
        if (curSeq === this.connSeq && this.ws === ws && this.lastPongAtMs === prevRx) {
          this.wpLog('系统唤醒后 3.5s 探活无响应，主动重连');
          clearProxyCache();
          try { ws.close(4000, 'wake probe timeout'); } catch { /* */ }
        }
      }, 3_500);
      this.wakeProbeTimer.unref?.();
    }
  }

  /** 远端同步拉片进入/结束标记：防止慢网 >20s 抑制窗过期误反向广播 media_change */
  beginRemoteMediaApply(): void {
    this.remoteMediaApplyDepth++;
  }

  endRemoteMediaApply(): void {
    this.remoteMediaApplyDepth = Math.max(0, this.remoteMediaApplyDepth - 1);
  }

  getDriftTargetSec(): number | null {
    if (this.awaitingBarrierMedia || this.barrier || this.lateJoining || this.pausedForPeerBuffering) return null;
    if (Date.now() < this.driftSuspendUntil) return null;
    if (!this.playback || this.playback.paused) return null;
    if (!this.localMedia || !this.media || !isSameWatchPartyMedia(this.localMedia, this.media)) return null;
    return predictPlaybackPosition(this.playback, localNowMs(), this.clockOffsetMs);
  }

  isConnected(): boolean {
    return this.status === 'connected' && !!this.roomCode && !!this.ws && this.ws.readyState === 1;
  }

  isHost(): boolean {
    return !!this.clientId && this.clientId === this.hostId;
  }

  isApplyingRemoteControl(): boolean {
    return this.remoteControlInFlight > 0 || Date.now() < this.suppressControlUntil;
  }

  /** v4.6.6：引用计数闸门 —— 远端 seek/pause 异步链全程持有，期间本机状态泵不上报，落地后延 450ms 释放 */
  beginRemoteControl(): void {
    this.remoteControlInFlight++;
  }

  endRemoteControl(): void {
    this.remoteControlInFlight = Math.max(0, this.remoteControlInFlight - 1);
    if (this.remoteControlInFlight === 0) this.suppressControlUntil = Date.now() + 450;
  }

  /** v4.6.6：1s 漂移心跳只有在真要纠偏时才短暂占用抑制窗，正常±100ms 内绝不吞本地点击 */
  markDriftCorrection(ms = 400): void {
    this.suppressControlUntil = Math.max(this.suppressControlUntil, Date.now() + ms);
  }

  /** v4.6.6：换画质等本地重载期间挂起漂移心跳与 seek 上报 */
  suspendDrift(ms: number): void {
    this.driftSuspendUntil = Math.max(this.driftSuspendUntil, Date.now() + Math.max(0, ms));
  }

  isApplyingRemoteMedia(): boolean {
    return this.remoteMediaApplyDepth > 0 || Date.now() < this.suppressMediaUntil;
  }

  private emitState(): void {
    try { this.onState?.(this.getState()); } catch { /* */ }
  }

  private emitEvent(ev: WatchPartyRemoteEvent): void {
    try { this.onRemoteEvent?.(ev); } catch { /* */ }
  }

  private wpLog(msg: string): void {
    try { this.log(`[watch-party] ${msg}`); } catch { /* */ }
  }

  private hostOf(url: string): string {
    try { return new URL(url).host; } catch { return 'invalid-url'; }
  }

  private roomTag(code: string): string {
    const c = String(code || '');
    if (c.length <= 8) return c;
    return `${c.slice(0, 4)}…${c.slice(-4)}`;
  }

  private clampSpeed(v: unknown): number {
    const clean = Math.round(Math.max(0.25, Math.min(4, Number(v) || 1)) * 100) / 100;
    /* v5.0.7：拒绝接受旧版本或房间残留的追帧微调倍速（0.85~1.18 非 1.0），自动归正为 1.0 原速 */
    if (clean > 0.85 && clean < 1.18 && clean !== 1) return 1;
    return clean;
  }

  private noteLocalPlayback(state: { readonly positionSec: number; readonly paused: boolean; readonly speed?: number }): void {
    const pos = Math.max(0, Number(state.positionSec) || 0);
    this.localHint = {
      positionSec: pos,
      paused: !!state.paused,
      speed: this.clampSpeed(state.speed ?? this.localHint?.speed ?? 1),
      at: localNowMs(),
    };
  }

  /** 播放控制器 4Hz 状态泵在未入房时也会喂位置，保证“先播片再入房”能带出真实秒数 */
  noteLocalPlaybackFromTick(state: { readonly positionSec: number; readonly paused: boolean; readonly speed?: number }): void {
    if (!this.localMedia) return;
    this.noteLocalPlayback(state);
  }

  private localPositionNowSec(): number {
    const h = this.localHint;
    if (!h) return 0;
    if (h.paused) return Math.max(0, h.positionSec);
    const elapsed = Math.max(0, Math.min(6 * 3600, (localNowMs() - h.at) / 1000));
    return Math.max(0, h.positionSec + elapsed * h.speed);
  }

  private localPlaybackSnapshot(): { positionSec: number; paused: boolean; speed: number } {
    return {
      positionSec: this.localPositionNowSec(),
      paused: !!this.localHint?.paused,
      speed: this.clampSpeed(this.localHint?.speed ?? 1),
    };
  }

  private updateLocalHintFromPlayback(pb: WatchPartyPlayback): void {
    const now = localNowMs();
    const target = predictPlaybackPosition(pb, now, this.clockOffsetMs);
    this.localHint = {
      positionSec: Math.max(0, target),
      paused: !!pb.paused,
      speed: this.clampSpeed(pb.speed),
      at: now,
    };
  }

  private markSelfPresence(mode: 'watching' | 'idle', send = true): void {
    if (!this.clientId) return;
    let changed = false;
    let prevMode: 'watching' | 'idle' | undefined;
    this.members = this.members.map((m) => {
      if (m.id !== this.clientId) return m;
      prevMode = m.mode;
      if (m.mode === mode) return m;
      changed = true;
      return { ...m, mode };
    });
    if (send && this.isConnected() && this.activeProtocol === 'starbase-sync') {
      if (mode === 'watching' && prevMode !== 'watching') {
        this.lastAutoPullExpectedAtMs = localNowMs();
      }
      this.sendJson({ type: 'presence', mode });
    }
    if (changed) this.emitState();
  }

  private parseIdList(raw: unknown): string[] | null {
    if (!Array.isArray(raw)) return null;
    return raw.map((x) => String(x || '')).filter(Boolean);
  }

  private clearPeerBufferingState(): void {
    this.peerBufferingIds.clear();
    this.pausedForPeerBuffering = false;
    this.peerBufferingHoldSec = -1;
    if (this.peerBufferGraceTimer) { clearTimeout(this.peerBufferGraceTimer); this.peerBufferGraceTimer = null; }
    if (this.peerBufferResumeTimer) { clearTimeout(this.peerBufferResumeTimer); this.peerBufferResumeTimer = null; }
    if (this.peerBufferSafetyTimer) { clearTimeout(this.peerBufferSafetyTimer); this.peerBufferSafetyTimer = null; }
    if (this.peerBufferAnchorTimer) { clearTimeout(this.peerBufferAnchorTimer); this.peerBufferAnchorTimer = null; }
    if (this.localBufferDebounceTimer) { clearTimeout(this.localBufferDebounceTimer); this.localBufferDebounceTimer = null; }
    this.localBufferingReported = false;
  }

  /** 三端对齐参数：上报防抖 500ms 报 true，恢复立即报 false */
  notifyLocalBuffering(buffering: boolean): void {
    if (!this.isConnected() || this.activeProtocol !== 'starbase-sync') return;
    if (this.barrier || this.lateJoining || this.awaitingBarrierMedia) {
      if (this.localBufferDebounceTimer) { clearTimeout(this.localBufferDebounceTimer); this.localBufferDebounceTimer = null; }
      this.localBufferingReported = false;
      return;
    }
    if (buffering) {
      if (this.localBufferingReported || this.localBufferDebounceTimer) return;
      this.localBufferDebounceTimer = setTimeout(() => {
        this.localBufferDebounceTimer = null;
        if (!this.isConnected() || this.barrier || this.lateJoining || this.awaitingBarrierMedia) return;
        this.localBufferingReported = true;
        this.sendJson({ type: 'buffering', buffering: true });
      }, 650);
      this.localBufferDebounceTimer.unref?.();
    } else {
      if (this.localBufferDebounceTimer) { clearTimeout(this.localBufferDebounceTimer); this.localBufferDebounceTimer = null; }
      if (this.localBufferingReported) {
        this.localBufferingReported = false;
        this.sendJson({ type: 'buffering', buffering: false });
        /* v5.0.1：本机明显卡顿恢复后立即向对端拉取最新实时锚点，无需手动暂停重对齐 */
        this.requestLiveAnchor(true);
      }
    }
  }

  private clearBarrierState(): void {
    if (this.barrierReleaseTimer) { clearTimeout(this.barrierReleaseTimer); this.barrierReleaseTimer = null; }
    if (this.postReleaseAnchorTimer) { clearTimeout(this.postReleaseAnchorTimer); this.postReleaseAnchorTimer = null; }
    this.barrier = null;
    this.barrierTargetPosSec = -1;
    this.pendingLiveBarrierId = '';
    this.pendingMediaPlayAck = false;
    /* v4.6.6：屏障结束/取消必须一并解掉"等待新片"，否则 4 条路径任一遗漏就永久锁死 */
    this.awaitingBarrierMedia = false;
    /* v5.2.0：屏障取消/结束后收缩 25s 长抑制窗到 600ms 防回声尾窗，避免后续 24s 控制与追帧静默失效 */
    this.suppressControlUntil = Math.min(this.suppressControlUntil, Date.now() + 600);
  }

  private beginLateJoin(): void {
    this.lateJoining = true;
    if (this.lateJoinTimer) clearTimeout(this.lateJoinTimer);
    this.lateJoinTimer = setTimeout(() => {
      this.lateJoinTimer = null;
      if (!this.lateJoining) return;
      this.lateJoining = false;
      this.wpLog('后入预缓冲 20s 超时，放弃等待并回到常规对齐');
      this.emitState();
    }, 20_000);
    this.lateJoinTimer.unref?.();
  }

  private clearLateJoin(): void {
    if (this.lateJoinTimer) { clearTimeout(this.lateJoinTimer); this.lateJoinTimer = null; }
    this.lateJoining = false;
  }

  /** v5.0.0：本地主动发起切集/切台瞬间（t=0）经由 SyncSessionFsm 递增 mediaEpoch 并清理旧态 */
  beginLocalMediaSwitch(): void {
    this.fsm.beginLocalMediaSwitch(this.localMedia);
    this.suppressMediaUntil = 0;
    this.pendingSyncMedia = null;
    this.awaitingBarrierMedia = false;
    if (this.lateJoining) this.clearLateJoin();
    if (this.barrier) this.clearBarrierState();
    this.clearPeerBufferingState();
  }

  /** v5.0.0：统一委托 SyncSessionFsm 判断在途旧集状态包是否属于切集回弹 */
  private isStaleMediaDuringLocalSwitch(incoming: WatchPartyMedia | null, op?: string): boolean {
    return this.fsm.isStaleMediaDuringLocalSwitch(incoming, this.localMedia, op);
  }

  private activateBarrier(id: string, readyIds: string[] | null, memberIds: string[] | null, timeoutMs = 0): void {
    if (!id) return;
    /* 跨端不可直接拉起的片源（如安卓 cms_vod）：立刻发 presence: idle 退出屏障，不暂停本机无关视频 */
    if (this.media?.kind === 'local' && this.media.unresolvable) {
      this.lateJoining = false;
      this.awaitingBarrierMedia = false;
      this.markSelfPresence('idle');
      this.emitState();
      return;
    }
    /* v4.6.17：直播频道无时间轴进度，绝不因点播屏障暂停直播流；同台立即回报 ready，暂未切台则记住待切完立即回报 */
    if (this.media?.kind === 'live') {
      this.lateJoining = false;
      if (isSameWatchPartyMedia(this.localMedia, this.media)) {
        this.awaitingBarrierMedia = false;
        this.pendingLiveBarrierId = '';
        this.sendJson({ type: 'ready', barrierId: id });
        this.markSelfPresence('watching');
      } else {
        this.pendingLiveBarrierId = id;
      }
      this.emitState();
      return;
    }
    const ttl = Number(timeoutMs) > 0 ? Number(timeoutMs) : 25_000;
    const members = memberIds && memberIds.length ? memberIds : this.members.map((m) => m.id);
    const nextPosSec = this.playback ? Math.max(0, Number(this.playback.positionSec) || 0) : -1;
    this.clearPeerBufferingState();
    if (this.barrier && this.barrier.id === id) {
      if (memberIds && memberIds.length) this.barrier.participants = new Set(memberIds);
      if (readyIds) this.barrier.ready = new Set(readyIds.filter((x) => this.barrier!.participants.has(x)));
      this.barrier.timeoutAt = Date.now() + ttl;
      const posMoved = nextPosSec >= 0 && this.barrierTargetPosSec >= 0 && Math.abs(nextPosSec - this.barrierTargetPosSec) > 0.5;
      if (posMoved) {
        this.barrierTargetPosSec = nextPosSec;
        this.pauseLocalForBarrier();
      }
      this.emitState();
      /* 二次 seek 清空 ready 时必须主动唤醒播放器就绪检查，避免 paused 停泵永久漏发 ready */
      if (!this.barrier.ready.has(this.clientId)) {
        try { this.onBarrierActivated?.(); } catch { /* */ }
      }
      return;
    }
    this.lateJoining = false;
    this.barrierTargetPosSec = nextPosSec;
    this.barrier = {
      id,
      participants: new Set(members),
      ready: new Set((readyIds ?? []).filter((x) => members.includes(x))),
      timeoutAt: Date.now() + ttl,
    };
    this.wpLog(`起播屏障等待 barrier=${id} 成员=${members.length}`);
    this.pauseLocalForBarrier();
    this.emitState();
    try { this.onBarrierActivated?.(); } catch { /* */ }
  }

  private pauseLocalForBarrier(): void {
    if (!this.playback) return;
    this.suppressControlUntil = Date.now() + 25_000;
    try {
      this.onRemoteControl?.({
        action: 'pause',
        playback: { ...this.playback, paused: true, startAtServerTime: undefined },
        targetPositionSec: this.playback.positionSec,
        actorNick: this.playback.updatedBy || '一起看',
      });
    } catch { /* */ }
  }

  private completeLateJoin(): void {
    if (!this.lateJoining) return;
    const pb = this.playback;
    /* v5.0.3：若 peer_watching 拉片时首帧早于 liveAnchor 到达（playback 尚为空），保留 lateJoining 等待快照到达再开播 */
    if (!pb) { this.emitState(); return; }
    /* 先校验片源一致再清 lateJoining：避免本机旧片 fileLoaded=true 提前毁掉新片的后入预缓冲态 */
    if (this.media && this.localMedia && !isSameWatchPartyMedia(this.localMedia, this.media)) {
      this.wpLog('后入预缓冲就绪但片源不符，保持等待正确片源');
      this.emitState();
      return;
    }
    this.clearLateJoin();
    this.lastLateJoinDoneAtMs = localNowMs();
    const speed = this.clampSpeed(pb.speed);
    const now = localNowMs();
    const baseTarget = predictPlaybackPosition(pb, now, this.clockOffsetMs);
    const target = Math.max(0, baseTarget);
    const playPb: WatchPartyPlayback = {
      ...pb,
      paused: !!pb.paused,
      positionSec: target,
      speed,
      serverTime: Math.round(now + this.clockOffsetMs),
    };
    this.localHint = {
      positionSec: target,
      paused: !!pb.paused,
      speed,
      at: now,
    };
    this.suppressControlUntil = Date.now() + 1200;
    try {
      this.onRemoteControl?.({ action: pb.paused ? 'pause' : 'play', playback: playPb, targetPositionSec: target, actorNick: pb.updatedBy || '对方' });
    } catch { /* */ }
    this.markSelfPresence('watching');
    this.wpLog(`后入预缓冲就绪，切入房间进度 ${fmtClockShort(target)}${pb.paused ? ' 暂停' : ''}`);
    this.emitState();
  }

  /** 本机播放器首帧与缓冲均已就绪（PC: mpv file-loaded + !paused-for-cache） */
  notifyLocalPlayerReady(): void {
    if (!this.isConnected() || this.activeProtocol !== 'starbase-sync') return;
    if (this.lateJoining) {
      this.completeLateJoin();
      return;
    }
    if (this.awaitingBarrierMedia) {
      if (!isSameWatchPartyMedia(this.localMedia, this.media)) return;
      this.awaitingBarrierMedia = false;
      this.markSelfPresence('watching');
    }
    if (this.barrier) {
      if (!isSameWatchPartyMedia(this.localMedia, this.media)) return;
      if (this.barrier.ready.has(this.clientId)) return;
      this.barrier.ready.add(this.clientId);
      this.sendJson({ type: 'ready', barrierId: this.barrier.id });
      if (this.playback) {
        this.localHint = {
          positionSec: this.playback.positionSec,
          paused: true,
          speed: this.clampSpeed(this.playback.speed),
          at: localNowMs(),
        };
      }
      this.wpLog(`上报 ready barrier=${this.barrier.id} (${this.barrier.ready.size}/${this.barrier.participants.size})`);
      this.emitState();
      return;
    }
    this.syncAfterRemoteMediaReady();
  }

  /** 把本机当前片源（含实时进度）推到房间；房间残留旧 media 时也会强制覆盖 */
  private pushLocalMediaToRoom(reason: string): boolean {
    const media = this.localMedia;
    if (!media || !this.isConnected() || this.activeProtocol !== 'starbase-sync') return false;
    if (this.lateJoining) {
      this.wpLog(`后入预缓冲中，暂不上报片源《${media.title}》`);
      return true;
    }
    if (media.kind === 'quark-drive' && this.resolveMediaForBroadcast) {
      this.triggerAsyncDriveBroadcast(media, reason);
      return true;
    }
    return this.sendMediaChangeNow(media, reason);
  }

  /** v4.6.14：实际向 starbase-sync 房间下发 media_change */
  private sendMediaChangeNow(media: WatchPartyMedia, reason: string): boolean {
    if (!this.isConnected() || this.activeProtocol !== 'starbase-sync') return false;
    const sm = toStarbaseSyncMedia(media);
    if (!sm) return false;
    if (!this.clientId) this.clientId = this.config.stableClientId;
    /* 服务端会把 media_change 发起者设为 room.authorityId，本地立即对齐避免 sync_tick 断流 */
    this.authorityClientId = this.clientId;
    const pb = this.localPlaybackSnapshot();
    const posMs = Math.max(0, Math.round(pb.positionSec * 1000));
    this.localMedia = media;
    this.media = media;
    this.playback = {
      paused: pb.paused,
      positionSec: posMs / 1000,
      speed: pb.speed,
      serverTime: Math.round(localNowMs() + this.clockOffsetMs),
      updatedBy: this.config.nick,
      updatedById: this.clientId,
    };
    this.pendingMediaPlayAck = !pb.paused;
    this.sendJson({
      type: 'media_change',
      media: sm,
      playing: !pb.paused,
      positionMs: posMs,
      speed: pb.speed,
    });
    this.markSelfPresence('watching');
    this.wpLog(`推送本机片源 → 《${media.title}》@${fmtClockShort(pb.positionSec)}${pb.paused ? ' 暂停' : ''}（${reason}）`);
    this.emitState();
    return true;
  }

  /** v4.6.14：异步把本机「我的网盘」视频升级成临时分享再广播（不阻塞本地起播，支持切集/离房取消） */
  private triggerAsyncDriveBroadcast(
    media: Extract<WatchPartyMedia, { readonly kind: 'quark-drive' }>,
    reason: string,
  ): void {
    const resolver = this.resolveMediaForBroadcast;
    if (!resolver) {
      this.sendMediaChangeNow(media, reason);
      return;
    }
    const seq = ++this.broadcastResolveSeq;
    const fid = media.driveFid;
    this.wpLog(`正在为我的网盘视频《${media.title}》生成临时同步分享…（${reason}）`);
    void resolver(media)
      .then((resolved) => {
        if (seq !== this.broadcastResolveSeq) return;
        if (!this.isConnected() || this.activeProtocol !== 'starbase-sync' || this.lateJoining) return;
        if (!this.localMedia || !isSameWatchPartyMedia(this.localMedia, media)) return;
        const target = resolved ?? media;
        if (target.kind === 'quark-drive' && target.driveFid !== fid) return;
        this.sendMediaChangeNow(target, `${reason}·网盘同步`);
      })
      .catch(() => {
        if (seq !== this.broadcastResolveSeq) return;
        if (!this.isConnected() || this.activeProtocol !== 'starbase-sync' || this.lateJoining) return;
        if (!this.localMedia || !isSameWatchPartyMedia(this.localMedia, media)) return;
        this.sendMediaChangeNow(media, `${reason}·网盘直连降级`);
      });
  }

  /** 手动推送当前正在播放的内容（UI 按钮）；清掉抑制窗保证同片也重新广播 */
  pushLocalMedia(): Result<void> {
    if (!this.isConnected()) return fail(appError('BAD_INPUT', '当前未加入一起看房间'));
    if (this.activeProtocol !== 'starbase-sync') return fail(appError('BAD_INPUT', '当前房间不支持跨端推送'));
    if (!this.localMedia) return fail(appError('BAD_INPUT', '当前没有正在播放的内容可推送'));
    if (!toStarbaseSyncMedia(this.localMedia)) {
      return fail(appError('BAD_INPUT', '当前内容不支持跨端同步（仅支持夸克分享、我的网盘与电视台直播）'));
    }
    this.suppressMediaUntil = 0;
    this.pushLocalMediaToRoom('手动推送');
    return ok(undefined);
  }

  updateConfig(patch: {
    readonly nick?: string;
    readonly serverUrl?: string;
    readonly serverToken?: string;
    readonly protocol?: WatchPartyProtocol;
    readonly autoReconnect?: boolean;
  }): WatchPartyState {
    const nextNick = patch.nick !== undefined ? String(patch.nick).trim().slice(0, 20) || this.config.nick : this.config.nick;
    const nextServer = patch.serverUrl !== undefined
      ? String(patch.serverUrl).trim().replace(/\/+$/, '')
      : this.config.serverUrl;
    const nextToken = patch.serverToken !== undefined
      ? String(patch.serverToken).trim()
      : this.config.serverToken;
    const nextProto = patch.protocol !== undefined
      ? patch.protocol
      : (patch.serverUrl !== undefined
        ? (this.config.protocol === 'starbase-sync' && !/\/ws$/i.test(nextServer) && !/:18920\b/.test(nextServer)
          ? 'starbase-sync'
          : detectWatchPartyProtocol(nextServer))
        : this.config.protocol);
    const nextAuto = patch.autoReconnect !== undefined ? !!patch.autoReconnect : this.config.autoReconnect;
    const nickChanged = nextNick !== this.config.nick;
    this.config = {
      ...this.config,
      nick: nextNick,
      serverUrl: nextServer,
      serverToken: nextToken,
      protocol: nextProto,
      autoReconnect: nextAuto,
    };
    this.saveConfig();
    if (nickChanged && this.isConnected()) {
      if (this.activeProtocol === 'legacy') {
        this.sendJson({ type: 'rename', nick: nextNick });
      } else if (this.activeProtocol === 'starbase-sync' && this.roomCode && this.config.serverUrl) {
        /* starbase-sync 服务端仅在 enter 时读 nickname，静默重连一次使新昵称即时生效 */
        const curRoom = this.roomCode;
        void this.openSocket(this.config.serverUrl, this.config.serverToken, 'starbase-sync', 'join', curRoom, nextNick, undefined, true).catch(() => { /* */ });
      }
    }
    this.emitState();
    return this.getState();
  }

  updateSavedRoom(code: string, patch: { readonly label?: string; readonly pinned?: boolean }): WatchPartyState {
    const raw = String(code || '').trim();
    const existing = this.config.savedRooms.find((r) => r.code === raw || r.code === normalizeRoomCode(raw));
    const proto = existing?.protocol ?? this.config.protocol;
    const clean = existing ? existing.code : normalizeRoomCodeFor(raw, proto);
    if (clean.length < 4) return this.getState();
    this.rememberRoom(clean, { ...patch, protocol: proto });
    this.emitState();
    return this.getState();
  }

  removeSavedRoom(code: string): WatchPartyState {
    const raw = String(code || '').trim();
    const upper = normalizeRoomCode(raw);
    const savedRooms = this.config.savedRooms.filter((r) => r.code !== raw && r.code !== upper);
    const removedLast = this.config.lastRoomCode === raw || this.config.lastRoomCode === upper;
    const lastRoomCode = removedLast ? (savedRooms[0]?.code ?? '') : this.config.lastRoomCode;
    this.config = { ...this.config, savedRooms, lastRoomCode };
    this.saveConfig();
    this.emitState();
    return this.getState();
  }

  inviteText(code?: string): string {
    const proto = this.status === 'disconnected' ? this.config.protocol : this.activeProtocol;
    const c = normalizeRoomCodeFor(code || this.roomCode || this.config.lastRoomCode, proto);
    if (!c) return '';
    return formatWatchPartyInvite(c, this.config.serverUrl, this.config.serverToken, proto, this.config.nick);
  }

  /** 手动重回置顶/最近专属房间（冷启动不自动连接，由主页面按钮或弹窗触发） */
  async joinRemembered(): Promise<Result<WatchPartyState>> {
    const rooms = this.config.savedRooms;
    const saved = rooms.find((r) => r.pinned)
      ?? rooms.find((r) => r.code === this.config.lastRoomCode)
      ?? rooms[0];
    const code = saved?.code || this.config.lastRoomCode;
    if (!code) {
      return fail(appError('BAD_INPUT', '还没有记住的专属房间，请先复制「STARBASE-SYNC://」口令完成绑定'));
    }
    const srv = saved?.serverUrl || this.config.serverUrl;
    const proto = saved?.protocol ?? this.config.protocol;
    const tok = saved?.serverToken !== undefined ? saved.serverToken : this.config.serverToken;
    return this.connect({
      code,
      create: false,
      ...(srv ? { serverUrl: srv } : {}),
      ...(tok !== undefined ? { serverToken: tok } : {}),
      protocol: proto,
    });
  }

  /** 启动后按用户显式配置自动重回上次/置顶房间（离线模式严格禁止） */
  maybeAutoReconnect(): void {
    if (process.env[OFFLINE_ENV_KEY] === '1') return;
    const rooms = this.config.savedRooms;
    const saved = rooms.find((r) => r.pinned)
      ?? rooms.find((r) => r.code === this.config.lastRoomCode)
      ?? rooms[0];
    const targetCode = saved?.code || this.config.lastRoomCode;
    if (!this.config.autoReconnect || !targetCode) return;
    const targetSrv = saved?.serverUrl || this.config.serverUrl;
    if (!targetSrv) return;
    const targetProto = saved?.protocol ?? this.config.protocol;
    this.log(`自动重连记忆房间：${targetCode}（${targetProto}）`);
    void this.connect({
      code: targetCode,
      create: false,
      serverUrl: targetSrv,
      ...(saved?.serverToken ? { serverToken: saved.serverToken } : {}),
      protocol: targetProto,
    }).catch(() => { /* */ });
  }

  /* ============================================================
     建房 / 进房 / 离房
     ============================================================ */

  async connect(req: WatchPartyJoinRequest): Promise<Result<WatchPartyState>> {
    let parsedCode = '';
    let parsedProto: WatchPartyProtocol | undefined;
    let parsedInviter = '';
    let srvUrl = String(req.serverUrl ?? '').trim().replace(/\/+$/, '') || this.config.serverUrl;
    let srvToken = req.serverToken !== undefined ? String(req.serverToken).trim() : this.config.serverToken;
    if (req.code) {
      const rawCode = String(req.code).trim();
      const provisionalProto = req.protocol ?? detectWatchPartyProtocol(srvUrl);
      const bareCrossEnd = provisionalProto === 'starbase-sync'
        && /^[A-Za-z0-9_-]{8,32}$/.test(rawCode)
        && !/STARBASE-SYNC:\/\/|@wss?:\/\/|#|星幕一起看|房间码|分享码|口令/i.test(rawCode);
      if (bareCrossEnd) {
        parsedCode = rawCode;
        parsedProto = 'starbase-sync';
      } else {
        const parsed = parseWatchPartyInvite(rawCode);
        if (parsed) {
          parsedCode = parsed.code;
          if (parsed.serverUrl) srvUrl = parsed.serverUrl.replace(/\/+$/, '');
          if (parsed.serverToken !== undefined) srvToken = parsed.serverToken.trim();
          if (parsed.protocol) parsedProto = parsed.protocol;
          if (parsed.inviterName) parsedInviter = parsed.inviterName;
        }
      }
    }
    /** 若用户在服务器地址栏直接贴入了带 ?token= 的地址，自动拆出密钥并清洗地址 */
    if (srvUrl && /[?&]token=/i.test(srvUrl)) {
      try {
        const u = new URL(srvUrl);
        const tok = u.searchParams.get('token')?.trim();
        if (tok && !srvToken) srvToken = tok;
        u.search = '';
        u.hash = '';
        srvUrl = u.toString().replace(/\/+$/, '');
      } catch { /* */ }
    }
    const explicitProto = parsedProto ?? req.protocol;
    const proto = detectWatchPartyProtocol(srvUrl, explicitProto);
    let wantCode = parsedCode
      ? normalizeRoomCodeFor(parsedCode, proto)
      : normalizeRoomCodeFor(req.code || '', proto);
    if (req.create && proto === 'starbase-sync' && wantCode.length < 8) {
      wantCode = generateStarbaseRoomId();
    }
    const minLen = proto === 'starbase-sync' ? 8 : 4;
    if (!req.create && wantCode.length < minLen) {
      return fail(appError(
        'BAD_INPUT',
        proto === 'starbase-sync'
          ? '请粘贴手机或电脑端复制的完整「STARBASE-SYNC://」专属口令，或输入 8~32 位房间号'
          : '请输入 4~12 位分享码（或直接粘贴对方发来的完整「星幕一起看」口令）',
      ));
    }
    if (!srvUrl) {
      return fail(appError('BAD_INPUT', '请先填写同步服务器地址（ws:// 或 wss://），或直接粘贴对方发来的完整邀请口令'));
    }
    if (!/^wss?:\/\//i.test(srvUrl)) {
      return fail(appError('BAD_INPUT', '同步服务器地址必须以 ws:// 或 wss:// 开头'));
    }
    if (process.env[OFFLINE_ENV_KEY] === '1' && !isLoopbackUrl(srvUrl)) {
      return fail(appError('OFFLINE_BLOCKED', '离线模式下不允许连接远程同步服务器'));
    }
    if (typeof this.wsImpl !== 'function') {
      return fail(appError('ENGINE', '当前运行环境不支持 WebSocket'));
    }

    const nick = String(req.nick || '').trim().slice(0, 20) || this.config.nick;
    const crossEndInvite = parsedProto === 'starbase-sync';
    let nextConfig = this.config;
    if (crossEndInvite) {
      const keep = this.config.savedRooms.filter((r) => (
        (r.protocol ?? 'legacy') === 'starbase-sync' && (!r.serverUrl || r.serverUrl === srvUrl)
      ));
      const lastStill = keep.some((r) => r.code === this.config.lastRoomCode);
      nextConfig = {
        ...nextConfig,
        savedRooms: keep,
        lastRoomCode: lastStill ? nextConfig.lastRoomCode : '',
      };
    }
    if (
      nick !== nextConfig.nick
      || srvUrl !== nextConfig.serverUrl
      || srvToken !== nextConfig.serverToken
      || proto !== nextConfig.protocol
      || nextConfig !== this.config
    ) {
      this.config = { ...nextConfig, nick, serverUrl: srvUrl, serverToken: srvToken, protocol: proto };
      this.saveConfig();
    }
    this.wpLog(`发起连接 host=${this.hostOf(srvUrl)} proto=${proto} mode=${req.create ? 'create' : 'join'} room=${this.roomTag(wantCode)}`);

    /* 切新房必须先清旧 roomCode 与旧状态，防止新房建连失败/超时后自动重连回旧房 */
    this.disconnectInternal(true);
    this.activeProtocol = proto;
    this.wantConnected = true;
    this.reconnectAttempt = 0;
    this.error = '';
    this.status = 'connecting';
    this.lastAppliedRev = 0;
    this.clockSamples = 0;
    this.suppressMediaUntil = 0;
    this.suppressControlUntil = 0;
    this.clearBarrierState();
    this.awaitingBarrierMedia = false;
    this.lateJoining = false;
    this.pendingSyncMedia = null;
    this.fsm.transitionToConnectedIdle();
    this.fsm.clearLocalSwitchGuard();
    this.pendingMediaPlayAck = false;
    this.emitState();

    const mode: 'create' | 'join' = req.create ? 'create' : 'join';
    const autoLabel = req.label || (parsedInviter && parsedInviter !== nick ? `与 ${parsedInviter} 一起看` : undefined);
    return this.openSocket(srvUrl, srvToken, proto, mode, wantCode, nick, autoLabel);
  }

  leave(): WatchPartyState {
    this.wantConnected = false;
    if (this.ws && this.ws.readyState === 1) {
      this.sendJson({ type: 'leave' });
    }
    this.disconnectInternal(true);
    return this.getState();
  }

  dispose(): void {
    this.wantConnected = false;
    this.disconnectInternal(false);
  }

  private clearTimers(): void {
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
    if (this.syncDriftTimer) { clearInterval(this.syncDriftTimer); this.syncDriftTimer = null; }
    if (this.anchorTimer) { clearInterval(this.anchorTimer); this.anchorTimer = null; }
    if (this.lateJoinTimer) { clearTimeout(this.lateJoinTimer); this.lateJoinTimer = null; }
    if (this.postReleaseAnchorTimer) { clearTimeout(this.postReleaseAnchorTimer); this.postReleaseAnchorTimer = null; }
    if (this.deferredSyncPullTimer) { clearTimeout(this.deferredSyncPullTimer); this.deferredSyncPullTimer = null; }
    if (this.peerBufferAnchorTimer) { clearTimeout(this.peerBufferAnchorTimer); this.peerBufferAnchorTimer = null; }
    if (this.wakeProbeTimer) { clearTimeout(this.wakeProbeTimer); this.wakeProbeTimer = null; }
    for (const t of this.burstTimers) clearTimeout(t);
    this.burstTimers = [];
  }

  private disconnectInternal(resetRoom: boolean): void {
    this.connSeq++;
    ++this.broadcastResolveSeq;
    this.clearTimers();
    this.clearBarrierState();
    this.clearPeerBufferingState();
    this.awaitingBarrierMedia = false;
    this.lateJoining = false;
    this.pendingSyncMedia = null;
    this.authorityClientId = '';
    this.lastAutoPullExpectedAtMs = 0;
    this.fsm.transitionToDisconnected();
    if (this.joinResolver) {
      const fn = this.joinResolver;
      this.joinResolver = null;
      fn(fail(appError('NETWORK', '连接已取消')));
    }
    if (this.ws) {
      try { this.ws.close(); } catch { /* */ }
      this.ws = null;
    }
    try { this.onDisconnected?.(); } catch { /* */ }
    this.status = 'disconnected';
    if (resetRoom) {
      this.roomCode = '';
      this.clientId = '';
      this.hostId = '';
      this.members = [];
      this.media = null;
      this.playback = null;
      this.error = '';
    }
    this.emitState();
  }

  private openSocket(
    srvUrl: string,
    srvToken: string,
    proto: WatchPartyProtocol,
    mode: 'create' | 'join',
    wantCode: string,
    nick: string,
    label?: string,
    isReconnect = false,
  ): Promise<Result<WatchPartyState>> {
    const seq = ++this.connSeq;
    const wsUrl = proto === 'starbase-sync'
      ? srvUrl
      : (srvToken ? `${srvUrl}/ws?token=${encodeURIComponent(srvToken)}` : `${srvUrl}/ws`);

    return new Promise<Result<WatchPartyState>>((resolve) => {
      let settled = false;
      const finish = (r: Result<WatchPartyState>): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (this.joinResolver === finish) this.joinResolver = null;
        resolve(r);
      };
      this.joinResolver = finish;

      const timeout = setTimeout(() => {
        if (seq !== this.connSeq) return;
        clearProxyCache();
        if (isReconnect && this.wantConnected && this.roomCode) {
          /* v5.0.6：后台自动重连单次超时绝不把 wantConnected 清零，关闭旧 socket 后继续指数退避重试 */
          this.wpLog('自动重连单次超时（10s），继续退避重试');
          try { ws.close(); } catch { /* */ }
          finish(fail(appError('TIMEOUT', '重连超时')));
          if (seq === this.connSeq && this.wantConnected && this.roomCode && !this.reconnectTimer) {
            this.scheduleReconnect();
          }
          return;
        }
        this.wantConnected = false;
        this.error = '连接同步服务器超时（10 秒），请检查网络后重试';
        this.status = 'disconnected';
        try { ws.close(); } catch { /* */ }
        this.emitState();
        finish(fail(appError('TIMEOUT', this.error)));
      }, 10_000);
      timeout.unref?.();

      const openStartedAt = localNowMs();
      let ws: WsLike;
      try {
        ws = new this.wsImpl(wsUrl);
      } catch (e) {
        const msg = `无法建立同步连接：${e instanceof Error ? e.message : String(e)}`;
        if (isReconnect && this.wantConnected && this.roomCode) {
          finish(fail(appError('NETWORK', msg)));
          this.scheduleReconnect();
          return;
        }
        this.wantConnected = false;
        this.error = msg;
        this.status = 'disconnected';
        this.emitState();
        finish(fail(appError('NETWORK', msg)));
        return;
      }
      this.ws = ws;

      ws.addEventListener('open', () => {
        if (seq !== this.connSeq) { try { ws.close(); } catch { /* */ } return; }
        this.reconnectAttempt = 0;
        this.lastPongAtMs = localNowMs();
        this.handshakeRttMs = Math.min(2_000, Math.max(0, this.lastPongAtMs - openStartedAt));
        this.bestRttMs = Number.POSITIVE_INFINITY;
        this.clockWindow = [];
        this.clockSamples = 0;
        if (proto === 'starbase-sync') {
          const initRtt = this.effectiveRttMs();
          this.sendJson({
            type: 'enter',
            v: 1,
            roomId: wantCode,
            clientId: this.config.stableClientId,
            secret: srvToken,
            nickname: nick,
            /** 先以 idle 入房：收到 state_snapshot 后再决定推送本机片源或跟随房间观影，避免向待机设备误播旧 media */
            mode: 'idle',
            caps: ['ready-barrier'],
            ...(initRtt > 0 ? { rttMs: Math.round(initRtt) } : {}),
          });
          this.wpLog(`已连接中继 host=${this.hostOf(srvUrl)}，请求入房 room=${this.roomTag(wantCode)}`);
          /** 建连瞬间做 5 次快速 NTP 采样（0/250/500/800/1100ms，取最低 RTT 滤波），消除冷启动偏差 */
          this.sendJson({ type: 'ping', clientTime: localNowMs() });
          for (const delay of [250, 500, 800, 1100]) {
            const bt = setTimeout(() => {
              if (seq === this.connSeq && this.ws && this.ws.readyState === 1) {
                const curRtt = this.effectiveRttMs();
                this.sendJson({
                  type: 'ping',
                  clientTime: localNowMs(),
                  ...(curRtt > 0 ? { rttMs: Math.round(curRtt) } : {}),
                });
              }
            }, delay);
            bt.unref?.();
            this.burstTimers.push(bt);
          }
          this.startPingLoop(seq, proto);
          return;
        }
        this.sendJson({
          type: mode,
          nick,
          ...(wantCode ? { code: wantCode } : {}),
          createIfMissing: true,
        });
        /** 建连瞬间做 5 次快速 NTP 采样（0/250/500/800/1100ms，取最低 RTT 滤波），消除冷启动抖动偏差 */
        this.sendJson({ type: 'ping', t0: localNowMs() });
        for (const delay of [250, 500, 800, 1100]) {
          const bt = setTimeout(() => {
            if (seq === this.connSeq && this.ws && this.ws.readyState === 1) {
              this.sendJson({ type: 'ping', t0: localNowMs() });
            }
          }, delay);
          bt.unref?.();
          this.burstTimers.push(bt);
        }
        this.startPingLoop(seq, proto);
      });

      ws.addEventListener('activity', () => {
        if (seq !== this.connSeq) return;
        this.lastPongAtMs = localNowMs();
      });

      ws.addEventListener('message', (ev) => {
        if (seq !== this.connSeq) return;
        /* v5.0.6：任意合法下行包都证明 TCP+TLS 链路活跃，刷新保活时间戳避免误杀 */
        this.lastPongAtMs = localNowMs();
        let msg: Record<string, unknown>;
        try { msg = JSON.parse(String(ev.data)) as Record<string, unknown>; }
        catch { return; }
        if (proto === 'starbase-sync') {
          this.handleStarbaseSyncMessage(msg, seq, label, finish);
        } else {
          this.handleServerMessage(msg, label, finish);
        }
      });

      ws.addEventListener('error', () => {
        if (seq !== this.connSeq) return;
        clearProxyCache();
        this.wpLog(`WebSocket 连接错误 host=${this.hostOf(srvUrl)}`);
        if (!settled) {
          if (isReconnect && this.wantConnected && this.roomCode) {
            /* v5.0.6：自动重连期间出错绝不杀 wantConnected，交给 close → scheduleReconnect 继续退避 */
            finish(fail(appError('NETWORK', '重连失败，等待下次重试')));
            return;
          }
          this.wantConnected = false;
          this.error = '连不上一起看同步服务器，请检查服务器地址、访问密钥或网络连接';
          this.status = 'disconnected';
          this.emitState();
          finish(fail(appError('NETWORK', this.error)));
        }
      });

      ws.addEventListener('close', (ev) => {
        if (seq !== this.connSeq) return;
        this.clearTimers();
        this.clearPeerBufferingState();
        this.clearBarrierState();
        this.clearLateJoin();
        this.pendingSyncMedia = null;
        this.awaitingBarrierMedia = false;
        this.authorityClientId = '';
        this.ws = null;
        try { this.onDisconnected?.(); } catch { /* */ }
        const closeCode = Number(ev?.code || 0);
        this.wpLog(`连接关闭 host=${this.hostOf(srvUrl)}${closeCode ? ` code=${closeCode}` : ''}${this.roomCode ? ` room=${this.roomTag(this.roomCode)}` : ''}`);
        if (closeCode === 4004) {
          this.wantConnected = false;
          this.error = '该设备已在别处连入同一房间，已停止当前连接';
          this.status = 'disconnected';
          this.emitEvent({ kind: 'error', actorNick: '', message: this.error });
          this.emitState();
          if (!settled) finish(fail(appError('BAD_INPUT', this.error)));
          return;
        }
        if (!settled) {
          if (isReconnect && this.wantConnected && this.roomCode) {
            finish(fail(appError('NETWORK', '重连连接已关闭')));
          } else {
            this.wantConnected = false;
            this.error = this.error || '同步连接已断开';
            this.status = 'disconnected';
            this.emitState();
            finish(fail(appError('NETWORK', this.error)));
          }
        }
        if (this.wantConnected && this.roomCode) {
          this.scheduleReconnect();
        } else if (this.status !== 'disconnected') {
          this.status = 'disconnected';
          this.emitState();
        }
      });
    });
  }

  /** 滤波后的稳定 RTT（取滑动窗口最低 RTT，屏蔽单次网络抖动尖峰） */
  private effectiveRttMs(): number {
    if (Number.isFinite(this.bestRttMs) && this.bestRttMs > 0) return this.bestRttMs;
    return this.rttMs > 0 ? this.rttMs : 0;
  }

  private startPingLoop(seq: number, proto: WatchPartyProtocol): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => {
      if (seq !== this.connSeq || !this.ws || this.ws.readyState !== 1) return;
      if (proto === 'starbase-sync' && this.lastPongAtMs > 0 && localNowMs() - this.lastPongAtMs > 28_000) {
        this.wpLog('连续 28s 未收到服务端任何消息/心跳，判定连接假活并触发重连');
        clearProxyCache();
        try { this.ws.close(4000, 'pong timeout'); } catch { /* */ }
        return;
      }
      if (proto === 'starbase-sync') {
        const curRtt = this.effectiveRttMs();
        this.sendJson({
          type: 'ping',
          clientTime: localNowMs(),
          ...(curRtt > 0 ? { rttMs: Math.round(curRtt) } : {}),
        });
      } else {
        this.sendJson({ type: 'ping', t0: localNowMs() });
      }
    }, 8_000);
    this.pingTimer.unref?.();
  }

  /** `starbase-sync` 协议采用服务器权威时间轴：每 1s 本地比对并交给分级追帧引擎锁死 <0.1s */
  private startSyncDriftLoop(seq: number): void {
    if (this.syncDriftTimer) clearInterval(this.syncDriftTimer);
    this.syncDriftTimer = setInterval(() => {
      if (seq !== this.connSeq || !this.isConnected() || this.activeProtocol !== 'starbase-sync') return;
      if (!this.playback || this.playback.paused || this.members.length < 2) return;
      if (!this.localMedia || !this.media || !isSameWatchPartyMedia(this.localMedia, this.media)) return;
      if (this.awaitingBarrierMedia || this.barrier || this.lateJoining) return;
      if (Date.now() < this.driftSuspendUntil) return;
      const nowWall = Date.now();
      if (nowWall < this.suppressControlUntil) return;
      const targetSec = predictPlaybackPosition(this.playback, localNowMs(), this.clockOffsetMs);
      /*
        v4.6.7：阈值与播放器侧四级阶梯对齐（120ms 死区 / 350ms / 1800ms）。
        旧值 100/650 会让"350–650ms 的可见偏差"走硬跳路径判定（打出 700ms 抑制窗），
        而播放器实际只会微调 —— 抑制窗白占，用户这期间的点击被吞掉。
      */
      const pos = this.sampleLocalPosition();
      if (!pos) return;
      const needsPauseRecover = pos.paused && !this.playback.paused;
      const driftMs = Math.abs(Number(pos.positionSec) - targetSec) * 1000;
      /* v5.2.0：处于软追帧（nudging）或本机意外暂停失步时不按 <220ms 短路，让 DriftController 即时收敛回 1x 或恢复播放 */
      if (!pos.nudging && !needsPauseRecover) {
        if (driftMs < 220) return;
      }
      /* 只有硬跳才占长抑制窗；微调/收敛回原速仅占短窗 */
      if (driftMs >= 220 || needsPauseRecover) {
        this.markDriftCorrection(driftMs >= 1_250 ? 700 : 400);
      }
      try {
        this.onRemoteControl?.({
          action: 'heartbeat',
          playback: this.playback,
          targetPositionSec: targetSec,
          actorNick: this.playback.updatedBy || '对方',
        });
      } catch { /* */ }
    }, 1_000);
    this.syncDriftTimer.unref?.();
    this.startAnchorLoop(seq);
  }

  /** 本机当前真实位置与房间时间轴的差值（秒）；采样不到返回 null */
  private watchPartyDriftSec(targetSec: number): number | null {
    const pos = this.sampleLocalPosition();
    if (!pos || pos.paused) return null;
    return Number(pos.positionSec) - targetSec;
  }

  /**
   * 与现网服务端 `room.authorityId` 对齐的权威时钟主节点判定：
   * - 已锁定 `authorityClientId` 且仍在 watching 且未缓冲 → 严格仅它为权威；
   * - 未锁定（冷启或原权威离房/切 idle 后）→ 允许任意健康 watching 成员上报 anchor，
   *   由服务端按 `watchingSince` 精准裁决仅转发真权威的 `sync_tick`，其余端收到首包立即锁定，彻底消除断流。
   */
  private isAuthoritativeClockLeader(): boolean {
    const watching = this.members.filter((m) => m.mode === 'watching');
    if (watching.length === 0) return false;
    const selfWatching = watching.some((m) => m.id === this.clientId);
    if (!selfWatching) return false;
    const isMemberBuffering = (id: string): boolean =>
      this.peerBufferingIds.has(id) || (id === this.clientId && this.localBufferingReported);
    if (this.authorityClientId && watching.some((m) => m.id === this.authorityClientId) && !isMemberBuffering(this.authorityClientId)) {
      return this.authorityClientId === this.clientId;
    }
    return !isMemberBuffering(this.clientId);
  }

  /** v4.6.12/v4.6.15/v5.0.1 权威实时进度保鲜：仅权威时钟主节点每 2s 上报真实位置锚点 */
  private startAnchorLoop(seq: number): void {
    if (this.anchorTimer) clearInterval(this.anchorTimer);
    this.anchorTimer = setInterval(() => {
      if (seq !== this.connSeq || !this.isConnected() || this.activeProtocol !== 'starbase-sync') return;
      if (this.lateJoining || this.barrier || this.awaitingBarrierMedia || this.pausedForPeerBuffering) return;
      if (!this.isAuthoritativeClockLeader()) return;
      if (this.lastReportPosAt > 0 && localNowMs() - this.lastReportPosAt < 1_700) return;
      this.sendAnchor(null);
    }, 2_000);
    this.anchorTimer.unref?.();
  }

  /** 上报本机真实位置锚点；respondTo 非空时服务端会向该请求者单播 liveAnchor 快照 */
  private sendAnchor(respondTo: string | null): boolean {
    if (!this.isConnected() || this.activeProtocol !== 'starbase-sync') return false;
    if (this.lateJoining || this.barrier || this.awaitingBarrierMedia) return false;
    const pos = this.sampleLocalPosition();
    if (!pos) return false;
    if (!respondTo && pos.paused) return false;
    this.lastReportPosAt = localNowMs();
    /*
      v4.6.7：**按 halfRtt 把锚点位置外推到"到达服务端那一刻"**。
      服务端收到 anchor 时用 `now()` 打时间戳（见 server.mjs 的 handleStateOp），
      而位置是我们本地采样的 —— 两者差了单向延迟。
      不补偿的话房主越远，跟随方就越"落后半个 RTT"（跨省实测 40–80ms，
      正好吃掉 0.5s 目标里的 8–16%）。播放中才需要外推；暂停时位置是静止的。
    */
    const halfRttSec = Math.min(600, this.effectiveRttMs()) / 1000 / 2;
    const pushAhead = pos.paused ? 0 : halfRttSec * this.clampSpeed(pos.speed);
    this.sendJson({
      type: 'anchor',
      positionMs: Math.max(0, Math.round((pos.positionSec + pushAhead) * 1000)),
      playing: !pos.paused,
      speed: this.clampSpeed(pos.speed),
      /* 采样时刻（服务端时间轴）。当前服务端用 now()，此字段留给后续兼容 */
      sampledAt: Math.round(localNowMs() + this.clockOffsetMs),
      ...(respondTo ? { respondTo } : {}),
    });
    return true;
  }

  private sampleLocalPosition(): { positionSec: number; paused: boolean; speed: number; nudging?: boolean } | null {
    try {
      const r = this.onReportPosition?.();
      if (r && Number.isFinite(r.positionSec)) {
        return { positionSec: Math.max(0, r.positionSec), paused: !!r.paused, speed: this.clampSpeed(r.speed) };
      }
    } catch { /* */ }
    if (!this.localMedia) return null;
    const pb = this.localPlaybackSnapshot();
    return { positionSec: pb.positionSec, paused: pb.paused, speed: pb.speed };
  }

  /** 主动向房间要此刻真实进度；在服务端自动 report_pos 后的 1600ms 节流窗内自动延后补发，避免拿到陈旧伪 liveAnchor */
  requestLiveAnchor(force = false): void {
    if (!this.isConnected() || this.activeProtocol !== 'starbase-sync') return;
    const elapsed = localNowMs() - this.lastAutoPullExpectedAtMs;
    if (!force && this.lastAutoPullExpectedAtMs > 0 && elapsed < 1_600) {
      if (this.deferredSyncPullTimer) return;
      const waitMs = Math.max(80, Math.round(1_650 - elapsed));
      this.deferredSyncPullTimer = setTimeout(() => {
        this.deferredSyncPullTimer = null;
        if (this.isConnected() && this.activeProtocol === 'starbase-sync') {
          this.sendJson({ type: 'sync_pull' });
        }
      }, waitMs);
      this.deferredSyncPullTimer.unref?.();
      return;
    }
    if (this.deferredSyncPullTimer) { clearTimeout(this.deferredSyncPullTimer); this.deferredSyncPullTimer = null; }
    this.sendJson({ type: 'sync_pull' });
  }

  /** v4.6.6 / v5.0.3：渲染层拉片失败/遇到 local 片源时调用，立刻解掉等待新片、屏障与后入预缓冲锁，并切 idle 防房间白等 25s */
  abortPendingSync(reason: string): void {
    if (!this.awaitingBarrierMedia && !this.lateJoining && !this.pendingSyncMedia && !this.barrier && !this.pendingLiveBarrierId) return;
    this.pendingSyncMedia = null;
    this.awaitingBarrierMedia = false;
    this.clearBarrierState();
    this.clearLateJoin();
    if (!this.localMedia || !isSameWatchPartyMedia(this.localMedia, this.media)) {
      this.markSelfPresence('idle');
    }
    this.wpLog(`解除等待态（${reason}）`);
    this.emitState();
  }

  private scheduleReconnect(): void {
    if (!this.wantConnected || !this.roomCode) return;
    if (process.env[OFFLINE_ENV_KEY] === '1' && !isLoopbackUrl(this.config.serverUrl)) return;
    /* v5.0.3 / v5.0.6：断线重连重置版本号与权威节点，失败不自杀并持续指数退避直到恢复 */
    this.lastAppliedRev = 0;
    this.authorityClientId = '';
    const delays = [1500, 3000, 6000, 10000, 15000];
    const delay = delays[Math.min(this.reconnectAttempt, delays.length - 1)]!;
    this.reconnectAttempt++;
    this.status = 'reconnecting';
    this.emitState();
    this.log(`同步连接断开，${delay}ms 后自动重连房间 ${this.roomCode}（第 ${this.reconnectAttempt} 次）`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.wantConnected || !this.roomCode || !this.config.serverUrl) return;
      void this.openSocket(
        this.config.serverUrl,
        this.config.serverToken,
        this.activeProtocol,
        'join',
        this.roomCode,
        this.config.nick,
        undefined,
        true,
      ).catch(() => { /* */ });
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private sendJson(obj: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== 1) return;
    try { this.ws.send(JSON.stringify(obj)); } catch { /* */ }
  }

  /* ============================================================
     服务端消息处理
     ============================================================ */

  private applyRoomSnapshot(room: Record<string, unknown>): void {
    this.roomCode = normalizeRoomCode(String(room['code'] || this.roomCode));
    this.hostId = String(room['hostId'] || '');
    this.hostOnly = !!room['hostOnly'];
    const rev = Number(room['rev'] || 0);
    if (Number.isFinite(rev) && rev > this.lastAppliedRev) this.lastAppliedRev = rev;
    this.members = Array.isArray(room['members']) ? (room['members'] as WatchPartyMember[]) : [];
    this.media = (room['media'] as WatchPartyMedia | null) ?? null;
    this.playback = (room['playback'] as WatchPartyPlayback | null) ?? null;
  }

  private recordClockSample(t0: number, serverNow: number): void {
    if (t0 <= 0 || serverNow <= 0) return;
    const t1 = localNowMs();
    const rtt = Math.max(0, t1 - t0);
    const offset = serverNow - (t0 + t1) / 2;
    this.rttMs = rtt;
    /*
      v4.6.13：滑动窗口（最近 8 次采样）+ 最低 RTT Top-3 中位数滤波：
      单次上下行不对称抖动（如 1.2s 尖峰）不会拉偏 clockOffsetMs，且长连接自然跟踪时钟漂移。
    */
    this.clockWindow.push({ rtt, offset });
    if (this.clockWindow.length > 8) this.clockWindow.shift();
    const lowest = [...this.clockWindow].sort((a, b) => a.rtt - b.rtt).slice(0, Math.min(3, this.clockWindow.length));
    const sortedOffsets = lowest.map((x) => x.offset).sort((a, b) => a - b);
    const medianOffset = sortedOffsets[Math.floor(sortedOffsets.length / 2)]!;
    this.bestRttMs = lowest[0]!.rtt;
    this.clockOffsetMs = medianOffset;
    this.clockSamples++;
    if (this.clockSamples === 3 || this.clockSamples === 5) {
      this.wpLog(`时钟校准 rtt=${Math.round(this.bestRttMs)}ms offset=${Math.round(this.clockOffsetMs)}ms（采样=${this.clockSamples}）`);
    }
    this.emitState();
  }

  private parseStarbaseSyncMembers(raw: unknown): WatchPartyMember[] {
    if (!Array.isArray(raw)) return [];
    const out: WatchPartyMember[] = [];
    for (let i = 0; i < raw.length; i++) {
      const m = raw[i] as Record<string, unknown> | null;
      if (!m || typeof m !== 'object') continue;
      const id = String(m['clientId'] || '').trim();
      if (!id) continue;
      out.push({
        id,
        nick: String(m['nickname'] || '影友').trim() || '影友',
        isHost: i === 0,
        mode: m['mode'] === 'watching' ? 'watching' : 'idle',
        buffering: m['buffering'] === true,
      });
    }
    return out;
  }

  private buildStarbaseSyncPlayback(msg: Record<string, unknown>, actorNick: string, actorId = ''): WatchPartyPlayback {
    const startAt = Number(msg['startAtServerTime'] || 0);
    return {
      paused: msg['playing'] !== true,
      positionSec: Math.max(0, Number(msg['basePosMs'] || 0)) / 1000,
      speed: this.clampSpeed(msg['speed'] || 1),
      serverTime: Number(msg['serverTime'] || Date.now()),
      updatedBy: actorNick,
      ...(actorId ? { updatedById: actorId } : {}),
      ...(startAt > 0 ? { startAtServerTime: startAt } : {}),
    };
  }

  private handleStarbaseSyncMessage(
    msg: Record<string, unknown>,
    seq: number,
    label: string | undefined,
    finishJoin: (r: Result<WatchPartyState>) => void,
  ): void {
    const type = String(msg['type'] || '');

    if (type === 'pong') {
      this.lastPongAtMs = localNowMs();
      this.recordClockSample(Number(msg['clientTime'] || 0), Number(msg['serverTime'] || 0));
      return;
    }

    if (type === 'error') {
      const code = String(msg['code'] || '');
      const rawText = String(msg['message'] || '同步操作失败');
      const text = code === 'AUTH_FAILED'
        ? '同步口令不匹配：请重新粘贴最新的「STARBASE-SYNC://」口令（或核对服务器访问密钥）'
        : code === 'ROOM_FULL'
          ? '房间已满（最多 8 台设备同房）'
          : code === 'INVALID_ROOM'
            ? '房间号无效：请重新粘贴完整口令'
            : rawText;
      this.wpLog(`服务端错误 code=${code || 'UNKNOWN'} message=${rawText}`);
      this.error = text;
      if (code === 'AUTH_FAILED' || code === 'ROOM_FULL' || code === 'INVALID_ROOM') {
        this.wantConnected = false;
      }
      this.emitEvent({ kind: 'error', actorNick: '', message: text });
      if (this.status === 'connecting') {
        this.status = 'disconnected';
        this.emitState();
        finishJoin(fail(appError('BAD_INPUT', text)));
      } else {
        this.emitState();
      }
      return;
    }

    if (type === 'ack') {
      const rev = Number(msg['seq'] || 0);
      if (Number.isFinite(rev) && rev > this.lastAppliedRev) this.lastAppliedRev = rev;
      const bid = String(msg['barrierId'] || '');
      const bar = msg['barrier'] as Record<string, unknown> | undefined;
      if (bid && bar && typeof bar === 'object') {
        this.pendingMediaPlayAck = false;
        this.activateBarrier(bid, this.parseIdList(bar['ready']), this.parseIdList(bar['members']), Number(bar['timeoutMs'] || 0));
        return;
      }
      if (msg['op'] === 'media_change' && this.pendingMediaPlayAck) {
        this.pendingMediaPlayAck = false;
        const pb = this.localPlaybackSnapshot();
        if (!pb.paused) {
          this.sendJson({ type: 'play', positionMs: Math.max(0, Math.round(pb.positionSec * 1000)), speed: pb.speed });
        }
      }
      return;
    }

    if (type === 'barrier_status') {
      const bid = String(msg['barrierId'] || '');
      if (!bid) return;
      if (msg['cancelled'] === true) {
        if (this.barrier && this.barrier.id === bid) {
          this.clearBarrierState();
          this.wpLog(`起播屏障取消 barrier=${bid}`);
          this.emitState();
        }
        return;
      }
      if (this.barrier && this.barrier.id === bid) {
        this.activateBarrier(bid, this.parseIdList(msg['ready']), this.parseIdList(msg['members']), Number(msg['timeoutMs'] || 0));
      }
      return;
    }

    if (type === 'report_pos') {
      /** 权威观影者被索要此刻真实进度：立刻回 anchor（带 respondTo → 服务端单播 liveAnchor 快照） */
      const requester = String(msg['requesterId'] || '');
      const t0 = localNowMs();
      const ok = this.sendAnchor(requester || null);
      this.wpLog(`report_pos → anchor ${ok ? '已回传' : '跳过'}（${Math.round(localNowMs() - t0)}ms）`);
      return;
    }

    if (type === 'sync_tick') {
      /**
       * v4.6.12 权威实时时间轴静默保鲜：不改 seq、不弹提示、不切集；
       * 只在播同一部片且无屏障/无后入等待时刷新本地房间时间轴基准，
       * 彻底解决「权威端中途微卡顿 1~2 秒后两端末端永久分叉 2~3 秒」的顽疾。
       */
      if (this.barrier || this.lateJoining || this.awaitingBarrierMedia || this.pausedForPeerBuffering) return;
      const incoming = fromStarbaseSyncMedia(msg['media']);
      if (!incoming || !this.localMedia || !isSameWatchPartyMedia(this.localMedia, incoming)) return;
      if (msg['playing'] !== true) return;
      const from = (msg['from'] ?? {}) as Record<string, unknown>;
      const fromId = String(from['clientId'] || '');
      if (fromId && fromId === this.clientId) return;
      /* v5.0.3：服务端仅转发权威端 anchor 产生的 sync_tick；收到即自动锁定该端为当前权威，不再误丢权威心跳 */
      if (fromId) this.authorityClientId = fromId;
      const actorNick = String(from['nickname'] || '对方').trim() || '对方';
      this.playback = this.buildStarbaseSyncPlayback(msg, actorNick, fromId);
      if (Date.now() < this.driftSuspendUntil || Date.now() < this.suppressControlUntil) return;
      const targetSec = predictPlaybackPosition(this.playback, localNowMs(), this.clockOffsetMs);
      const drift = this.watchPartyDriftSec(targetSec);
      if (drift !== null && Math.abs(drift) * 1000 >= 250) {
        this.markDriftCorrection(Math.abs(drift) * 1000 >= 750 ? 700 : 400);
        try {
          this.onRemoteControl?.({
            action: 'heartbeat',
            playback: this.playback,
            targetPositionSec: targetSec,
            actorNick,
          });
        } catch { /* */ }
      }
      return;
    }

    if (type === 'state_snapshot') {
      const liveAnchor = msg['liveAnchor'] === true;
      if (liveAnchor && this.deferredSyncPullTimer) {
        clearTimeout(this.deferredSyncPullTimer);
        this.deferredSyncPullTimer = null;
      }
      this.clientId = this.config.stableClientId;
      this.roomCode = normalizeRoomCodeFor(String(msg['roomId'] || this.roomCode), 'starbase-sync');
      this.hostOnly = false;
      const rev = Number(msg['seq'] || 0);
      /* v4.6.6：旧快照倒退拦截（收到比已应用更旧的 seq 直接丢弃） */
      if (Number.isFinite(rev) && rev > 0 && rev < this.lastAppliedRev) return;
      if (Number.isFinite(rev) && rev > this.lastAppliedRev) this.lastAppliedRev = rev;
      this.members = this.parseStarbaseSyncMembers(msg['members']);
      this.hostId = this.members[0]?.id ?? '';
      const partner = this.members.find((m) => m.id !== this.clientId);
      /* v4.6.6 / v5.0.7：快照带服务端此刻时刻；尚无 pong 样本时加上半个握手 RTT 消除冷启 150ms 偏差 */
      const snapServerNow = Number(msg['serverNow'] || 0);
      if (snapServerNow > 0 && this.clockSamples === 0) {
        const estHalfRtt = this.handshakeRttMs > 0 ? Math.min(400, this.handshakeRttMs / 2) : 0;
        this.clockOffsetMs = snapServerNow + estHalfRtt - localNowMs();
        this.clockSamples = 1;
      }
      const snapMedia = fromStarbaseSyncMedia(msg['media']);
      /* v4.6.17：本地刚切集/切台期间，忽略携带旧集的 liveAnchor/快照，防止被拽回上一集 */
      if (this.isStaleMediaDuringLocalSwitch(snapMedia, 'snapshot')) {
        this.wpLog(`忽略本地切集保护窗内的旧快照《${snapMedia?.title ?? ''}》`);
        this.emitState();
        return;
      }
      this.media = snapMedia;
      this.playback = snapMedia ? this.buildStarbaseSyncPlayback(msg, partner?.nick || '对方', partner?.id || '') : null;
      this.status = 'connected';
      this.error = '';
      this.rememberRoom(this.roomCode, {
        ...(label ? { label } : {}),
        serverUrl: this.config.serverUrl,
        ...(this.config.serverToken ? { serverToken: this.config.serverToken } : {}),
        protocol: 'starbase-sync',
      });
      if (partner) this.enrichRoomLabelWithPartner(partner.nick);
      this.startSyncDriftLoop(seq);
      this.emitState();
      finishJoin(ok(this.getState()));

      const otherWatching = this.members.filter((m) => m.id !== this.clientId && m.mode === 'watching');
      const watchingPeer = otherWatching[0] ?? partner;
      const local = this.localMedia;
      this.wpLog(
        `入房成功 room=${this.roomTag(this.roomCode)} 成员=${this.members.length}`
        + ` 他人观影=${otherWatching.length} 房间片源=${snapMedia ? `《${snapMedia.title}》` : '无'}`
        + ` 本机片源=${local ? `《${local.title}》` : '无'}`,
      );
      if (otherWatching.length > 0 && snapMedia) {
        /* 服务端在 enter 首包已自动向权威发 report_pos 并启动 1.5s 节流，记录预期时刻避开撞节流 */
        if (!liveAnchor) this.lastAutoPullExpectedAtMs = localNowMs();
        const snapBarrier = msg['barrier'] as Record<string, unknown> | null | undefined;
        if (snapBarrier && typeof snapBarrier === 'object') {
          const bid = String(snapBarrier['barrierId'] || '');
          const bMembers = this.parseIdList(snapBarrier['members']);
          if (bid && bMembers?.includes(this.clientId)) {
            if (local && !isSameWatchPartyMedia(local, snapMedia)) this.awaitingBarrierMedia = true;
            this.activateBarrier(bid, this.parseIdList(snapBarrier['ready']), bMembers, Number(snapBarrier['timeoutMs'] || 0));
          }
        }
        const sameLocal = !!local && isSameWatchPartyMedia(local, snapMedia);
        /* v4.6.6：已在本机拉起同一片（pending）→ 只刷新进度与播放态，绝不重复 sync-media / sync_pull */
        const pendingSame = isSameWatchPartyMedia(this.pendingSyncMedia, snapMedia);
        if (sameLocal || pendingSame) {
          /**
           * **重进同片闭环（v4.6.4）**：本机已在播同一部片 → 绝不重开、绝不发 media_change；
           * liveAnchor 已带实时进度则立刻帧级对齐，否则等待/延后拉取一次权威锚点。
           */
          if (this.barrier) {
            this.markSelfPresence('watching');
            this.emitState();
            return;
          }
          if (sameLocal) {
            this.pendingSyncMedia = null;
            this.markSelfPresence('watching');
            if (liveAnchor) {
              const justLateJoined = this.lastLateJoinDoneAtMs > 0
                && localNowMs() - this.lastLateJoinDoneAtMs < 2_500;
              const liveDrift = this.playback
                ? Math.abs(predictPlaybackPosition(this.playback, localNowMs(), this.clockOffsetMs) - this.localPositionNowSec())
                : 0;
              this.clearLateJoin();
              this.suppressMediaUntil = Date.now() + 1500;
              if (justLateJoined && liveDrift < 0.8) {
                /* v5.0.7：刚完成后入切入 2.5s 内重复到达的 liveAnchor 不再二次打断 4K 解码 seek */
                this.wpLog(`后入刚切入，忽略重复 liveAnchor 二次重跳（差 ${Math.round(liveDrift * 1000)}ms）`);
              } else {
                this.syncAfterRemoteMediaReady();
                this.wpLog(`重进对齐（liveAnchor）：${fmtClockShort(this.playback?.positionSec ?? 0)}`);
              }
            } else {
              /* 快照进度可能是服务端陈旧外推：保留现有 lateJoining 态，等待自动 liveAnchor 或 1.6s 后补发 sync_pull */
              this.requestLiveAnchor();
            }
          } else if (!liveAnchor) {
            this.markSelfPresence('watching');
            this.requestLiveAnchor();
          }
          this.emitState();
          return;
        }
        const roomPlaying = snapMedia.kind !== 'live' && !(snapMedia.kind === 'local' && snapMedia.unresolvable) && !!this.playback && !this.playback.paused;
        if (roomPlaying) this.beginLateJoin();
        this.pendingSyncMedia = snapMedia;
        this.suppressMediaUntil = Date.now() + 20_000;
        if (this.playback) this.updateLocalHintFromPlayback(this.playback);
        if (roomPlaying) this.wpLog(`后入预缓冲启动《${snapMedia.title}》，不暂停房内设备`);
        this.emitState();
        this.emitEvent({
          kind: 'sync-media',
          actorNick: watchingPeer?.nick || '对方',
          message: snapMedia.kind === 'live'
            ? `💕 正在同步对方正在看的直播 ${snapMedia.title}…`
            : (roomPlaying
              ? `正在缓冲并同步至房间进度…`
              : `💕 正在同步对方正在看的《${snapMedia.title}》…`),
          media: snapMedia,
          ...(this.playback ? { playback: this.playback } : {}),
          action: 'media',
          ...(roomPlaying ? { lateJoining: true } : {}),
        });
        /* 入房即等服务端自动 liveAnchor，若 1.6s 内未到再兜底补发 sync_pull（直播/不可拉起片源无需锚点） */
        if (snapMedia.kind !== 'live' && !(snapMedia.kind === 'local' && snapMedia.unresolvable)) this.requestLiveAnchor();
      } else if (local) {
        /** 房间里没有其他观影设备：本机正在播的内容才是权威，覆盖可能残留的旧 media 并带上真实进度 */
        this.pushLocalMediaToRoom('入房推送本机片源');
      } else {
        /** 纯待机入房：不要自动打开房间上一场残留的旧片 */
        if (this.members.find((m) => m.id === this.clientId)?.mode === 'watching') {
          this.markSelfPresence('idle');
        }
      }
      return;
    }

    if (type === 'peer_status') {
      const prevMembers = this.members;
      const prevIds = new Set(prevMembers.map((m) => m.id));
      const nextMembers = this.parseStarbaseSyncMembers(msg['members']);
      const nextIds = new Set(nextMembers.map((m) => m.id));
      this.members = nextMembers;
      this.hostId = nextMembers[0]?.id ?? '';
      const changed = (msg['changed'] ?? {}) as Record<string, unknown>;
      const changedId = String(changed['clientId'] || '');
      const changedNick = String(changed['nickname'] || '对方').trim() || '对方';
      const changedMode = changed['mode'] === 'watching' ? 'watching' : 'idle';
      if (changedId && changedId !== this.clientId) {
        if (!prevIds.has(changedId) && nextIds.has(changedId)) {
          this.wpLog(`成员上线 ${changedNick} mode=${changedMode} 在线=${nextMembers.length}`);
          this.enrichRoomLabelWithPartner(changedNick);
          this.emitEvent({
            kind: 'member-join',
            actorNick: changedNick,
            message: `💕 ${changedNick} 上线了，现在可以跨端一起看啦`,
          });
        } else if (prevIds.has(changedId) && !nextIds.has(changedId)) {
          this.wpLog(`成员离开 ${changedNick} 在线=${nextMembers.length}`);
          if (this.authorityClientId === changedId) this.authorityClientId = '';
          if (this.peerBufferingIds.delete(changedId) && this.peerBufferingIds.size === 0 && this.pausedForPeerBuffering) {
            this.resumeAfterPeerBuffering('对方离开，继续本地播放');
          }
          this.emitEvent({
            kind: 'member-leave',
            actorNick: changedNick,
            message: `${changedNick} 暂时离开了房间`,
          });
        } else if (prevIds.has(changedId) && nextIds.has(changedId)) {
          const prevMode = prevMembers.find((m) => m.id === changedId)?.mode;
          if (prevMode && prevMode !== changedMode) {
            this.wpLog(`成员状态变化 ${changedNick} ${prevMode}→${changedMode} 在线=${nextMembers.length}`);
          }
          if (changedMode === 'idle') {
            if (this.authorityClientId === changedId) this.authorityClientId = '';
            /* 成员缓冲中退播切 idle 时立刻移出缓冲集合并恢复播放，绝不干等 15s 超时 */
            if (this.peerBufferingIds.delete(changedId) && this.peerBufferingIds.size === 0 && this.pausedForPeerBuffering) {
              this.resumeAfterPeerBuffering(`${changedNick} 已退出观影，继续播放`);
            }
          }
        }
      }
      /* 同步按最新成员快照兜底清理已不再 watching 的缓冲成员 */
      let prunedBuffering = false;
      for (const bid of [...this.peerBufferingIds]) {
        const m = nextMembers.find((x) => x.id === bid);
        if (!m || m.mode !== 'watching') {
          this.peerBufferingIds.delete(bid);
          prunedBuffering = true;
        }
      }
      if (prunedBuffering && this.peerBufferingIds.size === 0 && this.pausedForPeerBuffering) {
        this.resumeAfterPeerBuffering('缓冲成员已退出，继续播放');
      }
      this.emitState();
      return;
    }

    if (type === 'peer_buffering') {
      const from = (msg['from'] ?? {}) as Record<string, unknown>;
      const fromId = String(from['clientId'] || '');
      if (fromId && fromId === this.clientId) return;
      const actorNick = String(from['nickname'] || '对方').trim() || '对方';
      const buffering = msg['buffering'] === true;
      if (buffering) {
        /* 仅统计仍在 watching 状态的成员，避免已退播 idle 成员触发互等 */
        const sender = fromId ? this.members.find((m) => m.id === fromId) : undefined;
        if (sender && sender.mode === 'idle') return;
        if (fromId) this.peerBufferingIds.add(fromId);
        /* v4.6.15：对方在恢复防抖窗内再次进入缓冲 → 直接取消待恢复定时器，杜绝暂停/播放连环闪烁 */
        if (this.peerBufferResumeTimer) {
          clearTimeout(this.peerBufferResumeTimer);
          this.peerBufferResumeTimer = null;
        }
        /* v5.0.2：3 台及以上设备同房观影时，不再因单台弱网成员抖动暂停全部流畅设备（仅轻提示，防多端雪崩一卡一停） */
        const watchingCount = this.members.filter((m) => m.mode === 'watching').length;
        if (watchingCount >= 3 && !this.pausedForPeerBuffering) {
          this.emitEvent({ kind: 'info', actorNick, message: `${actorNick} 正在缓冲…` });
          return;
        }
        const coolingDown = Date.now() < this.peerBufferCooldownUntil;
        if (!coolingDown && !this.barrier && !this.lateJoining && !this.awaitingBarrierMedia && this.localMedia
          && !this.pausedForPeerBuffering && !this.peerBufferGraceTimer) {
          this.peerBufferGraceTimer = setTimeout(() => {
            this.peerBufferGraceTimer = null;
            if (!this.isConnected() || this.peerBufferingIds.size === 0) return;
            if (this.barrier || this.lateJoining || this.awaitingBarrierMedia) return;
            if (Date.now() < this.peerBufferCooldownUntil) return;
            const cur = this.sampleLocalPosition();
            if (!cur || cur.paused) return;
            this.pausedForPeerBuffering = true;
            const holdSec = Math.max(0, Number(cur.positionSec) || 0);
            this.peerBufferingHoldSec = holdSec;
            const speed = this.clampSpeed(cur.speed);
            this.suppressControlUntil = Date.now() + 2_000;
            this.localHint = { positionSec: holdSec, paused: true, speed, at: localNowMs() };
            try {
              this.onRemoteControl?.({
                action: 'pause',
                playback: {
                  paused: true,
                  positionSec: holdSec,
                  speed,
                  serverTime: Math.round(localNowMs() + this.clockOffsetMs),
                  updatedBy: actorNick,
                },
                targetPositionSec: holdSec,
                actorNick,
              });
            } catch { /* */ }
            this.emitEvent({
              kind: 'info',
              actorNick,
              message: `${actorNick} 正在缓冲，已自动暂停等待…`,
            });
            if (this.peerBufferSafetyTimer) clearTimeout(this.peerBufferSafetyTimer);
            this.peerBufferSafetyTimer = setTimeout(() => {
              this.peerBufferSafetyTimer = null;
              if (this.pausedForPeerBuffering) this.resumeAfterPeerBuffering('等待缓冲超时，继续播放');
            }, 15_000);
            this.peerBufferSafetyTimer.unref?.();
          }, 1_800);
          this.peerBufferGraceTimer.unref?.();
        } else if (!this.pausedForPeerBuffering) {
          this.emitEvent({ kind: 'info', actorNick, message: `${actorNick} 正在缓冲…` });
        }
      } else {
        if (fromId) this.peerBufferingIds.delete(fromId);
        if (this.peerBufferingIds.size === 0) {
          if (this.peerBufferGraceTimer) { clearTimeout(this.peerBufferGraceTimer); this.peerBufferGraceTimer = null; }
          if (this.pausedForPeerBuffering) {
            /* 三端对齐参数（650ms 上报 / 1800ms 宽限 / 900ms 稳态恢复），120ms 抖动绝不闪播 */
            if (!this.peerBufferResumeTimer) {
              this.peerBufferResumeTimer = setTimeout(() => {
                this.peerBufferResumeTimer = null;
                if (this.peerBufferingIds.size === 0 && this.pausedForPeerBuffering) {
                  this.resumeAfterPeerBuffering(`${actorNick} 已就绪，继续同步播放`);
                }
              }, 900);
              this.peerBufferResumeTimer.unref?.();
            }
          } else {
            this.emitEvent({ kind: 'info', actorNick, message: `${actorNick} 已就绪` });
          }
        }
      }
      return;
    }

    if (type === 'peer_watching') {
      const from = (msg['from'] ?? {}) as Record<string, unknown>;
      const fromId = String(from['clientId'] || '');
      if (fromId && fromId === this.clientId) return;
      const actorNick = String(from['nickname'] || '对方').trim() || '对方';
      const incoming = fromStarbaseSyncMedia(msg['media']);
      if (!incoming) return;
      if (this.isStaleMediaDuringLocalSwitch(incoming, 'peer_watching')) {
        this.wpLog(`忽略本地切集保护窗内的旧 peer_watching《${incoming.title}》`);
        return;
      }
      if (this.localMedia && !isSameWatchPartyMedia(this.localMedia, incoming)) {
        /** 待机态广播不得反向劫持本机正在播放的内容，只重申自己的观影态 */
        this.wpLog(`忽略 peer_watching《${incoming.title}》← ${actorNick}（本机正在播《${this.localMedia.title}》）`);
        this.markSelfPresence('watching');
        return;
      }
      const changed = !isSameWatchPartyMedia(this.media, incoming);
      this.media = incoming;
      this.wpLog(`收到 peer_watching《${incoming.title}》← ${actorNick}`);
      if (!isSameWatchPartyMedia(this.localMedia, incoming) && (changed || Date.now() >= this.suppressMediaUntil)) {
        this.suppressMediaUntil = Date.now() + 20_000;
        /**
         * v4.6.6：空闲设备被 peer_watching 拉起时直接进后入预缓冲并拉一次锚点，
         * 避免起播后从 00:00 开始再慢慢追。
         */
        const idleLocal = !this.localMedia && incoming.kind !== 'live';
        if (idleLocal) {
          this.pendingSyncMedia = incoming;
          this.beginLateJoin();
          this.requestLiveAnchor();
        } else if (!this.localMedia && incoming.kind === 'live') {
          this.pendingSyncMedia = incoming;
        }
        this.emitState();
        this.emitEvent({
          kind: 'sync-media',
          actorNick,
          message: `💕 ${actorNick} 开始播放《${incoming.title}》`,
          media: incoming,
          ...(this.playback ? { playback: this.playback } : {}),
          action: 'media',
          ...(idleLocal ? { lateJoining: true } : {}),
        });
      }
      return;
    }

    if (type === 'state') {
      const op = String(msg['op'] || '');
      const rev = Number(msg['seq'] || 0);
      const from = (msg['from'] ?? {}) as Record<string, unknown>;
      const fromId = String(from['clientId'] || '');
      const actorNick = String(from['nickname'] || '对方').trim() || '对方';
      if (Array.isArray(msg['members'])) {
        this.members = this.parseStarbaseSyncMembers(msg['members']);
        this.hostId = this.members[0]?.id ?? '';
      }
      if (fromId && fromId !== 'server' && (op === 'play' || op === 'pause' || op === 'seek' || op === 'speed' || op === 'media_change')) {
        this.authorityClientId = fromId;
      }
      const incomingBarrierId = String(msg['barrierId'] || '');
      const incomingBarrier = msg['barrier'] as Record<string, unknown> | undefined;
      if (fromId && fromId === this.clientId) {
        if (incomingBarrier && typeof incomingBarrier === 'object' && incomingBarrierId) {
          const inc = fromStarbaseSyncMedia(msg['media']);
          if (inc) {
            if (!isSameWatchPartyMedia(this.localMedia, inc)) this.awaitingBarrierMedia = true;
            this.media = inc;
          }
          this.playback = this.buildStarbaseSyncPlayback(msg, actorNick, fromId);
          this.activateBarrier(
            incomingBarrierId,
            this.parseIdList(incomingBarrier['ready']),
            this.parseIdList(incomingBarrier['members']),
            Number(incomingBarrier['timeoutMs'] || 0),
          );
          if (rev > this.lastAppliedRev) this.lastAppliedRev = rev;
          this.emitState();
          return;
        }
        const isBarrierReleasePlay = op === 'play'
          && (!!incomingBarrierId || Number(msg['startAtServerTime'] || 0) > 0);
        if (!isBarrierReleasePlay) {
          if (rev > this.lastAppliedRev) this.lastAppliedRev = rev;
          this.emitState();
          return;
        }
      }
      if (rev > 0 && rev < this.lastAppliedRev) return;
      if (rev > this.lastAppliedRev) this.lastAppliedRev = rev;

      const prevMedia = this.media;
      const incoming = fromStarbaseSyncMedia(msg['media']);
      /* v4.6.17：本地刚切集/切台期间，绝不被对方在途的旧集 play/pause/seek 拽回上一集 */
      if (this.isStaleMediaDuringLocalSwitch(incoming, op)) {
        this.wpLog(`忽略本地切集保护窗内的旧集 ${op}《${incoming?.title ?? ''}》`);
        return;
      }
      if (incoming) this.media = incoming;
      const pb = this.buildStarbaseSyncPlayback(msg, actorNick, fromId);
      this.playback = pb;
      const sameLocal = isSameWatchPartyMedia(this.localMedia, incoming);
      if (sameLocal && incoming) {
        /* 服务端已确认进入新集，放行常规同步 */
        this.fsm.confirmLocalSwitchAck(incoming, this.localMedia);
      }
      const pendingSame = !sameLocal && isSameWatchPartyMedia(this.pendingSyncMedia, incoming);
      /* v4.6.10：只要本机没在播也没在拉起该片（哪怕 prevMedia 曾残留同片），就必须挂 awaitingBarrierMedia（直播与不可拉起片源不进点播屏障） */
      if (incoming && incoming.kind !== 'local' && incoming.kind !== 'live' && !sameLocal && !pendingSame) {
        this.awaitingBarrierMedia = true;
      }
      if (incomingBarrier && typeof incomingBarrier === 'object' && incomingBarrierId) {
        this.activateBarrier(
          incomingBarrierId,
          this.parseIdList(incomingBarrier['ready']),
          this.parseIdList(incomingBarrier['members']),
          Number(incomingBarrier['timeoutMs'] || 0),
        );
      }
      if (op !== 'heartbeat') {
        this.wpLog(
          `收到 ${op} ← ${actorNick}`
          + (incoming ? ` 片源=《${incoming.title}》` : '')
          + ` pos=${fmtClockShort(pb.positionSec)} ${pb.paused ? '暂停' : '播放'} speed=${pb.speed}`,
        );
      }

      /**
       * v4.6.6：同片（本机已播或正在拉起）绝不再发 sync-media 掐断加载，也绝不再发 sync_pull；
       * 只刷新进度并按房间播放态对齐。屏障放行的统一开播（带 barrierId/startAtServerTime）必须放行到下方处理。
       */
      const isBarrierRelease = op === 'play'
        && (!!incomingBarrierId || Number(msg['startAtServerTime'] || 0) > 0);
      if (isBarrierRelease && incoming && !sameLocal) {
        /* 服务端 25s 屏障超时放行但本机新片尚未切过来：绝不可对旧片执行 play，转为后入预缓冲等新片就绪再对齐 */
        this.clearBarrierState();
        if (incoming.kind !== 'live' && !(incoming.kind === 'local' && incoming.unresolvable)) {
          this.beginLateJoin();
        }
        this.emitState();
        return;
      }
      if (incoming && (sameLocal || pendingSame) && !isBarrierRelease) {
        /* v5.0.3：屏障放行倒计时（releaseDelay）期间收到对方 pause，必须立即取消倒计时并执行暂停，绝不可被 if (this.barrier) 吞掉 */
        if (op === 'pause' && this.barrier) {
          this.clearBarrierState();
        }
        if (op === 'pause' || op === 'play') {
          this.clearPeerBufferingState();
        }
        this.emitState();
        if (this.barrier) return;
        if (op === 'play' || op === 'pause' || op === 'seek' || op === 'speed' || op === 'media_change') {
          this.applyInboundControl(op === 'media_change' ? (pb.paused ? 'pause' : 'seek') : op, pb, actorNick);
        }
        return;
      }

      const mediaSwitch = !!incoming && !sameLocal && (
        op === 'media_change'
        || !isSameWatchPartyMedia(prevMedia, incoming)
        || (!this.localMedia && op === 'play')
      );
      if (mediaSwitch && incoming) {
        this.pendingSyncMedia = incoming;
        this.suppressMediaUntil = Date.now() + 20_000;
        this.updateLocalHintFromPlayback(pb);
        this.emitState();
        this.emitEvent({
          kind: 'sync-media',
          actorNick,
          message: `💕 ${actorNick} 切换到了《${incoming.title}》`,
          media: incoming,
          playback: pb,
          action: 'media',
        });
        return;
      }

      if (op === 'media_change') {
        /** 同一集重复 media_change：只对齐播放态，不重新加载片源避免闪回流 */
        this.emitState();
        if (incoming) this.applyInboundControl(this.barrier || pb.paused ? 'pause' : 'seek', pb, actorNick);
        return;
      }

      if (op === 'play' || op === 'pause' || op === 'seek' || op === 'speed') {
        if (op === 'play' && this.barrier && incomingBarrierId && this.barrier.id === incomingBarrierId) {
          this.barrier.ready = new Set(this.barrier.participants);
        }
        this.emitState();
        this.applyInboundControl(op, pb, actorNick);
      }
    }
  }

  private handleServerMessage(
    msg: Record<string, unknown>,
    label: string | undefined,
    finishJoin: (r: Result<WatchPartyState>) => void,
  ): void {
    const type = String(msg['type'] || '');

    if (type === 'pong') {
      this.recordClockSample(Number(msg['t0'] || 0), Number(msg['serverNow'] || 0));
      return;
    }

    if (type === 'error') {
      const text = String(msg['message'] || '同步操作失败');
      this.error = text;
      this.emitEvent({ kind: 'error', actorNick: '', message: text });
      if (this.status === 'connecting') {
        this.status = 'disconnected';
        this.emitState();
        finishJoin(fail(appError('BAD_INPUT', text)));
      } else {
        this.emitState();
      }
      return;
    }

    if (type === 'joined') {
      const room = (msg['room'] ?? {}) as Record<string, unknown>;
      this.clientId = String(msg['clientId'] || '');
      this.applyRoomSnapshot(room);
      this.status = 'connected';
      this.error = '';
      this.rememberRoom(this.roomCode, {
        ...(label ? { label } : {}),
        serverUrl: this.config.serverUrl,
        ...(this.config.serverToken ? { serverToken: this.config.serverToken } : {}),
      });
      const partner = this.members.find((m) => m.id !== this.clientId);
      if (partner) this.enrichRoomLabelWithPartner(partner.nick);
      this.emitState();
      finishJoin(ok(this.getState()));

      /** 若刚进房时房间里对方已在看片，立即自动同步打开同一部片与进度！ */
      if (this.media && this.members.length > 1) {
        if (!isSameWatchPartyMedia(this.localMedia, this.media)) {
          this.suppressMediaUntil = Date.now() + 20_000;
          this.emitEvent({
            kind: 'sync-media',
            actorNick: partner?.nick || '对方',
            message: `正在同步房间内正在播放的《${this.media.title}》…`,
            media: this.media,
            ...(this.playback ? { playback: this.playback } : {}),
            action: 'media',
          });
        } else if (this.playback) {
          this.applyInboundControl('seek', this.playback, partner?.nick || '对方');
        }
      } else if (this.localMedia && !this.media) {
        /** 自己已经开着片才建房 → 自动把当前片推送给房间（带真实当前进度与暂停/倍速状态） */
        const snap = this.localPlaybackSnapshot();
        this.sendJson({
          type: 'media',
          media: this.localMedia,
          paused: snap.paused,
          positionSec: snap.positionSec,
          speed: snap.speed,
        });
      }
      return;
    }

    if (type === 'room') {
      const room = (msg['room'] ?? {}) as Record<string, unknown>;
      const event = String(msg['event'] || '');
      const actorNick = String(msg['actorNick'] || '对方');
      this.applyRoomSnapshot(room);
      if (event === 'member-join' && String(msg['actorId'] || '') !== this.clientId) {
        this.enrichRoomLabelWithPartner(actorNick);
        this.emitEvent({
          kind: 'member-join',
          actorNick,
          message: `💕 ${actorNick} 加入了房间，现在可以同步一起看啦`,
        });
      } else if (event === 'member-leave') {
        this.emitEvent({
          kind: 'member-leave',
          actorNick,
          message: `${actorNick} 离开了房间`,
        });
      } else if (event === 'settings') {
        this.emitEvent({
          kind: 'info',
          actorNick,
          message: this.hostOnly ? `${actorNick} 开启了「仅房主可操控」` : `${actorNick} 开启了「双向共控」`,
        });
      }
      this.emitState();
      return;
    }

    if (type === 'chat') {
      const actorNick = String(msg['actorNick'] || '对方');
      const text = String(msg['text'] || '').trim();
      if (!text) return;
      this.emitEvent({
        kind: 'chat',
        actorNick,
        message: `${actorNick}：${text}`,
        serverTime: Number(msg['serverTime'] || Date.now()),
      });
      return;
    }

    if (type === 'ack') {
      const rev = Number(msg['rev'] || 0);
      if (Number.isFinite(rev) && rev > this.lastAppliedRev) this.lastAppliedRev = rev;
      return;
    }

    if (type === 'sync') {
      const action = String(msg['action'] || 'heartbeat') as 'media' | 'play' | 'pause' | 'seek' | 'speed' | 'heartbeat';
      const rev = Number(msg['rev'] || 0);
      const actorNick = String(msg['actorNick'] || '对方');
      if (action !== 'heartbeat' && rev > 0 && rev < this.lastAppliedRev) return;
      if (rev > this.lastAppliedRev) this.lastAppliedRev = rev;

      const pb = (msg['playback'] as WatchPartyPlayback | null) ?? null;
      if (pb) this.playback = pb;

      if (action === 'media') {
        const media = (msg['media'] as WatchPartyMedia | null) ?? null;
        if (!media) return;
        this.media = media;
        this.suppressMediaUntil = Date.now() + 20_000;
        this.emitState();
        this.emitEvent({
          kind: 'sync-media',
          actorNick,
          message: `💕 ${actorNick} 切换到了《${media.title}》`,
          media,
          ...(pb ? { playback: pb } : {}),
          action: 'media',
        });
        return;
      }

      if (pb) {
        this.emitState();
        this.applyInboundControl(action, pb, actorNick);
      }
    }
  }

  private applyInboundControl(
    action: 'play' | 'pause' | 'seek' | 'speed' | 'heartbeat',
    pb: WatchPartyPlayback,
    actorNick: string,
  ): void {
    const nowLocal = localNowMs();
    const targetSec = predictPlaybackPosition(pb, nowLocal, this.clockOffsetMs);
    /* v5.0.7：预留 PC mpv 90ms 管线唤醒提前量（覆盖 DWM 合成与补帧管线起帧），消除开播滞后 */
    const PC_PIPELINE_LEAD_MS = 90;
    const releaseDelay = action === 'play' && pb.startAtServerTime
      ? Math.max(0, pb.startAtServerTime - (nowLocal + this.clockOffsetMs) - PC_PIPELINE_LEAD_MS)
      : 0;
    if (releaseDelay > 25) {
      const pid = this.barrier?.id;
      const actor = actorNick || pb.updatedBy || '对方';
      const startPos = Math.max(0, pb.positionSec);
      const speed = this.clampSpeed(pb.speed);
      this.suppressControlUntil = Date.now() + releaseDelay + 900;
      this.localHint = { positionSec: startPos, paused: true, speed, at: localNowMs() };
      if (this.barrierReleaseTimer) clearTimeout(this.barrierReleaseTimer);
      this.barrierReleaseTimer = setTimeout(() => {
        this.barrierReleaseTimer = null;
        if (pid && this.barrier?.id === pid) {
          this.clearBarrierState();
          this.emitState();
        }
        if (!this.isConnected()) return;
        const firePb: WatchPartyPlayback = {
          paused: false,
          positionSec: startPos,
          speed,
          serverTime: Math.round(localNowMs() + this.clockOffsetMs),
          updatedBy: actor,
        };
        this.suppressControlUntil = Date.now() + 850;
        try {
          this.onRemoteControl?.({ action: 'play', playback: firePb, targetPositionSec: startPos, actorNick: actor });
        } catch { /* */ }
        this.localHint = { positionSec: startPos, paused: false, speed, at: localNowMs() };
        this.emitEvent({ kind: 'sync-control', actorNick: actor, action: 'play', playback: firePb, message: `💕 ${actor} 开始了播放 (${fmtClockShort(startPos)})` });
        if (this.postReleaseAnchorTimer) clearTimeout(this.postReleaseAnchorTimer);
        /* v5.1.3：屏障放行后 650ms 即补发真实出画锚点（提前 750ms 收敛），随后 2s 周期锚点持续稳锁 <400ms */
        this.postReleaseAnchorTimer = setTimeout(() => {
          this.postReleaseAnchorTimer = null;
          if (!this.isConnected() || this.barrier || this.lateJoining || this.awaitingBarrierMedia) return;
          if (!this.isAuthoritativeClockLeader()) return;
          this.sendAnchor(null);
        }, 650);
        this.postReleaseAnchorTimer.unref?.();
      }, releaseDelay);
      this.barrierReleaseTimer.unref?.();
      this.wpLog(`屏障就绪，${Math.round(releaseDelay)}ms 后同步开播 pos=${fmtClockShort(startPos)}`);
      return;
    }
    if (action === 'play' && this.barrier) {
      this.clearBarrierState();
      this.emitState();
    }
    this.suppressControlUntil = Date.now() + (action === 'heartbeat' ? 420 : 850);
    this.localHint = {
      positionSec: Math.max(0, targetSec),
      paused: action === 'pause' ? true : action === 'play' ? false : !!pb.paused,
      speed: this.clampSpeed(pb.speed),
      at: localNowMs(),
    };
    try {
      this.onRemoteControl?.({ action, playback: pb, targetPositionSec: targetSec, actorNick });
    } catch { /* */ }

    if (action === 'pause') {
      this.emitEvent({ kind: 'sync-control', actorNick, action, playback: pb, message: `💕 ${actorNick} 暂停了播放 (${fmtClockShort(targetSec)})` });
    } else if (action === 'play') {
      this.emitEvent({ kind: 'sync-control', actorNick, action, playback: pb, message: `💕 ${actorNick} 开始了播放 (${fmtClockShort(targetSec)})` });
    } else if (action === 'seek') {
      this.emitEvent({ kind: 'sync-control', actorNick, action, playback: pb, message: `💕 ${actorNick} 跳转到了 ${fmtClockShort(targetSec)}` });
    } else if (action === 'speed') {
      this.emitEvent({ kind: 'sync-control', actorNick, action, playback: pb, message: `💕 ${actorNick} 调整倍速为 ${pb.speed}×` });
    }
  }

  /* ============================================================
     本地动作上报（防回声）
     ============================================================ */

  /** 告知同步服务当前本机打开的新内容（夸克分享/直播/本地） */
  notifyLocalMedia(media: WatchPartyMedia, init: { positionSec?: number; paused?: boolean; speed?: number } = {}): void {
    const prevLocalMedia = this.localMedia;
    const sameLocal = isSameWatchPartyMedia(prevLocalMedia, media);
    const prevPredicted = sameLocal ? this.localPositionNowSec() : 0;
    const initPos = typeof init.positionSec === 'number' && Number.isFinite(init.positionSec)
      ? Math.max(0, init.positionSec)
      : prevPredicted;
    const suppressedRemote = this.isApplyingRemoteMedia() && isSameWatchPartyMedia(media, this.media);
    this.localMedia = media;
    if (!suppressedRemote || !this.localHint) {
      this.localHint = {
        positionSec: initPos,
        paused: !!init.paused,
        speed: this.clampSpeed(init.speed ?? (sameLocal ? this.localHint?.speed : 1)),
        at: localNowMs(),
      };
    }
    if (!this.isConnected()) {
      this.wpLog(`本机开播《${media.title}》（未入房，已记录进度 ${fmtClockShort(initPos)}）`);
      return;
    }
    if (this.activeProtocol === 'starbase-sync') {
      /* v4.6.15：先判断是否为远端 sync-media 触发的本机起播！ */
      if (suppressedRemote) {
        this.pendingSyncMedia = null;
        this.awaitingBarrierMedia = false;
        if (media.kind === 'live' && this.pendingLiveBarrierId) {
          const bid = this.pendingLiveBarrierId;
          this.pendingLiveBarrierId = '';
          this.sendJson({ type: 'ready', barrierId: bid });
          this.wpLog(`直播切台完成，回报 ready barrier=${bid}`);
        }
        if (!this.lateJoining) {
          this.markSelfPresence('watching');
          this.wpLog(`同步打开远端片源《${media.title}》，补发 watching 态`);
        } else {
          this.wpLog(`同步打开远端片源《${media.title}》，保持后入预缓冲等待首帧对齐`);
        }
        return;
      }
      /* 用户主动换片/播片一律解掉等待态、旧屏障与后入态，并刷新防回弹保护窗 */
      if (!sameLocal) {
        this.fsm.extendLocalSwitchGuard(prevLocalMedia, Date.now(), 4_500);
      }
      this.pendingSyncMedia = null;
      this.awaitingBarrierMedia = false;
      if (this.barrier) this.clearBarrierState();
      if (this.lateJoining) {
        this.clearLateJoin();
        this.wpLog(`用户主动播放《${media.title}》，退出后入预缓冲`);
      }
      if (media.kind === 'quark-drive' && this.resolveMediaForBroadcast) {
        this.triggerAsyncDriveBroadcast(media, '本机开播');
        this.markSelfPresence('watching');
        this.emitState();
        return;
      }
      this.media = media;
      const sm = toStarbaseSyncMedia(media);
      if (sm) {
        if (!this.clientId) this.clientId = this.config.stableClientId;
        this.authorityClientId = this.clientId;
        const pb = this.localPlaybackSnapshot();
        const posMs = Math.max(0, Math.round(pb.positionSec * 1000));
        this.playback = {
          paused: pb.paused,
          positionSec: posMs / 1000,
          speed: pb.speed,
          serverTime: Math.round(localNowMs() + this.clockOffsetMs),
          updatedBy: this.config.nick,
          updatedById: this.clientId,
        };
        this.pendingMediaPlayAck = !pb.paused;
        this.sendJson({
          type: 'media_change',
          media: sm,
          playing: !pb.paused,
          positionMs: posMs,
          speed: pb.speed,
        });
        this.wpLog(`发送 media_change → 《${media.title}》@${fmtClockShort(pb.positionSec)}${pb.paused ? ' 暂停' : ''}`);
      }
      this.markSelfPresence('watching');
      this.emitState();
      return;
    }
    if (this.hostOnly && this.clientId !== this.hostId) return;
    if (Date.now() < this.suppressMediaUntil && isSameWatchPartyMedia(media, this.media)) return;
    this.media = media;
    this.sendJson({
      type: 'media',
      media,
      positionSec: Math.max(0, Number(init.positionSec) || 0),
      paused: !!init.paused,
      speed: Number(init.speed) || 1,
      sampledAt: Math.round(localNowMs() + this.clockOffsetMs),
    });
    this.emitState();
  }

  /** v4.6.11/v4.6.15：对方缓冲结束后原地恢复本地播放（不前跳进未缓冲区间，设 6s 冷却杜绝乒乓振荡） */
  private resumeAfterPeerBuffering(notice: string): void {
    const holdSec = this.peerBufferingHoldSec;
    this.pausedForPeerBuffering = false;
    this.peerBufferingHoldSec = -1;
    this.peerBufferCooldownUntil = Date.now() + 6_000;
    if (this.peerBufferGraceTimer) { clearTimeout(this.peerBufferGraceTimer); this.peerBufferGraceTimer = null; }
    if (this.peerBufferResumeTimer) { clearTimeout(this.peerBufferResumeTimer); this.peerBufferResumeTimer = null; }
    if (this.peerBufferSafetyTimer) { clearTimeout(this.peerBufferSafetyTimer); this.peerBufferSafetyTimer = null; }
    if (!this.isConnected() || this.barrier || this.lateJoining || this.awaitingBarrierMedia) return;
    const pb = this.playback;
    const sampled = this.sampleLocalPosition();
    const resumeSec = Math.max(
      0,
      holdSec >= 0 ? holdSec : (sampled ? sampled.positionSec : this.localPositionNowSec()),
    );
    const speed = this.clampSpeed(pb?.speed ?? sampled?.speed ?? 1);
    const nowServer = Math.round(localNowMs() + this.clockOffsetMs);
    const resumePb: WatchPartyPlayback = {
      paused: false,
      positionSec: resumeSec,
      speed,
      serverTime: nowServer,
      updatedBy: pb?.updatedBy || '一起看',
    };
    /* 同步重定本机房间时间轴基线 + 2.5s 漂移宽限，防止下一秒 driftLoop 把本机往前猛跳引发二次缓冲 */
    this.playback = resumePb;
    this.localHint = { positionSec: resumeSec, paused: false, speed, at: localNowMs() };
    this.driftSuspendUntil = Date.now() + 2_500;
    this.suppressControlUntil = Date.now() + 1_500;
    try {
      this.onRemoteControl?.({ action: 'play', playback: resumePb, targetPositionSec: resumeSec, actorNick: '一起看' });
    } catch { /* */ }
    this.emitEvent({ kind: 'info', actorNick: '一起看', message: notice });
    /* v5.0.1 / v5.0.2：仅权威时钟主节点推送恢复锚点，跟随端改为请求实时锚点对齐，杜绝多端反向覆盖时间轴 */
    if (this.isAuthoritativeClockLeader()) {
      this.sendAnchor(null);
      if (this.peerBufferAnchorTimer) clearTimeout(this.peerBufferAnchorTimer);
      this.peerBufferAnchorTimer = setTimeout(() => {
        this.peerBufferAnchorTimer = null;
        if (!this.isConnected() || this.barrier || this.lateJoining || this.awaitingBarrierMedia || this.pausedForPeerBuffering) return;
        if (!this.isAuthoritativeClockLeader()) return;
        this.sendAnchor(null);
      }, 700);
      this.peerBufferAnchorTimer.unref?.();
    } else {
      this.requestLiveAnchor(true);
    }
  }

  /** 本机退出播放时通知对方恢复空闲态（若此前报过 buffering:true，先补发 buffering:false 再发 presence:idle，防对端干卡 15s） */
  notifyPlaybackStopped(): void {
    ++this.broadcastResolveSeq;
    const wasBuffering = this.localBufferingReported;
    this.localMedia = null;
    this.localHint = null;
    this.pendingSyncMedia = null;
    this.awaitingBarrierMedia = false;
    this.fsm.clearLocalSwitchGuard();
    this.fsm.transitionToConnectedIdle();
    if (wasBuffering && this.isConnected() && this.activeProtocol === 'starbase-sync') {
      this.sendJson({ type: 'buffering', buffering: false });
    }
    this.clearPeerBufferingState();
    if (this.barrier || this.lateJoining || this.pendingLiveBarrierId) {
      this.clearBarrierState();
      this.clearLateJoin();
      this.emitState();
    }
    if (this.isConnected() && this.activeProtocol === 'starbase-sync') {
      this.markSelfPresence('idle');
      this.wpLog('本机停止播放 → presence idle');
    }
  }

  /** 本机响应远端 `sync-media` 加载完毕后，补齐同步到房间此刻最新进度与暂停态 */
  syncAfterRemoteMediaReady(): void {
    if (!this.isConnected() || !this.playback) return;
    if (this.lateJoining || this.barrier) {
      this.notifyLocalPlayerReady();
      return;
    }
    const pb = this.playback;
    const now = localNowMs();
    const targetSec = predictPlaybackPosition(pb, now, this.clockOffsetMs);
    this.localHint = {
      positionSec: Math.max(0, targetSec),
      paused: !!pb.paused,
      speed: this.clampSpeed(pb.speed),
      at: now,
    };
    this.suppressControlUntil = Date.now() + 1200;
    try {
      this.onRemoteControl?.({
        action: pb.paused ? 'pause' : 'play',
        playback: pb,
        targetPositionSec: targetSec,
        actorNick: pb.updatedBy || '对方',
      });
    } catch { /* */ }
  }

  /** 本地播放动作（暂停/继续/拖进度/改倍速/周期心跳）广播给对方；显式用户动作 force=true 不被防回声窗吞掉 */
  notifyLocalControl(
    action: 'play' | 'pause' | 'seek' | 'speed' | 'heartbeat',
    state: { readonly positionSec: number; readonly paused: boolean; readonly speed?: number },
    opts: { readonly force?: boolean } = {},
  ): void {
    const force = opts.force === true;
    const speedNow = this.clampSpeed(state.speed ?? this.localHint?.speed ?? 1);
    this.noteLocalPlayback({ positionSec: state.positionSec, paused: state.paused, speed: speedNow });
    if (!this.isConnected()) return;
    if (this.activeProtocol === 'starbase-sync') {
      if (action === 'heartbeat') return;
      if (this.lateJoining) return;
      if (this.awaitingBarrierMedia) {
        if (force) this.wpLog(`新片仍在加载，暂不上报 ${action}`);
        return;
      }
      if (this.barrier) {
        if (!force) return;
        if (action === 'play') {
          this.sendJson({ type: 'play', barrierId: this.barrier.id, positionMs: Math.round(Math.max(0, state.positionSec) * 1000) });
          this.wpLog(`用户手动开播，提前解除等待 barrier=${this.barrier.id}`);
          return;
        }
        if (action === 'pause') {
          this.clearBarrierState();
          this.emitState();
        }
      }
      if (action === 'play' || action === 'pause') {
        this.clearPeerBufferingState();
      }
      if (!force && (Date.now() < this.suppressControlUntil || Date.now() < this.driftSuspendUntil)) return;
      const now = Date.now();
      if (this.clientId) this.authorityClientId = this.clientId;
      const basePosSec = Math.max(0, Number(state.positionSec) || 0);
      /* v4.6.13：去重 350ms 内同动作同暂停态的重复上报（防止 mpv 状态泵与 IPC 双发 play/pause） */
      if (
        (action === 'play' || action === 'pause')
        && this.lastSentCtrl
        && this.lastSentCtrl.action === action
        && this.lastSentCtrl.paused === !!state.paused
        && now - this.lastSentCtrl.at < 350
        && Math.abs(basePosSec - this.lastSentCtrl.posSec) < 0.8
      ) {
        return;
      }
      this.lastSentCtrl = { action, paused: !!state.paused, posSec: basePosSec, at: now };
      const localNow = localNowMs();
      this.lastOutboundAt = now;
      const speed = speedNow;
      const effRtt = this.effectiveRttMs();
      const halfRttMs = !state.paused && effRtt > 0 ? Math.min(600, effRtt) * 0.5 * speed : 0;
      const posMs = Math.max(0, Math.round(basePosSec * 1000 + halfRttMs));
      const exactPosMs = Math.max(0, Math.round(basePosSec * 1000));
      this.playback = {
        paused: !!state.paused,
        positionSec: (action === 'pause' || action === 'seek' ? exactPosMs : posMs) / 1000,
        speed,
        serverTime: Math.round(localNow + this.clockOffsetMs),
        updatedBy: this.config.nick,
        updatedById: this.clientId,
      };
      if (action === 'play') {
        this.sendJson({ type: 'play', positionMs: posMs, speed });
      } else if (action === 'pause') {
        this.sendJson({ type: 'pause', positionMs: exactPosMs });
      } else if (action === 'seek') {
        this.sendJson({ type: 'seek', positionMs: exactPosMs });
      } else if (action === 'speed') {
        this.sendJson({ type: 'speed', speed });
      }
      this.wpLog(`发送 ${action} pos=${fmtClockShort(basePosSec)}${state.paused ? ' 暂停' : ''}${force ? '（显式）' : ''}`);
      return;
    }
    if (this.hostOnly && this.clientId !== this.hostId) return;
    if (action === 'heartbeat' && !this.isHost()) return;
    if (!force && Date.now() < this.suppressControlUntil) return;
    const now = Date.now();
    if (action === 'heartbeat' && now - this.lastOutboundAt < 1900) return;
    this.lastOutboundAt = now;
    this.sendJson({
      type: 'control',
      action,
      positionSec: Math.max(0, Number(state.positionSec) || 0),
      paused: !!state.paused,
      speed: Number(state.speed) || 1,
      sampledAt: Math.round(localNowMs() + this.clockOffsetMs),
    });
  }

  setHostOnly(hostOnly: boolean): Result<void> {
    if (!this.isConnected()) return fail(appError('BAD_INPUT', '当前未加入房间'));
    if (this.activeProtocol === 'starbase-sync') {
      return fail(appError('BAD_INPUT', '手机/电脑跨端房间默认双向共控，双方均可操控'));
    }
    if (this.clientId !== this.hostId) return fail(appError('BAD_INPUT', '只有房主可以切换控制权限'));
    this.sendJson({ type: 'settings', hostOnly: !!hostOnly });
    return ok(undefined);
  }

  sendChat(text: string): Result<void> {
    const t = String(text || '').trim().slice(0, 120);
    if (!t) return fail(appError('BAD_INPUT', '消息不能为空'));
    if (!this.isConnected()) return fail(appError('BAD_INPUT', '当前未加入房间'));
    if (this.activeProtocol === 'starbase-sync') {
      return fail(appError('BAD_INPUT', '当前手机/电脑跨端中继暂不支持文字弹幕'));
    }
    this.sendJson({ type: 'chat', text: t });
    return ok(undefined);
  }
}

export { INITIAL_WATCH_PARTY_STATE };
