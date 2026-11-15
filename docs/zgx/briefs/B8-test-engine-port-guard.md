# B8: a test engine leaves Factory's Droid port alone, and the launch script proves it

Part of the zgx move's notes; the index and the handoff prompt are in `docs/zgx/HANDOFF.md`.

Written by session 16 (2026-11-15) from `findings/5.21-test-engine-droid-port.md`, which has the full trace (read it first, whole). For one Opus 5.5 subagent at high effort, following `briefs/README.md`, "Every brief". Work in the worktree `.claude\worktrees\zgx-upstream-merge-349f10`, on top of what is uncommitted there; commit nothing. Other builders work in the same worktree at the same time: B7 in `apps/zgx` and `crates/proto`, B9 in `crates/harness/src/droid/session.rs` (and maybe `mod.rs`, `store.rs`). Edit only the files this brief names.

**Hard rule: launch no zgx, no engine and no Droid daemon, and touch no running process.** The incident this fixes stopped the user's Droid daemon. Unit tests only (`cargo test --locked -p zeron-harness` filtered to your tests, from PowerShell with vcvars64 loaded, see `MEMORY.md` [[build-env-windows]]). Never the user's installed Daemon (`%LOCALAPPDATA%\Programs\Daemon\zeron.exe`) or anything on port 37643.

## Why

`Engine::run_managed` (`crates/engine/src/managed.rs:233-237`) always starts `zeron_harness::droid::keep_daemon_running()`. That keeper (`crates/harness/src/droid/daemon.rs` `keep_running`, :260-282) works on the constant `PORT` (37643) and never reads `ZERON_DROID_DAEMON_PORT`. A test engine, launched with the override so its chats use a test Droid daemon, still ticks every 60 s on 37643. On the first tick that reads the listener's pid it stops the user's Droid daemon, then starts its own `droid daemon --port 37643` with the test's `FACTORY_HOME_OVERRIDE`.

## What to build

1. **The keeper stays off when the port is overridden** (`crates/harness/src/droid/daemon.rs` only):
   - At the top of `keep_running`, before the thread starts, read the port the way every other path does (`super::daemon_client::port(...)`; read `daemon_client.rs:107-116` for its argument). When it is not `PORT`, log at info level with the exact message `droid daemon keeper off: the droid port is overridden` (field `port`) and return. The launch script greps the engine exe for that string, so keep it word for word.
   - Guard `check_port()` the same way (return `Ok(Port::Ready)` when overridden), so no later caller can clear 37643 from a test engine.
   - Keep the decision in a pure function, `fn keeps_factory_port(port: u16) -> bool`, and unit-test it. Don't set the process env in a test.
   - Comment: the override is "only connected", as `daemon_host` treats it (`mod.rs:873-886`, `:880`).
   - This is Daemon test plumbing and doesn't change what the user's app does, so it needs no deviation row.
2. **Not in this brief: changing `start()` so it adopts only its own child.** 5.21 proposes it as optional, and it changes the desktop app's behaviour, so it waits for the user's yes.
3. **The launch script, with its guard, moved into the skill.**
   - Copy session 11's `zgx-test.ps1` (`C:\Users\dashi\AppData\Local\Temp\claude\f749b0e42f62f65d\91c5b8db-6828-4fdc-aa45-a96bcdafa2f3\scratchpad\zgx-test.ps1`; read it whole) into `.claude/skills/verify-droid-harness/scripts/zgx-test.ps1`. Bring along whatever it calls from that scratchpad that the skill doesn't already have (`serve.ts` and its helpers stay where the skill keeps them; read the skill's `SKILL.md` and `features/zgx-app.md` first).
   - The script refuses to launch, with a one-line reason, when:
     - `-Port` is missing, not a number, or 37643 (it may already check this; keep it).
     - The engine binary it would start lacks the fix: `Select-String -Path <engine exe> -SimpleMatch 'droid daemon keeper off' -Quiet` is false.
     - An engine already answers on 27871. Name its pid. zgx uses a running engine as it is (`apps/zgx/src/engine/manager.rs:21-22`), so the script's env would not reach it.
   - Before launch it records the pid listening on 37643 (or none).
   - After launch it gives a check the skill's steps run: read the test engine's log (under the test's data folder; find where `zgx-test.ps1` puts it). On any `zeron_harness::droid: stopping` line or any `droid daemon started on 37643` line, it fails at once, stops only its own test zgx and test engine (matched by their exe paths in the worktree), and says so. After two minutes it compares the pid on 37643 with the one recorded before launch.
   - Write the script but **do not run it** past a `-WhatIf`-style dry check that launches nothing. If it has no such mode, add `-DryRun`: run every refusal check, print what it would launch, and exit. Run the dry check once against the worktree's engine exe as built by your test run. The exe at `target\debug\zeron-engine.exe` is only rebuilt by `cargo build --locked -p zeron --bin zeron-engine` (`-p zeron --bin zeron-engine` builds only the library; found by B8's builder); run that once in the background after your change and say whether the dry check then passes.
4. **Correct `.claude/skills/verify-droid-harness/features/zgx-app.md:26`**, which says the override alone keeps a test engine off the user's daemon. Say what holds now: the fix in the engine, the script's guard, the after-launch check. Update any line in `SKILL.md` that points at the old scratchpad script.

## Tests

- `keeps_factory_port`: true for 37643, false for any other port.
- A test that `check_port`'s overridden branch returns `Ready` without touching a process, if it can be reached without the env. If it can't, say so; don't fake it.
- `cargo test --locked -p zeron-harness droid::daemon` passes. Paste the counts.

## Report

What changed, file by file. The test counts. The dry check's output. Anything in 5.21 the code contradicted. The keep-file (`B8-keep.md`) per "Every brief" step 6.

## Result

(To be filled from the builder's report.)
