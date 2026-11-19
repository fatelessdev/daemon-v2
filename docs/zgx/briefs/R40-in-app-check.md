# Round recheck (session 42): R39's FAILs and BLOCKED items, on a fixed rig

Part of the zgx move's notes; the index is `docs/zgx/HANDOFF.md`. **Read `R39-in-app-check.md` whole first: its items, its Result and its section "Rig changes for R40".** Through R39, read the briefs it names (R26 whole, R28, R32, R37, R38). Their Rules, Paths, Start and End stand unless this file or R39's "Rig changes for R40" says otherwise. Also read `R39-fixes-handoff.md`'s "For the rerun" part.

An in-app check (memory `in-app-check-by-haiku`): a Haiku 5.5 subagent at high effort drives the app, and the planning session checks every claim against the evidence. Check with a process list that nothing runs from `C:\Users\dashi\AppData\Local\Programs\Daemon\zeron.exe`; if something does, stop and report. Never stop the user's own `droid.exe` processes (from `C:\Users\dashi\bin\droid.EXE`), and never touch port 37643.

## Differences from R39

- **The build:** `daemon/droid` at HEAD (the last code commits are `9a67d6ed`, R39 A's fix, and `964d0bec`, the Mission details opener's log line). The planning session's builder rebuilt both binaries. If `zgx-test.ps1` refuses (stale binary), stop and report; build nothing. Don't edit any file in the checkout outside the evidence folder.
- **The rig changes** are listed in R39's "Rig changes for R40":
  - `front.ps1` parks the cursor off the screen's edges. Quote its "cursor parked" line after each launch.
  - Before driving the app, run `r26_droid.ts <P> loops <W>`. Stop if it doesn't print 2.
  - Add `W` as a project in the app (Settings › Projects › Add project) before New Workstream.
- **Turn compact transcript off first** (Settings › General; the test data has it on). Then a lead's "Started 1 agent" fold is its own row.

## Items, in this order

- **Start:** as R39, with the rig changes above. Record `space`, `lead`, `kestrel`, `desk`, `W`.
- **1 (R39 item 2, the loops pill).** Do R39's items 2 to 2d in Spec desk (`MAKE_LOOPS`). The scripted model first loads the Loop tool, then makes the two loops; each fires once at once, so two short turns follow. Then the pill, its list, Pause/Resume, and Stop. Leave one loop running.
- **2 (R39 item 3b, bug A).** In the lead's chat send `WS_SPAWN_ASKER`, then press View Agent. Asker's chat opens beside the lead. Expected: its turn foot reads Droid's waiting words (for example "Waiting for your input…"), **not** "Interrupted". Wait 30 s and quote it again. Answer "Red".
  - **2a (B17d, compact off):** in the lead's transcript, "Started 1 agent · New agent Asker" shows as its own row. Quote it.
- **3 (R39 items 5 to 5c).** The worktree lead (the folder line under the composer, then the archive guard's dialog), then the palette check after restoring "Kestrel notes".
- **4 (R39 items 6a to 6c).** The picker's gear, the cache row, and a new Droid chat's selected model. The chip row under the message box must be clear of the taskbar: screenshot it whole first.
- **5 (bugs C and D, missions).** New Mission, `PROPOSE_MISSION Lighthouse rollout`, then Approve Mission (on screen now; if it's still covered, give the bounds R39's 7a asks for).
  - **5a (D):** wait 5 s after the click, then screenshot. Is the mission header there, and what does it read? Is the Mission details tab open?
  - **5b:** from the test zgx's stdout/stderr, quote every `droid: mission: opening Mission details` line, with times.
- **6 (reload, bug C).** Close the test zgx, launch it again, `front.ps1`, then open the mission's chat. Expected: the header and the Mission details tab come back. Quote any new `opening Mission details` line:
  - no line means the opener never fired;
  - a line but no tab means the request was lost on its way to the panel.

  Also check that Spec desk's pill reads "1 loop …" and that the Workstreams section still lists the leads.

## Report

As R26's End: the table (item, PASS / FAIL / BLOCKED, one line of proof, screenshot names), each bug with how to reproduce it, the new stderr lines, what you were unsure of, the processes you started and stopped (by pid, only yours), and the pid on 37643 before and after. Evidence goes in `.claude/skills/verify-droid-harness/evidence/<UTC stamp>-r40-in-app/` (`NN-<item>.png`, `checks.md`); write `checks.md` as you go. Stop every process you started at the end, and run `zgx-test.ps1 -Check` last.

## Result

2026-11-19, Haiku 5.5 at high. Evidence `.claude/skills/verify-droid-harness/evidence/20261119T134846Z-r40-in-app/`. 37643 kept by 26896 (`-Check` PASS). The planning session checked shots 12, 15 and 45 itself.

| Item | Result | Proof |
|---|---|---|
| 1 loops pill | PASS | the pill "2 loops active · next 7:32pm", the list "SCHEDULED LOOPS 2" with rows "every 5m · next 7:32pm · ran 1×" and "every 2h · paused · ran 1×", Pause/Resume/Stop (10-14). Open: the summary counts a paused loop as active; check Factory's `Pyl` |
| 2 Asker, bug A | BLOCKED | no attention card over the lead's composer, so View Agent was never reached; the lead's sidebar row does show the question mark (15) |
| 2a fold, compact off | PASS | "Started 1 agent · Starting up Asker" is its own row (15) |
| 3 worktree lead, archive guard (R38 bug 1) | PASS | path line "FATELESS > work > droid/kestrel-worktree-task"; "Delete worktree" dialog; Cancel keeps it (23, 27, 28) |
| 3 palette after restore (bug 6) | BLOCKED | no restore control was reachable under the error banner |
| 4 picker gear, cache row, default model | PASS (6c weak: one model) | 33-39 |
| 5 Approve Mission (R38 bug 2) | PASS | on screen and accepted (42, 43) |
| 5a header 5 s after approval (D) | PASS | header and Mission details tab both shown (43): D was R39's early screenshot |
| 6 header after relaunch | PASS | 44, 45 |
| 6 Mission details tab after relaunch (C) | **FAIL** | the panel shows its home with "Mission details" as a choice, no tab (45); the opener's log line fired at launch ("opening Mission details of e692e389… from e692e389…"), so the request is lost between `open_tab` and the panel's state |
| 6 Spec desk pill after relaunch | not seen | unclear which of the two "Spec desk" rows held the loop |

**Bugs:**
- **(E) "Something went wrong: duplicate virtual list child key" is back.** It appears as a banner over the title bar from the first palette use onwards (shot 12). The test data has two chats named "Spec desk" pinned. `453c16ad` dedupes only the palette's item pool, so another virtual list (the palette's sections, or the sidebar) still meets a key twice. It may also have stopped the lead's attention card from drawing (item 2).
- **(C)** as above.
- **Small:** the defaults dialog's button reads Back (check against Factory); the mission header reads "Mission" until the proposal is accepted.
- **Stderr:** `ds/sidebar.luau:4300` overflow warnings; a dead chat's watch retrying "Session not found" for up to 300 s.
