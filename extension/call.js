const CFG = globalThis.WATCH_PARTY_CONFIG || {};
const DEBUG = Boolean(CFG.DEBUG);
const DEFAULT_SERVER_URL = CFG.DEFAULT_SERVER_URL || 'ws://localhost:8080';
const BUILD_ID = CFG.BUILD_ID || 'unknown';
const BACKOFF_MS = [1000, 2000, 4000, 10000];
const PING_INTERVAL_MS = 5000;
const WAKING_THRESHOLD_MS = 4000;
const MAX_CHAT_HISTORY = 200;

const statusVal = document.getElementById('statusVal');
const serverVal = document.getElementById('serverVal');
const roomVal = document.getElementById('roomVal');
const partnerVal = document.getElementById('partnerVal');
const latencyVal = document.getElementById('latencyVal');
const boundVal = document.getElementById('boundVal');
const logBox = document.getElementById('log');

function getOrCreateClientId() {
  try {
    let id = sessionStorage.getItem('wp_client_id');
    if (!id) {
      id = crypto.randomUUID();
      sessionStorage.setItem('wp_client_id', id);
    }
    return id;
  } catch {
    return crypto.randomUUID();
  }
}

const clientId = getOrCreateClientId();

let ws = null;
let serverUrl = DEFAULT_SERVER_URL;
let connectionState = 'disconnected'; // disconnected | connecting | waking | connected | reconnecting
let intentionalClose = false;
let reconnectAttempt = 0;
let reconnectTimer = null;
let wakingTimer = null;
let pingTimer = null;

let roomCode = null;
let peerId = null;
let myName = 'You';
let partnerName = null;
let partnerOnline = false;
let lastError = '';
let pendingCommand = null; // { kind: 'create' | 'join', name, code, url }
let pendingReply = null;

let lastSeq = 0;
let inFlightUpdates = 0;
let lastAppliedStateAt = 0;
let roomPlaying = false;
let roomRate = 1;
let localBuffering = false;
let partnerBuffering = false;
let partnerBufferingName = null;
let pausedForPartnerBuffering = false;
let pendingEpisode = null;
let pendingManualResyncReply = null;
let rttSamples = [];
let rttMs = null;
let latencySec = 0;
let bindingInfo = { tabId: null, frameId: null, title: '', url: '', videoInfo: null };
let messages = [];

function log(message, data) {
  const time = new Date().toLocaleTimeString();
  const text = data !== undefined ? `${time} ${message} ${JSON.stringify(data)}` : `${time} ${message}`;
  if (DEBUG) {
    if (data !== undefined) {
      console.log(`[WatchParty][call] ${message}`, data);
    } else {
      console.log(`[WatchParty][call] ${message}`);
    }
  }
  const line = document.createElement('div');
  line.textContent = text;
  logBox.appendChild(line);
  logBox.scrollTop = logBox.scrollHeight;
  while (logBox.childElementCount > 150) {
    logBox.removeChild(logBox.firstElementChild);
  }
}

function formatTime(seconds) {
  const s = Math.max(0, Math.floor(seconds || 0));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function addUiMessage(entry) {
  messages.push({
    id: crypto.randomUUID(),
    ts: Date.now(),
    ...entry,
  });
  if (messages.length > MAX_CHAT_HISTORY) {
    messages = messages.slice(-MAX_CHAT_HISTORY);
  }
}

function addSystemNotice(text) {
  addUiMessage({ kind: 'system', text });
  broadcastUiState();
}

function isHttpUrl(url) {
  if (typeof url !== 'string') return false;
  try {
    const parsed = new URL(url.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function resetRoomSyncState() {
  roomPlaying = false;
  roomRate = 1;
  localBuffering = false;
  partnerBuffering = false;
  partnerBufferingName = null;
  pausedForPartnerBuffering = false;
  pendingEpisode = null;
}

function resolveManualResync(result) {
  if (pendingManualResyncReply) {
    const fn = pendingManualResyncReply;
    pendingManualResyncReply = null;
    fn(result);
  }
}

function setVideoBufferingBanner(text) {
  forwardToBoundContent({
    type: 'set_buffering_banner',
    text: text || '',
  });
}

function getUiState() {
  return {
    connectionState,
    serverUrl,
    roomCode,
    peerId,
    myName,
    partnerName,
    partnerOnline,
    rttMs,
    lastError,
    binding: bindingInfo,
    localBuffering,
    partnerBuffering,
    partnerBufferingName,
    pendingEpisode,
    messages,
  };
}

function renderDashboard() {
  statusVal.textContent = connectionState;
  serverVal.textContent = serverUrl;
  roomVal.textContent = roomCode || '-';
  partnerVal.textContent = partnerName
    ? `${partnerName} (${partnerOnline ? 'online' : 'offline'})`
    : '-';
  latencyVal.textContent = rttMs !== null ? `${Math.round(rttMs)} ms` : '-';
  boundVal.textContent =
    bindingInfo.tabId !== null
      ? `${bindingInfo.title || `Tab ${bindingInfo.tabId}`} (frame=${bindingInfo.frameId ?? 'pending'})`
      : 'none';
}

function broadcastUiState() {
  renderDashboard();
  chrome.runtime.sendMessage({
    target: 'sidepanel',
    type: 'ui_state_update',
    state: getUiState(),
  }).catch(() => {});
}

function updateLatencySample(rtt) {
  rttSamples.push(rtt);
  if (rttSamples.length > 5) {
    rttSamples.shift();
  }
  const sorted = [...rttSamples].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  rttMs = median;
  latencySec = median / 2000;
  broadcastUiState();
}

function sendWs(payload) {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    log('Cannot send WS message, socket not open:', payload.type);
    return false;
  }
  ws.send(JSON.stringify(payload));
  return true;
}

function clearTimers() {
  clearTimeout(reconnectTimer);
  clearTimeout(wakingTimer);
  clearInterval(pingTimer);
  reconnectTimer = null;
  wakingTimer = null;
  pingTimer = null;
}

function startPingLoop() {
  clearInterval(pingTimer);
  sendWs({ type: 'ping', t0: Date.now() });
  pingTimer = setInterval(() => {
    sendWs({ type: 'ping', t0: Date.now() });
  }, PING_INTERVAL_MS);
}

function resolvePendingReply(result) {
  if (pendingReply) {
    const fn = pendingReply;
    pendingReply = null;
    fn(result);
  }
}

async function forwardToBoundContent(payload) {
  try {
    const resp = await chrome.runtime.sendMessage({
      ...payload,
      target: 'background',
    });
    if (resp && !resp.ok && payload.type === 'apply_remote_state') {
      log(`Content apply failed (${payload.kind}):`, resp.error || 'unknown error');
      addSystemNotice(`Could not control video (${resp.error || 'not bound'}). Click "Bind This Tab" on your video.`);
    } else if (payload.type === 'apply_remote_state') {
      log(`Content apply ok (${payload.kind}):`, resp);
    }
  } catch (err) {
    log('Failed forwarding to background:', err?.message);
  }
}

function describeAction(actor, kind, time, rate) {
  const at = formatTime(time);
  switch (kind) {
    case 'play':
      return `${actor} played at ${at}`;
    case 'pause':
      return `${actor} paused at ${at}`;
    case 'seek':
      return `${actor} seeked to ${at}`;
    case 'rate':
      return `${actor} changed speed to ${rate}x`;
    default:
      return `${actor} updated playback`;
  }
}

function handleServerMessage(msg) {
  switch (msg.type) {
    case 'pong': {
      if (typeof msg.t0 === 'number') {
        const rtt = Math.max(0, Date.now() - msg.t0);
        updateLatencySample(rtt);
      }
      break;
    }

    case 'room_created': {
      pendingCommand = null;
      roomCode = msg.code;
      peerId = msg.peerId;
      partnerName = null;
      partnerOnline = false;
      lastSeq = 0;
      inFlightUpdates = 0;
      lastError = '';
      messages = [];
      resetRoomSyncState();
      setVideoBufferingBanner('');
      addSystemNotice(`Room ${roomCode} created. Share the code to invite your partner.`);
      log('Room created:', { roomCode, peerId });
      resolvePendingReply({ ok: true, state: getUiState() });
      break;
    }

    case 'room_joined': {
      const wasReconnect = roomCode === (msg.code || pendingCommand?.code);
      roomCode = msg.code || pendingCommand?.code || roomCode;
      pendingCommand = null;
      peerId = msg.peerId;
      partnerName = msg.partnerName || null;
      partnerOnline = Boolean(msg.partnerName);
      lastError = '';
      inFlightUpdates = 0;

      if (!wasReconnect) {
        messages = [];
        lastSeq = 0;
        resetRoomSyncState();
        setVideoBufferingBanner('');
        if (isHttpUrl(msg.snapshot?.url) && msg.snapshot.url !== bindingInfo?.url) {
          pendingEpisode = {
            url: msg.snapshot.url,
            title: msg.snapshot.title || msg.snapshot.url,
            fromName: partnerName || 'Partner',
          };
        }
        addSystemNotice(
          partnerName
            ? `Joined room ${roomCode} with ${partnerName}.`
            : `Joined room ${roomCode}. Waiting for partner…`,
        );
      } else {
        addSystemNotice('Reconnected to room.');
      }

      if (msg.snapshot) {
        applyIncomingSnapshot(msg.snapshot);
      }

      log('Room joined:', { roomCode, peerId, partnerName });
      resolvePendingReply({ ok: true, state: getUiState() });
      break;
    }

    case 'peer_joined': {
      partnerName = msg.name || 'Partner';
      partnerOnline = true;
      addSystemNotice(`${partnerName} joined the room.`);
      log('Partner joined:', partnerName);
      break;
    }

    case 'peer_left': {
      const leftName = msg.name || partnerName || 'Partner';
      partnerOnline = false;
      if (partnerBuffering || pausedForPartnerBuffering) {
        partnerBuffering = false;
        partnerBufferingName = null;
        pausedForPartnerBuffering = false;
        setVideoBufferingBanner('');
      }
      addSystemNotice(`${leftName} left the room.`);
      log('Partner left:', leftName);
      break;
    }

    case 'state_update': {
      if (msg.from === peerId) {
        lastSeq = Math.max(lastSeq, msg.seq || 0);
        inFlightUpdates = Math.max(0, inFlightUpdates - 1);
        log('Own state_update acknowledged seq=', msg.seq);
        return;
      }

      if (inFlightUpdates > 0) {
        log(`Ignoring incoming state_update seq=${msg.seq} while ${inFlightUpdates} local update(s) in flight.`);
        return;
      }
      if (typeof msg.seq === 'number' && msg.seq <= lastSeq) {
        log(`Ignoring stale state_update seq=${msg.seq} <= lastSeq=${lastSeq}`);
        return;
      }

      lastSeq = msg.seq;
      lastAppliedStateAt = Date.now();
      roomPlaying = Boolean(msg.playing);
      roomRate = typeof msg.rate === 'number' && msg.rate > 0 ? msg.rate : 1;
      const targetTime = roomPlaying ? msg.time + latencySec * roomRate : msg.time;

      let effectivePlaying = roomPlaying;
      if (partnerBuffering && roomPlaying) {
        pausedForPartnerBuffering = true;
        effectivePlaying = false;
      } else if (!roomPlaying) {
        pausedForPartnerBuffering = false;
        setVideoBufferingBanner('');
      }

      forwardToBoundContent({
        type: 'apply_remote_state',
        kind: msg.kind,
        targetTime,
        playing: effectivePlaying,
        rate: roomRate,
      });

      log(`Applied remote ${msg.kind} from ${partnerName || 'Partner'}`, {
        seq: msg.seq,
        targetTime: Number(targetTime.toFixed(2)),
        playing: roomPlaying,
        effectivePlaying,
        rate: roomRate,
      });
      addSystemNotice(describeAction(partnerName || 'Partner', msg.kind, msg.time, roomRate));
      break;
    }

    case 'buffering': {
      if (msg.from === peerId) return;
      const wasPartnerBuffering = partnerBuffering;
      const isBuf = Boolean(msg.isBuffering);
      const actorName = msg.name || partnerName || 'Partner';
      partnerBuffering = isBuf;
      partnerBufferingName = isBuf ? actorName : null;

      if (isBuf) {
        log(`Partner ${actorName} started buffering at`, msg.time);
        if (roomPlaying && !localBuffering) {
          pausedForPartnerBuffering = true;
          lastAppliedStateAt = Date.now();
          forwardToBoundContent({
            type: 'apply_remote_state',
            kind: 'buffering_wait',
            playing: false,
            rate: roomRate,
          });
          setVideoBufferingBanner(`Waiting for ${actorName} to buffer…`);
        } else if (roomPlaying) {
          setVideoBufferingBanner(`Waiting for ${actorName} to buffer…`);
        }
        if (!wasPartnerBuffering) {
          addSystemNotice(`Waiting for ${actorName} to buffer…`);
        } else {
          broadcastUiState();
        }
      } else {
        log(`Partner ${actorName} finished buffering at`, msg.time);
        setVideoBufferingBanner('');
        if (!localBuffering && roomPlaying && pausedForPartnerBuffering) {
          pausedForPartnerBuffering = false;
          lastAppliedStateAt = Date.now();
          const targetTime =
            typeof msg.time === 'number' && Number.isFinite(msg.time)
              ? msg.time + latencySec * roomRate
              : undefined;
          forwardToBoundContent({
            type: 'apply_remote_state',
            kind: 'buffering_resume',
            targetTime,
            playing: true,
            rate: roomRate,
          });
          if (wasPartnerBuffering) {
            addSystemNotice(`${actorName} finished buffering — resuming.`);
          } else {
            broadcastUiState();
          }
        } else {
          pausedForPartnerBuffering = false;
          broadcastUiState();
        }
      }
      break;
    }

    case 'sync_episode': {
      if (msg.from === peerId) {
        lastSeq = Math.max(lastSeq, msg.seq || 0);
        log('Own sync_episode acknowledged seq=', msg.seq);
        return;
      }

      if (typeof msg.seq === 'number') {
        lastSeq = Math.max(lastSeq, msg.seq);
      }
      if (typeof msg.playing === 'boolean') {
        roomPlaying = msg.playing;
      }
      if (typeof msg.rate === 'number' && msg.rate > 0) {
        roomRate = msg.rate;
      }
      partnerBuffering = false;
      partnerBufferingName = null;
      pausedForPartnerBuffering = false;
      setVideoBufferingBanner('');

      const fromName = msg.name || partnerName || 'Partner';
      const title = msg.title || msg.url;
      pendingEpisode = {
        url: msg.url,
        title,
        fromName,
      };
      log('Received sync_episode:', pendingEpisode);
      addSystemNotice(`${fromName} shared episode: ${title}`);
      break;
    }

    case 'snapshot': {
      applyIncomingSnapshot(msg);
      break;
    }

    case 'sync_tick': {
      if (inFlightUpdates > 0 || Date.now() - lastAppliedStateAt < 1500) {
        return;
      }
      const targetTime = msg.playing ? msg.time + latencySec * msg.rate : msg.time;
      forwardToBoundContent({
        type: 'apply_drift_tick',
        targetTime,
        playing: msg.playing,
        rate: msg.rate,
      });
      break;
    }

    case 'chat': {
      addUiMessage({
        kind: 'chat',
        mine: false,
        sender: msg.name || partnerName || 'Partner',
        text: msg.text,
      });
      broadcastUiState();
      break;
    }

    case 'error': {
      lastError = msg.message || msg.code || 'Server error';
      log('Server error:', msg);
      if (msg.code === 'ROOM_NOT_FOUND' || (msg.code === 'ROOM_FULL' && !roomCode)) {
        roomCode = null;
        partnerOnline = false;
        pendingCommand = null;
        intentionalClose = true;
        if (ws) ws.close();
      }
      resolvePendingReply({ ok: false, error: lastError, code: msg.code });
      broadcastUiState();
      break;
    }

    default:
      log('Unhandled server message:', msg);
  }
}

function applyIncomingSnapshot(snap) {
  const manualResync = Boolean(pendingManualResyncReply);
  if (typeof snap.seq === 'number' && snap.seq < lastSeq) {
    log(`Ignoring stale snapshot seq=${snap.seq} < lastSeq=${lastSeq}`);
    resolveManualResync({ ok: true, stale: true, state: getUiState() });
    return;
  }

  lastSeq = snap.seq || 0;
  roomPlaying = Boolean(snap.playing);
  roomRate = typeof snap.rate === 'number' && snap.rate > 0 ? snap.rate : 1;

  const otherBuffering = Array.isArray(snap.bufferingPeers)
    ? snap.bufferingPeers.find((p) => p && p.peerId !== peerId)
    : null;

  if (otherBuffering) {
    partnerBuffering = true;
    partnerBufferingName = otherBuffering.name || partnerName || 'Partner';
    pausedForPartnerBuffering = roomPlaying;
    setVideoBufferingBanner(roomPlaying ? `Waiting for ${partnerBufferingName} to buffer…` : '');
  } else {
    partnerBuffering = false;
    partnerBufferingName = null;
    pausedForPartnerBuffering = false;
    setVideoBufferingBanner('');
  }

  // Skip applying an untouched initial room snapshot so a freshly opened player isn't force-seeked to 0
  if (lastSeq === 0 && !roomPlaying && (snap.time || 0) === 0) {
    if (manualResync) {
      addSystemNotice('Room is at 0:00 (paused).');
    } else {
      broadcastUiState();
    }
    resolveManualResync({ ok: true, state: getUiState() });
    return;
  }

  lastAppliedStateAt = Date.now();
  const elapsedSec = roomPlaying && !otherBuffering ? (snap.elapsedMs || 0) / 1000 : 0;
  const targetTime = roomPlaying
    ? snap.time + (elapsedSec + latencySec) * roomRate
    : snap.time;
  const effectivePlaying = roomPlaying && !otherBuffering;

  log('Applying snapshot:', {
    seq: snap.seq,
    rawTime: snap.time,
    elapsedMs: snap.elapsedMs,
    latencySec: latencySec.toFixed(3),
    targetTime: targetTime.toFixed(2),
    playing: roomPlaying,
    effectivePlaying,
    partnerBuffering,
  });

  forwardToBoundContent({
    type: 'apply_remote_state',
    kind: 'snapshot',
    targetTime,
    playing: effectivePlaying,
    rate: roomRate,
  });

  if (manualResync) {
    addSystemNotice(
      otherBuffering
        ? `Resynced to ${formatTime(targetTime)} (waiting for ${partnerBufferingName} to buffer…).`
        : `Resynced to ${formatTime(targetTime)} (${roomPlaying ? 'playing' : 'paused'}).`,
    );
  } else {
    broadcastUiState();
  }
  resolveManualResync({ ok: true, state: getUiState() });
}

function connectSocket(targetUrl) {
  clearTimers();
  if (ws) {
    intentionalClose = true;
    try {
      ws.close();
    } catch {
      // Ignore
    }
    ws = null;
  }

  serverUrl = targetUrl;
  intentionalClose = false;
  lastError = '';
  connectionState = reconnectAttempt > 0 ? 'reconnecting' : 'connecting';
  broadcastUiState();

  wakingTimer = setTimeout(() => {
    if (connectionState === 'connecting' || connectionState === 'reconnecting') {
      connectionState = 'waking';
      broadcastUiState();
    }
  }, WAKING_THRESHOLD_MS);

  log(`Connecting WebSocket to ${serverUrl} (attempt=${reconnectAttempt})...`);
  let socket;
  try {
    socket = new WebSocket(serverUrl);
  } catch (err) {
    clearTimeout(wakingTimer);
    connectionState = 'disconnected';
    lastError = `Invalid Server URL: ${err.message}`;
    resolvePendingReply({ ok: false, error: lastError });
    broadcastUiState();
    return;
  }

  ws = socket;

  socket.addEventListener('open', () => {
    if (ws !== socket) return;
    clearTimeout(wakingTimer);
    reconnectAttempt = 0;
    connectionState = 'connected';
    lastError = '';
    log('WebSocket connected.');
    startPingLoop();

    if (pendingCommand) {
      if (pendingCommand.kind === 'create') {
        sendWs({
          type: 'create_room',
          name: pendingCommand.name,
          clientId,
          url: pendingCommand.url || '',
          title: pendingCommand.title || '',
        });
      } else if (pendingCommand.kind === 'join') {
        sendWs({
          type: 'join_room',
          code: pendingCommand.code,
          name: pendingCommand.name,
          clientId,
        });
      }
    } else if (roomCode) {
      // Re-join same room after transient WebSocket drop
      sendWs({
        type: 'join_room',
        code: roomCode,
        name: myName,
        clientId,
      });
    }

    broadcastUiState();
  });

  socket.addEventListener('message', (event) => {
    if (ws !== socket) return;
    try {
      const msg = JSON.parse(event.data);
      handleServerMessage(msg);
    } catch (err) {
      log('Failed to parse server JSON:', err.message);
    }
  });

  socket.addEventListener('close', (event) => {
    if (ws !== socket) return;
    clearTimers();
    ws = null;
    log('WebSocket closed:', { code: event.code, reason: event.reason, intentionalClose });

    if (intentionalClose) {
      connectionState = 'disconnected';
      broadcastUiState();
      return;
    }

    if (pendingReply) {
      pendingCommand = null;
      lastError = 'Could not reach server. Check Server URL and ensure server is running.';
      resolvePendingReply({ ok: false, error: lastError });
    }
    resolveManualResync({ ok: false, error: 'Connection lost during resync.' });

    if (roomCode) {
      const delay = BACKOFF_MS[Math.min(reconnectAttempt, BACKOFF_MS.length - 1)];
      reconnectAttempt += 1;
      connectionState = 'reconnecting';
      broadcastUiState();
      log(`Reconnecting in ${delay}ms...`);
      reconnectTimer = setTimeout(() => {
        connectSocket(serverUrl);
      }, delay);
    } else {
      pendingCommand = null;
      connectionState = 'disconnected';
      broadcastUiState();
    }
  });

  socket.addEventListener('error', () => {
    log('WebSocket error event.');
  });
}

function leaveRoom() {
  intentionalClose = true;
  pendingCommand = null;
  clearTimers();
  resolveManualResync({ ok: false, error: 'Left room.' });
  setVideoBufferingBanner('');
  if (ws && ws.readyState === WebSocket.OPEN) {
    sendWs({ type: 'leave' });
  }
  if (ws) {
    try {
      ws.close();
    } catch {
      // Ignore
    }
    ws = null;
  }
  roomCode = null;
  peerId = null;
  partnerName = null;
  partnerOnline = false;
  lastSeq = 0;
  inFlightUpdates = 0;
  resetRoomSyncState();
  rttSamples = [];
  rttMs = null;
  latencySec = 0;
  connectionState = 'disconnected';
  lastError = '';
  messages = [];
  broadcastUiState();
}

function startRoomAction(command, sendResponse) {
  myName = (command.name || 'You').trim() || 'You';
  const nextUrl = (command.serverUrl || serverUrl || DEFAULT_SERVER_URL).trim();
  chrome.storage.local.set({ serverUrl: nextUrl, userName: myName }).catch(() => {});

  pendingCommand = command;
  reconnectAttempt = 0;
  resolvePendingReply({ ok: false, error: 'Superseded by new request.' });
  pendingReply = sendResponse;

  connectSocket(nextUrl);
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== 'call') return false;

  switch (msg.type) {
    case 'ping_call':
      sendResponse({ ok: true });
      return false;

    case 'get_ui_state':
      sendResponse({ ok: true, state: getUiState() });
      return false;

    case 'set_server_url':
      serverUrl = (msg.serverUrl || DEFAULT_SERVER_URL).trim();
      chrome.storage.local.set({ serverUrl }).catch(() => {});
      broadcastUiState();
      sendResponse({ ok: true });
      return false;

    case 'create_room':
      startRoomAction(
        {
          kind: 'create',
          name: msg.name,
          serverUrl: msg.serverUrl,
          url: msg.boundUrl || '',
          title: msg.boundTitle || '',
        },
        sendResponse,
      );
      return true;

    case 'join_room':
      startRoomAction(
        { kind: 'join', name: msg.name, code: (msg.code || '').trim().toUpperCase(), serverUrl: msg.serverUrl },
        sendResponse,
      );
      return true;

    case 'leave_room':
      leaveRoom();
      sendResponse({ ok: true, state: getUiState() });
      return false;

    case 'send_chat': {
      const text = (msg.text || '').trim();
      if (!text || !roomCode) {
        sendResponse({ ok: false });
        return false;
      }
      const ok = sendWs({ type: 'chat', text });
      if (ok) {
        addUiMessage({ kind: 'chat', mine: true, sender: myName, text });
        broadcastUiState();
      }
      sendResponse({ ok });
      return false;
    }

    case 'binding_changed':
      bindingInfo = msg.binding || bindingInfo;
      if ((bindingInfo.tabId === null || bindingInfo.frameId === null) && localBuffering) {
        localBuffering = false;
        if (roomCode && ws?.readyState === WebSocket.OPEN) {
          sendWs({ type: 'buffering', isBuffering: false, time: 0 });
        }
      }
      if (pendingEpisode && bindingInfo.url && bindingInfo.url === pendingEpisode.url) {
        pendingEpisode = null;
      }
      log('Binding updated:', {
        tabId: bindingInfo.tabId,
        frameId: bindingInfo.frameId,
        title: bindingInfo.title,
      });
      broadcastUiState();
      return false;

    case 'bound_video_ready':
      bindingInfo = msg.binding || bindingInfo;
      if (roomCode && ws?.readyState === WebSocket.OPEN && msg.binding?.videoInfo?.hasVideo) {
        log('Bound video became ready in active room -> requesting resync snapshot.');
        sendWs({ type: 'resync_request' });
      }
      broadcastUiState();
      return false;

    case 'ad_ended':
      if (roomCode && ws?.readyState === WebSocket.OPEN && lastSeq > 0) {
        log('Ad ended in active room -> requesting resync snapshot.');
        sendWs({ type: 'resync_request' });
      }
      return false;

    case 'autoplay_blocked':
      addSystemNotice('Browser blocked autoplay — click the banner on the video to start playback.');
      return false;

    case 'local_buffering': {
      if (!roomCode || ws?.readyState !== WebSocket.OPEN) return false;
      const isBuf = Boolean(msg.isBuffering);
      const time = typeof msg.time === 'number' && Number.isFinite(msg.time) ? msg.time : 0;
      if (localBuffering === isBuf) return false;
      localBuffering = isBuf;
      sendWs({ type: 'buffering', isBuffering: localBuffering, time });
      if (!localBuffering && partnerBuffering && roomPlaying && !pausedForPartnerBuffering) {
        pausedForPartnerBuffering = true;
        lastAppliedStateAt = Date.now();
        forwardToBoundContent({
          type: 'apply_remote_state',
          kind: 'buffering_wait',
          playing: false,
          rate: roomRate,
        });
        setVideoBufferingBanner(
          `Waiting for ${partnerBufferingName || partnerName || 'Partner'} to buffer…`,
        );
      }
      broadcastUiState();
      return false;
    }

    case 'sync_episode': {
      if (!roomCode || ws?.readyState !== WebSocket.OPEN) {
        sendResponse({ ok: false, error: 'Not connected to a room.' });
        return false;
      }
      (async () => {
        const info = await chrome.runtime.sendMessage({
          target: 'background',
          type: 'get_bound_episode_info',
        });
        if (!info?.ok) {
          sendResponse({ ok: false, error: info?.error || 'Could not read bound tab.' });
          return;
        }
        if (localBuffering) {
          localBuffering = false;
          sendWs({ type: 'buffering', isBuffering: false, time: 0 });
        }
        const hasVideoState = Boolean(info.videoState?.ok);
        const time = hasVideoState ? info.videoState.time || 0 : 0;
        const playing = hasVideoState ? Boolean(info.videoState.playing) : false;
        const rate = hasVideoState ? info.videoState.rate || 1 : 1;

        roomPlaying = playing;
        roomRate = rate;
        partnerBuffering = false;
        partnerBufferingName = null;
        pausedForPartnerBuffering = false;
        pendingEpisode = null;
        setVideoBufferingBanner('');

        sendWs({
          type: 'sync_episode',
          url: info.url,
          title: info.title,
          time,
          playing,
          rate,
        });
        addSystemNotice(`You shared episode: ${info.title}`);
        sendResponse({ ok: true, state: getUiState() });
      })().catch((err) => {
        sendResponse({ ok: false, error: err?.message || 'Failed to push episode.' });
      });
      return true;
    }

    case 'join_episode': {
      if (!pendingEpisode?.url) {
        sendResponse({ ok: false, error: 'No pending episode to join.' });
        return false;
      }
      const targetEpisode = pendingEpisode;
      pendingEpisode = null;
      broadcastUiState();
      (async () => {
        const resp = await chrome.runtime.sendMessage({
          target: 'background',
          type: 'navigate_bound_tab',
          url: targetEpisode.url,
          title: targetEpisode.title,
          windowId: msg.windowId,
        });
        if (!resp?.ok) {
          pendingEpisode = targetEpisode;
          broadcastUiState();
          sendResponse({ ok: false, error: resp?.error || 'Failed to open episode.' });
          return;
        }
        if (resp.alreadyAtUrl && roomCode && ws?.readyState === WebSocket.OPEN) {
          sendWs({ type: 'resync_request' });
        }
        sendResponse({ ok: true, state: getUiState() });
      })().catch((err) => {
        pendingEpisode = targetEpisode;
        broadcastUiState();
        sendResponse({ ok: false, error: err?.message || 'Failed to open episode.' });
      });
      return true;
    }

    case 'dismiss_episode':
      pendingEpisode = null;
      broadcastUiState();
      sendResponse({ ok: true, state: getUiState() });
      return false;

    case 'resync_now': {
      if (!roomCode || ws?.readyState !== WebSocket.OPEN) {
        sendResponse({ ok: false, error: 'Not connected to a room.' });
        return false;
      }
      if (bindingInfo?.tabId === null) {
        sendResponse({ ok: false, error: 'Bind a video tab first before resyncing.' });
        return false;
      }
      resolveManualResync({ ok: false, error: 'Superseded by new resync request.' });
      const timer = setTimeout(() => {
        resolveManualResync({ ok: false, error: 'Timed out waiting for room snapshot.' });
      }, 5000);
      pendingManualResyncReply = (res) => {
        clearTimeout(timer);
        sendResponse(res);
      };
      sendWs({ type: 'resync_request' });
      return true;
    }

    case 'local_video_event':
      if (!roomCode || ws?.readyState !== WebSocket.OPEN) return false;
      roomPlaying = Boolean(msg.playing);
      roomRate = typeof msg.rate === 'number' && msg.rate > 0 ? msg.rate : 1;
      if (!roomPlaying) {
        pausedForPartnerBuffering = false;
        setVideoBufferingBanner('');
      } else if (pausedForPartnerBuffering) {
        pausedForPartnerBuffering = false;
      }
      inFlightUpdates += 1;
      sendWs({
        type: 'state_update',
        kind: msg.kind,
        time: msg.time,
        playing: msg.playing,
        rate: msg.rate,
      });
      log(`Sent local ${msg.kind}`, {
        time: Number((msg.time || 0).toFixed(2)),
        playing: msg.playing,
        rate: msg.rate,
      });
      addSystemNotice(describeAction('You', msg.kind, msg.time, msg.rate));
      return false;

    case 'local_sync_tick':
      if (!roomCode || ws?.readyState !== WebSocket.OPEN) return false;
      sendWs({
        type: 'sync_tick',
        time: msg.time,
        playing: msg.playing,
        rate: msg.rate,
        seq: lastSeq,
      });
      return false;

    default:
      return false;
  }
});

(async () => {
  try {
    const saved = await chrome.storage.local.get(['serverUrl', 'userName']);
    if (saved.serverUrl) serverUrl = saved.serverUrl;
    if (saved.userName) myName = saved.userName;
  } catch {
    // Ignore
  }

  try {
    const resp = await chrome.runtime.sendMessage({ target: 'background', type: 'call_ready' });
    if (resp?.binding) {
      bindingInfo = resp.binding;
    }
    if (resp?.bgVersion !== BUILD_ID) {
      lastError = `Extension out of sync (tab=${BUILD_ID}, worker=${resp?.bgVersion || 'old'}). Click Reload (↻) on Watch Party in chrome://extensions or edge://extensions!`;
      log('VERSION MISMATCH:', { tab: BUILD_ID, background: resp?.bgVersion || 'old' });
    }
  } catch (err) {
    log('Failed notifying background call_ready:', err?.message);
  }

  broadcastUiState();
  log(`Session owner call.js initialized (${BUILD_ID}).`, { clientId, serverUrl });
})();
