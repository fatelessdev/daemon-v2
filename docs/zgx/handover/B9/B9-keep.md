---
title: Droid background processes in Zeron's task list (driver map)
kind: builder's notes (not a finding)
checked: fe2d70342dd52535a315a7d8c381f1ddf348c13a
sources:
  - crates/harness/src/lib.rs
  - crates/harness/src/background.rs
  - crates/harness/src/droid/session.rs
  - crates/harness/src/droid/store.rs
  - crates/harness/src/droid/daemon_client.rs
  - crates/harness/src/droid/mod.rs
  - crates/harness/src/claude/mod.rs
  - crates/harness/src/codex/mod.rs
  - crates/proto/src/entities.rs
  - droid/src/components/BackgroundTasksPanel.tsx
  - droid/src/adapters/JsonRpcProtocolAdapter.ts
  - droid/packages/daemon-core/src/server/handlers/droid-request-handler.ts
---

B9's map, for whoever next touches a driver's background tasks. `checked` is the worktree branch `claude/zgx-upstream-merge-349f10`'s HEAD; B9's code sits uncommitted on top of it, so the session.rs lines below are as of B9's diff.

## Zeron's background-task surface (every harness)

- `TurnControl` (`crates/harness/src/lib.rs`): `set_background_processes(Vec<BackgroundTask>)` :133 (the whole set, oldest first), `set_background_output(id, OutputSource)` :138, `background_stop_requested()` :153 (await in the driver's select), `watch_background_processes()` :158, `stop_background_process(id) -> bool` :166 (what the deck calls; false if the id isn't listed), `background_output(id)` :186. Also `set_wakes_on_background` :193, `set_background_agents` :199, `note_wake` :205 (Claude's "waiting on"; Droid's driver doesn't use them).
- `BackgroundWork::set` (`background.rs:102`) drops outputs of ids that left the list: set the list first, then the outputs. `OutputSource::File` is read as a 16 KB tail.
- `BackgroundTask {id, command, description: Option, started_at}` (`crates/proto/src/entities.rs:665`).
- Reference drivers: Claude `claude/mod.rs:1518-1526` (list, then a File output per shell), stop arm :1802; Codex `codex/mod.rs:2591-2617` (`publish_background`, sorted by started_at then id), stop arm :2427.

## Droid's driver (`crates/harness/src/droid/session.rs`)

- `Runner::report_processes(snapshot)`: `store::processes` (shared parser, `store.rs` `pub(super) fn processes`, reads `processes[] {id, pid, command, startedAtMs, toolUseId, outputFile}`) → tasks sorted oldest first → outputs. Called from `open()`'s load branch with `loaded["backgroundProcesses"]` and from `notification()` on `background_processes_changed`. Frames that arrive during the load sit in `backlog` and run after, so they win over the load's snapshot.
- `Runner::kill_process(id)`: `store::KILL_BACKGROUND_PROCESS` + `store::kill_params(session, id)` on the Runner's own `self.client`, pending as `Pending::Other("kill_background_process")` (a refusal is logged by the existing `(Pending::Other, Err)` arm). Not `droid/mod.rs`'s `kill_background_process`, which resolves the default port from the process env, not the run's.
- Select arm in `run()`: `process = self.turn.background_stop_requested() => self.kill_process(&process)?`.
- Tests: `mod background_tests` at the end of session.rs; they build a Runner on `daemon_client::tests::fake_daemon` (random 127.0.0.1 port) with `Runner::new(DaemonHost::open(port), tx, request)`, call `runner.notification(&frame)` / `runner.open(&mut Vec::new())` directly, or drive `runner.run()` in a task. Reusable pattern for any Runner unit test.

## Where Droid sends the frame

- Emitted as a session notification: `droid/src/adapters/JsonRpcProtocolAdapter.ts:1594-1607` (`emitBackgroundProcessesChanged`, `{capturedAtMs, processes}`); schema `droid/packages/droid-sdk-core/src/protocol/droid/schemas/cli.ts:472-494`. Load result's `backgroundProcesses` is the same shape (`.../schemas/client.ts:669-672`).
- daemon-core forwards it to the session's listeners: `droid-request-handler.ts:5353-5387`, `:5505-5530` (`broadcastForSession`); `droid-registry.ts:1439-1549`.
- Daemon routes it to every scope attached to the session (`daemon_client.rs:546-560`); a scope attaches on initialize/load, with the session id chosen client-side before the call (`daemon_client.rs:389-405`), so frames sent before the answer still arrive.

## Factory's side (for the pid row, 132)

- TUI panel: pid at `BackgroundTasksPanel.tsx:227-230,519-524`; kill at :418-437 (`killBackgroundProcess`, logs a failure, refreshes after); "PID N - label was stopped" message `droid/src/app.tsx:10496-10504`.
- The desktop app keeps the list but draws none (`crates/ui/src/harness/background_tasks.rs:1-7`, the frozen GPUI popup that copies the TUI).

## Build note

`cargo.ps1` (beside this file) must not have a `param()` block with `[Parameter]`: that makes it an advanced script and PowerShell's common parameters swallow cargo's `-p` ("parameter name 'p' is ambiguous"). Run it as `pwsh -NoProfile -ExecutionPolicy Bypass -File cargo.ps1 test ...`.
