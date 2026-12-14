# Privacy

Last updated: 2026-12-14

## Short version

This extension collects nothing, stores nothing of yours beyond a short-lived hand-off, and sends nothing to any server. There is no backend, no analytics, no telemetry.

## Details

**The extension makes no network requests of its own.** The only network activity is `chat.deepseek.com` loading its own resources and submitting your messages while you use the sidebar — exactly what happens when you visit the site in a normal tab. The extension does not intercept, record, or forward any of it.

**What it reads, and when.**

- By default the content script runs only on `chat.deepseek.com`, where it writes the text you selected into that page's input box.
- If — and only if — you pick **Send page HTML to DeepSeek** from the context menu, the extension reads the current tab's DOM once, cleans it, and attaches the result to the composer as a `.html` file.
- If you pick **Pick element to send**, the extension outlines elements as you hover and waits for your click. On click it records that one element's markup, a CSS selector for it, its size and position, and a few computed styles (`position`, `display`, `z-index`, `overflow`, `opacity`, `visibility`). Pressing `Esc` records nothing.
- All of that stays on your machine. It is never uploaded anywhere by the extension; it reaches DeepSeek only if you press Enter yourself.

**What is stored locally.** Two entries in the browser's extension storage: the pending text (`dsPending`) and the pending HTML capture (`dsPendingFile`). Each is deleted as soon as it has been handed to the page, and both expire after 2 minutes regardless. Nothing else is stored.

**Permissions.**

| Permission | Why |
|---|---|
| `sidePanel` | Display the sidebar |
| `contextMenus` | Provide the “Ask DeepSeek about …”, “Send page HTML” and “Pick element” menu items |
| `storage` | Pass the selected text or HTML capture from the context menu to the sidebar |
| `declarativeNetRequestWithHostAccess` | Remove `X-Frame-Options` / `Content-Security-Policy` from `chat.deepseek.com` sub-frame responses, without which the site refuses to be embedded. Scoped to this extension's own ID |
| `scripting` | Read the current tab's markup, or run the element picker, when — and only when — you pick one of those menu items |
| `activeTab` | Grants access to that single tab at the moment you click the menu. The extension has no standing access to any site — no `<all_urls>` |
| `host_permissions: chat.deepseek.com` | Restrict script injection and header modification to that one site |

**What it does not do.** No browsing history, no background reading of other sites, no analytics scripts, no ads, no affiliate links, no third-party data sharing.

## Contact

Open an issue in this repository.
