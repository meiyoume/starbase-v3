/**
 * **星幕一起看（Watch Party）跨端共享协议与纯函数**（v4.6.2）。
 *
 * 原生双协议互通：
 *  1. **`starbase-sync`（安卓手机版 ↔ 电脑桌面版互通协议）**：
 *     支持 `STARBASE-SYNC://<base64url>` 专属加密口令（含 `{u,t,r,n}`）与 `wss://` 中继，
 *     手机和电脑粘贴同一条口令即入同一专属房间，夸克剧集与央视/卫视直播实时双向同步；
 *  2. **`legacy`（电脑版独立轻量中继协议）**：兼容 `星幕一起看 #XXXXXX @ws://...`。
 */

/** 公开源码与公开发行版不内置私人中继地址与密钥；支持自建服务器或粘贴对方邀请口令自动带入 */
export const DEFAULT_WATCH_PARTY_SERVER = '';
export const DEFAULT_WATCH_PARTY_TOKEN = '';

export type WatchPartyProtocol = 'legacy' | 'starbase-sync';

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
      /** v4.6.14：由「我的网盘」自动建临时分享时附带的原文件 fid，同账号收端可直接零转存秒开 */
      readonly driveFid?: string;
      /** v4.6.14：原文件所在网盘目录 fid（同账号拉同目录选集用） */
      readonly drivePdirFid?: string;
      /** v4.6.14：发端夸克账号不可逆 12 位短哈希，用于判定是否同账号（不含任何隐私明文） */
      readonly ownerTag?: string;
    }
  | {
      /** v4.6.14：发端播放「我的网盘」且无法创建分享（如版权受限）时的同账号降级通道 */
      readonly kind: 'quark-drive';
      readonly title: string;
      readonly driveFid: string;
      readonly drivePdirFid?: string;
      readonly episodeIndex: number;
      readonly episodeName?: string;
      readonly ownerTag?: string;
      readonly shareError?: string;
    }
  | {
      readonly kind: 'live';
      readonly title: string;
      readonly channelId: string;
    }
  | {
      readonly kind: 'local';
      readonly title: string;
      /** 跨端不可直接拉起的片源（如安卓 cms_vod 站源），不进入点播屏障亦不误判本地同片 */
      readonly unresolvable?: boolean;
    };

export interface WatchPartyPlayback {
  readonly paused: boolean;
  readonly positionSec: number;
  readonly speed: number;
  readonly serverTime: number;
  readonly updatedBy: string;
  /** 发起本次状态变更的成员 clientId（同昵称多设备时用于准确区分自己与对方） */
  readonly updatedById?: string;
  readonly startAtServerTime?: number;
}

export interface WatchPartyBarrier {
  readonly id: string;
  readonly ready: number;
  readonly total: number;
  readonly selfReady: boolean;
  readonly timeoutAt: number;
}

export interface WatchPartyMember {
  readonly id: string;
  readonly nick: string;
  readonly isHost: boolean;
  readonly mode?: 'watching' | 'idle';
  readonly buffering?: boolean;
}

export interface WatchPartySavedRoom {
  readonly code: string;
  readonly label: string;
  readonly serverUrl?: string;
  readonly serverToken?: string;
  readonly protocol?: WatchPartyProtocol;
  readonly lastUsedAt: number;
  readonly pinned?: boolean;
}

export interface WatchPartyConfig {
  readonly serverUrl: string;
  readonly serverToken: string;
  readonly protocol: WatchPartyProtocol;
  readonly stableClientId: string;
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
  readonly protocol: WatchPartyProtocol;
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
  readonly barrier: WatchPartyBarrier | null;
  readonly lateJoining: boolean;
  readonly awaitingBarrierMedia?: boolean;
}

export interface WatchPartyRemoteEvent {
  readonly kind: 'sync-media' | 'sync-control' | 'member-join' | 'member-leave' | 'chat' | 'info' | 'error';
  readonly actorNick: string;
  readonly message: string;
  readonly media?: WatchPartyMedia;
  readonly playback?: WatchPartyPlayback;
  readonly action?: 'media' | 'play' | 'pause' | 'seek' | 'speed' | 'heartbeat';
  readonly serverTime?: number;
  readonly lateJoining?: boolean;
}

export interface WatchPartyJoinRequest {
  readonly code?: string;
  readonly nick?: string;
  readonly serverUrl?: string;
  readonly serverToken?: string;
  readonly protocol?: WatchPartyProtocol;
  readonly create?: boolean;
  readonly label?: string;
}

export interface StarbaseSyncInvite {
  readonly serverUrl: string;
  readonly secret: string;
  readonly roomId: string;
  readonly inviterName: string;
}

export const INITIAL_WATCH_PARTY_STATE: WatchPartyState = {
  status: 'disconnected',
  error: '',
  serverUrl: DEFAULT_WATCH_PARTY_SERVER,
  serverToken: DEFAULT_WATCH_PARTY_TOKEN,
  protocol: 'starbase-sync',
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
  barrier: null,
  lateJoining: false,
};

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const STARBASE_SYNC_HEADER = '【星幕一起看】复制整段打开星幕即可一键绑定：\n';
const STARBASE_SYNC_SCHEME = 'STARBASE-SYNC://';

function utf8ToBytes(str: string): Uint8Array {
  return new TextEncoder().encode(str);
}

function bytesToUtf8(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

function base64UrlEncodeBytes(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const has1 = i + 1 < bytes.length;
    const has2 = i + 2 < bytes.length;
    const b1 = has1 ? bytes[i + 1]! : 0;
    const b2 = has2 ? bytes[i + 2]! : 0;
    out += B64_ALPHABET[b0 >> 2]!;
    out += B64_ALPHABET[((b0 & 0x03) << 4) | (b1 >> 4)]!;
    if (has1) out += B64_ALPHABET[((b1 & 0x0f) << 2) | (b2 >> 6)]!;
    if (has2) out += B64_ALPHABET[b2 & 0x3f]!;
  }
  return out;
}

function base64UrlDecodeBytes(text: string): Uint8Array | null {
  const clean = text.replace(/=+$/, '');
  if (!clean) return new Uint8Array(0);
  const out: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < clean.length; i++) {
    const v = B64_ALPHABET.indexOf(clean[i]!);
    if (v < 0) return null;
    buffer = (buffer << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >> bits) & 0xff);
      buffer &= (1 << bits) - 1;
    }
  }
  return new Uint8Array(out);
}

/** 根据服务器 URL 自动识别协议（支持安卓版 `wss://.../sync`、局域网 `ws://IP:8787` 与电脑版旧中继） */
export function detectWatchPartyProtocol(serverUrl: string, explicit?: WatchPartyProtocol): WatchPartyProtocol {
  if (explicit === 'starbase-sync' || explicit === 'legacy') return explicit;
  const raw = String(serverUrl || '').trim();
  if (!raw) return 'starbase-sync';
  try {
    const u = new URL(raw);
    const p = u.pathname.toLowerCase();
    const h = u.hostname.toLowerCase();
    const port = u.port;
    if (p.endsWith('/ws') || port === '18920') return 'legacy';
    if (p.includes('/sync') || h.startsWith('sync.') || port === '8787' || port === '8448' || u.protocol === 'wss:') {
      return 'starbase-sync';
    }
  } catch { /* */ }
  return 'legacy';
}

/** 清洗房间分享码（旧协议：4~12 位大写字母数字） */
export function normalizeRoomCode(raw: string): string {
  return String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
}

/** 按协议清洗房间号：`starbase-sync` 保留区分大小写的 8~32 位 `[A-Za-z0-9_-]`，与安卓端字节级一致 */
export function normalizeRoomCodeFor(raw: string, protocol: WatchPartyProtocol): string {
  if (protocol === 'starbase-sync') {
    return String(raw || '').trim().replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32);
  }
  return normalizeRoomCode(raw);
}

/** 生成 16 位跨端安全房间号（兼容安卓 `SyncInviteCodec.generateRoomId` 正则 `^[A-Za-z0-9_-]{8,32}$`） */
export function generateStarbaseRoomId(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < 16; i++) {
    out += chars[Math.floor(Math.random() * chars.length)]!;
  }
  return out;
}

/** 编码安卓/电脑互通的 `STARBASE-SYNC://` 专属口令 */
export function encodeStarbaseSyncInvite(invite: StarbaseSyncInvite): string {
  const json = JSON.stringify({
    u: invite.serverUrl.trim(),
    t: invite.secret,
    r: invite.roomId.trim(),
    n: invite.inviterName.trim() || '影友',
  });
  return `${STARBASE_SYNC_HEADER}${STARBASE_SYNC_SCHEME}${base64UrlEncodeBytes(utf8ToBytes(json))}`;
}

/** 解码安卓/电脑互通的 `STARBASE-SYNC://` 专属口令（支持从微信/QQ 杂字中提取） */
export function decodeStarbaseSyncInvite(raw: string): StarbaseSyncInvite | null {
  const m = /STARBASE-SYNC:\/\/([A-Za-z0-9_-]+)/.exec(String(raw || ''));
  if (!m?.[1]) return null;
  const bytes = base64UrlDecodeBytes(m[1]);
  if (!bytes || bytes.length === 0) return null;
  try {
    const obj = JSON.parse(bytesToUtf8(bytes)) as Record<string, unknown>;
    const serverUrl = String(obj['u'] || '').trim();
    const secret = String(obj['t'] ?? '');
    const roomId = String(obj['r'] || '').trim();
    const inviterName = String(obj['n'] || '').trim();
    if (!/^wss?:\/\/\S+$/i.test(serverUrl)) return null;
    if (!/^[A-Za-z0-9_-]{8,32}$/.test(roomId)) return null;
    return { serverUrl, secret, roomId, inviterName };
  } catch {
    return null;
  }
}

export interface ParsedWatchPartyInvite {
  readonly code: string;
  readonly serverUrl?: string;
  readonly serverToken?: string;
  readonly protocol?: WatchPartyProtocol;
  readonly inviterName?: string;
}

/**
 * 解析分享码/口令文本（同时兼容手机安卓版 `STARBASE-SYNC://...` 与电脑版短码口令）：
 *  - `【星幕一起看】...\nSTARBASE-SYNC://<base64url>`
 *  - `K7M3P9`
 *  - `星幕一起看 #K7M3P9`
 *  - `星幕一起看 #K7M3P9 @ws://host:18920?token=SECRET`
 */
export function parseWatchPartyInvite(raw: string): ParsedWatchPartyInvite | null {
  const txt = String(raw || '').trim();
  if (!txt) return null;

  const sb = decodeStarbaseSyncInvite(txt);
  if (sb) {
    return {
      code: sb.roomId,
      serverUrl: sb.serverUrl,
      serverToken: sb.secret,
      protocol: 'starbase-sync',
      ...(sb.inviterName ? { inviterName: sb.inviterName } : {}),
    };
  }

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

/** 生成一键分享口令（`starbase-sync` 输出手机/电脑通用 `STARBASE-SYNC://` 口令；旧协议输出短码口令） */
export function formatWatchPartyInvite(
  code: string,
  serverUrl?: string,
  serverToken?: string,
  protocol?: WatchPartyProtocol,
  inviterName?: string,
): string {
  const srv = String(serverUrl || '').trim().replace(/\/+$/, '');
  const tok = String(serverToken || '').trim();
  const proto = protocol ?? (srv ? detectWatchPartyProtocol(srv) : 'legacy');
  if (proto === 'starbase-sync' && srv) {
    const roomId = normalizeRoomCodeFor(code, 'starbase-sync');
    if (roomId.length >= 8) {
      return encodeStarbaseSyncInvite({
        serverUrl: srv,
        secret: tok,
        roomId,
        inviterName: String(inviterName || '').trim() || '电脑端',
      });
    }
  }
  const clean = normalizeRoomCode(code);
  if (srv) {
    return tok
      ? `星幕一起看 #${clean} @${srv}?token=${encodeURIComponent(tok)}`
      : `星幕一起看 #${clean} @${srv}`;
  }
  return `星幕一起看 #${clean}`;
}

/** 将电脑版媒体描述转为安卓 `SyncProtocol` 兼容的 JSON 媒体对象 */
export function toStarbaseSyncMedia(media: WatchPartyMedia): Record<string, unknown> | null {
  if (media.kind === 'quark-share') {
    return {
      kind: 'quark_share',
      shareUrl: `https://pan.quark.cn/s/${media.shareId}`,
      passcode: media.passcode || '',
      title: media.title,
      episodeName: media.episodeName || '',
      sourceShareFid: media.episodeFid || '',
      episodeIndex: Math.max(0, Number(media.episodeIndex) || 0),
      ...(media.pdirFid ? { pdirFid: media.pdirFid } : {}),
      ...(media.driveFid ? { driveFid: media.driveFid } : {}),
      ...(media.drivePdirFid ? { drivePdirFid: media.drivePdirFid } : {}),
      ...(media.ownerTag ? { ownerTag: media.ownerTag } : {}),
    };
  }
  if (media.kind === 'quark-drive') {
    if (!media.driveFid) return null;
    return {
      kind: 'quark_drive',
      driveFid: media.driveFid,
      ...(media.drivePdirFid ? { drivePdirFid: media.drivePdirFid } : {}),
      title: media.title,
      episodeName: media.episodeName || '',
      episodeIndex: Math.max(0, Number(media.episodeIndex) || 0),
      ...(media.ownerTag ? { ownerTag: media.ownerTag } : {}),
      ...(media.shareError ? { shareError: media.shareError } : {}),
    };
  }
  if (media.kind === 'live') {
    return {
      kind: 'live_channel',
      channelId: media.channelId,
      channelName: media.title,
    };
  }
  return null;
}

/** 将安卓 `SyncProtocol` 下行 JSON 媒体对象转为电脑版 `WatchPartyMedia` */
export function fromStarbaseSyncMedia(raw: unknown): WatchPartyMedia | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const kind = String(o['kind'] || '');
  if (kind === 'quark_share') {
    const url = String(o['shareUrl'] || '').trim();
    const m = /pan\.quark\.cn\/s\/([A-Za-z0-9]+)/i.exec(url);
    const shareId = m?.[1] || String(o['shareId'] || '').trim();
    if (!shareId) return null;
    const epFid = String(o['sourceShareFid'] || o['episodeFid'] || '').trim();
    const epName = String(o['episodeName'] || '').trim();
    const pdirFid = String(o['pdirFid'] || '').trim();
    const driveFid = String(o['driveFid'] || '').trim();
    const drivePdirFid = String(o['drivePdirFid'] || '').trim();
    const ownerTag = String(o['ownerTag'] || '').trim();
    return {
      kind: 'quark-share',
      title: String(o['title'] || epName || '夸克剧集').trim(),
      shareId,
      passcode: String(o['passcode'] || '').trim(),
      episodeIndex: Math.max(0, Number(o['episodeIndex']) || 0),
      ...(pdirFid ? { pdirFid } : {}),
      ...(epFid ? { episodeFid: epFid } : {}),
      ...(epName ? { episodeName: epName } : {}),
      ...(driveFid ? { driveFid } : {}),
      ...(drivePdirFid ? { drivePdirFid } : {}),
      ...(ownerTag ? { ownerTag } : {}),
    };
  }
  if (kind === 'quark_drive') {
    const driveFid = String(o['driveFid'] || '').trim();
    if (!driveFid) return null;
    const drivePdirFid = String(o['drivePdirFid'] || '').trim();
    const epName = String(o['episodeName'] || '').trim();
    const ownerTag = String(o['ownerTag'] || '').trim();
    const shareError = String(o['shareError'] || '').trim();
    return {
      kind: 'quark-drive',
      title: String(o['title'] || epName || '夸克网盘视频').trim(),
      driveFid,
      ...(drivePdirFid ? { drivePdirFid } : {}),
      episodeIndex: Math.max(0, Number(o['episodeIndex']) || 0),
      ...(epName ? { episodeName: epName } : {}),
      ...(ownerTag ? { ownerTag } : {}),
      ...(shareError ? { shareError } : {}),
    };
  }
  if (kind === 'live_channel') {
    const channelId = String(o['channelId'] || '').trim();
    const title = String(o['channelName'] || o['title'] || channelId).trim();
    if (!channelId && !title) return null;
    return { kind: 'live', channelId: channelId || title, title };
  }
  if (kind === 'cms_vod') {
    return { kind: 'local', title: String(o['title'] || '手机站源视频').trim(), unresolvable: true };
  }
  return null;
}

/** 规范化直播台名/ID 以便电脑与安卓跨端精确匹配同一电视台（如 `cctv:cctv5plus` ↔ `CCTV-5+ 体育赛事`、`cctv:cctvjilu` ↔ `CCTV-9 纪录`） */
export function normalizeLiveChannelKey(raw: string): string {
  const cleanedRaw = String(raw || '').replace(/^.*\u0000/, '').trim();
  const s = cleanedRaw.toLowerCase();
  if (!s) return '';
  /* 央视官网非数字 slug 与别名先归一，避免 `cctv5plus` 被误截成 `cctv5`、`cctvjilu`/`cctvchild`/`cctv4k` 跨端失配 */
  if (/cctv[\s\-:_]*(?:5plus|5\+)/i.test(s)) return 'cctv5+';
  if (/cctv[\s\-:_]*jilu/i.test(s) || /cctv[\s\-:_]*9(?!\d|\+)/i.test(s)) return 'cctv9';
  if (/cctv[\s\-:_]*child/i.test(s) || /cctv[\s\-:_]*14(?!\d|\+)/i.test(s)) return 'cctv14';
  if (/cctv[\s\-:_]*16(?!\d|\+)/i.test(s) || /奥林匹克/.test(s) || /^cctv:cctv4k$/.test(s)) return 'cctv16';
  const cctvM = /cctv[\s\-:_]*(\d+\+?|4k|8k)/i.exec(s);
  if (cctvM?.[1]) return `cctv${cctvM[1].toLowerCase()}`;
  return s
    .replace(/^cctv:/, '')
    .replace(/[\s\-_·•()（）\[\]【】]/g, '')
    .replace(/(?:超高清|全高清|高清|超清|标清|蓝光|1080p?|720p?|4k|8k|fhd|uhd|hd|频道|直播)+$/i, '');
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
  const elapsedSec = Math.max(0, Math.min(21600, (serverNowEst - pb.serverTime) / 1000));
  const speed = Math.max(0.25, Math.min(4, Number(pb.speed) || 1));
  return base + elapsedSec * speed;
}

/** 规范化剧集文件名：去扩展名/方括号标签/空白和标点后小写，用于跨端同一集兜底匹配 */
export function normalizeEpisodeFileName(raw: string): string {
  const base = String(raw || '').trim().replace(/\.[A-Za-z0-9]{1,5}$/, '').toLowerCase();
  if (!base) return '';
  const stripped = base.replace(/\[[^\]]*\]|\([^)]*\)|【[^】]*】/g, ' ');
  const cleaned = stripped.replace(/[\s._\-·]+/g, '');
  return cleaned || base;
}

/** 比较两份媒体描述是否指向同一集/同一频道（避免重复重新加载） */
export function isSameWatchPartyMedia(a: WatchPartyMedia | null, b: WatchPartyMedia | null): boolean {
  if (!a || !b) return false;
  /* v4.6.14：我的网盘原文件与它的自动临时分享共享 driveFid，同账号秒开与分享升级之间视为同一集 */
  const driveA = a.kind === 'quark-drive' ? a.driveFid : (a.kind === 'quark-share' ? (a.driveFid || '') : '');
  const driveB = b.kind === 'quark-drive' ? b.driveFid : (b.kind === 'quark-share' ? (b.driveFid || '') : '');
  if (driveA && driveB) return driveA === driveB;
  if (a.kind !== b.kind) return false;
  if (a.kind === 'live' && b.kind === 'live') {
    if (a.channelId === b.channelId) return true;
    const ka = normalizeLiveChannelKey(a.title || a.channelId);
    const kb = normalizeLiveChannelKey(b.title || b.channelId);
    if (ka && kb && ka === kb) return true;
    const kia = normalizeLiveChannelKey(a.channelId);
    const kib = normalizeLiveChannelKey(b.channelId);
    return Boolean(
      (kia && kb && kia === kb)
      || (ka && kib && ka === kib)
      || (kia && kib && kia === kib),
    );
  }
  if (a.kind === 'local' && b.kind === 'local') return a.title === b.title;
  if (a.kind === 'quark-drive' && b.kind === 'quark-drive') {
    return a.driveFid === b.driveFid;
  }
  if (a.kind === 'quark-share' && b.kind === 'quark-share') {
    if (a.shareId !== b.shareId) return false;
    /* fid 全局唯一，命中即可，不受目录字段缺失影响 */
    if (a.episodeFid && b.episodeFid) return a.episodeFid === b.episodeFid;
    /*
      v4.6.8：目录不同的两集**绝不是同一集**。
      多目录合集里同名文件很常见（`第1集.mkv` 每一季都有一个），旧写法只比文件名，
      把「Season 1 第 1 集」和「Season 2 第 1 集」判成同一集 ——
      于是「已在看同一集」的检查提前命中，远端切集被当成回声直接跳过，对端永远拉不起来。
      只有两边都带了目录才算得出「不同」；旧端不带目录时保持按文件名比。
    */
    const dirA = a.pdirFid && a.pdirFid !== '0' ? a.pdirFid : '';
    const dirB = b.pdirFid && b.pdirFid !== '0' ? b.pdirFid : '';
    if (dirA && dirB && dirA !== dirB) return false;
    const nameA = normalizeEpisodeFileName(a.episodeName || '');
    const nameB = normalizeEpisodeFileName(b.episodeName || '');
    if (nameA && nameB) return nameA === nameB;
    return dirA === dirB && a.episodeIndex === b.episodeIndex;
  }
  return false;
}
