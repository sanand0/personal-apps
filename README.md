# AI Chat Viewer

A private, offline-first PWA for reading and listening to my ChatGPT and Claude conversations, which [`claudecli backup` / `chatcli backup`](../scripts/README.md) save as Markdown in `~/Documents/{chatgpt,claude}/`.

**URL:** <https://plutonium.tail87dc61.ts.net:8443/> (tailnet only). It's a separate origin from Tailrun (`:443`).

Why: the ChatGPT and Claude apps lose my place when I switch between chats, and their read-aloud truncates long replies. This keeps a reading position per chat, resumes across devices and works offline. It also renders a plain article for Edge Read Aloud.

## How it works

```text
graphene (primary)                            plutonium (canonical origin)               phone / laptop
~/Documents/{chatgpt,claude}/*.md             ~/Documents/... (hourly copy of graphene)
  │ acv.py index  (systemd path unit: inotify)  │
  ▼                                             ▼
~/.local/share/ai-chat-viewer/www/          acv.py serve (127.0.0.1:8768, S4U task)     PWA (service worker shell)
  index.json, c/<id>.md (hardlinks)   ──►     merges indexes, proxies chats,     ◄──   IndexedDB: index, chats,
  tailscale serve :8443 (static)              Graphene first, local fallback         reading state, raw Markdown
                                              SQLite reading-state sync         ◄──   tailscale serve :8443
```

- **IDs are host-independent**: the provider's conversation UUID from the `Link:` / `source:` header, else `h-` + a hash of `source/filename`.
- **Graphene** exposes only an ID-named mirror of the `.md` files plus `index.json`. It never exposes `~/Documents` itself. Tailscale Serve serves it directly, with no extra process. Nothing polls. `ai-chat-viewer-index.path` (inotify) re-indexes whenever a file in `~/Documents/{chatgpt,claude}` is written, renamed or deleted, so `chatcli backup`, `claudecli backup` and manual exports all trigger it without code changes. `--settle` re-scans every 3 s until a backup stops writing. An hourly timer is only a backstop. Each run takes about 0.15 s and rewrites `index.json` atomically, only if it changed.
- **Plutonium** does no idle work. When a reader asks for the index, it re-checks Graphene's `index.json` (at most every 15 s; a cheap 304 when unchanged) and re-stats its own copy in the background every 5 min, or every 30 s while Graphene is down.
- **Plutonium** serves the app and routes `/api/c/<id>` to Graphene when Graphene has the newest copy. It falls back to its own files after a 2.5 s timeout, on a 404, or for 30 s after a failure. It tells the client which host answered (`X-Chat-Host`), the copy's `X-Chat-Mtime`, and whether it's an older replica (`X-Chat-Stale`).
- **The client** shows cached content immediately and checks for updates in the background. It never replaces a newer cached copy with an older replica. Index updates are deltas (`?since=`), and chats are revalidated with ETags.
- **Machine config** lives outside the code in `~/.config/ai-chat-viewer/config.json`, installed from `deploy/config.<host>.json`.

## Features

- Library search: type words or fragments you remember from a title, in any order (`"quoted phrase"` keeps words together). Matches are listed in the chosen sort, *Updated* by default. *Relevance* switches to VS Code-style fuzzy ranking (initials, typos), which is also the fallback when no title contains every word. Filter chips (all, starred, unread, highlights, source) each show their count; the status footer's *⬇ N offline* toggles a filter for chats cached on this device. Rows show unread counts and read progress; a row's tint is its source (ChatGPT green, Claude clay). On desktop, the ⋮ (and an unstarred chat's ☆) appear when you point at a row, so titles get the width; a starred chat always shows its ★. Search, sort and filter are in the URL, so library views can be bookmarked or shared.
- Library actions: swipe a chat right to mark it read or left to mark it unread. The *Unread* filter offers *Mark all read* (with Undo; a search narrows it) and *Read as feed*. Use the chat’s ⋮ button for starring, read status, opening the original chat, copying a link, or listening. Menus are grouped (chat, View, Listen, Copy).
- Reader: Kindle-style serif column. Every message shows its length, reading time and "% hidden". Messages clamp to N lines; tap the body, rail or header to expand or collapse. Tool and thinking `<details>` stay collapsed and load lazily.
- Modes: **Scan**, **Read**, **Prompts**, plus **Results only** (`x`), which hides tool calls, thinking, interim commentary and intermediate agent messages.
- Position is stored as message + paragraph + offset (with a text snippet). It survives reloads, resizes, font changes, file changes and cache expiry, and syncs across devices.
- New messages never move the page. A "N new messages" pill and NEW tags appear instead.
- Prompt navigator (tap the title), previous/next prompt, Back to where I was, a sticky current prompt and time left.
- Switching: the dock's **Recent** button (`e`) lists the last 12 chats, most recent first, with unread counts and progress. The chat you just left is always on top, so flipping between two takes two taps. It's a sheet rather than tabs, because a list you read before tapping can reorder freely; a strip you tap by position can't. Also `Ctrl+P`, `Ctrl+Tab` (hold to go further back), `*` to toggle the Starred filter, `p`/`j` and `n`/`k` for the previous/next prompt (`P`/`J`, `N`/`K` for the previous/next chat in the list), `u`/`r` to mark unread/read, `?` for help.
- Listen (`/chats/listen.html`): the headphones open a speech-friendly article from where you are. Back returns to the same paragraph. A message's ⋮ menu offers *Listen to this*. The **unread feed** across chats (`#/feed`) has *Listen to all*.
- Highlights (CSS Custom Highlight API, so the DOM is untouched; listed and exported as Markdown at `#/highlights`), deep links (`#/c/<id>?m=12`), and copy message or prompt + reply as Markdown. For plain text, *Select text* and copy.
- Offline: the app shell is in the service worker. The index and reading state are kept forever; chats are kept 7 days after last access unless starred. Star a chat (the ☆ on each row, or the ⋮ menu) to keep it offline on every device: stars sync like reading state. The *Starred* filter lists them in your own order: drag a row to rearrange (touch: press and hold, then drag; keyboard: focus it and press Alt+↑/↓). The order is the star value itself, so a move rewrites only that chat and reorders on two devices merge. Recent and updated chats are prefetched.
- Sync: local first, debounced, retried with backoff and on reconnect. Merges per chat and field by the time of the actual user edit.

## Operate

```bash
just test         # Python + JS unit tests, Python/JS parser parity on all real files
just deploy       # test → graphene (timer + serve) → plutonium (ssh) → smoke test
just plutonium    # redeploy Plutonium only
just e2e          # browser end-to-end tests on the canonical URL via CDP :9222, incl. Graphene failover
just dev          # local loopback server at http://127.0.0.1:8799/chats/ (Graphene as upstream)
```

- Graphene: `systemctl --user status ai-chat-viewer-index.path ai-chat-viewer-index.timer`; `journalctl --user -u ai-chat-viewer-index`.
- Plutonium: scheduled task `AIChatViewer` runs `deploy/serve.cmd` and logs to `%LOCALAPPDATA%\ai-chat-viewer\serve.log`. The state DB is `~/.local/share/ai-chat-viewer/state.sqlite`.
- `C:\code\ai-chat-viewer.live` serves the files copied by `just deploy`, including uncommitted changes. Pull updates in the separate Git checkout at `C:\code\ai-chat-viewer`.
- One-time on Graphene (root): `sudo tailscale serve --bg --https=8443 ~/.local/share/ai-chat-viewer/www`. `just graphene` runs it only if the route is missing.

## Security

- Tailnet-only (no Funnel). Plutonium's service listens on loopback, requires `Tailscale-User-Login` ∈ `config.users`, and checks `Host` (DNS-rebinding guard).
- The only write is `POST /api/state`. It requires a same-origin `Origin` and `Sec-Fetch-Site`, `application/json`, an allowlisted field and ID format, and size limits.
- Static files come from an allowlist (`app/`, `/sw.js`). Chats are served as `text/plain` with `CSP: sandbox` and `nosniff`.
- The app's CSP is `script-src 'self'`, with no external resources. Markdown is rendered escape-by-default: raw HTML is escaped, apart from a few attribute-less formatting tags and `<details>`. Links are http(s)/mailto only, and remote images are shown as links, never loaded.
- The Graphene mirror (`:8443`) has no identity check of its own. Anything on the tailnet can read it, which today means only my devices (`root.node@`). If the tailnet is shared, restrict `graphene:8443` with a grant in the Tailscale ACL.
- Conversation data, configs with state and the SQLite DB are never in this repo (`.gitignore`).

## Adding an agent

Parsing lives in `app/parse.js` (`roleLines`, `readHeader`, `parseConversation` → common format: `{title, url, source, msgs: [{role, time, html, words, …}]}`), mirrored for counting in `acv.py` (`role_lines`, `read_header`). To add a source, such as Codex or Claude Code exports:

1. Add the folder name to `sources` in `deploy/config.*.json`.
2. If its headings differ, extend `ROLE_RE` in **both** files (`node tests/parity.mjs` checks they agree).
3. Add its name and badge to `SOURCES` / `BADGES` in `app/app.js`, and a colour in `app.css` (`--<source>` and `.src-<source> { --src: … }`, which tints its rows).

## Performance (measured on real chats, 3,764 files)

| What | Result |
|---|---|
| Fuzzy search, 10,000 titles | 5–13 ms per query |
| Switch to a recently viewed chat (in memory) | 7–14 ms |
| Switch to a cached chat from IndexedDB | 50–85 ms (largest, 1.8 MB: ~85 ms); 4× CPU throttle: 70–310 ms |
| Scroll 276 messages / 400,000 px in 1.5 s | p95 frame 16.7 ms |
| Cold open of a 1.8 MB chat (fetch + worker parse) | ~0.7 s |
| Graphene failover | first request 85 ms, then 21 ms (Graphene marked down) |

## Rich ChatGPT exports

`chatcli backup` uses `chatgpt-to-markdown` for semantic Markdown; the viewer vendors
the same converter for legacy exports, without native metadata. Refresh with `just sync-rich`
when the upstream converter changes. The Listen view handles pronunciation and speech-specific formatting.

## Edge Read Aloud

Use the app from an Edge home-screen shortcut, not an installed app: in a normal Edge tab, Read Aloud is in the menu. The manifest uses `"display": "browser"` to match. Read Aloud reads the Listen page from the top, which is where you were in the chat.

Listen prepares visible text locally and works with cached chats offline. It reads tables as labelled rows, voices shell punctuation, keeps fenced drafts, and describes common structured data and simple diagrams. It removes thinking and recognized tool records before rendering. With prompts enabled, it drops standalone greetings, thanks, and adjacent duplicate sentences. The estimate uses the resulting text at 170 words per minute.

Complex diagrams, executable code, malformed data, and unsupported syntax remain visible as source. The YAML reader handles simple mappings and sequences. CSV uses column numbers when it cannot infer headers. Some older Claude exports have tool output without a reliable end marker. Ambiguous text stays in the article to preserve the answer.
