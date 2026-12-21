/*
  星幕影院 v4.1.0 · 一起看（Watch Together）VPS 中继服务

  设计取向：
  - **永久房间**：roomId 由客户端固定保存，服务端只是"忘了再按原名重建"。
    没有数据库、没有落盘 —— 内存里 Map<roomId, room>，全员离开 N 分钟后回收，
    下次 anyone enter 同一个 roomId 时自动重建。
  - **隐私**：服务器不解析媒体描述符内容，只把 `media` 对象原样转发。
    日志不打印 secret / passcode / 邀请链接原文。
  - **单依赖**：只依赖 ws（Node ≥ 18）。

  环境变量：
    HOST              监听地址（默认 127.0.0.1）
    PORT              监听端口（默认 8787；0 = 随机）
    SYNC_SECRET       非空即开启口令鉴权（enter.secret 必须匹配）
    MAX_ROOM_SIZE     单房人数上限（默认 8，与双端「最多 8 台」一致）
    ROOM_IDLE_TTL_MS  全员离开后回收房间的延迟（默认 5 分钟）
    PING_INTERVAL_MS  WebSocket 心跳间隔（默认 25s）
*/
import http from 'node:http'
import crypto from 'node:crypto'
import { WebSocketServer } from 'ws'

const HOST = process.env.HOST || '127.0.0.1'
const PORT = Number(process.env.PORT ?? 8787)
const SYNC_SECRET = process.env.SYNC_SECRET || ''
const MAX_ROOM_SIZE = Math.max(1, Number(process.env.MAX_ROOM_SIZE || 8))
const ROOM_IDLE_TTL_MS = Math.max(0, Number(process.env.ROOM_IDLE_TTL_MS ?? 300_000))
const PING_INTERVAL_MS = Math.max(50, Number(process.env.PING_INTERVAL_MS || 25_000))
const BARRIER_TIMEOUT_MS = Math.max(100, Number(process.env.BARRIER_TIMEOUT_MS || 25_000))
const BARRIER_RENEW_MIN_MS = Math.min(15_000, BARRIER_TIMEOUT_MS)
const BARRIER_MAX_MS = Math.min(30_000, BARRIER_TIMEOUT_MS + 5_000)
const BARRIER_START_LEAD_MS = Number(process.env.BARRIER_START_LEAD_MS || 0)

const ROOM_ID_RE = /^[A-Za-z0-9_-]{8,32}$/
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{8,64}$/

/** @type {Map<string, any>} */
const rooms = new Map()
let connectionCount = 0

const now = () => Date.now()

/** 定长比较，避免按字节早退泄露口令前缀 */
function secretMatches(provided, expected) {
  const a = crypto.createHash('sha256').update(String(provided)).digest()
  const b = crypto.createHash('sha256').update(String(expected)).digest()
  return crypto.timingSafeEqual(a, b)
}

function safeSend(ws, obj) {
  if (ws && ws.readyState === ws.OPEN) {
    try { ws.send(JSON.stringify(obj)) } catch { /* 掉线由 close 处理 */ }
  }
}

function cleanNickname(raw) {
  const s = String(raw ?? '').replace(/[\r\n\t]/g, ' ').trim().slice(0, 24)
  return s || '影友'
}

function publicMember(m) {
  return { clientId: m.clientId, nickname: m.nickname, mode: m.mode, buffering: m.buffering }
}

function membersOf(room) {
  return Array.from(room.members.values()).map(publicMember)
}

function barrierPublic(room) {
  const b = room.barrier
  if (!b) return null
  return {
    barrierId: b.id,
    ready: Array.from(b.ready),
    members: Array.from(b.participants),
    total: b.participants.size,
    timeoutMs: Math.max(0, b.deadlineAt - now()),
  }
}

function snapshotOf(room, liveAnchor = false) {
  const t = now()
  return {
    type: 'state_snapshot',
    roomId: room.roomId,
    seq: room.state.seq,
    serverTime: room.state.serverTime,
    /** v4.6.6：服务端当前时刻，客户端只用它算 clockOffsetMs，不再拿可能陈旧的 state.serverTime 冒充 */
    serverNow: t,
    playing: room.state.playing,
    basePosMs: room.state.basePosMs,
    speed: room.state.speed,
    media: room.state.media,
    members: membersOf(room),
    ...(room.barrier ? { barrier: barrierPublic(room) } : {}),
    ...(liveAnchor ? { liveAnchor: true } : {}),
  }
}

/**
 * 权威观影者：最后一次播放操作者；若其已离房/切 idle，则顺延给在线 watching 成员中最早开始看的那台。
 */
function refreshAuthority(room) {
  const cur = room.authorityId ? room.members.get(room.authorityId) : null
  if (cur && cur.mode === 'watching') return cur
  let best = null
  for (const m of room.members.values()) {
    if (m.mode !== 'watching') continue
    if (!best || (m.watchingSince || 0) < (best.watchingSince || 0)) best = m
  }
  room.authorityId = best ? best.clientId : ''
  return best
}

function markAuthority(room, member) {
  if (!member || member.mode !== 'watching') return
  room.authorityId = member.clientId
}

/** 向权威观影者索要此刻真实进度（requester 自己不回环；同一 requester 1.5s 节流防递归风暴） */
function requestAuthorityAnchor(room, requesterId) {
  const auth = refreshAuthority(room)
  if (!auth || auth.clientId === requesterId) return false
  if (room.members.size < 2) return false
  const t = now()
  if (!room.anchorPullAt) room.anchorPullAt = new Map()
  const last = room.anchorPullAt.get(requesterId) || 0
  if (t - last < 1500) return false
  room.anchorPullAt.set(requesterId, t)
  safeSend(auth.ws, { type: 'report_pos', requesterId })
  return true
}

function broadcast(room, exceptClientId, obj) {
  for (const m of room.members.values()) {
    if (exceptClientId && m.clientId === exceptClientId) continue
    safeSend(m.ws, obj)
  }
}

function getOrCreateRoom(roomId) {
  let room = rooms.get(roomId)
  if (!room) {
    room = {
      roomId,
      members: new Map(),
      state: { media: null, playing: false, basePosMs: 0, speed: 1, seq: 0, serverTime: now() },
      barrier: null,
      authorityId: '',
      /** v4.6.4：屏障统一开播后 2s 内拒绝 anchor 保鲜（此时各端播放器仍在缓冲，读到的旧暂停态会污染房间） */
      anchorFrozenUntil: 0,
      idleTimer: null,
    }
    rooms.set(roomId, room)
  }
  if (room.idleTimer) {
    clearTimeout(room.idleTimer)
    room.idleTimer = null
  }
  return room
}

function titleOf(media) {
  if (!media || typeof media !== 'object') return ''
  const t = media.title ?? media.channelName ?? ''
  return typeof t === 'string' ? t.slice(0, 80) : ''
}

/** 一方进入 watching / 开始播片时，通知仍在 idle 的另一方（不劫持） */
function notifyPeerWatching(room, actor) {
  const payload = {
    type: 'peer_watching',
    roomId: room.roomId,
    from: publicMember(actor),
    media: room.state.media,
    title: titleOf(room.state.media),
    serverTime: now(),
  }
  for (const m of room.members.values()) {
    if (m.clientId === actor.clientId) continue
    if (m.mode !== 'idle') continue
    safeSend(m.ws, payload)
  }
}

function sendError(ws, code, message) {
  safeSend(ws, { type: 'error', code, message })
  try { ws.close(4000 + (code === 'AUTH_FAILED' ? 1 : code === 'ROOM_FULL' ? 3 : 2), code) } catch { /* ignore */ }
}

function removeMember(ws) {
  const room = rooms.get(ws._roomId)
  if (!room) return
  const clientId = ws._clientId
  const member = clientId ? room.members.get(clientId) : null
  if (!member || member.ws !== ws) return
  const leaving = publicMember(member)
  room.members.delete(clientId)
  if (room.authorityId === clientId) room.authorityId = ''
  const b = room.barrier
  if (b && b.participants.has(clientId)) {
    b.participants.delete(clientId)
    b.ready.delete(clientId)
    if (b.participants.size === 0) clearBarrier(room)
    else if (Array.from(b.participants).every((cid) => b.ready.has(cid))) {
      finishBarrier(room, 'member-left', room.members.get(b.actorId))
    } else {
      broadcastBarrierStatus(room)
    }
  }
  broadcast(room, null, {
    type: 'peer_status',
    roomId: room.roomId,
    members: membersOf(room),
    changed: leaving,
  })
  if (room.members.size === 0) {
    if (room.idleTimer) clearTimeout(room.idleTimer)
    room.idleTimer = setTimeout(() => {
      const cur = rooms.get(room.roomId)
      if (cur && cur.members.size === 0) rooms.delete(room.roomId)
    }, ROOM_IDLE_TTL_MS)
    if (room.idleTimer.unref) room.idleTimer.unref()
  }
}

function handleEnter(ws, msg) {
  if (ws._roomId) {
    sendError(ws, 'BAD_MESSAGE', '已经 enter，不要重复 enter')
    return
  }
  const roomId = String(msg.roomId ?? '')
  const clientId = String(msg.clientId ?? '')
  if (!ROOM_ID_RE.test(roomId)) {
    sendError(ws, 'INVALID_ROOM', 'roomId 必须是 8-32 位字母数字或 -_')
    return
  }
  if (!CLIENT_ID_RE.test(clientId)) {
    sendError(ws, 'BAD_MESSAGE', 'clientId 非法')
    return
  }
  if (SYNC_SECRET && !secretMatches(msg.secret ?? '', SYNC_SECRET)) {
    sendError(ws, 'AUTH_FAILED', '口令不匹配')
    return
  }
  const existingRoom = rooms.get(roomId)
  const replacing = existingRoom ? existingRoom.members.get(clientId) : null
  if (existingRoom && !replacing && existingRoom.members.size >= MAX_ROOM_SIZE) {
    sendError(ws, 'ROOM_FULL', '房间已满')
    return
  }

  const room = getOrCreateRoom(roomId)
  if (replacing && replacing.ws !== ws) {
    /* 同一 clientId 重连：顶替旧连接，不占额外名额 */
    try { replacing.ws.close(4004, 'replaced') } catch { /* ignore */ }
  }
  const member = {
    clientId,
    nickname: cleanNickname(msg.nickname),
    mode: msg.mode === 'watching' ? 'watching' : 'idle',
    buffering: false,
    watchingSince: msg.mode === 'watching' ? now() : 0,
    barrierCap: Array.isArray(msg.caps) && msg.caps.includes('ready-barrier'),
    rttMs: finiteNumber(msg.rttMs) && msg.rttMs > 0 ? Math.min(2000, Math.max(1, Math.round(msg.rttMs))) : 0,
    ws,
  }
  room.members.set(clientId, member)
  ws._roomId = roomId
  ws._clientId = clientId
  /* v4.6.6：新连接（含 1.5s 内退出再加入）必须先清节流记录，否则真正的重进拿不到锚点 */
  if (room.anchorPullAt) room.anchorPullAt.delete(clientId)

  if (room.barrier && member.mode === 'watching') renewBarrierForLoad(room, clientId)
  const otherWatching = Array.from(room.members.values())
    .some((m) => m.clientId !== clientId && m.mode === 'watching')
  /* v4.6.6：首包快照一律 liveAnchor:false —— 只有 report_pos / sync_pull 的增量单播才标 liveAnchor */
  safeSend(ws, snapshotOf(room, false))
  if (otherWatching) {
    /* 新设备入房：向权威观影者要一次此刻真实进度，回包会带 liveAnchor */
    requestAuthorityAnchor(room, clientId)
  }
  broadcast(room, clientId, {
    type: 'peer_status',
    roomId: room.roomId,
    members: membersOf(room),
    changed: publicMember(member),
  })
  if (member.mode === 'watching') notifyPeerWatching(room, member)
}

function bumpSeq(room, at = now()) {
  const st = room.state
  st.seq += 1
  /* v4.6.6：播放中推进时间轴前先把 basePosMs 外推到 at，避免 buffering/presence/speed 每次 bump 都倒拉进度 */
  if (st.playing) {
    const prev = Number(st.serverTime) || at
    const speed = Number(st.speed) > 0 ? Number(st.speed) : 1
    st.basePosMs = Math.max(0, Math.floor(st.basePosMs + Math.max(0, at - prev) * speed))
  }
  st.serverTime = at
  return st.seq
}

function ack(ws, op, room, extra = {}) {
  safeSend(ws, {
    type: 'ack',
    op,
    seq: room.state.seq,
    serverTime: room.state.serverTime,
    ...extra,
  })
}

/** 应用一次播放状态变更并向对方广播；返回广播负载 */
function emitState(room, actor, op, patch) {
  const st = room.state
  const at = now()
  /* v4.6.6：先按旧基准与旧速度把 basePosMs 外推到此刻，再覆盖新值，避免每次变更都倒拉时间轴 */
  if (st.playing) {
    const prev = Number(st.serverTime) || at
    const speed = Number(st.speed) > 0 ? Number(st.speed) : 1
    st.basePosMs = Math.max(0, Math.floor(st.basePosMs + Math.max(0, at - prev) * speed))
  }
  st.serverTime = at
  Object.assign(st, patch)
  st.seq += 1
  return {
    type: 'state',
    op,
    seq: st.seq,
    serverTime: st.serverTime,
    playing: st.playing,
    basePosMs: st.basePosMs,
    speed: st.speed,
    media: st.media,
    members: membersOf(room),
    from: publicMember(actor),
  }
}

function finiteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v)
}

function clearBarrier(room) {
  if (room.barrier && room.barrier.timer) clearTimeout(room.barrier.timer)
  room.barrier = null
}

function cancelBarrier(room) {
  if (!room.barrier) return
  const id = room.barrier.id
  clearBarrier(room)
  broadcast(room, null, { type: 'barrier_status', barrierId: id, cancelled: true, serverTime: now() })
}

function broadcastBarrierStatus(room) {
  if (!room.barrier) return
  broadcast(room, null, { type: 'barrier_status', ...barrierPublic(room), serverTime: now() })
}

function barrierStartLeadMs(room, participants) {
  if (finiteNumber(BARRIER_START_LEAD_MS) && BARRIER_START_LEAD_MS > 0) {
    return Math.min(2_000, Math.max(100, Math.floor(BARRIER_START_LEAD_MS)))
  }
  let maxRtt = 0
  for (const cid of participants) {
    const m = room.members.get(cid)
    if (m && finiteNumber(m.rttMs) && m.rttMs > maxRtt) maxRtt = m.rttMs
  }
  if (maxRtt <= 0) return 300
  /* v4.6.13：按最慢成员 RTT 动态预留提前量（局域网保持 300ms，高延迟 4G 预留 500~1200ms），避免开播指令送达时 startAt 已过期 */
  return Math.min(1_200, Math.max(300, Math.round(maxRtt * 1.15 + 160)))
}

function finishBarrier(room, reason, actor) {
  const b = room.barrier
  if (!b) return
  clearBarrier(room)
  const leadMs = barrierStartLeadMs(room, b.participants)
  const at = now() + leadMs
  room.state.playing = true
  room.state.basePosMs = b.basePosMs
  room.state.speed = b.speed
  room.state.media = b.media
  const barrierActor = room.members.get(b.actorId)
  if (barrierActor && barrierActor.mode === 'watching') room.authorityId = barrierActor.clientId
  room.anchorFrozenUntil = at + 1_200
  /* 基准以 at 为准：先落 serverTime 再 bumpSeq，避免外推把 b.basePosMs 再叠一段 */
  room.state.serverTime = at
  const seq = bumpSeq(room, at)
  const from = actor ? publicMember(actor) : { clientId: 'server', nickname: '一起看', mode: 'watching', buffering: false }
  broadcast(room, null, {
    type: 'state',
    op: 'play',
    seq,
    serverTime: at,
    playing: true,
    basePosMs: b.basePosMs,
    speed: b.speed,
    media: b.media,
    members: membersOf(room),
    from,
    barrierId: b.id,
    startAtServerTime: at,
    startLeadMs: leadMs,
    barrierReason: reason,
  })
}

function armBarrierTimer(room, b) {
  if (b.timer) clearTimeout(b.timer)
  const delay = Math.max(0, b.deadlineAt - now())
  b.timer = setTimeout(() => {
    if (room.barrier && room.barrier.id === b.id) finishBarrier(room, 'timeout', room.members.get(b.actorId))
  }, delay)
  if (b.timer.unref) b.timer.unref()
}

function renewBarrierForLoad(room, clientId) {
  const b = room.barrier
  if (!b || !b.participants.has(clientId)) return
  const t = now()
  if (b.deadlineAt - t >= BARRIER_RENEW_MIN_MS) return
  const nextDeadline = Math.min(b.startedAt + BARRIER_MAX_MS, t + BARRIER_RENEW_MIN_MS)
  if (nextDeadline <= b.deadlineAt) return
  b.deadlineAt = nextDeadline
  armBarrierTimer(room, b)
  broadcastBarrierStatus(room)
}

function startBarrier(room, media, basePosMs, speed, actorId, opts = {}) {
  clearBarrier(room)
  const online = Array.from(room.members.values())
  /**
   * v4.6.6：只纳入 watching 在线成员 + 发起者本人；IDLE 待机设备绝不入屏障
   * （否则首屏待机的设备会白等 25s，还会残留过期 barrierId 死锁）。
   * 只有非 watchingOnly（如换集）且发起者一人在观影时，才把在线且有屏障能力的待机设备拉进来。
   */
  let participants = online.filter((m) => m.mode === 'watching' || m.clientId === actorId)
  if (!opts.watchingOnly && participants.length < 2) {
    participants = online.filter((m) => m.mode === 'watching' || m.clientId === actorId || m.barrierCap)
  }
  if (participants.length < 2 || !participants.every((m) => m.barrierCap)) return null
  const id = `b_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`
  const startedAt = now()
  const ttl = finiteNumber(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : BARRIER_TIMEOUT_MS
  const b = {
    id,
    media,
    basePosMs,
    speed,
    actorId,
    participants: new Set(participants.map((m) => m.clientId)),
    ready: new Set(),
    startedAt,
    deadlineAt: startedAt + ttl,
    timer: null,
  }
  room.barrier = b
  armBarrierTimer(room, b)
  return b
}

function handleStateOp(ws, room, member, msg) {
  const type = msg.type
  if (type === 'anchor') {
    /**
     * **权威实时进度保鲜**（v4.6.12）：只有当前权威观影者能刷新锚点；
     *  - 带 respondTo 时向请求者单播 liveAnchor 快照；
     *  - 周期保鲜且 playing=true 时，向房间其他 watching 成员静默广播轻量 `sync_tick`
     *    （不递 seq、不弹提示），彻底消灭「权威端微卡顿后两端末端永久差 2~3 秒」问题。
     */
    const auth = refreshAuthority(room)
    const respondTo = String(msg.respondTo ?? '')
    const allowAnchor = now() >= room.anchorFrozenUntil || (Boolean(respondTo) && msg.playing === true)
    let updatedPlayingAnchor = false
    if (auth && auth.clientId === member.clientId && !room.barrier && allowAnchor) {
      /* 屏障期间 room.state 由屏障统一管理（playing=false），锚点不得把暂停态覆盖成播放 */
      if (finiteNumber(msg.positionMs) && msg.positionMs >= 0) {
        room.state.basePosMs = Math.floor(msg.positionMs)
        room.state.playing = msg.playing === true
        if (finiteNumber(msg.speed) && msg.speed > 0) room.state.speed = msg.speed
        room.state.serverTime = now()
        updatedPlayingAnchor = room.state.playing && !!room.state.media
      }
    }
    if (respondTo) {
      const target = room.members.get(respondTo)
      if (target) safeSend(target.ws, snapshotOf(room, true))
    } else if (updatedPlayingAnchor && room.members.size >= 2) {
      const tickPayload = {
        type: 'sync_tick',
        roomId: room.roomId,
        serverTime: room.state.serverTime,
        serverNow: now(),
        basePosMs: room.state.basePosMs,
        playing: true,
        speed: room.state.speed,
        media: room.state.media,
        from: publicMember(member),
      }
      for (const m of room.members.values()) {
        if (m.clientId === member.clientId || m.mode !== 'watching') continue
        safeSend(m.ws, tickPayload)
      }
    }
    return
  }
  if (type === 'sync_pull') {
    /** 主动拉取此刻真实进度：向权威观影者要 anchor（若自己就是权威则直接回 liveAnchor 快照） */
    const requested = requestAuthorityAnchor(room, member.clientId)
    if (!requested) safeSend(ws, snapshotOf(room, true))
    return
  }
  if (type === 'ready') {
    const b = room.barrier
    const id = String(msg.barrierId ?? '')
    if (!b || b.id !== id || !b.participants.has(member.clientId)) return
    b.ready.add(member.clientId)
    ack(ws, 'ready', room, { barrierId: id })
    if (Array.from(b.participants).every((cid) => b.ready.has(cid))) {
      finishBarrier(room, 'all-ready', room.members.get(b.actorId))
    } else {
      broadcastBarrierStatus(room)
    }
    return
  }
  if (type === 'play') {
    if (member.mode === 'watching') markAuthority(room, member)
    if (room.barrier) {
      if (finiteNumber(msg.positionMs) && msg.positionMs >= 0) {
        room.barrier.basePosMs = Math.floor(msg.positionMs)
      }
      finishBarrier(room, 'manual-play', member)
      ack(ws, 'play', room)
      return
    }
    const patch = { playing: true }
    if (finiteNumber(msg.positionMs) && msg.positionMs >= 0) patch.basePosMs = Math.floor(msg.positionMs)
    if (finiteNumber(msg.speed) && msg.speed > 0) patch.speed = msg.speed
    const out = emitState(room, member, 'play', patch)
    ack(ws, 'play', room)
    broadcast(room, member.clientId, out)
    notifyPeerWatching(room, member)
    return
  }
  if (type === 'pause') {
    cancelBarrier(room)
    if (member.mode === 'watching') markAuthority(room, member)
    const patch = { playing: false }
    if (finiteNumber(msg.positionMs) && msg.positionMs >= 0) patch.basePosMs = Math.floor(msg.positionMs)
    const out = emitState(room, member, 'pause', patch)
    ack(ws, 'pause', room)
    broadcast(room, member.clientId, out)
    return
  }
  if (type === 'seek') {
    if (!finiteNumber(msg.positionMs) || msg.positionMs < 0) {
      safeSend(ws, { type: 'error', code: 'BAD_MESSAGE', message: 'seek 需要非负 positionMs' })
      return
    }
    const targetPosMs = Math.floor(msg.positionMs)
    /* v4.6.12：屏障期再次快进/拖动：刷新屏障基准、清空已就绪集合，并顺延超时防止刚拖完就强行超时放行 */
    if (room.barrier) {
      const b = room.barrier
      b.basePosMs = targetPosMs
      b.ready.clear()
      const tNow = now()
      const extended = Math.min(b.startedAt + BARRIER_MAX_MS, tNow + Math.min(12_000, BARRIER_TIMEOUT_MS))
      if (extended > b.deadlineAt) {
        b.deadlineAt = extended
        armBarrierTimer(room, b)
      }
      room.state.basePosMs = targetPosMs
      const seq = bumpSeq(room)
      broadcast(room, null, {
        type: 'state',
        op: 'seek',
        seq,
        serverTime: room.state.serverTime,
        playing: false,
        basePosMs: targetPosMs,
        speed: b.speed,
        media: b.media,
        members: membersOf(room),
        from: publicMember(member),
        barrierId: b.id,
        barrier: barrierPublic(room),
      })
      ack(ws, 'seek', room, { barrierId: b.id, barrier: barrierPublic(room) })
      return
    }
    if (member.mode === 'watching') markAuthority(room, member)
    /* v4.6.11：播放中快进/拖进度启动 Ready Barrier（仅纳入正在观影成员，12s 上限），等双端缓冲完同一毫秒开播 */
    if (room.state.playing && room.state.media) {
      const b = startBarrier(room, room.state.media, targetPosMs, room.state.speed, member.clientId, {
        watchingOnly: true,
        timeoutMs: Math.min(12_000, BARRIER_TIMEOUT_MS),
      })
      if (b) {
        room.state.playing = false
        room.state.basePosMs = targetPosMs
        const seq = bumpSeq(room)
        broadcast(room, null, {
          type: 'state',
          op: 'seek',
          seq,
          serverTime: room.state.serverTime,
          playing: false,
          basePosMs: targetPosMs,
          speed: room.state.speed,
          media: room.state.media,
          members: membersOf(room),
          from: publicMember(member),
          barrierId: b.id,
          barrier: barrierPublic(room),
        })
        ack(ws, 'seek', room, { barrierId: b.id, barrier: barrierPublic(room) })
        return
      }
    }
    const out = emitState(room, member, 'seek', { basePosMs: targetPosMs })
    ack(ws, 'seek', room)
    broadcast(room, member.clientId, out)
    return
  }
  if (type === 'speed') {
    if (!finiteNumber(msg.speed) || msg.speed <= 0) {
      safeSend(ws, { type: 'error', code: 'BAD_MESSAGE', message: 'speed 需要正数' })
      return
    }
    if (room.barrier) room.barrier.speed = msg.speed
    if (member.mode === 'watching') markAuthority(room, member)
    const out = emitState(room, member, 'speed', { speed: msg.speed })
    ack(ws, 'speed', room)
    broadcast(room, member.clientId, out)
    return
  }
  if (type === 'media_change') {
    const media = msg.media && typeof msg.media === 'object' && !Array.isArray(msg.media) ? msg.media : null
    const playing = msg.playing === true
    const basePosMs = finiteNumber(msg.positionMs) && msg.positionMs >= 0 ? Math.floor(msg.positionMs) : 0
    const speed = finiteNumber(msg.speed) && msg.speed > 0 ? msg.speed : room.state.speed
    if (playing && media) {
      const b = startBarrier(room, media, basePosMs, speed, member.clientId)
      if (b) {
        if (member.mode === 'watching') markAuthority(room, member)
        room.state.media = media
        room.state.playing = false
        room.state.basePosMs = basePosMs
        room.state.speed = speed
        const seq = bumpSeq(room)
        broadcast(room, null, {
          type: 'state',
          op: 'media_change',
          seq,
          serverTime: room.state.serverTime,
          playing: false,
          basePosMs,
          speed,
          media,
          members: membersOf(room),
          from: publicMember(member),
          barrierId: b.id,
          barrier: barrierPublic(room),
        })
        ack(ws, 'media_change', room, { barrierId: b.id, barrier: barrierPublic(room) })
        return
      }
    }
    cancelBarrier(room)
    const patch = { media, basePosMs, playing }
    if (finiteNumber(msg.speed) && msg.speed > 0) patch.speed = msg.speed
    if (member.mode === 'watching') markAuthority(room, member)
    const out = emitState(room, member, 'media_change', patch)
    ack(ws, 'media_change', room)
    broadcast(room, member.clientId, out)
    if (playing) notifyPeerWatching(room, member)
    return
  }
  if (type === 'buffering') {
    member.buffering = msg.buffering === true
    const seq = bumpSeq(room)
    ack(ws, 'buffering', room)
    broadcast(room, member.clientId, {
      type: 'peer_buffering',
      from: publicMember(member),
      buffering: member.buffering,
      serverTime: room.state.serverTime,
    })
    broadcast(room, member.clientId, {
      type: 'peer_status',
      roomId: room.roomId,
      members: membersOf(room),
      changed: publicMember(member),
      seq,
    })
    return
  }
  if (type === 'presence') {
    const wasWatching = member.mode === 'watching'
    member.mode = msg.mode === 'watching' ? 'watching' : 'idle'
    if (member.mode === 'watching' && !wasWatching) member.watchingSince = now()
    if (member.mode !== 'watching' && room.authorityId === member.clientId) room.authorityId = ''
    /* v4.6.12：成员退回 idle（离开播放页）必须移出当前屏障，避免把留在播放页的对端干拖 25 秒超时 */
    if (member.mode === 'idle' && room.barrier && room.barrier.participants.has(member.clientId)) {
      const b = room.barrier
      b.participants.delete(member.clientId)
      b.ready.delete(member.clientId)
      if (b.participants.size === 0) {
        clearBarrier(room)
      } else if (Array.from(b.participants).every((cid) => b.ready.has(cid))) {
        finishBarrier(room, 'member-idle', room.members.get(b.actorId))
      } else {
        broadcastBarrierStatus(room)
      }
    }
    const seq = bumpSeq(room)
    ack(ws, 'presence', room)
    broadcast(room, member.clientId, {
      type: 'peer_status',
      roomId: room.roomId,
      members: membersOf(room),
      changed: publicMember(member),
      seq,
    })
    if (member.mode === 'watching' && !wasWatching) {
      renewBarrierForLoad(room, member.clientId)
      /* idle → watching：向权威观影者要一次实时进度，并回 liveAnchor 快照 */
      if (requestAuthorityAnchor(room, member.clientId)) safeSend(ws, snapshotOf(room, true))
    }
    if (member.mode === 'watching') notifyPeerWatching(room, member)
    return
  }
  if (type === 'leave') {
    ack(ws, 'leave', room)
    removeMember(ws)
    try { ws.close(1000, 'leave') } catch { /* ignore */ }
    return
  }
  safeSend(ws, { type: 'error', code: 'BAD_MESSAGE', message: '未知消息类型' })
}

function onMessage(ws, raw) {
  let msg
  try {
    msg = JSON.parse(raw)
  } catch {
    sendError(ws, 'BAD_MESSAGE', '不是合法 JSON')
    return
  }
  if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') {
    sendError(ws, 'BAD_MESSAGE', '缺少 type')
    return
  }
  if (msg.type === 'ping') {
    const room = ws._roomId ? rooms.get(ws._roomId) : null
    const member = room && ws._clientId ? room.members.get(ws._clientId) : null
    if (member && finiteNumber(msg.rttMs) && msg.rttMs > 0) {
      const clamped = Math.min(2_000, Math.max(1, Math.round(msg.rttMs)))
      member.rttMs = member.rttMs > 0 ? Math.round(member.rttMs * 0.5 + clamped * 0.5) : clamped
    }
    safeSend(ws, {
      type: 'pong',
      clientTime: finiteNumber(msg.clientTime) ? msg.clientTime : 0,
      serverTime: now(),
    })
    return
  }
  if (msg.type === 'enter') {
    handleEnter(ws, msg)
    return
  }
  const room = ws._roomId ? rooms.get(ws._roomId) : null
  const member = room && ws._clientId ? room.members.get(ws._clientId) : null
  if (!room || !member || member.ws !== ws) {
    safeSend(ws, { type: 'error', code: 'NOT_ENTERED', message: '请先 enter' })
    return
  }
  handleStateOp(ws, room, member, msg)
}

const server = http.createServer((req, res) => {
  const pathname = new URL(req.url || '/', 'http://localhost').pathname
  if (req.method === 'GET' && pathname === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('ok')
    return
  }
  if (req.method === 'GET' && pathname === '/__stats') {
    /* 仅计数，不含任何房间内容 */
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ rooms: rooms.size, connections: connectionCount }))
    return
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
  res.end('not found')
})

const wss = new WebSocketServer({ server })

wss.on('connection', (ws) => {
  connectionCount += 1
  ws.isAlive = true
  ws.on('pong', () => { ws.isAlive = true })
  ws.on('message', (data) => {
    try { onMessage(ws, data.toString()) } catch { /* 异常消息不崩进程 */ }
  })
  ws.on('close', () => {
    connectionCount -= 1
    removeMember(ws)
  })
  ws.on('error', () => { /* close 会跟着来 */ })
})

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) { try { ws.terminate() } catch { /* ignore */ } continue }
    ws.isAlive = false
    try { ws.ping() } catch { /* ignore */ }
  }
}, PING_INTERVAL_MS)
if (heartbeat.unref) heartbeat.unref()

server.listen(PORT, HOST, () => {
  const addr = server.address()
  const p = typeof addr === 'object' && addr ? addr.port : PORT
  console.log(`watch-together listening on ws://${HOST}:${p}`)
  console.log(`WATCH_TOGETHER_LISTENING port=${p}`)
})

function shutdown() {
  clearInterval(heartbeat)
  for (const ws of wss.clients) { try { ws.terminate() } catch { /* ignore */ } }
  wss.close()
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 500).unref()
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
