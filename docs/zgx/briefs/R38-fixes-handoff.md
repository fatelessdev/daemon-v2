# R38 fixes: handoff (second builder done: bugs 2, 3 and 6 settled, wide run green)

Checkout `C:\Users\dashi\Documents\daemon-v2`, branch `daemon/droid`. One commit: `0f5128e4`. **No uncommitted work of mine** (the only file I edited, `apps/zgx/src/plugins/droid/new_workstream.rs`, is committed). No background builds or tests are running. `apps/zgx/target` now exists (built once). The root `target/` does not exist, so an engine test means a build from scratch.
Raw notes: `C:\Users\dashi\AppData\Local\Temp\claude\4994893827df6bfc\2350c379-376d-452e-bd18-cd0869d51453\scratchpad\r38fix-notes.md`.

**Evidence that still exists** (R38's data, left in place): Droid home `C:\Users\dashi\AppData\Local\Temp\verify-droid-24umhm\home\.factory` (`sessions\`, `logs\droid-log-single.log`). Engine data in `%USERPROFILE%\.daemon-zgx-test` (journals under `orgs\*\*\journals\`, `docs.sqlite3`).

Second builder (2026-11-19): commit `453c16ad` (bug 6). Wide run (`plugins::droid i18n chat:: plugins::grants agent_split`) on `453c16ad`: **336 passed, 0 failed**, bug 1's `a_launched_leads_chat_runs_where_its_session_works` among them. No deviation rows touched.

## Bug 1: archive guard didn't fire. FIXED, `0f5128e4`
- **Cause.** The launch started lead `e0fe87b6` in the worktree (`.zeron\worktrees\d6cc1669\work`). Its chat was created at the repo folder (`new_workstream.rs` `chat_calls`), and `BindDroidSession` (`crates/engine/src/rpc.rs:4212`) sets only the harness session's cwd. The engine resumes a session only when the run's folder matches the session's (`crates/engine/src/sessions.rs:3053` `resume_for`). So the first send (droid log, 10:24:15Z) started a new session `f140eefc` in the repo. The chat held that session, and `worktree_rules::archive_guard` correctly found it in no worktree. The guard's own matching is right.
- **Fix.** `started_calls` sends `setChatCwd` and `setChatBranch` before the bind when the lead works elsewhere. Zeron does the same at `crates/engine/src/doc_host.rs:6432`. Factory's source is `R:861381`.
- **Test.** `a_launched_leads_chat_runs_where_its_session_works` (new_workstream.rs). Red on the unfixed code (bound `C:/wt/d6/work`, chat at `C:/work`), green on the fix.
- **Next step.** Run the wide run. An in-app recheck of R38 items 1a and 4 should show the guard dialog, and the composer should read the worktree's branch.

## Bug 2: a mission proposal can't be accepted. NOT A DAEMON BUG: the check's window reached under the taskbar
- **What works.** Droid asked for permission (droid log 10:46:21.263, PermissionRequestHandler ProposeMission). The engine journalled `inputRequested` (chat `5b78c338…` journal, seq 7: header "Mission proposal", prefill kind mission, options proceed_once / proceed_always / cancel). zgx recognised the review: the card reads "awaiting approval", and the Plan tab shows the proposal and builds its approval bar. R38 found `#droid-plan-reject` "Request changes" in the tree, and that button exists only inside the approval bar (`plan_bar.luau` `M.Approval`).
- **Cause.** The test zgx's window was the whole monitor, not the work area. R37c's inspector tree reports `dialog "Zeron" 0,0 1536x864` (1920x1080 physical at 1.25), and its `shot-00.txt` warns "covered at (0,1020)-(1920,1080) by explorer (Shell_TrayWnd)". The main window keeps its frame across launches (`apps/zgx/src/main.rs` `main_window`, `frame_autosave "zeron-zgx-main"`). A maximized window would fit the work area (`fills_work_area`, main.rs:1124). So the panel ran to y≈859 points, and its foot sat under the Windows taskbar:
  - R38's 27c pixels: the bar's top border is the hairline at y 1006-1007 physical (805 points). The panel's background goes on below it to the taskbar's edge at 1020.
  - The inspector gives top-left corners. Reject at (1276,818) = the bar's top 805 + 1 border + 12 padding.
  - R37's 06 shot is the same. R37 approved by clicking `#droid-plan-approve` by id (06b).
- **Daemon's layout is right.** Checked headless: the Plan tab mounted in a fixture nested exactly as `ui/screens/panel/init.luau` (and `ui/screens/shell/page.luau`'s `content`) nest a plugin tab, at 1536x816 with the panel 628 wide. The approval bar landed at 762-815 inside a panel of 0-816, and Approve took a click (the answer reached `review_answer`). The test was green on the unfixed code, so it was deleted with its fixture (a test that never failed proves nothing). `upstream/main` (`8fe624f8`) lays out plugin tabs the same way.
- **Unexplained.** R38's "find Approve: no match". With the same code, Approve is in the headless tree (`#droid-plan-approve` "Approve Mission"), and R37 clicked it by id. Likely a slip in the check.
- **Done.** `.claude/skills/verify-droid-harness/zgx/front.ps1` now fits the window inside the monitor's work area when it reaches past it, and says so ("fitted to the work area: …"). Its README row says the same. `.claude` is git-ignored, so this lives on this machine only. It is parse-checked, not yet run against a window (the app wasn't launched).
- **For the next in-app check.** After `front.ps1`, the window should end at the taskbar. Then the Plan tab's "Approve Mission" should show at the panel's foot. Click it, and check the mission starts.
- **Not a bug here.** "Musing…" while waiting is R35a's subject (`8f993387`, Factory's waiting line); R38 ran without it.

## Bug 3: Mission details tab doesn't reopen after a relaunch. NO GAP FOUND IN THE CODE, for the next in-app check
- **What reopens it, from the code.**
  - Panel tabs aren't kept across an app restart (`ui/screens/panel/state.luau`: module states). After a relaunch, every tab comes back from an opener.
  - The Mission details opener (`plugins-builtin/droid/mission_tab.luau:359-391`, at `hook:chat.composer.head`) opens the tab once a build when two things are true. First, `droid.mission_of(chat)` names the orchestrator: `mission_chats` (`src/plugins/droid.rs:649`) comes from the chat's `config.modelOptions.missionMode == "on"`, which is kept. Second, `droid.mission_watch` is "ready": a non-null `WatchMission` snapshot (`src/plugins/droid/mission_watch.rs:212`), which is `doc.mission()` (`crates/doc/src/mission.rs:61`).
  - That core is written into the chat doc on every `AgentEvent::Mission` the run gets (`crates/engine/src/sessions.rs:5526`), and the doc is kept.
  - `hydrate_droid_mission` (sessions.rs:668) is only for a chat bound to a mission started elsewhere, so a mission run here doesn't need it.
  - Reasoned from the code, an accepted mission's tab reopens.
- **Why R38 doesn't fit that reasoning.** After R38's relaunch the mission *was* ready: the header, which needs the same `mission_watch` "ready" and `mission_of` (`mission_header.luau:219-222`), came back with "AWAITING INPUT 0/0". The tab still didn't.
  - The opener's other inputs are the composer's `session` context and the `panel` context built from it (`plugins-builtin/droid/zeron.luau:261-275`). Its open goes `plugin.droid.open_tab` → host `open_tab` (`src/plugins/mod.rs:2612`, needs "panel.tabs") → `ui/screens/plugins` `panel_tab` → `Panel.open_plugin_tab`.
  - None of these shows a relaunch-only gap. The plugin-level path is covered by `page_tests_b24` (opens once, on ready).
  - Bug 2 kept R38 from accepting, so the accepted case was never seen either.
- **For the next in-app check.** Accept a proposal (bug 2's steps), relaunch, and reopen the mission chat. Check whether "Mission details" comes back by itself. If it doesn't, read the test zgx's stderr for `zeron-zgx: plugin droid: open_tab …` or a `problem` at `hook:chat.composer.head`. Also check whether the tab opens from the panel's "+" menu.

## Bug 4: the model picker hides tabs. NOT A BUG
Zeron's picker opens folded to the chosen model and its reasoning, and opens out to the tabs, search and gear on a click (`ui/ds/model_picker.luau:277-279`). R38 never clicked the row.

## Bug 5: no "Include origin branches" row. NOT A BUG
In Factory it sits inside the "Origin sync settings" menu, under "Branch list" (strings `fUu`, I:17198-17205; R:457447). Daemon has the same in `plugins-builtin/droid/branch_field.luau:514-520`.

## Bug 6: palette crash on a duplicate key. FIXED, `453c16ad`
- **Cause.** The palette keys each row `item:<id>` (`ui/ds/command_palette.luau`) and gathers item ids from two places it never checks against each other:
  - the host's `chats` and `archived` lists (`ui/screens/shell/palette.luau` `session_items`): a chat just restored from Archived can be in both until the host publishes again, and R38's crash came right after "Kestrel worktree" was restored;
  - the plugins' finds (`palette_finds.luau`, `find:<plugin>:<row>`): a plugin can find one session twice.
  The pinned and recent sections drop an item taken twice only when it's the same table, not the same id.
- **Fix.** The palette's build lists each id once, the first given, across the page's items and the root's search (two small guards in Zeron's `ds/command_palette.luau`). `upstream/main` (`8fe624f8`) has no fix. Not a Factory behaviour, so no deviation row.
- **Test.** `palette_finds_tests::the_palette_lists_a_row_given_twice_once`: the shell fixture with "Fix the build" in both lists, and a plugin finding one row twice, searched for "build". Red on the unfixed code (the panic "duplicate virtual list child key", zgx `compose_variable.rs:1084`), green on the fix. `cargo test --bin zeron-zgx -- palette`: 13 passed.
- **Not run.** `ui/tests/command_palette*.test.luau` (no `zgx` CLI on this machine).

## Bug 7: worktree folder shown nowhere. REPORT ONLY
Factory uses the session's `worktree.path` as its cwd everywhere (R:1063131, R:102696, R:861381). With bug 1's fix, the chat's cwd and branch become the worktree's, so Zeron's composer path line shows them.
