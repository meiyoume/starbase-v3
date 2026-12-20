#!/usr/bin/env python3
"""
Starbase V3 Watch Party Sync Server (zero-dependency Python 3.11 asyncio).

- Implements RFC 6455 WebSocket + HTTP /health endpoint using only Python stdlib.
- Completely isolated, tiny footprint (~15 MB RSS), supports dual-stack IPv4/IPv6.
- Syncs playback state (play/pause/seek/speed/media/episode/live channel) with
  server-stamped UTC timestamps for NTP-like drift compensation.
- Supports remembered fixed room codes: either partner can rejoin the same 6-char
  code anytime without regenerating or re-copying share codes.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import os
import secrets
import signal
import struct
import time
from dataclasses import dataclass, field
from typing import Any, Optional
from urllib.parse import parse_qs, urlparse

HOST = os.environ.get("WP_HOST", "")
PORT = int(os.environ.get("WP_PORT", "18920"))
ACCESS_TOKEN = os.environ.get("WP_TOKEN", "").strip()
MAX_ROOMS = 300
MAX_MEMBERS_PER_ROOM = 8
MAX_PAYLOAD_BYTES = 16384
EMPTY_ROOM_TTL_SEC = 7200  # keep room metadata 2h across brief disconnects
CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"
WS_MAGIC = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
START_TIME = time.time()


def now_ms() -> int:
    return int(time.time() * 1000)


def sanitize_code(raw: Any) -> str:
    s = "".join(ch for ch in str(raw or "").upper() if ch.isalnum())
    return s[:12]


def sanitize_nick(raw: Any, fallback: str = "观众") -> str:
    s = str(raw or "").strip().replace("\r", "").replace("\n", "")
    return (s[:20] or fallback)


def gen_room_code() -> str:
    return "".join(secrets.choice(CODE_ALPHABET) for _ in range(6))


@dataclass(eq=False)
class Client:
    client_id: str
    reader: asyncio.StreamReader
    writer: asyncio.StreamWriter
    remote: str
    nick: str = "观众"
    room_code: Optional[str] = None
    last_seen: float = field(default_factory=time.time)
    msg_window_sec: int = 0
    msg_count: int = 0
    closed: bool = False


@dataclass
class Room:
    code: str
    host_id: str = ""
    host_only: bool = False
    rev: int = 0
    media: Optional[dict[str, Any]] = None
    playback: dict[str, Any] = field(
        default_factory=lambda: {
            "paused": True,
            "positionSec": 0.0,
            "speed": 1.0,
            "serverTime": now_ms(),
            "updatedBy": "",
        }
    )
    members: dict[str, Client] = field(default_factory=dict)
    created_at: float = field(default_factory=time.time)
    empty_since: Optional[float] = None

    def snapshot(self) -> dict[str, Any]:
        return {
            "code": self.code,
            "hostId": self.host_id,
            "hostOnly": self.host_only,
            "rev": self.rev,
            "media": self.media,
            "playback": self.playback,
            "members": [
                {
                    "id": c.client_id,
                    "nick": c.nick,
                    "isHost": c.client_id == self.host_id,
                }
                for c in self.members.values()
            ],
        }


ROOMS: dict[str, Room] = {}
CLIENTS: set[Client] = set()


async def ws_send_frame(writer: asyncio.StreamWriter, opcode: int, payload: bytes) -> None:
    length = len(payload)
    header = bytearray([0x80 | (opcode & 0x0F)])
    if length < 126:
        header.append(length)
    elif length < 65536:
        header.append(126)
        header.extend(struct.pack("!H", length))
    else:
        header.append(127)
        header.extend(struct.pack("!Q", length))
    writer.write(bytes(header) + payload)
    await writer.drain()


async def ws_send_json(client: Client, obj: dict[str, Any]) -> None:
    if client.closed:
        return
    try:
        data = json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        await ws_send_frame(client.writer, 0x1, data)
    except Exception:
        client.closed = True


async def ws_read_frame(reader: asyncio.StreamReader) -> tuple[int, bytes]:
    head = await reader.readexactly(2)
    b1, b2 = head[0], head[1]
    opcode = b1 & 0x0F
    masked = (b2 & 0x80) != 0
    length = b2 & 0x7F
    if length == 126:
        length = struct.unpack("!H", await reader.readexactly(2))[0]
    elif length == 127:
        length = struct.unpack("!Q", await reader.readexactly(8))[0]
    if length > MAX_PAYLOAD_BYTES:
        raise ValueError("payload too large")
    mask_key = await reader.readexactly(4) if masked else b""
    data = await reader.readexactly(length) if length else b""
    if masked and data:
        data = bytes(b ^ mask_key[i & 3] for i, b in enumerate(data))
    return opcode, data


async def broadcast_room(
    room: Room, payload: dict[str, Any], exclude_id: Optional[str] = None
) -> None:
    tasks = [
        ws_send_json(m, payload)
        for mid, m in list(room.members.items())
        if mid != exclude_id and not m.closed
    ]
    if tasks:
        await asyncio.gather(*tasks, return_exceptions=True)


async def leave_current_room(client: Client) -> None:
    code = client.room_code
    if not code:
        return
    client.room_code = None
    room = ROOMS.get(code)
    if not room:
        return
    room.members.pop(client.client_id, None)
    if not room.members:
        room.empty_since = time.time()
        return
    if room.host_id == client.client_id:
        room.host_id = next(iter(room.members.keys()))
    await broadcast_room(
        room,
        {
            "type": "room",
            "event": "member-leave",
            "actorId": client.client_id,
            "actorNick": client.nick,
            "room": room.snapshot(),
            "serverNow": now_ms(),
        },
    )


def cleanup_stale_rooms() -> None:
    now = time.time()
    dead = [
        code
        for code, room in ROOMS.items()
        if not room.members and room.empty_since and (now - room.empty_since) > EMPTY_ROOM_TTL_SEC
    ]
    for code in dead:
        ROOMS.pop(code, None)


def get_or_create_room(code: str, host_id: str) -> Optional[Room]:
    cleanup_stale_rooms()
    room = ROOMS.get(code)
    if room:
        room.empty_since = None
        if not room.host_id or room.host_id not in room.members:
            room.host_id = host_id
        return room
    if len(ROOMS) >= MAX_ROOMS:
        return None
    room = Room(code=code, host_id=host_id)
    ROOMS[code] = room
    return room


async def handle_message(client: Client, msg: dict[str, Any]) -> None:
    sec = int(time.time())
    if sec != client.msg_window_sec:
        client.msg_window_sec = sec
        client.msg_count = 0
    client.msg_count += 1
    if client.msg_count > 40:
        await ws_send_json(client, {"type": "error", "message": "操作太频繁，请稍后再试"})
        return

    client.last_seen = time.time()
    mtype = str(msg.get("type") or "")

    if mtype == "ping":
        await ws_send_json(
            client,
            {"type": "pong", "t0": msg.get("t0", 0), "serverNow": now_ms()},
        )
        return

    if mtype in ("create", "join"):
        await leave_current_room(client)
        client.nick = sanitize_nick(msg.get("nick"), client.nick)
        want_code = sanitize_code(msg.get("code"))
        if mtype == "create":
            if not want_code or len(want_code) < 4:
                for _ in range(10):
                    cand = gen_room_code()
                    if cand not in ROOMS:
                        want_code = cand
                        break
            room = get_or_create_room(want_code, client.client_id)
        else:
            if len(want_code) < 4:
                await ws_send_json(client, {"type": "error", "message": "请输入 4~12 位有效房间分享码"})
                return
            create_if_missing = bool(msg.get("createIfMissing", True))
            room = ROOMS.get(want_code)
            if room is None:
                if not create_if_missing:
                    await ws_send_json(client, {"type": "error", "message": f"房间 {want_code} 不存在或已过期"})
                    return
                room = get_or_create_room(want_code, client.client_id)

        if room is None:
            await ws_send_json(client, {"type": "error", "message": "服务器房间数已满，请稍后再试"})
            return
        if len(room.members) >= MAX_MEMBERS_PER_ROOM and client.client_id not in room.members:
            await ws_send_json(client, {"type": "error", "message": "房间人数已满"})
            return

        room.empty_since = None
        if not room.members or room.host_id not in room.members:
            room.host_id = client.client_id
        room.members[client.client_id] = client
        client.room_code = room.code

        await ws_send_json(
            client,
            {
                "type": "joined",
                "clientId": client.client_id,
                "room": room.snapshot(),
                "serverNow": now_ms(),
            },
        )
        await broadcast_room(
            room,
            {
                "type": "room",
                "event": "member-join",
                "actorId": client.client_id,
                "actorNick": client.nick,
                "room": room.snapshot(),
                "serverNow": now_ms(),
            },
            exclude_id=client.client_id,
        )
        return

    if mtype == "leave":
        await leave_current_room(client)
        await ws_send_json(client, {"type": "left", "serverNow": now_ms()})
        return

    room = ROOMS.get(client.room_code or "")
    if not room:
        await ws_send_json(client, {"type": "error", "message": "当前未加入任何房间"})
        return

    if mtype == "rename":
        client.nick = sanitize_nick(msg.get("nick"), client.nick)
        await broadcast_room(
            room,
            {
                "type": "room",
                "event": "rename",
                "actorId": client.client_id,
                "actorNick": client.nick,
                "room": room.snapshot(),
                "serverNow": now_ms(),
            },
        )
        return

    if mtype == "settings":
        if client.client_id != room.host_id:
            await ws_send_json(client, {"type": "error", "message": "只有房主可以修改房间权限"})
            return
        if "hostOnly" in msg:
            room.host_only = bool(msg["hostOnly"])
        await broadcast_room(
            room,
            {
                "type": "room",
                "event": "settings",
                "actorId": client.client_id,
                "actorNick": client.nick,
                "room": room.snapshot(),
                "serverNow": now_ms(),
            },
        )
        return

    if mtype == "chat":
        text = str(msg.get("text") or "").strip()[:120]
        if not text:
            return
        await broadcast_room(
            room,
            {
                "type": "chat",
                "actorId": client.client_id,
                "actorNick": client.nick,
                "text": text,
                "serverTime": now_ms(),
            },
        )
        return

    if mtype in ("media", "control"):
        if room.host_only and client.client_id != room.host_id:
            await ws_send_json(client, {"type": "error", "message": "房主已开启「仅房主可操控」"})
            return
        ts = now_ms()
        raw_sampled = msg.get("sampledAt")
        sample_ts = ts
        if isinstance(raw_sampled, (int, float)) and abs(ts - int(raw_sampled)) <= 2000:
            sample_ts = int(raw_sampled)
        if mtype == "media":
            media = msg.get("media")
            if not isinstance(media, dict):
                return
            room.rev += 1
            room.media = media
            room.playback = {
                "paused": bool(msg.get("paused", False)),
                "positionSec": max(0.0, float(msg.get("positionSec", 0.0) or 0.0)),
                "speed": max(0.25, min(4.0, float(msg.get("speed", 1.0) or 1.0))),
                "serverTime": sample_ts,
                "updatedBy": client.nick,
            }
            await ws_send_json(client, {"type": "ack", "rev": room.rev, "serverNow": ts})
            await broadcast_room(
                room,
                {
                    "type": "sync",
                    "action": "media",
                    "rev": room.rev,
                    "actorId": client.client_id,
                    "actorNick": client.nick,
                    "media": room.media,
                    "playback": room.playback,
                    "serverNow": ts,
                },
                exclude_id=client.client_id,
            )
            return

        action = str(msg.get("action") or "heartbeat")
        if action not in ("play", "pause", "seek", "speed", "heartbeat"):
            return
        # 后台心跳仅由房主单一时钟源驱动，彻底杜绝双端互发心跳拉锯（显式控制仍双向共控）
        if action == "heartbeat" and client.client_id != room.host_id:
            return
        pos = max(0.0, float(msg.get("positionSec", room.playback["positionSec"]) or 0.0))
        paused = bool(msg.get("paused", room.playback["paused"]))
        speed = max(0.25, min(4.0, float(msg.get("speed", room.playback["speed"]) or 1.0)))
        if action != "heartbeat":
            room.rev += 1
        room.playback = {
            "paused": paused,
            "positionSec": pos,
            "speed": speed,
            "serverTime": sample_ts,
            "updatedBy": client.nick,
        }
        if action != "heartbeat":
            await ws_send_json(client, {"type": "ack", "rev": room.rev, "serverNow": ts})
        await broadcast_room(
            room,
            {
                "type": "sync",
                "action": action,
                "rev": room.rev,
                "actorId": client.client_id,
                "actorNick": client.nick,
                "playback": room.playback,
                "serverNow": ts,
            },
            exclude_id=client.client_id,
        )


async def handle_http_or_ws(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    peer = writer.get_extra_info("peername")
    remote = str(peer[0]) if peer else "unknown"
    client: Optional[Client] = None
    try:
        raw_req = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout=10.0)
        lines = raw_req.decode("latin1", errors="ignore").split("\r\n")
        if not lines or " " not in lines[0]:
            writer.close()
            return
        parts = lines[0].split(" ")
        method = parts[0].upper()
        target = parts[1] if len(parts) > 1 else "/"
        headers: dict[str, str] = {}
        for ln in lines[1:]:
            if ":" in ln:
                k, v = ln.split(":", 1)
                headers[k.strip().lower()] = v.strip()

        parsed = urlparse(target)
        path = parsed.path or "/"
        qs = parse_qs(parsed.query)

        if method == "GET" and path == "/health":
            cleanup_stale_rooms()
            body = json.dumps({"ok": True, "service": "starbase-watchparty"}).encode("utf-8")
            resp = (
                "HTTP/1.1 200 OK\r\n"
                "Content-Type: application/json; charset=utf-8\r\n"
                f"Content-Length: {len(body)}\r\n"
                "Connection: close\r\n\r\n"
            ).encode("ascii") + body
            writer.write(resp)
            await writer.drain()
            writer.close()
            return

        if headers.get("upgrade", "").lower() != "websocket" or "sec-websocket-key" not in headers:
            resp = b"HTTP/1.1 426 Upgrade Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            writer.write(resp)
            await writer.drain()
            writer.close()
            return

        token = (qs.get("token", [""])[0] or headers.get("x-starbase-token", "")).strip()
        if ACCESS_TOKEN and not hmac.compare_digest(token, ACCESS_TOKEN):
            resp = b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            writer.write(resp)
            await writer.drain()
            writer.close()
            return

        accept = base64.b64encode(
            hashlib.sha1((headers["sec-websocket-key"] + WS_MAGIC).encode("ascii")).digest()
        ).decode("ascii")
        handshake = (
            "HTTP/1.1 101 Switching Protocols\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Accept: {accept}\r\n\r\n"
        ).encode("ascii")
        writer.write(handshake)
        await writer.drain()

        client = Client(
            client_id=secrets.token_hex(6),
            reader=reader,
            writer=writer,
            remote=remote,
        )
        CLIENTS.add(client)

        while not client.closed:
            opcode, payload = await asyncio.wait_for(ws_read_frame(reader), timeout=90.0)
            if opcode == 0x8:  # close
                break
            if opcode == 0x9:  # ping -> pong
                await ws_send_frame(writer, 0xA, payload)
                client.last_seen = time.time()
                continue
            if opcode == 0xA:  # pong
                client.last_seen = time.time()
                continue
            if opcode == 0x1:  # text
                try:
                    obj = json.loads(payload.decode("utf-8"))
                except Exception:
                    continue
                if isinstance(obj, dict):
                    await handle_message(client, obj)
    except (asyncio.IncompleteReadError, asyncio.TimeoutError, ConnectionError, ValueError):
        pass
    finally:
        if client is not None:
            client.closed = True
            CLIENTS.discard(client)
            try:
                await leave_current_room(client)
            except Exception:
                pass
        try:
            writer.close()
            await writer.wait_closed()
        except Exception:
            pass


async def reaper_loop() -> None:
    while True:
        await asyncio.sleep(300)
        cleanup_stale_rooms()


async def main() -> None:
    bind_hosts: Any = [h.strip() for h in HOST.split(",") if h.strip()] if HOST else ["0.0.0.0", "::"]
    if len(bind_hosts) == 1:
        bind_hosts = bind_hosts[0]
    server = await asyncio.start_server(handle_http_or_ws, bind_hosts, PORT, reuse_address=True)
    reaper = asyncio.create_task(reaper_loop())
    stop_event = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, stop_event.set)
        except NotImplementedError:
            pass
    print(f"[watchparty] listening on {bind_hosts}:{PORT}", flush=True)
    async with server:
        await stop_event.wait()
    reaper.cancel()


if __name__ == "__main__":
    asyncio.run(main())
