const DEBUG = Boolean(globalThis.DEBUG);

const btnCam = document.getElementById('btnCam');
const btnPip = document.getElementById('btnPip');
const btnOpenCallTab = document.getElementById('btnOpenCallTab');
const btnGrantTab = document.getElementById('btnGrantTab');
const permFallback = document.getElementById('permFallback');
const localVideo = document.getElementById('localVideo');
const counterVal = document.getElementById('counterVal');
const visibilityVal = document.getElementById('visibilityVal');
const streamVal = document.getElementById('streamVal');
const pipSupportVal = document.getElementById('pipSupportVal');
const logBox = document.getElementById('log');

let localStream = null;
let pipWindow = null;
let pipCounterEl = null;
let secondsAlive = 0;

function log(message, data) {
  const time = new Date().toLocaleTimeString();
  const line = data !== undefined ? `${time} ${message} ${JSON.stringify(data)}` : `${time} ${message}`;

  if (DEBUG) {
    if (data !== undefined) {
      console.log(`[WatchParty Spike][sidepanel] ${message}`, data);
    } else {
      console.log(`[WatchParty Spike][sidepanel] ${message}`);
    }
  }

  const entry = document.createElement('div');
  entry.textContent = line;
  logBox.appendChild(entry);
  logBox.scrollTop = logBox.scrollHeight;
}

function updateStats() {
  counterVal.textContent = `${secondsAlive}s`;
  visibilityVal.textContent = document.visibilityState;
  pipSupportVal.textContent = 'documentPictureInPicture' in window ? 'supported' : 'NOT supported';

  if (!localStream) {
    streamVal.textContent = 'none';
  } else {
    const tracks = localStream.getTracks().map((t) => `${t.kind}:${t.readyState}`);
    streamVal.textContent = `active=${localStream.active} (${tracks.join(', ')})`;
  }

  if (pipCounterEl) {
    pipCounterEl.textContent = `Alive: ${secondsAlive}s`;
  }
}

setInterval(() => {
  secondsAlive += 1;
  updateStats();
  if (DEBUG && secondsAlive % 10 === 0) {
    console.log('[WatchParty Spike][sidepanel] heartbeat tick', {
      secondsAlive,
      visibility: document.visibilityState,
      streamActive: localStream?.active ?? false,
      pipOpen: Boolean(pipWindow && !pipWindow.closed),
    });
  }
}, 1000);

document.addEventListener('visibilitychange', () => {
  log(`visibilitychange -> ${document.visibilityState}`);
  updateStats();
});

window.addEventListener('pagehide', () => {
  if (DEBUG) {
    console.log('[WatchParty Spike][sidepanel] pagehide fired (panel unloading)');
  }
});

async function startCamera() {
  if (localStream) {
    stopCamera();
    return;
  }

  log('Requesting getUserMedia({ video: true, audio: true })...');
  permFallback.classList.remove('visible');

  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
    localStream = stream;
    localVideo.srcObject = stream;
    await localVideo.play().catch((e) => log('localVideo.play warning:', e.message));

    btnCam.textContent = 'Stop Cam & Mic';

    stream.getTracks().forEach((track) => {
      const settings = track.getSettings ? track.getSettings() : {};
      log(`Track started: ${track.kind}`, {
        label: track.label,
        width: settings.width,
        height: settings.height,
        frameRate: settings.frameRate,
      });
      track.addEventListener('ended', () => {
        log(`Track ended unexpectedly: ${track.kind}`);
        updateStats();
      });
    });

    if (pipWindow && !pipWindow.closed) {
      attachVideoToPip(pipWindow);
    }
  } catch (err) {
    log(`getUserMedia failed: ${err.name} - ${err.message}`);
    if (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError' || err.name === 'SecurityError') {
      permFallback.classList.add('visible');
    }
  }

  updateStats();
}

function stopCamera() {
  if (!localStream) return;
  localStream.getTracks().forEach((t) => t.stop());
  localStream = null;
  localVideo.srcObject = null;
  if (pipWindow && !pipWindow.closed) {
    attachVideoToPip(pipWindow);
  }
  btnCam.textContent = 'Start Cam & Mic';
  log('Stopped local cam & mic.');
  updateStats();
}

function attachVideoToPip(win) {
  const existingVideo = win.document.getElementById('pipVideo');
  if (existingVideo) {
    existingVideo.srcObject = localStream;
    if (localStream) {
      existingVideo.play().catch((e) => log('pipVideo.play warning:', e.message));
    }
  }
}

async function openDocPip() {
  if (!('documentPictureInPicture' in window)) {
    log('Document Picture-in-Picture API is NOT available in this browser.');
    return;
  }

  if (pipWindow && !pipWindow.closed) {
    pipWindow.close();
    return;
  }

  log('Opening Document PiP window...');
  try {
    pipWindow = await window.documentPictureInPicture.requestWindow({
      width: 320,
      height: 240,
    });

    const doc = pipWindow.document;
    const style = doc.createElement('style');
    style.textContent = `
      body {
        margin: 0;
        background: #0b0d12;
        color: #f1f3f5;
        font-family: system-ui, sans-serif;
        display: flex;
        flex-direction: column;
        height: 100vh;
        overflow: hidden;
      }
      video {
        width: 100%;
        height: 100%;
        object-fit: cover;
        background: #000;
      }
      #pipBadge {
        position: fixed;
        top: 6px;
        left: 6px;
        padding: 3px 7px;
        border-radius: 4px;
        background: rgba(0, 0, 0, 0.72);
        font-size: 11px;
        font-family: ui-monospace, monospace;
      }
    `;
    doc.head.appendChild(style);

    const video = doc.createElement('video');
    video.id = 'pipVideo';
    video.autoplay = true;
    video.muted = true;
    video.playsInline = true;
    doc.body.appendChild(video);

    pipCounterEl = doc.createElement('div');
    pipCounterEl.id = 'pipBadge';
    pipCounterEl.textContent = `Alive: ${secondsAlive}s`;
    doc.body.appendChild(pipCounterEl);

    if (localStream) {
      attachVideoToPip(pipWindow);
    } else {
      log('Note: PiP opened without active camera stream (counter badge still active).');
    }

    btnPip.textContent = 'Close PiP';
    log('Document PiP window opened.');

    pipWindow.addEventListener('pagehide', () => {
      log('Document PiP window closed.');
      pipWindow = null;
      pipCounterEl = null;
      btnPip.textContent = 'Pop Out Cams';
    });
  } catch (err) {
    log(`Document PiP failed: ${err.name} - ${err.message}`);
  }
}

btnCam.addEventListener('click', startCamera);
btnPip.addEventListener('click', openDocPip);
btnOpenCallTab.addEventListener('click', () => {
  const url = chrome.runtime.getURL('call.html');
  log('Opening Option B call tab:', url);
  chrome.tabs.create({ url, pinned: true });
});
btnGrantTab.addEventListener('click', () => {
  const url = chrome.runtime.getURL('permission.html');
  log('Opening permission helper tab:', url);
  chrome.tabs.create({ url });
});

updateStats();
log('Side panel ready.', { userAgent: navigator.userAgent });
