# Round check (session 32): R30's two bugs, re-seen in a running test zgx

Part of the zgx move's notes; the index is `docs/zgx/HANDOFF.md`. **Read `R26-in-app-check.md` whole first, then `R28-in-app-check.md`, then `R30-in-app-check.md`:** R26's Rules, Paths, Start, item texts and End stand word for word unless this file says otherwise. R28's paths, helpers (the worktree's `.claude/skills/verify-droid-harness/zgx/`: `zi.ts`, `shot-screen.ps1`, `front.ps1`) and its popup-capture rule also stand. R30's items 1 and 3 are the ones re-run here. Their "Result" sections are earlier outcomes.

This is a short in-app check (memory `in-app-check-by-haiku`): a Haiku 5.5 subagent at high effort drives the app, and the planning session checks every claim against the evidence before anything counts. The user asked for it on 2026-11-18. Check with a process list that nothing runs from `C:\Users\dashi\AppData\Local\Programs\Daemon\zeron.exe`; if something does, stop and report. The user's own `droid.exe` processes (from `C:\Users\dashi\bin\droid.EXE`) are not yours: never stop them.

## Differences from R30

- **The builds:** the engine (`target\debug\zeron-engine.exe`, built from `-p zeron --bin zeron-engine`) and zgx were built from the worktree's current sources; the Escape fix (`6de8c7bc`) is Luau, read at launch. `zgx-test.ps1` now refuses a binary older than its sources: if it refuses, stop and report (build nothing).
- **No downloads**, no file links, no Agents tab: only the two items below.

## What this check tests

- **B21:** R30 item 1 failed because the app ran an engine built before B21. With a current engine, the mission proposal answered after a reload must read "accepted".
- **Escape in an open shared file** (fix `6de8c7bc`): a click on the file's body took the focus out of the open file, so Escape did nothing.

## Items, in this order

- **Start:** R26's Start 0, 1, 2, 3 and 5 (skip 4, the trust probe). Record every id, above all `space` and `lead`.
- **1 (B21).** R30 item 1 word for word: R26 item 11 without its tooltip part. What counts: after "Approve Mission", within 20 s the `role:button "Propose Mission"` row reads **"accepted"**, not "awaiting approval", and the `DONE {"accepted":true` reply appears. Quote the row's tree line at 5 s and at 20 s, and take a screenshot. Then press the row: the Plan tab opens read-only; close it.
- **2 (Escape).**
  - Open "Release train" (Sidebar → `#droid-workstreams` → `role:button "Release train"` → the lead's chat), press `#droid-open-files`, open the `ledger` folder (click its row, `key Enter`), and click `plan.md`: the open file (`#droid-files-open`).
  - **2a:** without clicking anything else, `key Escape`. Expected: back to the `ledger` list (`plan.md` and `promise.md` rows, no `#droid-files-open`). Quote.
  - **2b:** click `plan.md` again, then **click on the file's text** (a heading or paragraph in the body, by a real click at its coordinates; say what you clicked), wait 1 s, `key Escape`. Expected: back to the `ledger` list. Quote and take a screenshot. This is the case R30 failed.
  - **2c:** click `plan.md`, press the file-tree toggle so the tree shows, then `key Escape` (twice if the tree lies over the file). Expected: back to the list. Quote what each Escape did.

Every other item is not re-checked.

## Report

As R26's End. Give the table (item, PASS / FAIL / BLOCKED, one line of proof, screenshot names). Then each bug with how to reproduce it, what you were unsure of, the processes you started and stopped (stop only the zgx, engine and serve.ts you started, by pid; never an engine by path alone), and the pid on 37643 before and after. Evidence goes in the worktree's `.claude/skills/verify-droid-harness/evidence/<UTC stamp>-r31-in-app/` (`NN-<item>.png`, `checks.md`).

## Result

2026-11-18, session 32, about 04:40 to 04:55 UTC; a Haiku 5.5 checker on build `6de8c7bc`. Evidence: the zgx worktree's `.claude/skills/verify-droid-harness/evidence/20261118T044027Z-r31-in-app/` (`checks.md`, shots 00 to 12). Dry run, launch and `-Check` passed; port 37643 held by the user's droid 25092 before and after; no installed Daemon running. The planning session looked at 03, 07 and 10 itself.

| Item | Result | Proof / note |
|---|---|---|
| 1 (B21) | **PASS** | 5 s and 20 s after Approve Mission, `#review-row-call_8_0` "Propose Mission" reads "accepted" beside `DONE {"accepted":true,…}` (03 checked); the row opens the Plan read-only. R30's FAIL was the stale engine. Not tried after a reload. |
| 2 (explorer) | PASS | home rows G, M, D, A; `ledger` holds `plan.md` and `promise.md` |
| 2a | **FAIL, fixed** `e3d2f232` | a file opened from its list row ignored Escape until something in it was clicked (07 checked): the row that had the focus went with the list. The open file now takes the focus as it opens; headless test red/green. Not yet re-seen in the app. |
| 2b | PASS | a click on the body ("Run the checks"), then Escape: back to the list (10 checked). R30's case, fixed by `6de8c7bc`. |
| 2c | PASS | with the tree beside the file, one Escape: back to the list |
