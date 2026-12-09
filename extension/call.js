const CFG = globalThis.WATCH_PARTY_CONFIG || {};
const DEBUG = Boolean(CFG.DEBUG);
const DEFAULT_SERVER_URL = CFG.DEFAULT_SERVER_URL || 'ws://localhost:8080';
const BUILD_ID = CFG.BUILD_ID || 'unknown';
const BACKOFF_MS = [1000, 2000, 4000, 10000];
const PING_INTERVAL_MS = 5000;
const WAKING_THRESHOLD_MS = 4000;
const MAX_CHAT_HISTORY = 200;

const statusVal = document.getElementById('statusVal');
const callVal = document.getElementById('callVal');
const serverVal = document.getElementById('serverVal');
const roomVal = document.getElementById('roomVal');
const partnerVal = document.getElementById('partnerVal');
const latencyVal = document.getElementById('latencyVal');
const boundVal = document.getElementById('boundVal');
const logBox = document.getElementById('log');
const remoteVideo = document.getElementById('remoteVideo');
const localVideo = document.getElementById('localVideo');
const camsDock = document.getElementById('camsDock');
const camsDockPlaceholder = document.getElementById('camsDockPlaceholder');
const camsGrid = document.getElementById('camsGrid');
const remoteEmpty = document.getElementById('remoteEmpty');
const localEmpty = document.getElementById('localEmpty');
const remoteLabel = document.getElementById('remoteLabel');
const btnCallJoin = document.getElementById('btnCallJoin');
const btnCallMic = document.getElementById('btnCallMic');
const btnCallCam = document.getElementById('btnCallCam');
const btnCallStop = document.getElementById('btnCallStop');
const btnPopOutCams = document.getElementById('btnPopOutCams');
const btnVideoPip = document.getElementById('btnVideoPip');
const pipHint = document.getElementById('pipHint');
const btnUnmuteRemote = document.getElementById('btnUnmuteRemote');
const callVolumeSlider = document.getElementById('callVolumeSlider');
const callVolumePct = document.getElementById('callVolumePct');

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
let isHost = false;
let myName = 'You';
let partnerName = null;
let partnerOnline = false;
let lastError = '';
let pendingCommand = null; // { kind: 'create' | 'join', name, code, url }
let pendingReply = null;

const DEFAULT_ICE_SERVERS = [{ urls: 'stun:stun.l.google.com:19302' }];
const VIDEO_CONSTRAINTS = {
  width: { ideal: 320, max: 320 },
  height: { ideal: 240, max: 240 },
  frameRate: { ideal: 15, max: 15 },
};
const AUDIO_CONSTRAINTS = {
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
};
const MAX_VIDEO_BITRATE_BPS = 200_000;
const ICE_DISCONNECT_GRACE_MS = 10_000;

let iceServers = DEFAULT_ICE_SERVERS;
let pc = null;
let localStream = null;
let remoteStream = null;
let makingOffer = false;
let ignoreOffer = false;
let isSettingRemoteAnswerPending = false;
let pendingIceCandidates = [];
let disconnectGraceTimer = null;
let guestOfferFallbackTimer = null;
let iceRestartAttempts = 0;

let callStatus = 'idle'; // idle | requesting_media | waiting_partner | connecting | connected | reconnecting | failed
let callError = '';
let mediaPermission = 'unknown'; // unknown | prompt | granted | denied
let micMuted = false;
let camEnabled = false;
let hasAudioTrack = false;
let hasVideoTrack = false;
let partnerHasVideo = false;
let partnerHasAudio = false;
let remoteAudioBlocked = false;
let partnerVolume = 1;
let pipWindow = null;
let pipRefs = null;
let pipMode = 'none'; // 'none' | 'doc' | 'video'
let highlightPopoutTimer = null;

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

function getCallUiSnapshot() {
  return {
    callStatus,
    callError,
    mediaPermission,
    micMuted,
    camEnabled,
    hasAudioTrack,
    hasVideoTrack,
    localMediaActive: hasAudioTrack || hasVideoTrack,
    partnerHasVideo,
    partnerHasAudio,
    remoteAudioBlocked,
    partnerVolume,
    pipOpen: pipMode !== 'none',
    pipMode,
  };
}

function getUiState() {
  return {
    connectionState,
    serverUrl,
    roomCode,
    peerId,
    isHost,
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
    call: getCallUiSnapshot(),
    messages,
  };
}

function renderDashboard() {
  statusVal.textContent = connectionState;
  if (callVal) {
    callVal.textContent = callError ? `${callStatus} (${callError})` : callStatus;
  }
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

  if (remoteLabel) {
    remoteLabel.textContent = partnerName || 'Partner';
  }
  if (remoteEmpty) {
    remoteEmpty.classList.toggle('hidden', partnerHasVideo);
    remoteEmpty.textContent = partnerOnline
      ? partnerHasAudio
        ? `${partnerName || 'Partner'} camera is off`
        : 'Waiting for partner camera…'
      : 'Partner not connected';
  }
  if (localEmpty) {
    localEmpty.classList.toggle('hidden', camEnabled && hasVideoTrack);
    localEmpty.textContent =
      mediaPermission === 'denied'
        ? 'Permission denied'
        : hasAudioTrack
          ? 'Camera off (mic active)'
          : 'Your camera off';
  }
  if (btnCallJoin) {
    btnCallJoin.disabled = !roomCode || callStatus === 'requesting_media' || (hasAudioTrack && camEnabled);
    btnCallJoin.textContent = hasAudioTrack || hasVideoTrack ? 'Cam & Mic Active' : 'Start Cam & Mic';
  }
  if (btnCallMic) {
    btnCallMic.disabled = !hasAudioTrack;
    btnCallMic.textContent = micMuted ? 'Unmute Mic' : 'Mute Mic';
  }
  if (btnCallCam) {
    btnCallCam.disabled = !roomCode;
    btnCallCam.textContent = camEnabled && hasVideoTrack ? 'Cam Off' : 'Cam On';
  }
  if (btnCallStop) {
    btnCallStop.disabled = !(hasAudioTrack || hasVideoTrack);
  }
  if (btnUnmuteRemote) {
    btnUnmuteRemote.classList.toggle('hidden', !remoteAudioBlocked);
  }
  if (btnPopOutCams) {
    btnPopOutCams.textContent = pipMode === 'doc' ? 'Close Pop Out' : 'Pop Out Cams';
  }
  if (btnVideoPip) {
    btnVideoPip.textContent = pipMode === 'video' ? 'Close Video PiP' : 'Video PiP';
  }
  if (callVolumeSlider && document.activeElement !== callVolumeSlider) {
    callVolumeSlider.value = String(Math.round(partnerVolume * 100));
  }
  if (callVolumePct) {
    callVolumePct.textContent = `${Math.round(partnerVolume * 100)}%`;
  }
  syncPipWindow();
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
      isHost = msg.isHost !== undefined ? Boolean(msg.isHost) : true;
      iceServers = Array.isArray(msg.iceServers) && msg.iceServers.length > 0 ? msg.iceServers : DEFAULT_ICE_SERVERS;
      partnerName = null;
      partnerOnline = false;
      lastSeq = 0;
      inFlightUpdates = 0;
      lastError = '';
      messages = [];
      resetRoomSyncState();
      setVideoBufferingBanner('');
      closePeerConnection();
      callError = '';
      callStatus = 'waiting_partner';
      addSystemNotice(`Room ${roomCode} created. Share the code to invite your partner.`);
      log('Room created:', { roomCode, peerId, iceServersCount: iceServers.length });
      maybeAutoStartCallMedia();
      resolvePendingReply({ ok: true, state: getUiState() });
      break;
    }

    case 'room_joined': {
      const wasReconnect = roomCode === (msg.code || pendingCommand?.code);
      roomCode = msg.code || pendingCommand?.code || roomCode;
      pendingCommand = null;
      peerId = msg.peerId;
      isHost = Boolean(msg.isHost);
      if (Array.isArray(msg.iceServers) && msg.iceServers.length > 0) {
        iceServers = msg.iceServers;
      }
      partnerName = msg.partnerName || null;
      partnerOnline = Boolean(msg.partnerName);
      lastError = '';
      inFlightUpdates = 0;

      if (!wasReconnect) {
        messages = [];
        lastSeq = 0;
        resetRoomSyncState();
        setVideoBufferingBanner('');
        closePeerConnection();
        callError = '';
        callStatus = partnerOnline ? 'connecting' : 'waiting_partner';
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
        if (partnerOnline && pc && (pc.iceConnectionState === 'failed' || pc.iceConnectionState === 'disconnected')) {
          attemptIceRestart();
        }
      }

      if (msg.snapshot) {
        applyIncomingSnapshot(msg.snapshot);
      }

      maybeAutoStartCallMedia();
      if (partnerOnline && !pc) {
        scheduleGuestOfferFallback();
      }

      log('Room joined:', { roomCode, peerId, partnerName, isHost });
      resolvePendingReply({ ok: true, state: getUiState() });
      break;
    }

    case 'peer_joined': {
      partnerName = msg.name || 'Partner';
      partnerOnline = true;
      if (msg.isHost !== undefined) {
        isHost = Boolean(msg.isHost);
      }
      addSystemNotice(`${partnerName} joined the room.`);
      log('Partner joined:', { partnerName, isHost });
      clearTimeout(guestOfferFallbackTimer);
      closePeerConnection();
      startCallPeerConnection(isHost);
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
      closePeerConnection();
      callError = '';
      callStatus = localStream ? 'waiting_partner' : 'idle';
      addSystemNotice(`${leftName} left the room.`);
      log('Partner left:', leftName);
      break;
    }

    case 'rtc_offer':
    case 'rtc_answer':
    case 'rtc_ice': {
      handleRtcSignalMessage(msg);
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

    case 'reaction': {
      if (msg.from === peerId) return;
      forwardToBoundContent({
        type: 'show_reaction',
        emoji: msg.emoji,
        sender: msg.name || partnerName || 'Partner',
      });
      log('Received reaction:', { emoji: msg.emoji, from: msg.name });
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
  stopCallCompletely();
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
  isHost = false;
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

async function queryPermissionState(name) {
  try {
    if (!navigator.permissions?.query) return 'prompt';
    const status = await navigator.permissions.query({ name });
    return status.state;
  } catch {
    return 'prompt';
  }
}

async function refreshMediaPermissionState() {
  const [camPerm, micPerm] = await Promise.all([
    queryPermissionState('camera'),
    queryPermissionState('microphone'),
  ]);
  if (camPerm === 'granted' || micPerm === 'granted') {
    mediaPermission = 'granted';
  } else if (camPerm === 'denied' && micPerm === 'denied') {
    mediaPermission = 'denied';
  } else {
    mediaPermission = 'prompt';
  }
  return { camPerm, micPerm };
}

function attachLocalVideoPreview() {
  if (!localVideo) return;
  const videoTracks = localStream ? localStream.getVideoTracks().filter((t) => t.readyState === 'live') : [];
  hasVideoTrack = videoTracks.length > 0;
  const audioTracks = localStream ? localStream.getAudioTracks().filter((t) => t.readyState === 'live') : [];
  hasAudioTrack = audioTracks.length > 0;
  const currentTrackId = localVideo.srcObject?.getVideoTracks?.()[0]?.id || null;
  if (hasVideoTrack) {
    const trackChanged = currentTrackId !== videoTracks[0].id;
    if (trackChanged) {
      localVideo.srcObject = new MediaStream(videoTracks);
    }
    if (trackChanged || localVideo.paused) {
      localVideo.play().catch((err) => log('localVideo play warning:', err?.message));
    }
  } else if (localVideo.srcObject) {
    localVideo.srcObject = null;
  }
}

function attachRemoteVideo() {
  if (!remoteVideo) return;
  const tracks = remoteStream ? remoteStream.getTracks().filter((t) => t.readyState === 'live') : [];
  partnerHasVideo = tracks.some((t) => t.kind === 'video' && !t.muted);
  partnerHasAudio = tracks.some((t) => t.kind === 'audio' && !t.muted);
  if (tracks.length > 0) {
    const streamChanged = remoteVideo.srcObject !== remoteStream;
    if (streamChanged) {
      remoteVideo.srcObject = remoteStream;
    }
    remoteVideo.volume = partnerVolume;
    if (streamChanged || remoteVideo.paused) {
      remoteVideo.muted = false;
      remoteVideo.play()
        .then(() => {
          remoteAudioBlocked = false;
          broadcastUiState();
        })
        .catch((err) => {
          log('remoteVideo unmuted play blocked:', err?.name, err?.message);
          remoteAudioBlocked = partnerHasAudio;
          remoteVideo.muted = true;
          remoteVideo.play().catch(() => {});
          broadcastUiState();
        });
      return;
    }
  } else if (remoteVideo.srcObject) {
    remoteVideo.srcObject = null;
    remoteAudioBlocked = false;
  }
  broadcastUiState();
}

function unmuteRemoteAudio() {
  if (!remoteVideo) return;
  remoteVideo.muted = false;
  remoteVideo.volume = partnerVolume;
  remoteVideo.play()
    .then(() => {
      remoteAudioBlocked = false;
      broadcastUiState();
    })
    .catch((err) => {
      log('Manual remote unmute failed:', err?.message);
    });
}

function setPartnerVolume(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return;
  partnerVolume = Math.min(1, Math.max(0, num));
  if (remoteVideo) {
    remoteVideo.volume = partnerVolume;
    if (partnerVolume > 0 && remoteVideo.muted && !remoteAudioBlocked) {
      remoteVideo.muted = false;
    }
  }
  chrome.storage.local.set({ partnerVolume }).catch(() => {});
  broadcastUiState();
}

async function applyVideoBitrateCap(sender) {
  if (!sender || typeof sender.getParameters !== 'function') return;
  try {
    const params = sender.getParameters();
    if (!params.encodings || params.encodings.length === 0) {
      params.encodings = [{}];
    }
    params.encodings[0].maxBitrate = MAX_VIDEO_BITRATE_BPS;
    params.encodings[0].maxFramerate = 15;
    await sender.setParameters(params);
    log('Applied video sender cap (200 kbps, 15 fps).');
  } catch (err) {
    log('Video setParameters skipped:', err?.message);
  }
}

async function acquireUserMedia({ wantVideo = true, wantAudio = true } = {}) {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('Media capture is unavailable in this browser context.');
  }

  const videoConstraint = wantVideo ? VIDEO_CONSTRAINTS : false;
  const audioConstraint = wantAudio ? AUDIO_CONSTRAINTS : false;

  try {
    return await navigator.mediaDevices.getUserMedia({
      video: videoConstraint,
      audio: audioConstraint,
    });
  } catch (err) {
    if (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError') {
      throw err;
    }
    if (wantVideo && wantAudio) {
      log('Combined getUserMedia failed, trying audio-only fallback:', err.name);
      try {
        return await navigator.mediaDevices.getUserMedia({ video: false, audio: AUDIO_CONSTRAINTS });
      } catch (audioErr) {
        if (audioErr.name === 'NotAllowedError' || audioErr.name === 'PermissionDeniedError') {
          throw audioErr;
        }
        log('Audio-only fallback failed, trying video-only fallback:', audioErr.name);
        return navigator.mediaDevices.getUserMedia({ video: VIDEO_CONSTRAINTS, audio: false });
      }
    }
    throw err;
  }
}

function stopLocalTracks(kinds = ['audio', 'video']) {
  if (!localStream) return;
  for (const track of localStream.getTracks()) {
    if (kinds.includes(track.kind)) {
      track.stop();
      localStream.removeTrack(track);
    }
  }
  if (localStream.getTracks().length === 0) {
    localStream = null;
  }
  if (kinds.includes('video')) {
    camEnabled = false;
  }
  if (kinds.includes('audio')) {
    micMuted = false;
  }
  attachLocalVideoPreview();
}

async function syncLocalTracksToPeerConnection() {
  if (!pc) return;
  const audioTrack = localStream?.getAudioTracks().find((t) => t.readyState === 'live') || null;
  const videoTrack = localStream?.getVideoTracks().find((t) => t.readyState === 'live') || null;

  for (const transceiver of pc.getTransceivers()) {
    const kind = transceiver.receiver?.track?.kind || transceiver.sender?.track?.kind;
    if (kind === 'audio') {
      if (audioTrack) {
        audioTrack.enabled = !micMuted;
        if (transceiver.sender.track !== audioTrack) {
          await transceiver.sender.replaceTrack(audioTrack);
        }
        if (transceiver.direction !== 'sendrecv') {
          transceiver.direction = 'sendrecv';
        }
      } else {
        if (transceiver.sender.track !== null) {
          await transceiver.sender.replaceTrack(null);
        }
      }
    } else if (kind === 'video') {
      if (videoTrack && camEnabled) {
        if (transceiver.sender.track !== videoTrack) {
          await transceiver.sender.replaceTrack(videoTrack);
        }
        if (transceiver.direction !== 'sendrecv') {
          transceiver.direction = 'sendrecv';
        }
        await applyVideoBitrateCap(transceiver.sender);
      } else {
        if (transceiver.sender.track !== null) {
          await transceiver.sender.replaceTrack(null);
        }
      }
    }
  }
}

function closePeerConnection() {
  clearTimeout(disconnectGraceTimer);
  clearTimeout(guestOfferFallbackTimer);
  disconnectGraceTimer = null;
  guestOfferFallbackTimer = null;
  makingOffer = false;
  ignoreOffer = false;
  isSettingRemoteAnswerPending = false;
  pendingIceCandidates = [];
  iceRestartAttempts = 0;

  if (pc) {
    try {
      pc.onicecandidate = null;
      pc.ontrack = null;
      pc.onnegotiationneeded = null;
      pc.oniceconnectionstatechange = null;
      pc.onconnectionstatechange = null;
      pc.close();
    } catch {
      // Ignore
    }
    pc = null;
  }

  remoteStream = null;
  partnerHasVideo = false;
  partnerHasAudio = false;
  remoteAudioBlocked = false;
  if (remoteVideo) {
    remoteVideo.srcObject = null;
  }
}

function stopCallCompletely() {
  closePipWindow();
  closePeerConnection();
  stopLocalTracks(['audio', 'video']);
  callStatus = 'idle';
  callError = '';
}

function sendReaction(emoji) {
  if (!roomCode || ws?.readyState !== WebSocket.OPEN) {
    return { ok: false, error: 'Not connected to a room.' };
  }
  const clean = typeof emoji === 'string' ? emoji.trim().slice(0, 16) : '';
  if (!clean) {
    return { ok: false, error: 'Invalid reaction.' };
  }
  sendWs({ type: 'reaction', emoji: clean });
  forwardToBoundContent({
    type: 'show_reaction',
    emoji: clean,
    sender: myName || 'You',
  });
  log('Sent reaction:', clean);
  return { ok: true };
}

function nudgePipVideosPlayback() {
  if (remoteVideo && remoteVideo.srcObject && remoteVideo.paused) {
    remoteVideo.volume = partnerVolume;
    remoteVideo.play().catch(() => {});
  }
  if (localVideo && localVideo.srcObject && localVideo.paused) {
    localVideo.play().catch(() => {});
  }
}

function restoreCamsFromPip() {
  if (camsDock && camsGrid && camsGrid.parentNode !== camsDock) {
    camsDock.appendChild(camsGrid);
    nudgePipVideosPlayback();
  }
  if (camsDockPlaceholder) {
    camsDockPlaceholder.classList.add('hidden');
  }
}

function syncPipWindow() {
  if (!pipWindow || pipWindow.closed || !pipRefs) return;

  const { btnMic, btnCam } = pipRefs;

  if (btnMic) {
    btnMic.disabled = !hasAudioTrack;
    btnMic.textContent = micMuted ? 'Unmute' : 'Mute';
  }
  if (btnCam) {
    btnCam.disabled = !roomCode;
    btnCam.textContent = camEnabled && hasVideoTrack ? 'Cam Off' : 'Cam On';
  }
}

function closePipWindow() {
  const win = pipWindow;
  pipWindow = null;
  pipRefs = null;
  restoreCamsFromPip();
  if (win && !win.closed) {
    try {
      win.close();
    } catch {
      // Ignore
    }
  }
  if (typeof document !== 'undefined' && document.pictureInPictureElement) {
    document.exitPictureInPicture().catch(() => {});
  }
  if (pipMode !== 'none') {
    pipMode = 'none';
    broadcastUiState();
  }
}

async function openVideoPip() {
  if (
    typeof document === 'undefined' ||
    !document.pictureInPictureEnabled ||
    !remoteVideo ||
    typeof remoteVideo.requestPictureInPicture !== 'function'
  ) {
    callError = 'Picture-in-Picture is not supported in this browser.';
    broadcastUiState();
    return { ok: false, error: callError };
  }

  if (document.pictureInPictureElement) {
    await document.exitPictureInPicture().catch(() => {});
    return { ok: true };
  }

  if (!remoteVideo.srcObject || !partnerHasVideo) {
    callError = 'Video PiP needs partner video active. Use Pop Out Cams (Document PiP) or wait for partner camera.';
    broadcastUiState();
    return { ok: false, error: callError };
  }

  try {
    unmuteRemoteAudio();
    await remoteVideo.requestPictureInPicture();
    log('Opened standard Video PiP fallback.');
    chrome.runtime.sendMessage({ target: 'background', type: 'focus_bound_tab' }).catch(() => {});
    return { ok: true };
  } catch (err) {
    callError = `Video PiP failed: ${err?.message || err}`;
    log(callError);
    broadcastUiState();
    return { ok: false, error: callError };
  }
}

async function togglePopOutCams() {
  if (pipWindow && !pipWindow.closed) {
    closePipWindow();
    return { ok: true };
  }
  if (typeof document !== 'undefined' && document.pictureInPictureElement) {
    await document.exitPictureInPicture().catch(() => {});
    return { ok: true };
  }

  if (pipHint) {
    pipHint.classList.add('hidden');
  }

  const docPip = globalThis.documentPictureInPicture;
  if (!docPip || typeof docPip.requestWindow !== 'function' || !camsGrid) {
    log('Document PiP unavailable -> falling back to standard Video PiP.');
    return openVideoPip();
  }

  // Unlock partner audio inside this direct user click before moving into PiP
  if (remoteAudioBlocked) {
    unmuteRemoteAudio();
  }

  const openedAt = Date.now();
  try {
    pipWindow = await docPip.requestWindow({
      width: 360,
      height: 270,
    });
  } catch (err) {
    log('Document PiP requestWindow failed, trying Video PiP fallback:', err?.message);
    return openVideoPip();
  }

  const doc = pipWindow.document;
  const style = doc.createElement('style');
  style.textContent = `
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: #090b10;
      color: #eef2f7;
      font-family: system-ui, -apple-system, Segoe UI, sans-serif;
      height: 100vh;
      width: 100vw;
      overflow: hidden;
      position: relative;
      user-select: none;
    }
    .hidden {
      display: none !important;
    }
    .cams-grid {
      position: relative;
      width: 100%;
      height: 100%;
      display: block;
    }
    .cam-tile {
      overflow: hidden;
      background: #000;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .remote-tile {
      position: relative;
      width: 100%;
      height: 100%;
    }
    .local-tile {
      position: absolute;
      right: 10px;
      bottom: 48px;
      width: 100px;
      height: 75px;
      border-radius: 8px;
      border: 1.5px solid rgba(255, 255, 255, 0.35);
      background: #0f1117;
      box-shadow: 0 6px 18px rgba(0, 0, 0, 0.65);
      z-index: 2;
    }
    .cam-tile video {
      width: 100%;
      height: 100%;
      object-fit: cover;
      background: #000;
    }
    #localVideo {
      transform: scaleX(-1);
    }
    .cam-empty {
      position: absolute;
      inset: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 12px;
      text-align: center;
      font-size: 11px;
      color: #94a3b8;
      pointer-events: none;
    }
    .cam-badge {
      position: absolute;
      left: 8px;
      top: 8px;
      padding: 3px 8px;
      border-radius: 999px;
      background: rgba(15, 17, 23, 0.78);
      border: 1px solid rgba(255, 255, 255, 0.16);
      font-size: 11px;
      font-weight: 600;
      color: #f8fafc;
      z-index: 3;
    }
    .local-tile .cam-badge {
      left: 5px;
      top: auto;
      bottom: 4px;
      padding: 1px 6px;
      font-size: 9px;
    }
    .pip-bar {
      position: absolute;
      left: 8px;
      right: 8px;
      bottom: 8px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 4px;
      padding: 4px 6px;
      border-radius: 999px;
      background: rgba(15, 17, 23, 0.85);
      border: 1px solid rgba(255, 255, 255, 0.14);
      z-index: 4;
      opacity: 0.78;
      transition: opacity 0.15s ease;
    }
    body:hover .pip-bar {
      opacity: 1;
    }
    .pip-group {
      display: flex;
      align-items: center;
      gap: 4px;
    }
    .pip-btn {
      border: 1px solid rgba(255, 255, 255, 0.18);
      background: rgba(30, 41, 59, 0.85);
      color: #f8fafc;
      border-radius: 999px;
      padding: 4px 8px;
      font-size: 11px;
      font-weight: 600;
      cursor: pointer;
    }
    .pip-btn:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }
    .pip-react {
      border: none;
      background: transparent;
      cursor: pointer;
      font-size: 15px;
      padding: 2px 4px;
      border-radius: 6px;
    }
    .pip-react:hover {
      background: rgba(255, 255, 255, 0.14);
    }
  `;
  doc.head.appendChild(style);

  // Move live video grid directly into the Document PiP window (zero clone/reset flicker or double audio)
  doc.body.appendChild(camsGrid);
  if (camsDockPlaceholder) {
    camsDockPlaceholder.classList.remove('hidden');
  }
  nudgePipVideosPlayback();

  const bar = doc.createElement('div');
  bar.className = 'pip-bar';

  const leftGroup = doc.createElement('div');
  leftGroup.className = 'pip-group';
  const btnMic = doc.createElement('button');
  btnMic.className = 'pip-btn';
  btnMic.addEventListener('click', () => toggleMicMute());
  const btnCam = doc.createElement('button');
  btnCam.className = 'pip-btn';
  btnCam.addEventListener('click', () => toggleCamera());
  leftGroup.appendChild(btnMic);
  leftGroup.appendChild(btnCam);

  const rightGroup = doc.createElement('div');
  rightGroup.className = 'pip-group';
  for (const emoji of ['😂', '❤️', '😱', '🔥']) {
    const rBtn = doc.createElement('button');
    rBtn.className = 'pip-react';
    rBtn.textContent = emoji;
    rBtn.title = `React ${emoji}`;
    rBtn.addEventListener('click', () => sendReaction(emoji));
    rightGroup.appendChild(rBtn);
  }

  bar.appendChild(leftGroup);
  bar.appendChild(rightGroup);
  doc.body.appendChild(bar);

  pipRefs = { btnMic, btnCam };
  pipMode = 'doc';
  callError = '';
  syncPipWindow();
  broadcastUiState();
  log('Opened Document PiP window (moved live camsGrid).');

  // Switch focus back to bound video tab shortly after PiP stabilizes
  const openedWin = pipWindow;
  setTimeout(() => {
    if (pipWindow === openedWin && !openedWin.closed) {
      chrome.runtime.sendMessage({ target: 'background', type: 'focus_bound_tab' }).catch(() => {});
    }
  }, 180);

  openedWin.addEventListener('pagehide', () => {
    const aliveMs = Date.now() - openedAt;
    log(`Document PiP closed after ${aliveMs}ms.`);
    const wasCurrent = pipWindow === openedWin;
    pipWindow = null;
    pipRefs = null;
    restoreCamsFromPip();
    if (wasCurrent && pipMode !== 'none') {
      pipMode = 'none';
      broadcastUiState();
    }
    if (wasCurrent && aliveMs < 350 && partnerHasVideo) {
      log('Document PiP closed immediately -> trying Video PiP fallback.');
      openVideoPip().catch(() => {});
    }
  });

  return { ok: true };
}

function highlightPopOutButton() {
  if (pipHint) {
    pipHint.classList.remove('hidden');
  }
  if (btnPopOutCams) {
    btnPopOutCams.classList.add('pulse');
    clearTimeout(highlightPopoutTimer);
    highlightPopoutTimer = setTimeout(() => {
      btnPopOutCams.classList.remove('pulse');
    }, 4500);
  }
}

function attemptIceRestart() {
  if (!pc || !partnerOnline || ws?.readyState !== WebSocket.OPEN) return;
  if (iceRestartAttempts >= 3) {
    callStatus = 'failed';
    callError = 'Call disconnected. Check network or TURN config and retry.';
    broadcastUiState();
    return;
  }
  iceRestartAttempts += 1;
  callStatus = 'reconnecting';
  callError = '';
  broadcastUiState();
  log(`Triggering ICE restart attempt #${iceRestartAttempts}`);
  if (typeof pc.restartIce === 'function') {
    pc.restartIce();
  }
}

function createPeerConnection(addInitialTransceivers) {
  if (pc) return pc;

  log('Creating RTCPeerConnection', { iceServersCount: iceServers.length, addInitialTransceivers });
  pc = new RTCPeerConnection({ iceServers });

  pc.onicecandidate = (event) => {
    if (!roomCode || ws?.readyState !== WebSocket.OPEN) return;
    if (event.candidate) {
      sendWs({
        type: 'rtc_ice',
        candidate: typeof event.candidate.toJSON === 'function' ? event.candidate.toJSON() : event.candidate,
      });
    }
  };

  pc.ontrack = (event) => {
    log('Remote track received:', { kind: event.track.kind, readyState: event.track.readyState });
    if (!remoteStream) {
      remoteStream = new MediaStream();
    }
    for (const existing of remoteStream.getTracks()) {
      if (existing.kind === event.track.kind && existing.id !== event.track.id) {
        remoteStream.removeTrack(existing);
      }
    }
    if (!remoteStream.getTracks().some((t) => t.id === event.track.id)) {
      remoteStream.addTrack(event.track);
    }
    attachRemoteVideo();

    event.track.onended = () => {
      log('Remote track ended:', event.track.kind);
      if (remoteStream) {
        remoteStream.removeTrack(event.track);
        attachRemoteVideo();
      }
    };
    event.track.onmute = () => {
      log('Remote track muted:', event.track.kind);
      broadcastUiState();
    };
    event.track.onunmute = () => {
      log('Remote track unmuted:', event.track.kind);
      attachRemoteVideo();
    };
  };

  pc.onnegotiationneeded = async () => {
    if (!pc || !roomCode || !partnerOnline || ws?.readyState !== WebSocket.OPEN) return;
    try {
      makingOffer = true;
      if (pc.signalingState !== 'stable') return;
      await pc.setLocalDescription();
      log('Sending rtc_offer (negotiationneeded)');
      sendWs({
        type: 'rtc_offer',
        sdp: pc.localDescription.toJSON ? pc.localDescription.toJSON() : pc.localDescription,
      });
    } catch (err) {
      log('onnegotiationneeded failed:', err?.message || err);
    } finally {
      makingOffer = false;
    }
  };

  pc.oniceconnectionstatechange = () => {
    if (!pc) return;
    const state = pc.iceConnectionState;
    log('ICE connection state ->', state);

    if (state === 'checking') {
      clearTimeout(disconnectGraceTimer);
      disconnectGraceTimer = null;
      if (callStatus !== 'reconnecting') {
        callStatus = 'connecting';
      }
      callError = '';
      broadcastUiState();
    } else if (state === 'connected' || state === 'completed') {
      clearTimeout(disconnectGraceTimer);
      disconnectGraceTimer = null;
      iceRestartAttempts = 0;
      callStatus = 'connected';
      callError = '';
      broadcastUiState();
    } else if (state === 'disconnected') {
      clearTimeout(disconnectGraceTimer);
      disconnectGraceTimer = setTimeout(() => {
        if (pc && pc.iceConnectionState === 'disconnected') {
          log('ICE disconnected for >10s -> Reconnecting call...');
          attemptIceRestart();
        }
      }, ICE_DISCONNECT_GRACE_MS);
    } else if (state === 'failed') {
      clearTimeout(disconnectGraceTimer);
      disconnectGraceTimer = null;
      attemptIceRestart();
    }
  };

  if (addInitialTransceivers) {
    const audioTrack = localStream?.getAudioTracks().find((t) => t.readyState === 'live') || null;
    const videoTrack = localStream?.getVideoTracks().find((t) => t.readyState === 'live') || null;

    if (audioTrack) {
      audioTrack.enabled = !micMuted;
      pc.addTransceiver(audioTrack, { direction: 'sendrecv', streams: [localStream] });
    } else {
      pc.addTransceiver('audio', { direction: 'recvonly' });
    }

    if (videoTrack && camEnabled) {
      const videoTransceiver = pc.addTransceiver(videoTrack, {
        direction: 'sendrecv',
        streams: [localStream],
      });
      applyVideoBitrateCap(videoTransceiver.sender);
    } else {
      pc.addTransceiver('video', { direction: 'recvonly' });
    }
  }

  return pc;
}

function startCallPeerConnection(shouldCreateTransceivers) {
  if (!roomCode || !partnerOnline) return;
  callStatus = 'connecting';
  callError = '';
  createPeerConnection(shouldCreateTransceivers);
  broadcastUiState();
}

function scheduleGuestOfferFallback() {
  clearTimeout(guestOfferFallbackTimer);
  guestOfferFallbackTimer = setTimeout(() => {
    if (roomCode && partnerOnline && !pc && ws?.readyState === WebSocket.OPEN) {
      log('No offer received shortly after joining -> initiating peer connection');
      startCallPeerConnection(true);
    }
  }, 1500);
}

async function flushPendingIceCandidates() {
  if (!pc || !pc.remoteDescription) return;
  const queued = pendingIceCandidates;
  pendingIceCandidates = [];
  for (const cand of queued) {
    try {
      await pc.addIceCandidate(cand);
    } catch (err) {
      log('Queued addIceCandidate failed:', err?.message);
    }
  }
}

async function handleRtcSignalMessage(msg) {
  if (!roomCode) return;
  const polite = !isHost;

  try {
    if (msg.type === 'rtc_offer') {
      clearTimeout(guestOfferFallbackTimer);
      if (!pc) {
        createPeerConnection(false);
        callStatus = 'connecting';
      }
      const offerCollision = makingOffer || pc.signalingState !== 'stable';
      ignoreOffer = !polite && offerCollision;
      if (ignoreOffer) {
        log('Ignored colliding rtc_offer (impolite peer)');
        return;
      }

      await pc.setRemoteDescription(msg.sdp);
      await syncLocalTracksToPeerConnection();
      await pc.setLocalDescription();
      log('Sending rtc_answer');
      sendWs({
        type: 'rtc_answer',
        sdp: pc.localDescription.toJSON ? pc.localDescription.toJSON() : pc.localDescription,
      });
      await flushPendingIceCandidates();
      broadcastUiState();
    } else if (msg.type === 'rtc_answer') {
      if (!pc) return;
      if (pc.signalingState !== 'have-local-offer') {
        log('Ignoring rtc_answer in signalingState=', pc.signalingState);
        return;
      }
      isSettingRemoteAnswerPending = true;
      await pc.setRemoteDescription(msg.sdp);
      isSettingRemoteAnswerPending = false;
      await flushPendingIceCandidates();
      log('Applied rtc_answer');
    } else if (msg.type === 'rtc_ice') {
      if (!pc || !pc.remoteDescription) {
        pendingIceCandidates.push(msg.candidate);
        return;
      }
      try {
        await pc.addIceCandidate(msg.candidate);
      } catch (err) {
        if (!ignoreOffer) {
          log('addIceCandidate error:', err?.message);
        }
      }
    }
  } catch (err) {
    isSettingRemoteAnswerPending = false;
    log('RTC signal handling error:', err?.message || err);
  }
}

async function startLocalMedia({ focusIfPrompt = true } = {}) {
  const { camPerm, micPerm } = await refreshMediaPermissionState();
  if (focusIfPrompt && (camPerm === 'prompt' || micPerm === 'prompt')) {
    chrome.runtime.sendMessage({ target: 'background', type: 'open_call_tab' }).catch(() => {});
  }

  callStatus = 'requesting_media';
  callError = '';
  broadcastUiState();

  try {
    const stream = await acquireUserMedia({ wantVideo: true, wantAudio: true });
    stopLocalTracks(['audio', 'video']);
    localStream = stream;
    camEnabled = stream.getVideoTracks().length > 0;
    micMuted = false;

    for (const track of localStream.getTracks()) {
      const settings = track.getSettings ? track.getSettings() : {};
      log(`Captured local ${track.kind} track:`, {
        label: track.label,
        width: settings.width,
        height: settings.height,
        frameRate: settings.frameRate,
      });
      track.addEventListener('ended', () => {
        log(`Local ${track.kind} track ended.`);
        if (localStream) localStream.removeTrack(track);
        attachLocalVideoPreview();
        syncLocalTracksToPeerConnection().catch(() => {});
        broadcastUiState();
      });
    }

    await refreshMediaPermissionState();
    attachLocalVideoPreview();

    if (partnerOnline) {
      if (!pc) {
        startCallPeerConnection(isHost);
      } else {
        await syncLocalTracksToPeerConnection();
      }
      callStatus = pc?.iceConnectionState === 'connected' ? 'connected' : 'connecting';
    } else {
      callStatus = 'waiting_partner';
    }
    broadcastUiState();
    return { ok: true, state: getUiState() };
  } catch (err) {
    await refreshMediaPermissionState();
    log('getUserMedia failed:', err?.name, err?.message);
    if (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError') {
      mediaPermission = 'denied';
      callError = 'Camera/mic permission denied (sync & chat still work).';
      addSystemNotice('Camera/mic permission denied — sync & chat will continue working.');
    } else {
      callError = err?.message || 'Could not access camera or mic.';
    }
    callStatus = partnerOnline && pc ? (pc.iceConnectionState === 'connected' ? 'connected' : 'connecting') : 'idle';
    broadcastUiState();
    return { ok: false, error: callError, state: getUiState() };
  }
}

async function maybeAutoStartCallMedia() {
  const { camPerm, micPerm } = await refreshMediaPermissionState();
  if (camPerm === 'granted' || micPerm === 'granted') {
    await startLocalMedia({ focusIfPrompt: false });
  } else if (partnerOnline && isHost && !pc) {
    startCallPeerConnection(true);
  } else {
    broadcastUiState();
  }
}

async function toggleMicMute() {
  if (!hasAudioTrack || !localStream) {
    return { ok: false, error: 'Microphone is not active.' };
  }
  micMuted = !micMuted;
  for (const track of localStream.getAudioTracks()) {
    track.enabled = !micMuted;
  }
  broadcastUiState();
  return { ok: true, state: getUiState() };
}

async function toggleCamera() {
  if (!roomCode) {
    return { ok: false, error: 'Join a room first.' };
  }
  if (camEnabled && hasVideoTrack) {
    stopLocalTracks(['video']);
    await syncLocalTracksToPeerConnection();
    broadcastUiState();
    return { ok: true, state: getUiState() };
  }

  const { camPerm } = await refreshMediaPermissionState();
  if (camPerm === 'prompt') {
    chrome.runtime.sendMessage({ target: 'background', type: 'open_call_tab' }).catch(() => {});
  }
  try {
    const camStream = await acquireUserMedia({ wantVideo: true, wantAudio: false });
    const newVideoTrack = camStream.getVideoTracks()[0];
    if (!newVideoTrack) {
      return { ok: false, error: 'No camera found.' };
    }
    if (!localStream) {
      localStream = new MediaStream();
    }
    localStream.addTrack(newVideoTrack);
    camEnabled = true;
    callError = '';
    newVideoTrack.addEventListener('ended', () => {
      if (localStream) localStream.removeTrack(newVideoTrack);
      attachLocalVideoPreview();
      syncLocalTracksToPeerConnection().catch(() => {});
      broadcastUiState();
    });
    await refreshMediaPermissionState();
    attachLocalVideoPreview();
    if (partnerOnline && !pc) {
      startCallPeerConnection(isHost);
    } else {
      await syncLocalTracksToPeerConnection();
    }
    broadcastUiState();
    return { ok: true, state: getUiState() };
  } catch (err) {
    await refreshMediaPermissionState();
    callError =
      err.name === 'NotAllowedError'
        ? 'Camera permission denied (sync & chat still work).'
        : err?.message || 'Could not start camera.';
    broadcastUiState();
    return { ok: false, error: callError, state: getUiState() };
  }
}

async function stopUserMediaOnly() {
  stopLocalTracks(['audio', 'video']);
  await syncLocalTracksToPeerConnection();
  callError = '';
  if (!partnerOnline) {
    callStatus = 'idle';
  }
  broadcastUiState();
  return { ok: true, state: getUiState() };
}

async function retryCallConnection() {
  if (!roomCode || !partnerOnline) {
    return { ok: false, error: 'Partner is not in the room yet.' };
  }
  closePeerConnection();
  startCallPeerConnection(true);
  return { ok: true, state: getUiState() };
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

    case 'start_call_media':
      startLocalMedia({ focusIfPrompt: true })
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: err?.message || 'Call error' }));
      return true;

    case 'toggle_mic':
      toggleMicMute()
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: err?.message || 'Mic error' }));
      return true;

    case 'toggle_cam':
      toggleCamera()
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: err?.message || 'Camera error' }));
      return true;

    case 'stop_call_media':
      stopUserMediaOnly()
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: err?.message || 'Stop media error' }));
      return true;

    case 'retry_call':
      retryCallConnection()
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: err?.message || 'Retry error' }));
      return true;

    case 'set_partner_volume':
      setPartnerVolume(msg.volume);
      sendResponse({ ok: true, state: getUiState() });
      return false;

    case 'unmute_remote_audio':
      unmuteRemoteAudio();
      sendResponse({ ok: true, state: getUiState() });
      return false;

    case 'send_reaction': {
      const res = sendReaction(msg.emoji);
      sendResponse(res);
      return false;
    }

    case 'close_pip':
      closePipWindow();
      sendResponse({ ok: true, state: getUiState() });
      return false;

    case 'highlight_popout':
      highlightPopOutButton();
      sendResponse({ ok: true });
      return false;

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

if (btnCallJoin) {
  btnCallJoin.addEventListener('click', () => {
    startLocalMedia({ focusIfPrompt: false });
  });
}
if (btnCallMic) {
  btnCallMic.addEventListener('click', () => {
    toggleMicMute();
  });
}
if (btnCallCam) {
  btnCallCam.addEventListener('click', () => {
    toggleCamera();
  });
}
if (btnCallStop) {
  btnCallStop.addEventListener('click', () => {
    stopUserMediaOnly();
  });
}
if (btnPopOutCams) {
  btnPopOutCams.addEventListener('click', () => {
    togglePopOutCams();
  });
}
if (btnVideoPip) {
  btnVideoPip.addEventListener('click', () => {
    openVideoPip();
  });
}
if (remoteVideo && typeof remoteVideo.addEventListener === 'function') {
  remoteVideo.addEventListener('enterpictureinpicture', () => {
    pipMode = 'video';
    callError = '';
    broadcastUiState();
  });
  remoteVideo.addEventListener('leavepictureinpicture', () => {
    if (pipMode === 'video') {
      pipMode = 'none';
      broadcastUiState();
    }
  });
}
if (btnUnmuteRemote) {
  btnUnmuteRemote.addEventListener('click', () => {
    unmuteRemoteAudio();
  });
}
if (callVolumeSlider) {
  callVolumeSlider.addEventListener('input', () => {
    setPartnerVolume(Number(callVolumeSlider.value) / 100);
  });
}

(async () => {
  try {
    const saved = await chrome.storage.local.get(['serverUrl', 'userName', 'partnerVolume']);
    if (saved.serverUrl) serverUrl = saved.serverUrl;
    if (saved.userName) myName = saved.userName;
    if (typeof saved.partnerVolume === 'number' && Number.isFinite(saved.partnerVolume)) {
      partnerVolume = Math.min(1, Math.max(0, saved.partnerVolume));
    }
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
