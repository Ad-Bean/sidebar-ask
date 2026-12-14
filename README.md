# Sidebar Ask

<p align="center">
  <img src="icons/icon128.png" width="96" alt="Sidebar Ask icon">
</p>

<p align="center">
  A tiny sidebar for DeepSeek. Select text on any page, right-click, and it drops straight into the input box — press Enter to send.
  <br>
  <sub><a href="README.zh-CN.md">中文说明</a></sub>
</p>

---

## Install

Requires Edge / Chrome **116+**.

1. Download `sidebar-ask-v*.zip` from [Releases](../../releases) and unzip it.
2. Open `edge://extensions/` (Chrome: `chrome://extensions/`).
3. Turn on **Developer mode**.
4. Click **Load unpacked** and pick the unzipped folder — the one that contains `manifest.json`.
5. Pin the icon to the toolbar.

You may need to sign in once inside the sidebar — see [Notes](#notes).

## Usage

| Action | Result |
|---|---|
| Click the toolbar icon | Toggle the sidebar |
| Select text → right-click → **Ask DeepSeek about “…”** | Text is written into the input box, focused, caret at the end |
| The input box already has a draft | Appended, not overwritten |
| Right-click → **Send page HTML to DeepSeek** | The page's cleaned-up markup is attached as a `.html` file |
| Right-click → **Pick element to send** → click anything on the page | That element's markup, its CSS selector, size and key styles are attached |
| Right-click → **Open sidebar** | Opens only, carries nothing |

All four are plain top-level menu items — no submenus.

It never sends for you. Sending spends quota and can't be undone — press Enter yourself.

The HTML capture is for working out why a page behaves the way it does: which
script injects an ad, which selector hides a block, what a component's markup
looks like before writing a userscript. Both the text and the file land in the
composer; you decide whether to send.

**Picking an element** is how you point at one thing instead of the whole page.
Hover to outline, click to capture, `Esc` to cancel. The file keeps the element's
markup plus a short header: the selector, its size and position, and the styles
that usually explain why a block behaves oddly (`position`, `display`, `z-index`,
`overflow`). That header is what lets the answer talk about *this* box rather
than the page in general.

## Notes

- **Sign in once.** Browsers partition storage for third-party sites embedded in extension pages, so a login from a normal tab may not carry over.
- **Response headers are stripped for embedding.** `chat.deepseek.com` sends `frame-ancestors 'none'`, so `rules.json` removes `X-Frame-Options` and CSP from its sub-frame responses. The rule is scoped to this extension's own ID, so other pages framing DeepSeek are unaffected.
- **HTML captures are cleaned, not raw.** Inline script bodies, `data:` payloads, comments and SVG geometry are stripped; `<script src>` is kept as a breadcrumb, and the file is capped at 2 MB (heavy pages are trimmed in stages first).
- **The picker cannot reach inside iframes.** Only the top-level document is selectable — a cross-origin frame would need a separate injection, and most ad iframes are exactly that.
- **Text waits up to 2 minutes** while signed out — the sign-in page has no input box. It lands in the box once you're through.
- **No styling is injected** into the site, beyond the picker's own outline while it is active.
- **If the site refuses to embed,** the panel offers a separate window, where it loads as a top-level page.

## Privacy

No data collected, no analytics, no network requests of its own. See [PRIVACY.md](PRIVACY.md).

## Development

```bash
python tools/validate.py  # manifest, locales, key usage, JS syntax
python tools/package.py   # builds dist/sidebar-ask-v<version>.zip
```

Reload the extension from the extensions page to pick up changes.

> **Don't remove the `key` field from `manifest.json`.** It pins the extension ID
> (`mmcfeeiniomkadholndcenjijnjejcej`) so the ID no longer depends on where the
> folder sits — needed when installing on several machines, and it lets the store
> build keep the same ID later. The rule in `rules.json` is scoped to that exact
> ID, so changing the key breaks embedding.


## License

[MIT](LICENSE)

---

Not affiliated with DeepSeek. “DeepSeek” is a trademark of its owner, used here only to describe what this tool works with.
