import {
  DEFAULT_EXTENSION_ID,
  MESSAGE_TYPES,
  NATIVE_HOST_NAME,
  STORAGE_KEYS,
  WATCHER_STATUS,
  isGeminiUrl
} from '../shared/utils.js';

const ENSURE_HOST_ALARM = 'ensure-native-host';
const MAX_PENDING_PNGS = 10;

// Active Native Messaging port & chunk reassembly buffer while SW stays alive on the open port.
let nativePort = null;
const pendingTransfers = new Map();
let pendingFolderPickResolve = null;
let pendingPngs = [];
let isFlushingPending = false;

/**
 * Read current extension state from chrome.storage.local with defaults.
 */
async function getStoredState() {
  return chrome.storage.local.get({
    [STORAGE_KEYS.ENABLED]: true,
    [STORAGE_KEYS.WATCHER_STATUS]: WATCHER_STATUS.OFF,
    [STORAGE_KEYS.WATCH_PATH]: null,
    [STORAGE_KEYS.DEFAULT_PATH]: null,
    [STORAGE_KEYS.FOLDER_NAME]: null,
    [STORAGE_KEYS.LAST_UPLOAD]: null,
    [STORAGE_KEYS.LAST_ERROR]: null
  });
}

/**
 * Get the active tab of the most recently focused normal/app Chrome window if it is on Gemini.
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
 * Update the toolbar icon badge based on toggle, native host health, and active Gemini tab.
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
    watcherStatus === WATCHER_STATUS.HOST_MISSING ||
    watcherStatus === WATCHER_STATUS.ERROR
  ) {
    await chrome.action.setBadgeText({ text: '!' });
    await chrome.action.setBadgeBackgroundColor({ color: '#F59E0B' });
    return;
  }

  const geminiTab = await getActiveGeminiTab();
  if (pendingPngs.length > 0 && (!geminiTab || geminiTab.status === 'loading')) {
    await chrome.action.setBadgeText({ text: String(pendingPngs.length) });
    await chrome.action.setBadgeBackgroundColor({ color: '#3B82F6' });
    return;
  }

  await chrome.action.setBadgeText({ text: 'ON' });
  await chrome.action.setBadgeBackgroundColor({
    color: geminiTab ? '#10B981' : '#475569'
  });
}

/**
 * Briefly flash a success badge when a PNG attaches to Gemini.
 */
async function flashUploadBadge() {
  await chrome.action.setBadgeText({ text: 'OK' });
  await chrome.action.setBadgeBackgroundColor({ color: '#10B981' });
  setTimeout(async () => {
    try {
      await updateBadge();
    } catch {
      // Ignore if worker is closing
    }
  }, 2000);
}

/**
 * Inject the content script into a Gemini tab if not loaded yet (e.g., tabs open before install).
 * @param {number} tabId
 */
async function ensureContentScript(tabId) {
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['content/gemini-uploader.js']
  });
}

/**
 * Deliver a PNG payload to the specified active Gemini tab and record status.
 * @param {chrome.tabs.Tab} geminiTab
 * @param {{ fileName: string, dataUrl: string }} payload
 */
async function sendPngToGeminiTab(geminiTab, payload) {
  const uploadMessage = {
    type: MESSAGE_TYPES.UPLOAD_PNG,
    fileName: payload.fileName,
    dataUrl: payload.dataUrl
  };

  let response = null;
  try {
    response = await chrome.tabs.sendMessage(geminiTab.id, uploadMessage);
  } catch {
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
      await updateBadge();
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
  await updateBadge();
  return { ok: false, error: errorMsg };
}

function enqueuePendingPng(payload) {
  pendingPngs.push({
    fileName: payload.fileName,
    dataUrl: payload.dataUrl
  });
  if (pendingPngs.length > MAX_PENDING_PNGS) {
    pendingPngs.splice(0, pendingPngs.length - MAX_PENDING_PNGS);
  }
}

/**
 * Forward a newly detected PNG to the active Gemini tab, or queue up to 10 recent images until the user returns.
 */
async function handlePngAppeared(payload) {
  const state = await getStoredState();
  if (!state[STORAGE_KEYS.ENABLED]) {
    pendingPngs = [];
    return { ok: false, reason: 'disabled' };
  }

  const geminiTab = await getActiveGeminiTab();
  if (!geminiTab || typeof geminiTab.id !== 'number') {
    enqueuePendingPng(payload);
    await updateBadge();
    return { ok: false, reason: 'not_on_gemini' };
  }

  if (geminiTab.status === 'loading') {
    enqueuePendingPng(payload);
    await updateBadge();
    return { ok: false, reason: 'tab_loading' };
  }

  // Keep strict FIFO order if queued images are waiting or mid-flush.
  if (pendingPngs.length > 0 || isFlushingPending) {
    enqueuePendingPng(payload);
    if (!isFlushingPending) {
      await flushPendingPngs();
    }
    return { ok: true, queued: true };
  }

  return sendPngToGeminiTab(geminiTab, payload);
}

/**
 * Attach queued PNGs in FIFO order once an active Gemini tab is ready.
 */
async function flushPendingPngs() {
  if (pendingPngs.length === 0 || isFlushingPending) {
    return;
  }

  isFlushingPending = true;
  try {
    while (pendingPngs.length > 0) {
      const state = await getStoredState();
      if (!state[STORAGE_KEYS.ENABLED]) {
        pendingPngs = [];
        return;
      }

      const geminiTab = await getActiveGeminiTab();
      if (!geminiTab || typeof geminiTab.id !== 'number' || geminiTab.status === 'loading') {
        return;
      }

      if (pendingPngs.length === 0) {
        return;
      }

      const candidate = pendingPngs.shift();
      await sendPngToGeminiTab(geminiTab, candidate);
    }
  } finally {
    isFlushingPending = false;
  }
}

function handleHostMessage(message) {
  (async () => {
    try {
      switch (message?.type) {
        case 'HOST_STATUS': {
          const nextStatus = message.watching
            ? WATCHER_STATUS.WATCHING
            : message.error
              ? WATCHER_STATUS.ERROR
              : WATCHER_STATUS.OFF;

          await chrome.storage.local.set({
            [STORAGE_KEYS.WATCHER_STATUS]: nextStatus,
            [STORAGE_KEYS.WATCH_PATH]: message.watchPath || null,
            [STORAGE_KEYS.DEFAULT_PATH]: message.defaultPath || null,
            [STORAGE_KEYS.FOLDER_NAME]: message.folderName || null,
            [STORAGE_KEYS.LAST_ERROR]: message.error || null
          });
          await updateBadge();
          break;
        }

        case 'FOLDER_PICKED': {
          const resolvePick = pendingFolderPickResolve;
          pendingFolderPickResolve = null;

          if (!message.cancelled && message.watchPath) {
            await chrome.storage.local.set({
              [STORAGE_KEYS.WATCH_PATH]: message.watchPath,
              [STORAGE_KEYS.LAST_ERROR]: null
            });
            await syncHostConfig();
          }
          if (resolvePick) {
            resolvePick({
              ok: !message.cancelled && Boolean(message.watchPath),
              cancelled: Boolean(message.cancelled),
              watchPath: message.watchPath || null,
              error: message.error || null
            });
          }
          break;
        }

        case 'PNG_APPEARED': {
          await handlePngAppeared(message);
          break;
        }

        case 'PNG_START': {
          pendingTransfers.set(message.transferId, {
            fileName: message.fileName,
            totalChunks: message.totalChunks,
            chunks: new Array(message.totalChunks),
            received: 0
          });
          break;
        }

        case 'PNG_CHUNK': {
          const transfer = pendingTransfers.get(message.transferId);
          if (transfer && typeof message.index === 'number') {
            if (transfer.chunks[message.index] === undefined) {
              transfer.received++;
            }
            transfer.chunks[message.index] = message.data;
          }
          break;
        }

        case 'PNG_END': {
          const transfer = pendingTransfers.get(message.transferId);
          pendingTransfers.delete(message.transferId);
          if (transfer && transfer.received === transfer.totalChunks) {
            const fullBase64 = transfer.chunks.join('');
            await handlePngAppeared({
              fileName: transfer.fileName,
              dataUrl: `data:image/png;base64,${fullBase64}`
            });
          }
          break;
        }
      }
    } catch (err) {
      console.error('[GeminiPNG] Native host message handling error:', err);
    }
  })();
}

function disconnectNativeHost() {
  pendingTransfers.clear();
  if (pendingFolderPickResolve) {
    const resolvePick = pendingFolderPickResolve;
    pendingFolderPickResolve = null;
    resolvePick({ ok: false, error: 'Native host disconnected' });
  }
  if (nativePort) {
    const portToClose = nativePort;
    nativePort = null;
    try {
      portToClose.disconnect();
    } catch {
      // Ignore already-closed port
    }
  }
}

function ensureNativePortConnected() {
  if (nativePort) {
    return nativePort;
  }

  const port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
  nativePort = port;

  port.onMessage.addListener(handleHostMessage);
  port.onDisconnect.addListener(async () => {
    const disconnectError = chrome.runtime.lastError?.message || '';
    const wasActivePort = nativePort === port;
    if (wasActivePort) {
      nativePort = null;
    }
    pendingTransfers.clear();

    if (pendingFolderPickResolve) {
      const resolvePick = pendingFolderPickResolve;
      pendingFolderPickResolve = null;
      resolvePick({ ok: false, error: disconnectError || 'Native host disconnected' });
    }

    if (!wasActivePort) {
      return;
    }

    const state = await getStoredState();
    if (!state[STORAGE_KEYS.ENABLED]) {
      await updateBadge();
      return;
    }

    const isMissingHost =
      /not found|forbidden|specified native messaging host/i.test(disconnectError);

    await chrome.storage.local.set({
      [STORAGE_KEYS.WATCHER_STATUS]: isMissingHost
        ? WATCHER_STATUS.HOST_MISSING
        : WATCHER_STATUS.ERROR,
      [STORAGE_KEYS.LAST_ERROR]:
        disconnectError || 'Local watcher process disconnected.'
    });
    await updateBadge();
  });

  return port;
}

/**
 * Synchronize the native host watcher lifecycle with the stored toggle and folder path.
 */
async function syncHostConfig() {
  const state = await getStoredState();
  const enabled = Boolean(state[STORAGE_KEYS.ENABLED]);

  if (!enabled) {
    pendingPngs = [];
    await chrome.alarms.clear(ENSURE_HOST_ALARM);
    disconnectNativeHost();
    await chrome.storage.local.set({
      [STORAGE_KEYS.WATCHER_STATUS]: WATCHER_STATUS.OFF,
      [STORAGE_KEYS.LAST_ERROR]: null
    });
    await updateBadge();
    return;
  }

  await chrome.alarms.create(ENSURE_HOST_ALARM, { periodInMinutes: 0.5 });

  try {
    const port = ensureNativePortConnected();
    port.postMessage({
      type: 'SET_CONFIG',
      enabled: true,
      watchPath: state[STORAGE_KEYS.WATCH_PATH] || null
    });
  } catch (err) {
    disconnectNativeHost();
    await chrome.storage.local.set({
      [STORAGE_KEYS.WATCHER_STATUS]: WATCHER_STATUS.HOST_MISSING,
      [STORAGE_KEYS.LAST_ERROR]: err?.message || 'Unable to connect to local watcher host.'
    });
  }

  await updateBadge();
}

async function requestFolderPick() {
  const state = await getStoredState();
  const port = ensureNativePortConnected();

  return new Promise((resolve) => {
    pendingFolderPickResolve = resolve;
    try {
      port.postMessage({
        type: 'PICK_FOLDER',
        initialPath: state[STORAGE_KEYS.WATCH_PATH] || state[STORAGE_KEYS.DEFAULT_PATH] || null
      });
    } catch (err) {
      pendingFolderPickResolve = null;
      resolve({ ok: false, error: err?.message || 'Failed to launch folder picker' });
    }
  });
}

// --- Top-level synchronous listener registrations (MV3 best practice) ---

chrome.runtime.onInstalled.addListener(async () => {
  const existing = await chrome.storage.local.get(STORAGE_KEYS.ENABLED);
  if (typeof existing[STORAGE_KEYS.ENABLED] !== 'boolean') {
    await chrome.storage.local.set({ [STORAGE_KEYS.ENABLED]: true });
  }

  try {
    const geminiTabs = await chrome.tabs.query({ url: 'https://gemini.google.com/*' });
    for (const tab of geminiTabs) {
      if (typeof tab.id === 'number') {
        try {
          await ensureContentScript(tab.id);
        } catch {
          // Tab may still be loading
        }
      }
    }
  } catch (err) {
    console.warn('[GeminiPNG] Could not pre-inject existing Gemini tabs:', err);
  }

  await syncHostConfig();
});

async function ensureStartedIfEnabled() {
  const state = await getStoredState();
  if (
    state[STORAGE_KEYS.ENABLED] &&
    !nativePort &&
    state[STORAGE_KEYS.WATCHER_STATUS] !== WATCHER_STATUS.HOST_MISSING
  ) {
    await syncHostConfig();
  } else {
    await updateBadge();
  }
  await flushPendingPngs();
}

chrome.runtime.onStartup.addListener(async () => {
  await syncHostConfig();
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === ENSURE_HOST_ALARM) {
    await ensureStartedIfEnabled();
  }
});

chrome.tabs.onActivated.addListener(async () => {
  await ensureStartedIfEnabled();
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  if (changeInfo.url || changeInfo.status === 'complete') {
    await ensureStartedIfEnabled();
  }
});

chrome.windows.onFocusChanged.addListener(async () => {
  await ensureStartedIfEnabled();
});

const BACKGROUND_MESSAGE_TYPES = new Set([
  MESSAGE_TYPES.GET_STATUS,
  MESSAGE_TYPES.SET_ENABLED,
  MESSAGE_TYPES.SET_WATCH_PATH,
  MESSAGE_TYPES.BROWSE_FOLDER,
  MESSAGE_TYPES.RETRY_HOST,
  MESSAGE_TYPES.PNG_APPEARED
]);

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!BACKGROUND_MESSAGE_TYPES.has(message?.type)) {
    return false;
  }

  (async () => {
    try {
      switch (message.type) {
        case MESSAGE_TYPES.GET_STATUS: {
          await ensureStartedIfEnabled();
          const state = await getStoredState();
          const geminiTab = await getActiveGeminiTab();
          sendResponse({
            ...state,
            extensionId: chrome.runtime?.id || DEFAULT_EXTENSION_ID,
            onGeminiTab: Boolean(geminiTab),
            activeGeminiUrl: geminiTab?.url || null,
            pendingCount: pendingPngs.length,
            pendingFileName: pendingPngs.at(-1)?.fileName || null
          });
          break;
        }

        case MESSAGE_TYPES.SET_ENABLED: {
          const nextEnabled = Boolean(message.enabled);
          await chrome.storage.local.set({ [STORAGE_KEYS.ENABLED]: nextEnabled });
          await syncHostConfig();
          const state = await getStoredState();
          sendResponse({ ok: true, ...state });
          break;
        }

        case MESSAGE_TYPES.SET_WATCH_PATH: {
          const cleanPath =
            typeof message.watchPath === 'string' && message.watchPath.trim()
              ? message.watchPath.trim()
              : null;
          await chrome.storage.local.set({
            [STORAGE_KEYS.WATCH_PATH]: cleanPath,
            [STORAGE_KEYS.LAST_ERROR]: null
          });
          await syncHostConfig();
          const state = await getStoredState();
          sendResponse({ ok: true, ...state });
          break;
        }

        case MESSAGE_TYPES.BROWSE_FOLDER: {
          const res = await requestFolderPick();
          sendResponse(res);
          break;
        }

        case MESSAGE_TYPES.RETRY_HOST: {
          disconnectNativeHost();
          await syncHostConfig();
          const state = await getStoredState();
          sendResponse({ ok: true, ...state });
          break;
        }

        case MESSAGE_TYPES.PNG_APPEARED: {
          const result = await handlePngAppeared(message);
          sendResponse(result);
          break;
        }
      }
    } catch (err) {
      console.error('[GeminiPNG] Message handler error:', err);
      sendResponse({ ok: false, error: err?.message || 'Internal error' });
    }
  })();

  return true;
});
