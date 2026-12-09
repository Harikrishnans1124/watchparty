importScripts('config.js');

const DEBUG = Boolean(globalThis.WATCH_PARTY_CONFIG?.DEBUG);
const BUILD_ID = globalThis.WATCH_PARTY_CONFIG?.BUILD_ID || 'unknown';
const CALL_PAGE_URL = chrome.runtime.getURL('call.html');
const SESSION_KEY = 'wp_bg_state_v1';

function log(...args) {
  if (DEBUG) {
    console.log('[WatchParty][background]', ...args);
  }
}

let state = {
  boundTabId: null,
  boundFrameId: null,
  boundTabTitle: '',
  boundTabUrl: '',
  callTabId: null,
};

// tabId -> Map<frameId, videoInfo>
const candidatesByTab = new Map();
let callReadyResolvers = [];
let isCallReady = false;

const stateReadyPromise = (async () => {
  try {
    const stored = await chrome.storage.session.get(SESSION_KEY);
    if (stored && stored[SESSION_KEY]) {
      state = { ...state, ...stored[SESSION_KEY] };
      log('Hydrated background state from session storage:', state);
    }
  } catch (err) {
    log('Failed to hydrate session storage:', err);
  }
})();

async function saveState() {
  try {
    await chrome.storage.session.set({ [SESSION_KEY]: state });
  } catch (err) {
    log('Failed to persist session storage:', err);
  }
}

async function configureSidePanel() {
  if (!chrome.sidePanel) return;
  try {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
    log('Side panel behavior set to open on action click.');
  } catch (err) {
    log('setPanelBehavior failed:', err);
  }
}

chrome.runtime.onInstalled.addListener((details) => {
  log('onInstalled:', details.reason);
  configureSidePanel();
});

chrome.runtime.onStartup.addListener(() => {
  log('onStartup');
  configureSidePanel();
});

chrome.action.onClicked.addListener(async (tab) => {
  try {
    if (chrome.sidePanel?.open && tab?.windowId !== undefined) {
      await chrome.sidePanel.open({ windowId: tab.windowId });
    }
  } catch (err) {
    log('action.onClicked sidePanel.open failed:', err);
  }
});

configureSidePanel();

function getBoundVideoInfo() {
  if (state.boundTabId === null || state.boundFrameId === null) return null;
  return candidatesByTab.get(state.boundTabId)?.get(state.boundFrameId) || null;
}

function getBindingSnapshot() {
  return {
    tabId: state.boundTabId,
    frameId: state.boundFrameId,
    title: state.boundTabTitle,
    url: state.boundTabUrl,
    videoInfo: getBoundVideoInfo(),
  };
}

function notifyBindingChanged() {
  const binding = getBindingSnapshot();
  chrome.runtime.sendMessage({
    target: 'sidepanel',
    type: 'binding_changed',
    binding,
  }).catch(() => {});

  if (state.callTabId !== null) {
    chrome.tabs.sendMessage(state.callTabId, {
      target: 'call',
      type: 'binding_changed',
      binding,
    }).catch(() => {});
  }
}

function notifyCallTab(payload) {
  if (state.callTabId === null) return;
  chrome.tabs.sendMessage(state.callTabId, { ...payload, target: 'call' }).catch((err) => {
    log('Failed sending to callTabId', state.callTabId, err?.message);
  });
}

function scoreCandidate(info) {
  if (!info || !info.hasVideo) return -1;
  const area = Math.max(0, (info.width || 0) * (info.height || 0));
  const visibleBoost = info.width >= 120 && info.height >= 80 ? 1e9 : 0;
  const playingBoost = info.playing ? 1e7 : 0;
  const durationBoost = Number.isFinite(info.duration) ? Math.min(info.duration, 10000) * 10 : 0;
  return visibleBoost + playingBoost + Math.min(area, 1e6) + durationBoost;
}

function electWinningFrame(tabId) {
  if (tabId !== state.boundTabId) return;
  const frameMap = candidatesByTab.get(tabId);
  if (!frameMap) return;

  const prevFrameId = state.boundFrameId;
  const current = prevFrameId !== null ? frameMap.get(prevFrameId) : null;

  let bestFrameId = null;
  let bestScore = -1;

  for (const [frameId, info] of frameMap.entries()) {
    const score = scoreCandidate(info);
    if (score > bestScore) {
      bestScore = score;
      bestFrameId = frameId;
    }
  }

  if (bestScore < 0) {
    if (state.boundFrameId !== null) {
      log(`Bound frame ${state.boundFrameId} lost its video on tab ${tabId}`);
      state.boundFrameId = null;
      saveState();
      notifyBindingChanged();
    }
    return;
  }

  // Keep existing bound frame stable if it still has a valid visible video and isn't superseded by a playing video while idle
  const currentScore = current ? scoreCandidate(current) : -1;
  let chosenFrameId = bestFrameId;
  if (
    current &&
    current.hasVideo &&
    currentScore >= 1e9 &&
    bestFrameId !== prevFrameId &&
    !(frameMap.get(bestFrameId)?.playing && !current.playing)
  ) {
    chosenFrameId = prevFrameId;
  }

  if (chosenFrameId !== prevFrameId) {
    state.boundFrameId = chosenFrameId;
    saveState();
    log(`Locked bound target to tab=${tabId}, frame=${chosenFrameId}`, frameMap.get(chosenFrameId));
    notifyBindingChanged();
    notifyCallTab({
      type: 'bound_video_ready',
      binding: getBindingSnapshot(),
    });
  }
}

async function probeTabVideos(tabId) {
  candidatesByTab.set(tabId, new Map());
  try {
    await chrome.tabs.sendMessage(tabId, { target: 'content', type: 'probe_videos' });
  } catch (err) {
    log(`Initial probe failed on tab ${tabId}, injecting content.js:`, err?.message);
    try {
      await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        files: ['config.js', 'content.js'],
      });
      await chrome.tabs.sendMessage(tabId, { target: 'content', type: 'probe_videos' });
    } catch (injectErr) {
      log(`Could not inject content script into tab ${tabId}:`, injectErr?.message);
    }
  }
}

function isBindableUrl(url) {
  if (!url) return false;
  return url.startsWith('http://') || url.startsWith('https://') || url.startsWith('file://');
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

async function bindTab(tabId) {
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return { ok: false, error: 'Tab no longer exists.' };
  }

  if (!isBindableUrl(tab.url)) {
    return { ok: false, error: 'Focus a video webpage tab (YouTube / HTML5) before binding.' };
  }

  state.boundTabId = tab.id;
  state.boundFrameId = null;
  state.boundTabTitle = tab.title || 'Untitled Tab';
  state.boundTabUrl = tab.url || '';
  await saveState();
  notifyBindingChanged();

  log(`Bound tab=${tab.id} (${state.boundTabTitle})`);
  await probeTabVideos(tab.id);
  return { ok: true, binding: getBindingSnapshot() };
}

async function bindActiveTab(windowId) {
  const query = windowId !== undefined ? { active: true, windowId } : { active: true, lastFocusedWindow: true };
  const activeTabs = await chrome.tabs.query(query);
  let candidate = activeTabs.find((t) => isBindableUrl(t.url));

  if (!candidate) {
    const windowTabs = await chrome.tabs.query(windowId !== undefined ? { windowId } : { lastFocusedWindow: true });
    candidate = windowTabs
      .filter((t) => isBindableUrl(t.url))
      .sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0];
  }

  if (!candidate) {
    return { ok: false, error: 'No webpage tab found. Open a video tab first.' };
  }

  return bindTab(candidate.id);
}

function resolveCallReady() {
  isCallReady = true;
  const resolvers = callReadyResolvers;
  callReadyResolvers = [];
  for (const resolve of resolvers) {
    resolve();
  }
}

function waitForCallReady(timeoutMs = 4000) {
  if (isCallReady) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      callReadyResolvers = callReadyResolvers.filter((r) => r !== onReady);
      reject(new Error('Timed out waiting for call.html owner tab to initialize.'));
    }, timeoutMs);

    function onReady() {
      clearTimeout(timer);
      resolve();
    }

    callReadyResolvers.push(onReady);
  });
}

async function ensureCallTab(makeActive = false) {
  const existing = await chrome.tabs.query({ url: CALL_PAGE_URL });
  if (existing.length > 0) {
    const callTab = existing[0];
    state.callTabId = callTab.id;
    await saveState();

    // Check if call.js is already responsive
    try {
      const resp = await chrome.tabs.sendMessage(callTab.id, { target: 'call', type: 'ping_call' });
      if (resp?.ok) {
        isCallReady = true;
      }
    } catch {
      isCallReady = false;
    }

    if (makeActive) {
      await chrome.tabs.update(callTab.id, { active: true });
    }
    if (!isCallReady) {
      await waitForCallReady();
    }
    return callTab.id;
  }

  isCallReady = false;
  const created = await chrome.tabs.create({
    url: CALL_PAGE_URL,
    pinned: true,
    active: makeActive,
  });
  state.callTabId = created.id;
  await saveState();
  log('Opened pinned call.html owner tab:', created.id);
  await waitForCallReady();
  return created.id;
}

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  await stateReadyPromise;
  if (tabId !== state.boundTabId) return;

  if (changeInfo.title || changeInfo.url) {
    state.boundTabTitle = tab.title || state.boundTabTitle;
    state.boundTabUrl = tab.url || state.boundTabUrl;
    await saveState();
    notifyBindingChanged();
  }

  if (changeInfo.url) {
    // YouTube SPA transitions change URL without reloading content.js; keep boundFrameId unless video vanishes
    log(`Bound tab ${tabId} updated URL:`, changeInfo.url);
  }

  if (changeInfo.status === 'complete') {
    await probeTabVideos(tabId);
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await stateReadyPromise;
  candidatesByTab.delete(tabId);

  if (tabId === state.boundTabId) {
    log(`Bound tab ${tabId} was closed.`);
    state.boundTabId = null;
    state.boundFrameId = null;
    state.boundTabTitle = '';
    state.boundTabUrl = '';
    await saveState();
    notifyBindingChanged();
  }

  if (tabId === state.callTabId) {
    log('Pinned call.html owner tab was closed.');
    state.callTabId = null;
    isCallReady = false;
    await saveState();
    chrome.runtime.sendMessage({
      target: 'sidepanel',
      type: 'call_tab_closed',
    }).catch(() => {});
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== 'background') return false;

  (async () => {
    await stateReadyPromise;

    switch (msg.type) {
      case 'call_ready': {
        if (sender.tab?.id) {
          state.callTabId = sender.tab.id;
          await saveState();
        }
        resolveCallReady();
        sendResponse({ ok: true, binding: getBindingSnapshot(), bgVersion: BUILD_ID });
        break;
      }

      case 'get_binding': {
        if (state.boundTabId !== null) {
          try {
            await chrome.tabs.get(state.boundTabId);
          } catch {
            state.boundTabId = null;
            state.boundFrameId = null;
            state.boundTabTitle = '';
            state.boundTabUrl = '';
            await saveState();
          }
        }
        sendResponse({
          ok: true,
          binding: getBindingSnapshot(),
          callTabOpen: state.callTabId !== null,
          bgVersion: BUILD_ID,
        });
        break;
      }

      case 'bind_active_tab': {
        const result = await bindActiveTab(msg.windowId);
        sendResponse(result);
        break;
      }

      case 'open_call_tab': {
        const tabId = await ensureCallTab(true);
        sendResponse({ ok: true, callTabId: tabId });
        break;
      }

      case 'focus_bound_tab': {
        if (state.boundTabId === null) {
          sendResponse({ ok: false });
          return;
        }
        try {
          const tab = await chrome.tabs.get(state.boundTabId);
          await chrome.tabs.update(tab.id, { active: true });
          if (tab.windowId !== undefined) {
            await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
          }
          sendResponse({ ok: true });
        } catch {
          sendResponse({ ok: false });
        }
        break;
      }

      case 'ensure_call_and_forward': {
        if (state.boundTabId === null) {
          await bindActiveTab(msg.windowId);
        }
        const callTabId = await ensureCallTab(false);
        const resp = await chrome.tabs.sendMessage(callTabId, {
          ...msg.payload,
          target: 'call',
          boundUrl: state.boundTabUrl,
          boundTitle: state.boundTabTitle,
        });
        sendResponse(resp);
        break;
      }

      case 'video_presence': {
        const tabId = sender.tab?.id;
        const frameId = sender.frameId;
        if (tabId === undefined || frameId === undefined) {
          sendResponse({ ok: false });
          return;
        }
        if (tabId !== state.boundTabId) {
          sendResponse({ ok: false, ignored: true });
          return;
        }

        let frameMap = candidatesByTab.get(tabId);
        if (!frameMap) {
          frameMap = new Map();
          candidatesByTab.set(tabId, frameMap);
        }

        const prevBoundFrameId = state.boundFrameId;
        const prevHadVideo = Boolean(frameMap.get(frameId)?.hasVideo);
        frameMap.set(frameId, {
          hasVideo: Boolean(msg.hasVideo),
          width: msg.width || 0,
          height: msg.height || 0,
          playing: Boolean(msg.playing),
          duration: msg.duration || 0,
          currentTime: msg.currentTime || 0,
          rate: msg.rate || 1,
          isAd: Boolean(msg.isAd),
          updatedAt: Date.now(),
        });

        electWinningFrame(tabId);
        if (
          state.boundFrameId === frameId &&
          prevBoundFrameId === frameId &&
          msg.hasVideo &&
          (msg.freshLoad || !prevHadVideo)
        ) {
          notifyCallTab({
            type: 'bound_video_ready',
            binding: getBindingSnapshot(),
          });
        }
        sendResponse({ ok: true, isBound: state.boundFrameId === frameId });
        break;
      }

      case 'get_bound_episode_info': {
        if (state.boundTabId === null) {
          sendResponse({ ok: false, error: 'No video tab bound. Click "Bind This Tab" on your video first.' });
          return;
        }
        let tab;
        try {
          tab = await chrome.tabs.get(state.boundTabId);
        } catch {
          sendResponse({ ok: false, error: 'Bound video tab was closed. Bind a new video tab.' });
          return;
        }
        if (!isHttpUrl(tab.url)) {
          sendResponse({
            ok: false,
            error: 'Bound tab must be an http:// or https:// webpage to sync episode.',
          });
          return;
        }
        state.boundTabTitle = tab.title || state.boundTabTitle;
        state.boundTabUrl = tab.url;
        await saveState();
        notifyBindingChanged();

        let videoState = null;
        if (state.boundFrameId !== null) {
          try {
            videoState = await chrome.tabs.sendMessage(
              state.boundTabId,
              { target: 'content', type: 'request_video_state' },
              { frameId: state.boundFrameId },
            );
          } catch (err) {
            log('Could not read videoState for sync_episode:', err?.message);
          }
        }

        sendResponse({
          ok: true,
          url: tab.url,
          title: tab.title || tab.url,
          videoState,
        });
        break;
      }

      case 'navigate_bound_tab': {
        if (!isHttpUrl(msg.url)) {
          sendResponse({ ok: false, error: 'Invalid episode URL.' });
          return;
        }

        if (state.boundTabId !== null) {
          try {
            const tab = await chrome.tabs.get(state.boundTabId);
            if (tab.url === msg.url) {
              await chrome.tabs.update(tab.id, { active: true });
              await probeTabVideos(tab.id);
              sendResponse({ ok: true, alreadyAtUrl: true, binding: getBindingSnapshot() });
              return;
            }
            state.boundFrameId = null;
            state.boundTabUrl = msg.url;
            state.boundTabTitle = msg.title || msg.url;
            candidatesByTab.delete(tab.id);
            await saveState();
            await chrome.tabs.update(tab.id, { url: msg.url, active: true });
            notifyBindingChanged();
            sendResponse({ ok: true, navigated: true, binding: getBindingSnapshot() });
            return;
          } catch {
            state.boundTabId = null;
            state.boundFrameId = null;
          }
        }

        const createOpts = { url: msg.url, active: true };
        if (msg.windowId !== undefined) {
          createOpts.windowId = msg.windowId;
        }
        const created = await chrome.tabs.create(createOpts);
        state.boundTabId = created.id;
        state.boundFrameId = null;
        state.boundTabUrl = msg.url;
        state.boundTabTitle = msg.title || msg.url;
        await saveState();
        notifyBindingChanged();
        sendResponse({ ok: true, navigated: true, createdTab: true, binding: getBindingSnapshot() });
        break;
      }

      case 'local_video_event':
      case 'local_sync_tick':
      case 'local_buffering':
      case 'ad_ended':
      case 'autoplay_blocked': {
        const tabId = sender.tab?.id;
        const frameId = sender.frameId;
        if (tabId !== state.boundTabId || frameId !== state.boundFrameId) {
          log(`Ignored ${msg.type} from unbound target tab=${tabId}, frame=${frameId} (bound: ${state.boundTabId}/${state.boundFrameId})`);
          sendResponse({ ok: false, ignored: true });
          return;
        }
        notifyCallTab(msg);
        sendResponse({ ok: true });
        break;
      }

      case 'apply_remote_state':
      case 'apply_drift_tick':
      case 'request_video_state':
      case 'set_buffering_banner':
      case 'show_reaction': {
        if (state.boundTabId === null || state.boundFrameId === null) {
          sendResponse({ ok: false, error: 'No bound video frame.' });
          return;
        }
        try {
          const resp = await chrome.tabs.sendMessage(
            state.boundTabId,
            { ...msg, target: 'content' },
            { frameId: state.boundFrameId },
          );
          if (!resp) {
            log('Bound frame returned empty response:', {
              tabId: state.boundTabId,
              frameId: state.boundFrameId,
              type: msg.type,
            });
            sendResponse({
              ok: false,
              error: `Empty response from tab ${state.boundTabId} frame ${state.boundFrameId}. Refresh the video tab and click Bind This Tab.`,
            });
          } else {
            sendResponse(resp);
          }
        } catch (err) {
          log('Failed forwarding command to bound frame:', err?.message);
          sendResponse({ ok: false, error: err?.message || 'Bound frame unreachable.' });
        }
        break;
      }

      default:
        sendResponse({ ok: false, error: `Unknown background message: ${msg.type}` });
    }
  })().catch((err) => {
    log('Message handler error:', err);
    sendResponse({ ok: false, error: err?.message || 'Internal error' });
  });

  return true;
});
