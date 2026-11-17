# Round check (session 27): R26's failed and blocked items, after B18

Part of the zgx move's notes; the index is `docs/zgx/HANDOFF.md`. **Read `R26-in-app-check.md` whole first:** its Rules, Paths, Start, item texts and End stand word for word unless this file says otherwise. Its "Result" section is R26's outcome; don't repeat its PASSes.

The round's one in-app check (memory `in-app-check-by-haiku`): a Haiku 5.5 subagent at high effort drives the app; the planning session checks every claim against the evidence before anything counts. **The installed Daemon is closed** (the user, session 27; the planning session stopped it on their word) — check with a process list that nothing runs from `C:\Users\dashi\AppData\Local\Programs\Daemon\zeron.exe`; if something does, stop and ask.

## What changed since R26 (the fixes this check tests)

- Engine and zgx built by the planning session at `28a0aba9` (`target\debug\zeron-engine.exe`, `apps\zgx\target\debug\zeron-zgx.exe`, 2026-11-17 ~12:00 local). Build nothing.
- B18a `39677086`: Droid's commands in `/` (item 3); a revised review is no longer cancelled (items 7, 10). B18b `1bd30c40`: one Approve Spec button (item 4). B18c `ad916aee` and the seed: the Migration view and the agent tooltip (items 19, 21). B18e `28a0aba9`: the first card reads "Changes requested" (item 7).
- **The seed was fixed** (`wider/r26_seed.ts`, git-ignored): Up next is 30 steps long (so the Migration tab can scroll) and Builder gets a turn (so Droid names it). Use it as R26's Start says.
- **Items 23 and 24 were looked for on the wrong screen in R26.** The flow is NOT on the sidebar's Automations page. It is: the lead's chat ("Release train") → its side panel home → `#droid-open-automations` (Automations tab, key A) → the "Sentry sweep" row → its Dashboard (`#droid-pane-dashboard`) → `#droid-pane-flow`.
- Evidence folder: `.claude/skills/verify-droid-harness/evidence/<UTC stamp>-r27-in-app/`.

## Items, in this order (texts are R26's; notes here add to them)

Setup for item 3: do R26 item 1 (⌘K → "Spec desk") and R26 item 2's side chat (open it, send `hello side`), without grading them again.

- **3** `/rewind-conversation` absent in the side chat, present in Spec desk with `compress`, `handoff`, `create-skill`. Quote the menu rows you see (Droid's custom commands and skills may also be listed now; quote them too).
- **4** (a look only) After turning Plan mode on and sending `SPEC_REVIEW now`: count `#droid-plan-approve` in the tree (expect exactly one) and screenshot the Plan tab's footer.
- **5, 6** as R26 (they were PASS; run them only as the steps items 7 and 8 need: the comment must exist for 7).
- **7** Keep iterating: the first card must read **"Changes requested"** (not "Failed"); the revised card "Review Release checklist (revised)" must read "Awaiting review" and **stay** (wait 10 s and look again), and the Plan tab opens with a "Rollback" heading.
- **8, 9, 10, 11** as R26.
- **12** `/compress` as R26.
- **15** `/create-skill` as R26.
- **16** Copy as Markdown. The inspector has no right-click: open the row's menu another way (hover Spec desk's sidebar row and look for its "…"/more button in `tree`, or the row's `key` "shift+F10" / "ContextMenu" once focused). If none works, BLOCKED with what you tried; don't stop the run.
- **17, 18** as R26.
- **19** Migration tab held on the newest entry, as R26 (now with a long Up next, so the view scrolls).
- **21** The assignment tooltips: Builder's row and the "Agent unavailable" row each show their assignment on hover (Builder should now read "Builder", not "Agent unavailable"; quote what it reads).
- **23, 24** by the corrected path above.

Items 1, 2, 13, 14, 20, 22, 25, 26 are not re-checked.

## Report

As R26's End: the table (item, PASS/FAIL/BLOCKED, one line of proof, screenshot names), each bug with how to reproduce it, what you were unsure of, processes started and stopped, and the pid on 37643 before and after (it may be empty: the user's Droid daemon was not listening when the check was prepared; leave it so). Write `checks.md` in the evidence folder. Stuck → `SendMessage` to `main` with the question and end your turn.

## Result

(Filled in by the planning session after checking the evidence.)
