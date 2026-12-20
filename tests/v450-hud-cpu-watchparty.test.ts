/**
 * v4.5.0 专项回归测试：
 *  1. 全屏 HUD 自动隐藏防死循环呼出（零位移合成 WM_MOUSEMOVE 过滤 + 5s 静止不再无限推迟隐藏）；
 *  2. CPU 补帧清晰度根治（4K 1920/1600 高分辨流场 + pel=2/sharp=2/mask=2 + 4K CPU 补帧 spline36 放缩保护）；
 *  3. 远程双人一起看（分享码解析、时钟预测、配置记忆与置顶、离线红线拦截、双向防回声同步、防 Airspace 遮挡）。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_FX_SETTINGS } from '../src/shared/types';
import { fxToProps } from '../src/shared/fx-settings';
import { OFFLINE_ENV_KEY } from '../src/shared/constants';
import {
  DEFAULT_WATCH_PARTY_SERVER,
  decodeStarbaseSyncInvite,
  encodeStarbaseSyncInvite,
  formatWatchPartyInvite,
  fromStarbaseSyncMedia,
  isSameWatchPartyMedia,
  normalizeLiveChannelKey,
  normalizeRoomCode,
  parseWatchPartyInvite,
  predictPlaybackPosition,
  toStarbaseSyncMedia,
  type WatchPartyRemoteEvent,
} from '../src/shared/watch-party';
import { WatchPartyService } from '../src/main/watch-party/service';
import type { WsLike } from '../src/main/watch-party/ws-client';

const ROOT = resolve(__dirname, '..');
const readSrc = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');

/** 内存直连伪中继，用于纯离线单测验证双端同步、防回声与房号记忆 */
function createMockRelay() {
  const rooms = new Map<string, {
    code: string;
    hostId: string;
    hostOnly: boolean;
    rev: number;
    media: unknown;
    playback: unknown;
    clients: Map<string, { id: string; nick: string; sock: MockSocket }>;
  }>();
  let idSeq = 0;

  class MockSocket implements WsLike {
    readyState = 0;
    private readonly handlers: Record<string, Array<(ev: { readonly data?: unknown }) => void>> = {
      open: [], message: [], error: [], close: [],
    };
    private clientId = `c${++idSeq}`;
    private roomCode = '';

    constructor(_url: string) {
      queueMicrotask(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this.emit('open', {});
      });
    }

    addEventListener(type: 'open' | 'message' | 'error' | 'close', fn: (ev: { readonly data?: unknown }) => void): void {
      this.handlers[type]?.push(fn);
    }

    private emit(type: string, ev: { readonly data?: unknown }): void {
      for (const fn of [...(this.handlers[type] ?? [])]) fn(ev);
    }

    pushServer(obj: Record<string, unknown>): void {
      if (this.readyState !== 1) return;
      queueMicrotask(() => {
        if (this.readyState === 1) this.emit('message', { data: JSON.stringify(obj) });
      });
    }

    send(raw: string): void {
      const msg = JSON.parse(raw) as Record<string, unknown>;
      const type = String(msg['type'] || '');
      if (type === 'ping') {
        this.pushServer({ type: 'pong', t0: msg['t0'], serverNow: Date.now() });
        return;
      }
      if (type === 'create' || type === 'join') {
        const code = normalizeRoomCode(String(msg['code'] || '')) || 'K7M3P9';
        const nick = String(msg['nick'] || '观众');
        let room = rooms.get(code);
        if (!room) {
          room = {
            code, hostId: this.clientId, hostOnly: false, rev: 0,
            media: null, playback: null, clients: new Map(),
          };
          rooms.set(code, room);
        }
        this.roomCode = code;
        room.clients.set(this.clientId, { id: this.clientId, nick, sock: this });
        const snap = () => ({
          code: room!.code,
          hostId: room!.hostId,
          hostOnly: room!.hostOnly,
          rev: room!.rev,
          members: [...room!.clients.values()].map((c) => ({
            id: c.id, nick: c.nick, isHost: c.id === room!.hostId,
          })),
          media: room!.media,
          playback: room!.playback,
        });
        this.pushServer({ type: 'joined', clientId: this.clientId, room: snap() });
        for (const c of room.clients.values()) {
          if (c.id !== this.clientId) {
            c.sock.pushServer({
              type: 'room', event: 'member-join', actorId: this.clientId, actorNick: nick, room: snap(),
            });
          }
        }
        return;
      }
      const room = rooms.get(this.roomCode);
      if (!room) return;
      const me = room.clients.get(this.clientId);
      if (!me) return;
      if (type === 'media' || type === 'control') {
        if (room.hostOnly && this.clientId !== room.hostId) {
          this.pushServer({ type: 'error', message: '当前仅房主可操控' });
          return;
        }
        room.rev += 1;
        if (type === 'media') room.media = msg['media'];
        room.playback = {
          paused: !!msg['paused'],
          positionSec: Number(msg['positionSec'] || 0),
          speed: Number(msg['speed'] || 1),
          serverTime: Date.now(),
          updatedBy: me.nick,
        };
        const action = type === 'media' ? 'media' : String(msg['action'] || 'play');
        this.pushServer({ type: 'ack', rev: room.rev, serverTime: Date.now() });
        for (const c of room.clients.values()) {
          if (c.id !== this.clientId) {
            c.sock.pushServer({
              type: 'sync', action, rev: room.rev, actorId: this.clientId, actorNick: me.nick,
              media: room.media, playback: room.playback,
            });
          }
        }
        return;
      }
      if (type === 'settings') {
        if (this.clientId !== room.hostId) return;
        room.hostOnly = !!msg['hostOnly'];
        const snap = {
          code: room.code, hostId: room.hostId, hostOnly: room.hostOnly, rev: room.rev,
          members: [...room.clients.values()].map((c) => ({ id: c.id, nick: c.nick, isHost: c.id === room.hostId })),
          media: room.media, playback: room.playback,
        };
        for (const c of room.clients.values()) {
          c.sock.pushServer({ type: 'room', event: 'settings', actorId: this.clientId, actorNick: me.nick, room: snap });
        }
        return;
      }
      if (type === 'chat') {
        for (const c of room.clients.values()) {
          if (c.id !== this.clientId) {
            c.sock.pushServer({ type: 'chat', actorNick: me.nick, text: msg['text'], serverTime: Date.now() });
          }
        }
      }
    }

    close(): void {
      if (this.readyState === 3) return;
      this.readyState = 3;
      const room = rooms.get(this.roomCode);
      if (room) room.clients.delete(this.clientId);
      this.emit('close', {});
    }
  }

  return MockSocket;
}

describe('v4.5.0 · 1. 全屏 HUD 自动隐藏防死循环呼出', () => {
  it('StageCoordinator 在 actMouseMove 中过滤零位移合成 WM_MOUSEMOVE 与隐藏后 450ms 冷却期', () => {
    const src = readSrc('src/main/stage/stage-coordinator.ts');
    expect(src).toContain('private lastHudHideAt = 0;');
    expect(src).toContain('private cursorMovedEnough(cur: { x: number; y: number }): boolean');
    expect(src).toContain('Date.now() - this.lastHudHideAt < 450');
    expect(src).toContain('if (!this.cursorMovedEnough(cur)) return;');
    expect(src).toContain('this.lastHudHideAt = Date.now();');
  });

  it('鼠标长时间静止停留在顶栏/底栏区域时，不再无限期推迟全屏 HUD 隐藏', () => {
    const src = readSrc('src/main/stage/stage-coordinator.ts');
    expect(src).toContain('if (Date.now() - this.lastMoveAt >= HUD_IDLE_HIDE_MS * 2) return false;');
  });
});

describe('v4.5.0 · 2. CPU 补帧防模糊与高清晰度流场参数', () => {
  it('starbase_mvtools.vpy 使用高分辨流场（1920/1600）、1080p pel=2、sharp=2 与 mask=2', () => {
    const vpy = readSrc('assets/vs/starbase_mvtools.vpy');
    expect(vpy).toContain('_FLOW_W = 1920');
    expect(vpy).toContain('_FLOW_W = 1600');
    expect(vpy).toContain("_pel = _env_int('STARBASE_MVT_PEL', 1 if _SRC_W > 2200 else 2)");
    expect(vpy).toContain("_sharp = _env_int('STARBASE_MVT_SHARP', 2)");
    expect(vpy).toContain("_mask = _env_int('STARBASE_MVT_MASK', 2)");
  });

  it('4K 下开启 CPU 补帧（即使省电 eco 档）也会自动启用 spline36 放缩与 mitchell 降采样', () => {
    const props = fxToProps(
      { ...DEFAULT_FX_SETTINGS, smoothMotion: 'cinema2x', smoothEngine: 'cpu', sharpen: 'off', scaleQuality: 'eco' },
      24,
      'cpu-mci',
      48,
      { width: 3840, height: 2160 },
      null,
      { hasVs: true },
    );
    expect(props['scale']).toBe('spline36');
    expect(props['cscale']).toBe('spline36');
    expect(props['dscale']).toBe('mitchell');
  });
});

describe('v4.5.0 · 3. 远程双人一起看（协议、记忆、防回声与红线）', () => {
  it('分享码解析与格式化覆盖纯码、带口令、自定义服务器与私有访问密钥', () => {
    expect(parseWatchPartyInvite('k7m3p9')).toEqual({ code: 'K7M3P9' });
    expect(parseWatchPartyInvite('星幕一起看 #k7m3p9')).toEqual({ code: 'K7M3P9' });
    expect(parseWatchPartyInvite('房间码：ab12cd')).toEqual({ code: 'AB12CD' });
    expect(parseWatchPartyInvite('星幕一起看 #K7M3P9 @ws://127.0.0.1:18920')).toEqual({
      code: 'K7M3P9',
      serverUrl: 'ws://127.0.0.1:18920',
    });
    expect(parseWatchPartyInvite('星幕一起看 #K7M3P9 @ws://127.0.0.1:18920?token=sec-999')).toEqual({
      code: 'K7M3P9',
      serverUrl: 'ws://127.0.0.1:18920',
      serverToken: 'sec-999',
    });
    expect(formatWatchPartyInvite('k7m3p9', '')).toBe('星幕一起看 #K7M3P9');
    expect(formatWatchPartyInvite('k7m3p9', 'ws://127.0.0.1:18920')).toBe('星幕一起看 #K7M3P9 @ws://127.0.0.1:18920');
    expect(formatWatchPartyInvite('k7m3p9', 'ws://127.0.0.1:18920', 'sec-999')).toBe(
      '星幕一起看 #K7M3P9 @ws://127.0.0.1:18920?token=sec-999',
    );
  });

  it('公开源码默认不硬编码任何个人 VPS 地址或默认访问密钥', () => {
    expect(DEFAULT_WATCH_PARTY_SERVER).toBe('');
    const shared = readSrc('src/shared/watch-party.ts');
    const srv = readSrc('server/watch-party/server.py');
    expect(shared).not.toMatch(/ws:\/\/\d+\.\d+\.\d+\.\d+/);
    expect(srv).toContain('ACCESS_TOKEN = os.environ.get("WP_TOKEN", "").strip()');
    expect(srv).toContain('hmac.compare_digest');
  });

  it('时钟偏移预测与媒体同一性比较正确', () => {
    const pos = predictPlaybackPosition(
      { paused: false, positionSec: 100, speed: 1.5, serverTime: 10_000, updatedBy: 'A' },
      12_000,
      0,
    );
    expect(pos).toBeCloseTo(103, 2);
    expect(predictPlaybackPosition(
      { paused: true, positionSec: 100, speed: 1.5, serverTime: 10_000, updatedBy: 'A' },
      15_000,
      0,
    )).toBe(100);
    expect(isSameWatchPartyMedia(
      { kind: 'quark-share', title: '凡人', shareId: 's1', passcode: '', pdirFid: 'd1', episodeIndex: 0, episodeFid: 'f1' },
      { kind: 'quark-share', title: '凡人', shareId: 's1', passcode: '', pdirFid: 'd1', episodeIndex: 5, episodeFid: 'f1' },
    )).toBe(true);
    expect(isSameWatchPartyMedia(
      { kind: 'live', title: 'CCTV-1', channelId: 'cctv1' },
      { kind: 'live', title: 'CCTV-13', channelId: 'cctv13' },
    )).toBe(false);
  });

  it('双人建房/加入、永久房号记忆与自动命名、双向暂停同步与防回声均正常工作', async () => {
    const MockWs = createMockRelay();
    const dirA = mkdtempSync(join(tmpdir(), 'sb-wp-test-a-'));
    const dirB = mkdtempSync(join(tmpdir(), 'sb-wp-test-b-'));
    try {
      const evA: WatchPartyRemoteEvent[] = [];
      const evB: WatchPartyRemoteEvent[] = [];
      const ctrlA: Array<{ action: string; paused: boolean; pos: number }> = [];

      const a = new WatchPartyService({
        userDataDir: dirA,
        wsImpl: MockWs,
        log: () => { /* */ },
        onRemoteEvent: (e) => evA.push(e),
        onRemoteControl: (c) => ctrlA.push({ action: c.action, paused: c.playback.paused, pos: c.targetPositionSec }),
      });
      const b = new WatchPartyService({
        userDataDir: dirB,
        wsImpl: MockWs,
        log: () => { /* */ },
        onRemoteEvent: (e) => evB.push(e),
      });

      const rA = await a.connect({ create: true, nick: '小宇', serverUrl: 'ws://127.0.0.1:18920' });
      expect(rA.ok).toBe(true);
      if (!rA.ok) return;
      const code = rA.data.roomCode;

      const rB = await b.connect({ code, nick: '小美', serverUrl: 'ws://127.0.0.1:18920' });
      expect(rB.ok).toBe(true);
      await new Promise((r) => setTimeout(r, 30));

      // 自动记忆房间并用对方昵称丰富备注名
      expect(a.getState().lastRoomCode).toBe(code);
      expect(a.getState().savedRooms[0]?.label).toBe('与 小美 一起看');
      expect(b.getState().lastRoomCode).toBe(code);
      expect(existsSync(join(dirA, 'watch-party.json'))).toBe(true);

      // 重启新实例后仍然记住房间号和备注名
      a.updateConfig({ autoReconnect: true });
      const aReloaded = new WatchPartyService({ userDataDir: dirA, wsImpl: MockWs, log: () => { /* */ } });
      expect(aReloaded.getState().lastRoomCode).toBe(code);
      /* v4.6.2 起默认永不随启动自动重连（即使旧配置里 autoReconnect=true） */
      expect(aReloaded.getState().autoReconnect).toBe(false);
      expect(aReloaded.getState().savedRooms[0]?.code).toBe(code);

      // A 推片 → B 收到 sync-media；B 暂停 → A 收到 pause 且激活防回声抑制窗口
      a.notifyLocalMedia({ kind: 'live', title: 'CCTV-13 新闻', channelId: 'cctv13' });
      await new Promise((r) => setTimeout(r, 30));
      expect(evB.some((e) => e.kind === 'sync-media' && e.media?.kind === 'live' && e.media.channelId === 'cctv13')).toBe(true);

      b.notifyLocalControl('pause', { positionSec: 88.5, paused: true, speed: 1 });
      await new Promise((r) => setTimeout(r, 30));
      expect(ctrlA.some((c) => c.action === 'pause' && c.paused && Math.abs(c.pos - 88.5) < 0.1)).toBe(true);
      expect(a.isApplyingRemoteControl()).toBe(true);

      // 快捷互动消息
      expect(b.sendChat('等我一下~').ok).toBe(true);
      await new Promise((r) => setTimeout(r, 30));
      expect(evA.some((e) => e.kind === 'chat' && e.message.includes('等我一下~'))).toBe(true);

      a.leave();
      b.leave();
    } finally {
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });

  it('STARBASE_OFFLINE=1 时严格拒绝连接远程同步服务器，未填服务器地址时给出清晰指引', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sb-wp-offline-'));
    const prev = process.env[OFFLINE_ENV_KEY];
    process.env[OFFLINE_ENV_KEY] = '1';
    try {
      const svc = new WatchPartyService({ userDataDir: dir, log: () => { /* */ } });
      const rEmpty = await svc.connect({ create: true });
      expect(rEmpty.ok).toBe(false);
      if (!rEmpty.ok) expect(rEmpty.error.code).toBe('BAD_INPUT');

      const r = await svc.connect({ create: true, serverUrl: 'ws://relay.example.com:18920' });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('OFFLINE_BLOCKED');
    } finally {
      if (prev === undefined) delete process.env[OFFLINE_ENV_KEY];
      else process.env[OFFLINE_ENV_KEY] = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('前端入口、Airspace 模态让位与命令条邀请码识别完整接入', () => {
    const modal = readSrc('src/renderer/app/WatchPartyModal.tsx');
    expect(modal).toContain('stage:setModalOpen');
    expect(modal).toContain('watch-party-rejoin-btn');
    expect(modal).not.toContain('watch-party-auto-reconnect');
    expect(modal).toContain('一键加入一起看');
    expect(modal).toContain('watch-party-copy-btn');
    expect(modal).toContain('watch-party-host-only');

    const actions = readSrc('src/renderer/app/use-playback-actions.ts');
    // 只在显式包含口令关键字或 # 前缀时识别，不误伤《2012》《1917》等纯数字电影名
    expect(actions).toContain('星幕一起看|房间码|分享码|口令|#');
    expect(actions).toContain('parseWatchPartyInvite');

    const stage = readSrc('src/main/stage/stage-coordinator.ts');
    expect(stage).toContain('setModalOpen(open: boolean)');
    expect(stage).toContain('this.modalHidden = false;');
  });

  it('v4.5.1 · 一起看同步打开套壳/多层子目录夸克分享、自动收起弹窗、手动同步播放与首帧对齐', () => {
    const syncHook = readSrc('src/renderer/app/use-watch-party-sync.ts');
    // 根目录同步时不再强行禁用外壳穿透，并在多层子目录时回退 quark:playShare + episodeFid
    expect(syncHook).toContain("const explicitSubdir = Boolean(media.pdirFid && media.pdirFid !== '0')");
    expect(syncHook).toContain('...(useSubdir ? { noAutoUnwrap: true } : {})');
    expect(syncHook).toContain("b.invoke('quark:playShare'");
    expect(syncHook).toContain('episodeFid: media.episodeFid');
    expect(syncHook).toContain('watchPartyActions.close()');
    expect(syncHook).toContain('registerSyncRunner');

    const modal = readSrc('src/renderer/app/WatchPartyModal.tsx');
    expect(modal).toContain('同步播放');
    expect(modal).toContain('triggerSyncCurrentMedia()');

    const pc = readSrc('src/main/playback/playback-controller.ts');
    expect(pc).toContain('private pendingWpAlign = false;');
    expect(pc).toContain('syncWatchPartyWhenReady()');
    expect(pc).toContain('!this.watchParty?.isApplyingRemoteMedia()');

    const qs = readSrc('src/main/quark/service.ts');
    expect(qs).toContain('episodeFid?: string');
  });

  it('v4.5.2 · 亚秒级同步（帧级 exact seek + 单房主 2s 心跳 + 无感微变速追赶 + 全链路 sampledAt 补偿）', () => {
    const mpv = readSrc('src/main/stage/mpv-engine.ts');
    expect(mpv).toContain("const mode = opts?.exact ? 'absolute+exact' : 'absolute+keyframes';");

    const pc = readSrc('src/main/playback/playback-controller.ts');
    expect(pc).toContain('notifyWatchPartyPause(paused: boolean)');
    expect(pc).toContain('notifyWatchPartySpeed(rate: number)');
    expect(pc).toContain("if (!paused && (this.watchParty.isHost() || this.watchParty.getState().protocol === 'starbase-sync'))");
    expect(pc).toContain('{ exact: true }');
    expect(pc).toContain('this.wpRateNudging = true');
    expect(pc).toContain('driftMs > 650');
    expect(pc).toContain('driftMs >= 300');
    expect(pc).toContain('driftMs >= 100');
    expect(pc).toContain('this.wpSpeedSuppressUntil');
    expect(pc).toContain('scheduleWpRecheck(350)');
    expect(pc).toContain('this.lastWpSpeed = this.wpNominalSpeed');

    const svc = readSrc('src/main/watch-party/service.ts');
    expect(svc).toContain("if (action === 'heartbeat' && !this.isHost()) return;");
    expect(svc).toContain('now - this.lastOutboundAt < 1900');
    expect(svc).toContain('sampledAt: Math.round(');
    expect(svc).toContain('localNowMs()');
    expect(svc).toContain('awaitingBarrierMedia');
    expect(svc).toContain('}, 1_000);');

    const srv = readSrc('server/watch-party/server.py');
    expect(srv).toContain('raw_sampled = msg.get("sampledAt")');
    expect(srv).toContain('if action == "heartbeat" and client.client_id != room.host_id:');
  });

  it('v4.6.0 · 安卓/电脑跨端 STARBASE-SYNC:// 口令编解码、媒体互转与电视台名归一化', () => {
    const raw = encodeStarbaseSyncInvite({
      serverUrl: 'wss://sync.example.com/sync',
      secret: 'sec-2026-abc',
      roomId: 'AbCdEf12GhIj3456',
      inviterName: '小美手机',
    });
    expect(raw).toContain('STARBASE-SYNC://');
    const dec = decodeStarbaseSyncInvite(`宝贝快来看片啦\n${raw}\n点开粘贴`);
    expect(dec).toEqual({
      serverUrl: 'wss://sync.example.com/sync',
      secret: 'sec-2026-abc',
      roomId: 'AbCdEf12GhIj3456',
      inviterName: '小美手机',
    });

    const parsed = parseWatchPartyInvite(raw);
    expect(parsed).toEqual({
      code: 'AbCdEf12GhIj3456',
      serverUrl: 'wss://sync.example.com/sync',
      serverToken: 'sec-2026-abc',
      protocol: 'starbase-sync',
      inviterName: '小美手机',
    });

    // 格式化 starbase-sync 协议时保持区分大小写的 roomId 并产出 STARBASE-SYNC:// 口令
    const formatted = formatWatchPartyInvite('AbCdEf12GhIj3456', 'wss://sync.example.com/sync', 'sec-2026-abc', 'starbase-sync', '电脑端');
    expect(decodeStarbaseSyncInvite(formatted)?.roomId).toBe('AbCdEf12GhIj3456');

    // 夸克分享 + 直播频道互转
    const qOut = toStarbaseSyncMedia({
      kind: 'quark-share',
      title: '凡人修仙传',
      shareId: 'abc123XYZ',
      passcode: '6688',
      pdirFid: 'dir-001',
      episodeIndex: 12,
      episodeFid: 'fid-ep13',
      episodeName: '第13集.mp4',
    });
    expect(qOut).toMatchObject({
      kind: 'quark_share',
      shareUrl: 'https://pan.quark.cn/s/abc123XYZ',
      passcode: '6688',
      sourceShareFid: 'fid-ep13',
      episodeIndex: 12,
    });
    expect(fromStarbaseSyncMedia(qOut)).toMatchObject({
      kind: 'quark-share',
      shareId: 'abc123XYZ',
      passcode: '6688',
      episodeFid: 'fid-ep13',
      episodeIndex: 12,
      pdirFid: 'dir-001',
    });

    const lOut = toStarbaseSyncMedia({ kind: 'live', title: 'CCTV-1 综合', channelId: 'cctv:cctv1' });
    expect(lOut).toEqual({ kind: 'live_channel', channelId: 'cctv:cctv1', channelName: 'CCTV-1 综合' });
    expect(fromStarbaseSyncMedia(lOut)).toEqual({ kind: 'live', channelId: 'cctv:cctv1', title: 'CCTV-1 综合' });

    // 电视台名跨端归一化
    expect(normalizeLiveChannelKey('cctv:cctv1')).toBe('cctv1');
    expect(normalizeLiveChannelKey('CCTV-1 综合')).toBe('cctv1');
    expect(normalizeLiveChannelKey('CCTV5+ 体育赛事')).toBe('cctv5+');
    expect(normalizeLiveChannelKey('湖南卫视高清')).toBe(normalizeLiveChannelKey('湖南卫视'));

    // 长时间锚点推算（不再被 30s 截断）
    expect(predictPlaybackPosition(
      { paused: false, positionSec: 10, speed: 1, serverTime: 10_000, updatedBy: 'Phone' },
      130_000,
      0,
    )).toBeCloseTo(130, 1);
  });

  it('v4.6.0 · WatchPartyService 通过 starbase-sync 协议与安卓端模拟中继完成建连、推片、暂停与记忆互通', async () => {
    const sent: Array<Record<string, unknown>> = [];
    let sockRef: { pushServer: (o: Record<string, unknown>) => void } | null = null;
    class MockStarbaseSyncWs implements WsLike {
      readyState = 0;
      private readonly handlers: Record<string, Array<(ev: { readonly data?: unknown }) => void>> = {
        open: [], message: [], error: [], close: [],
      };
      constructor(_url: string) {
        sockRef = this;
        queueMicrotask(() => {
          if (this.readyState !== 0) return;
          this.readyState = 1;
          for (const fn of this.handlers['open']!) fn({});
        });
      }
      addEventListener(type: 'open' | 'message' | 'error' | 'close', fn: (ev: { readonly data?: unknown }) => void): void {
        this.handlers[type]?.push(fn);
      }
      pushServer(obj: Record<string, unknown>): void {
        queueMicrotask(() => {
          if (this.readyState === 1) {
            for (const fn of this.handlers['message']!) fn({ data: JSON.stringify(obj) });
          }
        });
      }
      send(raw: string): void {
        const msg = JSON.parse(raw) as Record<string, unknown>;
        sent.push(msg);
        if (msg['type'] === 'ping') {
          this.pushServer({ type: 'pong', clientTime: msg['clientTime'], serverTime: Date.now() });
          return;
        }
        if (msg['type'] === 'enter') {
          this.pushServer({
            type: 'state_snapshot',
            roomId: msg['roomId'],
            seq: 5,
            serverTime: Date.now(),
            playing: true,
            basePosMs: 42_000,
            speed: 1,
            media: {
              kind: 'quark_share',
              shareUrl: 'https://pan.quark.cn/s/PhoneShare99',
              passcode: '1234',
              title: '繁花',
              episodeName: 'S01E01.mp4',
              sourceShareFid: 'fid-s01e01',
              episodeIndex: 0,
            },
            members: [
              { clientId: 'android-peer-1', nickname: '对象手机', mode: 'watching', buffering: false },
              { clientId: msg['clientId'], nickname: msg['nickname'], mode: 'idle', buffering: false },
            ],
          });
          return;
        }
        if (msg['type'] === 'media_change') {
          this.pushServer({ type: 'ack', op: 'media_change', seq: 7, serverTime: Date.now() });
        }
      }
      close(): void {
        if (this.readyState === 3) return;
        this.readyState = 3;
        for (const fn of this.handlers['close']!) fn({});
      }
    }

    const dir = mkdtempSync(join(tmpdir(), 'sb-wp-cross-'));
    try {
      const evs: WatchPartyRemoteEvent[] = [];
      const ctrls: Array<{ action: string; paused: boolean; pos: number }> = [];
      const svc = new WatchPartyService({
        userDataDir: dir,
        wsImpl: MockStarbaseSyncWs,
        log: () => { /* */ },
        onRemoteEvent: (e) => evs.push(e),
        onRemoteControl: (c) => ctrls.push({ action: c.action, paused: c.playback.paused, pos: c.targetPositionSec }),
      });

      const invite = encodeStarbaseSyncInvite({
        serverUrl: 'ws://127.0.0.1:8787/sync',
        secret: 'shared-secret-xyz',
        roomId: 'MixCaseRoom98765',
        inviterName: '对象手机',
      });
      const r = await svc.connect({ code: invite, nick: '电脑端' });
      expect(r.ok).toBe(true);
      await new Promise((res) => setTimeout(res, 30));

      // 区分大小写的 roomId 完整记忆 + 协议识别为 starbase-sync + 刚入房自动同步手机正在看的剧
      expect(svc.getState().protocol).toBe('starbase-sync');
      expect(svc.getState().roomCode).toBe('MixCaseRoom98765');
      expect(svc.getState().lastRoomCode).toBe('MixCaseRoom98765');
      expect(evs.some((e) => e.kind === 'sync-media' && e.media?.kind === 'quark-share' && e.media.shareId === 'PhoneShare99' && e.media.episodeFid === 'fid-s01e01')).toBe(true);
      expect(evs.some((e) => e.kind === 'sync-media' && e.lateJoining === true)).toBe(true);

      // 后入预缓冲完成（模拟本机首帧就绪）→ 再允许上报本地切集
      expect(svc.getState().lateJoining).toBe(true);
      svc.notifyLocalPlayerReady();
      await new Promise((res) => setTimeout(res, 20));
      expect(svc.getState().lateJoining).toBe(false);

      // 重启后仍保留大小写敏感的 roomCode 与 protocol
      const reloaded = new WatchPartyService({ userDataDir: dir, wsImpl: MockStarbaseSyncWs, log: () => { /* */ } });
      expect(reloaded.getState().lastRoomCode).toBe('MixCaseRoom98765');
      expect(reloaded.getState().savedRooms[0]?.protocol).toBe('starbase-sync');

      // 手机端推送暂停 → 电脑端立刻响应 pause
      sockRef!.pushServer({
        type: 'state',
        op: 'pause',
        seq: 6,
        serverTime: Date.now(),
        playing: false,
        basePosMs: 55_400,
        speed: 1,
        media: null,
        from: { clientId: 'android-peer-1', nickname: '对象手机', mode: 'watching', buffering: false },
      });
      await new Promise((res) => setTimeout(res, 30));
      expect(ctrls.some((c) => c.action === 'pause' && c.paused && Math.abs(c.pos - 55.4) < 0.1)).toBe(true);

      // 电脑端切集 → 发送带 playing: true 的 media_change 与 play 给手机端
      svc.notifyLocalMedia({
        kind: 'quark-share',
        title: '凡人修仙传',
        shareId: 'PcShare88',
        passcode: '',
        episodeIndex: 1,
        episodeFid: 'fid-ep2',
      }, { positionSec: 12, paused: false, speed: 1 });
      await new Promise((res) => setTimeout(res, 20));
      expect(sent.some((m) => m['type'] === 'media_change' && m['playing'] === true)).toBe(true);
      expect(sent.some((m) => m['type'] === 'play' && Number(m['positionMs']) >= 12_000)).toBe(true);

      // 电脑端退出播放 → 发送 presence: idle
      svc.notifyPlaybackStopped();
      expect(sent.some((m) => m['type'] === 'presence' && m['mode'] === 'idle')).toBe(true);

      svc.leave();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
