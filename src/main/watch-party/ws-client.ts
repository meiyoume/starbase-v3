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
import type { Duplex } from 'node:stream';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME_BYTES = 2 * 1024 * 1024;

export interface WsLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open' | 'message' | 'error' | 'close', listener: (ev: { readonly data?: unknown }) => void): void;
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

  private readonly listeners: Record<string, Array<(ev: { readonly data?: unknown }) => void>> = {
    open: [],
    message: [],
    error: [],
    close: [],
  };
  private req: http.ClientRequest | null = null;
  private socket: Duplex | null = null;
  private rxBuf: Buffer = Buffer.alloc(0);
  private fragOpcode = 0;
  private fragChunks: Buffer[] = [];
  private closedEmitted = false;
  private errorEmitted = false;

  constructor(rawUrl: string) {
    const u = new URL(rawUrl);
    if (u.protocol !== 'ws:' && u.protocol !== 'wss:') {
      throw new Error(`Unsupported WebSocket protocol: ${u.protocol}`);
    }
    const secure = u.protocol === 'wss:';
    const key = randomBytes(16).toString('base64');
    const expectedAccept = createHash('sha1').update(key + WS_GUID).digest('base64');
    const path = `${u.pathname || '/'}${u.search || ''}`;
    const port = u.port ? Number(u.port) : (secure ? 443 : 80);

    const mod = secure ? https : http;
    const req = mod.request({
      hostname: u.hostname.replace(/^\[|\]$/g, ''),
      port,
      path,
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13',
      },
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
      this.socket = socket;
      const tcp = socket as unknown as { setNoDelay?: (v: boolean) => void };
      try { tcp.setNoDelay?.(true); } catch { /* */ }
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

  addEventListener(
    type: 'open' | 'message' | 'error' | 'close',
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

  close(code = 1000, reason = ''): void {
    if (this.readyState === 3) return;
    const prev = this.readyState;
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
    this.emitClose();
  }

  private emit(type: string, ev: { readonly data?: unknown }): void {
    for (const fn of [...(this.listeners[type] ?? [])]) {
      try { fn(ev); } catch { /* */ }
    }
  }

  private emitError(): void {
    if (this.errorEmitted) return;
    this.errorEmitted = true;
    this.emit('error', {});
  }

  private emitClose(): void {
    if (this.closedEmitted) return;
    this.closedEmitted = true;
    this.readyState = 3;
    this.socket = null;
    this.emit('close', {});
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
        this.close(1000);
        return;
      }
      if (opcode === 0x9) {
        if (this.readyState === 1 && this.socket && !this.socket.destroyed) {
          try { this.socket.write(buildMaskedFrame(0xA, payload)); } catch { /* */ }
        }
        continue;
      }
      if (opcode === 0xA) continue;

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
