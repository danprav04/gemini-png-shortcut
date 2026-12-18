import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_EXTENSION_ID,
  buildFileFingerprint,
  formatRelativeTime,
  hasPngSignature,
  isGeminiUrl,
  isPngFilename
} from '../shared/utils.js';

const require = createRequire(import.meta.url);
const framing = require('../native-host/framing.cjs');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function readPngDimensions(buffer) {
  assert.equal(hasPngSignature(buffer), true, 'Expected valid PNG signature');
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  return { width, height };
}

test('isGeminiUrl matches only https://gemini.google.com/*', () => {
  assert.equal(isGeminiUrl('https://gemini.google.com/'), true);
  assert.equal(isGeminiUrl('https://gemini.google.com/app'), true);
  assert.equal(isGeminiUrl('https://gemini.google.com/u/1/app/abc123'), true);
  assert.equal(isGeminiUrl('https://gemini.google.com/gem/my-gem'), true);

  assert.equal(isGeminiUrl('http://gemini.google.com/app'), false);
  assert.equal(isGeminiUrl('https://sub.gemini.google.com/app'), false);
  assert.equal(isGeminiUrl('https://gemini.google.com.evil.com/app'), false);
  assert.equal(isGeminiUrl('https://www.google.com/'), false);
  assert.equal(isGeminiUrl('chrome://extensions'), false);
  assert.equal(isGeminiUrl(''), false);
  assert.equal(isGeminiUrl(null), false);
});

test('isPngFilename accepts visible .png files and rejects partial or hidden files', () => {
  assert.equal(isPngFilename('screenshot.png'), true);
  assert.equal(isPngFilename('Capture 2026-12-18.PNG'), true);
  assert.equal(isPngFilename('.hidden.png'), false);
  assert.equal(isPngFilename('image.png.crdownload'), false);
  assert.equal(isPngFilename('image.png.tmp'), false);
  assert.equal(isPngFilename('photo.jpg'), false);
  assert.equal(isPngFilename(''), false);
  assert.equal(isPngFilename(undefined), false);
});

test('hasPngSignature verifies the 8-byte PNG magic header', () => {
  const valid = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
  const tooShort = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

  assert.equal(hasPngSignature(valid), true);
  assert.equal(hasPngSignature(valid.buffer), true);
  assert.equal(hasPngSignature(jpeg), false);
  assert.equal(hasPngSignature(tooShort), false);
});

test('buildFileFingerprint and formatRelativeTime produce deterministic output', () => {
  assert.equal(buildFileFingerprint('shot.png', 1024, 1700000000), 'shot.png:1024:1700000000');

  const now = 1_700_000_000_000;
  assert.equal(formatRelativeTime(now - 3_000, now), 'just now');
  assert.equal(formatRelativeTime(now - 45_000, now), '45s ago');
  assert.equal(formatRelativeTime(now - 5 * 60_000, now), '5m ago');
  assert.equal(formatRelativeTime(now - 3 * 3600_000, now), '3h ago');
});

test('manifest.json references existing files, deterministic key, and exact icon dimensions', async () => {
  const raw = await fs.readFile(path.join(ROOT, 'manifest.json'), 'utf8');
  const manifest = JSON.parse(raw);

  assert.equal(manifest.manifest_version, 3);
  assert.ok(manifest.permissions.includes('tabs'));
  assert.ok(manifest.permissions.includes('storage'));
  assert.ok(manifest.permissions.includes('nativeMessaging'));
  assert.deepEqual(manifest.host_permissions, ['https://gemini.google.com/*']);

  const der = Buffer.from(manifest.key, 'base64');
  const hexPrefix = crypto.createHash('sha256').update(der).digest('hex').slice(0, 32);
  const derivedId = [...hexPrefix]
    .map((c) => String.fromCharCode(97 + Number.parseInt(c, 16)))
    .join('');
  assert.equal(derivedId, DEFAULT_EXTENSION_ID);

  const pathsToCheck = [
    manifest.background?.service_worker,
    manifest.action?.default_popup,
    ...(manifest.content_scripts || []).flatMap((cs) => cs.js || [])
  ].filter(Boolean);

  for (const relPath of pathsToCheck) {
    const stat = await fs.stat(path.join(ROOT, relPath));
    assert.equal(stat.isFile(), true, `Missing referenced file: ${relPath}`);
  }

  for (const [sizeStr, iconPath] of Object.entries(manifest.icons || {})) {
    const size = Number(sizeStr);
    const bytes = await fs.readFile(path.join(ROOT, iconPath));
    const dims = readPngDimensions(bytes);
    assert.equal(dims.width, size, `${iconPath} width mismatch`);
    assert.equal(dims.height, size, `${iconPath} height mismatch`);
  }
});

test('extension HTML pages obey MV3 CSP (no inline scripts or event handlers)', async () => {
  const html = await fs.readFile(path.join(ROOT, 'popup/popup.html'), 'utf8');
  const inlineScriptMatch = html.match(/<script(?![^>]*\bsrc=)[^>]*>/i);
  assert.equal(inlineScriptMatch, null, 'Inline script tag found in popup/popup.html');

  const inlineHandlerMatch = html.match(/\son[a-z]+\s*=/i);
  assert.equal(inlineHandlerMatch, null, 'Inline event handler found in popup/popup.html');
});

test('extension JS files avoid .then() chains', async () => {
  const jsFiles = [
    'shared/utils.js',
    'background/background.js',
    'content/gemini-uploader.js',
    'popup/popup.js'
  ];

  for (const relPath of jsFiles) {
    const code = await fs.readFile(path.join(ROOT, relPath), 'utf8');
    assert.equal(/\.then\s*\(/.test(code), false, `Found .then() chain in ${relPath}`);
  }
});

test('native messaging framing round-trips split/coalesced buffers and chunks large PNGs', () => {
  const decoded = [];
  const push = framing.createNativeMessageDecoder((msg) => decoded.push(msg));

  const m1 = framing.encodeNativeMessage({ type: 'PING' });
  const m2 = framing.encodeNativeMessage({ type: 'HOST_STATUS', watching: true });
  const combined = Buffer.concat([m1, m2]);

  // Feed irregular byte slices across frame boundaries.
  push(combined.subarray(0, 3));
  push(combined.subarray(3, 19));
  push(combined.subarray(19));

  assert.deepEqual(decoded, [
    { type: 'PING' },
    { type: 'HOST_STATUS', watching: true }
  ]);

  // Small PNG fits in a single PNG_APPEARED message.
  const smallPng = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(128, 7)
  ]);
  const singleMsgs = framing.buildPngTransferMessages('small.png', smallPng, 't1');
  assert.equal(singleMsgs.length, 1);
  assert.equal(singleMsgs[0].type, 'PNG_APPEARED');
  assert.equal(singleMsgs[0].dataUrl, `data:image/png;base64,${smallPng.toString('base64')}`);

  // Large PNG (>450KB base64) chunks under Chrome's 1 MB native messaging cap.
  const largePng = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(700_000, 42)
  ]);
  const chunkedMsgs = framing.buildPngTransferMessages('large.png', largePng, 't2');
  assert.equal(chunkedMsgs[0].type, 'PNG_START');
  assert.equal(chunkedMsgs.at(-1).type, 'PNG_END');
  for (const msg of chunkedMsgs) {
    assert.ok(Buffer.byteLength(JSON.stringify(msg), 'utf8') < 1024 * 1024);
  }
  const reassembledBase64 = chunkedMsgs
    .filter((m) => m.type === 'PNG_CHUNK')
    .map((m) => m.data)
    .join('');
  assert.equal(Buffer.from(reassembledBase64, 'base64').equals(largePng), true);
});

test('background service worker forwards PNGs from native host only when enabled and on Gemini', async () => {
  const store = { enabled: true };
  const messageListeners = [];
  const sentTabMessages = [];
  const postedToHost = [];
  const hostMessageListeners = [];
  const hostDisconnectListeners = [];
  const startupListeners = [];
  const activatedListeners = [];
  const updatedListeners = [];
  const focusChangedListeners = [];
  const badgeHistory = [];
  let activeUrl = 'https://www.youtube.com/watch?v=123';
  let activeWindowState = 'normal';
  let activeTabStatus = 'complete';
  let nextDisconnectError = '';

  const mockPort = {
    onMessage: {
      addListener(fn) {
        hostMessageListeners.push(fn);
      }
    },
    onDisconnect: {
      addListener(fn) {
        hostDisconnectListeners.push(fn);
      }
    },
    postMessage(msg) {
      postedToHost.push(msg);
    },
    disconnect() {}
  };

  globalThis.chrome = {
    storage: {
      local: {
        async get(defaults) {
          if (typeof defaults === 'string') {
            return { [defaults]: store[defaults] };
          }
          return { ...defaults, ...store };
        },
        async set(values) {
          Object.assign(store, values);
        }
      }
    },
    windows: {
      async getLastFocused() {
        return {
          state: activeWindowState,
          tabs: [{ id: 42, active: true, url: activeUrl, status: activeTabStatus }]
        };
      }
    },
    tabs: {
      async query() {
        return [];
      },
      async sendMessage(tabId, msg) {
        sentTabMessages.push({ tabId, msg });
        return { ok: true, method: 'paste' };
      }
    },
    runtime: {
      id: DEFAULT_EXTENSION_ID,
      lastError: null,
      connectNative() {
        return mockPort;
      },
      getURL(p) {
        return `chrome-extension://${DEFAULT_EXTENSION_ID}/${p}`;
      },
      onInstalled: { addListener() {} },
      onStartup: {
        addListener(fn) {
          startupListeners.push(fn);
        }
      },
      onMessage: {
        addListener(fn) {
          messageListeners.push(fn);
        }
      }
    },
    alarms: {
      async create() {},
      async clear() {},
      onAlarm: { addListener() {} }
    },
    scripting: {
      async executeScript() {}
    },
    action: {
      async setBadgeText({ text }) {
        badgeHistory.push(text);
      },
      async setBadgeBackgroundColor() {}
    }
  };
  globalThis.chrome.tabs.onActivated = {
    addListener(fn) {
      activatedListeners.push(fn);
    }
  };
  globalThis.chrome.tabs.onUpdated = {
    addListener(fn) {
      updatedListeners.push(fn);
    }
  };
  globalThis.chrome.windows.onFocusChanged = {
    addListener(fn) {
      focusChangedListeners.push(fn);
    }
  };

  await import('../background/background.js');
  assert.equal(messageListeners.length, 1);

  const sendToBg = (msg) =>
    new Promise((resolve) => {
      const keepOpen = messageListeners[0](msg, {}, resolve);
      assert.equal(keepOpen, true);
    });

  // Browser startup connects native host automatically when enabled.
  assert.equal(startupListeners.length, 1);
  await startupListeners[0]();
  assert.equal(postedToHost.length, 1);
  assert.equal(postedToHost[0].type, 'SET_CONFIG');
  assert.equal(postedToHost[0].enabled, true);

  // Reconnect native host via RETRY_HOST.
  await sendToBg({ type: 'RETRY_HOST' });
  assert.equal(postedToHost.length, 2);
  assert.equal(postedToHost[1].type, 'SET_CONFIG');
  assert.equal(postedToHost[1].enabled, true);

  // Host reports active watching on Downloads.
  hostMessageListeners[0]({
    type: 'HOST_STATUS',
    watching: true,
    watchPath: 'C:\\Users\\Daniel\\Downloads',
    defaultPath: 'C:\\Users\\Daniel\\Downloads',
    folderName: 'Downloads',
    error: null
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(store.watcherStatus, 'watching');

  // 1. Non-Gemini tab queues up to 10 recent PNGs in FIFO order (evicting oldest).
  for (let i = 1; i <= 12; i++) {
    const res = await sendToBg({
      type: 'PNG_APPEARED',
      fileName: `shot-${i}.png`,
      dataUrl: `data:image/png;base64,AA==`
    });
    assert.deepEqual(res, { ok: false, reason: 'not_on_gemini' });
  }
  assert.equal(sentTabMessages.length, 0);
  assert.equal(badgeHistory.at(-1), '10');

  const pendingStatus = await sendToBg({ type: 'GET_STATUS' });
  assert.equal(pendingStatus.pendingCount, 10);
  assert.equal(pendingStatus.pendingFileName, 'shot-12.png');

  // Returning to Gemini while the tab is still loading keeps all 10 queued.
  activeUrl = 'https://gemini.google.com/app';
  activeTabStatus = 'loading';
  await activatedListeners[0]({ tabId: 42 });
  assert.equal(sentTabMessages.length, 0);
  assert.equal(badgeHistory.at(-1), '10');

  // Concurrent tab/window events once loading completes flush shots 3..12 in order exactly once.
  activeTabStatus = 'complete';
  await Promise.all([
    updatedListeners[0](42, { status: 'complete' }),
    focusChangedListeners[0](1)
  ]);
  assert.deepEqual(
    sentTabMessages.map((entry) => entry.msg.fileName),
    ['shot-3.png', 'shot-4.png', 'shot-5.png', 'shot-6.png', 'shot-7.png', 'shot-8.png', 'shot-9.png', 'shot-10.png', 'shot-11.png', 'shot-12.png']
  );
  assert.equal(badgeHistory.at(-1), 'OK');

  // Switching back again does not re-attach already delivered images.
  await activatedListeners[0]({ tabId: 42 });
  assert.equal(sentTabMessages.length, 10);

  const flushedStatus = await sendToBg({ type: 'GET_STATUS' });
  assert.equal(flushedStatus.pendingCount, 0);
  assert.equal(flushedStatus.pendingFileName, null);

  // 2. Chunked PNG from native host while on active Gemini tab attaches cleanly.
  hostMessageListeners[0]({ type: 'PNG_START', transferId: 'x1', fileName: 'chunked.png', totalChunks: 2 });
  hostMessageListeners[0]({ type: 'PNG_CHUNK', transferId: 'x1', index: 0, data: 'QUFB' });
  hostMessageListeners[0]({ type: 'PNG_CHUNK', transferId: 'x1', index: 1, data: 'QkJC' });
  hostMessageListeners[0]({ type: 'PNG_END', transferId: 'x1' });
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(sentTabMessages.length, 11);
  assert.equal(sentTabMessages[10].tabId, 42);
  assert.equal(sentTabMessages[10].msg.fileName, 'chunked.png');
  assert.equal(sentTabMessages[10].msg.dataUrl, 'data:image/png;base64,QUFBQkJC');
  assert.equal(store.lastUpload?.status, 'success');

  // 3. Chunked PNG arriving while window is minimized attaches when window is restored.
  activeWindowState = 'minimized';
  hostMessageListeners[0]({ type: 'PNG_START', transferId: 'x2', fileName: 'while-minimized.png', totalChunks: 2 });
  hostMessageListeners[0]({ type: 'PNG_CHUNK', transferId: 'x2', index: 0, data: 'Q0ND' });
  hostMessageListeners[0]({ type: 'PNG_CHUNK', transferId: 'x2', index: 1, data: 'RERE' });
  hostMessageListeners[0]({ type: 'PNG_END', transferId: 'x2' });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(sentTabMessages.length, 11);

  activeWindowState = 'normal';
  await focusChangedListeners[0](1);
  assert.equal(sentTabMessages.length, 12);
  assert.equal(sentTabMessages[11].msg.fileName, 'while-minimized.png');
  assert.equal(sentTabMessages[11].msg.dataUrl, 'data:image/png;base64,Q0NDRERE');

  // 4. Direct arrival while older PNGs are still queued preserves FIFO order.
  activeUrl = 'https://www.youtube.com/watch?v=123';
  await sendToBg({
    type: 'PNG_APPEARED',
    fileName: 'queued-first.png',
    dataUrl: 'data:image/png;base64,AA=='
  });
  activeUrl = 'https://gemini.google.com/app';
  const directRes = await sendToBg({
    type: 'PNG_APPEARED',
    fileName: 'direct-second.png',
    dataUrl: 'data:image/png;base64,AQ=='
  });
  assert.deepEqual(directRes, { ok: true, queued: true });
  assert.deepEqual(
    sentTabMessages.slice(12).map((entry) => entry.msg.fileName),
    ['queued-first.png', 'direct-second.png']
  );

  // 5. Turning the extension OFF clears all queued PNGs and ignores new ones.
  activeUrl = 'https://www.youtube.com/watch?v=123';
  await sendToBg({
    type: 'PNG_APPEARED',
    fileName: 'dropped-on-disable.png',
    dataUrl: 'data:image/png;base64,AA=='
  });
  await sendToBg({ type: 'SET_ENABLED', enabled: false });
  assert.equal(store.enabled, false);
  const disabledRes = await sendToBg({
    type: 'PNG_APPEARED',
    fileName: 'shot2.png',
    dataUrl: 'data:image/png;base64,AA=='
  });
  assert.deepEqual(disabledRes, { ok: false, reason: 'disabled' });
  assert.equal(sentTabMessages.length, 14);

  // Re-enabling and returning to Gemini must not attach cleared images.
  await sendToBg({ type: 'SET_ENABLED', enabled: true });
  activeUrl = 'https://gemini.google.com/app';
  await activatedListeners[0]({ tabId: 42 });
  assert.equal(sentTabMessages.length, 14);

  // 6. Missing native host disconnect reports host_missing when enabled.
  nextDisconnectError = 'Specified native messaging host not found.';
  globalThis.chrome.runtime.lastError = { message: nextDisconnectError };
  await hostDisconnectListeners.at(-1)();
  assert.equal(store.watcherStatus, 'host_missing');
});
