# Mica Cookie Sync Chrome extension

This extension is shipped inside Mica Code's Browser Control plugin. It shares your Chrome login state with the Mica controlled browser (`persist:mica-browser`): cookies both ways, site storage (localStorage / sessionStorage) from Chrome into Mica. No full disk access, no keychain prompts.

## Install

1. In Mica, open Settings → Plugins → Browser Control and press **安装 Chrome 扩展**. The action materializes this directory, copies its path to the clipboard, reveals it in Finder and opens `chrome://extensions` in Chrome. (`$MICA_HOME/plugin-data/browser-control/extension/`.)
2. In `chrome://extensions`, enable **Developer mode**, press **Load unpacked**, then paste the copied path into the folder picker (⌘⇧G) and select it.
3. That's it. There is nothing to configure: no token, no server address, no options page. Click the toolbar icon to see the connection state, the running version and **立即同步** / **重新连接**.

Permissions: `cookies`, `storage`, `alarms`, `scripting`, `tabs`, and host permission for all sites. `scripting` and `tabs` exist solely to read the current tab's `localStorage` / `sessionStorage`; the extension never injects anything else and never edits page content. If Chrome's **Site access** is set to "on click" or restricted to a list, cookies and storage of the excluded sites cannot be read — check that first when a site does not carry over.

Mica must be running: the extension talks to a local service on `127.0.0.1:19387`. If Chrome already lists an older copy of this extension (loaded from a path Mica used to write), remove that entry before loading the new directory.

**立即同步** runs one full comparison immediately instead of waiting for the one-minute reconnect alarm: it reconciles cookies and pushes the storage of every open site, reporting how many cookies were compared / written to Chrome / written to Mica / skipped as conflicts / failed, and how many sites' storage was mirrored.

The popup only calls `GET /health`, so it can tell apart a stopped service, a service that is running while the event stream is not connected, and a service on disk that is newer than the running code. It never reads browser cookies or storage itself; the popup only shows state.

## Sync model

### Cookies

The extension sends Chrome cookie changes with `POST /events` and reads Mica changes from `GET /events` (SSE); the startup comparison uses `GET /snapshot`. All three are plain requests to `127.0.0.1:19387` — the service authenticates by binding loopback, checking the `Host` header and rejecting every non-extension `Origin`, not by a shared secret. Only install the extension from a source you trust.

When connecting or reconnecting, the extension compares both sides with its last synced fingerprints. With no prior fingerprint, a cookie that exists only on one side is copied to the other. If both sides have different values with no history, neither side is overwritten. If both changed while offline, neither side is overwritten; otherwise the side that changed wins. Partitioned (CHIPS) cookies are deliberately not synchronized.

### Site storage

Login state often lives in a token kept in `localStorage`, which cookies cannot carry. The extension dumps `localStorage` and `sessionStorage` of an open tab and posts it to `POST /storage` with the tab's origin:

- triggered on connect, when a tab finishes loading, on the one-minute alarm (active tab of each window only), and on **立即同步** (all open origins);
- one origin at a time (scheme + host + port), first matching Chrome tab wins; the Mica service writes it into every Mica tab on that origin, only for keys whose value differs, then reloads that tab once so the app boots with the new token;
- one-way by design: Chrome → Mica. Mica's state is never written back to Chrome;
- 256 KiB / 4000 keys per origin. Snapshots live in the service's memory only — never on disk, never in logs;
- IndexedDB, CacheStorage and service workers are not mirrored: they have no stable string view to copy.

## Self-update

`version.json` carries this build's `version` and a content `fingerprint` (both written by `scripts/generate-cookie-sync-extension-sources.mjs`). Mica refreshes the extension directory whenever its embedded copy changes and reports the same fingerprint plus the last write time over `GET /health`. Every reconnect alarm the service worker compares the two: on a mismatch it calls `chrome.runtime.reload()` so the new code loads without the user reloading the extension by hand. Repeated mismatches for the same fingerprint back off exponentially, up to once a day; a service that reports no `extension` field is ignored.

The popup shows `扩展 v<version> · 上次更新 <time>`, switches that line to "on disk is vX" plus a **立即重载** button when the fingerprints differ.

`icons/` is rendered from `apps/desktop/resources/icon.svg` (the single brand asset); regenerate the PNGs rather than hand-editing them. `scripts/generate-cookie-sync-extension-sources.mjs` embeds the PNGs as base64 in `extensionSources.ts` because they cannot live in the JSON string map.

Requires Chrome 110 or newer. Each 20-second SSE heartbeat makes a cheap storage call to reset the worker's idle timer; it does not read browser cookies. A one-minute alarm retries after suspension or while Mica was offline; only reconnection reads a full cookie snapshot to repair missed changes. This is not an always-on connection guarantee. Only the default Chrome cookie store is supported.
