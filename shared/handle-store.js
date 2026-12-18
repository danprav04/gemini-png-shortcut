const DB_NAME = 'gemini-png-shortcut-db';
const DB_VERSION = 1;
const STORE_NAME = 'handles';
const WATCHED_DIR_KEY = 'watchedDir';
const LEGACY_DIR_KEY = 'downloadsDir';

/**
 * Open the extension IndexedDB database for persisting FileSystemHandles.
 * @returns {Promise<IDBDatabase>}
 */
function openHandleDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Failed to open IndexedDB'));
  });
}

/**
 * Retrieve the persisted FileSystemDirectoryHandle for the watched folder.
 * @returns {Promise<FileSystemDirectoryHandle | null>}
 */
export async function getWatchedDirHandle() {
  const db = await openHandleDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(WATCHED_DIR_KEY);
      req.onsuccess = () => {
        if (req.result) {
          resolve(req.result);
          return;
        }
        const legacyReq = store.get(LEGACY_DIR_KEY);
        legacyReq.onsuccess = () => resolve(legacyReq.result || null);
        legacyReq.onerror = () => reject(legacyReq.error || new Error('Failed to read directory handle'));
      };
      req.onerror = () => reject(req.error || new Error('Failed to read directory handle'));
    });
  } finally {
    db.close();
  }
}

/**
 * Persist a FileSystemDirectoryHandle in IndexedDB.
 * @param {FileSystemDirectoryHandle} handle
 * @returns {Promise<void>}
 */
export async function saveWatchedDirHandle(handle) {
  const db = await openHandleDb();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.put(handle, WATCHED_DIR_KEY);
      store.delete(LEGACY_DIR_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('Failed to save directory handle'));
    });
  } finally {
    db.close();
  }
}

/**
 * Remove any persisted FileSystemDirectoryHandle.
 * @returns {Promise<void>}
 */
export async function clearWatchedDirHandle() {
  const db = await openHandleDb();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.delete(WATCHED_DIR_KEY);
      store.delete(LEGACY_DIR_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('Failed to clear directory handle'));
    });
  } finally {
    db.close();
  }
}

/**
 * Safely query read permission state on a FileSystemHandle.
 * @param {FileSystemHandle | null | undefined} handle
 * @param {'read' | 'readwrite'} [mode]
 * @returns {Promise<'granted' | 'prompt' | 'denied'>}
 */
export async function queryHandlePermission(handle, mode = 'read') {
  if (!handle || typeof handle.queryPermission !== 'function') {
    return 'denied';
  }
  try {
    return await handle.queryPermission({ mode });
  } catch {
    return 'prompt';
  }
}
