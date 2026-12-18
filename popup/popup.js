import {
  DEFAULT_EXTENSION_ID,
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

const folderBoxEl = document.getElementById('folderBox');
const powerBtn = document.getElementById('powerBtn');
const folderInputEl = document.getElementById('folderInput');
const savePathBtn = document.getElementById('savePathBtn');
const browseBtn = document.getElementById('browseBtn');
const resetDefaultBtn = document.getElementById('resetDefaultBtn');

const hostMissingBoxEl = document.getElementById('hostMissingBox');
const installCmdInputEl = document.getElementById('installCmdInput');
const copyCmdBtn = document.getElementById('copyCmdBtn');
const retryBtn = document.getElementById('retryBtn');

const lastActivityTextEl = document.getElementById('lastActivityText');
const footerEl = document.querySelector('.footer');

let currentSavedPath = '';
let currentDefaultPath = '';

function setDotColor(dotEl, color) {
  dotEl.className = `dot ${color}`.trim();
}

function updateSaveVisibility() {
  const edited = folderInputEl.value.trim();
  const changed = edited !== currentSavedPath && edited.length > 0;
  savePathBtn.classList.toggle('hidden', !changed);
}

function renderState(status) {
  const enabled = Boolean(status[STORAGE_KEYS.ENABLED]);
  const watcherStatus = status[STORAGE_KEYS.WATCHER_STATUS];
  const watchPath = status[STORAGE_KEYS.WATCH_PATH] || '';
  const defaultPath = status[STORAGE_KEYS.DEFAULT_PATH] || '';
  const folderName = status[STORAGE_KEYS.FOLDER_NAME] || 'Downloads';
  const lastUpload = status[STORAGE_KEYS.LAST_UPLOAD];
  const lastError = status[STORAGE_KEYS.LAST_ERROR];
  const onGeminiTab = Boolean(status.onGeminiTab);
  const pendingCount = Number(status.pendingCount) || 0;
  const pendingFileName = status.pendingFileName || null;
  const extId = status.extensionId || DEFAULT_EXTENSION_ID;

  currentSavedPath = watchPath || defaultPath;
  currentDefaultPath = defaultPath;

  toggleEnabledEl.checked = enabled;

  if (!enabled) {
    setDotColor(tabDotEl, '');
    tabStatusTextEl.textContent = onGeminiTab
      ? 'Gemini tab open (paused)'
      : 'Extension is turned off';
  } else if (onGeminiTab) {
    setDotColor(tabDotEl, 'green');
    tabStatusTextEl.textContent = 'Gemini tab active — ready';
  } else if (pendingCount > 0) {
    setDotColor(tabDotEl, 'amber');
    tabStatusTextEl.textContent =
      pendingCount === 1
        ? 'Not on Gemini — 1 image queued'
        : `Not on Gemini — ${pendingCount} images queued`;
  } else {
    setDotColor(tabDotEl, 'amber');
    tabStatusTextEl.textContent = 'Not on Gemini — uploads paused';
  }

  hostMissingBoxEl.classList.add('hidden');
  folderBoxEl.classList.remove('hidden');

  if (!enabled) {
    setDotColor(watcherDotEl, '');
    watcherStatusTextEl.textContent = `Paused (${folderName})`;
    powerBtn.className = 'power-btn turn-on';
    powerBtn.textContent = 'Turn On Watcher';
  } else if (watcherStatus === WATCHER_STATUS.WATCHING) {
    setDotColor(watcherDotEl, 'green');
    watcherStatusTextEl.textContent = `Watching: ${folderName}`;
    powerBtn.className = 'power-btn turn-off';
    powerBtn.textContent = 'Turn Off Watcher';
  } else if (watcherStatus === WATCHER_STATUS.HOST_MISSING) {
    setDotColor(watcherDotEl, 'amber');
    watcherStatusTextEl.textContent = 'Local watcher not registered';
    powerBtn.className = 'power-btn hidden';
    folderBoxEl.classList.add('hidden');
    hostMissingBoxEl.classList.remove('hidden');
    installCmdInputEl.value = `powershell -ExecutionPolicy Bypass -File .\\native-host\\install.ps1 -ExtensionId ${extId}`;
  } else {
    setDotColor(watcherDotEl, 'red');
    watcherStatusTextEl.textContent = 'Folder watcher error';
    powerBtn.className = 'power-btn restart';
    powerBtn.textContent = 'Turn On / Restart Watcher';
  }

  if (document.activeElement !== folderInputEl) {
    folderInputEl.value = currentSavedPath;
  }
  updateSaveVisibility();

  const isCustomPath =
    Boolean(watchPath) && Boolean(defaultPath) && watchPath.toLowerCase() !== defaultPath.toLowerCase();
  resetDefaultBtn.classList.toggle('hidden', !isCustomPath);
  browseBtn.disabled = !enabled || watcherStatus === WATCHER_STATUS.HOST_MISSING;

  footerEl.classList.remove('error');
  if (enabled && pendingCount > 0) {
    lastActivityTextEl.textContent =
      pendingCount === 1 && pendingFileName
        ? `Queued for Gemini: ${pendingFileName}`
        : `Queued for Gemini: ${pendingCount} images (latest: ${pendingFileName})`;
  } else if (lastUpload?.status === 'success') {
    const rel = formatRelativeTime(lastUpload.timestamp);
    lastActivityTextEl.textContent = `Last attached: ${lastUpload.fileName} (${rel})`;
  } else if (lastUpload?.status === 'error') {
    footerEl.classList.add('error');
    lastActivityTextEl.textContent = `Failed (${lastUpload.fileName}): ${lastUpload.error}`;
  } else if (lastError && watcherStatus !== WATCHER_STATUS.HOST_MISSING) {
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
  powerBtn.disabled = true;
  try {
    await chrome.runtime.sendMessage({
      type: MESSAGE_TYPES.SET_ENABLED,
      enabled: toggleEnabledEl.checked
    });
    await refreshStatus();
  } finally {
    toggleEnabledEl.disabled = false;
    powerBtn.disabled = false;
  }
});

powerBtn.addEventListener('click', async () => {
  toggleEnabledEl.disabled = true;
  powerBtn.disabled = true;
  try {
    if (!toggleEnabledEl.checked) {
      await chrome.runtime.sendMessage({
        type: MESSAGE_TYPES.SET_ENABLED,
        enabled: true
      });
    } else if (powerBtn.classList.contains('restart')) {
      await chrome.runtime.sendMessage({
        type: MESSAGE_TYPES.RETRY_HOST
      });
    } else {
      await chrome.runtime.sendMessage({
        type: MESSAGE_TYPES.SET_ENABLED,
        enabled: false
      });
    }
    await refreshStatus();
  } finally {
    toggleEnabledEl.disabled = false;
    powerBtn.disabled = false;
  }
});

folderInputEl.addEventListener('input', updateSaveVisibility);

folderInputEl.addEventListener('keydown', async (e) => {
  if (e.key === 'Enter' && !savePathBtn.classList.contains('hidden')) {
    savePathBtn.click();
  }
});

savePathBtn.addEventListener('click', async () => {
  const nextPath = folderInputEl.value.trim();
  if (!nextPath) return;
  savePathBtn.disabled = true;
  try {
    await chrome.runtime.sendMessage({
      type: MESSAGE_TYPES.SET_WATCH_PATH,
      watchPath: nextPath
    });
    await refreshStatus();
  } finally {
    savePathBtn.disabled = false;
  }
});

resetDefaultBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({
    type: MESSAGE_TYPES.SET_WATCH_PATH,
    watchPath: null
  });
  await refreshStatus();
});

browseBtn.addEventListener('click', async () => {
  browseBtn.disabled = true;
  try {
    await chrome.runtime.sendMessage({ type: MESSAGE_TYPES.BROWSE_FOLDER });
    await refreshStatus();
  } finally {
    browseBtn.disabled = false;
  }
});

copyCmdBtn.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(installCmdInputEl.value);
    copyCmdBtn.textContent = 'Copied!';
    setTimeout(() => {
      copyCmdBtn.textContent = 'Copy';
    }, 1500);
  } catch {
    installCmdInputEl.select();
  }
});

retryBtn.addEventListener('click', async () => {
  retryBtn.disabled = true;
  try {
    await chrome.runtime.sendMessage({ type: MESSAGE_TYPES.RETRY_HOST });
    await refreshStatus();
  } finally {
    retryBtn.disabled = false;
  }
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === 'local') {
    refreshStatus();
  }
});

document.addEventListener('DOMContentLoaded', () => {
  refreshStatus();
});
