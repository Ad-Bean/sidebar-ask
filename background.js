/**
 * Sidebar Ask — background service worker
 *
 * Four jobs only:
 *   1. Keep the context menu in place
 *   2. Write the selected text — or a page / element snapshot — to storage,
 *      then open the sidebar
 *   3. Run the element picker
 *   4. Nothing else: no network requests, no data collection
 */

const MENU_ASK = 'ds-lite-ask';
const MENU_PAGE = 'ds-lite-page';
const MENU_PICK = 'ds-lite-pick';
const MENU_OPEN = 'ds-lite-open';

const PENDING_KEY = 'dsPending';
const PENDING_FILE_KEY = 'dsPendingFile';
const LAST_KEY = 'dsLastText';
const CHAT_URL = 'https://chat.deepseek.com/';

/* Stay well under the storage.local quota (10 MB) so a capture never dies
   silently on a heavy page. */
const MAX_CAPTURE_BYTES = 2 * 1024 * 1024;

/* ==================================================================
   Page serializer — runs inside the inspected page.

   Passed to chrome.scripting.executeScript as `func`, which means Chrome
   serialises this function and re-creates it in the page. It therefore must
   not close over anything from this file.

   Why strip so aggressively: a raw snapshot of a modern page is often several
   MB, almost all of it script bodies and base64 payloads. CSS selectors and
   DOM structure are the parts that matter for debugging ad injection or
   building a userscript, so those stay and the payloads go.
   ================================================================== */
function captureInPage(mode, maxBytes, opts) {
  const enc = new TextEncoder();
  const sizeOf = (s) => enc.encode(s).length;
  const o = opts || {};
  const removed = { scriptInline: 0, scriptBody: 0, dataUri: 0, comment: 0, svg: 0, style: 0 };
  const meta = {
    url: '', title: '', mode,
    selector: o.selector || '',
    level: 0, truncated: false, bytes: 0
  };

  try {
    let root = document.documentElement;

    if (mode === 'picked') {
      if (!o.selector) {
        return { ok: false, reason: 'no selector supplied', text: '', bytes: 0, meta, removed };
      }
      root = document.querySelector(o.selector);
      if (!root) {
        return { ok: false, reason: 'selector no longer matches this page', text: '', bytes: 0, meta, removed };
      }
    } else if (mode === 'element') {
      const sel = window.getSelection();
      let n = null;
      if (sel && sel.rangeCount > 0 && sel.toString().trim()) {
        n = sel.getRangeAt(0).commonAncestorContainer;
      }
      while (n && n.nodeType !== 1) n = n.parentNode;
      if (n && n !== document.documentElement && n !== document.body) root = n;
    }

    const clone = root.cloneNode(true);

    /* --- comments ------------------------------------------------ */
    const walker = document.createTreeWalker(clone, NodeFilter.SHOW_COMMENT);
    const comments = [];
    while (walker.nextNode()) comments.push(walker.currentNode);
    for (const c of comments) { c.remove(); removed.comment++; }

    /* --- scripts: kill inline bodies, keep <script src> as a clue -- */
    for (const el of Array.from(clone.querySelectorAll('script'))) {
      if (el.hasAttribute('src')) {
        el.textContent = '';
        el.setAttribute('data-body', 'omitted');
        removed.scriptBody++;
      } else {
        el.remove();
        removed.scriptInline++;
      }
    }

    /* --- svg: keep the element, drop the drawing payload ---------- */
    for (const el of Array.from(clone.querySelectorAll('svg'))) {
      while (el.firstChild) el.removeChild(el.firstChild);
      el.setAttribute('data-svg', 'omitted');
      removed.svg++;
    }

    /* --- data URIs anywhere in attributes ------------------------- */
    for (const el of Array.from(clone.querySelectorAll('*'))) {
      for (const attr of Array.from(el.attributes)) {
        const v = attr.value;
        if (v.startsWith('data:')) {
          el.setAttribute(attr.name, 'data:[omitted ' + Math.round(v.length / 1024) + 'kb]');
          removed.dataUri++;
        } else if (v.indexOf('url(data:') !== -1) {
          el.setAttribute(attr.name, v.replace(/url\(data:[^)]*\)/g, 'url(data:[omitted])'));
          removed.dataUri++;
        }
      }
    }

    /* --- style: strip payloads and comment noise ------------------ */
    for (const el of Array.from(clone.querySelectorAll('style'))) {
      let css = el.textContent || '';
      const hits = (css.match(/url\(data:/g) || []).length;
      removed.dataUri += hits;
      css = css.replace(/url\(data:[^)]*\)/g, 'url(data:[omitted])');
      css = css.replace(/\/\*[\s\S]*?\*\//g, '');
      css = css.replace(/\s+/g, ' ').trim();
      if (css.length > 24000) css = css.slice(0, 24000) + ' /* truncated */';
      el.textContent = css;
      removed.style++;
    }

    for (const el of Array.from(clone.querySelectorAll('noscript'))) el.remove();
    for (const el of Array.from(clone.querySelectorAll('iframe, canvas'))) {
      while (el.firstChild) el.removeChild(el.firstChild);
    }

    /* --- serialize and normalise layout --------------------------- */
    const serialize = () => {
      let html = clone.outerHTML;
      // collapse, then re-break: dense markup becomes one tag per line
      if (!clone.querySelector('pre, textarea')) html = html.replace(/[ \t]{2,}/g, ' ');
      html = html.replace(/>\s+</g, '><').replace(/></g, '>\n<');
      if (mode === 'document') html = '<!DOCTYPE html>\n' + html;
      return html;
    };

    /* --- escalate removals until it fits -------------------------- */
    const stages = [
      () => {},
      () => { for (const el of Array.from(clone.querySelectorAll('style'))) el.textContent = ''; },
      () => { for (const el of Array.from(clone.querySelectorAll('svg'))) el.remove(); },
      () => { for (const el of Array.from(clone.querySelectorAll('img, picture, video, audio, iframe, canvas, link, source'))) el.remove(); },
      () => {
        for (const el of Array.from(clone.querySelectorAll('*'))) {
          for (const attr of Array.from(el.attributes)) {
            if (!/^(id|class|style|href|src|data-body|data-svg|data-[a-z-]+)$/.test(attr.name)) el.removeAttribute(attr.name);
          }
        }
      }
    ];

    let html = '';
    for (let i = 0; i < stages.length; i++) {
      stages[i]();
      html = serialize();
      meta.level = i;
      if (sizeOf(html) <= maxBytes) break;
    }

    const s = o.summary;
    const header = [
      '<!--',
      '  captured-by : Sidebar Ask',
      '  url         : ' + location.href,
      '  title       : ' + (document.title || ''),
      '  captured-at : ' + new Date().toISOString(),
      '  viewport    : ' + window.innerWidth + 'x' + window.innerHeight,
      '  mode        : ' + mode + (mode === 'picked' ? '  (one element, not the whole page)' : ''),
      '  picked      : ' + (o.selector || '-'),
      s ? '  element     : ' + [
        s.tag + (s.id ? '#' + s.id : '') +
          (s.classes && s.classes.length ? '.' + s.classes.slice(0, 3).join('.') : ''),
        s.rect.w + 'x' + s.rect.h + ' at (' + s.rect.x + ',' + s.rect.y + ')',
        'position:' + s.styles.position,
        'display:' + s.styles.display,
        'z-index:' + s.styles.zIndex
      ].join(' · ') : '  element     : -',
      '  parent path : ' + (s && s.path ? s.path : '-'),
      s && s.text ? '  element text: ' + s.text.replace(/\s+/g, ' ').slice(0, 120) : null,
      '  removed     : inline scripts ' + removed.scriptInline + ', script bodies ' + removed.scriptBody +
        ', data URIs ' + removed.dataUri + ', comments ' + removed.comment + ', svg ' + removed.svg +
        ', style blocks ' + removed.style,
      '  note        : scripts are stripped; <script src> kept as a breadcrumb',
      '-->'
    ].filter(Boolean).join('\n');

    let text = header + '\n' + html;
    meta.bytes = sizeOf(text);

    if (meta.bytes > maxBytes) {
      meta.truncated = true;
      let lo = 0;
      let hi = text.length;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (sizeOf(text.slice(0, mid)) <= maxBytes - 80) lo = mid;
        else hi = mid - 1;
      }
      text = text.slice(0, lo) + '\n<!-- [truncated: original ' + meta.bytes + ' bytes] -->';
    }

    meta.url = location.href;
    meta.title = document.title || '';
    return { ok: true, text, bytes: sizeOf(text), meta, removed };
  } catch (e) {
    return { ok: false, reason: String(e && e.message ? e.message : e), text: '', bytes: 0, meta, removed };
  }
}

/* ==================================================================
   Element picker — also injected, also self-contained.

   The result travels back through sendMessage rather than executeScript's
   return value: whether that value awaits a promise is not worth betting on,
   and the user may take a while to click. The delivery target rides along,
   because the worker can be evicted while the picker waits.

   Selector generation is inlined on purpose — a serialised function cannot
   reach a helper defined next to it in this file.
   ================================================================== */
function pickElementInPage(hint, target) {
  return new Promise((resolve) => {
    if (window.__dsPickerActive) {
      resolve({ ok: false, reason: 'already active' });
      return;
    }
    window.__dsPickerActive = true;

    const Z = '2147483647';
    const set = (el, decl) => {
      for (const k in decl) el.style.setProperty(k, decl[k], 'important');
    };

    const box = document.createElement('div');
    box.setAttribute('data-ds-picker', 'box');
    set(box, {
      position: 'fixed', left: '0', top: '0', width: '0', height: '0',
      display: 'none', 'pointer-events': 'none', 'z-index': Z,
      border: '2px solid #4d9fff', background: 'rgba(77,159,255,0.16)',
      'border-radius': '2px', 'box-sizing': 'border-box'
    });

    const bar = document.createElement('div');
    bar.setAttribute('data-ds-picker', 'bar');
    set(bar, {
      position: 'fixed', left: '0', right: '0', bottom: '0', 'z-index': Z,
      padding: '9px 14px', background: 'rgba(17,17,19,0.95)', color: '#e8eaed',
      font: '13px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif',
      'text-align': 'center', 'white-space': 'nowrap',
      overflow: 'hidden', 'text-overflow': 'ellipsis', 'pointer-events': 'none'
    });
    const barText = document.createElement('span');
    bar.appendChild(barText);

    /* ---- selector generation (inlined; see note above) ---------- */
    const esc = (s) => (window.CSS && window.CSS.escape
      ? window.CSS.escape(s)
      : String(s).replace(/[^\w-]/g, '\\$&'));

    const stable = (c) => {
      if (!c || c.length < 2 || c.length > 32) return false;
      if (/^[0-9]/.test(c)) return false;
      if (/^(css|sc|jsx|emotion|svelte|styled|tw)-[a-z0-9]{3,}$/i.test(c)) return false;
      if (/^[a-f0-9]{8,}$/i.test(c)) return false;
      if (/^[A-Za-z]+_[A-Za-z0-9]{5,}$/.test(c) && /\d/.test(c)) return false;
      return true;
    };

    const uniq = (sel) => {
      try { return document.querySelectorAll(sel).length === 1; } catch (_) { return false; }
    };

    /* Candidate forms for one element, cheapest first. Trying several matters:
       two siblings sharing a class would otherwise force the whole chain to
       crawl upward and end as "body > div:nth-child(5)". */
    const variants = (node) => {
      const tag = node.tagName.toLowerCase();
      const cls = Array.from(node.classList || []).filter(stable).slice(0, 2);
      const parent = node.parentElement;
      let nth = '';
      if (parent) {
        const sibs = Array.from(parent.children).filter((c) => c.tagName === node.tagName);
        if (sibs.length > 1) nth = ':nth-of-type(' + (sibs.indexOf(node) + 1) + ')';
      }
      const dot = cls.length ? '.' + cls.map(esc).join('.') : '';
      const out = [];
      if (dot) out.push(tag + dot);
      if (dot && nth) out.push(tag + dot + nth);
      if (nth) out.push(tag + nth);
      if (!out.length) out.push(tag);
      return out;
    };

    const buildSelector = (el) => {
      if (el.id && uniq('#' + esc(el.id))) return '#' + esc(el.id);

      const parts = [];
      let node = el;
      let guard = 0;
      while (node && node.nodeType === 1 && guard < 8) {
        guard++;
        const tag = node.tagName.toLowerCase();
        if (tag === 'body' || tag === 'html') break;

        if (node.id && uniq('#' + esc(node.id))) {
          const withId = ['#' + esc(node.id), ...parts].join(' > ');
          if (uniq(withId)) return withId;
          parts.unshift('#' + esc(node.id));
          break;
        }

        const forms = variants(node);
        let hit = null;
        for (const v of forms) {
          const cand = [v, ...parts].join(' > ');
          if (uniq(cand)) { hit = cand; break; }
        }
        if (hit) return hit;

        parts.unshift(forms[0]);
        node = node.parentElement;
      }

      const short = parts.join(' > ');
      if (uniq(short)) return short;

      // Last resort: an absolute path that cannot collide.
      const chain = [];
      let n2 = el;
      while (n2 && n2.nodeType === 1 && n2 !== document.body) {
        const parent = n2.parentElement;
        const idx = parent ? Array.from(parent.children).indexOf(n2) + 1 : 1;
        chain.unshift(n2.tagName.toLowerCase() + ':nth-child(' + idx + ')');
        n2 = parent;
      }
      return chain.length ? 'body > ' + chain.join(' > ') : 'body';
    };

    const summarize = (el) => {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      const chain = [];
      let n = el.parentElement;
      while (n && n !== document.documentElement && chain.length < 5) {
        let s = n.tagName.toLowerCase();
        if (n.id) s += '#' + n.id;
        else if (n.classList && n.classList.length) s += '.' + Array.from(n.classList)[0];
        chain.unshift(s);
        n = n.parentElement;
      }
      return {
        tag: el.tagName.toLowerCase(),
        id: el.id || '',
        classes: Array.from(el.classList || []).slice(0, 8),
        rect: {
          w: Math.round(r.width), h: Math.round(r.height),
          x: Math.round(r.left), y: Math.round(r.top)
        },
        text: (el.textContent || '').trim().slice(0, 120),
        styles: {
          position: cs.position, display: cs.display, zIndex: cs.zIndex,
          overflow: cs.overflow, opacity: cs.opacity, visibility: cs.visibility
        },
        path: chain.join(' > ')
      };
    };

    /* ---- interaction -------------------------------------------- */
    let done = false;

    const label = (el) => {
      let s = el.tagName.toLowerCase();
      if (el.id) s += '#' + el.id;
      else if (el.classList && el.classList.length) {
        s += '.' + Array.from(el.classList).slice(0, 2).join('.');
      }
      const r = el.getBoundingClientRect();
      return s + '  ' + Math.round(r.width) + '×' + Math.round(r.height);
    };

    const paint = (el) => {
      const r = el.getBoundingClientRect();
      set(box, {
        display: 'block',
        left: r.left + 'px', top: r.top + 'px',
        width: r.width + 'px', height: r.height + 'px'
      });
      barText.textContent = hint + '     ' + label(el);
    };

    const cleanup = () => {
      document.removeEventListener('mousemove', onMove, true);
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('keydown', onKey, true);
      if (box.parentNode) box.parentNode.removeChild(box);
      if (bar.parentNode) bar.parentNode.removeChild(bar);
      document.documentElement.style.removeProperty('cursor');
      window.__dsPickerActive = false;
    };

    const finish = (el) => {
      if (done) return;
      done = true;
      cleanup();

      if (!el) {
        resolve({ ok: false, reason: 'cancelled' });
        return;
      }

      const selector = buildSelector(el);
      const summary = summarize(el);

      try {
        chrome.runtime.sendMessage({ __dsPick: true, ok: true, selector, summary, target });
      } catch (_) { /* worker asleep; the message itself wakes it */ }

      resolve({ ok: true, selector, summary });
    };

    const onMove = (e) => {
      const el = document.elementFromPoint(e.clientX, e.clientY);
      if (!el || el.closest('[data-ds-picker]')) return;
      paint(el);
    };

    const onClick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.stopImmediatePropagation) e.stopImmediatePropagation();
      const el = document.elementFromPoint(e.clientX, e.clientY);
      if (!el || el.closest('[data-ds-picker]')) return;
      finish(el);
    };

    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      finish(null);
    };

    document.addEventListener('mousemove', onMove, true);
    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKey, true);
    document.documentElement.style.setProperty('cursor', 'crosshair', 'important');

    barText.textContent = hint;
    const host = document.body || document.documentElement;
    host.appendChild(box);
    host.appendChild(bar);
  });
}

/* ---------- install / startup ---------- */

function ensureUi() {
  const t = (key, fallback) => chrome.i18n.getMessage(key) || fallback;

  // Remove then recreate, so a reinstall never leaves duplicate menu ids behind
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_ASK,
      // %s is substituted with the selection, same as the built-in menu items
      title: t('menuAsk', 'Ask DeepSeek about “%s”'),
      contexts: ['selection']
    });
    chrome.contextMenus.create({
      id: MENU_PAGE,
      title: t('menuPage', 'Send page HTML to DeepSeek'),
      contexts: ['page']
    });
    chrome.contextMenus.create({
      id: MENU_PICK,
      title: t('menuPick', 'Pick element to send'),
      contexts: ['page']
    });
    chrome.contextMenus.create({
      id: MENU_OPEN,
      title: t('menuOpen', 'Open sidebar'),
      contexts: ['page']
    });
  });

  // Toolbar icon click toggles the sidebar
  if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
    chrome.sidePanel
      .setPanelBehavior({ openPanelOnActionClick: true })
      .catch((err) => console.warn('[sidebar-ask] setPanelBehavior:', err));
  }
}

chrome.runtime.onInstalled.addListener(ensureUi);
chrome.runtime.onStartup.addListener(ensureUi);
ensureUi();

/* ---------- menu click ---------- */

chrome.contextMenus.onClicked.addListener((info, tab) => {
  const id = info.menuItemId;

  if (id === MENU_ASK) {
    const text = (info.selectionText || '').trim();
    if (text) {
      const now = Date.now();
      // Persist first, then open: the content script may read it the moment
      // the iframe finishes loading.
      // Deliberately not awaited — the user gesture has to stay available
      // for sidePanel.open() below.
      //
      // target: 'iframe' keeps a same-origin tab or a standalone window from
      // stealing an entry that belongs to the sidebar.
      chrome.storage.local
        .set({
          [PENDING_KEY]: { text, ts: now, nonce: now, target: 'iframe' },
          [LAST_KEY]: { text, ts: now }
        })
        .catch((err) => console.warn('[sidebar-ask] storage.set:', err));
    }
    openPanel(tab);
    return;
  }

  if (id === MENU_PAGE) {
    // The gesture must be spent synchronously, so the panel opens now and the
    // capture runs alongside. They meet in captureAndStore().
    const panelMode = openPanel(tab);
    captureAndStore(tab, 'document', panelMode);
    return;
  }

  if (id === MENU_PICK) {
    // Same constraint: open first, inject second. The picker keeps running in
    // the page long after this worker has done its part.
    const panelMode = openPanel(tab);
    startPicker(tab, panelMode);
    return;
  }

  if (id === MENU_OPEN) {
    openPanel(tab);
  }
});

/* ---------- capture + hand-off ---------- */

async function doCapture(tab, mode, opts) {
  try {
    if (!tab || tab.id == null) throw new Error('no tab id');
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: captureInPage,
      args: [mode, MAX_CAPTURE_BYTES, opts || null]
    });
    const out = results && results[0] && results[0].result;
    if (!out || !out.ok) throw new Error((out && out.reason) || 'capture returned nothing');
    return {
      ok: true,
      text: out.text,
      bytes: out.bytes,
      meta: out.meta,
      name: fileNameFor(out.meta)
    };
  } catch (err) {
    return { ok: false, reason: String((err && err.message) || err) };
  }
}

/**
 * @param {object} tab
 * @param {'document'|'element'|'picked'} mode
 * @param {Promise<'iframe'|'window'>} panelMode resolves once the panel is up
 * @param {object} [opts] selector + summary, used by 'picked'
 */
async function captureAndStore(tab, mode, panelMode, opts) {
  const [target, captured] = await Promise.all([
    Promise.resolve(panelMode).catch(() => 'iframe'),
    doCapture(tab, mode, opts)
  ]);
  await store(captured, target);
}

async function store(captured, target) {
  const now = Date.now();
  const entry = captured.ok
    ? {
        name: captured.name,
        mime: 'text/html',
        text: captured.text,
        bytes: captured.bytes,
        meta: captured.meta,
        ts: now,
        nonce: now,
        target
      }
    : { error: true, reason: captured.reason, ts: now, nonce: now, target };

  await persist(entry);
}

async function persist(entry) {
  try {
    await chrome.storage.local.set({ [PENDING_FILE_KEY]: entry });
    return;
  } catch (err) {
    // Quota is the realistic failure here: retry once with a smaller payload
    // rather than dropping the capture on the floor.
    if (entry.text && entry.text.length > 400000) {
      const smaller = {
        ...entry,
        text: entry.text.slice(0, 400000) + '\n<!-- [truncated for storage] -->',
        truncated: true
      };
      try {
        await chrome.storage.local.set({ [PENDING_FILE_KEY]: smaller });
        return;
      } catch (_) { /* fall through to the error entry */ }
    }
    await chrome.storage.local
      .set({
        [PENDING_FILE_KEY]: {
          error: true,
          reason: 'storage: ' + String((err && err.message) || err),
          ts: entry.ts,
          nonce: entry.nonce,
          target: entry.target
        }
      })
      .catch(() => {});
  }
}

/** The site only accepts names whose extension is on its own whitelist. */
function fileNameFor(meta) {
  let host = 'page';
  try {
    host = new URL(meta.url).hostname.replace(/[^a-zA-Z0-9.-]/g, '') || 'page';
  } catch (_) { /* about:blank and friends */ }
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  const kind = meta.mode === 'document' ? 'page' : 'element';
  return `${host}-${kind}-${stamp}.html`;
}

/* ---------- element picker ---------- */

async function startPicker(tab, panelMode) {
  const target = await Promise.resolve(panelMode).catch(() => 'iframe');

  let hint = 'Click an element · Esc to cancel';
  try {
    hint = chrome.i18n.getMessage('pickerHint') || hint;
  } catch (_) { /* not fatal */ }

  try {
    if (!tab || tab.id == null) throw new Error('no tab id');
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: pickElementInPage,
      args: [hint, target]
    });
  } catch (err) {
    // Could not even start (edge:// page, restricted site, lost host access)
    await store({ ok: false, reason: String((err && err.message) || err) }, target);
  }
}

/* The picker reports back here rather than through executeScript's return
   value: the worker may be evicted while the user is still choosing. */
chrome.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || msg.__dsPick !== true) return;
  if (!msg.ok) return;                        // cancelled — say nothing

  const tab = sender && sender.tab;
  if (!msg.selector || !tab) return;

  const target = msg.target === 'window' ? 'window' : 'iframe';
  captureAndStore(tab, 'picked', Promise.resolve(target), {
    selector: msg.selector,
    summary: msg.summary
  });
});

/* ---------- opening the panel ---------- */

/** @returns {Promise<'iframe'|'window'>} which surface the work was sent to */
async function openPanel(tab) {
  const windowId =
    tab && tab.windowId != null ? tab.windowId : chrome.windows.WINDOW_ID_CURRENT;

  try {
    if (!chrome.sidePanel || !chrome.sidePanel.open) {
      throw new Error('sidePanel API unavailable');
    }
    await chrome.sidePanel.open({ windowId });
    return 'iframe';
  } catch (err) {
    // Never fail silently: fall back to a docked standalone window,
    // which behaves the same from the user's point of view.
    console.warn('[sidebar-ask] sidePanel.open failed, using a window:', err);
    await openStandaloneWindow(windowId);
    return 'window';
  }
}

async function openStandaloneWindow(windowId) {
  try {
    // The pending text was addressed to an iframe; a window is a top-level
    // document, so the delivery target has to be rewritten.
    const got = await chrome.storage.local.get(PENDING_KEY);
    const p = got && got[PENDING_KEY];
    if (p) {
      await chrome.storage.local.set({
        [PENDING_KEY]: { ...p, target: 'window', ts: Date.now() }
      });
    }

    let bounds = { left: 0, top: 0, width: 1440, height: 900 };
    try {
      const win = await chrome.windows.get(windowId);
      if (win) {
        bounds = {
          left: win.left || 0,
          top: win.top || 0,
          width: win.width || 1440,
          height: win.height || 900
        };
      }
    } catch (_) { /* fall back to the defaults above */ }

    const width = 480;
    await chrome.windows.create({
      url: CHAT_URL,
      type: 'popup',
      width,
      height: Math.max(600, bounds.height - 40),
      left: Math.max(0, bounds.left + bounds.width - width),
      top: Math.max(0, bounds.top),
      focused: true
    });
  } catch (err) {
    console.warn('[sidebar-ask] standalone window failed too:', err);
  }
}
