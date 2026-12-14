/**
 * Sidebar Ask — background service worker
 *
 * Three jobs only:
 *   1. Keep the context menu in place
 *   2. Write the selected text — or a snapshot of the page's HTML — to storage,
 *      then open the sidebar
 *   3. Nothing else: no network requests, no data collection
 */

const MENU_ASK = 'ds-lite-ask';
const MENU_OPEN = 'ds-lite-open';
const MENU_HTML_PARENT = 'ds-lite-html';
const MENU_HTML_PAGE = 'ds-lite-html-page';
const MENU_HTML_SEL = 'ds-lite-html-sel';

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
function captureInPage(mode, maxBytes) {
  const enc = new TextEncoder();
  const sizeOf = (s) => enc.encode(s).length;
  const removed = { scriptInline: 0, scriptBody: 0, dataUri: 0, comment: 0, svg: 0, style: 0 };
  const meta = { url: '', title: '', mode, level: 0, truncated: false, bytes: 0 };

  try {
    let root = document.documentElement;
    if (mode === 'element') {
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
      if (mode !== 'element') html = '<!DOCTYPE html>\n' + html;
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

    const header = [
      '<!--',
      '  captured-by : Sidebar Ask',
      '  url         : ' + location.href,
      '  title       : ' + (document.title || ''),
      '  captured-at : ' + new Date().toISOString(),
      '  viewport    : ' + window.innerWidth + 'x' + window.innerHeight,
      '  mode        : ' + mode,
      '  removed     : inline scripts ' + removed.scriptInline + ', script bodies ' + removed.scriptBody +
        ', data URIs ' + removed.dataUri + ', comments ' + removed.comment + ', svg ' + removed.svg +
        ', style blocks ' + removed.style,
      '  note        : scripts are stripped; <script src> kept as a breadcrumb',
      '-->'
    ].join('\n');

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
      id: MENU_OPEN,
      title: t('menuOpen', 'Open sidebar'),
      contexts: ['page']
    });

    // Nested, so the main menu does not grow two more top-level entries
    chrome.contextMenus.create({
      id: MENU_HTML_PARENT,
      title: t('menuHtmlParent', 'Send HTML to DeepSeek'),
      contexts: ['page', 'selection']
    });
    chrome.contextMenus.create({
      id: MENU_HTML_PAGE,
      parentId: MENU_HTML_PARENT,
      title: t('menuHtmlPage', 'Whole page'),
      contexts: ['page', 'selection']
    });
    chrome.contextMenus.create({
      id: MENU_HTML_SEL,
      parentId: MENU_HTML_PARENT,
      title: t('menuHtmlSel', 'Selected element'),
      contexts: ['selection']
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

  if (id === MENU_HTML_PAGE || id === MENU_HTML_SEL) {
    const mode = id === MENU_HTML_SEL ? 'element' : 'document';
    // The gesture must be spent synchronously, so the panel opens now and the
    // capture runs alongside. They meet in captureAndStore().
    const panelMode = openPanel(tab);
    captureAndStore(tab, mode, panelMode);
    return;
  }

  if (id === MENU_OPEN) {
    openPanel(tab);
  }
});

/* ---------- capture + hand-off ---------- */

async function doCapture(tab, mode) {
  try {
    if (!tab || tab.id == null) throw new Error('no tab id');
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: captureInPage,
      args: [mode, MAX_CAPTURE_BYTES]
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
 * @param {'document'|'element'} mode
 * @param {Promise<'iframe'|'window'>} panelMode resolves once the panel is up
 */
async function captureAndStore(tab, mode, panelMode) {
  const [target, captured] = await Promise.all([
    Promise.resolve(panelMode).catch(() => 'iframe'),
    doCapture(tab, mode)
  ]);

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
  const kind = meta.mode === 'element' ? 'element' : 'page';
  return `${host}-${kind}-${stamp}.html`;
}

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
