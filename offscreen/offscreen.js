import {
  MESSAGE_TYPES,
  WATCHER_STATUS,
  buildFileFingerprint,
  hasPngSignature,
  isPngFilename
} from '../shared/utils.js';
import {
  getWatchedDirHandle,
  queryHandlePermission
} from '../shared/handle-store.js';

const STABILIZE_INTERVAL_MS = 200;
const STABILIZE_MAX_ATTEMPTS = 15;
const FALLBACK_POLL_MS = 1500;
const RECENT_CACHE_LIMIT = 200;

let activeDirHandle = null;
let fsObserver = null;
let pollTimerId = null;
let isScanning = false;

// filename -> fingerprint (`name:size:lastModified`)
const knownFiles = new Map();
// filenames currently waiting for write completion
const inFlightFiles = new Set();
// recently dispatched fingerprints to prevent duplicate uploads
const recentFingerprints = new Map();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function recordRecentFingerprint(fingerprint) {
  recentFingerprints.set(fingerprint, Date.now());
  if (recentFingerprints.size > RECENT_CACHE_LIMIT) {
    const oldestKey = recentFingerprints.keys().next().value;
    recentFingerprints.delete(oldestKey);
  }
}

function readBlobAsPngDataUrl(file) {
  const pngBlob = file.type === 'image/png' ? file : file.slice(0, file.size, 'image/png');
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error || new Error('Failed to read PNG bytes'));
    reader.readAsDataURL(pngBlob);
  });
}

async function notifyStatus(status, extra = {}) {
  try {
    await chrome.runtime.sendMessage({
      type: MESSAGE_TYPES.WATCHER_STATUS_UPDATE,
      status,
      ...extra
    });
  } catch (err) {
    console.warn('[GeminiPNG offscreen] Failed to send status update:', err);
  }
}

/**
 * Wait until a newly created/moved PNG file stops growing and begins with a valid PNG header.
 * @param {FileSystemFileHandle} fileHandle
 * @returns {Promise<File | null>}
 */
async function waitForStablePng(fileHandle) {
  let prevSize = -1;
  let stableReads = 0;

  for (let attempt = 0; attempt < STABILIZE_MAX_ATTEMPTS; attempt++) {
    let file;
    try {
      file = await fileHandle.getFile();
    } catch {
      return null;
    }

    if (file.size >= 8) {
      const headerBuffer = await file.slice(0, 8).arrayBuffer();
      if (hasPngSignature(headerBuffer)) {
        if (file.size === prevSize) {
          stableReads++;
          if (stableReads >= 1) {
            return file;
          }
        } else {
          stableReads = 0;
        }
      }
    }

    prevSize = file.size;
    await sleep(STABILIZE_INTERVAL_MS);
  }

  // Final check in case the file stabilized on the very last interval.
  try {
    const finalFile = await fileHandle.getFile();
    if (finalFile.size >= 8 && finalFile.size === prevSize) {
      const headerBuffer = await finalFile.slice(0, 8).arrayBuffer();
      if (hasPngSignature(headerBuffer)) {
        return finalFile;
      }
    }
  } catch {
    return null;
  }

  return null;
}

/**
 * Snapshot all currently existing PNG files so old files are not uploaded on startup.
 */
async function buildBaseline(dirHandle) {
  knownFiles.clear();
  for await (const [name, entry] of dirHandle.entries()) {
    if (entry.kind !== 'file' || !isPngFilename(name)) continue;
    try {
      const file = await entry.getFile();
      knownFiles.set(name, buildFileFingerprint(name, file.size, file.lastModified));
    } catch {
      // Ignore transient files disappearing during scan
    }
  }
}

/**
 * Validate and forward a newly appeared PNG file to the background service worker.
 */
async function processCandidateFile(fileName, fileHandle, { allowKnownOverwrite = false } = {}) {
  if (!isPngFilename(fileName) || inFlightFiles.has(fileName)) {
    return;
  }

  inFlightFiles.add(fileName);
  try {
    let resolvedHandle = fileHandle;
    if (!resolvedHandle && activeDirHandle) {
      try {
        resolvedHandle = await activeDirHandle.getFileHandle(fileName);
      } catch {
        return;
      }
    }
    if (!resolvedHandle || resolvedHandle.kind !== 'file') {
      return;
    }

    let preCheckFile = null;
    try {
      preCheckFile = await resolvedHandle.getFile();
    } catch {
      return;
    }
    if (!preCheckFile) return;

    const preFingerprint = buildFileFingerprint(
      fileName,
      preCheckFile.size,
      preCheckFile.lastModified
    );

    if (knownFiles.get(fileName) === preFingerprint) {
      return;
    }
    if (!allowKnownOverwrite && knownFiles.has(fileName)) {
      return;
    }

    const stableFile = await waitForStablePng(resolvedHandle);
    if (!stableFile) {
      return;
    }

    const finalFingerprint = buildFileFingerprint(
      fileName,
      stableFile.size,
      stableFile.lastModified
    );
    knownFiles.set(fileName, finalFingerprint);

    if (recentFingerprints.has(finalFingerprint)) {
      return;
    }
    recordRecentFingerprint(finalFingerprint);

    const dataUrl = await readBlobAsPngDataUrl(stableFile);
    await chrome.runtime.sendMessage({
      type: MESSAGE_TYPES.PNG_APPEARED,
      fileName: stableFile.name,
      size: stableFile.size,
      lastModified: stableFile.lastModified,
      dataUrl
    });
  } catch (err) {
    console.warn('[GeminiPNG offscreen] Error processing candidate PNG:', fileName, err);
  } finally {
    inFlightFiles.delete(fileName);
  }
}

/**
 * Scan the watched directory for any PNG entries missing from our baseline.
 */
async function scanForNewPngs() {
  if (!activeDirHandle || isScanning) return;
  isScanning = true;
  try {
    const presentNames = new Set();
    for await (const [name, entry] of activeDirHandle.entries()) {
      if (entry.kind !== 'file' || !isPngFilename(name)) continue;
      presentNames.add(name);
      if (!knownFiles.has(name)) {
        await processCandidateFile(name, entry);
      }
    }

    for (const oldName of Array.from(knownFiles.keys())) {
      if (!presentNames.has(oldName)) {
        knownFiles.delete(oldName);
      }
    }
  } catch (err) {
    const perm = await queryHandlePermission(activeDirHandle, 'read');
    if (perm !== 'granted') {
      stopWatching();
      await notifyStatus(WATCHER_STATUS.NEEDS_PERMISSION, {
        folderName: activeDirHandle.name || 'Selected folder',
        error: null
      });
    } else {
      console.warn('[GeminiPNG offscreen] Directory scan error:', err);
    }
  } finally {
    isScanning = false;
  }
}

function startFallbackPolling() {
  if (pollTimerId !== null) return;
  pollTimerId = setInterval(async () => {
    try {
      await scanForNewPngs();
    } catch {
      // Ignore transient scan errors
    }
  }, FALLBACK_POLL_MS);
}

function stopWatching() {
  if (fsObserver) {
    try {
      fsObserver.disconnect();
    } catch {
      // Ignore disconnect errors
    }
    fsObserver = null;
  }
  if (pollTimerId !== null) {
    clearInterval(pollTimerId);
    pollTimerId = null;
  }
}

async function handleObserverRecords(records) {
  let needsFullScan = false;
  const tasks = [];

  for (const record of records) {
    if (record.type === 'errored' || record.type === 'unknown') {
      needsFullScan = true;
      continue;
    }

    const pathName =
      record.changedHandle?.name ||
      record.relativePathComponents?.[record.relativePathComponents.length - 1];

    if (!pathName) continue;

    if (record.type === 'disappeared') {
      knownFiles.delete(pathName);
      continue;
    }

    if (!isPngFilename(pathName)) continue;

    if (
      record.type === 'appeared' ||
      record.type === 'moved' ||
      record.type === 'modified'
    ) {
      tasks.push(
        processCandidateFile(pathName, record.changedHandle, {
          allowKnownOverwrite: true
        })
      );
    }
  }

  if (tasks.length > 0) {
    await Promise.allSettled(tasks);
  }
  if (needsFullScan) {
    await scanForNewPngs();
  }
}

async function startWatching({ forceRebase = false } = {}) {
  try {
    const dirHandle = await getWatchedDirHandle();
    if (!dirHandle) {
      stopWatching();
      activeDirHandle = null;
      await notifyStatus(WATCHER_STATUS.NOT_CONFIGURED, { folderName: null, error: null });
      return;
    }

    const permission = await queryHandlePermission(dirHandle, 'read');
    if (permission !== 'granted') {
      stopWatching();
      activeDirHandle = dirHandle;
      await notifyStatus(WATCHER_STATUS.NEEDS_PERMISSION, {
        folderName: dirHandle.name || 'Selected folder',
        error: null
      });
      return;
    }

    let sameHandle = false;
    if (activeDirHandle) {
      try {
        sameHandle = await activeDirHandle.isSameEntry(dirHandle);
      } catch {
        sameHandle = false;
      }
    }
    if (sameHandle && (fsObserver || pollTimerId !== null) && !forceRebase) {
      await notifyStatus(WATCHER_STATUS.WATCHING, {
        folderName: dirHandle.name || 'Selected folder',
        error: null
      });
      return;
    }

    stopWatching();
    activeDirHandle = dirHandle;
    await buildBaseline(dirHandle);

    if ('FileSystemObserver' in self) {
      try {
        fsObserver = new FileSystemObserver(async (records) => {
          try {
            await handleObserverRecords(records);
          } catch (err) {
            console.warn('[GeminiPNG offscreen] Observer record error:', err);
          }
        });
        await fsObserver.observe(dirHandle, { recursive: false });
      } catch (obsErr) {
        console.warn('[GeminiPNG offscreen] FileSystemObserver unavailable, falling back to polling:', obsErr);
        fsObserver = null;
        startFallbackPolling();
      }
    } else {
      startFallbackPolling();
    }

    await notifyStatus(WATCHER_STATUS.WATCHING, {
      folderName: dirHandle.name || 'Selected folder',
      error: null
    });
  } catch (err) {
    console.error('[GeminiPNG offscreen] Failed to start watching:', err);
    stopWatching();
    await notifyStatus(WATCHER_STATUS.ERROR, {
      error: err?.message || 'Unable to watch the selected folder.'
    });
  }
}

const OFFSCREEN_MESSAGE_TYPES = new Set([
  MESSAGE_TYPES.START_WATCHING,
  MESSAGE_TYPES.REBASE_BASELINE
]);

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!OFFSCREEN_MESSAGE_TYPES.has(message?.type)) {
    return false;
  }

  (async () => {
    if (message.type === MESSAGE_TYPES.START_WATCHING) {
      await startWatching({ forceRebase: false });
      sendResponse({ ok: true });
    } else if (message.type === MESSAGE_TYPES.REBASE_BASELINE) {
      await startWatching({ forceRebase: true });
      sendResponse({ ok: true });
    }
  })().catch((err) => {
    sendResponse({ ok: false, error: err?.message || 'Offscreen watcher error' });
  });

  return true;
});

// Start automatically when created by the background service worker.
(async () => {
  try {
    await startWatching();
  } catch {
    // Status already reported if startup fails
  }
})();
