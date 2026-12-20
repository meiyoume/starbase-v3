/**
 * **星幕一起看（Watch Party）主进程服务**（v4.5.0）。
 *
 * 职责：
 *  1. 持久化房间记忆（`%APPDATA%/starbase-v3/watch-party.json`：昵称、最近房间码、置顶专属房间、自动重连开关）；
 *  2. 维护到自建同步中继（WebSocket）的长连接、断线指数退避重连与 NTP 风格时钟偏移测量；
 *  3. 双向播放同步与防回声抑制（远端指令生效窗口内绝不把状态反弹回去形成死循环）；
 *  4. 严格遵守 `STARBASE_OFFLINE=1` 离线审计红线：离线模式下拒绝任何非回环建连。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { hostname } from 'node:os';
import { OFFLINE_ENV_KEY, LOOPBACK_HOSTS } from '../../shared/constants';
import { appError, fail, ok, type Result } from '../../shared/types';
import {
  DEFAULT_WATCH_PARTY_SERVER,
  DEFAULT_WATCH_PARTY_TOKEN,
  INITIAL_WATCH_PARTY_STATE,
  formatWatchPartyInvite,
  isSameWatchPartyMedia,
  normalizeRoomCode,
  parseWatchPartyInvite,
  predictPlaybackPosition,
  type WatchPartyConfig,
  type WatchPartyJoinRequest,
  type WatchPartyMedia,
  type WatchPartyMember,
  type WatchPartyPlayback,
  type WatchPartyRemoteEvent,
  type WatchPartySavedRoom,
  type WatchPartyState,
  type WatchPartyStatus,
} from '../../shared/watch-party';
import { rlog } from '../log/runtime-log';
import { NodeWebSocket, type WsCtor, type WsLike } from './ws-client';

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
  /** 测试可注入 WebSocket 构造器 */
  readonly wsImpl?: WsCtor;
}

const MAX_SAVED_ROOMS = 8;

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

export class WatchPartyService {
  private readonly cfgPath: string;
  private readonly log: (m: string) => void;
  private readonly onState?: (s: WatchPartyState) => void;
  private readonly onRemoteEvent?: (ev: WatchPartyRemoteEvent) => void;
  private readonly onRemoteControl?: WatchPartyServiceOptions['onRemoteControl'];
  private readonly wsImpl: WsCtor;

  private config: WatchPartyConfig;
  private status: WatchPartyStatus = 'disconnected';
  private error = '';
  private clientId = '';
  private roomCode = '';
  private hostId = '';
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
  private burstTimers: NodeJS.Timeout[] = [];
  private joinResolver: ((r: Result<WatchPartyState>) => void) | null = null;

  /** 防回声抑制窗口与版本去重 */
  private suppressControlUntil = 0;
  private suppressMediaUntil = 0;
  private lastAppliedRev = 0;
  private localMedia: WatchPartyMedia | null = null;
  private lastOutboundAt = 0;

  constructor(opts: WatchPartyServiceOptions) {
    this.cfgPath = join(opts.userDataDir, 'watch-party.json');
    this.log = opts.log ?? ((m) => rlog('watch-party', m));
    this.onState = opts.onState;
    this.onRemoteEvent = opts.onRemoteEvent;
    this.onRemoteControl = opts.onRemoteControl;
    this.wsImpl = opts.wsImpl ?? NodeWebSocket;
    this.config = this.loadConfig();
  }

  /* ============================================================
     配置持久化（记忆房间号、昵称、自动重连）
     ============================================================ */

  private loadConfig(): WatchPartyConfig {
    const fallback: WatchPartyConfig = {
      serverUrl: DEFAULT_WATCH_PARTY_SERVER,
      serverToken: DEFAULT_WATCH_PARTY_TOKEN,
      nick: defaultNick(),
      lastRoomCode: '',
      autoReconnect: false,
      savedRooms: [],
    };
    try {
      if (!existsSync(this.cfgPath)) return fallback;
      const raw = JSON.parse(readFileSync(this.cfgPath, 'utf8')) as Partial<WatchPartyConfig>;
      const rooms: WatchPartySavedRoom[] = Array.isArray(raw.savedRooms)
        ? raw.savedRooms
          .filter((r): r is WatchPartySavedRoom => !!r && typeof r.code === 'string' && normalizeRoomCode(r.code).length >= 4)
          .map((r) => ({
            code: normalizeRoomCode(r.code),
            label: String(r.label || '').trim().slice(0, 24) || `房间 ${normalizeRoomCode(r.code)}`,
            ...(r.serverUrl ? { serverUrl: String(r.serverUrl).trim() } : {}),
            ...(r.serverToken ? { serverToken: String(r.serverToken).trim() } : {}),
            lastUsedAt: Number(r.lastUsedAt) || Date.now(),
            pinned: !!r.pinned,
          }))
          .slice(0, MAX_SAVED_ROOMS)
        : [];
      return {
        serverUrl: String(raw.serverUrl || '').trim().replace(/\/+$/, '') || DEFAULT_WATCH_PARTY_SERVER,
        serverToken: String(raw.serverToken || '').trim() || DEFAULT_WATCH_PARTY_TOKEN,
        nick: String(raw.nick || '').trim().slice(0, 20) || fallback.nick,
        lastRoomCode: normalizeRoomCode(raw.lastRoomCode || ''),
        autoReconnect: !!raw.autoReconnect,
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
    opts: { label?: string; serverUrl?: string; serverToken?: string; pinned?: boolean } = {},
  ): void {
    const clean = normalizeRoomCode(code);
    if (clean.length < 4) return;
    const prevList = [...this.config.savedRooms];
    const idx = prevList.findIndex((r) => r.code === clean);
    const existing = idx >= 0 ? prevList[idx]! : null;
    const srv = opts.serverUrl || existing?.serverUrl;
    const tok = opts.serverToken !== undefined ? opts.serverToken : existing?.serverToken;
    const entry: WatchPartySavedRoom = {
      code: clean,
      label: (opts.label?.trim().slice(0, 24)) || existing?.label || `专属房间 ${clean}`,
      ...(srv ? { serverUrl: srv } : {}),
      ...(tok ? { serverToken: tok } : {}),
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
    if (/^(专属房间|房间)\s+[A-Z0-9]+$/.test(cur.label)) {
      this.rememberRoom(this.roomCode, { label: `与 ${partnerNick} 一起看`, pinned: cur.pinned });
      this.emitState();
    }
  }

  /* ============================================================
     对外只读快照 & 配置更新
     ============================================================ */

  getState(): WatchPartyState {
    return {
      status: this.status,
      error: this.error,
      serverUrl: this.config.serverUrl,
      serverToken: this.config.serverToken,
      nick: this.config.nick,
      clientId: this.clientId,
      roomCode: this.roomCode,
      isHost: !!this.clientId && this.clientId === this.hostId,
      hostOnly: this.hostOnly,
      members: this.members,
      media: this.media,
      playback: this.playback,
      rttMs: this.rttMs,
      clockOffsetMs: Math.round(this.clockOffsetMs),
      lastRoomCode: this.config.lastRoomCode,
      autoReconnect: this.config.autoReconnect,
      savedRooms: this.config.savedRooms,
    };
  }

  isConnected(): boolean {
    return this.status === 'connected' && !!this.roomCode && !!this.ws && this.ws.readyState === 1;
  }

  isHost(): boolean {
    return !!this.clientId && this.clientId === this.hostId;
  }

  isApplyingRemoteControl(): boolean {
    return Date.now() < this.suppressControlUntil;
  }

  isApplyingRemoteMedia(): boolean {
    return Date.now() < this.suppressMediaUntil;
  }

  private emitState(): void {
    try { this.onState?.(this.getState()); } catch { /* */ }
  }

  private emitEvent(ev: WatchPartyRemoteEvent): void {
    try { this.onRemoteEvent?.(ev); } catch { /* */ }
  }

  updateConfig(patch: {
    readonly nick?: string;
    readonly serverUrl?: string;
    readonly serverToken?: string;
    readonly autoReconnect?: boolean;
  }): WatchPartyState {
    const nextNick = patch.nick !== undefined ? String(patch.nick).trim().slice(0, 20) || this.config.nick : this.config.nick;
    const nextServer = patch.serverUrl !== undefined
      ? String(patch.serverUrl).trim().replace(/\/+$/, '')
      : this.config.serverUrl;
    const nextToken = patch.serverToken !== undefined
      ? String(patch.serverToken).trim()
      : this.config.serverToken;
    const nextAuto = patch.autoReconnect !== undefined ? !!patch.autoReconnect : this.config.autoReconnect;
    const nickChanged = nextNick !== this.config.nick;
    this.config = {
      ...this.config,
      nick: nextNick,
      serverUrl: nextServer,
      serverToken: nextToken,
      autoReconnect: nextAuto,
    };
    this.saveConfig();
    if (nickChanged && this.isConnected()) {
      this.sendJson({ type: 'rename', nick: nextNick });
    }
    this.emitState();
    return this.getState();
  }

  updateSavedRoom(code: string, patch: { readonly label?: string; readonly pinned?: boolean }): WatchPartyState {
    const clean = normalizeRoomCode(code);
    if (clean.length < 4) return this.getState();
    this.rememberRoom(clean, patch);
    this.emitState();
    return this.getState();
  }

  removeSavedRoom(code: string): WatchPartyState {
    const clean = normalizeRoomCode(code);
    const savedRooms = this.config.savedRooms.filter((r) => r.code !== clean);
    const lastRoomCode = this.config.lastRoomCode === clean ? (savedRooms[0]?.code ?? '') : this.config.lastRoomCode;
    this.config = { ...this.config, savedRooms, lastRoomCode };
    this.saveConfig();
    this.emitState();
    return this.getState();
  }

  inviteText(code?: string): string {
    const c = normalizeRoomCode(code || this.roomCode || this.config.lastRoomCode);
    if (!c) return '';
    return formatWatchPartyInvite(c, this.config.serverUrl, this.config.serverToken);
  }

  /** 启动后按用户显式配置自动重回上次房间（离线模式严格禁止） */
  maybeAutoReconnect(): void {
    if (process.env[OFFLINE_ENV_KEY] === '1') return;
    if (!this.config.autoReconnect || !this.config.lastRoomCode || !this.config.serverUrl) return;
    const saved = this.config.savedRooms.find((r) => r.code === this.config.lastRoomCode);
    this.log(`自动重连上次记忆房间：${this.config.lastRoomCode}`);
    void this.connect({
      code: this.config.lastRoomCode,
      create: false,
      ...(saved?.serverUrl ? { serverUrl: saved.serverUrl } : {}),
      ...(saved?.serverToken ? { serverToken: saved.serverToken } : {}),
    }).catch(() => { /* */ });
  }

  /* ============================================================
     建房 / 进房 / 离房
     ============================================================ */

  async connect(req: WatchPartyJoinRequest): Promise<Result<WatchPartyState>> {
    let wantCode = '';
    let srvUrl = String(req.serverUrl ?? '').trim().replace(/\/+$/, '') || this.config.serverUrl;
    let srvToken = req.serverToken !== undefined ? String(req.serverToken).trim() : this.config.serverToken;
    if (req.code) {
      const parsed = parseWatchPartyInvite(req.code);
      if (parsed) {
        wantCode = parsed.code;
        if (parsed.serverUrl) srvUrl = parsed.serverUrl.replace(/\/+$/, '');
        if (parsed.serverToken) srvToken = parsed.serverToken.trim();
      } else {
        wantCode = normalizeRoomCode(req.code);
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
    if (!req.create && wantCode.length < 4) {
      return fail(appError('BAD_INPUT', '请输入 4~12 位分享码（或直接粘贴对方发来的完整「星幕一起看」口令）'));
    }
    if (!srvUrl) {
      return fail(appError('BAD_INPUT', '请先填写自建同步服务器地址（ws://...），或直接粘贴对方发来的完整邀请口令'));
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
    if (nick !== this.config.nick || srvUrl !== this.config.serverUrl || srvToken !== this.config.serverToken) {
      this.config = { ...this.config, nick, serverUrl: srvUrl, serverToken: srvToken };
      this.saveConfig();
    }

    this.disconnectInternal(false);
    this.wantConnected = true;
    this.reconnectAttempt = 0;
    this.error = '';
    this.status = 'connecting';
    this.lastAppliedRev = 0;
    this.clockSamples = 0;
    this.emitState();

    const mode: 'create' | 'join' = req.create ? 'create' : 'join';
    return this.openSocket(srvUrl, srvToken, mode, wantCode, nick, req.label);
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
    for (const t of this.burstTimers) clearTimeout(t);
    this.burstTimers = [];
  }

  private disconnectInternal(resetRoom: boolean): void {
    this.connSeq++;
    this.clearTimers();
    if (this.joinResolver) {
      const fn = this.joinResolver;
      this.joinResolver = null;
      fn(fail(appError('NETWORK', '连接已取消')));
    }
    if (this.ws) {
      try { this.ws.close(); } catch { /* */ }
      this.ws = null;
    }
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
    mode: 'create' | 'join',
    wantCode: string,
    nick: string,
    label?: string,
  ): Promise<Result<WatchPartyState>> {
    const seq = ++this.connSeq;
    const wsUrl = srvToken ? `${srvUrl}/ws?token=${encodeURIComponent(srvToken)}` : `${srvUrl}/ws`;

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
        this.error = '连接同步服务器超时（10 秒），请检查网络后重试';
        this.status = 'disconnected';
        try { ws.close(); } catch { /* */ }
        this.emitState();
        finish(fail(appError('TIMEOUT', this.error)));
      }, 10_000);
      timeout.unref?.();

      let ws: WsLike;
      try {
        ws = new this.wsImpl(wsUrl);
      } catch (e) {
        const msg = `无法建立同步连接：${e instanceof Error ? e.message : String(e)}`;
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
        this.bestRttMs = Number.POSITIVE_INFINITY;
        this.clockSamples = 0;
        this.sendJson({
          type: mode,
          nick,
          ...(wantCode ? { code: wantCode } : {}),
          createIfMissing: true,
        });
        /** 建连瞬间做 3 次快速 NTP 采样（取最低 RTT 滤波），消除冷启动抖动偏差 */
        this.sendJson({ type: 'ping', t0: Date.now() });
        for (const delay of [500, 1100]) {
          const bt = setTimeout(() => {
            if (seq === this.connSeq && this.ws && this.ws.readyState === 1) {
              this.sendJson({ type: 'ping', t0: Date.now() });
            }
          }, delay);
          bt.unref?.();
          this.burstTimers.push(bt);
        }
        this.startPingLoop(seq);
      });

      ws.addEventListener('message', (ev) => {
        if (seq !== this.connSeq) return;
        let msg: Record<string, unknown>;
        try { msg = JSON.parse(String(ev.data)) as Record<string, unknown>; }
        catch { return; }
        this.handleServerMessage(msg, label, finish);
      });

      ws.addEventListener('error', () => {
        if (seq !== this.connSeq) return;
        this.log(`WebSocket 连接错误（${srvUrl}）`);
        if (!settled) {
          this.error = '连不上一起看同步服务器，请检查服务器地址、访问密钥或网络连接';
          this.status = 'disconnected';
          this.emitState();
          finish(fail(appError('NETWORK', this.error)));
        }
      });

      ws.addEventListener('close', () => {
        if (seq !== this.connSeq) return;
        this.clearTimers();
        this.ws = null;
        if (!settled) {
          this.error = this.error || '同步连接已断开';
          this.status = 'disconnected';
          this.emitState();
          finish(fail(appError('NETWORK', this.error)));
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

  private startPingLoop(seq: number): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => {
      if (seq !== this.connSeq || !this.ws || this.ws.readyState !== 1) return;
      this.sendJson({ type: 'ping', t0: Date.now() });
    }, 15_000);
    this.pingTimer.unref?.();
  }

  private scheduleReconnect(): void {
    if (!this.wantConnected || !this.roomCode) return;
    if (process.env[OFFLINE_ENV_KEY] === '1' && !isLoopbackUrl(this.config.serverUrl)) return;
    const delays = [2000, 4000, 8000, 15000];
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
        'join',
        this.roomCode,
        this.config.nick,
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

  private handleServerMessage(
    msg: Record<string, unknown>,
    label: string | undefined,
    finishJoin: (r: Result<WatchPartyState>) => void,
  ): void {
    const type = String(msg['type'] || '');

    if (type === 'pong') {
      const t0 = Number(msg['t0'] || 0);
      const serverNow = Number(msg['serverNow'] || 0);
      if (t0 > 0 && serverNow > 0) {
        const t1 = Date.now();
        const rtt = Math.max(0, t1 - t0);
        const offset = serverNow - (t0 + t1) / 2;
        this.rttMs = rtt;
        if (this.clockSamples === 0 || rtt <= this.bestRttMs + 25) {
          this.bestRttMs = Math.min(this.bestRttMs, rtt);
          this.clockOffsetMs = this.clockSamples === 0 ? offset : (this.clockOffsetMs * 0.4 + offset * 0.6);
        } else if (rtt <= this.bestRttMs + 80) {
          this.clockOffsetMs = this.clockOffsetMs * 0.8 + offset * 0.2;
        }
        this.clockSamples++;
        this.emitState();
      }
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
        /** 自己已经开着片才建房 → 自动把当前片推送给房间，对方一进房就能同步！ */
        this.sendJson({
          type: 'media',
          media: this.localMedia,
          paused: false,
          positionSec: 0,
          speed: 1,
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
    const targetSec = predictPlaybackPosition(pb, Date.now(), this.clockOffsetMs);
    this.suppressControlUntil = Date.now() + (action === 'heartbeat' ? 420 : 850);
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
    this.localMedia = media;
    if (!this.isConnected()) return;
    if (this.hostOnly && this.clientId !== this.hostId) return;
    if (Date.now() < this.suppressMediaUntil && isSameWatchPartyMedia(media, this.media)) return;
    this.media = media;
    this.sendJson({
      type: 'media',
      media,
      positionSec: Math.max(0, Number(init.positionSec) || 0),
      paused: !!init.paused,
      speed: Number(init.speed) || 1,
      sampledAt: Math.round(Date.now() + this.clockOffsetMs),
    });
    this.emitState();
  }

  /** 本机响应远端 `sync-media` 加载完毕后，补齐同步到房间此刻最新进度与暂停态 */
  syncAfterRemoteMediaReady(): void {
    if (!this.isConnected() || !this.playback) return;
    const pb = this.playback;
    const targetSec = predictPlaybackPosition(pb, Date.now(), this.clockOffsetMs);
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

  /** 本地播放动作（暂停/继续/拖进度/改倍速/周期心跳）广播给对方 */
  notifyLocalControl(
    action: 'play' | 'pause' | 'seek' | 'speed' | 'heartbeat',
    state: { readonly positionSec: number; readonly paused: boolean; readonly speed?: number },
  ): void {
    if (!this.isConnected()) return;
    if (this.hostOnly && this.clientId !== this.hostId) return;
    if (action === 'heartbeat' && !this.isHost()) return;
    if (Date.now() < this.suppressControlUntil) return;
    const now = Date.now();
    if (action === 'heartbeat' && now - this.lastOutboundAt < 1900) return;
    this.lastOutboundAt = now;
    this.sendJson({
      type: 'control',
      action,
      positionSec: Math.max(0, Number(state.positionSec) || 0),
      paused: !!state.paused,
      speed: Number(state.speed) || 1,
      sampledAt: Math.round(now + this.clockOffsetMs),
    });
  }

  setHostOnly(hostOnly: boolean): Result<void> {
    if (!this.isConnected()) return fail(appError('BAD_INPUT', '当前未加入房间'));
    if (this.clientId !== this.hostId) return fail(appError('BAD_INPUT', '只有房主可以切换控制权限'));
    this.sendJson({ type: 'settings', hostOnly: !!hostOnly });
    return ok(undefined);
  }

  sendChat(text: string): Result<void> {
    const t = String(text || '').trim().slice(0, 120);
    if (!t) return fail(appError('BAD_INPUT', '消息不能为空'));
    if (!this.isConnected()) return fail(appError('BAD_INPUT', '当前未加入房间'));
    this.sendJson({ type: 'chat', text: t });
    return ok(undefined);
  }
}

export { INITIAL_WATCH_PARTY_STATE };
