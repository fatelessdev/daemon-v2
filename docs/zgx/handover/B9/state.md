# B9 handover (stopped 2026-11-15 by the coordinator to save usage)

Brief: `docs/zgx/briefs/B9-droid-background-processes.md`. Worktree: `.claude\worktrees\zgx-upstream-merge-349f10` (WT below). Nothing committed or staged.

## Done / left, item by item

1. **Map processes in the Runner** — DONE (code written, not compiled). `background_processes_changed` arm in `Runner::notification` calls `report_processes(n)`.
2. **Stop** — DONE (not compiled). New select arm `process = self.turn.background_stop_requested() => self.kill_process(&process)?`.
3. **Seed on load** — DONE (not compiled). `open()`'s load branch calls `self.report_processes(&loaded["backgroundProcesses"])` right after `self.mission.loaded(...)`. Frames that arrived during the load sit in `backlog` and are applied after, so a frame that moved during the load wins over the load's snapshot, the same rule as the store's `processes_moved`.
4. **Confirm the Runner hears the frame** — DONE, it does (lines below).
5. **Deviation row** — NOT added. Next number is **132** (last row 131 at `references/factory-deviations.md:141` when read; re-read before adding, other builders add rows). The code comment in `report_processes` already says "row 132"; fix it if the number changes.
6. **GPUI popup** — untouched. Finding below: GPUI would show the processes twice.
- Tests — written (3 tests covering the brief's 4 cases), **not run successfully** (see Test status).
- Keep-file `B9-keep.md` — not written.

## Files changed in WT

- `crates/harness/src/droid/store.rs`
  - `processes()` is now `pub(super)` with a doc comment, so the Runner shares the store's parser (brief: "share that parsing").
  - `kill()` now builds its call from two new shared items: `pub(super) const KILL_BACKGROUND_PROCESS = "daemon.kill_background_process"` and `pub(super) fn kill_params(session, process) -> Value` (`{"sessionId","processId"}`).
- `crates/harness/src/droid/session.rs`
  - Module doc: new "BACKGROUND PROCESSES" bullet.
  - Imports: `crate::OutputSource`, `zeron_proto::BackgroundTask`.
  - `open()` load branch: seeds the list (item 3).
  - `run()` select: `background_stop_requested` arm (item 2).
  - New `fn report_processes(&self, snapshot: &Value)`: `store::processes(snapshot)` → `BackgroundTask { id, command, description: None, started_at: from startedAtMs }`, sorted by started_at then id (oldest first, as Codex's `publish_background`, `codex/mod.rs:2591-2617`; TurnControl doc says "oldest first"), `turn.set_background_processes(tasks)` then `turn.set_background_output(id, OutputSource::File(output_file))` for each with an output file (Claude's order, `claude/mod.rs:1518-1526`; outputs must be set after the list, since `BackgroundWork::set` drops outputs of ids that left it, `background.rs:102`).
  - New `fn kill_process(&mut self, process: &str)`: sends `KILL_BACKGROUND_PROCESS` with `kill_params(&self.session, process)` on the Runner's own `self.client`, pending as `Pending::Other("kill_background_process")`, so a refusal is logged by the existing `(Pending::Other, Err)` arm (tracing::warn) and the list stays until Droid reports again (TUI only logs a failed kill, `droid/src/components/BackgroundTasksPanel.tsx:418-437`).
  - `notification()` match: `"background_processes_changed" => self.report_processes(n),` (before `agent_turn_completed`).
  - New `#[cfg(test)] mod background_tests` at file end: `a_change_frame_lists_the_processes_and_an_empty_one_clears_them`, `a_loaded_session_seeds_the_list_from_its_load` (calls `runner.open` against `fake_daemon` answering load + update_session_settings), `a_stop_from_the_task_list_kills_the_process_on_droids_daemon` (drives `run()`; fake daemon sends the change frame with initialize_session's answer; test calls `turn.stop_background_process("tool-1")` and checks the fake receives `daemon.kill_background_process` with that processId and the session's id). All use `daemon_client::tests::fake_daemon` (random 127.0.0.1 port).

**Deliberate departure from the brief's letter:** the brief says call `kill_background_process(session, id)` (`droid/mod.rs:393`). Not used, because it resolves the port from the process env (`daemon_client::port(&Default::default())`, default 37643), while the run's host was opened on `port(&request.env)` (`mod.rs:873-877`): a run on a test daemon would send the kill to the user's daemon on 37643, and it awaits a 30 s call inside the Runner's select. The same request goes through the Runner's own connection instead, built by the same shared code as `store::kill`. Claude's and Codex's stops don't await either (`claude/mod.rs:1802`, `codex/mod.rs:2427` spawns). Tell the planning session.

## Test status

Not run. The one attempt (`scratchpad\b9\cargo.ps1 test --locked -p zeron-harness --lib droid`, launched from the PowerShell tool in the background) exited at once with an empty log and no exit code: the script didn't run cargo (probably execution policy / invocation; check by running it in the foreground with `pwsh -NoProfile -ExecutionPolicy Bypass -File ...`). Code has never been compiled.
Use `--lib` (unit tests only; `tests/droid.rs` spawns a fake-droid Python daemon). The script sets `ZERON_DROID_DAEMON_PORT=9` as a safety net so nothing that falls back to the default port reaches 37643. Script copy: `cargo.ps1` in this folder (it `Set-Location`s to the WT root, loads vcvars64).

## Item 4: the Runner does receive `background_processes_changed`

- Droid emits it as a session notification: `droid/src/adapters/JsonRpcProtocolAdapter.ts:1594-1607` (`emitBackgroundProcessesChanged`, snapshot `{capturedAtMs, processes}` spread into the notification), schema `droid/packages/droid-sdk-core/src/protocol/droid/schemas/cli.ts:472-494`, in the list at `:543`.
- daemon-core forwards every validated session notification: `droid/packages/daemon-core/src/server/handlers/droid-request-handler.ts:5353-5387` (validate) and `:5505-5530` (`broadcastForSession`); `droid-registry.ts:1439-1549` sends non-daemon-wide notifications to the session's listeners, interactive ones always (our connection is `web-desktop`, interactive, `crates/harness/src/droid/daemon_client.rs:53`).
- Daemon routes it to every scope listening to the session and to the store: `daemon_client.rs:546-560`; the Runner's scope attaches its session on initialize/load (`daemon_client.rs:389-405`). In `Runner::frame` the own-session notification reaches `notification()` (`session.rs` frame match, last arm); `mission.notification` returns None for it (`mission.rs:181`), so it reaches the new arm.
- Load result: `backgroundProcesses` is the same snapshot shape (`droid-sdk-core/.../schemas/client.ts:669-672`), so `store::processes` parses both.

## 5.16 contradictions

None found. 5.16's lines checked: `lib.rs:133`, `background.rs:35-41`, `claude/mod.rs:1520,1524,1802`, `codex/mod.rs:2427,2616`, `store.rs:256,496,651-667`, `mod.rs:393`, `entities.rs:665` all as stated. One thing 5.16 doesn't say: `kill_background_process` in `mod.rs:393` uses the default port, not the run's (above).

## Open questions (for the user, via the planning session)

1. **Factory difference without a row:** the TUI posts an ephemeral message after a kill, "PID N - <label> was stopped" (`droid/src/app.tsx:10496-10504`, `common:appMessages.bgProcessStopped`; the GPUI popup copied it, `crates/ui/src/harness/background_tasks.rs:41-43`). Zeron's list shows nothing on stop; the process just leaves the list. Not built. Keep it out (and add to the pid row) or add it?
2. **GPUI shell would show processes twice:** Zeron's composer tray (`crates/ui/src/composer.rs:11724-11727`, `background_tray.rs:142-164`, no harness-mode guard) plus the Droid popup in the status strip (`crates/ui/src/shell.rs:13237-13242`, `droid_background_tasks`). GPUI is frozen; reported only.
3. Not in the brief, noted only: Claude's driver also calls `set_wakes_on_background(true)` / `set_background_agents` / `note_wake` (`claude/mod.rs:1336,1534,1541`) for Zeron's "waiting on" feature; Droid's driver doesn't, though Droid wakes on background work (`session.rs` droid_working_state_changed wake). Separate decision.
4. Engine behaviour: when a Droid run ends (unloaded, reaped) the engine empties the list (`crates/engine/src/sessions.rs:6135-6136`) though Droid's processes may still run in Droid's daemon; they come back on the next load (item 3).

## Next steps

1. Re-read `references/factory-deviations.md`; add row 132 (or next): What Daemon does: Droid's background processes show in Zeron's task list (command, started, output tail, Stop) with no pid. What Factory does: desktop app draws no list; Droid's TUI shows the pid (`droid/src/components/BackgroundTasksPanel.tsx:227-230,519-524`; `crates/ui/src/harness/background_tasks.rs:1-7`). Why: one task list for every harness (AGENTS.md "Overlaps"). Decided by: **user**, session 15 (2026-11-15), "Drop the pid" (`docs/zgx/decisions.md:59-60`). State: built on zgx, uncommitted. Fix the "row 132" comment in `report_processes` if the number differs.
2. Run `cargo test --locked -p zeron-harness --lib droid` from PowerShell with vcvars64 loaded (and `ZERON_DROID_DAEMON_PORT=9`), in the WT root; fix compile errors; paste counts. Watch for: borrow in the new select arm (should be fine, same shape as the mission arm), the `session` capture in the stop test's async block.
3. Ask the user questions 1 (and pass on 2-4).
4. Write `B9-keep.md` per briefs/README "Every brief" step 6; fill the brief's "Result".
