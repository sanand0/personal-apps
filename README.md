# Personal Apps

Private tools on Plutonium. Chats reads and plays AI conversations. Swipe records decisions from a deck you can use offline. Phone shows what is on the Android phone and whether its data is current. Flows transcribes phone recordings and runs commands on either laptop. TODO manages `~/Dropbox/notes/@todo.md` from the phone and lets agents work its queue.

| URL | Service |
| --- | --- |
| [Anand's Apps](https://plutonium.tail87dc61.ts.net/) | Launcher, with redirects to the app origins |
| [Files](https://plutonium.tail87dc61.ts.net/~/) | Direct Tailscale Serve home-directory mount |
| [Chats](https://plutonium.tail87dc61.ts.net:8443/chats/) | Search, read and listen to AI conversations |
| [TODO](https://plutonium.tail87dc61.ts.net:8443/todo/) | Tasks, reminders, habits, checklists and agent work on @todo.md |
| [Swipe](https://plutonium.tail87dc61.ts.net:8443/swipe/) | Decide, comment and review |
| [Phone](https://plutonium.tail87dc61.ts.net:8443/phone/) | Phone notifications, calls, SMS, files, app use and sync status |
| [Flows](https://plutonium.tail87dc61.ts.net:8443/flows/) | Transcribe phone recordings and run commands on Plutonium or Graphene |
| [AI](https://plutonium.tail87dc61.ts.net/ai) | Local models: redirects to llama-server on port 9931 |

The existing loopback Python server on Plutonium port 8768 handles the launcher and apps. It selects the route by the exact Host forwarded by Tailscale. Port 443 serves the launcher and redirects, and direct mounts such as `/~/` take precedence. Both app UIs and data APIs live on 8443. Tailscale Serve stays tailnet-only.

## Edit the launcher

Edit the JSON inside the `shortcuts` element in [home/index.html](home/index.html), then `just deploy`. Reorder groups and shortcuts by moving their JSON entries. Each shortcut needs `name` and `url`. Optional `icon` values are `chats`, `todo`, `swipe`, `folder`, `ai`, `phone` and `flows`. A group with icons or descriptions uses cards. URLs can be relative paths or full HTTP(S) URLs.

The launcher's origin also serves the file viewer (`home/view.*`): `/view?f=/~/path#L10-L20` shows a text file from the `/~/` mount with line numbers, light syntax colour and highlighted lines (click a number to link it, Shift+click for a range). It sits on the mount's own origin, so it fetches files without CORS, and refuses anything outside `/~/`.

The launcher ships with each release like every other file. For a quick fix without a deploy, edit `C:\code\personal-apps.live\home\index.html` on Plutonium: the server reads it on each request, but the next deploy replaces it with the Git copy.

## TODO

The app edits `~/Dropbox/notes/@todo.md` in place: an unchanged file round-trips byte for byte, and each action changes only the lines it must. Tap the circle to complete a task: it strikes through where it is and leaves on reload or on Clear completed. Changes sync at once; changing a state back within five seconds leaves no history, and unchecking within five minutes restores it exactly. A tap opens the task in place, with state, skip reason, a #RESULT, one date (a reminder or a deadline, maybe estimated), priority and any @tag. Click its text again to edit it: Enter adds a line, and Save, Ctrl+Enter or clicking outside saves. Unsaved text survives a reload or a browser crash, and saving it later merges with changes made elsewhere meanwhile. Collapse (the ⌃ beside the title, which stays in view while a long task scrolls) or Esc collapses it. Swipe right to move a task one state on (To do → Started → Partly done → Done), left to move it back. In Your order, any row drags by its handle (or Alt+↑/↓), including one you just started or finished: an open task moves in the file, while a done or skipped one, already in the Done log, moves only on screen and reopens where you put it. Top works the same way. The + button opens a new task at the top of Queue (or Inbox) with every field of an open task: state, result, date, priority and @tags can be set before Add, which saves it as one line and collapses it. Share to TODO from Android to start one in Inbox. Views: Queue (opens first), Today (overdue, due, reminders, tasks in progress, habits, agent results), Inbox and Agents, plus Suggested, Lists (checklists, weekly tasks, agent queue) and Notifications from the menu. Queue and Inbox filter by State (Open, To do, Started, Partly done, Overdue, Deferred, Expired, Skipped, Completed: the last three replace the old Done tab), #tag and @tag. A task dated in the future (`20 Dec 2026. …`) is deferred: it stays out of every list until that day. Search covers every state and the archive, best match first; the same State, #tag, @tag and sort controls narrow or reorder its results until the search is cleared. Press ? for keys.

Everything works offline: actions go to IndexedDB first and sync in order, and each is idempotent. The server notices a stale editor save, a Dropbox conflicted copy or a shrunken file and asks before going on. It never discards silently. Reminders (`On DATE [HH:MM].`), important deadlines and agent runs send Web Push notifications (Settings → Enable), led by the task's own words (Settings → Discreet lock-screen text hides them).

Agents use `todo/todo.py` (JSON CLI). `todo/dispatch.py` runs accepted `@Claude`/`@Codex` tasks with enforced tool limits and leaves results for review. `todo/gtasks.py` imports Google Tasks read-only. Grammar, states, identity, the API, permissions and recovery are in [todo/AGENTS.md](todo/AGENTS.md).

Data: `~/.local/share/ai-chat-viewer/todo/` on Plutonium holds the journal (`journal-YYYY-MM.jsonl`), file snapshots and agent results. It stays out of Dropbox: Plutonium is its only writer and nothing else reads it, so syncing would only churn. `@todo.md` itself stays in Dropbox. The Google Tasks import ledger lives at the same path on Graphene, where `gtasks.py` runs. Push keys and subscriptions stay in the server's private cache. The same Plutonium folder holds `usage-YYYY-MM.jsonl`: UI events (what was done, by touch, key, swipe or drag, what was undone or abandoned, repeated taps, errors), with task IDs but no task text. [todo/usage-review.md](todo/usage-review.md) describes them and holds the weekly prompt that reviews them.

## Swipe

Swipe right or press Right for the next decision; swipe left or press Left to go back. While you drag, a label names where you are going (Next or Previous) and the matching bottom button lights up once letting go will move. Previous, Next pending and Next sit in a fixed bottom bar, so repeated taps land on the same spot. Tap an option or Equal (between them) to choose, or press 1, 2 or =. Skip (S, or the button under the choices) sets a decision aside without choosing; press S again, or Undecide, to return it to pending, and choosing later replaces the skip. Type comments directly under the card; they save when you pause or leave the box, and "Saved" shows in the box. Undecide clears a choice or a skip. Undo (U, or the toast at the top after each action) reverses your last action on this browser. Press ? for all keys. A card's background shows its status: plain while pending, green once decided, sunken with a dashed border when skipped.

The header holds the Cards and History icons, the category picker, the sync dot, the theme and the launcher. Below it, the filter chips show counts and narrow both Cards and History: **Pending** (neither decided nor skipped), **Last hour** (decided or skipped in the last 60 minutes) and **All**. Decided cards drop out of Pending as you move on, and Last hour brings back what you just decided. A card you act on or jump to stays in view even when the filter no longer includes it; switching filters moves to the next card the filter includes, or says the view is empty and offers Show all. N jumps to the next pending card. History is a compact list for scanning: each decision you touched, most recent first, with your answer (or Skipped / Undecided), time, the trail of changed choices and your comment. Tap a row to open its card.

Every action is saved to IndexedDB before anything else and syncs in the background. The sync dot is green when synced, shows a count while actions wait, and turns hollow offline; its tooltip says when it last synced, and tapping it retries. Open the app online once so the deck is cached before going offline.

### Private data

`~/Dropbox/Apps/swipe/` on Plutonium contains:

- `pending.jsonl` holds one card per line, in initial queue order.
- `decisions-YYYY-MM.jsonl` holds server-ordered events, partitioned by the server’s UTC acceptance month.
- `media/` holds optional raster images. Use a new filename for a new version if older cards should retain access to the old attachment.
- `deferred.md` holds deferred reviews (below). The server ignores it.

```jsonl
{"id":"wrap-001","category":"Writing","question":"Which year-end article first?","a":"Things that surprised me","b":"Decisions I changed my mind on","context":"Both drafts have three **source-checked** examples.","tags":["2026"],"sources":["https://example.org/draft"],"media":["draft.png"],"reveal":"Earlier notes favored the first opening."}
```

The deck requires `id`, `question`, `a`, and `b`. IDs use letters, digits, hyphens and underscores. The server computes `rev` from the question, options, context, reveal, sources and attachment contents. Use the same ID when revising the same underlying question. Answers follow the card ID, question and options: editing context, sources, media, reveal, category, tags or file order keeps a prior answer, while changing the question or an option starts fresh. Write `context` as short verbatim excerpts with their source, since Swipe shows it in full. Links in `context` and `sources` resolve against the launcher's root, so `~/Documents/x.md` means Plutonium's home mount at `https://<host>/~/Documents/x.md`. A chat transcript (`~/Documents/claude/*.md` or `chatgpt/`) opens in Chats; other text files (Markdown, JSON, JSONL, YAML, TOML, CSV, code) open in the launcher's viewer at `/view?f=/~/…`, with `#L20` or `#L10-L20` highlighting lines. Link only to files Plutonium has (Dropbox, `~/Documents`) or to public URLs: a link to a file that exists only on Graphene (`~/code`, `~/r2`, `~/.codex`) shows as plain text marked "not on Plutonium" instead of opening a 404. For a published `~/r2/files/pages/…` file use `https://files.s-anand.net/pages/…`. Markdown formatting renders as DOM nodes, raw HTML stays text, and images use local attachments. Use a final newline and atomically replace the file from a validated temporary sibling.

A card can carry the AI's guess at your answer: `"prediction":{"option":"a","confidence":0.7,"reason":"…"}` (`option` is `a`, `b` or `equal`; `confidence` is in (0, 1]). Swipe hides it until you vote, then shows the guess, how sure it was, whether it matched your first choice, and why. A miss asks for your reason in the comment box. History marks each row (AI guess ✓ or ✗) and sums up hits against what the confidence implied. Only the first vote counts, since a later one has seen the guess; skips don't count. The guess stays out of `rev`, so adding or revising it never resets an answer, and each vote's snapshot keeps the guess that was showing. `uv run swipe_calibration.py` scores the journal (accuracy, Brier score, by confidence, category and purpose tag, recent misses with comments) as JSON for [Decision Queue](https://www.s-anand.net/blog/prompts/decision-queue/). A release before predictions drops the field from the deck and can't replay a journal holding one.

Each event has `id`, `device`, `op`, `seen` (the client's last server cursor), `time` with timezone, `card`, `rev`, `question`, and `snapshot` (the card as answered). The server adds `seq` and `accepted`. A vote adds `option` (stable slots `a`, `b` or `equal`) and `answer` text. A comment adds `comment` (empty clears it). Undo adds the original event’s ID as `target`. Skip and undecide apply to the recorded card. Older flag and unflag events are still accepted and kept, but no longer shown. A card's status follows its latest vote, skip or undecide. Older archive and unarchive events remain readable but no longer affect the view.

```jsonl
{"id":"evt-001","device":"phone","op":"vote","seen":0,"time":"2026-12-08T09:42:00+08:00","card":"example","rev":"17ccce21061fba737e35b721","question":"Which version?","snapshot":{"id":"example","question":"Which version?","a":"Draft A","b":"Draft B","rev":"17ccce21061fba737e35b721"},"option":"b","answer":"Draft B","seq":1,"accepted":"2026-12-08T01:42:02+00:00"}
```

Plutonium is the sole application writer. It verifies event IDs, flushes the journal before acknowledgment, and rebuilds the cursor from the log after a restart. Other devices and agents can read the log. Edits use IndexedDB first, then sync in sequence with an idempotent outbox. When devices disagree, the action with the latest `time` wins for the current choice and comment; the journal keeps every action and History shows the trail of changes. Targeted undo removes one of your own events, so the next-latest action shows again, without altering someone else’s event.

To remove test decisions, delete complete lines from the corresponding monthly journal or empty the file. Leave existing sequence numbers as written. Edit on Plutonium when possible, use an atomic replacement, and avoid editing while a device is writing. Browser sync detects the changed journal prefix and rebuilds synchronized History from the retained rows. Queued edits without an acknowledgment still sync. An offline undo whose target has been deleted is recorded as a no-op.

### Deferred reviews

Some decisions can only be judged after something happens: a talk, a meeting, a finished task, the first time a tool is used. `~/Dropbox/Apps/swipe/deferred.md` lists a few of these. Each line has a trigger, what would be worth learning or deciding, where the evidence will be, a source and an Until date. It records *what to learn*, not the question, because by the time the event happens the question written in advance is usually stale. The file's header holds the rules agents follow.

There is no scheduler, notification, schema field or UI. The two prompts that already read Swipe do the work. They edit `deferred.md` directly, as they do the deck and `@todo.md`, after saving a `FILE.bak-PROMPT-YYYYMMDD-HHMMSS` copy beside each file, and list what they changed.

- [Decision Queue](https://www.s-anand.net/blog/prompts/decision-queue/) checks each open review when building a deck. Once the trigger has occurred and the evidence is in, it reads the actual outcome. Then it either writes a fresh card (tagged `deferred: ID`; tags are stored in the answer's snapshot but not shown) or closes the review without one when the outcome answers it. It waits while evidence is missing and retires reviews past Until. It may propose up to 3 new ones.
- [Pending Actions](https://www.s-anand.net/blog/prompts/pending-actions/) closes reviews that a `deferred:` answer or later evidence fulfilled. It proposes a review instead of a TODO when a decision's value only shows after an event.

Limits keep the list from accumulating: at most 10 open, Until at most 60 days out, a trigger checkable from files, calendar or logs, and nothing an agent could check itself or a TODO already covers. Closed lines stay for 60 days so the same review isn't proposed twice. Keep a review out of `@todo.md`, because there `On DATE` sends a push and the line adds to the TODO list.

With a bad deck or a Dropbox conflicted copy, Swipe serves its last validated deck and shows a warning. Resolve a conflict by merging both versions in a text editor. The server stops accepting decisions if it finds a decision journal conflict or a complete corrupt record. It quarantines an incomplete final record in the newest journal to a `*.partial` file. A complete final JSON object can be saved without a trailing newline. Preserve evidence before repairing a corrupt journal. Browsers may evict offline copies.

## Phone

Answers questions about the phone from any device. It only reads: nothing changes the phone or the archive.

| When… | Question | Where |
| --- | --- | --- |
| The phone is in another room | Did a person write or call? | Now: a face for each person waiting, above one timeline of messages, calls, SMS, files and app notices. Arrange it by time, type or sender |
| Working on a laptop | Can I have that photo or recording here? | Files: folders, list or pictures, filtered by kind and sorted by date, name or size. Opens straight from the phone |
| Heading out | Will the battery last? Is the ringer on? | Now |
| The phone is missing | Where was it last? | Now: last location fix and its age |
| Checking a payment, parcel or number | What did that SMS say? Who was that? | Search on Now covers SMS, calls, files (with their WhatsApp chat and caption) and notifications |
| An agent gives a stale answer | Is the phone data current, and what fixes it? | Sync: how old each source's data is, with the command or setting that updates it |
| The day went somewhere | Which apps took the time, and which kept interrupting? | Time: compared with the same hours of the 7 days before |

Two sources feed it. **Live** is one SSH session to Termux on the phone (about 10 s), made when the page opens, is returned to after 2 minutes, or on R. It never polls, to spare the battery. The last answer stays in `~/.cache/ai-chat-viewer/phone-live.json` on Plutonium, notification text included, and shows with its age when the phone can't be reached. **Archive** is phonesync's `~/Documents/data/phone-*/`, copied hourly from Graphene. Where both cover a period, live wins.

- **Keep the load on the phone small.** Android kills Termux's processes, including its SSH server, once it has more than 32. It idles at 17, so `phone_store.py` runs one command at a time in one SSH session. An early version ran 12 at once and took the SSH server down; `~/.termux/boot/start-sshd` in Termux restarts it.
- Android hides one-time codes from other apps' view of notifications. The SMS itself replaces the hidden notification; without Termux:API's Contacts permission, which `termux-sms-list` needs, it shows as "Hidden by Android".
- Thumbnails are made on the phone by ffmpeg (about 0.2 s each, up to 8 per SSH session, only when scrolled near) and kept in `~/.cache/ai-chat-viewer/phone-thumbs/` on Plutonium. Nothing clears that folder; it is safe to delete.
- `phone/icons.svg` holds Lucide icons and Simple Icons app logos. An app without a logo shows its first letter; add one in `LOGOS` in `phone/model.js`.
- WhatsApp files come from the 3-hourly inventory, since walking that folder takes 6 s. WhatsApp chats aren't in here.
- Files open only if they are on the current list. Images, video and audio show in the page; everything else downloads.
- Settings: `phone` in the server's config, with `host` (SSH name, default `termux-phone`; `""` turns live access off) and `ssh` (client command). There is no service worker, since the page is only useful online.

## Flows

Starts entries of the command palette (`~/code/scripts/rofi/rofi-commands.tsv`) from any device. **On your phone** lists its recordings: name one and Transcribe. **Commands** runs the rest. **Recent** shows each job's outcome and log for 14 days. A finished job sends a notification to the devices that accept TODO's.

- **To add a command**, add a row to the palette. Host `*` offers it on both laptops. A row for `graphene` appears when Graphene is chosen, unless its mode is `terminal`, since it would need that laptop's screen. No deploy is needed.
- **Plutonium** runs its jobs as child processes, so a deploy or restart cuts them short. Run them again: `call` and `phonerecordings` resume.
- **Graphene** asks for its jobs, through `flow work` (the `flow-work.service` in `~/code/scripts/services`). This server needs no login there, and jobs wait while it sleeps. It holds each request for 50 seconds, so a job starts within a second or two.
- Only rows in the palette can run, and only the page itself can start one. The same job can't be started twice while it is running or waiting.
- Without this server, each laptop runs the same commands with `flow run` or Ctrl+Alt+J.
- Settings: `flows` in the server's config, with `scripts` (default `~/code/scripts`) and `uv`. Jobs are in `~/.cache/ai-chat-viewer/flows/`.

## Chats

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
- **Machine config** lives outside the code in `~/.config/ai-chat-viewer/config.json`, with reference defaults in `deploy/config.<host>.json`.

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
- File links: `/chats/#/f/<source>/<file name>` opens a chat by its Markdown file name (as Swipe cards link them), waiting for the index if the chat is newer than this device's copy, else searching for the name.
- Highlights (CSS Custom Highlight API, so the DOM is untouched; listed and exported as Markdown at `#/highlights`), deep links (`#/c/<id>?m=12`), and copy message or prompt + reply as Markdown. For plain text, *Select text* and copy.
- Offline: the app shell is in the service worker. The index and reading state are kept forever; chats are kept 7 days after last access unless starred. Star a chat (the ☆ on each row, or the ⋮ menu) to keep it offline on every device: stars sync like reading state. The *Starred* filter lists them in *Your order* by default, or by any other sort (it remembers its own, apart from the other filters). In *Your order*, without a search, drag a row to rearrange (touch: press and hold, then drag; keyboard: focus it and press Alt+↑/↓). The order is the star value itself, so a move rewrites only that chat and reorders on two devices merge. Recent and updated chats are prefetched.
- Sync: local first, debounced, retried with backoff and on reconnect. Merges per chat and field by the time of the actual user edit.

### Reading activity and device names

Plutonium keeps two private monthly JSONL logs in `~/Dropbox/Apps/chats/`, using UTC months.

- `events-YYYY-MM.jsonl` preserves every accepted reading-state edit with `conv`, `field`, `value`, `client_time`, `state_time` (the timestamp used to resolve edits), `device`, `seq`, and `server_time`. Named browsers also include `browser_device_id` and `device_name`. Plutonium flushes edits to the journal before updating SQLite and replays journal entries that SQLite has yet to apply. An incomplete final line is quarantined before new writes.
- `access-YYYY-MM.jsonl` records `time`, `route`, `chat_id`, `status`, `ms`, `device`, `device_name`, `serving_host`, and `stale`. Requests to `/chats/api/c/<id>` show fetches and revalidations. Offline reads use the browser cache.

Name a browser once for the launcher, Chats and Swipe. Rename it in any app’s settings. Each browser keeps its existing sync identity and receives a host-only cookie for the shared name. The same-origin `/api/device` endpoint works on both ports. The `devices` table in `state.sqlite` maps the browser ID to its name, user agent, first seen and last seen. New Swipe decisions include the browser ID and its name at acceptance when available.

## Deploy and verify

Run from `~/code/personal-apps` on Graphene.

```sh
just test         # unit tests and parser parity
just stage        # stage the working files, probe a temporary Windows loopback port
just plutonium    # stage, back up, and install the separate Windows live copy
just install      # install what the last passing stage checked
just smoke        # check the existing Chats origin
just deploy       # normal redeploy: tests while Windows stages, then Graphene mirror, Plutonium install, smoke
```

- Plutonium Git worktree is `C:\code\personal-apps`; `C:\code\personal-apps.live` is the replaceable deployment. The existing limited `AIChatViewer` task runs `deploy/serve.cmd` and logs to `%LOCALAPPDATA%\ai-chat-viewer\serve.log`.
- Chats keeps `~/.local/share/ai-chat-viewer/state.sqlite`, the legacy config directory, and the existing browser origin, manifest ID and IndexedDB. Chats' API is under `/chats/api/`. The old reading-state route `/api/state`, `/app/` and the root `/sw.js` are retired.
- Graphene serves `~/.local/share/ai-chat-viewer/www` directly on :8443. Check `systemctl --user status ai-chat-viewer-index.path ai-chat-viewer-index.timer` or `journalctl --user -u ai-chat-viewer-index`. The units point at the renamed checkout.
- `just e2e` uses CDP and includes a live mirror interruption test by default. Set `ONLY=sw,offline,listen,sync,security` for browser checks without simulating a mirror outage. Run `node tests/swipe-e2e.mjs <test-origin>` against a synthetic fixture with the three card questions named in the test. Both accept `CDP_URL`.
- To add an app, give it a directory and its own service worker scope. Register its static assets and API routes in `make_handler` and add a launcher shortcut. Link `/shared/theme.css` and load `/shared/theme.js` (a classic script after the `theme-color` metas) for the common palette, fonts and themes (use its tokens: `--bg`, `--surface`, `--ink`, `--muted`, `--line`, `--accent`, `--ok`, …), cache the `/shared/` files it uses in the app's service worker, and link back to the launcher at `https://<host>/`, as Chats and Swipe do. Chats lives in `app/`; Swipe lives in `swipe/`. `shared/` holds what both use: the palette (`theme.css`), the theme setting (`theme.js`: Auto, Paper, Sepia, Dark, Black; one setting for Chats and Swipe since they share an origin, set in Chats' Reading settings or by Swipe's and the launcher's ◐ button), fonts, the Markdown parser (`vendor/marked.esm.js`) and the IndexedDB transaction helper (`idb.js`). A change under `shared/` reinstalls every app's offline shell.

### Roll back

Each install prints its backup path under `C:\code\personal-apps.backups` and keeps the newest five. Use that exact path from Graphene:

```sh
ssh plutonium 'powershell -NoProfile -ExecutionPolicy Bypass -File C:/code/personal-apps.live/deploy/plutonium.ps1 -Mode Rollback -Backup C:/code/personal-apps.backups/<timestamp>'
just smoke
```

This restores the prior task, configuration and live release from that backup. Rollback preserves writes to the existing SQLite DB and Swipe journal. If the database itself needs recovery, stop `AIChatViewer`, move the current `state.sqlite`, `state.sqlite-wal` and `state.sqlite-shm` to a recovery folder together, copy the backup’s integrity-checked `state.sqlite` into the original DB location, then restart the task. Restoring that snapshot discards Chats writes after its backup time.

Rollback leaves Tailscale Serve alone. The complete previous local Serve snapshot is in `serve-status.json`; the separate `serve-services.json` export covers named Tailscale services. Swipe releases from before archive and undecide require the current server code to replay a journal containing those operations. Use the original Chats-only snapshot if you need to roll back Chats independently of Swipe data.

## Security

- Tailnet-only (no Funnel). Plutonium's service listens on loopback, requires `Tailscale-User-Login` ∈ `config.users`, and checks `Host` (DNS-rebinding guard).
- Writes to `/chats/api/state` and `/swipe/api/events` require same-origin requests, JSON, valid fields and IDs, and bounded bodies. App APIs reject cross-origin browser reads and writes.
- `/phone/api/` is read-only, and opens only files on the phone's current list.
- Static files are allowlisted by directory and route. Chats are served as `text/plain` with `CSP: sandbox` and `nosniff`.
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
