// Shared debug config for Stage 0 spike
globalThis.DEBUG = true;

function debugLog(scope, ...args) {
  if (globalThis.DEBUG) {
    console.log(`[WatchParty Spike][${scope}]`, ...args);
  }
}
