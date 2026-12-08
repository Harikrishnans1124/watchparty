const DEBUG = Boolean(globalThis.DEBUG);

const btnCam = document.getElementById('btnCam');
const btnDocPip = document.getElementById('btnDocPip');
const btnVideoPip = document.getElementById('btnVideoPip');
const localVideo = document.getElementById('localVideo');
const counterVal = document.getElementById('counterVal');
const visibilityVal = document.getElementById('visibilityVal');
const streamVal = document.getElementById('streamVal');
const docPipVal = document.getElementById('docPipVal');
const videoPipVal = document.getElementById('videoPipVal');
const logBox = document.getElementById('log');

let localStream = null;
let pipWindow = null;
let pipCounterEl = null;
let secondsAlive = 0;

function log(message, data) {
  const time = new Date().toISOString().slice(11, 23);
  const line = data !== undefined ? `${time} ${message} ${JSON.stringify(data)}` : `${time} ${message}`;

  if (DEBUG) {
    if (data !== undefined) {
      console.log(`[WatchParty Spike][call] ${message}`, data);
    } else {
      console.log(`[WatchParty Spike][call] ${message}`);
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
  docPipVal.textContent = 'documentPictureInPicture' in window ? 'supported' : 'NOT supported';
  videoPipVal.textContent = document.pictureInPictureEnabled ? 'supported' : 'NOT supported';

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
    console.log('[WatchParty Spike][call] heartbeat tick', {
      secondsAlive,
      visibility: document.visibilityState,
      streamActive: localStream?.active ?? false,
      docPipOpen: Boolean(pipWindow && !pipWindow.closed),
      videoPipOpen: Boolean(document.pictureInPictureElement),
    });
  }
}, 1000);

document.addEventListener('visibilitychange', () => {
  log(`visibilitychange -> ${document.visibilityState}`);
  updateStats();
});

async function startCamera() {
  if (localStream) {
    stopCamera();
    return;
  }

  log('Requesting getUserMedia({ video: true, audio: true })...');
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
      attachVideoToDocPip(pipWindow);
    }
  } catch (err) {
    log(`getUserMedia failed: ${err.name} - ${err.message}`);
  }

  updateStats();
}

function stopCamera() {
  if (!localStream) return;
  localStream.getTracks().forEach((t) => t.stop());
  localStream = null;
  localVideo.srcObject = null;
  if (pipWindow && !pipWindow.closed) {
    attachVideoToDocPip(pipWindow);
  }
  if (document.pictureInPictureElement === localVideo) {
    document.exitPictureInPicture().catch(() => {});
  }
  btnCam.textContent = 'Start Cam & Mic';
  log('Stopped local cam & mic.');
  updateStats();
}

function attachVideoToDocPip(win) {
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
    log('Document PiP API NOT available.');
    return;
  }

  if (pipWindow && !pipWindow.closed) {
    pipWindow.close();
    return;
  }

  log('Opening Document PiP window from call tab...');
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
      attachVideoToDocPip(pipWindow);
    }

    btnDocPip.textContent = 'Close Doc PiP';
    log('Document PiP window opened from call tab.');

    pipWindow.addEventListener('pagehide', () => {
      log('Document PiP window closed.');
      pipWindow = null;
      pipCounterEl = null;
      btnDocPip.textContent = 'Pop Out (Doc PiP)';
    });
  } catch (err) {
    log(`Document PiP failed: ${err.name} - ${err.message}`);
  }
}

async function openVideoPip() {
  if (!document.pictureInPictureEnabled || typeof localVideo.requestPictureInPicture !== 'function') {
    log('Standard Video PiP is NOT available.');
    return;
  }

  if (document.pictureInPictureElement) {
    await document.exitPictureInPicture();
    return;
  }

  if (!localStream) {
    log('Start Cam & Mic first before testing Video PiP.');
    return;
  }

  log('Opening Standard Video PiP from call tab...');
  try {
    await localVideo.requestPictureInPicture();
    log('Standard Video PiP opened.');
  } catch (err) {
    log(`Standard Video PiP failed: ${err.name} - ${err.message}`);
  }
}

localVideo.addEventListener('enterpictureinpicture', () => {
  log('enterpictureinpicture event fired.');
  btnVideoPip.textContent = 'Close Video PiP';
});

localVideo.addEventListener('leavepictureinpicture', () => {
  log('leavepictureinpicture event fired.');
  btnVideoPip.textContent = 'Pop Out (Video PiP)';
});

btnCam.addEventListener('click', startCamera);
btnDocPip.addEventListener('click', openDocPip);
btnVideoPip.addEventListener('click', openVideoPip);

updateStats();
log('Call tab ready.', { userAgent: navigator.userAgent });
