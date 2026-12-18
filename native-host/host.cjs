'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const {
  buildPngTransferMessages,
  createNativeMessageDecoder,
  encodeNativeMessage,
  hasPngMagic,
  isPngFilename
} = require('./framing.cjs');

const STABILIZE_INTERVAL_MS = 150;
const STABILIZE_MAX_ATTEMPTS = 20;
const SAFETY_SCAN_MS = 2500;
const RECENT_CACHE_LIMIT = 200;

const DEFAULT_DOWNLOADS_PATH = path.join(os.homedir(), 'Downloads');

let activeWatchPath = null;
let fsWatcher = null;
let safetyTimer = null;
let isScanning = false;

// filename -> fingerprint (`name:size:mtimeMs`)
const knownFiles = new Map();
const inFlightFiles = new Set();
const recentFingerprints = new Map();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sendMessage(payload) {
  try {
    process.stdout.write(encodeNativeMessage(payload));
  } catch (err) {
    process.stderr.write(`[gemini-png-host] stdout write failed: ${err.message}\n`);
  }
}

function recordRecentFingerprint(fingerprint) {
  recentFingerprints.set(fingerprint, Date.now());
  if (recentFingerprints.size > RECENT_CACHE_LIMIT) {
    const oldest = recentFingerprints.keys().next().value;
    recentFingerprints.delete(oldest);
  }
}

function resolveUserPath(inputPath) {
  const raw = typeof inputPath === 'string' ? inputPath.trim() : '';
  if (!raw) return DEFAULT_DOWNLOADS_PATH;
  if (raw === '~') return os.homedir();
  if (raw.startsWith('~/') || raw.startsWith('~\\')) {
    return path.join(os.homedir(), raw.slice(2));
  }
  return path.resolve(raw);
}

async function readMagicBytes(fullPath) {
  const handle = await fsp.open(fullPath, 'r');
  try {
    const buf = Buffer.alloc(8);
    const { bytesRead } = await handle.read(buf, 0, 8, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function waitForStablePng(fullPath) {
  let prevSize = -1;
  let stableReads = 0;

  for (let attempt = 0; attempt < STABILIZE_MAX_ATTEMPTS; attempt++) {
    let st;
    try {
      st = await fsp.stat(fullPath);
    } catch {
      return null;
    }

    if (!st.isFile()) return null;

    if (st.size >= 8) {
      let magic;
      try {
        magic = await readMagicBytes(fullPath);
      } catch {
        magic = null;
      }

      if (magic && hasPngMagic(magic)) {
        if (st.size === prevSize) {
          stableReads++;
          if (stableReads >= 1) {
            try {
              const bytes = await fsp.readFile(fullPath);
              if (bytes.length === st.size && hasPngMagic(bytes)) {
                return { bytes, size: st.size, mtimeMs: Math.floor(st.mtimeMs) };
              }
            } catch {
              // File may still be locked by writer; continue retrying
            }
          }
        } else {
          stableReads = 0;
        }
      }
    }

    prevSize = st.size;
    await sleep(STABILIZE_INTERVAL_MS);
  }

  return null;
}

async function buildBaseline(dirPath) {
  knownFiles.clear();
  const entries = await fsp.readdir(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || !isPngFilename(entry.name)) continue;
    try {
      const st = await fsp.stat(path.join(dirPath, entry.name));
      knownFiles.set(entry.name, `${entry.name}:${st.size}:${Math.floor(st.mtimeMs)}`);
    } catch {
      // Ignore transient files disappearing during baseline scan
    }
  }
}

async function processCandidateFile(fileName, { allowOverwrite = false } = {}) {
  if (!activeWatchPath || !isPngFilename(fileName) || inFlightFiles.has(fileName)) {
    return;
  }

  const fullPath = path.join(activeWatchPath, fileName);
  inFlightFiles.add(fileName);

  try {
    let preStat;
    try {
      preStat = await fsp.stat(fullPath);
    } catch {
      knownFiles.delete(fileName);
      return;
    }

    if (!preStat.isFile()) return;

    const preFingerprint = `${fileName}:${preStat.size}:${Math.floor(preStat.mtimeMs)}`;
    if (knownFiles.get(fileName) === preFingerprint) {
      return;
    }
    if (!allowOverwrite && knownFiles.has(fileName)) {
      return;
    }

    const stable = await waitForStablePng(fullPath);
    if (!stable) return;

    const finalFingerprint = `${fileName}:${stable.size}:${stable.mtimeMs}`;
    knownFiles.set(fileName, finalFingerprint);

    if (recentFingerprints.has(finalFingerprint)) {
      return;
    }
    recordRecentFingerprint(finalFingerprint);

    const messages = buildPngTransferMessages(fileName, stable.bytes);
    for (const msg of messages) {
      sendMessage(msg);
    }
  } catch (err) {
    process.stderr.write(`[gemini-png-host] Failed processing ${fileName}: ${err.message}\n`);
  } finally {
    inFlightFiles.delete(fileName);
  }
}

async function scanForNewPngs() {
  if (!activeWatchPath || isScanning) return;
  isScanning = true;
  try {
    const entries = await fsp.readdir(activeWatchPath, { withFileTypes: true });
    const present = new Set();

    for (const entry of entries) {
      if (!entry.isFile() || !isPngFilename(entry.name)) continue;
      present.add(entry.name);
      if (!knownFiles.has(entry.name)) {
        await processCandidateFile(entry.name);
      }
    }

    for (const oldName of Array.from(knownFiles.keys())) {
      if (!present.has(oldName)) {
        knownFiles.delete(oldName);
      }
    }
  } catch (err) {
    stopWatching();
    sendMessage({
      type: 'HOST_STATUS',
      watching: false,
      watchPath: activeWatchPath,
      folderName: path.basename(activeWatchPath),
      defaultPath: DEFAULT_DOWNLOADS_PATH,
      error: `Cannot read folder: ${err.message}`
    });
  } finally {
    isScanning = false;
  }
}

function stopWatching() {
  if (fsWatcher) {
    try {
      fsWatcher.close();
    } catch {
      // Ignore watcher close error
    }
    fsWatcher = null;
  }
  if (safetyTimer) {
    clearInterval(safetyTimer);
    safetyTimer = null;
  }
}

async function applyConfig({ enabled, watchPath }) {
  const targetPath = resolveUserPath(watchPath);
  const folderName = path.basename(targetPath) || targetPath;

  stopWatching();

  let st;
  try {
    st = await fsp.stat(targetPath);
  } catch {
    activeWatchPath = null;
    sendMessage({
      type: 'HOST_STATUS',
      watching: false,
      watchPath: targetPath,
      folderName,
      defaultPath: DEFAULT_DOWNLOADS_PATH,
      error: `Folder not found: ${targetPath}`
    });
    return;
  }

  if (!st.isDirectory()) {
    activeWatchPath = null;
    sendMessage({
      type: 'HOST_STATUS',
      watching: false,
      watchPath: targetPath,
      folderName,
      defaultPath: DEFAULT_DOWNLOADS_PATH,
      error: `Not a folder: ${targetPath}`
    });
    return;
  }

  activeWatchPath = targetPath;

  if (!enabled) {
    knownFiles.clear();
    sendMessage({
      type: 'HOST_STATUS',
      watching: false,
      watchPath: targetPath,
      folderName,
      defaultPath: DEFAULT_DOWNLOADS_PATH,
      error: null
    });
    return;
  }

  await buildBaseline(targetPath);

  fsWatcher = fs.watch(targetPath, { persistent: true }, (eventType, fileName) => {
    if (!fileName || !isPngFilename(fileName)) return;
    processCandidateFile(fileName, { allowOverwrite: eventType === 'change' }).catch(() => {});
  });

  fsWatcher.on('error', (err) => {
    process.stderr.write(`[gemini-png-host] fs.watch error: ${err.message}\n`);
  });

  safetyTimer = setInterval(() => {
    scanForNewPngs().catch(() => {});
  }, SAFETY_SCAN_MS);

  sendMessage({
    type: 'HOST_STATUS',
    watching: true,
    watchPath: targetPath,
    folderName,
    defaultPath: DEFAULT_DOWNLOADS_PATH,
    error: null
  });
}

function openWindowsFolderPicker(initialPath) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      resolve({ cancelled: true, error: 'Folder picker is supported on Windows.' });
      return;
    }

    const seed = resolveUserPath(initialPath);
    const psScript = `
Add-Type -AssemblyName System.Windows.Forms
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.Width = 0
$owner.Height = 0
$owner.Opacity = 0
$owner.ShowInTaskbar = $false
$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$owner.Location = New-Object System.Drawing.Point(-32000, -32000)
$owner.Show()
$owner.Activate()
$dlg = New-Object System.Windows.Forms.FolderBrowserDialog
$dlg.Description = 'Select folder to watch for new PNG files'
$dlg.UseDescriptionForTitle = $true
$seedPath = $env:GEMINI_PNG_SEED_PATH
if ($seedPath -and (Test-Path -LiteralPath $seedPath)) { $dlg.SelectedPath = $seedPath }
$result = $dlg.ShowDialog($owner)
$owner.Close()
$owner.Dispose()
if ($result -eq [System.Windows.Forms.DialogResult]::OK -and $dlg.SelectedPath) {
  [Console]::Out.Write($dlg.SelectedPath)
}
`;

    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-STA', '-Command', psScript],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, GEMINI_PNG_SEED_PATH: seed },
        windowsHide: true
      }
    );

    let out = '';
    let errOut = '';
    child.stdout.on('data', (d) => {
      out += d.toString('utf8');
    });
    child.stderr.on('data', (d) => {
      errOut += d.toString('utf8');
    });
    child.on('close', (code) => {
      const selected = out.trim();
      if (code === 0 && selected) {
        resolve({ cancelled: false, watchPath: selected });
      } else if (errOut.trim()) {
        resolve({ cancelled: true, error: errOut.trim() });
      } else {
        resolve({ cancelled: true });
      }
    });
  });
}

async function handleIncomingMessage(msg) {
  switch (msg?.type) {
    case 'PING':
      sendMessage({ type: 'PONG', defaultPath: DEFAULT_DOWNLOADS_PATH });
      break;

    case 'SET_CONFIG':
      await applyConfig({
        enabled: Boolean(msg.enabled),
        watchPath: msg.watchPath
      });
      break;

    case 'PICK_FOLDER': {
      const picked = await openWindowsFolderPicker(msg.initialPath || activeWatchPath);
      sendMessage({
        type: 'FOLDER_PICKED',
        ...picked
      });
      break;
    }

    default:
      break;
  }
}

let messageQueue = Promise.resolve();

const decodeStdin = createNativeMessageDecoder((msg) => {
  messageQueue = messageQueue.then(() =>
    handleIncomingMessage(msg).catch((err) => {
      process.stderr.write(`[gemini-png-host] Message error: ${err.message}\n`);
    })
  );
});

process.stdin.on('data', (chunk) => {
  try {
    decodeStdin(chunk);
  } catch (err) {
    process.stderr.write(`[gemini-png-host] Framing decode error: ${err.message}\n`);
  }
});

process.stdin.on('end', () => {
  stopWatching();
  process.exit(0);
});

process.stdin.on('close', () => {
  stopWatching();
  process.exit(0);
});
