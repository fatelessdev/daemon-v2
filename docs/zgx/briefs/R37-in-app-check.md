# Round check (session 37): B24, missions

Part of the zgx move's notes; the index is `docs/zgx/HANDOFF.md`. **Read `R26-in-app-check.md` whole first, then `R28-in-app-check.md`, then `R32-in-app-check.md`:** R26's Rules, Paths, Start, item texts and End stand word for word unless this file says otherwise. R28's paths, helpers and popup-capture rule also stand (popups such as a Dropdown or a Dialog are windows of their own on Windows: capture them as R28 says).

An in-app check (memory `in-app-check-by-haiku`): a Haiku 5.5 subagent at high effort drives the app, and the planning session checks every claim against the evidence. Check with a process list that nothing runs from `C:\Users\dashi\AppData\Local\Programs\Daemon\zeron.exe`; if something does, stop and report. Never stop the user's own `droid.exe` processes (from `C:\Users\dashi\bin\droid.EXE`), and never touch port 37643.

## Differences from R32

- **The build:** the zgx worktree at its current HEAD (B24 committed: `6f4c32e3`, `dddde3bb`). The planning session rebuilt `apps\zgx\target\debug\zeron-zgx.exe` for it; the engine is unchanged since `6fb097d7`. If `zgx-test.ps1` refuses (stale binary), stop and report; build nothing. Another builder works in the same worktree: don't edit any file outside the evidence folder.
- **What B24 added** (where things are: `docs/zgx/reference/zgx-droid-missions.md`): the Missions page ("Mission Control", `zeron.page` id `missions`) with New Mission; Mission mode, a row with a switch under Plan in the message box's access chip panel, on a new chat whose model is Droid's; the onboarding dialog it opens; the readiness buttons; the mission header over the chat with Pause / Resume; the Mission tab and Sessions tab in the panel; the sidebar mark "Mission · n/m features".
- **serve.ts's scripted model:** in a Mission orchestrator, the prompt `PROPOSE_MISSION Lighthouse rollout` makes it propose a mission (`ProposeMission`), shown as a card to accept.

## Items, in this order

- **Start:** R26's Start 0, 1, 2, 3 and 5 (skip 4, the trust probe). Record `space` and `lead`.
- **1 (Missions page).** Reach the Missions page as a person would (the sidebar, the palette `Ctrl+K` typing "Mission", or the panel's empty page). Expected: a page titled Mission Control (or Missions) with a filter and a New Mission button; an empty list or the missions this test Droid has. Quote the tree lines, screenshot.
- **2 (New Mission and Mission mode).** Press New Mission. Expected: a new chat whose access chip reads "Mission". Open the access chip's panel (capture the popup window): a "Mission" row with its switch on, under Plan. If the onboarding dialog opens (first time, or a folder whose readiness gate isn't Ok), quote its title, lists, warning and buttons, screenshot it.
  - **2a:** switch Mission off in the panel, then on again. Expected: Plan goes off when Mission goes on; in the same folder a second switch on goes straight in (no dialog) once you've pressed Continue / Proceed anyway.
  - **2b:** in a new chat, switch Plan on, then Mission on. Expected: Plan goes off. Quote.
- **3 (Readiness buttons).** If the onboarding dialog in item 2 showed "Run agent readiness report" or "Fix agent readiness report", press it. Expected: a new Droid chat in the folder; the person's first message reads "Run agent readiness report" (not `/readiness-report`, not a long prompt); after Droid answers, a line "📊 Starting agent readiness evaluation for: …" (or Droid's failure notice when the folder has no git remote). Quote what the transcript shows before and after Droid answers. If no dialog showed these buttons, mark BLOCKED with why.
- **4 (A mission).** In a Mission-mode chat (item 2), send `PROPOSE_MISSION Lighthouse rollout`. Accept the proposal card when it shows. Then:
  - **4a header:** over the chat, a header with the mission's state word, title, features done/total, and Pause (when running) or Resume (when paused). Screenshot.
  - **4b Pause/Resume:** if Pause shows, press it: expected the word turns paused and Resume shows; press Resume: expected "Resuming" (disabled, spinner) until the next log entry, then the running state. Quote each.
  - **4c panel:** the panel shows the Mission tab ("Mission details": Model, Features by milestone, Progress Log) and a Sessions tab. Screenshot each.
  - **4d sidebar:** the orchestrator chat's sidebar row carries a flag and "Mission · n/m features". Screenshot.
  - **4e Missions page:** the page from item 1 now lists the mission; clicking it opens its orchestrator chat.
  - Whatever doesn't appear: record exactly what shows instead, with tree lines, and go on.
- **6 (B26a, a new Droid chat's model).** Open a new chat and pick a Droid model, then note which model the chat starts on when it is first switched to Droid (the model picker's selected row). Expected: the model Droid marks as its default (with serve.ts's settings, Droid's `sessionDefaultSettings.model`, else its first custom model), not just the list's first. Quote the picker's rows and which is selected.
- **7 (Workstream settings' model list, a suspected bug).** Open the lead's row menu → Settings (Workstream settings). Open its Orchestrator model picker. Expected per the planning session's reading of the code: the list may be empty (the bridge asks the engine for harness `"droid"`, which the engine doesn't know). Record exactly what the picker lists, screenshot.
- **5 (Reload).** Close the test zgx and launch it again with the same data (R26's Start 3). Open the mission's chat: the header, the Mission tab (it opens by itself every time a mission chat is opened) and the sidebar mark are back. The readiness chat from item 3, if any: its person line is gone and Droid's notice stands (Factory's behaviour, deviation row 192): quote.

## Report

As R26's End: the table (item, PASS / FAIL / BLOCKED, one line of proof, screenshot names), each bug with how to reproduce it, what you were unsure of, the processes you started and stopped (by pid, only yours), and the pid on 37643 before and after. Evidence goes in the worktree's `.claude/skills/verify-droid-harness/evidence/<UTC stamp>-r37-in-app/` (`NN-<item>.png`, `checks.md`). Stop every process you started at the end.

## Result

First try (2026-11-18, session 37, Haiku): NOT RUN. `zgx-test.ps1 -DryRun` refused, rightly: the B26 builder's uncommitted engine edits were newer than the engine binary. Lesson: an in-app check needs the worktree clean (no builder or test writer mid-edit) and both binaries built from that commit. Evidence `20261118T173800Z-r37-in-app` (serve.ts, seed and proposal ran; everything started was stopped; 37643 untouched, pid 25092). Rerun after B26a is committed and the binaries rebuilt.

**Third try** (2026-11-18, Haiku, on `b40a6c85`): launched (`-Check` PASS twice, 37643 kept by 25092), drove items 1-7, then stalled when the 5-hour limit ran out, before writing `checks.md` or doing item 5 (reload). The planning session stopped its leftover zgx, engine and serve.ts (37643 still 25092) and read the screenshots itself. Evidence `20261118T180236Z-r37c-in-app`.

| Item | Result | Proof |
|---|---|---|
| 1 Missions page | PASS | `#droid-missions` "Mission Control", `#droid-missions-new` "New Mission", filter All/Running/Paused/Completed (tree-01, 07) |
| 2 Mission mode | PASS | 02a: the access panel has "Mission · Autonomous Multi-Agent Execution" with its switch on, under Plan mode; the chip reads "Low Autonomy Mission" |
| 2a/2b Mission and Plan one at a time | likely PASS | shots 02b, 02c, 04a, 04b taken; not looked at by the planning session |
| 3 readiness buttons | not reached | the test folder's gate didn't offer them (no onboarding warning seen) |
| 4a header | PASS | 06b: MISSION · Lighthouse rollout · AWAITING INPUT, Time —, Progress 0/0, Usage 330 tok |
| 4b Pause/Resume | not shown | Awaiting input shows neither (the scripted mission never runs) |
| 4c panel | PASS (Mission tab) | 06b: Mission details (Model with Skip scrutiny / Skip user testing, Experimental; Features 0/0; Progress Log "Mission accepted") |
| 4d sidebar mark | PASS, look note | 06b/07: flag + "Mission" on the row; with 0 features no count; the mark squeezes the title to "Scripted ti" |
| 4e Missions page lists it | PASS | 07: two "Lighthouse rollout" rows |
| 6 B26a model | not judged | shots 09-10c taken; not looked at |
| 7 Workstream settings model list | **FAIL, bug confirmed** | 14: Orchestrator model and reasoning greyed "Choose…" (the bridge asks harness `"droid"`) |
| 5 reload | not reached | |

Also seen: the lint banner reads 32 findings (24 before B24); one is in Daemon's `mission_tab.luau:429:11` `lint[component-id]`. Shot 15 caught another app's window instead of zgx and was deleted (privacy). Left for a later check: readiness buttons, Pause/Resume on a running mission, reload, B26a's picker.
