import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildFileFingerprint,
  formatRelativeTime,
  hasPngSignature,
  isGeminiUrl,
  isPngFilename
} from '../shared/utils.js';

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

test('manifest.json references existing files and exact icon dimensions', async () => {
  const raw = await fs.readFile(path.join(ROOT, 'manifest.json'), 'utf8');
  const manifest = JSON.parse(raw);

  assert.equal(manifest.manifest_version, 3);
  assert.ok(manifest.permissions.includes('tabs'));
  assert.ok(manifest.permissions.includes('storage'));
  assert.ok(manifest.permissions.includes('offscreen'));
  assert.deepEqual(manifest.host_permissions, ['https://gemini.google.com/*']);

  const pathsToCheck = [
    manifest.background?.service_worker,
    manifest.action?.default_popup,
    manifest.options_page,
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

  for (const [sizeStr, iconPath] of Object.entries(manifest.action?.default_icon || {})) {
    const size = Number(sizeStr);
    const bytes = await fs.readFile(path.join(ROOT, iconPath));
    const dims = readPngDimensions(bytes);
    assert.equal(dims.width, size, `action icon ${iconPath} width mismatch`);
    assert.equal(dims.height, size, `action icon ${iconPath} height mismatch`);
  }
});

test('extension HTML pages obey MV3 CSP (no inline scripts or event handlers)', async () => {
  const htmlFiles = [
    'popup/popup.html',
    'setup/setup.html',
    'offscreen/offscreen.html'
  ];

  for (const relPath of htmlFiles) {
    const html = await fs.readFile(path.join(ROOT, relPath), 'utf8');
    const inlineScriptMatch = html.match(/<script(?![^>]*\bsrc=)[^>]*>/i);
    assert.equal(inlineScriptMatch, null, `Inline script tag found in ${relPath}`);

    const inlineHandlerMatch = html.match(/\son[a-z]+\s*=/i);
    assert.equal(inlineHandlerMatch, null, `Inline event handler found in ${relPath}`);
  }
});

test('extension JS files avoid .then() chains', async () => {
  const jsFiles = [
    'shared/utils.js',
    'shared/handle-store.js',
    'background/background.js',
    'offscreen/offscreen.js',
    'content/gemini-uploader.js',
    'popup/popup.js',
    'setup/setup.js'
  ];

  for (const relPath of jsFiles) {
    const code = await fs.readFile(path.join(ROOT, relPath), 'utf8');
    assert.equal(/\.then\s*\(/.test(code), false, `Found .then() chain in ${relPath}`);
  }
});

test('background service worker only forwards PNGs when enabled and on an active Gemini tab', async () => {
  const store = { enabled: true };
  const messageListeners = [];
  const sentTabMessages = [];
  let activeUrl = 'https://www.youtube.com/watch?v=123';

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
          state: 'normal',
          tabs: [{ id: 42, active: true, url: activeUrl }]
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
      getURL(p) {
        return `chrome-extension://test-id/${p}`;
      },
      async getContexts() {
        return [];
      },
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} },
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
    offscreen: {
      Reason: { BLOBS: 'BLOBS' },
      async createDocument() {},
      async closeDocument() {}
    },
    scripting: {
      async executeScript() {}
    },
    action: {
      async setBadgeText() {},
      async setBadgeBackgroundColor() {}
    }
  };
  globalThis.chrome.tabs.onActivated = { addListener() {} };
  globalThis.chrome.tabs.onUpdated = { addListener() {} };
  globalThis.chrome.windows.onFocusChanged = { addListener() {} };

  await import('../background/background.js');
  assert.equal(messageListeners.length, 1);

  const sendToBg = (msg) =>
    new Promise((resolve) => {
      const keepOpen = messageListeners[0](msg, {}, resolve);
      assert.equal(keepOpen, true);
    });

  // 1. Non-Gemini tab must be ignored.
  const nonGeminiRes = await sendToBg({
    type: 'PNG_APPEARED',
    fileName: 'shot.png',
    dataUrl: 'data:image/png;base64,AA=='
  });
  assert.deepEqual(nonGeminiRes, { ok: false, reason: 'not_on_gemini' });
  assert.equal(sentTabMessages.length, 0);

  // 2. Active Gemini tab receives the PNG.
  activeUrl = 'https://gemini.google.com/app';
  const geminiRes = await sendToBg({
    type: 'PNG_APPEARED',
    fileName: 'shot.png',
    dataUrl: 'data:image/png;base64,AA=='
  });
  assert.deepEqual(geminiRes, { ok: true });
  assert.equal(sentTabMessages.length, 1);
  assert.equal(sentTabMessages[0].tabId, 42);
  assert.equal(sentTabMessages[0].msg.type, 'UPLOAD_PNG');
  assert.equal(sentTabMessages[0].msg.fileName, 'shot.png');
  assert.equal(store.lastUpload?.fileName, 'shot.png');
  assert.equal(store.lastUpload?.status, 'success');

  // 3. Toggled OFF ignores PNGs even while on Gemini.
  await sendToBg({ type: 'SET_ENABLED', enabled: false });
  assert.equal(store.enabled, false);
  const disabledRes = await sendToBg({
    type: 'PNG_APPEARED',
    fileName: 'shot2.png',
    dataUrl: 'data:image/png;base64,AA=='
  });
  assert.deepEqual(disabledRes, { ok: false, reason: 'disabled' });
  assert.equal(sentTabMessages.length, 1);

  // 4. Messages intended for other contexts (e.g., offscreen) must not be claimed.
  const ignored = messageListeners[0]({ type: 'START_WATCHING' }, {}, () => {
    assert.fail('background should not respond to START_WATCHING');
  });
  assert.equal(ignored, false);
});
