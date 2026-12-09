const CFG = globalThis.WATCH_PARTY_CONFIG || {};
const DEBUG = Boolean(CFG.DEBUG);
const DEFAULT_SERVER_URL = CFG.DEFAULT_SERVER_URL || 'ws://localhost:8080';
const BUILD_ID = CFG.BUILD_ID || 'unknown';

function log(...args) {
  if (DEBUG) {
    console.log('[WatchParty][sidepanel]', ...args);
  }
}

const statusDot = document.getElementById('statusDot');
const statusText = document.getElementById('statusText');
const rttBadge = document.getElementById('rttBadge');
const btnSettings = document.getElementById('btnSettings');
const settingsPanel = document.getElementById('settingsPanel');
const serverUrlInput = document.getElementById('serverUrlInput');
const btnSaveServer = document.getElementById('btnSaveServer');
const boundTabLabel = document.getElementById('boundTabLabel');
const boundVideoLabel = document.getElementById('boundVideoLabel');
const btnBindTab = document.getElementById('btnBindTab');
const btnCallTab = document.getElementById('btnCallTab');
const errorBanner = document.getElementById('errorBanner');
const lobbyView = document.getElementById('lobbyView');
const nameInput = document.getElementById('nameInput');
const btnCreateRoom = document.getElementById('btnCreateRoom');
const codeInput = document.getElementById('codeInput');
const btnJoinRoom = document.getElementById('btnJoinRoom');
const roomView = document.getElementById('roomView');
const roomCodeText = document.getElementById('roomCodeText');
const btnCopyInvite = document.getElementById('btnCopyInvite');
const partnerStatus = document.getElementById('partnerStatus');
const btnLeaveRoom = document.getElementById('btnLeaveRoom');
const bufferingBanner = document.getElementById('bufferingBanner');
const episodeBanner = document.getElementById('episodeBanner');
const episodeSender = document.getElementById('episodeSender');
const episodeTitle = document.getElementById('episodeTitle');
const btnJoinEpisode = document.getElementById('btnJoinEpisode');
const btnDismissEpisode = document.getElementById('btnDismissEpisode');
const btnSyncEpisode = document.getElementById('btnSyncEpisode');
const btnResyncNow = document.getElementById('btnResyncNow');
const chatFeed = document.getElementById('chatFeed');
const chatForm = document.getElementById('chatForm');
const chatInput = document.getElementById('chatInput');

let currentUiState = {
  connectionState: 'disconnected',
  serverUrl: DEFAULT_SERVER_URL,
  roomCode: null,
  partnerName: null,
  partnerOnline: false,
  rttMs: null,
  lastError: '',
  binding: { tabId: null, frameId: null, title: '', url: '', videoInfo: null },
  localBuffering: false,
  partnerBuffering: false,
  partnerBufferingName: null,
  pendingEpisode: null,
  messages: [],
};

let renderedMessageCount = 0;
let lastRenderedFirstId = null;

function showError(msg) {
  if (!msg) {
    errorBanner.textContent = '';
    errorBanner.classList.add('hidden');
    return;
  }
  errorBanner.textContent = msg;
  errorBanner.classList.remove('hidden');
}

function statusLabel(state) {
  switch (state) {
    case 'connected':
      return 'Connected';
    case 'connecting':
      return 'Connecting…';
    case 'waking':
      return 'Waking up server…';
    case 'reconnecting':
      return 'Reconnecting…';
    default:
      return 'Disconnected';
  }
}

function renderBinding(binding) {
  if (!binding || binding.tabId === null) {
    boundTabLabel.textContent = 'Not bound';
    boundVideoLabel.textContent = 'Open a YouTube or HTML5 video tab and click Bind This Tab.';
    return;
  }

  boundTabLabel.textContent = binding.title || `Tab #${binding.tabId}`;
  if (binding.frameId === null) {
    boundVideoLabel.textContent = 'Tab bound — waiting for <video> to appear…';
  } else if (binding.videoInfo?.isAd) {
    boundVideoLabel.textContent = `Locked frame #${binding.frameId} (YouTube ad playing — sync paused)`;
  } else if (binding.videoInfo?.hasVideo) {
    const dims = `${binding.videoInfo.width}x${binding.videoInfo.height}`;
    const state = binding.videoInfo.playing ? 'playing' : 'paused';
    boundVideoLabel.textContent = `Locked frame #${binding.frameId} · ${dims} (${state})`;
  } else {
    boundVideoLabel.textContent = `Locked frame #${binding.frameId}`;
  }
}

function renderMessages(messages) {
  const list = messages || [];
  const firstId = list[0]?.id || null;
  if (list.length < renderedMessageCount || firstId !== lastRenderedFirstId) {
    chatFeed.innerHTML = '';
    renderedMessageCount = 0;
  }

  for (let i = renderedMessageCount; i < list.length; i += 1) {
    const item = list[i];
    if (item.kind === 'system') {
      const div = document.createElement('div');
      div.className = 'msg-system';
      div.textContent = item.text;
      chatFeed.appendChild(div);
    } else {
      const wrap = document.createElement('div');
      wrap.className = `msg-chat ${item.mine ? 'mine' : 'theirs'}`;

      const meta = document.createElement('div');
      meta.className = 'msg-meta';
      meta.textContent = item.mine ? 'You' : item.sender || 'Partner';

      const bubble = document.createElement('div');
      bubble.className = 'msg-bubble';
      bubble.textContent = item.text;

      wrap.appendChild(meta);
      wrap.appendChild(bubble);
      chatFeed.appendChild(wrap);
    }
  }

  if (list.length > renderedMessageCount) {
    chatFeed.scrollTop = chatFeed.scrollHeight;
  }
  renderedMessageCount = list.length;
  lastRenderedFirstId = firstId;
}

function renderBufferingBanner(state) {
  if (state.partnerBuffering) {
    const who = state.partnerBufferingName || state.partnerName || 'Partner';
    bufferingBanner.textContent = `Waiting for ${who} to buffer…`;
    bufferingBanner.className = 'status-banner';
    return;
  }
  if (state.localBuffering) {
    bufferingBanner.textContent = 'Buffering your video — partner is waiting…';
    bufferingBanner.className = 'status-banner local';
    return;
  }
  bufferingBanner.textContent = '';
  bufferingBanner.className = 'status-banner hidden';
}

function renderEpisodeBanner(episode) {
  if (!episode || !episode.url) {
    episodeBanner.classList.add('hidden');
    episodeTitle.textContent = '';
    episodeBanner.title = '';
    return;
  }
  episodeSender.textContent = `${episode.fromName || 'Partner'} shared an episode`;
  episodeTitle.textContent = episode.title || episode.url;
  episodeBanner.title = episode.url;
  episodeBanner.classList.remove('hidden');
}

function renderState(next) {
  currentUiState = { ...currentUiState, ...next };

  statusDot.className = `dot ${currentUiState.connectionState}`;
  statusText.textContent = `${statusLabel(currentUiState.connectionState)} · ${BUILD_ID}`;
  rttBadge.textContent =
    currentUiState.rttMs !== null ? `${Math.round(currentUiState.rttMs)} ms` : '-- ms';

  if (document.activeElement !== serverUrlInput && currentUiState.serverUrl) {
    serverUrlInput.value = currentUiState.serverUrl;
  }

  renderBinding(currentUiState.binding);
  showError(currentUiState.lastError);

  if (currentUiState.roomCode) {
    lobbyView.classList.add('hidden');
    roomView.classList.remove('hidden');
    roomCodeText.textContent = currentUiState.roomCode;
    partnerStatus.textContent = currentUiState.partnerName
      ? `${currentUiState.partnerName} (${currentUiState.partnerOnline ? 'online' : 'disconnected'})`
      : 'Waiting for partner to join…';
    renderBufferingBanner(currentUiState);
    renderEpisodeBanner(currentUiState.pendingEpisode);
    renderMessages(currentUiState.messages);
  } else {
    roomView.classList.add('hidden');
    lobbyView.classList.remove('hidden');
    renderBufferingBanner({});
    renderEpisodeBanner(null);
  }
}

function setLobbyBusy(busy) {
  btnCreateRoom.disabled = busy;
  btnJoinRoom.disabled = busy;
}

async function getCurrentWindowId() {
  try {
    const win = await chrome.windows.getCurrent();
    return win?.id;
  } catch {
    return undefined;
  }
}

btnSettings.addEventListener('click', () => {
  settingsPanel.classList.toggle('hidden');
});

btnSaveServer.addEventListener('click', async () => {
  const url = serverUrlInput.value.trim() || DEFAULT_SERVER_URL;
  serverUrlInput.value = url;
  await chrome.storage.local.set({ serverUrl: url });
  chrome.runtime.sendMessage({ target: 'call', type: 'set_server_url', serverUrl: url }).catch(() => {});
  currentUiState.serverUrl = url;
  settingsPanel.classList.add('hidden');
  log('Saved Server URL:', url);
});

btnBindTab.addEventListener('click', async () => {
  showError('');
  const windowId = await getCurrentWindowId();
  const resp = await chrome.runtime.sendMessage({
    target: 'background',
    type: 'bind_active_tab',
    windowId,
  });
  if (!resp?.ok) {
    showError(resp?.error || 'Could not bind active tab.');
    return;
  }
  renderBinding(resp.binding);
});

btnCallTab.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ target: 'background', type: 'open_call_tab' });
});

btnCreateRoom.addEventListener('click', async () => {
  const name = nameInput.value.trim() || 'Host';
  const serverUrl = serverUrlInput.value.trim() || DEFAULT_SERVER_URL;
  await chrome.storage.local.set({ userName: name, serverUrl });

  showError('');
  setLobbyBusy(true);
  try {
    const windowId = await getCurrentWindowId();
    const resp = await chrome.runtime.sendMessage({
      target: 'background',
      type: 'ensure_call_and_forward',
      windowId,
      payload: { type: 'create_room', name, serverUrl },
    });
    if (resp?.ok && resp.state) {
      renderState(resp.state);
    } else if (!resp?.ok) {
      showError(resp?.error || 'Failed to create room.');
    }
  } catch (err) {
    showError(err?.message || 'Failed to create room.');
  } finally {
    setLobbyBusy(false);
  }
});

btnJoinRoom.addEventListener('click', async () => {
  const code = codeInput.value.trim().toUpperCase();
  if (code.length !== 6) {
    showError('Enter a 6-character room code.');
    return;
  }

  const name = nameInput.value.trim() || 'Guest';
  const serverUrl = serverUrlInput.value.trim() || DEFAULT_SERVER_URL;
  await chrome.storage.local.set({ userName: name, serverUrl });

  showError('');
  setLobbyBusy(true);
  try {
    const windowId = await getCurrentWindowId();
    const resp = await chrome.runtime.sendMessage({
      target: 'background',
      type: 'ensure_call_and_forward',
      windowId,
      payload: { type: 'join_room', code, name, serverUrl },
    });
    if (resp?.ok && resp.state) {
      renderState(resp.state);
    } else if (!resp?.ok) {
      showError(resp?.error || 'Failed to join room.');
    }
  } catch (err) {
    showError(err?.message || 'Failed to join room.');
  } finally {
    setLobbyBusy(false);
  }
});

codeInput.addEventListener('input', () => {
  codeInput.value = codeInput.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
});

btnCopyInvite.addEventListener('click', async () => {
  if (!currentUiState.roomCode) return;
  const invite = currentUiState.binding?.url
    ? `Room Code: ${currentUiState.roomCode}\nVideo: ${currentUiState.binding.url}`
    : currentUiState.roomCode;
  try {
    await navigator.clipboard.writeText(invite);
    btnCopyInvite.textContent = 'Copied!';
    setTimeout(() => {
      btnCopyInvite.textContent = 'Copy Code';
    }, 1500);
  } catch {
    showError('Clipboard permission denied.');
  }
});

btnLeaveRoom.addEventListener('click', async () => {
  const resp = await chrome.runtime.sendMessage({ target: 'call', type: 'leave_room' }).catch(() => null);
  if (resp?.state) {
    renderState(resp.state);
  } else {
    renderState({ roomCode: null, connectionState: 'disconnected', messages: [] });
  }
});

btnSyncEpisode.addEventListener('click', async () => {
  showError('');
  btnSyncEpisode.disabled = true;
  try {
    const resp = await chrome.runtime.sendMessage({ target: 'call', type: 'sync_episode' }).catch(() => null);
    if (!resp?.ok) {
      showError(resp?.error || 'Could not push episode.');
      return;
    }
    if (resp.state) renderState(resp.state);
    btnSyncEpisode.textContent = 'Shared!';
    setTimeout(() => {
      btnSyncEpisode.textContent = 'Sync Episode';
    }, 1500);
  } finally {
    btnSyncEpisode.disabled = false;
  }
});

btnResyncNow.addEventListener('click', async () => {
  showError('');
  btnResyncNow.disabled = true;
  try {
    const resp = await chrome.runtime.sendMessage({ target: 'call', type: 'resync_now' }).catch(() => null);
    if (!resp?.ok) {
      showError(resp?.error || 'Could not resync.');
      return;
    }
    if (resp.state) renderState(resp.state);
    btnResyncNow.textContent = 'Resynced!';
    setTimeout(() => {
      btnResyncNow.textContent = 'Resync Now';
    }, 1500);
  } finally {
    btnResyncNow.disabled = false;
  }
});

btnJoinEpisode.addEventListener('click', async () => {
  showError('');
  btnJoinEpisode.disabled = true;
  try {
    const windowId = await getCurrentWindowId();
    const resp = await chrome.runtime.sendMessage({
      target: 'call',
      type: 'join_episode',
      windowId,
    }).catch(() => null);
    if (!resp?.ok) {
      showError(resp?.error || 'Could not open episode.');
      return;
    }
    if (resp.state) renderState(resp.state);
  } finally {
    btnJoinEpisode.disabled = false;
  }
});

btnDismissEpisode.addEventListener('click', async () => {
  const resp = await chrome.runtime.sendMessage({ target: 'call', type: 'dismiss_episode' }).catch(() => null);
  if (resp?.state) {
    renderState(resp.state);
  } else {
    renderEpisodeBanner(null);
  }
});

chatForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = chatInput.value.trim();
  if (!text) return;
  chatInput.value = '';
  const resp = await chrome.runtime.sendMessage({ target: 'call', type: 'send_chat', text }).catch(() => null);
  if (!resp?.ok) {
    showError('Cannot send chat — not connected to room.');
  }
});

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || msg.target !== 'sidepanel') return;
  if (msg.type === 'ui_state_update' && msg.state) {
    renderState(msg.state);
  } else if (msg.type === 'binding_changed' && msg.binding) {
    currentUiState.binding = msg.binding;
    renderBinding(msg.binding);
  } else if (msg.type === 'call_tab_closed') {
    renderState({
      roomCode: null,
      connectionState: 'disconnected',
      lastError: 'Session owner tab was closed.',
      messages: [],
    });
  }
});

(async () => {
  try {
    const saved = await chrome.storage.local.get(['serverUrl', 'userName']);
    serverUrlInput.value = saved.serverUrl || DEFAULT_SERVER_URL;
    if (saved.userName) nameInput.value = saved.userName;
    currentUiState.serverUrl = serverUrlInput.value;
  } catch {
    serverUrlInput.value = DEFAULT_SERVER_URL;
  }

  try {
    let mismatchError = '';
    const bgResp = await chrome.runtime.sendMessage({ target: 'background', type: 'get_binding' }).catch(() => null);
    if (bgResp?.ok) {
      if (bgResp.bgVersion !== BUILD_ID) {
        mismatchError = `Background worker is old (${bgResp.bgVersion || 'old'} vs ${BUILD_ID}). Click Reload (↻) on Watch Party in chrome://extensions or edge://extensions!`;
        showError(mismatchError);
      }
      if (bgResp.binding) {
        renderBinding(bgResp.binding);
      }
    }
    const callResp = await chrome.runtime.sendMessage({ target: 'call', type: 'get_ui_state' }).catch(() => null);
    if (callResp?.ok && callResp.state) {
      renderState({
        ...callResp.state,
        lastError: mismatchError || callResp.state.lastError,
      });
    }
  } catch {
    // Ignore
  }

  log('Side panel ready.');
})();
