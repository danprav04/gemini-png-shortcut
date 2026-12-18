import {
  MESSAGE_TYPES,
  STORAGE_KEYS,
  WATCHER_STATUS,
  isGeminiUrl
} from '../shared/utils.js';
import {
  getDownloadsDirHandle,
  queryHandlePermission
} from '../shared/handle-store.js';

const OFFSCREEN_PATH = 'offscreen/offscreen.html';
const ENSURE_WATCHER_ALARM = 'ensure-watcher';

// In-flight mutex only for preventing concurrent createDocument() races within one SW turn.
let creatingOffscreenPromise = null;

/**
 * Read current extension state from chrome.storage.local with defaults.
 */
async function getStoredState() {
  const result = await chrome.storage.local.get({
    [STORAGE_KEYS.ENABLED]: true,
    [STORAGE_KEYS.WATCHER_STATUS]: WATCHER_STATUS.NOT_CONFIGURED,
    [STORAGE_KEYS.FOLDER_NAME]: null,
    [STORAGE_KEYS.LAST_UPLOAD]: null,
    [STORAGE_KEYS.LAST_ERROR]: null
  });
  return result;
}

/**
 * Get the active tab of the most recently focused normal Chrome window if it is on Gemini.
 * @returns {Promise<chrome.tabs.Tab | null>}
 */
async function getActiveGeminiTab() {
  try {
    const win = await chrome.windows.getLastFocused({
      populate: true,
      windowTypes: ['normal', 'app']
    });
    if (!win || win.state === 'minimized' || !Array.isArray(win.tabs)) {
      return null;
    }
    const activeTab = win.tabs.find((tab) => tab.active);
    if (activeTab && isGeminiUrl(activeTab.url)) {
      return activeTab;
    }
  } catch (err) {
    console.warn('[GeminiPNG] Could not inspect last focused window:', err);
  }
  return null;
}

/**
 * Check whether an offscreen document is currently open.
 * @returns {Promise<boolean>}
 */
async function hasOffscreenDocument() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_PATH)]
  });
  return contexts.length > 0;
}

/**
 * Ensure the offscreen watcher document is open. Uses an in-flight promise lock to prevent duplicates.
 */
async function ensureOffscreenDocument() {
  if (await hasOffscreenDocument()) {
    return;
  }
  if (creatingOffscreenPromise) {
    await creatingOffscreenPromise;
    return;
  }
  creatingOffscreenPromise = chrome.offscreen.createDocument({
    url: OFFSCREEN_PATH,
    reasons: [chrome.offscreen.Reason.BLOBS],
    justification: 'Observe the user-selected Downloads folder with FileSystemObserver and read new PNG files.'
  });
  try {
    await creatingOffscreenPromise;
  } finally {
    creatingOffscreenPromise = null;
  }
}

/**
 * Close the offscreen document if it is currently running.
 */
async function closeOffscreenDocument() {
  if (creatingOffscreenPromise) {
    try {
      await creatingOffscreenPromise;
    } catch {
      // Ignore creation failure when shutting down
    }
  }
  if (!(await hasOffscreenDocument())) {
    return;
  }
  try {
    await chrome.offscreen.closeDocument();
  } catch (err) {
    console.warn('[GeminiPNG] Failed to close offscreen document:', err);
  }
}

/**
 * Update the toolbar icon badge based on toggle, watcher health, and active Gemini tab.
 */
async function updateBadge() {
  const state = await getStoredState();
  const enabled = Boolean(state[STORAGE_KEYS.ENABLED]);
  const watcherStatus = state[STORAGE_KEYS.WATCHER_STATUS];

  if (!enabled) {
    await chrome.action.setBadgeText({ text: '' });
    return;
  }

  if (
    watcherStatus === WATCHER_STATUS.NOT_CONFIGURED ||
    watcherStatus === WATCHER_STATUS.NEEDS_PERMISSION ||
    watcherStatus === WATCHER_STATUS.ERROR
  ) {
    await chrome.action.setBadgeText({ text: '!' });
    await chrome.action.setBadgeBackgroundColor({ color: '#F59E0B' });
    return;
  }

  const geminiTab = await getActiveGeminiTab();
  await chrome.action.setBadgeText({ text: 'ON' });
  await chrome.action.setBadgeBackgroundColor({
    color: geminiTab ? '#10B981' : '#475569'
  });
}

/**
 * Briefly flash a checkmark badge when a PNG attaches to Gemini.
 */
async function flashUploadBadge() {
  await chrome.action.setBadgeText({ text: 'OK' });
  await chrome.action.setBadgeBackgroundColor({ color: '#10B981' });
  setTimeout(async () => {
    try {
      await updateBadge();
    } catch {
      // Ignore badge update errors if worker is shutting down
    }
  }, 2000);
}

/**
 * Synchronize the offscreen watcher, alarm, and storage status with current user settings and permissions.
 */
async function syncWatcherLifecycle() {
  const state = await getStoredState();
  const enabled = Boolean(state[STORAGE_KEYS.ENABLED]);

  if (!enabled) {
    await chrome.alarms.clear(ENSURE_WATCHER_ALARM);
    await closeOffscreenDocument();
    await chrome.storage.local.set({
      [STORAGE_KEYS.WATCHER_STATUS]: WATCHER_STATUS.OFF,
      [STORAGE_KEYS.LAST_ERROR]: null
    });
    await updateBadge();
    return;
  }

  await chrome.alarms.create(ENSURE_WATCHER_ALARM, { periodInMinutes: 0.5 });

  let dirHandle = null;
  try {
    dirHandle = await getDownloadsDirHandle();
  } catch (err) {
    console.error('[GeminiPNG] Failed reading handle from IndexedDB:', err);
    await chrome.storage.local.set({
      [STORAGE_KEYS.WATCHER_STATUS]: WATCHER_STATUS.ERROR,
      [STORAGE_KEYS.LAST_ERROR]: 'Failed to read saved Downloads folder handle.'
    });
    await updateBadge();
    return;
  }

  if (!dirHandle) {
    await closeOffscreenDocument();
    await chrome.storage.local.set({
      [STORAGE_KEYS.WATCHER_STATUS]: WATCHER_STATUS.NOT_CONFIGURED,
      [STORAGE_KEYS.FOLDER_NAME]: null,
      [STORAGE_KEYS.LAST_ERROR]: null
    });
    await updateBadge();
    return;
  }

  const permission = await queryHandlePermission(dirHandle, 'read');
  if (permission !== 'granted') {
    await closeOffscreenDocument();
    await chrome.storage.local.set({
      [STORAGE_KEYS.WATCHER_STATUS]: WATCHER_STATUS.NEEDS_PERMISSION,
      [STORAGE_KEYS.FOLDER_NAME]: dirHandle.name || 'Downloads',
      [STORAGE_KEYS.LAST_ERROR]: null
    });
    await updateBadge();
    return;
  }

  await chrome.storage.local.set({
    [STORAGE_KEYS.FOLDER_NAME]: dirHandle.name || 'Downloads'
  });

  const alreadyOpen = await hasOffscreenDocument();
  await ensureOffscreenDocument();

  if (alreadyOpen) {
    try {
      await chrome.runtime.sendMessage({ type: MESSAGE_TYPES.START_WATCHING });
    } catch {
      // Offscreen document may still be initializing; it starts watching on load too.
    }
  }

  await updateBadge();
}

/**
 * Inject the content script into a Gemini tab if it isn't loaded yet (e.g., tabs open before install).
 * @param {number} tabId
 */
async function ensureContentScript(tabId) {
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['content/gemini-uploader.js']
  });
}

/**
 * Forward a newly detected PNG to the active Gemini tab if one is currently active.
 */
async function handlePngAppeared(payload) {
  const state = await getStoredState();
  if (!state[STORAGE_KEYS.ENABLED]) {
    return { ok: false, reason: 'disabled' };
  }

  const geminiTab = await getActiveGeminiTab();
  if (!geminiTab || typeof geminiTab.id !== 'number') {
    return { ok: false, reason: 'not_on_gemini' };
  }

  const uploadMessage = {
    type: MESSAGE_TYPES.UPLOAD_PNG,
    fileName: payload.fileName,
    dataUrl: payload.dataUrl
  };

  let response = null;
  try {
    response = await chrome.tabs.sendMessage(geminiTab.id, uploadMessage);
  } catch {
    // Content script was likely missing on an already-open tab; inject and retry once.
    try {
      await ensureContentScript(geminiTab.id);
      response = await chrome.tabs.sendMessage(geminiTab.id, uploadMessage);
    } catch (retryErr) {
      const errorMsg = retryErr?.message || 'Could not reach the active Gemini tab.';
      await chrome.storage.local.set({
        [STORAGE_KEYS.LAST_UPLOAD]: {
          fileName: payload.fileName,
          timestamp: Date.now(),
          status: 'error',
          error: errorMsg
        },
        [STORAGE_KEYS.LAST_ERROR]: errorMsg
      });
      return { ok: false, error: errorMsg };
    }
  }

  if (response?.ok) {
    await chrome.storage.local.set({
      [STORAGE_KEYS.LAST_UPLOAD]: {
        fileName: payload.fileName,
        timestamp: Date.now(),
        status: 'success',
        method: response.method || 'paste'
      },
      [STORAGE_KEYS.LAST_ERROR]: null
    });
    await flashUploadBadge();
    return { ok: true };
  }

  const errorMsg = response?.error || 'Could not attach PNG to Gemini composer.';
  await chrome.storage.local.set({
    [STORAGE_KEYS.LAST_UPLOAD]: {
      fileName: payload.fileName,
      timestamp: Date.now(),
      status: 'error',
      error: errorMsg
    },
    [STORAGE_KEYS.LAST_ERROR]: errorMsg
  });
  return { ok: false, error: errorMsg };
}

/**
 * Open or focus the folder setup / permission restoration page.
 */
async function openSetupPage(mode = 'pick') {
  const setupUrl = chrome.runtime.getURL(`setup/setup.html?mode=${encodeURIComponent(mode)}`);
  const existingTabs = await chrome.tabs.query({
    url: chrome.runtime.getURL('setup/setup.html*')
  });

  if (existingTabs.length > 0 && typeof existingTabs[0].id === 'number') {
    await chrome.tabs.update(existingTabs[0].id, { active: true, url: setupUrl });
    if (typeof existingTabs[0].windowId === 'number') {
      await chrome.windows.update(existingTabs[0].windowId, { focused: true });
    }
    return;
  }

  await chrome.tabs.create({ url: setupUrl, active: true });
}

// --- Top-level synchronous listener registrations (MV3 best practice) ---

chrome.runtime.onInstalled.addListener(async () => {
  const existing = await chrome.storage.local.get(STORAGE_KEYS.ENABLED);
  if (typeof existing[STORAGE_KEYS.ENABLED] !== 'boolean') {
    await chrome.storage.local.set({ [STORAGE_KEYS.ENABLED]: true });
  }

  // Inject into any already-open Gemini tabs so the extension works immediately without reload.
  try {
    const geminiTabs = await chrome.tabs.query({ url: 'https://gemini.google.com/*' });
    for (const tab of geminiTabs) {
      if (typeof tab.id === 'number') {
        try {
          await ensureContentScript(tab.id);
        } catch {
          // Tab may still be loading or restricted
        }
      }
    }
  } catch (err) {
    console.warn('[GeminiPNG] Could not pre-inject existing Gemini tabs:', err);
  }

  await syncWatcherLifecycle();
});

chrome.runtime.onStartup.addListener(async () => {
  await syncWatcherLifecycle();
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === ENSURE_WATCHER_ALARM) {
    await syncWatcherLifecycle();
  }
});

chrome.tabs.onActivated.addListener(async () => {
  await updateBadge();
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  if (changeInfo.url || changeInfo.status === 'complete') {
    await updateBadge();
  }
});

chrome.windows.onFocusChanged.addListener(async () => {
  await updateBadge();
});

const BACKGROUND_MESSAGE_TYPES = new Set([
  MESSAGE_TYPES.GET_STATUS,
  MESSAGE_TYPES.SET_ENABLED,
  MESSAGE_TYPES.OPEN_SETUP,
  MESSAGE_TYPES.FOLDER_CONNECTED,
  MESSAGE_TYPES.WATCHER_STATUS_UPDATE,
  MESSAGE_TYPES.PNG_APPEARED
]);

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Ignore messages targeted at other extension contexts (e.g. offscreen or popup).
  if (!BACKGROUND_MESSAGE_TYPES.has(message?.type)) {
    return false;
  }

  (async () => {
    switch (message.type) {
      case MESSAGE_TYPES.GET_STATUS: {
        const state = await getStoredState();
        const geminiTab = await getActiveGeminiTab();
        sendResponse({
          ...state,
          onGeminiTab: Boolean(geminiTab),
          activeGeminiUrl: geminiTab?.url || null
        });
        break;
      }

      case MESSAGE_TYPES.SET_ENABLED: {
        const nextEnabled = Boolean(message.enabled);
        await chrome.storage.local.set({ [STORAGE_KEYS.ENABLED]: nextEnabled });
        await syncWatcherLifecycle();
        const state = await getStoredState();
        sendResponse({ ok: true, ...state });
        break;
      }

      case MESSAGE_TYPES.OPEN_SETUP: {
        await openSetupPage(message.mode || 'pick');
        sendResponse({ ok: true });
        break;
      }

      case MESSAGE_TYPES.FOLDER_CONNECTED: {
        await chrome.storage.local.set({
          [STORAGE_KEYS.FOLDER_NAME]: message.folderName ?? null,
          [STORAGE_KEYS.LAST_ERROR]: null
        });
        // If watcher is already open, re-baseline with the newly selected directory handle.
        if (await hasOffscreenDocument()) {
          try {
            await chrome.runtime.sendMessage({ type: MESSAGE_TYPES.REBASE_BASELINE });
          } catch {
            // Will re-initialize in syncWatcherLifecycle
          }
        }
        await syncWatcherLifecycle();
        sendResponse({ ok: true });
        break;
      }

      case MESSAGE_TYPES.WATCHER_STATUS_UPDATE: {
        const updates = {
          [STORAGE_KEYS.WATCHER_STATUS]: message.status || WATCHER_STATUS.ERROR
        };
        if ('folderName' in message) {
          updates[STORAGE_KEYS.FOLDER_NAME] = message.folderName;
        }
        if ('error' in message) {
          updates[STORAGE_KEYS.LAST_ERROR] = message.error;
        }
        await chrome.storage.local.set(updates);
        await updateBadge();
        sendResponse({ ok: true });
        break;
      }

      case MESSAGE_TYPES.PNG_APPEARED: {
        const result = await handlePngAppeared(message);
        sendResponse(result);
        break;
      }
    }
  })().catch((err) => {
    console.error('[GeminiPNG] Message handler error:', err);
    sendResponse({ ok: false, error: err?.message || 'Internal error' });
  });

  return true;
});
