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

(Filled in by the planning session after checking the evidence.)
