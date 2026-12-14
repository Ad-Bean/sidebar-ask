/**
 * Sidebar Ask — content script
 *
 * Runs on chat.deepseek.com — inside the sidebar iframe, a standalone window,
 * or an ordinary tab. Its only job: write the pending text into DeepSeek's
 * input box.
 *
 * The injection mirrors the site's own setValue implementation (main.js): assign
 * through the native HTMLTextAreaElement `value` setter, then dispatch a bubbling
 * `input` event, so React's controlled component picks the change up.
 * A plain `el.value = x` is swallowed by React's value tracker.
 */

(() => {
  'use strict';

  if (window.__dsLiteInjected) return;
  window.__dsLiteInjected = true;

  const PENDING_KEY = 'dsPending';
  const PENDING_FILE_KEY = 'dsPendingFile';
  const TTL_MS = 120000;   // how long a pending entry stays valid: 2 minutes
  const FAST_MS = 12000;   // poll quickly for the first 12s (while the SPA mounts)
  const STALL_MS = 10000;  // after this long with no input box, tell the panel
  const MAX_WRITES = 4;    // cap writes per text so a retry never appends twice
  const MAX_ATTACH_TRIES = 3;
  const PRIMARY_SEL = 'textarea[name="user query"]';

  let handledNonce = 0;
  let injecting = false;
  let handledFileNonce = 0;
  let attaching = false;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function usable(el) {
    if (!el || !el.isConnected) return false;
    if (el.disabled || el.readOnly) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 1 && rect.height > 1;
  }

  function findInput() {
    for (const el of document.querySelectorAll(PRIMARY_SEL)) {
      if (usable(el)) return el;
    }
    // Fallback in case the site renames the field
    for (const el of document.querySelectorAll('textarea')) {
      if (usable(el)) return el;
    }
    return null;
  }

  /** Snapshot of what we can see, sent to the panel so the user can self-diagnose */
  function snapshot() {
    const primary = document.querySelectorAll(PRIMARY_SEL);
    const all = document.querySelectorAll('textarea');
    let visible = 0;
    for (const el of all) {
      if (usable(el)) visible += 1;
    }
    return {
      href: location.href,
      inFrame: window.parent !== window,
      signedOut: /\/sign_in/.test(location.pathname),
      primarySel: PRIMARY_SEL,
      primaryCount: primary.length,
      textareaCount: all.length,
      visibleCount: visible,
      title: document.title
    };
  }

  function setNativeValue(el, value) {
    const desc = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
    if (desc && desc.set) desc.set.call(el, value);
    else el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function caretToEnd(el) {
    try {
      const len = (el.value || '').length;
      el.setSelectionRange(len, len);
    } catch (_) {
      /* setSelectionRange can throw in some states; harmless here */
    }
  }

  /** Append to an existing draft rather than replacing it — never eat the user's typing */
  function compose(current, incoming) {
    const base = (current || '').replace(/\s+$/, '');
    return base ? `${base}\n\n${incoming}` : incoming;
  }

  /**
   * @param {string} text
   * @param {number} deadline stop trying after this timestamp
   */
  async function inject(text, deadline) {
    if (injecting) return false;
    injecting = true;

    let writes = 0;
    let stalled = false;
    const t0 = Date.now();

    try {
      while (Date.now() < deadline) {
        // Don't leave the user staring at nothing for two minutes: report early,
        // then keep retrying quietly in the background.
        if (!stalled && Date.now() - t0 > STALL_MS) {
          stalled = true;
          const snap = snapshot();
          if (!snap.visibleCount) {
            notifyParent({ type: 'inject-stalled', reason: 'no-input', diag: snap });
          }
        }

        const el = findInput();

        if (el) {
          // Already in the box — finish here, so a retry never appends twice
          if ((el.value || '').includes(text)) {
            el.focus();
            caretToEnd(el);
            return true;
          }

          if (writes < MAX_WRITES) {
            writes += 1;
            setNativeValue(el, compose(el.value, text));
            el.focus();
            caretToEnd(el);

            // React may overwrite the value from its own state on the next
            // frame, so wait one tick and verify. Retry if it got clobbered.
            await sleep(160);

            if (el.isConnected && (el.value || '').includes(text)) {
              el.focus();
              caretToEnd(el);
              return true;
            }
            continue;
          }
        }

        await sleep(Date.now() - t0 < FAST_MS ? 150 : 1000);
      }
      return false;
    } finally {
      injecting = false;
    }
  }

  async function consumePending() {
    let data;
    try {
      data = await chrome.storage.local.get(PENDING_KEY);
    } catch (_) {
      return;
    }

    const p = data && data[PENDING_KEY];
    if (!p || typeof p.text !== 'string' || !p.text) return;

    const ts = Number(p.ts) || 0;
    if (Date.now() - ts > TTL_MS) return;            // stale entries must not resurface
    if (p.nonce && p.nonce === handledNonce) return; // handle each entry once

    // Only inject where it was addressed: 'iframe' for the sidebar,
    // 'window' for the standalone window. Otherwise a DeepSeek tab the user
    // happens to have open would swallow the text.
    const inFrame = !!(window.parent && window.parent !== window);
    if (p.target === 'iframe' && !inFrame) return;
    if (p.target === 'window' && inFrame) return;

    handledNonce = p.nonce || 0;

    // Signed out is diagnosable right away — say so instead of waiting it out.
    // Retrying still continues for the full TTL, so the text lands once the
    // user is through the login screen.
    const pre = snapshot();
    if (pre.signedOut) {
      notifyParent({ type: 'inject-stalled', reason: 'signed-out', diag: pre });
    }

    const ok = await inject(p.text, ts + TTL_MS);

    if (ok) {
      try { await chrome.storage.local.remove(PENDING_KEY); } catch (_) {}
    }

    notifyParent({ type: 'inject-result', ok, diag: snapshot() });
  }

  /* ================= file attachment =================
     DeepSeek's upload endpoint sits behind a proof-of-work challenge
     (/api/v0/file/upload_file), so calling it ourselves is a dead end: we would
     have to reimplement the PoW and keep it in sync. Pushing the bytes through
     the page's own hidden <input type="file"> lets the site run its normal
     upload path — we only supply the file. */

  function fileInputs() {
    return Array.from(document.querySelectorAll('input[type="file"]'));
  }

  /** The composer uploader accepts many code/text types; an avatar picker does not. */
  function scoreFileInput(el) {
    const accept = (el.getAttribute('accept') || '').toLowerCase();
    let s = 0;
    if (el.multiple) s += 2;
    if (/\.html|\.htm|\.txt/.test(accept)) s += 6;
    if (/\.pdf|\.docx|\.pptx|\.xlsx/.test(accept)) s += 2;
    if (/^image\//.test(accept) && !/\.html/.test(accept)) s -= 1;
    return s;
  }

  function findFileInput() {
    const all = fileInputs();
    if (!all.length) return null;
    return all
      .map((el) => ({ el, s: scoreFileInput(el) }))
      .sort((a, b) => b.s - a.s)[0].el;
  }

  function fileSnapshot() {
    const base = snapshot();
    const inputs = fileInputs();
    return {
      ...base,
      fileInputs: inputs.length,
      accepts: inputs.map((el) => (el.getAttribute('accept') || '').slice(0, 120)).slice(0, 3)
    };
  }

  function fileReason() {
    const snap = fileSnapshot();
    if (snap.signedOut) return 'signed-out';
    if (!snap.fileInputs) return 'no-file-input';
    return 'failed';
  }

  /**
   * @param {{name:string, mime:string, text:string}} file
   * @returns {Promise<{ok:boolean, consumed?:boolean, reason?:string}>}
   */
  async function attachFile(file) {
    const input = findFileInput();
    if (!input) return { ok: false, reason: 'no-file-input' };

    let dt;
    try {
      dt = new DataTransfer();
      dt.items.add(new File([file.text], file.name, { type: file.mime || 'text/html' }));
    } catch (e) {
      return { ok: false, reason: 'datatransfer: ' + String(e && e.message) };
    }

    try {
      input.files = dt.files;
    } catch (e) {
      return { ok: false, reason: 'assign: ' + String(e && e.message) };
    }
    if (!input.files || input.files.length !== 1) {
      return { ok: false, reason: 'assign-noop' };
    }

    // React listens for `change` on file inputs; the site then reads
    // e.target.files and resets the value, exactly like a real picker.
    input.dispatchEvent(new Event('change', { bubbles: true }));

    // The site empties value inside that handler, which clears the FileList.
    // Going from 1 to 0 is therefore proof it took the file — placing it is
    // not the same thing as it being accepted.
    await sleep(320);
    const consumed = !input.files || input.files.length === 0;
    return { ok: true, consumed };
  }

  async function attachWithRetry(file, deadline) {
    const t0 = Date.now();
    let stalled = false;
    let tries = 0;
    let reason = 'no-file-input';

    while (Date.now() < deadline) {
      // Same rule as the text path: say something after 10s, keep trying
      // quietly afterwards so a slow sign-in still ends up working.
      if (!stalled && Date.now() - t0 > STALL_MS) {
        stalled = true;
        notifyParent({ type: 'file-stalled', reason: fileReason(), diag: fileSnapshot() });
      }

      const r = await attachFile(file);
      if (r.ok) return { ok: true, consumed: r.consumed, diag: fileSnapshot() };

      reason = r.reason || reason;
      tries += 1;
      if (reason === 'assign-noop' && tries >= MAX_ATTACH_TRIES) break;

      await sleep(Date.now() - t0 < FAST_MS ? 200 : 1000);
    }

    return { ok: false, reason, diag: fileSnapshot() };
  }

  async function consumePendingFile() {
    let data;
    try {
      data = await chrome.storage.local.get(PENDING_FILE_KEY);
    } catch (_) {
      return;
    }

    const p = data && data[PENDING_FILE_KEY];
    if (!p) return;

    const ts = Number(p.ts) || 0;
    if (Date.now() - ts > TTL_MS) return;
    if (p.nonce && p.nonce === handledFileNonce) return;

    const inFrame = !!(window.parent && window.parent !== window);
    if (p.target === 'iframe' && !inFrame) return;
    if (p.target === 'window' && inFrame) return;

    if (p.error) {
      handledFileNonce = p.nonce || 0;
      notifyParent({
        type: 'file-stalled',
        reason: 'capture-failed',
        diag: { ...fileSnapshot(), captureError: p.reason || 'unknown' }
      });
      return;
    }

    if (!p.text || !p.name) return;
    if (attaching) return;

    handledFileNonce = p.nonce || 0;
    attaching = true;

    try {
      const pre = fileSnapshot();
      if (pre.signedOut) {
        notifyParent({ type: 'file-stalled', reason: 'signed-out', diag: pre });
      }

      const r = await attachWithRetry(p, ts + TTL_MS);

      if (r.ok) {
        try { await chrome.storage.local.remove(PENDING_FILE_KEY); } catch (_) {}
      }

      notifyParent({
        type: 'file-result',
        ok: r.ok,
        reason: r.reason || '',
        consumed: !!r.consumed,
        name: p.name,
        bytes: Number(p.bytes) || 0,
        diag: r.diag
      });
    } finally {
      attaching = false;
    }
  }

  function notifyParent(msg) {
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ __dsLite: true, ...msg }, '*');
      }
    } catch (_) {}
  }

  /* With the panel already open, a storage change is the only delivery path */
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes[PENDING_KEY]) consumePending();
    if (changes[PENDING_FILE_KEY]) consumePendingFile();
  });

  /* First read, for a freshly loaded panel iframe */
  consumePending();
  consumePendingFile();

  /* Liveness probe: the panel pings, we pong — that's how it knows we're really here */
  window.addEventListener('message', (ev) => {
    const d = ev.data;
    if (!d || d.__dsLite !== true) return;
    if (d.type === 'ping') {
      notifyParent({ type: 'pong', href: location.href });
    }
  });
})();
