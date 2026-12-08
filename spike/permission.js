const DEBUG = Boolean(globalThis.DEBUG);

const btnGrant = document.getElementById('btnGrant');
const statusEl = document.getElementById('status');

function log(...args) {
  if (DEBUG) {
    console.log('[WatchParty Spike][permission]', ...args);
  }
}

btnGrant.addEventListener('click', async () => {
  statusEl.textContent = 'Requesting getUserMedia...';
  log('Requesting getUserMedia from extension tab...');

  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
    log('Permission granted in extension tab. Stopping temporary tracks.');
    stream.getTracks().forEach((t) => t.stop());
    statusEl.textContent = 'SUCCESS: Permission granted! You can close this tab and retry in the Side Panel.';
  } catch (err) {
    log('Permission request failed in extension tab:', err);
    statusEl.textContent = `FAILED: ${err.name} - ${err.message}`;
  }
});
