# Gemini PNG Shortcut

A lightweight Chrome extension (Manifest V3) that watches your `Downloads` folder (or any custom folder you choose) and automatically attaches newly added `.png` files into your active **Gemini** (`gemini.google.com`) chat composer — with no open setup tab required.

## Features

- **Watches `Downloads` or any folder**: Uses a lightweight local Node.js Native Messaging watcher (`fs.watch`) so Chrome can monitor `Downloads`, `Quick Share`, or any folder directly without Chrome's File System Access folder blocklist or keeping any setup tab open.
- **Active Gemini tab guard with catch-up**: Uploads immediately when the extension toggle is **ON** and the active tab in your focused browser window is `https://gemini.google.com/*`. If PNGs arrive while you're on another tab (or the window is minimized), up to 10 recent images are held and attached in order when you return to Gemini.
- **Safe baseline**: Existing `.png` files already in the watched folder are ignored on startup — only newly appearing or updated PNGs are attached.
- **Non-intrusive attachment**: Attaches the PNG directly into the active Gemini prompt box (ready for you to type and send) and displays a subtle status toast.
- **Popup controls**: Toggle ON/OFF, edit or browse the watched folder path, and see live connection and last-upload status.

## Requirements

- Google Chrome (Windows)
- Node.js installed on PATH (`node`)

## Installation

1. Clone this repository:
   ```bash
   git clone https://github.com/danprav04/gemini-png-shortcut.git
   ```
2. Open Chrome and navigate to `chrome://extensions`.
3. Enable **Developer mode** (top-right toggle).
4. Click **Load unpacked** and select the `gemini-png-shortcut` folder.
5. Register the local Native Messaging watcher (one-time per machine):
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\native-host\install.ps1
   ```
   *(If your Chrome assigned a different Extension ID, copy the pre-filled command directly from the extension popup or pass `-ExtensionId <your-id>`.)*

## Usage

1. Open [gemini.google.com](https://gemini.google.com) and make sure the extension toggle is **ON** (green `ON` badge).
2. By default it watches your `Downloads` folder. Click the toolbar icon anytime to change the folder path or click **Browse Folder…**.
3. Save, screenshot, or drop a `.png` file into the watched folder — it will automatically attach into your active Gemini prompt box.

## Uninstall Native Host

```powershell
powershell -ExecutionPolicy Bypass -File .\native-host\uninstall.ps1
```

## Development & Tests

Run the test suite (requires Node.js 22+):

```bash
node --test tests/extension.test.mjs
```
