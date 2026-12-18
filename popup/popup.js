import {
  MESSAGE_TYPES,
  STORAGE_KEYS,
  WATCHER_STATUS,
  formatRelativeTime
} from '../shared/utils.js';

const toggleEnabledEl = document.getElementById('toggleEnabled');
const tabDotEl = document.getElementById('tabDot');
const tabStatusTextEl = document.getElementById('tabStatusText');
const watcherDotEl = document.getElementById('watcherDot');
const watcherStatusTextEl = document.getElementById('watcherStatusText');
const changeFolderBtn = document.getElementById('changeFolderBtn');
const actionBoxEl = document.getElementById('actionBox');
const actionHintEl = document.getElementById('actionHint');
const setupBtn = document.getElementById('setupBtn');
const lastActivityTextEl = document.getElementById('lastActivityText');
const footerEl = document.querySelector('.footer');

let pendingSetupMode = 'pick';

function setDotColor(dotEl, color) {
  dotEl.className = `dot ${color}`.trim();
}

function renderState(status) {
  const enabled = Boolean(status[STORAGE_KEYS.ENABLED]);
  const watcherStatus = status[STORAGE_KEYS.WATCHER_STATUS];
  const folderName = status[STORAGE_KEYS.FOLDER_NAME] || 'Downloads';
  const lastUpload = status[STORAGE_KEYS.LAST_UPLOAD];
  const lastError = status[STORAGE_KEYS.LAST_ERROR];
  const onGeminiTab = Boolean(status.onGeminiTab);

  toggleEnabledEl.checked = enabled;

  if (!enabled) {
    setDotColor(tabDotEl, '');
    tabStatusTextEl.textContent = onGeminiTab
      ? 'Gemini tab open (paused)'
      : 'Extension is turned off';
  } else if (onGeminiTab) {
    setDotColor(tabDotEl, 'green');
    tabStatusTextEl.textContent = 'Gemini tab active — ready';
  } else {
    setDotColor(tabDotEl, 'amber');
    tabStatusTextEl.textContent = 'Not on Gemini — uploads paused';
  }

  actionBoxEl.classList.add('hidden');
  changeFolderBtn.classList.add('hidden');

  if (!enabled) {
    setDotColor(watcherDotEl, '');
    watcherStatusTextEl.textContent =
      watcherStatus === WATCHER_STATUS.NOT_CONFIGURED
        ? 'No Downloads folder selected'
        : `Paused (${folderName})`;
    if (status[STORAGE_KEYS.FOLDER_NAME]) {
      changeFolderBtn.classList.remove('hidden');
    }
  } else if (watcherStatus === WATCHER_STATUS.WATCHING) {
    setDotColor(watcherDotEl, 'green');
    watcherStatusTextEl.textContent = `Watching: ${folderName}`;
    changeFolderBtn.classList.remove('hidden');
  } else if (watcherStatus === WATCHER_STATUS.NEEDS_PERMISSION) {
    setDotColor(watcherDotEl, 'amber');
    watcherStatusTextEl.textContent = `Reconnect needed (${folderName})`;
    pendingSetupMode = 'reconnect';
    actionHintEl.textContent =
      'Chrome needs a quick click to restore read access to your Downloads folder.';
    setupBtn.textContent = `Reconnect ${folderName}`;
    actionBoxEl.classList.remove('hidden');
  } else if (watcherStatus === WATCHER_STATUS.NOT_CONFIGURED) {
    setDotColor(watcherDotEl, 'amber');
    watcherStatusTextEl.textContent = 'Folder not selected yet';
    pendingSetupMode = 'pick';
    actionHintEl.textContent =
      'Choose your Downloads folder once so new PNGs upload automatically.';
    setupBtn.textContent = 'Select Downloads Folder';
    actionBoxEl.classList.remove('hidden');
  } else {
    setDotColor(watcherDotEl, 'red');
    watcherStatusTextEl.textContent = 'Folder watcher error';
    pendingSetupMode = 'pick';
    actionHintEl.textContent = lastError || 'Could not watch the selected folder.';
    setupBtn.textContent = 'Re-select Downloads Folder';
    actionBoxEl.classList.remove('hidden');
  }

  footerEl.classList.remove('error');
  if (lastUpload?.status === 'success') {
    const rel = formatRelativeTime(lastUpload.timestamp);
    lastActivityTextEl.textContent = `Last attached: ${lastUpload.fileName} (${rel})`;
  } else if (lastUpload?.status === 'error') {
    footerEl.classList.add('error');
    lastActivityTextEl.textContent = `Failed (${lastUpload.fileName}): ${lastUpload.error}`;
  } else if (lastError) {
    footerEl.classList.add('error');
    lastActivityTextEl.textContent = lastError;
  } else {
    lastActivityTextEl.textContent = 'Waiting for new .png files on gemini.google.com';
  }
}

async function refreshStatus() {
  try {
    const status = await chrome.runtime.sendMessage({ type: MESSAGE_TYPES.GET_STATUS });
    if (status) {
      renderState(status);
    }
  } catch (err) {
    footerEl.classList.add('error');
    lastActivityTextEl.textContent = err?.message || 'Unable to reach background worker';
  }
}

toggleEnabledEl.addEventListener('change', async () => {
  toggleEnabledEl.disabled = true;
  try {
    await chrome.runtime.sendMessage({
      type: MESSAGE_TYPES.SET_ENABLED,
      enabled: toggleEnabledEl.checked
    });
    await refreshStatus();
  } finally {
    toggleEnabledEl.disabled = false;
  }
});

setupBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({
    type: MESSAGE_TYPES.OPEN_SETUP,
    mode: pendingSetupMode
  });
  window.close();
});

changeFolderBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({
    type: MESSAGE_TYPES.OPEN_SETUP,
    mode: 'pick'
  });
  window.close();
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === 'local') {
    refreshStatus();
  }
});

document.addEventListener('DOMContentLoaded', () => {
  refreshStatus();
});
