# Prompts

## Mobile workflow app design, 31 Dec 2026

<!-- Mobile workflow app design: https://claude.ai/chat/eb792f7a-600c-3aba-97b4-c00b3327adb2 # synced #0004 -->

I'd like to build a simple, really lightweight mobile application that does the following. I have a bunch of recordings that I save in my recordings folder or screen recorder folder. I would like these to be transcribed in line with my workflow in ~/code/scripts on Plutonium. In other words, these files would need to be transferred to Plutonium or Graphene, and I want to be able to switch, but Plutonium would be the default, and get transcribed through this workflow and be saved in the respective locations. This is one of the functionalities of the application. We may have a few others like archiving the photos, etc. But the core theme of the application would be to allow me to very easily initiate workflows that capture data on mobile or are based on data that is available on mobile, and apply the processes which may be transformation, like transcribing or archiving in the right locations or summarizing, etc. So that's a generic design, but I want a really lightweight, extensible application that I can constantly iterate on. How do you suggest I go about this? Feel free to use Plutonium to understand my architecture and the current phone, which you should probably be able to SSH into, and test things out as required, and let me know.

---

I would also like to be able to initiate flows that I currently initiate via Ctrl+Alt+J on rofi-picker. Maybe not all, but at least meetcall, accept-invites, and a few others.

I would also like to reuse what is currently in scripts/ rather than create new phoneflows/ unless required - or at least keep things minimal. Same command across systems is nice.

If I'm running it on graphene, it should not depend on plutonium. If I'm running it locally on plutonium, it should not run on graphene. Only if I'm running through a web interface, either via my phone or graphene or even plutonium, should it depend on the personal apps on plutonium.

I will need an interface to name it.

I would also like safe two-way sync for specific folders like ~/Documents/calls

Factor that in as well. Is this possible? Test what you need and let me know how you'd go about it.

---

Yes, proceed with that first. Graphene isn't available right now, but take it as far as you can on plutonium and test it out.

---

Yes, fix the comparison in call, merge the flow into main, push into GitHub, proceed with the two-way page. graphene (LocalMCP2) is available for about 10-15 minutes.

## Allow filters after search in TODO, 30 Dec 2026

<!--
cd ~/code/personal-apps
claude --model opus --effort medium
-->

Modify the todo/ app so that when I'm searching, i.e. there is text in the search bar on the top,
I can still apply the filters such as state (Open, To do, ...), #tags, @tags, and sort (default being relevance instead of your order, but priority, date, newest).

---

Clean up unnecessary files, config, code, etc. Deploy, commit (including prompts.md) and push.

---

Fix the existing problems you spotted. Deploy, commit, push (including prompts.md).

<!-- claude --resume 9468f1c9-0ad3-4e60-a3bd-59c6d545a564 -->

## Phone data and retire Tailrun, 29 Dec 2026

<!--
cd ~/code/personal-apps
claude --model opus --effort high
-->

I'd like to add a page that lets me view my phone data, such as latest notifications, status of sync/transfer, etc. apart from browsing actual data.
Look at what data I have that can be served from Plutonium.
Think about what would be most useful for me and the various scenarios in which I would use it.
I mean, make a list like "When cycling, Anand might want to check his past routes" kind of thing. (That was an example, not real.)
Think about the best, most intuitive ways to answer the questions I'd have.
Implement it, test it, deploy it, and let me review it. Tell me what to review.

---

Make it more visually intuitive and attractive. That's the primary feedback. That apart:

- Now: An integrated time-line / sortable view with icons to indicate the type of message would be more useful. The grouping is helpful - but that's just one view.
- Search: good
- Files: Directory tree is more intuitive and useful. Overall filter and sort (date, name, etc.) is useful.
- Time: Less than usual feels reasonable.
- Sync: I changed the settings as recommended. Try now.

Let me review again.

---

Retire Tailrun. Since I can SSH into Plutonium, this is no longer required - it can be completely deleted.
Clean up unnecessary files, config, code, etc. Commit (including prompts.md) and push.

---

Delete Tailrun's old downloads on Plutonium. Archive the GitHub repo. Delete C:\code\ai-chat-viewer.live

<!-- claude --resume fc4254e0-30d8-476a-b86d-0b4a0068a93c -->

## Make chat starred view sortable, 27 Dec 2026

<!--
cd ~/code/personal-apps
claude --model opus --effort medium
-->

In the "Starred" view in chat/ allow me to sort the messages by updated, relevance (if filtered), opened, ... etc. just like in the "All" view - but also in "Your order". (The todo/ app offers this feature, BTW.)

---

Clean up unnecessary files, config, code, etc. Deploy, commit (including prompts.md) and push.

<!-- claude --resume 3633e954-e82a-4337-bc2a-41774e76f7ca -->

## Queue first, crash-safe typing, wider TODO box, 26 Dec 2026

<!-- Claude Duet, on LocalMCP2 -->

Modify ~/code/personal-apps on LocalMCP2. In the todo app, I would prefer the Queue to be the default, first, tab rather than the second. Today can be the second tab. Also, I would like it to persist what I typed at least in the browser even if I have not saved, so if the browser crashed I would not lose anything. The full size for the text box does not feel wide enough. Maybe reduce the font a little and take up the space on the left to give me more width and able to see more per page. Update the prompts file with my prompt. Deploy on Plutonium so I can test. Don't commit yet.

---

Looks good. Commit on LocalMCP2 along with the prompt.md and push.

---

Make sure that when the app is loaded for the first time it opens in the Queue view. That is the default and the starting point, not Today

## Larger TODO box, 24 Dec 2026

<!--
cd ~/code/personal-apps
claude --model opus --effort medium
-->

In the todo/ app, when typing the task on mobile, I sometimes prefer a larger text box, i.e. something that covers most of the screen while I'm typing.
That's usually when I'm taking notes and am typing multiple bullets. This doesn't happen all the time, though.
Of course, it's important for me to be able to swipe to scroll and see the other options.
What's a good way to enable this?

---

Build and deploy.

---

Clean up unnecessary files, config, code, etc. Commit (including prompts.md) and push.

<!-- claude --resume f6c17e2b-c60d-40ec-bd48-39f68fa0dbea -->

## Swipe predictions, 22 Dec 2026

<!-- Claude Duet, on Plutonium -->

On Plutonium, update ~/code/blog/pages/prompts/decision-queue.md to predict my Swipe choices BEFORE I answer, along with a reason. Update ~/code/personal-apps/swipe/ to not show me the prediction or reason beforehand. After I answer, show the prediction and reason. We can use this to measure where AI is able to predict with more accuracy and calibrate. In fact, decision-queue.md could ask me a few questions where AI is most uncertain - to improve the calibration.

FYI, graphene will be down for a while.

Think about my underlying intent here and how best to implement it. Use relevant skills.

## Sub-TODOs, 20 Dec 2026

<!--
cd ~/code/personal-apps/
agy --model gemini-4-carbon --effort medium
-->

Support subtasks in the todo/ app.
For example, the "Kenneth" task has subtasks.
Use Google Tasks as an inspiration for functionality and design and add this capability.
Keep in mind that I would like the UI to display subtasks indented and reorder them - which should reflect in the Markdown.
I'd like to re-use as much of the main tasks functionality as possible, i.e. sub-tasks are treated practically on par with main tasks and behave similarly.
I should be able to edit the task in Markdown easily, moving it around, promoting it to a task or promoting a task to a subtask.
You may want to plan first, think through the functional and UI design implications, etc.
Feel free to ask me questions about tradeoffs that you absolutely need me for.
Then proceed to implement.

---

What happens if we have a TODO like this? I'm OK with whatever is a sensible approach - I just want to make sure this doesn't mess up things. Handle it as appropriate.

```
- 20 Dec 2026. Main task
  - Sub bullet 1
  - [ ] Sub task
    - Sub task's sub bullet
  - Sub bullet 2
```

Avoid code showing personal data, i.e. prefer synthetic TODOs for testing.
Clean up unnecessary files, config, code, etc.
Deploy. Don't commit or push yet.

<!-- agy --conversation=367ead44-174d-4c19-932c-a8fa6ec72be8 -->

## TODO conflict comparison and deployment improvements, 18 Dec 2026

<!--
cd ~/code/personal-apps/
claude --model opus --effort medium
-->

In the TODO app, the compare versions popup is too narrow on desktop. I'd like to see a wider view - especially since the "Your app change" and "In the file now" cards are too narrow.
It wasn't clear what "Mark done again" would do, exactly, i.e. what'd the final text be? The "Your app change" version? Or the "In the file now" version but with the state marked as done?
Edit Task is really useful but needs to be taller for me to work better on it.

---

I ran `just deploy`. It was slow. My aim is to speed up `just deploy`.
test_operations_on_real_tasks_round_trip is slow. How can we speed it up?
And, if it's slow even after the speed up, how can we skip it during `just deploy` but retain it for testing?
What else would speed up `just deploy` without hurting (and perhaps even improving) quality?
Update accordingly.

---

Clean up unnecessary files, config, code, etc. Commit (including prompts.md) and push.

<!-- claude --resume cd3af739-bb57-4ae0-a040-18d804587b16 -->

## TODO improvements, 17 Dec 2026

<!--
cd ~/code/personal-apps/
claude --model opus --effort medium
-->

Updates to the TODO apps:

- It pops up a notification saying "A deadline requires attention". A more useful message begins with the TODO itself.
- When there's a conflict, and the only difference is that the conflict is marked as done in one version, the difference isn't evident. In fact, the current interface isn't as simple and clear as it could be. Basically, I want it ideally auto-resolved by the app itself as much as possible, with a recommended option that I can just accept (which I think is kind of happening) but also the option of seeing the difference(s). What's the most intuitive way of getting this done?

---

Clean up unnecessary files, config, code, etc. Deploy, commit (including prompts.md) and push.

<!-- claude --resume ec2d8657-2f90-44ea-9f36-1b74853b5bea -->

## Handle conflicts better, 13 Dec 2026

<!--
cd ~/code/personal-apps/
codex --model gpt-6.2-sol --config model_reasoning_effort=medium
-->

Currently, https://plutonium.tail87dc61.ts.net:8443/todo/#/queue reports "Needs attention. An external save undid 1 change(s) made in the app. Reapply them, or keep the file as it is." and shows me 2 buttons: Reapply my changes, and Keep the file.

I wanted to see the task. But Show task says the task is not in @todo.md right now. What was the task? How do I make sure that I can see whatever the app saw / knew?

I didn't want to lose anything, so I clicked Reapply my changes. But it says: "Couldn't apply, this task moved or changed elsewhere..." How do I make sure that I can see everything the app sees and can, just in the interface, easily decide which options to pick and/or edit to decide how the output should be applied?

Feel free to use Dropbox history and any other sources to evaluate and fix.

---

This is too complex, especially on mobile.
The sheer number of butons at the bottom is overwhelming.
Make it easier to view the options and select one in-place.
The option to compare with other related tasks is too complex, especially for mobile.

---

This is fine. Commit and push (including prompts.md).

<!-- codex resume 01a26d99-5628-7c91-a11b-e2337fa1ec0f -->

## Deferred reviews in swipe, 13 Dec 2026

<!--
cd ~/code/personal-apps/
claude --model opus --effort medium
-->

Introduce lightweight deferred reviews into my Swipe workflow. Read `~/Documents/chatgpt/Decision Learning Loop.md` and associated files for context.

A deferred review records a trigger (date, meeting, task completion or observable event), a source reference, and a short explanation of what would be worth learning or deciding afterwards.

Inspect `decision-queue.md`, `pending-actions.md`, `@todo.md` and the Swipe implementation. Reuse an existing storage mechanism if suitable; otherwise use a simple `~/Dropbox/Apps/swipe/deferred.md`.

Update the prompts so agents can propose a few high-value deferred reviews and check them when generating decisions. Once a trigger occurs, inspect actual outcomes and generate a relevant, fresh question only if useful. Deduplicate, retire fulfilled or obsolete reviews, and avoid accumulating speculative reviews.

Don't implement a scheduling service, notifications, new database or UI unless essential. Preserve my existing read-only approval workflow.

Test with the upcoming VIA talk, synthetic survey research and film-music quiz as examples. Document the workflow and commit changes.

<!-- claude --resume 1f582f45-ed06-4800-8120-ff643cb9fbb9 -->

## Improve UI, 13 Dec 2026

<!--
cd ~/code/personal-apps/
claude --model opus --effort high
-->

In todo/

- The option to collapse the focused Todo is at the bottom and I need to scroll to get to it. I prefer it near the top, near the title.
- Even while adding a new TODO, allow other options like due date, etc. The full set of options can be visible even then. Again, this could be an opportunity to simplify the codebase.
- What observability do you need to understand my usage patterns - even from a UI convenience perspective - to improve the app or find flaws automatically? Maybe include those (not polluting Dropbox, keep it in Plutonium) and suggest a prompt to run and when to run it at?

--- <!-- steering -->

I was typing on other windows! This took some of my keys

---

Deploy and commit

<!-- claude --resume e95b2a67-40ee-4626-97c6-cb052a1fcaea -->

## Improve UI, 12 Dec 2026

<!--
cd ~/code/personal-apps/
claude --model opus --effort high
-->

In todo/ - on mobile:

- Deletion doesn't delete the item from the list. On laptop, it was working fine. Something wrong with my instance or the code?
- Swiping left can progress the state from To do to Started to ... and swiping left can regress it.
- When I'm adding an item and press enter, it immediately adds the item instead of a new line.
  Maybe we should instead make the add button create a new empty to-do, scroll to it, and open the edit option for that, because that would give me more screen real estate, more options, and the kind of enter vs shift-enter behaviour I'm looking for.
  I don't need the option to add multiple items, one per line.
- Currently, if I refresh the page, the edits I have not yet saved vanish. That should not happen.
- When editing the title of a task, I need a way of clicking on a save button that will save it. Right now, hunting for a place outside to click is hard.
- There should be a way of collapsing an expanded to-do item.

Test, implement, deploy, test, commit (including prompts.md).

<!-- claude --resume e463599d-5cd6-4aee-899b-cd9241ec9e54 -->

## Rewrite history, 11 Dec 2026

<!--
cd ~/code/personal-apps/
claude --model opus --effort medium
-->

Rewrite commit history into fewer commits (maybe just 1-3) - grouped logically - since the last push.

## Swipe and TODO UI fixes, 11 Dec 2026

<!--
cd ~/code/personal-apps/
claude --model opus --effort high
-->

In swipe/

- Top bar with category and index and skip and flag is crowded and wraps. Maybe use icons for skip and flag? Or move skip to bottom row? I think we can completely remove the flag functionality. I rarely revisit decisions - I can skip instead.
- Some context URLs lead to HTTP errors. Review these and see how to fix them.

In todo/

- Let's keep Apps/todo/ contents in Plutonium rather than in Dropbox. I don't think there is a need for it to be in Dropbox, is there?
- I'm not able to see the drag handle on started, completed, ... items. Nor move it to the top. I want to be able to drag any rows. Is there an issue if we enable this?

---

I ran `just deploy`. It seems fine.
In Today, add a section for tasks started onr in progress.
Clicking on the "Expired" filter (`#/done?f=expired`) doesn't actually do anything... I want to be able to see the expired items.
Make sure that expired items moved to the top of the list don't expire. One way is to use a rule saying, don't expire the top N items or some heuristic like that. That's how I intuitively operate on the @todo.md file anyway.
Deploy, clean up any code, config, setup, etc. that's no longer needed. Commit - including prompts.md.

<!-- claude --resume 135cea2a-df54-4b04-85ec-034ed3c6dde2 -->

## TODO app, 11 Dec 2026

<!--
cd ~/code/personal-apps/
claude --model opus --effort medium
-->

Implement the prompt in the last `<writing-block>` section in `~/Documents/chatgpt/TODO personal apps prompt.md` - line 1707, beginning "Build TODO in `~/code/personal-apps/`..."
The rest of the conversation has context. Feel free to research for what you need.
Implement, deploy and test.

---

Decisions for you:

- Let the dispatcher be manual. I don't want a timer on graphene.
- I'm OK with the 10-day rule.

It takes several seconds between when I make an edit in @todo.md on graphene and when it appears on the app. It needs to sync with Plutonium and then the app needs to then update the UI. This can lead to sync issues - in fact, there currently is a conflict. (I'd like you to resolve it without losing information, BTW.)

When I edit, I might save something part-way, e.g. malformed date, invalid Markdown, maybe mess up the ID temporarily, all kinds of things. We want the system to be robust to such issues.

The UI needs some changes.

- When I click on the "TODO" heading, could we make it go to the home page?
- Could the `#PREP` and other tags be more prominently colored?

When I click on a task, I should be able to:

- Edit directly in place without needing to click Edit.
- See buttons organized in a better way, e.g. state can be [Started | Partly Done] as a button group with the current
- See the delegation date, skip status and comments, everything ... then and there, and edit in place. We shouldn't have to have a second click that opens a popup to do stuff. How can we organize this well?
- For Delegate, I might delegate to Claude Code, Pi, or other agents - though ChatGPT, Claude are the most common. I don't need what to delegate to what, but the ability to pick what @ tag to add. So, maybe a typeahead or some component that lets me enter anything?
- The date picker is too complex. I'd simplify it a lot.
- "Defer..." doesn't feel like the right word. "Due" seems more appropriate. I think we'll just one date, and it may be an estimate (`?` or not) and it may be a deadline (`By`) or reminder (`On`). I won't use two dates. Restructure accordingly.
- History, Copy link can be a smaller buttons. Delete should be differentiated. It might help to have (colored) icons on these, and show only icons if there's less space?

When I mark a task as done, it moves, e.g. to the top. I want it to stay where it is, no matter what the sort order is. That way, I can change the state of the task, revert it as an accident, etc. Also, we should treat any reversal of task state within 5 seconds as an undo and not even save the history of that.

The "Your order" sort dropdown should probably be at the start of the filters, not the end. It should also be differentiated from the filters.

There are UI alignment issues. For example the checkbox next to "estimated" doesn't always appear next to it. "Show task" in the notification isn't vertically centered alongside the "Keep the file" and other buttons. There's no space below the "Rename device" button and it sits on top of the line below it. The timing button "Saturday - tomorrow" wraps to the next line - these buttons could be "7pm", "8am tom", "Sat 8am", etc. There are other such issues, I'm sure. Find and fix.

Use the spirit of these suggestions to think about how best to improve the app and revise accordingly and deploy.

---

In the "Skipped" reason, I tried typing but every time it saves, it resets the cursor to the start of the text box, I think. That breaks usability completely.

--- <!-- steering -->

Clicking on "Done" sjould be the same as marking the task complete, right? I don't think that's happening.
I'd like a field to enter a `#RESULT` comment. This is typically for completed tasks. It's sort of like `#SKIP` with a reason. I'd say it's done with a `#RESULT`.

--- <!-- steering -->

Clicking a task expands it. Clicking outside it should collapses it.
When opening a task, it right now makes the task editable and focuses on it immediately. Instead, it should make the task title editable only when I click on it again in the expanded view. Clicking outside should accept the edit.

--- <!-- steering -->

I'd rather not have this delay. Is it possible for this undo-like 5 second behaviour to work while still keeping the sync much faster, without delay?

<!-- claude --resume 3635e0f1-f3ba-4ce7-b329-4cf12eac9f03 -->

## Highlight writing blocks, 11 Dec 2026

<!--
cd ~/code/personal-apps/
claude --model opus --effort medium
-->

I think it'll help to highlight `<writing-block>` elements in the UI, maybe with a different color, so we can differentiate.
In a similar way, it might be worth formatting some of the other blocks - for ChatGPT and for Claude - more appropriately to make it easier to use.
Take a look - feel free to use CDP at localhost:9222 to inspect how ChatGPT / Claude render it - and revise accordingly.
There's another Claude Code instance running on this code base. Avoid conflicts with that.
Feel free to deploy and let me know when to test.

--- <!-- steering -->

I'd rather not collapse writing blocks with a "Show more"

<!-- claude --resume 8fa57c44-a55e-4732-bc5d-1d36df35f6db -->

## Improve usability, 09 Dec 2026

<!--
cd ~/code/personal-apps/
claude --model opus --effort medium
-->

- Could the UI - at least the desktop one - reduce the space on top? There's a nav bar, then "Cards | History | All categories" and then "Pending | Last hour ...". Three rows. Could these be two rows? Certainly on desktop, maybe on mobile? "Synced now" could be an icon. Cards / History could collapse into icons.
- The .category could be a bit more prominent. It's more important than I realized.
- Hyperlinks like `https://plutonium.tail87dc61.ts.net:8443/swipe/~/Documents/claude/Review%20model%20response%20prompt%20fragment.md` should actually be `https://plutonium.tail87dc61.ts.net/~/Documents/claude/Review%20model%20response%20prompt%20fragment.md`, i.e. relative to `/` instead of `.`.
- If they are hyperlinks /chat/ can deal with, like the link above, convert them into /chat/... links - and if it'll be easier to do this via a mechanism in /chat/ that accepts the filename instead of the session ID, feel free. Or in any other way - whatever is minimal, elegant, resource-light and code-light.
- If they are Markdown / JSON / JSONL / YAML / similar files, render them with syntax highlighting in a popup or new window. This might require some CORS magic, or maybe just a static HTML file served by Taildrive somewhere on Plutonium... think about what's needed and the best way of doing this safely.
  - If they have line numbers, e.g. `#L20` or `#L1-L10`, highlight those lines in the popup or new window.

--- <!-- steering -->

`ssh plutonium` works, if you need it.

---

On mobile, portrait view, I can't see the full question and the option or the comment. That's OK, but right now, the question and the option left - right, and I can see even less of them than I could if they were one below the other. Maybe one line for each? Or even allow the question and option in full? Category and question could be in the same line.

<!-- claude --resume abf26978-1a1a-4775-a249-9d27f0ad1143 -->

## Improve overall UI, 08 Dec 2026

<!--
cd ~/code/personal-apps/
claude --model opus --effort medium
-->

You are the owner and long-term maintainer of this codebase. Its design is up to you.
Read this entire project. Improve the UI of all apps, standardize what's required, fix what's broken, inconsistent, inefficient, or no longer needed.
Go ahead and implement the changes you're sure about and list the rest for me to review.

--- <!-- steering -->

In swipe/ swiping left goes to the next card, but I would expect swiping RIGHT to lead to the next card.

---

I ran `just deploy`. I noticed a couple of errors:

```
git ls-files -co --exclude-standard -z | tar --null -czf - -T - | ssh plutonium "C:\Windows\System32\tar.exe -xzf - -C C:\code\personal-apps.new"
ssh plutonium 'powershell -NoProfile -ExecutionPolicy Bypass -File C:/code/personal-apps.new/deploy/plutonium.ps1 -Mode Stage'
curl: (7) Failed to connect to 127.0.0.1:8769 after 0 ms: Could not connect to server
curl: (7) Failed to connect to 127.0.0.1:8769 after 17 ms: Could not connect to server
Windows staging passed. Logs: C:\Users\Anand\AppData\Local\Temp\personal-apps-0820872aeeaf4a419d64e7206691de1f
ssh plutonium 'powershell -NoProfile -ExecutionPolicy Bypass -File C:/code/personal-apps.new/deploy/plutonium.ps1 -Mode Install'
{
  "version": "0.0.1"
}
Rollback backup: C:\code\personal-apps.backups\20261208-132057-565
curl: (7) Failed to connect to 127.0.0.1:8768 after 0 ms: Could not connect to server
Application installed. Verify the existing 8443 origin before cutting over routes.
```

Also, in swipe/

- The popup "Comments saved" appears on top of "Next pending" and the comments and is distracting. Maybe make it appear elsewhere, subtly?
- How can I mark a decision as "Skip"? I'd like that as an option. Maybe alongside Flag?
- `?` should show keyboard shortcuts.
- Maybe use background color to differentiate pending vs resolved decisions?

Currently, https://plutonium.tail87dc61.ts.net:8443/ redirects to https://plutonium.tail87dc61.ts.net:8443/chat/
Instead it should redirect to https://plutonium.tail87dc61.ts.net/

--- <!-- steering -->

Let's pick a single palette of colors. Maybe via a single shared CSS file.
Fix the deployed index.html on Plutonium. I'm not sure what you meant by "is your copy" but do what's consistent and clean. Ignore any changes I made.
I've reloaded on all devices, so you can delete old migration code.
Feel free to move shared stuff under shared/ and revise code accordingly.
Not sure what port is using 8799 - check it out. I suspect it's related to ai-chat-viewer / tailrun since I don't intend running anything else important on Plutonium. Let me know and I'll decide what to do with it.
Let me know of any other pending decisions.

---

In swipe/ when we filter by pending, flagged etc. and it has no items, showing the current decision feels a little confusing. Maybe show that there are no decisions ... worded appropriately?
Could the history view be more concise? It's more for rapid scanning - i.e. listing decisions and my choice / status. Clicking it could lead to the card.

---

Run just deploy. Kill port 8799. Let chats and swipe share one setting for themes. Commit and push including prompts.md.

<!-- claude --resume 12d20ae1-61f1-4da2-984d-016c173ae2cc -->

## Improve swipe UI, 08 Dec 2026

<!--
cd ~/code/personal-apps/
claude --model opus --effort medium
-->

Here are my observations from using swipe/ (check prompts.md and `~/Documents/chatgpt/Gamify Productive Free Time.md` for context.)

- Swipe right / left isn't moving to the next decision smoothly.
- Let me know that I am on decision 3 of 35, for example. And how many were decided in the last hour. Allow me to click to filter by those.
- Add a bit more verbatim context rather than just a link to ChatGPT. I shouldn't have to click to expand and see the context either.
- Why do I need a sync now button? Can we either eliminate it or indicate when it is required and once it is synchronised we disable it or something? Ideally we should not even need a sync now button, just a status of when it was last synced and how many actions are pending for sync, maybe, and that too, very subtly.
- On mobile with a poor network, the choice I make isn't getting recorded sometimes. But this app should work even when I am offline and resolve conflicts on sync based on latest first, but recording any changes of decision.
- Improve the UI for the comments pop-up and the button sizing since some of the button rows spill over to two rows on mobile.
- On my mobile, I have enabled dark theme for all web pages on Edge, which means that there isn't that much of a difference between dark mode and light mode, but some of the UI elements may change slightly for the worse. Make sure that in any case, all UI elements are clearly visible as intended.
- In the history as well as the cards, show my comments if present without needing to click on the edit comment button. Ideally, I would like to just type comments directly without any edit comments button or popup.
- Position the previous and next buttons in a way that even if the text content grows or shrinks these buttons stay in the same position, allowing me to click next or previous repeatedly by tapping the same spot.
- Allow me to jump to the next pending decision.
- On mobile, with the current font sizes, showing the two options as cards side by side is actually a little hard to read since there are too few words per line.
- Maybe place the equal button between the two options so it is easier for me to spot it.
- The intended purpose of Archive was to "flush" decisions made so far in a session and just focus on the rest. But I might need to revisit those. What's a good design for that, since Archive is a bit confusing to me now?
- Some decisions, I want to flag off to revisit. Maybe allow me to toggle a flag on those.

---

The =Equal can be less wide while in horizontal layout, maybe covering the same full height as both adjoining cards?

---

The "Apps" link on the top right feels ugly. You can remove or move it. Also, feel free to replace the aesthetics with what you believe looks good.

---

Squash all commits in this session into one (including this prompts.md). Deploy and sync (pull) on plutonium.

## Create personal-apps - swipe, 08 Dec 2026

<!--
cd ~/code/
codex --model gpt-6.2-sol --config model_reasoning_effort=medium
-->

````markdown
You are running from `~/code/` on Graphene, deliberately outside the repository being renamed.

Read `~/Documents/chatgpt/Gamify Productive Free Time.md` for context.
Read `~/code/ai-chat-viewer/AGENTS.md` if present, and follow its instructions.

Inspect both machines and GitHub before renaming. Preserve uncommitted changes. Rename the existing repository and local checkouts in place, rather than cloning or recreating them.

After renaming, use `~/code/personal-apps/` as the project directory for all subsequent work. Keep the Codex session's working root at `~/code/`.

Use the existing SSH access from Graphene to Plutonium for remote deployment and verification. Request elevated permissions only where required.

---

# Personal Apps: extend AI Chat Viewer and build Swipe

You own the architecture and long-term maintainability of this project. Keep it simple, lightweight, secure, and easy to extend. Read the existing codebases and configurations before modifying anything.

## 1. Context

Inspect:

- `~/code/ai-chat-viewer/`
- `~/code/tailrun/`
- `~/code/scripts/setup/windows.md`
- Relevant Graphene setup and deployment files.
- Live Tailscale Serve configuration, Windows scheduled tasks, systemd user units and GitHub repository configuration.

Both Graphene and Plutonium are accessible. Plutonium is the always-running canonical server.

Use relevant skills, including code, design, interactions and verification-gate.

## 2. Rename AI Chat Viewer to Personal Apps

Rename the existing `sanand0/ai-chat-viewer` GitHub repository to `sanand0/personal-apps`, preserving history, issues, visibility and existing settings.

Rename the local checkouts on Graphene and Plutonium and update Git remotes, configuration, deployment scripts, documentation, scheduled tasks, systemd units and relevant external references.

Check for naming collisions and uncommitted work before doing this. Preserve existing data, configuration and state. Do not create a replacement repository or discard history.

The existing AI Chat Viewer becomes the Chats application within Personal Apps.

Preserve its current features, canonical URLs, offline storage, reading positions, highlights, stars, synchronization, Graphene mirroring, failover and Edge Read Aloud behavior.

Avoid unnecessarily rewriting working code.

## 3. Hosting and routing

Reuse the existing Python server listening on Plutonium at `127.0.0.1:8768`. Do not introduce another always-running application process, database service, container or reverse proxy.

Use the following architecture.

| URL | Handler |
|---|---|
| `https://plutonium.tail87dc61.ts.net/` | Personal Apps homepage |
| `/~/` | Existing direct Tailscale Serve home-directory file server |
| `/chats/` | Redirect to Chats on port 8443 |
| `/swipe/` | Redirect to Swipe on port 8443 |
| `/tailrun/` | Redirect to isolated Tailrun origin |
| `https://plutonium.tail87dc61.ts.net:8443/chats/` | Chats application |
| `https://plutonium.tail87dc61.ts.net:8443/swipe/` | Swipe application |

Tailscale Serve supports more-specific path mounts overriding the root mount. Preserve `/~/` as a direct Tailscale file mount, with requests bypassing our Python server entirely. Allow future direct file mounts in the same manner.

The current home-directory file server serves HTML without restrictive CSP, so arbitrary HTML under `/~/` can potentially execute JavaScript with port-443 origin privileges.

Therefore:

- Use port 443 for the static homepage, direct file mounts and application redirects only.
- Keep Personal Apps' actual application UI and data APIs on port 8443, preserving existing Chat Viewer browser storage.
- Preserve relevant paths and query parameters when redirecting application URLs.
- Move Tailrun to a separate HTTPS origin, preferably port 10000, preserving its `/tailrun/` mount and existing functionality. Find and update clients using the old command API directly. Do not retain a command execution API on the file-server origin.
- Ensure the Personal Apps server distinguishes the port-443 homepage origin from the port-8443 application origin. Do not expose application data APIs through port 443.

Namespace application-specific APIs under the corresponding application path wherever practical. For example:

- `/chats/api/index`
- `/chats/api/state`
- `/chats/api/c/<id>`
- `/swipe/api/deck`
- `/swipe/api/events`

Keep existing Chat Viewer API endpoints working during migration so that installed clients and cached application versions do not break. Avoid unnecessary permanent duplication.

Verify that the architecture works with the installed Tailscale version and forwarded Host headers. Adapt if necessary while preserving the security boundaries and minimizing operational complexity.

Retain Tailscale identity allowlisting, exact Host validation, loopback binding, strict CSP, same-origin write validation, request limits and safe rendering of untrusted content. Never enable Funnel.

Back up the current Tailscale Serve configuration. Do not reset or remove unrelated mounts.

## 4. Homepage

Create a lightweight static HTML launcher at `https://plutonium.tail87dc61.ts.net/`, managed in the Personal Apps repository.

Title it "Anand's Apps".

Keep a simple JSON configuration near the top of `index.html` that I can easily edit to add, remove, modify and reorder applications, folders and other shortcuts.

For example, use an embedded `application/json` script element containing data like this:

```json
{
  "Apps": [
    {"name": "Chats", "url": "/chats/", "icon": "messages-square", "description": "Read and listen to AI conversations"},
    {"name": "Swipe", "url": "/swipe/", "icon": "layers", "description": "Make decisions"},
    {"name": "Tailrun", "url": "/tailrun/", "icon": "terminal", "description": "Run tools and commands"},
    {"name": "Files", "url": "/~/", "icon": "folder-open", "description": "Browse Plutonium"}
  ],
  "Folders": [
    {"name": "Documents", "url": "/~/Documents/"},
    {"name": "Code", "url": "/~/code/"},
    {"name": "Dropbox", "url": "/~/Dropbox/"},
    {"name": "Downloads", "url": "/~/Downloads/"},
    {"name": "Notes", "url": "/~/Dropbox/notes/"},
    {"name": "App data", "url": "/~/Dropbox/Apps/"}
  ]
}
```

Treat this as an illustrative schema. Simplify it if useful.

Render responsive cards and compact folder shortcuts from the configuration using a small amount of vanilla JavaScript and CSS. Use local icons, with no CDN or external dependencies.

Keep optional metadata optional. Allow new groups and external URLs without code changes.

Make the configuration the only section I normally need to edit. No build step, database or configuration editor.

Allow updating the deployed homepage without restarting the application server. Document the exact file I should edit and how to preserve those edits across deployments.

## 5. Application architecture

Use one independent directory per application, a shared lightweight Python server and small reusable client-side modules where justified.

An illustrative structure:

```text
personal-apps/
  server.py
  home/
    index.html
    style.css
    app.js
  shared/
    db.js
    sync.js
  chats/
    ...
  swipe/
    index.html
    app.js
    style.css
    sw.js
    manifest.webmanifest
  deploy/
  tests/
  justfile
  README.md
  prompts.md
```

You may choose a simpler structure based on the existing code.

Generalize synchronization, authentication, routing and static serving rather than application-specific business logic.

Adding a future application should require little more than adding a directory and registering its routes. Do not build a speculative framework.

Prefer vanilla JavaScript, CSS, native browser APIs and Python's standard library. Use existing dependencies when they solve a real problem.

## 6. Swipe

Build Swipe as an offline-first PWA optimized for short train commutes and laptop use.

Show one decision card at a time, with a concise question, two alternatives, optional supporting context, Markdown, images, source references and an optional reveal after answering.

Implement:

- Swipe left or tap the left option to choose A.
- Swipe right or tap the right option to choose B.
- Equal: both options are equally acceptable.
- Skip: move the card to the end of the queue, not permanently discard it.
- Undo: reverse the previous action, including across reloads where practical.
- Comment: add or edit a comment independently of the selected answer. Support comment-only responses and native keyboard dictation.

Provide equivalent keyboard shortcuts on laptops. Keep shortcuts inactive when typing.

Make interactions fast, forgiving and satisfying. Provide clear feedback for a successful choice. Support reduced-motion preferences and accessible touch targets. Keep the screen uncluttered.

Use one continuous queue with category filters. Make filters extensible, based on card metadata, without building an elaborate taxonomy or configuration framework.

Include a lightweight history view where I can see and revise past answers and comments.

Show remaining questions and synchronization status. Avoid streaks, artificial XP, leaderboards and unrelated game mechanics.

Do not build clone scoring, agent execution, prediction analytics, an agent CLI or voice transcription in this release.

## 7. Human-readable data

Use `~/Dropbox/Apps/` for canonical human-readable application data, outside the Git repository.

The initial Swipe structure is flat:

```text
~/Dropbox/Apps/
  swipe/
    pending.jsonl
    decisions-2026-12.jsonl
    decisions-2027-01.jsonl
    media/
```

Future applications may have their own directories alongside `swipe/`.

Use:

- `pending.jsonl`: one compact JSON object per card.
- `decisions-YYYY-MM.jsonl`: append-only human-readable decision events, partitioned monthly.
- `media/`: optional local attachments.

Prefer concise field names and omit unnecessary metadata. Document the schema with examples.

For example, a pending card could look like:

```json
{"id":"wrap-001","category":"Writing","question":"Which year-end article first?","a":"Things that surprised me","b":"Decisions I changed my mind on"}
```

A decision record could look like:

```json
{"id":"evt-001","card":"wrap-001","time":"2026-12-08T09:42:00+08:00","question":"Which year-end article first?","answer":"Decisions I changed my mind on","comment":"Include personal examples."}
```

These are illustrative. Include the metadata necessary for correct synchronization and revision handling.

Use stable card IDs, option IDs, revisions and unique event IDs. Store the question, selected answer text, comment and sufficient context in decision records so they remain understandable independently of the current pending file.

Support optional category, tags, Markdown context, sources, media and reveal fields.

Agents and humans may edit pending questions using ordinary text editors. File order determines initial queue priority. The application derives queue state from the pending cards and events.

Avoid having browsers and agents rewrite the same canonical file. The Plutonium server is the sole writer of decision events. Agents may edit the pending file, read decisions and generate revised cards.

Use atomic replacement for pending-file updates. Detect invalid JSONL, duplicate IDs, partial writes and Dropbox conflicted copies. Preserve the last valid deck and report problems rather than silently dropping data.

Account for concurrent pending-file edits by agents on different machines. Do not silently resolve Dropbox conflicts by discarding one version.

A substantive edit to a question or its options must not silently reinterpret a previous answer. Pin answers to card revisions.

Undo, skip and comment edits must preserve enough history to reconstruct what happened.

Record decisions only. Do not execute instructions embedded in cards, comments or answers.

Use text files as the canonical database for Swipe. An in-memory or disposable derived index is acceptable if needed. Do not use a binary database as the sole source of truth.

Preserve Chat Viewer's existing SQLite database. Do not migrate it to text files merely for consistency.

## 8. Offline and cross-device synchronization

Reuse the proven local-first patterns in AI Chat Viewer wherever appropriate.

Use IndexedDB for local data, a durable outbox and synchronization cursors. Every interaction must be persisted locally before being considered successful.

Use scoped service workers, versioned app-shell caches and prefetch the entire active deck, including required attachments. Avoid network dependencies during play.

Attempt synchronization:

- Immediately after local edits, with a small debounce where appropriate.
- On app launch and foregrounding.
- On network reconnection.
- Periodically while the application is active.
- Via service worker Background Sync where supported.

Use backoff and bounded timeouts on failures. Do not depend exclusively on browser online status or Background Sync availability.

Synchronize at the earliest available opportunity. Upload pending events and download server changes incrementally. Detect updates to the pending file from Dropbox without requiring a server restart.

Avoid overlapping requests, duplicate writes and full history downloads when unnecessary.

Use stable event IDs for idempotent retries. Do not acknowledge an event until its canonical storage is durable. Never discard an outbox event before acknowledgment.

Use a reliable server-side ordering and cursor mechanism that can be reconstructed from the canonical text files after a restart. Avoid relying solely on client clocks or file modification timestamps.

Support concurrent offline activity on mobile and laptop. Preserve conflicting answers rather than silently losing either. Define deterministic reconciliation, targeted undo and a simple way to inspect conflicts.

Ensure synchronized skip ordering, comments, revisions and answered-card state.

Dropbox handles subsequent file replication between machines. Do not attempt to synchronize browser IndexedDB files through Dropbox.

Keep synchronization reusable for future Personal Apps. Generalize only the parts actually shared by applications.

## 9. First real deck

Populate the pending queue with about 30–40 useful binary decisions based on my current work.

Read recent original conversations, transcripts, pending work, notes and research. Use `~/code/scripts/context.py` for candidate discovery, then verify important claims against the original sources.

Look at:

- `~/Dropbox/notes/@todo.md`
- `2026-wrap-shortlist.md`
- `2026-wrap-reversals-and-surprises.md`
- `2026-wrap-and-ambition-pilot.md`
- Recent preference proposals.
- TDS course and project discussions.
- Synthetic survey research.
- Innovation team and Dot discussions.
- `demos.md`, `ai-bottlenecks.md`, `pre-guess.md` and `daily-predictions.md`.

Do not simply turn to-dos into yes/no questions. Prepare competing drafts, specific proposals, useful comparisons and interesting research questions before asking for judgment.

Exclude completed or superseded decisions. Prefer real alternatives that I can distinguish quickly and whose choice has meaningful implications.

Mix categories to make the queue engaging.

Save a reusable evening deck-generation prompt in the repository. It should read previous decisions, retain unanswered relevant cards, revise stale questions and add new ones directly to `~/Dropbox/Apps/swipe/pending.jsonl`.

It should learn from skips, equal judgments and comments to improve future question quality.

Do not schedule it yet.

## 10. Deployment discipline

Keep application service workers scoped to their applications. Migrate the existing root-scoped Chat Viewer service worker carefully without losing offline behavior, IndexedDB data or installed-PWA compatibility.

Preserve separate working and deployed copies, as AI Chat Viewer currently does.

Make deployment idempotent and reversible. Back up the database using a consistent SQLite backup, existing configuration, scheduled-task definitions and Tailscale routing before migration.

Stage and test the new server before changing production routes. Preserve Chat Viewer's data and behavior throughout.

Update `~/code/scripts/setup/windows.md` and relevant deployment documentation.

Keep private data out of Git. Ensure application data, media and decision history are not accidentally exposed through public hosting.

## 11. Verify and deploy

Test at least:

- Existing Chat Viewer functionality and reading-state synchronization.
- Compatibility with previously installed Chat Viewer clients.
- Existing Tailrun workflows on the isolated origin.
- Root launcher, JSON configuration edits and folder shortcuts.
- Direct `/~/` routing without hitting the Python server.
- App URL redirects, namespaced APIs and origin isolation.
- PWA installation and offline launch.
- Offline voting, skipping, equal, commenting, undo and history.
- Sync after reconnection, reload and server restart.
- Duplicate requests and interrupted uploads.
- Simultaneous edits from two offline devices.
- Card revisions and agent edits to the pending file.
- Corrupt and conflicted Dropbox files.
- JSONL recovery after an interrupted write.
- PWA upgrades with outstanding unsynchronized events.
- Markdown and HTML injection attempts.
- Attempts to access application APIs from port 443 or the Tailrun origin.
- Deployment rollback.

Run existing tests as well as new focused tests. Verify the actual deployed URLs over Tailscale.

Test on real mobile and laptop browsers when available; explicitly identify any device tests that require my participation.

Deploy only after the migration and regression checks pass.

Report:

- Final URLs and architecture.
- Repository, configuration and data paths.
- Code changes and test results.
- How to edit the homepage shortcuts.
- How to generate tomorrow's deck.
- Remaining limitations.
- Exact rollback instructions.

Do not claim tests succeeded unless they were actually run.
````

---

What is C:\code\personal-apps.live and why do I need that?
FYI - I've removed the prompt you added to `~/code/personal-apps/prompts.md` and will run it from elsewhere, e.g. ~/code/blog/pages/prompts/ maybe. Ignore it for now.
I prefer using swipe and arrow keys to browse cards, i.e. navigate left and right, rather than make the choice. Making the choice can be via click, which should highlight the choice.
So, we could have a box on the left, clickable, and clicking on it clearly, visually highlights it as the chosen one. (Don't use differentiated colors right now - keep the backgrounds of both cards the same if unselected. Use color / highlight for identifying the selected cards.)
Make it easy for me to toggle navigating only among pending decisions vs all decisions in the session. Add an option to "Archive (A)" which will remove it from the list of decisions.
We can remove "Skip (S)".
So, I'll swipe right, see the next decision, click one, or equal. Swipe right. Then go back to the previous, click a different option, swipe right, toggle the "Pending", swipe left and I'll see the previous undecided one (or nothing, just stay there, if there was nothing undecided before), toggle "Pending" off, swipe left, see the decision I changed a short while ago, click Archive, and then it vanishes even from the Pending list.
In the history, I should be able to Archive / Unarchive decisions, apart from changing them.
For the decisions, use the actual decisions in `~/Documents/chatgpt/Gamify Productive Free Time.md`, like "Which year-end article should I develop first?" "Things that surprised me" or "Decisions I changed my mind on" - that set of questions was very good.
Do I really need recovery data? If there is content in this repo that I don't need in the long run, keep them all in a separate un-committed repo on graphene with a README.md and I'll delete the directory later.

--- <!-- steering -->

Also allow me to "Undecide" on any card or in history.

--- <!-- steering -->

Include the prompts.md I'm editing when you commit.

---

I've cleared out decisions-2026-12.jsonl, i.e. removed all my decisions. Now I get a HTTP 403 on events?since=22.
How do we design this to be more robust, i.e. if I'm running a few tests and I decide to delete a few rows, the app should still work.

<!-- codex resume 01a2536b-be0a-7e20-abb6-4eea45aa8c8b -->

## UI corrections, 07 Dec 2026

<!--
cd ~/code/ai-chat-viewer
claude --model opus --effort medium
-->

A few corrections: J, P, N, K (caps) should move to the previous/next chat, not message.
The star moving on hover isn't great. How can we have the star, unread count, and the 3 dots all co-exist seamlessly, while still not taking up space, and the star being prominently visible (a bit smaller is OK)? Maybe some overlap is fine, since the chat title text doesn't come all the way to the end?

<!-- claude --model opus --effort medium --resume 22ced261-95f2-450b-b047-f88305e2ee43 -->

## Improve UI, 07 Dec 2026

<!--
cd ~/code/ai-chat-viewer
claude --model opus --effort medium
-->

On desktop, there isn't enough space in the sidebar to see the title. Too much space is taken up by the "new", star, drag, icon, 3 dots, etc.
Could we reduce this? For example background color could subtly indicate Claude vs ChatGPT. I don't need the word "new" in the pill.
Maybe dragging the item itself will suffice and I don't need a seperate drag handle? Or is that a bad idea?

Also, I'd like to see how many are starred. Maybe show that in the "Starred" filter, like we show for unread? But that also takes up space... but maybe that's OK because I can scroll horizontally? And we're doing that, maybe All should have a count as well as the rest?

I'd like to easily be able to mark all read. On mobile, maybe a swipe left or right to do that?

The popups show too many things and it's hard to find stuff. Maybe remove a few I won't need as much? Or, better yet, organize it better? Or both?

In fact, I don't use the bookmark feature AT ALL, and that can be completely removed.

You are the owner and long-term maintainer of this codebase. Its design is up to you.
Read this entire project. Find everything that’s broken, inconsistent, inefficient, or no longer needed.
Fix what you’re sure about and list the rest for me to review.

--- <!-- steering -->

Change keyword shortcuts. I prefer:

p, j: previous prompt
n, k: next prompt
P, J: previous message
N, K: next message
u: mark as unread
r: mark as read.

No shortcut for Prompts mode.

---

Looks good. I ran `just deploy`.
Go ahead and delete the old bookmarks data and old pins.
Merge updated and unread.
Move the offline filter to the status filter.
Run `just deploy`.
Remove any redundant files, code, data, configs, etc.
Commit and push.

---

Starred items should show the star more prominently. The earlier size was useful, actually.

---

Yeah, starred before the 3 dots is better.

<!-- claude --resume eb07e145-bd97-44b8-9a7d-bf0cc71cd362 -->

## Improve UI, 04 Dec 2026

<!--
cd ~/code/ai-chat-viewer
codex --model gpt-6.2-sol --config model_reasoning_effort=medium
-->

On mobile, when I change scrolling direction, the page jumps. If I swipe to move down and swipe again to move down and so on, it's fine. But at any point I swipe up, it jumps after the swipe up. Similarly for the reverse operation. Fix this.

Allow swiping to mark as read or unread. Provide a menu in the list to do this and other operations using the mouse.

<!-- codex resume 01a24043-168f-7881-ab4a-7872149249bb -->

## Sync via git, 04 Dec 2026

<!--
cd ~/code/ai-chat-viewer
codex --model gpt-6.2-sol --config model_reasoning_effort=medium
-->

Currently, ai-chat-viewer uses `just deploy` to sync from graphene to Plutonium.
But I've modified Plutonium so that ~/code/ai-chat-viewer on Plutonium is a git clone of this repo.
Elegantly and minimally modify `just deploy` to files over without breaking the git repo on Plutonium;
and when we later commit and push, and pull on Plutonium, it should work without errors.

<!-- codex resume 01a23ea3-3c02-7d51-9bbe-dfecfde77b23 -->

## Shortcut for original chat, starred, and views, 02 Dec 2026

<!--
cd ~/code/ai-chat-viewer
codex --model gpt-6-luna --config model_reasoning_effort=high
-->

Add an intuitive, guessable keyboard shortcut that, when pressed from a chat, will open the original chat link on ChatGPT / Claude in a new tab.
It's effectively the same as clicking the "Open in ChatGPT / Claude" link, but more convenient.

---

Add a keyboard shortcut to switch to the "Starred" view.
Also make sure that the views and filters are bookmarkable, minimally.
Implement this in the most elegant, lightweight, canonical, modern way.

---

Convert `*` into a TOGGLE for starred messages. If `f=starred`, remove it. Else set `f=starred`.

<!-- codex resume 01a23539-d39a-7f70-9300-35fc2710db7e -->

## Change app URL,02 Dec 2026

<!--
cd ~/code/ai-chat-viewer
codex --model gpt-6-luna --config model_reasoning_effort=high
-->

This app is deployed at `https://plutonium.tail87dc61.ts.net:8443/app/`.
Instead, ensure that it gets deployed at `https://plutonium.tail87dc61.ts.net:8443/chats/`.
Deploy and verify.

<!-- codex resume 01a2352a-398d-7873-baa0-df620415f96d -->

## Handle Rich Text, 01 Dec 2026

<!-- Read Aloud for ai-chat-viewer: https://chatgpt.com/c/6b0e3e9f-7ed0-83ec-b72e-d904baf44f60 -->

<!-- Tue 1 Dec 2026, 4:29 PM SGT -->

I implemented it, but there are still issues.

For example, see `~/Documents/chatgpt/` for the chat with the ID 6b0d43c2-8eac-83ec-b223-985909903da2.
How could the `<box>`, `<card>`, etc. be better converted to Markdown (even suited for audio listening)?

Maybe the `chatcli backup` Markdown conversion mechanism (which also needs to be consistent with ~/code/chatgpt-to-markdown/) should improve?

Analyze a few conversations. See how best to factor this in.

---

Proceed with the implementation. Test it. Keep it ready for npm publishing as the next version.

## Improve Read Aloud, 01 Dec 2026

<!--
cd ~/code/ai-chat-viewer
codex --model gpt-6.2-sol --config model_reasoning_effort=high
-->

Implement the prompt that begins with `<WritingBlock id="58219"...` from `~/Documents/chatgpt/Read Aloud for ai chat viewer.md`.

---

Clean up redundant code / files and commit.

--- <!-- steering -->

... including prompts.md which I edited.

<!-- codex resume 01a2307e-0a72-7763-a431-6368d3a5d72a -->

## Allow stars, 30 Nov 2026

<!--
cd ~/code/ai-chat-viewer
claude --model opus --effort medium
-->

Allow "Star"ing a message in the Chats list - ideally as an icon I can click to toggle. Add a filter for "Starred" before "Unread".
"Star" should serve the same purpose as "Pin" - i.e. making sure the chat is available offline on the device. So replace "Pin" with "Star" in the UI and code.
"Star"red messages should be shared across devices.

---

Don't show a popup after star-ring.
Allow re-ordering conversations in the "Starred" view by dragging. Make sure it's smooth when dragging even across long distances and intuitive, i.e. it's clear where it'll end up if I drop it now.

<!-- claude --resume a1051cda-2013-4ed7-a4d7-9d51edf2ef84 -->

## Initial draft, 30 Nov 2026

<!--
cd ~/code/ai-chat-viewer
claude --model opus --effort high
-->
<!-- Source: https://chatgpt.com/c/6b0d55bc-5480-83ec-9d0e-12bafd863631 -->

I'd like to create a AI agent chat viewer as a mobile-friendly responsive PWA to view conversations I've had with ChatGPT, Claude, and in the future, perhaps Gemini, Codex, Claude Code, etc.

Why not the ChatGPT / Claude app?

A. I often read several agent conversations in parallel and when I switch between them on the app, I lose the position, which makes scrolling hard.
B. The app doesn't let me use Edge's excellent Read Aloud capability and its own read aloud truncates long conversations and doesn't allow me to jump.

Why not just Edge on mobile?

A. Offline capability. I'd like to cache conversations in the browser for a week since most recent use.
A. Switching tabs is hard on mobile. I'd rather have single PWA that stores the position I'm reading and let me switch between tabs.

How would it work?

Plutonium and Graphene have my ChatGPT and Claude chats saved as Markdown in ~/Documents/{chatgpt,claude}. Use Graphene as the primary source and Plutonium as the fallback. I would like a well-designed Markdown viewer that lets me browse these chats, sort by name, last updated date, filter by filename, etc. (No searching in file contents required for now.)

Create a separate repo at ~/code/ai-chat-viewer/ and deploy it on both machines. Use one canonical PWA URL (https://plutonium.tail87dc61.ts.net:8443/) via Tailscale Serve. Keep it on a separate browser origin from Tailrun for security (Tailrun can execute arbitrary commands). On Graphene, use Tailscale Serve to expose static files directly, without another long-running server. On Plutonium, use a minimal loopback-only Python HTTP service behind Tailscale Serve to serve the app, route content requests and sync reading state.

On both machines, expose only the required Markdown files from ~/Documents/{chatgpt,claude} via read-only static routes (serve as inert data, not executable HTML). Generate a JSON index with stable conversation IDs (independent of host), filenames, source, URLs, last modified timestamps and sizes. Refresh it periodically (say, every minute), writing atomically and only if changed. Prefer Graphene when available. Fall back to Plutonium quickly if Graphene is offline or a file is missing. Don't replace a newer cached conversation with an older replica; indicate source and freshness. Keep the browser on the canonical URL regardless of source. Restrict access to my authorized tailnet identity/devices, allowlist upstream routes, and don't commit conversation data to Git.

Fetch the index and conversations via same-origin HTTP requests over HTTPS. Keep Markdown parsing, rendering, filtering and search client-side. Use a service worker for offline app access and IndexedDB for data and local reading state. The only write API should sync reading state. No browser file access APIs or mobile filesystem synchronization.

It should be efficient AND work offline. So, pre-loading filenames, caching the index and updating only what's changed since, caching loaded chats, showing the cached version and checking for updates in the background, etc. should be factored in.

It should store my reading position for each chat that's in the cache. If I switch back to that chat, I should be able to continue from where I left off.

It should be very easy for me to switch to another chat by just clicking somewhere, searching as I type (use fuzzy matching like VS Code, so "coD WRi mt" should match "Write Codex Prompt.md" - but with the best matches first, earlier matches preferred), sorting as required, picking from my most recently viewed chats, etc.

By default, all user and agent messages should have a maximum height of say 4-5 lines, and a visual AND verbal indication of how large they are, and allow me to click to expand. I should always be able to click somewhere to quickly collapse that section, jump to its top or bottom, select just that message - to copy, or read aloud just that section.

Thinking sections (`<details>`) should be collapsed by default and allow me to toggle them.

It should be very fast and efficient on mobile - I should be able to smoothly scroll across conversations with hundreds of messages in a second.

Additional requirements, roughly in priority order:

- Track unread messages and show what's changed since I last opened a conversation. Let me filter to unread / updated conversations and mark them as read/unread.
- Store reading positions by message and paragraph, not pixel offsets. Preserve these even when the file changes, I resize the window, change font sizes, or the content cache expires. Also remember expanded/collapsed sections.
- Never jump automatically when new messages arrive. Just show a clickable "4 new messages" indicator.
- Support 3 reading modes: Scan (all messages collapsed), Read (agent responses expanded, user prompts collapsed), and Prompts (just my questions).
- Let me navigate via a list of my prompts, jump to previous/next prompts, and return to where I was before jumping. Perhaps show the current prompt (partially, if long) in a compact sticky header.
- Show the 3-4 most recently viewed conversations as easily accessible tabs. Support VS Code-style Ctrl+P / Ctrl+Tab equivalents on desktop. Fuzzy search should match words in any order, tolerate minor typos, and prefer word beginnings and consecutive matches.
- Show estimated reading/listening time per message and conversation, excluding thinking, code and tool logs. Visually indicate how much content is hidden.
- Have a clean "Listen" view that renders the current response, all unread responses, or the entire conversation as a plain HTML article for Edge Read Aloud, without distracting UI elements.
- Test Edge Read Aloud on my mobile, especially in installed PWA mode, offline, with selected text, and with very long conversations. This is a critical requirement. Don't build a custom TTS engine unless required.
- Prefer `content-visibility: auto` over virtual scrolling initially, since the latter may interfere with Read Aloud, text selection and browser Find. Parse Markdown off the main thread if required. Benchmark on large conversations.
- Cache the entire file index indefinitely, conversation contents for 7 days since last access, and reading state indefinitely. Let me pin conversations for permanent offline access. Prefetch recently viewed/updated conversations.
- Never block me if Plutonium is unavailable and cached content is available. Show cached content immediately, check for changes when possible, and indicate freshness unobtrusively.
- Let me open the original conversation in ChatGPT / Claude directly to continue chatting.
- Let me bookmark individual messages, copy prompt + response pairs (as text or Markdown), and deep-link to specific messages.
- Support a Results Only mode that hides intermediate agent messages, tool calls and thinking. This will be particularly useful for Codex / Claude Code.
- Let me adjust font size, line spacing, reading width and theme. Optimize for reading (think Kindle rather than chat bubbles), with large, thumb-friendly controls.
- Sync reading positions, read/unread status, bookmarks and expanded/collapsed state across devices via a small SQLite store on Plutonium. Save changes locally first, sync in the background (debounced), and retry after reconnecting. Merge per conversation/field using last actual user edit, not last sync time, so stale devices don't overwrite newer state. Use host-independent IDs and protect the write API against unauthorized and cross-origin requests.
- Have a unified unread feed across agents that I can read or listen to continuously. E.g. listen to everything the agents have completed since yesterday on my morning walk.
- Let me highlight interesting passages and export these with their source references as Markdown.
- Define a minimal common conversation format with stable IDs and source-specific parsers to make adding new agents easy.
- Keep everything private and local-first. Bundle dependencies, sanitize rendered Markdown/HTML, and avoid loading external resources automatically.

Optimize for < 100 ms cached conversation switching, < 50 ms fuzzy search across 10,000 filenames, and smooth scrolling across 500+ messages. Test with my actual conversations.

Don't add AI summaries, embeddings, full-text search across conversations, chat APIs, or other complexity for now.

You are running on graphene. Develop at ~/code/ai-chat-viewer/. Use my existing browser/CDP and development tools to test. Deploy to Plutonium via `ssh plutonium`.

Keep the code cross-platform (Linux/Windows). Automate repeat deployments with a single command. Reuse my existing Tailscale and startup mechanisms.

Test against the actual deployed HTTPS URL early, particularly service workers, offline caching, reading-state sync and Graphene-to-Plutonium failover. Simulate Graphene being unavailable without disconnecting my machine.

Keep machine-specific configuration outside the application code.

Feel free to check `~/Documents/chatgpt/Design AI Chat Viewer.md` for additional context.

---

The serif font used in the list of chats doesn't look good.

---

Can we eliminate an every-minute re-index, e.g. by updating `~/code/scripts/chatcli backup` - which, apart from a manual export of the backup, is the only script that updates ~/Documents/chatgpt/ - and similarly with `claudecli`?

How can we set it up so that it runs at https://plutonium.tail87dc61.ts.net/chat/ - in the most elegant, minimal, resource-efficient way possible?

When filtering the list of chats, respect the sort-by filter. For example, if I type "tds" and it's sorted by updated, sort by the most recently updated conversations matcing "tds". Include "Relevance" as a sorting option, but "Updated" is the default. Think about how I'm likely to use this (e.g. words or word fragments in the title I remember, so I wouldn't want my search words split) and implement.

---

Clean up any redundant files / code. Commit (including prompts.md).

---

The 4 recent tabs at the bottom aren't a great interface. It keeps jumping around. I had assumed they're like browser tabs, but clearly not.
This may not be the best paradigm. What's a better interface? Maybe a popup that shows the most recently visited conversations? Something else?

Also, Read Aloud works directly because I created a shortcut to Edge rather than installing it as an app. So, if you think it's worth removing some of the Read Aloud additional functionality to simplify the app, we can do that.

<!-- claude --resume 620c08b0-da47-481e-8951-29ea970ef233 -->

---

I need a way of deferring TODOs so they don't appear until I need them later. Maybe just setting a future start date will do the trick? Of course, I need a view where I can see them.

What I mean is, instead of `- [ ] 18 Dec 2026. I need a way...` if I said `- [ ] 20 Dec 2026. I need a way...` it wouldn't appear on my TODOs until 20 Dec 2026.

Also, the current set of filters: P0-P1, Dated, Overdue, etc. are completely unused. Here's what would be useful for me: a dropdown to pick the state (Pending, Overdue, Started, Partial, Skipped, Completed, Expired, ... did I miss any?), a dropdown to pick the #tag, a dropdown to pick the @tag. That means we can get rid of the "Done" tab.

The filters are very slow. How can we dramatically speed it up? In fact, this should work offline, in case it's the network that's slowing it down. If it's happening on the client, it should be WAY faster.

Right now, there's no way to set the date for the deferred TODOs except by typing it in. Let's do this. The Date can be None | Remind | Due, right? Let the "None" represent the date. So:

- 20 Dec 2026. ... This is a "None" date and is deferred if it's in the future. I can change it just like other dates. Instead of None, let's call it "Start".

The convention for Remind and Due can remain the same.

We might need to update pending-actions.md accordingly.

[Claude Duet task](https://claude.ai/duet?pane=tasks&task=u84c75275ea65a71899d9b334ff62dcfe)

## Flows, 30 Dec 2026

<!-- Claude chat. The earlier prompts are in ~/code/scripts/prompts/flow.md -->

Yes, fix the comparison in call, merge the flow into main, push into GitHub, proceed with the two-way page. graphene (LocalMCP2) is available for about 10-15 minutes.
