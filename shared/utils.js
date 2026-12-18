export const GEMINI_ORIGIN = 'https://gemini.google.com';

export const NATIVE_HOST_NAME = 'com.danprav.gemini_png_shortcut';
export const DEFAULT_EXTENSION_ID = 'bonlplbekbobooghaeoebnakcepjnoga';

export const PNG_SIGNATURE = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a
]);

export const STORAGE_KEYS = Object.freeze({
  ENABLED: 'enabled',
  WATCHER_STATUS: 'watcherStatus',
  WATCH_PATH: 'watchPath',
  DEFAULT_PATH: 'defaultPath',
  FOLDER_NAME: 'folderName',
  LAST_UPLOAD: 'lastUpload',
  LAST_ERROR: 'lastError'
});

export const WATCHER_STATUS = Object.freeze({
  OFF: 'off',
  HOST_MISSING: 'host_missing',
  WATCHING: 'watching',
  ERROR: 'error'
});

export const MESSAGE_TYPES = Object.freeze({
  GET_STATUS: 'GET_STATUS',
  SET_ENABLED: 'SET_ENABLED',
  SET_WATCH_PATH: 'SET_WATCH_PATH',
  BROWSE_FOLDER: 'BROWSE_FOLDER',
  RETRY_HOST: 'RETRY_HOST',
  PNG_APPEARED: 'PNG_APPEARED',
  UPLOAD_PNG: 'UPLOAD_PNG'
});

/**
 * Check whether a URL belongs to the Gemini web app.
 * @param {string | undefined | null} url
 * @returns {boolean}
 */
export function isGeminiUrl(url) {
  if (typeof url !== 'string' || !url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && parsed.hostname === 'gemini.google.com';
  } catch {
    return false;
  }
}

/**
 * Check whether a filename represents a visible PNG file (ignores dotfiles and partial downloads).
 * @param {string | undefined | null} filename
 * @returns {boolean}
 */
export function isPngFilename(filename) {
  if (typeof filename !== 'string' || !filename) return false;
  const trimmed = filename.trim();
  if (!trimmed || trimmed.startsWith('.')) return false;
  return trimmed.toLowerCase().endsWith('.png');
}

/**
 * Verify that the byte buffer starts with the 8-byte PNG magic header.
 * @param {ArrayBuffer | Uint8Array} data
 * @returns {boolean}
 */
export function hasPngSignature(data) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (bytes.byteLength < PNG_SIGNATURE.byteLength) return false;
  for (let i = 0; i < PNG_SIGNATURE.byteLength; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return false;
  }
  return true;
}

/**
 * Build a stable deduplication fingerprint for a file snapshot.
 * @param {string} name
 * @param {number} size
 * @param {number} lastModified
 * @returns {string}
 */
export function buildFileFingerprint(name, size, lastModified) {
  return `${name}:${size}:${lastModified}`;
}

/**
 * Format a timestamp relative to `now` for display in the popup.
 * @param {number} timestamp
 * @param {number} [now]
 * @returns {string}
 */
export function formatRelativeTime(timestamp, now = Date.now()) {
  if (!Number.isFinite(timestamp)) return '';
  const diffSec = Math.max(0, Math.floor((now - timestamp) / 1000));
  if (diffSec < 10) return 'just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return new Date(timestamp).toLocaleDateString();
}
