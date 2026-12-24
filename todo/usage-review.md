# TODO usage review

Run weekly, Sunday morning, on Graphene (it needs Tailscale to reach Plutonium). Skip a week with under 100 events. Also run 3 days after a UI change ships, to check that it helped.

```bash
cd ~/code/personal-apps && claude --model opus --effort high "$(sed -n '/^## Prompt/,$p' todo/usage-review.md)"
```

## What is logged

`todo/usage.js` sends UI events to `/todo/api/usage`. Plutonium appends them to `~/.local/share/ai-chat-viewer/todo/usage-YYYY-MM.jsonl`, beside the journal and never in Dropbox. Events hold task IDs, never task text. Every event has `t` (time), `s` (session), `n` (its number in the session), `e` (event), `device` and `got` (time received).

| `e` | Fields | Shows |
| --- | --- | --- |
| `session` | `w`, `h`, `dpr`, `touch`, `standalone`, `load` (ms) | Device, screen, installed PWA or tab, start-up time |
| `show`, `hide` | `ms` (time visible) | Visits and their length |
| `view` | `to`, `how` | Where you go and how (tab, key, link) |
| `open`, `close` | `task`, `how`, `ms`, `scrolled` (px while open), `ops` (changes made) | Which tasks get opened, how they get closed, reach problems (a long scroll before closing), opened and left unchanged |
| `op` | `type`, `op`, `task`, `how`, `open` (ms since opening) | Every change, by input: `touch:panel`, `touch:row`, `mouse:…`, `key`, `swipe`, `drag` |
| `revert`, `undo` | `type`, `ms` / `age`, `label`, `how` | Changes taken back: mis-taps and accidental swipes |
| `add-open`, `add-field`, `add`, `add-cancel` | `from` (button, key, share, shortcut), `ms`, `lines`, `chars`, `date`, `priority`, `mentions`, `state`, `result` | How tasks are captured, how long it takes, which options are set while adding, what gets abandoned |
| `edit-discard` | `task` | Edits thrown away |
| `tall` | `on`, `task`, `how` | The larger text box on a phone, turned on or off |
| `search` | `q`, `hits`, `archive` | What you look for; searches that find nothing |
| `filter`, `sort`, `clear`, `dialog` | `chip`, `on`, `sort`, `view`, `name` | Which controls get used, and which never do |
| `rage` | `target`, `region` | Three taps on the same thing within 1.5 s: something did not respond |
| `error`, `sync-error`, `op-failed`, `slow-render` | `msg`, `src`, `error`, `ms`, `rows` | Breakage and slowness |

The journal (`todo.py usage` includes it, without task Markdown) adds what happened to each operation: `status` (applied, noop, conflict), `who` (browser, agent), `observe` rows for edits made outside the app (`added`, `removed`, `changed`), and conflicts.

## Prompt

Review how I use my TODO app (~/code/personal-apps/todo/) and find what to fix, simplify or remove.

1. Get the data: `uv run --script ~/code/personal-apps/todo/todo.py usage --days 14 > $TMPDIR/todo-usage.json`. Read todo/usage-review.md for the event schema. Analyse with duckdb (`unnest` the `events` and `journal` arrays). Read todo/app.js and todo/AGENTS.md before you explain why something happens.
2. Look for friction, with counts and example sessions:
   - Reach: `close` with large `scrolled`, closes by `outside` or `esc` versus the button, opens with `ops = 0` (opened by mistake, or only to read?).
   - Mistakes: `revert` and `undo` by op type and `how`. A swipe, tap or key that is often taken back is badly placed or too easy to trigger.
   - Rage taps, errors, sync errors, failed ops, conflicts and slow renders: what, where and how often.
   - Capture: `add-open` to `add` time, `add-cancel` rate, which fields are set while adding, adds from share or shortcut.
   - Search: queries with no hits, the same query repeated (a missing filter or view), searches followed by opening a task.
   - Use: input mix per device (touch, keys, swipe, drag), views and controls never or rarely used (candidates to remove), edits made outside the app (`observe`) versus in it.
3. Rank by cost to me (how often × how annoying) and by how cheap the fix is. Prefer fixes that remove code or controls. Say what the data cannot tell you, and which event would settle it.
4. Check last review's changes: `todo.py stats` lists outcomes for source `usage-review`. Say whether the metric each one named has moved.
5. Submit the top 3 findings as suggestions, each with its evidence and the metric that will show it worked: `todo.py --agent Claude suggest "@Claude <change>" --evidence "<counts, sessions, file:line>" --source usage-review`. I accept or reject them in the app.

Reply with the ranked findings (evidence, proposed change, metric), then the gaps in what is logged. Change no code.
