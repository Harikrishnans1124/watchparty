importScripts('config.js');

const DEBUG = Boolean(globalThis.DEBUG);

function log(...args) {
  if (DEBUG) {
    console.log('[WatchParty Spike][background]', ...args);
  }
}

async function configureSidePanel() {
  if (!chrome.sidePanel) {
    log('chrome.sidePanel API is unavailable in this browser.');
    return;
  }

  try {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
    log('Side panel configured to open on action click.');
  } catch (err) {
    log('setPanelBehavior failed, falling back to action.onClicked:', err);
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
  log('action.onClicked fallback fired for tab:', tab?.id);
  try {
    if (chrome.sidePanel?.open && tab?.windowId !== undefined) {
      await chrome.sidePanel.open({ windowId: tab.windowId });
    }
  } catch (err) {
    log('Failed to open side panel from action.onClicked:', err);
  }
});

configureSidePanel();
