import { MESSAGE_TYPES } from '../shared/utils.js';
import {
  clearWatchedDirHandle,
  getWatchedDirHandle,
  queryHandlePermission,
  saveWatchedDirHandle
} from '../shared/handle-store.js';

const statusDotEl = document.getElementById('statusDot');
const statusMessageEl = document.getElementById('statusMessage');
const reconnectBtn = document.getElementById('reconnectBtn');
const pickBtn = document.getElementById('pickBtn');
const returnBtn = document.getElementById('returnBtn');
const disconnectBtn = document.getElementById('disconnectBtn');
const errorTextEl = document.getElementById('errorText');

function showError(message) {
  if (!message) {
    errorTextEl.textContent = '';
    errorTextEl.classList.add('hidden');
    return;
  }
  errorTextEl.textContent = message;
  errorTextEl.classList.remove('hidden');
}

function setStatus(color, text) {
  statusDotEl.className = `dot ${color}`.trim();
  statusMessageEl.textContent = text;
}

async function refreshSetupUi() {
  showError('');
  const handle = await getWatchedDirHandle();

  if (!handle) {
    setStatus('amber', 'No watch folder connected yet.');
    reconnectBtn.classList.add('hidden');
    returnBtn.classList.add('hidden');
    disconnectBtn.classList.add('hidden');
    pickBtn.className = 'btn primary';
    pickBtn.textContent = 'Select Watch Folder';
    return;
  }

  const folderName = handle.name || 'Selected folder';
  const permission = await queryHandlePermission(handle, 'read');

  if (permission === 'granted') {
    setStatus('green', `Connected and watching "${folderName}"`);
    reconnectBtn.classList.add('hidden');
    returnBtn.classList.remove('hidden');
    disconnectBtn.classList.remove('hidden');
    pickBtn.className = 'btn secondary';
    pickBtn.textContent = 'Change Folder';
  } else {
    setStatus('amber', `Read permission needed for "${folderName}"`);
    reconnectBtn.classList.remove('hidden');
    reconnectBtn.textContent = `Restore Access to "${folderName}"`;
    returnBtn.classList.add('hidden');
    disconnectBtn.classList.remove('hidden');
    pickBtn.className = 'btn secondary';
    pickBtn.textContent = 'Choose Another Folder';
  }
}

reconnectBtn.addEventListener('click', async () => {
  showError('');
  try {
    const handle = await getWatchedDirHandle();
    if (!handle) {
      await refreshSetupUi();
      return;
    }
    const result = await handle.requestPermission({ mode: 'read' });
    if (result === 'granted') {
      await chrome.runtime.sendMessage({
        type: MESSAGE_TYPES.FOLDER_CONNECTED,
        folderName: handle.name || 'Selected folder'
      });
    } else {
      showError('Folder access was not granted. Click Restore Access to try again.');
    }
  } catch (err) {
    showError(err?.message || 'Failed to restore folder permission.');
  }
  await refreshSetupUi();
});

pickBtn.addEventListener('click', async () => {
  showError('');
  try {
    const dirHandle = await window.showDirectoryPicker({
      id: 'gemini-png-watch-folder',
      mode: 'read',
      startIn: 'downloads'
    });
    const perm = await dirHandle.queryPermission({ mode: 'read' });
    if (perm !== 'granted') {
      const requested = await dirHandle.requestPermission({ mode: 'read' });
      if (requested !== 'granted') {
        showError('Read access is required to detect new PNGs.');
        return;
      }
    }
    await saveWatchedDirHandle(dirHandle);
    await chrome.runtime.sendMessage({
      type: MESSAGE_TYPES.FOLDER_CONNECTED,
      folderName: dirHandle.name || 'Selected folder'
    });
  } catch (err) {
    if (err?.name === 'AbortError') {
      return;
    }
    if (err?.name === 'SecurityError' || err?.name === 'NotAllowedError') {
      showError(
        'Chrome restricts selecting root system folders (like Downloads, Desktop, or Documents). Please pick a subfolder or custom folder instead.'
      );
      return;
    }
    showError(err?.message || 'Could not select folder.');
  }
  await refreshSetupUi();
});

returnBtn.addEventListener('click', async () => {
  const geminiTabs = await chrome.tabs.query({ url: 'https://gemini.google.com/*' });
  if (geminiTabs.length > 0 && typeof geminiTabs[0].id === 'number') {
    const target = geminiTabs[0];
    await chrome.tabs.update(target.id, { active: true });
    if (typeof target.windowId === 'number') {
      await chrome.windows.update(target.windowId, { focused: true });
    }
  } else {
    await chrome.tabs.create({ url: 'https://gemini.google.com/app', active: true });
  }
  const currentTab = await chrome.tabs.getCurrent();
  if (currentTab && typeof currentTab.id === 'number') {
    await chrome.tabs.remove(currentTab.id);
  } else {
    window.close();
  }
});

disconnectBtn.addEventListener('click', async () => {
  showError('');
  await clearWatchedDirHandle();
  await chrome.runtime.sendMessage({
    type: MESSAGE_TYPES.FOLDER_CONNECTED,
    folderName: null
  });
  await refreshSetupUi();
});

document.addEventListener('DOMContentLoaded', () => {
  refreshSetupUi();
});
