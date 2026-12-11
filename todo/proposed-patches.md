# Proposed patches (not applied)

These are minimal changes to other prompts and skills, based on the interface that now exists. Apply them only after a week of dogfooding.

## ~/code/blog/pages/prompts/pending-actions.md

Agents can now submit suggestions straight into TODO's Suggested view. Each suggestion carries its evidence, and accept/reject outcomes are tracked. Copy-paste stays as the fallback.

```diff
 **Return copy-pasteable Markdown blocks.** Omit empty blocks.
+
+If `uv run --script ~/code/personal-apps/todo/todo.py stats` works (Tailscale reachable), ALSO submit each insert and
+edit with `todo.py --agent <you> suggest "<task line>" --evidence "<source:line>" --source pending-actions`
+(`--kind edit|close|skip --target <id or fp:…>` for edits). Suggestions land in TODO's Suggested view; I accept, edit or
+reject them there, and `todo.py stats` shows the outcomes to learn from. Still return the blocks below as a fallback.
```

```diff
-Use relevant skills. Verify actual evidence. No task IDs, tables, separate metadata or review documents.
+Use relevant skills. Verify actual evidence. No tables, separate metadata or review documents. Keep existing
+`<!-- id:… -->` comments when quoting or replacing a task; never invent IDs.
```

## ~/code/blog/pages/prompts/decision-queue.md

```diff
-Check @todo.md, daily-predictions.md, preferences/review.md, actual project outcomes and recent pending-actions feedback to see what my decisions led to.
+Check @todo.md, daily-predictions.md, preferences/review.md, actual project outcomes and recent pending-actions feedback to see what my decisions led to. `todo.py stats` gives suggestion accept/reject rates and reasons.
+For a decision about a specific task, prefer `todo.py card <id> --question … --a … --b …`: the card is tied to the task
+and its revision, and goes stale (never resumes) if the task changes.
```

## Agent skills (Claude Code / Codex AGENTS.md)

Add one line wherever agents are told about `@todo.md`:

```diff
+To pick up, claim, report on or suggest TODO tasks, use `uv run --script ~/code/personal-apps/todo/todo.py` (JSON;
+rules in ~/code/personal-apps/todo/AGENTS.md). Never edit @todo.md directly while the app is running a claim on a task;
+never mark [x] without verification; external actions need Anand.
```

## daily-deeds.md

No change needed. It reads @todo.md, which stays canonical. Inbox items imported from Google Tasks now live there too, under `## Dec 2026 Queue` → `- Inbox`.
