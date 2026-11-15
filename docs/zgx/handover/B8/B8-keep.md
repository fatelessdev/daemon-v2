---
title: Test zgx launch and Droid's daemon keeper
kind: builder's notes (not a finding)
checked: fe2d70342dd52535a315a7d8c381f1ddf348c13a (worktree branch claude/zgx-upstream-merge-349f10, plus B8's uncommitted change)
sources:
  - crates/harness/src/droid/daemon.rs
  - crates/harness/src/droid/daemon_client.rs
  - crates/harness/src/droid/daemon_process.rs
  - crates/engine/src/managed.rs
  - crates/cli/src/logging.rs
  - apps/zgx/src/engine/manager.rs
  - apps/zeron/Cargo.toml
  - .claude/skills/verify-droid-harness/scripts/zgx-test.ps1
  - .claude/skills/verify-droid-harness/features/zgx-app.md
---

# Launching a test zgx without touching Droid's port 37643

Why: `docs/zgx/findings/5.21-test-engine-droid-port.md`.

## The engine side

- `crates/engine/src/managed.rs` `run_managed`: every managed engine calls `zeron_harness::droid::keep_daemon_running()` (`droid/mod.rs:53` re-exports `daemon::keep_running`). A zgx-started test engine is a managed engine.
- `crates/harness/src/droid/daemon.rs`:
  - `keeps_factory_port(port)`: the one decision, `port == PORT` (37643).
  - `droid_port()`: `daemon_client::port(&Default::default())`, i.e. `ZERON_DROID_DAEMON_PORT` from the process env, else 37643 (`daemon_client.rs` `port`).
  - `keep_running`: returns before starting its thread when the port is overridden, logging `droid daemon keeper off: the droid port is overridden` (target `zeron_harness::droid`, field `port`). The launch script greps the exe for `droid daemon keeper off`: keep the words.
  - `check_port()` → `check_port_on(port)`: returns `Ready` first when overridden; past the guard it probes `port` (= 37643), so a test calling `check_port_on(0)` can never reach Factory's port.
  - `start()` still adopts whatever daemon answers on 37643 (5.21's optional "adopt only its own child" is not built; it waits for the user).
  - Tests: `only_an_engine_on_factorys_port_keeps_it`, `an_overridden_port_leaves_factorys_port_alone`. Run: `cargo test --locked -p zeron-harness droid::daemon` (10 tests across daemon, daemon_client, daemon_process).
- The engine exe `target\debug\zeron-engine.exe` is the bin `zeron-engine` of package `zeron` (`apps/zeron/Cargo.toml` `[[bin]]`); `cargo build --locked -p zeron --bin zeron-engine`. Package `zeron-engine` (`crates/engine`) is a library: `-p zeron-engine` does not rebuild the exe. Package `zeron` depends on `zeron-ui`, so this build compiles the UI crate too.

## The engine zgx starts (debug, non-beta build)

- `apps/zgx/src/engine/manager.rs` `staging`: port `ZERON_ZGX_ENGINE_PORT` or 27871 (`STAGING_PORT`), data `ZERON_ZGX_ENGINE_DATA`, exe `ZERON_ZGX_ENGINE_BIN`. An engine already answering on the port is used as it is (its env, not the launcher's).
- `spawn`: sets `ZERON_DATA_DIR`/`ZERON_IPC_PORT`/edge vars, removes a few, clears nothing else: the launcher's `ZERON_DROID_DAEMON_PORT` and `FACTORY_HOME_OVERRIDE` reach the engine.
- Its log: `crates/cli/src/logging.rs` `open_log_file`: `{ZERON_DATA_DIR}\logs\zeron-engine.log`, rotated at launch to `.old`, `.old.2`…; `zeron-engine.<pid>.log` when the canonical file is locked. No ANSI. Line shape: `2026-11-15T14:36:21.257042Z  WARN zeron_harness::droid: stopping what holds …`, `… INFO zeron_harness::droid::daemon: droid daemon started on 37643`.

## The launch script

`.claude/skills/verify-droid-harness/scripts/zgx-test.ps1` (pwsh or 5.1), this checkout's builds, data `%USERPROFILE%\.daemon-zgx-test`, launch record `zgx-test-launch.json` there, zgx output `zgx-stdout.log`/`zgx-stderr.log` there.

- `-Port -DroidHome [-DryRun]`: refuses (exit 2, one line) on a missing/non-numeric/37643 port, a missing home folder, a missing engine or zgx exe, an engine exe without `droid daemon keeper off`, an engine listening on 27871 (names pid and path). Records the pid on 37643, sets the env (incl. `ZERON_ZGX_ENGINE_PORT=27871`), starts `zeron-zgx.exe --inspect`. `-DryRun` stops before setting env or launching.
- `-Check`: scans the engine log lines stamped since the launch until launch + 2 min, failing (exit 1) on `zeron_harness::droid: stopping` or `droid daemon started on 37643`; then compares the pid on 37643 with the record: fails if another pid listens there, or the recorded pid has died (a listener that doesn't show while its pid lives is not a change). A failure stops only `zeron-zgx`/`zeron-engine` processes whose exe path is this checkout's (`Get-RealPath` follows only `SymbolicLink`/`Junction`, e.g. `target` → `%LOCALAPPDATA%\mbx\targets\v1\<hash>`; the exes themselves are hard links and must not be followed). Warns if no `keeper off` line appeared.
- Listener lookup `Get-Listener`: `Get-NetTCPConnection` (owner > 0), then `netstat -ano`, sampled up to 10 times 300 ms apart until a real pid shows. Windows reports the listener on 37643 as owned by pid 0, or not at all, much of the time while the user's daemon (pid 17128) runs (2026-11-15: 37 of 40 samples absent), in netstat too; so "none" on 37643 is common and not proof nothing listens.

## Still open

- `start()` adopting only its own child (5.21's optional change): waits for the user.

- `features/app-drive.md` (GPUI recipe, step 3 and the line after it) still says the override alone keeps the user's daemon untouched; it launches the installed `zeron.exe`, whose engine has no keeper guard. Not changed by B8.
- `wider/zgx-workstreams.ts` and `wider/zgx-automations.ts` refusal text ("Without it a test zgx takes over your own Droid daemon") is true but no longer the whole story; not changed.
