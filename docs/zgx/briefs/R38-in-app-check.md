# Round check (session 41): B27, B26's pages, B24's leftovers

Part of the zgx move's notes; the index is `docs/zgx/HANDOFF.md`. **Read `R26-in-app-check.md` whole first, then `R28-in-app-check.md`, `R32-in-app-check.md` and `R37-in-app-check.md`:** R26's Rules, Paths, Start, item texts and End stand word for word unless this file says otherwise. R28's paths, helpers and popup-capture rule also stand (popups such as a Dropdown or a Dialog are windows of their own on Windows: capture them as R28 says).

An in-app check (memory `in-app-check-by-haiku`): a Haiku 5.5 subagent at high effort drives the app, and the planning session checks every claim against the evidence. Check with a process list that nothing runs from `C:\Users\dashi\AppData\Local\Programs\Daemon\zeron.exe`; if something does, stop and report. Never stop the user's own `droid.exe` processes (from `C:\Users\dashi\bin\droid.EXE`), and never touch port 37643.

## Differences from R37

- **The build:** the zgx worktree `.claude\worktrees\zgx-upstream-merge-349f10` at `83bf8fbe` (B27 done; last code commit `afd92939`). The planning session rebuilt both `apps\zgx\target\debug\zeron-zgx.exe` and `target\debug\zeron-engine.exe` for it. If `zgx-test.ps1` refuses (stale binary), stop and report; build nothing. Don't edit any file in the worktree outside the evidence folder. (Another builder works in a different worktree, `r35-fixes`; never touch it.)
- **Where things are:** B27 `docs/zgx/reference/zgx-droid-worktrees.md`; B26 `docs/zgx/reference/zgx-droid-models-and-defaults.md`; B24 `docs/zgx/reference/zgx-droid-missions.md` (main checkout `C:\Users\dashi\Documents\daemon-v2`).
- **A git folder for B27.** After R26's Start 2 (the seed) and before Start 3 (launching zgx): if `git -C <W> rev-parse --is-inside-work-tree` fails, make the serve.ts work folder `W` a repository: `git -C <W> init -b main`, `git -C <W> add -A`, `git -C <W> -c user.name=check -c user.email=check@example.invalid commit -m seed`, then `git -C <W> branch feature/kestrel`. If it already is one, record its branches and add `feature/kestrel` if missing. Say what you did.

## Items, in this order

- **Start:** R26's Start 0, 1, 2, the git folder above, 3 and 5 (skip 4, the trust probe). Record `space`, `lead`, `kestrel`, `desk`, `W`.

### B27, worktrees and branches (never seen in the app yet)

- **1 (New Workstream's branch field).** Open New Workstream as a person would (sidebar → Workstreams → New Workstream, or the palette). Pick folder `W` if it asks. Expected: a branch row (Factory's: the base branch, `main`) with a menu holding the branch list, a search, "Include origin branches", "Create branch", and a worktree choice with its lifecycle (Persistent / Ephemeral) and a setup profile; a short location note under the field. Capture every popup; quote its rows.
  - **1a (a worktree launch).** Turn the worktree on, base `feature/kestrel`, Persistent, a title such as `Kestrel worktree`, and start it. Expected: the workstream launches; its lead's chat works in a new worktree folder (not `W` itself). Quote the folder the chat shows (header, panel or Workstream settings) and the new branch name if one shows.
  - **1b (a branch switch, no worktree).** In a second New Workstream on `W` with the worktree off, pick `feature/kestrel` from the branch menu. Expected per the code: Daemon switches `W` to that branch (`daemon.checkout_git_branch`), or asks first when a chat in `W` is running, or shows a dialog about uncommitted changes, or a toast with a "Go there" button when the branch is checked out elsewhere (1a's worktree may cause this one). Record exactly what shows, then run `git -C <W> branch --show-current` and quote it. Discard the dialog after.
- **2 (Settings › Daemon › Worktrees).** Open Settings, the "Daemon" heading, "Worktrees". Expected: a folder row (Zeron's worktree folder), a limit row with a stepper, setup profiles (Add), and the managed worktrees list holding 1a's worktree with its session. Screenshot.
  - **2a profiles:** add a profile named `Setup A` with the script `echo hi`, save: it lists. Then delete it: it goes. Quote each.
  - **2b limit:** press the stepper's + once, then leave the page and come back: the new value stands. Put it back.
- **3 (the delete dialog).** On 1a's worktree in that list, press its delete action. Expected: a dialog about deleting the worktree (with its path and branch, maybe its sessions). Capture it, quote it, press Cancel: the worktree stays.
- **4 (the archive guard).** Archive 1a's lead chat (the sidebar row's menu → Archive). Expected: the same delete dialog opens instead, saying "Archiving this session will delete its worktree." Capture, quote, Cancel: the chat stays in the sidebar. Then archive the plain chat "Kestrel notes": it is archived at once, no dialog.

### B26, models and defaults (pages never driven)

- **5 (Settings pages under "Daemon").** Open each and screenshot it whole (scroll if long): Session Defaults (General, Spec Mode, Compaction, Subagent Task Models), Missions (Mission Defaults), Workstream Defaults (the budget with Discard/Save), Custom Models (the list; then "Add Model": the editor opens as a sub page; quote its fields; leave it without saving).
  - **5a a save:** in Session Defaults change one value (the default reasoning, or the autonomy level), leave Settings, come back: the new value stands. Put it back the same way.
- **6 (the model picker's gear, B26h).** In a Droid chat (Spec desk) open the model picker, Droid's tab: a gear at its search row. Press it. Expected: a dialog "Set defaults for … Mode" with rows (model, reasoning, autonomy, …) and Confirm. Capture, quote, Cancel.
- **7 (the cache row, B26i).** In Spec desk hover the context ring by the message box. Expected: its card ends with a cache-hit row. Quote it.
- **8 (B26a, a new Droid chat's model; R37's item 6).** Open a new chat, switch it to Droid, open the model picker. Expected: the selected row is the model Droid marks as its default (serve.ts's `sessionDefaultSettings.model`, else its first custom model), not just the list's first. Quote the rows and which is selected.

### B24's leftovers (R37)

- **9 (missions).** As R37's items 2-4: New Mission, Mission mode; if the onboarding dialog offers "Run agent readiness report" or "Fix agent readiness report", press it and do R37's item 3. Send `PROPOSE_MISSION Lighthouse rollout`, accept. If the header shows Pause, do R37's 4b (Pause, then Resume reading "Resuming" until the log moves). If neither Pause nor Resume shows, mark 4b BLOCKED with the state word shown.
- **10 (reload, last; R37's item 5).** Close the test zgx and launch it again with the same data (R26's Start 3). Open the mission's chat: the header, the Mission tab and the sidebar mark come back. 1a's workstream is still listed. Quote.

## Report

As R26's End: the table (item, PASS / FAIL / BLOCKED, one line of proof, screenshot names), each bug with how to reproduce it, what you were unsure of, the processes you started and stopped (by pid, only yours), and the pid on 37643 before and after. Evidence goes in the worktree's `.claude/skills/verify-droid-harness/evidence/<UTC stamp>-r38-in-app/` (`NN-<item>.png`, `checks.md`); write `checks.md` as you go, item by item, not at the end. Stop every process you started at the end.

## Result

2026-11-19, Haiku 5.5 at high, on `83bf8fbe` (before R35's fixes). Evidence `.claude/skills/verify-droid-harness/evidence/20261119T101329Z-r38-in-app/` (`checks.md`, shots). 37643 kept by 25092 before and after (`-Check` PASS). The planning session read `checks.md` and the archive guard's notes against the shots' names; the bugs went to a builder (session 41).

| Item | Result | Proof |
|---|---|---|
| 1 branch field | PARTIAL | branch row "main", search, origin-sync gear, Create branch, Run in a worktree (Persistent, profile); no "Include origin branches" row (02-04) |
| 1a worktree launch | PASS | worktree `~/.zeron/worktrees/d6cc1669/work` on `droid/kestrel-worktree-task` (git); the UI shows no folder (05) |
| 1b branch switch | PASS | no dialog; `W` on `feature/kestrel` (06) |
| 2, 2a, 2b Worktrees page, profiles, limit | PASS | 08, 13-15 |
| 3 delete dialog | PASS | "Deleting this worktree will also archive 1 associated session.", Cancel kept it (16) |
| 4 archive guard, worktree lead | **FAIL** | archived at once (17, 18); the managed list names the worktree's session "New Session", so the lead may not be the worktree's session |
| 4 plain chat | PASS | archived at once (35, 36) |
| 5, 5a Settings pages and a save | PASS | 21a-26, 22, 33 |
| 6 picker gear, 7 cache row, 8 B26a model | BLOCKED | the scripted chat's picker showed only "Scripted" (27-8, 28-8, 29); 7: no turns after relaunch |
| 9 Missions page, Mission mode, Plan off | PASS | 23b, 24, 25, 25a, 25b |
| 9.3 readiness | BLOCKED | no onboarding dialog |
| 9.4 accept the proposal | **FAIL** (BLOCKED in the report) | no Approve control, only a disabled "Request changes"; the turn stays "Musing" (27-9, 27b, 27c) |
| 9.4a-d header, panel, mark | PARTIAL | header AWAITING INPUT 0/0, no Pause; Mission details but no Sessions tab; mark without a count (0 features) |
| 10 reload | PARTIAL | header, mark, workstream back; Mission details tab not reopened |

Also seen: the palette crashed once, "Something went wrong: duplicate virtual list child key", with "Spec desk" listed twice (19, 20).
