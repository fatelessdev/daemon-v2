# B9: Droid's background processes in Zeron's own task list (the driver)

Part of the zgx move's notes; the index and the handoff prompt are in `docs/zgx/HANDOFF.md`.

Written by session 16 (2026-11-15) from `findings/5.16-session-state-and-the-proxy.md`, "Background processes: an overlap, and the driver is where it merges" (worklist row "Session store and driver glue", ticked; session 15 checked both open points), and the user's answer in `decisions.md` ("Drop the pid"). For one Opus 5.5 subagent at high effort, following `briefs/README.md`, "Every brief". Work in the worktree `.claude\worktrees\zgx-upstream-merge-349f10`, on top of what is uncommitted there; commit nothing. Other builders work in the same worktree at the same time: B7 in `apps/zgx` and `crates/proto`, B8 in `crates/harness/src/droid/daemon.rs` and `.claude/skills/verify-droid-harness/`. Don't edit those.

**Hard rule: launch no zgx, no engine and no Droid daemon, and touch no running process** (a test engine stopped the user's Droid daemon today; B8 fixes it). Unit tests only, from PowerShell with vcvars64 loaded (`MEMORY.md` [[build-env-windows]]). Don't run the `verify-droid-harness` skill.

## What to build

Zeron already has a background-task list for every harness. A driver reports its runtime's processes with `turn.set_background_processes` (`crates/harness/src/lib.rs:133`); the engine keeps them on the chat; zgx's deck lists them with Stop and an output tail. Claude's and Codex's drivers feed it (`claude/mod.rs:1520`, `codex/mod.rs:2616`). Droid's doesn't. This brief makes it.

1. **Map Droid's processes in the Runner** (`crates/harness/src/droid/session.rs`, the frame match near 1227-1236 where `droid_working_state_changed` is handled):
   - On `background_processes_changed`, call `turn.set_background_processes(...)` with one `BackgroundTask { id, command, description: None, started_at }` (`crates/proto/src/entities.rs:665`) per entry of the frame's `processes`. The fields are what the store's parser reads (`droid/store.rs:651-667`); share that parsing rather than copying it.
   - For each process with an `output_file`, call `set_background_output(id, OutputSource::File(path))` (`crates/harness/src/background.rs:35-41`, as Claude's driver does at `claude/mod.rs:1524`).
   - Mirror Claude's and Codex's calls in what they report and when. Read both before writing.
2. **Stop.** Add a `turn.background_stop_requested()` arm in the Runner's select that calls `kill_background_process(session, id)` (`droid/mod.rs:393`), as Claude's and Codex's drivers do (`claude/mod.rs:1802`, `codex/mod.rs:2427`). A failed kill is logged and the list left as Droid next reports it.
3. **Seed on load.** A session loaded with processes already running reports them in the load's result (`backgroundProcesses`, `store.rs:256`). Seed the list from the same place when the Runner starts, so the deck shows them before the first change frame.
4. **Confirm, don't assume:** that the Runner's stream is sent `background_processes_changed` (the store hears it on the same connection, `store.rs:496`). Read the daemon's side in `droid/packages/daemon-core` to see which frame carries it and to whom. If the Runner doesn't get it, stop and report rather than build a second subscription.
5. **The deviation row** in `references/factory-deviations.md`, next number after the last row (131 today; re-read the file just before adding, since another builder may add one):
   - What Daemon does: Droid's background processes show in Zeron's task list (command, started, output tail, Stop) with no pid.
   - What Factory does: its desktop app draws no list at all. Droid's terminal UI shows the pid. Sources: `crates/ui/src/harness/background_tasks.rs:1-7` and the TUI component you find in `droid/src`.
   - Why: one task list for every harness (AGENTS.md "Overlaps").
   - Who decided: the user, session 15 (2026-11-15), "Drop the pid" (`decisions.md`).
   - State: built on zgx, uncommitted.
6. **Leave the GPUI popup alone.** `shell/droid_session.rs:253-456` is the frozen GPUI app's, kept as the behaviour reference. If the GPUI shell would now show the processes twice (its popup and Zeron's list), report it; don't change GPUI code.

## Tests

Unit tests in `crates/harness`:
- A `background_processes_changed` frame becomes the right `BackgroundTask`s and output sources.
- An empty list clears the tasks.
- A stop request calls `kill_background_process` with the session and id.
- A load with `backgroundProcesses` seeds the list.

Reach the Runner however the existing droid tests in `session.rs` do; read them first. `cargo test --locked -p zeron-harness droid` passes. Paste the counts.

## Report

What changed, file by file. The test counts. What item 4 found. The deviation row's number. Anything in 5.16 the code contradicted. The keep-file (`B9-keep.md`) per "Every brief" step 6.

## Result

(To be filled from the builder's report.)
