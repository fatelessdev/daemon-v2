# R38 fix notes
## Bug 1 (archive guard) — cause found
- R38 data survives: Droid home C:\Users\dashi\AppData\Local\Temp\verify-droid-24umhm\home\.factory; engine data ~/.daemon-zgx-test.
- Launch made lead e0fe87b6 in worktree d6cc1669 (title Kestrel worktree, 10:23:32Z), bound + load_session ok.
- First send 10:24:17 -> engine initialize_session NEW f140eefc in W (cwd W). Chat 5e8a18fa harnessSessionId=f140eefc, cwd W.
- Cause: engine resume is cwd-gated (crates/engine/src/sessions.rs:3053 resume_for); chat createChat cwd = W (new_workstream.rs chat_calls), BindDroidSession (crates/engine/src/rpc.rs:4212) sets only harness session cwd=worktree, not chat cwd -> run cwd W != session cwd -> fresh session.
- Then guard: chat's session f140eefc not in managed list -> archived at once. Guard rules fine.
- Zeron precedent: doc_host.rs:6432 repoints chat cwd+branch at fresh worktree.
- Factory: R:861384 `F = b?.worktree === !0 ? N.worktree?.path : void 0` lead works in worktree.
- Fix plan: BIND sets chat cwd (+ optional branch); zgx started_calls passes branch. Engine test in sessions.rs tests: bind then resume_for.
- Chosen fix (zgx-only, no engine build: root target/ absent): new_workstream.rs started_calls adds setChatCwd + setChatBranch before the bind when the lead works elsewhere (mirror Zeron doc_host.rs:6432). Test a_launched_leads_chat_runs_where_its_session_works in new_workstream.rs tests.

## Bug 2 (mission accept) — diagnosis, not fixed
- Droid did ask: droid log 10:46:21.263 PermissionRequestHandler ProposeMission; engine journal (chat 5b78c338) seq 7 inputRequested header "Mission proposal", prefill kind mission, options proceed_once/proceed_always/cancel. So the review reached zgx (card "awaiting approval", Plan tab shows proposal).
- Plan files unchanged since R37 (last 06165ca2, 2026-11-17). R37 screenshots (r37c 06) also show NO bar on screen; R37 approved (06b) presumably by id.
- Foot `#droid-plan-reject` reported at (1276,818) logical = below the visible panel (window ~1015px phys at 1.25) -> bar laid out off the bottom. plan_pane.luau column h_full; panel ui/screens/panel/init.luau:1405-1412 plugin-tab columns grow=1 w/o min_h=0. Unverified hypothesis.
- "Musing" for minutes: R35 a (8f993387) adds Factory's waiting line; R38 ran before it.
## Bug 3: Mission tab opens when mission_watch state=="ready" (mission_tab.luau:359-391), needs doc.mission() core (crates/doc/src/mission.rs:61). Proposal never accepted -> after restart the doc has no mission core? Follows bug 2. Plan tab opens because unresolved input part still in transcript (droid_spec waiting, chat.rs:5868).
## Bug 4: not a bug: ds/model_picker.luau:277-279 opens folded to chosen model + reasoning; click opens tabs/search.
## Bug 5: not a bug: Factory fUu I:17198-17205, R:457447 settings.branchOriginSyncButton.includeOriginBranches: inside Origin sync gear ("Branch list"); Daemon branch_field.luau:514-520 same.
## Bug 6: palette keys item:<id> (ds/command_palette.luau:1048); ids session:<chat> (palette.luau:55), find:<plugin>:<session> (palette_finds.luau:37). Not reproduced; dup needs same id twice in pool. Upstream b1064c1b: only changes to loading rows breathing (fdb2b03e). Unconfirmed.
## Bug 7: Factory uses worktree.path as session cwd (R:1063131, R:102696, R:861381). With bug 1 fix the chat's cwd/branch are the worktree's -> composer path line shows them.
