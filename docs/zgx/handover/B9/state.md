# B9 state (finished 2026-11-15, second builder; nothing committed or staged)

Brief: `docs/zgx/briefs/B9-droid-background-processes.md`. Worktree: `.claude\worktrees\zgx-upstream-merge-349f10` (WT). The map a later builder needs is in `B9-keep.md` beside this file; `B9-notes.md` was folded into it and deleted.

## Items

1. Map processes in the Runner: built, tested.
2. Stop: built, tested.
3. Seed on load: built, tested.
4. The Runner hears `background_processes_changed`: confirmed (Droid emits it as a session notification, daemon-core broadcasts it to the session's listeners, Daemon's router hands it to every scope attached to the session; sources in `B9-keep.md`, "Where Droid sends the frame").
5. Deviation row: **132** added at the end of WT `references/factory-deviations.md` (the code comment in `report_processes` already says row 132).
6. GPUI popup: untouched.

## Files changed in WT

- `crates/harness/src/droid/store.rs`: `processes()` is `pub(super)` (shared parser); `kill()` built from new `pub(super) const KILL_BACKGROUND_PROCESS` and `pub(super) fn kill_params(session, process)`.
- `crates/harness/src/droid/session.rs`: module doc bullet; `report_processes` (load + `background_processes_changed`); `kill_process` + select arm `background_stop_requested`; `mod background_tests` (3 tests).
- `references/factory-deviations.md`: row 132.

## Tests

`cargo test --locked -p zeron-harness --lib droid::` (via `cargo.ps1`, `ZERON_DROID_DAEMON_PORT=9`): **117 passed, 0 failed, 1 ignored, 495 filtered out**. The three new ones pass: `a_change_frame_lists_the_processes_and_an_empty_one_clears_them`, `a_loaded_session_seeds_the_list_from_its_load`, `a_stop_from_the_task_list_kills_the_process_on_droids_daemon`. Compiled clean, no warnings in the two files.

Why the first builder's run died: `cargo.ps1` had a `param([Parameter(...)]...)` block, which makes it an advanced script, and PowerShell bound cargo's `-p` to its own common parameters ("parameter name 'p' is ambiguous"). Fixed: plain `$args`.

## Departure from the brief's letter (for the planning session)

Stop doesn't call `droid/mod.rs:393` `kill_background_process(session, id)`: that resolves the default port from the process env, not the run's, so a run on another daemon would kill on 37643, and it awaits a 30 s call inside the Runner's select. The Runner sends the same call (built by the same shared code as `store::kill`) on its own connection and doesn't await it, as Claude's and Codex's stops don't.

## For the user (via the planning session)

1. Factory's TUI posts "PID N - <label> was stopped" after a kill (`droid/src/app.tsx:10496-10504`); Zeron's list shows nothing, the process just leaves. Not built; row 132 records it as mine, waiting on the user's OK. Keep it out, or add a message?
2. The frozen GPUI shell would now show the processes twice: Zeron's composer tray (`crates/ui/src/composer.rs:11724-11727`, `background_tray.rs:142-164`, no harness-mode guard) and the Droid popup in the status strip (`crates/ui/src/shell.rs:13237-13242`). Reported only; GPUI not changed.
3. Noted, not in the brief: Claude's driver also feeds Zeron's "waiting on" (`set_wakes_on_background`, `set_background_agents`, `note_wake`, `claude/mod.rs:1336,1534,1541`); Droid's doesn't.
4. When a Droid run ends the engine empties the list (`crates/engine/src/sessions.rs:6135-6136`) though the processes may still run in Droid's daemon; they come back on the next load. The TUI refreshes the list after a kill (`BackgroundTasksPanel.tsx:433-436`); Daemon waits for Droid's next change frame.

5.16 contradictions: none.
