/**
 * **星幕一起看（Watch Party）共享协议与纯函数**（v4.5.0）。
 *
 * 支持情侣/好友异地同步观影与看电视：
 *  - 夸克分享剧集（含 `001-176` 子文件夹与精确集数）/ 央视卫视直播 / 本地片同步控制；
 *  - 6 位可读分享码连接 + 永久固定房号记忆，下次打开一键重回专属房间，无需重复复制；
 *  - NTP 风格时钟偏移补偿 + 双向共控（可选「仅房主可操控」）。
 */

/** 公开源码与公开发行版不内置私人中继地址与密钥；支持在弹窗内填写自建服务器，或粘贴对方发来的完整邀请口令自动带入 */
export const DEFAULT_WATCH_PARTY_SERVER = '';
export const DEFAULT_WATCH_PARTY_TOKEN = '';

export type WatchPartyMedia =
  | {
      readonly kind: 'quark-share';
      readonly title: string;
      readonly shareId: string;
      readonly passcode: string;
      readonly pdirFid?: string;
      readonly crumbs?: readonly { readonly fid: string; readonly name: string }[];
      readonly episodeIndex: number;
      readonly episodeFid?: string;
      readonly episodeName?: string;
    }
  | {
      readonly kind: 'live';
      readonly title: string;
      readonly channelId: string;
    }
  | {
      readonly kind: 'local';
      readonly title: string;
    };

export interface WatchPartyPlayback {
  readonly paused: boolean;
  readonly positionSec: number;
  readonly speed: number;
  readonly serverTime: number;
  readonly updatedBy: string;
}

export interface WatchPartyMember {
  readonly id: string;
  readonly nick: string;
  readonly isHost: boolean;
}

export interface WatchPartySavedRoom {
  readonly code: string;
  readonly label: string;
  readonly serverUrl?: string;
  readonly serverToken?: string;
  readonly lastUsedAt: number;
  readonly pinned?: boolean;
}

export interface WatchPartyConfig {
  readonly serverUrl: string;
  readonly serverToken: string;
  readonly nick: string;
  readonly lastRoomCode: string;
  readonly autoReconnect: boolean;
  readonly savedRooms: readonly WatchPartySavedRoom[];
}

export type WatchPartyStatus = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

export interface WatchPartyState {
  readonly status: WatchPartyStatus;
  readonly error: string;
  readonly serverUrl: string;
  readonly serverToken: string;
  readonly nick: string;
  readonly clientId: string;
  readonly roomCode: string;
  readonly isHost: boolean;
  readonly hostOnly: boolean;
  readonly members: readonly WatchPartyMember[];
  readonly media: WatchPartyMedia | null;
  readonly playback: WatchPartyPlayback | null;
  readonly rttMs: number;
  readonly clockOffsetMs: number;
  readonly lastRoomCode: string;
  readonly autoReconnect: boolean;
  readonly savedRooms: readonly WatchPartySavedRoom[];
}

export interface WatchPartyRemoteEvent {
  readonly kind: 'sync-media' | 'sync-control' | 'member-join' | 'member-leave' | 'chat' | 'info' | 'error';
  readonly actorNick: string;
  readonly message: string;
  readonly media?: WatchPartyMedia;
  readonly playback?: WatchPartyPlayback;
  readonly action?: 'media' | 'play' | 'pause' | 'seek' | 'speed' | 'heartbeat';
  readonly serverTime?: number;
}

export interface WatchPartyJoinRequest {
  readonly code?: string;
  readonly nick?: string;
  readonly serverUrl?: string;
  readonly serverToken?: string;
  readonly create?: boolean;
  readonly label?: string;
}

export const INITIAL_WATCH_PARTY_STATE: WatchPartyState = {
  status: 'disconnected',
  error: '',
  serverUrl: DEFAULT_WATCH_PARTY_SERVER,
  serverToken: DEFAULT_WATCH_PARTY_TOKEN,
  nick: '',
  clientId: '',
  roomCode: '',
  isHost: false,
  hostOnly: false,
  members: [],
  media: null,
  playback: null,
  rttMs: 0,
  clockOffsetMs: 0,
  lastRoomCode: '',
  autoReconnect: false,
  savedRooms: [],
};

/** 清洗房间分享码：只保留大写字母与数字，4~12 位 */
export function normalizeRoomCode(raw: string): string {
  return String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
}

/**
 * 解析分享码/口令文本：
 *  - `K7M3P9`
 *  - `星幕一起看 #K7M3P9`
 *  - `房间码：K7M3P9`
 *  - `星幕一起看 #K7M3P9 @ws://host:18920`
 *  - `星幕一起看 #K7M3P9 @ws://host:18920?token=SECRET`
 */
export function parseWatchPartyInvite(
  raw: string,
): { readonly code: string; readonly serverUrl?: string; readonly serverToken?: string } | null {
  const txt = String(raw || '').trim();
  if (!txt) return null;
  let serverUrl: string | undefined;
  let serverToken: string | undefined;
  const srvM = /@(wss?:\/\/[^\s"'<>]+)/i.exec(txt);
  if (srvM?.[1]) {
    const rawSrv = srvM[1].trim();
    try {
      const u = new URL(rawSrv);
      const tok = u.searchParams.get('token')?.trim();
      if (tok) serverToken = tok;
      u.search = '';
      u.hash = '';
      serverUrl = u.toString().replace(/\/+$/, '');
    } catch {
      serverUrl = rawSrv.replace(/\/+$/, '');
    }
  }
  const stripped = txt.replace(/@wss?:\/\/[^\s"'<>]+/gi, ' ').trim();
  const extra = {
    ...(serverUrl ? { serverUrl } : {}),
    ...(serverToken ? { serverToken } : {}),
  };

  const hashM = /#([A-Za-z0-9]{4,12})/.exec(stripped);
  if (hashM?.[1]) return { code: normalizeRoomCode(hashM[1]), ...extra };

  const labeledM = /(?:房间码|分享码|口令|room)\s*[:：=]?\s*([A-Za-z0-9]{4,12})/i.exec(stripped);
  if (labeledM?.[1]) return { code: normalizeRoomCode(labeledM[1]), ...extra };

  const bare = normalizeRoomCode(stripped);
  if (bare.length >= 4 && bare.length <= 12 && /^[A-Za-z0-9\s-]+$/.test(stripped)) {
    return { code: bare, ...extra };
  }
  return null;
}

/** 生成一键分享口令（自建私有服务器时自动携带地址与访问密钥，对方粘贴一次即永久记住） */
export function formatWatchPartyInvite(code: string, serverUrl?: string, serverToken?: string): string {
  const clean = normalizeRoomCode(code);
  const srv = String(serverUrl || '').trim().replace(/\/+$/, '');
  const tok = String(serverToken || '').trim();
  if (srv) {
    return tok
      ? `星幕一起看 #${clean} @${srv}?token=${encodeURIComponent(tok)}`
      : `星幕一起看 #${clean} @${srv}`;
  }
  return `星幕一起看 #${clean}`;
}

/** 结合服务器时间戳与时钟偏移，推算此刻应处的精确播放位置（秒） */
export function predictPlaybackPosition(
  pb: WatchPartyPlayback,
  nowMs: number,
  clockOffsetMs: number,
): number {
  const base = Math.max(0, Number(pb.positionSec) || 0);
  if (pb.paused) return base;
  const serverNowEst = nowMs + (Number(clockOffsetMs) || 0);
  const elapsedSec = Math.max(0, Math.min(30, (serverNowEst - pb.serverTime) / 1000));
  const speed = Math.max(0.25, Math.min(4, Number(pb.speed) || 1));
  return base + elapsedSec * speed;
}

/** 比较两份媒体描述是否指向同一集/同一频道（避免重复重新加载） */
export function isSameWatchPartyMedia(a: WatchPartyMedia | null, b: WatchPartyMedia | null): boolean {
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === 'live' && b.kind === 'live') return a.channelId === b.channelId;
  if (a.kind === 'local' && b.kind === 'local') return a.title === b.title;
  if (a.kind === 'quark-share' && b.kind === 'quark-share') {
    return a.shareId === b.shareId
      && (a.pdirFid || '0') === (b.pdirFid || '0')
      && (a.episodeFid && b.episodeFid ? a.episodeFid === b.episodeFid : a.episodeIndex === b.episodeIndex);
  }
  return false;
}
