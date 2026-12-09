import { DurableObject } from 'cloudflare:workers';

const MAX_PAYLOAD_BYTES = 16 * 1024;
const EMPTY_ROOM_TTL_MS = 10 * 60 * 1000;
const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_CODE_LENGTH = 6;
const VALID_KINDS = new Set(['play', 'pause', 'seek', 'rate']);

function parseIceServers(raw) {
  if (!raw) {
    return [{ urls: 'stun:stun.l.google.com:19302' }];
  }
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0) {
      return parsed;
    }
  } catch {
    // Fallback to Google STUN
  }
  return [{ urls: 'stun:stun.l.google.com:19302' }];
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
  try {
    ws.send(JSON.stringify(payload));
  } catch {
    // Socket may already be closing
  }
}

function sendError(ws, code, message) {
  sendJson(ws, { type: 'error', code, message });
}

function randomCodeChar() {
  const buf = new Uint32Array(1);
  const limit = Math.floor(0x100000000 / ROOM_CODE_ALPHABET.length) * ROOM_CODE_ALPHABET.length;
  let val;
  do {
    crypto.getRandomValues(buf);
    val = buf[0];
  } while (val >= limit);
  return ROOM_CODE_ALPHABET[val % ROOM_CODE_ALPHABET.length];
}

export class WatchPartyHub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
    this.ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS rooms (code TEXT PRIMARY KEY, state_json TEXT NOT NULL, empty_since INTEGER)',
    );
  }

  getIceServers() {
    return parseIceServers(this.env.ICE_SERVERS_JSON);
  }

  getMeta(ws) {
    return ws.deserializeAttachment() || { roomCode: null, peerId: null, name: null, clientId: null };
  }

  setMeta(ws, meta) {
    ws.serializeAttachment(meta);
  }

  loadRoom(code) {
    if (!code) return null;
    const rows = this.ctx.storage.sql
      .exec('SELECT state_json FROM rooms WHERE code = ?', code)
      .toArray();
    if (rows.length === 0) return null;
    try {
      return JSON.parse(rows[0].state_json);
    } catch {
      return null;
    }
  }

  saveRoom(room, emptySince = null) {
    this.ctx.storage.sql.exec(
      'INSERT OR REPLACE INTO rooms (code, state_json, empty_since) VALUES (?, ?, ?)',
      room.code,
      JSON.stringify(room),
      emptySince,
    );
  }

  deleteRoom(code) {
    this.ctx.storage.sql.exec('DELETE FROM rooms WHERE code = ?', code);
  }

  generateRoomCode() {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      let code = '';
      for (let i = 0; i < ROOM_CODE_LENGTH; i += 1) {
        code += randomCodeChar();
      }
      if (!this.loadRoom(code)) {
        return code;
      }
    }
    throw new Error('Unable to generate unique room code');
  }

  getRoomSockets(roomCode) {
    const matches = [];
    for (const ws of this.ctx.getWebSockets()) {
      const meta = this.getMeta(ws);
      if (meta.roomCode === roomCode && meta.peerId) {
        matches.push({ ws, meta });
      }
    }
    return matches;
  }

  buildSnapshot(room) {
    const s = room.snapshot;
    const bufferingList = Object.values(room.bufferingPeers || {});
    const isFrozenByBuffering = bufferingList.length > 0;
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
      bufferingPeers: bufferingList.map((p) => ({
        peerId: p.peerId,
        name: p.name,
      })),
    };
  }

  relayToOthers(roomCode, senderPeerId, payload) {
    for (const { ws, meta } of this.getRoomSockets(roomCode)) {
      if (meta.peerId !== senderPeerId) {
        sendJson(ws, payload);
      }
    }
  }

  broadcastToRoom(roomCode, payload) {
    for (const { ws } of this.getRoomSockets(roomCode)) {
      sendJson(ws, payload);
    }
  }

  async scheduleCleanupAlarm() {
    const nextExpiry = Date.now() + EMPTY_ROOM_TTL_MS;
    const currentAlarm = await this.ctx.storage.getAlarm();
    if (!currentAlarm || currentAlarm > nextExpiry) {
      await this.ctx.storage.setAlarm(nextExpiry);
    }
  }

  async alarm() {
    const cutoff = Date.now() - EMPTY_ROOM_TTL_MS;
    this.ctx.storage.sql.exec(
      'DELETE FROM rooms WHERE empty_since IS NOT NULL AND empty_since <= ?',
      cutoff,
    );
    const remaining = this.ctx.storage.sql
      .exec('SELECT MIN(empty_since) AS min_empty FROM rooms WHERE empty_since IS NOT NULL')
      .toArray();
    if (remaining.length > 0 && remaining[0].min_empty) {
      await this.ctx.storage.setAlarm(remaining[0].min_empty + EMPTY_ROOM_TTL_MS);
    }
  }

  async removePeerFromCurrentRoom(ws, notifyPartner = true) {
    const meta = this.getMeta(ws);
    if (!meta.roomCode || !meta.peerId) return;

    const roomCode = meta.roomCode;
    const removedPeerId = meta.peerId;
    const removedName = meta.name;

    this.setMeta(ws, { ...meta, roomCode: null, peerId: null });

    const room = this.loadRoom(roomCode);
    if (!room) return;

    const wasBuffering = Boolean(room.bufferingPeers && room.bufferingPeers[removedPeerId]);
    if (room.bufferingPeers) {
      delete room.bufferingPeers[removedPeerId];
    }
    if (wasBuffering && Object.keys(room.bufferingPeers || {}).length === 0 && room.snapshot.playing) {
      room.snapshot.updatedAtMs = Date.now();
    }

    const activeSockets = this.getRoomSockets(roomCode);
    if (room.hostPeerId === removedPeerId) {
      room.hostPeerId = activeSockets.length > 0 ? activeSockets[0].meta.peerId : null;
    }

    if (notifyPartner) {
      this.relayToOthers(roomCode, removedPeerId, {
        type: 'peer_left',
        name: removedName,
      });
    }

    const emptySince = activeSockets.length === 0 ? Date.now() : null;
    this.saveRoom(room, emptySince);
    if (emptySince !== null) {
      await this.scheduleCleanupAlarm();
    }
  }

  async handleCreateRoom(ws, msg) {
    await this.removePeerFromCurrentRoom(ws, true);

    const code = this.generateRoomCode();
    const peerId = crypto.randomUUID();
    const name = sanitizeString(msg.name, 'Host', 32);
    const clientId = sanitizeString(msg.clientId, '', 64);
    const url = sanitizeHttpUrl(msg.url);
    const title = sanitizeString(msg.title, '', 200);

    const room = {
      code,
      hostPeerId: peerId,
      bufferingPeers: {},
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
    };

    this.setMeta(ws, { roomCode: code, peerId, name, clientId });
    this.saveRoom(room, null);

    sendJson(ws, {
      type: 'room_created',
      code,
      peerId,
      isHost: true,
      iceServers: this.getIceServers(),
    });
  }

  async handleJoinRoom(ws, msg) {
    const code = sanitizeString(msg.code, '', 12).toUpperCase();
    const room = this.loadRoom(code);
    if (!room) {
      sendError(ws, 'ROOM_NOT_FOUND', `Room "${code}" does not exist or has expired.`);
      return;
    }

    const name = sanitizeString(msg.name, 'Guest', 32);
    const clientId = sanitizeString(msg.clientId, '', 64);

    let replacedSameClient = false;
    if (clientId) {
      for (const { ws: oldWs, meta: oldMeta } of this.getRoomSockets(code)) {
        if (oldMeta.clientId && oldMeta.clientId === clientId && oldWs !== ws) {
          this.setMeta(oldWs, { ...oldMeta, roomCode: null, peerId: null, replaced: true });
          if (room.bufferingPeers && room.bufferingPeers[oldMeta.peerId]) {
            delete room.bufferingPeers[oldMeta.peerId];
            if (Object.keys(room.bufferingPeers).length === 0 && room.snapshot.playing) {
              room.snapshot.updatedAtMs = Date.now();
            }
            this.relayToOthers(code, oldMeta.peerId, {
              type: 'buffering',
              from: oldMeta.peerId,
              name: oldMeta.name,
              isBuffering: false,
              time: room.snapshot.time,
            });
          }
          try {
            oldWs.close(1000, 'Replaced by reconnecting client');
          } catch {
            // Ignore
          }
          replacedSameClient = true;
          break;
        }
      }
    }

    const activeSockets = this.getRoomSockets(code).filter((item) => item.ws !== ws);
    if (activeSockets.length >= 2) {
      sendError(ws, 'ROOM_FULL', 'Room already has 2 people.');
      return;
    }

    await this.removePeerFromCurrentRoom(ws, true);

    const partnerEntry = activeSockets[0] || null;
    const peerId = crypto.randomUUID();

    if (!room.hostPeerId || activeSockets.length === 0 || (replacedSameClient && !partnerEntry)) {
      room.hostPeerId = peerId;
    } else if (replacedSameClient && partnerEntry && room.hostPeerId !== partnerEntry.meta.peerId) {
      room.hostPeerId = peerId;
    }
    const isHost = peerId === room.hostPeerId;

    this.setMeta(ws, { roomCode: code, peerId, name, clientId });
    this.saveRoom(room, null);

    sendJson(ws, {
      type: 'room_joined',
      code,
      peerId,
      isHost,
      partnerName: partnerEntry ? partnerEntry.meta.name : null,
      snapshot: this.buildSnapshot(room),
      iceServers: this.getIceServers(),
    });

    if (partnerEntry && !replacedSameClient) {
      sendJson(partnerEntry.ws, {
        type: 'peer_joined',
        name,
        isHost: partnerEntry.meta.peerId === room.hostPeerId,
      });
    }
  }

  handleStateUpdate(ws, msg) {
    const meta = this.getMeta(ws);
    const room = meta.roomCode ? this.loadRoom(meta.roomCode) : null;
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
    this.saveRoom(room, null);

    this.broadcastToRoom(room.code, {
      type: 'state_update',
      from: meta.peerId,
      seq: room.seq,
      kind: msg.kind,
      time: msg.time,
      playing: msg.playing,
      rate: msg.rate,
    });
  }

  handleSyncTick(ws, msg) {
    const meta = this.getMeta(ws);
    const room = meta.roomCode ? this.loadRoom(meta.roomCode) : null;
    if (!room) return;

    if (typeof msg.time !== 'number' || !Number.isFinite(msg.time) || msg.time < 0) return;
    if (typeof msg.playing !== 'boolean') return;
    if (typeof msg.rate !== 'number' || !Number.isFinite(msg.rate) || msg.rate <= 0 || msg.rate > 16) return;

    if (
      room.snapshot.playing &&
      msg.playing &&
      Object.keys(room.bufferingPeers || {}).length === 0 &&
      (msg.seq === undefined || msg.seq === room.seq)
    ) {
      room.snapshot.time = msg.time;
      room.snapshot.rate = msg.rate;
      room.snapshot.updatedAtMs = Date.now();
      this.saveRoom(room, null);
    }

    this.relayToOthers(room.code, meta.peerId, {
      type: 'sync_tick',
      from: meta.peerId,
      time: msg.time,
      playing: msg.playing,
      rate: msg.rate,
    });
  }

  handleBuffering(ws, msg) {
    const meta = this.getMeta(ws);
    const room = meta.roomCode ? this.loadRoom(meta.roomCode) : null;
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

    room.bufferingPeers = room.bufferingPeers || {};
    if (msg.isBuffering) {
      if (Object.keys(room.bufferingPeers).length === 0 && room.snapshot.playing) {
        room.snapshot.time = time;
        room.snapshot.updatedAtMs = Date.now();
      }
      room.bufferingPeers[meta.peerId] = { peerId: meta.peerId, name: meta.name, time };
    } else {
      delete room.bufferingPeers[meta.peerId];
      if (Object.keys(room.bufferingPeers).length === 0 && room.snapshot.playing) {
        room.snapshot.time = time;
        room.snapshot.updatedAtMs = Date.now();
      }
    }
    this.saveRoom(room, null);

    this.relayToOthers(room.code, meta.peerId, {
      type: 'buffering',
      from: meta.peerId,
      name: meta.name,
      isBuffering: msg.isBuffering,
      time,
    });
  }

  handleSyncEpisode(ws, msg) {
    const meta = this.getMeta(ws);
    const room = meta.roomCode ? this.loadRoom(meta.roomCode) : null;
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
    room.bufferingPeers = {};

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
    this.saveRoom(room, null);

    this.broadcastToRoom(room.code, {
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

  handleResyncRequest(ws) {
    const meta = this.getMeta(ws);
    const room = meta.roomCode ? this.loadRoom(meta.roomCode) : null;
    if (!room) {
      sendError(ws, 'NOT_IN_ROOM', 'Join a room first.');
      return;
    }
    sendJson(ws, this.buildSnapshot(room));
  }

  handleChat(ws, msg) {
    const meta = this.getMeta(ws);
    const room = meta.roomCode ? this.loadRoom(meta.roomCode) : null;
    if (!room) {
      sendError(ws, 'NOT_IN_ROOM', 'Join a room first.');
      return;
    }
    const text = sanitizeString(msg.text, '', 1000);
    if (!text) return;

    this.relayToOthers(room.code, meta.peerId, {
      type: 'chat',
      from: meta.peerId,
      name: meta.name,
      text,
    });
  }

  handleReaction(ws, msg) {
    const meta = this.getMeta(ws);
    const room = meta.roomCode ? this.loadRoom(meta.roomCode) : null;
    if (!room) {
      sendError(ws, 'NOT_IN_ROOM', 'Join a room first.');
      return;
    }
    const emoji = sanitizeString(msg.emoji, '', 16);
    if (!emoji) return;

    this.relayToOthers(room.code, meta.peerId, {
      type: 'reaction',
      from: meta.peerId,
      name: meta.name,
      emoji,
    });
  }

  handleRtcSignal(ws, msg) {
    const meta = this.getMeta(ws);
    const room = meta.roomCode ? this.loadRoom(meta.roomCode) : null;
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
      this.relayToOthers(room.code, meta.peerId, {
        type: msg.type,
        from: meta.peerId,
        sdp: { type: sdp.type, sdp: sdp.sdp },
      });
      return;
    }

    if (msg.type === 'rtc_ice') {
      const cand = msg.candidate;
      if (cand !== null && (!cand || typeof cand !== 'object' || typeof cand.candidate !== 'string')) {
        sendError(ws, 'INVALID_MESSAGE', 'Invalid rtc_ice candidate.');
        return;
      }
      this.relayToOthers(room.code, meta.peerId, {
        type: 'rtc_ice',
        from: meta.peerId,
        candidate: cand,
      });
    }
  }

  async fetch(request) {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('ok', {
        status: 200,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      });
    }

    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.ctx.acceptWebSocket(server);
    this.setMeta(server, { roomCode: null, peerId: null, name: null, clientId: null });

    return new Response(null, {
      status: 101,
      webSocket: client,
    });
  }

  async webSocketMessage(ws, data) {
    if (typeof data !== 'string') {
      sendError(ws, 'INVALID_MESSAGE', 'Binary messages are not supported.');
      return;
    }

    if (new TextEncoder().encode(data).length > MAX_PAYLOAD_BYTES) {
      sendError(ws, 'MESSAGE_TOO_LARGE', 'Message exceeds 16 KB limit.');
      return;
    }

    let msg;
    try {
      msg = JSON.parse(data);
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
        await this.handleCreateRoom(ws, msg);
        break;
      case 'join_room':
        await this.handleJoinRoom(ws, msg);
        break;
      case 'ping':
        if (typeof msg.t0 === 'number' && Number.isFinite(msg.t0)) {
          sendJson(ws, { type: 'pong', t0: msg.t0 });
        }
        break;
      case 'state_update':
        this.handleStateUpdate(ws, msg);
        break;
      case 'sync_tick':
        this.handleSyncTick(ws, msg);
        break;
      case 'buffering':
        this.handleBuffering(ws, msg);
        break;
      case 'sync_episode':
        this.handleSyncEpisode(ws, msg);
        break;
      case 'resync_request':
        this.handleResyncRequest(ws);
        break;
      case 'chat':
        this.handleChat(ws, msg);
        break;
      case 'reaction':
        this.handleReaction(ws, msg);
        break;
      case 'rtc_offer':
      case 'rtc_answer':
      case 'rtc_ice':
        this.handleRtcSignal(ws, msg);
        break;
      case 'leave':
        await this.removePeerFromCurrentRoom(ws, true);
        break;
      default:
        sendError(ws, 'UNKNOWN_TYPE', `Unknown message type: ${msg.type}`);
    }
  }

  async webSocketClose(ws) {
    const meta = this.getMeta(ws);
    if (!meta.replaced) {
      await this.removePeerFromCurrentRoom(ws, true);
    }
  }

  async webSocketError(ws) {
    const meta = this.getMeta(ws);
    if (!meta.replaced) {
      await this.removePeerFromCurrentRoom(ws, true);
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.headers.get('Upgrade')?.toLowerCase() === 'websocket') {
      const id = env.HUB.idFromName('global-hub');
      return env.HUB.get(id).fetch(request);
    }
    if (request.method === 'GET' && url.pathname === '/') {
      return new Response('ok', {
        status: 200,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      });
    }
    return new Response('Not found', {
      status: 404,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    });
  },
};
