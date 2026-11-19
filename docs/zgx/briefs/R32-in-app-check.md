# Round check (session 32): Escape straight after opening a shared file

Part of the zgx move's notes; the index is `docs/zgx/HANDOFF.md`. **Read `R26-in-app-check.md` whole first, then `R28-in-app-check.md`, then `R31-in-app-check.md`:** R26's Rules, Paths, Start, item texts and End stand word for word unless this file says otherwise. R28's paths, helpers and popup-capture rule also stand. R31's item 2 is the one re-run here; its Result says what failed.

A very short in-app check (memory `in-app-check-by-haiku`): a Haiku 5.5 subagent at high effort drives the app, and the planning session checks every claim against the evidence. The user asked for it on 2026-11-18. Check with a process list that nothing runs from `C:\Users\dashi\AppData\Local\Programs\Daemon\zeron.exe`; if something does, stop and report. Never stop the user's own `droid.exe` processes (from `C:\Users\dashi\bin\droid.EXE`).

## Differences from R31

- **The build:** the worktree at `e3d2f232` (the fix is Luau, read at launch; the binaries are current). If `zgx-test.ps1` refuses, stop and report; build nothing.
- **Only item 2a of R31**, three times, plus one case from the tree.

## Items, in this order

- **Start:** R26's Start 0, 1, 2, 3 and 5 (skip 4, the trust probe). Record `space` and `lead`.
- **1 (Escape straight after opening).** Open "Release train" (Sidebar → `#droid-workstreams` → `role:button "Release train"` → the lead's chat), press `#droid-open-files`, open the `ledger` folder (click its row, `key Enter`).
  - **1a:** click `plan.md`'s row, wait 1 s, `key Escape`, **nothing clicked in between**. Expected: back to the `ledger` list (`plan.md` and `promise.md` rows, no `#droid-files-open`). Quote the tree lines and take a screenshot.
  - **1b:** the same with `promise.md` and a 3 s wait. Quote.
  - **1c:** the same with `plan.md` and no wait at all (Escape right after the click returns). Quote.
  - **1d:** open `plan.md`, then in the tree beside it click `promise.md` (it opens from the tree), wait 1 s, `key Escape`. Expected: one Escape leaves the open file (back to the list). Quote what each Escape did if you need more than one.

## Report

As R26's End: the table (item, PASS / FAIL / BLOCKED, one line of proof, screenshot names), each bug with how to reproduce it, what you were unsure of, the processes you started and stopped (by pid, only yours), and the pid on 37643 before and after. Evidence goes in the worktree's `.claude/skills/verify-droid-harness/evidence/<UTC stamp>-r32-in-app/` (`NN-<item>.png`, `checks.md`).

## Result

2026-11-18, session 32; a Haiku 5.5 checker on build `e3d2f232`. Evidence: the zgx worktree's `.claude/skills/verify-droid-harness/evidence/20261118T050602Z-r32-in-app/` (`checks.md`, shots 00 to 11). Launch and `-Check` passed; port 37643 held by the user's droid 25092 before and after. The planning session looked at 09 and 10 itself.

| Item | Result | Proof / note |
|---|---|---|
| 1a (`plan.md`, 1 s) | **PASS** | 09 shows `plan.md` open, 10 the `ledger` list after one Escape (both checked) |
| 1b (`promise.md`, 3 s) | PASS | 03 open, 04 the list after Escape |
| 1c (no wait) | PASS | after-state the list; the repeat's read before Escape adds a few hundred ms |
| 1d (opened from the tree) | PASS | one Escape leaves `promise.md` opened from the tree |

R31's 2a fix (`e3d2f232`) holds in the app. Notes: the sidebar's entry is `role:button "Workstreams"` (no `#droid-workstreams` id); the panel must be shown before `#droid-open-files` appears; the test data now holds 15 "Release train" workstreams from earlier runs.
