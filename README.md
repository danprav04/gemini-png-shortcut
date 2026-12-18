# Gemini PNG Shortcut

A lightweight Chrome extension (Manifest V3) that watches a folder you choose for newly added `.png` files and automatically attaches them to your active **Gemini** (`gemini.google.com`) chat composer.

## Features

- **Real-time folder watching**: Uses Chrome's File System Access API (`FileSystemObserver` with automatic fallback polling) to detect new PNGs from screenshots, external apps, or browser downloads.
- **Active Gemini tab guard**: Only uploads when the extension toggle is **ON** and the active tab in your focused browser window is `https://gemini.google.com/*`.
- **Safe baseline**: Existing PNGs already in your watched folder are ignored when connecting or starting up — only newly appearing PNGs are attached.
- **Non-intrusive attachment**: Attaches the PNG directly into the active Gemini prompt box (ready for you to type and send) and displays a subtle status toast.
- **Simple toggle**: Quickly enable/disable from the toolbar popup or see live status at a glance on the extension badge.

## Installation (Unpacked Extension)

1. Clone this repository:
   ```bash
   git clone https://github.com/danprav04/gemini-png-shortcut.git
   ```
2. Open Chrome and navigate to `chrome://extensions`.
3. Enable **Developer mode** (top-right toggle).
4. Click **Load unpacked** and select the `gemini-png-shortcut` folder.

## Setup & Usage

1. Click the **Gemini PNG Shortcut** icon in Chrome's toolbar.
2. Click **Select Watch Folder** and choose any custom folder or subfolder (for example `Downloads\gemini-png` — Chrome restricts selecting root `Downloads`, `Desktop`, or `Documents` folders directly).
3. Open [gemini.google.com](https://gemini.google.com) and make sure the extension toggle is **ON**.
4. Save or drop a `.png` file into your watched folder — it will automatically appear in your active Gemini chat composer.

> **Note:** After restarting Chrome, Chrome may pause folder access until you click **Reconnect** in the popup to confirm read permission.

## Development & Tests

Run the test suite (requires Node.js 22+):

```bash
node --test tests/extension.test.mjs
```
