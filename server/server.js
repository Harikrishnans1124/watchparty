const http = require('http');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');

const DEBUG = process.env.DEBUG !== 'false';
const PORT = Number(process.env.PORT) || 8080;
const MAX_PAYLOAD_BYTES = 16 * 1024;
const HEARTBEAT_INTERVAL_MS = 30_000;
const EMPTY_ROOM_TTL_MS = 10 * 60 * 1000;
const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_CODE_LENGTH = 6;
const VALID_KINDS = new Set(['play', 'pause', 'seek', 'rate']);

function log(...args) {
  if (DEBUG) {
    console.log('[WatchParty Server]', ...args);
  }
}

function parseIceServers() {
  const raw = process.env.ICE_SERVERS_JSON;
  if (!raw) {
    return [{ urls: 'stun:stun.l.google.com:19302' }];
  }
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0) {
      return parsed;
    }
  } catch (err) {
    console.warn('[WatchParty Server] Invalid ICE_SERVERS_JSON, falling back to Google STUN:', err.message);
  }
  return [{ urls: 'stun:stun.l.google.com:19302' }];
}

const iceServers = parseIceServers();
const rooms = new Map();

function generateRoomCode() {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    let code = '';
    for (let i = 0; i < ROOM_CODE_LENGTH; i += 1) {
      code += ROOM_CODE_ALPHABET[crypto.randomInt(ROOM_CODE_ALPHABET.length)];
    }
    if (!rooms.has(code)) {
      return code;
    }
  }
  throw new Error('Unable to generate unique room code');
}

function sanitizeString(value, fallback, maxLen) {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (!trimmed) return fallback;
  return trimmed.slice(0, maxLen);
}

function sanitizeHttpUrl(value, maxLen = 2048) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim().slice(0, maxLen);
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return trimmed;
    }
  } catch {
    // Invalid URL
  }
  return '';
}

function sendJson(ws, payload) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function sendError(ws, code, message) {
  sendJson(ws, { type: 'error', code, message });
}

function buildSnapshot(room) {
  const s = room.snapshot;
  const isFrozenByBuffering = room.bufferingPeers.size > 0;
  const elapsedMs = s.playing && !isFrozenByBuffering ? Math.max(0, Date.now() - s.updatedAtMs) : 0;
  return {
    type: 'snapshot',
    time: s.time,
    playing: s.playing,
    rate: s.rate,
    url: s.url,
    title: s.title || '',
    seq: s.seq,
    elapsedMs,
    bufferingPeers: Array.from(room.bufferingPeers.values()).map((p) => ({
      peerId: p.peerId,
      name: p.name,
    })),
  };
}

function relayToOthers(room, senderPeerId, payload) {
  for (const peer of room.peers.values()) {
    if (peer.peerId !== senderPeerId) {
      sendJson(peer.ws, payload);
    }
  }
}

function broadcastToRoom(room, payload) {
  for (const peer of room.peers.values()) {
    sendJson(peer.ws, payload);
  }
}

function scheduleRoomCleanup(room) {
  if (room.emptyTimer) {
    clearTimeout(room.emptyTimer);
  }
  room.emptyTimer = setTimeout(() => {
    if (room.peers.size === 0) {
      rooms.delete(room.code);
      log(`Deleted empty room ${room.code}`);
    }
  }, EMPTY_ROOM_TTL_MS);
}

function removePeerFromCurrentRoom(ws, notifyPartner = true) {
  const meta = ws._meta;
  if (!meta || !meta.roomCode || !meta.peerId) return;

  const room = rooms.get(meta.roomCode);
  const removedPeerId = meta.peerId;
  const removedName = meta.name;

  meta.roomCode = null;
  meta.peerId = null;

  if (!room) return;
  const existing = room.peers.get(removedPeerId);
  if (!existing || existing.ws !== ws) return;

  room.peers.delete(removedPeerId);
  const wasBuffering = room.bufferingPeers.delete(removedPeerId);
  if (wasBuffering && room.bufferingPeers.size === 0 && room.snapshot.playing) {
    room.snapshot.updatedAtMs = Date.now();
  }
  if (room.hostPeerId === removedPeerId) {
    const nextHost = room.peers.values().next().value;
    room.hostPeerId = nextHost ? nextHost.peerId : null;
  }
  log(`Peer ${removedName} (${removedPeerId}) left room ${room.code}. Remaining: ${room.peers.size}`);

  if (notifyPartner) {
    relayToOthers(room, removedPeerId, {
      type: 'peer_left',
      name: removedName,
    });
  }

  if (room.peers.size === 0) {
    scheduleRoomCleanup(room);
  }
}

function handleCreateRoom(ws, msg) {
  removePeerFromCurrentRoom(ws, true);

  const code = generateRoomCode();
  const peerId = crypto.randomUUID();
  const name = sanitizeString(msg.name, 'Host', 32);
  const clientId = sanitizeString(msg.clientId, '', 64);
  const url = sanitizeHttpUrl(msg.url);
  const title = sanitizeString(msg.title, '', 200);

  const room = {
    code,
    hostPeerId: peerId,
    peers: new Map(),
    bufferingPeers: new Map(),
    seq: 0,
    snapshot: {
      time: 0,
      playing: false,
      rate: 1,
      url,
      title,
      seq: 0,
      updatedAtMs: Date.now(),
    },
    emptyTimer: null,
  };

  room.peers.set(peerId, { peerId, clientId, name, ws });
  rooms.set(code, room);

  ws._meta = { roomCode: code, peerId, name, clientId };
  log(`Room created: ${code} by ${name} (${peerId})`);

  sendJson(ws, {
    type: 'room_created',
    code,
    peerId,
    isHost: true,
    iceServers,
  });
}

function handleJoinRoom(ws, msg) {
  const code = sanitizeString(msg.code, '', 12).toUpperCase();
  const room = rooms.get(code);
  if (!room) {
    sendError(ws, 'ROOM_NOT_FOUND', `Room "${code}" does not exist or has expired.`);
    return;
  }

  const name = sanitizeString(msg.name, 'Guest', 32);
  const clientId = sanitizeString(msg.clientId, '', 64);

  // If this client is reconnecting before the old socket timed out, replace the stale socket
  let replacedSameClient = false;
  if (clientId) {
    for (const [oldPeerId, oldPeer] of room.peers.entries()) {
      if (oldPeer.clientId && oldPeer.clientId === clientId && oldPeer.ws !== ws) {
        log(`Replacing stale socket for clientId ${clientId} in room ${code}`);
        room.peers.delete(oldPeerId);
        if (room.bufferingPeers.delete(oldPeerId)) {
          if (room.bufferingPeers.size === 0 && room.snapshot.playing) {
            room.snapshot.updatedAtMs = Date.now();
          }
          relayToOthers(room, oldPeerId, {
            type: 'buffering',
            from: oldPeerId,
            name: oldPeer.name,
            isBuffering: false,
            time: room.snapshot.time,
          });
        }
        oldPeer.ws._replaced = true;
        if (oldPeer.ws._meta) {
          oldPeer.ws._meta.roomCode = null;
          oldPeer.ws._meta.peerId = null;
        }
        try {
          oldPeer.ws.terminate();
        } catch {
          // Ignore socket termination error
        }
        replacedSameClient = true;
        break;
      }
    }
  }

  if (room.peers.size >= 2) {
    sendError(ws, 'ROOM_FULL', 'Room already has 2 people.');
    return;
  }

  removePeerFromCurrentRoom(ws, true);

  if (room.emptyTimer) {
    clearTimeout(room.emptyTimer);
    room.emptyTimer = null;
  }

  let partner = null;
  for (const p of room.peers.values()) {
    partner = p;
    break;
  }

  const peerId = crypto.randomUUID();
  if (!room.hostPeerId || room.peers.size === 0 || (replacedSameClient && !partner)) {
    room.hostPeerId = peerId;
  } else if (replacedSameClient && partner && room.hostPeerId !== partner.peerId) {
    room.hostPeerId = peerId;
  }
  const isHost = peerId === room.hostPeerId;

  room.peers.set(peerId, { peerId, clientId, name, ws });
  ws._meta = { roomCode: code, peerId, name, clientId };

  log(`Peer ${name} (${peerId}) joined room ${code} (replaced=${replacedSameClient}, isHost=${isHost})`);

  sendJson(ws, {
    type: 'room_joined',
    code,
    peerId,
    isHost,
    partnerName: partner ? partner.name : null,
    snapshot: buildSnapshot(room),
    iceServers,
  });

  if (partner && !replacedSameClient) {
    sendJson(partner.ws, {
      type: 'peer_joined',
      name,
      isHost: partner.peerId === room.hostPeerId,
    });
  }
}

function handleStateUpdate(ws, msg) {
  const meta = ws._meta;
  const room = meta?.roomCode ? rooms.get(meta.roomCode) : null;
  if (!room) {
    sendError(ws, 'NOT_IN_ROOM', 'Join a room first.');
    return;
  }

  if (!VALID_KINDS.has(msg.kind)) {
    sendError(ws, 'INVALID_MESSAGE', 'Invalid state_update kind.');
    return;
  }
  if (typeof msg.time !== 'number' || !Number.isFinite(msg.time) || msg.time < 0) {
    sendError(ws, 'INVALID_MESSAGE', 'Invalid state_update time.');
    return;
  }
  if (typeof msg.playing !== 'boolean') {
    sendError(ws, 'INVALID_MESSAGE', 'Invalid state_update playing flag.');
    return;
  }
  if (typeof msg.rate !== 'number' || !Number.isFinite(msg.rate) || msg.rate <= 0 || msg.rate > 16) {
    sendError(ws, 'INVALID_MESSAGE', 'Invalid state_update rate.');
    return;
  }

  room.seq += 1;
  room.snapshot = {
    time: msg.time,
    playing: msg.playing,
    rate: msg.rate,
    url: room.snapshot.url,
    title: room.snapshot.title,
    seq: room.seq,
    updatedAtMs: Date.now(),
  };

  const payload = {
    type: 'state_update',
    from: meta.peerId,
    seq: room.seq,
    kind: msg.kind,
    time: msg.time,
    playing: msg.playing,
    rate: msg.rate,
  };

  log(`Room ${room.code} seq=${room.seq} ${msg.kind} by ${meta.name}`, {
    time: msg.time.toFixed(2),
    playing: msg.playing,
    rate: msg.rate,
  });

  // Broadcast to all peers (sender uses matching `from` only to advance seq and clear in-flight state)
  broadcastToRoom(room, payload);
}

function handleSyncTick(ws, msg) {
  const meta = ws._meta;
  const room = meta?.roomCode ? rooms.get(meta.roomCode) : null;
  if (!room) return;

  if (typeof msg.time !== 'number' || !Number.isFinite(msg.time) || msg.time < 0) return;
  if (typeof msg.playing !== 'boolean') return;
  if (typeof msg.rate !== 'number' || !Number.isFinite(msg.rate) || msg.rate <= 0 || msg.rate > 16) return;

  // Never let an in-flight sync_tick flip a paused or buffering-frozen room
  if (
    room.snapshot.playing &&
    msg.playing &&
    room.bufferingPeers.size === 0 &&
    (msg.seq === undefined || msg.seq === room.seq)
  ) {
    room.snapshot.time = msg.time;
    room.snapshot.rate = msg.rate;
    room.snapshot.updatedAtMs = Date.now();
  }

  relayToOthers(room, meta.peerId, {
    type: 'sync_tick',
    from: meta.peerId,
    time: msg.time,
    playing: msg.playing,
    rate: msg.rate,
  });
}

function handleBuffering(ws, msg) {
  const meta = ws._meta;
  const room = meta?.roomCode ? rooms.get(meta.roomCode) : null;
  if (!room) {
    sendError(ws, 'NOT_IN_ROOM', 'Join a room first.');
    return;
  }

  if (typeof msg.isBuffering !== 'boolean') {
    sendError(ws, 'INVALID_MESSAGE', 'Invalid buffering flag.');
    return;
  }

  const time =
    typeof msg.time === 'number' && Number.isFinite(msg.time) && msg.time >= 0
      ? msg.time
      : room.snapshot.time;

  if (msg.isBuffering) {
    if (room.bufferingPeers.size === 0 && room.snapshot.playing) {
      room.snapshot.time = time;
      room.snapshot.updatedAtMs = Date.now();
    }
    room.bufferingPeers.set(meta.peerId, { peerId: meta.peerId, name: meta.name, time });
  } else {
    room.bufferingPeers.delete(meta.peerId);
    if (room.bufferingPeers.size === 0 && room.snapshot.playing) {
      room.snapshot.time = time;
      room.snapshot.updatedAtMs = Date.now();
    }
  }

  log(`Room ${room.code} buffering=${msg.isBuffering} by ${meta.name} at ${time.toFixed(2)}`);

  relayToOthers(room, meta.peerId, {
    type: 'buffering',
    from: meta.peerId,
    name: meta.name,
    isBuffering: msg.isBuffering,
    time,
  });
}

function handleSyncEpisode(ws, msg) {
  const meta = ws._meta;
  const room = meta?.roomCode ? rooms.get(meta.roomCode) : null;
  if (!room) {
    sendError(ws, 'NOT_IN_ROOM', 'Join a room first.');
    return;
  }

  const url = sanitizeHttpUrl(msg.url);
  if (!url) {
    sendError(ws, 'INVALID_MESSAGE', 'Sync Episode requires a valid http(s) URL.');
    return;
  }

  const title = sanitizeString(msg.title, url, 200);
  const prevUrl = room.snapshot.url;
  const hasExplicitPlayback =
    typeof msg.time === 'number' &&
    Number.isFinite(msg.time) &&
    msg.time >= 0 &&
    typeof msg.playing === 'boolean';

  room.seq += 1;
  room.bufferingPeers.clear();

  if (hasExplicitPlayback) {
    const rate =
      typeof msg.rate === 'number' && Number.isFinite(msg.rate) && msg.rate > 0 && msg.rate <= 16
        ? msg.rate
        : 1;
    room.snapshot = {
      time: msg.time,
      playing: msg.playing,
      rate,
      url,
      title,
      seq: room.seq,
      updatedAtMs: Date.now(),
    };
  } else if (url !== prevUrl) {
    room.snapshot = {
      time: 0,
      playing: false,
      rate: 1,
      url,
      title,
      seq: room.seq,
      updatedAtMs: Date.now(),
    };
  } else {
    room.snapshot.url = url;
    room.snapshot.title = title;
    room.snapshot.seq = room.seq;
    room.snapshot.updatedAtMs = Date.now();
  }

  log(`Room ${room.code} seq=${room.seq} sync_episode by ${meta.name}:`, { url, title });

  broadcastToRoom(room, {
    type: 'sync_episode',
    from: meta.peerId,
    name: meta.name,
    url,
    title,
    seq: room.seq,
    time: room.snapshot.time,
    playing: room.snapshot.playing,
    rate: room.snapshot.rate,
  });
}

function handleResyncRequest(ws) {
  const meta = ws._meta;
  const room = meta?.roomCode ? rooms.get(meta.roomCode) : null;
  if (!room) {
    sendError(ws, 'NOT_IN_ROOM', 'Join a room first.');
    return;
  }
  const snap = buildSnapshot(room);
  log(`Resync snapshot sent to ${meta.name} in ${room.code}`, snap);
  sendJson(ws, snap);
}

function handleChat(ws, msg) {
  const meta = ws._meta;
  const room = meta?.roomCode ? rooms.get(meta.roomCode) : null;
  if (!room) {
    sendError(ws, 'NOT_IN_ROOM', 'Join a room first.');
    return;
  }
  const text = sanitizeString(msg.text, '', 1000);
  if (!text) return;

  relayToOthers(room, meta.peerId, {
    type: 'chat',
    from: meta.peerId,
    name: meta.name,
    text,
  });
}

function handleReaction(ws, msg) {
  const meta = ws._meta;
  const room = meta?.roomCode ? rooms.get(meta.roomCode) : null;
  if (!room) {
    sendError(ws, 'NOT_IN_ROOM', 'Join a room first.');
    return;
  }
  const emoji = sanitizeString(msg.emoji, '', 16);
  if (!emoji) return;

  log(`Room ${room.code} reaction ${emoji} by ${meta.name}`);
  relayToOthers(room, meta.peerId, {
    type: 'reaction',
    from: meta.peerId,
    name: meta.name,
    emoji,
  });
}

function handleRtcSignal(ws, msg) {
  const meta = ws._meta;
  const room = meta?.roomCode ? rooms.get(meta.roomCode) : null;
  if (!room) {
    sendError(ws, 'NOT_IN_ROOM', 'Join a room first.');
    return;
  }

  if (msg.type === 'rtc_offer' || msg.type === 'rtc_answer') {
    const expectedType = msg.type === 'rtc_offer' ? 'offer' : 'answer';
    const sdp = msg.sdp;
    if (
      !sdp ||
      typeof sdp !== 'object' ||
      sdp.type !== expectedType ||
      typeof sdp.sdp !== 'string' ||
      !sdp.sdp
    ) {
      sendError(ws, 'INVALID_MESSAGE', `Invalid ${msg.type} payload.`);
      return;
    }
    log(`Room ${room.code} ${msg.type} from ${meta.name}`);
    relayToOthers(room, meta.peerId, {
      type: msg.type,
      from: meta.peerId,
      sdp: { type: sdp.type, sdp: sdp.sdp },
    });
    return;
  }

  if (msg.type === 'rtc_ice') {
    const cand = msg.candidate;
    if (
      cand !== null &&
      (!cand || typeof cand !== 'object' || typeof cand.candidate !== 'string')
    ) {
      sendError(ws, 'INVALID_MESSAGE', 'Invalid rtc_ice candidate.');
      return;
    }
    relayToOthers(room, meta.peerId, {
      type: 'rtc_ice',
      from: meta.peerId,
      candidate: cand,
    });
  }
}

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('ok');
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not found');
});

const wss = new WebSocketServer({
  server,
  maxPayload: MAX_PAYLOAD_BYTES,
});

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws._replaced = false;
  ws._meta = { roomCode: null, peerId: null, name: null, clientId: null };
  log('WebSocket client connected');

  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      sendError(ws, 'INVALID_MESSAGE', 'Binary messages are not supported.');
      return;
    }

    const raw = data.toString('utf8');
    if (Buffer.byteLength(raw, 'utf8') > MAX_PAYLOAD_BYTES) {
      sendError(ws, 'MESSAGE_TOO_LARGE', 'Message exceeds 16 KB limit.');
      return;
    }

    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      sendError(ws, 'INVALID_JSON', 'Malformed JSON.');
      return;
    }

    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') {
      sendError(ws, 'INVALID_MESSAGE', 'Message must be an object with a string type.');
      return;
    }

    switch (msg.type) {
      case 'create_room':
        handleCreateRoom(ws, msg);
        break;
      case 'join_room':
        handleJoinRoom(ws, msg);
        break;
      case 'ping':
        if (typeof msg.t0 === 'number' && Number.isFinite(msg.t0)) {
          sendJson(ws, { type: 'pong', t0: msg.t0 });
        }
        break;
      case 'state_update':
        handleStateUpdate(ws, msg);
        break;
      case 'sync_tick':
        handleSyncTick(ws, msg);
        break;
      case 'buffering':
        handleBuffering(ws, msg);
        break;
      case 'sync_episode':
        handleSyncEpisode(ws, msg);
        break;
      case 'resync_request':
        handleResyncRequest(ws);
        break;
      case 'chat':
        handleChat(ws, msg);
        break;
      case 'reaction':
        handleReaction(ws, msg);
        break;
      case 'rtc_offer':
      case 'rtc_answer':
      case 'rtc_ice':
        handleRtcSignal(ws, msg);
        break;
      case 'leave':
        removePeerFromCurrentRoom(ws, true);
        break;
      default:
        sendError(ws, 'UNKNOWN_TYPE', `Unknown message type: ${msg.type}`);
    }
  });

  ws.on('close', () => {
    log('WebSocket client closed', { replaced: ws._replaced, meta: ws._meta });
    if (!ws._replaced) {
      removePeerFromCurrentRoom(ws, true);
    }
  });

  ws.on('error', (err) => {
    log('WebSocket error:', err.message);
  });
});

const heartbeatTimer = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      log('Terminating unresponsive client');
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, HEARTBEAT_INTERVAL_MS);

wss.on('close', () => {
  clearInterval(heartbeatTimer);
});

server.listen(PORT, () => {
  log(`Listening on http://localhost:${PORT} (ws://localhost:${PORT})`);
});
