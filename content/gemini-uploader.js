(() => {
  if (globalThis.__geminiPngShortcutInjected) {
    return;
  }
  globalThis.__geminiPngShortcutInjected = true;

  const ATTACHMENT_TIMEOUT_MS = 900;
  const TOAST_HOST_ID = 'gemini-png-shortcut-toast-host';

  // Serialize concurrent uploads so DOM attachment detection never races between two rapid PNGs.
  let uploadChain = Promise.resolve();
  let toastTimer = null;

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Convert a base64 Data URL into a PNG File object.
   * @param {string} dataUrl
   * @param {string} fileName
   * @returns {File}
   */
  function dataUrlToPngFile(dataUrl, fileName) {
    const commaIdx = dataUrl.indexOf(',');
    if (commaIdx === -1) {
      throw new Error('Invalid PNG data URL');
    }
    const base64 = dataUrl.slice(commaIdx + 1);
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new File([bytes], fileName || 'image.png', {
      type: 'image/png',
      lastModified: Date.now()
    });
  }

  function isElementVisible(el) {
    if (!el || !(el instanceof Element)) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function findEditor() {
    const selectors = [
      'rich-textarea .ql-editor[contenteditable="true"]',
      'rich-textarea [contenteditable="true"]',
      'div.ql-editor[contenteditable="true"]',
      '[contenteditable="true"][role="textbox"]',
      'textarea[aria-label*="prompt" i]',
      'textarea[placeholder*="Gemini" i]'
    ];
    for (const selector of selectors) {
      const candidates = document.querySelectorAll(selector);
      for (const el of candidates) {
        if (isElementVisible(el)) {
          return el;
        }
      }
    }
    return null;
  }

  function findComposerContainer(editor) {
    const containerSelectors = [
      'input-area-v2',
      'chat-input',
      '.input-area-container',
      '.input-area',
      '[class*="input-area"]',
      'form'
    ];
    if (editor) {
      for (const selector of containerSelectors) {
        const match = editor.closest(selector);
        if (match) return match;
      }
      return editor.parentElement?.parentElement || editor;
    }
    for (const selector of containerSelectors) {
      const match = document.querySelector(selector);
      if (match && isElementVisible(match)) return match;
    }
    return document.querySelector('main') || document.body;
  }

  function acceptsPng(input) {
    const accept = (input.getAttribute('accept') || '').trim().toLowerCase();
    if (!accept) return true;
    return (
      accept.includes('image/png') ||
      accept.includes('.png') ||
      accept.includes('image/*') ||
      accept.includes('*/*')
    );
  }

  function findFileInput(composerRoot) {
    const scopes = [composerRoot, document].filter(Boolean);
    for (const scope of scopes) {
      const inputs = scope.querySelectorAll('input[type="file"]');
      for (const input of inputs) {
        if (input.closest('[role="dialog"]')) continue;
        if (acceptsPng(input)) return input;
      }
    }
    return null;
  }

  function findDropZone(composerRoot, editor) {
    const candidates = [
      composerRoot,
      document.querySelector('input-area-v2'),
      document.querySelector('uploader'),
      document.querySelector('[xap-filedrop]'),
      document.querySelector('.chat-window'),
      editor,
      document.querySelector('main'),
      document.body
    ];
    return candidates.find(Boolean);
  }

  function countAttachmentMarkers(composerRoot) {
    const markerSelector = [
      'uploader-file-preview',
      'file-preview',
      '[data-test-id*="file-preview" i]',
      '[data-test-id*="image-preview" i]',
      '[class*="file-preview" i]',
      '[class*="upload-preview" i]',
      'img[src^="blob:"]',
      'img[src^="data:image/"]',
      'button[aria-label*="Remove" i]',
      'button[aria-label*="Cancel upload" i]',
      '[role="progressbar"]',
      'mat-progress-bar',
      'mat-progress-spinner'
    ].join(', ');

    const seen = new Set();
    const roots = [composerRoot, document].filter(Boolean);
    for (const root of roots) {
      const matches = root.querySelectorAll(markerSelector);
      for (const el of matches) {
        if (el.closest('user-query, model-response, message-content')) continue;
        if (root === document && !el.closest('input-area-v2, chat-input, uploader, [class*="input-area"], form')) {
          continue;
        }
        seen.add(el);
      }
    }
    return seen.size;
  }

  function waitForAttachmentIncrease(composerRoot, beforeCount, timeoutMs = ATTACHMENT_TIMEOUT_MS) {
    return new Promise((resolve) => {
      if (countAttachmentMarkers(composerRoot) > beforeCount) {
        resolve(true);
        return;
      }

      let finished = false;
      const targetRoot = composerRoot || document.body;

      const finish = (result) => {
        if (finished) return;
        finished = true;
        observer.disconnect();
        clearInterval(pollId);
        clearTimeout(timerId);
        resolve(result);
      };

      const check = () => {
        if (countAttachmentMarkers(composerRoot) > beforeCount) {
          finish(true);
        }
      };

      const observer = new MutationObserver(check);
      observer.observe(targetRoot, {
        childList: true,
        subtree: true,
        attributes: true
      });

      const pollId = setInterval(check, 60);
      const timerId = setTimeout(() => finish(false), timeoutMs);
    });
  }

  async function tryPasteStrategy(file, editor, composerRoot) {
    if (!editor) return false;
    const beforeCount = countAttachmentMarkers(composerRoot);

    editor.focus({ preventScroll: true });
    const dt = new DataTransfer();
    dt.items.add(file);

    const pasteEvent = new ClipboardEvent('paste', {
      clipboardData: dt,
      bubbles: true,
      cancelable: true
    });
    editor.dispatchEvent(pasteEvent);

    return waitForAttachmentIncrease(composerRoot, beforeCount);
  }

  async function tryFileInputStrategy(file, composerRoot) {
    const fileInput = findFileInput(composerRoot);
    if (!fileInput) return false;

    const beforeCount = countAttachmentMarkers(composerRoot);
    const dt = new DataTransfer();
    dt.items.add(file);
    fileInput.files = dt.files;
    fileInput.dispatchEvent(new Event('input', { bubbles: true }));
    fileInput.dispatchEvent(new Event('change', { bubbles: true }));

    return waitForAttachmentIncrease(composerRoot, beforeCount);
  }

  async function tryDropStrategy(file, composerRoot, editor) {
    const initialTarget = findDropZone(composerRoot, editor);
    if (!initialTarget) return false;

    const beforeCount = countAttachmentMarkers(composerRoot);
    const dt = new DataTransfer();
    dt.items.add(file);

    initialTarget.dispatchEvent(
      new DragEvent('dragenter', {
        dataTransfer: dt,
        bubbles: true,
        cancelable: true
      })
    );

    // Give Angular/SPA a tick to mount any dynamic drop-zone overlay.
    await sleep(60);

    const dynamicOverlay = Array.from(
      document.querySelectorAll('[class*="drop-zone" i], [class*="dropzone" i], [aria-label*="Drop" i]')
    ).find((el) => isElementVisible(el));

    const dropTarget = dynamicOverlay || initialTarget;

    dropTarget.dispatchEvent(
      new DragEvent('dragover', {
        dataTransfer: dt,
        bubbles: true,
        cancelable: true
      })
    );
    dropTarget.dispatchEvent(
      new DragEvent('drop', {
        dataTransfer: dt,
        bubbles: true,
        cancelable: true
      })
    );

    return waitForAttachmentIncrease(composerRoot, beforeCount);
  }

  function showToast(text, isError = false) {
    let host = document.getElementById(TOAST_HOST_ID);
    if (!host) {
      host = document.createElement('div');
      host.id = TOAST_HOST_ID;
      host.style.cssText = 'position:fixed;top:16px;right:16px;z-index:2147483647;pointer-events:none;';
      const shadow = host.attachShadow({ mode: 'closed' });
      const style = document.createElement('style');
      style.textContent = `
        .pill {
          display: flex;
          align-items: center;
          gap: 8px;
          padding: 9px 14px;
          border-radius: 999px;
          background: rgba(15, 23, 42, 0.92);
          color: #f8fafc;
          border: 1px solid rgba(148, 163, 184, 0.25);
          box-shadow: 0 10px 25px rgba(0, 0, 0, 0.35);
          font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
          font-size: 13px;
          font-weight: 500;
          backdrop-filter: blur(10px);
          opacity: 0;
          transform: translateY(-6px);
          transition: opacity 160ms ease, transform 160ms ease;
          max-width: 320px;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .pill.visible {
          opacity: 1;
          transform: translateY(0);
        }
        .dot {
          width: 8px;
          height: 8px;
          border-radius: 50%;
          flex-shrink: 0;
          background: #34d399;
        }
        .pill.error .dot {
          background: #f87171;
        }
      `;
      const pill = document.createElement('div');
      pill.className = 'pill';
      const dot = document.createElement('span');
      dot.className = 'dot';
      const label = document.createElement('span');
      pill.append(dot, label);
      shadow.append(style, pill);
      host._pill = pill;
      host._label = label;
      document.documentElement.appendChild(host);
    }

    host._pill.classList.toggle('error', isError);
    host._label.textContent = text;
    requestAnimationFrame(() => {
      host._pill.classList.add('visible');
    });

    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      host._pill.classList.remove('visible');
    }, 2600);
  }

  async function attachPngToGemini(fileName, dataUrl) {
    const editor = findEditor();
    const composerRoot = findComposerContainer(editor);

    if (!editor && !findFileInput(composerRoot)) {
      showToast('Open a Gemini chat composer to attach PNGs', true);
      return { ok: false, error: 'No active Gemini chat input found on this page.' };
    }

    const file = dataUrlToPngFile(dataUrl, fileName);

    if (await tryPasteStrategy(file, editor, composerRoot)) {
      showToast(`Attached ${file.name}`);
      return { ok: true, method: 'paste' };
    }

    if (await tryFileInputStrategy(file, composerRoot)) {
      showToast(`Attached ${file.name}`);
      return { ok: true, method: 'file-input' };
    }

    if (await tryDropStrategy(file, composerRoot, editor)) {
      showToast(`Attached ${file.name}`);
      return { ok: true, method: 'drop' };
    }

    showToast(`Could not attach ${file.name}`, true);
    return {
      ok: false,
      error: 'Gemini did not accept the PNG attachment via paste, file input, or drop.'
    };
  }

  async function enqueueUpload(task) {
    const previous = uploadChain;
    let release;
    uploadChain = new Promise((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await task();
    } finally {
      release();
    }
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type !== 'UPLOAD_PNG') {
      return false;
    }

    (async () => {
      try {
        const result = await enqueueUpload(() =>
          attachPngToGemini(message.fileName, message.dataUrl)
        );
        sendResponse(result);
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || 'Upload failed' });
      }
    })();

    return true;
  });
})();
