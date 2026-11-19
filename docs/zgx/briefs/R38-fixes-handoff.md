# R38 fixes: handoff (builder stopped at the coordinator's request, 5-hour usage ~85%)

Checkout `C:\Users\dashi\Documents\daemon-v2`, branch `daemon/droid`. One commit: `0f5128e4`. **No uncommitted work of mine** (the only file I edited, `apps/zgx/src/plugins/droid/new_workstream.rs`, is committed). No background builds or tests are running. `apps/zgx/target` now exists (built once). The root `target/` does not exist, so an engine test means a build from scratch.
Raw notes: `C:\Users\dashi\AppData\Local\Temp\claude\4994893827df6bfc\2350c379-376d-452e-bd18-cd0869d51453\scratchpad\r38fix-notes.md`.

**Evidence that still exists** (R38's data, left in place): Droid home `C:\Users\dashi\AppData\Local\Temp\verify-droid-24umhm\home\.factory` (`sessions\`, `logs\droid-log-single.log`). Engine data in `%USERPROFILE%\.daemon-zgx-test` (journals under `orgs\*\*\journals\`, `docs.sqlite3`).

Wide run (`plugins::droid i18n chat:: plugins::grants agent_split`): **not run**. No deviation rows touched.

## Bug 1: archive guard didn't fire. FIXED, `0f5128e4`
- **Cause.** The launch started lead `e0fe87b6` in the worktree (`.zeron\worktrees\d6cc1669\work`). Its chat was created at the repo folder (`new_workstream.rs` `chat_calls`), and `BindDroidSession` (`crates/engine/src/rpc.rs:4212`) sets only the harness session's cwd. The engine resumes a session only when the run's folder matches the session's (`crates/engine/src/sessions.rs:3053` `resume_for`). So the first send (droid log, 10:24:15Z) started a new session `f140eefc` in the repo. The chat held that session, and `worktree_rules::archive_guard` correctly found it in no worktree. The guard's own matching is right.
- **Fix.** `started_calls` sends `setChatCwd` and `setChatBranch` before the bind when the lead works elsewhere. Zeron does the same at `crates/engine/src/doc_host.rs:6432`. Factory's source is `R:861381`.
- **Test.** `a_launched_leads_chat_runs_where_its_session_works` (new_workstream.rs). Red on the unfixed code (bound `C:/wt/d6/work`, chat at `C:/work`), green on the fix.
- **Next step.** Run the wide run. An in-app recheck of R38 items 1a and 4 should show the guard dialog, and the composer should read the worktree's branch.

## Bug 2: a mission proposal can't be accepted. DIAGNOSED IN PART, not fixed
- **What works.** Droid asked for permission (droid log 10:46:21.263, PermissionRequestHandler ProposeMission). The engine journalled `inputRequested` (chat `5b78c338…` journal, seq 7: header "Mission proposal", prefill kind mission, options proceed_once / proceed_always / cancel). zgx recognised the review: the card reads "awaiting approval" and the Plan tab shows the proposal.
- **What hasn't changed.** No plan file has changed since R37 (plan_bar/plan_pane last touched in `06165ca2`, 2026-11-17).
- **R37 looked the same.** Its screenshot `evidence/20261118T180236Z-r37c-in-app/06-proposal-plan-tab.png` also shows no approval bar on screen, yet R37 approved (06b), probably by clicking the element id.
- **Leading hypothesis (unverified).** The bar is laid out below the visible panel. R38 found `#droid-plan-reject` at (1276,818) logical, which at 1.25 scale is past the window bottom. Suspects:
  - The plugin-tab columns in `apps/zgx/ui/screens/panel/init.luau:1405-1412` have `grow=1` but no `min_h=0`.
  - `plan_pane.luau` uses an `h_full` column.
- **Unexplained.** R38 found no Approve in the tree. A test would settle it.
- **Next step.** Add a page test that mounts the Plan tab inside the real panel and asserts `#droid-plan-approval`'s bottom is no lower than the panel's bottom. It should fail first. Then fix the layout. "Musing…" while waiting is R35a's subject (`8f993387`, Factory's waiting line); R38 ran without it.

## Bug 3: Mission details tab doesn't reopen after a relaunch. DIAGNOSED, follows bug 2
- **What opens the tab.** It opens only when `mission_watch` is "ready" (`plugins-builtin/droid/mission_tab.luau:359-391`). That needs `doc.mission()`'s core (`crates/doc/src/mission.rs:61`).
- **Why it stays shut.** The proposal was never accepted, so no mission core exists after the restart.
- **Why only Plan opens.** The Plan tab reopens because the interrupted turn's input part is still unresolved (`src/chat.rs:5868` → `droid_spec::waiting`).
- **Next step.** Recheck after bug 2. If an accepted mission still loses the tab, look at the mission core's persistence or `hydrate_droid_mission` (`crates/engine/src/sessions.rs:668`).

## Bug 4: the model picker hides tabs. NOT A BUG
Zeron's picker opens folded to the chosen model and its reasoning, and opens out to the tabs, search and gear on a click (`ui/ds/model_picker.luau:277-279`). R38 never clicked the row.

## Bug 5: no "Include origin branches" row. NOT A BUG
In Factory it sits inside the "Origin sync settings" menu, under "Branch list" (strings `fUu`, I:17198-17205; R:457447). Daemon has the same in `plugins-builtin/droid/branch_field.luau:514-520`.

## Bug 6: palette crash on a duplicate key. NOT REPRODUCED, cause unconfirmed
- **How rows are keyed.** By `item:<id>` (`ui/ds/command_palette.luau:1048`); ids are `session:<chat>` (`ui/screens/shell/palette.luau:55`) and `find:<plugin>:<session>` (`ui/screens/shell/palette_finds.luau:37`, Daemon's).
- **What must happen.** A duplicate needs the same id twice in the pool: a chat listed twice, or Droid's search returning one session twice.
- **Timing.** The crash came right after "Kestrel worktree" was restored from Archived.
- **Upstream.** `upstream/main` (`b1064c1b`) has no dedupe fix, only `fdb2b03e` (loading rows).
- **Next step.** A page test or property test feeding the palette a restored chat and a Droid find for the same session.

## Bug 7: worktree folder shown nowhere. REPORT ONLY
Factory uses the session's `worktree.path` as its cwd everywhere (R:1063131, R:102696, R:861381). With bug 1's fix, the chat's cwd and branch become the worktree's, so Zeron's composer path line shows them.
