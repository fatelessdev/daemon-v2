# Round check (session 42): B28, R38's bugs rechecked, R35's fixes, the never-seen items

Part of the zgx move's notes; the index is `docs/zgx/HANDOFF.md`. **Read `R26-in-app-check.md` whole first, then `R28-in-app-check.md`, `R32-in-app-check.md`, `R37-in-app-check.md` and `R38-in-app-check.md` (its items and its Result):** R26's Rules, Paths, Start, item texts and End stand word for word unless this file says otherwise. R28's paths, helpers and popup-capture rule also stand (popups such as a Dropdown or a Dialog are windows of their own on Windows: capture them as R28 says).

An in-app check (memory `in-app-check-by-haiku`): a Haiku 5.5 subagent at high effort drives the app, and the planning session checks every claim against the evidence. Check with a process list that nothing runs from `C:\Users\dashi\AppData\Local\Programs\Daemon\zeron.exe`; if something does, stop and report. Never stop the user's own `droid.exe` processes (from `C:\Users\dashi\bin\droid.EXE`), and never touch port 37643.

## Differences from R38

- **One checkout now.** Everything is in the main checkout `C:\Users\dashi\Documents\daemon-v2`, branch `daemon/droid`. Wherever an older brief says "the zgx worktree", read this checkout. The worktree `zgx-upstream-merge-349f10` is gone (an empty folder of that name may be left; ignore it).
- **The build:** `daemon/droid` at `65fc651c` (last code commit `f4432f7a`, B28 merged). The planning session built `apps\zgx\target\debug\zeron-zgx.exe` and `target\debug\zeron-engine.exe` for it. If `zgx-test.ps1` refuses (stale binary), stop and report; build nothing. Don't edit any file in the checkout outside the evidence folder.
- **Fit the window first (R38's bug 2).** R38's window filled the whole monitor, so the panel's foot sat under the Windows taskbar. Right after launching zgx, and again after every relaunch, run `.claude/skills/verify-droid-harness/zgx/front.ps1` and quote its "fitted to the work area: …" line. If it prints no such line, or the window's bottom still reaches the taskbar (compare the window's bounds with the screen's work area), say so and carry on.
- **The model picker opens folded** (Zeron's: the chosen model and its reasoning only). Click that folded row to open it out to the tabs, the search and the gear. R38's items 6-8 were BLOCKED for this.
- **New prompt in serve.ts:** `MAKE_LOOPS` (any ordinary Droid chat): the scripted model calls Droid's Loop tool twice, making a loop every 5 minutes ("Check the build") and one every 2 hours ("Summarise new issues").
- **Where things are:** B28 `docs/zgx/briefs/B28-handoff.md` (its keep-file); R38's fixes `docs/zgx/briefs/R38-fixes-handoff.md`; B27 `docs/zgx/reference/zgx-droid-worktrees.md`; B26 `docs/zgx/reference/zgx-droid-models-and-defaults.md`; B24 `docs/zgx/reference/zgx-droid-missions.md`.
- **The git folder for B27,** as R38 says (between Start 2 and Start 3).

## Items, in this order

- **Start:** R26's Start 0, 1, 2, the git folder, 3 (then `front.ps1`) and 5 (skip 4, the trust probe). Record `space`, `lead`, `kestrel`, `desk`, `W`.

### B28, never seen in the app

- **1 (the Workstreams section in the sidebar, B28b).** Screenshot the sidebar whole. Expected: a section titled "Workstreams" after Pinned (before the projects), holding the seed's lead (`lead`); the same lead is **not** also under its project; the lead's row shows a symbol in the place where other rows show their agent's mark. Quote the section's rows in order.
  - **1a:** hover the title: a "+" shows at its end. Click the "+": New Workstream opens. Capture it, then Cancel.
  - **1b:** click the title (not the "+"): the section folds to its title with a count. Click again: it opens. Screenshot both.
  - **1c:** try to drag the lead's row into Pinned: it stays in Workstreams. Quote.
- **2 (the loops pill, B28a).** In Spec desk (`desk`) send `MAKE_LOOPS`, wait for the turn to end. Expected: a pill over the message box, right-aligned, reading "Scheduled loops: 2 loops active · every 5m" or close to that (quote it exactly). If no pill shows, quote the turn's text and tool rows (did Droid run "Loop" twice?) and mark 2-2d BLOCKED.
  - **2a:** click the pill: a list opens above it (a popup: capture it as R28 says). Expected: a header "SCHEDULED LOOPS" with a count, a rule, then two rows, each with its prompt, its interval and buttons Pause and Stop. Quote each row.
  - **2b:** press Pause on "Summarise new issues". Expected: the row greys briefly, then reads "paused" with a Resume button. Then press Resume: it reads live again. Quote both.
  - **2c:** press Stop on "Summarise new issues". Expected: no confirmation; the row goes; the pill reads "1 loop …". Quote.
  - **2d:** leave the last loop running for the reload in item 9.

### R35's fixes and B17d, never seen live

- **3 (a lead's agent, R35 1c, the team's state, B17d's fold).** In the lead's chat send `WS_SPAWN_ASKER`.
  - **3a (team state, B28b):** while Asker waits on you, screenshot the sidebar: the lead's row in Workstreams shows a waiting-on-you state (as an asking chat does), not idle. Quote what the row's corner shows.
  - **3b (R35 1c):** the attention card over the lead's message box reads "Asker · Has 1 question for you · View Agent" or close; press **View Agent**: Asker's chat opens beside the lead. Expected (R35's fix `8f993387`): Asker's chat reads Factory's waiting words for a question, **not** "Interrupted". Quote its turn foot. Answer Asker ("Red").
  - **3c (B17d's fold, 5.32's in-app item 1):** in the lead's transcript find the spawn turn. Expected: Factory's fold "Started 1 agent" (or its count wording) shows as its own row, not hidden inside Zeron's folded work group. Capture it (`NN-folds.png`) and quote the fold's text from the inspector.
- **4 (the handoff, R35 4 and R35's fix `36b6b708`).** In an ordinary Droid chat with messages (not a lead; Spec desk will do), type `/handoff`, Enter. Expected: a new chat opens reading "This session is a continuation from a compressed session: <title>"; click the title: the old chat opens; there, the `/handoff` message is **not** stuck on "Sending…" (wait 30 s, then quote its state). Screenshots before and after.

### R38's bugs, rechecked

- **5 (bug 1: a worktree lead, `0f5128e4`).** As R38's 1a: New Workstream on `W` with a worktree, base `feature/kestrel`, Persistent, title `Kestrel worktree`; start it.
  - **5a:** in its lead's chat, quote the path line under the composer (folder and branch). Expected: the worktree's folder (under `.zeron\worktrees\…`) and its new branch, not `W` and `main`. Also check the new lead appears in the Workstreams section.
  - **5b (the archive guard, R38's FAIL 4):** archive that lead from its sidebar row's menu. Expected: a dialog "Archiving this session will delete its worktree." (capture, quote), Cancel: the chat stays.
  - **5c (bug 6, the palette):** archive the plain chat "Kestrel notes" (at once, no dialog), restore it from Archived, then **at once** open the palette (Ctrl+K) and type `Kestrel`. Expected: no "Something went wrong"; "Kestrel notes" listed once. Quote the rows.
- **6 (R38's BLOCKED 6, 7, 8).** In Spec desk:
  - **6a (the picker's gear, B26h):** open the model picker, click the folded row to open it out, Droid's tab, press the gear at its search row. Expected: a dialog "Set defaults for … Mode" with rows and Confirm. Capture, quote, Cancel.
  - **6b (the cache row, B26i):** after a turn has run in this chat, hover the context ring by the message box: its card ends with a cache-hit row. Quote it.
  - **6c (B26a):** open a new chat, switch it to Droid, open the picker (open it out): the selected row is Droid's default model (serve.ts's `sessionDefaultSettings.model`, else its first custom model). Quote the rows and which is selected.
- **7 (bug 2 and R38's 9: missions).** As R37's items 2-4: New Mission, Mission mode. If an onboarding dialog offers "Run agent readiness report" or "Fix agent readiness report", press it and do R37's item 3 (R38's BLOCKED 9.3); if none shows, say so. Send `PROPOSE_MISSION Lighthouse rollout`.
  - **7a (bug 2):** the Plan tab shows the proposal; at the panel's foot an approval bar with **Approve Mission**. Screenshot it with the panel's foot and the taskbar both in view. Click Approve Mission. Expected: the mission starts (the header leaves "awaiting approval"). Quote. If Approve isn't visible, give `#droid-plan-approval`'s and `#droid-plan-approve`'s bounds from the tree, the panel's bounds, and the screen's work area.
  - **7b (R38's 9.4a-d):** the mission header, the Mission details tab, the sidebar mark (with a count if features exist). If the header shows Pause, do R37's 4b (Pause, then Resume reading "Resuming" until the log moves); if neither shows, mark it BLOCKED with the state word shown.
- **8 (bug 3 is in 9).**

### Reload, last

- **9 (reload; bug 3).** Close the test zgx and launch it again with the same data (R26's Start 3), then `front.ps1`. Expected, each quoted:
  - **9a:** open the mission's chat: the header, the **Mission details tab** (R38's FAIL: it didn't reopen) and the sidebar mark come back. If the tab doesn't reopen by itself, look for it in the panel's "+" menu and open it from there; quote the test zgx's stderr lines with `open_tab` or `plugin droid` from around the open.
  - **9b:** the Workstreams section still lists `lead` and the `Kestrel worktree` lead.
  - **9c:** Spec desk's loops pill reads "1 loop …" again.

## Report

As R26's End: the table (item, PASS / FAIL / BLOCKED, one line of proof, screenshot names), each bug with how to reproduce it, the new stderr lines, what you were unsure of, the processes you started and stopped (by pid, only yours), and the pid on 37643 before and after. Evidence goes in this checkout's `.claude/skills/verify-droid-harness/evidence/<UTC stamp>-r39-in-app/` (`NN-<item>.png`, `checks.md`); write `checks.md` as you go, item by item, not at the end. Stop every process you started at the end, and run `zgx-test.ps1 -Check` last.

## Result

(Filled in by the planning session after checking the evidence.)
