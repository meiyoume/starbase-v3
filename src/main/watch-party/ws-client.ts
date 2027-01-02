/**
 * **零依赖 Node RFC 6455 WebSocket 客户端**（v4.5.0）。
 *
 * 原因：Electron 33 内置 Node v20.18.3 默认未开启 `globalThis.WebSocket`，
 * 且项目坚持零冗余运行时依赖（`dependencies` 仅有 `koffi`）。
 * 本模块仅用 Node 标准库 `http`/`https`/`crypto` 实现完整 RFC 6455 客户端，
 * 支持 `ws://` 与 `wss://`、客户端掩码、分片重组、心跳 Pong 与优雅关闭。
 */
import { createHash, randomBytes } from 'node:crypto';
import * as http from 'node:http';
import * as https from 'node:https';
import * as tls from 'node:tls';
import type { Duplex } from 'node:stream';
import { LOOPBACK_HOSTS } from '../../shared/constants';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME_BYTES = 2 * 1024 * 1024;

interface ProxyEndpoint {
  readonly host: string;
  readonly port: number;
}

function isLoopbackHost(host: string): boolean {
  const clean = host.replace(/^\[|\]$/g, '').toLowerCase();
  return LOOPBACK_HOSTS.includes(clean);
}

function parseProxyPacResult(pac: string): ProxyEndpoint | null {
  for (const part of String(pac || '').split(';')) {
    const trimmed = part.trim();
    const m = /^(?:PROXY|HTTPS?)\s+([^:\s]+):(\d+)$/i.exec(trimmed);
    if (m?.[1] && m[2]) {
      const port = Number(m[2]);
      if (port > 0 && port <= 65535) return { host: m[1], port };
    }
  }
  return null;
}

function parseEnvProxy(raw: string | undefined): ProxyEndpoint | null {
  const txt = String(raw || '').trim();
  if (!txt) return null;
  try {
    const u = new URL(/^[a-z]+:\/\//i.test(txt) ? txt : `http://${txt}`);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
    if (!u.hostname || !Number.isFinite(port) || port <= 0) return null;
    return { host: u.hostname, port };
  } catch {
    return null;
  }
}

/**
 * **代理解析结果缓存**（v4.6.7）。
 *
 * `session.resolveProxy()` 在 Electron 里是**跨进程同步调用**（走 PAC 脚本求值），
 * 单次实测 40–180ms；而 WS 每次重连、每个房间都要解析一次。
 *
 * 真机账单：代理关着时（`resolveProxy` 返回 `DIRECT`）每次重连仍要付这 ~100ms，
 * 一键加入的"感知延迟"里它占了一截。这里按 host 缓存 60s：
 *  · 命中直接返回，零 IPC；
 *  · 失败/超时也缓存（null），避免反复踩同一个慢 PAC。
 */
const PROXY_CACHE_TTL_MS = 60_000;
const proxyCache = new Map<string, { at: number; endpoint: ProxyEndpoint | null }>();

/** v5.0.6：重连或建连出错时清理代理缓存，防止代理软件重启/切端口后 60s 内反复撞死 */
export function clearProxyCache(): void {
  proxyCache.clear();
}

async function resolveHttpProxy(wsUrl: URL): Promise<ProxyEndpoint | null> {
  if (isLoopbackHost(wsUrl.hostname)) return null;
  const cacheKey = `${wsUrl.protocol}//${wsUrl.host}`;
  const hit = proxyCache.get(cacheKey);
  if (hit && Date.now() - hit.at < PROXY_CACHE_TTL_MS) return hit.endpoint;

  const httpUrl = `${wsUrl.protocol === 'wss:' ? 'https:' : 'http:'}//${wsUrl.host}${wsUrl.pathname || '/'}`;
  if (process.versions['electron']) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const electron = require('electron') as {
        session?: { defaultSession?: { resolveProxy?: (u: string) => Promise<string> } };
      };
      const rp = electron.session?.defaultSession?.resolveProxy;
      if (rp) {
        /*
          超时兜底：PAC 脚本本身可能挂住（实测代理软件退出后残留 PAC 会卡 3s+）。
          500ms 内没回就按"无代理"处理并立刻尝试直连，绝不把重连拖死。
        */
        const pac = await Promise.race([
          rp.call(electron.session!.defaultSession, httpUrl).catch(() => ''),
          new Promise<string>((resolve) => { const t = setTimeout(() => resolve(''), 500); t.unref?.(); }),
        ]);
        const parsed = pac ? parseProxyPacResult(pac) : null;
        proxyCache.set(cacheKey, { at: Date.now(), endpoint: parsed });
        if (parsed) return parsed;
        /* PAC 明确给 DIRECT / 空 → 不用再看环境变量 */
        if (pac) return null;
      }
    } catch { /* fallback to env/direct */ }
  }
  const envRaw = wsUrl.protocol === 'wss:'
    ? (process.env['HTTPS_PROXY'] || process.env['https_proxy'] || process.env['HTTP_PROXY'] || process.env['http_proxy'])
    : (process.env['HTTP_PROXY'] || process.env['http_proxy'] || process.env['HTTPS_PROXY'] || process.env['https_proxy']);
  const fromEnv = parseEnvProxy(envRaw);
  proxyCache.set(cacheKey, { at: Date.now(), endpoint: fromEnv });
  return fromEnv;
}

export interface WsEvent {
  readonly data?: unknown;
  readonly code?: number;
  readonly reason?: string;
}

export interface WsLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open' | 'message' | 'error' | 'close' | 'activity', listener: (ev: WsEvent) => void): void;
}

export type WsCtor = new (url: string) => WsLike;

function buildMaskedFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let headerLen = 2 + 4;
  if (len >= 126 && len < 65536) headerLen += 2;
  else if (len >= 65536) headerLen += 8;

  const out = Buffer.allocUnsafe(headerLen + len);
  out[0] = 0x80 | (opcode & 0x0f);
  let off = 2;
  if (len < 126) {
    out[1] = 0x80 | len;
  } else if (len < 65536) {
    out[1] = 0x80 | 126;
    out.writeUInt16BE(len, 2);
    off = 4;
  } else {
    out[1] = 0x80 | 127;
    out.writeBigUInt64BE(BigInt(len), 2);
    off = 10;
  }
  const mask = randomBytes(4);
  mask.copy(out, off);
  off += 4;
  for (let i = 0; i < len; i++) {
    out[off + i] = payload[i]! ^ mask[i & 3]!;
  }
  return out;
}

export class NodeWebSocket implements WsLike {
  readyState = 0; // 0 CONNECTING, 1 OPEN, 2 CLOSING, 3 CLOSED

  private readonly listeners: Record<string, Array<(ev: WsEvent) => void>> = {
    open: [],
    message: [],
    error: [],
    close: [],
    activity: [],
  };
  private req: http.ClientRequest | null = null;
  private socket: Duplex | null = null;
  private rxBuf: Buffer = Buffer.alloc(0);
  private fragOpcode = 0;
  private fragChunks: Buffer[] = [];
  private closedEmitted = false;
  private errorEmitted = false;
  private abortedBeforeOpen = false;

  constructor(rawUrl: string) {
    const u = new URL(rawUrl);
    if (u.protocol !== 'ws:' && u.protocol !== 'wss:') {
      throw new Error(`Unsupported WebSocket protocol: ${u.protocol}`);
    }
    const secure = u.protocol === 'wss:';
    const key = randomBytes(16).toString('base64');
    const expectedAccept = createHash('sha1').update(key + WS_GUID).digest('base64');
    const path = `${u.pathname || '/'}${u.search || ''}`;
    const hostname = u.hostname.replace(/^\[|\]$/g, '');
    const port = u.port ? Number(u.port) : (secure ? 443 : 80);

    if (isLoopbackHost(hostname)) {
      this.connectDirect(hostname, port, path, secure, key, expectedAccept);
    } else {
      void resolveHttpProxy(u).then((proxy) => {
        if (this.abortedBeforeOpen || this.readyState !== 0) return;
        if (proxy) {
          this.connectViaHttpProxy(proxy, hostname, port, u.host, path, secure, key, expectedAccept);
        } else {
          this.connectDirect(hostname, port, path, secure, key, expectedAccept);
        }
      }).catch(() => {
        if (!this.abortedBeforeOpen && this.readyState === 0) {
          this.connectDirect(hostname, port, path, secure, key, expectedAccept);
        }
      });
    }
  }

  private attachUpgradedSocket(socket: Duplex, head: Buffer): void {
    if (this.abortedBeforeOpen || this.readyState !== 0) {
      try { socket.destroy(); } catch { /* */ }
      return;
    }
    this.socket = socket;
    const tcp = socket as unknown as {
      setNoDelay?: (v: boolean) => void;
      setTimeout?: (ms: number) => void;
      setKeepAlive?: (enable: boolean, initialDelay?: number) => void;
    };
    /* v5.0.6：清除空闲超时并开启 15s TCP KeepAlive，防止家用路由器/NAT/代理 10~15 分钟静默掐断长连接 */
    try { tcp.setTimeout?.(0); } catch { /* */ }
    try { tcp.setNoDelay?.(true); } catch { /* */ }
    try { tcp.setKeepAlive?.(true, 15_000); } catch { /* */ }
    this.readyState = 1;
    this.emit('open', {});

    socket.on('data', (chunk: Buffer) => this.onData(chunk));
    socket.on('error', () => {
      this.emitError();
      this.emitClose();
    });
    socket.on('close', () => {
      this.emitClose();
    });
    if (head && head.length > 0) {
      this.onData(head);
    }
  }

  private connectDirect(
    hostname: string,
    port: number,
    path: string,
    secure: boolean,
    key: string,
    expectedAccept: string,
  ): void {
    const mod = secure ? https : http;
    const req = mod.request({
      hostname,
      port,
      path,
      method: 'GET',
      agent: false,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13',
      },
    });
    req.on('socket', (s) => {
      try { s.setTimeout(0); } catch { /* */ }
    });
    this.req = req;

    req.on('upgrade', (res, socket, head) => {
      this.req = null;
      const accept = String(res.headers['sec-websocket-accept'] || '').trim();
      if (accept !== expectedAccept) {
        socket.destroy();
        this.emitError();
        this.emitClose();
        return;
      }
      this.attachUpgradedSocket(socket, head);
    });

    req.on('response', (res) => {
      res.resume();
      this.req = null;
      this.emitError();
      this.emitClose();
    });

    req.on('error', () => {
      this.req = null;
      this.emitError();
      this.emitClose();
    });

    req.end();
  }

  /** 支持 Windows 系统代理（如 Clash/v2ray HTTP CONNECT）隧道建连，代理不通时自动回落直连 */
  private connectViaHttpProxy(
    proxy: ProxyEndpoint,
    hostname: string,
    port: number,
    hostHeader: string,
    path: string,
    secure: boolean,
    key: string,
    expectedAccept: string,
  ): void {
    let fellBack = false;
    let proxyReq: http.ClientRequest | null = null;
    const fallbackDirect = (): void => {
      if (fellBack || this.abortedBeforeOpen || this.readyState !== 0) return;
      fellBack = true;
      if (proxyReq) {
        if (this.req === proxyReq) this.req = null;
        try { proxyReq.destroy(); } catch { /* */ }
      }
      clearProxyCache();
      this.connectDirect(hostname, port, path, secure, key, expectedAccept);
    };

    const authority = hostname.includes(':') ? `[${hostname}]:${port}` : `${hostname}:${port}`;
    proxyReq = http.request({
      hostname: proxy.host,
      port: proxy.port,
      method: 'CONNECT',
      path: authority,
      headers: { Host: authority },
    });
    const myProxyReq = proxyReq;
    this.req = myProxyReq;
    /*
      v4.6.7：**代理不可达要快速回落直连**。
      代理软件退出/端口变了时，CONNECT 会一直挂到系统 TCP 超时（默认 30s+），
      期间 WS 永远停在 CONNECTING —— 用户看到"一直在连接"。
      3s 还没建立隧道就走 fallbackDirect（本地直连通常 100ms 内就出结果）。
    */
    const tunnelTimer = setTimeout(() => { fallbackDirect(); }, 3_000);
    tunnelTimer.unref?.();

    proxyReq.on('connect', (res, tunnelSocket, head) => {
      clearTimeout(tunnelTimer);
      if (this.req === myProxyReq) this.req = null;
      if (fellBack || this.abortedBeforeOpen || this.readyState !== 0) {
        try { tunnelSocket.destroy(); } catch { /* */ }
        return;
      }
      if (res.statusCode !== 200) {
        try { tunnelSocket.destroy(); } catch { /* */ }
        fallbackDirect();
        return;
      }

      const stream: Duplex = secure
        ? tls.connect({ socket: tunnelSocket, servername: hostname })
        : tunnelSocket;

      let hdrBuf: Buffer = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
      let handshook = false;

      const onHandshakeError = (): void => {
        if (handshook) return;
        handshook = true;
        try { stream.destroy(); } catch { /* */ }
        this.emitError();
        this.emitClose();
      };

      const onHandshakeData = (chunk: Buffer): void => {
        if (handshook) return;
        hdrBuf = hdrBuf.length === 0 ? chunk : Buffer.concat([hdrBuf, chunk]);
        const sep = hdrBuf.indexOf('\r\n\r\n');
        if (sep < 0) {
          if (hdrBuf.length > 16_384) onHandshakeError();
          return;
        }
        handshook = true;
        stream.removeListener('data', onHandshakeData);
        stream.removeListener('error', onHandshakeError);
        stream.removeListener('close', onHandshakeError);

        const headerText = hdrBuf.subarray(0, sep).toString('latin1');
        const rest = hdrBuf.subarray(sep + 4);
        const lines = headerText.split('\r\n');
        const statusOk = /^HTTP\/1\.[01]\s+101\b/i.test(lines[0] || '');
        let accept = '';
        for (let i = 1; i < lines.length; i++) {
          const idx = lines[i]!.indexOf(':');
          if (idx > 0 && lines[i]!.slice(0, idx).trim().toLowerCase() === 'sec-websocket-accept') {
            accept = lines[i]!.slice(idx + 1).trim();
          }
        }
        if (!statusOk || accept !== expectedAccept) {
          try { stream.destroy(); } catch { /* */ }
          this.emitError();
          this.emitClose();
          return;
        }
        this.attachUpgradedSocket(stream, rest);
      };

      stream.on('data', onHandshakeData);
      stream.on('error', onHandshakeError);
      stream.on('close', onHandshakeError);

      const sendUpgrade = (): void => {
        if (this.abortedBeforeOpen || this.readyState !== 0) return;
        const reqLines = [
          `GET ${path} HTTP/1.1`,
          `Host: ${hostHeader}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${key}`,
          'Sec-WebSocket-Version: 13',
          '\r\n',
        ].join('\r\n');
        try { stream.write(reqLines); } catch { onHandshakeError(); }
      };

      if (secure) {
        (stream as tls.TLSSocket).once('secureConnect', sendUpgrade);
      } else {
        sendUpgrade();
      }
    });

    proxyReq.on('error', () => {
      clearTimeout(tunnelTimer);
      if (this.req === myProxyReq) this.req = null;
      if (fellBack) return;
      fallbackDirect();
    });

    proxyReq.on('response', (res) => {
      clearTimeout(tunnelTimer);
      res.resume();
      if (this.req === myProxyReq) this.req = null;
      if (fellBack) return;
      fallbackDirect();
    });

    proxyReq.on('close', () => { clearTimeout(tunnelTimer); });

    proxyReq.end();
  }

  addEventListener(
    type: 'open' | 'message' | 'error' | 'close' | 'activity',
    listener: (ev: { readonly data?: unknown }) => void,
  ): void {
    this.listeners[type]?.push(listener);
  }

  send(data: string): void {
    if (this.readyState !== 1 || !this.socket || this.socket.destroyed) return;
    const payload = Buffer.from(String(data), 'utf8');
    try {
      this.socket.write(buildMaskedFrame(0x1, payload));
    } catch {
      this.emitError();
      this.emitClose();
    }
  }

  close(code = 1000, reason = '', emitCode?: number, emitReason?: string): void {
    if (this.readyState === 3) return;
    const prev = this.readyState;
    if (prev === 0) this.abortedBeforeOpen = true;
    this.readyState = 2;
    if (this.req) {
      try { this.req.destroy(); } catch { /* */ }
      this.req = null;
    }
    if (this.socket && !this.socket.destroyed) {
      if (prev === 1) {
        const rbuf = Buffer.from(reason, 'utf8').subarray(0, 120);
        const body = Buffer.allocUnsafe(2 + rbuf.length);
        body.writeUInt16BE(code, 0);
        rbuf.copy(body, 2);
        try { this.socket.write(buildMaskedFrame(0x8, body)); } catch { /* */ }
      }
      try { this.socket.end(); } catch { /* */ }
      try { this.socket.destroy(); } catch { /* */ }
    }
    this.emitClose(emitCode ?? code, emitReason ?? reason);
  }

  private emit(type: string, ev: { readonly data?: unknown; readonly code?: number; readonly reason?: string }): void {
    for (const fn of [...(this.listeners[type] ?? [])]) {
      try { fn(ev); } catch { /* */ }
    }
  }

  private emitError(): void {
    if (this.errorEmitted) return;
    this.errorEmitted = true;
    this.emit('error', {});
  }

  private emitClose(code = 1005, reason = ''): void {
    if (this.closedEmitted) return;
    this.closedEmitted = true;
    this.readyState = 3;
    this.socket = null;
    this.emit('close', { code, reason });
  }

  private onData(chunk: Buffer): void {
    this.rxBuf = this.rxBuf.length === 0 ? chunk : Buffer.concat([this.rxBuf, chunk]);
    while (this.rxBuf.length >= 2) {
      const b0 = this.rxBuf[0]!;
      const b1 = this.rxBuf[1]!;
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.rxBuf.length < 4) return;
        payloadLen = this.rxBuf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.rxBuf.length < 10) return;
        const big = this.rxBuf.readBigUInt64BE(2);
        if (big > BigInt(MAX_FRAME_BYTES)) { this.close(1009); return; }
        payloadLen = Number(big);
        offset = 10;
      }
      if (payloadLen > MAX_FRAME_BYTES) { this.close(1009); return; }

      const maskLen = masked ? 4 : 0;
      const total = offset + maskLen + payloadLen;
      if (this.rxBuf.length < total) return;

      let payload: Buffer = Buffer.from(this.rxBuf.subarray(offset + maskLen, total));
      if (masked) {
        const mask = this.rxBuf.subarray(offset, offset + 4);
        for (let i = 0; i < payload.length; i++) {
          payload[i] = payload[i]! ^ mask[i & 3]!;
        }
      }
      this.rxBuf = this.rxBuf.subarray(total);

      if (opcode === 0x8) {
        const remoteCode = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
        const remoteReason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
        this.close(1000, '', remoteCode, remoteReason);
        return;
      }
      if (opcode === 0x9) {
        this.emit('activity', {});
        if (this.readyState === 1 && this.socket && !this.socket.destroyed) {
          try { this.socket.write(buildMaskedFrame(0xA, payload)); } catch { /* */ }
        }
        continue;
      }
      if (opcode === 0xA) {
        this.emit('activity', {});
        continue;
      }

      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          if (opcode === 0x1) this.emit('message', { data: payload.toString('utf8') });
        } else {
          this.fragOpcode = opcode;
          this.fragChunks = [payload];
        }
      } else if (opcode === 0x0 && this.fragOpcode !== 0) {
        this.fragChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(this.fragChunks);
          const op = this.fragOpcode;
          this.fragOpcode = 0;
          this.fragChunks = [];
          if (op === 0x1) this.emit('message', { data: full.toString('utf8') });
        }
      }
    }
  }
}
